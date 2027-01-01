/**
 * Lever Gestão › Financeiro › Receitas e Despesas (migration 057).
 *
 * Um título é uma conta a receber (receivables, do cliente) ou a pagar (payables, do fornecedor),
 * com conta financeira, forma de pagamento, centro de resultado, categoria, vendedor, subtotal,
 * deduções, acréscimos e documento. Lançar e editar: o financeiro (os mesmos cargos que liberam
 * crédito e dão baixa, credit_can_set). Ver: gerente para cima. Vendedor não vê despesas.
 *
 * As listas de seleção (fin_options) são da empresa: gerente para cima cadastra, renomeia e
 * desativa. Parcelado divide o total em N parcelas mensais; recorrente repete o valor por N meses.
 */
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { todaySP } from '../lib/carteira.js';
import { isValidCnpj, normalizeCnpj } from '../lib/cnpj.js';
import { canSetCredit } from './credit.js';
import { splitCents } from './receivables.js';
import { risksFor } from './payment-risk.js';
import { guard, idParam, optionalText, params } from './common.js';

export const OPTION_KINDS = ['account', 'method', 'center', 'category_in', 'category_out'] as const;
type OptionKind = (typeof OPTION_KINDS)[number];

/** Listas iniciais de uma empresa (só quando ela ainda não tem nenhuma opção). */
const DEFAULT_OPTIONS: Record<OptionKind, string[]> = {
  account: ['Caixa', 'Conta corrente'],
  method: ['Pix', 'Boleto', 'Dinheiro', 'Cartão de crédito', 'Cartão de débito', 'Transferência'],
  center: ['Comercial', 'Administrativo', 'Operacional'],
  category_in: ['Venda de produtos', 'Prestação de serviços', 'Outras receitas'],
  category_out: ['Fornecedores', 'Salários e encargos', 'Aluguel', 'Impostos e taxas', 'Água, luz e telefone', 'Outras despesas'],
};

/** Linha da DRE das categorias iniciais (as demais usam o padrão do tipo). */
const DEFAULT_DRE_GROUP: Record<string, string> = { Fornecedores: 'cogs', 'Impostos e taxas': 'deduction', 'Outras receitas': 'other_in' };

const KIND = {
  receitas: {
    table: 'receivables', payments: 'receivable_payments', paymentFk: 'receivable_id', settle: 'receivable_settle',
    cancel: 'receivable_cancel', party: 'customers', partyCol: 'customer_id', category: 'category_in' as OptionKind,
    label: 'receita', audit: 'receivable',
  },
  despesas: {
    table: 'payables', payments: 'payable_payments', paymentFk: 'payable_id', settle: 'payable_settle',
    cancel: 'payable_cancel', party: 'suppliers', partyCol: 'supplier_id', category: 'category_out' as OptionKind,
    label: 'despesa', audit: 'payable',
  },
} as const;
type Kind = keyof typeof KIND;
const kindParam = z.object({ kind: z.enum(['receitas', 'despesas']) });
const kindIdParam = kindParam.extend({ id: z.string().uuid() });

const SITUATION = `CASE WHEN t.status = 'open' AND t.due_date < receivable_today() THEN 'overdue' ELSE t.status END`;

function rowSql(k: Kind) {
  const K = KIND[k];
  const rec = k === 'receitas';
  return `
  SELECT t.id, t.${K.partyCol} AS party_id, pa.name AS party_name, pa.cnpj AS party_cnpj,
         ${rec ? `coalesce(t.description, 'Pedido nº ' || op.number)` : 't.description'} AS description,
         t.number, t.installments, coalesce(t.issue_date, t.created_at::date)::text AS issue_date, t.due_date::text AS due_date,
         t.amount_cents, t.paid_cents, t.paid_on::text AS paid_on, t.status, ${SITUATION} AS situation,
         greatest(receivable_today() - t.due_date, 0) AS days_late,
         t.account_id, ac.name AS account_name, t.method_id, me.name AS method_name,
         t.center_id, ce.name AS center_name, t.category_id, ca.name AS category_name,
         t.seller_id, us.name AS seller_name,
         coalesce(t.subtotal_cents, t.amount_cents) AS subtotal_cents, t.deductions_cents, t.additions_cents,
         t.document, t.notes, t.group_id, t.plan, t.created_at,
         ${rec ? 't.order_id, op.number AS order_number, op.proposal_id, false AS scheduled' : 'NULL::uuid AS order_id, NULL::int AS order_number, NULL::uuid AS proposal_id, t.scheduled'}
    FROM ${K.table} t
    JOIN ${K.party} pa ON pa.id = t.${K.partyCol}
    LEFT JOIN fin_options ac ON ac.id = t.account_id
    LEFT JOIN fin_options me ON me.id = t.method_id
    LEFT JOIN fin_options ce ON ce.id = t.center_id
    LEFT JOIN fin_options ca ON ca.id = t.category_id
    LEFT JOIN users us ON us.id = t.seller_id
    ${rec ? 'LEFT JOIN (SELECT o.id, o.proposal_id, pr.number FROM orders o JOIN proposals pr ON pr.id = o.proposal_id) op ON op.id = t.order_id' : ''}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toRow = (x: Record<string, any>): Record<string, any> => ({
  ...x,
  amount_cents: Number(x.amount_cents),
  paid_cents: Number(x.paid_cents),
  subtotal_cents: Number(x.subtotal_cents),
  deductions_cents: Number(x.deductions_cents),
  additions_cents: Number(x.additions_cents),
  open_cents: x.status === 'open' ? Number(x.amount_cents) - Number(x.paid_cents) : 0,
  days_late: x.situation === 'overdue' ? Number(x.days_late) : 0,
});

/** Erros das funções e do gatilho do banco (055/057) em respostas da API. */
export function fromDb(e: unknown): never {
  const code = (e as { code?: string }).code;
  const msg = (e as Error).message;
  if (code === '42501') throw forbidden('Seu cargo não pode lançar, alterar ou dar baixa em títulos. O administrador libera em Organização › Gestão de acesso.');
  if (code === 'P0002') throw notFound('Título não encontrado');
  if (code === '55000') throw conflict(msg === 'título com pagamento não muda de valor' ? 'Título com pagamento registrado não pode mudar de valor' : 'O título não está em aberto', 'not_open');
  if (code === '22023' && msg === 'conta financeira inválida') throw unprocessable('Conta financeira inválida', 'account_invalid');
  if (code === '22023') throw unprocessable(msg === 'data de pagamento inválida' ? 'Data de pagamento inválida (não pode ser no futuro)' : 'Valor maior que o saldo do título', 'invalid_amount');
  throw e;
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD').refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), 'Data inválida');
const cents = z.number().int().min(0).max(100_000_000_000);
const optId = z.string().uuid().optional().nullable().transform((v) => v ?? null);

const titleFields = {
  partyId: z.string().uuid({ message: 'Escolha o cliente ou fornecedor' }),
  description: z.string().trim().min(1, 'Informe a descrição').max(200),
  issueDate: isoDate,
  dueDate: isoDate,
  accountId: optId, methodId: optId, centerId: optId, categoryId: optId, sellerId: optId,
  subtotalCents: cents.refine((v) => v >= 1, 'Informe o subtotal'),
  deductionsCents: cents,
  additionsCents: cents,
  document: optionalText(60),
  notes: optionalText(2000),
  scheduled: z.boolean(),
};
// Os padrões ficam só na criação: na edição, campo ausente = não mexe (o .partial() do zod
// aplicaria o padrão e zeraria deduções/acréscimos e "agendar pagamento" a cada edição)
const createBody = z.object({
  ...titleFields,
  deductionsCents: cents.default(0),
  additionsCents: cents.default(0),
  scheduled: z.boolean().default(false),
  plan: z.enum(['none', 'installments', 'monthly']).default('none'),
  count: z.number().int().min(2).max(60).optional(),
}).refine((b) => b.plan === 'none' || b.count, { message: 'Informe em quantas vezes', path: ['count'] });
/** Edição: só o que veio muda. null limpa o campo; ausente mantém. */
const clearable = (s: z.ZodString) => s.nullable().optional();
const patchBody = z.object({
  partyId: titleFields.partyId.optional(),
  description: titleFields.description.optional(),
  issueDate: isoDate.optional(),
  dueDate: isoDate.optional(),
  accountId: clearable(z.string().uuid()), methodId: clearable(z.string().uuid()), centerId: clearable(z.string().uuid()),
  categoryId: clearable(z.string().uuid()), sellerId: clearable(z.string().uuid()),
  subtotalCents: cents.refine((v) => v >= 1, 'Informe o subtotal').optional(),
  deductionsCents: cents.optional(),
  additionsCents: cents.optional(),
  document: clearable(z.string().trim().max(60)).transform((v) => (v === '' ? null : v)),
  notes: clearable(z.string().trim().max(2000)).transform((v) => (v === '' ? null : v)),
  scheduled: z.boolean().optional(),
});

const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  situations: z.string().max(60).optional()
    .transform((v) => (v ? v.split(',').filter(Boolean) : []))
    .pipe(z.array(z.enum(['open', 'overdue', 'paid', 'canceled']))),
  from: isoDate.optional(), to: isoDate.optional(),
  accountId: z.string().uuid().optional(), methodId: z.string().uuid().optional(),
  centerId: z.string().uuid().optional(), categoryId: z.string().uuid().optional(),
  partyId: z.string().uuid().optional(),
  /** Receitas: só clientes com este risco de atraso (lib/payment-risk.ts) */
  risk: z.enum(['low', 'medium', 'high']).optional(),
  /** Só em aberto vencendo de hoje até N dias */
  dueWithin: z.coerce.number().int().min(0).max(90).optional(),
});

/** Confere que cada opção escolhida existe, é da lista certa e está ativa (ou já era a do título). */
async function checkOptions(c: Client, k: Kind, b: Partial<Record<'accountId' | 'methodId' | 'centerId' | 'categoryId', string | null>>, keep: string[] = []) {
  const want: [string, OptionKind, string][] = [];
  if (b.accountId) want.push([b.accountId, 'account', 'Conta financeira']);
  if (b.methodId) want.push([b.methodId, 'method', 'Forma de pagamento']);
  if (b.centerId) want.push([b.centerId, 'center', 'Centro de resultado']);
  if (b.categoryId) want.push([b.categoryId, KIND[k].category, 'Categoria']);
  if (!want.length) return;
  const rows = (await c.query('SELECT id, kind, active FROM fin_options WHERE id = ANY($1::uuid[])', [want.map((w) => w[0])])).rows;
  for (const [id, kind, label] of want) {
    const o = rows.find((r) => r.id === id);
    if (!o || o.kind !== kind) throw unprocessable(`${label} inválida`, 'invalid_option');
    if (!o.active && !keep.includes(id)) throw unprocessable(`${label} desativada: escolha outra`, 'inactive_option');
  }
}

async function checkParty(c: Client, k: Kind, partyId: string) {
  if (!(await c.query(`SELECT 1 FROM ${KIND[k].party} WHERE id = $1`, [partyId])).rowCount) {
    throw unprocessable(k === 'receitas' ? 'Cliente não encontrado' : 'Fornecedor não encontrado', 'invalid_party');
  }
}
async function checkSeller(c: Client, sellerId: string | null | undefined) {
  if (sellerId && !(await c.query('SELECT 1 FROM users WHERE id = $1', [sellerId])).rowCount) throw unprocessable('Vendedor não encontrado', 'invalid_seller');
}

export async function mustBeFinance(c: Client) {
  if (!(await canSetCredit(c))) throw forbidden('Seu cargo pode ver, mas não lançar títulos. O administrador libera em Organização › Gestão de acesso.');
}

export async function seedOptions(c: Client, tenantId: string) {
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`fin_options:${tenantId}`]);
  if ((await c.query('SELECT 1 FROM fin_options LIMIT 1')).rowCount) return;
  for (const kind of OPTION_KINDS) {
    for (const name of DEFAULT_OPTIONS[kind]) {
      await c.query('INSERT INTO fin_options (tenant_id, kind, name, dre_group) VALUES ($1, $2, $3, $4)', [tenantId, kind, name, DEFAULT_DRE_GROUP[name] ?? null]);
    }
  }
}

const cnpjOrCpf = z.string().trim().max(30).optional().nullable()
  .transform((v) => (v ? normalizeCnpj(v) : null))
  .refine((v) => v === null || /^\d{11}$/.test(v) || isValidCnpj(v), 'CNPJ ou CPF inválido');

export async function financeRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  // ---------------------------------------------------------------- opções personalizáveis
  app.get('/finance/options', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      await seedOptions(c, a.tenantId);
      return {
        canManage: atLeast(a.role, 'manager'),
        items: (await c.query('SELECT id, kind, name, active FROM fin_options ORDER BY kind, active DESC, lower(name)')).rows,
      };
    });
  });

  const optionName = z.string().trim().min(1, 'Informe o nome').max(80);
  app.post('/finance/options', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const b = z.object({ kind: z.enum(OPTION_KINDS), name: optionName }).parse(req.body);
    const row = await db.withAuth(a, async (c) => {
      await c.query('SAVEPOINT fin_opt');
      try {
        return (await c.query('INSERT INTO fin_options (tenant_id, kind, name) VALUES ($1, $2, $3) RETURNING id, kind, name, active', [a.tenantId, b.kind, b.name])).rows[0];
      } catch (e) {
        if ((e as { code?: string }).code !== '23505') throw e;
        await c.query('ROLLBACK TO SAVEPOINT fin_opt');
        throw conflict('Já existe uma opção com esse nome nesta lista', 'duplicate_option');
      }
    });
    return reply.status(201).send(row);
  });

  app.patch('/finance/options/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = z.object({ name: optionName.optional(), active: z.boolean().optional() }).parse(req.body);
    return db.withAuth(a, async (c) => {
      await c.query('SAVEPOINT fin_opt');
      try {
        const r = await c.query(
          'UPDATE fin_options SET name = coalesce($2, name), active = coalesce($3, active) WHERE id = $1 RETURNING id, kind, name, active',
          [id, b.name ?? null, b.active ?? null],
        );
        if (!r.rowCount) throw notFound('Opção não encontrada');
        return r.rows[0];
      } catch (e) {
        if ((e as { code?: string }).code !== '23505') throw e;
        await c.query('ROLLBACK TO SAVEPOINT fin_opt');
        throw conflict('Já existe uma opção com esse nome nesta lista', 'duplicate_option');
      }
    });
  });

  // ---------------------------------------------------------------- clientes e fornecedores
  /** Busca de cliente (receitas) ou fornecedor (despesas) para o título. */
  app.get('/finance/:kind/parties', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { kind } = params(kindParam, req);
    const { q } = z.object({ q: z.string().trim().max(100).optional() }).parse(req.query);
    const digits = q ? normalizeCnpj(q) : '';
    return db.withAuth(a, async (c) => (await c.query(
      `SELECT id, name, cnpj FROM ${KIND[kind].party}
        WHERE $1::text IS NULL OR name ILIKE $1 OR ($2::text <> '' AND cnpj LIKE $2)
        ORDER BY lower(name) LIMIT 30`,
      [q ? `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null, digits.length >= 3 ? `%${digits}%` : ''],
    )).rows);
  });

  app.post('/suppliers', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const b = z.object({
      name: z.string().trim().min(1, 'Informe o nome').max(160),
      cnpj: cnpjOrCpf,
      email: z.string().trim().toLowerCase().email('E-mail inválido').max(200).optional().nullable().or(z.literal('')).transform((v) => v || null),
      phone: optionalText(40),
    }).parse(req.body);
    const row = await db.withAuth(a, async (c) => {
      await c.query('SAVEPOINT sup');
      try {
        const r = (await c.query(
          'INSERT INTO suppliers (tenant_id, name, cnpj, email, phone, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, cnpj',
          [a.tenantId, b.name, b.cnpj, b.email, b.phone, a.userId],
        )).rows[0];
        await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'supplier.created', targetId: r.id });
        return r;
      } catch (e) {
        if ((e as { code?: string }).code !== '23505') throw e;
        await c.query('ROLLBACK TO SAVEPOINT sup');
        throw conflict('Já existe um fornecedor com esse CNPJ/CPF', 'duplicate_supplier');
      }
    });
    return reply.status(201).send(row);
  });

  // ---------------------------------------------------------------- títulos
  app.get('/finance/:kind', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { kind } = params(kindParam, req);
    const K = KIND[kind];
    const f = listQuery.parse(req.query);
    return db.withAuth(a, async (c) => {
      const p: unknown[] = [];
      const where: string[] = [];
      const add = (sql: string, v: unknown) => { p.push(v); where.push(sql.replaceAll('$?', `$${p.length}`)); };
      if (f.q) {
        const i = p.push(`%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
        const byOrder = kind === 'receitas' ? ` OR op.number::text = $${p.push(f.q)}` : '';
        where.push(`(t.description ILIKE $${i} OR pa.name ILIKE $${i} OR t.document ILIKE $${i}${byOrder})`);
      }
      if (f.situations.length) add(`${SITUATION} = ANY($?::text[])`, f.situations);
      if (f.from) add('t.due_date >= $?', f.from);
      if (f.to) add('t.due_date <= $?', f.to);
      if (f.accountId) add('t.account_id = $?', f.accountId);
      if (f.methodId) add('t.method_id = $?', f.methodId);
      if (f.centerId) add('t.center_id = $?', f.centerId);
      if (f.categoryId) add('t.category_id = $?', f.categoryId);
      if (f.partyId) add(`t.${K.partyCol} = $?`, f.partyId);
      if (f.dueWithin !== undefined) add(`t.status = 'open' AND t.due_date BETWEEN receivable_today() AND receivable_today() + $?::int`, f.dueWithin);
      let rows = (await c.query(
        `${rowSql(kind)} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY t.due_date, t.created_at, t.number LIMIT 500`, p,
      )).rows.map(toRow);
      // Receitas: risco de atraso do cliente em cada título em aberto (e o filtro por risco)
      if (kind === 'receitas') {
        const risks = await risksFor(c, rows.filter((r) => r.status === 'open').map((r) => r.party_id));
        rows = rows.map((r) => {
          const k = r.status === 'open' ? risks.get(r.party_id) : undefined;
          return { ...r, risk: k ? { level: k.level, reason: k.reason } : null };
        });
        if (f.risk) rows = rows.filter((r) => r.risk?.level === f.risk);
      }
      const t = (await c.query(
        `SELECT coalesce(sum(t.amount_cents - t.paid_cents) FILTER (WHERE t.status = 'open' AND t.due_date >= receivable_today()), 0)::bigint AS open_cents,
                coalesce(sum(t.amount_cents - t.paid_cents) FILTER (WHERE t.status = 'open' AND t.due_date < receivable_today()), 0)::bigint AS overdue_cents,
                count(*) FILTER (WHERE t.status = 'open' AND t.due_date < receivable_today())::int AS overdue_count,
                (SELECT coalesce(sum(pm.amount_cents), 0)::bigint FROM ${K.payments} pm
                  WHERE pm.paid_on >= date_trunc('month', receivable_today())::date) AS paid_month_cents
           FROM ${K.table} t`,
      )).rows[0];
      return {
        canEdit: await canSetCredit(c),
        today: todaySP(),
        totals: {
          open_cents: Number(t.open_cents), overdue_cents: Number(t.overdue_cents), overdue_count: t.overdue_count,
          paid_month_cents: Number(t.paid_month_cents),
        },
        rows,
      };
    });
  });

  app.get('/finance/:kind/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { kind, id } = params(kindIdParam, req);
    const K = KIND[kind];
    return db.withAuth(a, async (c) => {
      const row = (await c.query(`${rowSql(kind)} WHERE t.id = $1`, [id])).rows[0];
      if (!row) throw notFound('Título não encontrado');
      const payments = (await c.query(
        `SELECT pm.id, pm.amount_cents, pm.paid_on::text AS paid_on, pm.note, u.name AS created_by_name, pm.created_at
           FROM ${K.payments} pm LEFT JOIN users u ON u.id = pm.created_by WHERE pm.${K.paymentFk} = $1 ORDER BY pm.paid_on, pm.created_at`, [id],
      )).rows.map((x) => ({ ...x, amount_cents: Number(x.amount_cents) }));
      const group = row.group_id
        ? (await c.query(`${rowSql(kind)} WHERE t.group_id = $1 ORDER BY t.number, t.due_date`, [row.group_id])).rows.map(toRow)
            .map((g) => ({ id: g.id, number: g.number, installments: g.installments, due_date: g.due_date, amount_cents: g.amount_cents, situation: g.situation }))
        : [];
      return { canEdit: await canSetCredit(c), today: todaySP(), title: toRow(row), payments, group };
    });
  });

  app.post('/finance/:kind', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const { kind } = params(kindParam, req);
    const K = KIND[kind];
    const b = createBody.parse(req.body);
    const n = b.plan === 'none' ? 1 : b.count!;
    // parcelado: divide cada valor; recorrente: repete o valor todo mês
    const split = (v: number) => (b.plan === 'installments' ? splitCents(v, n) : Array(n).fill(v) as number[]);
    const subs = split(b.subtotalCents), deds = split(b.deductionsCents), adds = split(b.additionsCents);
    const totals = subs.map((s, i) => s - deds[i] + adds[i]);
    if (totals.some((v) => v < 1)) throw unprocessable('O total precisa ser maior que zero (deduções maiores que o subtotal)', 'invalid_total');
    if (b.dueDate < b.issueDate) throw unprocessable('O vencimento não pode ser antes do lançamento', 'invalid_due');
    const rows = await db.withAuth(a, async (c) => {
      await mustBeFinance(c);
      await checkParty(c, kind, b.partyId);
      await checkOptions(c, kind, b);
      await checkSeller(c, b.sellerId);
      const group = n > 1 ? randomUUID() : null;
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const common = [a.tenantId, b.partyId, b.description, i + 1, n, b.issueDate, b.dueDate, i,
          b.accountId, b.methodId, b.centerId, b.categoryId, b.sellerId, subs[i], deds[i], adds[i], totals[i],
          b.document, b.notes, group, b.plan === 'none' ? null : b.plan, a.userId];
        const due = `($7::date + make_interval(months => $8::int))::date`;
        const sql = kind === 'receitas'
          ? `INSERT INTO receivables (tenant_id, customer_id, description, number, installments, issue_date, due_date,
                account_id, method_id, center_id, category_id, seller_id, subtotal_cents, deductions_cents, additions_cents, amount_cents,
                document, notes, group_id, plan, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, ${due}, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22) RETURNING id`
          : `INSERT INTO payables (tenant_id, supplier_id, description, number, installments, issue_date, due_date,
                account_id, method_id, center_id, category_id, seller_id, subtotal_cents, deductions_cents, additions_cents, amount_cents,
                document, notes, group_id, plan, created_by, scheduled)
             VALUES ($1, $2, $3, $4, $5, $6, ${due}, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23) RETURNING id`;
        ids.push((await c.query(sql, kind === 'receitas' ? common : [...common, b.scheduled])).rows[0].id);
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: `${K.audit}.created`, targetId: ids[0], metadata: { count: n, plan: b.plan } });
      return (await c.query(`${rowSql(kind)} WHERE t.id = ANY($1::uuid[]) ORDER BY t.number`, [ids])).rows.map(toRow);
    });
    return reply.status(201).send(rows);
  });

  app.patch('/finance/:kind/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { kind, id } = params(kindIdParam, req);
    const K = KIND[kind];
    const b = patchBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      await mustBeFinance(c);
      const cur = (await c.query(
        `SELECT t.${K.partyCol} AS party_id, ${kind === 'receitas' ? 't.order_id' : 'NULL::uuid AS order_id'},
                coalesce(t.issue_date, t.created_at::date)::text AS issue_date, t.due_date::text AS due_date,
                t.account_id, t.method_id, t.center_id, t.category_id,
                coalesce(t.subtotal_cents, t.amount_cents) AS subtotal_cents, t.deductions_cents, t.additions_cents
           FROM ${K.table} t WHERE t.id = $1`, [id],
      )).rows[0];
      if (!cur) throw notFound('Título não encontrado');
      if (b.partyId && b.partyId !== cur.party_id) {
        if (cur.order_id) throw unprocessable('A parcela de um pedido fica com o cliente do pedido', 'order_party');
        await checkParty(c, kind, b.partyId);
      }
      await checkOptions(c, kind, b, [cur.account_id, cur.method_id, cur.center_id, cur.category_id].filter(Boolean));
      await checkSeller(c, b.sellerId);
      const sub = b.subtotalCents ?? Number(cur.subtotal_cents);
      const ded = b.deductionsCents ?? Number(cur.deductions_cents);
      const addc = b.additionsCents ?? Number(cur.additions_cents);
      const moneyChanged = b.subtotalCents !== undefined || b.deductionsCents !== undefined || b.additionsCents !== undefined;
      if (moneyChanged && cur.order_id) throw unprocessable('O valor da parcela de um pedido não muda aqui: cancele e gere as parcelas de novo no pedido', 'order_amount');
      if (moneyChanged && sub - ded + addc < 1) throw unprocessable('O total precisa ser maior que zero (deduções maiores que o subtotal)', 'invalid_total');
      const issue = b.issueDate ?? cur.issue_date;
      const due = b.dueDate ?? cur.due_date;
      if (issue && due < issue) throw unprocessable('O vencimento não pode ser antes do lançamento', 'invalid_due');

      const set: string[] = [];
      const vals: unknown[] = [id];
      const put = (col: string, v: unknown) => { vals.push(v); set.push(`${col} = $${vals.length}`); };
      if (b.partyId !== undefined) put(K.partyCol, b.partyId);
      if (b.description !== undefined) put('description', b.description);
      if (b.issueDate !== undefined) put('issue_date', b.issueDate);
      if (b.dueDate !== undefined) put('due_date', b.dueDate);
      for (const [key, col] of [['accountId', 'account_id'], ['methodId', 'method_id'], ['centerId', 'center_id'], ['categoryId', 'category_id'], ['sellerId', 'seller_id']] as const) {
        if (b[key] !== undefined) put(col, b[key]);
      }
      if (moneyChanged) { put('subtotal_cents', sub); put('deductions_cents', ded); put('additions_cents', addc); put('amount_cents', sub - ded + addc); }
      if (b.document !== undefined) put('document', b.document);
      if (b.notes !== undefined) put('notes', b.notes);
      if (b.scheduled !== undefined && kind === 'despesas') put('scheduled', b.scheduled);
      if (set.length) {
        await c.query('SAVEPOINT fin_upd');
        await c.query(`UPDATE ${K.table} SET ${set.join(', ')} WHERE id = $1`, vals).catch(async (e) => {
          await c.query('ROLLBACK TO SAVEPOINT fin_upd');
          fromDb(e);
        });
        await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: `${K.audit}.updated`, targetId: id, metadata: { fields: Object.keys(b) } });
      }
      return toRow((await c.query(`${rowSql(kind)} WHERE t.id = $1`, [id])).rows[0]);
    });
  });

  app.post('/finance/:kind/:id/payments', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const { kind, id } = params(kindIdParam, req);
    const K = KIND[kind];
    const b = z.object({
      amountCents: z.number().int().min(1).max(100_000_000_000),
      paidOn: isoDate.optional(),
      note: optionalText(300),
      // conta onde o dinheiro entrou/saiu; sem ela, vale a conta do título
      accountId: z.string().uuid().nullish(),
    }).parse(req.body);
    const row = await db.withAuth(a, async (c) => {
      await mustBeFinance(c);
      await c.query('SAVEPOINT fin_pay');
      const r = await c.query(`SELECT id, status, paid_cents, amount_cents, paid_on::text AS paid_on FROM ${K.settle}($1, $2, $3, $4, $5)`, [id, b.amountCents, b.paidOn ?? todaySP(), b.note, b.accountId ?? null])
        .then((x) => x.rows[0], async (e) => { await c.query('ROLLBACK TO SAVEPOINT fin_pay'); fromDb(e); });
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: `${K.audit}.settled`, targetId: id, metadata: { amountCents: b.amountCents } });
      return { ...r, paid_cents: Number(r.paid_cents), amount_cents: Number(r.amount_cents) };
    });
    return reply.status(201).send(row);
  });

  app.post('/finance/:kind/:id/cancel', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { kind, id } = params(kindIdParam, req);
    const K = KIND[kind];
    return db.withAuth(a, async (c) => {
      await mustBeFinance(c);
      await c.query('SAVEPOINT fin_cancel');
      await c.query(`SELECT ${K.cancel}($1)`, [id]).catch(async (e) => { await c.query('ROLLBACK TO SAVEPOINT fin_cancel'); fromDb(e); });
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: `${K.audit}.canceled`, targetId: id });
      return { ok: true };
    });
  });
}
