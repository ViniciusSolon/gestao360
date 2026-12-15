import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { normalizeBrPhone } from '../lib/phone.js';
import { MQL_THRESHOLD, scoreLead } from '../lib/pricing.js';
import { loadAttendanceSettings } from '../lib/attendance.js';
import { enqueue } from '../jobs/queue.js';
import { isWithinHours, loadBusinessHours } from '../modules/goals.js';

/** Tipos de mensagem da Meta que sabemos mostrar; o resto vira "other". */
const KNOWN = new Set(['text', 'image', 'audio', 'video', 'document', 'sticker', 'location', 'contacts']);
const PREVIEW: Record<string, string> = {
  image: '📷 Imagem', audio: '🎤 Áudio', video: '🎬 Vídeo', document: '📄 Documento', sticker: 'Figurinha',
  location: '📍 Localização', contacts: '👤 Contato', other: 'Mensagem',
};
const STATUS_ORDER = ['sending', 'sent', 'delivered', 'read'];

/**
 * Número do cliente como a Meta manda (wa_id) → formato único só com dígitos.
 * No Brasil a Meta às vezes manda o celular SEM o 9 (55 11 8888-0000); devolvemos com o 9
 * para casar com o telefone do lead. Fora do Brasil fica como veio.
 */
export function canonicalWaPhone(waId: string): string {
  let d = String(waId ?? '').replace(/\D/g, '');
  if (/^55\d{2}[6-9]\d{7}$/.test(d)) d = `${d.slice(0, 4)}9${d.slice(4)}`;
  return normalizeBrPhone(d) ?? d;
}

/** Resposta do cliente ao pedido de permissão para a empresa ligar. */
const isPermissionReply = (m: any) => m?.type === 'interactive' && m.interactive?.type === 'call_permission_reply' && m.interactive.call_permission_reply;

/** Texto curto da mensagem recebida (legendas de mídia entram como texto). */
function bodyOf(m: any): string | null {
  if (m.type === 'text') return String(m.text?.body ?? '').slice(0, 4096);
  if (isPermissionReply(m)) {
    const r = m.interactive.call_permission_reply;
    if (r.response !== 'accept') return 'Não autorizou ligações';
    if (r.is_permanent) return 'Autorizou ligações da empresa (sempre)';
    const exp = unixDate(r.expiration_timestamp);
    return `Autorizou ligações da empresa${exp ? ` até ${exp.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}` : ' por 7 dias'}`;
  }
  if (m.type === 'interactive') {
    const t = m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
    if (typeof t === 'string' && t) return t.slice(0, 4096);
  }
  const caption = m[m.type]?.caption;
  if (typeof caption === 'string' && caption) return caption.slice(0, 4096);
  if (m.type === 'location' && m.location) return [m.location.name, m.location.address].filter(Boolean).join(' — ') || null;
  return null;
}

/** Lead da empresa com este telefone (compara o número inteiro normalizado). */
async function findLead(c: Client, tenantId: string, phone: string) {
  const rows = (
    await c.query(
      `SELECT id, owner_id, phone FROM leads
        WHERE tenant_id = $1 AND right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 8) = right($2, 8)
        ORDER BY (status = 'open') DESC, updated_at DESC LIMIT 20`,
      [tenantId, phone],
    )
  ).rows;
  return rows.find((r) => normalizeBrPhone(r.phone) === phone) ?? null;
}

/**
 * Vendedor ativo com menos conversas abertas (rodízio simples); sem vendedores, o proprietário.
 * Com o rodízio desligado pelo gestor, a conversa fica sem responsável para ele encaminhar.
 */
async function nextAssignee(c: Client, tenantId: string): Promise<string | null> {
  if (!(await loadAttendanceSettings(c, tenantId)).autoAssign) return null;
  const r = await c.query(
    `SELECT u.id FROM users u
       LEFT JOIN wa_conversations w ON w.assigned_to = u.id AND w.status = 'open'
      WHERE u.tenant_id = $1 AND u.active AND u.role = 'seller'
      GROUP BY u.id ORDER BY count(w.id), min(u.created_at) LIMIT 1`,
    [tenantId],
  );
  if (r.rows[0]) return r.rows[0].id;
  return (await c.query(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'owner' AND active LIMIT 1`, [tenantId])).rows[0]?.id ?? null;
}

/**
 * Cria o lead de um número desconhecido, respeitando o limite de leads do plano
 * (mesma regra atômica da função consume_lead: só conta +1 se estiver abaixo do limite).
 * Sem vaga no plano, a conversa fica sem lead (o atendimento continua funcionando).
 */
async function createLeadFromWhatsApp(c: Client, tenantId: string, phone: string, name: string | null, ownerId: string | null) {
  const quota = await c.query(
    `UPDATE tenants t SET leads_count = t.leads_count + 1 FROM plans p
      WHERE t.id = $1 AND p.id = t.plan_id AND (p.max_leads IS NULL OR t.leads_count < p.max_leads)`,
    [tenantId],
  );
  if (!quota.rowCount) return null;
  const stage = (
    await c.query(
      `SELECT s.id FROM pipeline_stages s JOIN pipelines p ON p.id = s.pipeline_id
        WHERE s.tenant_id = $1 AND s.kind = 'open' ORDER BY p.position, p.created_at, s.position LIMIT 1`,
      [tenantId],
    )
  ).rows[0];
  if (!stage) return null;
  const pretty = phone.length >= 12 ? `+${phone.slice(0, 2)} (${phone.slice(2, 4)}) ${phone.slice(4, -4)}-${phone.slice(-4)}` : phone;
  const score = scoreLead({ phone: pretty, channel: 'whatsapp' });
  const r = await c.query(
    `INSERT INTO leads (tenant_id, name, phone, channel, owner_id, stage_id, score, is_mql, value_cents)
     VALUES ($1, $2, $3, 'whatsapp', $4, $5, $6, $7, 0) RETURNING id`,
    [tenantId, (name || pretty).slice(0, 120), pretty, ownerId, stage.id, score, score >= MQL_THRESHOLD],
  );
  await c.query(`INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data) VALUES ($1, $2, NULL, 'created', $3)`, [
    tenantId, r.rows[0].id, JSON.stringify({ source: 'whatsapp' }),
  ]);
  return r.rows[0].id as string;
}

/**
 * Conversa do número na empresa (uma por número). Trava a linha para dois avisos
 * simultâneos; se não existir, liga ao lead pelo telefone (ou cria o lead) e escolhe o
 * responsável.
 */
async function ensureConversation(c: Client, tenantId: string, phone: string, name: string | null) {
  const found = (await c.query('SELECT * FROM wa_conversations WHERE tenant_id = $1 AND phone = $2 FOR UPDATE', [tenantId, phone])).rows[0];
  if (found) return found;
  const lead = await findLead(c, tenantId, phone);
  const assignee = lead?.owner_id ?? (await nextAssignee(c, tenantId));
  const leadId = lead?.id ?? (await createLeadFromWhatsApp(c, tenantId, phone, name, assignee));
  return (
    await c.query(
      `INSERT INTO wa_conversations (tenant_id, phone, contact_name, lead_id, assigned_to)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, phone) DO UPDATE SET contact_name = coalesce(EXCLUDED.contact_name, wa_conversations.contact_name)
       RETURNING *`,
      [tenantId, phone, name, leadId, assignee],
    )
  ).rows[0];
}

const unixDate = (s: unknown) => (s && /^\d{1,12}$/.test(String(s)) ? new Date(Number(s) * 1000) : null);

/**
 * Ligações (campo "calls").
 *  - Recebida: "connect" grava a ligação tocando com a oferta de conexão (SDP).
 *  - Feita pela empresa: "connect" traz a RESPOSTA de conexão da Meta (sdp_answer), que o
 *    navegador de quem ligou usa para conectar o áudio; os avisos de status dizem se o
 *    cliente atendeu (ACCEPTED) ou recusou (REJECTED).
 *  - "terminate" grava o fim (perdida/não atendida, encerrada com duração, recusada, falha).
 * A ordem dos avisos pode vir trocada: o fim que chega antes do início cria a ligação já
 * encerrada, e o início que chega depois não a reabre.
 */
async function processCalls(c: Client, tenantId: string, v: any, names: Map<string, string>) {
  for (const call of Array.isArray(v.calls) ? v.calls : []) {
    if (typeof call?.id !== 'string' || call.id.length > 200) continue;
    const outbound = call.direction === 'BUSINESS_INITIATED' || call.session?.sdp_type === 'answer';
    const raw = String((outbound ? call.to : call.from) ?? '');
    const phone = canonicalWaPhone(raw);
    if (!/^\d{10,15}$/.test(phone)) continue; // sem número (cliente com nome de usuário): não dá para ligar ao lead
    const at = unixDate(call.timestamp) ?? new Date();
    const name = names.get(raw) || null;

    if (call.event === 'connect' && outbound) {
      const sdp = call.session?.sdp_type === 'answer' && typeof call.session.sdp === 'string' ? call.session.sdp : null;
      if (!sdp || sdp.length > 20000) continue;
      const upd = await c.query(
        `UPDATE wa_calls SET sdp_answer = $3, updated_at = now() WHERE tenant_id = $1 AND wa_call_id = $2 AND status = 'calling'`,
        [tenantId, call.id, sdp],
      );
      if (upd.rowCount) continue;
      // O aviso chegou antes de a API gravar a ligação: grava já com a resposta; a API completa quem ligou
      const conv = await ensureConversation(c, tenantId, phone, name);
      await c.query(
        `INSERT INTO wa_calls (tenant_id, conversation_id, wa_call_id, direction, status, sdp_answer, created_at)
         VALUES ($1, $2, $3, 'out', 'calling', $4, $5) ON CONFLICT (tenant_id, wa_call_id) DO NOTHING`,
        [tenantId, conv.id, call.id, sdp, at],
      );
    } else if (call.event === 'connect') {
      const sdp = call.session?.sdp_type === 'offer' && typeof call.session.sdp === 'string' ? call.session.sdp : null;
      if (!sdp || sdp.length > 20000) continue;
      const conv = await ensureConversation(c, tenantId, phone, name);
      const ins = await c.query(
        `INSERT INTO wa_calls (tenant_id, conversation_id, wa_call_id, direction, status, sdp_offer, created_at)
         VALUES ($1, $2, $3, 'in', 'ringing', $4, $5) ON CONFLICT (tenant_id, wa_call_id) DO NOTHING RETURNING id`,
        [tenantId, conv.id, call.id, sdp, at],
      );
      if (!ins.rowCount) continue;
      await c.query(
        `UPDATE wa_conversations SET last_message_at = greatest(coalesce(last_message_at, $2), $2),
                last_message_preview = '📞 Ligação recebida', status = 'open' WHERE id = $1`,
        [conv.id, at],
      );
    } else if (call.event === 'terminate') {
      const failed = String(call.status ?? '').toUpperCase() === 'FAILED';
      const duration = Number.isInteger(call.duration) && call.duration >= 0 ? call.duration : null;
      const start = unixDate(call.start_time);
      const end = unixDate(call.end_time) ?? at;
      const err = failed ? String(call.errors?.[0]?.message ?? v.errors?.[0]?.message ?? 'Falha na ligação').slice(0, 500) : null;
      const upd = await c.query(
        `UPDATE wa_calls SET
            status = CASE WHEN status = 'ended' THEN 'ended'
                          WHEN $3 THEN 'failed'
                          WHEN $4::int IS NOT NULL OR status = 'active' THEN 'ended'
                          WHEN status = 'rejected' THEN 'rejected'
                          ELSE 'missed' END,
            started_at = coalesce($5, started_at), ended_at = $6, duration_seconds = $4,
            error = coalesce($7, error), sdp_offer = NULL, sdp_answer = NULL, updated_at = now()
          WHERE tenant_id = $1 AND wa_call_id = $2
            AND (status IN ('ringing','calling','answering','active','rejected') OR (status = 'ended' AND duration_seconds IS NULL))
          RETURNING conversation_id, status, direction`,
        [tenantId, call.id, failed, duration, start, end, err],
      );
      if (upd.rowCount) {
        if (upd.rows[0].status === 'missed' && upd.rows[0].direction === 'in') {
          await c.query(`UPDATE wa_conversations SET last_message_preview = '📞 Ligação perdida', unread_count = unread_count + 1 WHERE id = $1`, [upd.rows[0].conversation_id]);
        }
        continue;
      }
      // Fim chegou antes do início (ou ligação desconhecida): registra já encerrada
      const exists = (await c.query('SELECT 1 FROM wa_calls WHERE tenant_id = $1 AND wa_call_id = $2', [tenantId, call.id])).rowCount;
      if (exists) continue;
      const conv = await ensureConversation(c, tenantId, phone, name);
      await c.query(
        `INSERT INTO wa_calls (tenant_id, conversation_id, wa_call_id, direction, status, started_at, ended_at, duration_seconds, error, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (tenant_id, wa_call_id) DO NOTHING`,
        [tenantId, conv.id, call.id, outbound ? 'out' : 'in', failed ? 'failed' : duration !== null ? 'ended' : 'missed', start, end, duration, err, start ?? at],
      );
    }
  }

  // Ligação feita pela empresa: o cliente atendeu ou recusou
  for (const st of Array.isArray(v.statuses) ? v.statuses : []) {
    if (st?.type !== 'call' || typeof st.id !== 'string') continue;
    const s = String(st.status ?? '').toUpperCase();
    if (s === 'ACCEPTED') {
      await c.query(
        `UPDATE wa_calls SET status = 'active', started_at = coalesce(started_at, $3), updated_at = now()
          WHERE tenant_id = $1 AND wa_call_id = $2 AND status = 'calling'`,
        [tenantId, st.id, unixDate(st.timestamp) ?? new Date()],
      );
    } else if (s === 'REJECTED') {
      await c.query(
        `UPDATE wa_calls SET status = 'rejected', ended_at = coalesce(ended_at, now()), sdp_answer = NULL, updated_at = now()
          WHERE tenant_id = $1 AND wa_call_id = $2 AND status = 'calling'`,
        [tenantId, st.id],
      );
    }
  }
}

/** O aviso de fora do horário não se repete para o mesmo cliente antes disso. */
export const AWAY_COOLDOWN_HOURS = 12;

/**
 * Fora do horário de trabalho: grava a resposta automática como "enviando" e enfileira o
 * envio (o provedor é chamado no job, fora desta transação). Só para mensagem recente (um
 * aviso atrasado da Meta não dispara resposta), uma vez a cada 12 h por conversa. A conversa
 * está travada (ensureConversation), então dois avisos simultâneos não mandam duas vezes.
 */
async function maybeAwayReply(c: Client, tenantId: string, conversationId: string, at: Date) {
  if (Date.now() - at.getTime() > 10 * 60 * 1000) return;
  const st = (await c.query('SELECT away_enabled, away_message FROM wa_inbox_settings WHERE tenant_id = $1', [tenantId])).rows[0];
  if (!st?.away_enabled) return;
  if (isWithinHours(new Date(), await loadBusinessHours(c, tenantId))) return;
  const recent = await c.query(
    `SELECT 1 FROM wa_messages WHERE conversation_id = $1 AND auto = 'away' AND created_at > now() - make_interval(hours => $2)`,
    [conversationId, AWAY_COOLDOWN_HOURS],
  );
  if (recent.rowCount) return;
  const msg = (await c.query(
    `INSERT INTO wa_messages (tenant_id, conversation_id, direction, type, body, status, auto)
     VALUES ($1, $2, 'out', 'text', $3, 'sending', 'away') RETURNING id`,
    [tenantId, conversationId, st.away_message],
  )).rows[0];
  // a conversa continua mostrando a mensagem do cliente (e segue sem resposta do vendedor)
  await enqueue(c, { type: 'whatsapp.auto_reply', tenantId, payload: { messageId: String(msg.id) }, dedupeKey: `wa-auto:${msg.id}` });
}

/**
 * Processa um aviso da Meta (job "whatsapp.webhook", no worker, papel da plataforma).
 * Mensagem repetida não duplica (UNIQUE tenant + wa_message_id); status só avança.
 */
export async function processWhatsAppWebhook(deps: Deps, payload: any) {
  if (payload?.object !== 'whatsapp_business_account') return;
  for (const entry of Array.isArray(payload.entry) ? payload.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const v = change?.value;
      if ((change?.field !== 'messages' && change?.field !== 'calls') || !v?.metadata?.phone_number_id) continue;
      const phoneNumberId = String(v.metadata.phone_number_id);
      await deps.db.withPlatform(async (c) => {
        const ch = (
          await c.query(`SELECT tenant_id FROM tenant_channels WHERE channel = 'whatsapp' AND settings->>'phoneNumberId' = $1`, [phoneNumberId])
        ).rows;
        if (ch.length !== 1) return; // número não conectado (ou ambíguo): ignora
        const tenantId = ch[0].tenant_id as string;
        const names = new Map<string, string>((Array.isArray(v.contacts) ? v.contacts : []).map((k: any) => [String(k.wa_id), String(k.profile?.name ?? '')]));
        if (change.field === 'calls') return processCalls(c, tenantId, v, names);

        for (const m of Array.isArray(v.messages) ? v.messages : []) {
          const phone = canonicalWaPhone(String(m.from ?? ''));
          if (!/^\d{10,15}$/.test(phone) || typeof m.id !== 'string') continue;
          const type = isPermissionReply(m) ? 'call_permission' : KNOWN.has(m.type) ? m.type : 'other';
          const body = bodyOf(m);
          const at = m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date();
          const name = names.get(String(m.from)) || null;

          const conv = await ensureConversation(c, tenantId, phone, name);
          const ins = await c.query(
            `INSERT INTO wa_messages (tenant_id, conversation_id, direction, wa_message_id, type, body, status, created_at)
             VALUES ($1, $2, 'in', $3, $4, $5, 'received', $6) ON CONFLICT (tenant_id, wa_message_id) DO NOTHING RETURNING id`,
            [tenantId, conv.id, m.id.slice(0, 200), type, body, at],
          );
          if (!ins.rowCount) continue; // repetido pela Meta
          await c.query(
            `UPDATE wa_conversations SET last_inbound_at = greatest(coalesce(last_inbound_at, $2), $2), last_message_at = greatest(coalesce(last_message_at, $2), $2),
                    last_message_preview = $3, unread_count = unread_count + 1, status = 'open',
                    contact_name = coalesce($4, contact_name),
                    assigned_to = coalesce(assigned_to, (SELECT owner_id FROM leads WHERE id = lead_id))
              WHERE id = $1`,
            [conv.id, at, (body ?? PREVIEW[type]).slice(0, 200), name],
          );
          await maybeAwayReply(c, tenantId, conv.id, at);
        }

        for (const st of Array.isArray(v.statuses) ? v.statuses : []) {
          if (typeof st?.id !== 'string' || !['sent', 'delivered', 'read', 'failed'].includes(st.status)) continue;
          const err = st.status === 'failed' ? String(st.errors?.[0]?.title ?? st.errors?.[0]?.message ?? 'Falha na entrega').slice(0, 500) : null;
          // Status só avança (lido não volta para entregue); falha vale sempre
          await c.query(
            `UPDATE wa_messages SET status = $3, error = coalesce($4, error)
              WHERE tenant_id = $1 AND wa_message_id = $2 AND direction = 'out'
                AND ($3 = 'failed' OR array_position($5::text[], status) < array_position($5::text[], $3))`,
            [tenantId, st.id, st.status, err, STATUS_ORDER],
          );
        }
      });
    }
  }
}
