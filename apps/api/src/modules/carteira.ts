import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { isValidCnpj, normalizeCnpj } from '../lib/cnpj.js';
import {
  DELAY_REASONS, RISCO_GESTOR_DIAS, addDays, cycleOf, nineAmSP, parsePurchasesCsv, posVendaKey, suggestedCycle, todaySP,
  type CycleInfo,
} from '../lib/carteira.js';
import { featureGuard, guard, idParam, optionalText, params } from './common.js';
import { canSetCredit, creditStatus, creditUsedSql } from './credit.js';
import { customerReceivables } from './receivables.js';
import { risksFor } from './payment-risk.js';

const cnpjField = z
  .string()
  .trim()
  .max(30)
  .optional()
  .nullable()
  .transform((v) => (v ? normalizeCnpj(v) : null))
  .refine((v) => v === null || isValidCnpj(v), 'CNPJ inválido (confira os dígitos)');
const emailField = z.string().trim().toLowerCase().email().max(200).optional().nullable().or(z.literal('')).transform((v) => v || null);
const reasonKeys = Object.keys(DELAY_REASONS) as [keyof typeof DELAY_REASONS, ...(keyof typeof DELAY_REASONS)[]];

const createBody = z.object({
  name: z.string().trim().min(1).max(160),
  cnpj: cnpjField,
  email: emailField,
  phone: optionalText(40),
  ownerId: z.string().uuid().optional().nullable(),
  cycleDays: z.number().int().min(7).max(365).default(30),
  notes: optionalText(2000),
}).strict();
const patchBody = z.object({
  name: z.string().trim().min(1).max(160),
  cnpj: cnpjField,
  email: emailField,
  phone: optionalText(40),
  cycleDays: z.number().int().min(7).max(365),
  notes: optionalText(2000),
  abcManual: z.enum(['A', 'B', 'C']).nullable(),
  delayReason: z.enum(reasonKeys).nullable(),
  delayNote: optionalText(300),
  /** Inscrição estadual: só dígitos, ou ISENTO (059). */
  stateRegistration: z.string().trim().max(30).nullable()
    .transform((v) => (!v ? null : /^isento$/i.test(v) ? 'ISENTO' : v.replace(/[^0-9]/g, '')))
    .refine((v) => v === null || v === 'ISENTO' || /^[0-9]{2,14}$/.test(v), 'Inscrição estadual inválida (só números, ou ISENTO)'),
  mobile: optionalText(40),
}).partial().strict();
const purchaseBody = z.object({
  purchasedOn: z.string().date(),
  amountCents: z.number().int().min(0).max(1e13),
  reference: optionalText(60),
}).strict();
const transferBody = z.object({ ownerId: z.string().uuid().nullable() }).strict();
const transferAllBody = z.object({ fromUserId: z.string().uuid(), toUserId: z.string().uuid() }).strict();
const importBody = z.object({ csv: z.string().min(1).max(2_000_000), dryRun: z.boolean().default(false) }).strict();
const wonLeadsBody = z.object({ owners: z.record(z.string(), z.string().uuid().nullable()).default({}) }).strict();
const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  ownerId: z.string().uuid().optional(),
  unowned: z.enum(['true', 'false']).optional(),
});
const monthQuery = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional() });

export interface CarteiraRow extends CycleInfo {
  id: string;
  name: string;
  cnpj: string | null;
  email: string | null;
  phone: string | null;
  owner_id: string | null;
  owner_name: string | null;
  cycle_days: number;
  abc: 'A' | 'B' | 'C';
  abc_manual: string | null;
  delay_reason: string | null;
  delay_note: string | null;
  last_on: string | null;
  last_cents: number | null;
  ticket_3m: number | null;
  purchases: number;
  next_action_id: string | null;
  next_action_title: string | null;
  next_action_at: string | null;
  last_late_on: string | null;
}

/** Carteira visível para a pessoa (o RLS já limita o vendedor aos clientes dele). */
export async function loadCarteira(c: Client, today: string, f: { q?: string; ownerId?: string; unowned?: boolean; id?: string } = {}): Promise<CarteiraRow[]> {
  const p: unknown[] = [today];
  const where: string[] = ['true'];
  if (f.id) { p.push(f.id); where.push(`cu.id = $${p.length}`); }
  if (f.ownerId) { p.push(f.ownerId); where.push(`cu.owner_id = $${p.length}`); }
  if (f.unowned) where.push('cu.owner_id IS NULL');
  if (f.q) {
    const i = p.push(`%${f.q}%`);
    const conds = [`cu.name ILIKE $${i}`, `cu.email ILIKE $${i}`];
    const term = normalizeCnpj(f.q);
    if (/^[0-9A-Z]{3,14}$/.test(term)) conds.push(`cu.cnpj LIKE $${p.push(`%${term}%`)}`);
    where.push(`(${conds.join(' OR ')})`);
  }
  const r = await c.query(
    `WITH pur AS (
       SELECT customer_id, max(purchased_on)::text AS last_on,
              (array_agg(amount_cents ORDER BY purchased_on DESC, created_at DESC))[1] AS last_cents,
              round(avg(amount_cents) FILTER (WHERE purchased_on > $1::date - 90))::bigint AS ticket_3m,
              count(*)::int AS purchases
         FROM customer_purchases GROUP BY customer_id),
     nxt AS (
       SELECT DISTINCT ON (customer_id) customer_id, id, title, due_at
         FROM activities WHERE customer_id IS NOT NULL AND done_at IS NULL AND due_at IS NOT NULL
        ORDER BY customer_id, due_at)
     SELECT cu.id, cu.name, cu.cnpj, cu.email, cu.phone, cu.owner_id, u.name AS owner_name, cu.cycle_days, cu.abc_manual,
            coalesce(cu.abc_manual, abc.abc_auto, 'C') AS abc, cu.delay_reason, cu.delay_note,
            pur.last_on, pur.last_cents, pur.ticket_3m, coalesce(pur.purchases, 0) AS purchases,
            nxt.id AS next_action_id, nxt.title AS next_action_title, nxt.due_at AS next_action_at
       FROM customers cu
       LEFT JOIN users u ON u.id = cu.owner_id
       LEFT JOIN pur ON pur.customer_id = cu.id
       LEFT JOIN nxt ON nxt.customer_id = cu.id
       LEFT JOIN carteira_abc() abc ON abc.customer_id = cu.id
      WHERE ${where.join(' AND ')}
      ORDER BY cu.name LIMIT 5000`,
    p,
  );
  return r.rows.map((row) => ({
    ...row,
    last_cents: row.last_cents === null ? null : Number(row.last_cents),
    ticket_3m: row.ticket_3m === null ? null : Number(row.ticket_3m),
    ...cycleOf(row.last_on, row.cycle_days, today),
  }));
}

async function loadVisibleCustomer(c: Client, id: string, forUpdate = false) {
  const r = await c.query(`SELECT * FROM customers WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [id]);
  if (!r.rows[0]) throw notFound('Cliente não encontrado');
  return r.rows[0];
}

async function event(c: Client, a: TenantAuth, customerId: string, type: string, data: object = {}) {
  await c.query(`INSERT INTO customer_events (tenant_id, customer_id, user_id, type, data) VALUES ($1,$2,$3,$4,$5)`, [
    a.tenantId, customerId, a.userId, type, JSON.stringify(data),
  ]);
}

async function assertActiveUser(c: Client, id: string) {
  const u = (await c.query('SELECT active FROM users WHERE id = $1', [id])).rows[0];
  if (!u) throw unprocessable('Usuário não encontrado', 'invalid_owner');
  if (!u.active) throw unprocessable('Usuário desativado não pode receber carteira', 'inactive_owner');
}

/** Pós-venda: tarefa 3 dias depois da compra, para o dono do cliente. Idempotente. */
export async function createPosVenda(c: Client, tenantId: string, purchase: { id: string; purchased_on: string }, customer: { id: string; name: string; owner_id: string | null }, createdBy: string) {
  if (!customer.owner_id) return;
  const due = addDays(purchase.purchased_on, 3);
  if (due < addDays(todaySP(), -7)) return; // compra antiga (importação de histórico): não gera pós-venda
  await c.query(
    `INSERT INTO activities (tenant_id, customer_id, type, title, notes, due_at, assigned_to, created_by, auto_key)
     VALUES ($1,$2,'task',$3,$4,$5,$6,$7,$8)
     ON CONFLICT (tenant_id, auto_key) WHERE auto_key IS NOT NULL DO NOTHING`,
    [tenantId, customer.id, `Carteira: pós-venda — ${customer.name}`.slice(0, 200),
      'Chegou tudo certo? Produto em uso? Alguma falta? Já combine a próxima compra prevista.',
      nineAmSP(due), customer.owner_id, createdBy, posVendaKey(purchase.id)],
  );
}

function monthRange(month: string | undefined, today: string) {
  const m = month ?? today.slice(0, 7);
  const start = `${m}-01`;
  const [y, mo] = m.split('-').map(Number);
  const next = mo === 12 ? `${y + 1}-01-01` : `${y}-${String(mo + 1).padStart(2, '0')}-01`;
  const prev = mo === 1 ? `${y - 1}-12-01` : `${y}-${String(mo - 1).padStart(2, '0')}-01`;
  return { month: m, start, next, prev };
}

export async function carteiraRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/carteira/customers', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const f = listQuery.parse(req.query);
    return db.withAuth(a, (c) => loadCarteira(c, todaySP(), { q: f.q, ownerId: f.ownerId, unowned: f.unowned === 'true' }));
  });

  app.post('/carteira/customers', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const b = createBody.parse(req.body);
    let ownerId: string | null = a.userId;
    if (b.ownerId !== undefined) {
      if (!atLeast(a.role, 'manager') && b.ownerId !== a.userId) throw forbidden('Vendedor só cadastra cliente na própria carteira');
      ownerId = b.ownerId;
    }
    const row = await db.withAuth(a, async (c) => {
      if (ownerId) await assertActiveUser(c, ownerId);
      const r = await c.query(
        `INSERT INTO customers (tenant_id, name, cnpj, email, phone, owner_id, cycle_days, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (tenant_id, cnpj) WHERE cnpj IS NOT NULL DO NOTHING RETURNING id`,
        [a.tenantId, b.name, b.cnpj, b.email, b.phone, ownerId, b.cycleDays, b.notes, a.userId],
      );
      if (!r.rows[0]) throw conflict('Já existe um cliente com este CNPJ na base. Peça ao gestor para transferir.', 'duplicate_cnpj');
      await event(c, a, r.rows[0].id, 'created', { from: 'manual', ownerId });
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'customer.created', targetType: 'customer', targetId: r.rows[0].id, ip: req.ip });
      return r.rows[0];
    });
    return reply.status(201).send(row);
  });

  app.get('/carteira/customers/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const today = todaySP();
      const [row] = await loadCarteira(c, today, { id });
      if (!row) throw notFound('Cliente não encontrado');
      const purchases = (await c.query(
        `SELECT p.id, p.purchased_on::text AS purchased_on, p.amount_cents, p.source, p.reference, p.proposal_id, p.created_at,
                s.name AS seller_name, pr.number AS proposal_number, o.id AS order_id, st.name AS order_stage_name
           FROM customer_purchases p LEFT JOIN users s ON s.id = p.seller_id
           LEFT JOIN proposals pr ON pr.id = p.proposal_id
           LEFT JOIN orders o ON o.proposal_id = p.proposal_id
           LEFT JOIN order_stages st ON st.id = o.stage_id
          WHERE p.customer_id = $1 ORDER BY p.purchased_on DESC, p.created_at DESC LIMIT 200`, [id],
      )).rows.map((x) => ({ ...x, amount_cents: Number(x.amount_cents), proposal_number: x.proposal_number === null ? null : Number(x.proposal_number) }));
      const events = (await c.query(
        `SELECT e.type, e.data, e.created_at, u.name AS user_name FROM customer_events e LEFT JOIN users u ON u.id = e.user_id
          WHERE e.customer_id = $1 ORDER BY e.created_at DESC LIMIT 100`, [id],
      )).rows;
      const actions = (await c.query(
        `SELECT act.id, act.type, act.title, act.notes, act.due_at, act.done_at, u.name AS assigned_name, act.auto_key IS NOT NULL AS automatic
           FROM activities act LEFT JOIN users u ON u.id = act.assigned_to
          WHERE act.customer_id = $1 ORDER BY act.done_at NULLS FIRST, act.due_at NULLS LAST LIMIT 50`, [id],
      )).rows;
      // Oportunidades ligadas: o vendedor só vê os leads dele (RLS)
      const leads = (await c.query(
        `SELECT l.id, l.name, l.status, l.value_cents, l.created_at FROM leads l WHERE l.customer_id = $1 ORDER BY l.created_at DESC LIMIT 50`, [id],
      )).rows;
      const cr = (await c.query(
        `SELECT cu.credit_limit_cents, cu.credit_set_at, ${creditUsedSql('cu')} AS used FROM customers cu WHERE cu.id = $1`, [id],
      )).rows[0];
      const limit = cr.credit_limit_cents === null ? null : Number(cr.credit_limit_cents);
      const credit = {
        status: creditStatus(limit), limit_cents: limit, used_cents: Number(cr.used),
        available_cents: limit === null ? null : limit - Number(cr.used), set_at: cr.credit_set_at, can_set: await canSetCredit(c),
      };
      const receivables = await customerReceivables(c, id);
      const payment_risk = (await risksFor(c, [id])).get(id);
      return { ...row, credit, receivables, payment_risk, purchase_list: purchases, events, actions, leads, suggested_cycle: suggestedCycle(purchases.map((p) => p.purchased_on)) };
    });
  });

  app.patch('/carteira/customers/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = patchBody.parse(req.body);
    if (b.abcManual !== undefined && !atLeast(a.role, 'manager')) throw forbidden('Só o gestor fixa a curva ABC');
    return db.withAuth(a, async (c) => {
      const cur = await loadVisibleCustomer(c, id, true);
      const reasonChanged = b.delayReason !== undefined && b.delayReason !== cur.delay_reason;
      const r = await c.query(
        `UPDATE customers SET
            name = coalesce($2, name),
            cnpj = CASE WHEN $3::boolean THEN $4 ELSE cnpj END,
            email = CASE WHEN $5::boolean THEN $6 ELSE email END,
            phone = CASE WHEN $7::boolean THEN $8 ELSE phone END,
            cycle_days = coalesce($9, cycle_days),
            notes = CASE WHEN $10::boolean THEN $11 ELSE notes END,
            abc_manual = CASE WHEN $12::boolean THEN $13 ELSE abc_manual END,
            delay_reason = CASE WHEN $14::boolean THEN $15 ELSE delay_reason END,
            delay_note = CASE WHEN $14::boolean OR $16::boolean THEN $17 ELSE delay_note END,
            delay_reason_at = CASE WHEN $18::boolean THEN now() ELSE delay_reason_at END,
            state_registration = CASE WHEN $19::boolean THEN $20 ELSE state_registration END,
            mobile = CASE WHEN $21::boolean THEN $22 ELSE mobile END,
            updated_at = now()
          WHERE id = $1
          RETURNING id`,
        [id, b.name ?? null, b.cnpj !== undefined, b.cnpj ?? null, b.email !== undefined, b.email ?? null, b.phone !== undefined, b.phone ?? null,
          b.cycleDays ?? null, b.notes !== undefined, b.notes ?? null, b.abcManual !== undefined, b.abcManual ?? null,
          b.delayReason !== undefined, b.delayReason ?? null, b.delayNote !== undefined, b.delayNote ?? null, reasonChanged,
          b.stateRegistration !== undefined, b.stateRegistration ?? null, b.mobile !== undefined, b.mobile ?? null],
      ).catch((e) => {
        if (e?.code === '23505') throw conflict('Já existe um cliente com este CNPJ na base', 'duplicate_cnpj');
        throw e;
      });
      if (reasonChanged && b.delayReason) await event(c, a, id, 'delay_reason', { reason: b.delayReason, note: b.delayNote ?? null });
      if (b.cycleDays !== undefined && b.cycleDays !== cur.cycle_days) await event(c, a, id, 'cycle', { from: cur.cycle_days, to: b.cycleDays });
      if (b.abcManual !== undefined && b.abcManual !== cur.abc_manual) await event(c, a, id, 'abc', { to: b.abcManual });
      return r.rows[0];
    });
  });

  /** Transferência: só gestor. Histórico (compras, conversas, motivos) fica com o cliente. */
  app.post('/carteira/customers/:id/transfer', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = transferBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const cur = await loadVisibleCustomer(c, id, true);
      if (b.ownerId) await assertActiveUser(c, b.ownerId);
      if (cur.owner_id === b.ownerId) return { id, ownerId: b.ownerId };
      await c.query('UPDATE customers SET owner_id = $2, updated_at = now() WHERE id = $1', [id, b.ownerId]);
      // Tarefas automáticas abertas do cliente passam para o novo dono
      if (b.ownerId) {
        await c.query(`UPDATE activities SET assigned_to = $2 WHERE customer_id = $1 AND done_at IS NULL AND auto_key IS NOT NULL`, [id, b.ownerId]);
      }
      await event(c, a, id, 'transferred', { from: cur.owner_id, to: b.ownerId });
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'customer.transferred', targetType: 'customer', targetId: id, metadata: { from: cur.owner_id, to: b.ownerId }, ip: req.ip });
      return { id, ownerId: b.ownerId };
    });
  });

  /** Vendedor saiu: a carteira inteira vai em bloco para outra pessoa. */
  app.post('/carteira/transfer-all', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const b = transferAllBody.parse(req.body);
    if (b.fromUserId === b.toUserId) throw unprocessable('Escolha uma pessoa diferente', 'same_user');
    return db.withAuth(a, async (c) => {
      await assertActiveUser(c, b.toUserId);
      const moved = (await c.query(`UPDATE customers SET owner_id = $2, updated_at = now() WHERE owner_id = $1 RETURNING id`, [b.fromUserId, b.toUserId])).rows;
      if (moved.length) {
        await c.query(
          `UPDATE activities SET assigned_to = $2 WHERE customer_id = ANY($1::uuid[]) AND done_at IS NULL AND auto_key IS NOT NULL`,
          [moved.map((m) => m.id), b.toUserId],
        );
        await c.query(
          `INSERT INTO customer_events (tenant_id, customer_id, user_id, type, data)
           SELECT $1, unnest($2::uuid[]), $3, 'transferred', $4`,
          [a.tenantId, moved.map((m) => m.id), a.userId, JSON.stringify({ from: b.fromUserId, to: b.toUserId, bulk: true })],
        );
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'customer.transfer_all', metadata: { ...b, count: moved.length }, ip: req.ip });
      return { moved: moved.length };
    });
  });

  app.post('/carteira/customers/:id/purchases', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = purchaseBody.parse(req.body);
    const today = todaySP();
    if (b.purchasedOn > today) throw unprocessable('A data da compra não pode ser no futuro', 'future_date');
    const row = await db.withAuth(a, async (c) => {
      const cu = await loadVisibleCustomer(c, id);
      const r = await c.query(
        `INSERT INTO customer_purchases (tenant_id, customer_id, purchased_on, amount_cents, source, reference, seller_id, created_by)
         VALUES ($1,$2,$3,$4,'manual',$5,$6,$7)
         ON CONFLICT DO NOTHING
         RETURNING id, purchased_on::text AS purchased_on, amount_cents, source, reference`,
        [a.tenantId, id, b.purchasedOn, b.amountCents, b.reference, cu.owner_id ?? a.userId, a.userId],
      );
      if (!r.rows[0]) throw conflict('Este número de pedido/NF já está registrado para o cliente', 'duplicate_reference');
      // Cliente sem dono que voltou a comprar entra na carteira de quem registrou (gestor transfere se quiser)
      if (!cu.owner_id && !atLeast(a.role, 'manager')) await c.query('UPDATE customers SET owner_id = $2 WHERE id = $1', [id, a.userId]);
      await event(c, a, id, 'purchase', { purchaseId: r.rows[0].id, amountCents: b.amountCents, on: b.purchasedOn, reference: b.reference });
      await createPosVenda(c, a.tenantId, r.rows[0], { id, name: cu.name, owner_id: cu.owner_id ?? (atLeast(a.role, 'manager') ? null : a.userId) }, a.userId);
      return { ...r.rows[0], amount_cents: Number(r.rows[0].amount_cents) };
    });
    return reply.status(201).send(row);
  });

  /** Corrigir lançamento errado: só gestor, e só compra manual ou importada. */
  app.delete('/carteira/purchases/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      // Sem FOR UPDATE: a API não tem UPDATE nesta tabela (compra não se edita)
      const p = (await c.query('SELECT * FROM customer_purchases WHERE id = $1', [id])).rows[0];
      if (!p) throw notFound('Compra não encontrada');
      if (p.source !== 'manual' && p.source !== 'import') throw unprocessable('Compra de proposta aceita não é removida por aqui', 'not_manual');
      await c.query('DELETE FROM customer_purchases WHERE id = $1', [id]);
      await event(c, a, p.customer_id, 'purchase_removed', { amountCents: Number(p.amount_cents), reference: p.reference, source: p.source });
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'customer.purchase_removed', targetType: 'customer', targetId: p.customer_id, metadata: { purchaseId: id }, ip: req.ip });
      return { ok: true };
    });
  });

  /** Planilha do ERP (CSV): cnpj/cliente, data, valor, pedido/NF e (opcional) e-mail do vendedor. */
  app.post('/carteira/import', { preHandler: guard(deps, 'manager'), bodyLimit: 2_500_000 }, async (req) => {
    const a = authOf(req);
    const b = importBody.parse(req.body);
    const { rows, errors } = parsePurchasesCsv(b.csv, normalizeCnpj, isValidCnpj);
    if (rows.length > 20000) throw unprocessable('Máximo de 20.000 linhas por planilha', 'too_many_rows');
    const run = async (c: Client) => {
      const users = (await c.query(`SELECT id, lower(email) AS email FROM users WHERE active`)).rows as { id: string; email: string }[];
      const byEmail = new Map(users.map((u) => [u.email, u.id]));
      const today = todaySP();
      let createdCustomers = 0, inserted = 0, duplicates = 0;
      const out = [...errors];
      type Cu = { id: string; name: string; owner_id: string | null };
      const cache = new Map<string, Cu | null>();
      for (const row of rows) {
        if (row.date > today) { out.push({ line: row.line, error: 'Data no futuro' }); continue; }
        const sellerId = row.sellerEmail ? byEmail.get(row.sellerEmail) ?? null : null;
        if (row.sellerEmail && !sellerId) { out.push({ line: row.line, error: `Vendedor não encontrado: ${row.sellerEmail}` }); continue; }
        const k = row.cnpj ?? `nome:${row.name!.toLowerCase()}`;
        let cu: Cu | null | undefined = cache.get(k);
        if (cu === undefined) {
          cu = (row.cnpj
            ? (await c.query('SELECT id, name, owner_id FROM customers WHERE cnpj = $1', [row.cnpj])).rows[0]
            : (await c.query('SELECT id, name, owner_id FROM customers WHERE cnpj IS NULL AND lower(name) = lower($1) ORDER BY created_at LIMIT 1', [row.name])).rows[0]) ?? null;
          cache.set(k, cu ?? null);
        }
        if (!cu) {
          if (!row.name) { out.push({ line: row.line, error: 'Cliente novo sem nome: inclua a coluna "cliente"' }); continue; }
          if (b.dryRun) {
            cu = { id: `novo:${k}`, name: row.name, owner_id: sellerId };
          } else {
            const ins = await c.query(
              `INSERT INTO customers (tenant_id, name, cnpj, owner_id, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, owner_id`,
              [a.tenantId, row.name, row.cnpj, sellerId, a.userId],
            );
            cu = ins.rows[0];
            await event(c, a, cu!.id, 'created', { from: 'import', ownerId: sellerId });
          }
          cache.set(k, cu ?? null);
          createdCustomers++;
        }
        if (b.dryRun) {
          const dup = cu!.id.startsWith('novo:') ? 0 : (await c.query('SELECT 1 FROM customer_purchases WHERE customer_id = $1 AND reference = $2', [cu!.id, row.reference])).rowCount;
          if (dup) duplicates++; else inserted++;
          continue;
        }
        const r = await c.query(
          `INSERT INTO customer_purchases (tenant_id, customer_id, purchased_on, amount_cents, source, reference, seller_id, created_by)
           VALUES ($1,$2,$3,$4,'import',$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id, purchased_on::text AS purchased_on`,
          [a.tenantId, cu!.id, row.date, row.amountCents, row.reference, sellerId ?? cu!.owner_id, a.userId],
        );
        if (!r.rows[0]) { duplicates++; continue; }
        inserted++;
        await createPosVenda(c, a.tenantId, r.rows[0], cu!, a.userId);
      }
      if (!b.dryRun) await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'customer.import', metadata: { inserted, duplicates, createdCustomers, errors: out.length }, ip: req.ip });
      return { dryRun: b.dryRun, rows: rows.length, inserted, duplicates, createdCustomers, errors: out.slice(0, 200), errorCount: out.length };
    };
    return db.withAuth(a, run);
  });

  /** Leads ganhos ainda fora da carteira, agrupados por CNPJ. Mostra conflitos de dono. */
  app.get('/carteira/won-leads', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      const r = await c.query(
        `SELECT l.id, l.name, l.company, l.cnpj, l.owner_id, u.name AS owner_name, l.value_cents, l.closed_at,
                ex.id AS customer_id, ex.name AS customer_name, ex.owner_id AS customer_owner_id
           FROM leads l
           LEFT JOIN users u ON u.id = l.owner_id
           LEFT JOIN customers ex ON ex.cnpj = l.cnpj
          WHERE l.status = 'won' AND l.customer_id IS NULL
          ORDER BY l.cnpj NULLS LAST, l.closed_at`,
      );
      const groups = new Map<string, any>();
      for (const l of r.rows) {
        const key = l.cnpj ?? `lead:${l.id}`;
        const g = groups.get(key) ?? { key, cnpj: l.cnpj, name: l.company || l.name, existingCustomer: l.customer_id ? { id: l.customer_id, name: l.customer_name, ownerId: l.customer_owner_id } : null, leads: [], owners: [] as { id: string | null; name: string | null }[] };
        g.leads.push({ id: l.id, name: l.name, ownerId: l.owner_id, ownerName: l.owner_name, valueCents: Number(l.value_cents), closedAt: l.closed_at });
        if (!g.owners.some((o: any) => o.id === l.owner_id)) g.owners.push({ id: l.owner_id, name: l.owner_name });
        groups.set(key, g);
      }
      const list = [...groups.values()].map((g) => ({ ...g, conflict: !g.existingCustomer && g.owners.length > 1 }));
      return { groups: list, conflicts: list.filter((g) => g.conflict).length };
    });
  });

  /**
   * Traz os leads ganhos para a carteira. Conflito (mesmo CNPJ, donos diferentes) só
   * entra com o dono escolhido pelo gestor em `owners[cnpj]`; sem escolha, fica de fora.
   * Compras: proposta aceita do lead (ou, sem proposta, o valor e a data de fechamento do lead).
   */
  app.post('/carteira/won-leads', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const b = wonLeadsBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const leads = (await c.query(
        `SELECT l.id, l.name, l.company, l.cnpj, l.email, l.phone, l.owner_id, l.value_cents,
                ((coalesce(l.closed_at, l.updated_at)) AT TIME ZONE 'America/Sao_Paulo')::date::text AS closed_on,
                p.id AS proposal_id
           FROM leads l
           -- o lead pode ter mais de uma venda (migration 051): pega a primeira proposta aceita
           LEFT JOIN LATERAL (SELECT id FROM proposals WHERE lead_id = l.id AND status = 'accepted'
                               ORDER BY decided_at NULLS LAST, number LIMIT 1) p ON true
          WHERE l.status = 'won' AND l.customer_id IS NULL
          ORDER BY l.closed_at NULLS LAST`,
      )).rows;
      const byCnpj = new Map<string, Set<string | null>>();
      for (const l of leads) if (l.cnpj) byCnpj.set(l.cnpj, (byCnpj.get(l.cnpj) ?? new Set()).add(l.owner_id));
      for (const owner of Object.values(b.owners)) if (owner) await assertActiveUser(c, owner);
      let customers = 0, purchases = 0, skipped = 0;
      for (const l of leads) {
        let customerId: string | null = null;
        if (l.cnpj) customerId = (await c.query('SELECT id FROM customers WHERE cnpj = $1', [l.cnpj])).rows[0]?.id ?? null;
        if (!customerId) {
          const owners = l.cnpj ? byCnpj.get(l.cnpj)! : new Set([l.owner_id]);
          let owner: string | null = l.owner_id;
          if (owners.size > 1) {
            if (!(l.cnpj in b.owners)) { skipped++; continue; }
            owner = b.owners[l.cnpj];
          }
          const ins = await c.query(
            `INSERT INTO customers (tenant_id, name, cnpj, email, phone, owner_id, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
            [a.tenantId, (l.company || l.name).slice(0, 160), l.cnpj, l.email && l.email.length <= 200 ? l.email : null, l.phone ? String(l.phone).slice(0, 40) : null, owner, a.userId],
          );
          customerId = ins.rows[0].id;
          customers++;
          await event(c, a, customerId!, 'created', { from: 'won_lead', leadId: l.id, ownerId: owner });
        }
        await c.query('UPDATE leads SET customer_id = $2 WHERE id = $1 AND customer_id IS NULL', [l.id, customerId]);
        if (l.proposal_id) {
          const had = (await c.query('SELECT 1 FROM customer_purchases WHERE proposal_id = $1', [l.proposal_id])).rowCount;
          await c.query(`SELECT carteira_register_sale($1)`, [l.proposal_id]);
          if (!had) purchases++;
        } else {
          const r = await c.query(
            `INSERT INTO customer_purchases (tenant_id, customer_id, purchased_on, amount_cents, source, lead_id, seller_id, created_by)
             VALUES ($1,$2,$3,$4,'lead',$5,$6,$7) ON CONFLICT DO NOTHING`,
            [a.tenantId, customerId, l.closed_on, l.value_cents, l.id, l.owner_id, a.userId],
          );
          purchases += r.rowCount ?? 0;
        }
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'customer.from_won_leads', metadata: { customers, purchases, skipped }, ip: req.ip });
      return { customers, purchases, skipped };
    });
  });

  /** Saúde da carteira (gestor): indicadores do mês, faixas por vendedor e alertas. */
  app.get('/carteira/health', { preHandler: featureGuard(deps, 'carteira.saude') }, async (req) => {
    const a = authOf(req);
    const q = monthQuery.parse(req.query);
    const today = todaySP();
    const { month, start, next, prev } = monthRange(q.month, today);
    return db.withAuth(a, async (c) => {
      const rows = await loadCarteira(c, today);
      // Carteira ativa no início do mês: tinha dono e comprou nos 90 dias anteriores
      const m = (await c.query(
        `WITH active AS (
           SELECT cu.id, cu.owner_id FROM customers cu
            WHERE cu.owner_id IS NOT NULL
              AND EXISTS (SELECT 1 FROM customer_purchases p WHERE p.customer_id = cu.id AND p.purchased_on >= $1::date - 90 AND p.purchased_on < $1::date)),
         bought AS (SELECT DISTINCT customer_id FROM customer_purchases WHERE purchased_on >= $1::date AND purchased_on < $2::date),
         touched AS (
           SELECT act.customer_id FROM activities act
            WHERE act.customer_id IS NOT NULL AND act.done_at >= ($1::date::timestamp AT TIME ZONE 'America/Sao_Paulo')
              AND act.done_at < ($2::date::timestamp AT TIME ZONE 'America/Sao_Paulo')
           UNION
           SELECT l.customer_id FROM activities act JOIN leads l ON l.id = act.lead_id
            WHERE l.customer_id IS NOT NULL AND act.done_at >= ($1::date::timestamp AT TIME ZONE 'America/Sao_Paulo')
              AND act.done_at < ($2::date::timestamp AT TIME ZONE 'America/Sao_Paulo'))
         SELECT a.owner_id,
                count(*)::int AS active,
                count(*) FILTER (WHERE a.id IN (SELECT customer_id FROM bought))::int AS rebought,
                count(*) FILTER (WHERE a.id IN (SELECT customer_id FROM bought) OR a.id IN (SELECT customer_id FROM touched))::int AS activated
           FROM active a GROUP BY a.owner_id`,
        [start, next],
      )).rows;
      const delays = (await c.query(
        `SELECT cu.owner_id, grouping(cu.owner_id) AS total_row, avg(greatest(0, p.purchased_on - (prev.on_ + cu.cycle_days)))::float AS avg_delay, count(*)::int AS n
           FROM customer_purchases p
           JOIN customers cu ON cu.id = p.customer_id
           CROSS JOIN LATERAL (SELECT max(p2.purchased_on) AS on_ FROM customer_purchases p2
                                WHERE p2.customer_id = p.customer_id AND p2.purchased_on < p.purchased_on) prev
          WHERE p.purchased_on >= $1::date AND p.purchased_on < $2::date AND prev.on_ IS NOT NULL
          GROUP BY ROLLUP (cu.owner_id)`,
        [start, next],
      )).rows;
      const tickets = (await c.query(
        `SELECT round(avg(amount_cents) FILTER (WHERE purchased_on >= $1::date AND purchased_on < $2::date))::bigint AS cur,
                round(avg(amount_cents) FILTER (WHERE purchased_on >= $3::date AND purchased_on < $1::date))::bigint AS prev
           FROM customer_purchases WHERE purchased_on >= $3::date AND purchased_on < $2::date`,
        [start, next, prev],
      )).rows[0];
      const sellers = new Map<string | null, any>();
      const blank = (id: string | null, name: string | null) => ({
        ownerId: id, ownerName: name, total: 0,
        status: { nunca_comprou: 0, em_dia: 0, a_vencer: 0, atrasado: 0, inativo: 0 } as Record<string, number>,
        band: { ate29: 0, d30: 0, d60: 0, d90: 0 } as Record<string, number>,
        noAction: 0, active: 0, rebought: 0, activated: 0, avgDelayDays: null as number | null,
      });
      const alerts: { customerId: string; name: string; ownerName: string | null; kind: string; detail: string }[] = [];
      const reasons: Record<string, number> = {};
      for (const r of rows) {
        const s = sellers.get(r.owner_id) ?? blank(r.owner_id, r.owner_name);
        sellers.set(r.owner_id, s);
        s.total++;
        s.status[r.status]++;
        if (r.band) s.band[r.band]++;
        const inCarteira = r.owner_id && r.status !== 'inativo' && r.status !== 'nunca_comprou';
        if (inCarteira && !r.next_action_at) {
          s.noAction++;
          alerts.push({ customerId: r.id, name: r.name, ownerName: r.owner_name, kind: 'sem_acao', detail: 'Sem próxima ação agendada' });
        }
        if (r.band === 'd60') alerts.push({ customerId: r.id, name: r.name, ownerName: r.owner_name, kind: 'd60', detail: `${r.idleDays} dias sem comprar` });
        if (r.status === 'atrasado' && r.daysToNext !== null && -r.daysToNext > RISCO_GESTOR_DIAS) {
          alerts.push({ customerId: r.id, name: r.name, ownerName: r.owner_name, kind: 'risco', detail: `Em risco há ${-r.daysToNext} dias` });
        }
        if ((r.status === 'atrasado' || r.band === 'd30' || r.band === 'd60') && r.delay_reason) reasons[r.delay_reason] = (reasons[r.delay_reason] ?? 0) + 1;
      }
      for (const x of m) {
        const s = sellers.get(x.owner_id);
        if (s) Object.assign(s, { active: x.active, rebought: x.rebought, activated: x.activated });
      }
      for (const d of delays) if (!d.total_row && d.owner_id && sellers.get(d.owner_id)) sellers.get(d.owner_id).avgDelayDays = Math.round(d.avg_delay * 10) / 10;
      const totalRow = delays.find((d) => d.total_row === 1);
      const sum = (k: 'active' | 'rebought' | 'activated') => m.reduce((t, x) => t + x[k], 0);
      const active = sum('active');
      const owned = rows.filter((r) => r.owner_id);
      return {
        month,
        totals: {
          customers: rows.length,
          unowned: rows.filter((r) => !r.owner_id).length,
          active,
          rebuyRate: active ? sum('rebought') / active : null,
          activatedRate: active ? sum('activated') / active : null,
          avgDelayDays: totalRow ? Math.round(totalRow.avg_delay * 10) / 10 : null,
          ticketCents: tickets?.cur === null || tickets?.cur === undefined ? null : Number(tickets.cur),
          ticketPrevCents: tickets?.prev === null || tickets?.prev === undefined ? null : Number(tickets.prev),
          atRisk: owned.filter((r) => r.status === 'atrasado').length,
          noAction: owned.filter((r) => r.status !== 'inativo' && r.status !== 'nunca_comprou' && !r.next_action_at).length,
          reasons: Object.entries(reasons).map(([k, n]) => ({ reason: k, label: DELAY_REASONS[k as keyof typeof DELAY_REASONS] ?? k, n })).sort((x, y) => y.n - x.n),
        },
        sellers: [...sellers.values()].filter((s) => s.ownerId).sort((x, y) => (x.ownerName ?? '').localeCompare(y.ownerName ?? '')),
        alerts: alerts.slice(0, 300),
      };
    });
  });
}
