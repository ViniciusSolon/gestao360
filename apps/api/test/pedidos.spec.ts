import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

/** Proposta enviada e aceita (vira pedido). */
async function sale(s: Session, leadId: string, productBy: Session = s) {
  const prod = await createProduct(t.app, productBy);
  const p = (await call(t.app, s, 'POST', '/api/proposals', { leadId, items: [{ productId: prod.id, quantity: 1 }] }, { 'idempotency-key': randomUUID() })).json();
  expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`)).statusCode).toBe(200);
  const r = await call(t.app, s, 'POST', `/api/proposals/${p.id}/accept`);
  expect(r.statusCode, r.body).toBe(200);
  return p;
}
const orders = async (s: Session, qs = '') => {
  const r = await call(t.app, s, 'GET', `/api/orders${qs}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as any[];
};
const newStage = async (s: Session, name: string) => {
  const r = await call(t.app, s, 'POST', '/api/order-stages', { name });
  expect(r.statusCode, r.body).toBe(201);
  return r.json();
};

describe('Pedidos e fases do pedido', () => {
  it('proposta aceita vira pedido; sem fases, fica sem fase até a primeira fase ser cadastrada', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s, { name: 'Metalúrgica Sul' });
    const p = await sale(s, lead.id);
    const [o] = await orders(s);
    expect(o).toMatchObject({ proposal_id: p.id, number: p.number, stage_id: null, lead_name: 'Metalúrgica Sul', total_cents: p.total_cents });
    expect((await call(t.app, s, 'GET', '/api/order-stages')).json()).toEqual([]);

    const a = await newStage(s, 'Aguardando análise');
    expect((await orders(s))[0].stage_id).toBe(a.id); // os sem fase entram na primeira
    await newStage(s, 'Em separação');
    const lead2 = await createLead(t.app, s);
    const p2 = await sale(s, lead2.id);
    expect((await orders(s)).find((x) => x.proposal_id === p2.id).stage_id).toBe(a.id); // novo pedido: primeira fase
  });

  it('fases: só admin cadastra, renomeia, ordena e exclui; nome repetido e fase com pedido são barrados', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    expect((await call(t.app, seller, 'POST', '/api/order-stages', { name: 'X' })).statusCode).toBe(403);
    const a = await newStage(s, 'Aguardando análise');
    const b = await newStage(s, 'Faturado');
    expect((await call(t.app, s, 'POST', '/api/order-stages', { name: ' faturado ' })).statusCode).toBe(409);
    expect((await call(t.app, s, 'POST', '/api/order-stages', { name: '   ' })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PATCH', `/api/order-stages/${b.id}`, { name: 'Faturado e enviado' })).json().name).toBe('Faturado e enviado');
    expect((await call(t.app, seller, 'PATCH', `/api/order-stages/${b.id}`, { name: 'Y' })).statusCode).toBe(403);

    const re = await call(t.app, s, 'PUT', '/api/order-stages/order', { ids: [b.id, a.id] });
    expect(re.json().map((x: any) => x.id)).toEqual([b.id, a.id]);
    expect((await call(t.app, s, 'PUT', '/api/order-stages/order', { ids: [b.id] })).json().error).toBe('invalid_order');
    expect((await call(t.app, seller, 'GET', '/api/order-stages')).json().map((x: any) => x.name)).toEqual(['Faturado e enviado', 'Aguardando análise']);

    const lead = await createLead(t.app, s);
    await sale(s, lead.id); // entra na primeira fase (b)
    const del = await call(t.app, s, 'DELETE', `/api/order-stages/${b.id}`);
    expect(del.statusCode).toBe(409);
    expect(del.json().error).toBe('stage_has_orders');
    expect((await call(t.app, s, 'DELETE', `/api/order-stages/${a.id}`)).statusCode).toBe(200);
  });

  it('arrastar o pedido muda a fase; filtra por fase e busca por nome ou número', async () => {
    const s = await signup(t.app);
    const a = await newStage(s, 'Aguardando análise');
    const b = await newStage(s, 'Em separação');
    const l1 = await createLead(t.app, s, { name: 'Atacado Norte' });
    const l2 = await createLead(t.app, s, { name: 'Loja Centro' });
    await sale(s, l1.id);
    const p2 = await sale(s, l2.id);
    const o2 = (await orders(s)).find((x) => x.proposal_id === p2.id);
    // regra da 053: o pedido só sai da 1ª fase com o crédito do cliente definido (0 vale)
    expect((await call(t.app, s, 'PUT', `/api/gestao/customers/${o2.customer_id}/credit`, { creditCents: 0 })).statusCode).toBe(200);
    const r = await call(t.app, s, 'POST', `/api/orders/${o2.id}/stage`, { stageId: b.id });
    expect(r.statusCode, r.body).toBe(200);
    expect((await orders(s, `?stageId=${b.id}`)).map((x) => x.lead_name)).toEqual(['Loja Centro']);
    expect((await orders(s, `?stageId=${a.id}`)).map((x) => x.lead_name)).toEqual(['Atacado Norte']);
    expect((await orders(s, '?q=atacado')).map((x) => x.lead_name)).toEqual(['Atacado Norte']);
    expect((await orders(s, `?q=${p2.number}`)).map((x) => x.lead_name)).toEqual(['Loja Centro']);
    expect((await call(t.app, s, 'POST', `/api/orders/${o2.id}/stage`, { stageId: randomUUID() })).json().error).toBe('invalid_stage');
  });

  it('vendedor vê e move só os pedidos das propostas dele', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const a = await newStage(s, 'Aguardando análise');
    const b = await newStage(s, 'Em separação');
    const mine = await createLead(t.app, seller, { name: 'Do vendedor' });
    await sale(seller, mine.id, s);
    const theirs = await createLead(t.app, s, { name: 'Do dono' });
    await sale(s, theirs.id);
    const seen = await orders(seller);
    expect(seen.map((x) => x.lead_name)).toEqual(['Do vendedor']);
    const other = (await orders(s)).find((x) => x.lead_name === 'Do dono');
    // regra da 053: crédito definido (0 vale) para os pedidos poderem sair da 1ª fase
    for (const o of await orders(s)) {
      expect((await call(t.app, s, 'PUT', `/api/gestao/customers/${o.customer_id}/credit`, { creditCents: 0 })).statusCode).toBe(200);
    }
    expect((await call(t.app, seller, 'POST', `/api/orders/${other.id}/stage`, { stageId: b.id })).statusCode).toBe(404);
    expect((await call(t.app, seller, 'POST', `/api/orders/${seen[0].id}/stage`, { stageId: b.id })).statusCode).toBe(200);
    expect((await orders(s)).find((x) => x.lead_name === 'Do dono').stage_id).toBe(a.id);
  });

  it('pedidos de outra empresa não aparecem', async () => {
    const s1 = await signup(t.app);
    const s2 = await signup(t.app);
    const lead = await createLead(t.app, s1);
    await sale(s1, lead.id);
    expect(await orders(s2)).toEqual([]);
    const [o] = await orders(s1);
    const st = await newStage(s2, 'Fase B');
    expect((await call(t.app, s2, 'POST', `/api/orders/${o.id}/stage`, { stageId: st.id })).statusCode).toBe(404);
  });
});

describe('Automação não leva o lead para a etapa da proposta sem proposta', () => {
  it('a ação "mover etapa" falha com o motivo e o lead fica onde estava', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const st = (await call(t.app, s, 'GET', '/api/stages')).json() as any[];
    const neg = st.find((x) => x.name === 'Negociação');
    const qual = st.find((x) => x.name === 'Qualificado');
    const graph = {
      nodes: [
        { id: 't', type: 'trigger', data: { kind: 'manual' }, position: { x: 0, y: 0 } },
        { id: 'a', type: 'action', data: { actions: [{ type: 'move_stage', stageId: neg.id }] }, position: { x: 300, y: 0 } },
      ],
      edges: [{ id: 'e0', source: 't', target: 'a', sourceHandle: 'next' }],
    };
    const auto = (await call(t.app, s, 'POST', '/api/automations', { name: 'Empurrar', group: 'Vendas', graph })).json().automation;
    expect((await call(t.app, s, 'POST', `/api/automations/${auto.id}/enable`, { enabled: true })).statusCode).toBe(200);
    const lead = await createLead(t.app, s, { stageId: qual.id });
    expect((await call(t.app, s, 'POST', `/api/automations/${auto.id}/run`, { leadIds: [lead.id] })).json()).toEqual({ started: 1 });
    await drainJobs(t.deps);
    expect((await t.db.platform.query('SELECT stage_id FROM leads WHERE id = $1', [lead.id])).rows[0].stage_id).toBe(qual.id);
    const logs = JSON.stringify((await t.db.platform.query('SELECT * FROM automation_runs WHERE automation_id = $1', [auto.id])).rows);
    expect(logs).toContain('Vincule uma proposta');
  });
});
