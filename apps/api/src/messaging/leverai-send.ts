import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { loadChannelCreds } from '../modules/channels.js';
import { loadWaCreds, windowOpenSql } from '../modules/wa-numbers.js';
import { inboundReplyTo, textToHtml } from '../modules/email.js';
import { mailboxConfigOf, type MailboxRow } from './mailbox-sync.js';
import { ProviderError, type EmailCreds } from './providers.js';

/**
 * Envio das mensagens que o LeverAI preparou e a pessoa confirmou (jobs leverai.whatsapp e
 * leverai.email). Roda no worker (papel da plataforma). A mensagem já está gravada na conversa
 * do lead como "enviando"; aqui só sai pelo provedor e o resultado é gravado.
 *
 * Nunca envia duas vezes: antes de chamar o provedor a mensagem é "reservada" de forma atômica
 * (o erro fica pré-preenchido com o aviso de envio interrompido). Se o worker cair no meio, o
 * job volta, encontra a reserva e marca FALHA sem reenviar — melhor não entregar do que
 * entregar duas vezes (mesma regra das campanhas).
 */
const INTERRUPTED = 'Envio interrompido; não reenviado para evitar mensagem duplicada';
const ACTIVE_TENANT = ['active', 'past_due', 'trialing'];

async function claim(deps: Deps, table: 'wa_messages' | 'email_messages', id: string) {
  const r = await deps.db.platform.query(
    `UPDATE ${table} SET error = $2 WHERE id = $1 AND direction = 'out' AND status = 'sending' AND error IS NULL RETURNING id`, [id, INTERRUPTED]);
  if (r.rowCount) return true;
  // já reservada por uma tentativa anterior que não terminou: fecha como falha, sem reenviar
  await deps.db.platform.query(`UPDATE ${table} SET status = 'failed' WHERE id = $1 AND status = 'sending' AND error = $2`, [id, INTERRUPTED]);
  return false;
}

async function finish(deps: Deps, table: 'wa_messages' | 'email_messages', id: string, res: { ok: true; providerId: string | null } | { ok: false; error: string }) {
  if (table === 'wa_messages') {
    await deps.db.platform.query(`UPDATE wa_messages SET status = $2, wa_message_id = $3, error = $4 WHERE id = $1 AND status = 'sending'`,
      [id, res.ok ? 'sent' : 'failed', res.ok ? res.providerId : null, res.ok ? null : res.error.slice(0, 500)]);
  } else {
    await deps.db.platform.query(`UPDATE email_messages SET status = $2, provider_id = $3, error = $4 WHERE id = $1 AND status = 'sending'`,
      [id, res.ok ? 'sent' : 'failed', res.ok ? res.providerId : null, res.ok ? null : res.error.slice(0, 500)]);
  }
}

const errorText = (e: unknown) => (e instanceof ProviderError ? e.message : 'Falha ao enviar');

export async function sendLeverAiWhatsApp(deps: Deps, p: { messageId: string; params?: string[]; language?: string }) {
  const key = deps.config.CHANNEL_SECRETS_KEY;
  if (!(await claim(deps, 'wa_messages', p.messageId))) return;
  const m = (await deps.db.platform.query(
    `SELECT m.id, m.tenant_id, m.type, m.body, m.template, c.phone, c.last_inbound_at, c.number_id, t.status AS tenant_status,
            ${windowOpenSql('c', 'n')} AS window_open
       FROM wa_messages m JOIN wa_conversations c ON c.id = m.conversation_id JOIN tenants t ON t.id = m.tenant_id
       LEFT JOIN wa_numbers n ON n.id = c.number_id WHERE m.id = $1`, [p.messageId])).rows[0];
  if (!m) return;
  try {
    if (!ACTIVE_TENANT.includes(m.tenant_status)) return await finish(deps, 'wa_messages', m.id, { ok: false, error: 'Conta suspensa ou cancelada' });
    const opted = await deps.db.platform.query(`SELECT 1 FROM contact_opt_outs WHERE tenant_id = $1 AND channel = 'whatsapp' AND address = $2`, [m.tenant_id, m.phone]);
    if (opted.rowCount) return await finish(deps, 'wa_messages', m.id, { ok: false, error: 'O contato pediu para não receber mensagens' });
    if (m.type === 'text' && !m.window_open) {
      return await finish(deps, 'wa_messages', m.id, { ok: false, error: 'Passaram 24 h desde a última mensagem do cliente: só dá para enviar um modelo aprovado.' });
    }
    const ch = key ? await deps.db.withPlatform((c: Client) => loadWaCreds(c, m.tenant_id, m.number_id, key)) : null;
    if (!ch) return await finish(deps, 'wa_messages', m.id, { ok: false, error: m.number_id ? 'O número desta conversa está desconectado' : 'WhatsApp da empresa não está conectado' });
    const r = m.type === 'text'
      ? await deps.messaging.sendWhatsAppText(ch.creds, { to: m.phone, text: m.body })
      : await deps.messaging.sendWhatsApp(ch.creds, { to: m.phone, template: m.template, language: p.language || ch.language, params: p.params ?? [] });
    await finish(deps, 'wa_messages', m.id, { ok: true, providerId: r.id.slice(0, 200) });
  } catch (e) {
    await finish(deps, 'wa_messages', m.id, { ok: false, error: errorText(e) });
  }
}

export async function sendLeverAiEmail(deps: Deps, p: { messageId: string }) {
  const key = deps.config.CHANNEL_SECRETS_KEY;
  if (!(await claim(deps, 'email_messages', p.messageId))) return;
  const m = (await deps.db.platform.query(
    `SELECT m.id, m.tenant_id, m.subject, m.body_text, m.from_email, m.from_name, m.mailbox_id, m.message_id, c.email, c.reply_token, t.status AS tenant_status
       FROM email_messages m JOIN email_conversations c ON c.id = m.conversation_id JOIN tenants t ON t.id = m.tenant_id WHERE m.id = $1`, [p.messageId])).rows[0];
  if (!m) return;
  try {
    if (!ACTIVE_TENANT.includes(m.tenant_status)) return await finish(deps, 'email_messages', m.id, { ok: false, error: 'Conta suspensa ou cancelada' });
    const opted = await deps.db.platform.query(`SELECT 1 FROM contact_opt_outs WHERE tenant_id = $1 AND channel = 'email' AND address = $2`, [m.tenant_id, m.email]);
    if (opted.rowCount) return await finish(deps, 'email_messages', m.id, { ok: false, error: 'O contato pediu para não receber e-mails' });
    if (!key) return await finish(deps, 'email_messages', m.id, { ok: false, error: 'E-mail não configurado no servidor' });
    const msg = { to: m.email as string, subject: m.subject as string, text: m.body_text as string, html: textToHtml(m.body_text), headers: {} as Record<string, string> };
    let providerId: string | null = null;
    if (m.mailbox_id) {
      // Caixa do próprio vendedor (SMTP): a resposta volta para a caixa dele
      const row = (await deps.db.platform.query<MailboxRow>(`SELECT * FROM user_mailboxes WHERE id = $1 AND tenant_id = $2`, [m.mailbox_id, m.tenant_id])).rows[0];
      if (!row) return await finish(deps, 'email_messages', m.id, { ok: false, error: 'A caixa de e-mail de quem enviou foi desconectada' });
      await deps.messaging.sendMailbox(mailboxConfigOf(row, key), { ...msg, messageId: m.message_id ?? undefined });
    } else {
      const ch = await deps.db.withPlatform((c: Client) => loadChannelCreds(c, m.tenant_id, 'email', key));
      if (!ch || ch.channel !== 'email') return await finish(deps, 'email_messages', m.id, { ok: false, error: 'E-mail da empresa não está conectado' });
      const creds: EmailCreds = { ...ch.creds, fromEmail: m.from_email, fromName: m.from_name ?? ch.creds.fromName };
      const r = await deps.messaging.sendEmail(creds, { ...msg, replyTo: inboundReplyTo(deps.config, m.reply_token) }, `email-msg-${m.id}`);
      providerId = r.id.slice(0, 200);
    }
    await finish(deps, 'email_messages', m.id, { ok: true, providerId });
  } catch (e) {
    await finish(deps, 'email_messages', m.id, { ok: false, error: errorText(e) });
  }
}
