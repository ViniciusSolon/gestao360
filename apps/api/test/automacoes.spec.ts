import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, pipelineWithoutProposalStage, resetDb, signup, stages, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';

const APP_SECRET = 'meta-app-secret-' + 'a'.repeat(24);
let t: TestCtx;
beforeAll(async () => {
  t = await createTestApp({ WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: 'verifica-' + 'a'.repeat(20) });
});
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.messaging.sent.length = 0; });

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
  const r = await call(t.app, s, 'POST', '/api/automations', { name, group: 'Vendas', graph });
  expect(r.statusCode, r.body).toBe(201);
  const a = r.json().automation;
  if (enable) {
    const e = await call(t.app, s, 'POST', `/api/automations/${a.id}/enable`, { enabled: true });
    expect(e.statusCode, e.body).toBe(200);
  }
  return a;
}
async function tag(s: Session, name: string) {
  const r = await call(t.app, s, 'POST', '/api/tags', { name, color: '#2563eb' });
  expect(r.statusCode, r.body).toBe(201);
  return (r.json().tag ?? r.json()).id as string;
}
const tagNames = async (leadId: string) =>
  (await t.db.platform.query('SELECT t.name FROM lead_tags lt JOIN tags t ON t.id = lt.tag_id WHERE lt.lead_id = $1 ORDER BY t.name', [leadId])).rows.map((r) => r.name);
const runsOf = async (autoId: string) =>
  (await t.db.platform.query('SELECT * FROM automation_runs WHERE automation_id = $1 ORDER BY created_at', [autoId])).rows;
const get = async (s: Session, id: string) => (await call(t.app, s, 'GET', `/api/automations/${id}`)).json();

describe('Automações: acesso e ciclo de vida', () => {
  it('só gerente ou acima; não liga sem gatilho; histórico, editar, duplicar, restaurar, conflito e remover', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    const mgr = await addMember(t.app, s, 'manager');
    expect((await call(t.app, seller, 'GET', '/api/automations')).statusCode).toBe(403);
    expect((await call(t.app, seller, 'POST', '/api/automations', { name: 'x' })).statusCode).toBe(403);

    const a = await automation(mgr, 'Boas-vindas', { nodes: [], edges: [] }, false);
    const en = await call(t.app, mgr, 'POST', `/api/automations/${a.id}/enable`, { enabled: true });
    expect(en.statusCode).toBe(422);
    expect(en.json().message).toMatch(/gatilho/);

    const g1 = flow([node('t', 'trigger', { kind: 'lead_created' }), node('a1', 'action', { actions: [{ type: 'remove_owner' }] })], [['t', 'a1']]);
    const save = await call(t.app, mgr, 'PUT', `/api/automations/${a.id}`, { graph: g1, version: a.version });
    expect(save.statusCode, save.body).toBe(200);
    // salvar de novo com a versão antiga: conflito (não sobrescreve o trabalho de outra pessoa)
    expect((await call(t.app, s, 'PUT', `/api/automations/${a.id}`, { graph: g1, version: a.version })).json().error).toBe('version_conflict');
    expect((await call(t.app, mgr, 'POST', `/api/automations/${a.id}/enable`, { enabled: true })).statusCode).toBe(200);
    // ligada: não aceita salvar um fluxo incompleto
    const bad = await call(t.app, mgr, 'PUT', `/api/automations/${a.id}`, { graph: { nodes: [], edges: [] } });
    expect(bad.json().error).toBe('not_ready');
    // fluxo inválido (ligação para bloco inexistente) é recusado
    const broken = { ...g1, edges: [{ id: 'x', source: 't', target: 'nada', sourceHandle: 'next' }] };
    expect((await call(t.app, mgr, 'PUT', `/api/automations/${a.id}`, { graph: broken })).statusCode).toBe(400);

    expect((await call(t.app, mgr, 'PATCH', `/api/automations/${a.id}`, { name: 'Boas-vindas v2', group: 'Marketing' })).json().automation)
      .toMatchObject({ name: 'Boas-vindas v2', group: 'Marketing' });
    const hist = (await call(t.app, mgr, 'GET', `/api/automations/${a.id}/history`)).json().history;
    expect(hist.map((h: any) => h.action)).toEqual(['edited', 'enabled', 'saved', 'created']);
    // restaurar a primeira versão (fluxo vazio) com a automação ligada: recusado; desligada: volta
    const first = hist[hist.length - 1];
    expect((await call(t.app, mgr, 'POST', `/api/automations/${a.id}/history/${first.id}/restore`)).json().error).toBe('not_ready');
    await call(t.app, mgr, 'POST', `/api/automations/${a.id}/enable`, { enabled: false });
    const rest = await call(t.app, mgr, 'POST', `/api/automations/${a.id}/history/${first.id}/restore`);
    expect(rest.json().automation).toMatchObject({ name: 'Boas-vindas', group: 'Vendas', graph: { nodes: [] } });

    const dup = await call(t.app, mgr, 'POST', `/api/automations/${a.id}/duplicate`);
    expect(dup.statusCode).toBe(201);
    expect(dup.json().automation).toMatchObject({ name: 'Boas-vindas (cópia)', enabled: false });
    expect((await call(t.app, mgr, 'GET', '/api/automations')).json().automations).toHaveLength(2);

    expect((await call(t.app, mgr, 'DELETE', `/api/automations/${a.id}`)).statusCode).toBe(204);
    expect((await call(t.app, mgr, 'GET', `/api/automations/${a.id}`)).statusCode).toBe(404);
    const aud = await t.db.platform.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND action LIKE 'automation.%' ORDER BY id`, [s.tenantId]);
    expect(aud.rows.map((r) => r.action)).toEqual(['automation.created', 'automation.enabled', 'automation.disabled', 'automation.created', 'automation.deleted']);
  });

  it('outra empresa não vê nem executa as automações', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const o = await signup(t.app, { planCode: 'pro' });
    const a = await automation(s, 'Manual', flow([node('t', 'trigger', { kind: 'manual' }), node('a', 'action', { actions: [{ type: 'remove_owner' }] })], [['t', 'a']]));
    const lead = await createLead(t.app, s);
    expect((await call(t.app, o, 'GET', `/api/automations/${a.id}`)).statusCode).toBe(404);
    expect((await call(t.app, o, 'POST', `/api/automations/${a.id}/run`, { leadIds: [lead.id] })).statusCode).toBe(404);
    expect((await call(t.app, o, 'GET', '/api/automations')).json().automations).toHaveLength(0);
    // lead de outra empresa na execução manual
    const b = await automation(o, 'Manual', flow([node('t', 'trigger', { kind: 'manual' }), node('a', 'action', { actions: [{ type: 'remove_owner' }] })], [['t', 'a']]));
    expect((await call(t.app, o, 'POST', `/api/automations/${b.id}/run`, { leadIds: [lead.id] })).statusCode).toBe(404);
  });
});

describe('Automações: execução', () => {
  it('lead criado -> condição -> ações (etiqueta e atividade) com contadores e logs por bloco', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const vip = await tag(s, 'VIP');
    const a = await automation(s, 'Qualifica', flow([
      node('t', 'trigger', { kind: 'lead_created' }),
      node('c', 'condition', { mode: 'all', rules: [{ type: 'field', field: 'value', op: 'gt', value: '5000' }] }),
      node('sim', 'action', { actions: [{ type: 'add_tags', tagIds: [vip] }, { type: 'create_activity', activityType: 'call', title: 'Ligar para {{nome}}', dueInHours: 2 }] }),
    ], [['t', 'c'], ['c', 'sim', 'yes']]));

    const big = await createLead(t.app, s, { name: 'Grande', valueCents: 900000 });
    const small = await createLead(t.app, s, { name: 'Pequeno', valueCents: 10000 });
    await drainJobs(t.deps);
    expect(await tagNames(big.id)).toEqual(['VIP']);
    expect(await tagNames(small.id)).toEqual([]);
    const acts = (await t.db.platform.query('SELECT type, title, assigned_to FROM activities WHERE lead_id = $1', [big.id])).rows;
    expect(acts).toEqual([{ type: 'call', title: 'Ligar para {{nome}}', assigned_to: s.userId }]);
    const runs = await runsOf(a.id);
    expect(runs.map((r) => r.status)).toEqual(['done', 'done']);
    const st = (await get(s, a.id)).stats;
    expect(st.t).toEqual({ entered: 2, success: 2 });
    expect(st.c).toEqual({ entered: 2, success: 2 });
    expect(st.sim).toEqual({ entered: 1, success: 1 });
    const logs = (await call(t.app, s, 'GET', `/api/automations/${a.id}/logs?node=c&outcome=success`)).json().logs;
    expect(logs.map((l: any) => l.message).sort()).toEqual(['Condição atendida', 'Condição não atendida']);
    expect(logs.map((l: any) => l.leadName).sort()).toEqual(['Grande', 'Pequeno']);
  });

  it('espera agenda o próximo passo; desligar durante a espera cancela', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const st = await stages(t.app, s);
    const second = st.filter((x) => x.kind === 'open')[1];
    const graph = flow([
      node('t', 'trigger', { kind: 'lead_created' }),
      node('w', 'wait', { mode: 'delay', amount: 2, unit: 'hours' }),
      node('m', 'action', { actions: [{ type: 'move_stage', stageId: second.id }] }),
    ], [['t', 'w'], ['w', 'm']]);
    const a = await automation(s, 'Follow-up', graph);
    const lead = await createLead(t.app, s);
    await drainJobs(t.deps);
    let [run] = await runsOf(a.id);
    expect(run.status).toBe('waiting');
    expect(new Date(run.wait_until).getTime()).toBeGreaterThan(Date.now() + 3600_000);
    // o tempo passa (a espera vence)
    await t.db.platform.query(`UPDATE automation_runs SET wait_until = now() - interval '1 second' WHERE id = $1`, [run.id]);
    await t.db.platform.query(`UPDATE jobs SET run_at = now() WHERE type = 'automation.step' AND status = 'queued'`);
    await drainJobs(t.deps);
    [run] = await runsOf(a.id);
    expect(run.status).toBe('done');
    expect((await t.db.platform.query('SELECT stage_id FROM leads WHERE id = $1', [lead.id])).rows[0].stage_id).toBe(second.id);

    // segundo lead: desliga enquanto espera
    const l2 = await createLead(t.app, s);
    await drainJobs(t.deps);
    await call(t.app, s, 'POST', `/api/automations/${a.id}/enable`, { enabled: false });
    const r2 = (await runsOf(a.id)).find((r) => r.lead_id === l2.id);
    await t.db.platform.query(`UPDATE automation_runs SET wait_until = now() - interval '1 second' WHERE id = $1`, [r2.id]);
    await t.db.platform.query(`UPDATE jobs SET run_at = now() WHERE type = 'automation.step' AND status = 'queued'`);
    await drainJobs(t.deps);
    const after = (await runsOf(a.id)).find((r) => r.lead_id === l2.id);
    expect(after.status).toBe('canceled');
    expect((await get(s, a.id)).stats.w.canceled).toBe(1);
  });

  it('laço: a automação não dispara a si mesma; a cadeia entre automações para no limite', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const [x, y, z] = [await tag(s, 'X'), await tag(s, 'Y'), await tag(s, 'Z')];
    // "qualquer etiqueta adicionada -> adiciona X": sem proteção seria infinito
    const self = await automation(s, 'Eco', flow([node('t', 'trigger', { kind: 'tag_added' }), node('a', 'action', { actions: [{ type: 'add_tags', tagIds: [x] }] })], [['t', 'a']]));
    const lead = await createLead(t.app, s);
    expect((await call(t.app, s, 'PUT', `/api/leads/${lead.id}/tags`, { tagIds: [y] })).statusCode).toBe(200);
    await drainJobs(t.deps, 200);
    expect(await tagNames(lead.id)).toEqual(['X', 'Y']);
    expect(await runsOf(self.id)).toHaveLength(1);
    expect((await runsOf(self.id))[0].status).toBe('done');

    // A (tag Z) -> adiciona Y; B (tag Y) -> remove Z e adiciona Z de novo... cadeia limitada
    await call(t.app, s, 'POST', `/api/automations/${self.id}/enable`, { enabled: false });
    const A = await automation(s, 'A', flow([node('t', 'trigger', { kind: 'tag_added', tagIds: [z] }), node('a', 'action', { actions: [{ type: 'remove_tags', tagIds: [y] }, { type: 'add_tags', tagIds: [y] }] })], [['t', 'a']]));
    const B = await automation(s, 'B', flow([node('t', 'trigger', { kind: 'tag_added', tagIds: [y] }), node('a', 'action', { actions: [{ type: 'remove_tags', tagIds: [z] }, { type: 'add_tags', tagIds: [z] }] })], [['t', 'a']]));
    const l2 = await createLead(t.app, s);
    await call(t.app, s, 'PUT', `/api/leads/${l2.id}/tags`, { tagIds: [z] });
    await drainJobs(t.deps, 300);
    const runs = [...(await runsOf(A.id)), ...(await runsOf(B.id))];
    // A roda (origem), B roda (A na cadeia), A não roda de novo na mesma cadeia
    expect(runs.map((r) => r.depth).sort()).toEqual([0, 1]);
    expect(runs.every((r) => r.status === 'done')).toBe(true);
  });

  it('erro numa ação segue a saída de erro; sem saída de erro a execução falha com o motivo', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const sel = await addMember(t.app, s, 'seller');
    const erro = await tag(s, 'Erro');
    await t.db.platform.query('UPDATE users SET active = false WHERE id = $1', [sel.userId]);
    const a = await automation(s, 'Atribui', flow([
      node('t', 'trigger', { kind: 'lead_created' }),
      node('a', 'action', { actions: [{ type: 'assign_owner', userId: sel.userId }] }),
      node('e', 'action', { actions: [{ type: 'add_tags', tagIds: [erro] }] }),
    ], [['t', 'a'], ['a', 'e', 'error']]));
    const lead = await createLead(t.app, s);
    await drainJobs(t.deps);
    expect(await tagNames(lead.id)).toEqual(['Erro']);
    expect((await t.db.platform.query('SELECT owner_id FROM leads WHERE id = $1', [lead.id])).rows[0].owner_id).toBe(s.userId);
    const logs = (await call(t.app, s, 'GET', `/api/automations/${a.id}/logs?node=a&outcome=error`)).json().logs;
    expect(logs[0].message).toMatch(/não está ativo/);

    const b = await automation(s, 'Sem saída', flow([
      node('t', 'trigger', { kind: 'lead_created' }),
      node('a', 'action', { actions: [{ type: 'assign_owner', userId: sel.userId }] }),
    ], [['t', 'a']]));
    await createLead(t.app, s);
    await drainJobs(t.deps);
    const [run] = await runsOf(b.id);
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/não está ativo/);
  });

  it('usuário "Automação": quem salvou sair da empresa não para a automação; o histórico mostra o nome do fluxo', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const mgr = await addMember(t.app, s, 'manager');
    const a = await automation(mgr, 'Do gerente', flow([node('t', 'trigger', { kind: 'lead_created' }), node('a', 'action', { actions: [{ type: 'remove_owner' }] })], [['t', 'a']]));
    await t.db.platform.query('UPDATE users SET active = false WHERE id = $1', [mgr.userId]);
    const lead = await createLead(t.app, s);
    await drainJobs(t.deps);
    const [run] = await runsOf(a.id);
    expect(run.status).toBe('done');
    expect((await t.db.platform.query('SELECT owner_id FROM leads WHERE id = $1', [lead.id])).rows[0].owner_id).toBeNull();
    // a alteração NÃO fica em nome de ninguém: aparece como "Automação: Do gerente"
    const ev = (await t.db.platform.query(`SELECT user_id, automation_name FROM lead_events WHERE lead_id = $1 AND type = 'updated'`, [lead.id])).rows;
    expect(ev).toEqual([{ user_id: null, automation_name: 'Do gerente' }]);
    const shown = (await call(t.app, s, 'GET', `/api/leads/${lead.id}`)).json();
    expect(shown.events.find((e: any) => e.type === 'updated')).toMatchObject({ user_name: null, automation_name: 'Do gerente' });
    // fora da automação, o mesmo campo fica vazio (a marcação vale só dentro da transação dela)
    await call(t.app, s, 'PATCH', `/api/leads/${lead.id}`, { company: 'Manual' });
    const manual = (await t.db.platform.query(`SELECT user_id, automation_name FROM lead_events WHERE lead_id = $1 AND type = 'updated' ORDER BY id DESC LIMIT 1`, [lead.id])).rows[0];
    expect(manual).toEqual({ user_id: s.userId, automation_name: null });
  });

  it('ganho, randomizador, distribuidor e execução manual', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const [v1, v2] = [await addMember(t.app, s, 'seller'), await addMember(t.app, s, 'seller')];
    const pf = await pipelineWithoutProposalStage(t.app, s); // lead ganho direto, sem proposta
    const won = pf.won;
    const [ganho, b] = [await tag(s, 'Ganho'), await tag(s, 'B')];
    const a = await automation(s, 'Pós-venda', flow([
      node('t', 'trigger', { kind: 'lead_won' }),
      node('r', 'random', { branches: [{ id: 'a', label: 'A', weight: 100 }, { id: 'b', label: 'B', weight: 0 }] }),
      node('ga', 'action', { actions: [{ type: 'add_tags', tagIds: [ganho] }] }),
      node('gb', 'action', { actions: [{ type: 'add_tags', tagIds: [b] }] }),
    ], [['t', 'r'], ['r', 'ga', 'a'], ['r', 'gb', 'b']]));
    const lead = await createLead(t.app, s, { stageId: pf.open.id });
    expect((await call(t.app, s, 'POST', `/api/leads/${lead.id}/move`, { stageId: won.id })).statusCode).toBe(200);
    await drainJobs(t.deps);
    expect(await tagNames(lead.id)).toEqual(['Ganho']);
    expect((await runsOf(a.id))).toHaveLength(1);

    // distribuidor: o vendedor com menos leads abertos
    await createLead(t.app, s, { ownerId: v1.userId });
    const m = await automation(s, 'Distribuir', flow([node('t', 'trigger', { kind: 'manual' }), node('d', 'action', { actions: [{ type: 'distribute', userIds: [v1.userId, v2.userId] }] })], [['t', 'd']]));
    const l3 = await createLead(t.app, s);
    // gatilho não manual não executa à mão
    expect((await call(t.app, s, 'POST', `/api/automations/${a.id}/run`, { leadIds: [l3.id] })).json().error).toBe('not_manual');
    expect((await call(t.app, s, 'GET', '/api/automations-manual')).json().automations.map((x: any) => x.name)).toEqual(['Distribuir']);
    const run = await call(t.app, s, 'POST', `/api/automations/${m.id}/run`, { leadIds: [l3.id] });
    expect(run.json()).toEqual({ started: 1 });
    await drainJobs(t.deps);
    expect((await t.db.platform.query('SELECT owner_id FROM leads WHERE id = $1', [l3.id])).rows[0].owner_id).toBe(v2.userId);
  });
});

describe('Automações: WhatsApp', () => {
  let msgSeq = 0;
  async function inbound(pn: string, from: string, text: string) {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { display_phone_number: '5511900000000', phone_number_id: pn },
      contacts: [{ wa_id: from, profile: { name: 'Cliente Novo' } }],
      messages: [{ from, id: `wamid.AUT${++msgSeq}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }] }] });
    const sig = `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;
    const r = await t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: raw });
    expect(r.statusCode, r.body).toBe(200);
    await drainJobs(t.deps, 200);
  }

  it('primeiro contato recebe a resposta da automação (uma vez só); fora da janela de 24 h vira erro no log', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId: '409876540001', accessToken: 'EAAG-segredo-meta-999999' })).statusCode).toBe(200);
    const a = await automation(s, 'Primeiro contato', flow([
      node('t', 'trigger', { kind: 'message_received', firstOnly: true }),
      node('m', 'message', { mode: 'text', text: 'Olá {{primeiro_nome}}! Já te atendemos.' }),
    ], [['t', 'm']]));
    await inbound('409876540001', '5511977771111', 'Oi, quero preço');
    await inbound('409876540001', '5511977771111', 'Alguém?');
    const sent = t.messaging.sent.filter((x) => x.channel === 'whatsapp');
    expect(sent.map((x: any) => x.payload.text)).toEqual(['Olá Cliente! Já te atendemos.']);
    expect(await runsOf(a.id)).toHaveLength(1);

    // lead sem conversa (sem janela aberta): mensagem de texto não sai
    const b = await automation(s, 'Texto frio', flow([node('t', 'trigger', { kind: 'lead_created' }), node('m', 'message', { mode: 'text', text: 'Oi' })], [['t', 'm']]));
    await createLead(t.app, s, { phone: '11 97777-2222' });
    await drainJobs(t.deps);
    const [run] = await runsOf(b.id);
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/24 h/);
  });
});
