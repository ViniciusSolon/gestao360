import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

type Stage = { id: string; pipeline_id: string; name: string; kind: string; position: number; requires_proposal: boolean };
async function funnel(s: Session) {
  const all = (await call(t.app, s, 'GET', '/api/stages')).json() as Stage[];
  const pid = all[0].pipeline_id;
  const st = all.filter((x) => x.pipeline_id === pid);
  const by = (name: string) => st.find((x) => x.name === name)!;
  return { pid, st, novo: by('Novo lead'), qual: by('Qualificado'), prop: by('Proposta enviada'), neg: by('Negociação'), won: by('Ganho'), lost: by('Perdido') };
}
async function proposal(s: Session, leadId: string, extra: Record<string, unknown> = {}, productBy: Session = s) {
  const prod = await createProduct(t.app, productBy);
  const r = await call(t.app, s, 'POST', '/api/proposals', { leadId, items: [{ productId: prod.id, quantity: 2 }], ...extra }, { 'idempotency-key': randomUUID() });
  expect(r.statusCode, r.body).toBe(201);
  return r.json();
}
const lead = async (id: string) => (await t.db.platform.query('SELECT stage_id, status, lost_reason, value_cents FROM leads WHERE id = $1', [id])).rows[0];
const prop = async (id: string) => (await t.db.platform.query('SELECT stage_id, status, sent_at, decided_at FROM proposals WHERE id = $1', [id])).rows[0];
const board = async (s: Session, pid: string) => {
  const r = await call(t.app, s, 'GET', `/api/proposals/board?pipelineId=${pid}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as any[];
};
const toStage = (s: Session, id: string, body: Record<string, unknown>) => call(t.app, s, 'POST', `/api/proposals/${id}/stage`, body);

describe('Funil com propostas', () => {
  it('empresa nova já vem com "Proposta enviada" como etapa da proposta', async () => {
    const s = await signup(t.app);
    const f = await funnel(s);
    expect(f.st.filter((x) => x.requires_proposal).map((x) => x.name)).toEqual(['Proposta enviada']);
  });

  it('quando a proposta é enviada, ganha card em "Proposta enviada" e leva o lead junto', async () => {
    const s = await signup(t.app);
    const f = await funnel(s);
    const l = await createLead(t.app, s, { stageId: f.qual.id });
    const p = await proposal(s, l.id);
    expect(await board(s, f.pid)).toEqual([]); // rascunho não tem card
    expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`)).statusCode).toBe(200);
    expect((await prop(p.id)).stage_id).toBe(f.prop.id);
    expect((await lead(l.id)).stage_id).toBe(f.prop.id);
    const [card] = await board(s, f.pid);
    expect(card).toMatchObject({ id: p.id, number: p.number, status: 'sent', stage_id: f.prop.id, lead_id: l.id, lead_name: l.name });
    // o lead some como card (já tem proposta no funil)
    const leads = (await call(t.app, s, 'GET', '/api/leads')).json();
    const row = (leads.items ?? leads).find((x: any) => x.id === l.id);
    expect(row.has_proposal_card).toBe(true);
  });

  it('marcar como enviada pelo link também cria o card', async () => {
    const s = await signup(t.app);
    const f = await funnel(s);
    const l = await createLead(t.app, s, { stageId: f.qual.id });
    const p = await proposal(s, l.id);
    const r = await call(t.app, s, 'POST', `/api/proposals/${p.id}/share/link`, { markSent: true });
    expect(r.statusCode, r.body).toBe(200);
    expect((await prop(p.id)).stage_id).toBe(f.prop.id);
  });

  it('lead não entra da etapa da proposta para frente sem proposta; antes dela, anda livre', async () => {
    const s = await signup(t.app);
    const f = await funnel(s);
    const l = await createLead(t.app, s, { stageId: f.novo.id });
    expect((await call(t.app, s, 'POST', `/api/leads/${l.id}/move`, { stageId: f.qual.id })).statusCode).toBe(200);
    for (const st of [f.prop, f.neg, f.won]) {
      const r = await call(t.app, s, 'POST', `/api/leads/${l.id}/move`, { stageId: st.id });
      expect(r.statusCode).toBe(422);
      expect(r.json().error).toBe('proposal_required');
    }
    // perdido sem proposta continua valendo
    expect((await call(t.app, s, 'POST', `/api/leads/${l.id}/move`, { stageId: f.lost.id, lostReason: 'Sem verba' })).statusCode).toBe(200);
  });

  it('vincular rascunho pelo popup: vira enviada, card na etapa escolhida e lead junto', async () => {
    const s = await signup(t.app);
    const f = await funnel(s);
    const l = await createLead(t.app, s, { stageId: f.qual.id });
    const p = await proposal(s, l.id);
    const r = await toStage(s, p.id, { stageId: f.neg.id });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().share_token).toBeUndefined();
    const row = await prop(p.id);
    expect(row).toMatchObject({ stage_id: f.neg.id, status: 'sent' });
    expect(row.sent_at).not.toBeNull();
    expect((await lead(l.id)).stage_id).toBe(f.neg.id);
  });

  it('arrastar para Ganho aceita a proposta: lead ganho com o valor, carteira e automação "Lead ganho"', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const f = await funnel(s);
    const tag = (await call(t.app, s, 'POST', '/api/tags', { name: 'Ganho', color: '#2563eb' })).json();
    const tagId = (tag.tag ?? tag).id;
    const auto = (await call(t.app, s, 'POST', '/api/automations', { name: 'Pós-venda', group: 'Vendas', graph: {
      nodes: [
        { id: 't', type: 'trigger', data: { kind: 'lead_won' }, position: { x: 0, y: 0 } },
        { id: 'a', type: 'action', data: { actions: [{ type: 'add_tags', tagIds: [tagId] }] }, position: { x: 300, y: 0 } },
      ],
      edges: [{ id: 'e0', source: 't', target: 'a', sourceHandle: 'next' }],
    } })).json().automation;
    expect((await call(t.app, s, 'POST', `/api/automations/${auto.id}/enable`, { enabled: true })).statusCode).toBe(200);

    const l = await createLead(t.app, s, { stageId: f.qual.id, cnpj: '11.222.333/0001-81' });
    const p = await proposal(s, l.id);
    await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`);
    const r = await toStage(s, p.id, { stageId: f.won.id });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().status).toBe('accepted');
    expect((await prop(p.id)).decided_at).not.toBeNull();
    expect(await lead(l.id)).toMatchObject({ stage_id: f.won.id, status: 'won', value_cents: p.total_cents });
    const ev = (await t.db.platform.query(`SELECT type FROM lead_events WHERE lead_id = $1 AND type IN ('stage_changed','proposal_accepted') ORDER BY id`, [l.id])).rows.map((x) => x.type);
    expect(ev.slice(-2)).toEqual(['stage_changed', 'proposal_accepted']);
    const sale = (await t.db.platform.query('SELECT count(*)::int AS n FROM customer_purchases WHERE proposal_id = $1', [p.id])).rows[0].n;
    expect(sale).toBe(1);
    await drainJobs(t.deps);
    const tags = (await t.db.platform.query('SELECT t.name FROM lead_tags lt JOIN tags t ON t.id = lt.tag_id WHERE lt.lead_id = $1', [l.id])).rows.map((x) => x.name);
    expect(tags).toEqual(['Ganho']);
    // o mesmo lead pode ter mais de uma venda (migration 051): a segunda proposta também é aceita
    const p2 = await proposal(s, l.id);
    expect((await toStage(s, p2.id, { stageId: f.neg.id })).statusCode).toBe(200);
    const again = await toStage(s, p2.id, { stageId: f.won.id });
    expect(again.statusCode, again.body).toBe(200);
    expect((await prop(p2.id)).status).toBe('accepted');
    expect(await lead(l.id)).toMatchObject({ stage_id: f.won.id, status: 'won', value_cents: String(Number(p.total_cents) + Number(p2.total_cents)) });
    const sales = (await t.db.platform.query('SELECT count(*)::int AS n FROM customer_purchases WHERE lead_id = $1', [l.id])).rows[0].n;
    expect(sales).toBe(2);
    // aceita não volta nem é recusada
    expect((await toStage(s, p.id, { stageId: f.neg.id })).json().error).toBe('proposal_decided');
    expect((await toStage(s, p.id, { stageId: f.lost.id, lostReason: 'x' })).json().error).toBe('proposal_decided');
  });

  it('aceitar pela tela da proposta também põe o card em Ganho', async () => {
    const s = await signup(t.app);
    const f = await funnel(s);
    const l = await createLead(t.app, s, { stageId: f.qual.id });
    const p = await proposal(s, l.id);
    await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`);
    expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/accept`)).statusCode).toBe(200);
    expect((await prop(p.id)).stage_id).toBe(f.won.id);
    expect((await lead(l.id)).stage_id).toBe(f.won.id);
  });

  it('duas propostas = dois cards; recusar uma mantém o lead aberto; recusar todas deixa o lead perdido', async () => {
    const s = await signup(t.app);
    const f = await funnel(s);
    const l = await createLead(t.app, s, { stageId: f.qual.id });
    const p1 = await proposal(s, l.id);
    const p2 = await proposal(s, l.id);
    await call(t.app, s, 'POST', `/api/proposals/${p1.id}/send`);
    await call(t.app, s, 'POST', `/api/proposals/${p2.id}/send`);
    expect((await toStage(s, p2.id, { stageId: f.neg.id })).statusCode).toBe(200);
    expect((await board(s, f.pid)).map((x) => x.id).sort()).toEqual([p1.id, p2.id].sort());
    expect((await lead(l.id)).stage_id).toBe(f.neg.id); // a etapa mais avançada

    const noReason = await toStage(s, p2.id, { stageId: f.lost.id });
    expect(noReason.json().error).toBe('lost_reason_required');
    expect((await toStage(s, p2.id, { stageId: f.lost.id, lostReason: 'Preço' })).statusCode).toBe(200);
    expect(await lead(l.id)).toMatchObject({ stage_id: f.prop.id, status: 'open' });

    expect((await call(t.app, s, 'POST', `/api/proposals/${p1.id}/reject`)).statusCode).toBe(200);
    expect((await prop(p1.id)).stage_id).toBe(f.lost.id);
    expect(await lead(l.id)).toMatchObject({ stage_id: f.lost.id, status: 'lost', lost_reason: `Proposta nº ${p1.number} recusada` });
  });

  it('proposta não volta para antes da etapa da proposta; recusada não reabre', async () => {
    const s = await signup(t.app);
    const f = await funnel(s);
    const l = await createLead(t.app, s, { stageId: f.qual.id });
    const p = await proposal(s, l.id);
    await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`);
    expect((await toStage(s, p.id, { stageId: f.qual.id })).json().error).toBe('before_proposal_stage');
    await toStage(s, p.id, { stageId: f.lost.id, lostReason: 'Sumiu' });
    expect((await toStage(s, p.id, { stageId: f.neg.id })).json().error).toBe('proposal_decided');
    // etapa de outro funil
    const other = (await call(t.app, s, 'POST', '/api/pipelines', { name: 'Outro' })).json().stages[0];
    expect((await toStage(s, p.id, { stageId: other.id })).json().error).toBe('invalid_stage');
  });

  it('funil sem etapa da proposta continua como antes (sem cards, lead vai direto para Ganho)', async () => {
    const s = await signup(t.app);
    const pf = (await call(t.app, s, 'POST', '/api/pipelines', { name: 'Simples' })).json();
    const open = pf.stages.find((x: any) => x.kind === 'open');
    const won = pf.stages.find((x: any) => x.kind === 'won');
    const l = await createLead(t.app, s, { stageId: open.id });
    const p = await proposal(s, l.id);
    await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`);
    expect((await prop(p.id)).stage_id).toBeNull();
    expect((await toStage(s, p.id, { stageId: won.id })).json().error).toBe('no_proposal_stage');
    expect((await call(t.app, s, 'POST', `/api/leads/${l.id}/move`, { stageId: won.id })).statusCode).toBe(200);
  });

  it('vendedor vê no quadro só as propostas dele e não mexe nas dos outros', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const f = await funnel(s);
    const mine = await createLead(t.app, seller, { stageId: f.qual.id });
    const pm = await proposal(seller, mine.id, {}, s);
    await call(t.app, seller, 'POST', `/api/proposals/${pm.id}/send`);
    const theirs = await createLead(t.app, s, { stageId: f.qual.id });
    const pt = await proposal(s, theirs.id);
    await call(t.app, s, 'POST', `/api/proposals/${pt.id}/send`);
    expect((await board(seller, f.pid)).map((x) => x.id)).toEqual([pm.id]);
    expect((await board(s, f.pid)).map((x) => x.id).sort()).toEqual([pm.id, pt.id].sort());
    expect((await toStage(seller, pt.id, { stageId: f.neg.id })).statusCode).toBe(404);
  });

  it('etapa da proposta: só admin marca, uma por funil, só etapa aberta; etapa com propostas não é excluída', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const f = await funnel(s);
    expect((await call(t.app, seller, 'PATCH', `/api/stages/${f.neg.id}`, { requiresProposal: true })).statusCode).toBe(403);
    expect((await call(t.app, s, 'PATCH', `/api/stages/${f.won.id}`, { requiresProposal: true })).json().error).toBe('invalid_stage');
    expect((await call(t.app, s, 'PATCH', `/api/stages/${f.prop.id}`, { kind: 'won' })).json().error).toBe('invalid_stage');
    const r = await call(t.app, s, 'PATCH', `/api/stages/${f.qual.id}`, { requiresProposal: true });
    expect(r.statusCode, r.body).toBe(200);
    const now = (await funnel(s)).st.filter((x) => x.requires_proposal).map((x) => x.name);
    expect(now).toEqual(['Qualificado']);

    const l = await createLead(t.app, s, { stageId: f.novo.id });
    const p = await proposal(s, l.id);
    await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`);
    expect((await prop(p.id)).stage_id).toBe(f.qual.id);
    // o lead volta para "Novo lead", mas a etapa ainda tem o card da proposta: não exclui
    expect((await call(t.app, s, 'POST', `/api/leads/${l.id}/move`, { stageId: f.novo.id })).statusCode).toBe(200);
    const del = await call(t.app, s, 'DELETE', `/api/stages/${f.qual.id}`);
    expect(del.statusCode).toBe(409);
    expect(del.json().error).toBe('stage_has_leads');
  });
});
