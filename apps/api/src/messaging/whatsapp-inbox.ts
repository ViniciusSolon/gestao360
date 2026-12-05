import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { normalizeBrPhone } from '../lib/phone.js';
import { MQL_THRESHOLD, scoreLead } from '../lib/pricing.js';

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

/** Texto curto da mensagem recebida (legendas de mídia entram como texto). */
function bodyOf(m: any): string | null {
  if (m.type === 'text') return String(m.text?.body ?? '').slice(0, 4096);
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

/** Vendedor ativo com menos conversas abertas (rodízio simples); sem vendedores, o proprietário. */
async function nextAssignee(c: Client, tenantId: string): Promise<string | null> {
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
 * Processa um aviso da Meta (job "whatsapp.webhook", no worker, papel da plataforma).
 * Mensagem repetida não duplica (UNIQUE tenant + wa_message_id); status só avança.
 */
export async function processWhatsAppWebhook(deps: Deps, payload: any) {
  if (payload?.object !== 'whatsapp_business_account') return;
  for (const entry of Array.isArray(payload.entry) ? payload.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const v = change?.value;
      if (change?.field !== 'messages' || !v?.metadata?.phone_number_id) continue;
      const phoneNumberId = String(v.metadata.phone_number_id);
      await deps.db.withPlatform(async (c) => {
        const ch = (
          await c.query(`SELECT tenant_id FROM tenant_channels WHERE channel = 'whatsapp' AND settings->>'phoneNumberId' = $1`, [phoneNumberId])
        ).rows;
        if (ch.length !== 1) return; // número não conectado (ou ambíguo): ignora
        const tenantId = ch[0].tenant_id as string;
        const names = new Map<string, string>((Array.isArray(v.contacts) ? v.contacts : []).map((k: any) => [String(k.wa_id), String(k.profile?.name ?? '')]));

        for (const m of Array.isArray(v.messages) ? v.messages : []) {
          const phone = canonicalWaPhone(String(m.from ?? ''));
          if (!/^\d{10,15}$/.test(phone) || typeof m.id !== 'string') continue;
          const type = KNOWN.has(m.type) ? m.type : 'other';
          const body = bodyOf(m);
          const at = m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date();
          const name = names.get(String(m.from)) || null;

          // Conversa (uma por número na empresa); trava a linha para dois avisos simultâneos
          let conv = (await c.query('SELECT * FROM wa_conversations WHERE tenant_id = $1 AND phone = $2 FOR UPDATE', [tenantId, phone])).rows[0];
          if (!conv) {
            const lead = await findLead(c, tenantId, phone);
            const assignee = lead?.owner_id ?? (await nextAssignee(c, tenantId));
            const leadId = lead?.id ?? (await createLeadFromWhatsApp(c, tenantId, phone, name, assignee));
            conv = (
              await c.query(
                `INSERT INTO wa_conversations (tenant_id, phone, contact_name, lead_id, assigned_to)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (tenant_id, phone) DO UPDATE SET contact_name = coalesce(EXCLUDED.contact_name, wa_conversations.contact_name)
                 RETURNING *`,
                [tenantId, phone, name, leadId, assignee],
              )
            ).rows[0];
          }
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
