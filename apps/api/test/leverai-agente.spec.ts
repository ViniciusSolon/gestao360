import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import pg from 'pg';
import { addMember, call, createLead, createTestApp, resetDb, signup, stages, type Session, type TestCtx } from './helpers.js';
import type { AiRequest } from '../src/ai/model.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.ai.requests = []; t.ai.script = []; t.deps.ai = t.ai; });

const toolUse = (calls: { name: string; input: unknown }[]) => () => ({
  stop_reason: 'tool_use' as const, content: calls.map((c, i) => ({ type: 'tool_use' as const, id: `tu_${i}`, name: c.name, input: c.input })) as any,
});
const answer = (text: string) => () => ({ stop_reason: 'end_turn' as const, content: [{ type: 'text' as const, text }] as any });
const toolResults = (req: AiRequest) => (req.messages[req.messages.length - 1].content as any[]).filter((b) => b.type === 'tool_result');
const ask = (who: Session, q: string, mode: 'pergunta' | 'agente' = 'agente') =>
  call(t.app, who, 'POST', '/api/leverai/chat', { mode, messages: [{ role: 'user', content: q }] });
const confirm = (who: Session, id: string) => call(t.app, who, 'POST', `/api/leverai/actions/${id}/confirm`);
const leadRow = async (id: string) => (await t.db.platform.query(`SELECT l.status, l.lost_reason, l.owner_id, s.name AS stage FROM leads l JOIN pipeline_stages s ON s.id = l.stage_id WHERE l.id = $1`, [id])).rows[0];
const stageEvents = async (id: string) => Number((await t.db.platform.query(`SELECT count(*) FROM lead_events WHERE lead_id = $1 AND type = 'stage_changed'`, [id])).rows[0].count);

/** Leads de teste numa etapa antes da "etapa da proposta" (de lá em diante o lead só entra com proposta). */
async function scenario(start = 'Qualificado') {
  const s = await signup(t.app);
  const seller = await addMember(t.app, s, 'seller');
  const st = await stages(t.app, s);
  const qualif = st.find((x) => x.name === start)!.id;
  const a = await createLead(t.app, seller, { name: 'Alfa Leads', company: 'Alfa', stageId: qualif });
  const b = await createLead(t.app, seller, { name: 'Beta Leads', company: 'Beta', stageId: qualif });
  const other = await createLead(t.app, s, { name: 'Gama do Dono', company: 'Gama', stageId: qualif });
  return { s, seller, a, b, other };
}

describe('LeverAI modo Agente: a IA propõe, só o clique executa', () => {
  it('no modo Pergunta as ferramentas de ação nem são oferecidas e, se chamadas, não fazem nada', async () => {
    const { s, a } = await scenario();
    t.ai.script = [toolUse([{ name: 'propor_mover_leads', input: { lead_ids: [a.id], etapa_destino: 'Negociação' } }]), answer('ok')];
    const r = await ask(s, 'mova o lead Alfa para negociação', 'pergunta');
    expect(r.statusCode).toBe(200);
    expect(t.ai.requests[0].tools.map((x) => x.name).filter((n) => n.startsWith('propor_'))).toEqual([]);
    expect(t.ai.requests[0].system).toContain('modo Agente');
    expect(toolResults(t.ai.requests[1])[0]).toMatchObject({ is_error: true });
    expect(r.json().actions).toBeUndefined();
    expect((await t.db.platform.query('SELECT count(*) FROM leverai_actions')).rows[0].count).toBe('0');
    expect((await leadRow(a.id)).stage).toBe('Qualificado');
  });

  it('mover leads: propõe sem alterar nada, a IA não vê a lista, e o Confirmar executa uma vez só', async () => {
    const { seller, a, b } = await scenario('Novo lead');
    t.ai.script = [
      toolUse([{ name: 'propor_mover_leads', input: { filtro: { etapa: 'Novo lead' }, etapa_destino: 'qualificado' } }]),
      answer('Preparei a mudança de 2 leads para Qualificado. Confira no cartão e confirme.'),
    ];
    const r = await ask(seller, 'passe todos os meus leads novos para qualificado');
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(t.ai.requests[0].tools.map((x) => x.name)).toContain('propor_mover_leads');
    expect(body.actions).toHaveLength(1);
    const card = body.actions[0];
    expect(card).toMatchObject({ kind: 'move_leads', status: 'pending', title: 'Mover 2 lead(s) para "Qualificado"' });
    expect(card.rows.map((x: any) => x.lead)).toEqual(['Alfa Leads', 'Beta Leads']);
    // nada mudou ainda
    expect((await leadRow(a.id)).stage).toBe('Novo lead');
    // a IA recebeu só o resumo, sem a lista de leads
    const res = JSON.parse(toolResults(t.ai.requests[1])[0].content);
    expect(res).toMatchObject({ proposta_criada: true, itens: 2 });
    expect(JSON.stringify(t.ai.requests)).not.toContain('Alfa Leads');

    // dois cliques ao mesmo tempo: executa uma vez
    const [c1, c2] = await Promise.all([confirm(seller, card.id), confirm(seller, card.id)]);
    expect([c1.statusCode, c2.statusCode]).toEqual([200, 200]);
    expect(c1.json()).toEqual({ status: 'done', result: { ok: 2, falhas: [] } });
    expect(c2.json()).toEqual(c1.json());
    expect((await leadRow(a.id)).stage).toBe('Qualificado');
    expect((await leadRow(b.id)).stage).toBe('Qualificado');
    expect(await stageEvents(a.id)).toBe(1);
    // de novo depois: mesmo resultado, sem repetir
    expect((await confirm(seller, card.id)).json()).toEqual(c1.json());
    expect(await stageEvents(a.id)).toBe(1);
    const log = (await t.db.platform.query(`SELECT action, metadata FROM audit_log WHERE action LIKE 'leverai.action_%' ORDER BY created_at`)).rows;
    expect(log.map((x) => x.action)).toEqual(['leverai.action_proposed', 'leverai.action_executed']);
    expect(log[1].metadata).toMatchObject({ kind: 'move_leads', ok: 2, failed: 0 });
  });

  it('vendedor só age nos leads em que é o responsável', async () => {
    const { seller, other } = await scenario();
    // filtro: o lead do dono não entra
    t.ai.script = [toolUse([{ name: 'propor_mover_leads', input: { filtro: { texto: 'Gama' }, etapa_destino: 'Negociação' } }]), answer('não deu')];
    let r = await ask(seller, 'mova o Gama para negociação');
    expect(r.json().actions).toBeUndefined();
    expect(toolResults(t.ai.requests[1])[0].content).toContain('vendedor só age nos leads em que é o responsável');
    // pelo id também não
    t.ai.requests = [];
    t.ai.script = [toolUse([{ name: 'propor_mover_leads', input: { lead_ids: [other.id], etapa_destino: 'Negociação' } }]), answer('não deu')];
    r = await ask(seller, 'mova o Gama para negociação');
    expect(r.json().actions).toBeUndefined();
    expect((await leadRow(other.id)).stage).toBe('Qualificado');
    // e não pode atribuir tarefa a outra pessoa
    t.ai.requests = [];
    t.ai.script = [toolUse([{ name: 'propor_criar_atividades', input: { tipo: 'task', titulo: 'Ligar', responsavel: 'Dona' } }]), answer('não deu')];
    r = await ask(seller, 'crie uma tarefa para a Dona');
    expect(r.json().actions).toBeUndefined();
    expect(toolResults(t.ai.requests[1])[0].content).toContain('Vendedor só pode atribuir a si mesmo');
    expect(t.ai.requests[0].system).toContain('vendedora');
  });

  it('a proposta é só de quem pediu, e a execução confere de novo a permissão de cada lead', async () => {
    const { s, seller, a, b } = await scenario('Novo lead');
    const manager = await addMember(t.app, s, 'manager');
    t.ai.script = [toolUse([{ name: 'propor_mover_leads', input: { lead_ids: [a.id, b.id], etapa_destino: 'Qualificado' } }]), answer('ok')];
    const card = (await ask(seller, 'mova Alfa e Beta para qualificado')).json().actions[0];
    // outra pessoa (mesmo gerente) não vê nem confirma
    expect((await confirm(manager, card.id)).statusCode).toBe(404);
    expect((await call(t.app, manager, 'POST', `/api/leverai/actions/${card.id}/cancel`)).statusCode).toBe(404);
    // antes de confirmar, o gerente passa o Beta para outra pessoa
    expect((await call(t.app, manager, 'PATCH', `/api/leads/${b.id}`, { ownerId: manager.userId })).statusCode).toBe(200);
    const done = (await confirm(seller, card.id)).json();
    expect(done.result.ok).toBe(1);
    expect(done.result.falhas).toEqual([{ item: 'Beta Leads', motivo: 'Lead não encontrado' }]);
    expect((await leadRow(a.id)).stage).toBe('Qualificado');
    expect((await leadRow(b.id)).stage).toBe('Novo lead');
  });

  it('não leva o lead para a etapa da proposta (ou depois) sem proposta: a execução falha com o motivo', async () => {
    const { s, a } = await scenario();
    t.ai.script = [toolUse([{ name: 'propor_mover_leads', input: { lead_ids: [a.id], etapa_destino: 'Negociação' } }]), answer('ok')];
    const card = (await ask(s, 'mova o Alfa para negociação')).json().actions[0];
    const done = (await confirm(s, card.id)).json();
    expect(done.result).toEqual({ ok: 0, falhas: [{ item: 'Alfa Leads', motivo: 'Vincule uma proposta a este lead para colocá-lo nesta etapa' }] });
    expect((await leadRow(a.id)).stage).toBe('Qualificado');
    expect(await stageEvents(a.id)).toBe(0);
  });

  it('etapa de perda exige motivo; com motivo grava o motivo', async () => {
    const { s, a } = await scenario();
    t.ai.script = [toolUse([{ name: 'propor_mover_leads', input: { lead_ids: [a.id], etapa_destino: 'Perdido' } }]), answer('Qual o motivo?')];
    let r = await ask(s, 'marque o Alfa como perdido');
    expect(r.json().actions).toBeUndefined();
    expect(toolResults(t.ai.requests[1])[0].content).toContain('pergunte o motivo');
    t.ai.script = [toolUse([{ name: 'propor_mover_leads', input: { lead_ids: [a.id], etapa_destino: 'Perdido', motivo_perda: 'Preço' } }]), answer('ok')];
    r = await ask(s, 'perdido por preço');
    const card = r.json().actions[0];
    expect(card.title).toBe('Mover 1 lead(s) para "Perdido" (motivo: Preço)');
    expect((await confirm(s, card.id)).statusCode).toBe(200);
    expect(await leadRow(a.id)).toMatchObject({ stage: 'Perdido', status: 'lost', lost_reason: 'Preço' });
  });

  it('criar tarefas para vários leads, com prazo no horário de São Paulo', async () => {
    const { seller, a, b } = await scenario();
    t.ai.script = [toolUse([{ name: 'propor_criar_atividades', input: { lead_ids: [a.id, b.id], tipo: 'call', titulo: 'Retomar contato', prazo: '2030-03-15T14:30' } }]), answer('ok')];
    const card = (await ask(seller, 'agende uma ligação para Alfa e Beta dia 15/03/2030 às 14h30')).json().actions[0];
    expect(card.title).toBe('Criar 2 ligação(s) "Retomar contato" para 15/03/2030, 14:30');
    expect((await t.db.platform.query('SELECT count(*) FROM activities')).rows[0].count).toBe('0');
    expect((await confirm(seller, card.id)).json().result).toEqual({ ok: 2, falhas: [] });
    const acts = (await t.db.platform.query(`SELECT lead_id, type, title, assigned_to, due_at FROM activities ORDER BY title`)).rows;
    expect(acts).toHaveLength(2);
    expect(new Set(acts.map((x) => x.lead_id))).toEqual(new Set([a.id, b.id]));
    for (const x of acts) {
      expect(x).toMatchObject({ type: 'call', title: 'Retomar contato', assigned_to: seller.userId });
      expect(new Date(x.due_at).toISOString()).toBe('2030-03-15T17:30:00.000Z');
    }
  });

  it('atualizar lead e concluir atividades', async () => {
    const { s, a } = await scenario();
    t.ai.script = [toolUse([{ name: 'propor_atualizar_lead', input: { lead_id: a.id, valor: 2500.5, previsao_fechamento: '2030-01-31' } }]), answer('ok')];
    const card = (await ask(s, 'o Alfa agora vale 2500,50 e fecha em 31/01/2030')).json().actions[0];
    expect(card.rows.map((x: any) => x.campo)).toEqual(['Valor', 'Previsão de fechamento']);
    expect((await confirm(s, card.id)).statusCode).toBe(200);
    const l = (await t.db.platform.query(`SELECT value_cents, to_char(expected_close_date, 'YYYY-MM-DD') AS d FROM leads WHERE id = $1`, [a.id])).rows[0];
    expect(l).toEqual({ value_cents: '250050', d: '2030-01-31' });

    const act = (await call(t.app, s, 'POST', '/api/activities', { leadId: a.id, type: 'task', title: 'Enviar catálogo' })).json();
    t.ai.script = [toolUse([{ name: 'propor_concluir_atividades', input: { atividade_ids: [act.id] } }]), answer('ok')];
    const c2 = (await ask(s, 'marque como feita a tarefa enviar catálogo')).json().actions[0];
    expect(c2.rows).toEqual([{ atividade: 'Enviar catálogo', lead: 'Alfa Leads', prazo: null }]);
    expect((await confirm(s, c2.id)).statusCode).toBe(200);
    expect((await t.db.platform.query(`SELECT done_at FROM activities WHERE id = $1`, [act.id])).rows[0].done_at).not.toBeNull();
  });

  it('cancelada ou vencida não executa', async () => {
    const { s, a } = await scenario();
    const propose = async () => {
      t.ai.script = [toolUse([{ name: 'propor_mover_leads', input: { lead_ids: [a.id], etapa_destino: 'Negociação' } }]), answer('ok')];
      return (await ask(s, 'mova o Alfa')).json().actions[0];
    };
    const c1 = await propose();
    expect((await call(t.app, s, 'POST', `/api/leverai/actions/${c1.id}/cancel`)).json()).toEqual({ status: 'cancelled' });
    const r1 = await confirm(s, c1.id);
    expect(r1.statusCode).toBe(409);
    expect(r1.json().error).toBe('action_cancelled');

    const c2 = await propose();
    // simula a passagem do tempo com o dono das tabelas (a plataforma só lê leverai_actions)
    const owner = new pg.Client({ connectionString: inject('dbUrls').owner });
    await owner.connect();
    try { await owner.query(`UPDATE leverai_actions SET expires_at = now() - interval '1 minute' WHERE id = $1`, [c2.id]); } finally { await owner.end(); }
    const r2 = await confirm(s, c2.id);
    expect(r2.statusCode).toBe(422);
    expect(r2.json().error).toBe('action_expired');
    expect((await leadRow(a.id)).stage).toBe('Qualificado');
  });

  it('no máximo 3 propostas por resposta', async () => {
    const { s, a } = await scenario();
    const one = { name: 'propor_criar_atividades', input: { lead_ids: [a.id], tipo: 'note', titulo: 'x' } };
    t.ai.script = [toolUse([one, one, one, one]), answer('ok')];
    const body = (await ask(s, 'quatro notas')).json();
    expect(body.actions).toHaveLength(3);
    expect(toolResults(t.ai.requests[1])[3]).toMatchObject({ is_error: true });
  });
});
