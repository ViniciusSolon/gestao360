import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

/** Consulta como o papel da API (g360_app, com RLS), no lugar da empresa: prova a trava do banco. */
async function asApp(s: Session, text: string, values: unknown[]) {
  const c = new pg.Client({ connectionString: inject('dbUrls').app });
  await c.connect();
  try {
    await c.query("SELECT set_config('app.tenant_id', $1, false), set_config('app.user_id', $2, false), set_config('app.role', 'owner', false)", [s.tenantId, s.userId]);
    return (await c.query(text, values)).rows;
  } finally { await c.end(); }
}

async function newProposal(s: Session, items: { productId: string; quantity: number; discountPercent?: number }[], extra: Record<string, unknown> = {}) {
  const l = await createLead(t.app, s);
  const r = await call(t.app, s, 'POST', '/api/proposals', { leadId: l.id, items, ...extra }, { 'idempotency-key': randomUUID() });
  expect(r.statusCode, r.body).toBe(201);
  return { ...r.json(), leadId: l.id } as { id: string; number: number; leadId: string; total_cents: string };
}
const get = async (s: Session, id: string) => (await call(t.app, s, 'GET', `/api/proposals/${id}`)).json();
const edit = (s: Session, id: string, body: unknown) => call(t.app, s, 'PUT', `/api/proposals/${id}`, body);

describe('Editar proposta já criada', () => {
  it('troca itens, quantidade, desconto e frete; o total é recalculado no servidor e o item antigo mantém o preço da época', async () => {
    const s = await signup(t.app);
    const a = await createProduct(t.app, s, { priceCents: 10000, taxRateBp: 0 });
    const b = await createProduct(t.app, s, { priceCents: 5000, taxRateBp: 0 });
    const p = await newProposal(s, [{ productId: a.id, quantity: 1 }]);
    expect(Number(p.total_cents)).toBe(10000);

    // o cadastro do produto A sobe de preço depois da proposta
    await call(t.app, s, 'PATCH', `/api/products/${a.id}`, { priceCents: 20000 });
    const r = await edit(s, p.id, {
      items: [{ productId: a.id, quantity: 2, discountPercent: 10 }, { productId: b.id, quantity: 1 }],
      freightCents: 1500, validUntil: '2027-02-28', notes: 'Entrega em 10 dias', totalCents: 1,
    });
    expect(r.statusCode, r.body).toBe(200);
    // A: 2 × 100,00 (preço da época) − 10% = 180,00; B: 50,00 (preço atual); frete 15,00
    expect(Number(r.json().total_cents)).toBe(18000 + 5000 + 1500);
    const full = await get(s, p.id);
    expect(full.items.map((i: any) => [i.product_id, Number(i.quantity), Number(i.unit_price_cents), i.discount_bp])).toEqual([
      [a.id, 2, 10000, 1000], [b.id, 1, 5000, 0],
    ]);
    expect(full).toMatchObject({ notes: 'Entrega em 10 dias', freight_cents: expect.anything() });
    expect(Number(full.freight_cents)).toBe(1500);

    // fica no histórico do lead
    const lead = (await call(t.app, s, 'GET', `/api/leads/${p.leadId}`)).json();
    const events = lead.events ?? (await call(t.app, s, 'GET', `/api/leads/${p.leadId}/events`)).json();
    expect(JSON.stringify(events)).toContain('proposal_updated');
  });

  it('enviada pode ser editada; aceita ou recusada não (API e banco)', async () => {
    const s = await signup(t.app);
    const prod = await createProduct(t.app, s);
    const sent = await newProposal(s, [{ productId: prod.id, quantity: 1 }]);
    await call(t.app, s, 'POST', `/api/proposals/${sent.id}/send`);
    expect((await edit(s, sent.id, { items: [{ productId: prod.id, quantity: 3 }] })).statusCode).toBe(200);
    expect(Number((await get(s, sent.id)).items[0].quantity)).toBe(3);

    const acc = await newProposal(s, [{ productId: prod.id, quantity: 1 }]);
    await call(t.app, s, 'POST', `/api/proposals/${acc.id}/send`);
    expect((await call(t.app, s, 'POST', `/api/proposals/${acc.id}/accept`)).statusCode).toBe(200);
    const no1 = await edit(s, acc.id, { items: [{ productId: prod.id, quantity: 9 }] });
    expect(no1.statusCode).toBe(409);
    expect(no1.json().error).toBe('not_editable');

    const rej = await newProposal(s, [{ productId: prod.id, quantity: 1 }]);
    await call(t.app, s, 'POST', `/api/proposals/${rej.id}/send`);
    await call(t.app, s, 'POST', `/api/proposals/${rej.id}/reject`, { lostReason: 'Preço alto' });
    expect((await edit(s, rej.id, { items: [{ productId: prod.id, quantity: 9 }] })).statusCode).toBe(409);
    expect(Number((await get(s, rej.id)).items[0].quantity)).toBe(1);

    // o banco também trava: nem o papel da API muda valor ou itens de proposta aceita
    await expect(asApp(s, 'UPDATE proposals SET total_cents = 1 WHERE id = $1', [acc.id])).rejects.toThrow(/não muda mais/);
    await expect(asApp(s, 'DELETE FROM proposal_items WHERE proposal_id = $1', [acc.id])).rejects.toThrow(/não muda mais/);
    expect(Number((await get(s, acc.id)).total_cents)).toBe(Number(acc.total_cents));
  });

  it('vendedor respeita o limite de desconto no que mudou; outra empresa não edita', async () => {
    const s = await signup(t.app);
    const prod = await createProduct(t.app, s);
    const seller = await addMember(t.app, s, 'seller');
    const p = await newProposal(seller, [{ productId: prod.id, quantity: 1, discountPercent: 5 }]);
    expect((await edit(seller, p.id, { items: [{ productId: prod.id, quantity: 1, discountPercent: 15 }] })).statusCode).toBe(403);
    expect((await get(s, p.id)).items[0].discount_bp).toBe(500);
    // desconto maior dado pelo gerente pode continuar quando o vendedor edita outra coisa
    expect((await edit(s, p.id, { items: [{ productId: prod.id, quantity: 1, discountPercent: 15 }] })).statusCode).toBe(200);
    expect((await edit(seller, p.id, { items: [{ productId: prod.id, quantity: 4, discountPercent: 15 }] })).statusCode).toBe(200);

    const other = await signup(t.app);
    expect((await edit(other, p.id, { items: [{ productId: prod.id, quantity: 1 }] })).statusCode).toBe(404);
    expect(Number((await get(s, p.id)).items[0].quantity)).toBe(4);
  });

  it('produto desativado continua no item que já estava, mas não entra como novo', async () => {
    const s = await signup(t.app);
    const a = await createProduct(t.app, s);
    const b = await createProduct(t.app, s);
    const p = await newProposal(s, [{ productId: a.id, quantity: 1 }]);
    await call(t.app, s, 'PATCH', `/api/products/${a.id}`, { active: false });
    await call(t.app, s, 'PATCH', `/api/products/${b.id}`, { active: false });
    expect((await edit(s, p.id, { items: [{ productId: a.id, quantity: 2 }] })).statusCode).toBe(200);
    const r = await edit(s, p.id, { items: [{ productId: a.id, quantity: 2 }, { productId: b.id, quantity: 1 }] });
    expect(r.statusCode).toBe(422);
    expect((await get(s, p.id)).items).toHaveLength(1);
  });
});
