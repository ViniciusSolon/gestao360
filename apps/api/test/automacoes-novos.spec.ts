import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, resetDb, signup, stages, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';
import { emitConnectionLost, lastSlot, runScheduledAutomations } from '../src/automation/triggers.js';
import { checkTarget, isPublicIp, type HttpRequest, type HttpTransport } from '../src/automation/http.js';
import { fieldOp, render } from '../src/automation/vars.js';
import { AI_DAILY_LIMIT } from '../src/automation/engine.js';

const APP_SECRET = 'meta-app-secret-' + 'b'.repeat(24);
let t: TestCtx;
beforeAll(async () => {
  t = await createTestApp({ WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: 'verifica-' + 'b'.repeat(20) });
});
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  t.messaging.sent.length = 0;
  t.ai.script.length = 0;
  t.ai.requests.length = 0;
  delete t.deps.automationHttp;
});

// ---------- montagem de fluxos ----------
type N = { id: string; type: string; data: any };
const node = (id: string, type: string, data: any): N => ({ id, type, data });
function flow(nodes: N[], links: [string, string, string?][]) {
  return {
    nodes: nodes.map((n, i) => ({ ...n, position: { x: i * 300, y: 0 } })),
    edges: links.map(([s, tgt, h], i) => ({ id: `e${i}`, source: s, target: tgt, sourceHandle: h ?? 'next' })),
  };
}
async function automation(s: Session, name: string, graph: any, enable = true) {
  const r = await call(t.app, s, 'POST', '/api/automations', { name, graph });
  expect(r.statusCode, r.body).toBe(201);
  const a = r.json().automation;
  if (enable) {
    const e = await call(t.app, s, 'POST', `/api/automations/${a.id}/enable`, { enabled: true });
    expect(e.statusCode, e.body).toBe(200);
  }
  return a;
}
const runsOf = async (autoId: string) =>
  (await t.db.platform.query('SELECT * FROM automation_runs WHERE automation_id = $1 ORDER BY created_at', [autoId])).rows;
const logsOf = async (autoId: string) =>
  (await t.db.platform.query('SELECT node_id, outcome, message FROM automation_logs WHERE automation_id = $1 ORDER BY id', [autoId])).rows;
const notes = async (leadId: string) =>
  (await t.db.platform.query(`SELECT notes FROM activities WHERE lead_id = $1 AND type = 'note' ORDER BY created_at`, [leadId])).rows.map((r) => r.notes);

/** Sobe o horário "já disparado" para o passado (ligar a automação marca agora). */
const rewindSchedule = (id: string) => t.db.platform.query(`UPDATE automations SET schedule_last_slot = now() - interval '1 day' WHERE id = $1`, [id]);

/** Um instante só por teste: o horário da agenda e a "hora atual" do worker vêm dele (sem virada de minuto/dia no meio). */
function spNowHHMM(minusMin = 0, base = new Date()) {
  const d = new Date(base.getTime() - minusMin * 60000);
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
}
const todaySP = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(d);

describe('Usuário "Automação"', () => {
  it('atividade criada pela automação fica sem pessoa como autora e com o nome do fluxo; sem isso o banco recusa', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await automation(s, 'Follow-up', flow([
      node('t', 'trigger', { kind: 'lead_created' }),
      node('a', 'action', { actions: [{ type: 'create_activity', activityType: 'task', title: 'Retornar', assignTo: 'owner' }, { type: 'add_note', text: 'Lead {{nome}} entrou' }] }),
    ], [['t', 'a']]));
    const lead = await createLead(t.app, s, { name: 'Ana Souza' });
    await drainJobs(t.deps);
    const acts = (await t.db.platform.query('SELECT type, created_by, automation_name, assigned_to, notes FROM activities WHERE lead_id = $1 ORDER BY type', [lead.id])).rows;
    expect(acts).toEqual([
      { type: 'note', created_by: null, automation_name: 'Follow-up', assigned_to: s.userId, notes: 'Lead Ana Souza entrou' },
      { type: 'task', created_by: null, automation_name: 'Follow-up', assigned_to: s.userId, notes: null },
    ]);
    // atividade sem autor e sem automação: o banco não aceita
    await expect(t.db.withTenant(s.tenantId, (c) => c.query(
      `INSERT INTO activities (tenant_id, lead_id, type, title, assigned_to, created_by) VALUES ($1, $2, 'task', 'x', $3, NULL)`,
      [s.tenantId, lead.id, s.userId]), s.userId, 'owner')).rejects.toThrow(/activities_author_ck/);
  });
});

describe('Gatilhos novos', () => {
  it('Execução agendada: roda no horário para os leads do filtro, uma vez só por horário', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const st = await stages(t.app, s);
    const first = st.find((x: any) => x.kind === 'open')!;
    const other = st.filter((x: any) => x.kind === 'open')[1];
    const now = new Date();
    const a = await automation(s, 'Toda manhã', flow([
      node('t', 'trigger', { kind: 'scheduled', schedule: { mode: 'daily', time: spNowHHMM(1, now) }, stageIds: [first.id] }),
      node('a', 'action', { actions: [{ type: 'add_note', text: 'Bom dia {{primeiro_nome}}' }] }),
    ], [['t', 'a']]));
    const inStage = await createLead(t.app, s, { name: 'Carlos Lima' });
    const elsewhere = await createLead(t.app, s, { name: 'Fora do filtro', stageId: other.id });
    await drainJobs(t.deps);
    // ligar agora não dispara o horário que acabou de passar
    expect(await runScheduledAutomations(t.deps, now)).toBe(0);
    await rewindSchedule(a.id);
    expect(await runScheduledAutomations(t.deps, now)).toBe(1);
    expect(await runScheduledAutomations(t.deps, now)).toBe(0);
    await drainJobs(t.deps);
    expect(await notes(inStage.id)).toEqual(['Bom dia Carlos']);
    expect(await notes(elsewhere.id)).toEqual([]);
    // dois "workers" ao mesmo tempo: o horário é reservado por um só (lead novo, que ainda não rodou)
    await createLead(t.app, s, { name: 'Novo no filtro' });
    await drainJobs(t.deps);
    await rewindSchedule(a.id);
    const both = await Promise.all([runScheduledAutomations(t.deps, now), runScheduledAutomations(t.deps, now)]);
    expect(both.reduce((x, y) => x + y, 0)).toBe(1);
  });

  it('agenda: semanal, mensal (dia 31 vira o último dia), única e horário perdido há muito não dispara', () => {
    const now = new Date('2026-03-04T13:00:00Z'); // quarta, 10:00 em São Paulo
    expect(lastSlot({ mode: 'daily', time: '09:30' }, now)?.toISOString()).toBe('2026-03-04T12:30:00.000Z');
    expect(lastSlot({ mode: 'daily', time: '11:00' }, now)?.toISOString()).toBe('2026-03-03T14:00:00.000Z');
    expect(lastSlot({ mode: 'weekly', time: '09:00', days: [1] }, now)?.toISOString()).toBe('2026-03-02T12:00:00.000Z');
    expect(lastSlot({ mode: 'monthly', time: '09:00', dayOfMonth: 31 }, now)?.toISOString()).toBe('2026-02-28T12:00:00.000Z');
    expect(lastSlot({ mode: 'once', time: '09:00', at: '2026-03-05T12:00:00Z' }, now)).toBeNull();
  });

  it('Aniversário do lead: dispara para quem faz aniversário hoje (ano não importa)', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const now = new Date();
    const a = await automation(s, 'Parabéns', flow([
      node('t', 'trigger', { kind: 'birthday', time: spNowHHMM(1, now) }),
      node('a', 'action', { actions: [{ type: 'add_note', text: 'Feliz aniversário, {{primeiro_nome}}!' }] }),
    ], [['t', 'a']]));
    const [y, m, d] = todaySP(now).split('-');
    const today = await createLead(t.app, s, { name: 'Bia Rocha', birthDate: `1990-${m}-${d}` });
    const other = await createLead(t.app, s, { name: 'Outro Dia', birthDate: `1985-${m === '01' ? '02' : '01'}-15` });
    expect((await call(t.app, s, 'POST', '/api/leads', { name: 'Futuro', birthDate: `${Number(y) + 1}-01-01` })).statusCode).toBe(400);
    await rewindSchedule(a.id);
    expect(await runScheduledAutomations(t.deps, now)).toBe(1);
    await drainJobs(t.deps);
    expect(await notes(today.id)).toEqual(['Feliz aniversário, Bia!']);
    expect(await notes(other.id)).toEqual([]);
  });

  it('Atendimento finalizado: encerrar a conversa dispara; reabrir e encerrar de novo dispara outra vez', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const a = await automation(s, 'Pós-atendimento', flow([
      node('t', 'trigger', { kind: 'conversation_closed' }),
      node('a', 'action', { actions: [{ type: 'add_note', text: 'Atendimento encerrado' }] }),
    ], [['t', 'a']]));
    const lead = await createLead(t.app, s, { name: 'Dora' });
    const conv = (await t.db.platform.query(
      `INSERT INTO email_conversations (tenant_id, email, lead_id, status, assigned_to, reply_token) VALUES ($1, 'dora@exemplo.com', $2, 'open', $3, 'dora0123456789ab') RETURNING id`,
      [s.tenantId, lead.id, s.userId])).rows[0];
    expect((await call(t.app, s, 'PATCH', `/api/email/conversations/${conv.id}`, { status: 'closed' })).statusCode).toBe(200);
    expect((await call(t.app, s, 'PATCH', `/api/email/conversations/${conv.id}`, { status: 'closed' })).statusCode).toBe(200); // já encerrada: nada
    await drainJobs(t.deps);
    expect(await runsOf(a.id)).toHaveLength(1);
    await call(t.app, s, 'PATCH', `/api/email/conversations/${conv.id}`, { status: 'open' });
    await call(t.app, s, 'PATCH', `/api/email/conversations/${conv.id}`, { status: 'closed' });
    await drainJobs(t.deps);
    expect(await runsOf(a.id)).toHaveLength(2);
  });

  it('Conexão desconectada: sem lead; avisa os gerentes; bloco que precisa de lead impede ligar', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const mgr = await addMember(t.app, s, 'manager');
    const seller = await addMember(t.app, s, 'seller');
    const bad = await automation(s, 'Errada', flow([
      node('t', 'trigger', { kind: 'connection_lost' }),
      node('m', 'message', { mode: 'text', text: 'oi' }),
    ], [['t', 'm']]), false);
    const en = await call(t.app, s, 'POST', `/api/automations/${bad.id}/enable`, { enabled: true });
    expect(en.statusCode).toBe(422);
    expect(en.json().message).toMatch(/não tem lead/);

    const a = await automation(s, 'Caiu o WhatsApp', flow([
      node('t', 'trigger', { kind: 'connection_lost' }),
      node('a', 'action', { actions: [{ type: 'notify', to: 'managers', title: 'WhatsApp {{conexao.nome}} caiu', body: 'Motivo: {{conexao.motivo}}' }] }),
    ], [['t', 'a']]));
    const num = (await t.db.platform.query(
      `INSERT INTO wa_numbers (tenant_id, label, provider, phone_number_id) VALUES ($1, 'Comercial', 'meta', '4090000001') RETURNING id`, [s.tenantId])).rows[0];
    await t.db.withTenant(s.tenantId, (c) => emitConnectionLost(c, s.tenantId, num.id, 'O aparelho saiu'), s.userId, 'owner');
    await drainJobs(t.deps);
    const [run] = await runsOf(a.id);
    expect(run).toMatchObject({ status: 'done', lead_id: null });
    const got = (await t.db.platform.query('SELECT user_id, title, body FROM notifications ORDER BY user_id')).rows;
    expect(new Set(got.map((g) => g.user_id))).toEqual(new Set([s.userId, mgr.userId]));
    expect(got[0]).toMatchObject({ title: 'WhatsApp Comercial caiu', body: 'Motivo: O aparelho saiu' });

    // cada um vê só as suas; marcar como lidas
    const mine = (await call(t.app, mgr, 'GET', '/api/notifications')).json();
    expect(mine.unread).toBe(1);
    expect(mine.notifications[0]).toMatchObject({ title: 'WhatsApp Comercial caiu', automationName: 'Caiu o WhatsApp' });
    expect((await call(t.app, seller, 'GET', '/api/notifications')).json()).toEqual({ unread: 0, notifications: [] });
    expect((await call(t.app, seller, 'POST', '/api/notifications/read', { ids: [mine.notifications[0].id] })).json().marked).toBe(0);
    expect((await call(t.app, mgr, 'POST', '/api/notifications/read', {})).json().marked).toBe(1);
    expect((await call(t.app, mgr, 'GET', '/api/notifications')).json().unread).toBe(0);
    expect((await call(t.app, s, 'GET', '/api/notifications')).json().unread).toBe(1);
  });
});

describe('Webhook HTTP de entrada', () => {
  async function hook(id: string, key: string | null, body: unknown, extra: Record<string, string> = {}) {
    return t.app.inject({
      method: 'POST', url: `/api/webhooks/automacoes/${id}`,
      headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}), ...extra },
      payload: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  it('chave por automação (só o hash fica guardado), cria ou acha o lead e entrega o corpo em {{webhook.*}}', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const a = await automation(s, 'Formulário do site', flow([
      node('t', 'trigger', { kind: 'webhook_in' }),
      node('a', 'action', { actions: [{ type: 'add_note', text: 'Pediu {{webhook.produto.nome}} ({{webhook.qtd}})' }] }),
    ], [['t', 'a']]));
    const gen = await call(t.app, s, 'POST', `/api/automations/${a.id}/webhook-key`, {});
    expect(gen.statusCode, gen.body).toBe(200);
    const key = gen.json().key as string;
    expect(key).toMatch(/^lvh_/);
    expect(gen.json().automation.webhook).toMatchObject({ hasKey: true, keyHint: key.slice(-4), path: `/api/webhooks/automacoes/${a.id}` });
    const stored = (await t.db.platform.query('SELECT webhook_key_hash FROM automations WHERE id = $1', [a.id])).rows[0].webhook_key_hash;
    expect(stored).not.toContain(key);

    expect((await hook(a.id, null, { nome: 'X' })).statusCode).toBe(401);
    expect((await hook(a.id, 'lvh_' + 'x'.repeat(32), { nome: 'X' })).statusCode).toBe(401);
    expect((await hook(a.id, key, '[1,2]')).statusCode).toBe(400);

    const r = await hook(a.id, key, { nome: 'Edu Prado', telefone: '(11) 98888-7777', produto: { nome: 'Caixa' }, qtd: 3 }, { 'idempotency-key': 'pedido-0001' });
    expect(r.statusCode, r.body).toBe(202);
    expect((await hook(a.id, key, { nome: 'Edu Prado', telefone: '(11) 98888-7777' }, { 'idempotency-key': 'pedido-0001' })).json().duplicate).toBe(true);
    await drainJobs(t.deps);
    const leads = (await t.db.platform.query('SELECT id, name, phone FROM leads WHERE tenant_id = $1', [s.tenantId])).rows;
    expect(leads).toHaveLength(1);
    expect(await notes(leads[0].id)).toEqual(['Pediu Caixa (3)']);
    // mesmo telefone em outra chamada: acha o lead existente (não duplica)
    await hook(a.id, key, { telefone: '11988887777', produto: { nome: 'Fita' }, qtd: 1 });
    await drainJobs(t.deps);
    expect((await t.db.platform.query('SELECT count(*)::int AS n FROM leads WHERE tenant_id = $1', [s.tenantId])).rows[0].n).toBe(1);
    expect(await notes(leads[0].id)).toEqual(['Pediu Caixa (3)', 'Pediu Fita (1)']);

    // trocar a chave invalida a anterior na hora
    const key2 = (await call(t.app, s, 'POST', `/api/automations/${a.id}/webhook-key`, {})).json().key;
    expect((await hook(a.id, key, { nome: 'Y' })).statusCode).toBe(401);
    expect((await hook(a.id, key2, { nome: 'Y' })).statusCode).toBe(202);
    // automação desligada: 409; chave apagada: 401
    await call(t.app, s, 'POST', `/api/automations/${a.id}/enable`, { enabled: false });
    expect((await hook(a.id, key2, { nome: 'Z' })).statusCode).toBe(409);
    await call(t.app, s, 'DELETE', `/api/automations/${a.id}/webhook-key`);
    expect((await hook(a.id, key2, { nome: 'Z' })).statusCode).toBe(401);
  });

  it('limite de chamadas por minuto contado no banco; a chave de outra empresa não abre esta automação', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const other = await signup(t.app, { planCode: 'pro' });
    const graph = flow([node('t', 'trigger', { kind: 'webhook_in', createLead: false }), node('a', 'action', { actions: [{ type: 'add_note', text: 'x' }] })], [['t', 'a']]);
    const a = await automation(s, 'Limitada', graph);
    const b = await automation(other, 'Da outra', graph);
    const key = (await call(t.app, s, 'POST', `/api/automations/${a.id}/webhook-key`, { ratePerMin: 2 })).json().key;
    const otherKey = (await call(t.app, other, 'POST', `/api/automations/${b.id}/webhook-key`, {})).json().key;
    expect((await hook(a.id, otherKey, { nome: 'X' })).statusCode).toBe(401);
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await hook(a.id, key, { nome: `X${i}` })).statusCode);
    expect(codes).toEqual([202, 202, 429, 429]);
    // sem lead e sem permissão para criar: nada roda
    await drainJobs(t.deps);
    expect(await runsOf(a.id)).toHaveLength(0);
    // só gerente ou acima gera a chave
    const seller = await addMember(t.app, s, 'seller');
    expect((await call(t.app, seller, 'POST', `/api/automations/${a.id}/webhook-key`, {})).statusCode).toBe(403);
  });
});

describe('Blocos e ações novas', () => {
  it('Deletar lead: só com APAGAR digitado; apaga, registra na auditoria e o log da execução continua', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const noConfirm = await call(t.app, s, 'POST', '/api/automations', { name: 'Sem confirmar', graph: flow([
      node('t', 'trigger', { kind: 'lead_lost' }), node('a', 'action', { actions: [{ type: 'delete_lead' }] })], [['t', 'a']]) });
    expect(noConfirm.statusCode).toBe(400);
    const lost = (await stages(t.app, s)).find((x: any) => x.kind === 'lost')!;
    const a = await automation(s, 'Limpa perdidos', flow([
      node('t', 'trigger', { kind: 'lead_lost' }), node('a', 'action', { actions: [{ type: 'delete_lead', confirm: 'APAGAR' }] })], [['t', 'a']]));
    const lead = await createLead(t.app, s, { name: 'Perdido' });
    const before = (await t.db.platform.query('SELECT leads_count FROM tenants WHERE id = $1', [s.tenantId])).rows[0].leads_count;
    await call(t.app, s, 'POST', `/api/leads/${lead.id}/move`, { stageId: lost.id, lostReason: 'Sem verba' });
    await drainJobs(t.deps);
    expect((await t.db.platform.query('SELECT 1 FROM leads WHERE id = $1', [lead.id])).rowCount).toBe(0);
    expect((await t.db.platform.query('SELECT leads_count FROM tenants WHERE id = $1', [s.tenantId])).rows[0].leads_count).toBe(before - 1);
    const [run] = await runsOf(a.id);
    expect(run).toMatchObject({ status: 'done', lead_id: null });
    expect((await logsOf(a.id)).map((l) => l.message)).toContain('Lead apagado');
    const au = (await t.db.platform.query(`SELECT actor_type, actor_id, metadata FROM audit_log WHERE action = 'lead.deleted' AND target_id = $1`, [lead.id])).rows[0];
    expect(au).toMatchObject({ actor_type: 'system', actor_id: null, metadata: { by: 'automation', automationName: 'Limpa perdidos', savedBy: s.userId } });
  });

  it('Bloco API: chama só https público, manda o corpo com variáveis escapadas e guarda a resposta; Operações fazem contas', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const sent: HttpRequest[] = [];
    const transport: HttpTransport = {
      resolve: async (h) => ({ 'api.exemplo.com': ['93.184.216.34'], 'interno.exemplo.com': ['93.184.216.34', '10.0.0.5'] } as Record<string, string[]>)[h] ?? [],
      send: async (r) => { sent.push(r); return { status: 200, contentType: 'application/json', body: JSON.stringify({ score: 7, nivel: 'A' }), truncated: false }; },
    };
    t.deps.automationHttp = transport;
    const a = await automation(s, 'Enriquecer', flow([
      node('t', 'trigger', { kind: 'lead_created' }),
      node('h', 'http', { method: 'POST', url: 'https://api.exemplo.com/score?nome={{nome}}', headers: [{ name: 'Authorization', value: 'Bearer abc' }],
        body: '{"nome":"{{nome}}","empresa":"{{empresa}}"}', saveAs: 'resp' }),
      node('f', 'fields', { ops: [
        { target: 'var:total', op: 'mul', a: '{{var.resp.body.score}}', b: '10' },
        { target: 'value', op: 'add', a: '{{var.total}}', b: '0,5' },
        { target: 'campaign', op: 'upper', a: 'nivel {{var.resp.body.nivel}}' },
      ] }),
      node('n', 'action', { actions: [{ type: 'add_note', text: 'Score {{var.resp.body.score}} · total {{var.total}}' }] }),
    ], [['t', 'h'], ['h', 'f'], ['f', 'n']]));
    const lead = await createLead(t.app, s, { name: 'Gil "Aspas"', company: 'ACME\\Ltda' });
    await drainJobs(t.deps);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: 'POST', ip: '93.184.216.34' });
    expect(sent[0].url.toString()).toBe('https://api.exemplo.com/score?nome=Gil%20%22Aspas%22');
    expect(JSON.parse(sent[0].body!)).toEqual({ nome: 'Gil "Aspas"', empresa: 'ACME\\Ltda' });
    expect(sent[0].headers.authorization).toBe('Bearer abc');
    const l = (await t.db.platform.query('SELECT value_cents, campaign FROM leads WHERE id = $1', [lead.id])).rows[0];
    expect(l).toEqual({ value_cents: '7050', campaign: 'NIVEL A' });
    expect(await notes(lead.id)).toEqual(['Score 7 · total 70']);
    expect((await runsOf(a.id))[0].status).toBe('done');

    // endereço que resolve para rede interna: bloqueado, vai para a saída de erro
    await call(t.app, s, 'POST', `/api/automations/${a.id}/enable`, { enabled: false });
    const b = await automation(s, 'Interna', flow([
      node('t', 'trigger', { kind: 'lead_created' }),
      node('h', 'http', { method: 'GET', url: 'https://interno.exemplo.com/x' }),
      node('e', 'action', { actions: [{ type: 'add_note', text: 'falhou' }] }),
    ], [['t', 'h'], ['h', 'e', 'error']]));
    sent.length = 0;
    const l2 = await createLead(t.app, s, { name: 'Outro' });
    await drainJobs(t.deps);
    expect(sent).toHaveLength(0);
    expect((await logsOf(b.id)).find((x) => x.node_id === 'h' && x.outcome === 'error')?.message).toMatch(/interno/);
    expect(await notes(l2.id)).toContain('falhou');

    // http:// nem deixa ligar
    const c = await automation(s, 'Sem https', flow([node('t', 'trigger', { kind: 'lead_created' }), node('h', 'http', { method: 'GET', url: 'http://api.exemplo.com' })], [['t', 'h']]), false);
    expect((await call(t.app, s, 'POST', `/api/automations/${c.id}/enable`, { enabled: true })).json().message).toMatch(/https/);
  });

  it('proteção de endereço: loopback, rede interna, metadados da nuvem e IPv4 dentro de IPv6 são recusados', async () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe']) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111']) expect(isPublicIp(ip), ip).toBe(true);
    const tr: HttpTransport = { resolve: async () => ['127.0.0.1'], send: async () => { throw new Error('não deveria enviar'); } };
    await expect(checkTarget('https://169.254.169.254/latest/meta-data', tr)).rejects.toThrow(/interno/);
    await expect(checkTarget('https://localhost/x', tr)).rejects.toThrow(/interno/);
    await expect(checkTarget('https://user:senha@api.exemplo.com', tr)).rejects.toThrow(/usuário e senha/);
    await expect(checkTarget('https://qualquer.exemplo.com', tr)).rejects.toThrow(/interno/);
  });

  it('Bloco IA: classifica e segue pela saída escolhida; texto vai para variável; chamadas e tokens contados por dia', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    t.ai.script.push(() => ({ content: [{ type: 'text', text: 'quente' }], usage: { input: 120, output: 3 } } as any));
    t.ai.script.push(() => ({ content: [{ type: 'text', text: 'Olá Hugo, obrigado pelo contato!' }], usage: { input: 80, output: 12 } } as any));
    const a = await automation(s, 'Triagem IA', flow([
      node('t', 'trigger', { kind: 'lead_created' }),
      node('ia', 'ai', { mode: 'classify', prompt: 'Classifique o interesse de {{nome}}: {{lead.campanha}}', options: [{ id: 'quente', label: 'Quente' }, { id: 'frio', label: 'Frio' }] }),
      node('q', 'ai', { mode: 'text', prompt: 'Escreva uma saudação curta para {{primeiro_nome}}', saveAs: 'saudacao' }),
      node('n', 'action', { actions: [{ type: 'add_note', text: '{{var.saudacao}}' }] }),
      node('f', 'action', { actions: [{ type: 'add_note', text: 'frio' }] }),
    ], [['t', 'ia'], ['ia', 'q', 'quente'], ['ia', 'f', 'frio'], ['q', 'n']]));
    const lead = await createLead(t.app, s, { name: 'Hugo Reis', campaign: 'Quero comprar já' });
    await drainJobs(t.deps);
    expect(t.ai.requests[0].messages[0].content).toBe('Classifique o interesse de Hugo Reis: Quero comprar já');
    expect(t.ai.requests[0].system).toMatch(/quente: Quente/);
    expect(await notes(lead.id)).toEqual(['Olá Hugo, obrigado pelo contato!']);
    const use = (await t.db.platform.query('SELECT calls, input_tokens, output_tokens FROM ai_usage WHERE tenant_id = $1', [s.tenantId])).rows[0];
    expect(use).toEqual({ calls: 2, input_tokens: '200', output_tokens: '15' });
    expect((await runsOf(a.id))[0].status).toBe('done');

    // limite diário: sem chamar a IA, vai para erro
    await t.db.platform.query(`UPDATE ai_usage SET calls = $2 WHERE tenant_id = $1`, [s.tenantId, AI_DAILY_LIMIT]);
    await createLead(t.app, s, { name: 'Ivo' });
    await drainJobs(t.deps);
    expect(t.ai.requests).toHaveLength(2);
    expect((await runsOf(a.id))[1]).toMatchObject({ status: 'failed' });
    expect((await runsOf(a.id))[1].error).toMatch(/Limite diário/);
  });

  it('Notificação para o responsável; operações de texto e data', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    await automation(s, 'Avisa dono', flow([
      node('t', 'trigger', { kind: 'lead_created' }),
      node('f', 'fields', { ops: [{ target: 'var:prazo', op: 'date_add_days', a: '2026-01-30', b: '3' }, { target: 'var:br', op: 'date_format', a: '{{var.prazo}}' }] }),
      node('a', 'action', { actions: [{ type: 'notify', to: 'owner', title: 'Novo lead: {{nome}}', body: 'Responder até {{var.br}}' }] }),
    ], [['t', 'f'], ['f', 'a']]));
    const lead = await createLead(t.app, s, { name: 'Júlia', ownerId: seller.userId });
    await drainJobs(t.deps);
    const n = (await call(t.app, seller, 'GET', '/api/notifications')).json();
    expect(n.notifications).toHaveLength(1);
    expect(n.notifications[0]).toMatchObject({ title: 'Novo lead: Júlia', body: 'Responder até 02/02/2026', leadId: lead.id, leadName: 'Júlia' });
    expect(fieldOp('replace', 'a-b-c', '-', '+')).toBe('a+b+c');
    expect(fieldOp('div', '10', '4')).toBe('2.5');
    expect(() => fieldOp('div', '1', '0')).toThrow(/zero/);
    expect(render('{{lead.inexistente}}|{{var.x.y}}|{{hoje}}', { lead: null, context: {} })).toMatch(/^\|\|\d{4}-\d{2}-\d{2}$/);
  });
});

describe('Espera "parou de responder"', () => {
  let msgSeq = 0;
  async function inbound(pn: string, from: string, text: string) {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { display_phone_number: '5511900000000', phone_number_id: pn },
      contacts: [{ wa_id: from, profile: { name: 'Cliente' } }],
      messages: [{ from, id: `wamid.NR${++msgSeq}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }] }] });
    const sig = `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;
    const r = await t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: raw });
    expect(r.statusCode, r.body).toBe(200);
    await drainJobs(t.deps, 200);
  }

  it('respondeu durante a espera: segue na hora por "respondeu"; sem resposta até o prazo: "parou de responder"', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId: '409876540002', accessToken: 'EAAG-segredo-meta-888888' })).statusCode).toBe(200);
    const a = await automation(s, 'Cobra resposta', flow([
      node('t', 'trigger', { kind: 'message_received', firstOnly: true }),
      node('w', 'wait', { mode: 'no_reply', amount: 2, unit: 'hours' }),
      node('ok', 'action', { actions: [{ type: 'add_note', text: 'respondeu' }] }),
      node('nao', 'action', { actions: [{ type: 'add_note', text: 'sumiu' }] }),
    ], [['t', 'w'], ['w', 'ok', 'replied'], ['w', 'nao', 'no_reply']]));

    await inbound('409876540002', '5511966660001', 'Oi');
    await inbound('409876540002', '5511966660002', 'Olá');
    let runs = await runsOf(a.id);
    expect(runs.map((r) => r.status)).toEqual(['waiting', 'waiting']);
    // o primeiro responde: acorda na hora
    await inbound('409876540002', '5511966660001', 'Ainda estou aqui');
    runs = await runsOf(a.id);
    expect(runs.map((r) => r.status)).toEqual(['done', 'waiting']);
    // o prazo do segundo chega sem resposta
    await t.db.platform.query(`UPDATE automation_runs SET wait_until = now() - interval '1 second' WHERE id = $1`, [runs[1].id]);
    await t.db.platform.query(`UPDATE jobs SET run_at = now() WHERE type = 'automation.step' AND status = 'queued'`);
    await drainJobs(t.deps);
    runs = await runsOf(a.id);
    expect(runs.map((r) => r.status)).toEqual(['done', 'done']);
    const byLead = async (id: string) => notes(id);
    expect(await byLead(runs[0].lead_id)).toEqual(['respondeu']);
    expect(await byLead(runs[1].lead_id)).toEqual(['sumiu']);
  });
});
