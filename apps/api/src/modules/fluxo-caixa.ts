/**
 * Lever Gestão › Financeiro › Fluxo de caixa (migration 067): realizado + projetado, dia a dia.
 * A DRE diz se a empresa dá lucro; o fluxo diz se vai faltar dinheiro.
 *
 *  - Saldo hoje por conta: saldo inicial ("saldo em dd/mm") + o que entrou e saiu depois.
 *  - Projeção (30/60/90 dias): saldo de hoje + a receber − a pagar pelos vencimentos. O que venceu
 *    e não foi baixado fica à parte (não é garantido). Cenário "só confirmados" ou "inclui previstos
 *    e recorrentes" (despesas/receitas mensais e pedidos ainda sem nota, pela cobrança do pedido).
 *  - Realizado no período: baixas, lançamentos avulsos e transferências, por dia/semana/mês, com o
 *    saldo acumulado e a quebra por categoria e centro.
 *  - Transferências entre contas (Resgates) e lançamentos avulsos (tarifa, sangria, suprimento).
 *
 * Com filtro de categoria ou centro, o saldo acumulado começa em zero no início do período
 * (é o resultado de caixa do filtro, não o saldo das contas).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf } from '../auth/guards.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { addDays, todaySP } from '../lib/carteira.js';
import { schedule, type PayMode } from '../lib/payment-plan.js';
import { BASE_DATE_SQL } from './order-payment.js';
import { mustBeFinance, seedOptions } from './finance.js';
import { canSetCredit } from './credit.js';
import { guard, idParam, optionalText, params } from './common.js';
import { loadParams } from './parametros.js';
import { accountBalances, idList, movementsSql, PAY, Params, REC, type FinFilters } from '../lib/fin-filtros.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD')
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), 'Data inválida');
const cents = z.number().int().min(1).max(100_000_000_000);

const filterQuery = {
  accounts: idList, centers: idList, categories: idList,
  scenario: z.enum(['confirmed', 'all']).default('confirmed'),
};
const mainQuery = z.object({
  ...filterQuery,
  // sem cenário: o padrão da empresa (Configurações › Parâmetros)
  scenario: z.enum(['confirmed', 'all']).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  group: z.enum(['day', 'week', 'month']).default('day'),
  horizon: z.coerce.number().int().refine((n) => [30, 60, 90].includes(n), 'Projeção de 30, 60 ou 90 dias').optional(),
}).refine((q) => !q.from === !q.to, { message: 'Informe o período completo', path: ['to'] })
  .refine((q) => !q.from || q.from <= q.to!, { message: 'O fim do período vem antes do início', path: ['to'] });

const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const signed = (dir: string, v: number) => (dir === 'in' ? v : -v);

interface Projected {
  d: string; dir: 'in' | 'out'; v: number; src: 'receivable' | 'payable' | 'order';
  ref: string; description: string | null; party: string | null; recurring: boolean;
  acc: string | null; cat: string | null; cen: string | null;
}

/**
 * O que ainda vai entrar/sair pelos vencimentos (saldo em aberto das parcelas), de `from` a `to`.
 * Cenário "all" inclui as parcelas mensais (recorrentes) e os pedidos ainda sem nota, pela cobrança
 * do pedido (o que já virou parcela não conta de novo).
 */
async function projected(c: Client, f: FinFilters, scenario: 'confirmed' | 'all', from: string | null, to: string): Promise<Projected[]> {
  const p = new Params();
  const range = `${from ? `t.due_date >= ${p.add(from)}::date AND ` : ''}t.due_date <= ${p.add(to)}::date`;
  const recurring = scenario === 'all' ? 'true' : `t.plan IS DISTINCT FROM 'monthly'`;
  const where = (K: typeof REC | typeof PAY) =>
    `t.status = 'open' AND ${range} AND ${recurring} AND ${p.inList(K.account, f.accounts)} AND ${p.inList(K.category, f.categories)} AND ${p.inList(K.center, f.centers)}`;
  const rows = (await c.query<Omit<Projected, 'v'> & { v: string }>(
    `SELECT t.due_date::text AS d, 'in' AS dir, (t.amount_cents - t.paid_cents)::text AS v, 'receivable' AS src, t.id AS ref,
            ${REC.description} AS description, cu.name AS party, coalesce(t.plan = 'monthly', false) AS recurring,
            ${REC.account} AS acc, ${REC.category} AS cat, ${REC.center} AS cen
       FROM ${REC.from} LEFT JOIN customers cu ON cu.id = t.customer_id
      WHERE ${where(REC)}
     UNION ALL
     SELECT t.due_date::text, 'out', (t.amount_cents - t.paid_cents)::text, 'payable', t.id,
            ${PAY.description}, su.name, coalesce(t.plan = 'monthly', false),
            ${PAY.account}, ${PAY.category}, ${PAY.center}
       FROM ${PAY.from} LEFT JOIN suppliers su ON su.id = t.supplier_id
      WHERE ${where(PAY)}`,
    p.values,
  )).rows.map((r) => ({ ...r, v: Number(r.v) }));
  if (scenario !== 'all') return rows;

  // pedidos sem nota: as parcelas que a cobrança do pedido vai gerar, menos o que já virou título
  const q = new Params();
  const orders = (await c.query<{
    id: string; number: number; customer: string | null; pay_mode: PayMode; pay_occurrence: string | null; base_date: string;
    total_cents: string; titled: string; acc: string | null; cat: string | null; cen: string | null;
  }>(
    `SELECT o.id, pr.number, cu.name AS customer, pr.pay_mode, pr.pay_occurrence, ${BASE_DATE_SQL('pr')} AS base_date,
            pr.total_cents::text,
            coalesce((SELECT sum(r.amount_cents) FROM receivables r WHERE r.order_id = o.id AND r.status <> 'canceled'), 0)::text AS titled,
            pr.pay_account_id AS acc, pr.pay_category_id AS cat, pr.pay_center_id AS cen
       FROM orders o JOIN proposals pr ON pr.id = o.proposal_id
       LEFT JOIN leads l ON l.id = pr.lead_id LEFT JOIN customers cu ON cu.id = l.customer_id
      WHERE o.nf_status = 'pending' AND pr.pay_mode IS NOT NULL
        AND ${q.inList('pr.pay_account_id', f.accounts)} AND ${q.inList('pr.pay_category_id', f.categories)} AND ${q.inList('pr.pay_center_id', f.centers)}`,
    q.values,
  )).rows;
  for (const o of orders) {
    const rest = Number(o.total_cents) - Number(o.titled);
    if (rest <= 0) continue;
    for (const inst of schedule(o.pay_mode, o.pay_occurrence, o.base_date, rest) ?? []) {
      // parcela prevista já passada vai para hoje (ainda não entrou)
      const d = inst.due_date < todaySP() ? todaySP() : inst.due_date;
      if ((from && d < from) || d > to) continue;
      rows.push({
        d, dir: 'in', v: inst.amount_cents, src: 'order', ref: o.id,
        description: `Pedido nº ${o.number} (sem nota) — parcela ${inst.number}/${inst.installments}`,
        party: o.customer, recurring: false, acc: o.acc, cat: o.cat, cen: o.cen,
      });
    }
  }
  return rows;
}

/** Saldo das contas do filtro no fim de `asOf` (com filtro de categoria/centro, não há saldo: 0). */
export async function startBalance(c: Client, f: FinFilters, asOf: string) {
  if (f.categories?.length || f.centers?.length) return 0;
  const all = await accountBalances(c, asOf);
  const pick = all.filter((a) => !f.accounts?.length || (a.id ? f.accounts.includes(a.id) : f.accounts.includes('none')));
  return pick.reduce((s, a) => s + a.balanceCents, 0);
}

function weekStart(d: string) {
  const dt = new Date(`${d}T00:00:00Z`);
  const dow = (dt.getUTCDay() + 6) % 7; // segunda = 0
  return addDays(d, -dow);
}

export async function fluxoCaixaRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/gestao/fluxo-caixa', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const q = mainQuery.parse(req.query);
    const today = todaySP();
    const from = q.from ?? `${today.slice(0, 7)}-01`;
    const to = q.to ?? today;
    if (dayDiff(from, to) > 731) throw unprocessable('Período de até 2 anos', 'period_too_long');
    const f: FinFilters = { accounts: q.accounts, centers: q.centers, categories: q.categories };
    const filtered = !!(f.categories?.length || f.centers?.length);

    return db.withAuth(a, async (c) => {
      const def = (await loadParams(c)).fluxo;
      const horizon = q.horizon ?? def.horizon;
      const scenario = q.scenario ?? def.scenario;
      await seedOptions(c, a.tenantId);
      const accounts = await accountBalances(c, today);
      const names = new Map((await c.query<{ id: string; name: string; kind: string; active: boolean }>(
        `SELECT id, name, kind, active FROM fin_options WHERE kind IN ('account', 'center', 'category_in', 'category_out', 'method')`,
      )).rows.map((o) => [o.id, o]));

      // 1. realizado no período
      const p = new Params();
      const mv = (await c.query<{ d: string; dir: string; v: string; acc: string | null; cat: string | null; cen: string | null; src: string }>(
        `SELECT d::text, dir, v::text, acc, cat, cen, src FROM (${movementsSql(p, f, { from, to })}) m`, p.values,
      )).rows.map((r) => ({ ...r, v: Number(r.v) }));
      const opening = filtered ? 0 : await startBalance(c, f, addDays(from, -1));
      const byDay = new Map<string, { in: number; out: number }>();
      for (const m of mv) {
        const e = byDay.get(m.d) ?? { in: 0, out: 0 };
        e[m.dir as 'in' | 'out'] += m.v;
        byDay.set(m.d, e);
      }
      const days: { date: string; in: number; out: number; net: number; balance: number }[] = [];
      let bal = opening;
      for (let d = from; d <= to; d = addDays(d, 1)) {
        const e = byDay.get(d) ?? { in: 0, out: 0 };
        bal += e.in - e.out;
        days.push({ date: d, in: e.in, out: e.out, net: e.in - e.out, balance: bal });
      }
      const keyOf = (d: string) => (q.group === 'day' ? d : q.group === 'week' ? weekStart(d) : d.slice(0, 7));
      const periods: { key: string; from: string; to: string; in: number; out: number; net: number; balance: number }[] = [];
      for (const d of days) {
        const k = keyOf(d.date);
        const last = periods.at(-1);
        if (last?.key === k) {
          last.in += d.in; last.out += d.out; last.net += d.net; last.balance = d.balance; last.to = d.date;
        } else periods.push({ key: k, from: d.date, to: d.date, in: d.in, out: d.out, net: d.net, balance: d.balance });
      }
      const breakdown = (field: 'cat' | 'cen', fallback: (m: { dir: string; src: string }) => string) => {
        const map = new Map<string, { id: string | null; name: string; in: number; out: number }>();
        for (const m of mv) {
          const id = m[field];
          const name = id ? names.get(id)?.name ?? '—' : fallback(m);
          const k = id ?? name;
          const e = map.get(k) ?? { id, name, in: 0, out: 0 };
          e[m.dir as 'in' | 'out'] += m.v;
          map.set(k, e);
        }
        return [...map.values()].sort((x, y) => (y.in + y.out) - (x.in + x.out));
      };

      // 2. projeção: hoje + horizonte (o que vence hoje e ainda não foi baixado entra hoje)
      const until = addDays(today, horizon - 1);
      const proj = await projected(c, f, scenario, today, until);
      const nowBalance = filtered ? 0 : await startBalance(c, f, today);
      const pDay = new Map<string, { in: number; out: number }>();
      for (const r of proj) {
        const e = pDay.get(r.d) ?? { in: 0, out: 0 };
        e[r.dir] += r.v;
        pDay.set(r.d, e);
      }
      const projection: { date: string; in: number; out: number; net: number; balance: number }[] = [];
      let pb = nowBalance;
      for (let d = today; d <= until; d = addDays(d, 1)) {
        const e = pDay.get(d) ?? { in: 0, out: 0 };
        pb += e.in - e.out;
        projection.push({ date: d, in: e.in, out: e.out, net: e.in - e.out, balance: pb });
      }
      const firstNegative = filtered ? null : projection.find((x) => x.balance < 0) ?? null;
      const lowest = projection.reduce((m, x) => (x.balance < m.balance ? x : m), projection[0]);

      // vencidos e não baixados: à parte, não entram como garantidos
      const ov = new Params();
      const overdueWhere = (K: typeof REC | typeof PAY) =>
        `t.status = 'open' AND t.due_date < ${ov.add(today)}::date AND ${ov.inList(K.account, f.accounts)} AND ${ov.inList(K.category, f.categories)} AND ${ov.inList(K.center, f.centers)}`;
      const overdue = (await c.query<{ rin: string; rn: number; pout: string; pn: number }>(
        `SELECT (SELECT coalesce(sum(t.amount_cents - t.paid_cents), 0) FROM ${REC.from} WHERE ${overdueWhere(REC)})::text AS rin,
                (SELECT count(*) FROM ${REC.from} WHERE ${overdueWhere(REC)})::int AS rn,
                (SELECT coalesce(sum(t.amount_cents - t.paid_cents), 0) FROM ${PAY.from} WHERE ${overdueWhere(PAY)})::text AS pout,
                (SELECT count(*) FROM ${PAY.from} WHERE ${overdueWhere(PAY)})::int AS pn`,
        ov.values,
      )).rows[0];

      const optionList = (kind: string) => [...names.entries()].filter(([, o]) => o.kind === kind)
        .map(([id, o]) => ({ id, name: o.name, active: o.active })).sort((x, y) => Number(y.active) - Number(x.active) || x.name.localeCompare(y.name, 'pt-BR'));
      return {
        today, from, to, group: q.group, horizon, scenario, filters: f, filtered,
        canWrite: await canSetCredit(c),
        accounts, totalBalance: accounts.reduce((s, x) => s + x.balanceCents, 0),
        realized: {
          opening, in: mv.filter((m) => m.dir === 'in').reduce((s, m) => s + m.v, 0),
          out: mv.filter((m) => m.dir === 'out').reduce((s, m) => s + m.v, 0),
          closing: days.at(-1)?.balance ?? opening,
          days, periods,
          byCategory: breakdown('cat', (m) => (m.src === 'transfer' ? 'Transferências entre contas' : m.dir === 'in' ? 'Entradas sem categoria' : 'Saídas sem categoria')),
          byCenter: breakdown('cen', (m) => (m.src === 'transfer' ? 'Transferências entre contas' : 'Sem centro')),
        },
        projection: {
          start: nowBalance, until, days: projection, firstNegative, lowest,
          in: proj.filter((r) => r.dir === 'in').reduce((s, r) => s + r.v, 0),
          out: proj.filter((r) => r.dir === 'out').reduce((s, r) => s + r.v, 0),
          overdue: { receivableCents: Number(overdue.rin), receivableCount: overdue.rn, payableCents: Number(overdue.pout), payableCount: overdue.pn },
        },
        options: {
          accounts: optionList('account'), centers: optionList('center'),
          categories: [...optionList('category_in').map((x) => ({ ...x, kind: 'in' })), ...optionList('category_out').map((x) => ({ ...x, kind: 'out' }))],
          methods: optionList('method'),
        },
      };
    });
  });

  /** Os lançamentos de um dia: o que entrou/saiu (realizado) e o que vence (projetado). */
  app.get('/gestao/fluxo-caixa/dia', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const q = z.object({ ...filterQuery, date: isoDate }).parse(req.query);
    const f: FinFilters = { accounts: q.accounts, centers: q.centers, categories: q.categories };
    const today = todaySP();
    return db.withAuth(a, async (c) => {
      const p = new Params();
      const realized = (await c.query<{ dir: string; v: string; src: string; ref: string; description: string | null; party: string | null; acc: string | null; account: string | null; category: string | null; center: string | null }>(
        `SELECT m.dir, m.v::text, m.src, m.ref, m.description, m.party, m.acc, ac.name AS account, ca.name AS category, ce.name AS center
           FROM (${movementsSql(p, f, { from: q.date, to: q.date })}) m
           LEFT JOIN fin_options ac ON ac.id = m.acc LEFT JOIN fin_options ca ON ca.id = m.cat LEFT JOIN fin_options ce ON ce.id = m.cen
          ORDER BY m.dir, m.v DESC`,
        p.values,
      )).rows.map((r) => ({ ...r, v: Number(r.v) }));
      const due = q.date >= today ? await projected(c, f, q.scenario, q.date, q.date) : [];
      const nm = new Map((await c.query<{ id: string; name: string }>('SELECT id, name FROM fin_options')).rows.map((o) => [o.id, o.name]));
      return {
        date: q.date, today,
        realized,
        projected: due.map((r) => ({ ...r, account: r.acc ? nm.get(r.acc) ?? null : null, category: r.cat ? nm.get(r.cat) ?? null : null, center: r.cen ? nm.get(r.cen) ?? null : null }))
          .sort((x, y) => x.dir.localeCompare(y.dir) || y.v - x.v),
      };
    });
  });

  /** Saldo inicial da conta: "saldo em dd/mm" (o saldo no começo daquele dia). null limpa. */
  app.put('/gestao/fluxo-caixa/contas/:id/saldo-inicial', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = z.object({
      openingCents: z.number().int().min(-100_000_000_000).max(100_000_000_000).nullable(),
      openingDate: isoDate.nullable(),
    }).strict().refine((x) => (x.openingCents === null) === (x.openingDate === null), { message: 'Informe o valor e a data', path: ['openingDate'] })
      .parse(req.body);
    return db.withAuth(a, async (c) => {
      await mustBeFinance(c);
      if (b.openingDate && b.openingDate > todaySP()) throw unprocessable('A data do saldo não pode ser no futuro', 'date_in_future');
      const r = await c.query(
        `UPDATE fin_options SET opening_cents = $2, opening_date = $3 WHERE id = $1 AND kind = 'account'
         RETURNING id, name, opening_cents::text, opening_date::text`, [id, b.openingCents, b.openingDate],
      );
      if (!r.rowCount) throw notFound('Conta financeira não encontrada');
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'cashflow.opening_set', targetId: id,
        metadata: { openingCents: b.openingCents, openingDate: b.openingDate } });
      const bal = (await accountBalances(c, todaySP())).find((x) => x.id === id)!;
      return bal;
    });
  });

  // ── Transferências entre contas (Resgates) ──────────────────────────────────────
  const listQuery = z.object({ from: isoDate.optional(), to: isoDate.optional() });

  app.get('/gestao/fluxo-caixa/transferencias', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const q = listQuery.parse(req.query);
    const today = todaySP();
    return db.withAuth(a, async (c) => ({
      canWrite: await canSetCredit(c),
      items: (await c.query(
        `SELECT x.id, x.from_account_id AS "fromAccountId", fa.name AS "fromAccount", x.to_account_id AS "toAccountId", ta.name AS "toAccount",
                x.amount_cents::float8 AS "amountCents", x.transfer_date::text AS date, x.note, x.status, u.name AS "createdBy", x.created_at AS "createdAt"
           FROM fin_transfers x JOIN fin_options fa ON fa.id = x.from_account_id JOIN fin_options ta ON ta.id = x.to_account_id
           LEFT JOIN users u ON u.id = x.created_by
          WHERE x.transfer_date BETWEEN $1 AND $2 ORDER BY x.transfer_date DESC, x.created_at DESC LIMIT 500`,
        [q.from ?? addDays(today, -90), q.to ?? today],
      )).rows,
    }));
  });

  app.post('/gestao/fluxo-caixa/transferencias', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const b = z.object({
      fromAccountId: z.string().uuid(), toAccountId: z.string().uuid(),
      amountCents: cents, date: isoDate.optional(), note: optionalText(300),
    }).strict().refine((x) => x.fromAccountId !== x.toAccountId, { message: 'Escolha duas contas diferentes', path: ['toAccountId'] })
      .parse(req.body);
    const date = b.date ?? todaySP();
    if (date > todaySP()) throw unprocessable('A data não pode ser no futuro', 'date_in_future');
    const row = await db.withAuth(a, async (c) => {
      await mustBeFinance(c);
      const ok = (await c.query(`SELECT count(*)::int AS n FROM fin_options WHERE kind = 'account' AND active AND id IN ($1, $2)`, [b.fromAccountId, b.toAccountId])).rows[0].n;
      if (ok !== 2) throw unprocessable('Conta financeira inválida', 'account_invalid');
      const r = (await c.query(
        `INSERT INTO fin_transfers (tenant_id, from_account_id, to_account_id, amount_cents, transfer_date, note, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [a.tenantId, b.fromAccountId, b.toAccountId, b.amountCents, date, b.note, a.userId],
      )).rows[0];
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'cashflow.transfer_created', targetId: r.id,
        metadata: { amountCents: b.amountCents } });
      return r;
    });
    return reply.status(201).send(row);
  });

  // ── Lançamentos avulsos de caixa ────────────────────────────────────────────────
  app.get('/gestao/fluxo-caixa/lancamentos', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const q = listQuery.parse(req.query);
    const today = todaySP();
    return db.withAuth(a, async (c) => ({
      canWrite: await canSetCredit(c),
      items: (await c.query(
        `SELECT e.id, e.direction, e.account_id AS "accountId", ac.name AS account, e.entry_date::text AS date, e.amount_cents::float8 AS "amountCents",
                e.description, e.category_id AS "categoryId", ca.name AS category, e.center_id AS "centerId", ce.name AS center,
                e.status, u.name AS "createdBy", e.created_at AS "createdAt"
           FROM cash_entries e JOIN fin_options ac ON ac.id = e.account_id
           LEFT JOIN fin_options ca ON ca.id = e.category_id LEFT JOIN fin_options ce ON ce.id = e.center_id
           LEFT JOIN users u ON u.id = e.created_by
          WHERE e.entry_date BETWEEN $1 AND $2 ORDER BY e.entry_date DESC, e.created_at DESC LIMIT 500`,
        [q.from ?? addDays(today, -90), q.to ?? today],
      )).rows,
    }));
  });

  app.post('/gestao/fluxo-caixa/lancamentos', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const b = z.object({
      direction: z.enum(['in', 'out']), accountId: z.string().uuid(), amountCents: cents, date: isoDate.optional(),
      description: z.string().trim().min(1, 'Descreva o lançamento').max(200),
      categoryId: z.string().uuid().nullish(), centerId: z.string().uuid().nullish(),
    }).strict().parse(req.body);
    const date = b.date ?? todaySP();
    if (date > todaySP()) throw unprocessable('A data não pode ser no futuro', 'date_in_future');
    const row = await db.withAuth(a, async (c) => {
      await mustBeFinance(c);
      const kinds = (await c.query<{ id: string; kind: string; active: boolean }>(
        'SELECT id, kind, active FROM fin_options WHERE id = ANY($1::uuid[])', [[b.accountId, b.categoryId, b.centerId].filter(Boolean)],
      )).rows;
      const is = (id: string | null | undefined, kind: string) => !id || kinds.some((k) => k.id === id && k.kind === kind && k.active);
      if (!is(b.accountId, 'account')) throw unprocessable('Conta financeira inválida', 'account_invalid');
      if (!is(b.categoryId, b.direction === 'in' ? 'category_in' : 'category_out')) throw unprocessable('Categoria inválida para esse tipo de lançamento', 'category_invalid');
      if (!is(b.centerId, 'center')) throw unprocessable('Centro de resultado inválido', 'center_invalid');
      const r = (await c.query(
        `INSERT INTO cash_entries (tenant_id, direction, account_id, entry_date, amount_cents, description, category_id, center_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [a.tenantId, b.direction, b.accountId, date, b.amountCents, b.description, b.categoryId ?? null, b.centerId ?? null, a.userId],
      )).rows[0];
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'cashflow.entry_created', targetId: r.id,
        metadata: { direction: b.direction, amountCents: b.amountCents } });
      return r;
    });
    return reply.status(201).send(row);
  });

  // Cancelar (estorno): o registro fica, com quem cancelou; deixa de contar no saldo
  for (const [path, table, action] of [
    ['transferencias', 'fin_transfers', 'cashflow.transfer_canceled'],
    ['lancamentos', 'cash_entries', 'cashflow.entry_canceled'],
  ] as const) {
    app.post(`/gestao/fluxo-caixa/${path}/:id/cancelar`, { preHandler: guard(deps, 'manager') }, async (req) => {
      const a = authOf(req);
      const { id } = params(idParam, req);
      return db.withAuth(a, async (c) => {
        await mustBeFinance(c);
        const r = await c.query(
          `UPDATE ${table} SET status = 'canceled', canceled_at = now(), canceled_by = $2 WHERE id = $1 AND status = 'done' RETURNING id`, [id, a.userId],
        );
        if (!r.rowCount) {
          const exists = (await c.query(`SELECT 1 FROM ${table} WHERE id = $1`, [id])).rowCount;
          if (!exists) throw notFound('Lançamento não encontrado');
          throw conflict('Já estava cancelado', 'already_canceled');
        }
        await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action, targetId: id });
        return { ok: true };
      });
    });
  }

}
