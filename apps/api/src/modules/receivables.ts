/**
 * Títulos a receber (migration 055) — Lever Gestão › Financeiro › Receitas, Pedidos e a ficha do cliente.
 *
 * Cada pedido gera parcelas pela condição de pagamento (ex.: 30/60/90 dias a partir da data do
 * pedido). Situação gravada: aberta, paga ou cancelada; "vencida" é calculada (aberta com
 * vencimento antes de hoje, horário de Brasília). Baixa (total ou parcial) e cancelamento só pelos
 * cargos do financeiro (os mesmos que liberam crédito); o banco confere de novo.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf } from '../auth/guards.js';
import { conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { todaySP } from '../lib/carteira.js';
import { canSetCredit } from './credit.js';
import { guard, idParam, optionalText, params } from './common.js';

export const MAX_INSTALLMENTS = 24;
const MAX_DAYS = 720;

/**
 * Lê a condição de pagamento: "30/60/90", "30, 60 e 90 dias", "0/30" (entrada + 30), "à vista".
 * Devolve os prazos em dias, em ordem crescente, ou null se não der para entender.
 */
export function parseCondition(text: string | null | undefined): number[] | null {
  if (!text) return null;
  const t = text.toLowerCase();
  const nums = (t.match(/\d+/g) ?? []).map(Number);
  if (!nums.length) return /vista/.test(t) ? [0] : null;
  if (nums.length > MAX_INSTALLMENTS || nums.some((n) => n > MAX_DAYS)) return null;
  for (let i = 1; i < nums.length; i++) if (nums[i] <= nums[i - 1]) return null;
  return nums;
}

/** Divide o total em n parcelas; os centavos que sobram vão um em cada, a partir da primeira. */
export function splitCents(total: number, n: number): number[] {
  const base = Math.floor(total / n);
  const rest = total - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < rest ? 1 : 0));
}

/** Situação mostrada: paga, aberta, vencida (calculada) ou cancelada. */
export const SITUATION_SQL = (r: string) =>
  `CASE WHEN ${r}.status = 'open' AND ${r}.due_date < receivable_today() THEN 'overdue' ELSE ${r}.status END`;

const ROW_SQL = `
  SELECT r.id, r.order_id, r.customer_id, cu.name AS customer_name, p.number AS order_number, p.proposal_id,
         r.number, r.installments, r.due_date::text AS due_date, r.amount_cents, r.paid_cents,
         r.paid_on::text AS paid_on, r.status, ${SITUATION_SQL('r')} AS situation,
         greatest(receivable_today() - r.due_date, 0) AS days_late
    FROM receivables r
    JOIN customers cu ON cu.id = r.customer_id
    LEFT JOIN (SELECT o.id, o.proposal_id, pr.number FROM orders o JOIN proposals pr ON pr.id = o.proposal_id) p ON p.id = r.order_id`;

const toRow = (x: Record<string, unknown>) => ({
  ...x,
  situation: x.situation as 'open' | 'overdue' | 'paid' | 'canceled',
  amount_cents: Number(x.amount_cents),
  paid_cents: Number(x.paid_cents),
  open_cents: x.status === 'open' ? Number(x.amount_cents) - Number(x.paid_cents) : 0,
  days_late: x.situation === 'overdue' ? Number(x.days_late) : 0,
});

/** Parcelas do cliente para a ficha dele (vendedor vê só as dos pedidos dele: RLS). */
export async function customerReceivables(c: Client, customerId: string) {
  const rows = (await c.query(`${ROW_SQL} WHERE r.customer_id = $1 ORDER BY r.due_date, p.number, r.number LIMIT 300`, [customerId])).rows.map(toRow);
  const overdue = rows.filter((r) => r.situation === 'overdue');
  return {
    rows,
    overdue_count: overdue.length,
    overdue_cents: overdue.reduce((s, r) => s + r.open_cents, 0),
    open_cents: rows.reduce((s, r) => s + r.open_cents, 0),
  };
}

/** Erros das funções do banco (055) em respostas da API. */
function fromFn(e: unknown): never {
  const code = (e as { code?: string }).code;
  if (code === '42501') throw forbidden('Seu cargo não pode dar baixa. O administrador libera em Organização › Gestão de acesso.');
  if (code === 'P0002') throw notFound('Parcela não encontrada');
  if (code === '55000') throw conflict('A parcela não está em aberto', 'not_open');
  if (code === '22023') throw unprocessable((e as Error).message === 'data de pagamento inválida' ? 'Data de pagamento inválida (não pode ser no futuro)' : 'Valor maior que o saldo da parcela', 'invalid_amount');
  throw e;
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD').refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), 'Data inválida');
const listQuery = z.object({
  customerId: z.string().uuid().optional(),
  orderId: z.string().uuid().optional(),
  situation: z.enum(['open', 'overdue', 'paid', 'canceled']).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
});

export async function receivableRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  /** Financeiro › Receitas: parcelas com filtros e os totais (a receber, vencido, recebido no mês). */
  app.get('/receivables', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const f = listQuery.parse(req.query);
    return db.withAuth(a, async (c) => {
      const rows = (await c.query(
        `${ROW_SQL}
          WHERE ($1::uuid IS NULL OR r.customer_id = $1) AND ($2::uuid IS NULL OR r.order_id = $2)
            AND ($3::text IS NULL OR ${SITUATION_SQL('r')} = $3)
            AND ($4::date IS NULL OR r.due_date >= $4) AND ($5::date IS NULL OR r.due_date <= $5)
          ORDER BY (${SITUATION_SQL('r')} = 'overdue') DESC, r.due_date, p.number, r.number
          LIMIT 500`,
        [f.customerId ?? null, f.orderId ?? null, f.situation ?? null, f.from ?? null, f.to ?? null],
      )).rows.map(toRow);
      // Totais: valem para o cliente/pedido filtrado (não dependem da situação e do período escolhidos)
      const t = (await c.query(
        `SELECT coalesce(sum(r.amount_cents - r.paid_cents) FILTER (WHERE r.status = 'open' AND r.due_date >= receivable_today()), 0)::bigint AS open_cents,
                coalesce(sum(r.amount_cents - r.paid_cents) FILTER (WHERE r.status = 'open' AND r.due_date < receivable_today()), 0)::bigint AS overdue_cents,
                count(*) FILTER (WHERE r.status = 'open' AND r.due_date < receivable_today())::int AS overdue_count,
                (SELECT coalesce(sum(pm.amount_cents), 0)::bigint FROM receivable_payments pm JOIN receivables rr ON rr.id = pm.receivable_id
                  WHERE pm.paid_on >= date_trunc('month', receivable_today())::date
                    AND ($1::uuid IS NULL OR rr.customer_id = $1) AND ($2::uuid IS NULL OR rr.order_id = $2)) AS received_month_cents
           FROM receivables r
          WHERE ($1::uuid IS NULL OR r.customer_id = $1) AND ($2::uuid IS NULL OR r.order_id = $2)`,
        [f.customerId ?? null, f.orderId ?? null],
      )).rows[0];
      return {
        canSettle: await canSetCredit(c),
        today: todaySP(),
        totals: {
          open_cents: Number(t.open_cents), overdue_cents: Number(t.overdue_cents), overdue_count: t.overdue_count,
          received_month_cents: Number(t.received_month_cents),
        },
        rows,
      };
    });
  });

  /** Clientes que têm parcelas (filtro da tela Receitas). */
  app.get('/receivables/customers', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => (await c.query(
      'SELECT cu.id, cu.name FROM customers cu WHERE EXISTS (SELECT 1 FROM receivables r WHERE r.customer_id = cu.id) ORDER BY cu.name LIMIT 1000',
    )).rows);
  });

  /** Gera as parcelas do pedido pela condição de pagamento (ex.: "30/60/90"). */
  app.post('/orders/:id/receivables', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = z.object({
      condition: z.string().trim().min(1, 'Informe a condição de pagamento').max(200),
      baseDate: isoDate.optional(),
    }).parse(req.body);
    const days = parseCondition(b.condition);
    if (!days) throw unprocessable(`Condição de pagamento inválida. Use os prazos em dias, em ordem, ex.: 30/60/90 (até ${MAX_INSTALLMENTS} parcelas) ou "à vista".`, 'invalid_condition');
    const rows = await db.withAuth(a, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`receivables:${a.tenantId}:${id}`]);
      const o = (await c.query(
        `SELECT o.id, p.id AS proposal_id, p.total_cents, l.customer_id,
                ((coalesce(p.decided_at, o.created_at)) AT TIME ZONE 'America/Sao_Paulo')::date::text AS order_date
           FROM orders o JOIN proposals p ON p.id = o.proposal_id JOIN leads l ON l.id = p.lead_id WHERE o.id = $1`, [id],
      )).rows[0];
      if (!o) throw notFound('Pedido não encontrado');
      // O que já foi pago em parcelas canceladas deste pedido não é cobrado de novo
      const paidBefore = Number((await c.query('SELECT coalesce(sum(paid_cents), 0) AS v FROM receivables WHERE order_id = $1', [id])).rows[0].v);
      const total = Number(o.total_cents) - paidBefore;
      if (total <= 0) throw unprocessable('O pedido não tem valor a receber', 'no_amount');
      if (total < days.length) throw unprocessable('Valor do pedido menor que o número de parcelas', 'too_many_installments');
      const active = (await c.query("SELECT count(*)::int AS n FROM receivables WHERE order_id = $1 AND status <> 'canceled'", [id])).rows[0].n;
      if (active) throw conflict('Este pedido já tem parcelas. Cancele as em aberto para gerar de novo.', 'already_generated');
      // Pedido antigo sem cliente ligado: o cliente nasce com os dados do lead (igual ao crédito)
      const customerId = o.customer_id ?? (await c.query('SELECT carteira_register_sale($1) AS id', [o.proposal_id])).rows[0].id;
      const base = b.baseDate ?? o.order_date;
      const values = splitCents(total, days.length);
      const out = [];
      for (const [i, d] of days.entries()) {
        out.push((await c.query(
          `INSERT INTO receivables (tenant_id, order_id, customer_id, number, installments, due_date, amount_cents, created_by)
           VALUES ($1, $2, $3, $4, $5, $6::date + $7::int, $8, $9) RETURNING id`,
          [a.tenantId, id, customerId, i + 1, days.length, base, d, values[i], a.userId],
        )).rows[0].id);
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'receivables.generated', targetId: id, metadata: { days, baseDate: base } });
      return (await c.query(`${ROW_SQL} WHERE r.id = ANY($1::uuid[]) ORDER BY r.number`, [out])).rows.map(toRow);
    });
    return reply.status(201).send(rows);
  });

  /** Baixa manual: pagamento total ou parcial. */
  app.post('/receivables/:id/payments', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = z.object({
      amountCents: z.number().int().min(1).max(100_000_000_000),
      paidOn: isoDate.optional(),
      note: optionalText(300),
    }).parse(req.body);
    const row = await db.withAuth(a, async (c) => {
      if (!(await canSetCredit(c))) throw forbidden('Seu cargo não pode dar baixa. O administrador libera em Organização › Gestão de acesso.');
      const r = await c.query('SELECT id, status, paid_cents, amount_cents, paid_on::text AS paid_on FROM receivable_settle($1, $2, $3, $4)', [id, b.amountCents, b.paidOn ?? todaySP(), b.note])
        .then((x) => x.rows[0], fromFn);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'receivable.settled', targetId: id, metadata: { amountCents: b.amountCents } });
      return { ...r, paid_cents: Number(r.paid_cents), amount_cents: Number(r.amount_cents) };
    });
    return reply.status(201).send(row);
  });

  /** Cancela o saldo da parcela em aberto (ex.: pedido desfeito ou condição refeita). */
  app.post('/receivables/:id/cancel', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      if (!(await canSetCredit(c))) throw forbidden('Seu cargo não pode cancelar parcelas. O administrador libera em Organização › Gestão de acesso.');
      await c.query('SELECT receivable_cancel($1)', [id]).catch(fromFn);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'receivable.canceled', targetId: id });
      return { ok: true };
    });
  });
}
