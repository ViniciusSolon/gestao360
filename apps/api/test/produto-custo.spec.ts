import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

describe('Custo do produto', () => {
  it('gestor cadastra e edita o custo; vendedor não recebe o campo nem consegue gravar', async () => {
    const s = await signup(t.app);
    const mgr = await addMember(t.app, s, 'manager');
    const seller = await addMember(t.app, s, 'seller');
    const p = await createProduct(t.app, mgr, { priceCents: 10000, costCents: 6500 });
    expect(p.cost_cents).toBe(6500);
    const asMgr = (await call(t.app, mgr, 'GET', '/api/products')).json();
    expect(asMgr[0]).toMatchObject({ id: p.id, price_cents: '10000', cost_cents: 6500 });
    const asSeller = (await call(t.app, seller, 'GET', '/api/products')).json();
    expect(asSeller[0].id).toBe(p.id);
    expect(asSeller[0]).not.toHaveProperty('cost_cents');
    expect(JSON.stringify(asSeller)).not.toContain('6500');
    expect((await call(t.app, seller, 'PATCH', `/api/products/${p.id}`, { costCents: 1 })).statusCode).toBe(403);
    expect((await call(t.app, seller, 'POST', '/api/products', { sku: 'X1', name: 'X', priceCents: 1, costCents: 1 })).statusCode).toBe(403);
    // editar só o preço não apaga o custo; null apaga
    expect((await call(t.app, mgr, 'PATCH', `/api/products/${p.id}`, { priceCents: 12000 })).json().cost_cents).toBe(6500);
    expect((await call(t.app, s, 'PATCH', `/api/products/${p.id}`, { costCents: 7000 })).json().cost_cents).toBe(7000);
    expect((await call(t.app, mgr, 'PATCH', `/api/products/${p.id}`, { costCents: null })).json().cost_cents).toBeNull();
    expect((await call(t.app, mgr, 'GET', '/api/products')).json()[0].cost_cents).toBeNull();
    // preço não muda por causa do custo
    expect((await call(t.app, mgr, 'GET', '/api/products')).json()[0].price_cents).toBe('12000');
  });

  it('o próprio banco esconde o custo do vendedor e de outra empresa', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const p = await createProduct(t.app, s, { costCents: 4200 });
    const asRole = (tenantId: string, userId: string, role: string, sql: string, params: unknown[] = []) =>
      t.db.withAuth({ tenantId, userId, role }, (c) => c.query(sql, params));
    expect((await asRole(s.tenantId, s.userId, 'owner', 'SELECT cost_cents FROM product_costs')).rows).toEqual([{ cost_cents: '4200' }]);
    expect((await asRole(s.tenantId, seller.userId, 'seller', 'SELECT cost_cents FROM product_costs')).rows).toEqual([]);
    await expect(asRole(s.tenantId, seller.userId, 'seller', 'INSERT INTO product_costs (tenant_id, product_id, cost_cents) VALUES ($1,$2,1)', [s.tenantId, p.id])).rejects.toThrow();
    expect((await asRole(s.tenantId, seller.userId, 'seller', 'UPDATE product_costs SET cost_cents = 1')).rowCount).toBe(0);
    const other = await signup(t.app);
    expect((await asRole(other.tenantId, other.userId, 'owner', 'SELECT cost_cents FROM product_costs')).rows).toEqual([]);
    expect((await asRole(s.tenantId, s.userId, 'owner', 'SELECT cost_cents FROM product_costs')).rows).toEqual([{ cost_cents: '4200' }]);
  });

  it('custo e margem nunca vão para a proposta: tela, lista, textos de envio e dados do PDF/link do cliente', async () => {
    const s = await signup(t.app);
    // Valores com sequência de 9-10 dígitos: não aparecem por acaso em timestamps (microssegundos têm 6 dígitos),
    // UUIDs, telefones ou tokens — senão a busca no JSON falha de forma intermitente.
    const priceCents = 1_999_999_999; // R$ 19.999.999,99
    const costCents = 987_654_321; // R$ 9.876.543,21
    const prod = await createProduct(t.app, s, { priceCents, costCents });
    const lead = await createLead(t.app, s, { phone: '+5521969252843', email: 'cliente@exemplo.com' });
    const created = await call(t.app, s, 'POST', '/api/proposals', { leadId: lead.id, items: [{ productId: prod.id, quantity: 2 }] }, { 'idempotency-key': randomUUID() });
    expect(created.statusCode).toBe(201);
    const p = created.json();
    const outputs: unknown[] = [
      p,
      (await call(t.app, s, 'GET', `/api/proposals/${p.id}`)).json(),
      (await call(t.app, s, 'GET', '/api/proposals')).json(),
      (await call(t.app, s, 'POST', `/api/proposals/${p.id}/share/link`)).json(),
    ];
    const wa = await call(t.app, s, 'POST', `/api/proposals/${p.id}/share/whatsapp`);
    outputs.push(wa.json());
    const token = String(wa.json().url).split('/').pop();
    // exatamente o que o PDF do cliente recebe para desenhar
    outputs.push((await t.db.withAnon((c) => c.query('SELECT proposal_by_share_token($1) AS d', [token]))).rows[0].d);
    const pdf = await call(t.app, s, 'GET', `/api/proposals/${p.id}/pdf`);
    expect(pdf.statusCode).toBe(200);
    const all = JSON.stringify(outputs);
    expect(all).toContain(String(priceCents)); // o preço está lá
    // custo e margem (unitários e do item com quantidade 2), em centavos e formatados
    const money = (c: number) => {
      const reais = Math.floor(c / 100);
      const cents = String(c % 100).padStart(2, '0');
      return [String(c), `${reais},${cents}`, `${reais}.${cents}`, `${reais.toLocaleString('pt-BR')},${cents}`];
    };
    const marginCents = priceCents - costCents;
    const leaks = [costCents, marginCents, costCents * 2, marginCents * 2].flatMap(money);
    const lower = all.toLowerCase();
    for (const leak of [...leaks, 'cost', 'custo', 'margin', 'margem']) expect(lower).not.toContain(leak);
    // além do texto, nenhuma chave sensível em nenhum nível dos objetos
    const keys = new Set<string>();
    const walk = (v: unknown) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { keys.add(k.toLowerCase()); walk(x); }
    };
    walk(outputs);
    for (const k of keys) expect(k).not.toMatch(/cost|custo|margin|margem/);
  });
});
