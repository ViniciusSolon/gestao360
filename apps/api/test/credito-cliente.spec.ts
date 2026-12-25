import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ORIGIN, call, cookieOf, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

/** Proposta com `qty` unidades, enviada e aceita (vira pedido). */
async function sale(s: Session, leadId: string, qty = 1) {
  const prod = await createProduct(t.app, s);
  const p = (await call(t.app, s, 'POST', '/api/proposals', { leadId, items: [{ productId: prod.id, quantity: qty }] }, { 'idempotency-key': randomUUID() })).json();
  expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`)).statusCode).toBe(200);
  const r = await call(t.app, s, 'POST', `/api/proposals/${p.id}/accept`);
  expect(r.statusCode, r.body).toBe(200);
  return { ...p, total_cents: Number(p.total_cents) } as { id: string; total_cents: number; number: number };
}
const orders = async (s: Session) => (await call(t.app, s, 'GET', '/api/orders')).json() as any[];
const stage = async (s: Session, name: string) => (await call(t.app, s, 'POST', '/api/order-stages', { name })).json();
const customers = async (s: Session) => (await call(t.app, s, 'GET', '/api/gestao/customers')).json();
const setCredit = (s: Session, id: string, creditCents: number) => call(t.app, s, 'PUT', `/api/gestao/customers/${id}/credit`, { creditCents });

/** Usuário novo com um perfil (cargo) da empresa, já logado. */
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

describe('Crédito do cliente (Cadastros › Clientes e Pedidos)', () => {
  it('lead que vira pedido entra em Clientes com os dados dele e o crédito "não definido"', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s, { name: 'João Compras', company: 'Atacado Norte', email: 'joao@atacado.com', phone: '(11) 98888-7777' });
    const p = await sale(s, lead.id);
    const list = await customers(s);
    expect(list.canSetCredit).toBe(true); // proprietário sempre pode
    expect(list.customers).toHaveLength(1);
    expect(list.customers[0]).toMatchObject({
      name: 'Atacado Norte', email: 'joao@atacado.com', contact_name: 'João Compras', orders: 1,
      credit_status: 'undefined', credit_limit_cents: null, credit_used_cents: p.total_cents, credit_available_cents: null,
    });
    const [o] = await orders(s);
    expect(o).toMatchObject({ customer_id: list.customers[0].id, credit_status: 'undefined' });
  });

  it('pedido só sai da primeira fase com crédito definido; zero vale ("não liberado") e o valor não trava', async () => {
    const s = await signup(t.app);
    const a = await stage(s, 'Análise de crédito');
    const b = await stage(s, 'Separação');
    const lead = await createLead(t.app, s, { name: 'Loja Centro' });
    await sale(s, lead.id, 3);
    const [o] = await orders(s);
    const blocked = await call(t.app, s, 'POST', `/api/orders/${o.id}/stage`, { stageId: b.id });
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json().error).toBe('credit_required');
    expect((await orders(s))[0].stage_id).toBe(a.id);
    // voltar/ficar na primeira fase continua livre
    expect((await call(t.app, s, 'POST', `/api/orders/${o.id}/stage`, { stageId: a.id })).statusCode).toBe(200);

    expect((await setCredit(s, o.customer_id, 0)).statusCode).toBe(200);
    expect((await orders(s))[0]).toMatchObject({ credit_status: 'blocked', credit_limit_cents: 0 });
    expect((await call(t.app, s, 'POST', `/api/orders/${o.id}/stage`, { stageId: b.id })).statusCode).toBe(200);
    expect((await orders(s))[0].stage_id).toBe(b.id);
  });

  it('crédito usado = soma dos pedidos do cliente; disponível = limite − usado (pode ficar negativo)', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s, { name: 'Distribuidora Leste' });
    const p1 = await sale(s, lead.id, 1);
    const [o] = await orders(s);
    expect((await setCredit(s, o.customer_id, p1.total_cents + 500)).statusCode).toBe(200);
    let cu = (await customers(s)).customers[0];
    expect(cu).toMatchObject({ credit_status: 'granted', credit_used_cents: p1.total_cents, credit_available_cents: 500 });
    const p2 = await sale(s, lead.id, 2); // mais uma venda para o mesmo cliente
    cu = (await customers(s)).customers[0];
    expect(cu.credit_used_cents).toBe(p1.total_cents + p2.total_cents);
    expect(cu.credit_available_cents).toBe(500 - p2.total_cents);
    const ord = await orders(s);
    expect(ord.every((x) => x.credit_available_cents === 500 - p2.total_cents)).toBe(true);
    // perfil do cliente (Carteira) mostra o mesmo
    const det = (await call(t.app, s, 'GET', `/api/carteira/customers/${o.customer_id}`)).json();
    expect(det.credit).toMatchObject({ status: 'granted', limit_cents: p1.total_cents + 500, used_cents: p1.total_cents + p2.total_cents, can_set: true });
    expect(det.events.some((e: any) => e.type === 'credit_set')).toBe(true);
  });

  it('administrador define crédito mesmo sem o perfil liberado em Gestão de acesso', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const adm = await userWithProfile(s, 'Administrativo', 'admin');
    const lead = await createLead(t.app, s, { name: 'Cliente Y' });
    await sale(s, lead.id);
    const cid = (await orders(s))[0].customer_id;
    expect((await customers(adm.session)).canSetCredit).toBe(true);
    expect((await setCredit(adm.session, cid, 1000)).statusCode).toBe(200);
    expect((await customers(s)).customers[0]).toMatchObject({ credit_limit_cents: 1000, credit_set_by_name: 'Administrativo' });
  });

  it('só quem tem o cargo liberado em Gestão de acesso define crédito (o banco também confere)', async () => {
    const s = await signup(t.app);
    const fin = await userWithProfile(s, 'Financeiro', 'manager');
    const ger = await userWithProfile(s, 'Gerente Comercial', 'manager');
    const lead = await createLead(t.app, s, { name: 'Cliente X' });
    await sale(s, lead.id);
    const cid = (await orders(s))[0].customer_id;

    expect((await customers(fin.session)).canSetCredit).toBe(false);
    const neg = await setCredit(fin.session, cid, 1000);
    expect(neg.statusCode).toBe(403);
    expect(neg.json().message).toContain('Gestão de acesso');

    // só administrador configura quem libera crédito
    expect((await call(t.app, ger.session, 'PUT', '/api/access/credit-approvers', { profileIds: [fin.profileId] })).statusCode).toBe(403);
    expect((await call(t.app, s, 'PUT', '/api/access/credit-approvers', { profileIds: [randomUUID()] })).statusCode).toBe(422);
    expect((await call(t.app, s, 'PUT', '/api/access/credit-approvers', { profileIds: [fin.profileId] })).statusCode).toBe(200);
    const cfg = (await call(t.app, s, 'GET', '/api/access/credit-approvers')).json();
    expect(cfg.find((p: any) => p.id === fin.profileId)).toMatchObject({ allowed: true, users: 1 });
    expect(cfg.find((p: any) => p.id === ger.profileId).allowed).toBe(false);

    expect((await customers(fin.session)).canSetCredit).toBe(true);
    expect((await setCredit(fin.session, cid, 1000)).statusCode).toBe(200);
    expect((await setCredit(ger.session, cid, 999999)).statusCode).toBe(403);
    expect((await customers(s)).customers[0]).toMatchObject({ credit_limit_cents: 1000, credit_set_by_name: 'Financeiro' });

    // a função do banco recusa mesmo chamada direto por quem não pode
    await expect(t.db.withAuth({ tenantId: s.tenantId, userId: ger.session.userId, role: 'manager' } as any,
      (c) => c.query('SELECT credit_set_customer($1, 5)', [cid]))).rejects.toThrow(/permissão/);
    // e o app não grava o crédito direto na tabela
    await expect(t.db.withAuth({ tenantId: s.tenantId, userId: s.userId, role: 'owner' } as any,
      (c) => c.query('UPDATE customers SET credit_limit_cents = 5 WHERE id = $1', [cid]))).rejects.toThrow(/permission denied/);

    // tirar o cargo da lista tira a permissão
    await call(t.app, s, 'PUT', '/api/access/credit-approvers', { profileIds: [] });
    expect((await setCredit(fin.session, cid, 2000)).statusCode).toBe(403);
  });

  it('vendedor não acessa Cadastros › Clientes da Gestão nem define crédito; valores inválidos são barrados', async () => {
    const s = await signup(t.app);
    const vend = await userWithProfile(s, 'Vendedor Externo', 'seller');
    await call(t.app, s, 'PUT', '/api/access/credit-approvers', { profileIds: [vend.profileId] });
    const lead = await createLead(t.app, vend.session, { name: 'Do vendedor' });
    const prod = await createProduct(t.app, s);
    const p = (await call(t.app, vend.session, 'POST', '/api/proposals', { leadId: lead.id, items: [{ productId: prod.id, quantity: 1 }] }, { 'idempotency-key': randomUUID() })).json();
    await call(t.app, vend.session, 'POST', `/api/proposals/${p.id}/send`);
    expect((await call(t.app, vend.session, 'POST', `/api/proposals/${p.id}/accept`)).statusCode).toBe(200);
    expect((await call(t.app, vend.session, 'GET', '/api/gestao/customers')).statusCode).toBe(403);
    const cid = (await orders(s))[0].customer_id;
    expect((await setCredit(s, cid, -1)).statusCode).toBe(400);
    expect((await setCredit(s, randomUUID(), 100)).statusCode).toBe(404);
    // cliente de outra empresa não existe
    const other = await signup(t.app);
    expect((await setCredit(other, cid, 100)).statusCode).toBe(404);
  });

  it('pedido antigo sem cliente ligado: "Definir crédito" cria o cadastro com os dados do lead', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s, { name: 'Antigo', company: 'Comércio Antigo' });
    await sale(s, lead.id);
    // simula pedido de antes da Carteira: lead sem cliente ligado
    await t.db.platform.query('UPDATE leads SET customer_id = NULL WHERE id = $1', [lead.id]);
    const [o] = await orders(s);
    expect(o.customer_id).toBeNull();
    const r = await call(t.app, s, 'POST', `/api/orders/${o.id}/customer`);
    expect(r.statusCode, r.body).toBe(200);
    expect((await orders(s))[0].customer_id).toBe(r.json().customerId);
  });
});
