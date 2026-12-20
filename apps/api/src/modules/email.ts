import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { ProviderError, type EmailCreds } from '../messaging/providers.js';
import { newToken, previewOf } from '../messaging/email-inbox.js';
import { guard, idParam, params } from './common.js';
import { loadAttendanceSettings, senderFor } from '../lib/attendance.js';
import { loadChannelCreds, requireChannelKey } from './channels.js';
import { mailboxConfigOf, type MailboxRow } from '../messaging/mailbox-sync.js';
import { newMessageId, type MailboxConfig } from '../messaging/mailbox.js';

/**
 * Caixa de e-mail do Atendimento (migration 025): conversas por e-mail com os clientes.
 * Recebimento: webhook da Resend → worker (messaging/email-inbox.ts).
 * Envio: pela conta de e-mail da empresa (Marketing › Canais), com "Responder para"
 * apontando para a conversa, para a resposta do cliente voltar para cá.
 */

const listQuery = z.object({
  filter: z.enum(['mine', 'unread', 'all']).default('all'),
  status: z.enum(['open', 'closed']).default('open'),
  q: z.string().trim().max(100).optional(),
});
const oneLine = (max: number) => z.string().trim().max(max).refine((s) => !/[\r\n]/.test(s), 'Sem quebra de linha');
const replyBody = z.object({ text: z.string().trim().min(1).max(50000), subject: oneLine(200).optional() });
const newBody = z.object({ leadId: z.string().uuid(), subject: oneLine(200).pipe(z.string().min(1)), text: z.string().trim().min(1).max(50000) });
const patchBody = z
  .object({ assignedTo: z.string().uuid().optional(), status: z.enum(['open', 'closed']).optional() })
  .refine((b) => b.assignedTo !== undefined || b.status !== undefined, 'Nada para alterar');
const msgParam = z.object({ id: z.string().regex(/^\d{1,18}$/) });

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** Texto digitado → HTML simples (parágrafos e quebras de linha preservados). */
export const textToHtml = (t: string) =>
  `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#111">${escapeHtml(t).replace(/\r?\n/g, '<br>')}</div>`;
/** "Re: assunto" sem repetir o "Re:". */
export const replySubject = (s: string | null) => (!s ? 'Atendimento' : /^(re|res|resp)\s*:/i.test(s) ? s : `Re: ${s}`);

async function loadConversation(c: Client, id: string, lock = false) {
  const r = await c.query(`SELECT * FROM email_conversations WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  if (!r.rows[0]) throw notFound('Conversa não encontrada');
  return r.rows[0];
}

/** Endereço de resposta da conversa (as respostas voltam para o Atendimento), se o recebimento está configurado. */
export function inboundReplyTo(config: Deps['config'], token: string) {
  const receiveReady = !!(config.EMAIL_INBOUND_DOMAIN && config.EMAIL_INBOUND_API_KEY && config.EMAIL_WEBHOOK_SECRET);
  return receiveReady ? `c-${token}@${config.EMAIL_INBOUND_DOMAIN}` : undefined;
}

export async function emailRoutes(app: FastifyInstance, deps: Deps) {
  const { db, config } = deps;
  const receiveReady = !!(config.EMAIL_INBOUND_DOMAIN && config.EMAIL_INBOUND_API_KEY && config.EMAIL_WEBHOOK_SECRET);
  const replyTo = (token: string) => inboundReplyTo(config, token);

  /** Situação da caixa (sem nenhum segredo). */
  app.get('/email/status', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const [ch, mb] = await db.withAuth(a, async (c) => [
      (await c.query(`SELECT settings FROM tenant_channels WHERE channel = 'email'`)).rows[0],
      (await c.query(`SELECT email, status, last_error FROM user_mailboxes WHERE kind = 'seller' AND user_id = $1`, [a.userId])).rows[0] ?? null,
    ]);
    return {
      sendReady: !!ch || !!mb, fromEmail: mb?.email ?? ch?.settings?.fromEmail ?? null, receiveReady, webhookPath: '/api/webhooks/email',
      mailbox: mb ? { email: mb.email, status: mb.status, lastError: mb.last_error } : null,
    };
  });

  /** Endereço de encaminhamento da empresa (criado na primeira consulta). Gerente ou acima. */
  app.get('/email/inbox', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    if (!receiveReady) return { address: null };
    const token = await db.withAuth(a, async (c) => {
      await c.query('INSERT INTO email_inboxes (tenant_id, token) VALUES ($1, $2) ON CONFLICT (tenant_id) DO NOTHING', [a.tenantId, newToken()]);
      return (await c.query('SELECT token FROM email_inboxes WHERE tenant_id = $1', [a.tenantId])).rows[0].token as string;
    });
    return { address: `a-${token}@${config.EMAIL_INBOUND_DOMAIN}` };
  });

  app.get('/email/conversations', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const q = listQuery.parse(req.query);
    const where = ['e.status = $1'];
    const p: unknown[] = [q.status];
    if (q.filter === 'mine') { p.push(a.userId); where.push(`e.assigned_to = $${p.length}`); }
    if (q.filter === 'unread') where.push('e.unread_count > 0');
    if (q.q) {
      p.push(`%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
      const n = p.length;
      where.push(`(e.contact_name ILIKE $${n} OR l.name ILIKE $${n} OR e.email ILIKE $${n} OR e.last_subject ILIKE $${n})`);
    }
    return db.withAuth(a, async (c) =>
      (await c.query(
        `SELECT e.id, e.email, e.contact_name, e.lead_id, l.name AS lead_name, e.assigned_to, u.name AS assigned_name,
                e.status, e.unread_count, e.last_subject, e.last_message_at, e.last_message_preview
           FROM email_conversations e
           LEFT JOIN leads l ON l.id = e.lead_id
           LEFT JOIN users u ON u.id = e.assigned_to
          WHERE ${where.join(' AND ')}
          ORDER BY e.last_message_at DESC NULLS LAST LIMIT 200`,
        p,
      )).rows,
    );
  });

  app.get('/email/conversations/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const conv = await loadConversation(c, id);
      const messages = await c.query(
        `SELECT * FROM (SELECT m.id, m.direction, m.from_email, m.from_name, m.to_emails, m.cc_emails, m.subject, m.body_text,
                               (m.body_html IS NOT NULL) AS has_html, m.attachments, m.status, m.error, m.created_at, u.name AS sent_by_name
           FROM email_messages m LEFT JOIN users u ON u.id = m.sent_by WHERE m.conversation_id = $1 ORDER BY m.id DESC LIMIT 200) x ORDER BY id`,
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
        id: conv.id, email: conv.email, contact_name: conv.contact_name, lead_id: conv.lead_id, assigned_to: conv.assigned_to,
        assigned_name: assignee?.rows[0]?.name ?? null, status: conv.status, unread_count: conv.unread_count,
        last_subject: conv.last_subject, last_message_at: conv.last_message_at,
        lead: lead?.rows[0] ?? null,
        messages: messages.rows.map((m) => ({ ...m, id: String(m.id) })),
      };
    });
  });

  /** Versão formatada (HTML) de um e-mail. A tela mostra isolada (sem scripts nem imagens externas). */
  app.get('/email/messages/:id/html', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(msgParam, req);
    const row = await db.withAuth(a, async (c) => (await c.query('SELECT body_html FROM email_messages WHERE id = $1', [id])).rows[0]);
    if (!row?.body_html) throw notFound('E-mail sem versão formatada');
    return { html: row.body_html };
  });

  app.post('/email/conversations/:id/read', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      await loadConversation(c, id);
      await c.query('UPDATE email_conversations SET unread_count = 0 WHERE id = $1', [id]);
      return { ok: true };
    });
  });

  /**
   * Grava o e-mail como "enviando", fala com a Resend FORA da transação e depois grava o
   * resultado. Responder: encadeia com a última mensagem do cliente (In-Reply-To/References).
   */
  async function send(a: TenantAuth, id: string, b: { text: string; subject?: string }) {
    const key = requireChannelKey(deps);
    const prep = await db.withAuth(a, async (c) => {
      const conv = await loadConversation(c, id, true);
      // Caixa própria de quem responde (migration 029): sai pelo SMTP dela e a resposta volta para ela.
      const mb = (await c.query(`SELECT * FROM user_mailboxes WHERE kind = 'seller' AND user_id = $1`, [a.userId])).rows[0] as MailboxRow | undefined;
      const ch = mb ? null : await loadChannelCreds(c, a.tenantId, 'email', key);
      if (!mb && (!ch || ch.channel !== 'email')) throw unprocessable('Conecte o seu e-mail (Meu e-mail) ou o e-mail da empresa em Marketing › Canais', 'channel_not_configured');
      const thread = (await c.query(
        `SELECT direction, message_id FROM email_messages WHERE conversation_id = $1 AND message_id IS NOT NULL ORDER BY id DESC LIMIT 10`, [id],
      )).rows;
      const lastIn = thread.find((m) => m.direction === 'in')?.message_id as string | undefined;
      const headers: Record<string, string> = {};
      if (lastIn) {
        headers['In-Reply-To'] = lastIn;
        headers.References = thread.map((m) => m.message_id).reverse().join(' ').slice(0, 2000);
      }
      const subject = b.subject?.trim() || replySubject(conv.last_subject);
      let via: { kind: 'mailbox'; cfg: MailboxConfig; messageId: string } | { kind: 'resend'; creds: EmailCreds };
      let fromEmail: string, fromName: string;
      if (mb) {
        const cfg = mailboxConfigOf(mb, key);
        via = { kind: 'mailbox', cfg, messageId: newMessageId(cfg.email) };
        fromEmail = cfg.email; fromName = cfg.displayName;
      } else {
        // Remetente: o e-mail do próprio vendedor (mesmo domínio da empresa) ou o da empresa
        const me = (await c.query('SELECT name, email FROM users WHERE id = $1', [a.userId])).rows[0] ?? null;
        const company = ch!.creds as EmailCreds;
        const creds: EmailCreds = { ...company, ...senderFor(company, me, (await loadAttendanceSettings(c, a.tenantId)).emailPerSeller) };
        via = { kind: 'resend', creds };
        fromEmail = creds.fromEmail; fromName = creds.fromName;
      }
      const msg = (await c.query(
        `INSERT INTO email_messages (tenant_id, conversation_id, direction, from_email, from_name, to_emails, subject, body_text, status, sent_by,
                                     mailbox_id, message_id)
         VALUES ($1, $2, 'out', $3, $4, $5, $6, $7, 'sending', $8, $9, $10) RETURNING id, created_at`,
        [a.tenantId, id, fromEmail, fromName, [conv.email], subject, b.text, a.userId,
         mb?.id ?? null, via.kind === 'mailbox' ? via.messageId : null],
      )).rows[0];
      await c.query(
        `UPDATE email_conversations SET last_outbound_at = $2, last_message_at = $2, last_message_preview = $3, last_subject = $4, unread_count = 0 WHERE id = $1`,
        [id, msg.created_at, previewOf(b.text, subject), subject],
      );
      return { msgId: String(msg.id), to: conv.email as string, token: conv.reply_token as string, via, subject, headers };
    });
    let result: { status: 'sent' | 'failed'; providerId: string | null; error: string | null };
    try {
      const m = { to: prep.to, subject: prep.subject, text: b.text, html: textToHtml(b.text), headers: prep.headers };
      const r = prep.via.kind === 'mailbox'
        ? await deps.messaging.sendMailbox(prep.via.cfg, { ...m, messageId: prep.via.messageId })
        : await deps.messaging.sendEmail(prep.via.creds, { ...m, replyTo: replyTo(prep.token) }, `email-msg-${prep.msgId}`);
      result = { status: 'sent', providerId: prep.via.kind === 'mailbox' ? null : r.id.slice(0, 200), error: null };
    } catch (e) {
      result = { status: 'failed', providerId: null, error: (e instanceof ProviderError ? e.message : 'Falha ao enviar').slice(0, 500) };
    }
    await db.withAuth(a, (c) =>
      c.query('UPDATE email_messages SET status = $2, provider_id = $3, error = $4 WHERE id = $1 AND status = $5', [prep.msgId, result.status, result.providerId, result.error, 'sending']),
    );
    return { id: prep.msgId, status: result.status, error: result.error };
  }

  app.post('/email/conversations/:id/reply', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = replyBody.parse(req.body);
    const r = await send(a, id, b);
    return reply.status(r.status === 'sent' ? 201 : 502).send(r);
  });

  /**
   * E-mail novo para um lead: abre (ou reaproveita) a conversa com o e-mail do lead.
   * A conversa existe mesmo se o envio falhar: 201 enviado, 200 com status "failed".
   */
  app.post('/email/conversations', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const b = newBody.parse(req.body);
    const convId = await db.withAuth(a, async (c) => {
      const lead = (await c.query('SELECT id, name, email, owner_id FROM leads WHERE id = $1', [b.leadId])).rows[0];
      if (!lead) throw notFound('Lead não encontrado');
      const email = String(lead.email ?? '').trim().toLowerCase();
      if (!/^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/.test(email) || email.length > 254) throw unprocessable('O lead não tem um e-mail válido', 'lead_without_email');
      const assignee = a.role === 'seller' ? a.userId : (lead.owner_id ?? a.userId);
      await c.query(
        `INSERT INTO email_conversations (tenant_id, email, contact_name, reply_token, lead_id, assigned_to)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tenant_id, email) DO NOTHING`,
        [a.tenantId, email, String(lead.name).slice(0, 120), newToken(), lead.id, assignee],
      );
      const conv = (await c.query('SELECT id, lead_id FROM email_conversations WHERE tenant_id = $1 AND email = $2', [a.tenantId, email])).rows[0];
      if (!conv) throw conflict('A conversa com este e-mail está com outro vendedor', 'conversation_taken');
      if (!conv.lead_id) await c.query('UPDATE email_conversations SET lead_id = $2 WHERE id = $1', [conv.id, lead.id]);
      return conv.id as string;
    });
    const r = await send(a, convId, { text: b.text, subject: b.subject });
    return reply.status(r.status === 'sent' ? 201 : 200).send({ ...r, conversationId: convId });
  });

  /** Liga a conversa ao lead com o mesmo e-mail (ex.: depois de criar o lead pela tela). */
  app.post('/email/conversations/:id/link-lead', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const conv = await loadConversation(c, id, true);
      if (conv.lead_id) return { leadId: conv.lead_id };
      const lead = (await c.query(
        `SELECT id FROM leads WHERE tenant_id = $1 AND lower(email) = $2 ORDER BY (status = 'open') DESC, updated_at DESC LIMIT 1`,
        [a.tenantId, conv.email],
      )).rows[0];
      if (!lead) throw unprocessable('Nenhum lead com este e-mail', 'lead_not_found');
      await c.query('UPDATE email_conversations SET lead_id = $2 WHERE id = $1', [id, lead.id]);
      return { leadId: lead.id };
    });
  });

  /** Transferir (gerente ou acima) e encerrar/reabrir (quem atende). */
  app.patch('/email/conversations/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = patchBody.parse(req.body);
    if (b.assignedTo !== undefined && !atLeast(a.role, 'manager')) throw forbidden('Só gerente ou administrador transfere conversas');
    return db.withAuth(a, async (c) => {
      await loadConversation(c, id, true);
      if (b.assignedTo) {
        const u = (await c.query('SELECT 1 FROM users WHERE id = $1 AND active', [b.assignedTo])).rowCount;
        if (!u) throw unprocessable('Pessoa inválida ou inativa', 'invalid_user');
        await c.query('UPDATE email_conversations SET assigned_to = $2 WHERE id = $1', [id, b.assignedTo]);
      }
      if (b.status) {
        const r = await c.query(`UPDATE email_conversations SET status = $2 WHERE id = $1 AND status <> $2 RETURNING lead_id`, [id, b.status]);
        if (b.status === 'closed' && r.rows[0]?.lead_id) {
          await c.query(`INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data) VALUES ($1, $2, $3, 'conversation_closed', $4)`,
            [a.tenantId, r.rows[0].lead_id, a.userId, JSON.stringify({ channel: 'email', conversationId: id })]);
        }
      }
      return { ok: true };
    });
  });
}
