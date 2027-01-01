import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { addDays, todaySP } from '../src/lib/carteira.js';
import { ORIGIN, call, cookieOf, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

/** Proposta com `qty` unidades, enviada e aceita (vira pedido e compra faturada na Carteira). */
async function sale(s: Session, leadId: string, qty = 1) {
  const prod = await createProduct(t.app, s);
  const p = (await call(t.app, s, 'POST', '/api/proposals', { leadId, items: [{ productId: prod.id, quantity: qty }] }, { 'idempotency-key': randomUUID() })).json();
  expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`)).statusCode).toBe(200);
  const r = await call(t.app, s, 'POST', `/api/proposals/${p.id}/accept`);
  expect(r.statusCode, r.body).toBe(200);
  return { id: p.id as string, number: Number(p.number), total_cents: Number(p.total_cents) };
}
const orders = async (s: Session) => (await call(t.app, s, 'GET', '/api/orders')).json() as any[];
const orderOf = async (s: Session, proposalId: string) => (await orders(s)).find((o) => o.proposal_id === proposalId);
const stage = async (s: Session, name: string) => (await call(t.app, s, 'POST', '/api/order-stages', { name })).json();
const setCredit = (s: Session, id: string, creditCents: number) => call(t.app, s, 'PUT', `/api/gestao/customers/${id}/credit`, { creditCents });
const move = (s: Session, orderId: string, stageId: string) => call(t.app, s, 'POST', `/api/orders/${orderId}/stage`, { stageId });
const analysis = async (s: Session, id: string) => {
  const r = await call(t.app, s, 'GET', `/api/gestao/customers/${id}/credit-analysis`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
};
const purchase = (s: Session, customerId: string, daysAgo: number, amountCents: number) =>
  call(t.app, s, 'POST', `/api/carteira/customers/${customerId}/purchases`, { purchasedOn: addDays(todaySP(), -daysAgo), amountCents, reference: `NF ${randomUUID().slice(0, 6)}` });
const newCustomer = async (s: Session, name: string) => {
  const r = await call(t.app, s, 'POST', '/api/carteira/customers', { name });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().id as string;
};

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

describe('Análise de crédito do cliente: métricas e concentração', () => {
  it('faturamento total e de 12 meses, maior venda, últimos 2 meses, ticket médio e última compra', async () => {
    const s = await signup(t.app);
    const cid = await newCustomer(s, 'Atacado Sul');
    // compras faturadas em datas diferentes (mesma base da Carteira)
    for (const [days, cents] of [[500, 3_218_200], [200, 100_000], [80, 50_000], [40, 20_000], [10, 30_000]] as const) {
      expect((await purchase(s, cid, days, cents)).statusCode).toBe(201);
    }
    const a = await analysis(s, cid);
    expect(a.customer).toMatchObject({ id: cid, name: 'Atacado Sul' });
    expect(a.metrics).toMatchObject({
      total_cents: 3_218_200 + 100_000 + 50_000 + 20_000 + 30_000,
      last_12m_cents: 100_000 + 50_000 + 20_000 + 30_000,
      largest_cents: 3_218_200,
      largest_on: addDays(todaySP(), -500),
      last_2m_cents: 20_000 + 30_000,
      last_2m_count: 2,
      ticket_avg_cents: Math.round((3_218_200 + 100_000 + 50_000 + 20_000 + 30_000) / 5),
      // ticket de 3 meses e última compra: o mesmo cálculo da Carteira
      ticket_3m_cents: Math.round((50_000 + 20_000 + 30_000) / 3),
      purchases: 5,
      last_on: addDays(todaySP(), -10),
      last_cents: 30_000,
    });
    const cart = (await call(t.app, s, 'GET', `/api/carteira/customers/${cid}`)).json();
    expect(a.metrics.ticket_3m_cents).toBe(cart.ticket_3m);
    expect(a.metrics.last_on).toBe(cart.last_on);
  });

  it('cliente sem compras: métricas zeradas, sem maior venda e sem percentual', async () => {
    const s = await signup(t.app);
    const cid = await newCustomer(s, 'Novo');
    const a = await analysis(s, cid);
    expect(a.metrics).toMatchObject({ total_cents: 0, last_12m_cents: 0, largest_cents: null, last_2m_cents: 0, ticket_avg_cents: null, last_on: null, purchases: 0 });
    expect(a.concentration).toMatchObject({ company_total_cents: 0, pct_12m: null, pct_total: null });
    expect(a.negative).toBeNull();
  });

  it('concentração: quanto o cliente representa do faturamento da empresa (só da própria empresa)', async () => {
    const s = await signup(t.app);
    const a1 = await newCustomer(s, 'Grande');
    const a2 = await newCustomer(s, 'Pequeno');
    await purchase(s, a1, 30, 75_000);
    await purchase(s, a2, 30, 25_000);
    await purchase(s, a1, 400, 100_000); // fora dos 12 meses
    // outra empresa fatura muito mais e não entra na conta
    const other = await signup(t.app);
    await purchase(other, await newCustomer(other, 'De fora'), 5, 9_999_999);

    const r = await analysis(s, a1);
    expect(r.concentration).toMatchObject({ company_12m_cents: 100_000, company_total_cents: 200_000, pct_12m: 75, pct_total: 87.5 });
    const r2 = await analysis(s, a2);
    expect(r2.concentration).toMatchObject({ pct_12m: 25, pct_total: 12.5 });
  });

  it('vê quem vê Cadastros › Clientes: vendedor não abre; outra empresa não acha; gestor sem cargo de crédito vê sem poder definir', async () => {
    const s = await signup(t.app);
    const cid = await newCustomer(s, 'Cliente Z');
    const vend = await userWithProfile(s, 'Vendedor Externo', 'seller');
    expect((await call(t.app, vend.session, 'GET', `/api/gestao/customers/${cid}/credit-analysis`)).statusCode).toBe(403);
    const other = await signup(t.app);
    expect((await call(t.app, other, 'GET', `/api/gestao/customers/${cid}/credit-analysis`)).statusCode).toBe(404);
    expect((await call(t.app, s, 'GET', `/api/gestao/customers/${randomUUID()}/credit-analysis`)).statusCode).toBe(404);
    const ger = await userWithProfile(s, 'Gerente Comercial', 'manager');
    const a = await analysis(ger.session, cid);
    expect(a.canSetCredit).toBe(false);
    expect((await analysis(s, cid)).canSetCredit).toBe(true);
  });
});

describe('Saldo negativo explicado (trilha da liberação do pedido)', () => {
  it('pedido liberado sem crédito: mostra o pedido, quem liberou e quando', async () => {
    const s = await signup(t.app, { name: 'Fulana Financeiro' });
    const a = await stage(s, 'Análise de crédito');
    const b = await stage(s, 'Separação');
    const lead = await createLead(t.app, s, { name: 'Loja Centro' });
    const p = await sale(s, lead.id, 2);
    const o = await orderOf(s, p.id);
    expect((await setCredit(s, o.customer_id, 0)).statusCode).toBe(200);

    // ainda na 1ª fase: crédito não liberado e o pedido já conta no usado
    let r = await analysis(s, o.customer_id);
    expect(r.credit).toMatchObject({ status: 'blocked', limit_cents: 0, used_cents: p.total_cents, available_cents: -p.total_cents });
    expect(r.negative.over_cents).toBe(p.total_cents);
    expect(r.negative.causes).toEqual([expect.objectContaining({ type: 'pending', order: expect.objectContaining({ number: p.number, in_first_stage: true, release: null }) })]);

    const before = Date.now();
    expect((await move(s, o.id, b.id)).statusCode).toBe(200);
    // voltar e avançar de novo não regrava a liberação
    expect((await move(s, o.id, a.id)).statusCode).toBe(200);
    expect((await move(s, o.id, b.id)).statusCode).toBe(200);

    r = await analysis(s, o.customer_id);
    expect(r.negative.over_cents).toBe(p.total_cents);
    expect(r.negative.causes).toHaveLength(1);
    const c = r.negative.causes[0];
    expect(c).toMatchObject({
      type: 'release',
      order: {
        order_id: o.id, number: p.number, open_cents: p.total_cents, in_first_stage: false,
        release: { source: 'trail', kind: 'no_credit', by_name: 'Fulana Financeiro', limit_cents: 0, available_cents: -p.total_cents },
      },
    });
    const at = new Date(c.order.release.at).getTime();
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(Date.now() + 1000);
    // o histórico traz a liberação e a definição do crédito
    expect(r.history.map((h: any) => h.type).sort()).toEqual(['credit_set', 'release']);
    const rows = (await t.db.platform.query('SELECT * FROM credit_releases WHERE order_id = $1', [o.id])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ released_by: s.userId, kind: 'no_credit', stage_name: 'Separação' });
  });

  it('pedido liberado acima do crédito e pedido que coube: só o que passou do limite explica o negativo', async () => {
    const s = await signup(t.app);
    await stage(s, 'Análise de crédito');
    const b = await stage(s, 'Separação');
    const fin = await userWithProfile(s, 'Financeiro', 'manager');
    const lead = await createLead(t.app, s, { name: 'Distribuidora Leste' });
    const p1 = await sale(s, lead.id, 1);
    const o1 = await orderOf(s, p1.id);
    expect((await setCredit(s, o1.customer_id, p1.total_cents + 500)).statusCode).toBe(200);
    expect((await move(s, o1.id, b.id)).statusCode).toBe(200); // coube no crédito
    const p2 = await sale(s, lead.id, 2);
    const o2 = await orderOf(s, p2.id);
    expect((await move(fin.session, o2.id, b.id)).statusCode).toBe(200); // passou do crédito

    const r = await analysis(s, o1.customer_id);
    expect(r.credit.available_cents).toBe(500 - p2.total_cents);
    expect(r.negative.over_cents).toBe(p2.total_cents - 500);
    expect(r.negative.causes).toEqual([
      expect.objectContaining({
        type: 'release',
        order: expect.objectContaining({
          number: p2.number,
          release: expect.objectContaining({ kind: 'over_limit', by_name: 'Financeiro', limit_cents: p1.total_cents + 500, available_cents: 500 - p2.total_cents }),
        }),
      }),
    ]);
    const first = r.orders.find((x: any) => x.order_id === o1.id);
    expect(first.release).toMatchObject({ kind: 'within', available_cents: 500 });
  });

  it('crédito reduzido depois dos pedidos: o negativo mostra quem reduziu, de quanto para quanto', async () => {
    const s = await signup(t.app, { name: 'Dona' });
    await stage(s, 'Análise de crédito');
    const b = await stage(s, 'Separação');
    const lead = await createLead(t.app, s, { name: 'Mercado Oeste' });
    const p = await sale(s, lead.id, 1);
    const o = await orderOf(s, p.id);
    expect((await setCredit(s, o.customer_id, p.total_cents * 2)).statusCode).toBe(200);
    expect((await move(s, o.id, b.id)).statusCode).toBe(200);
    expect((await analysis(s, o.customer_id)).negative).toBeNull();
    expect((await setCredit(s, o.customer_id, 100)).statusCode).toBe(200);

    const r = await analysis(s, o.customer_id);
    expect(r.negative.over_cents).toBe(p.total_cents - 100);
    expect(r.negative.causes).toEqual([
      expect.objectContaining({ type: 'credit_reduced', from_cents: p.total_cents * 2, to_cents: 100, by_name: 'Dona' }),
    ]);
  });

  it('pedido liberado antes da trilha: usa o histórico de fases para dizer quem e quando', async () => {
    const s = await signup(t.app, { name: 'Dona Antiga' });
    await stage(s, 'Análise de crédito');
    const b = await stage(s, 'Separação');
    const lead = await createLead(t.app, s, { name: 'Cliente Antigo' });
    const p = await sale(s, lead.id, 1);
    const o = await orderOf(s, p.id);
    expect((await setCredit(s, o.customer_id, 0)).statusCode).toBe(200);
    expect((await move(s, o.id, b.id)).statusCode).toBe(200);
    // simula um pedido liberado antes da migration 072 (sem linha na trilha): só o dono do schema apaga
    const owner = new pg.Client({ connectionString: inject('dbUrls').owner });
    await owner.connect();
    try { await owner.query('DELETE FROM credit_releases WHERE order_id = $1', [o.id]); } finally { await owner.end(); }

    const r = await analysis(s, o.customer_id);
    expect(r.negative.causes).toEqual([
      expect.objectContaining({ type: 'release', order: expect.objectContaining({ number: p.number, release: expect.objectContaining({ source: 'history', by_name: 'Dona Antiga', kind: null }) }) }),
    ]);
  });

  it('a trilha é só de inserção e em nome de quem está logado (o banco garante)', async () => {
    const s = await signup(t.app);
    await stage(s, 'Análise de crédito');
    const b = await stage(s, 'Separação');
    const ger = await userWithProfile(s, 'Gerente Regional', 'manager');
    const lead = await createLead(t.app, s, { name: 'Cliente T' });
    const p = await sale(s, lead.id, 1);
    const o = await orderOf(s, p.id);
    await setCredit(s, o.customer_id, 0);
    expect((await move(s, o.id, b.id)).statusCode).toBe(200);
    const auth = { tenantId: s.tenantId, userId: s.userId, role: 'owner' } as any;
    await expect(t.db.withAuth(auth, (c) => c.query('UPDATE credit_releases SET kind = $1', ['within']))).rejects.toThrow(/permission denied/);
    await expect(t.db.withAuth(auth, (c) => c.query('DELETE FROM credit_releases'))).rejects.toThrow(/permission denied/);
    // não dá para registrar a liberação em nome de outra pessoa
    const p2 = await sale(s, lead.id, 1);
    const o2 = await orderOf(s, p2.id);
    await expect(t.db.withAuth(auth, (c) => c.query(
      `INSERT INTO credit_releases (tenant_id, order_id, customer_id, released_by, kind, limit_cents, used_cents, order_total_cents)
       VALUES ($1, $2, $3, $4, 'within', 0, 0, 0)`, [s.tenantId, o2.id, o2.customer_id, ger.session.userId],
    ))).rejects.toThrow(/row-level security/);
    // outra empresa não enxerga a trilha
    const other = await signup(t.app);
    const seen = await t.db.withAuth({ tenantId: other.tenantId, userId: other.userId, role: 'owner' } as any, (c) => c.query('SELECT * FROM credit_releases'));
    expect(seen.rowCount).toBe(0);
  });
});
