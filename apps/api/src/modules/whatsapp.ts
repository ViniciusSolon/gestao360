import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { forbidden, notFound, unprocessable } from '../lib/errors.js';
import { ProviderError, type WhatsAppCreds } from '../messaging/providers.js';
import { guard, idParam, params } from './common.js';
import { loadChannelCreds, requireChannelKey } from './channels.js';

/** A Meta só aceita texto livre até 24 h depois da última mensagem do cliente. */
export const WINDOW_MS = 24 * 3600 * 1000;

const listQuery = z.object({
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
const patchBody = z
  .object({ assignedTo: z.string().uuid().optional(), status: z.enum(['open', 'closed']).optional() })
  .refine((b) => b.assignedTo !== undefined || b.status !== undefined, 'Nada para alterar');

/** Conversa visível para a pessoa (o banco já esconde as de outros vendedores). */
async function loadConversation(c: Client, id: string, lock = false) {
  const r = await c.query(`SELECT * FROM wa_conversations WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  if (!r.rows[0]) throw notFound('Conversa não encontrada');
  return r.rows[0];
}

const windowOpen = (lastInbound: Date | string | null) => !!lastInbound && Date.now() - new Date(lastInbound).getTime() < WINDOW_MS;

export async function whatsappRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  /** Situação do atendimento (sem nenhum segredo). */
  app.get('/whatsapp/status', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const connected = await db.withAuth(a, async (c) => !!(await c.query(`SELECT 1 FROM tenant_channels WHERE channel = 'whatsapp'`)).rowCount);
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
    const where = ['w.status = $1'];
    const p: unknown[] = [q.status];
    if (q.filter === 'mine') { p.push(a.userId); where.push(`w.assigned_to = $${p.length}`); }
    if (q.filter === 'unread') where.push('w.unread_count > 0');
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
                (w.last_inbound_at > now() - interval '24 hours') AS window_open
           FROM wa_conversations w
           LEFT JOIN leads l ON l.id = w.lead_id
           LEFT JOIN users u ON u.id = w.assigned_to
          WHERE ${where.join(' AND ')}
          ORDER BY w.last_message_at DESC NULLS LAST LIMIT 200`,
        p,
      )).rows,
    );
  });

  app.get('/whatsapp/conversations/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const conv = await loadConversation(c, id);
      const messages = await c.query(
        `SELECT * FROM (SELECT m.id, m.direction, m.type, m.body, m.template, m.status, m.error, m.created_at, u.name AS sent_by_name
           FROM wa_messages m LEFT JOIN users u ON u.id = m.sent_by WHERE m.conversation_id = $1 ORDER BY m.id DESC LIMIT 300) x ORDER BY id`,
        [id],
      );
      const lead = conv.lead_id
        ? await c.query(
            `SELECT l.id, l.name, l.company, l.email, l.phone, l.status, l.value_cents, s.name AS stage_name, u.name AS owner_name
               FROM leads l JOIN pipeline_stages s ON s.id = l.stage_id LEFT JOIN users u ON u.id = l.owner_id WHERE l.id = $1`,
            [conv.lead_id],
          )
        : null;
      const assignee = conv.assigned_to ? await c.query('SELECT name FROM users WHERE id = $1', [conv.assigned_to]) : null;
      return {
        ...conv,
        assigned_name: assignee?.rows[0]?.name ?? null,
        window_open: windowOpen(conv.last_inbound_at),
        window_closes_at: conv.last_inbound_at ? new Date(new Date(conv.last_inbound_at).getTime() + WINDOW_MS) : null,
        lead: lead?.rows[0] ?? null,
        messages: messages.rows.map((m) => ({ ...m, id: String(m.id) })),
      };
    });
  });

  app.post('/whatsapp/conversations/:id/read', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      await loadConversation(c, id);
      await c.query('UPDATE wa_conversations SET unread_count = 0 WHERE id = $1', [id]);
      return { ok: true };
    });
  });

  /**
   * Grava a mensagem como "enviando", fala com a Meta FORA da transação e depois
   * grava o resultado (enviada com o id da Meta, ou falha com o motivo).
   */
  async function send(a: TenantAuth, id: string, kind: 'text' | 'template', build: (conv: any) => { body: string | null; template: string | null }, call: (creds: WhatsAppCreds, to: string, language: string) => Promise<{ id: string }>) {
    const key = requireChannelKey(deps);
    const prep = await db.withAuth(a, async (c) => {
      const conv = await loadConversation(c, id, true);
      if (kind === 'text' && !windowOpen(conv.last_inbound_at)) {
        throw unprocessable('Passaram 24 h desde a última mensagem do cliente. Pela regra do WhatsApp, agora só dá para enviar um modelo aprovado.', 'window_closed');
      }
      const ch = await loadChannelCreds(c, a.tenantId, 'whatsapp', key);
      if (!ch || ch.channel !== 'whatsapp') throw unprocessable('Conecte o WhatsApp em Organização › Canais', 'channel_not_configured');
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

  /** Transferir (gerente ou acima) e encerrar/reabrir (quem atende). */
  app.patch('/whatsapp/conversations/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = patchBody.parse(req.body);
    if (b.assignedTo !== undefined && !atLeast(a.role, 'manager')) throw forbidden('Só gerente ou administrador transfere conversas');
    return db.withAuth(a, async (c) => {
      await loadConversation(c, id, true);
      if (b.assignedTo) {
        const u = (await c.query('SELECT 1 FROM users WHERE id = $1 AND active', [b.assignedTo])).rowCount;
        if (!u) throw unprocessable('Pessoa inválida ou inativa', 'invalid_user');
        await c.query('UPDATE wa_conversations SET assigned_to = $2 WHERE id = $1', [id, b.assignedTo]);
      }
      if (b.status) await c.query('UPDATE wa_conversations SET status = $2 WHERE id = $1', [id, b.status]);
      return { ok: true };
    });
  });
}
