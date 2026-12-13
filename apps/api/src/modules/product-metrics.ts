import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { unprocessable } from '../lib/errors.js';
import { featureGuard } from './common.js';

/**
 * Indicadores › Produtos: o que foi vendido no período. Venda = proposta aceita, pela data
 * da decisão (mesma regra do "faturamento" das metas), no fuso de São Paulo.
 *  - Só lê dados: não muda preço, proposta nem cobrança.
 *  - Roda com a sessão da pessoa: o banco (RLS) já limita o vendedor às próprias propostas.
 *  - Custo e margem só para gerente para cima (o banco também esconde product_costs do vendedor).
 *    A margem usa o custo ATUAL do produto (o custo não é guardado na proposta).
 */
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use AAAA-MM-DD');
export const productSalesQuery = z.object({ from: day, to: day, ownerId: z.string().uuid().optional() });
export type ProductSalesQuery = z.infer<typeof productSalesQuery>;

const MAX_DAYS = 731;
const SP = (p: string) => `((${p}::date)::timestamp AT TIME ZONE 'America/Sao_Paulo')`;

function periodOf(q: ProductSalesQuery) {
  const from = new Date(`${q.from}T00:00:00Z`), to = new Date(`${q.to}T00:00:00Z`);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from.toISOString().slice(0, 10) !== q.from || to.toISOString().slice(0, 10) !== q.to) {
    throw unprocessable('Data inválida', 'invalid_period');
  }
  const days = Math.round((to.getTime() - from.getTime()) / 86400000) + 1;
  if (days < 1 || days > MAX_DAYS) throw unprocessable('Escolha um período de 1 dia a 2 anos', 'invalid_period');
  const prevTo = new Date(from.getTime() - 86400000), prevFrom = new Date(prevTo.getTime() - (days - 1) * 86400000);
  return { days, prevFrom: prevFrom.toISOString().slice(0, 10), prevTo: prevTo.toISOString().slice(0, 10) };
}

const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));

export async function productSales(c: Client, a: TenantAuth, q: ProductSalesQuery) {
  const { days, prevFrom, prevTo } = periodOf(q);
  const withCost = atLeast(a.role, 'manager');
  // [from, to + 1 dia) — o "até" é inclusivo
  const sold = `p.status = 'accepted' AND p.decided_at >= ${SP('$1')} AND p.decided_at < ${SP('$2')} + interval '1 day'
                AND ($3::uuid IS NULL OR p.owner_id = $3)`;
  const net = `(round(i.unit_price_cents * i.quantity) - round(i.unit_price_cents * i.quantity * i.discount_bp / 10000.0))`;

  const rows = (await c.query(
    `SELECT pr.id, pr.sku, pr.name, pr.active,
            sum(i.quantity) AS quantity, sum(i.total_cents) AS revenue_cents, sum(${net}) AS net_cents,
            count(DISTINCT p.id) AS proposals, count(DISTINCT p.lead_id) AS customers,
            round(avg(i.discount_bp)) AS avg_discount_bp
            ${withCost ? ', max(pc.cost_cents) AS cost_cents' : ''}
       FROM proposal_items i
       JOIN proposals p ON p.id = i.proposal_id
       JOIN products pr ON pr.id = i.product_id
       ${withCost ? 'LEFT JOIN product_costs pc ON pc.product_id = pr.id' : ''}
      WHERE ${sold}
      GROUP BY pr.id ORDER BY revenue_cents DESC, pr.name`,
    [q.from, q.to, q.ownerId ?? null],
  )).rows;

  const prev = new Map<string, number>((await c.query(
    `SELECT i.product_id AS id, sum(i.total_cents) AS revenue_cents FROM proposal_items i JOIN proposals p ON p.id = i.proposal_id
      WHERE ${sold} GROUP BY 1`,
    [prevFrom, prevTo, q.ownerId ?? null],
  )).rows.map((r) => [r.id, num(r.revenue_cents)]));

  const bySeller = (await c.query(
    `SELECT u.id, u.name, count(DISTINCT p.id) AS proposals, sum(i.total_cents) AS revenue_cents, sum(i.quantity) AS quantity
       FROM proposal_items i JOIN proposals p ON p.id = i.proposal_id LEFT JOIN users u ON u.id = p.owner_id
      WHERE ${sold} GROUP BY u.id, u.name ORDER BY revenue_cents DESC`,
    [q.from, q.to, q.ownerId ?? null],
  )).rows.map((r) => ({ id: r.id, name: r.name ?? 'Sem responsável', proposals: num(r.proposals), revenueCents: num(r.revenue_cents), quantity: num(r.quantity) }));

  // Quem mais vendeu cada produto (só o 1º)
  const topSeller = new Map<string, string>((await c.query(
    `SELECT DISTINCT ON (i.product_id) i.product_id AS id, u.name
       FROM proposal_items i JOIN proposals p ON p.id = i.proposal_id JOIN users u ON u.id = p.owner_id
      WHERE ${sold} GROUP BY i.product_id, u.id, u.name ORDER BY i.product_id, sum(i.total_cents) DESC, u.name`,
    [q.from, q.to, q.ownerId ?? null],
  )).rows.map((r) => [r.id, r.name]));

  const unsold = (await c.query(
    `SELECT pr.id, pr.sku, pr.name FROM products pr
      WHERE pr.active AND NOT (pr.id = ANY($1::uuid[])) ORDER BY pr.name LIMIT 200`,
    [rows.map((r) => r.id)],
  )).rows;

  const totalRevenue = rows.reduce((s, r) => s + num(r.revenue_cents), 0);
  const products = rows.map((r) => {
    const revenueCents = num(r.revenue_cents), quantity = num(r.quantity), netCents = num(r.net_cents);
    const prevRevenue = prev.get(r.id) ?? 0;
    const out: Record<string, unknown> = {
      id: r.id, sku: r.sku, name: r.name, active: r.active,
      quantity, revenueCents, proposals: num(r.proposals), customers: num(r.customers),
      avgUnitCents: quantity > 0 ? Math.round(netCents / quantity) : 0,
      avgDiscountPercent: num(r.avg_discount_bp) / 100,
      sharePercent: totalRevenue > 0 ? Math.round((revenueCents / totalRevenue) * 1000) / 10 : 0,
      prevRevenueCents: prevRevenue,
      growthPercent: prevRevenue > 0 ? Math.round(((revenueCents - prevRevenue) / prevRevenue) * 1000) / 10 : null,
      topSeller: topSeller.get(r.id) ?? null,
    };
    if (withCost) {
      const cost = r.cost_cents === null || r.cost_cents === undefined ? null : num(r.cost_cents);
      out.marginCents = cost === null ? null : netCents - Math.round(cost * quantity);
      out.marginPercent = cost === null || netCents <= 0 ? null : Math.round(((netCents - cost * quantity) / netCents) * 1000) / 10;
    }
    return out;
  });

  const prevTotal = [...prev.values()].reduce((s, v) => s + v, 0);
  const proposals = num((await c.query(
    `SELECT count(*) AS n FROM proposals p WHERE ${sold}`, [q.from, q.to, q.ownerId ?? null])).rows[0].n);
  const summary: Record<string, unknown> = {
    days, prevFrom, prevTo,
    revenueCents: totalRevenue,
    prevRevenueCents: prevTotal,
    growthPercent: prevTotal > 0 ? Math.round(((totalRevenue - prevTotal) / prevTotal) * 1000) / 10 : null,
    quantity: products.reduce((s, p) => s + (p.quantity as number), 0),
    productsSold: products.length,
    proposals,
    avgTicketCents: proposals > 0 ? Math.round(totalRevenue / proposals) : 0,
  };
  if (withCost) {
    const withMargin = products.filter((p) => p.marginCents !== null);
    summary.marginCents = withMargin.reduce((s, p) => s + (p.marginCents as number), 0);
    summary.productsWithoutCost = products.length - withMargin.length;
  }
  return { from: q.from, to: q.to, showsMargin: withCost, summary, products, bySeller, unsold };
}

export async function productMetricsRoutes(app: FastifyInstance, deps: Deps) {
  app.get('/indicadores/produtos', { preHandler: featureGuard(deps, 'indicadores.produtos') }, async (req) => {
    const a = authOf(req);
    const q = productSalesQuery.parse(req.query);
    return deps.db.withAuth(a, (c) => productSales(c, a, q));
  });
}
