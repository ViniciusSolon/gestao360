import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';
import type { AiRequest } from '../src/ai/model.js';

const APP_SECRET = 'app-secret-de-teste-1234567890';
let t: TestCtx;
beforeAll(async () => { t = await createTestApp({ WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: 'verify-token-123' }); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  t.ai.requests = []; t.ai.script = []; t.deps.ai = t.ai;
  t.messaging.sent.length = 0;
  (t.messaging as any).mailboxSent && ((t.messaging as any).mailboxSent.length = 0);
});

const toolUse = (calls: { name: string; input: unknown }[]) => () => ({
  stop_reason: 'tool_use' as const, content: calls.map((c, i) => ({ type: 'tool_use' as const, id: `tu_${i}`, name: c.name, input: c.input })) as any,
});
const answer = (text: string) => () => ({ stop_reason: 'end_turn' as const, content: [{ type: 'text' as const, text }] as any });
const toolResults = (req: AiRequest) => (req.messages[req.messages.length - 1].content as any[]).filter((b) => b.type === 'tool_result');
async function propose(who: Session, name: string, input: unknown) {
  t.ai.requests = [];
  t.ai.script = [toolUse([{ name, input }]), answer('Preparei; confira e confirme no cartão.')];
  const r = await call(t.app, who, 'POST', '/api/leverai/chat', { mode: 'agente', messages: [{ role: 'user', content: 'pedido' }] });
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
}
const confirm = (who: Session, id: string) => call(t.app, who, 'POST', `/api/leverai/actions/${id}/confirm`);

let pnSeq = 0;
async function connectWhatsApp(s: Session) {
  const phoneNumberId = `20987654${String(++pnSeq).padStart(4, '0')}`;
  expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId, accessToken: 'EAAG-segredo-meta-999999' })).statusCode).toBe(200);
  return phoneNumberId;
}
let msgSeq = 0;
/** Mensagem recebida do cliente pelo webhook da Meta, no horário dado. */
async function inbound(pn: string, from: string, daysAgo: number) {
  const body = {
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { display_phone_number: '5511900000000', phone_number_id: pn },
      contacts: [{ wa_id: from, profile: { name: 'Cliente' } }],
      messages: [{ from, id: `wamid.AG${++msgSeq}`, timestamp: String(Math.floor((Date.now() - daysAgo * 86400000) / 1000)), type: 'text', text: { body: 'oi' } }],
    } }] }],
  };
  const raw = JSON.stringify(body);
  const r = await t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', payload: raw,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}` } });
  expect(r.statusCode).toBe(200);
  await drainJobs(t.deps);
}

async function scenario() {
  const s = await signup(t.app);
  const seller = await addMember(t.app, s, 'seller');
  const pn = await connectWhatsApp(s);
  const ana = await createLead(t.app, seller, { name: 'Ana Recente', phone: '(11) 98888-0001', email: 'ana@cliente.com' });
  const bruno = await createLead(t.app, seller, { name: 'Bruno Antigo', phone: '11 98888-0002', email: 'bruno@cliente.com' });
  const carla = await createLead(t.app, seller, { name: 'Carla Nunca', phone: '11988880003', email: 'carla@cliente.com' });
  const davi = await createLead(t.app, seller, { name: 'Davi Sem Fone' });
  const edu = await createLead(t.app, seller, { name: 'Edu Descadastrado', phone: '11988880005', email: 'edu@cliente.com' });
  const olga = await createLead(t.app, s, { name: 'Olga do Dono', phone: '11988880006' });
  await inbound(pn, '5511988880001', 0.05); // respondeu há ~1 h (dentro da janela de 24 h)
  await inbound(pn, '5511988880002', 40);
  expect((await call(t.app, s, 'POST', '/api/opt-outs', { channel: 'whatsapp', address: '11988880005' })).statusCode).toBe(201);
  expect((await call(t.app, s, 'POST', '/api/opt-outs', { channel: 'email', address: 'edu@cliente.com' })).statusCode).toBe(201);
  return { s, seller, pn, ana, bruno, carla, davi, edu, olga };
}
const SECRET_BITS = ['988880001', '988880002', '988880003', '988880005', 'ana@cliente.com', 'bruno@cliente.com', 'carla@cliente.com'];

describe('LeverAI modo Agente: WhatsApp e e-mail com confirmação', () => {
  it('"WhatsApp para os leads sem resposta há 30 dias": só os do vendedor, sem descadastrados, e a IA não vê telefone', async () => {
    const { seller, bruno, carla } = await scenario();
    const body = await propose(seller, 'propor_whatsapp', { filtro: { sem_resposta_ha_dias: 30 }, modelo: 'retomada_contato', parametros: ['{{primeiro_nome}}'] });
    const card = body.actions[0];
    expect(card.title).toBe('Enviar WhatsApp (modelo "retomada_contato") para 2 lead(s) · 2 fora');
    expect(card.rows.map((r: any) => [r.lead, r.envio])).toEqual([
      ['Bruno Antigo', 'vai receber'], ['Carla Nunca', 'vai receber'], ['Davi Sem Fone', 'sem celular válido'], ['Edu Descadastrado', 'pediu para não receber'],
    ]);
    expect(card.message).toEqual({ label: 'Prévia (para Bruno Antigo)', text: 'Modelo "retomada_contato" com: Bruno' });
    // a IA recebeu só o resumo: nem telefones nem a lista de nomes
    const toModel = JSON.stringify(t.ai.requests);
    for (const v of [...SECRET_BITS, 'Bruno Antigo', 'Carla Nunca']) expect(toModel).not.toContain(v);
    expect(JSON.parse(toolResults(t.ai.requests[1])[0].content)).toMatchObject({ proposta_criada: true, itens: 4 });
    // nada sai antes de confirmar
    await drainJobs(t.deps);
    expect(t.messaging.sent).toHaveLength(0);
    expect((await t.db.platform.query(`SELECT count(*)::int AS n FROM wa_messages WHERE direction = 'out'`)).rows[0].n).toBe(0);

    const done = await confirm(seller, card.id);
    expect(done.json()).toEqual({ status: 'done', result: { ok: 2, falhas: [] } });
    expect((await confirm(seller, card.id)).json()).toEqual(done.json()); // repetir não enfileira de novo
    await drainJobs(t.deps);
    const sent = t.messaging.sent.map((m) => [m.to, (m.payload as any).template, (m.payload as any).params]).sort();
    expect(sent).toEqual([['5511988880002', 'retomada_contato', ['Bruno']], ['5511988880003', 'retomada_contato', ['Carla']]]);
    // ficou na conversa de cada lead, com o vendedor, como enviada
    const msgs = (await t.db.platform.query(
      `SELECT c.phone, c.lead_id, c.assigned_to, m.type, m.template, m.body, m.status, m.error, m.sent_by FROM wa_messages m JOIN wa_conversations c ON c.id = m.conversation_id
        WHERE m.direction = 'out' ORDER BY c.phone`)).rows;
    expect(msgs).toHaveLength(2);
    expect(msgs[1]).toMatchObject({ phone: '5511988880003', lead_id: carla.id, assigned_to: seller.userId, type: 'template', template: 'retomada_contato', body: 'Carla', status: 'sent', error: null, sent_by: seller.userId });
    expect(msgs[0].lead_id === bruno.id || msgs[0].lead_id === null).toBe(true);
    const convs = (await call(t.app, seller, 'GET', '/api/whatsapp/conversations')).json();
    expect(convs.map((c: any) => c.phone)).toContain('5511988880003');
    await drainJobs(t.deps);
    expect(t.messaging.sent).toHaveLength(2);
  });

  it('texto livre só para quem falou nas últimas 24 h; modelo inválido ou WhatsApp desconectado não viram proposta', async () => {
    const { seller, ana, bruno } = await scenario();
    const body = await propose(seller, 'propor_whatsapp', { lead_ids: [ana.id, bruno.id], texto: 'Oi {{primeiro_nome}}, conseguiu ver a proposta?' });
    const card = body.actions[0];
    expect(card.rows.map((r: any) => r.envio)).toEqual(['vai receber', 'fora da janela de 24 h (só modelo)']);
    expect(card.message.text).toBe('Oi Ana, conseguiu ver a proposta?');
    expect((await confirm(seller, card.id)).json().result.ok).toBe(1);
    await drainJobs(t.deps);
    expect(t.messaging.sent.map((m) => [m.to, (m.payload as any).text])).toEqual([['5511988880001', 'Oi Ana, conseguiu ver a proposta?']]);

    // só texto para quem está fora da janela: erro explicado, sem cartão
    const none = await propose(seller, 'propor_whatsapp', { lead_ids: [bruno.id], texto: 'oi' });
    expect(none.actions).toBeUndefined();
    expect(toolResults(t.ai.requests[1])[0].content).toContain('use um modelo aprovado');
    // modelo e texto juntos não pode
    const both = await propose(seller, 'propor_whatsapp', { lead_ids: [bruno.id], texto: 'oi', modelo: 'x' });
    expect(both.actions).toBeUndefined();
    expect(toolResults(t.ai.requests[1])[0]).toMatchObject({ is_error: true });
  });

  it('vendedor não manda mensagem para lead de outro; e o limite por pessoa vale na confirmação', async () => {
    const { s, seller, olga, bruno, carla } = await scenario();
    const r = await propose(seller, 'propor_whatsapp', { lead_ids: [olga.id], modelo: 'retomada_contato' });
    expect(r.actions).toBeUndefined();
    expect(toolResults(t.ai.requests[1])[0].content).toContain('vendedor só age nos leads em que é o responsável');

    const cap = t.deps.config.LEVERAI_MSG_PER_USER_DAY;
    try {
      (t.deps.config as any).LEVERAI_MSG_PER_USER_DAY = 1;
      const card = (await propose(seller, 'propor_whatsapp', { lead_ids: [bruno.id, carla.id], modelo: 'retomada_contato' })).actions[0];
      const res = await confirm(seller, card.id);
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toBe('message_limit');
      expect((await t.db.platform.query(`SELECT count(*)::int AS n FROM wa_messages WHERE direction = 'out'`)).rows[0].n).toBe(0);
    } finally {
      (t.deps.config as any).LEVERAI_MSG_PER_USER_DAY = cap;
    }
    // WhatsApp desconectado
    expect((await call(t.app, s, 'DELETE', '/api/channels/whatsapp')).statusCode).toBe(200);
    const off = await propose(seller, 'propor_whatsapp', { lead_ids: [bruno.id], modelo: 'retomada_contato' });
    expect(off.actions).toBeUndefined();
    expect(toolResults(t.ai.requests[1])[0].content).toContain('não está conectado');
  });

  it('worker que caiu no meio do envio: a mensagem vira falha e não é reenviada', async () => {
    const { seller, carla } = await scenario();
    const card = (await propose(seller, 'propor_whatsapp', { lead_ids: [carla.id], modelo: 'retomada_contato' })).actions[0];
    expect((await confirm(seller, card.id)).statusCode).toBe(200);
    // simula uma tentativa anterior que reservou a mensagem e caiu antes de gravar o resultado
    await t.db.platform.query(`UPDATE wa_messages SET error = 'Envio interrompido; não reenviado para evitar mensagem duplicada' WHERE direction = 'out'`);
    await drainJobs(t.deps);
    expect(t.messaging.sent).toHaveLength(0);
    expect((await t.db.platform.query(`SELECT status FROM wa_messages WHERE direction = 'out'`)).rows[0].status).toBe('failed');
  });

  it('e-mail: personalizado, pelo e-mail da empresa, entra no Atendimento; descadastrado fica de fora', async () => {
    const { s, seller, ana, edu, davi } = await scenario();
    // sem nenhum e-mail conectado: não propõe
    let r = await propose(seller, 'propor_email', { lead_ids: [ana.id], assunto: 'Oi', texto: 'Oi' });
    expect(r.actions).toBeUndefined();
    expect(toolResults(t.ai.requests[1])[0].content).toContain('Nenhum e-mail conectado');
    expect((await call(t.app, s, 'PUT', '/api/channels/email', { fromName: 'Usaplast', fromEmail: 'contato@usaplast.com.br', apiKey: 're_cliente_segredo_1' })).statusCode).toBe(200);

    r = await propose(seller, 'propor_email', { lead_ids: [ana.id, edu.id, davi.id], assunto: 'Novidades para a {{empresa}}', texto: 'Olá {{primeiro_nome}},\n\nTemos novidades.' });
    const card = r.actions[0];
    expect(card.title).toBe('Enviar e-mail "Novidades para a {{empresa}}" para 1 lead(s) · 2 fora');
    expect(card.rows.map((x: any) => [x.lead, x.envio])).toEqual([['Ana Recente', 'vai receber'], ['Davi Sem Fone', 'sem e-mail válido'], ['Edu Descadastrado', 'pediu para não receber']]);
    expect(card.message.text).toBe('Assunto: Novidades para a ACME\n\nOlá Ana,\n\nTemos novidades.');
    expect(JSON.stringify(t.ai.requests)).not.toContain('ana@cliente.com');

    expect((await confirm(seller, card.id)).json().result).toEqual({ ok: 1, falhas: [] });
    await drainJobs(t.deps);
    expect(t.messaging.sent).toHaveLength(1);
    const m = t.messaging.sent[0];
    expect(m).toMatchObject({ channel: 'email', to: 'ana@cliente.com' });
    expect(m.payload).toMatchObject({ subject: 'Novidades para a ACME', text: 'Olá Ana,\n\nTemos novidades.' });
    const row = (await t.db.platform.query(
      `SELECT m.status, m.sent_by, c.lead_id, c.assigned_to FROM email_messages m JOIN email_conversations c ON c.id = m.conversation_id WHERE m.direction = 'out'`)).rows;
    expect(row).toEqual([{ status: 'sent', sent_by: seller.userId, lead_id: ana.id, assigned_to: seller.userId }]);
  });

  it('modelos já usados pela empresa', async () => {
    const { seller, carla } = await scenario();
    const card = (await propose(seller, 'propor_whatsapp', { lead_ids: [carla.id], modelo: 'oferta_maio' })).actions[0];
    await confirm(seller, card.id);
    t.ai.requests = [];
    t.ai.script = [toolUse([{ name: 'modelos_whatsapp', input: {} }]), answer('ok')];
    await call(t.app, seller, 'POST', '/api/leverai/chat', { mode: 'agente', messages: [{ role: 'user', content: 'quais modelos?' }] });
    const out = JSON.parse(toolResults(t.ai.requests[1])[0].content);
    expect(out.whatsapp_conectado).toBe(true);
    expect(out.modelos.map((x: any) => x.nome)).toEqual(['oferta_maio']);
  });
});
