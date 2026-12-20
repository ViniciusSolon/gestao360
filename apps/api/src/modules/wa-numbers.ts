import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { normalizeBrPhone } from '../lib/phone.js';
import { openSecret, sealSecret, secretHint } from '../lib/secretbox.js';
import { ProviderError, type EvoStatus, type WhatsAppCreds } from '../messaging/providers.js';
import { requireChannelKey } from './channels.js';
import { emitConnectionLost } from '../automation/triggers.js';
import { guard, idParam, params } from './common.js';

/**
 * Vários números de WhatsApp (API oficial da Meta) por empresa.
 * Cada conversa acontece num número (wa_conversations.number_id); a resposta sai pelo mesmo
 * número. O principal é usado nas campanhas e quando ninguém escolhe outro.
 */

/** Números por empresa (evita lista sem fim e abuso). */
export const MAX_WA_NUMBERS = 20;

export interface WaCreds { numberId: string; creds: WhatsAppCreds; language: string }

/** Algum número conectado (com token)? Na sessão do usuário (RLS) ou com `tenantId` no worker. */
export async function waConnected(c: Client, tenantId?: string) {
  return !!(await c.query(
    `SELECT 1 FROM wa_numbers WHERE secret_enc IS NOT NULL${tenantId ? ' AND tenant_id = $1' : ''} LIMIT 1`,
    tenantId ? [tenantId] : [],
  )).rowCount;
}

/**
 * Número usado quando ninguém escolhe: o principal, se conectado; senão o primeiro conectado.
 * Só números da empresa: o de um vendedor nunca é usado no lugar do principal.
 */
export async function defaultNumberId(c: Client, tenantId: string): Promise<string | null> {
  return (await c.query(
    // o QR Code (não oficial) nunca é o principal; só é usado sem nenhum número oficial conectado
    `SELECT id FROM wa_numbers WHERE tenant_id = $1 AND secret_enc IS NOT NULL AND owner_user_id IS NULL
      ORDER BY is_default DESC, (provider = 'meta') DESC, created_at LIMIT 1`,
    [tenantId],
  )).rows[0]?.id ?? null;
}

/**
 * Credenciais (decifradas, só no servidor) de um número. Sem `numberId`, o número padrão.
 * null = número desconectado ou inexistente.
 */
export async function loadWaCreds(c: Client, tenantId: string, numberId: string | null | undefined, key: string): Promise<WaCreds | null> {
  const id = numberId ?? (await defaultNumberId(c, tenantId));
  if (!id) return null;
  const r = (await c.query(
    'SELECT id, provider, evo_instance, phone_number_id, default_language, secret_enc FROM wa_numbers WHERE tenant_id = $1 AND id = $2 AND secret_enc IS NOT NULL',
    [tenantId, id],
  )).rows[0];
  if (!r) return null;
  const creds: WhatsAppCreds = r.provider === 'evolution'
    ? { provider: 'evolution', instance: r.evo_instance, accessToken: openSecret(r.secret_enc, key), phoneNumberId: '' }
    : { accessToken: openSecret(r.secret_enc, key), phoneNumberId: r.phone_number_id };
  return { numberId: r.id, creds, language: r.default_language };
}

/**
 * Conversa de saída com um contato (botões de WhatsApp, proposta, LeverAI). Sem número escolhido,
 * continua na conversa mais recente com esse telefone num número conectado; senão abre no padrão.
 * Devolve null se a conversa existe mas a pessoa não a enxerga (é de outro vendedor).
 */
export async function ensureOutboundConversation(
  c: Client, a: TenantAuth,
  o: { phone: string; name: string | null; leadId: string | null; assignee: string | null; numberId?: string | null },
): Promise<{ id: string; assigned_to: string | null; last_inbound_at: string | null; window_open: boolean } | null> {
  let numberId = o.numberId ?? null;
  // Vendedor: só os números liberados para ele em Gestão de acesso (migration 052)
  const seller = a.role === 'seller';
  const canUse = seller ? `AND ${sellerCanUseSql('n', '$3')}` : '';
  if (numberId) {
    const n = (await c.query(
      `SELECT n.secret_enc IS NOT NULL AS connected, ${seller ? sellerCanUseSql('n', '$2') : 'true'} AS allowed FROM wa_numbers n WHERE n.id = $1`,
      seller ? [numberId, a.userId] : [numberId],
    )).rows[0];
    if (!n?.connected) throw unprocessable('Este número está desconectado. Escolha outro em Canais de atendimento.', 'number_disconnected');
    if (!n.allowed) throw forbidden('Este número não está liberado para você. Peça ao administrador em Gestão de acesso.');
  } else {
    numberId = (await c.query(
      `SELECT w.number_id FROM wa_conversations w JOIN wa_numbers n ON n.id = w.number_id AND n.secret_enc IS NOT NULL
        WHERE w.tenant_id = $1 AND w.phone = $2 ${canUse} ORDER BY w.last_message_at DESC NULLS LAST, w.created_at DESC LIMIT 1`,
      seller ? [a.tenantId, o.phone, a.userId] : [a.tenantId, o.phone],
    )).rows[0]?.number_id
      // o vendedor com número próprio conversa por ele
      ?? (seller ? await ownNumberId(c, a) : null)
      ?? (seller ? await sellerCompanyNumberId(c, a) : await defaultNumberId(c, a.tenantId));
    if (!numberId) {
      if (seller && (await defaultNumberId(c, a.tenantId))) {
        throw unprocessable('Nenhum número de WhatsApp está liberado para você. Peça ao administrador em Gestão de acesso.', 'no_number_allowed');
      }
      throw unprocessable('Conecte o WhatsApp da empresa em Canais de atendimento', 'channel_not_configured');
    }
  }
  // número de um vendedor: a conversa fica com ele (outro vendedor não enxerga esse número)
  const owner = await numberOwner(c, numberId);
  let assignee = o.assignee;
  if (owner && assignee !== owner && (!assignee || (await c.query(`SELECT 1 FROM users WHERE id = $1 AND role = 'seller'`, [assignee])).rowCount)) assignee = owner;
  await c.query(
    `INSERT INTO wa_conversations (tenant_id, number_id, phone, contact_name, lead_id, assigned_to) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, number_id, phone) DO NOTHING`,
    [a.tenantId, numberId, o.phone, o.name ? o.name.slice(0, 120) : null, o.leadId, assignee],
  );
  return (await c.query(
    `SELECT w.id, w.assigned_to, w.last_inbound_at, ${windowOpenSql('w', 'n')} AS window_open
       FROM wa_conversations w JOIN wa_numbers n ON n.id = w.number_id WHERE w.tenant_id = $1 AND w.number_id = $2 AND w.phone = $3`,
    [a.tenantId, numberId, o.phone],
  )).rows[0] ?? null;
}

/**
 * O vendedor pode usar este número? (migration 052) O número próprio sempre; o da empresa, se
 * estiver liberado para todos os vendedores ou para ele. `u` é o parâmetro SQL do usuário.
 */
export const sellerCanUseSql = (n: string, u: string) =>
  `(${n}.owner_user_id = ${u} OR (${n}.owner_user_id IS NULL AND (NOT ${n}.sellers_restricted
     OR EXISTS (SELECT 1 FROM wa_number_sellers ws WHERE ws.number_id = ${n}.id AND ws.user_id = ${u}))))`;

/** Dono (vendedor) do número; null = número da empresa. */
export async function numberOwner(c: Client, numberId: string): Promise<string | null> {
  return (await c.query('SELECT owner_user_id FROM wa_numbers WHERE id = $1', [numberId])).rows[0]?.owner_user_id ?? null;
}
/** Número da empresa para conversa nova do vendedor: o principal, se liberado; senão o primeiro liberado. */
async function sellerCompanyNumberId(c: Client, a: TenantAuth): Promise<string | null> {
  return (await c.query(
    `SELECT n.id FROM wa_numbers n WHERE n.tenant_id = $1 AND n.secret_enc IS NOT NULL AND n.owner_user_id IS NULL AND ${sellerCanUseSql('n', '$2')}
      ORDER BY n.is_default DESC, (n.provider = 'meta') DESC, n.created_at LIMIT 1`,
    [a.tenantId, a.userId],
  )).rows[0]?.id ?? null;
}

async function ownNumberId(c: Client, a: TenantAuth): Promise<string | null> {
  return (await c.query(
    'SELECT id FROM wa_numbers WHERE owner_user_id = $1 AND secret_enc IS NOT NULL ORDER BY (provider = \'meta\') DESC, created_at LIMIT 1', [a.userId],
  )).rows[0]?.id ?? null;
}

/**
 * Pode mandar texto livre? Na Meta, só até 24 h depois da última mensagem do cliente. No
 * número não oficial (QR Code) essa regra não existe.
 */
export const windowOpenSql = (conv: string, num: string) =>
  `(${conv}.last_inbound_at > now() - interval '24 hours' OR coalesce(${num}.provider = 'evolution', false))`;

/** Administrador cadastra para um vendedor: o número fica vinculado a ele. */
const ownerField = z.string().uuid().optional().nullable();
const unofficialBody = z.object({
  label: z.string().trim().max(60).optional().nullable().transform((v) => v || null),
  ownerUserId: ownerField,
  /** O dono marcou "Entendo e aceito os riscos" */
  acceptRisk: z.literal(true, { message: 'É preciso aceitar o termo de risco' }),
});
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const token = z.string().trim().min(8).max(2000);
const wabaId = z.string().trim().regex(/^\d{5,30}$/, 'ID da conta do WhatsApp (WABA): só números');
const numberBody = z.object({
  /** Conta do WhatsApp Business (opcional): serve para sincronizar os modelos da Meta */
  wabaId: wabaId.optional().nullable().or(z.literal('').transform(() => null)),
  label: z.string().trim().max(60).optional().nullable().transform((v) => v || null),
  phoneNumberId: z.string().trim().regex(/^\d{5,30}$/, 'ID do número: só números, como aparece no painel da Meta'),
  defaultLanguage: z.string().trim().regex(/^[a-z]{2}(_[A-Z]{2})?$/, 'Ex.: pt_BR').default('pt_BR'),
  accessToken: token,
  ownerUserId: ownerField,
});
const numberPatch = z.object({
  /** Só administrador: vincula a um vendedor (null = volta para a empresa) */
  ownerUserId: ownerField,
  label: z.string().trim().max(60).optional().nullable().transform((v) => (v === undefined ? undefined : v || null)),
  defaultLanguage: z.string().trim().regex(/^[a-z]{2}(_[A-Z]{2})?$/, 'Ex.: pt_BR').optional(),
  /** Reconectar: token novo (o número desconectado volta a funcionar) */
  accessToken: token.optional(),
  wabaId: wabaId.optional().nullable().or(z.literal('').transform(() => null)),
});
/** "Conectar com a Meta": o que o cadastro incorporado devolveu no navegador. */
const metaBody = z.object({
  code: z.string().trim().min(10).max(2000),
  wabaId,
  phoneNumberId: z.string().trim().regex(/^\d{5,30}$/).optional().nullable(),
  coexistence: z.boolean().default(false),
  label: z.string().trim().max(60).optional().nullable().transform((v) => v || null),
  ownerUserId: ownerField,
});
const testBody = z.object({ to: z.string().trim().min(8).max(30), template: z.string().trim().regex(/^[a-z0-9_]{1,512}$/).optional() });

const PUBLIC_COLS = `id, label, provider, connection, phone_number_id, waba_id, evo_state, risk_accepted_at, default_language, secret_hint, (secret_enc IS NOT NULL) AS connected,
  is_default, display_phone, verified_name, quality, checked_at, check_error, owner_user_id, sellers_restricted,
  (SELECT u.name FROM users u WHERE u.id = owner_user_id) AS owner_name, created_at, updated_at`;

const isAdmin = (a: TenantAuth) => atLeast(a.role, 'admin');

/**
 * Para quem fica o número novo: administrador cadastra para a empresa ou para um vendedor;
 * os demais (vendedor, gerente) só cadastram o próprio número.
 */
async function ownerFor(c: Client, a: TenantAuth, wanted: string | null | undefined): Promise<string | null> {
  if (!isAdmin(a)) {
    if (wanted && wanted !== a.userId) throw forbidden('Você só pode cadastrar o seu próprio número');
    return a.userId;
  }
  if (!wanted) return null;
  if (!(await c.query('SELECT 1 FROM users WHERE id = $1 AND active', [wanted])).rowCount) throw unprocessable('Usuário não encontrado ou inativo', 'invalid_owner');
  return wanted;
}

/** O número existe e quem pede pode mexer nele (administrador: todos; os demais: só os seus). */
async function manageable(c: Client, a: TenantAuth, id: string) {
  const n = (await c.query('SELECT id, owner_user_id FROM wa_numbers WHERE id = $1', [id])).rows[0];
  if (!n) throw notFound('Número não encontrado');
  if (!isAdmin(a) && n.owner_user_id !== a.userId) throw forbidden('Só um administrador pode alterar os números da empresa');
  return n;
}

/**
 * Limite e duplicidade olhando a empresa toda (o vendedor não enxerga os números dos outros).
 * Função do banco presa à empresa da sessão (migration 046): a API pública não tem o banco
 * da plataforma em produção.
 */
async function companyNumbers(deps: Deps, a: TenantAuth, phoneNumberId: string | null) {
  return deps.db.withAuth(a, async (c) => {
    const r = (await c.query('SELECT total, same_id, same_owner FROM wa_numbers_company_stats($1)', [phoneNumberId])).rows[0];
    const same = r.same_id ? { id: r.same_id as string, owner_user_id: r.same_owner as string | null } : undefined;
    return { count: r.total as number, same };
  });
}
const limitError = () => unprocessable(`Limite de ${MAX_WA_NUMBERS} números por empresa`, 'number_limit');

/** O mesmo ID de número não pode estar conectado em duas empresas (o webhook não saberia de quem é). */
async function assertFreeElsewhere(c: Client, phoneNumberId: string) {
  const r = (await c.query('SELECT wa_number_in_use_elsewhere($1) AS x', [phoneNumberId])).rows[0];
  if (r.x) throw conflict('Este número já está conectado em outra conta da Lever 360', 'number_in_use');
}

/** Nome do número na lista: apelido, número exibido ou o ID da Meta. */
export const numberLabelSql = (alias: string) =>
  `coalesce(${alias}.label, CASE WHEN ${alias}.display_phone IS NOT NULL THEN '+' || ${alias}.display_phone END, 'ID ' || ${alias}.phone_number_id, 'WhatsApp (QR Code)')`;

export async function waNumberRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  /** Números (sem segredo): os da empresa e, para o vendedor, os dele. O vendedor escolhe por qual número conversar. */
  app.get('/whatsapp/numbers', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      // vendedor: só os números liberados para ele (Gestão de acesso) e os dele
      const seller = a.role === 'seller';
      const rows = (await c.query(
        `SELECT ${PUBLIC_COLS}, (SELECT count(*)::int FROM wa_conversations w WHERE w.number_id = n.id) AS conversations
           FROM wa_numbers n ${seller ? `WHERE ${sellerCanUseSql('n', '$1')}` : ''} ORDER BY is_default DESC, created_at`,
        seller ? [a.userId] : [],
      )).rows;
      return rows.map((r) => ({ ...r, name: r.label ?? (r.display_phone ? `+${r.display_phone}` : r.phone_number_id ? `ID ${r.phone_number_id}` : 'WhatsApp (QR Code)') }));
    });
  });

  /** Novo número (conexão manual: ID do número + token permanente). O primeiro vira o principal. */
  app.post('/whatsapp/numbers', { preHandler: guard(deps, 'admin') }, async (req, reply) => {
    const a = authOf(req);
    const key = requireChannelKey(deps);
    const b = numberBody.parse(req.body);
    const co = await companyNumbers(deps, a, b.phoneNumberId);
    if (co.same) throw conflict('Este número já está na lista. Use “Reconectar” no cartão dele.', 'number_exists');
    if (co.count >= MAX_WA_NUMBERS) throw limitError();
    const row = await db.withAuth(a, async (c) => {
      await assertFreeElsewhere(c, b.phoneNumberId);
      const owner = await ownerFor(c, a, b.ownerUserId);
      const first = !owner && !(await c.query('SELECT 1 FROM wa_numbers WHERE is_default')).rowCount;
      const r = (await c.query(
        `INSERT INTO wa_numbers (tenant_id, label, phone_number_id, default_language, secret_enc, secret_hint, is_default, created_by, updated_by, waba_id, owner_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10) RETURNING ${PUBLIC_COLS}`,
        [a.tenantId, b.label, b.phoneNumberId, b.defaultLanguage, sealSecret(b.accessToken, key), secretHint(b.accessToken), first, a.userId, b.wabaId ?? null, owner],
      )).rows[0];
      // O token nunca entra na auditoria
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.number_added', targetType: 'wa_number', targetId: r.id,
        metadata: { phoneNumberId: b.phoneNumberId, label: b.label, ownerUserId: owner }, ip: req.ip });
      return r;
    });
    await checkNumber(a, row.id).catch(() => {}); // confere na Meta; falha fica registrada no cartão
    return reply.status(201).send(row);
  });

  app.patch('/whatsapp/numbers/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = numberPatch.parse(req.body);
    const key = b.accessToken ? requireChannelKey(deps) : null;
    if (b.ownerUserId !== undefined && !isAdmin(a)) throw forbidden('Só um administrador muda de quem é o número');
    const cur = await db.withAuth(a, async (c) => {
      await manageable(c, a, id);
      return (await c.query('SELECT phone_number_id, provider, is_default, owner_user_id FROM wa_numbers WHERE id = $1', [id])).rows[0];
    });
    if (cur.provider === 'evolution' && (b.accessToken || b.wabaId)) throw unprocessable('Número por QR Code não usa token nem conta da Meta. Para reconectar, gere um novo QR Code.', 'not_meta');
    await db.withAuth(a, async (c) => {
      if (b.accessToken) await assertFreeElsewhere(c, cur.phone_number_id);
      await c.query(
        `UPDATE wa_numbers SET label = CASE WHEN $2 THEN $3 ELSE label END, default_language = coalesce($4, default_language),
                secret_enc = coalesce($5, secret_enc), secret_hint = coalesce($6, secret_hint),
                check_error = CASE WHEN $5::text IS NOT NULL THEN NULL ELSE check_error END,
                waba_id = CASE WHEN $8 THEN $9 ELSE waba_id END,
                updated_by = $7, updated_at = now()
          WHERE id = $1`,
        [id, b.label !== undefined, b.label ?? null, b.defaultLanguage ?? null,
          b.accessToken ? sealSecret(b.accessToken, key!) : null, b.accessToken ? secretHint(b.accessToken) : null, a.userId,
          b.wabaId !== undefined, b.wabaId ?? null],
      );
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.number_updated', targetType: 'wa_number', targetId: id,
        metadata: { label: b.label, defaultLanguage: b.defaultLanguage, tokenChanged: !!b.accessToken, wabaId: b.wabaId }, ip: req.ip });
      if (b.ownerUserId !== undefined && b.ownerUserId !== cur.owner_user_id) {
        const owner = await ownerFor(c, a, b.ownerUserId);
        if (owner && cur.is_default) throw unprocessable('O número principal é da empresa. Torne outro número principal antes de vincular este a um vendedor.', 'default_number');
        await c.query('UPDATE wa_numbers SET owner_user_id = $2 WHERE id = $1', [id, owner]);
        // as conversas que estavam com outros vendedores passam para o dono do número
        if (owner) {
          await c.query(
            `UPDATE wa_conversations w SET assigned_to = $2 FROM users u
              WHERE w.number_id = $1 AND u.id = w.assigned_to AND u.role = 'seller' AND w.assigned_to <> $2`, [id, owner]);
        }
        await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.number_owner', targetType: 'wa_number', targetId: id,
          metadata: { from: cur.owner_user_id, to: owner }, ip: req.ip });
      }
    });
    if (b.accessToken) await checkNumber(a, id).catch(() => {});
    return db.withAuth(a, async (c) => (await c.query(`SELECT ${PUBLIC_COLS} FROM wa_numbers WHERE id = $1`, [id])).rows[0]);
  });

  /** Dados públicos para abrir o "Conectar com a Meta" no navegador (não há segredo aqui). */
  app.get('/whatsapp/meta-signup', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const cfg = deps.config;
    const ready = !!(cfg.WHATSAPP_APP_ID && cfg.WHATSAPP_ES_CONFIG_ID && cfg.WHATSAPP_APP_SECRET && cfg.CHANNEL_SECRETS_KEY);
    const unofficialReady = !!(cfg.EVOLUTION_API_KEY && cfg.CHANNEL_SECRETS_KEY);
    const unofficialSellers = await db.withAuth(a, async (c) => !!(await c.query('SELECT wa_unofficial_sellers_at FROM tenants WHERE id = $1', [a.tenantId])).rows[0]?.wa_unofficial_sellers_at);
    // quem pode usar o QR Code não oficial: o dono, ou todos depois que o dono liberou
    const unofficialAllowed = a.role === 'owner' || unofficialSellers;
    const extra = { unofficialReady, unofficialSellers, unofficialAllowed };
    return ready
      ? { ready, appId: cfg.WHATSAPP_APP_ID, configId: cfg.WHATSAPP_ES_CONFIG_ID, graphVersion: cfg.WHATSAPP_GRAPH_VERSION, ...extra }
      : { ready, appId: null, configId: null, graphVersion: cfg.WHATSAPP_GRAPH_VERSION, ...extra };
  });

  /** Dono libera (ou não) os vendedores para conectarem o próprio número pelo QR Code não oficial. */
  app.put('/whatsapp/unofficial-policy', { preHandler: guard(deps, 'owner') }, async (req) => {
    const a = authOf(req);
    const b = z.object({ allowSellers: z.boolean(), acceptRisk: z.literal(true, { message: 'É preciso aceitar o termo de risco' }).optional() })
      .refine((x) => !x.allowSellers || x.acceptRisk, { message: 'É preciso aceitar o termo de risco' }).parse(req.body);
    return db.withAuth(a, async (c) => {
      await c.query(
        'UPDATE tenants SET wa_unofficial_sellers_at = CASE WHEN $2 THEN now() END, wa_unofficial_sellers_by = CASE WHEN $2 THEN $3::uuid END WHERE id = $1',
        [a.tenantId, b.allowSellers, a.userId]);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: b.allowSellers ? 'whatsapp.unofficial_sellers_allowed' : 'whatsapp.unofficial_sellers_blocked',
        targetType: 'tenant', targetId: a.tenantId, ip: req.ip });
      return { unofficialSellers: b.allowSellers };
    });
  });

  /**
   * "Conectar com a Meta" (cadastro incorporado) e "WhatsApp Business App" (coexistência).
   * O navegador manda o código de uso único e a conta/número que a Meta mostrou ao cliente;
   * o servidor NÃO confia nesses ids: troca o código pelo token, confere na Meta que o token é
   * do nosso app e dá acesso a essa conta, e que o número pertence a ela.
   */
  app.post('/whatsapp/numbers/meta', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const cfg = deps.config;
    const b = metaBody.parse(req.body);
    if (!cfg.WHATSAPP_APP_ID || !cfg.WHATSAPP_ES_CONFIG_ID || !cfg.WHATSAPP_APP_SECRET) {
      throw unprocessable('O "Conectar com a Meta" ainda não está ativado no servidor', 'meta_signup_off');
    }
    const key = requireChannelKey(deps);
    const m = deps.messaging;
    const denied = () => unprocessable('A Meta não confirmou o acesso a esta conta. Clique em "Conectar com a Meta" de novo.', 'meta_denied');
    const meta = async <T>(fn: () => Promise<T>) => {
      try {
        return await fn();
      } catch (e) {
        if (e instanceof ProviderError) throw unprocessable(e.message, 'provider_error');
        throw e;
      }
    };

    const tok = await meta(() => m.exchangeMetaCode(cfg.WHATSAPP_APP_ID!, cfg.WHATSAPP_APP_SECRET!, b.code));
    const info = await meta(() => m.inspectMetaToken(cfg.WHATSAPP_APP_ID!, cfg.WHATSAPP_APP_SECRET!, tok));
    if (!info.valid || info.appId !== cfg.WHATSAPP_APP_ID || (info.wabaIds && !info.wabaIds.includes(b.wabaId))) throw denied();
    const phones = await meta(() => m.listWabaPhones(tok, b.wabaId));
    let pn = b.phoneNumberId ?? null;
    if (pn && !phones.some((p) => p.id === pn)) throw denied();
    if (!pn) {
      if (phones.length !== 1) throw unprocessable('A conta tem mais de um número. Conecte de novo e escolha o número na janela da Meta.', 'choose_number');
      pn = phones[0].id;
    }
    const phoneNumberId = pn;

    // antes de mexer na Meta: o número não pode estar em outra empresa, e cabe no limite
    const co = await companyNumbers(deps, a, phoneNumberId);
    // já está na lista: só reconecta quem pode mexer nele (outro vendedor não "toma" o número)
    if (co.same && !isAdmin(a) && co.same.owner_user_id !== a.userId) throw conflict('Este número já está cadastrado na empresa. Peça a um administrador.', 'number_exists');
    if (!co.same && co.count >= MAX_WA_NUMBERS) throw limitError();
    const existing = co.same?.id;
    const newOwner = await db.withAuth(a, async (c) => {
      await assertFreeElsewhere(c, phoneNumberId);
      return existing ? undefined : ownerFor(c, a, b.ownerUserId);
    });

    // avisos da conta (mensagens, status, aprovação de modelos) passam a chegar no nosso webhook
    await meta(() => m.subscribeWaba(tok, b.wabaId));
    // Cloud API: registra o número com um PIN novo (coexistência: o app do celular continua dono do registro)
    let pin: string | null = null;
    let registerError: string | null = null;
    if (!b.coexistence) {
      pin = String(randomInt(0, 1_000_000)).padStart(6, '0');
      try {
        await m.registerWaNumber(tok, phoneNumberId, pin);
      } catch (e) {
        if (!(e instanceof ProviderError)) throw e;
        registerError = `A Meta não ativou o número na Cloud API: ${e.message}`.slice(0, 500);
        pin = null;
      }
    }
    const connection = b.coexistence ? 'coexistence' : 'embedded';
    const row = await db.withAuth(a, async (c) => {
      await assertFreeElsewhere(c, phoneNumberId);
      let r;
      if (existing) {
        r = (await c.query(
          `UPDATE wa_numbers SET secret_enc = $2, secret_hint = $3, connection = $4, waba_id = $5, pin_enc = coalesce($6, pin_enc),
                  label = coalesce($7, label), check_error = NULL, updated_by = $8, updated_at = now()
            WHERE id = $1 RETURNING ${PUBLIC_COLS}`,
          [existing, sealSecret(tok, key), secretHint(tok), connection, b.wabaId, pin ? sealSecret(pin, key) : null, b.label, a.userId],
        )).rows[0];
      } else {
        const first = !newOwner && !(await c.query('SELECT 1 FROM wa_numbers WHERE is_default')).rowCount;
        r = (await c.query(
          `INSERT INTO wa_numbers (tenant_id, label, connection, phone_number_id, waba_id, secret_enc, secret_hint, pin_enc, is_default, created_by, updated_by, owner_user_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11) RETURNING ${PUBLIC_COLS}`,
          [a.tenantId, b.label, connection, phoneNumberId, b.wabaId, sealSecret(tok, key), secretHint(tok), pin ? sealSecret(pin, key) : null, first, a.userId, newOwner ?? null],
        )).rows[0];
      }
      // token e PIN nunca entram na auditoria
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: existing ? 'whatsapp.number_reconnected' : 'whatsapp.number_added',
        targetType: 'wa_number', targetId: r.id, metadata: { phoneNumberId, wabaId: b.wabaId, connection, registered: !b.coexistence && !registerError, ownerUserId: newOwner ?? undefined }, ip: req.ip });
      return r;
    });
    await checkNumber(a, row.id).catch(() => {});
    if (registerError) await db.withAuth(a, (c) => c.query('UPDATE wa_numbers SET check_error = $2 WHERE id = $1', [row.id, registerError]));
    const out = await db.withAuth(a, async (c) => (await c.query(`SELECT ${PUBLIC_COLS} FROM wa_numbers WHERE id = $1`, [row.id])).rows[0]);
    return reply.status(existing ? 200 : 201).send({ ...out, warning: registerError });
  });

  /**
   * Conexão NÃO OFICIAL por QR Code (EvolutionAPI interna). Só o dono, aceitando o termo de
   * risco (fica na auditoria). Cria a instância com um token próprio para os avisos; o número
   * só passa a "conectado" quando o QR Code for lido (aviso da EvolutionAPI).
   */
  app.post('/whatsapp/numbers/unofficial', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const b = unofficialBody.parse(req.body);
    if (!deps.config.EVOLUTION_API_KEY) throw unprocessable('A conexão não oficial não está ativada no servidor', 'unofficial_off');
    const key = requireChannelKey(deps);
    if ((await companyNumbers(deps, a, null)).count >= MAX_WA_NUMBERS) throw limitError();
    const instance = `lv_${randomBytes(12).toString('hex')}`;
    const hookToken = randomBytes(32).toString('hex');
    const row = await db.withAuth(a, async (c) => {
      // o dono conecta (para a empresa ou para um vendedor); os demais, só depois que o dono liberou, e só o próprio número
      let allowedBy: string | null = a.userId;
      if (a.role !== 'owner') {
        const t = (await c.query('SELECT wa_unofficial_sellers_by FROM tenants WHERE id = $1 AND wa_unofficial_sellers_at IS NOT NULL', [a.tenantId])).rows[0];
        if (!t) throw forbidden('O dono da empresa ainda não liberou a conexão não oficial (QR Code)');
        if (b.ownerUserId && b.ownerUserId !== a.userId) throw forbidden('Você só pode cadastrar o seu próprio número');
        allowedBy = t.wa_unofficial_sellers_by;
      }
      const owner = a.role === 'owner' ? await ownerFor(c, a, b.ownerUserId) : a.userId;
      // nunca é o principal: campanhas e modelos usam o principal e precisam da API oficial
      const r = (await c.query(
        `INSERT INTO wa_numbers (tenant_id, label, provider, connection, evo_instance, evo_token_hash, evo_state, is_default,
                                 risk_accepted_by, risk_accepted_at, created_by, updated_by, owner_user_id)
         VALUES ($1, $2, 'evolution', 'unofficial', $3, $4, 'qr', false, $5, now(), $5, $5, $6) RETURNING ${PUBLIC_COLS}`,
        [a.tenantId, b.label, instance, sha256(hookToken), a.userId, owner],
      )).rows[0];
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.unofficial_risk_accepted', targetType: 'wa_number', targetId: r.id,
        metadata: { label: b.label, ownerUserId: owner, allowedBy: allowedBy ?? null }, ip: req.ip });
      return r;
    });
    try {
      const { key: evoKey } = await deps.messaging.evoCreate(instance, { url: deps.config.EVOLUTION_WEBHOOK_URL, token: hookToken });
      await db.withAuth(a, (c) => c.query('UPDATE wa_numbers SET evo_key_enc = $2 WHERE id = $1', [row.id, sealSecret(evoKey, key)]));
    } catch (e) {
      // sem a instância o cadastro não serve: desfaz (o aceite do risco fica na auditoria)
      await db.withAuth(a, (c) => c.query('DELETE FROM wa_numbers WHERE id = $1', [row.id]));
      if (e instanceof ProviderError) throw unprocessable(e.message, 'provider_error');
      throw e;
    }
    await db.withAuth(a, (c) => audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.number_added', targetType: 'wa_number', targetId: row.id,
      metadata: { connection: 'unofficial', label: b.label }, ip: req.ip }));
    return reply.status(201).send(row);
  });

  /** QR Code da conexão não oficial (a tela pede de novo a cada poucos segundos até conectar). */
  app.get('/whatsapp/numbers/:id/qr', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const key = requireChannelKey(deps);
    const n = await db.withAuth(a, async (c) => (await manageable(c, a, id)) && (await c.query(
      `SELECT provider, evo_instance, evo_key_enc, (secret_enc IS NOT NULL) AS connected FROM wa_numbers WHERE id = $1`, [id])).rows[0]);
    if (!n) throw notFound('Número não encontrado');
    if (n.provider !== 'evolution' || !n.evo_key_enc) throw unprocessable('Este número não usa QR Code', 'not_unofficial');
    let st: EvoStatus;
    try {
      st = await deps.messaging.evoConnect(n.evo_instance, openSecret(n.evo_key_enc, key));
    } catch (e) {
      if (e instanceof ProviderError) throw unprocessable(e.message, 'provider_error');
      throw e;
    }
    // conectado (às vezes o aviso chega depois): já libera o número
    await db.withAuth(a, (c) => c.query(
      st.state === 'open'
        ? `UPDATE wa_numbers SET evo_state = 'open', secret_enc = evo_key_enc, check_error = NULL, checked_at = now() WHERE id = $1`
        : `UPDATE wa_numbers SET evo_state = $2 WHERE id = $1 AND secret_enc IS NULL`,
      st.state === 'open' ? [id] : [id, st.state],
    ));
    return { state: st.state, qr: st.qr, pairingCode: st.pairingCode };
  });

  /** Passa a ser o número principal (campanhas e conversas sem número escolhido). */
  app.post('/whatsapp/numbers/:id/default', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const n = (await c.query('SELECT secret_enc IS NOT NULL AS connected, provider, owner_user_id FROM wa_numbers WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!n) throw notFound('Número não encontrado');
      if (n.owner_user_id) throw unprocessable('O número principal é da empresa: tire o vínculo com o vendedor antes', 'seller_number');
      if (n.provider === 'evolution') throw unprocessable('O número principal precisa ser da API oficial: ele é usado nas campanhas e nos modelos', 'not_official');
      if (!n.connected) throw unprocessable('Reconecte o número antes de torná-lo principal', 'number_disconnected');
      await c.query('UPDATE wa_numbers SET is_default = false WHERE is_default AND id <> $1', [id]);
      await c.query('UPDATE wa_numbers SET is_default = true, updated_by = $2, updated_at = now() WHERE id = $1', [id, a.userId]);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.number_default', targetType: 'wa_number', targetId: id, ip: req.ip });
      return { ok: true };
    });
  });

  /**
   * Desconecta: apaga o token (para de enviar e receber por este número). As conversas ficam
   * guardadas e voltam a funcionar ao reconectar com um token novo.
   */
  app.post('/whatsapp/numbers/:id/disconnect', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const evo = await db.withAuth(a, async (c) => (await manageable(c, a, id)) && (await c.query(`SELECT evo_instance, evo_key_enc FROM wa_numbers WHERE id = $1 AND provider = 'evolution'`, [id])).rows[0]);
    // QR Code: tira o aparelho do WhatsApp (o celular deixa de mostrar "Lever 360" em Aparelhos conectados)
    if (evo?.evo_key_enc) await deps.messaging.evoLogout(evo.evo_instance, openSecret(evo.evo_key_enc, requireChannelKey(deps))).catch(() => {});
    return db.withAuth(a, async (c) => {
      const r = await c.query(
        `UPDATE wa_numbers SET secret_enc = NULL, secret_hint = NULL, evo_state = CASE WHEN provider = 'evolution' THEN 'close' END,
                updated_by = $2, updated_at = now() WHERE id = $1 RETURNING id`, [id, a.userId]);
      if (!r.rowCount) throw notFound('Número não encontrado');
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.number_disconnected', targetType: 'wa_number', targetId: id, ip: req.ip });
      return { ok: true };
    });
  });

  /** Remove da lista: só número sem nenhuma conversa (senão, desconectar). */
  app.delete('/whatsapp/numbers/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      await manageable(c, a, id);
      const n = (await c.query('SELECT phone_number_id, evo_instance FROM wa_numbers WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!n) throw notFound('Número não encontrado');
      // olha a empresa toda (função da 046): o vendedor não enxerga as conversas do número que estão com os gestores
      if ((await c.query('SELECT wa_number_has_conversations($1) AS x', [id])).rows[0].x) {
        throw conflict('Este número tem conversas guardadas. Use “Desconectar” para parar de usá-lo sem perder o histórico.', 'number_has_conversations');
      }
      await c.query('DELETE FROM wa_numbers WHERE id = $1', [id]);
      if (n.evo_instance) await deps.messaging.evoDelete(n.evo_instance).catch(() => {});
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.number_removed', targetType: 'wa_number', targetId: id,
        metadata: { phoneNumberId: n.phone_number_id }, ip: req.ip });
      return { ok: true };
    });
  });

  /** Confere o número na Meta (número exibido, nome verificado, qualidade) e guarda no cartão. */
  async function checkNumber(a: TenantAuth, id: string) {
    const key = requireChannelKey(deps);
    const ch = await db.withAuth(a, (c) => loadWaCreds(c, a.tenantId, id, key));
    if (!ch) throw unprocessable('Número desconectado: informe um token novo para reconectar', 'number_disconnected');
    if (ch.creds.provider === 'evolution') {
      const st = await deps.messaging.evoConnect(ch.creds.instance!, ch.creds.accessToken).catch((e) => {
        if (e instanceof ProviderError) throw unprocessable(e.message, 'provider_error');
        throw e;
      });
      await db.withAuth(a, async (c) => {
        if (st.state !== 'open' && st.state !== 'connecting') {
          const was = (await c.query('SELECT secret_enc IS NOT NULL AS on FROM wa_numbers WHERE id = $1', [id])).rows[0]?.on;
          if (was) await emitConnectionLost(c, a.tenantId, id, 'O aparelho não está mais conectado');
        }
        await c.query(
        st.state === 'open'
          ? `UPDATE wa_numbers SET evo_state = 'open', checked_at = now(), check_error = NULL WHERE id = $1`
          : st.state === 'connecting'
            ? `UPDATE wa_numbers SET evo_state = 'connecting', checked_at = now() WHERE id = $1`
            : `UPDATE wa_numbers SET evo_state = 'close', secret_enc = NULL, checked_at = now(), check_error = 'O WhatsApp desconectou este aparelho. Gere um novo QR Code.' WHERE id = $1`,
        [id],
      );
      });
      return null;
    }
    try {
      const info = await deps.messaging.getWhatsAppNumberInfo(ch.creds);
      await db.withAuth(a, (c) => c.query(
        `UPDATE wa_numbers SET display_phone = $2, verified_name = $3, quality = $4, checked_at = now(), check_error = NULL WHERE id = $1`,
        [id, info.displayNumber, info.verifiedName?.slice(0, 200) ?? null, info.quality],
      ));
      return info;
    } catch (e) {
      const msg = (e instanceof ProviderError ? e.message : 'Falha ao falar com a Meta').slice(0, 500);
      await db.withAuth(a, (c) => c.query('UPDATE wa_numbers SET checked_at = now(), check_error = $2 WHERE id = $1', [id, msg]));
      throw unprocessable(msg, 'provider_error');
    }
  }

  app.post('/whatsapp/numbers/:id/check', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    await db.withAuth(a, (c) => manageable(c, a, id));
    await checkNumber(a, id);
    return db.withAuth(a, async (c) => (await c.query(`SELECT ${PUBLIC_COLS} FROM wa_numbers WHERE id = $1`, [id])).rows[0]);
  });

  /** Mensagem de teste por este número (modelo "hello_world" da Meta, ou outro aprovado). */
  app.post('/whatsapp/numbers/:id/test', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    await db.withAuth(a, (c) => manageable(c, a, id));
    const { to, template } = testBody.parse(req.body);
    const phone = normalizeBrPhone(to);
    if (!phone) throw unprocessable('Telefone inválido (use DDD + número)');
    const ch = await db.withAuth(a, (c) => loadWaCreds(c, a.tenantId, id, requireChannelKey(deps)));
    if (!ch) throw unprocessable('Número desconectado', 'number_disconnected');
    try {
      const r = await deps.messaging.sendWhatsApp(ch.creds, { to: phone, template: template || 'hello_world', language: template ? ch.language : 'en_US', params: [] });
      return { ok: true, id: r.id };
    } catch (e) {
      if (e instanceof ProviderError) throw unprocessable(e.message, 'provider_error');
      throw e;
    }
  });
}
