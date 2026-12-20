import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { ProviderError, type WhatsAppCreds } from '../messaging/providers.js';
import { guard, idParam, params } from './common.js';
import { requireChannelKey } from './channels.js';
import { defaultNumberId, ensureOutboundConversation, loadWaCreds, numberLabelSql, numberOwner, windowOpenSql } from './wa-numbers.js';
import { normalizeBrPhone } from '../lib/phone.js';
import { loadVisibleLead, updateLead } from './leads.js';
import { audit } from '../lib/limits.js';
import { leadTags, tagsJsonSql } from './tags.js';

/** A Meta só aceita texto livre até 24 h depois da última mensagem do cliente. */
export const WINDOW_MS = 24 * 3600 * 1000;

const listQuery = z.object({
  /**
   * Caixas do Atendimento: novos (abertas sem responsável), meus, outros (dos outros
   * vendedores; só gerente ou acima) e concluidos. Sem caixa = lista antiga (filtro + status),
   * em que o vendedor vê só as conversas dele.
   */
  box: z.enum(['novos', 'meus', 'outros', 'concluidos']).optional(),
  unread: z.enum(['true', 'false']).optional(),
  sort: z.enum(['recent', 'oldest']).default('recent'),
  /** Etiquetas e etapas do funil (ids separados por vírgula): conversa cujo lead tem QUALQUER uma */
  tags: z.string().regex(/^[0-9a-f-]{36}(,[0-9a-f-]{36}){0,49}$/).optional(),
  stages: z.string().regex(/^[0-9a-f-]{36}(,[0-9a-f-]{36}){0,49}$/).optional(),
  /** Só as conversas de um número da empresa */
  number: z.string().uuid().optional(),
  filter: z.enum(['mine', 'unread', 'all']).default('all'),
  status: z.enum(['open', 'closed']).default('open'),
  q: z.string().trim().max(100).optional(),
});
const textBody = z.object({ text: z.string().trim().min(1).max(4096) });
const templateBody = z.object({
  template: z.string().trim().regex(/^[a-z0-9_]{1,512}$/, 'Nome do modelo: letras minúsculas, números e _'),
  language: z.string().trim().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'Idioma no formato pt_BR').optional(),
  params: z.array(z.string().trim().min(1).max(1024)).max(10).default([]),
});
/** Resposta de conexão (SDP) do navegador. */
const sdpBody = z.object({ sdp: z.string().min(10).max(20000).refine((s) => s.startsWith('v=0'), 'SDP inválido') });
const callingBody = z.object({ enabled: z.boolean(), numberId: z.string().uuid().optional() });
const callingQuery = z.object({ numberId: z.string().uuid().optional() });
const openBody = z.union([
  z.object({ leadId: z.string().uuid() }).strict(),
  z.object({ customerId: z.string().uuid() }).strict(),
  /** Novo atendimento digitando o número */
  z.object({ phone: z.string().trim().min(8).max(30), name: z.string().trim().min(1).max(120).optional() }).strict(),
]);
/** Por qual número da empresa abrir (opcional; sem ele, a conversa mais recente ou o número padrão) */
const openNumber = z.object({ numberId: z.string().uuid().optional() });
const callTextBody = z.object({ text: z.string().trim().min(1).max(1024).optional() });
const patchBody = z
  .object({
    /** null = devolver para "Novos" (sem responsável) */
    assignedTo: z.string().uuid().nullable().optional(),
    /** Na transferência, passa também o lead da conversa para a pessoa */
    moveLead: z.boolean().default(false),
    status: z.enum(['open', 'closed']).optional(),
  })
  .refine((b) => b.assignedTo !== undefined || b.status !== undefined, 'Nada para alterar');

/** Conversa visível para a pessoa (o banco já esconde as de outros vendedores). */
/** Credenciais do número da conversa; número desconectado ou removido: 422 com o motivo. */
async function convCreds(c: Client, a: TenantAuth, conv: { number_id: string | null }, key: string) {
  const ch = await loadWaCreds(c, a.tenantId, conv.number_id, key);
  if (ch) return ch;
  if (conv.number_id) throw unprocessable('O número desta conversa está desconectado. Reconecte em Canais de atendimento.', 'number_disconnected');
  throw unprocessable('Conecte o WhatsApp em Canais de atendimento', 'channel_not_configured');
}

async function loadConversation(c: Client, id: string, lock = false) {
  const r = await c.query(`SELECT * FROM wa_conversations WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  if (!r.rows[0]) throw notFound('Conversa não encontrada');
  return r.rows[0];
}

/**
 * Conversa em "Novos" (sem responsável): o vendedor vê, mas só responde depois de
 * "Iniciar atendimento" (o banco também recusa a gravação).
 */
function requireStarted(a: TenantAuth, conv: { assigned_to: string | null }) {
  if (a.role === 'seller' && !conv.assigned_to) {
    throw conflict('Clique em "Iniciar atendimento" para assumir esta conversa antes de responder', 'claim_first');
  }
}

/**
 * Iniciar atendimento: a conversa (e o lead, se estiver sem responsável) passa a ser de
 * quem pediu. Regra e trava ficam no banco (migration 033).
 */
export async function claimConversation(c: Client, a: TenantAuth, id: string): Promise<boolean> {
  const r = (await c.query('SELECT claim_wa_conversation($1) AS r', [id])).rows[0].r as string;
  if (r === 'already') return false;
  if (r === 'taken') throw conflict('Outra pessoa já iniciou este atendimento', 'conversation_taken');
  if (r === 'lead_owned') throw conflict('O lead desta conversa já é de outro vendedor. Peça ao gerente para transferir.', 'lead_owned');
  if (r !== 'ok') throw notFound('Conversa não encontrada');
  await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.conversation_claimed', targetType: 'wa_conversation', targetId: id });
  return true;
}

/**
 * Conversa aberta a partir do lead do próprio vendedor (Abrir conversa, Enviar proposta,
 * LeverAI) que estava em "Novos": passa a ser dele.
 */
export async function takeIfUnassigned(c: Client, a: TenantAuth, conv: { id: string; assigned_to: string | null }) {
  if (a.role === 'seller' && !conv.assigned_to) await claimConversation(c, a, conv.id);
}

const windowOpen = (lastInbound: Date | string | null) => !!lastInbound && Date.now() - new Date(lastInbound).getTime() < WINDOW_MS;

export async function whatsappRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  /** Situação do atendimento (sem nenhum segredo). */
  app.get('/whatsapp/status', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const connected = await db.withAuth(a, async (c) => !!(await c.query(`SELECT 1 FROM wa_numbers WHERE secret_enc IS NOT NULL`)).rowCount);
    return {
      connected,
      serverReady: !!deps.config.CHANNEL_SECRETS_KEY,
      webhookReady: !!(deps.config.WHATSAPP_APP_SECRET && deps.config.WHATSAPP_VERIFY_TOKEN),
      webhookPath: '/api/webhooks/whatsapp',
      mode: deps.messaging.mode,
    };
  });

  app.get('/whatsapp/conversations', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const q = listQuery.parse(req.query);
    const where: string[] = [];
    const p: unknown[] = [];
    const mgr = atLeast(a.role, 'manager');
    if (q.box) {
      if (q.box === 'outros' && !mgr) throw forbidden('Só gerente ou administrador vê o atendimento dos outros vendedores');
      if (q.box === 'meus' || q.box === 'outros') p.push(a.userId);
      const me = `$${p.length}`;
      where.push({
        novos: `w.status = 'open' AND w.assigned_to IS NULL`,
        meus: `w.status = 'open' AND w.assigned_to = ${me}`,
        outros: `w.status = 'open' AND w.assigned_to IS NOT NULL AND w.assigned_to <> ${me}`,
        concluidos: `w.status = 'closed'`,
      }[q.box]);
      if (q.unread === 'true') where.push('w.unread_count > 0');
      const any: string[] = [];
      if (q.tags) { p.push(q.tags.split(',')); any.push(`EXISTS (SELECT 1 FROM lead_tags lt WHERE lt.lead_id = l.id AND lt.tag_id = ANY($${p.length}::uuid[]))`); }
      if (q.stages) { p.push(q.stages.split(',')); any.push(`l.stage_id = ANY($${p.length}::uuid[])`); }
      if (any.length) where.push(`(${any.join(' OR ')})`);
    } else {
      p.push(q.status);
      where.push(`w.status = $${p.length}`);
      if (q.filter === 'mine' || !mgr) { p.push(a.userId); where.push(`w.assigned_to = $${p.length}`); }
      if (q.filter === 'unread') where.push('w.unread_count > 0');
    }
    if (q.number) { p.push(q.number); where.push(`w.number_id = $${p.length}`); }
    if (q.q) {
      p.push(`%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
      const n = p.length;
      const digits = q.q.replace(/\D/g, '');
      if (digits.length >= 3) p.push(`%${digits}%`);
      where.push(`(w.contact_name ILIKE $${n} OR l.name ILIKE $${n}${digits.length >= 3 ? ` OR w.phone LIKE $${p.length}` : ''})`);
    }
    return db.withAuth(a, async (c) =>
      (await c.query(
        `SELECT w.id, w.phone, w.contact_name, w.lead_id, l.name AS lead_name, w.assigned_to, u.name AS assigned_name,
                w.status, w.unread_count, w.last_message_at, w.last_message_preview, w.last_inbound_at,
                ${windowOpenSql('w', 'n')} AS window_open, n.provider AS number_provider,
                s.id AS stage_id, s.name AS stage_name, s.kind AS stage_kind, ${tagsJsonSql('l')} AS tags,
                w.number_id, ${numberLabelSql('n')} AS number_name, (n.secret_enc IS NOT NULL) AS number_connected
           FROM wa_conversations w
           LEFT JOIN wa_numbers n ON n.id = w.number_id
           LEFT JOIN leads l ON l.id = w.lead_id
           LEFT JOIN pipeline_stages s ON s.id = l.stage_id
           LEFT JOIN users u ON u.id = w.assigned_to
          WHERE ${where.join(' AND ')}
          ORDER BY w.last_message_at ${q.sort === 'oldest' ? 'ASC' : 'DESC'} NULLS LAST LIMIT 200`,
        p,
      )).rows,
    );
  });

  /** Números das caixas (abas): total em Novos e conversas com mensagem não lida em cada caixa. */
  app.get('/whatsapp/conversations/counts', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const mgr = atLeast(a.role, 'manager');
    return db.withAuth(a, async (c) => {
      const r = (await c.query(
        `SELECT count(*) FILTER (WHERE assigned_to IS NULL)::int AS novos,
                count(*) FILTER (WHERE assigned_to IS NULL AND unread_count > 0)::int AS novos_unread,
                count(*) FILTER (WHERE assigned_to = $1)::int AS meus,
                count(*) FILTER (WHERE assigned_to = $1 AND unread_count > 0)::int AS meus_unread,
                count(*) FILTER (WHERE assigned_to <> $1)::int AS outros,
                count(*) FILTER (WHERE assigned_to <> $1 AND unread_count > 0)::int AS outros_unread
           FROM wa_conversations WHERE status = 'open'`,
        [a.userId],
      )).rows[0];
      return mgr ? r : { novos: r.novos, novos_unread: r.novos_unread, meus: r.meus, meus_unread: r.meus_unread };
    });
  });

  /** Iniciar atendimento: o vendedor pega a conversa de "Novos" (e o lead) para a carteira dele. */
  app.post('/whatsapp/conversations/:id/claim', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      await loadConversation(c, id);
      await claimConversation(c, a, id);
      return { ok: true };
    });
  });

  app.get('/whatsapp/conversations/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const conv = await loadConversation(c, id);
      const messages = await c.query(
        `SELECT * FROM (SELECT m.id, m.direction, m.type, m.body, m.template, m.status, m.error, m.created_at, m.auto, u.name AS sent_by_name
           FROM wa_messages m LEFT JOIN users u ON u.id = m.sent_by WHERE m.conversation_id = $1 ORDER BY m.id DESC LIMIT 300) x ORDER BY id`,
        [id],
      );
      const lead = conv.lead_id
        ? await c.query(
            `SELECT l.id, l.name, l.company, l.email, l.phone, l.status, l.value_cents, l.stage_id, s.name AS stage_name, u.name AS owner_name
               FROM leads l JOIN pipeline_stages s ON s.id = l.stage_id LEFT JOIN users u ON u.id = l.owner_id WHERE l.id = $1`,
            [conv.lead_id],
          )
        : null;
      const assignee = conv.assigned_to ? await c.query('SELECT name FROM users WHERE id = $1', [conv.assigned_to]) : null;
      const num = conv.number_id
        ? (await c.query(`SELECT ${numberLabelSql('n')} AS name, n.display_phone, n.provider, (n.secret_enc IS NOT NULL) AS connected FROM wa_numbers n WHERE n.id = $1`, [conv.number_id])).rows[0]
        : null;
      const calls = await c.query(
        `SELECT k.id, k.direction, k.status, k.created_at, k.started_at, k.ended_at, k.duration_seconds, u.name AS answered_by_name
           FROM wa_calls k LEFT JOIN users u ON u.id = k.answered_by WHERE k.conversation_id = $1 ORDER BY k.created_at DESC LIMIT 100`,
        [id],
      );
      return {
        ...conv,
        assigned_name: assignee?.rows[0]?.name ?? null,
        number_name: num?.name ?? null,
        number_display: num?.display_phone ?? null,
        number_connected: num ? !!num.connected : false,
        window_open: windowOpen(conv.last_inbound_at) || num?.provider === 'evolution',
        number_provider: num?.provider ?? null,
        window_closes_at: conv.last_inbound_at ? new Date(new Date(conv.last_inbound_at).getTime() + WINDOW_MS) : null,
        lead: lead?.rows[0] ? { ...lead.rows[0], tags: await leadTags(c, lead.rows[0].id) } : null,
        messages: messages.rows.map((m) => ({ ...m, id: String(m.id) })),
        calls: calls.rows.reverse(),
      };
    });
  });

  app.post('/whatsapp/conversations/:id/read', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const conv = await loadConversation(c, id);
      // Em "Novos" a conversa continua não lida para todos até alguém iniciar o atendimento
      if (!conv.assigned_to && a.role === 'seller') return { ok: true };
      await c.query('UPDATE wa_conversations SET unread_count = 0 WHERE id = $1', [id]);
      return { ok: true };
    });
  });

  /**
   * Grava a mensagem como "enviando", fala com a Meta FORA da transação e depois
   * grava o resultado (enviada com o id da Meta, ou falha com o motivo).
   */
  async function send(a: TenantAuth, id: string, kind: 'text' | 'template' | 'call_permission' | 'call_button', build: (conv: any) => { body: string | null; template: string | null }, call: (creds: WhatsAppCreds, to: string, language: string) => Promise<{ id: string }>) {
    const key = requireChannelKey(deps);
    const prep = await db.withAuth(a, async (c) => {
      // Sem trava primeiro: em "Novos" o vendedor vê mas não pode travar (é gravação)
      requireStarted(a, await loadConversation(c, id));
      const conv = await loadConversation(c, id, true);
      const ch = await convCreds(c, a, conv, key);
      // número por QR Code: sem janela de 24 h, mas também sem modelos e ligações
      if (ch.creds.provider === 'evolution' && kind !== 'text') {
        throw unprocessable('Este número é não oficial (QR Code): só envia texto. Modelos e ligações só pelo WhatsApp oficial.', 'not_official');
      }
      if (kind !== 'template' && ch.creds.provider !== 'evolution' && !windowOpen(conv.last_inbound_at)) {
        throw unprocessable('Passaram 24 h desde a última mensagem do cliente. Pela regra do WhatsApp, agora só dá para enviar um modelo aprovado.', 'window_closed');
      }
      const { body, template } = build(conv);
      const msg = (await c.query(
        `INSERT INTO wa_messages (tenant_id, conversation_id, direction, type, body, template, status, sent_by)
         VALUES ($1, $2, 'out', $3, $4, $5, 'sending', $6) RETURNING id, created_at`,
        [a.tenantId, id, kind, body, template, a.userId],
      )).rows[0];
      await c.query(
        `UPDATE wa_conversations SET last_outbound_at = $2, last_message_at = $2, last_message_preview = $3, unread_count = 0 WHERE id = $1`,
        [id, msg.created_at, (body ?? `Modelo: ${template}`).slice(0, 200)],
      );
      return { msgId: msg.id as string, phone: conv.phone as string, creds: ch.creds, language: ch.language };
    });
    let result: { status: 'sent' | 'failed'; waId: string | null; error: string | null };
    try {
      const r = await call(prep.creds, prep.phone, prep.language);
      result = { status: 'sent', waId: r.id.slice(0, 200), error: null };
    } catch (e) {
      result = { status: 'failed', waId: null, error: (e instanceof ProviderError ? e.message : 'Falha ao enviar').slice(0, 500) };
    }
    await db.withAuth(a, (c) =>
      c.query('UPDATE wa_messages SET status = $2, wa_message_id = $3, error = $4 WHERE id = $1 AND status = $5', [prep.msgId, result.status, result.waId, result.error, 'sending']),
    );
    return { id: String(prep.msgId), status: result.status, error: result.error };
  }

  app.post('/whatsapp/conversations/:id/messages', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { text } = textBody.parse(req.body);
    const r = await send(a, id, 'text', () => ({ body: text, template: null }), (creds, to) => deps.messaging.sendWhatsAppText(creds, { to, text }));
    return reply.status(r.status === 'sent' ? 201 : 502).send(r);
  });

  app.post('/whatsapp/conversations/:id/template', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = templateBody.parse(req.body);
    const preview = b.params.length ? b.params.join(' · ') : null;
    const r = await send(a, id, 'template', () => ({ body: preview, template: b.template }), (creds, to, language) =>
      deps.messaging.sendWhatsApp(creds, { to, template: b.template, language: b.language ?? language, params: b.params }),
    );
    return reply.status(r.status === 'sent' ? 201 : 502).send(r);
  });

  // ---------------------------------------------------------------------------
  // Ligações pelo WhatsApp (recebidas). O áudio vai do navegador direto para a Meta
  // (WebRTC); aqui só passam a oferta e a resposta de conexão (SDP) e as ações.
  // ---------------------------------------------------------------------------

  /** Quem pode ver a conversa vê a ligação tocando (até 60 s, o prazo da Meta para atender). */
  app.get('/whatsapp/calls/ringing', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) =>
      (await c.query(
        `SELECT k.id, k.conversation_id, k.created_at, k.sdp_offer, w.phone, coalesce(l.name, w.contact_name) AS contact_name
           FROM wa_calls k JOIN wa_conversations w ON w.id = k.conversation_id LEFT JOIN leads l ON l.id = w.lead_id
          WHERE k.status = 'ringing' AND k.direction = 'in' AND k.created_at > now() - interval '60 seconds'
            AND ($1 OR w.assigned_to IS NOT NULL)
          ORDER BY k.created_at LIMIT 5`,
        [a.role !== 'seller'],
      )).rows,
    );
  });

  /** Situação de uma ligação (o navegador acompanha durante a chamada para saber se o cliente desligou). */
  app.get('/whatsapp/calls/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const k = (await c.query('SELECT id, direction, status, answered_by, started_at, ended_at, duration_seconds, error, sdp_answer FROM wa_calls WHERE id = $1', [id])).rows[0];
      if (!k) throw notFound('Ligação não encontrada');
      return k;
    });
  });

  /** Credenciais do número da conversa (`convId`) ou, sem conversa, do número padrão. */
  async function creds(c: Client, a: TenantAuth, convId?: string) {
    const key = requireChannelKey(deps);
    if (convId) {
      const conv = (await c.query('SELECT number_id FROM wa_conversations WHERE id = $1', [convId])).rows[0];
      return (await convCreds(c, a, conv ?? { number_id: null }, key)).creds;
    }
    const ch = await loadWaCreds(c, a.tenantId, null, key);
    if (!ch) throw unprocessable('Conecte o WhatsApp em Canais de atendimento', 'channel_not_configured');
    return ch.creds;
  }

  /** Por que a ligação não está mais disponível (outra pessoa atendeu, ou acabou). */
  async function unavailable(c: Client, id: string): Promise<never> {
    const k = (await c.query('SELECT status, answered_by FROM wa_calls WHERE id = $1', [id])).rows[0];
    if (!k) throw notFound('Ligação não encontrada');
    if (k.status === 'answering' || k.status === 'active') throw conflict('Outra pessoa já atendeu esta ligação', 'call_taken');
    throw conflict('Esta ligação já terminou', 'call_over');
  }

  /** Falou com a Meta e deu erro: marca a ligação como falha e responde 502. */
  async function markFailed(a: TenantAuth, id: string, e: unknown, reply: FastifyReply) {
    const error = (e instanceof ProviderError ? e.message : 'Falha ao falar com o WhatsApp').slice(0, 500);
    await db.withAuth(a, (c) =>
      c.query(`UPDATE wa_calls SET status = 'failed', error = $2, sdp_offer = NULL, updated_at = now() WHERE id = $1 AND status IN ('answering','active')`, [id, error]),
    );
    return reply.status(502).send({ error: 'provider_error', message: error });
  }

  /**
   * Atender, passo 1: fica com a ligação (só um consegue: UPDATE ... WHERE status =
   * 'ringing') e manda a resposta de conexão para a Meta preparar o áudio (pre_accept).
   */
  app.post('/whatsapp/calls/:id/answer', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { sdp } = sdpBody.parse(req.body);
    const prep = await db.withAuth(a, async (c) => {
      const k = (await c.query(
        `UPDATE wa_calls SET status = 'answering', answered_by = $2, updated_at = now()
          WHERE id = $1 AND status = 'ringing' AND created_at > now() - interval '60 seconds' RETURNING wa_call_id, conversation_id`,
        [id, a.userId],
      )).rows[0];
      if (!k) return unavailable(c, id);
      return { callId: k.wa_call_id as string, creds: await creds(c, a, k.conversation_id) };
    });
    try {
      await deps.messaging.whatsAppCallAction(prep.creds, { callId: prep.callId, action: 'pre_accept', sdp });
    } catch (e) {
      return markFailed(a, id, e, reply);
    }
    return { ok: true };
  });

  /** Atender, passo 2: o navegador já conectou o áudio; confirma para a Meta (accept). */
  app.post('/whatsapp/calls/:id/connect', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { sdp } = sdpBody.parse(req.body);
    const prep = await db.withAuth(a, async (c) => {
      const k = (await c.query(`SELECT wa_call_id, conversation_id FROM wa_calls WHERE id = $1 AND status = 'answering' AND answered_by = $2`, [id, a.userId])).rows[0];
      if (!k) throw conflict('Esta ligação não está sendo atendida por você', 'call_not_yours');
      return { callId: k.wa_call_id as string, creds: await creds(c, a, k.conversation_id) };
    });
    try {
      await deps.messaging.whatsAppCallAction(prep.creds, { callId: prep.callId, action: 'accept', sdp });
    } catch (e) {
      return markFailed(a, id, e, reply);
    }
    await db.withAuth(a, (c) =>
      c.query(`UPDATE wa_calls SET status = 'active', started_at = now(), sdp_offer = NULL, updated_at = now() WHERE id = $1 AND status = 'answering'`, [id]),
    );
    return { ok: true };
  });

  /** Recusar uma ligação que está tocando. */
  app.post('/whatsapp/calls/:id/reject', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const prep = await db.withAuth(a, async (c) => {
      const k = (await c.query(
        `UPDATE wa_calls SET status = 'rejected', answered_by = $2, ended_at = now(), sdp_offer = NULL, updated_at = now()
          WHERE id = $1 AND status = 'ringing' RETURNING wa_call_id, conversation_id`,
        [id, a.userId],
      )).rows[0];
      if (!k) return unavailable(c, id);
      return { callId: k.wa_call_id as string, creds: await creds(c, a) };
    });
    try {
      await deps.messaging.whatsAppCallAction(prep.creds, { callId: prep.callId, action: 'reject' });
    } catch (e) {
      const error = (e instanceof ProviderError ? e.message : 'Falha ao falar com o WhatsApp').slice(0, 500);
      await db.withAuth(a, (c) => c.query('UPDATE wa_calls SET error = $2 WHERE id = $1', [id, error]));
      return reply.status(502).send({ error: 'provider_error', message: error });
    }
    return { ok: true };
  });

  /** Desligar (só quem atendeu). A duração exata chega depois, no aviso de fim da Meta. */
  app.post('/whatsapp/calls/:id/hangup', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const prep = await db.withAuth(a, async (c) => {
      const k = (await c.query(
        `UPDATE wa_calls SET status = 'ended', ended_at = now(), sdp_offer = NULL, sdp_answer = NULL, updated_at = now()
          WHERE id = $1 AND status IN ('calling','answering','active') AND answered_by = $2 RETURNING wa_call_id, conversation_id`,
        [id, a.userId],
      )).rows[0];
      if (!k) throw conflict('Esta ligação não está com você', 'call_not_yours');
      return { callId: k.wa_call_id as string, creds: await creds(c, a) };
    });
    try {
      await deps.messaging.whatsAppCallAction(prep.creds, { callId: prep.callId, action: 'terminate' });
    } catch (e) {
      const error = (e instanceof ProviderError ? e.message : 'Falha ao falar com o WhatsApp').slice(0, 500);
      return reply.status(502).send({ error: 'provider_error', message: error });
    }
    return { ok: true };
  });

  // ---------------------------------------------------------------------------
  // Ligações feitas pela empresa. A Meta só deixa ligar para quem autorizou; ela mesma
  // confere e recusa sem permissão. Aqui: ver a permissão, pedir, mandar botão de
  // ligar e ligar.
  // ---------------------------------------------------------------------------

  /** Permissão do cliente desta conversa para a empresa ligar (consulta na Meta). */
  app.get('/whatsapp/conversations/:id/call-permission', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const prep = await db.withAuth(a, async (c) => ({ phone: (await loadConversation(c, id)).phone as string, creds: await creds(c, a, id) }));
    try {
      return await deps.messaging.getWhatsAppCallPermission(prep.creds, prep.phone);
    } catch (e) {
      return reply.status(502).send({ error: 'provider_error', message: e instanceof ProviderError ? e.message : 'Falha ao falar com o WhatsApp' });
    }
  });

  /** Pede ao cliente permissão para ligar (mensagem com botões Permitir/Não permitir). Só com a conversa aberta (24 h). */
  app.post('/whatsapp/conversations/:id/call-permission-request', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { text } = callTextBody.parse(req.body ?? {});
    const body = text ?? 'Podemos te ligar pelo WhatsApp para continuar o seu atendimento?';
    const r = await send(a, id, 'call_permission', () => ({ body, template: null }), (cr, to) =>
      deps.messaging.sendWhatsAppCallMessage(cr, { to, kind: 'call_permission', text: body }),
    );
    return reply.status(r.status === 'sent' ? 201 : 502).send(r);
  });

  /** Manda o botão "Ligar no WhatsApp": o cliente liga para a empresa (sem permissão e sem custo para ele). */
  app.post('/whatsapp/conversations/:id/call-button', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { text } = callTextBody.parse(req.body ?? {});
    const body = text ?? 'Se preferir, é só tocar no botão abaixo para falar com a gente por ligação no WhatsApp.';
    const r = await send(a, id, 'call_button', () => ({ body, template: null }), (cr, to) =>
      deps.messaging.sendWhatsAppCallMessage(cr, { to, kind: 'call_button', text: body, buttonText: 'Ligar no WhatsApp' }),
    );
    return reply.status(r.status === 'sent' ? 201 : 502).send(r);
  });

  /**
   * Ligar para o cliente: o navegador manda a oferta de conexão (SDP); a Meta chama o
   * cliente e devolve a resposta de conexão pelo webhook (GET /whatsapp/calls/:id).
   */
  app.post('/whatsapp/conversations/:id/call', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { sdp } = sdpBody.parse(req.body);
    const prep = await db.withAuth(a, async (c) => {
      const conv = await loadConversation(c, id);
      requireStarted(a, conv);
      return { phone: conv.phone as string, creds: await creds(c, a, id) };
    });
    let waCallId: string;
    try {
      waCallId = (await deps.messaging.startWhatsAppCall(prep.creds, { to: prep.phone, sdp })).id.slice(0, 200);
    } catch (e) {
      const pe = e instanceof ProviderError ? e : null;
      if (pe?.status === 403) return reply.status(422).send({ error: 'no_call_permission', message: pe.message });
      return reply.status(502).send({ error: 'provider_error', message: pe?.message ?? 'Falha ao falar com o WhatsApp' });
    }
    // O aviso da Meta pode ter chegado antes e criado a linha: só completa quem ligou
    const row = await db.withAuth(a, async (c) => {
      const k = (await c.query(
        `INSERT INTO wa_calls (tenant_id, conversation_id, wa_call_id, direction, status, answered_by)
         VALUES ($1, $2, $3, 'out', 'calling', $4)
         ON CONFLICT (tenant_id, wa_call_id) DO UPDATE SET answered_by = EXCLUDED.answered_by
         RETURNING id`,
        [a.tenantId, id, waCallId, a.userId],
      )).rows[0];
      await c.query(
        `UPDATE wa_conversations SET last_outbound_at = now(), last_message_at = now(), last_message_preview = '📞 Ligação feita' WHERE id = $1`,
        [id],
      );
      return k;
    });
    return reply.status(201).send({ id: row.id });
  });

  /**
   * Credenciais do número das ligações: o escolhido (oficial, da empresa) ou o principal.
   * Número de QR Code não tem ligações; número de vendedor fica de fora (a configuração é da empresa).
   */
  async function callingCreds(c: Client, a: TenantAuth, numberId?: string) {
    if (!numberId) return { numberId: null as string | null, creds: await creds(c, a) };
    const n = (await c.query(`SELECT provider, owner_user_id FROM wa_numbers WHERE id = $1 AND secret_enc IS NOT NULL`, [numberId])).rows[0];
    if (!n || n.owner_user_id) throw unprocessable('Número não encontrado ou desconectado', 'number_disconnected');
    if (n.provider !== 'meta') throw unprocessable('Ligações só existem em números da API oficial da Meta', 'not_official');
    const ch = await loadWaCreds(c, a.tenantId, numberId, requireChannelKey(deps));
    if (!ch) throw unprocessable('Número desconectado', 'number_disconnected');
    return { numberId, creds: ch.creds };
  }
  /** A Meta recusou o token: o aviso fica também no cartão do número (Canais de atendimento). */
  async function callingFailed(a: TenantAuth, numberId: string | null, e: unknown, reply: FastifyReply) {
    const message = e instanceof ProviderError ? e.message : 'Falha ao falar com o WhatsApp';
    if (e instanceof ProviderError && e.status === 401) {
      await db.withAuth(a, async (c) => {
        const id = numberId ?? (await defaultNumberId(c, a.tenantId));
        if (id) await c.query('UPDATE wa_numbers SET checked_at = now(), check_error = $2 WHERE id = $1', [id, message.slice(0, 500)]);
      });
    }
    return reply.status(502).send({ error: e instanceof ProviderError && e.status === 401 ? 'token_rejected' : 'provider_error', message });
  }

  /** Ligações ligadas ou não no número (configuração na Meta). Gerente ou acima. */
  app.get('/whatsapp/calling', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const { numberId } = callingQuery.parse(req.query);
    const cc = await db.withAuth(a, (c) => callingCreds(c, a, numberId));
    try {
      return await deps.messaging.getWhatsAppCalling(cc.creds);
    } catch (e) {
      return callingFailed(a, cc.numberId, e, reply);
    }
  });

  app.put('/whatsapp/calling', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const { enabled, numberId } = callingBody.parse(req.body);
    const cc = await db.withAuth(a, (c) => callingCreds(c, a, numberId));
    try {
      await deps.messaging.setWhatsAppCalling(cc.creds, enabled);
    } catch (e) {
      return callingFailed(a, cc.numberId, e, reply);
    }
    return { enabled };
  });

  /** Transferir (gerente ou acima) e encerrar/reabrir (quem atende). */
  /**
   * Botões de WhatsApp do sistema (lead, card do funil, carteira): abre a conversa do contato no
   * Atendimento, criando-a se ainda não existe. Conversa nova fica com quem clicou (vendedor) ou
   * com o dono do lead. Se já existe e está com outro vendedor, 409 (o banco esconde a dele).
   */
  app.post('/whatsapp/conversations/open', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { numberId, ...rest } = openNumber.passthrough().parse(req.body ?? {});
    const b = openBody.parse(rest);
    return db.withAuth(a, async (c) => {
      if (!(await c.query(`SELECT 1 FROM wa_numbers WHERE secret_enc IS NOT NULL`)).rowCount) {
        throw unprocessable('Conecte o WhatsApp da empresa em Marketing › Canais para conversar pelo Atendimento', 'channel_not_configured');
      }
      let contact: { name: string | null; phone: string | null; leadId: string | null; ownerId: string | null };
      if ('phone' in b) {
        const phone = normalizeBrPhone(b.phone);
        if (!phone) throw unprocessable('Número inválido: informe DDD + número', 'missing_phone');
        if (a.role === 'seller' && (await c.query('SELECT wa_phone_owned_by_other($1) AS x', [phone])).rows[0].x) {
          throw conflict('Este número é de um lead ou cliente de outro vendedor. Peça ao gerente para transferir.', 'lead_owned');
        }
        // Lead que a pessoa enxerga com este número (o vendedor só enxerga os dele)
        const leads = (await c.query(
          `SELECT id, name, phone, owner_id FROM leads
            WHERE right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 8) = right($1, 8)
            ORDER BY (status = 'open') DESC, updated_at DESC LIMIT 20`, [phone])).rows;
        const l = leads.find((x) => normalizeBrPhone(x.phone) === phone);
        contact = { name: l?.name ?? b.name ?? null, phone, leadId: l?.id ?? null, ownerId: l?.owner_id ?? null };
      } else if ('leadId' in b) {
        const l = await loadVisibleLead(c, a, b.leadId);
        contact = { name: l.name, phone: l.phone, leadId: l.id, ownerId: l.owner_id };
      } else {
        const cu = (await c.query('SELECT id, name, phone, owner_id FROM customers WHERE id = $1', [b.customerId])).rows[0];
        if (!cu) throw notFound('Cliente não encontrado');
        const lead = (await c.query(`SELECT id FROM leads WHERE customer_id = $1 ORDER BY updated_at DESC LIMIT 1`, [cu.id])).rows[0];
        contact = { name: cu.name, phone: cu.phone, leadId: lead?.id ?? null, ownerId: cu.owner_id };
      }
      const phone = normalizeBrPhone(contact.phone);
      if (!phone) throw unprocessable('Sem celular válido (DDD + número) para o WhatsApp', 'missing_phone');
      const assignee = a.role === 'seller' ? a.userId : (contact.ownerId ?? a.userId);
      const conv = await ensureOutboundConversation(c, a, {
        phone, name: contact.name ? String(contact.name) : null, leadId: contact.leadId, assignee, numberId,
      });
      if (!conv) throw conflict('A conversa de WhatsApp deste contato está com outro vendedor', 'conversation_taken');
      await takeIfUnassigned(c, a, conv);
      return { conversationId: conv.id as string };
    });
  });

  app.patch('/whatsapp/conversations/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = patchBody.parse(req.body);
    if (b.assignedTo !== undefined && !atLeast(a.role, 'manager')) throw forbidden('Só gerente ou administrador transfere conversas');
    return db.withAuth(a, async (c) => {
      requireStarted(a, await loadConversation(c, id));
      const conv = await loadConversation(c, id, true);
      if (b.assignedTo) {
        const u = (await c.query('SELECT role FROM users WHERE id = $1 AND active', [b.assignedTo])).rows[0];
        if (!u) throw unprocessable('Pessoa inválida ou inativa', 'invalid_user');
        // número de um vendedor: entre os vendedores, só ele atende por ele
        const owner = conv.number_id ? await numberOwner(c, conv.number_id) : null;
        if (owner && u.role === 'seller' && b.assignedTo !== owner) {
          throw unprocessable('Este número é de outro vendedor: só ele ou um gestor pode atender esta conversa', 'seller_number');
        }
        await c.query('UPDATE wa_conversations SET assigned_to = $2 WHERE id = $1', [id, b.assignedTo]);
        if (b.moveLead && conv.lead_id) await updateLead(c, a, conv.lead_id, { ownerId: b.assignedTo });
      } else if (b.assignedTo === null) {
        await c.query('UPDATE wa_conversations SET assigned_to = NULL WHERE id = $1', [id]);
      }
      if (b.assignedTo !== undefined) {
        await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'whatsapp.conversation_transferred', targetType: 'wa_conversation', targetId: id, metadata: { to: b.assignedTo, moveLead: b.moveLead } });
      }
      if (b.status) {
        const r = await c.query(`UPDATE wa_conversations SET status = $2 WHERE id = $1 AND status <> $2 RETURNING lead_id`, [id, b.status]);
        // Atendimento finalizado: entra no histórico do lead (e dispara as automações desse gatilho)
        if (b.status === 'closed' && r.rows[0]?.lead_id) {
          await c.query(`INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data) VALUES ($1, $2, $3, 'conversation_closed', $4)`,
            [a.tenantId, r.rows[0].lead_id, a.userId, JSON.stringify({ channel: 'whatsapp', conversationId: id })]);
        }
      }
      return { ok: true };
    });
  });
}
