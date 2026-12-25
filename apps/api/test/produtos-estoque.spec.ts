import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { addMember, call, createLead, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

async function sql(text: string, values: unknown[] = []) {
  const c = new pg.Client({ connectionString: inject('dbUrls').owner });
  await c.connect();
  try { return (await c.query(text, values)).rows; } finally { await c.end(); }
}

const newProduct = async (s: Session, body: Record<string, unknown> = {}) => {
  const r = await call(t.app, s, 'POST', '/api/gestao/products', { sku: `P-${randomUUID().slice(0, 6)}`, name: 'Caixa organizadora 26 lts', priceCents: 3200, ...body });
  expect(r.statusCode, r.body).toBe(201);
  return r.json();
};
const locations = async (s: Session) => (await call(t.app, s, 'GET', '/api/stock/locations')).json().items as { id: string; code: string; is_default: boolean }[];
const move = (s: Session, body: Record<string, unknown>) => call(t.app, s, 'POST', '/api/stock/movements', body);
const list = async (s: Session, qs = '') => {
  const r = await call(t.app, s, 'GET', `/api/gestao/products${qs}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
};

describe('Cadastro completo de produtos', () => {
  it('código interno sequencial, campos fiscais, custo só para gerente e preço anterior automático', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const cat = await call(t.app, s, 'POST', '/api/gestao/product-categories', { name: 'Caixas' });
    expect(cat.statusCode).toBe(201);
    expect((await call(t.app, s, 'POST', '/api/gestao/product-categories', { name: ' caixas ' })).json().error).toBe('duplicate_name');

    const a = await newProduct(s, {
      sku: '1862', name: 'Caixa hortifruti preta 52 lts', ncm: '3924.90.00', cest: '2005800', unit: 'cx', origin: 2, barcode: '7891234567895',
      categoryId: cat.json().id, productionType: 'own', manufacturerCnpj: '11.222.333/0001-81', costCents: 2000, minPriceCents: 3000,
      commissionBp: 250, grossWeightKg: 1.25, heightCm: 30, colorPrimary: '#000000', size: '52 L', extraInfo: '',
    });
    const b = await newProduct(s);
    expect([a.product.code, b.product.code]).toEqual([1, 2]);
    expect(a.product).toMatchObject({
      sku: '1862', ncm: '39249000', cest: '2005800', unit: 'CX', origin: 2, barcode: '7891234567895', category_name: 'Caixas',
      production_type: 'own', manufacturer_cnpj: '11222333000181', cost_cents: 2000, min_price_cents: 3000, commission_bp: 250,
      gross_weight_kg: 1.25, height_cm: 30, color_primary: '#000000', size: '52 L', extra_info: null, inventoriable: true, previous_price_cents: null,
    });
    // validações
    const bad = (body: Record<string, unknown>) => call(t.app, s, 'PATCH', `/api/gestao/products/${a.product.id}`, body);
    for (const body of [{ ncm: '123' }, { cest: '12' }, { barcode: '123456789' }, { origin: 9 }, { unit: 'CAIXA GRANDE' }, { colorPrimary: 'red' }, { foo: 1 }]) {
      expect((await bad(body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await bad({ sku: b.product.sku })).json().error).toBe('duplicate_sku');
    expect((await bad({ categoryId: randomUUID() })).json().error).toBe('invalid_category');

    // preço muda: o anterior fica guardado; apagar o NCM
    const p = await bad({ priceCents: 3500, ncm: null });
    expect(p.statusCode, p.body).toBe(200);
    expect(p.json().product).toMatchObject({ price_cents: 3500, previous_price_cents: 3200, ncm: null, cest: '2005800' });

    // serviço não controla estoque
    const svc = await newProduct(s, { productType: 'service', inventoriable: true });
    expect(svc.product.inventoriable).toBe(false);

    // vendedor vê o cadastro, sem custo; não altera
    const vend = await addMember(t.app, s, 'seller');
    const dv = (await call(t.app, vend, 'GET', `/api/gestao/products/${a.product.id}`)).json();
    expect(dv.canEdit).toBe(false);
    expect('cost_cents' in dv.product).toBe(false);
    expect((await call(t.app, vend, 'PATCH', `/api/gestao/products/${a.product.id}`, { name: 'x' })).statusCode).toBe(403);
    expect((await call(t.app, vend, 'POST', '/api/gestao/products', { sku: 'x', name: 'x', priceCents: 1 })).statusCode).toBe(403);
    expect((await call(t.app, vend, 'POST', '/api/gestao/product-categories', { name: 'X' })).statusCode).toBe(403);

    // o produto continua sendo o mesmo do CRM
    const crm = (await call(t.app, s, 'GET', '/api/products')).json() as any[];
    expect(crm.find((x) => x.id === a.product.id)).toMatchObject({ name: 'Caixa hortifruti preta 52 lts', price_cents: '3500' }); // a rota antiga devolve o bigint como texto
  });

  it('preço em massa: markup sobre o custo (sem custo fica de fora) e reajuste percentual', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const a = await newProduct(s, { costCents: 1000, priceCents: 1500 });
    const b = await newProduct(s, { priceCents: 999 });
    const m = await call(t.app, s, 'POST', '/api/gestao/products/prices', { mode: 'markup', ids: [a.product.id, b.product.id], markup: 1.4286 });
    expect(m.json()).toEqual({ updated: 1, skippedNoCost: 1, notFound: 0 });
    const r = await call(t.app, s, 'POST', '/api/gestao/products/prices', { mode: 'adjust', ids: [a.product.id, b.product.id], percent: 10 });
    expect(r.json()).toMatchObject({ updated: 2 });
    const rows = await sql('SELECT price_cents, previous_price_cents FROM products WHERE id = ANY($1::uuid[]) ORDER BY code', [[a.product.id, b.product.id]]);
    expect(rows.map((x) => [Number(x.price_cents), Number(x.previous_price_cents)])).toEqual([[1572, 1429], [1099, 999]]); // 1000 × 1,4286 = 1429; +10% = 1571,9 → 1572
    const vend = await addMember(t.app, s, 'seller');
    expect((await call(t.app, vend, 'POST', '/api/gestao/products/prices', { mode: 'adjust', ids: [a.product.id], percent: 10 })).statusCode).toBe(403);
  });
});

describe('Estoque', () => {
  it('locais personalizáveis; entrada, saída, ajuste e transferência; saldo por local e histórico', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const [def] = await locations(s);
    expect(def).toMatchObject({ code: 'EST', is_default: true });
    const em = (await call(t.app, s, 'POST', '/api/stock/locations', { code: 'em', name: 'Matriz', isDefault: true })).json();
    const sc = (await call(t.app, s, 'POST', '/api/stock/locations', { code: 'SC', name: 'Santa Catarina' })).json();
    expect((await call(t.app, s, 'POST', '/api/stock/locations', { code: 'SC', name: 'Outro' })).json().error).toBe('duplicate_code');
    expect((await locations(s)).filter((l) => l.is_default).map((l) => l.code)).toEqual(['EM']);
    expect((await call(t.app, s, 'PATCH', `/api/stock/locations/${em.id}`, { active: false })).json().error).toBe('default_location');

    const p = (await newProduct(s)).product;
    expect((await move(s, { kind: 'in', productId: p.id, locationId: em.id, quantity: 100, note: 'NF 123 do fornecedor' })).json()).toEqual({ by: { [em.id]: 100 }, total: 100 });
    expect((await move(s, { kind: 'out', productId: p.id, locationId: em.id, quantity: 2.5 })).json().total).toBe(97.5);
    expect((await move(s, { kind: 'transfer', productId: p.id, locationId: em.id, toLocationId: sc.id, quantity: 40 })).json()).toEqual({ by: { [em.id]: 57.5, [sc.id]: 40 }, total: 97.5 });
    // ajuste: informa o saldo contado
    expect((await move(s, { kind: 'adjust', productId: p.id, locationId: sc.id, quantity: 38 })).json().by[sc.id]).toBe(38);
    expect((await move(s, { kind: 'adjust', productId: p.id, locationId: sc.id, quantity: 38 })).json().error).toBe('no_change');
    expect((await move(s, { kind: 'transfer', productId: p.id, locationId: sc.id, toLocationId: sc.id, quantity: 1 })).json().error).toBe('same_location');
    expect((await move(s, { kind: 'in', productId: p.id, locationId: em.id, quantity: 0 })).json().error).toBe('invalid_quantity');
    expect((await move(s, { kind: 'in', productId: p.id, locationId: em.id, quantity: 1.2345 })).statusCode).toBe(400);
    expect((await move(s, { kind: 'in', productId: p.id, locationId: randomUUID(), quantity: 1 })).statusCode).toBe(404);
    const svc = (await newProduct(s, { productType: 'service' })).product;
    expect((await move(s, { kind: 'in', productId: svc.id, locationId: em.id, quantity: 1 })).json().error).toBe('not_inventoriable');
    await call(t.app, s, 'PATCH', `/api/stock/locations/${sc.id}`, { active: false });
    expect((await move(s, { kind: 'in', productId: p.id, locationId: sc.id, quantity: 1 })).json().error).toBe('inactive_location');

    const h = (await call(t.app, s, 'GET', `/api/gestao/products/${p.id}/movements`)).json();
    expect(h.rows.map((r: any) => r.kind).sort()).toEqual(['adjust', 'in', 'out', 'transfer', 'transfer']);
    expect(h.rows.find((r: any) => r.kind === 'in')).toMatchObject({ location_code: 'EM', quantity: 100, balance_after: 100, note: 'NF 123 do fornecedor' });
    expect(h.rows.find((r: any) => r.kind === 'adjust')).toMatchObject({ location_code: 'SC', quantity: -2, balance_after: 38 });

    // vendedor consulta, não movimenta — nem direto no banco
    const vend = await addMember(t.app, s, 'seller');
    expect((await list(vend)).rows[0].balances).toBeDefined();
    expect((await move(vend, { kind: 'in', productId: p.id, locationId: em.id, quantity: 1 })).statusCode).toBe(403);
    expect((await call(t.app, vend, 'POST', '/api/stock/locations', { code: 'X', name: 'X' })).statusCode).toBe(403);
    const vendUser = (await sql("SELECT id FROM users WHERE role = 'seller'"))[0].id;
    await expect(t.db.withTenant(s.tenantId, (c) => c.query(
      "INSERT INTO stock_movements (tenant_id, product_id, location_id, quantity, kind) VALUES ($1,$2,$3,5,'in')", [s.tenantId, p.id, em.id]), vendUser, 'seller')).rejects.toThrow();
    // livro de movimentos: só acrescenta
    await expect(t.db.withTenant(s.tenantId, (c) => c.query('UPDATE stock_movements SET quantity = 1'), s.userId, 'owner')).rejects.toThrow(/permission/);
    await expect(t.db.withTenant(s.tenantId, (c) => c.query('DELETE FROM stock_movements'), s.userId, 'owner')).rejects.toThrow(/permission/);
  });

  it('lista: visão estoque com saldo por local, filtros e ordenação', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const [est] = await locations(s);
    const ea = (await call(t.app, s, 'POST', '/api/stock/locations', { code: 'EA', name: 'Armazém' })).json();
    const cat = (await call(t.app, s, 'POST', '/api/gestao/product-categories', { name: 'Carrinhos' })).json();
    const a = (await newProduct(s, { sku: '1456', name: 'Carrinho coletor 120 lts amarelo', ncm: '87168000', categoryId: cat.id, priceCents: 18200 })).product;
    const b = (await newProduct(s, { sku: '1749', name: 'Carrinho coletor 240 lts azul', priceCents: 27400 })).product;
    const c = (await newProduct(s, { sku: '2212', name: 'Caixa organizadora branca', ncm: '39249000', priceCents: 3200 })).product;
    await newProduct(s, { sku: 'OLD', name: 'Inativo', active: false });
    await move(s, { kind: 'in', productId: a.id, locationId: est.id, quantity: 5 });
    await move(s, { kind: 'in', productId: a.id, locationId: ea.id, quantity: 3 });
    await move(s, { kind: 'out', productId: b.id, locationId: est.id, quantity: 2 });

    const all = await list(s, '?sort=code');
    expect(all.total).toBe(3);
    expect(all.locations.map((l: any) => l.code)).toEqual(['EST', 'EA']);
    expect(all.rows.map((r: any) => [r.sku, r.balances[est.id] ?? 0, r.balances[ea.id] ?? 0, r.total_stock])).toEqual([
      ['1456', 5, 3, 8], ['1749', -2, 0, -2], ['2212', 0, 0, 0],
    ]);
    const skus = async (qs: string) => (await list(s, qs)).rows.map((r: any) => r.sku);
    expect(await skus('?q=carrinho&sort=price&dir=desc')).toEqual(['1749', '1456']);
    expect(await skus('?q=1749')).toEqual(['1749']);
    expect(await skus('?q=azul')).toEqual(['1749']);
    expect(await skus('?ncm=without')).toEqual(['1749']);
    expect(await skus('?balance=negative')).toEqual(['1749']);
    expect(await skus('?balance=positive')).toEqual(['1456']);
    expect(await skus('?balance=zero')).toEqual(['2212']);
    expect(await skus(`?categoryId=${cat.id}`)).toEqual(['1456']);
    expect(await skus('?codes=2212;1456&sort=code')).toEqual(['1456', '2212']);
    expect(await skus(`?codeFrom=${b.code}&codeTo=${c.code}&sort=code`)).toEqual(['1749', '2212']);
    expect(await skus('?status=inactive')).toEqual(['OLD']);
    expect(await skus(`?sort=loc:${ea.id}&dir=desc`)).toEqual(['1456', '2212', '1749']);
    const page = await list(s, '?sort=code&limit=2');
    expect(page.rows).toHaveLength(2);
    expect(page.nextOffset).toBe(2);
  });

  it('nota registrada baixa a venda do local padrão (uma vez); serviço não baixa; outra empresa não vê', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const [est] = await locations(s);
    const prod = (await newProduct(s, { priceCents: 4800, ncm: '90184912' })).product;
    const svc = (await newProduct(s, { priceCents: 1000, ncm: '90184912', productType: 'service' })).product;
    await move(s, { kind: 'in', productId: prod.id, locationId: est.id, quantity: 10 });
    const opts = (await call(t.app, s, 'GET', '/api/proposals/payment-options')).json();
    const method = opts.items.find((x: any) => x.kind === 'method' && x.name === 'Pix').id;
    const lead = await createLead(t.app, s, { name: 'Cliente' });
    const pr = await call(t.app, s, 'POST', '/api/proposals', {
      leadId: lead.id, items: [{ productId: prod.id, quantity: 2 }, { productId: prod.id, quantity: 1.5 }, { productId: svc.id, quantity: 1 }],
      payment: { mode: 'cash', methodId: method },
    }, { 'idempotency-key': randomUUID() });
    expect(pr.statusCode, pr.body).toBe(201);
    await call(t.app, s, 'POST', `/api/proposals/${pr.json().id}/send`);
    await call(t.app, s, 'POST', `/api/proposals/${pr.json().id}/accept`);
    const orderId = ((await call(t.app, s, 'GET', '/api/orders')).json() as any[])[0].id;
    const d = (await call(t.app, s, 'GET', `/api/orders/${orderId}`)).json();
    await call(t.app, s, 'PATCH', `/api/carteira/customers/${d.customer.id}`, { cnpj: '33.751.327/0001-54', stateRegistration: 'isento' });
    await call(t.app, s, 'PUT', `/api/carteira/customers/${d.customer.id}/address`, { zip: '24430-000', street: 'Rua A', number: '1', district: 'Centro', city: 'São Gonçalo', state: 'RJ' });
    await call(t.app, s, 'PUT', `/api/gestao/customers/${d.customer.id}/credit`, { creditCents: 0 });
    await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: '5102' });
    // antes da nota, nada sai
    expect((await list(s)).rows.find((r: any) => r.id === prod.id).total_stock).toBe(10);
    const key = (() => {
      const body = '33' + '2612' + '11222333000181' + '55' + '001' + '000000077' + '1' + '12345678';
      let sum = 0; let w = 2;
      for (let i = body.length - 1; i >= 0; i--) { sum += Number(body[i]) * w; w = w === 9 ? 2 : w + 1; }
      const r = sum % 11; return body + String(r < 2 ? 0 : 11 - r);
    })();
    const inv = await call(t.app, s, 'POST', `/api/orders/${orderId}/invoice`, { number: 77, series: 1, key, issuedOn: '2026-12-25' });
    expect(inv.statusCode, inv.body).toBe(200);
    const after = (await list(s)).rows;
    expect(after.find((r: any) => r.id === prod.id).total_stock).toBe(6.5);
    expect(after.find((r: any) => r.id === svc.id).total_stock).toBe(0);
    const h = (await call(t.app, s, 'GET', `/api/gestao/products/${prod.id}/movements`)).json().rows;
    expect(h[0]).toMatchObject({ kind: 'sale', quantity: -3.5, location_code: 'EST', order_id: orderId, balance_after: 6.5 });
    expect((await sql("SELECT count(*)::int AS n FROM stock_movements WHERE kind = 'sale'"))[0].n).toBe(1);

    const other = await signup(t.app, { planCode: 'pro' });
    expect((await list(other)).rows).toEqual([]);
    expect((await call(t.app, other, 'GET', `/api/gestao/products/${prod.id}`)).statusCode).toBe(404);
    expect((await call(t.app, other, 'GET', `/api/gestao/products/${prod.id}/movements`)).statusCode).toBe(404);
    const [oest] = await locations(other);
    expect((await move(other, { kind: 'in', productId: prod.id, locationId: oest.id, quantity: 1 })).statusCode).toBe(404);
  });
});
