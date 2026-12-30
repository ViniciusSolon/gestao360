import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, stages, type Session, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

/** Proposta enviada (fica no funil, na etapa da proposta). */
async function sentProposal(s: Session, leadId: string) {
  const prod = await createProduct(t.app, s);
  const p = (await call(t.app, s, 'POST', '/api/proposals', { leadId, items: [{ productId: prod.id, quantity: 1 }] }, { 'idempotency-key': randomUUID() })).json();
  expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`)).statusCode).toBe(200);
  return p as { id: string; number: number };
}
const proposal = async (s: Session, id: string) => (await call(t.app, s, 'GET', `/api/proposals/${id}`)).json();
const lead = async (s: Session, id: string) => (await call(t.app, s, 'GET', `/api/leads/${id}`)).json();

describe('Motivo da perda (proposta recusada e card em Perdido)', () => {
  it('"Recusada" grava o motivo escolhido na proposta e no lead', async () => {
    const s = await signup(t.app);
    const l = await createLead(t.app, s, { name: 'Loja Centro' });
    const p = await sentProposal(s, l.id);
    const r = await call(t.app, s, 'POST', `/api/proposals/${p.id}/reject`, { lostReason: 'Preço alto: concorrente cobrou 8% a menos' });
    expect(r.statusCode, r.body).toBe(200);
    expect(await proposal(s, p.id)).toMatchObject({ status: 'rejected', lost_reason: 'Preço alto: concorrente cobrou 8% a menos' });
    expect(await lead(s, l.id)).toMatchObject({ status: 'lost', lost_reason: 'Preço alto: concorrente cobrou 8% a menos' });
  });

  it('sem motivo continua funcionando (integrações antigas): o lead recebe o motivo padrão', async () => {
    const s = await signup(t.app);
    const l = await createLead(t.app, s, { name: 'Mercado Sul' });
    const p = await sentProposal(s, l.id);
    expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/reject`)).statusCode).toBe(200);
    expect((await proposal(s, p.id)).lost_reason).toBeNull();
    expect((await lead(s, l.id)).lost_reason).toBe(`Proposta nº ${p.number} recusada`);
    // motivo grande demais é recusado e nada muda
    const l2 = await createLead(t.app, s, { name: 'Outro' });
    const p2 = await sentProposal(s, l2.id);
    expect((await call(t.app, s, 'POST', `/api/proposals/${p2.id}/reject`, { lostReason: 'x'.repeat(301) })).statusCode).toBe(400);
    expect((await proposal(s, p2.id)).status).toBe('sent');
  });

  it('arrastar a proposta para Perdido exige o motivo e mostra no card do funil', async () => {
    const s = await signup(t.app);
    const l = await createLead(t.app, s, { name: 'Atacado Norte' });
    const p = await sentProposal(s, l.id);
    const lost = (await stages(t.app, s)).find((x) => x.kind === 'lost')!;
    const no = await call(t.app, s, 'POST', `/api/proposals/${p.id}/stage`, { stageId: lost.id });
    expect(no.statusCode).toBe(422);
    expect(no.json().error).toBe('lost_reason_required');
    const ok = await call(t.app, s, 'POST', `/api/proposals/${p.id}/stage`, { stageId: lost.id, lostReason: 'Comprou do concorrente' });
    expect(ok.statusCode, ok.body).toBe(200);
    const pipelineId = (await lead(s, l.id)).pipeline_id ?? (await call(t.app, s, 'GET', '/api/pipelines')).json()[0].id;
    const board = (await call(t.app, s, 'GET', `/api/proposals/board?pipelineId=${pipelineId}`)).json();
    expect(board.find((x: any) => x.id === p.id)).toMatchObject({ status: 'rejected', lost_reason: 'Comprou do concorrente' });
    expect((await lead(s, l.id)).lost_reason).toBe('Comprou do concorrente');
  });

  it('outra empresa não recusa a proposta', async () => {
    const s = await signup(t.app);
    const other = await signup(t.app);
    const l = await createLead(t.app, s, { name: 'Cliente A' });
    const p = await sentProposal(s, l.id);
    expect((await call(t.app, other, 'POST', `/api/proposals/${p.id}/reject`, { lostReason: 'Preço alto' })).statusCode).toBe(404);
    expect((await proposal(s, p.id)).status).toBe('sent');
  });
});

describe('Editar produto depois de criado', () => {
  it('gerente edita todos os campos; descrição e NCM podem ser apagados', async () => {
    const s = await signup(t.app);
    const prod = await createProduct(t.app, s, { sku: 'CAD-01', name: 'Cadeira', description: 'Cadeira de escritório', priceCents: 50000, ncm: '94013000' });
    const r = await call(t.app, s, 'PATCH', `/api/products/${prod.id}`, {
      sku: 'CAD-01B', name: 'Cadeira ergonômica', description: 'Com apoio lombar', priceCents: 62000, ncm: '94017100', costCents: 30000, ipiBp: 500, active: true,
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ sku: 'CAD-01B', name: 'Cadeira ergonômica', description: 'Com apoio lombar', price_cents: '62000', ncm: '94017100', ipi_bp: 500, cost_cents: 30000 });

    // apagar descrição e NCM
    const clear = await call(t.app, s, 'PATCH', `/api/products/${prod.id}`, { description: null, ncm: null });
    expect(clear.json()).toMatchObject({ description: null, ncm: null, name: 'Cadeira ergonômica', price_cents: '62000' });

    // só ativar/desativar não mexe no resto
    await call(t.app, s, 'PATCH', `/api/products/${prod.id}`, { description: 'Volta a descrição' });
    const off = await call(t.app, s, 'PATCH', `/api/products/${prod.id}`, { active: false });
    expect(off.json()).toMatchObject({ active: false, description: 'Volta a descrição', ipi_bp: 500, sku: 'CAD-01B' });
  });

  it('proposta já feita mantém o preço da época', async () => {
    const s = await signup(t.app);
    const prod = await createProduct(t.app, s, { priceCents: 10000 });
    const l = await createLead(t.app, s);
    const p = (await call(t.app, s, 'POST', '/api/proposals', { leadId: l.id, items: [{ productId: prod.id, quantity: 1 }] }, { 'idempotency-key': randomUUID() })).json();
    await call(t.app, s, 'PATCH', `/api/products/${prod.id}`, { priceCents: 99900 });
    expect(Number((await proposal(s, p.id)).items[0].unit_price_cents)).toBe(10000);
  });

  it('SKU repetido é recusado com mensagem clara; vendedor e outra empresa não editam', async () => {
    const s = await signup(t.app);
    const a = await createProduct(t.app, s, { sku: 'A-1' });
    const b = await createProduct(t.app, s, { sku: 'B-1' });
    const dup = await call(t.app, s, 'PATCH', `/api/products/${b.id}`, { sku: 'a-1' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toMatchObject({ error: 'duplicate_sku', message: 'Já existe outro produto com este SKU' });
    expect((await call(t.app, s, 'PATCH', `/api/products/${b.id}`, { ncm: '123' })).statusCode).toBe(400);

    const seller = await addMember(t.app, s, 'seller');
    expect((await call(t.app, seller, 'PATCH', `/api/products/${a.id}`, { name: 'Hack' })).statusCode).toBe(403);
    const other = await signup(t.app);
    expect((await call(t.app, other, 'PATCH', `/api/products/${a.id}`, { name: 'Hack' })).statusCode).toBe(404);
    const list = (await call(t.app, s, 'GET', '/api/products')).json();
    expect(list.find((x: any) => x.id === a.id).name).toBe('Produto');
  });
});
