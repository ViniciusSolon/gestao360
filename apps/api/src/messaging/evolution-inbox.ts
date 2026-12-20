import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { emitConnectionLost } from '../automation/triggers.js';
import { canonicalWaPhone, ensureConversation, recordInbound, recordStatus } from './whatsapp-inbox.js';

/**
 * Avisos da EvolutionAPI (conexão não oficial por QR Code), no worker com o papel da
 * plataforma. O aviso já chegou preso a um número (record_evolution_webhook conferiu o token).
 */

const TYPES: Record<string, string> = {
  conversation: 'text', extendedTextMessage: 'text',
  imageMessage: 'image', audioMessage: 'audio', pttMessage: 'audio', videoMessage: 'video', ptvMessage: 'video',
  documentMessage: 'document', documentWithCaptionMessage: 'document', stickerMessage: 'sticker',
  locationMessage: 'location', liveLocationMessage: 'location', contactMessage: 'contacts', contactsArrayMessage: 'contacts',
};
/** Não são mensagens para a caixa (reação, apagar/editar, chaves de criptografia…). */
const SKIP = new Set(['reactionMessage', 'protocolMessage', 'senderKeyDistributionMessage', 'messageContextInfo', 'pollUpdateMessage', 'editedMessage']);
/** Aparelho desconectado de vez (sair, banido, sessão inválida): precisa de QR Code novo. */
const LOGGED_OUT = new Set([401, 402, 403, 406]);
const EVO_STATUS: Record<string, string> = { SERVER_ACK: 'sent', DELIVERY_ACK: 'delivered', READ: 'read', PLAYED: 'read', ERROR: 'failed' };

export interface EvoMessage { phone: string; id: string; fromMe: boolean; type: string; body: string | null; at: Date; name: string | null }

/** messages.upsert da EvolutionAPI → mensagem da Lever. null = ignorar (grupo, status, reação…). */
export function parseEvoMessage(data: any): EvoMessage | null {
  const key = data?.key ?? {};
  let jid = String(key.remoteJid ?? '');
  if (jid.endsWith('@lid')) jid = String(key.remoteJidAlt ?? key.senderPn ?? '');
  if (!jid.endsWith('@s.whatsapp.net')) return null; // grupos, status, canais
  const phone = canonicalWaPhone(jid.split('@')[0].split(':')[0]);
  const id = typeof key.id === 'string' ? key.id : '';
  if (!/^\d{10,15}$/.test(phone) || !/^[A-Za-z0-9._-]{4,200}$/.test(id)) return null;
  const msg = data?.message && typeof data.message === 'object' ? data.message : {};
  const mt = String(data?.messageType ?? Object.keys(msg)[0] ?? '');
  if (SKIP.has(mt)) return null;
  const type = TYPES[mt] ?? 'other';
  const inner = msg[mt] ?? {};
  const raw = type === 'text'
    ? (typeof msg.conversation === 'string' ? msg.conversation : inner?.text)
    : inner?.caption ?? inner?.message?.documentMessage?.caption;
  const body = typeof raw === 'string' && raw.trim() ? raw.slice(0, 4096) : null;
  if (type === 'text' && !body) return null;
  const ts = Number(data?.messageTimestamp);
  const fromMe = key.fromMe === true;
  const name = !fromMe && typeof data?.pushName === 'string' && data.pushName.trim() ? data.pushName.trim().slice(0, 120) : null;
  return { phone, id, fromMe, type, body, at: Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000) : new Date(), name };
}

/**
 * Mensagem que o próprio celular mandou (o vendedor escreveu pelo WhatsApp do aparelho):
 * aparece na conversa como enviada. As que a Lever mandou já estão gravadas (mesmo id).
 */
async function recordEcho(c: Client, tenantId: string, numberId: string, m: EvoMessage) {
  if ((await c.query('SELECT 1 FROM wa_messages WHERE tenant_id = $1 AND wa_message_id = $2', [tenantId, m.id])).rowCount) return;
  const conv = await ensureConversation(c, tenantId, numberId, m.phone, null, false);
  // a Lever está terminando de enviar esta mesma mensagem (o id ainda não foi gravado)
  if ((await c.query(
    `SELECT 1 FROM wa_messages WHERE conversation_id = $1 AND direction = 'out' AND status = 'sending' AND body IS NOT DISTINCT FROM $2
        AND created_at > now() - interval '2 minutes'`, [conv.id, m.body])).rowCount) return;
  const ins = await c.query(
    `INSERT INTO wa_messages (tenant_id, conversation_id, direction, wa_message_id, type, body, status, created_at)
     VALUES ($1, $2, 'out', $3, $4, $5, 'sent', $6) ON CONFLICT (tenant_id, wa_message_id) DO NOTHING RETURNING id`,
    [tenantId, conv.id, m.id, m.type, m.body, m.at],
  );
  if (!ins.rowCount) return;
  await c.query(
    `UPDATE wa_conversations SET last_outbound_at = greatest(coalesce(last_outbound_at, $2), $2), last_message_at = greatest(coalesce(last_message_at, $2), $2),
            last_message_preview = $3 WHERE id = $1`,
    [conv.id, m.at, (m.body ?? 'Mensagem pelo celular').slice(0, 200)],
  );
}

export async function processEvolutionWebhook(deps: Deps, p: any) {
  const numberId = String(p?.numberId ?? '');
  const tenantId = String(p?.tenantId ?? '');
  const ev = String(p?.event?.event ?? '');
  const data = p?.event?.data;
  await deps.db.withPlatform(async (c) => {
    const num = (await c.query(`SELECT id FROM wa_numbers WHERE id = $1 AND tenant_id = $2 AND provider = 'evolution'`, [numberId, tenantId])).rows[0];
    if (!num) return; // removido depois do aviso

    if (ev === 'connection.update') {
      const state = String(data?.state ?? '');
      if (state === 'open') {
        const wuid = String(data?.wuid ?? '').split('@')[0].split(':')[0];
        const phone = /^\d{8,15}$/.test(wuid) ? wuid : null;
        const profile = typeof data?.profileName === 'string' ? data.profileName.slice(0, 200) : null;
        await c.query(
          `UPDATE wa_numbers SET secret_enc = evo_key_enc, evo_state = 'open', display_phone = coalesce($2, display_phone),
                  verified_name = coalesce($3, verified_name), check_error = NULL, checked_at = now()
            WHERE id = $1 AND evo_key_enc IS NOT NULL`,
          [numberId, phone, profile],
        );
      } else if (state === 'refused' || (state === 'close' && LOGGED_OUT.has(Number(data?.statusReason)))) {
        const was = (await c.query('SELECT secret_enc IS NOT NULL AS on FROM wa_numbers WHERE id = $1', [numberId])).rows[0]?.on;
        if (was) await emitConnectionLost(c, tenantId, numberId, 'O WhatsApp desconectou o aparelho');
        await c.query(
          `UPDATE wa_numbers SET secret_enc = NULL, evo_state = 'close', checked_at = now(),
                  check_error = 'O WhatsApp desconectou este aparelho. Gere um novo QR Code.' WHERE id = $1`,
          [numberId],
        );
      } else if (state === 'connecting' || state === 'close') {
        // queda momentânea: a EvolutionAPI reconecta sozinha; o número continua como está
        await c.query(`UPDATE wa_numbers SET evo_state = 'connecting' WHERE id = $1 AND secret_enc IS NULL`, [numberId]);
      }
      return;
    }

    if (ev === 'messages.upsert') {
      for (const d of Array.isArray(data) ? data : [data]) {
        const m = parseEvoMessage(d);
        if (!m) continue;
        if (m.fromMe) await recordEcho(c, tenantId, numberId, m);
        else await recordInbound(c, tenantId, numberId, m);
      }
      return;
    }

    if (ev === 'messages.update') {
      for (const d of Array.isArray(data) ? data : [data]) {
        const id = typeof d?.keyId === 'string' ? d.keyId : '';
        const st = EVO_STATUS[String(d?.status ?? '')];
        if (!st || !/^[A-Za-z0-9._-]{4,200}$/.test(id) || d?.fromMe === false) continue;
        await recordStatus(c, tenantId, id, st, st === 'failed' ? 'Falha na entrega (WhatsApp)' : null);
      }
    }
  });
}
