/**
 * Emissor de NF-e da empresa (Lever Gestão › Fiscal › Emissor de NF-e, migration 060).
 *
 * Proprietário e administrador conectam a conta da Focus NFe: token (cifrado; nunca volta para
 * a tela, só o final), ambiente, CNPJ/UF do emitente, regime e códigos de tributação padrão.
 * O certificado digital A1 fica na própria Focus (enviado no painel deles), não aqui.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf } from '../auth/guards.js';
import { notFound, unprocessable, AppError } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { openSecret, sealSecret, secretHint } from '../lib/secretbox.js';
import { focusErrorText, focusJson, realFocusTransport, type FocusEnv, type FocusTransport } from '../lib/focusnfe.js';
import { ICMS_CODES, PIS_COFINS_CODES, type FiscalSettings } from '../lib/nfe-payload.js';
import { guard } from './common.js';

const UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'] as const;

const bp = z.number().int().min(0).max(10000);
const settingsBody = z.object({
  token: z.string().trim().min(8).max(200).optional(),
  environment: z.enum(['homologacao', 'producao']),
  cnpj: z.string().transform((v) => v.replace(/\D/g, '')).refine((v) => /^[0-9]{14}$/.test(v), 'CNPJ do emitente tem 14 dígitos'),
  uf: z.string().trim().toUpperCase().pipe(z.enum(UFS)),
  regime: z.enum(['simples', 'normal']),
  icmsCode: z.string().trim(),
  pisCofinsCst: z.string().trim().refine((v) => PIS_COFINS_CODES.includes(v), 'CST de PIS/COFINS não aceito'),
  pisBp: bp.default(0),
  cofinsBp: bp.default(0),
  nature: z.string().trim().min(1).max(60).default('Venda de mercadoria'),
}).strict().superRefine((b, ctx) => {
  if (!ICMS_CODES[b.regime].includes(b.icmsCode)) {
    ctx.addIssue({ code: 'custom', path: ['icmsCode'], message: `Para este regime use ${ICMS_CODES[b.regime].join(', ')}` });
  }
});

export class FiscalNotConfigured extends AppError {
  constructor() { super(422, 'fiscal_not_configured', 'Conecte o emissor de NF-e (Fiscal › Emissor de NF-e) antes de emitir.'); }
}

export function requireFiscalKey(deps: Deps): string {
  const k = deps.config.CHANNEL_SECRETS_KEY;
  if (!k) throw new AppError(503, 'fiscal_unavailable', 'O servidor ainda não tem a chave para guardar o token do emissor (CHANNEL_SECRETS_KEY).');
  return k;
}

export function focusOf(deps: Deps): FocusTransport {
  return deps.focus ?? realFocusTransport;
}

export interface FiscalAccount { settings: FiscalSettings; token: string }

/** Lê a conta do emissor (decifra o token; só no servidor). null = não conectado. */
export async function loadFiscal(c: Client, key: string): Promise<FiscalAccount | null> {
  const r = (await c.query('SELECT * FROM tenant_fiscal')).rows[0];
  if (!r) return null;
  return {
    token: openSecret(r.token_enc, key),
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

export async function fiscalRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/fiscal/settings', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      const r = (await c.query('SELECT * FROM tenant_fiscal')).rows[0];
      return {
        serverReady: !!deps.config.CHANNEL_SECRETS_KEY,
        configured: !!r,
        settings: r ? {
          provider: r.provider, environment: r.environment, cnpj: r.cnpj, uf: r.uf, regime: r.regime, icmsCode: r.icms_code,
          pisCofinsCst: r.pis_cofins_cst, pisBp: r.pis_bp, cofinsBp: r.cofins_bp, nature: r.nature, tokenHint: r.token_hint, updatedAt: r.updated_at,
        } : null,
      };
    });
  });

  /** Conecta ou altera. Token novo (ou troca de ambiente) é conferido na Focus antes de gravar. */
  app.put('/fiscal/settings', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    const key = requireFiscalKey(deps);
    const b = settingsBody.parse(req.body);
    const current = await db.withAuth(a, (c) => loadFiscal(c, key));
    if (!b.token && !current) throw unprocessable('Informe o token da Focus NFe', 'secret_required');
    const token = b.token ?? current!.token;
    if (b.token || current?.settings.environment !== b.environment) await checkToken(focusOf(deps), b.environment, token);
    return db.withAuth(a, async (c) => {
      await c.query(
        `INSERT INTO tenant_fiscal (tenant_id, environment, token_enc, token_hint, cnpj, uf, regime, icms_code, pis_cofins_cst, pis_bp, cofins_bp, nature, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (tenant_id) DO UPDATE SET environment = EXCLUDED.environment, token_enc = EXCLUDED.token_enc, token_hint = EXCLUDED.token_hint,
           cnpj = EXCLUDED.cnpj, uf = EXCLUDED.uf, regime = EXCLUDED.regime, icms_code = EXCLUDED.icms_code, pis_cofins_cst = EXCLUDED.pis_cofins_cst,
           pis_bp = EXCLUDED.pis_bp, cofins_bp = EXCLUDED.cofins_bp, nature = EXCLUDED.nature, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [a.tenantId, b.environment, sealSecret(token, key), secretHint(token), b.cnpj, b.uf, b.regime, b.icmsCode, b.pisCofinsCst,
          b.pisBp, b.cofinsBp, b.nature, a.userId],
      );
      // o token nunca entra na auditoria
      const { token: _t, ...settings } = b;
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'fiscal.saved', targetType: 'fiscal', targetId: 'focusnfe',
        metadata: { ...settings, tokenChanged: !!b.token }, ip: req.ip });
      return { ok: true };
    });
  });

  app.delete('/fiscal/settings', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      const r = await c.query('DELETE FROM tenant_fiscal RETURNING tenant_id');
      if (!r.rowCount) throw notFound('Emissor não conectado');
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'fiscal.removed', targetType: 'fiscal', targetId: 'focusnfe', ip: req.ip });
      return { ok: true };
    });
  });
}
