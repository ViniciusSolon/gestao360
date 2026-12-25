import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ORIGIN, call, cookieOf, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { addDays, todaySP } from '../src/lib/carteira.js';
import { parseCondition, splitCents } from '../src/modules/receivables.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

/** Proposta aceita (vira pedido). Preço "quebrado" para testar a divisão dos centavos. */
async function sale(s: Session, leadId: string, priceCents = 700001, seller: Session = s) {
  const prod = await createProduct(t.app, s, { priceCents });
  const p = (await call(t.app, seller, 'POST', '/api/proposals', { leadId, items: [{ productId: prod.id, quantity: 1 }] }, { 'idempotency-key': randomUUID() })).json();
  expect((await call(t.app, seller, 'POST', `/api/proposals/${p.id}/send`)).statusCode).toBe(200);
  const r = await call(t.app, seller, 'POST', `/api/proposals/${p.id}/accept`);
  expect(r.statusCode, r.body).toBe(200);
  const orders = (await call(t.app, s, 'GET', '/api/orders')).json() as any[];
  const o = orders.find((x) => x.proposal_id === p.id);
  return { orderId: o.id as string, total: Number(p.total_cents), proposalId: p.id as string };
}
const gen = (s: Session, orderId: string, condition: string, baseDate?: string) =>
  call(t.app, s, 'POST', `/api/orders/${orderId}/receivables`, { condition, ...(baseDate ? { baseDate } : {}) });
const list = async (s: Session, qs = '') => {
  const r = await call(t.app, s, 'GET', `/api/receivables${qs}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
};
const pay = (s: Session, id: string, amountCents: number, paidOn?: string) =>
  call(t.app, s, 'POST', `/api/receivables/${id}/payments`, { amountCents, ...(paidOn ? { paidOn } : {}) });
const customerOf = async (s: Session) => ((await call(t.app, s, 'GET', '/api/gestao/customers')).json().customers[0]);

async function userWithProfile(owner: Session, profileName: string, role: 'manager' | 'admin' | 'seller') {
  const prof = (await call(t.app, owner, 'POST', '/api/profiles', { name: profileName, role })).json();
  const email = `${randomUUID().slice(0, 8)}@exemplo.com`;
  const r = await call(t.app, owner, 'POST', '/api/users', { email, name: profileName, profileId: prof.id });
  expect(r.statusCode, r.body).toBe(201);
  const token = new URL(r.json().url).searchParams.get('token')!;
  const acc = await t.app.inject({ method: 'POST', url: '/api/auth/accept-invite', headers: { origin: ORIGIN }, payload: { token, password: 'senha-forte-123' } });
  expect(acc.statusCode, acc.body).toBe(201);
  const me = await t.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieOf(acc) } });
  return { profileId: prof.id as string, session: { cookie: cookieOf(acc), tenantId: owner.tenantId, userId: me.json().user.id } as Session };
}

describe('Condição de pagamento e divisão dos valores', () => {
  it('lê 30/60/90, "à vista" e entrada; recusa prazos fora de ordem', () => {
    expect(parseCondition('30/60/90')).toEqual([30, 60, 90]);
    expect(parseCondition('30, 60 e 90 dias')).toEqual([30, 60, 90]);
    expect(parseCondition('0/30')).toEqual([0, 30]);
    expect(parseCondition('À vista')).toEqual([0]);
    expect(parseCondition('60/30')).toBeNull();
    expect(parseCondition('combinar')).toBeNull();
    expect(parseCondition('')).toBeNull();
  });
  it('as parcelas somam o total e os centavos que sobram vão nas primeiras', () => {
    expect(splitCents(700001, 3)).toEqual([233334, 233334, 233333]);
    expect(splitCents(100, 3).reduce((a, b) => a + b, 0)).toBe(100);
  });
});

describe('Títulos a receber (Financeiro › Receitas)', () => {
  it('pedido gera parcelas 30/60/90 a partir da data do pedido; não gera duas vezes', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s, { name: 'Atacado Norte' });
    const { orderId, total } = await sale(s, lead.id);
    const r = await gen(s, orderId, '30/60/90');
    expect(r.statusCode, r.body).toBe(201);
    const rows = r.json();
    const today = todaySP();
    expect(rows.map((x: any) => x.due_date)).toEqual([addDays(today, 30), addDays(today, 60), addDays(today, 90)]);
    expect(rows.map((x: any) => x.amount_cents)).toEqual(splitCents(total, 3));
    expect(rows.reduce((a: number, x: any) => a + x.amount_cents, 0)).toBe(total);
    expect(rows.every((x: any) => x.situation === 'open' && x.paid_cents === 0 && x.installments === 3)).toBe(true);
    expect(rows.map((x: any) => x.number)).toEqual([1, 2, 3]);

    const again = await gen(s, orderId, '30');
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe('already_generated');
    expect((await gen(s, orderId, 'quando puder')).statusCode).toBe(422);

    const l = await list(s);
    expect(l.rows).toHaveLength(3);
    expect(l.totals).toMatchObject({ open_cents: total, overdue_cents: 0, received_month_cents: 0 });
    const [o] = (await call(t.app, s, 'GET', '/api/orders')).json();
    expect(o).toMatchObject({ receivables_count: 3, receivables_overdue: 0 });
  });

  it('baixa parcial e total; o recebido volta para o crédito disponível', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s, { name: 'Loja Centro' });
    const { orderId, total } = await sale(s, lead.id);
    const [p1, p2] = (await gen(s, orderId, '0/30')).json();
    const cu = await customerOf(s);
    expect((await call(t.app, s, 'PUT', `/api/gestao/customers/${cu.id}/credit`, { creditCents: 2_000_000 })).statusCode).toBe(200);
    expect((await customerOf(s)).credit_used_cents).toBe(total);

    // parcial
    const part = await pay(s, p1.id, 1000);
    expect(part.statusCode, part.body).toBe(201);
    expect(part.json()).toMatchObject({ status: 'open', paid_cents: 1000, paid_on: todaySP() });
    expect((await customerOf(s)).credit_used_cents).toBe(total - 1000);
    // mais que o saldo: recusado e nada muda
    const over = await pay(s, p1.id, p1.amount_cents);
    expect(over.statusCode).toBe(422);
    // data no futuro: recusado
    expect((await pay(s, p1.id, 10, addDays(todaySP(), 1))).statusCode).toBe(422);
    // quita o resto
    const rest = await pay(s, p1.id, p1.amount_cents - 1000);
    expect(rest.json()).toMatchObject({ status: 'paid', paid_cents: p1.amount_cents });
    // parcela paga não recebe outra baixa
    expect((await pay(s, p1.id, 1)).statusCode).toBe(409);

    const l = await list(s);
    expect(l.rows.find((x: any) => x.id === p1.id)).toMatchObject({ situation: 'paid', open_cents: 0 });
    expect(l.totals).toMatchObject({ open_cents: p2.amount_cents, received_month_cents: p1.amount_cents });
    expect((await customerOf(s))).toMatchObject({ credit_used_cents: p2.amount_cents, credit_available_cents: 2_000_000 - p2.amount_cents });
    expect((await list(s, '?situation=paid')).rows.map((x: any) => x.id)).toEqual([p1.id]);
  });

  it('parcela vencida é calculada pela data: aparece como vencida, nos totais, no pedido e na ficha do cliente', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s, { name: 'Distribuidora Leste' });
    const { orderId } = await sale(s, lead.id);
    const base = addDays(todaySP(), -45);
    const rows = (await gen(s, orderId, '30/60/90', base)).json();
    // 30 dias depois da base já passou; 60 e 90 ainda não
    expect(rows.map((x: any) => x.situation)).toEqual(['overdue', 'open', 'open']);
    expect(rows[0]).toMatchObject({ status: 'open', days_late: 15 });

    const l = await list(s);
    expect(l.rows[0].id).toBe(rows[0].id); // vencidas primeiro
    expect(l.totals).toMatchObject({ overdue_cents: rows[0].amount_cents, overdue_count: 1, open_cents: rows[1].amount_cents + rows[2].amount_cents });
    expect((await list(s, '?situation=overdue')).rows.map((x: any) => x.id)).toEqual([rows[0].id]);
    expect((await list(s, '?situation=open')).rows).toHaveLength(2);
    // filtro por período de vencimento
    expect((await list(s, `?from=${addDays(todaySP(), 1)}&to=${addDays(todaySP(), 20)}`)).rows.map((x: any) => x.id)).toEqual([rows[1].id]);

    const [o] = (await call(t.app, s, 'GET', '/api/orders')).json();
    expect(o.receivables_overdue).toBe(1);
    const det = (await call(t.app, s, 'GET', `/api/carteira/customers/${rows[0].customer_id}`)).json();
    expect(det.receivables).toMatchObject({ overdue_count: 1, overdue_cents: rows[0].amount_cents });
    expect(det.receivables.rows).toHaveLength(3);

    // pagou a vencida: sai do atraso (a situação não fica gravada como vencida)
    await pay(s, rows[0].id, rows[0].amount_cents);
    const det2 = (await call(t.app, s, 'GET', `/api/carteira/customers/${rows[0].customer_id}`)).json();
    expect(det2.receivables.overdue_count).toBe(0);
    expect(det2.receivables.rows[0].situation).toBe('paid');
  });

  it('cancelar parcela libera o crédito e permite gerar de novo, sem cobrar de novo o que já foi pago', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s, { name: 'Mercado Sul' });
    const { orderId, total } = await sale(s, lead.id);
    const rows = (await gen(s, orderId, '30/60')).json();
    await pay(s, rows[0].id, 500);
    for (const r of rows) expect((await call(t.app, s, 'POST', `/api/receivables/${r.id}/cancel`)).statusCode).toBe(200);
    expect((await call(t.app, s, 'POST', `/api/receivables/${rows[0].id}/cancel`)).statusCode).toBe(409);
    expect((await customerOf(s)).credit_used_cents).toBe(0);
    expect((await list(s, '?situation=canceled')).rows).toHaveLength(2);
    const again = await gen(s, orderId, 'à vista');
    expect(again.statusCode, again.body).toBe(201);
    expect(again.json()[0]).toMatchObject({ amount_cents: total - 500, number: 1, installments: 1, due_date: todaySP() });
    expect((await customerOf(s)).credit_used_cents).toBe(total - 500);
  });

  it('isolamento entre empresas (RLS): outra empresa não vê nem dá baixa', async () => {
    const s = await signup(t.app);
    const other = await signup(t.app);
    const lead = await createLead(t.app, s, { name: 'Cliente A' });
    const { orderId } = await sale(s, lead.id);
    const [p1] = (await gen(s, orderId, '30')).json();

    expect((await list(other)).rows).toHaveLength(0);
    expect((await list(other, `?orderId=${orderId}`)).rows).toHaveLength(0);
    expect((await pay(other, p1.id, 100)).statusCode).toBe(404);
    expect((await call(t.app, other, 'POST', `/api/receivables/${p1.id}/cancel`)).statusCode).toBe(404);
    expect((await gen(other, orderId, '30')).statusCode).toBe(404);
    // direto no banco, com a credencial do app
    const ownerOther = { tenantId: other.tenantId, userId: other.userId, role: 'owner' } as any;
    expect((await t.db.withAuth(ownerOther, (c) => c.query('SELECT id FROM receivables'))).rowCount).toBe(0);
    await expect(t.db.withAuth(ownerOther, (c) => c.query('SELECT * FROM receivable_settle($1, 1, current_date, null)', [p1.id]))).rejects.toThrow(/não encontrada/);
    await expect(t.db.withAuth(ownerOther, (c) => c.query(
      `INSERT INTO receivables (tenant_id, order_id, customer_id, number, installments, due_date, amount_cents)
       SELECT $1, order_id, customer_id, 9, 9, current_date, 1 FROM receivables`, [s.tenantId]))).resolves.toMatchObject({ rowCount: 0 });
    await expect(t.db.withAuth(ownerOther, (c) => c.query(
      `INSERT INTO receivables (tenant_id, order_id, customer_id, number, installments, due_date, amount_cents) VALUES ($1, $2, $3, 9, 9, current_date, 1)`,
      [s.tenantId, orderId, p1.customer_id]))).rejects.toThrow(/row-level security/);
    // e nem o dono da empresa altera a parcela direto: só pelas funções
    const ownerS = { tenantId: s.tenantId, userId: s.userId, role: 'owner' } as any;
    await expect(t.db.withAuth(ownerS, (c) => c.query("UPDATE receivables SET status = 'paid', paid_cents = amount_cents"))).rejects.toThrow(/permission denied/);
    expect((await list(s)).rows[0]).toMatchObject({ situation: 'open', paid_cents: 0 });
  });

  it('permissão por cargo: só o financeiro dá baixa; vendedor não acessa Receitas e vê só as parcelas dos pedidos dele', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const fin = await userWithProfile(s, 'Financeiro', 'manager');
    const ger = await userWithProfile(s, 'Gerente Comercial', 'manager');
    const vend = await userWithProfile(s, 'Vendedor Externo A', 'seller');
    const vend2 = await userWithProfile(s, 'Vendedor Externo B', 'seller');
    const lead = await createLead(t.app, vend.session, { name: 'Cliente do vendedor' });
    const { orderId } = await sale(s, lead.id, 50000, vend.session);
    const lead2 = await createLead(t.app, s, { name: 'Cliente da dona' });
    const o2 = await sale(s, lead2.id);

    // vendedor não gera parcelas nem abre Receitas
    expect((await gen(vend.session, orderId, '30')).statusCode).toBe(403);
    expect((await call(t.app, vend.session, 'GET', '/api/receivables')).statusCode).toBe(403);
    // gerente gera
    const [p1] = (await gen(ger.session, orderId, '30')).json();
    const [p2] = (await gen(ger.session, o2.orderId, '30')).json();

    // gerente sem o cargo do financeiro: vê, mas não dá baixa nem cancela
    const gl = await list(ger.session);
    expect(gl.canSettle).toBe(false);
    expect(gl.rows).toHaveLength(2);
    const neg = await pay(ger.session, p1.id, 100);
    expect(neg.statusCode).toBe(403);
    expect(neg.json().message).toContain('Gestão de acesso');
    expect((await call(t.app, ger.session, 'POST', `/api/receivables/${p1.id}/cancel`)).statusCode).toBe(403);
    // o banco recusa mesmo chamado direto
    await expect(t.db.withAuth({ tenantId: s.tenantId, userId: ger.session.userId, role: 'manager' } as any,
      (c) => c.query('SELECT * FROM receivable_settle($1, 100, current_date, null)', [p1.id]))).rejects.toThrow(/permissão/);
    await expect(t.db.withAuth({ tenantId: s.tenantId, userId: ger.session.userId, role: 'manager' } as any,
      (c) => c.query('SELECT receivable_cancel($1)', [p1.id]))).rejects.toThrow(/permissão/);

    // cargo Financeiro liberado em Gestão de acesso (mesma lista de quem libera crédito)
    expect((await call(t.app, s, 'PUT', '/api/access/credit-approvers', { profileIds: [fin.profileId] })).statusCode).toBe(200);
    expect((await list(fin.session)).canSettle).toBe(true);
    expect((await pay(fin.session, p1.id, 100)).statusCode).toBe(201);
    expect((await pay(ger.session, p1.id, 100)).statusCode).toBe(403);

    // vendedor vê na ficha do cliente só as parcelas dos pedidos dele
    const det = (await call(t.app, vend.session, 'GET', `/api/carteira/customers/${p1.customer_id}`)).json();
    expect(det.receivables.rows.map((x: any) => x.id)).toEqual([p1.id]);
    expect(det.receivables.rows[0].paid_cents).toBe(100);
    const vendDb = { tenantId: s.tenantId, userId: vend2.session.userId, role: 'seller' } as any;
    expect((await t.db.withAuth(vendDb, (c) => c.query('SELECT id FROM receivables'))).rowCount).toBe(0);
    expect((await t.db.withAuth(vendDb, (c) => c.query('SELECT id FROM receivable_payments'))).rowCount).toBe(0);
    const vend1Db = { tenantId: s.tenantId, userId: vend.session.userId, role: 'seller' } as any;
    expect((await t.db.withAuth(vend1Db, (c) => c.query('SELECT id FROM receivables'))).rows.map((r) => r.id)).toEqual([p1.id]);
    expect(p2.id).not.toBe(p1.id);
  });
});
