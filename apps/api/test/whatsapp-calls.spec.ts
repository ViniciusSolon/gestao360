import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, outsidePublicRequest, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';
import { parseCallPermission } from '../src/messaging/providers.js';

const APP_SECRET = 'meta-app-secret-' + 'c'.repeat(24);
const VERIFY = 'verifica-' + 'v'.repeat(20);
const OFFER = 'v=0\r\no=- 1 2 IN IP4 157.240.0.1\r\ns=-\r\nm=audio 3480 UDP/TLS/RTP/SAVPF 111\r\n';
const ANSWER = 'v=0\r\no=- 9 2 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp({ WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: VERIFY }); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  t.messaging.sent.length = 0;
  t.messaging.callActions.length = 0;
  t.messaging.calling.clear();
  t.messaging.callPermissions.clear();
  t.messaging.callsStarted.length = 0;
});

let pnSeq = 0;
async function connect(s: Session) {
  const phoneNumberId = `20987654${String(++pnSeq).padStart(4, '0')}`;
  expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId, accessToken: 'EAAG-segredo-meta-999999' })).statusCode).toBe(200);
  return phoneNumberId;
}

let callSeq = 0;
const now = () => Math.floor(Date.now() / 1000);
const callEvent = (phoneNumberId: string, from: string, ev: Record<string, unknown>, name = 'Cliente Ligação') => ({
  object: 'whatsapp_business_account',
  entry: [{
    id: 'WABA',
    changes: [{
      field: 'calls',
      value: {
        messaging_product: 'whatsapp',
        metadata: { display_phone_number: '5511900000000', phone_number_id: phoneNumberId },
        contacts: [{ wa_id: from, profile: { name } }],
        calls: [{ from, to: '5511900000000', timestamp: String(now()), direction: 'USER_INITIATED', ...ev }],
      },
    }],
  }],
});
const connectEv = (pn: string, from: string, id = `wacid.C${++callSeq}`) =>
  callEvent(pn, from, { id, event: 'connect', session: { sdp_type: 'offer', sdp: OFFER } });
const terminateEv = (pn: string, from: string, id: string, extra: Record<string, unknown> = {}) =>
  callEvent(pn, from, { id, event: 'terminate', status: 'COMPLETED', ...extra });

async function deliver(body: object) {
  const raw = JSON.stringify(body);
  const sig = `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;
  const r = await t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: raw });
  expect(r.statusCode, r.body).toBe(200);
  await outsidePublicRequest(() => drainJobs(t.deps));
}
const ringing = async (s: Session) => (await call(t.app, s, 'GET', '/api/whatsapp/calls/ringing')).json();
const callRow = async (waCallId: string) => (await t.db.platform.query('SELECT * FROM wa_calls WHERE wa_call_id = $1', [waCallId])).rows[0];

describe('Ligações recebidas pelo WhatsApp', () => {
  it('cliente liga: ligação toca com a oferta de conexão, ligada à conversa e ao lead (cria se não existe)', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const pn = await connect(s);
    await deliver(connectEv(pn, '5511977776666', 'wacid.NOVO'));
    const [r] = await ringing(s);
    expect(r).toMatchObject({ phone: '5511977776666', contact_name: 'Cliente Ligação', sdp_offer: OFFER });
    const conv = (await t.db.platform.query('SELECT * FROM wa_conversations WHERE id = $1', [r.conversation_id])).rows[0];
    expect(conv).toMatchObject({ assigned_to: seller.userId, last_message_preview: '📞 Ligação recebida' });
    expect((await t.db.platform.query('SELECT channel FROM leads WHERE id = $1', [conv.lead_id])).rows[0].channel).toBe('whatsapp');
  });

  it('número de lead existente: a ligação cai na conversa do lead e toca para o responsável dele', async () => {
    const s = await signup(t.app);
    const mgr = await addMember(t.app, s, 'manager');
    const seller = await addMember(t.app, s, 'seller');
    const pn = await connect(s);
    const lead = await createLead(t.app, s, { name: 'Bruna Lima', phone: '(11) 97777-5555', ownerId: seller.userId });
    await deliver(connectEv(pn, '551177775555'));
    const [r] = await ringing(seller);
    expect(r.contact_name).toBe('Bruna Lima');
    const conv = (await t.db.platform.query('SELECT lead_id FROM wa_conversations WHERE id = $1', [r.conversation_id])).rows[0];
    expect(conv.lead_id).toBe(lead.id);
    expect(await ringing(mgr)).toHaveLength(1); // gerente vê todas
    expect((await t.db.platform.query('SELECT count(*)::int AS n FROM leads WHERE tenant_id = $1', [s.tenantId])).rows[0].n).toBe(1);
  });

  it('vendedor não vê (nem atende) ligação de conversa de outro vendedor', async () => {
    const s = await signup(t.app);
    const sellerA = await addMember(t.app, s, 'seller');
    const sellerB = await addMember(t.app, s, 'seller');
    const pn = await connect(s);
    await createLead(t.app, s, { name: 'Do A', phone: '11966665555', ownerId: sellerA.userId });
    await deliver(connectEv(pn, '5511966665555'));
    const [r] = await ringing(sellerA);
    expect(r).toBeTruthy();
    expect(await ringing(sellerB)).toHaveLength(0);
    expect((await call(t.app, sellerB, 'GET', `/api/whatsapp/calls/${r.id}`)).statusCode).toBe(404);
    const res = await call(t.app, sellerB, 'POST', `/api/whatsapp/calls/${r.id}/answer`, { sdp: ANSWER });
    expect(res.statusCode).toBe(404);
    expect((await t.db.platform.query('SELECT status, answered_by FROM wa_calls WHERE id = $1', [r.id])).rows[0]).toEqual({ status: 'ringing', answered_by: null });
  });

  it('cada empresa só vê as ligações do SEU número', async () => {
    const a = await signup(t.app);
    const b = await signup(t.app);
    const pnA = await connect(a);
    await connect(b);
    await deliver(connectEv(pnA, '5511955554444'));
    await deliver(connectEv('999999999999', '5511955554444'));
    expect(await ringing(a)).toHaveLength(1);
    expect(await ringing(b)).toHaveLength(0);
    expect((await t.db.platform.query('SELECT count(*)::int AS n FROM wa_calls')).rows[0].n).toBe(1);
  });

  it('atender: pre_accept com a resposta do navegador, depois accept; fica ativa e some da lista que toca', async () => {
    const s = await signup(t.app);
    const pn = await connect(s);
    await deliver(connectEv(pn, '5511944443333', 'wacid.ATENDE'));
    const [r] = await ringing(s);
    expect((await call(t.app, s, 'POST', `/api/whatsapp/calls/${r.id}/answer`, { sdp: ANSWER })).statusCode).toBe(200);
    expect(await ringing(s)).toHaveLength(0);
    expect((await callRow('wacid.ATENDE')).status).toBe('answering');
    expect((await call(t.app, s, 'POST', `/api/whatsapp/calls/${r.id}/connect`, { sdp: ANSWER })).statusCode).toBe(200);
    const row = await callRow('wacid.ATENDE');
    expect(row).toMatchObject({ status: 'active', answered_by: s.userId, sdp_offer: null });
    expect(row.started_at).toBeTruthy();
    expect(t.messaging.callActions.map((x) => [x.action, x.callId, x.phoneNumberId, x.sdp])).toEqual([
      ['pre_accept', 'wacid.ATENDE', pn, ANSWER],
      ['accept', 'wacid.ATENDE', pn, ANSWER],
    ]);
  });

  it('duas pessoas atendem ao mesmo tempo: só uma fica com a ligação, a outra recebe 409', async () => {
    const s = await signup(t.app);
    const mgr = await addMember(t.app, s, 'manager');
    const pn = await connect(s);
    await deliver(connectEv(pn, '5511933332222', 'wacid.DISPUTA'));
    const [r] = await ringing(s);
    const [x, y] = await Promise.all([
      call(t.app, s, 'POST', `/api/whatsapp/calls/${r.id}/answer`, { sdp: ANSWER }),
      call(t.app, mgr, 'POST', `/api/whatsapp/calls/${r.id}/answer`, { sdp: ANSWER }),
    ]);
    expect([x.statusCode, y.statusCode].sort()).toEqual([200, 409]);
    const loser = x.statusCode === 409 ? x : y;
    expect(loser.json().error).toBe('call_taken');
    expect(t.messaging.callActions.filter((c) => c.action === 'pre_accept')).toHaveLength(1);
    // quem perdeu não consegue confirmar nem desligar a ligação do outro
    const loserSession = x.statusCode === 409 ? s : mgr;
    expect((await call(t.app, loserSession, 'POST', `/api/whatsapp/calls/${r.id}/connect`, { sdp: ANSWER })).statusCode).toBe(409);
    expect((await call(t.app, loserSession, 'POST', `/api/whatsapp/calls/${r.id}/hangup`)).statusCode).toBe(409);
  });

  it('Meta recusa a conexão: ligação vira falha com o motivo e a resposta é 502', async () => {
    const s = await signup(t.app);
    const pn = await connect(s);
    await deliver(connectEv(pn, '5511922221111', 'wacid.FALHA'));
    const [r] = await ringing(s);
    const res = await call(t.app, s, 'POST', `/api/whatsapp/calls/${r.id}/answer`, { sdp: ANSWER + 'a=falha\r\n' });
    expect(res.statusCode).toBe(502);
    expect(await callRow('wacid.FALHA')).toMatchObject({ status: 'failed', sdp_offer: null });
    expect((await callRow('wacid.FALHA')).error).toContain('simulado');
  });

  it('SDP inválido é recusado antes de falar com a Meta', async () => {
    const s = await signup(t.app);
    const pn = await connect(s);
    await deliver(connectEv(pn, '5511911110000', 'wacid.SDP'));
    const [r] = await ringing(s);
    expect((await call(t.app, s, 'POST', `/api/whatsapp/calls/${r.id}/answer`, { sdp: 'qualquer coisa' })).statusCode).toBe(400);
    expect((await callRow('wacid.SDP')).status).toBe('ringing');
    expect(t.messaging.callActions).toHaveLength(0);
  });

  it('recusar: avisa a Meta (reject) e a ligação não pode mais ser atendida', async () => {
    const s = await signup(t.app);
    const pn = await connect(s);
    await deliver(connectEv(pn, '5511900001111', 'wacid.RECUSA'));
    const [r] = await ringing(s);
    expect((await call(t.app, s, 'POST', `/api/whatsapp/calls/${r.id}/reject`)).statusCode).toBe(200);
    expect(t.messaging.callActions.map((x) => x.action)).toEqual(['reject']);
    const again = await call(t.app, s, 'POST', `/api/whatsapp/calls/${r.id}/answer`, { sdp: ANSWER });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe('call_over');
    await deliver(terminateEv(pn, '5511900001111', 'wacid.RECUSA'));
    expect((await callRow('wacid.RECUSA')).status).toBe('rejected');
  });

  it('ninguém atende: o aviso de fim marca como perdida e soma nas não lidas', async () => {
    const s = await signup(t.app);
    const pn = await connect(s);
    await deliver(connectEv(pn, '5511900002222', 'wacid.PERDIDA'));
    await deliver(terminateEv(pn, '5511900002222', 'wacid.PERDIDA'));
    expect(await callRow('wacid.PERDIDA')).toMatchObject({ status: 'missed', sdp_offer: null, duration_seconds: null });
    const conv = (await t.db.platform.query('SELECT last_message_preview, unread_count FROM wa_conversations WHERE tenant_id = $1', [s.tenantId])).rows[0];
    expect(conv).toEqual({ last_message_preview: '📞 Ligação perdida', unread_count: 1 });
    expect(await ringing(s)).toHaveLength(0);
  });

  it('ligação atendida e encerrada pelo cliente: grava duração; vendedor desliga: Meta recebe terminate', async () => {
    const s = await signup(t.app);
    const pn = await connect(s);
    // 1) cliente desliga
    await deliver(connectEv(pn, '5511900003333', 'wacid.DURA'));
    let [r] = await ringing(s);
    await call(t.app, s, 'POST', `/api/whatsapp/calls/${r.id}/answer`, { sdp: ANSWER });
    await call(t.app, s, 'POST', `/api/whatsapp/calls/${r.id}/connect`, { sdp: ANSWER });
    await deliver(terminateEv(pn, '5511900003333', 'wacid.DURA', { start_time: String(now() - 95), end_time: String(now()), duration: 95 }));
    expect(await callRow('wacid.DURA')).toMatchObject({ status: 'ended', duration_seconds: 95 });
    // o navegador de quem atendeu enxerga que acabou
    expect((await call(t.app, s, 'GET', `/api/whatsapp/calls/${r.id}`)).json()).toMatchObject({ status: 'ended', duration_seconds: 95 });

    // 2) vendedor desliga; a duração chega depois no aviso de fim
    await deliver(connectEv(pn, '5511900003333', 'wacid.DESLIGA'));
    [r] = await ringing(s);
    await call(t.app, s, 'POST', `/api/whatsapp/calls/${r.id}/answer`, { sdp: ANSWER });
    await call(t.app, s, 'POST', `/api/whatsapp/calls/${r.id}/connect`, { sdp: ANSWER });
    expect((await call(t.app, s, 'POST', `/api/whatsapp/calls/${r.id}/hangup`)).statusCode).toBe(200);
    expect(t.messaging.callActions.at(-1)).toMatchObject({ action: 'terminate', callId: 'wacid.DESLIGA' });
    expect((await callRow('wacid.DESLIGA')).status).toBe('ended');
    await deliver(terminateEv(pn, '5511900003333', 'wacid.DESLIGA', { duration: 40 }));
    expect(await callRow('wacid.DESLIGA')).toMatchObject({ status: 'ended', duration_seconds: 40 });

    const detail = (await call(t.app, s, 'GET', `/api/whatsapp/conversations/${r.conversation_id}`)).json();
    expect(detail.calls.map((k: any) => [k.status, k.duration_seconds])).toEqual([['ended', 95], ['ended', 40]]);
  });

  it('avisos repetidos ou fora de ordem não duplicam nem reabrem a ligação', async () => {
    const s = await signup(t.app);
    const pn = await connect(s);
    const ev = connectEv(pn, '5511900004444', 'wacid.REPETE');
    await deliver(ev);
    await deliver(ev);
    expect((await t.db.platform.query('SELECT count(*)::int AS n FROM wa_calls')).rows[0].n).toBe(1);
    // fim antes do início: registra perdida e o início atrasado não a faz tocar
    await deliver(terminateEv(pn, '5511900004444', 'wacid.ATRASADA'));
    await deliver(connectEv(pn, '5511900004444', 'wacid.ATRASADA'));
    expect((await callRow('wacid.ATRASADA')).status).toBe('missed');
    expect((await ringing(s)).map((k: any) => k.id)).toHaveLength(1);
  });

  it('ligação que tocou há mais de 60 s não aparece nem pode ser atendida', async () => {
    const s = await signup(t.app);
    const pn = await connect(s);
    await deliver(connectEv(pn, '5511900005555', 'wacid.VELHA'));
    const [r] = await ringing(s);
    await t.db.platform.query(`UPDATE wa_calls SET created_at = now() - interval '2 minutes' WHERE wa_call_id = 'wacid.VELHA'`);
    expect(await ringing(s)).toHaveLength(0);
    expect((await call(t.app, s, 'POST', `/api/whatsapp/calls/${r.id}/answer`, { sdp: ANSWER })).statusCode).toBe(409);
  });

  it('ligar/desligar ligações no número: só gerente ou acima; vendedor recebe 403', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const pn = await connect(s);
    expect((await call(t.app, s, 'GET', '/api/whatsapp/calling')).json()).toEqual({ enabled: false, callback: false, displayNumber: '5511900000000' });
    expect((await call(t.app, s, 'PUT', '/api/whatsapp/calling', { enabled: true })).statusCode).toBe(200);
    expect(t.messaging.calling.get(pn)).toBe(true);
    expect((await call(t.app, s, 'GET', '/api/whatsapp/calling')).json()).toEqual({ enabled: true, callback: true, displayNumber: '5511900000000' });
    expect((await call(t.app, seller, 'PUT', '/api/whatsapp/calling', { enabled: false })).statusCode).toBe(403);
    expect(t.messaging.calling.get(pn)).toBe(true);
  });

  it('ligações em outro número da empresa (escolhido) e aviso claro quando a Meta recusa o token do principal', async () => {
    const s = await signup(t.app);
    // principal conectado à mão com token que a Meta recusa (ex.: token temporário vencido)
    const pnOld = `20987654${String(++pnSeq).padStart(4, '0')}`;
    expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId: pnOld, accessToken: 'EAAG-token-invalido-vencido' })).statusCode).toBe(200);
    const bad = await call(t.app, s, 'GET', '/api/whatsapp/calling');
    expect(bad.statusCode).toBe(502);
    expect(bad.json().error).toBe('token_rejected');
    expect(bad.json().message).toContain('Conectar com a Meta');
    const principal = (await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json().find((n: any) => n.is_default);
    expect(principal.check_error).toContain('a Meta recusou o acesso deste número');

    // segundo número (token bom): ligações nele, sem mexer no principal
    const pnNew = `20987654${String(++pnSeq).padStart(4, '0')}`;
    const n2 = (await call(t.app, s, 'POST', '/api/whatsapp/numbers', { label: 'Vendas', phoneNumberId: pnNew, accessToken: 'EAAG-segredo-meta-999999' })).json();
    expect((await call(t.app, s, 'GET', `/api/whatsapp/calling?numberId=${n2.id}`)).json()).toMatchObject({ enabled: false });
    expect((await call(t.app, s, 'PUT', '/api/whatsapp/calling', { enabled: true, numberId: n2.id })).statusCode).toBe(200);
    expect(t.messaging.calling.get(pnNew)).toBe(true);
    expect(t.messaging.calling.get(pnOld)).toBeUndefined();
    const gone = await call(t.app, s, 'GET', '/api/whatsapp/calling?numberId=00000000-0000-4000-8000-000000000000');
    expect(gone.json().error).toBe('number_disconnected');
  });

  it('sem WhatsApp conectado: configurar ligações responde que falta conectar', async () => {
    const s = await signup(t.app);
    const r = await call(t.app, s, 'PUT', '/api/whatsapp/calling', { enabled: true });
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toBe('channel_not_configured');
  });
});

const textIn = (pn: string, from: string, text: string) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: pn }, contacts: [{ wa_id: from, profile: { name: 'Cliente Saída' } }],
    messages: [{ from, id: `wamid.OUT${++callSeq}`, timestamp: String(now()), type: 'text', text: { body: text } }] } }] }],
});
const outConnect = (pn: string, to: string, id: string) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA', changes: [{ field: 'calls', value: {
    metadata: { phone_number_id: pn }, contacts: [{ wa_id: to, profile: { name: 'Cliente Saída' } }],
    calls: [{ id, from: '5511900000000', to, event: 'connect', direction: 'BUSINESS_INITIATED', timestamp: String(now()), session: { sdp_type: 'answer', sdp: ANSWER } }] } }] }],
});
const callStatus = (pn: string, id: string, status: string) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA', changes: [{ field: 'calls', value: { metadata: { phone_number_id: pn }, statuses: [{ id, type: 'call', status, timestamp: String(now()), recipient_id: '5511' }] } }] }],
});
const outTerminate = (pn: string, to: string, id: string, extra: Record<string, unknown> = {}) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA', changes: [{ field: 'calls', value: {
    metadata: { phone_number_id: pn },
    calls: [{ id, from: '5511900000000', to, event: 'terminate', direction: 'BUSINESS_INITIATED', status: 'COMPLETED', timestamp: String(now()), ...extra }] } }] }],
});

/** Empresa com WhatsApp e uma conversa com o cliente (que mandou mensagem há pouco). */
async function withConversation(phone = '5511988880001') {
  const s = await signup(t.app);
  const pn = await connect(s);
  await deliver(textIn(pn, phone, 'Olá'));
  const conv = (await t.db.platform.query('SELECT id FROM wa_conversations WHERE tenant_id = $1', [s.tenantId])).rows[0];
  return { s, pn, convId: conv.id as string, phone };
}

describe('Ligações feitas pela empresa', () => {
  it('sem permissão do cliente a Meta recusa: 422 com orientação e nada é gravado', async () => {
    const { s, convId } = await withConversation();
    const r = await call(t.app, s, 'POST', `/api/whatsapp/conversations/${convId}/call`, { sdp: OFFER });
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toBe('no_call_permission');
    expect((await t.db.platform.query('SELECT count(*)::int AS n FROM wa_calls')).rows[0].n).toBe(0);
  });

  it('com permissão: liga com a oferta do navegador, recebe a resposta da Meta, cliente atende, duração no fim', async () => {
    const { s, pn, convId, phone } = await withConversation();
    t.messaging.callPermissions.set(phone, 'temporary');
    expect((await call(t.app, s, 'GET', `/api/whatsapp/conversations/${convId}/call-permission`)).json()).toMatchObject({ status: 'temporary', canCall: true });
    const r = await call(t.app, s, 'POST', `/api/whatsapp/conversations/${convId}/call`, { sdp: OFFER });
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json().id;
    const started = t.messaging.callsStarted[0];
    expect(started).toMatchObject({ to: phone, sdp: OFFER });
    let k = (await call(t.app, s, 'GET', `/api/whatsapp/calls/${id}`)).json();
    expect(k).toMatchObject({ direction: 'out', status: 'calling', answered_by: s.userId, sdp_answer: null });

    await deliver(outConnect(pn, phone, started.id));
    expect((await call(t.app, s, 'GET', `/api/whatsapp/calls/${id}`)).json().sdp_answer).toBe(ANSWER);
    await deliver(callStatus(pn, started.id, 'RINGING'));
    expect((await call(t.app, s, 'GET', `/api/whatsapp/calls/${id}`)).json().status).toBe('calling');
    await deliver(callStatus(pn, started.id, 'ACCEPTED'));
    k = (await call(t.app, s, 'GET', `/api/whatsapp/calls/${id}`)).json();
    expect(k.status).toBe('active');
    expect(k.started_at).toBeTruthy();
    await deliver(outTerminate(pn, phone, started.id, { duration: 61 }));
    expect((await call(t.app, s, 'GET', `/api/whatsapp/calls/${id}`)).json()).toMatchObject({ status: 'ended', duration_seconds: 61, sdp_answer: null });
    // ligação feita não aparece como "tocando" para ninguém
    expect(await ringing(s)).toHaveLength(0);
  });

  it('cliente recusa ou não atende: recusada / não atendida, sem somar não lidas', async () => {
    const { s, pn, convId, phone } = await withConversation();
    t.messaging.callPermissions.set(phone, 'permanent');
    await call(t.app, s, 'POST', `/api/whatsapp/conversations/${convId}/read`);
    const a = (await call(t.app, s, 'POST', `/api/whatsapp/conversations/${convId}/call`, { sdp: OFFER })).json().id;
    await deliver(callStatus(pn, t.messaging.callsStarted[0].id, 'REJECTED'));
    await deliver(outTerminate(pn, phone, t.messaging.callsStarted[0].id));
    expect((await call(t.app, s, 'GET', `/api/whatsapp/calls/${a}`)).json().status).toBe('rejected');

    const b = (await call(t.app, s, 'POST', `/api/whatsapp/conversations/${convId}/call`, { sdp: OFFER })).json().id;
    await deliver(outTerminate(pn, phone, t.messaging.callsStarted[1].id));
    expect((await call(t.app, s, 'GET', `/api/whatsapp/calls/${b}`)).json().status).toBe('missed');
    const conv = (await t.db.platform.query('SELECT unread_count FROM wa_conversations WHERE id = $1', [convId])).rows[0];
    expect(conv.unread_count).toBe(0);
  });

  it('aviso da Meta chega antes de a API gravar: uma linha só, com quem ligou', async () => {
    const { s, pn, convId, phone } = await withConversation();
    t.messaging.callPermissions.set(phone, 'permanent');
    // simula a corrida: a Meta responde o "connect" antes da gravação da API
    const realStart = t.messaging.startWhatsAppCall.bind(t.messaging);
    t.messaging.startWhatsAppCall = async (c, m) => {
      const r = await realStart(c, m);
      await deliver(outConnect(pn, phone, r.id));
      return r;
    };
    try {
      const r = await call(t.app, s, 'POST', `/api/whatsapp/conversations/${convId}/call`, { sdp: OFFER });
      expect(r.statusCode, r.body).toBe(201);
      const rows = (await t.db.platform.query('SELECT id, answered_by, sdp_answer, status FROM wa_calls')).rows;
      expect(rows).toEqual([{ id: r.json().id, answered_by: s.userId, sdp_answer: ANSWER, status: 'calling' }]);
    } finally {
      t.messaging.startWhatsAppCall = realStart;
    }
  });

  it('quem ligou pode desligar enquanto chama; outra pessoa não', async () => {
    const { s, convId, phone } = await withConversation();
    const mgr = await addMember(t.app, s, 'manager');
    t.messaging.callPermissions.set(phone, 'permanent');
    const id = (await call(t.app, s, 'POST', `/api/whatsapp/conversations/${convId}/call`, { sdp: OFFER })).json().id;
    expect((await call(t.app, mgr, 'POST', `/api/whatsapp/calls/${id}/hangup`)).statusCode).toBe(409);
    expect((await call(t.app, s, 'POST', `/api/whatsapp/calls/${id}/hangup`)).statusCode).toBe(200);
    expect(t.messaging.callActions.at(-1)).toMatchObject({ action: 'terminate', callId: t.messaging.callsStarted[0].id });
    expect((await call(t.app, s, 'GET', `/api/whatsapp/calls/${id}`)).json().status).toBe('ended');
  });

  it('vendedor não liga para cliente de conversa de outro vendedor', async () => {
    const s = await signup(t.app);
    const sellerA = await addMember(t.app, s, 'seller');
    const sellerB = await addMember(t.app, s, 'seller');
    const pn = await connect(s);
    await createLead(t.app, s, { name: 'Cliente do A', phone: '11977770002', ownerId: sellerA.userId });
    await deliver(textIn(pn, '5511977770002', 'oi'));
    const convId = (await t.db.platform.query('SELECT id FROM wa_conversations WHERE tenant_id = $1', [s.tenantId])).rows[0].id;
    t.messaging.callPermissions.set('5511977770002', 'permanent');
    expect((await call(t.app, sellerB, 'POST', `/api/whatsapp/conversations/${convId}/call`, { sdp: OFFER })).statusCode).toBe(404);
    expect((await call(t.app, sellerB, 'GET', `/api/whatsapp/conversations/${convId}/call-permission`)).statusCode).toBe(404);
    expect(t.messaging.callsStarted).toHaveLength(0);
    expect((await call(t.app, sellerA, 'POST', `/api/whatsapp/conversations/${convId}/call`, { sdp: OFFER })).statusCode).toBe(201);
  });

  it('pedido de permissão: vai como mensagem interativa e a resposta do cliente aparece na conversa', async () => {
    const { s, pn, convId, phone } = await withConversation();
    const r = await call(t.app, s, 'POST', `/api/whatsapp/conversations/${convId}/call-permission-request`, {});
    expect(r.statusCode, r.body).toBe(201);
    expect(t.messaging.sent.at(-1)?.payload).toMatchObject({ kind: 'call_permission', to: phone });
    // cliente responde "permitir sempre"
    await deliver({
      object: 'whatsapp_business_account',
      entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { metadata: { phone_number_id: pn }, contacts: [{ wa_id: phone, profile: { name: 'Cliente Saída' } }],
        messages: [{ from: phone, id: 'wamid.PERM1', timestamp: String(now()), type: 'interactive',
          interactive: { type: 'call_permission_reply', call_permission_reply: { response: 'accept', is_permanent: true, response_source: 'user_action' } } }] } }] }],
    });
    const detail = (await call(t.app, s, 'GET', `/api/whatsapp/conversations/${convId}`)).json();
    expect(detail.messages.slice(-2).map((m: any) => [m.direction, m.type, m.body])).toEqual([
      ['out', 'call_permission', 'Podemos te ligar pelo WhatsApp para continuar o seu atendimento?'],
      ['in', 'call_permission', 'Autorizou ligações da empresa (sempre)'],
    ]);
  });

  it('pedido de permissão e botão de ligar só com a conversa aberta (24 h)', async () => {
    const { s, convId } = await withConversation();
    await t.db.platform.query(`UPDATE wa_conversations SET last_inbound_at = now() - interval '25 hours' WHERE id = $1`, [convId]);
    for (const path of ['call-permission-request', 'call-button']) {
      const r = await call(t.app, s, 'POST', `/api/whatsapp/conversations/${convId}/${path}`, {});
      expect(r.statusCode).toBe(422);
      expect(r.json().error).toBe('window_closed');
    }
  });

  it('botão "Ligar no WhatsApp" vai com o texto e fica no histórico', async () => {
    const { s, convId, phone } = await withConversation();
    const r = await call(t.app, s, 'POST', `/api/whatsapp/conversations/${convId}/call-button`, { text: 'Me liga quando puder' });
    expect(r.statusCode, r.body).toBe(201);
    expect(t.messaging.sent.at(-1)?.payload).toMatchObject({ kind: 'call_button', to: phone, text: 'Me liga quando puder', buttonText: 'Ligar no WhatsApp' });
    const detail = (await call(t.app, s, 'GET', `/api/whatsapp/conversations/${convId}`)).json();
    expect(detail.messages.at(-1)).toMatchObject({ direction: 'out', type: 'call_button', body: 'Me liga quando puder', status: 'sent' });
  });
});

describe('Permissão de ligação (resposta da Meta)', () => {
  it('lê o formato da Meta: temporária com pedidos esgotados e limite de ligações', () => {
    const p = parseCallPermission({
      messaging_product: 'whatsapp',
      permission: { status: 'temporary', expiration_time: 1745343479 },
      actions: [
        { action_name: 'send_call_permission_request', can_perform_action: false,
          limits: [{ time_period: 'PT24H', max_allowed: 1, current_usage: 1, limit_expiration_time: 1745400000 }, { time_period: 'P7D', max_allowed: 2, current_usage: 1 }] },
        { action_name: 'start_call', can_perform_action: false, limits: [{ time_period: 'PT24H', max_allowed: 5, current_usage: 5, limit_expiration_time: 1745622600 }] },
      ],
    });
    expect(p).toEqual({
      status: 'temporary', expiresAt: new Date(1745343479000).toISOString(),
      canRequest: false, canCall: false, nextRequestAt: new Date(1745400000000).toISOString(),
    });
  });

  it('sem permissão nunca pode ligar, mesmo que a ação venha liberada', () => {
    expect(parseCallPermission({ permission: { status: 'no_permission' }, actions: [{ action_name: 'start_call', can_perform_action: true }] }))
      .toMatchObject({ status: 'no_permission', canCall: false, canRequest: true });
    expect(parseCallPermission({})).toMatchObject({ status: 'no_permission', canCall: false });
  });
});
