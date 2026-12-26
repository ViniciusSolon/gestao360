/**
 * Lever Gestão › Financeiro › DRE (migration 065): demonstrativo de resultado mês a mês de um ano,
 * montado com o que a empresa já lança no Lever.
 *
 *   Receita bruta              receitas (títulos a receber: pedidos e lançamentos manuais)
 *   (−) Deduções               descontos dados nas receitas + despesas da linha "deduções" (ex.: DAS, ICMS)
 *   = Receita líquida
 *   (−) Custo das vendas       pelo estoque (vendido × custo do produto) ou pelas despesas da linha "custo"
 *   = Lucro bruto
 *   (−) Despesas operacionais
 *   = Resultado operacional
 *   (+) Receitas financeiras  (−) Despesas financeiras
 *   (+) Outras receitas       (−) Outras despesas
 *   = Resultado antes do IR e CSLL
 *   (−) IR e CSLL
 *   = Lucro líquido
 *
 * Regime de competência: a receita no mês da emissão (do lançamento ou da nota do pedido), a
 * despesa no mês da emissão; títulos cancelados ficam fora. Regime de caixa: o que foi recebido
 * e pago no mês (baixas). O custo pelo estoque é sempre no mês da venda (baixa da nota) e usa o
 * custo atual do produto. Cada categoria cai na linha que a empresa escolher (fin_options.dre_group).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { todaySP } from '../lib/carteira.js';
import { seedOptions } from './finance.js';
import { guard } from './common.js';

export const IN_GROUPS = ['revenue', 'financial_in', 'other_in', 'outside'] as const;
export const OUT_GROUPS = ['deduction', 'cogs', 'opex', 'financial_out', 'other_out', 'income_tax', 'outside'] as const;
type Group = (typeof IN_GROUPS)[number] | (typeof OUT_GROUPS)[number];

const GROUP_LABEL: Record<Group, string> = {
  revenue: 'Receita bruta',
  deduction: 'Deduções da receita',
  cogs: 'Custo das vendas',
  opex: 'Despesas operacionais',
  financial_in: 'Receitas financeiras',
  financial_out: 'Despesas financeiras',
  other_in: 'Outras receitas',
  other_out: 'Outras despesas',
  income_tax: 'IR e CSLL',
  outside: 'Fora do resultado',
};
/** Ordem do demonstrativo: linhas (sinal) e totais. */
const LAYOUT: ({ group: Exclude<Group, 'outside'>; sign: 1 | -1 } | { total: string; label: string })[] = [
  { group: 'revenue', sign: 1 },
  { group: 'deduction', sign: -1 },
  { total: 'net_revenue', label: 'Receita líquida' },
  { group: 'cogs', sign: -1 },
  { total: 'gross_profit', label: 'Lucro bruto' },
  { group: 'opex', sign: -1 },
  { total: 'operating', label: 'Resultado operacional' },
  { group: 'financial_in', sign: 1 },
  { group: 'financial_out', sign: -1 },
  { group: 'other_in', sign: 1 },
  { group: 'other_out', sign: -1 },
  { total: 'before_tax', label: 'Resultado antes do IR e CSLL' },
  { group: 'income_tax', sign: -1 },
  { total: 'net_income', label: 'Lucro líquido' },
];

const zeros = () => Array.from({ length: 12 }, () => 0);
const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);

interface Child { id: string; name: string; values: number[]; total: number }
interface Line { key: string; label: string; kind: 'group' | 'total'; values: number[]; total: number; children: Child[] }

const query = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  regime: z.enum(['accrual', 'cash']).default('accrual'),
  center: z.string().uuid().optional(),
});

const settingsBody = z.object({
  cogsSource: z.enum(['stock', 'expenses']).optional(),
  groups: z.array(z.object({ id: z.string().uuid(), group: z.string().nullable() })).max(500).optional(),
}).strict();

async function cogsSourceOf(c: Client): Promise<'stock' | 'expenses'> {
  return (await c.query('SELECT cogs_source FROM dre_settings')).rows[0]?.cogs_source ?? 'stock';
}

export async function dreRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/gestao/dre', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const q = query.parse(req.query);
    const year = q.year ?? Number(todaySP().slice(0, 4));
    const center = q.center ?? null;
    return db.withAuth(a, async (c) => {
      await seedOptions(c, a.tenantId);
      const cogsSource = await cogsSourceOf(c);
      const cats = (await c.query<{ id: string; kind: 'category_in' | 'category_out'; name: string; active: boolean; dre_group: Group | null }>(
        `SELECT id, kind, name, active, dre_group FROM fin_options WHERE kind IN ('category_in', 'category_out') ORDER BY kind, active DESC, lower(name)`,
      )).rows;
      const groupOf = (kind: 'in' | 'out', categoryId: string | null): Group => {
        const cat = categoryId ? cats.find((x) => x.id === categoryId) : undefined;
        return cat?.dre_group ?? (kind === 'in' ? 'revenue' : 'opex');
      };

      // receitas e despesas por categoria e mês; desconto das receitas à parte (só na competência)
      const rec = q.regime === 'accrual'
        ? `SELECT coalesce(t.category_id, pr.pay_category_id) AS category_id,
                  extract(month FROM coalesce(t.issue_date, o.nf_issued_on, (t.created_at AT TIME ZONE 'America/Sao_Paulo')::date))::int AS m,
                  sum(t.amount_cents + t.deductions_cents)::float8 AS gross, sum(t.deductions_cents)::float8 AS discount
             FROM receivables t
             LEFT JOIN orders o ON o.id = t.order_id LEFT JOIN proposals pr ON pr.id = o.proposal_id
            WHERE t.status <> 'canceled'
              AND extract(year FROM coalesce(t.issue_date, o.nf_issued_on, (t.created_at AT TIME ZONE 'America/Sao_Paulo')::date)) = $1
              AND ($2::uuid IS NULL OR coalesce(t.center_id, pr.pay_center_id) = $2)
            GROUP BY 1, 2`
        : `SELECT coalesce(t.category_id, pr.pay_category_id) AS category_id, extract(month FROM p.paid_on)::int AS m,
                  sum(p.amount_cents)::float8 AS gross, 0::float8 AS discount
             FROM receivable_payments p JOIN receivables t ON t.id = p.receivable_id
             LEFT JOIN orders o ON o.id = t.order_id LEFT JOIN proposals pr ON pr.id = o.proposal_id
            WHERE extract(year FROM p.paid_on) = $1 AND ($2::uuid IS NULL OR coalesce(t.center_id, pr.pay_center_id) = $2)
            GROUP BY 1, 2`;
      const pay = q.regime === 'accrual'
        ? `SELECT t.category_id, extract(month FROM t.issue_date)::int AS m, sum(t.amount_cents)::float8 AS amount
             FROM payables t
            WHERE t.status <> 'canceled' AND extract(year FROM t.issue_date) = $1 AND ($2::uuid IS NULL OR t.center_id = $2)
            GROUP BY 1, 2`
        : `SELECT t.category_id, extract(month FROM p.paid_on)::int AS m, sum(p.amount_cents)::float8 AS amount
             FROM payable_payments p JOIN payables t ON t.id = p.payable_id
            WHERE extract(year FROM p.paid_on) = $1 AND ($2::uuid IS NULL OR t.center_id = $2)
            GROUP BY 1, 2`;
      const recRows = (await c.query<{ category_id: string | null; m: number; gross: number; discount: number }>(rec, [year, center])).rows;
      const payRows = (await c.query<{ category_id: string | null; m: number; amount: number }>(pay, [year, center])).rows;
      // custo das vendas pelo estoque: baixas de venda (nota do pedido) × custo atual do produto
      const cogs = (await c.query<{ m: number; cost: number }>(
        `SELECT extract(month FROM mv.created_at AT TIME ZONE 'America/Sao_Paulo')::int AS m,
                coalesce(-sum(mv.quantity * pc.cost_cents), 0)::float8 AS cost
           FROM stock_movements mv
           LEFT JOIN product_costs pc ON pc.product_id = mv.product_id
           LEFT JOIN orders o ON o.id = mv.order_id LEFT JOIN proposals pr ON pr.id = o.proposal_id
          WHERE mv.kind = 'sale' AND extract(year FROM mv.created_at AT TIME ZONE 'America/Sao_Paulo') = $1
            AND ($2::uuid IS NULL OR pr.pay_center_id = $2)
          GROUP BY 1`, [year, center],
      )).rows;
      const withoutCost = (await c.query<{ n: number }>(
        `SELECT count(DISTINCT mv.product_id)::int AS n FROM stock_movements mv
           LEFT JOIN product_costs pc ON pc.product_id = mv.product_id
           LEFT JOIN orders o ON o.id = mv.order_id LEFT JOIN proposals pr ON pr.id = o.proposal_id
          WHERE mv.kind = 'sale' AND pc.cost_cents IS NULL AND extract(year FROM mv.created_at AT TIME ZONE 'America/Sao_Paulo') = $1
            AND ($2::uuid IS NULL OR pr.pay_center_id = $2)`, [year, center],
      )).rows[0].n;

      // monta as linhas: grupo → filhos (categoria ou linha especial) com 12 meses, valores com sinal
      const groups = new Map<Group, Map<string, Child>>();
      const add = (g: Group, id: string, name: string, m: number, v: number) => {
        if (!v) return;
        if (!groups.has(g)) groups.set(g, new Map());
        const kids = groups.get(g)!;
        if (!kids.has(id)) kids.set(id, { id, name, values: zeros(), total: 0 });
        kids.get(id)!.values[m - 1] += v;
      };
      const catName = (id: string | null, fallback: string) => (id ? cats.find((x) => x.id === id)?.name ?? fallback : fallback);
      for (const r of recRows) {
        const g = groupOf('in', r.category_id);
        add(g, r.category_id ?? 'in:none', catName(r.category_id, 'Vendas sem categoria'), r.m, r.gross);
        if (r.discount) add('deduction', 'discount', 'Descontos concedidos', r.m, r.discount);
      }
      // com o custo pelo estoque, as despesas da linha "custo" são compras para o estoque: fora do resultado
      for (const r of payRows) {
        let g = groupOf('out', r.category_id);
        if (g === 'cogs' && cogsSource === 'stock') g = 'outside';
        add(g === 'outside' ? 'outside' : g, (g === 'outside' ? 'out:' : '') + (r.category_id ?? 'out:none'), catName(r.category_id, 'Despesas sem categoria'), r.m, r.amount);
      }
      if (cogsSource === 'stock') for (const r of cogs) add('cogs', 'stock', 'Custo dos produtos vendidos (estoque)', r.m, r.cost);

      const lines: Line[] = [];
      const acc = zeros();
      for (const item of LAYOUT) {
        if ('total' in item) {
          lines.push({ key: item.total, label: item.label, kind: 'total', values: [...acc], total: sum(acc), children: [] });
          continue;
        }
        const kids = [...(groups.get(item.group)?.values() ?? [])].map((k) => {
          const values = k.values.map((v) => Math.round(v) * item.sign);
          return { ...k, values, total: sum(values) };
        }).sort((x, y) => Math.abs(y.total) - Math.abs(x.total));
        const values = zeros().map((_, i) => sum(kids.map((k) => k.values[i])));
        values.forEach((v, i) => { acc[i] += v; });
        lines.push({ key: item.group, label: GROUP_LABEL[item.group], kind: 'group', values, total: sum(values), children: kids });
      }
      // fora do resultado: entradas (+) e saídas (−), só para conferência
      const outside = [...(groups.get('outside')?.values() ?? [])].map((k) => {
        const values = k.values.map((v) => Math.round(v) * (k.id.startsWith('out:') ? -1 : 1));
        return { ...k, id: k.id.replace(/^out:/, ''), values, total: sum(values) };
      });

      return {
        year, regime: q.regime, center, cogsSource,
        canManage: atLeast(a.role, 'manager'),
        lines, outside, productsWithoutCost: cogsSource === 'stock' ? withoutCost : 0,
        categories: cats.map((x) => ({
          id: x.id, kind: x.kind, name: x.name, active: x.active, group: x.dre_group,
          effective: x.dre_group ?? (x.kind === 'category_in' ? 'revenue' : 'opex'),
        })),
        groups: { in: IN_GROUPS, out: OUT_GROUPS, labels: GROUP_LABEL },
      };
    });
  });

  app.put('/gestao/dre/settings', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const b = settingsBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      if (b.cogsSource) {
        await c.query(
          `INSERT INTO dre_settings (tenant_id, cogs_source, updated_by) VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id) DO UPDATE SET cogs_source = EXCLUDED.cogs_source, updated_by = EXCLUDED.updated_by, updated_at = now()`,
          [a.tenantId, b.cogsSource, a.userId],
        );
      }
      for (const g of b.groups ?? []) {
        const cat = (await c.query<{ kind: string }>(`SELECT kind FROM fin_options WHERE id = $1 AND kind IN ('category_in', 'category_out')`, [g.id])).rows[0];
        if (!cat) throw unprocessable('Categoria não encontrada', 'category_not_found');
        const allowed: readonly string[] = cat.kind === 'category_in' ? IN_GROUPS : OUT_GROUPS;
        if (g.group !== null && !allowed.includes(g.group)) throw unprocessable('Linha da DRE não serve para esse tipo de categoria', 'dre_group_invalid');
        await c.query('UPDATE fin_options SET dre_group = $2 WHERE id = $1', [g.id, g.group]);
      }
      await audit(c, {
        tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'dre.settings_changed',
        metadata: { cogsSource: b.cogsSource ?? null, groups: (b.groups ?? []).length },
      });
      return { ok: true, cogsSource: await cogsSourceOf(c) };
    });
  });
}
