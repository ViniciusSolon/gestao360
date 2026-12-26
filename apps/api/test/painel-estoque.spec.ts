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
const newProduct = async (s: Session, body: Record<string, unknown>) => {
  const r = await call(t.app, s, 'POST', '/api/gestao/products', { sku: `P-${randomUUID().slice(0, 6)}`, ...body });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().product as { id: string };
};
const dash = async (s: Session, days = 30) => {
  const r = await call(t.app, s, 'GET', `/api/gestao/stock/dashboard?days=${days}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
};

describe('Painel do estoque', () => {
  it('valores a custo e a preço, giro, cobertura, curva ABC, parados, reposição e entradas × saídas no período', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const a = await newProduct(s, { name: 'Caixa A', priceCents: 1000, costCents: 600, productionType: 'own' });
    const b = await newProduct(s, { name: 'Caixa B', priceCents: 2000, costCents: 1000, productionType: 'third' });
    const c = await newProduct(s, { name: 'Caixa C', priceCents: 500 }); // sem custo
    await newProduct(s, { name: 'Instalação', priceCents: 9000, productType: 'service' }); // não entra
    const loc = ((await call(t.app, s, 'GET', '/api/stock/locations')).json().items as any[])[0].id;
    const mv = async (productId: string, kind: string, quantity: number) =>
      expect((await call(t.app, s, 'POST', '/api/stock/movements', { kind, productId, locationId: loc, quantity })).statusCode).toBe(201);
    await mv(a.id, 'in', 100);
    await mv(a.id, 'out', 30);
    await mv(b.id, 'in', 10);
    await mv(c.id, 'in', 5);
    await call(t.app, s, 'PUT', `/api/gestao/products/${b.id}/min-stock`, { minStock: 20 });
    // saída antiga (60 dias atrás): fica fora dos 30 dias, entra nos 90
    await sql(`INSERT INTO stock_movements (tenant_id, product_id, location_id, quantity, kind, created_at)
               VALUES ($1, $2, $3, -2, 'out', now() - interval '60 days')`, [s.tenantId, a.id, loc]);
    // pedido aceito: 5 de A comprometidos
    const lead = await createLead(t.app, s, { name: 'Cliente' });
    const p = (await call(t.app, s, 'POST', '/api/proposals', { leadId: lead.id, items: [{ productId: a.id, quantity: 5 }] }, { 'idempotency-key': randomUUID() })).json();
    await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`);
    expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/accept`)).statusCode).toBe(200);

    const d = await dash(s, 30);
    // A: EA 68, SC 5, ED 63; B: EA 10, ED 10, EM 20 → NC 10; C: EA 5, sem custo
    expect(d.counts).toMatchObject({ products: 3, withStock: 3, withoutStock: 0, withoutCost: 1, withMin: 1, below: 1, short: 0, committed: 1, np: 0, nc: 1, idle: 2, moving: 1, rupture: 0 });
    expect(d.value.cost).toEqual({ stock: 68 * 600 + 10 * 1000, committed: 5 * 600, out: 30 * 600, idle: 10 * 1000, need: 10 * 1000 });
    expect(d.value.price).toEqual({ stock: 68 * 1000 + 10 * 2000 + 5 * 500, committed: 5 * 1000, out: 30 * 1000, idle: 10 * 2000 + 5 * 500, need: 10 * 2000 });
    expect(d.turnover.cost).toBe(Math.round((18000 / 50800) * 100) / 100);
    expect(d.abc).toEqual({ A: { items: 1, value: 30000 }, B: { items: 0, value: 0 }, C: { items: 0, value: 0 } });
    expect(d.categories).toEqual([{ name: 'Sem categoria', cost: 50800, price: 90500, items: 3 }]);
    // cobertura de A: ED 63 ÷ (30 saídas ÷ 30 dias) = 63 dias
    expect(d.lists.topOut).toHaveLength(1);
    expect(d.lists.topOut[0]).toMatchObject({ id: a.id, out_qty: 30, coverage: 63, abc: 'A', ed: 63, sc: 5, out_price: 30000 });
    expect(d.lists.replenish.map((x: any) => [x.id, x.need, x.need_kind])).toEqual([[b.id, 10, 'nc']]);
    expect(d.lists.idle.map((x: any) => x.id)).toEqual([b.id, c.id]); // pelo valor (preço): B 20.000 > C 2.500
    expect(d.lists.rupture).toEqual([]);
    // série diária de 30 dias: tudo hoje, menos a saída antiga
    expect(d.unit).toBe('day');
    expect(d.series).toHaveLength(30);
    const today = d.series[29];
    expect(today.cost).toEqual({ in: 100 * 600 + 10 * 1000, out: 30 * 600, sale: 0 });
    expect(today.price).toEqual({ in: 100 * 1000 + 10 * 2000 + 5 * 500, out: 30 * 1000, sale: 0 });
    expect(d.series.slice(0, 29).every((x: any) => x.moves === 0)).toBe(true);

    // 90 dias: semanal, e a saída antiga entra
    const d90 = await dash(s, 90);
    expect(d90.unit).toBe('week');
    expect(d90.lists.topOut[0].out_qty).toBe(32);
    expect(d90.value.cost.out).toBe(32 * 600);
    expect(d90.series.reduce((x: number, y: any) => x + y.cost.out, 0)).toBe(32 * 600);
    const d365 = await dash(s, 365);
    expect(d365.unit).toBe('month');
    expect(d365.series.length).toBeGreaterThanOrEqual(12);

    // ritmo alto: A acaba em menos de 15 dias
    await mv(a.id, 'out', 50); // EA 18, ED 13; saídas 80 em 30 dias → 2,67/dia → 4,9 dias
    const d2 = await dash(s, 30);
    expect(d2.counts.rupture).toBe(1);
    expect(d2.lists.rupture[0]).toMatchObject({ id: a.id, coverage: 5 });

    expect((await call(t.app, s, 'GET', '/api/gestao/stock/dashboard?days=45')).statusCode).toBe(400);
  });

  it('só quem vê os saldos; vendedor não entra; outra empresa não vê nada', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const manager = await addMember(t.app, s, 'manager');
    const seller = await addMember(t.app, s, 'seller');
    const a = await newProduct(s, { name: 'Caixa', priceCents: 1000, costCents: 600 });
    const loc = ((await call(t.app, s, 'GET', '/api/stock/locations')).json().items as any[])[0].id;
    await call(t.app, s, 'POST', '/api/stock/movements', { kind: 'in', productId: a.id, locationId: loc, quantity: 10 });

    expect((await dash(manager)).value.cost.stock).toBe(6000);
    expect((await call(t.app, seller, 'GET', '/api/gestao/stock/dashboard')).statusCode).toBe(403);
    // "ver saldos" só para o perfil do vendedor: o gerente perde o painel
    const sp = (await sql('SELECT profile_id FROM users WHERE id = $1', [seller.userId]))[0].profile_id;
    expect((await call(t.app, s, 'PUT', '/api/stock/settings', { perm: { view: [sp] } })).statusCode).toBe(200);
    expect((await call(t.app, manager, 'GET', '/api/gestao/stock/dashboard')).statusCode).toBe(403);
    expect((await dash(s)).counts.products).toBe(1); // proprietário sempre vê

    const s2 = await signup(t.app, { planCode: 'pro' });
    const d2 = await dash(s2);
    expect(d2.counts).toMatchObject({ products: 0, withStock: 0, moving: 0 });
    expect(d2.value.cost.stock).toBe(0);
    expect(d2.series.every((x: any) => x.moves === 0)).toBe(true);
  });
});
