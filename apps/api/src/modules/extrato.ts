/**
 * Lever Gestão › Financeiro › Extrato: o movimento das contas linha a linha, com o saldo correndo.
 *
 *  - Pago: o que entrou ou saiu de verdade no período (baixas na data da baixa, lançamentos
 *    avulsos e as pernas das transferências).
 *  - Em aberto / Vencido: títulos ainda não baixados que vencem no período, pelo saldo em aberto.
 *    Entram no saldo corrido como previsão (o saldo depois deles é projetado).
 *  - Saldo inicial: saldo das contas do filtro no fim do dia anterior ao período (só o realizado).
 *    Com filtro de categoria ou centro não há saldo de conta: começa em zero.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { authOf } from '../auth/guards.js';
import { unprocessable } from '../lib/errors.js';
import { addDays, todaySP } from '../lib/carteira.js';
import { canSetCredit } from './credit.js';
import { guard } from './common.js';
import { seedOptions } from './finance.js';
import { startBalance } from './fluxo-caixa.js';
import { loadParams } from './parametros.js';
import { accountBalances, idList, movementsSql, PAY, Params, REC, type FinFilters } from '../lib/fin-filtros.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD')
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), 'Data inválida');
const STATUSES = ['open', 'overdue', 'paid', 'reconciled'] as const;
type Status = (typeof STATUSES)[number];
const statusList = z.preprocess(
  (v) => (v === undefined || v === '' ? undefined : (Array.isArray(v) ? v : [v]).flatMap((x) => String(x).split(',')).filter(Boolean)),
  z.array(z.enum(STATUSES)).max(4).optional(),
);
const query = z.object({
  from: isoDate.optional(), to: isoDate.optional(),
  accounts: idList, centers: idList, categories: idList,
  status: statusList,
  q: z.string().trim().max(100).optional(),
}).refine((x) => !x.from === !x.to, { message: 'Informe o período completo', path: ['to'] })
  .refine((x) => !x.from || x.from <= x.to!, { message: 'O fim do período vem antes do início', path: ['to'] });

const MAX_ROWS = 3000;
const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const lastDay = (ym: string) => { const [y, m] = ym.split('-').map(Number); return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`; };
const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export interface ExtratoRow {
  key: string; date: string; status: Exclude<Status, 'reconciled'>; dir: 'in' | 'out';
  /** pago e casado com uma linha do extrato do banco (Conciliação) */
  reconciled: boolean;
  src: 'receivable' | 'payable' | 'cash' | 'transfer'; ref: string;
  /** título (receita/despesa) que dá para abrir/baixar */
  kind: 'receitas' | 'despesas' | null;
  document: string | null; installment: string | null; dueDate: string | null;
  description: string; party: string | null;
  center: string | null; category: string | null; account: string | null;
  /** valor antes de acréscimo/desconto (títulos em aberto); nas baixas, o valor baixado */
  subtotal: number; adjust: number | null; value: number; paidBefore: number;
  balance: number;
}

export async function extratoRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/gestao/extrato', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const qy = query.parse(req.query);
    const today = todaySP();
    if (qy.from && dayDiff(qy.from, qy.to!) > 731) throw unprocessable('Período de até 2 anos', 'period_too_long');
    const status = new Set<Status>(qy.status?.length ? qy.status : STATUSES);
    const f: FinFilters = { accounts: qy.accounts, centers: qy.centers, categories: qy.categories };
    const filtered = !!(f.categories?.length || f.centers?.length);

    return db.withAuth(a, async (c) => {
      // sem período: o padrão da empresa (Configurações › Parâmetros; mês atual)
      const period = qy.from ? null : (await loadParams(c)).extrato.period;
      const from = qy.from ?? (period === 'last30' ? addDays(today, -29) : period === 'next30' ? today : `${today.slice(0, 7)}-01`);
      const to = qy.to ?? (period === 'last30' ? today : period === 'next30' ? addDays(today, 29) : lastDay(today.slice(0, 7)));
      await seedOptions(c, a.tenantId);
      const opts = new Map((await c.query<{ id: string; name: string; kind: string; active: boolean }>(
        `SELECT id, name, kind, active FROM fin_options WHERE kind IN ('account', 'center', 'category_in', 'category_out')`,
      )).rows.map((o) => [o.id, o]));
      const nameOf = (id: string | null) => (id ? opts.get(id)?.name ?? null : null);
      const rows: Omit<ExtratoRow, 'balance'>[] = [];

      // 1. pago: baixas, avulsos e transferências
      if (status.has('paid') || status.has('reconciled')) {
        const p = new Params();
        const mv = (await c.query<{ d: string; dir: 'in' | 'out'; v: string; acc: string | null; cat: string | null; cen: string | null; src: ExtratoRow['src']; ref: string; description: string | null; party: string | null; rec: boolean }>(
          `SELECT d::text, dir, v::text, acc, cat, cen, src, ref, description, party,
                  EXISTS (SELECT 1 FROM bank_lines bl WHERE bl.status = 'matched' AND bl.match_kind = m.mkind AND bl.match_id = m.mid AND bl.account_id = m.acc) AS rec
             FROM (${movementsSql(p, f, { from, to }, { allTransfers: true })}) m`,
          p.values,
        )).rows.filter((m) => status.has(m.rec ? 'reconciled' : 'paid'));
        // documento e parcela dos títulos baixados
        const ids = (src: string) => [...new Set(mv.filter((m) => m.src === src).map((m) => m.ref))];
        const info = new Map<string, { document: string | null; number: number; installments: number; due: string }>();
        for (const [src, table] of [['receivable', 'receivables'], ['payable', 'payables']] as const) {
          const list = ids(src);
          if (!list.length) continue;
          for (const r of (await c.query(`SELECT id, document, number, installments, due_date::text AS due FROM ${table} WHERE id = ANY($1::uuid[])`, [list])).rows) {
            info.set(r.id, r);
          }
        }
        mv.forEach((m, i) => {
          const t = info.get(m.ref);
          const v = Number(m.v);
          rows.push({
            key: `p${i}`, date: m.d, status: 'paid', reconciled: m.rec, dir: m.dir, src: m.src, ref: m.ref,
            kind: m.src === 'receivable' ? 'receitas' : m.src === 'payable' ? 'despesas' : null,
            document: t?.document ?? null, installment: t && t.installments > 1 ? `${t.number}/${t.installments}` : null, dueDate: t?.due ?? null,
            description: m.description ?? (m.src === 'cash' ? (m.dir === 'in' ? 'Entrada avulsa' : 'Saída avulsa') : '—'), party: m.party,
            center: nameOf(m.cen), category: nameOf(m.cat), account: nameOf(m.acc) ?? 'Sem conta',
            subtotal: v, adjust: null, value: v, paidBefore: 0,
          });
        });
      }

      // 2. em aberto e vencidos que vencem no período
      if (status.has('open') || status.has('overdue')) {
        const p = new Params();
        const where = (K: typeof REC | typeof PAY) => `t.status = 'open' AND t.amount_cents > t.paid_cents
          AND t.due_date BETWEEN ${p.add(from)}::date AND ${p.add(to)}::date
          AND ${p.inList(K.account, f.accounts)} AND ${p.inList(K.category, f.categories)} AND ${p.inList(K.center, f.centers)}`;
        const open = (await c.query<{ id: string; dir: 'in' | 'out'; due: string; document: string | null; number: number; installments: number; description: string | null; party: string | null; acc: string | null; cat: string | null; cen: string | null; subtotal: string; adds: string; deds: string; amount: string; paid: string }>(
          `SELECT t.id, 'in' AS dir, t.due_date::text AS due, t.document, t.number, t.installments, ${REC.description} AS description, cu.name AS party,
                  ${REC.account} AS acc, ${REC.category} AS cat, ${REC.center} AS cen,
                  t.subtotal_cents::text AS subtotal, t.additions_cents::text AS adds, t.deductions_cents::text AS deds, t.amount_cents::text AS amount, t.paid_cents::text AS paid
             FROM ${REC.from} LEFT JOIN customers cu ON cu.id = t.customer_id WHERE ${where(REC)}
           UNION ALL
           SELECT t.id, 'out', t.due_date::text, t.document, t.number, t.installments, ${PAY.description}, su.name,
                  ${PAY.account}, ${PAY.category}, ${PAY.center},
                  t.subtotal_cents::text, t.additions_cents::text, t.deductions_cents::text, t.amount_cents::text, t.paid_cents::text
             FROM ${PAY.from} LEFT JOIN suppliers su ON su.id = t.supplier_id WHERE ${where(PAY)}`,
          p.values,
        )).rows;
        for (const t of open) {
          const st = t.due < today ? 'overdue' as const : 'open' as const;
          if (!status.has(st)) continue;
          rows.push({
            key: `o${t.id}`, date: t.due, status: st, reconciled: false, dir: t.dir, src: t.dir === 'in' ? 'receivable' : 'payable', ref: t.id,
            kind: t.dir === 'in' ? 'receitas' : 'despesas',
            document: t.document, installment: t.installments > 1 ? `${t.number}/${t.installments}` : null, dueDate: t.due,
            description: t.description ?? '—', party: t.party,
            center: nameOf(t.cen), category: nameOf(t.cat), account: nameOf(t.acc) ?? 'Sem conta',
            subtotal: Number(t.subtotal), adjust: Number(t.adds) - Number(t.deds),
            value: Number(t.amount) - Number(t.paid), paidBefore: Number(t.paid),
          });
        }
      }

      // busca: descrição, cliente/fornecedor, documento, centro, categoria e conta
      const needle = qy.q ? fold(qy.q) : null;
      const shown = needle
        ? rows.filter((r) => [r.description, r.party, r.document, r.center, r.category, r.account].some((x) => x && fold(x).includes(needle)))
        : rows;
      // ordem do extrato: data; no mesmo dia, o realizado antes do previsto e as entradas antes das saídas
      const rank = (r: (typeof rows)[number]) => (r.status === 'paid' ? 0 : 1) * 2 + (r.dir === 'in' ? 0 : 1);
      shown.sort((x, y) => x.date.localeCompare(y.date) || rank(x) - rank(y) || x.description.localeCompare(y.description, 'pt-BR'));

      const opening = filtered ? 0 : await startBalance(c, f, addDays(from, -1));
      let bal = opening;
      const items: ExtratoRow[] = shown.map((r) => { bal += r.dir === 'in' ? r.value : -r.value; return { ...r, balance: bal }; });
      const sum = (pred: (r: ExtratoRow) => boolean) => items.filter(pred).reduce((s, r) => s + r.value, 0);
      const income = sum((r) => r.dir === 'in');
      const expense = sum((r) => r.dir === 'out');
      const realized = sum((r) => r.status === 'paid' && r.dir === 'in') - sum((r) => r.status === 'paid' && r.dir === 'out');
      const count = (s: ExtratoRow['status']) => items.filter((r) => r.status === s && !r.reconciled).length;

      const optionList = (kind: string) => [...opts.entries()].filter(([, o]) => o.kind === kind)
        .map(([id, o]) => ({ id, name: o.name, active: o.active })).sort((x, y) => Number(y.active) - Number(x.active) || x.name.localeCompare(y.name, 'pt-BR'));
      return {
        today, from, to, status: [...status], q: qy.q ?? '', filters: f, filtered,
        canWrite: await canSetCredit(c),
        truncated: items.length > MAX_ROWS,
        items: items.slice(0, MAX_ROWS),
        // paid = pago e ainda não conciliado; reconciledCount = pago e conciliado
        counts: { open: count('open'), overdue: count('overdue'), paid: count('paid') },
        reconciledCount: items.filter((r) => r.reconciled).length,
        totals: { opening, income, expense, net: income - expense, closing: opening + income - expense, realizedClosing: opening + realized },
        options: {
          accounts: await accountBalances(c, today),
          centers: optionList('center'),
          categories: [...optionList('category_in').map((x) => ({ ...x, kind: 'in' })), ...optionList('category_out').map((x) => ({ ...x, kind: 'out' }))],
        },
      };
    });
  });
}
