import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const names = (rows: any[]) => rows.map((r) => r.name).sort();
const leads = async (s: Session, qs = '') => (await call(t.app, s, 'GET', `/api/leads${qs}`)).json() as any[];

describe('Cadastro de Leads', () => {
  it('vendedor vê no cadastro só os leads em que ELE é o responsável (nem os de outros, nem os sem responsável)', async () => {
    const owner = await signup(t.app);
    const seller = await addMember(t.app, owner, 'seller');
    await createLead(t.app, seller, { name: 'Meu' });
    await createLead(t.app, owner, { name: 'Do dono' });
    const semDono = await createLead(t.app, owner, { name: 'Sem responsável' });
    await call(t.app, owner, 'PATCH', `/api/leads/${semDono.id}`, { ownerId: null });
    expect(names(await leads(seller, '?onlyMine=true'))).toEqual(['Meu']);
    // gerente/dono: o filtro "só meus" não esconde nada (veem todos no cadastro)
    expect(names(await leads(owner, '?onlyMine=true'))).toEqual(['Do dono', 'Meu', 'Sem responsável']);
  });

  it('marca e desmarca lead recorrente; filtra recorrentes', async () => {
    const s = await signup(t.app);
    const a = await createLead(t.app, s, { name: 'Cliente antigo', isRecurring: true });
    const b = await createLead(t.app, s, { name: 'Novo' });
    expect([a.is_recurring, b.is_recurring]).toEqual([true, false]);
    expect(names(await leads(s, '?recurring=true'))).toEqual(['Cliente antigo']);
    await call(t.app, s, 'PATCH', `/api/leads/${b.id}`, { isRecurring: true });
    await call(t.app, s, 'PATCH', `/api/leads/${a.id}`, { isRecurring: false });
    expect(names(await leads(s, '?recurring=true'))).toEqual(['Novo']);
    // editar outro campo não mexe no recorrente
    await call(t.app, s, 'PATCH', `/api/leads/${b.id}`, { company: 'ACME 2' });
    expect((await call(t.app, s, 'GET', `/api/leads/${b.id}`)).json().is_recurring).toBe(true);
  });

  it('filtra por funil', async () => {
    const s = await signup(t.app);
    const pv = (await call(t.app, s, 'POST', '/api/pipelines', { name: 'Pós-venda' })).json();
    await createLead(t.app, s, { name: 'No principal' });
    await createLead(t.app, s, { name: 'No pós-venda', stageId: pv.stages[0].id });
    expect(names(await leads(s, `?pipelineId=${pv.id}`))).toEqual(['No pós-venda']);
  });
});

describe('Propostas: filtro por data de criação e previsão de fechamento', () => {
  it('filtra pelos intervalos (cada ponta é opcional)', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s);
    const prod = await createProduct(t.app, s);
    const mk = async (close: string | null) =>
      (await call(t.app, s, 'POST', '/api/proposals', { leadId: lead.id, items: [{ productId: prod.id, quantity: 1 }], expectedCloseDate: close }, { 'idempotency-key': randomUUID() })).json();
    const p1 = await mk('2026-12-05');
    const p2 = await mk('2027-01-20');
    const p3 = await mk(null);
    await t.db.platform.query(`UPDATE proposals SET created_at = '2026-10-10T15:00:00Z' WHERE id = $1`, [p1.id]);
    const ids = async (qs: string) => (await call(t.app, s, 'GET', `/api/proposals?${qs}`)).json().map((p: any) => p.id).sort();
    expect(await ids('closeFrom=2026-12-01&closeTo=2026-12-31')).toEqual([p1.id]);
    expect(await ids('closeFrom=2027-01-01')).toEqual([p2.id]);
    expect(await ids('createdTo=2026-10-31')).toEqual([p1.id]);
    expect(await ids('createdFrom=2026-11-01')).toEqual([p2.id, p3.id].sort());
    expect((await call(t.app, s, 'GET', '/api/proposals?closeFrom=ontem')).statusCode).toBe(400);
  });
});

describe('Comercial: propostas abertas', () => {
  it('conta rascunhos e enviadas (não aceitas/recusadas), com o valor; vendedor vê só as dele', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const lead = await createLead(t.app, s);
    const prod = await createProduct(t.app, s);
    const mk = async (who: Session, leadId: string) =>
      (await call(t.app, who, 'POST', '/api/proposals', { leadId, items: [{ productId: prod.id, quantity: 1 }] }, { 'idempotency-key': randomUUID() })).json();
    const a = await mk(s, lead.id);              // rascunho
    const b = await mk(s, lead.id);
    await call(t.app, s, 'POST', `/api/proposals/${b.id}/send`); // enviada
    const c = await mk(s, lead.id);
    await call(t.app, s, 'POST', `/api/proposals/${c.id}/send`);
    await call(t.app, s, 'POST', `/api/proposals/${c.id}/reject`); // recusada: fora
    const sl = await createLead(t.app, seller, { name: 'Do vendedor' });
    const d = await mk(seller, sl.id);
    const k = (await call(t.app, s, 'GET', '/api/dashboard')).json().kpis.openProposals;
    expect([k.value, k.sent, k.valueCents]).toEqual([3, 1, Number(a.total_cents) + Number(b.total_cents) + Number(d.total_cents)]);
    const ks = (await call(t.app, seller, 'GET', '/api/dashboard')).json().kpis.openProposals;
    expect([ks.value, ks.valueCents]).toEqual([1, Number(d.total_cents)]);
  });
});
