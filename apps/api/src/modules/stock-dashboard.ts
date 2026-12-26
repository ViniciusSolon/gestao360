/**
 * Painel do estoque (Lever Gestão › Produtos › Painel do estoque): métricas a partir do livro de
 * movimentos (stock_movements) e dos indicadores (stock-levels.ts).
 *
 * Valores em R$ nas duas bases: custo (product_costs, gerente para cima) e preço de venda atual.
 * Saída = venda (nota) + saída manual; entrada = entrada manual; ajustes contam para o lado do
 * sinal; transferência entre locais não muda o total e fica de fora.
 *
 *   giro      = valor das saídas no período ÷ valor em estoque hoje (aproximado)
 *   cobertura = disponível ÷ saída média por dia no período
 *   curva ABC = produtos com saída no período, pelo valor (preço de venda × quantidade):
 *               A até 80% do valor acumulado, B até 95%, C o resto
 *   parado    = com estoque e sem nenhuma saída no período
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { authOf } from '../auth/guards.js';
import { guard } from './common.js';
import { committedSql, requireStock } from './stock-levels.js';

const PERIODS = [30, 90, 180, 365] as const;
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const cents = (v: number) => Math.round(v);
/** Cobertura acima disto é "sobra"; abaixo de RUPTURE_DAYS, risco de ruptura. */
const RUPTURE_DAYS = 15;
const TOP = 8;

interface P {
  id: string; code: number; sku: string; name: string; unit: string; category: string | null; production_type: string;
  price: number; cost: number | null; em: number | null; ea: number; sc: number; out_qty: number; in_qty: number;
}

export async function stockDashboardRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/gestao/stock/dashboard', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { days } = z.object({ days: z.coerce.number().refine((d) => (PERIODS as readonly number[]).includes(d), 'Período inválido').default(90) }).parse(req.query);
    return db.withAuth(a, async (c) => {
      await requireStock(c, 'view', 'Sem permissão para ver os saldos de estoque');
      const since = `(date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') - make_interval(days => $1::int - 1)) AT TIME ZONE 'America/Sao_Paulo'`;
      const products = (await c.query(
        `SELECT p.id, p.code, p.sku, p.name, p.unit, cat.name AS category, p.production_type, p.price_cents::float8 AS price,
                pc.cost_cents::float8 AS cost, p.min_stock::float8 AS em,
                coalesce(m.ea, 0)::float8 AS ea, coalesce(cm.qty, 0)::float8 AS sc,
                coalesce(m.out_qty, 0)::float8 AS out_qty, coalesce(m.in_qty, 0)::float8 AS in_qty
           FROM products p
           LEFT JOIN product_categories cat ON cat.id = p.category_id
           LEFT JOIN product_costs pc ON pc.product_id = p.id
           LEFT JOIN (${committedSql}) cm ON cm.product_id = p.id
           LEFT JOIN (
             SELECT product_id, sum(quantity) AS ea,
                    -sum(quantity) FILTER (WHERE created_at >= ${since} AND (kind IN ('sale', 'out') OR (kind = 'adjust' AND quantity < 0))) AS out_qty,
                    sum(quantity) FILTER (WHERE created_at >= ${since} AND (kind = 'in' OR (kind = 'adjust' AND quantity > 0))) AS in_qty
               FROM stock_movements GROUP BY product_id
           ) m ON m.product_id = p.id
          WHERE p.active AND p.inventoriable AND p.product_type <> 'service'`, [days],
      )).rows as P[];

      // Entradas e saídas por período (dia até 30 dias, semana até 180, mês em 365), em quantidade e nas duas bases de valor
      const unit = days <= 30 ? 'day' : days <= 180 ? 'week' : 'month';
      const series = (await c.query(
        `WITH b AS (
           SELECT generate_series(date_trunc($2, (${since}) AT TIME ZONE 'America/Sao_Paulo'),
                                  date_trunc($2, now() AT TIME ZONE 'America/Sao_Paulo'), ('1 ' || $2)::interval) AS start
         ), mv AS (
           SELECT date_trunc($2, m.created_at AT TIME ZONE 'America/Sao_Paulo') AS start, m.kind, m.quantity, p.price_cents, pc.cost_cents
             FROM stock_movements m JOIN products p ON p.id = m.product_id LEFT JOIN product_costs pc ON pc.product_id = m.product_id
            WHERE m.created_at >= ${since} AND m.kind <> 'transfer'
         )
         SELECT to_char(b.start, 'YYYY-MM-DD') AS start,
                coalesce(sum(mv.quantity * mv.cost_cents) FILTER (WHERE mv.quantity > 0), 0)::float8 AS in_cost,
                coalesce(-sum(mv.quantity * mv.cost_cents) FILTER (WHERE mv.quantity < 0), 0)::float8 AS out_cost,
                coalesce(sum(mv.quantity * mv.price_cents) FILTER (WHERE mv.quantity > 0), 0)::float8 AS in_price,
                coalesce(-sum(mv.quantity * mv.price_cents) FILTER (WHERE mv.quantity < 0), 0)::float8 AS out_price,
                coalesce(-sum(mv.quantity * mv.price_cents) FILTER (WHERE mv.kind = 'sale'), 0)::float8 AS sale_price,
                coalesce(-sum(mv.quantity * mv.cost_cents) FILTER (WHERE mv.kind = 'sale'), 0)::float8 AS sale_cost,
                count(mv.kind)::int AS moves
           FROM b LEFT JOIN mv ON mv.start = b.start
          GROUP BY b.start ORDER BY b.start`, [days, unit],
      )).rows.map((r) => ({
        start: r.start as string, moves: r.moves as number,
        cost: { in: cents(r.in_cost), out: cents(r.out_cost), sale: cents(r.sale_cost) },
        price: { in: cents(r.in_price), out: cents(r.out_price), sale: cents(r.sale_price) },
      }));

      const perDay = (x: P) => x.out_qty / days;
      const rows = products.map((x) => {
        const ed = round3(x.ea - x.sc);
        const below = x.em !== null && x.em > 0 && ed < x.em;
        const need = x.em === null ? 0 : Math.max(0, round3(x.em - ed));
        const coverage = perDay(x) > 0 ? Math.max(0, ed) / perDay(x) : null;
        return { ...x, ed, below, need, coverage };
      });
      const stockOf = (x: P, base: 'cost' | 'price') => Math.max(0, x.ea) * (base === 'cost' ? (x.cost ?? 0) : x.price);
      const sum = (arr: number[]) => arr.reduce((s, v) => s + v, 0);
      const value = (base: 'cost' | 'price') => ({
        stock: cents(sum(rows.map((x) => stockOf(x, base)))),
        committed: cents(sum(rows.map((x) => x.sc * (base === 'cost' ? (x.cost ?? 0) : x.price)))),
        out: cents(sum(rows.map((x) => x.out_qty * (base === 'cost' ? (x.cost ?? 0) : x.price)))),
        idle: cents(sum(rows.filter((x) => x.ea > 0 && x.out_qty <= 0).map((x) => stockOf(x, base)))),
        need: cents(sum(rows.map((x) => x.need * (base === 'cost' ? (x.cost ?? 0) : x.price)))),
      });
      const cost = value('cost');
      const price = value('price');

      // Curva ABC pelo valor de saída (preço de venda)
      const moving = rows.filter((x) => x.out_qty > 0).map((x) => ({ x, v: x.out_qty * x.price })).sort((p, q) => q.v - p.v);
      const total = sum(moving.map((m) => m.v));
      let acc = 0;
      const abc = { A: { items: 0, value: 0 }, B: { items: 0, value: 0 }, C: { items: 0, value: 0 } };
      const classOf = new Map<string, 'A' | 'B' | 'C'>();
      for (const m of moving) {
        const share = total ? acc / total : 0; // a classe pelo acumulado ANTES do item: o primeiro é sempre A
        const k = share < 0.8 ? 'A' : share < 0.95 ? 'B' : 'C';
        acc += m.v;
        abc[k].items++; abc[k].value += m.v;
        classOf.set(m.x.id, k);
      }

      // Por categoria (até 8 e "Outras"), nas duas bases
      const byCat = new Map<string, { cost: number; price: number; items: number }>();
      for (const x of rows) {
        if (x.ea <= 0) continue;
        const k = x.category ?? 'Sem categoria';
        const cur = byCat.get(k) ?? { cost: 0, price: 0, items: 0 };
        cur.cost += stockOf(x, 'cost'); cur.price += stockOf(x, 'price'); cur.items++;
        byCat.set(k, cur);
      }
      const cats = [...byCat].map(([name, v]) => ({ name, cost: cents(v.cost), price: cents(v.price), items: v.items }));

      const item = (x: (typeof rows)[number]) => ({
        id: x.id, code: Number(x.code), sku: x.sku, name: x.name, unit: x.unit, ea: round3(x.ea), sc: round3(x.sc), ed: x.ed, em: x.em,
        need: x.need, need_kind: x.production_type === 'third' ? 'nc' : 'np',
        coverage: x.coverage === null ? null : Math.round(x.coverage), out_qty: round3(x.out_qty),
        cost_cents: x.cost === null ? null : cents(x.cost), price_cents: cents(x.price), abc: classOf.get(x.id) ?? null,
        stock_cost: cents(stockOf(x, 'cost')), stock_price: cents(stockOf(x, 'price')), out_price: cents(x.out_qty * x.price),
      });
      const top = <T>(arr: T[]) => arr.slice(0, TOP);

      return {
        days, unit, ruptureDays: RUPTURE_DAYS,
        counts: {
          products: rows.length,
          withStock: rows.filter((x) => x.ea > 0).length,
          withoutStock: rows.filter((x) => x.ea <= 0).length,
          withoutCost: rows.filter((x) => x.cost === null).length,
          withMin: rows.filter((x) => x.em !== null && x.em > 0).length,
          below: rows.filter((x) => x.below).length,
          short: rows.filter((x) => x.ed < 0).length,
          committed: rows.filter((x) => x.sc > 0).length,
          np: rows.filter((x) => x.need > 0 && x.production_type !== 'third').length,
          nc: rows.filter((x) => x.need > 0 && x.production_type === 'third').length,
          idle: rows.filter((x) => x.ea > 0 && x.out_qty <= 0).length,
          rupture: rows.filter((x) => x.coverage !== null && x.coverage < RUPTURE_DAYS).length,
          moving: moving.length,
        },
        value: { cost, price },
        turnover: { cost: cost.stock ? Math.round((cost.out / cost.stock) * 100) / 100 : null, price: price.stock ? Math.round((price.out / price.stock) * 100) / 100 : null },
        abc,
        series,
        categories: cats,
        lists: {
          replenish: top(rows.filter((x) => x.need > 0).sort((p, q) => (q.need * q.price) - (p.need * p.price))).map(item),
          rupture: top(rows.filter((x) => x.coverage !== null && x.coverage < RUPTURE_DAYS).sort((p, q) => p.coverage! - q.coverage!)).map(item),
          idle: top(rows.filter((x) => x.ea > 0 && x.out_qty <= 0).sort((p, q) => stockOf(q, 'price') - stockOf(p, 'price'))).map(item),
          topOut: top(moving.map((m) => m.x)).map((x) => item(rows.find((r) => r.id === x.id)!)),
        },
      };
    });
  });
}
