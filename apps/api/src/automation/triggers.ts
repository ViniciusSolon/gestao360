import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import type { TenantAuth } from '../auth/guards.js';
import { enqueue } from '../jobs/queue.js';
import { normalizeBrPhone } from '../lib/phone.js';
import { insertLead, leadBody } from '../modules/leads.js';
import { startRun } from './engine.js';
import { graphSchema, triggerOf, type Schedule } from './graph.js';
import { todaySP } from './vars.js';

/**
 * Gatilhos que não vêm do histórico do lead (migration 045):
 *  - Execução agendada e Aniversário do lead: o worker confere a cada minuto. Cada horário é
 *    "reservado" por um UPDATE atômico em automations.schedule_last_slot (dois workers nunca
 *    disparam o mesmo horário) e a execução é única por (automação, horário, lead).
 *  - Conexão desconectada: o aviso do WhatsApp chama emitConnectionLost; sem lead.
 *  - Webhook HTTP de entrada: o banco já conferiu chave e limite; aqui acha/cria o lead.
 */
const ACTIVE_TENANT = ['active', 'past_due', 'trialing'];
/** Horário perdido (worker parado) só dispara se tiver passado há no máximo isto. */
export const CATCH_UP_MS = 15 * 60 * 1000;
/** Máximo de leads por disparo agendado/aniversário (o resto fica no log como alerta). */
export const MAX_LEADS_PER_SLOT = 1000;

function spParts(d: Date) {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? '';
  return { y: +g('year'), m: +g('month'), d: +g('day'), wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(g('weekday')), h: +g('hour') % 24, min: +g('minute') };
}

/** Instante (UTC) de AAAA-MM-DD HH:MM em São Paulo (sem horário de verão desde 2019: UTC-3). */
function spInstant(y: number, m: number, d: number, hhmm: string) {
  return new Date(Date.UTC(y, m - 1, d, Number(hhmm.slice(0, 2)) + 3, Number(hhmm.slice(3, 5))));
}

/** Último horário da agenda que já chegou (≤ agora), procurando até 32 dias para trás. */
export function lastSlot(s: Schedule, now = new Date()): Date | null {
  if (s.mode === 'once') {
    const at = s.at ? new Date(s.at) : null;
    return at && at.getTime() <= now.getTime() ? at : null;
  }
  for (let back = 0; back <= 32; back++) {
    const day = spParts(new Date(now.getTime() - back * 86400000));
    const at = spInstant(day.y, day.m, day.d, s.time);
    if (at.getTime() > now.getTime()) continue;
    if (s.mode === 'weekly' && !(s.days ?? []).includes(day.wd)) continue;
    if (s.mode === 'monthly') {
      const lastDay = new Date(Date.UTC(day.y, day.m, 0)).getUTCDate();
      if (day.d !== Math.min(s.dayOfMonth ?? 1, lastDay)) continue;
    }
    return at;
  }
  return null;
}

/** Ator das buscas do worker (sem pessoa; papel de gerente). */
const workerRole = 'manager';

async function startForLeads(c: Client, tenantId: string, a: { id: string; graph: any }, leadIds: string[], keyPrefix: string, context: Record<string, unknown> = {}) {
  const g = graphSchema.safeParse(a.graph);
  if (!g.success) return 0;
  let n = 0;
  for (const leadId of leadIds) {
    if (await startRun(c, { tenantId, automationId: a.id, graph: g.data, leadId, sourceKey: `${keyPrefix}:${leadId}`, context })) n++;
  }
  return n;
}

/** Tick do worker (a cada minuto): execuções agendadas e aniversários que chegaram. */
export async function runScheduledAutomations(deps: Deps, now = new Date()) {
  const autos = (await deps.db.platform.query(
    `SELECT a.id, a.tenant_id, a.graph, a.schedule_last_slot, a.trigger_type
       FROM automations a JOIN tenants t ON t.id = a.tenant_id
      WHERE a.enabled AND a.trigger_type IN ('scheduled', 'birthday') AND t.status = ANY($1)`, [ACTIVE_TENANT])).rows;
  let fired = 0;
  for (const a of autos) {
    const g = graphSchema.safeParse(a.graph);
    const t = g.success ? triggerOf(g.data) : null;
    if (!t) continue;
    const sched: Schedule | undefined = a.trigger_type === 'birthday' ? { mode: 'daily', time: t.data.time ?? '09:00' } : t.data.schedule;
    if (!sched) continue;
    const slot = lastSlot(sched, now);
    if (!slot || now.getTime() - slot.getTime() > CATCH_UP_MS) continue;
    if (a.schedule_last_slot && new Date(a.schedule_last_slot).getTime() >= slot.getTime()) continue;
    // reserva o horário (atômico entre workers)
    const claimed = await deps.db.platform.query(
      `UPDATE automations SET schedule_last_slot = $2 WHERE id = $1 AND enabled AND (schedule_last_slot IS NULL OR schedule_last_slot < $2) RETURNING id`,
      [a.id, slot]);
    if (!claimed.rowCount) continue;
    await deps.db.withTenant(a.tenant_id, async (c) => {
      const p: unknown[] = [];
      const where: string[] = [];
      const status = t.data.leadStatus ?? 'open';
      if (status !== 'any') where.push(`l.status = $${p.push(status)}`);
      if (t.data.stageIds?.length) where.push(`l.stage_id = ANY($${p.push(t.data.stageIds)}::uuid[])`);
      if (t.data.tagIds?.length) where.push(`EXISTS (SELECT 1 FROM lead_tags lt WHERE lt.lead_id = l.id AND lt.tag_id = ANY($${p.push(t.data.tagIds)}::uuid[]))`);
      let key: string;
      if (a.trigger_type === 'birthday') {
        const today = spParts(now);
        const leap = new Date(Date.UTC(today.y, 1, 29)).getUTCMonth() === 1;
        // quem nasceu em 29/02 comemora em 28/02 nos anos que não são bissextos
        const days = today.m === 2 && today.d === 28 && !leap ? [28, 29] : [today.d];
        where.push(`l.birth_date IS NOT NULL AND extract(month FROM l.birth_date) = $${p.push(today.m)} AND extract(day FROM l.birth_date) = ANY($${p.push(days)}::int[])`);
        key = `bday:${todaySP(now)}`;
      } else {
        key = `sched:${slot.toISOString()}`;
      }
      const leads = (await c.query(`SELECT l.id FROM leads l ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY l.created_at LIMIT ${MAX_LEADS_PER_SLOT}`, p)).rows.map((r) => r.id as string);
      fired += await startForLeads(c, a.tenant_id, a, leads, key);
    }, undefined, workerRole);
  }
  return fired;
}

/**
 * Número de WhatsApp caiu (o aparelho saiu ou o QR expirou). Enfileira só se existe automação
 * ligada com esse gatilho. Chamado dentro da transação de quem percebeu a queda.
 */
export async function emitConnectionLost(c: Client, tenantId: string, numberId: string, reason: string) {
  // filtra pela empresa também aqui: quem chama pode estar na conexão da plataforma (sem RLS)
  const has = (await c.query(`SELECT 1 FROM automations WHERE tenant_id = $1 AND enabled AND 'connection_lost' = ANY(trigger_events) LIMIT 1`, [tenantId])).rowCount;
  if (!has) return;
  const minute = Math.floor(Date.now() / 60000);
  await enqueue(c, {
    type: 'automation.connection', tenantId,
    payload: { tenantId, numberId, reason: reason.slice(0, 200), at: new Date().toISOString() },
    dedupeKey: `auto-conn:${numberId}:${minute}`,
  });
}

/** Job automation.connection: dispara as automações "Conexão desconectada" (sem lead). */
export async function dispatchConnectionLost(deps: Deps, p: { tenantId: string; numberId: string; reason: string; at: string }) {
  await deps.db.withTenant(p.tenantId, async (c) => {
    const num = (await c.query('SELECT id, label, display_phone, provider FROM wa_numbers WHERE id = $1', [p.numberId])).rows[0];
    const autos = (await c.query(`SELECT id, graph FROM automations WHERE enabled AND 'connection_lost' = ANY(trigger_events) ORDER BY created_at`)).rows;
    for (const a of autos) {
      const g = graphSchema.safeParse(a.graph);
      const t = g.success ? triggerOf(g.data) : null;
      if (!g.success || !t) continue;
      if (t.data.numberIds?.length && !t.data.numberIds.includes(p.numberId)) continue;
      await startRun(c, {
        tenantId: p.tenantId, automationId: a.id, graph: g.data, leadId: null, sourceKey: `conn:${p.numberId}:${p.at}`,
        context: { connection: { id: p.numberId, nome: num?.label ?? '', numero: num?.display_phone ?? '', tipo: num?.provider ?? '', motivo: p.reason } },
      });
    }
  }, undefined, workerRole);
}

const pick = (b: any, keys: string[]) => {
  for (const k of keys) {
    const v = b?.[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number') return String(v);
  }
  return null;
};

/** Job automation.webhook: acha o lead (telefone ou e-mail) ou cria; roda o fluxo com o corpo em {{webhook.*}}. */
export async function dispatchWebhook(deps: Deps, p: { tenantId: string; automationId: string; requestKey: string; body: any }) {
  const t = (await deps.db.platform.query('SELECT name, status, trial_ends_at FROM tenants WHERE id = $1', [p.tenantId])).rows[0];
  if (!t || !ACTIVE_TENANT.includes(t.status)) return;
  const actor: TenantAuth = {
    userId: null as unknown as string, tenantId: p.tenantId, name: 'Automação', email: '', role: 'manager',
    tenantName: t.name, tenantStatus: t.status, trialEndsAt: t.trial_ends_at,
  };
  await deps.db.withTenant(p.tenantId, async (c) => {
    const a = (await c.query('SELECT id, name, graph, enabled FROM automations WHERE id = $1', [p.automationId])).rows[0];
    if (!a?.enabled) return;
    const g = graphSchema.safeParse(a.graph);
    const trig = g.success ? triggerOf(g.data) : null;
    if (!g.success || trig?.data.kind !== 'webhook_in') return;
    await c.query(`SELECT set_config('app.automation_name', $1, true)`, [String(a.name).slice(0, 100)]);
    const b = p.body ?? {};
    const phoneRaw = pick(b, ['telefone', 'phone', 'celular', 'whatsapp', 'mobile']);
    const phone = phoneRaw ? normalizeBrPhone(phoneRaw) : null;
    const emailRaw = pick(b, ['email', 'e-mail', 'mail']);
    const email = emailRaw && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailRaw) ? emailRaw.toLowerCase().slice(0, 200) : null;
    let leadId: string | null = null;
    if (phone) {
      leadId = (await c.query(`SELECT id FROM leads WHERE regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') = $1 ORDER BY created_at LIMIT 1`, [phone])).rows[0]?.id ?? null;
    }
    if (!leadId && email) leadId = (await c.query('SELECT id FROM leads WHERE lower(email) = $1 ORDER BY created_at LIMIT 1', [email])).rows[0]?.id ?? null;
    if (!leadId && trig.data.createLead !== false) {
      const name = pick(b, ['nome', 'name', 'nome_completo', 'full_name']) ?? phone ?? email;
      if (!name) return; // sem nome, telefone nem e-mail: não há como criar o lead
      const parsed = leadBody.safeParse({
        name: name.slice(0, 160), phone: phone ?? undefined, email: email ?? undefined,
        company: pick(b, ['empresa', 'company'])?.slice(0, 160), campaign: pick(b, ['campanha', 'campaign', 'utm_campaign'])?.slice(0, 120),
        notes: pick(b, ['observacoes', 'mensagem', 'message', 'notes'])?.slice(0, 2000), channel: 'outro',
      });
      if (!parsed.success) return;
      leadId = (await insertLead(c, actor, parsed.data)).id;
    }
    if (!leadId) return;
    await startRun(c, { tenantId: p.tenantId, automationId: a.id, graph: g.data, leadId, sourceKey: `hook:${p.requestKey}`, context: { webhook: b } });
  }, undefined, workerRole);
}
