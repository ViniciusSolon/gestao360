import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { forbidden, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { contactTypes, lastContactSql, loadInactivityRules } from './settings.js';
import { guard } from './common.js';

// ---------------------------------------------------------------------------
// Métricas
// ---------------------------------------------------------------------------
type Unit = 'count' | 'money' | 'minutes';
type Kind = 'cumulative' | 'average' | 'snapshot';
export interface MetricDef { key: string; label: string; unit: Unit; kind: Kind; better: 'up' | 'down'; pending?: string; needsWhatsApp?: boolean; help: string }

export const METRICS: MetricDef[] = [
  { key: 'calls_done', label: 'Ligações realizadas', unit: 'count', kind: 'cumulative', better: 'up', help: 'Ligações concluídas na agenda no mês' },
  { key: 'meetings_scheduled', label: 'Reuniões agendadas', unit: 'count', kind: 'cumulative', better: 'up', help: 'Reuniões criadas na agenda no mês' },
  { key: 'meetings_done', label: 'Reuniões realizadas', unit: 'count', kind: 'cumulative', better: 'up', help: 'Reuniões concluídas no mês' },
  { key: 'visits_done', label: 'Visitas realizadas', unit: 'count', kind: 'cumulative', better: 'up', help: 'Visitas concluídas no mês (tipo "Visita" na agenda)' },
  { key: 'emails_sent', label: 'E-mails de follow-up', unit: 'count', kind: 'cumulative', better: 'up', help: 'E-mails concluídos na agenda no mês' },
  { key: 'wa_replied', label: 'Conversas de WhatsApp respondidas', unit: 'count', kind: 'cumulative', better: 'up', needsWhatsApp: true, help: 'Conversas em que a pessoa respondeu o cliente no mês' },
  { key: 'wa_response_minutes', label: 'Tempo médio de resposta no WhatsApp', unit: 'minutes', kind: 'average', better: 'down', needsWhatsApp: true, help: 'Da mensagem do cliente até a primeira resposta; média em minutos, contando só o horário de trabalho' },
  { key: 'wa_started', label: 'Conversas de WhatsApp iniciadas', unit: 'count', kind: 'cumulative', better: 'up', needsWhatsApp: true, help: 'Conversas em que a pessoa mandou a primeira mensagem para o cliente no mês (prospecção ativa)' },
  { key: 'response_minutes', label: 'Tempo médio de resposta aos leads (WhatsApp + e-mail)', unit: 'minutes', kind: 'average', better: 'down', help: 'Da mensagem ou e-mail do cliente até a primeira resposta, juntando WhatsApp e e-mail; média em minutos, contando só o horário de trabalho' },
  { key: 'critical_leads', label: 'Leads em "Crítico" (máximo)', unit: 'count', kind: 'snapshot', better: 'down', help: 'Leads em aberto agora no nível Crítico da regra de inatividade (meta ideal: 0)' },
  { key: 'proposals_sent', label: 'Propostas enviadas', unit: 'count', kind: 'cumulative', better: 'up', help: 'Propostas marcadas como enviadas no mês' },
  { key: 'billing', label: 'Faturamento', unit: 'money', kind: 'cumulative', better: 'up', help: 'Soma das propostas aceitas no mês' },
  { key: 'revenue', label: 'Receita ganha', unit: 'money', kind: 'cumulative', better: 'up', help: 'Soma do valor dos leads ganhos no mês' },
  { key: 'deals_won', label: 'Negócios ganhos', unit: 'count', kind: 'cumulative', better: 'up', help: 'Leads ganhos no mês' },
  { key: 'avg_ticket', label: 'Ticket médio', unit: 'money', kind: 'average', better: 'up', help: 'Receita ganha ÷ negócios ganhos no mês' },
  { key: 'recurring_sales', label: 'Vendas para clientes recorrentes', unit: 'count', kind: 'cumulative', better: 'up', help: 'Leads recorrentes ganhos no mês' },
  { key: 'new_sales', label: 'Vendas para clientes novos', unit: 'count', kind: 'cumulative', better: 'up', help: 'Leads não recorrentes ganhos no mês' },
];
/** Metas de WhatsApp ficam "aguardando" até a empresa conectar o WhatsApp em Canais. */
export const WA_PENDING = 'Disponível quando o WhatsApp for conectado';
export const CHANNEL_PENDING = 'Disponível quando o WhatsApp ou o e-mail forem conectados';

/**
 * Pares (pergunta do cliente → 1ª resposta) de uma caixa do Atendimento: só a 1ª mensagem
 * de cada rodada do cliente conta; a resposta é a 1ª mensagem enviada depois dela.
 */
const responsePairsSql = (table: 'wa_messages' | 'email_messages') => `WITH m AS (
       SELECT id, conversation_id, direction, created_at,
              lag(direction) OVER (PARTITION BY conversation_id ORDER BY created_at, id) AS prev
         FROM ${table} WHERE status <> 'failed' AND created_at >= ${RANGE} - interval '40 days' AND created_at < ${RANGE_END})
     SELECT i.created_at AS asked, r.created_at AS replied, r.sent_by AS u
       FROM m i CROSS JOIN LATERAL (
         SELECT o.created_at, o.sent_by FROM ${table} o
          WHERE o.conversation_id = i.conversation_id AND o.direction = 'out' AND o.status <> 'failed' AND o.created_at >= i.created_at
          ORDER BY o.created_at, o.id LIMIT 1) r
      WHERE i.direction = 'in' AND (i.prev IS NULL OR i.prev = 'out')
        AND r.sent_by = ANY($2::uuid[]) AND ${inRange('r.created_at')}`;
const METRIC_KEYS = METRICS.map((m) => m.key) as [string, ...string[]];
const DEF = Object.fromEntries(METRICS.map((m) => [m.key, m])) as Record<string, MetricDef>;

// ---------------------------------------------------------------------------
// Horário de trabalho (padrão: seg–sex, 08:00–18:00)
// ---------------------------------------------------------------------------
export interface DayHours { weekday: number; open: boolean; opens: string; closes: string }
/** Sem `tenantId` usa a empresa da sessão (RLS); o worker (plataforma) passa a empresa. */
export async function loadBusinessHours(c: Client, tenantId?: string): Promise<DayHours[]> {
  const rows = (await c.query(
    `SELECT weekday, to_char(opens, 'HH24:MI') AS opens, to_char(closes, 'HH24:MI') AS closes FROM business_hours${tenantId ? ' WHERE tenant_id = $1' : ''}`,
    tenantId ? [tenantId] : [],
  )).rows;
  if (!rows.length) return [0, 1, 2, 3, 4, 5, 6].map((d) => ({ weekday: d, open: d >= 1 && d <= 5, opens: '08:00', closes: '18:00' }));
  return [0, 1, 2, 3, 4, 5, 6].map((d) => {
    const r = rows.find((x) => x.weekday === d);
    return r ? { weekday: d, open: true, opens: r.opens, closes: r.closes } : { weekday: d, open: false, opens: '08:00', closes: '18:00' };
  });
}

// ---------------------------------------------------------------------------
// Ritmo do mês (em dias úteis do horário de trabalho, fuso de Brasília)
// ---------------------------------------------------------------------------
const TZ_OFFSET_H = 3; // America/Sao_Paulo (sem horário de verão desde 2019)
function spNow() { return new Date(Date.now() - TZ_OFFSET_H * 3600000); } // "relógio" de Brasília em UTC
export function monthPace(month: string, hours: DayHours[], now = spNow()) {
  const [y, m] = month.split('-').map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const toMin = (t: string) => { const [h, mi] = t.split(':').map(Number); return h * 60 + mi; };
  let total = 0, elapsed = 0, left = 0;
  for (let d = 1; d <= days; d++) {
    const date = new Date(Date.UTC(y, m - 1, d));
    const h = hours[date.getUTCDay()];
    if (!h.open) continue;
    total++;
    const sameDay = now.getUTCFullYear() === y && now.getUTCMonth() === m - 1 && now.getUTCDate() === d;
    if (date.getTime() + 86400000 <= Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())) { elapsed++; continue; }
    if (sameDay) {
      const nowMin = now.getUTCHours() * 60 + now.getUTCMinutes();
      const frac = Math.min(1, Math.max(0, (nowMin - toMin(h.opens)) / (toMin(h.closes) - toMin(h.opens))));
      elapsed += frac;
      if (frac < 1) left++;
      continue;
    }
    left++;
  }
  return { totalDays: total, elapsedDays: Math.round(elapsed * 100) / 100, daysLeft: left, fraction: total ? elapsed / total : 1 };
}

export type Status = 'done' | 'on_track' | 'behind' | 'far_behind' | 'pending' | 'none';
export function statusOf(def: MetricDef, actual: number | null, target: number, fraction: number): Status {
  if (def.pending || actual === null) return def.pending ? 'pending' : 'none';
  if (def.better === 'down') {
    if (actual <= target) return 'done';
    return actual <= target * 1.2 + (def.unit === 'count' ? 1 : 0) ? 'behind' : 'far_behind';
  }
  if (actual >= target) return 'done';
  if (def.kind !== 'cumulative') return actual >= target * 0.8 ? 'behind' : 'far_behind';
  const expected = target * fraction;
  if (expected <= 0 || actual >= expected) return 'on_track';
  return actual >= expected * 0.8 ? 'behind' : 'far_behind';
}

/** Minutos de horário de trabalho entre dois instantes (fuso de Brasília). */
/** O instante cai dentro do horário de trabalho (fuso de Brasília)? */
export function isWithinHours(at: Date, hours: DayHours[]) {
  const local = new Date(at.getTime() - TZ_OFFSET_H * 3600000);
  const h = hours[local.getUTCDay()];
  if (!h?.open) return false;
  const toMin = (t: string) => { const [hh, mi] = t.split(':').map(Number); return hh * 60 + mi; };
  const m = local.getUTCHours() * 60 + local.getUTCMinutes();
  return m >= toMin(h.opens) && m < toMin(h.closes);
}

export function businessMinutes(from: Date, to: Date, hours: DayHours[]): number {
  if (to <= from) return 0;
  const toMin = (t: string) => { const [h, mi] = t.split(':').map(Number); return h * 60 + mi; };
  const a = from.getTime() - TZ_OFFSET_H * 3600000, b = to.getTime() - TZ_OFFSET_H * 3600000; // "relógio" de Brasília
  let total = 0;
  for (let day = Math.floor(a / 86400000) * 86400000; day < b; day += 86400000) {
    const h = hours[new Date(day).getUTCDay()];
    if (!h.open) continue;
    const s = Math.max(a, day + toMin(h.opens) * 60000), e = Math.min(b, day + toMin(h.closes) * 60000);
    if (e > s) total += (e - s) / 60000;
  }
  return total;
}

// ---------------------------------------------------------------------------
// Realizado (calculado na hora)
// ---------------------------------------------------------------------------
type Values = Record<string, number | null>;
const RANGE = `(($1::date)::timestamp AT TIME ZONE 'America/Sao_Paulo')`;
const RANGE_END = `((($1::date + interval '1 month'))::timestamp AT TIME ZONE 'America/Sao_Paulo')`;
const inRange = (col: string) => `${col} >= ${RANGE} AND ${col} < ${RANGE_END}`;

/** Realizado por pessoa no mês. `team: true` devolve também a soma do time. */
export async function computeActuals(c: Client, month: string, userIds: string[], isCurrentMonth: boolean, hours?: DayHours[]) {
  const first = `${month}-01`;
  const out = new Map<string, Values>(userIds.map((u) => [u, {}]));
  const set = (u: string, k: string, v: number | null) => { out.get(u)![k] = v; };
  const inR = (col: string) => `${col} >= ${RANGE} AND ${col} < ${RANGE_END}`;

  const acts = (await c.query(
    `SELECT assigned_to AS u,
            count(*) FILTER (WHERE type = 'call'    AND ${inR('done_at')})    AS calls_done,
            count(*) FILTER (WHERE type = 'meeting' AND ${inR('created_at')}) AS meetings_scheduled,
            count(*) FILTER (WHERE type = 'meeting' AND ${inR('done_at')})    AS meetings_done,
            count(*) FILTER (WHERE type = 'visit'   AND ${inR('done_at')})    AS visits_done,
            count(*) FILTER (WHERE type = 'email'   AND ${inR('done_at')})    AS emails_sent
       FROM activities WHERE assigned_to = ANY($2::uuid[]) GROUP BY 1`,
    [first, userIds],
  )).rows;
  const props = (await c.query(
    `SELECT owner_id AS u,
            count(*) FILTER (WHERE ${inR('sent_at')}) AS proposals_sent,
            coalesce(sum(total_cents) FILTER (WHERE status = 'accepted' AND ${inR('decided_at')}), 0) AS billing
       FROM proposals WHERE owner_id = ANY($2::uuid[]) GROUP BY 1`,
    [first, userIds],
  )).rows;
  const won = (await c.query(
    `SELECT owner_id AS u, count(*) AS deals_won, coalesce(sum(value_cents), 0) AS revenue,
            count(*) FILTER (WHERE is_recurring) AS recurring_sales, count(*) FILTER (WHERE NOT is_recurring) AS new_sales
       FROM leads WHERE status = 'won' AND owner_id = ANY($2::uuid[]) AND ${inR('closed_at')} GROUP BY 1`,
    [first, userIds],
  )).rows;
  let critical: { u: string; n: string }[] = [];
  if (isCurrentMonth) {
    const rules = await loadInactivityRules(c);
    critical = (await c.query(
      `SELECT l.owner_id AS u, count(*) AS n FROM leads l
        WHERE l.status = 'open' AND l.owner_id = ANY($1::uuid[])
          AND coalesce(${lastContactSql(2)}, l.created_at) < now() - make_interval(days => $3)
        GROUP BY 1`,
      [userIds, contactTypes(rules), rules.criticalDays],
    )).rows;
  }
  // WhatsApp: conversas respondidas e tempo até a 1ª resposta (só o 1º pedido de cada rodada do cliente)
  const waConnected = !!(await c.query(`SELECT 1 FROM tenant_channels WHERE channel = 'whatsapp'`)).rowCount;
  const pending: Record<string, string> = waConnected ? {} : Object.fromEntries(METRICS.filter((m) => m.needsWhatsApp).map((m) => [m.key, WA_PENDING]));
  const waReplied = !waConnected ? [] : (await c.query(
    `SELECT sent_by AS u, count(DISTINCT conversation_id) AS n FROM wa_messages
      WHERE direction = 'out' AND status <> 'failed' AND sent_by = ANY($2::uuid[]) AND ${inR('created_at')} GROUP BY 1`,
    [first, userIds],
  )).rows;
  const waPairs = !waConnected ? [] : (await c.query(responsePairsSql('wa_messages'), [first, userIds])).rows;
  // Conversas iniciadas: a 1ª mensagem da conversa foi da empresa, mandada pela pessoa no mês
  const waStarted = !waConnected ? [] : (await c.query(
    `SELECT f.sent_by AS u, count(*) AS n FROM (
       SELECT DISTINCT ON (conversation_id) conversation_id, direction, sent_by, created_at
         FROM wa_messages WHERE status <> 'failed' ORDER BY conversation_id, created_at, id) f
      WHERE f.direction = 'out' AND f.sent_by = ANY($2::uuid[]) AND ${inR('f.created_at')} GROUP BY 1`,
    [first, userIds],
  )).rows;
  // Tempo de resposta aos leads: WhatsApp + caixa de e-mail
  const emailConnected = !!(await c.query(`SELECT 1 FROM tenant_channels WHERE channel = 'email'`)).rowCount;
  if (!waConnected && !emailConnected) pending.response_minutes = CHANNEL_PENDING;
  const emPairs = !emailConnected ? [] : (await c.query(responsePairsSql('email_messages'), [first, userIds])).rows;
  const bh = waPairs.length || emPairs.length ? hours ?? (await loadBusinessHours(c)) : [];
  const avgMinutes = (pairs: { asked: string; replied: string }[]) => {
    const mins = pairs.map((x) => businessMinutes(new Date(x.asked), new Date(x.replied), bh));
    return mins.length ? Math.round(mins.reduce((s, v) => s + v, 0) / mins.length) : null;
  };
  for (const u of userIds) {
    set(u, 'response_minutes', pending.response_minutes ? null : avgMinutes([...waPairs, ...emPairs].filter((x) => x.u === u)));
    if (!waConnected) { set(u, 'wa_replied', null); set(u, 'wa_response_minutes', null); set(u, 'wa_started', null); continue; }
    set(u, 'wa_replied', Number(waReplied.find((x) => x.u === u)?.n ?? 0));
    set(u, 'wa_started', Number(waStarted.find((x) => x.u === u)?.n ?? 0));
    set(u, 'wa_response_minutes', avgMinutes(waPairs.filter((x) => x.u === u)));
  }
  for (const u of userIds) {
    const a = acts.find((x) => x.u === u), p = props.find((x) => x.u === u), w = won.find((x) => x.u === u);
    for (const k of ['calls_done', 'meetings_scheduled', 'meetings_done', 'visits_done', 'emails_sent']) set(u, k, Number(a?.[k] ?? 0));
    set(u, 'proposals_sent', Number(p?.proposals_sent ?? 0));
    set(u, 'billing', Number(p?.billing ?? 0));
    const deals = Number(w?.deals_won ?? 0), rev = Number(w?.revenue ?? 0);
    set(u, 'deals_won', deals);
    set(u, 'revenue', rev);
    set(u, 'avg_ticket', deals ? Math.round(rev / deals) : null);
    set(u, 'recurring_sales', Number(w?.recurring_sales ?? 0));
    set(u, 'new_sales', Number(w?.new_sales ?? 0));
    set(u, 'critical_leads', isCurrentMonth ? Number(critical.find((x) => x.u === u)?.n ?? 0) : null);
  }
  // Time = soma das pessoas (ticket médio recalculado; tempo de resposta = média de quem respondeu)
  const avgOf = (v: number[]) => (v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null);
  const team: Values = {};
  for (const m of METRICS) {
    const vals = userIds.map((u) => out.get(u)![m.key]).filter((v): v is number => v !== null && v !== undefined);
    team[m.key] = pending[m.key] ? null : m.unit === 'minutes' ? avgOf(vals) : m.key === 'critical_leads' && !isCurrentMonth ? null : vals.reduce((s, v) => s + v, 0);
  }
  team.avg_ticket = team.deals_won ? Math.round((team.revenue ?? 0) / team.deals_won) : null;
  return { perUser: out, team, pending };
}

// ---------------------------------------------------------------------------
// Metas
// ---------------------------------------------------------------------------
const monthStr = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mês no formato AAAA-MM');
const items = (min: number, max: number) =>
  z.array(z.object({ metric: z.enum(METRIC_KEYS), target: z.number().min(0).max(1e13) }))
    .min(min, `Escolha pelo menos ${min} metas`).max(max, `Escolha no máximo ${max} metas`)
    .refine((a) => new Set(a.map((x) => x.metric)).size === a.length, 'A mesma meta foi escolhida duas vezes');
const currentMonth = () => spNow().toISOString().slice(0, 7);

async function goalRows(c: Client, month: string) {
  return (await c.query(`SELECT scope, user_id, metric, target FROM sales_goals WHERE month = $1::date ORDER BY updated_at`, [`${month}-01`])).rows
    .map((r) => ({ scope: r.scope as string, userId: r.user_id as string | null, metric: r.metric as string, target: Number(r.target) }));
}
async function sellers(c: Client) {
  return (await c.query(`SELECT id, name, color FROM users WHERE active AND role = 'seller' ORDER BY name`)).rows as { id: string; name: string; color: string | null }[];
}

/** Metas efetivas da pessoa: as dela (se o gestor ajustou) ou o padrão da empresa. */
function effective(rows: Awaited<ReturnType<typeof goalRows>>, userId: string) {
  const own = rows.filter((r) => r.scope === 'user' && r.userId === userId);
  return own.length ? { source: 'custom' as const, goals: own } : { source: 'default' as const, goals: rows.filter((r) => r.scope === 'default') };
}

function present(goals: { metric: string; target: number }[], values: Values, fraction: number, daysLeft: number, pending: Record<string, string>) {
  return goals.map((g) => {
    const def = pending[g.metric] ? { ...DEF[g.metric], pending: pending[g.metric] } : DEF[g.metric];
    const actual = values[g.metric] ?? null;
    const status = statusOf(def, actual, g.target, fraction);
    const remaining = def.kind === 'cumulative' && actual !== null ? Math.max(0, g.target - actual) : null;
    const perDay = remaining && daysLeft ? Math.ceil(remaining / daysLeft) : null;
    return {
      metric: g.metric, label: def.label, unit: def.unit, kind: def.kind, better: def.better, pending: def.pending ?? null, help: def.help,
      target: g.target, actual, percent: actual !== null && g.target ? Math.round((actual / g.target) * 100) : null, status, remaining, perDay,
    };
  });
}

export async function goalRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;
  const mgr = { preHandler: guard(deps, 'manager') };

  app.get('/goals/metrics', { preHandler: guard(deps) }, async () => METRICS);

  /** Gestão de metas (gerente+): padrão, time e cada vendedor com o realizado. */
  app.get('/goals', mgr, async (req) => {
    const a = authOf(req);
    const { month = currentMonth() } = z.object({ month: monthStr.optional() }).parse(req.query);
    return db.withAuth(a, async (c) => {
      const rows = await goalRows(c, month);
      const people = await sellers(c);
      const hours = await loadBusinessHours(c);
      const pace = monthPace(month, hours);
      const allActive = (await c.query('SELECT id FROM users WHERE active')).rows.map((r) => r.id as string);
      const { perUser, team, pending } = await computeActuals(c, month, [...new Set([...people.map((p) => p.id), ...allActive])], month === currentMonth(), hours);
      return {
        month, pace, hours,
        defaults: rows.filter((r) => r.scope === 'default').map(({ metric, target }) => ({ metric, target })),
        team: present(rows.filter((r) => r.scope === 'team'), team, pace.fraction, pace.daysLeft, pending),
        sellers: people.map((p) => {
          const e = effective(rows, p.id);
          return { ...p, source: e.source, goals: present(e.goals, perUser.get(p.id)!, pace.fraction, pace.daysLeft, pending) };
        }),
      };
    });
  });

  const put = (scope: 'default' | 'team' | 'user') => async (req: any) => {
    const a = authOf(req);
    const b = z.object({ month: monthStr, items: scope === 'team' ? items(1, METRICS.length) : items(3, 5) }).parse(req.body);
    const userId = scope === 'user' ? z.string().uuid().parse(req.params.userId) : null;
    return db.withAuth(a, async (c) => {
      if (userId && !(await c.query(`SELECT 1 FROM users WHERE id = $1 AND active AND role = 'seller'`, [userId])).rowCount) throw notFound('Vendedor não encontrado');
      await c.query(`DELETE FROM sales_goals WHERE month = $1::date AND scope = $2 AND user_id IS NOT DISTINCT FROM $3`, [`${b.month}-01`, scope, userId]);
      for (const it of b.items) {
        await c.query(
          `INSERT INTO sales_goals (tenant_id, month, scope, user_id, metric, target, updated_by) VALUES ($1, $2::date, $3, $4, $5, $6, $7)`,
          [a.tenantId, `${b.month}-01`, scope, userId, it.metric, Math.round(it.target), a.userId],
        );
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: `goals.${scope}`, targetId: userId ?? undefined, metadata: b, ip: req.ip });
      return { ok: true };
    });
  };
  app.put('/goals/defaults', mgr, put('default'));
  app.put('/goals/team', mgr, put('team'));
  app.put('/goals/users/:userId', mgr, put('user'));

  /** Volta o vendedor para o padrão da empresa no mês. */
  app.delete('/goals/users/:userId', mgr, async (req) => {
    const a = authOf(req);
    const userId = z.string().uuid().parse((req.params as any).userId);
    const { month } = z.object({ month: monthStr }).parse(req.query);
    return db.withAuth(a, async (c) => {
      await c.query(`DELETE FROM sales_goals WHERE month = $1::date AND scope = 'user' AND user_id = $2`, [`${month}-01`, userId]);
      return { ok: true };
    });
  });

  /** Copia todas as metas de um mês para outro (sobrescreve o destino). */
  app.post('/goals/copy', mgr, async (req) => {
    const a = authOf(req);
    const b = z.object({ from: monthStr, to: monthStr }).parse(req.body);
    if (b.from === b.to) throw unprocessable('Escolha meses diferentes');
    return db.withAuth(a, async (c) => {
      const n = (await c.query('SELECT count(*) FROM sales_goals WHERE month = $1::date', [`${b.from}-01`])).rows[0].count;
      if (!Number(n)) throw unprocessable('O mês de origem não tem metas', 'no_goals');
      await c.query('DELETE FROM sales_goals WHERE month = $1::date', [`${b.to}-01`]);
      await c.query(
        `INSERT INTO sales_goals (tenant_id, month, scope, user_id, metric, target, updated_by)
         SELECT tenant_id, $2::date, scope, user_id, metric, target, $3 FROM sales_goals WHERE month = $1::date`,
        [`${b.from}-01`, `${b.to}-01`, a.userId],
      );
      return { ok: true, copied: Number(n) };
    });
  });

  /** Minhas metas (painel Pessoal): progresso, ritmo e sugestão por dia. */
  app.get('/goals/me', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { month = currentMonth() } = z.object({ month: monthStr.optional() }).parse(req.query);
    return db.withAuth(a, async (c) => {
      const rows = await goalRows(c, month);
      const pace = monthPace(month, await loadBusinessHours(c));
      const e = effective(rows, a.userId);
      const { perUser, pending } = await computeActuals(c, month, [a.userId], month === currentMonth());
      return { month, pace, source: e.source, goals: present(e.goals, perUser.get(a.userId)!, pace.fraction, pace.daysLeft, pending) };
    });
  });

  /** Histórico mês a mês (meta x realizado). Vendedor só o dele; gerente+ de qualquer vendedor. */
  app.get('/goals/history', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const q = z.object({ userId: z.string().uuid().optional(), months: z.coerce.number().int().min(2).max(24).default(6) }).parse(req.query);
    const userId = q.userId ?? a.userId;
    if (userId !== a.userId && !atLeast(a.role, 'manager')) throw forbidden();
    return db.withAuth(a, async (c) => {
      const now = currentMonth();
      const [y, m] = now.split('-').map(Number);
      const out = [];
      for (let i = q.months - 1; i >= 0; i--) {
        const d = new Date(Date.UTC(y, m - 1 - i, 1));
        const month = d.toISOString().slice(0, 7);
        const rows = await goalRows(c, month);
        const e = effective(rows, userId);
        const { perUser, pending } = await computeActuals(c, month, [userId], month === now);
        const pace = monthPace(month, await loadBusinessHours(c));
        out.push({ month, goals: present(e.goals, perUser.get(userId)!, pace.fraction, pace.daysLeft, pending) });
      }
      return out;
    });
  });

  // ---- Horário de trabalho ----
  app.get('/settings/business-hours', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, (c) => loadBusinessHours(c));
  });
  app.put('/settings/business-hours', mgr, async (req) => {
    const a = authOf(req);
    const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora no formato HH:MM');
    const b = z.array(z.object({ weekday: z.number().int().min(0).max(6), open: z.boolean(), opens: time, closes: time })).length(7)
      .refine((d) => new Set(d.map((x) => x.weekday)).size === 7, 'Informe os 7 dias')
      .refine((d) => d.every((x) => !x.open || x.opens < x.closes), 'O horário de fechar precisa ser depois do de abrir')
      .refine((d) => d.some((x) => x.open), 'Marque pelo menos um dia de trabalho')
      .parse(req.body);
    return db.withAuth(a, async (c) => {
      await c.query('DELETE FROM business_hours WHERE tenant_id = $1', [a.tenantId]);
      for (const d of b.filter((x) => x.open)) {
        await c.query('INSERT INTO business_hours (tenant_id, weekday, opens, closes, updated_by) VALUES ($1, $2, $3, $4, $5)', [a.tenantId, d.weekday, d.opens, d.closes, a.userId]);
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'settings.business_hours', metadata: { days: b }, ip: req.ip });
      return loadBusinessHours(c);
    });
  });
}

