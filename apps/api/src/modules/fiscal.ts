/**
 * Emissor de NF-e da empresa (Lever Gestão › Fiscal › Emissor de NF-e, migrations 060 e 064).
 *
 * Dois jeitos de conectar (só proprietário e administrador):
 *
 *  A) Conta do Lever na Focus (padrão, mode = 'platform'):
 *     1. dados fiscais (PUT /fiscal/company);
 *     2. certificado A1 (POST /fiscal/certificate): o servidor confere senha, CNPJ, validade e
 *        se é A1 e-CNPJ, e cadastra (ou atualiza) a empresa na Focus com o token de REVENDA,
 *        que só cadastra. A Focus devolve um token por ambiente, guardado cifrado. O arquivo e
 *        a senha não são gravados em lugar nenhum (nem banco, nem log, nem auditoria);
 *     3. numeração (série e próximo número, no passo 1);
 *     4. nota de teste em homologação (Vendas › Pedidos);
 *     5. produção (POST /fiscal/environment), só depois da nota de teste autorizada.
 *
 *  B) Opção avançada (mode = 'own'): o cliente cola o token da própria conta na Focus
 *     (PUT /fiscal/settings, como antes).
 */
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf } from '../auth/guards.js';
import { conflict, notFound, unprocessable, AppError } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { sha256, verifyPassword } from '../lib/crypto.js';
import { throttle } from '../lib/throttle.js';
import { openSecret, sealSecret, secretHint } from '../lib/secretbox.js';
import { CertificateError, CERT_MAX_BYTES, inspectCertificate } from '../lib/certificado.js';
import {
  focusCompanyBody, focusCompanyInList, focusCompanyOf, focusErrorText, focusJson, realFocusTransport,
  type FocusCompanyData, type FocusEnv, type FocusTransport,
} from '../lib/focusnfe.js';
import { ICMS_CODES, PIS_COFINS_CODES, type FiscalSettings } from '../lib/nfe-payload.js';
import { guard } from './common.js';

const UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'] as const;

/** Versão do termo de autorização mostrado na tela (mudou o texto, muda a versão). */
export const TERMS_VERSION = 'focus-a1-2026-12';
/** Alertas de vencimento do certificado (dias antes; 0 = venceu). */
export const CERT_ALERT_DAYS = [30, 15, 7, 0] as const;

const bp = z.number().int().min(0).max(10000);
const cnpjField = z.string().transform((v) => v.replace(/\D/g, '')).refine((v) => /^[0-9]{14}$/.test(v), 'CNPJ do emitente tem 14 dígitos');
const taxFields = {
  icmsCode: z.string().trim(),
  pisCofinsCst: z.string().trim().refine((v) => PIS_COFINS_CODES.includes(v), 'CST de PIS/COFINS não aceito'),
  pisBp: bp.default(0),
  cofinsBp: bp.default(0),
  nature: z.string().trim().min(1).max(60).default('Venda de mercadoria'),
};
const icmsCheck = (b: { regime: 'simples' | 'normal'; icmsCode: string }, ctx: z.RefinementCtx) => {
  if (!ICMS_CODES[b.regime].includes(b.icmsCode)) {
    ctx.addIssue({ code: 'custom', path: ['icmsCode'], message: `Para este regime use ${ICMS_CODES[b.regime].join(', ')}` });
  }
};

/** Opção avançada: token da própria conta na Focus. */
const settingsBody = z.object({
  token: z.string().trim().min(8).max(200).optional(),
  environment: z.enum(['homologacao', 'producao']),
  cnpj: cnpjField,
  uf: z.string().trim().toUpperCase().pipe(z.enum(UFS)),
  regime: z.enum(['simples', 'normal']),
  ...taxFields,
}).strict().superRefine(icmsCheck);

const opt = (max: number) => z.string().trim().max(max).optional().transform((v) => v || null);
/** Conta do Lever: dados fiscais completos (vão para o cadastro da empresa na Focus). */
const companyBody = z.object({
  legalName: z.string().trim().min(2).max(120),
  tradeName: opt(120),
  cnpj: cnpjField,
  stateReg: z.string().trim().toUpperCase().transform((v) => (v === 'ISENTO' ? v : v.replace(/\D/g, '')))
    .refine((v) => /^([0-9]{2,14}|ISENTO)$/.test(v), 'Inscrição estadual: só números, ou ISENTO'),
  cityReg: z.string().trim().optional().transform((v) => (v ? v.replace(/[^0-9A-Za-z]/g, '') : null))
    .refine((v) => v === null || /^[0-9A-Za-z]{1,20}$/.test(v), 'Inscrição municipal inválida'),
  // 1 Simples Nacional · 2 Simples (excesso de sublimite) · 3 Regime normal · 4 MEI
  taxRegime: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  email: z.string().trim().toLowerCase().max(160).email('E-mail inválido'),
  phone: z.string().transform((v) => v.replace(/\D/g, '')).refine((v) => /^[0-9]{10,11}$/.test(v), 'Telefone com DDD (10 ou 11 dígitos)'),
  zip: z.string().transform((v) => v.replace(/\D/g, '')).refine((v) => /^[0-9]{8}$/.test(v), 'CEP tem 8 dígitos'),
  street: z.string().trim().min(2).max(120),
  number: z.string().trim().min(1).max(20),
  complement: opt(60),
  district: z.string().trim().min(2).max(60),
  city: z.string().trim().min(2).max(60),
  uf: z.string().trim().toUpperCase().pipe(z.enum(UFS)),
  series: z.number().int().min(0).max(999).default(1),
  nextNumber: z.number().int().min(1).max(999999999).nullable().optional(),
  ...taxFields,
}).strict().transform((b) => ({ ...b, regime: (b.taxRegime === 3 ? 'normal' : 'simples') as 'simples' | 'normal' })).superRefine(icmsCheck);

const certBody = z.object({
  file: z.string().min(100).max(Math.ceil(CERT_MAX_BYTES * 4 / 3) + 200),
  password: z.string().min(1).max(200),
  // confirmação de quem está enviando (a sessão aberta sozinha não basta)
  accountPassword: z.string().min(1).max(200),
  acceptTerms: z.literal(true, { error: 'É preciso aceitar o termo de autorização' }),
  termsVersion: z.string().max(40),
}).strict();

export class FiscalNotConfigured extends AppError {
  constructor(msg = 'Conecte o emissor de NF-e (Fiscal › Emissor de NF-e) antes de emitir.') { super(422, 'fiscal_not_configured', msg); }
}

export function requireFiscalKey(deps: Deps): string {
  const k = deps.config.CHANNEL_SECRETS_KEY;
  if (!k) throw new AppError(503, 'fiscal_unavailable', 'O servidor ainda não tem a chave para guardar o token do emissor (CHANNEL_SECRETS_KEY).');
  return k;
}

export function focusOf(deps: Deps): FocusTransport {
  return deps.focus ?? realFocusTransport;
}

export interface FiscalAccount {
  mode: 'platform' | 'own';
  settings: FiscalSettings;
  /** Token para falar com a Focus no ambiente (conta do Lever: um por ambiente). null = não há. */
  tokenFor(env: FocusEnv): string | null;
  certValidUntil: Date | null;
}

/** Lê a conta do emissor (decifra os tokens; só no servidor). null = não conectado. */
export async function loadFiscal(c: Client, key: string): Promise<FiscalAccount | null> {
  const r = (await c.query('SELECT * FROM tenant_fiscal')).rows[0];
  if (!r) return null;
  const open = (v: string | null) => (v ? openSecret(v, key) : null);
  return {
    mode: r.mode,
    certValidUntil: r.cert_valid_until,
    tokenFor: (env) => (r.mode === 'own' ? open(r.token_enc) : open(env === 'producao' ? r.token_prod_enc : r.token_homolog_enc)),
    settings: {
      environment: r.environment, cnpj: r.cnpj, uf: r.uf, regime: r.regime, icms_code: r.icms_code,
      pis_cofins_cst: r.pis_cofins_cst, pis_bp: r.pis_bp, cofins_bp: r.cofins_bp, nature: r.nature,
    },
  };
}

/** Confere o token: consulta uma nota que não existe (404 = token aceito; 401/403 = recusado). */
async function checkToken(t: FocusTransport, env: FocusEnv, token: string): Promise<void> {
  let res;
  try {
    res = await t.send({ env, token, method: 'GET', path: '/v2/nfe/lever-teste-conexao' });
  } catch {
    throw unprocessable('Não foi possível falar com a Focus NFe agora. Tente de novo em instantes.', 'fiscal_unreachable');
  }
  if (res.status === 401 || res.status === 403) {
    throw unprocessable(`A Focus NFe recusou o token (${env === 'producao' ? 'produção' : 'homologação'}). Confira se é o token do ambiente escolhido.`, 'fiscal_bad_token');
  }
  if (res.status >= 500) throw unprocessable('A Focus NFe está fora do ar agora. Tente de novo em instantes.', 'fiscal_unreachable');
  if (res.status !== 404 && res.status !== 200) throw unprocessable(focusErrorText(focusJson(res)), 'fiscal_bad_token');
}

const companyData = (r: any): FocusCompanyData => ({
  legal_name: r.legal_name, trade_name: r.trade_name, cnpj: r.cnpj, state_reg: r.state_reg, city_reg: r.city_reg,
  tax_regime: r.tax_regime, email: r.email, phone: r.phone, zip: r.zip, street: r.street, street_number: r.street_number,
  complement: r.complement, district: r.district, city: r.city, uf: r.uf, series: r.series, next_number: r.next_number,
});

function fiscalView(r: any, deps: Deps) {
  const now = Date.now();
  const until = r.cert_valid_until ? new Date(r.cert_valid_until) : null;
  return {
    mode: r.mode as 'platform' | 'own',
    provider: r.provider, environment: r.environment, cnpj: r.cnpj, uf: r.uf, regime: r.regime, icmsCode: r.icms_code,
    pisCofinsCst: r.pis_cofins_cst, pisBp: r.pis_bp, cofinsBp: r.cofins_bp, nature: r.nature, tokenHint: r.token_hint, updatedAt: r.updated_at,
    company: {
      legalName: r.legal_name, tradeName: r.trade_name, stateReg: r.state_reg, cityReg: r.city_reg, taxRegime: r.tax_regime,
      email: r.email, phone: r.phone, zip: r.zip, street: r.street, number: r.street_number, complement: r.complement,
      district: r.district, city: r.city, series: r.series, nextNumber: r.next_number,
    },
    certificate: until ? {
      cnpj: r.cert_cnpj, holder: r.cert_holder, validFrom: r.cert_valid_from, validUntil: until,
      daysLeft: Math.ceil((until.getTime() - now) / 86_400_000), expired: until.getTime() <= now, uploadedAt: r.cert_uploaded_at,
    } : null,
    focus: {
      registered: !!r.focus_company_id,
      tokens: { homologacao: !!r.token_homolog_enc, producao: !!r.token_prod_enc },
      autoUpdate: Object.keys(r.hook_ids ?? {}).length > 0,
      syncedAt: r.synced_at,
    },
    homologOkAt: r.homolog_ok_at,
    terms: { version: r.terms_version, acceptedAt: r.terms_accepted_at, current: r.terms_version === TERMS_VERSION },
    webhookUrl: !!hookUrl(deps),
  };
}

/** Endereço do aviso automático; só https (a Focus não chama localhost). */
function hookUrl(deps: Deps): string | null {
  const url = deps.config.FOCUS_WEBHOOK_URL ?? `${deps.config.APP_PUBLIC_URL.replace(/\/+$/, '')}/api/webhooks/focus`;
  return url.startsWith('https://') ? url : null;
}

const resellerOff = () => new AppError(503, 'focus_reseller_off',
  'A conta do Lever na Focus NFe ainda não foi ligada no servidor. Use a opção avançada (token da sua conta) ou fale com o suporte.');

/** Chamada à API de Empresas com o token de revenda (sempre no endereço de produção). */
async function resellerCall(deps: Deps, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) {
  const token = deps.config.FOCUS_RESELLER_TOKEN;
  if (!token) throw resellerOff();
  try {
    return await focusOf(deps).send({ env: 'producao', token, method, path, body });
  } catch {
    throw unprocessable('Não foi possível falar com a Focus NFe agora. Tente de novo em instantes.', 'fiscal_unreachable');
  }
}

function focusFailure(res: { status: number; body: Buffer; contentType: string }, what: string): never {
  if (res.status === 401 || res.status === 403) {
    throw new AppError(503, 'focus_reseller_rejected', 'A Focus NFe recusou a conta do Lever. Fale com o suporte.');
  }
  if (res.status >= 500) throw unprocessable('A Focus NFe está fora do ar agora. Tente de novo em instantes.', 'fiscal_unreachable');
  throw unprocessable(`A Focus NFe recusou ${what}. ${focusErrorText(focusJson(res))}`.slice(0, 2000), 'focus_rejected');
}

/** Cria o aviso automático nos dois ambientes (o que falhar, a consulta manual cobre). */
async function createHooks(deps: Deps, cnpj: string, tokens: Record<FocusEnv, string | null>) {
  const url = hookUrl(deps);
  if (!url) return { secretHash: null, ids: {} as Record<string, string> };
  const secret = randomBytes(32).toString('hex');
  const ids: Record<string, string> = {};
  for (const env of ['homologacao', 'producao'] as const) {
    const token = tokens[env];
    if (!token) continue;
    try {
      const res = await focusOf(deps).send({ env, token, method: 'POST', path: '/v2/hooks', body: { cnpj, event: 'nfe', url, authorization: secret } });
      const id = focusJson(res).id;
      if (res.status < 300 && id !== undefined && id !== null) ids[env] = String(id).slice(0, 60);
    } catch {
      /* sem aviso automático neste ambiente: o botão Atualizar do pedido continua valendo */
    }
  }
  return { secretHash: Object.keys(ids).length ? sha256(secret) : null, ids };
}

async function removeHooks(deps: Deps, tokens: Record<FocusEnv, string | null>, ids: Record<string, string>) {
  for (const [env, id] of Object.entries(ids ?? {})) {
    const token = tokens[env as FocusEnv];
    if (!token || !/^[A-Za-z0-9_-]{1,60}$/.test(id)) continue;
    await focusOf(deps).send({ env: env as FocusEnv, token, method: 'DELETE', path: `/v2/hooks/${id}` }).catch(() => undefined);
  }
}

export async function fiscalRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/fiscal/settings', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      const r = (await c.query('SELECT * FROM tenant_fiscal')).rows[0];
      const usage = (await c.query(
        // notas de verdade emitidas pelo emissor no mês (a Focus cobra por nota)
        `SELECT count(*)::int AS notes FROM orders WHERE nf_env = 'producao' AND nf_status = 'issued' AND nf_sent_at >= date_trunc('month', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'`,
      )).rows[0];
      return {
        serverReady: !!deps.config.CHANNEL_SECRETS_KEY,
        platformReady: !!deps.config.CHANNEL_SECRETS_KEY && !!deps.config.FOCUS_RESELLER_TOKEN,
        termsVersion: TERMS_VERSION,
        configured: !!r && (r.mode === 'own' || !!r.token_homolog_enc),
        settings: r ? fiscalView(r, deps) : null,
        usage: { month: usage.notes },
      };
    });
  });

  /** Opção avançada: conecta ou altera com o token da própria conta. Token novo (ou troca de ambiente) é conferido na Focus. */
  app.put('/fiscal/settings', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    const key = requireFiscalKey(deps);
    const b = settingsBody.parse(req.body);
    const current = await db.withAuth(a, async (c) => (await c.query('SELECT mode, environment, token_enc FROM tenant_fiscal')).rows[0]);
    const currentToken = current?.token_enc ? openSecret(current.token_enc, key) : null;
    if (!b.token && !currentToken) throw unprocessable('Informe o token da Focus NFe', 'secret_required');
    const token = b.token ?? currentToken!;
    if (b.token || current?.mode !== 'own' || current?.environment !== b.environment) await checkToken(focusOf(deps), b.environment, token);
    return db.withAuth(a, async (c) => {
      await c.query(
        `INSERT INTO tenant_fiscal (tenant_id, mode, environment, token_enc, token_hint, cnpj, uf, regime, icms_code, pis_cofins_cst, pis_bp, cofins_bp, nature, updated_by)
         VALUES ($1,'own',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (tenant_id) DO UPDATE SET mode = 'own', environment = EXCLUDED.environment, token_enc = EXCLUDED.token_enc, token_hint = EXCLUDED.token_hint,
           cnpj = EXCLUDED.cnpj, uf = EXCLUDED.uf, regime = EXCLUDED.regime, icms_code = EXCLUDED.icms_code, pis_cofins_cst = EXCLUDED.pis_cofins_cst,
           pis_bp = EXCLUDED.pis_bp, cofins_bp = EXCLUDED.cofins_bp, nature = EXCLUDED.nature, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [a.tenantId, b.environment, sealSecret(token, key), secretHint(token), b.cnpj, b.uf, b.regime, b.icmsCode, b.pisCofinsCst,
          b.pisBp, b.cofinsBp, b.nature, a.userId],
      );
      // o token nunca entra na auditoria
      const { token: _t, ...settings } = b;
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'fiscal.saved', targetType: 'fiscal', targetId: 'focusnfe',
        metadata: { ...settings, mode: 'own', tokenChanged: !!b.token }, ip: req.ip });
      return { ok: true };
    });
  });

  /** Conta do Lever, passos 1 e 3: dados fiscais e numeração. Já cadastrada na Focus, a alteração vai para lá antes. */
  app.put('/fiscal/company', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    requireFiscalKey(deps);
    const b = companyBody.parse(req.body);
    const cur = await db.withAuth(a, async (c) => (await c.query('SELECT * FROM tenant_fiscal')).rows[0]);
    if (cur?.focus_company_id && cur.cnpj !== b.cnpj) {
      throw conflict('O CNPJ já está cadastrado na Focus com o certificado. Para emitir por outro CNPJ, fale com o suporte.', 'cnpj_locked');
    }
    const data: FocusCompanyData = {
      legal_name: b.legalName, trade_name: b.tradeName, cnpj: b.cnpj, state_reg: b.stateReg, city_reg: b.cityReg, tax_regime: b.taxRegime,
      email: b.email, phone: b.phone, zip: b.zip, street: b.street, street_number: b.number, complement: b.complement, district: b.district,
      city: b.city, uf: b.uf, series: b.series, next_number: b.nextNumber ?? null,
    };
    if (cur?.focus_company_id) {
      const res = await resellerCall(deps, 'PUT', `/v2/empresas/${cur.focus_company_id}`, focusCompanyBody(data));
      if (res.status >= 300) focusFailure(res, 'os dados da empresa');
    }
    return db.withAuth(a, async (c) => {
      await c.query(
        `INSERT INTO tenant_fiscal (tenant_id, mode, environment, cnpj, uf, regime, icms_code, pis_cofins_cst, pis_bp, cofins_bp, nature,
                                    legal_name, trade_name, state_reg, city_reg, tax_regime, email, phone, zip, street, street_number, complement,
                                    district, city, series, next_number, updated_by, synced_at)
         VALUES ($1,'platform','homologacao',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
         ON CONFLICT (tenant_id) DO UPDATE SET mode = 'platform',
           -- voltando da opção avançada, recomeça em homologação até a nota de teste pela conta do Lever
           environment = CASE WHEN tenant_fiscal.mode = 'platform' THEN tenant_fiscal.environment ELSE 'homologacao' END,
           cnpj = EXCLUDED.cnpj, uf = EXCLUDED.uf, regime = EXCLUDED.regime, icms_code = EXCLUDED.icms_code, pis_cofins_cst = EXCLUDED.pis_cofins_cst,
           pis_bp = EXCLUDED.pis_bp, cofins_bp = EXCLUDED.cofins_bp, nature = EXCLUDED.nature, legal_name = EXCLUDED.legal_name,
           trade_name = EXCLUDED.trade_name, state_reg = EXCLUDED.state_reg, city_reg = EXCLUDED.city_reg, tax_regime = EXCLUDED.tax_regime,
           email = EXCLUDED.email, phone = EXCLUDED.phone, zip = EXCLUDED.zip, street = EXCLUDED.street, street_number = EXCLUDED.street_number,
           complement = EXCLUDED.complement, district = EXCLUDED.district, city = EXCLUDED.city, series = EXCLUDED.series,
           next_number = EXCLUDED.next_number, updated_by = EXCLUDED.updated_by, synced_at = coalesce(EXCLUDED.synced_at, tenant_fiscal.synced_at), updated_at = now()`,
        [a.tenantId, b.cnpj, b.uf, b.regime, b.icmsCode, b.pisCofinsCst, b.pisBp, b.cofinsBp, b.nature, b.legalName, b.tradeName, b.stateReg,
          b.cityReg, b.taxRegime, b.email, b.phone, b.zip, b.street, b.number, b.complement, b.district, b.city, b.series, b.nextNumber ?? null,
          a.userId, cur?.focus_company_id ? new Date() : null],
      );
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'fiscal.company_saved', targetType: 'fiscal', targetId: 'focusnfe',
        metadata: { cnpj: b.cnpj, uf: b.uf, taxRegime: b.taxRegime, series: b.series, nextNumber: b.nextNumber ?? null, syncedToFocus: !!cur?.focus_company_id }, ip: req.ip });
      return { ok: true };
    });
  });

  /**
   * Conta do Lever, passo 2: certificado A1. Arquivo e senha ficam só na memória desta
   * requisição e vão direto para a Focus; nunca são gravados, logados ou auditados.
   */
  app.post('/fiscal/certificate', { preHandler: guard(deps, 'admin'), bodyLimit: 400_000 }, async (req) => {
    const a = authOf(req);
    const key = requireFiscalKey(deps);
    if (!deps.config.FOCUS_RESELLER_TOKEN) throw resellerOff();
    const b = certBody.parse(req.body);
    if (b.termsVersion !== TERMS_VERSION) throw unprocessable('O termo de autorização mudou. Recarregue a página e leia o termo novo.', 'terms_outdated');
    // tentativas de senha (da conta e do certificado) contadas por pessoa
    await throttle(db.app, [{ key: `fiscal-cert:${a.userId}`, max: 20, windowSeconds: 3600 }]);
    const hash = (await db.withAnon(async (c) => (await c.query('SELECT password_hash FROM auth_login_lookup($1) WHERE user_id = $2', [a.email, a.userId])).rows[0]))?.password_hash;
    if (!(await verifyPassword(b.accountPassword, hash ?? null))) throw unprocessable('A senha da sua conta no Lever não confere.', 'account_password');

    const cur = await db.withAuth(a, async (c) => (await c.query('SELECT * FROM tenant_fiscal')).rows[0]);
    if (!cur || cur.mode !== 'platform' || !cur.legal_name) throw unprocessable('Preencha e salve os dados fiscais da empresa antes de enviar o certificado.', 'company_required');

    let info;
    try {
      info = inspectCertificate(b.file, b.password);
    } catch (e) {
      if (e instanceof CertificateError) throw unprocessable(e.message, e.code);
      throw e;
    }
    // e-CNPJ da própria empresa (ou da matriz, mesma raiz de 8 dígitos, que a SEFAZ aceita para as filiais)
    if (info.cnpj !== cur.cnpj && info.cnpj.slice(0, 8) !== cur.cnpj.slice(0, 8)) {
      throw unprocessable(`O certificado é do CNPJ ${info.cnpj.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5')}, diferente do CNPJ da empresa no Lever.`, 'cert_cnpj_mismatch');
    }

    const body = focusCompanyBody(companyData(cur), { base64: b.file.replace(/^data:[^,]*,/, '').replace(/\s+/g, ''), password: b.password });
    // já cadastrada na revenda (ex.: envio anterior que não chegou a ser gravado aqui)? altera em vez de criar outra
    let companyId: string | null = cur.focus_company_id;
    if (!companyId) {
      const found = await resellerCall(deps, 'GET', `/v2/empresas?cnpj=${cur.cnpj}`);
      if (found.status < 300) {
        let list: unknown = null;
        try { list = JSON.parse(found.body.toString('utf8')); } catch { /* lista ilegível: cria */ }
        companyId = focusCompanyInList(list, cur.cnpj)?.id ?? null;
      }
    }
    const res = companyId
      ? await resellerCall(deps, 'PUT', `/v2/empresas/${companyId}`, body)
      : await resellerCall(deps, 'POST', '/v2/empresas', body);
    if (res.status >= 300) focusFailure(res, 'o certificado');
    let company = focusCompanyOf(focusJson(res));
    if (company && (!company.tokenHomolog || !company.tokenProd)) {
      const again = await resellerCall(deps, 'GET', `/v2/empresas/${company.id}`);
      if (again.status < 300) company = focusCompanyOf(focusJson(again)) ?? company;
    }
    if (!company) throw unprocessable('A Focus NFe não devolveu o cadastro da empresa. Tente de novo em instantes.', 'focus_rejected');
    const tokens = {
      homologacao: company.tokenHomolog ?? (cur.token_homolog_enc ? openSecret(cur.token_homolog_enc, key) : null),
      producao: company.tokenProd ?? (cur.token_prod_enc ? openSecret(cur.token_prod_enc, key) : null),
    };

    // aviso automático: refeito com segredo novo a cada certificado
    await removeHooks(deps, tokens, cur.hook_ids);
    const hooks = await createHooks(deps, cur.cnpj, tokens);

    return db.withAuth(a, async (c) => {
      await c.query(
        `UPDATE tenant_fiscal SET focus_company_id = $1, token_homolog_enc = $2, token_prod_enc = $3,
                cert_cnpj = $4, cert_holder = $5, cert_valid_from = $6, cert_valid_until = $7, cert_uploaded_at = now(), cert_uploaded_by = $8,
                cert_alert_days = NULL, terms_version = $9, terms_accepted_at = now(), terms_accepted_by = $8,
                hook_secret_hash = $10, hook_ids = $11, synced_at = now(), updated_by = $8, updated_at = now()`,
        [company!.id, tokens.homologacao ? sealSecret(tokens.homologacao, key) : null, tokens.producao ? sealSecret(tokens.producao, key) : null,
          info.cnpj, info.holder, info.validFrom, company!.certValidUntil ?? info.validUntil, a.userId, TERMS_VERSION,
          hooks.secretHash, JSON.stringify(hooks.ids)],
      );
      // só o que identifica o certificado: nada do arquivo, da senha ou dos tokens
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'fiscal.certificate_sent', targetType: 'fiscal', targetId: 'focusnfe',
        metadata: { certCnpj: info.cnpj, holder: info.holder, validUntil: info.validUntil.toISOString(), focusCompanyId: company!.id,
          newCompany: !companyId, termsVersion: TERMS_VERSION, autoUpdate: Object.keys(hooks.ids) }, ip: req.ip });
      const r = (await c.query('SELECT * FROM tenant_fiscal')).rows[0];
      return { ok: true, settings: fiscalView(r, deps) };
    });
  });

  /** Conta do Lever, passo 5: produção só depois de uma nota de teste autorizada. Voltar para homologação é livre. */
  app.post('/fiscal/environment', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    const { environment } = z.object({ environment: z.enum(['homologacao', 'producao']) }).strict().parse(req.body);
    return db.withAuth(a, async (c) => {
      const r = (await c.query('SELECT mode, homolog_ok_at, token_prod_enc, cert_valid_until FROM tenant_fiscal FOR UPDATE')).rows[0];
      if (!r) throw notFound('Emissor não conectado');
      if (r.mode !== 'platform') throw unprocessable('Na opção avançada o ambiente muda junto com o token, em Salvar.', 'own_mode');
      if (environment === 'producao') {
        if (!r.homolog_ok_at) throw conflict('Emita e veja autorizada uma nota de teste em homologação antes de ativar a produção.', 'homolog_required');
        if (!r.token_prod_enc) throw conflict('A Focus ainda não liberou o token de produção. Envie o certificado de novo ou fale com o suporte.', 'prod_token_missing');
        if (r.cert_valid_until && new Date(r.cert_valid_until).getTime() <= Date.now()) throw conflict('O certificado venceu. Envie o certificado renovado.', 'cert_expired');
      }
      await c.query('UPDATE tenant_fiscal SET environment = $1, updated_by = $2, updated_at = now()', [environment, a.userId]);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'fiscal.environment', targetType: 'fiscal', targetId: 'focusnfe',
        metadata: { environment }, ip: req.ip });
      return { ok: true };
    });
  });

  app.delete('/fiscal/settings', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      const r = (await c.query('SELECT mode, focus_company_id FROM tenant_fiscal FOR UPDATE')).rows[0];
      if (!r) throw notFound('Emissor não conectado');
      // cadastrada na conta do Lever, a empresa fica: a Focus guarda as notas (XML e DANFE) e o histórico
      if (r.mode === 'platform' && r.focus_company_id) {
        throw conflict('A empresa já está cadastrada na Focus pela conta do Lever e as notas ficam guardadas lá. Para encerrar, fale com o suporte.', 'fiscal_registered');
      }
      await c.query('DELETE FROM tenant_fiscal');
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'fiscal.removed', targetType: 'fiscal', targetId: 'focusnfe', ip: req.ip });
      return { ok: true };
    });
  });
}

/**
 * Alertas de vencimento do certificado (worker, de hora em hora): 30, 15 e 7 dias antes e no
 * vencimento, uma vez cada, para proprietário e administradores. Certificado novo zera.
 */
export async function fiscalCertAlerts(deps: Deps, now = new Date()) {
  return deps.db.withPlatform(async (c) => {
    const rows = (await c.query(
      `SELECT tenant_id, cert_valid_until, cert_alert_days FROM tenant_fiscal
        WHERE mode = 'platform' AND cert_valid_until IS NOT NULL AND cert_valid_until < $1::timestamptz + interval '31 days'`,
      [now],
    )).rows as { tenant_id: string; cert_valid_until: Date; cert_alert_days: number | null }[];
    let sent = 0;
    for (const r of rows) {
      const days = Math.ceil((r.cert_valid_until.getTime() - now.getTime()) / 86_400_000);
      const level = [...CERT_ALERT_DAYS].reverse().find((d) => days <= d);
      if (level === undefined || (r.cert_alert_days !== null && r.cert_alert_days <= level)) continue;
      const date = r.cert_valid_until.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
      const title = level === 0 ? 'Certificado digital vencido: a emissão de NF-e parou' : `Certificado digital vence em ${Math.max(days, 1)} dia${days === 1 ? '' : 's'}`;
      const body = level === 0
        ? `O certificado A1 da empresa venceu em ${date}. Envie o certificado renovado em Fiscal › Emissor de NF-e para voltar a emitir notas.`
        : `O certificado A1 da empresa vence em ${date}. Renove com a sua certificadora e envie o arquivo novo em Fiscal › Emissor de NF-e.`;
      const upd = await c.query(
        'UPDATE tenant_fiscal SET cert_alert_days = $2 WHERE tenant_id = $1 AND (cert_alert_days IS NULL OR cert_alert_days > $2)',
        [r.tenant_id, level],
      );
      if (!upd.rowCount) continue;
      const users = (await c.query("SELECT id FROM users WHERE tenant_id = $1 AND active AND role IN ('owner', 'admin')", [r.tenant_id])).rows;
      for (const u of users) {
        await c.query('INSERT INTO notifications (tenant_id, user_id, title, body) VALUES ($1, $2, $3, $4)', [r.tenant_id, u.id, title, body]);
      }
      sent++;
    }
    return sent;
  });
}
