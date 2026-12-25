import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

async function newCustomer(s: Session, body: Record<string, unknown> = {}) {
  const r = await call(t.app, s, 'POST', '/api/carteira/customers', { name: 'Cliente', ...body });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().id as string;
}
const ficha = (s: Session, id: string) => call(t.app, s, 'GET', `/api/carteira/customers/${id}/ficha`);
const addContact = (s: Session, id: string, body: Record<string, unknown>) => call(t.app, s, 'POST', `/api/carteira/customers/${id}/contacts`, body);

/** Venda completa feita por `seller`: proposta com os itens dados, enviada e aceita (vira pedido e compra). */
async function sale(seller: Session, leadId: string, items: { productId: string; quantity: number }[]) {
  const r = await call(t.app, seller, 'POST', '/api/proposals', { leadId, items }, { 'idempotency-key': randomUUID() });
  expect(r.statusCode, r.body).toBe(201);
  const p = r.json();
  expect((await call(t.app, seller, 'POST', `/api/proposals/${p.id}/send`)).statusCode).toBe(200);
  const acc = await call(t.app, seller, 'POST', `/api/proposals/${p.id}/accept`);
  expect(acc.statusCode, acc.body).toBe(200);
  return { ...p, number: Number(p.number) } as { id: string; number: number };
}

describe('Ficha do cliente: contatos', () => {
  it('vários contatos por cliente; o primeiro nasce principal e só um é principal', async () => {
    const s = await signup(t.app);
    const id = await newCustomer(s, { name: 'Atacado Norte' });
    const a = await addContact(s, id, { name: 'Maria Compras', role: 'Compradora', phone: '(11) 98888-7777', email: 'Maria@Atacado.com' });
    expect(a.statusCode, a.body).toBe(201);
    expect(a.json()).toMatchObject({ name: 'Maria Compras', role: 'Compradora', phone: '(11) 98888-7777', email: 'maria@atacado.com', is_primary: true });
    const b = (await addContact(s, id, { name: 'José Financeiro', role: 'Financeiro', email: 'jose@atacado.com' })).json();
    expect(b.is_primary).toBe(false);
    const c = (await addContact(s, id, { name: 'Ana Dona', role: 'Sócia', isPrimary: true })).json();
    expect(c.is_primary).toBe(true);

    let f = (await ficha(s, id)).json();
    expect(f.contacts.map((x: any) => [x.name, x.is_primary])).toEqual([
      ['Ana Dona', true], ['José Financeiro', false], ['Maria Compras', false],
    ]);

    // Editar: trocar o principal e o cargo; campos não enviados ficam como estavam
    const e = await call(t.app, s, 'PATCH', `/api/carteira/contacts/${b.id}`, { isPrimary: true, role: 'Gerente financeiro' });
    expect(e.statusCode, e.body).toBe(200);
    expect(e.json()).toMatchObject({ name: 'José Financeiro', role: 'Gerente financeiro', email: 'jose@atacado.com', is_primary: true });
    f = (await ficha(s, id)).json();
    expect(f.contacts.filter((x: any) => x.is_primary).map((x: any) => x.name)).toEqual(['José Financeiro']);

    // Apagar o e-mail com null
    expect((await call(t.app, s, 'PATCH', `/api/carteira/contacts/${b.id}`, { email: null })).json().email).toBeNull();

    // Remover contato
    expect((await call(t.app, s, 'DELETE', `/api/carteira/contacts/${a.json().id}`)).statusCode).toBe(200);
    expect((await call(t.app, s, 'DELETE', `/api/carteira/contacts/${a.json().id}`)).statusCode).toBe(404);
    f = (await ficha(s, id)).json();
    expect(f.contacts).toHaveLength(2);

    // Fica no histórico do cliente
    const det = (await call(t.app, s, 'GET', `/api/carteira/customers/${id}`)).json();
    expect(det.events.map((x: any) => x.type)).toEqual(expect.arrayContaining(['contact_added', 'contact_removed']));
  });

  it('valida nome e e-mail do contato', async () => {
    const s = await signup(t.app);
    const id = await newCustomer(s);
    expect((await addContact(s, id, { name: '  ' })).statusCode).toBe(400);
    expect((await addContact(s, id, { name: 'X', email: 'nao-e-email' })).statusCode).toBe(400);
    expect((await addContact(s, id, { name: 'X', foo: 1 })).statusCode).toBe(400);
    expect((await addContact(s, randomUUID(), { name: 'X' })).statusCode).toBe(404);
  });
});

describe('Ficha do cliente: endereço', () => {
  it('grava, normaliza o CEP e a UF, valida e limpa', async () => {
    const s = await signup(t.app);
    const id = await newCustomer(s);
    expect((await ficha(s, id)).json().address).toBeNull();
    const r = await call(t.app, s, 'PUT', `/api/carteira/customers/${id}/address`, {
      zip: '01310-100', street: 'Av. Paulista', number: '1000', complement: 'Sala 5', district: 'Bela Vista', city: 'São Paulo', state: 'sp',
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().address).toEqual({ zip: '01310100', street: 'Av. Paulista', number: '1000', complement: 'Sala 5', district: 'Bela Vista', city: 'São Paulo', state: 'SP' });
    expect((await ficha(s, id)).json().address.city).toBe('São Paulo');

    expect((await call(t.app, s, 'PUT', `/api/carteira/customers/${id}/address`, { zip: '123' })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', `/api/carteira/customers/${id}/address`, { state: 'XX' })).statusCode).toBe(400);
    // Endereço válido não foi trocado pelas tentativas inválidas
    expect((await ficha(s, id)).json().address.zip).toBe('01310100');

    expect((await call(t.app, s, 'PUT', `/api/carteira/customers/${id}/address`, {})).json().address).toBeNull();
  });
});

describe('Ficha do cliente: propostas, pedidos e compras', () => {
  it('mostra as propostas e os pedidos com os itens (produto, quantidade, preço) e a compra com o nº do pedido', async () => {
    const s = await signup(t.app);
    const p1 = await createProduct(t.app, s, { sku: 'PAR-10', name: 'Parafuso 10mm', priceCents: 250, costCents: 111 });
    const p2 = await createProduct(t.app, s, { sku: 'POR-10', name: 'Porca 10mm', priceCents: 120, costCents: 55 });
    const lead = await createLead(t.app, s, { name: 'Maria', company: 'Ferragens Silva' });
    const prop = await sale(s, lead.id, [{ productId: p1.id, quantity: 100 }, { productId: p2.id, quantity: 40 }]);
    // Uma segunda proposta, ainda em rascunho
    const draft = (await call(t.app, s, 'POST', '/api/proposals', { leadId: lead.id, items: [{ productId: p2.id, quantity: 5 }] }, { 'idempotency-key': randomUUID() })).json();

    const customerId = (await call(t.app, s, 'GET', '/api/carteira/customers')).json()[0].id;
    const f = (await ficha(s, customerId)).json();
    expect(f.proposals.map((p: any) => [p.number, p.status])).toEqual([[Number(draft.number), 'draft'], [prop.number, 'accepted']]);
    const accepted = f.proposals.find((p: any) => p.id === prop.id);
    expect(accepted.order).toMatchObject({ number: prop.number });
    expect(accepted.items).toEqual([
      expect.objectContaining({ description: 'Parafuso 10mm', sku: 'PAR-10', quantity: 100, unit_price_cents: 250 }),
      expect.objectContaining({ description: 'Porca 10mm', sku: 'POR-10', quantity: 40, unit_price_cents: 120 }),
    ]);
    expect(f.orders).toHaveLength(1);
    expect(f.orders[0]).toMatchObject({ id: accepted.order.id, number: prop.number, proposal_id: prop.id, total_cents: accepted.total_cents });
    expect(f.orders[0].items).toHaveLength(2);
    expect(f.proposals.find((p: any) => p.id === draft.id).order).toBeNull();

    // Compra faturada aponta para o pedido
    const det = (await call(t.app, s, 'GET', `/api/carteira/customers/${customerId}`)).json();
    expect(det.purchase_list[0]).toMatchObject({ proposal_id: prop.id, proposal_number: prop.number, order_id: accepted.order.id });

    // Custo e margem não saem na ficha (nem para o proprietário)
    const body = JSON.stringify(f);
    expect(body).not.toMatch(/cost|margin|margem/i);
  });

  it('vendedor: só vê a ficha dos clientes dele, sem custo; os de outro vendedor dão 404 em tudo', async () => {
    const s = await signup(t.app);
    const v1 = await addMember(t.app, s, 'seller');
    const v2 = await addMember(t.app, s, 'seller');
    // Valores que não aparecem por acaso em timestamps/uuids
    const costCents = 987_654_321;
    const prod = await createProduct(t.app, s, { priceCents: 1_999_999_999, costCents });
    const lead = await createLead(t.app, v1, { name: 'Cliente do V1', company: 'Mercado V1' });
    await sale(v1, lead.id, [{ productId: prod.id, quantity: 1 }]);
    const [cust] = (await call(t.app, v1, 'GET', '/api/carteira/customers')).json();
    expect(cust.name).toBe('Mercado V1');
    const contact = (await addContact(v1, cust.id, { name: 'Pedro', phone: '11 90000-0000' })).json();

    const own = await ficha(v1, cust.id);
    expect(own.statusCode).toBe(200);
    expect(own.json().orders).toHaveLength(1);
    expect(own.json().orders[0].items[0].unit_price_cents).toBe(1_999_999_999);
    expect(own.body).not.toContain(String(costCents));
    expect(own.body).not.toMatch(/cost/i);

    // Outro vendedor: não vê, não grava, não mexe no contato
    expect((await ficha(v2, cust.id)).statusCode).toBe(404);
    expect((await addContact(v2, cust.id, { name: 'Intruso' })).statusCode).toBe(404);
    expect((await call(t.app, v2, 'PATCH', `/api/carteira/contacts/${contact.id}`, { name: 'Hack' })).statusCode).toBe(404);
    expect((await call(t.app, v2, 'DELETE', `/api/carteira/contacts/${contact.id}`)).statusCode).toBe(404);
    expect((await call(t.app, v2, 'PUT', `/api/carteira/customers/${cust.id}/address`, { city: 'Hack' })).statusCode).toBe(404);
    expect((await ficha(v1, cust.id)).json().contacts.map((x: any) => x.name)).toEqual(['Pedro']);
    expect((await ficha(v1, cust.id)).json().address).toBeNull();

    // Quem não é vendedor (aqui o proprietário) vê tudo, também sem custo
    const fm = (await ficha(s, cust.id)).json();
    expect(fm.contacts).toHaveLength(1);
    expect(JSON.stringify(fm)).not.toContain(String(costCents));

    // Outra empresa: 404
    const other = await signup(t.app);
    expect((await ficha(other, cust.id)).statusCode).toBe(404);
  });

  it('o próprio banco esconde os contatos de clientes de outro vendedor e de outra empresa', async () => {
    const s = await signup(t.app);
    const v1 = await addMember(t.app, s, 'seller');
    const v2 = await addMember(t.app, s, 'seller');
    const id = await newCustomer(v1, { name: 'Do V1' });
    await addContact(v1, id, { name: 'Contato V1' });
    const asRole = (tenantId: string, userId: string, role: string, sql: string, p: unknown[] = []) =>
      t.db.withAuth({ tenantId, userId, role }, (c) => c.query(sql, p));
    expect((await asRole(s.tenantId, v1.userId, 'seller', 'SELECT name FROM customer_contacts')).rows).toEqual([{ name: 'Contato V1' }]);
    expect((await asRole(s.tenantId, v2.userId, 'seller', 'SELECT name FROM customer_contacts')).rows).toEqual([]);
    expect((await asRole(s.tenantId, v2.userId, 'seller', `UPDATE customer_contacts SET name = 'x'`)).rowCount).toBe(0);
    expect((await asRole(s.tenantId, v2.userId, 'seller', 'DELETE FROM customer_contacts')).rowCount).toBe(0);
    await expect(asRole(s.tenantId, v2.userId, 'seller',
      'INSERT INTO customer_contacts (tenant_id, customer_id, name) VALUES ($1, $2, $3)', [s.tenantId, id, 'Intruso'])).rejects.toThrow();
    const other = await signup(t.app);
    expect((await asRole(other.tenantId, other.userId, 'owner', 'SELECT name FROM customer_contacts')).rows).toEqual([]);
    expect((await asRole(s.tenantId, s.userId, 'owner', 'SELECT name FROM customer_contacts')).rows).toEqual([{ name: 'Contato V1' }]);
  });
});
