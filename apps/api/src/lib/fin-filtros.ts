/**
 * Filtros e movimentos de dinheiro compartilhados pela DRE e pelo Fluxo de caixa (migration 067).
 *
 * Títulos de pedido antigos não copiaram conta/forma/centro/categoria/vendedor da cobrança do
 * pedido: valem os da proposta (pay_*) e o dono da proposta.
 */
import { z } from 'zod';
import type { Client } from '../db/db.js';

/** Lista de ids na query (?accounts=a,b ou ?accounts=a&accounts=b). "none" = sem o campo (ex.: título sem conta). */
export const idList = z.preprocess(
  (v) => {
    if (v === undefined || v === '') return undefined;
    return (Array.isArray(v) ? v : [v]).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);
  },
  z.array(z.union([z.string().uuid(), z.literal('none')])).max(200).optional(),
);

export interface FinFilters {
  accounts?: string[];
  categories?: string[];
  centers?: string[];
  sellers?: string[];
  methods?: string[];
}

/** Montador de parâmetros posicionais ($1, $2…). */
export class Params {
  values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
  /** expr pertence à lista (com "none" = expr nulo); lista vazia = sem filtro. */
  inList(expr: string, list: string[] | undefined): string {
    if (!list?.length) return 'true';
    const ids = list.filter((x) => x !== 'none');
    const parts: string[] = [];
    if (ids.length) parts.push(`${expr} = ANY(${this.add(ids)}::uuid[])`);
    if (list.includes('none')) parts.push(`${expr} IS NULL`);
    return `(${parts.join(' OR ')})`;
  }
}

/** Campos efetivos dos títulos (com o que veio da proposta para os de pedido). */
export const REC = {
  from: `receivables t LEFT JOIN orders o ON o.id = t.order_id LEFT JOIN proposals pr ON pr.id = o.proposal_id`,
  account: 'coalesce(t.account_id, pr.pay_account_id)',
  category: 'coalesce(t.category_id, pr.pay_category_id)',
  center: 'coalesce(t.center_id, pr.pay_center_id)',
  seller: 'coalesce(t.seller_id, pr.owner_id)',
  method: 'coalesce(t.method_id, pr.pay_method_id)',
  description: `coalesce(t.description, 'Pedido nº ' || pr.number)`,
};
export const PAY = {
  from: 'payables t',
  account: 't.account_id', category: 't.category_id', center: 't.center_id', seller: 't.seller_id', method: 't.method_id',
  description: 't.description',
};

/** Filtros de título (todos os campos). */
export function titleWhere(p: Params, K: typeof REC | typeof PAY, f: FinFilters, account = K.account): string {
  return [
    p.inList(account, f.accounts), p.inList(K.category, f.categories), p.inList(K.center, f.centers),
    p.inList(K.seller, f.sellers), p.inList(K.method, f.methods),
  ].join(' AND ');
}

/**
 * Dinheiro que entrou ou saiu de verdade, um por linha: baixas de receitas e despesas (na conta da
 * baixa; sem ela, a do título), lançamentos avulsos e as duas pernas das transferências.
 * Colunas: d (date), dir ('in'|'out'), v (centavos, positivo), acc, cat, cen, src, ref, description, party,
 * mkind/mid (o movimento em si, como a conciliação bancária o aponta).
 * Transferência não tem categoria nem centro (não é receita nem despesa): com filtro de categoria
 * ou centro, fica fora.
 */
export function movementsSql(p: Params, f: FinFilters, range: { from?: string; to?: string } = {}, opts: { allTransfers?: boolean } = {}): string {
  const dr = (col: string) => [
    range.from ? `${col} >= ${p.add(range.from)}::date` : 'true',
    range.to ? `${col} <= ${p.add(range.to)}::date` : 'true',
  ].join(' AND ');
  const recAcc = `coalesce(pp.account_id, ${REC.account})`;
  const payAcc = `coalesce(pp.account_id, ${PAY.account})`;
  const noTitleFilter = !!(f.sellers?.length || f.methods?.length);
  const parts = [
    `SELECT pp.paid_on AS d, 'in'::text AS dir, pp.amount_cents::bigint AS v, ${recAcc} AS acc, ${REC.category} AS cat, ${REC.center} AS cen,
            'receivable'::text AS src, t.id AS ref, ${REC.description} AS description, cu.name AS party,
            'receivable_payment'::text AS mkind, pp.id AS mid
       FROM receivable_payments pp JOIN ${REC.from} ON t.id = pp.receivable_id LEFT JOIN customers cu ON cu.id = t.customer_id
      WHERE ${dr('pp.paid_on')} AND ${titleWhere(p, REC, f, recAcc)}`,
    `SELECT pp.paid_on, 'out', pp.amount_cents::bigint, ${payAcc}, ${PAY.category}, ${PAY.center},
            'payable', t.id, ${PAY.description}, su.name, 'payable_payment', pp.id
       FROM payable_payments pp JOIN ${PAY.from} ON t.id = pp.payable_id LEFT JOIN suppliers su ON su.id = t.supplier_id
      WHERE ${dr('pp.paid_on')} AND ${titleWhere(p, PAY, f, payAcc)}`,
  ];
  // avulsos e transferências não têm vendedor nem forma: com esses filtros, ficam fora
  if (!noTitleFilter) {
    parts.push(
      `SELECT e.entry_date, e.direction, e.amount_cents::bigint, e.account_id, e.category_id, e.center_id,
              'cash'::text, e.id, e.description, NULL::text, 'cash_entry', e.id
         FROM cash_entries e
        WHERE e.status = 'done' AND ${dr('e.entry_date')} AND ${p.inList('e.account_id', f.accounts)}
          AND ${p.inList('e.category_id', f.categories)} AND ${p.inList('e.center_id', f.centers)}`,
    );
    // Sem filtro de conta, a transferência não muda o total: fica fora das entradas e saídas
    // (o saldo por conta pede as duas pernas: allTransfers).
    if (!f.categories?.length && !f.centers?.length && (opts.allTransfers || f.accounts?.length)) {
      // uma perna por conta; com filtro de conta, transferência entre duas contas do filtro se anula e fica fora
      const both = f.accounts?.length ? `AND NOT (${p.inList('x.from_account_id', f.accounts)} AND ${p.inList('x.to_account_id', f.accounts)})` : '';
      parts.push(
        `SELECT x.transfer_date, 'out', x.amount_cents::bigint, x.from_account_id, NULL::uuid, NULL::uuid,
                'transfer', x.id, 'Transferência para ' || ta.name, NULL, 'transfer', x.id
           FROM fin_transfers x JOIN fin_options ta ON ta.id = x.to_account_id
          WHERE x.status = 'done' AND ${dr('x.transfer_date')} AND ${p.inList('x.from_account_id', f.accounts)} ${both}`,
        `SELECT x.transfer_date, 'in', x.amount_cents::bigint, x.to_account_id, NULL::uuid, NULL::uuid,
                'transfer', x.id, 'Transferência de ' || fa.name, NULL, 'transfer', x.id
           FROM fin_transfers x JOIN fin_options fa ON fa.id = x.from_account_id
          WHERE x.status = 'done' AND ${dr('x.transfer_date')} AND ${p.inList('x.to_account_id', f.accounts)} ${both}`,
      );
    }
  }
  return parts.join('\nUNION ALL\n');
}

export interface AccountBalance {
  id: string | null; name: string; active: boolean;
  openingCents: number | null; openingDate: string | null; balanceCents: number;
}

/**
 * Saldo de cada conta no fim do dia `asOf`.
 * O saldo inicial é o saldo no começo do dia informado; movimentos antes dele descontam (o saldo
 * daquele dia já os inclui): saldo(D) = inicial − Σ mov(antes da data inicial) + Σ mov(até D).
 * Movimento sem conta aparece numa linha "Sem conta" (só quando houver).
 */
export async function accountBalances(c: Client, asOf: string): Promise<AccountBalance[]> {
  const p = new Params();
  const asOfP = p.add(asOf);
  const rows = (await c.query<{ id: string | null; name: string | null; active: boolean | null; opening_cents: string | null; opening_date: string | null; bal: string }>(
    `WITH mv AS (${movementsSql(p, {}, {}, { allTransfers: true })}),
          per AS (
            SELECT m.acc,
                   sum(CASE WHEN m.d <= ${asOfP}::date THEN (CASE m.dir WHEN 'in' THEN m.v ELSE -m.v END) ELSE 0 END)
                 - sum(CASE WHEN m.d < ac.opening_date THEN (CASE m.dir WHEN 'in' THEN m.v ELSE -m.v END) ELSE 0 END) AS net
              FROM mv m LEFT JOIN fin_options ac ON ac.id = m.acc
             GROUP BY m.acc)
     SELECT o.id, o.name, o.active, o.opening_cents::text, o.opening_date::text,
            (coalesce(o.opening_cents, 0) + coalesce(per.net, 0))::text AS bal
       FROM fin_options o LEFT JOIN per ON per.acc = o.id
      WHERE o.kind = 'account'
     UNION ALL
     SELECT NULL, NULL, NULL, NULL, NULL, net::text FROM per WHERE acc IS NULL AND net <> 0
      ORDER BY 3 DESC NULLS LAST, 2`,
    p.values,
  )).rows;
  return rows
    .map((r) => ({
      id: r.id, name: r.name ?? 'Sem conta', active: r.active ?? true,
      openingCents: r.opening_cents === null ? null : Number(r.opening_cents), openingDate: r.opening_date,
      balanceCents: Number(r.bal),
    }))
    // conta desativada sem saldo não precisa aparecer
    .filter((r) => r.active || r.balanceCents !== 0);
}
