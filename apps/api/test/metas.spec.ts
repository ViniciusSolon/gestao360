import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, pipelineWithoutProposalStage, resetDb, signup, stages, type Session, type TestCtx } from './helpers.js';
import { METRICS, monthPace, statusOf } from '../src/modules/goals.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const month = () => new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 7); // mês em Brasília
const DEF = Object.fromEntries(METRICS.map((m) => [m.key, m]));
const FIVE = [
  { metric: 'calls_done', target: 150 }, { metric: 'meetings_done', target: 20 }, { metric: 'visits_done', target: 8 },
  { metric: 'proposals_sent', target: 12 }, { metric: 'revenue', target: 5_000_000 },
];

async function doneActivity(s: Session, type: string, leadId?: string) {
  const a = (await call(t.app, s, 'POST', '/api/activities', { type, title: `${type} ok`, leadId })).json();
  await call(t.app, s, 'POST', `/api/activities/${a.id}/complete`);
  return a;
}

describe('Gestão de metas', () => {
  it('gestor define o padrão da empresa (3 a 5 metas) e o vendedor vê as dele com o realizado', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    expect((await call(t.app, s, 'PUT', '/api/goals/defaults', { month: month(), items: FIVE.slice(0, 2) })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/goals/defaults', { month: month(), items: [...FIVE, { metric: 'deals_won', target: 3 }] })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/goals/defaults', { month: month(), items: FIVE })).statusCode).toBe(200);
    await doneActivity(seller, 'call');
    await doneActivity(seller, 'call');
    await doneActivity(seller, 'visit');
    await call(t.app, seller, 'POST', '/api/activities', { type: 'call', title: 'só agendada' }); // não conta
    const me = (await call(t.app, seller, 'GET', '/api/goals/me')).json();
    expect(me.source).toBe('default');
    const g = Object.fromEntries(me.goals.map((x: any) => [x.metric, x]));
    expect([g.calls_done.actual, g.calls_done.target, g.visits_done.actual]).toEqual([2, 150, 1]);
    expect(g.calls_done.remaining).toBe(148);
    expect(g.calls_done.perDay === null || g.calls_done.perDay > 0).toBe(true);
  });

  it('ajuste por vendedor substitui o padrão só para ele; "voltar ao padrão" remove o ajuste', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    await call(t.app, s, 'PUT', '/api/goals/defaults', { month: month(), items: FIVE });
    const custom = [{ metric: 'calls_done', target: 300 }, { metric: 'deals_won', target: 4 }, { metric: 'critical_leads', target: 0 }];
    expect((await call(t.app, s, 'PUT', `/api/goals/users/${seller.userId}`, { month: month(), items: custom })).statusCode).toBe(200);
    let me = (await call(t.app, seller, 'GET', '/api/goals/me')).json();
    expect([me.source, me.goals.map((x: any) => x.metric)]).toEqual(['custom', ['calls_done', 'deals_won', 'critical_leads']]);
    const team = (await call(t.app, s, 'GET', '/api/goals')).json();
    expect(team.sellers.find((x: any) => x.id === seller.userId).source).toBe('custom');
    await call(t.app, s, 'DELETE', `/api/goals/users/${seller.userId}?month=${month()}`);
    me = (await call(t.app, seller, 'GET', '/api/goals/me')).json();
    expect(me.source).toBe('default');
  });

  it('receita, negócios, ticket, recorrentes x novos, propostas enviadas e faturamento contam certo', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    await call(t.app, s, 'PUT', `/api/goals/users/${seller.userId}`, { month: month(), items: [
      { metric: 'revenue', target: 1_000_000 }, { metric: 'deals_won', target: 2 }, { metric: 'avg_ticket', target: 300_000 },
      { metric: 'recurring_sales', target: 1 }, { metric: 'billing', target: 100 },
    ] });
    const pf = await pipelineWithoutProposalStage(t.app, s); // A e B ganhos direto, sem proposta
    const won = pf.won;
    const a = await createLead(t.app, seller, { name: 'A', valueCents: 200_000, isRecurring: true, stageId: pf.open.id });
    const b = await createLead(t.app, seller, { name: 'B', valueCents: 600_000, stageId: pf.open.id });
    await call(t.app, seller, 'POST', `/api/leads/${a.id}/move`, { stageId: won.id });
    await call(t.app, seller, 'POST', `/api/leads/${b.id}/move`, { stageId: won.id });
    const prod = await createProduct(t.app, s);
    const lead = await createLead(t.app, seller, { name: 'C' });
    const p = (await call(t.app, seller, 'POST', '/api/proposals', { leadId: lead.id, items: [{ productId: prod.id, quantity: 1 }] }, { 'idempotency-key': randomUUID() })).json();
    await call(t.app, seller, 'POST', `/api/proposals/${p.id}/send`);
    await call(t.app, seller, 'POST', `/api/proposals/${p.id}/accept`);
    const g = Object.fromEntries((await call(t.app, seller, 'GET', '/api/goals/me')).json().goals.map((x: any) => [x.metric, x]));
    expect([g.revenue.actual, g.deals_won.actual, g.avg_ticket.actual, g.recurring_sales.actual]).toEqual([800_000 + Number(p.total_cents), 3, Math.round((800_000 + Number(p.total_cents)) / 3), 1]);
    expect(g.billing.actual).toBe(Number(p.total_cents));
    expect(g.deals_won.status).toBe('done');
  });

  it('"Leads em Crítico" conta os leads parados do vendedor agora (meta 0 = verde só sem nenhum)', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    await call(t.app, s, 'PUT', `/api/goals/users/${seller.userId}`, { month: month(), items: [{ metric: 'critical_leads', target: 0 }, { metric: 'calls_done', target: 10 }, { metric: 'deals_won', target: 1 }] });
    const l = await createLead(t.app, seller, { name: 'Parado' });
    await t.db.platform.query(`UPDATE leads SET created_at = now() - interval '40 days' WHERE id = $1`, [l.id]);
    let g = (await call(t.app, seller, 'GET', '/api/goals/me')).json().goals.find((x: any) => x.metric === 'critical_leads');
    expect([g.actual, g.status]).toEqual([1, 'behind']);
    await doneActivity(seller, 'call', l.id);
    g = (await call(t.app, seller, 'GET', '/api/goals/me')).json().goals.find((x: any) => x.metric === 'critical_leads');
    expect([g.actual, g.status]).toEqual([0, 'done']);
  });

  it('metas do time somam a equipe; WhatsApp aparece como "aguardando conexão"', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    await call(t.app, s, 'PUT', '/api/goals/team', { month: month(), items: [{ metric: 'calls_done', target: 100 }, { metric: 'wa_replied', target: 50 }] });
    await doneActivity(seller, 'call');
    await doneActivity(s, 'call');
    const r = (await call(t.app, s, 'GET', '/api/goals')).json();
    const tg = Object.fromEntries(r.team.map((x: any) => [x.metric, x]));
    expect(tg.calls_done.actual).toBe(2);
    expect([tg.wa_replied.status, tg.wa_replied.pending]).toEqual(['pending', 'Disponível quando o WhatsApp for conectado']);
  });

  it('copiar do mês anterior e histórico mês a mês', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const [y, m] = month().split('-').map(Number);
    const prev = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
    await call(t.app, s, 'PUT', '/api/goals/defaults', { month: prev, items: FIVE.slice(0, 3) });
    expect((await call(t.app, s, 'POST', '/api/goals/copy', { from: prev, to: month() })).json().copied).toBe(3);
    const h = (await call(t.app, seller, 'GET', '/api/goals/history?months=3')).json();
    expect(h.map((x: any) => x.month)).toEqual([new Date(Date.UTC(y, m - 3, 1)).toISOString().slice(0, 7), prev, month()]);
    expect(h[1].goals.map((x: any) => x.metric)).toEqual(['calls_done', 'meetings_done', 'visits_done']);
    expect(h[2].goals).toHaveLength(3);
  });

  it('vendedor não vê a gestão nem metas/histórico de outros; outra empresa não vê nada', async () => {
    const s = await signup(t.app);
    const other = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const mgr = await addMember(t.app, s, 'manager');
    await call(t.app, s, 'PUT', `/api/goals/users/${seller.userId}`, { month: month(), items: FIVE.slice(0, 3) });
    expect((await call(t.app, seller, 'GET', '/api/goals')).statusCode).toBe(403);
    expect((await call(t.app, seller, 'PUT', '/api/goals/defaults', { month: month(), items: FIVE })).statusCode).toBe(403);
    expect((await call(t.app, seller, 'GET', `/api/goals/history?userId=${mgr.userId}`)).statusCode).toBe(403);
    expect((await call(t.app, mgr, 'GET', '/api/goals')).statusCode).toBe(200); // gerente pode
    expect((await call(t.app, other, 'PUT', `/api/goals/users/${seller.userId}`, { month: month(), items: FIVE.slice(0, 3) })).statusCode).toBe(404);
    expect((await call(t.app, other, 'GET', '/api/goals')).json().sellers).toEqual([]);
  });
});

describe('Horário de trabalho e ritmo do mês', () => {
  it('gerente configura; vendedor só lê; dias inválidos = 400', async () => {
    const s = await signup(t.app);
    const mgr = await addMember(t.app, s, 'manager');
    const seller = await addMember(t.app, s, 'seller');
    expect((await call(t.app, seller, 'GET', '/api/settings/business-hours')).json().filter((d: any) => d.open).map((d: any) => d.weekday)).toEqual([1, 2, 3, 4, 5]);
    const week = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ weekday: d, open: d >= 1 && d <= 6, opens: '09:00', closes: d === 6 ? '13:00' : '18:00' }));
    expect((await call(t.app, mgr, 'PUT', '/api/settings/business-hours', week)).statusCode).toBe(200);
    expect((await call(t.app, seller, 'GET', '/api/settings/business-hours')).json()[6]).toEqual({ weekday: 6, open: true, opens: '09:00', closes: '13:00' });
    expect((await call(t.app, seller, 'PUT', '/api/settings/business-hours', week)).statusCode).toBe(403);
    expect((await call(t.app, mgr, 'PUT', '/api/settings/business-hours', week.map((d) => ({ ...d, opens: '19:00' })))).statusCode).toBe(400);
  });

  it('ritmo: conta só dias de trabalho; meio do dia conta proporcional', () => {
    const hours = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ weekday: d, open: d >= 1 && d <= 5, opens: '08:00', closes: '18:00' }));
    // dezembro/2026: 23 dias úteis (seg–sex). Quarta, 16/12, 13:00 em Brasília
    const p = monthPace('2026-12', hours, new Date(Date.UTC(2026, 11, 16, 13, 0)));
    expect(p.totalDays).toBe(23);
    expect(p.elapsedDays).toBe(11.5); // 11 dias completos + metade do dia 16
    expect(p.daysLeft).toBe(12);     // 16 (ainda em andamento) até 31
    expect(monthPace('2026-11', hours, new Date(Date.UTC(2026, 11, 16))).fraction).toBe(1); // mês passado
  });

  it('cores: verde no ritmo, amarelo um pouco atrás, vermelho muito atrás; métricas "quanto menos melhor"', () => {
    const calls = DEF.calls_done, crit = DEF.critical_leads;
    expect(statusOf(calls, 75, 150, 0.5)).toBe('on_track');
    expect(statusOf(calls, 65, 150, 0.5)).toBe('behind');
    expect(statusOf(calls, 40, 150, 0.5)).toBe('far_behind');
    expect(statusOf(calls, 150, 150, 0.2)).toBe('done');
    expect([statusOf(crit, 0, 0, 0.5), statusOf(crit, 1, 0, 0.5), statusOf(crit, 5, 0, 0.5)]).toEqual(['done', 'behind', 'far_behind']);
  });
});
