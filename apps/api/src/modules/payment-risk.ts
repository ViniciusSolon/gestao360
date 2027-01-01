/**
 * Risco de atraso por cliente (regras em lib/payment-risk.ts) a partir das parcelas a receber, e a
 * exportação do histórico de pagamento em CSV para análise (ou um modelo no futuro).
 *
 * Quem vê o quê é o banco (RLS): o vendedor só enxerga as parcelas dos pedidos dele, então o risco
 * que ele vê na ficha é calculado só com elas. A exportação é do gerente para cima.
 */
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf } from '../auth/guards.js';
import { audit } from '../lib/limits.js';
import { todaySP } from '../lib/carteira.js';
import { HISTORY_DAYS, assessRisk, type PaymentRisk, type RiskHistory } from '../lib/payment-risk.js';
import { guard } from './common.js';

/** Risco de cada cliente pedido (cliente sem parcelas volta "sem histórico"). */
export async function risksFor(c: Client, customerIds: string[], today = todaySP()): Promise<Map<string, PaymentRisk>> {
  const ids = [...new Set(customerIds)];
  const hist = new Map<string, RiskHistory>(ids.map((id) => [id, { paid: [], overdue: [] }]));
  if (ids.length) {
    const rows = (await c.query(
      `SELECT customer_id, due_date::text AS due, paid_on::text AS paid_on, status
         FROM receivables
        WHERE customer_id = ANY($1::uuid[])
          AND ((status = 'paid' AND paid_on IS NOT NULL AND due_date >= $2::date - $3::int) OR (status = 'open' AND due_date < $2::date))`,
      [ids, today, HISTORY_DAYS],
    )).rows as { customer_id: string; due: string; paid_on: string | null; status: string }[];
    for (const r of rows) {
      const h = hist.get(r.customer_id)!;
      if (r.status === 'paid') h.paid.push({ due: r.due, paidOn: r.paid_on! });
      else h.overdue.push(r.due);
    }
  }
  return new Map([...hist].map(([id, h]) => [id, assessRisk(h, today)]));
}

/** Pseudônimo estável do cliente no arquivo: não leva nome, documento nem contato. */
export const customerRef = (tenantId: string, customerId: string) =>
  createHash('sha256').update(`g360-risco:${tenantId}:${customerId}`).digest('hex').slice(0, 16);

const csvCell = (v: unknown) => {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",;\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const toCsv = (head: string[], rows: unknown[][]) => [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD');
export const MAX_EXPORT_ROWS = 50_000;

export async function paymentRiskRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  /**
   * Histórico de pagamento em CSV, uma linha por parcela (canceladas ficam de fora): só datas,
   * valores e o risco atual do cliente, com o cliente trocado por um pseudônimo.
   */
  app.get('/receivables/risk-export.csv', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const f = z.object({ from: isoDate.optional(), to: isoDate.optional() }).parse(req.query);
    const today = todaySP();
    const csv = await db.withAuth(a, async (c) => {
      const rows = (await c.query(
        `SELECT r.customer_id, r.number, r.installments, r.plan, (r.order_id IS NOT NULL) AS from_order,
                coalesce(r.issue_date, r.created_at::date)::text AS issue_date, r.due_date::text AS due_date,
                r.paid_on::text AS paid_on, r.amount_cents, r.paid_cents, r.status
           FROM receivables r
          WHERE r.status <> 'canceled' AND ($1::date IS NULL OR r.due_date >= $1) AND ($2::date IS NULL OR r.due_date <= $2)
          ORDER BY r.customer_id, r.due_date, r.number
          LIMIT ${MAX_EXPORT_ROWS}`,
        [f.from ?? null, f.to ?? null],
      )).rows;
      const risks = await risksFor(c, rows.map((r) => r.customer_id), today);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'receivables.risk_exported', metadata: { rows: rows.length, from: f.from ?? null, to: f.to ?? null } });
      return toCsv(
        ['cliente_ref', 'parcela', 'parcelas', 'plano', 'origem', 'emissao', 'vencimento', 'pagamento', 'valor_centavos', 'pago_centavos',
          'situacao', 'dias_atraso', 'risco_atual', 'atraso_medio_dias', 'variacao_dias', 'taxa_em_dia', 'tendencia_dias'],
        rows.map((r) => {
          const k = risks.get(r.customer_id)!;
          const overdue = r.status === 'open' && r.due_date < today;
          const late = r.status === 'paid' ? Math.max(0, Math.round((Date.parse(r.paid_on) - Date.parse(r.due_date)) / 86_400_000))
            : overdue ? Math.round((Date.parse(today) - Date.parse(r.due_date)) / 86_400_000) : '';
          return [
            customerRef(a.tenantId, r.customer_id), r.number, r.installments, r.plan ?? '', r.from_order ? 'pedido' : 'lancamento',
            r.issue_date, r.due_date, r.paid_on, Number(r.amount_cents), Number(r.paid_cents),
            overdue ? 'vencida' : r.status === 'paid' ? 'paga' : 'aberta', late,
            k.level ?? 'sem_historico', k.stats.avg_delay_days, k.stats.stddev_delay_days, k.stats.on_time_rate, k.stats.trend_days,
          ];
        }),
      );
    });
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="historico-pagamentos-${today}.csv"`)
      .send(csv);
  });
}
