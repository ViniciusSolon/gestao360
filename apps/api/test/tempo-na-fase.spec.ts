import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';

/** Há quanto tempo o card está na fase atual (migration 056): leads, cards de proposta e pedidos. */
let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

type Stage = { id: string; pipeline_id: string; name: string };
async function funnel(s: Session) {
  const all = (await call(t.app, s, 'GET', '/api/stages')).json() as Stage[];
  const pid = all[0].pipeline_id;
  const by = (name: string) => all.find((x) => x.pipeline_id === pid && x.name === name)!;
  return { pid, novo: by('Novo lead'), qual: by('Qualificado'), prop: by('Proposta enviada'), neg: by('Negociação') };
}
/** Volta a data de entrada na fase em N dias (direto no banco, como se o tempo tivesse passado). */
async function age(table: 'leads' | 'proposals' | 'orders', id: string, days: number) {
  // pelo dono do banco: nem o app nem a plataforma gravam essa coluna
  const owner = new pg.Client({ connectionString: inject('dbUrls').owner });
  await owner.connect();
  try {
    await owner.query(`UPDATE ${table} SET stage_entered_at = now() - make_interval(days => $2) WHERE id = $1`, [id, days]);
  } finally {
    await owner.end();
  }
}
const enteredAt = async (table: 'leads' | 'proposals' | 'orders', id: string) =>
  new Date((await t.db.platform.query(`SELECT stage_entered_at FROM ${table} WHERE id = $1`, [id])).rows[0].stage_entered_at as string);
const recent = (d: Date) => Date.now() - d.getTime() < 60_000;
const daysAgo = (d: Date) => Math.round((Date.now() - d.getTime()) / 86_400_000);

async function proposal(s: Session, leadId: string) {
  const prod = await createProduct(t.app, s);
  const r = await call(t.app, s, 'POST', '/api/proposals', { leadId, items: [{ productId: prod.id, quantity: 1 }] }, { 'idempotency-key': randomUUID() });
  expect(r.statusCode, r.body).toBe(201);
  return r.json();
}

describe('Tempo na fase atual (cards do kanban)', () => {
  it('lead: vem no quadro; só muda quando troca de etapa, não ao editar o lead', async () => {
    const s = await signup(t.app);
    const f = await funnel(s);
    const l = await createLead(t.app, s, { stageId: f.novo.id, name: 'Padaria Sol' });
    expect(recent(await enteredAt('leads', l.id))).toBe(true);

    await age('leads', l.id, 5);
    // editar o lead não é mudança de fase
    expect((await call(t.app, s, 'PATCH', `/api/leads/${l.id}`, { company: 'Padaria Sol Ltda' })).statusCode).toBe(200);
    expect(daysAgo(await enteredAt('leads', l.id))).toBe(5);
    // o quadro devolve a data
    const list = (await call(t.app, s, 'GET', `/api/leads?pipelineId=${f.pid}`)).json() as any;
    const row = (Array.isArray(list) ? list : list.items).find((x: any) => x.id === l.id);
    expect(daysAgo(new Date(row.stage_entered_at))).toBe(5);

    // trocar de etapa zera
    expect((await call(t.app, s, 'POST', `/api/leads/${l.id}/move`, { stageId: f.qual.id })).statusCode).toBe(200);
    expect(recent(await enteredAt('leads', l.id))).toBe(true);
  });

  it('card de proposta: entra no funil com a data de agora e zera ao mudar de etapa', async () => {
    const s = await signup(t.app);
    const f = await funnel(s);
    const l = await createLead(t.app, s, { stageId: f.qual.id });
    const p = await proposal(s, l.id);
    const link = await call(t.app, s, 'POST', `/api/proposals/${p.id}/stage`, { stageId: f.prop.id });
    expect(link.statusCode, link.body).toBe(200);
    expect(recent(await enteredAt('proposals', p.id))).toBe(true);

    await age('proposals', p.id, 3);
    const board = (await call(t.app, s, 'GET', `/api/proposals/board?pipelineId=${f.pid}`)).json() as any[];
    expect(daysAgo(new Date(board.find((x) => x.id === p.id).stage_entered_at))).toBe(3);

    expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/stage`, { stageId: f.neg.id })).statusCode).toBe(200);
    expect(recent(await enteredAt('proposals', p.id))).toBe(true);
  });

  it('pedido: zera ao mudar de fase; ganhar a primeira fase cadastrada não conta como mudança', async () => {
    const s = await signup(t.app);
    const l = await createLead(t.app, s, { name: 'Atacado Norte' });
    const p = await proposal(s, l.id);
    expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`)).statusCode).toBe(200);
    expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/accept`)).statusCode).toBe(200);
    const o = ((await call(t.app, s, 'GET', '/api/orders')).json() as any[])[0];
    expect(o.stage_id).toBeNull();
    await age('orders', o.id, 4);

    // empresa cadastra a primeira fase: o pedido aparece nela, mas está parado desde que foi criado
    const a = (await call(t.app, s, 'POST', '/api/order-stages', { name: 'Aguardando análise' })).json();
    const b = (await call(t.app, s, 'POST', '/api/order-stages', { name: 'Em separação' })).json();
    let row = ((await call(t.app, s, 'GET', '/api/orders')).json() as any[])[0];
    expect(row.stage_id).toBe(a.id);
    expect(daysAgo(new Date(row.stage_entered_at))).toBe(4);

    expect((await call(t.app, s, 'PUT', `/api/gestao/customers/${row.customer_id}/credit`, { creditCents: 0 })).statusCode).toBe(200);
    const mv = await call(t.app, s, 'POST', `/api/orders/${o.id}/stage`, { stageId: b.id });
    expect(mv.statusCode, mv.body).toBe(200);
    row = ((await call(t.app, s, 'GET', '/api/orders')).json() as any[])[0];
    expect(recent(new Date(row.stage_entered_at))).toBe(true);
  });

  it('o app não consegue gravar a data direto (só o gatilho do banco grava)', async () => {
    const s = await signup(t.app);
    const f = await funnel(s);
    const l = await createLead(t.app, s, { stageId: f.novo.id });
    for (const table of ['leads', 'proposals', 'orders']) {
      await expect(t.db.withAuth({ tenantId: s.tenantId, userId: s.userId, role: 'owner' } as any,
        (c) => c.query(`UPDATE ${table} SET stage_entered_at = now() - interval '30 days' WHERE id = $1`, [l.id]))).rejects.toThrow(/permission denied/);
    }
  });
});
