import { randomBytes } from 'node:crypto';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { loadAttendanceSettings } from '../lib/attendance.js';

/**
 * Caixa de e-mail do Atendimento (migration 025).
 *
 * A Resend recebe os e-mails no domínio de recebimento da plataforma e avisa o webhook;
 * o worker (papel da plataforma) roda processEmailReceived:
 *  - c-<código>@dominio → resposta do cliente a uma conversa (o código é da conversa);
 *  - a-<código>@dominio → endereço de encaminhamento da empresa (o código é da empresa).
 * Busca o conteúdo na Resend, acha/cria a conversa do remetente, liga ao lead pelo e-mail
 * e grava a mensagem. Aviso repetido não duplica (id da Resend, único por empresa).
 *
 * E-mail de desconhecido NÃO cria lead (spam e newsletters encheriam o funil): a conversa
 * fica sem lead e qualquer pessoa da empresa pode criar o lead pela tela.
 */

export const MAX_TEXT = 100_000;
export const MAX_HTML = 300_000;

/** Código aleatório de endereço (32 caracteres hexadecimais; não usa dado pessoal). */
export const newToken = () => randomBytes(16).toString('hex');

/** "Nome <email@x>" ou "email@x" → { email (minúsculo), name }. Inválido → null. */
export function parseAddress(raw: unknown): { email: string; name: string | null } | null {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 600) return null;
  const m = s.match(/^\s*(?:"?([^"<]*?)"?\s*)?<([^<>\s]+@[^<>\s]+)>\s*$/);
  const email = (m ? m[2] : s).trim().toLowerCase();
  if (email.length > 254 || !/^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/.test(email)) return null;
  const name = m?.[1]?.trim().replace(/\s+/g, ' ').slice(0, 120) || null;
  return { email, name };
}

/** Endereço de recebimento: c-<código> (conversa) ou a-<código> (empresa). */
export function inboundTarget(addresses: unknown[], domain: string): { kind: 'conversation' | 'inbox'; token: string } | null {
  let inbox: string | null = null;
  for (const raw of addresses) {
    const a = parseAddress(raw);
    if (!a) continue;
    const at = a.email.lastIndexOf('@');
    if (a.email.slice(at + 1) !== domain) continue;
    const m = a.email.slice(0, at).match(/^([ca])-([a-z0-9]{16,32})$/);
    if (!m) continue;
    if (m[1] === 'c') return { kind: 'conversation', token: m[2] }; // resposta a uma conversa tem prioridade
    inbox ??= m[2];
  }
  return inbox ? { kind: 'inbox', token: inbox } : null;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** HTML → texto simples (para e-mails que só têm a versão HTML). */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (all, e: string) => {
      if (e[0] === '#') {
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
      }
      return ENTITIES[e.toLowerCase()] ?? all;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Primeira linha "nova" do texto (pula citação "> ..." e "Em ..., escreveu:"). */
export function previewOf(text: string | null, subject: string | null): string {
  for (const line of (text ?? '').split('\n')) {
    const l = line.trim();
    if (!l || l.startsWith('>')) continue;
    if (/^(em|on)\s.+(escreveu|wrote):$/i.test(l)) break;
    return l.slice(0, 200);
  }
  return (subject || '(sem assunto)').slice(0, 200);
}

/** Lead da empresa com este e-mail (prefere o em aberto mais recente). */
async function findLeadByEmail(c: Client, tenantId: string, email: string) {
  return (
    await c.query(
      `SELECT id, owner_id FROM leads WHERE tenant_id = $1 AND lower(email) = $2
        ORDER BY (status = 'open') DESC, updated_at DESC LIMIT 1`,
      [tenantId, email],
    )
  ).rows[0] ?? null;
}

/** Vendedor ativo com menos conversas de e-mail abertas (rodízio simples); sem vendedores, o proprietário. Rodízio desligado: sem responsável. */
async function nextAssignee(c: Client, tenantId: string): Promise<string | null> {
  if (!(await loadAttendanceSettings(c, tenantId)).autoAssign) return null;
  const r = await c.query(
    `SELECT u.id FROM users u
       LEFT JOIN email_conversations e ON e.assigned_to = u.id AND e.status = 'open'
      WHERE u.tenant_id = $1 AND u.active AND u.role = 'seller'
      GROUP BY u.id ORDER BY count(e.id), min(u.created_at) LIMIT 1`,
    [tenantId],
  );
  if (r.rows[0]) return r.rows[0].id;
  return (await c.query(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'owner' AND active LIMIT 1`, [tenantId])).rows[0]?.id ?? null;
}

/**
 * Conversa do remetente na empresa (uma por e-mail). Trava a linha contra dois avisos simultâneos.
 * `preferred`: responsável quando o e-mail chegou na caixa própria de alguém (é com ele que o
 * cliente está falando); sem isso, o dono do lead e depois o rodízio.
 */
export async function ensureConversation(c: Client, tenantId: string, email: string, name: string | null, preferred: string | null = null) {
  const found = (await c.query('SELECT * FROM email_conversations WHERE tenant_id = $1 AND email = $2 FOR UPDATE', [tenantId, email])).rows[0];
  if (found) {
    if (!found.assigned_to && preferred) {
      await c.query('UPDATE email_conversations SET assigned_to = $2 WHERE id = $1', [found.id, preferred]);
      found.assigned_to = preferred;
    }
    return found;
  }
  const lead = await findLeadByEmail(c, tenantId, email);
  const assignee = preferred ?? lead?.owner_id ?? (await nextAssignee(c, tenantId));
  return (
    await c.query(
      `INSERT INTO email_conversations (tenant_id, email, contact_name, reply_token, lead_id, assigned_to)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, email) DO UPDATE SET contact_name = coalesce(email_conversations.contact_name, EXCLUDED.contact_name)
       RETURNING *`,
      [tenantId, email, name, newToken(), lead?.id ?? null, assignee],
    )
  ).rows[0];
}

export const addrList = (v: unknown) =>
  (Array.isArray(v) ? v : []).map(parseAddress).filter((x): x is { email: string; name: string | null } => !!x).map((x) => x.email).slice(0, 50);

/** Job "email.received": e-mail que chegou no domínio de recebimento. */
export async function processEmailReceived(deps: Deps, payload: any) {
  const { EMAIL_INBOUND_DOMAIN: domain, EMAIL_INBOUND_API_KEY: apiKey } = deps.config;
  if (!domain || !apiKey) return; // recebimento desligado: descarta
  const d = payload?.data ?? {};
  const emailId = String(d.email_id ?? '');
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(emailId)) return;
  const target = inboundTarget([...(d.to ?? []), ...(d.received_for ?? []), ...(d.cc ?? [])], domain);
  if (!target) return; // endereço que não é de nenhuma conversa/empresa

  // Para qual empresa? (antes de buscar o conteúdo: e-mail para endereço inexistente nem é baixado)
  const route = await deps.db.withPlatform(async (c) =>
    target.kind === 'conversation'
      ? (await c.query('SELECT tenant_id, id AS conversation_id FROM email_conversations WHERE reply_token = $1', [target.token])).rows[0]
      : (await c.query('SELECT tenant_id, NULL::uuid AS conversation_id FROM email_inboxes WHERE token = $1', [target.token])).rows[0],
  );
  if (!route) return;

  const e = await deps.messaging.getReceivedEmail(apiKey, emailId); // falha de rede → o job tenta de novo
  const from = parseAddress(e.from) ?? parseAddress(d.from);
  if (!from) return;
  if (from.email.endsWith(`@${domain}`)) return; // nunca processa e-mail vindo do próprio domínio (evita laço)

  const text = (e.text?.trim() ? e.text : e.html ? htmlToText(e.html) : '').slice(0, MAX_TEXT) || null;
  const html = e.html && e.html.length <= MAX_HTML ? e.html : null;
  const subject = (e.subject || String(d.subject ?? '')).replace(/[\r\n]+/g, ' ').slice(0, 998) || null;
  const messageId = (e.messageId ?? (typeof d.message_id === 'string' ? d.message_id : null))?.slice(0, 998) ?? null;
  const attachments = e.attachments.slice(0, 50).map((a) => ({
    filename: (a.filename ?? 'anexo').slice(0, 200), contentType: a.contentType.slice(0, 100), size: a.size,
  }));
  const at = new Date(typeof d.created_at === 'string' && !Number.isNaN(Date.parse(d.created_at)) ? d.created_at : Date.now());

  await deps.db.withPlatform(async (c) => {
    const conv = route.conversation_id
      ? (await c.query('SELECT * FROM email_conversations WHERE id = $1 FOR UPDATE', [route.conversation_id])).rows[0]
      : await ensureConversation(c, route.tenant_id, from.email, from.name);
    if (!conv) return;
    await storeInbound(c, conv, {
      providerId: emailId, messageId, from, to: addrList(e.to), cc: addrList(e.cc), subject, text, html, attachments, at, mailboxId: null,
    });
  });
}

export interface InboundMail {
  providerId: string; messageId: string | null; from: { email: string; name: string | null };
  to: string[]; cc: string[]; subject: string | null; text: string | null; html: string | null;
  attachments: { filename: string; contentType: string; size: number }[]; at: Date; mailboxId: string | null;
}

/**
 * Grava um e-mail recebido na conversa (já travada com FOR UPDATE) e atualiza a lista.
 * Não duplica: mesmo id do provedor, ou o mesmo Message-ID já recebido nesta conversa
 * (ex.: o cliente mandou para o vendedor com cópia para o marketing). Devolve se gravou.
 */
export async function storeInbound(c: Client, conv: any, m: InboundMail): Promise<boolean> {
  if (!conv.lead_id) {
    // Lead criado depois da conversa: liga agora
    const lead = await findLeadByEmail(c, conv.tenant_id, conv.email);
    if (lead) await c.query('UPDATE email_conversations SET lead_id = $2, assigned_to = coalesce(assigned_to, $3) WHERE id = $1', [conv.id, lead.id, lead.owner_id]);
  }
  if (m.messageId) {
    const dup = await c.query(`SELECT 1 FROM email_messages WHERE conversation_id = $1 AND direction = 'in' AND message_id = $2 LIMIT 1`, [conv.id, m.messageId]);
    if (dup.rowCount) return false;
  }
  const ins = await c.query(
    `INSERT INTO email_messages (tenant_id, conversation_id, direction, provider_id, message_id, from_email, from_name,
                                 to_emails, cc_emails, subject, body_text, body_html, attachments, status, created_at, mailbox_id)
     VALUES ($1, $2, 'in', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'received', $13, $14)
     ON CONFLICT (tenant_id, provider_id) DO NOTHING RETURNING id`,
    [conv.tenant_id, conv.id, m.providerId, m.messageId, m.from.email, m.from.name, m.to, m.cc, m.subject, m.text, m.html,
     JSON.stringify(m.attachments), m.at, m.mailboxId],
  );
  if (!ins.rowCount) return false; // aviso repetido
  await c.query(
    `UPDATE email_conversations
        SET unread_count = unread_count + 1, status = 'open',
            last_inbound_at = GREATEST(coalesce(last_inbound_at, $2), $2),
            last_message_at = GREATEST(coalesce(last_message_at, $2), $2),
            last_message_preview = $3, last_subject = coalesce($4, last_subject),
            contact_name = coalesce(contact_name, $5)
      WHERE id = $1`,
    [conv.id, m.at, previewOf(m.text, m.subject), m.subject, conv.email === m.from.email ? m.from.name : null],
  );
  return true;
}
