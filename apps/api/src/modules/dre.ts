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
import { accountBalances, idList, PAY, Params, REC, titleWhere, type FinFilters } from '../lib/fin-filtros.js';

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

const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);

interface Child { id: string; name: string; values: number[]; total: number }
interface Line { key: string; label: string; kind: 'group' | 'total'; values: number[]; total: number; children: Child[] }

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), 'Data inválida');
export type Totalization = 'day' | 'month' | 'quarter' | 'year';
/** Data padrão: lançamento (competência), vencimento ou pagamento (caixa). */
type Basis = 'issue' | 'due' | 'paid';

const query = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  totalization: z.enum(['day', 'month', 'quarter', 'year']).default('month'),
  basis: z.enum(['issue', 'due', 'paid']).optional(),
  // compatível com a primeira versão: competência = lançamento, caixa = pagamento
  regime: z.enum(['accrual', 'cash']).default('accrual'),
  center: z.string().uuid().optional(),
  accounts: idList, categories: idList, centers: idList, sellers: idList, methods: idList,
}).refine((q) => !q.from === !q.to, { message: 'Informe o período completo', path: ['to'] })
  .refine((q) => !q.from || q.from <= q.to!, { message: 'O fim do período vem antes do início', path: ['to'] });

const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
export interface Column { key: string; label: string; from: string; to: string }

/** Colunas do período (no máximo 62); null se passar disso. */
export function buildColumns(from: string, to: string, tot: Totalization): Column[] | null {
  const cols: Column[] = [];
  const iso = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
  let [y, m, d] = from.split('-').map(Number);
  m -= 1;
  while (cols.length <= 62) {
    let start: string; let end: string; let key: string; let label: string;
    if (tot === 'day') {
      start = end = iso(y, m, d); key = start; label = `${start.slice(8)}/${start.slice(5, 7)}`;
      d += 1;
    } else if (tot === 'month') {
      start = iso(y, m, 1); end = iso(y, m + 1, 0); key = start.slice(0, 7); label = `${MONTHS[m]}/${String(y).slice(2)}`;
      m += 1;
    } else if (tot === 'quarter') {
      const q = Math.floor(m / 3);
      start = iso(y, q * 3, 1); end = iso(y, q * 3 + 3, 0); key = `${y}-T${q + 1}`; label = `${q + 1}º tri/${String(y).slice(2)}`;
      m = q * 3 + 3;
    } else {
      start = iso(y, 0, 1); end = iso(y, 11, 31); key = String(y); label = String(y);
      y += 1; m = 0;
    }
    if (m > 11) { y += Math.floor(m / 12); m %= 12; }
    if (start > to) break;
    cols.push({ key, label, from: start < from ? from : start, to: end > to ? to : end });
    if (tot === 'day') { const n = new Date(Date.UTC(y, m, d)); y = n.getUTCFullYear(); m = n.getUTCMonth(); d = n.getUTCDate(); }
  }
  return cols.length > 62 ? null : cols;
}
const colIndexer = (cols: Column[]) => (date: string) => cols.findIndex((c) => c.from <= date && date <= c.to);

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
    const year = q.year ?? Number((q.from ?? todaySP()).slice(0, 4));
    const from = q.from ?? `${year}-01-01`;
    const to = q.to ?? `${year}-12-31`;
    const basis: Basis = q.basis ?? (q.regime === 'cash' ? 'paid' : 'issue');
    const columns = buildColumns(from, to, q.totalization);
    if (!columns) throw unprocessable('Período longo demais para essa totalização (até 62 colunas)', 'period_too_long');
    const f: FinFilters = {
      accounts: q.accounts, categories: q.categories, sellers: q.sellers, methods: q.methods,
      centers: q.centers ?? (q.center ? [q.center] : undefined),
    };
    const N = columns.length;
    const zeros = () => Array.from({ length: N }, () => 0);
    const colOf = colIndexer(columns);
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

      // receitas e despesas por categoria e dia; desconto das receitas à parte (só por título, não na baixa)
      const p = new Params();
      const fromP = p.add(from); const toP = p.add(to);
      const recDate = basis === 'due' ? 't.due_date'
        : `coalesce(t.issue_date, o.nf_issued_on, (t.created_at AT TIME ZONE 'America/Sao_Paulo')::date)`;
      const rec = basis === 'paid'
        ? `SELECT ${REC.category} AS category_id, pp.paid_on::text AS d, sum(pp.amount_cents)::float8 AS gross, 0::float8 AS discount
             FROM receivable_payments pp JOIN ${REC.from} ON t.id = pp.receivable_id
            WHERE pp.paid_on BETWEEN ${fromP} AND ${toP} AND ${titleWhere(p, REC, f, `coalesce(pp.account_id, ${REC.account})`)}
            GROUP BY 1, 2`
        : `SELECT ${REC.category} AS category_id, ${recDate}::text AS d,
                  sum(t.amount_cents + t.deductions_cents)::float8 AS gross, sum(t.deductions_cents)::float8 AS discount
             FROM ${REC.from}
            WHERE t.status <> 'canceled' AND ${recDate} BETWEEN ${fromP} AND ${toP} AND ${titleWhere(p, REC, f)}
            GROUP BY 1, 2`;
      const recRows = (await c.query<{ category_id: string | null; d: string; gross: number; discount: number }>(rec, p.values)).rows;

      const p2 = new Params();
      const fromP2 = p2.add(from); const toP2 = p2.add(to);
      const payDate = basis === 'due' ? 't.due_date' : 't.issue_date';
      const pay = basis === 'paid'
        ? `SELECT ${PAY.category} AS category_id, pp.paid_on::text AS d, sum(pp.amount_cents)::float8 AS amount
             FROM payable_payments pp JOIN ${PAY.from} ON t.id = pp.payable_id
            WHERE pp.paid_on BETWEEN ${fromP2} AND ${toP2} AND ${titleWhere(p2, PAY, f, `coalesce(pp.account_id, ${PAY.account})`)}
            GROUP BY 1, 2`
        : `SELECT ${PAY.category} AS category_id, ${payDate}::text AS d, sum(t.amount_cents)::float8 AS amount
             FROM ${PAY.from}
            WHERE t.status <> 'canceled' AND ${payDate} BETWEEN ${fromP2} AND ${toP2} AND ${titleWhere(p2, PAY, f)}
            GROUP BY 1, 2`;
      const payRows = (await c.query<{ category_id: string | null; d: string; amount: number }>(pay, p2.values)).rows;

      // lançamentos avulsos de caixa (tarifa, sangria…): na data do lançamento, em qualquer data padrão
      const cash = f.sellers?.length || f.methods?.length ? [] : await (async () => {
        const p3 = new Params();
        return (await c.query<{ direction: 'in' | 'out'; category_id: string | null; d: string; amount: number }>(
          `SELECT e.direction, e.category_id, e.entry_date::text AS d, sum(e.amount_cents)::float8 AS amount
             FROM cash_entries e
            WHERE e.status = 'done' AND e.entry_date BETWEEN ${p3.add(from)} AND ${p3.add(to)}
              AND ${p3.inList('e.account_id', f.accounts)} AND ${p3.inList('e.category_id', f.categories)} AND ${p3.inList('e.center_id', f.centers)}
            GROUP BY 1, 2, 3`, p3.values,
        )).rows;
      })();

      // custo das vendas pelo estoque: baixas de venda (nota do pedido) × custo atual do produto,
      // no dia da venda; os filtros valem pela cobrança do pedido
      const p4 = new Params();
      const mvDate = `(mv.created_at AT TIME ZONE 'America/Sao_Paulo')::date`;
      const cogsWhere = `mv.kind = 'sale' AND ${mvDate} BETWEEN ${p4.add(from)} AND ${p4.add(to)}
            AND ${p4.inList('pr.pay_account_id', f.accounts)} AND ${p4.inList('pr.pay_category_id', f.categories)}
            AND ${p4.inList('pr.pay_center_id', f.centers)} AND ${p4.inList('pr.owner_id', f.sellers)} AND ${p4.inList('pr.pay_method_id', f.methods)}`;
      const cogs = (await c.query<{ d: string; cost: number }>(
        `SELECT ${mvDate}::text AS d, coalesce(-sum(mv.quantity * pc.cost_cents), 0)::float8 AS cost
           FROM stock_movements mv
           LEFT JOIN product_costs pc ON pc.product_id = mv.product_id
           LEFT JOIN orders o ON o.id = mv.order_id LEFT JOIN proposals pr ON pr.id = o.proposal_id
          WHERE ${cogsWhere}
          GROUP BY 1`, p4.values,
      )).rows;
      const withoutCost = (await c.query<{ n: number }>(
        `SELECT count(DISTINCT mv.product_id)::int AS n FROM stock_movements mv
           LEFT JOIN product_costs pc ON pc.product_id = mv.product_id
           LEFT JOIN orders o ON o.id = mv.order_id LEFT JOIN proposals pr ON pr.id = o.proposal_id
          WHERE pc.cost_cents IS NULL AND ${cogsWhere}`, p4.values,
      )).rows[0].n;

      // monta as linhas: grupo → filhos (categoria ou linha especial) por coluna, valores com sinal
      const groups = new Map<Group, Map<string, Child>>();
      const add = (g: Group, id: string, name: string, d: string, v: number) => {
        const i = colOf(d);
        if (!v || i < 0) return;
        if (!groups.has(g)) groups.set(g, new Map());
        const kids = groups.get(g)!;
        if (!kids.has(id)) kids.set(id, { id, name, values: zeros(), total: 0 });
        kids.get(id)!.values[i] += v;
      };
      const catName = (id: string | null, fallback: string) => (id ? cats.find((x) => x.id === id)?.name ?? fallback : fallback);
      const addIn = (cat: string | null, d: string, gross: number, fallback: string) =>
        add(groupOf('in', cat), cat ?? 'in:none', catName(cat, fallback), d, gross);
      // com o custo pelo estoque, as despesas da linha "custo" são compras para o estoque: fora do resultado
      const addOut = (cat: string | null, d: string, amount: number, fallback: string) => {
        let g = groupOf('out', cat);
        if (g === 'cogs' && cogsSource === 'stock') g = 'outside';
        add(g, (g === 'outside' ? 'out:' : '') + (cat ?? 'out:none'), catName(cat, fallback), d, amount);
      };
      for (const r of recRows) {
        addIn(r.category_id, r.d, r.gross, 'Vendas sem categoria');
        if (r.discount) add('deduction', 'discount', 'Descontos concedidos', r.d, r.discount);
      }
      for (const r of payRows) addOut(r.category_id, r.d, r.amount, 'Despesas sem categoria');
      // avulso sem categoria (sangria, suprimento) não é receita nem despesa: fica fora do resultado
      for (const r of cash) {
        if (r.direction === 'in') {
          if (r.category_id) addIn(r.category_id, r.d, r.amount, '');
          else add('outside', 'cash:in', 'Entradas avulsas sem categoria', r.d, r.amount);
        } else if (r.category_id) addOut(r.category_id, r.d, r.amount, '');
        else add('outside', 'out:cash:out', 'Saídas avulsas sem categoria', r.d, r.amount);
      }
      if (cogsSource === 'stock') for (const r of cogs) add('cogs', 'stock', 'Custo dos produtos vendidos (estoque)', r.d, r.cost);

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

      // opções dos filtros (contas com o saldo de hoje, como no extrato)
      const opts = (await c.query<{ id: string; kind: string; name: string; active: boolean }>(
        `SELECT id, kind, name, active FROM fin_options WHERE kind IN ('center', 'method') ORDER BY active DESC, lower(name)`,
      )).rows;
      const sellers = (await c.query<{ id: string; name: string; active: boolean }>(
        'SELECT id, name, active FROM users ORDER BY active DESC, lower(name)',
      )).rows;

      return {
        year, from, to, totalization: q.totalization, basis,
        regime: basis === 'paid' ? 'cash' : 'accrual',
        center: f.centers?.length === 1 ? f.centers[0] : null,
        filters: f, columns, cogsSource,
        canManage: atLeast(a.role, 'manager'),
        lines, outside, productsWithoutCost: cogsSource === 'stock' ? withoutCost : 0,
        categories: cats.map((x) => ({
          id: x.id, kind: x.kind, name: x.name, active: x.active, group: x.dre_group,
          effective: x.dre_group ?? (x.kind === 'category_in' ? 'revenue' : 'opex'),
        })),
        options: {
          accounts: await accountBalances(c, todaySP()),
          centers: opts.filter((o) => o.kind === 'center').map(({ kind: _k, ...o }) => o),
          methods: opts.filter((o) => o.kind === 'method').map(({ kind: _k, ...o }) => o),
          sellers,
        },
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
