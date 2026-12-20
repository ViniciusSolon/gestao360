import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, pipelineWithoutProposalStage, resetDb, signup, stages, type Session, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const daysAgo = (n: number) => new Date(Date.now() - n * 86400000).toISOString();
const leadById = async (s: Session, id: string) => (await call(t.app, s, 'GET', '/api/leads')).json().find((l: any) => l.id === id);

describe('Regras de inatividade', () => {
  it('quando o lead fica sem contato, então muda de nível conforme os dias (7/14/30 padrão)', async () => {
    const s = await signup(t.app);
    const mk = async (name: string, created: number) => {
      const l = await createLead(t.app, s, { name });
      await t.db.platform.query('UPDATE leads SET created_at = $2 WHERE id = $1', [l.id, daysAgo(created)]);
      return l.id;
    };
    const ids = { ok: await mk('Novo', 2), att: await mk('Atenção', 8), risk: await mk('Risco', 15), crit: await mk('Crítico', 31) };
    const rows = (await call(t.app, s, 'GET', '/api/leads')).json();
    const lvl = (id: string) => rows.find((r: any) => r.id === id);
    expect([lvl(ids.ok).inactivity, lvl(ids.att).inactivity, lvl(ids.risk).inactivity, lvl(ids.crit).inactivity]).toEqual(['ok', 'attention', 'risk', 'critical']);
    expect(lvl(ids.crit).inactive_days).toBe(31);
  });

  it('ligação concluída zera o prazo; abrir o card ou editar dados NÃO conta; nota não conta', async () => {
    const s = await signup(t.app);
    const l = await createLead(t.app, s, { name: 'Parado' });
    await t.db.platform.query('UPDATE leads SET created_at = $2 WHERE id = $1', [l.id, daysAgo(40)]);
    await call(t.app, s, 'GET', `/api/leads/${l.id}`); // "abrir o card"
    await call(t.app, s, 'PATCH', `/api/leads/${l.id}`, { company: 'Nova razão' }); // editar dados
    const note = (await call(t.app, s, 'POST', '/api/activities', { leadId: l.id, type: 'note', title: 'Anotei' })).json();
    await call(t.app, s, 'POST', `/api/activities/${note.id}/complete`);
    expect((await leadById(s, l.id)).inactivity).toBe('critical');
    const callAct = (await call(t.app, s, 'POST', '/api/activities', { leadId: l.id, type: 'call', title: 'Ligar' })).json();
    expect((await leadById(s, l.id)).inactivity).toBe('critical'); // agendar ligação não conta
    await call(t.app, s, 'POST', `/api/activities/${callAct.id}/complete`);
    const after = await leadById(s, l.id);
    expect([after.inactivity, after.inactive_days]).toEqual(['ok', 0]);
  });

  it('reunião conta já ao ser agendada', async () => {
    const s = await signup(t.app);
    const l = await createLead(t.app, s);
    await t.db.platform.query('UPDATE leads SET created_at = $2 WHERE id = $1', [l.id, daysAgo(20)]);
    await call(t.app, s, 'POST', '/api/activities', { leadId: l.id, type: 'meeting', title: 'Reunião', dueAt: new Date(Date.now() + 86400000).toISOString() });
    expect((await leadById(s, l.id)).inactivity).toBe('ok');
  });

  it('administrador muda os prazos e o que conta; lead ganho/perdido não tem inatividade', async () => {
    const s = await signup(t.app);
    const pf = await pipelineWithoutProposalStage(t.app, s); // lead ganho direto, sem proposta
    const l = await createLead(t.app, s, { stageId: pf.open.id });
    await t.db.platform.query('UPDATE leads SET created_at = $2 WHERE id = $1', [l.id, daysAgo(3)]);
    const r = await call(t.app, s, 'PUT', '/api/settings/inactivity', { attentionDays: 2, riskDays: 3, criticalDays: 10, countCall: true, countEmail: false, countMeeting: false, countTask: true, countWhatsapp: false });
    expect(r.statusCode, r.body).toBe(200);
    expect((await leadById(s, l.id)).inactivity).toBe('risk');
    const won = pf.won;
    await call(t.app, s, 'POST', `/api/leads/${l.id}/move`, { stageId: won.id });
    expect((await leadById(s, l.id)).inactivity).toBeNull();
  });

  it('prazos fora de ordem ou nenhum tipo marcado = 400; vendedor/gerente não mudam as regras, mas leem', async () => {
    const s = await signup(t.app);
    const mgr = await addMember(t.app, s, 'manager');
    const base = { attentionDays: 7, riskDays: 14, criticalDays: 30, countCall: true, countEmail: true, countMeeting: true, countTask: false, countWhatsapp: true };
    expect((await call(t.app, s, 'PUT', '/api/settings/inactivity', { ...base, riskDays: 5 })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/settings/inactivity', { ...base, countCall: false, countEmail: false, countMeeting: false, countWhatsapp: false })).statusCode).toBe(400);
    expect((await call(t.app, mgr, 'PUT', '/api/settings/inactivity', base)).statusCode).toBe(403);
    expect((await call(t.app, mgr, 'GET', '/api/settings/inactivity')).json()).toMatchObject({ attentionDays: 7, riskDays: 14, criticalDays: 30 });
  });

  it('regras de uma empresa não valem para outra', async () => {
    const a = await signup(t.app);
    const b = await signup(t.app);
    await call(t.app, a, 'PUT', '/api/settings/inactivity', { attentionDays: 1, riskDays: 2, criticalDays: 3, countCall: true, countEmail: true, countMeeting: true, countTask: true, countWhatsapp: true });
    expect((await call(t.app, b, 'GET', '/api/settings/inactivity')).json().attentionDays).toBe(7);
  });
});

describe('Painel Pessoal e ranking', () => {
  it('vendedor vê o ranking de TODOS (só totais), mas continua sem ver os leads dos outros', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const pf = await pipelineWithoutProposalStage(t.app, s); // leads ganhos direto, sem proposta
    const won = pf.won;
    const mine = await createLead(t.app, seller, { name: 'Venda do vendedor', valueCents: 100000, stageId: pf.open.id });
    const boss = await createLead(t.app, s, { name: 'Venda do dono', valueCents: 500000, stageId: pf.open.id });
    await call(t.app, seller, 'POST', `/api/leads/${mine.id}/move`, { stageId: won.id });
    await call(t.app, s, 'POST', `/api/leads/${boss.id}/move`, { stageId: won.id });
    const rk = (await call(t.app, seller, 'GET', '/api/dashboard/ranking')).json();
    expect(rk.map((r: any) => [r.position, r.won, r.valueCents, r.me])).toEqual([[1, 1, 500000, false], [2, 1, 100000, true]]);
    expect(Object.keys(rk[0]).sort()).toEqual(['me', 'name', 'position', 'userId', 'valueCents', 'won']);
    expect((await call(t.app, seller, 'GET', '/api/leads')).json().map((l: any) => l.name)).toEqual(['Venda do vendedor']);
  });

  it('o dono no painel Pessoal (scope=me) vê só os próprios números', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    await createLead(t.app, s, { name: 'Do dono' });
    await createLead(t.app, seller, { name: 'Do vendedor' });
    expect((await call(t.app, s, 'GET', '/api/dashboard')).json().kpis.leads.value).toBe(2);
    expect((await call(t.app, s, 'GET', '/api/dashboard?scope=me')).json().kpis.leads.value).toBe(1);
  });

  it('o ranking não mistura empresas', async () => {
    const a = await signup(t.app);
    const b = await signup(t.app);
    expect((await call(t.app, b, 'GET', '/api/dashboard/ranking')).json().map((r: any) => r.userId)).toEqual([b.userId]);
    expect((await call(t.app, a, 'GET', '/api/dashboard/ranking')).json().map((r: any) => r.userId)).toEqual([a.userId]);
  });
});
