import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';
import { canonicalWaPhone } from '../src/messaging/whatsapp-inbox.js';
import { businessMinutes, type DayHours } from '../src/modules/goals.js';

const APP_SECRET = 'meta-app-secret-' + 'y'.repeat(24);
const VERIFY = 'verifica-' + 'z'.repeat(20);

let t: TestCtx;
beforeAll(async () => { t = await createTestApp({ WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: VERIFY }); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.messaging.sent.length = 0; });

let pnSeq = 0;
/** Conecta o WhatsApp da empresa com um phone_number_id próprio. */
async function connect(s: Session) {
  const phoneNumberId = `10987654${String(++pnSeq).padStart(4, '0')}`;
  expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId, accessToken: 'EAAG-segredo-meta-999999' })).statusCode).toBe(200);
  return phoneNumberId;
}

let msgSeq = 0;
const inbound = (phoneNumberId: string, from: string, text: string, opts: { id?: string; name?: string; ts?: number } = {}) => ({
  object: 'whatsapp_business_account',
  entry: [{
    id: 'WABA',
    changes: [{
      field: 'messages',
      value: {
        messaging_product: 'whatsapp',
        metadata: { display_phone_number: '5511900000000', phone_number_id: phoneNumberId },
        contacts: [{ wa_id: from, profile: { name: opts.name ?? 'Cliente Teste' } }],
        messages: [{ from, id: opts.id ?? `wamid.IN${++msgSeq}`, timestamp: String(opts.ts ?? Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }],
      },
    }],
  }],
});
const statusEvent = (phoneNumberId: string, waId: string, status: string) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, statuses: [{ id: waId, status, timestamp: '1', recipient_id: '5511' }] } }] }],
});

function postHook(body: object, secret = APP_SECRET, sigOverride?: string) {
  const raw = JSON.stringify(body);
  const sig = sigOverride ?? `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  return t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: raw });
}
async function deliver(body: object) {
  const r = await postHook(body);
  expect(r.statusCode, r.body).toBe(200);
  await drainJobs(t.deps);
}
const conversations = async (s: Session, qs = '') => (await call(t.app, s, 'GET', `/api/whatsapp/conversations${qs}`)).json();

describe('Webhook do WhatsApp (Meta)', () => {
  it('cadastro da URL: responde o challenge só com o token certo', async () => {
    const ok = await t.app.inject({ method: 'GET', url: `/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=12345` });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('12345');
    const bad = await t.app.inject({ method: 'GET', url: '/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=12345' });
    expect(bad.statusCode).toBe(401);
  });

  it('assinatura errada ou ausente = 401 e nada entra na fila', async () => {
    const s = await signup(t.app);
    const pn = await connect(s);
    expect((await postHook(inbound(pn, '5511988887777', 'oi'), 'outro-segredo-qualquer-123456')).statusCode).toBe(401);
    expect((await postHook(inbound(pn, '5511988887777', 'oi'), APP_SECRET, 'sha256=00')).statusCode).toBe(401);
    const none = await t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(inbound(pn, '5511988887777', 'oi')) });
    expect(none.statusCode).toBe(401);
    expect((await t.db.platform.query(`SELECT count(*)::int AS n FROM jobs WHERE type = 'whatsapp.webhook'`)).rows[0].n).toBe(0);
  });

  it('sem os segredos no servidor o webhook fica desligado (503)', async () => {
    const off = await createTestApp();
    try {
      expect((await off.app.inject({ method: 'GET', url: '/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1' })).statusCode).toBe(503);
      expect((await off.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json' }, payload: '{}' })).statusCode).toBe(503);
    } finally {
      await off.app.close();
      await off.db.close();
    }
  });

  it('número desconhecido: cria lead no 1º funil, conversa com o vendedor da vez e a mensagem', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const pn = await connect(s);
    await deliver(inbound(pn, '5511988887777', 'Quero um orçamento', { name: 'João Cliente' }));
    const [conv] = await conversations(s);
    expect(conv).toMatchObject({ phone: '5511988887777', contact_name: 'João Cliente', lead_name: 'João Cliente', assigned_to: seller.userId, unread_count: 1, last_message_preview: 'Quero um orçamento', window_open: true });
    const lead = (await t.db.platform.query('SELECT channel, owner_id, phone FROM leads WHERE id = $1', [conv.lead_id])).rows[0];
    expect(lead).toMatchObject({ channel: 'whatsapp', owner_id: seller.userId });
    expect((await t.db.platform.query('SELECT leads_count FROM tenants WHERE id = $1', [s.tenantId])).rows[0].leads_count).toBe(1);
  });

  it('número de lead existente (mesmo sem o 9 que a Meta às vezes omite): liga ao lead e ao responsável dele', async () => {
    const s = await signup(t.app);
    const mgr = await addMember(t.app, s, 'manager');
    await addMember(t.app, s, 'seller');
    const pn = await connect(s);
    const lead = await createLead(t.app, s, { name: 'Ana Souza', phone: '(11) 98888-3333', ownerId: mgr.userId });
    await deliver(inbound(pn, '551188883333', 'Oi, tudo bem?'));
    const [conv] = await conversations(s);
    expect(conv).toMatchObject({ lead_id: lead.id, assigned_to: mgr.userId, phone: '5511988883333' });
    expect((await t.db.platform.query('SELECT count(*)::int AS n FROM leads WHERE tenant_id = $1', [s.tenantId])).rows[0].n).toBe(1);
  });

  it('aviso repetido pela Meta não duplica mensagem; 2ª mensagem do cliente soma não lidas', async () => {
    const s = await signup(t.app);
    const pn = await connect(s);
    const ev = inbound(pn, '5511988887777', 'oi', { id: 'wamid.REPETIDO' });
    await deliver(ev);
    await deliver(ev);
    // mesmo id em outro aviso (conteúdo diferente) também não duplica
    await deliver(inbound(pn, '5511988887777', 'oi de novo', { id: 'wamid.REPETIDO' }));
    await deliver(inbound(pn, '5511988887777', 'alguém aí?'));
    const [conv] = await conversations(s);
    expect(conv.unread_count).toBe(2);
    const detail = (await call(t.app, s, 'GET', `/api/whatsapp/conversations/${conv.id}`)).json();
    expect(detail.messages.map((m: any) => m.body)).toEqual(['oi', 'alguém aí?']);
  });

  it('cada empresa recebe só as mensagens do SEU número', async () => {
    const a = await signup(t.app);
    const b = await signup(t.app);
    const pnA = await connect(a);
    await connect(b);
    await deliver(inbound(pnA, '5511988887777', 'para A'));
    await deliver(inbound('999999999999', '5511988887777', 'número de ninguém'));
    expect(await conversations(a)).toHaveLength(1);
    expect(await conversations(b)).toHaveLength(0);
  });

  it('sem vaga de lead no plano: conversa entra sem lead e o contador não passa do limite', async () => {
    const s = await signup(t.app);
    const pn = await connect(s);
    await t.db.platform.query('UPDATE tenants SET leads_count = 1000 WHERE id = $1', [s.tenantId]);
    await deliver(inbound(pn, '5511988887777', 'oi'));
    const [conv] = await conversations(s);
    expect(conv.lead_id).toBeNull();
    expect((await t.db.platform.query('SELECT leads_count FROM tenants WHERE id = $1', [s.tenantId])).rows[0].leads_count).toBe(1000);
  });
});

describe('Atendimento pela tela', () => {
  async function setup() {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    const pn = await connect(s);
    await deliver(inbound(pn, '5511988887777', 'Quero saber o preço'));
    const [conv] = await conversations(s);
    return { s, seller, pn, conv };
  }

  it('vendedor responde dentro de 24 h: sai pela conta da empresa, fica "enviada" e depois "lida"', async () => {
    const { seller, pn, conv } = await setup();
    const r = await call(t.app, seller, 'POST', `/api/whatsapp/conversations/${conv.id}/messages`, { text: 'Olá! Já te mando.' });
    expect(r.statusCode, r.body).toBe(201);
    expect(t.messaging.sent.at(-1)).toMatchObject({ channel: 'whatsapp', to: '5511988887777', payload: { to: '5511988887777', text: 'Olá! Já te mando.' } });
    const waId = (await t.db.platform.query(`SELECT wa_message_id FROM wa_messages WHERE direction = 'out'`)).rows[0].wa_message_id;
    await deliver(statusEvent(pn, waId, 'read'));
    await deliver(statusEvent(pn, waId, 'delivered')); // atrasado: não volta
    const detail = (await call(t.app, seller, 'GET', `/api/whatsapp/conversations/${conv.id}`)).json();
    expect(detail.messages.at(-1)).toMatchObject({ direction: 'out', status: 'read', body: 'Olá! Já te mando.' });
    expect(detail.unread_count).toBe(0);
  });

  it('passadas 24 h, texto livre é recusado (422) e o modelo aprovado sai', async () => {
    const { s, conv } = await setup();
    await t.db.platform.query(`UPDATE wa_conversations SET last_inbound_at = now() - interval '25 hours'`);
    const r = await call(t.app, s, 'POST', `/api/whatsapp/conversations/${conv.id}/messages`, { text: 'oi' });
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toBe('window_closed');
    const tp = await call(t.app, s, 'POST', `/api/whatsapp/conversations/${conv.id}/template`, { template: 'retomar_contato', params: ['João'] });
    expect(tp.statusCode, tp.body).toBe(201);
    expect(t.messaging.sent.at(-1)!.payload).toEqual({ to: '5511988887777', template: 'retomar_contato', language: 'pt_BR', params: ['João'] });
  });

  it('falha do provedor fica registrada na mensagem (502) sem derrubar a conversa', async () => {
    const s = await signup(t.app);
    const pn = await connect(s);
    await deliver(inbound(pn, '5511900000000', 'oi'));
    const [conv] = await conversations(s);
    const r = await call(t.app, s, 'POST', `/api/whatsapp/conversations/${conv.id}/messages`, { text: 'oi' });
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ status: 'failed', error: expect.stringContaining('recusado') });
    const detail = (await call(t.app, s, 'GET', `/api/whatsapp/conversations/${conv.id}`)).json();
    expect(detail.messages.at(-1)).toMatchObject({ status: 'failed' });
  });

  it('vendedor só vê/responde as conversas dele; transferir é do gerente', async () => {
    const { s, seller, conv } = await setup();
    const other = await addMember(t.app, s, 'seller');
    expect(await conversations(other)).toHaveLength(0);
    expect((await call(t.app, other, 'GET', `/api/whatsapp/conversations/${conv.id}`)).statusCode).toBe(404);
    expect((await call(t.app, other, 'POST', `/api/whatsapp/conversations/${conv.id}/messages`, { text: 'oi' })).statusCode).toBe(404);
    expect((await call(t.app, seller, 'PATCH', `/api/whatsapp/conversations/${conv.id}`, { assignedTo: other.userId })).statusCode).toBe(403);
    const mgr = await addMember(t.app, s, 'manager');
    expect((await call(t.app, mgr, 'PATCH', `/api/whatsapp/conversations/${conv.id}`, { assignedTo: other.userId })).statusCode).toBe(200);
    expect(await conversations(other)).toHaveLength(1);
    expect(await conversations(seller)).toHaveLength(0);
    // vendedor encerra a própria conversa
    expect((await call(t.app, other, 'PATCH', `/api/whatsapp/conversations/${conv.id}`, { status: 'closed' })).statusCode).toBe(200);
    expect(await conversations(other)).toHaveLength(0);
    expect(await conversations(other, '?status=closed')).toHaveLength(1);
  });

  it('outra empresa não enxerga a conversa', async () => {
    const { conv } = await setup();
    const intruder = await signup(t.app);
    expect((await call(t.app, intruder, 'GET', `/api/whatsapp/conversations/${conv.id}`)).statusCode).toBe(404);
    expect((await call(t.app, intruder, 'PATCH', `/api/whatsapp/conversations/${conv.id}`, { status: 'closed' })).statusCode).toBe(404);
  });

  it('resposta pelo WhatsApp conta como contato do lead (inatividade) quando "WhatsApp" está marcado', async () => {
    const { s, seller, conv } = await setup();
    await t.db.platform.query(`UPDATE leads SET created_at = now() - interval '40 days' WHERE id = $1`, [conv.lead_id]);
    await call(t.app, s, 'PUT', '/api/settings/inactivity', { attentionDays: 3, riskDays: 7, criticalDays: 15, countCall: true, countEmail: true, countMeeting: true, countTask: false, countWhatsapp: true });
    expect((await call(t.app, s, 'GET', `/api/leads/${conv.lead_id}`)).json().inactivity).toBe('critical');
    await call(t.app, seller, 'POST', `/api/whatsapp/conversations/${conv.id}/messages`, { text: 'Bom dia!' });
    expect((await call(t.app, s, 'GET', `/api/leads/${conv.lead_id}`)).json().inactivity).toBe('ok');
  });
});

describe('Metas de WhatsApp', () => {
  const hours: DayHours[] = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ weekday: d, open: d >= 1 && d <= 5, opens: '08:00', closes: '18:00' }));
  // 2026-12-04 é sexta; 2026-12-07 é segunda (horário de Brasília = UTC-3)
  it('tempo de resposta conta só o horário de trabalho', () => {
    expect(businessMinutes(new Date('2026-12-05T13:00:00Z'), new Date('2026-12-05T20:00:00Z'), hours)).toBe(0); // sábado
    expect(businessMinutes(new Date('2026-12-04T13:00:00Z'), new Date('2026-12-04T13:30:00Z'), hours)).toBe(30); // sex 10:00 → 10:30
    expect(businessMinutes(new Date('2026-12-04T20:00:00Z'), new Date('2026-12-07T11:15:00Z'), hours)).toBe(75); // sex 17:00 → seg 08:15 = 60 (sex) + 15 (seg)
  });

  it('respondidas e tempo médio aparecem no realizado do vendedor', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const pn = await connect(s);
    await deliver(inbound(pn, '5511988887777', 'oi'));
    const [conv] = await conversations(s);
    await call(t.app, seller, 'POST', `/api/whatsapp/conversations/${conv.id}/messages`, { text: 'Olá!' });
    const month = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 7);
    const items = [{ metric: 'wa_replied', target: 10 }, { metric: 'wa_response_minutes', target: 15 }, { metric: 'calls_done', target: 50 }];
    expect((await call(t.app, s, 'PUT', '/api/goals/defaults', { month, items })).statusCode).toBe(200);
    const mine = (await call(t.app, seller, 'GET', '/api/goals/me')).json();
    const byKey = Object.fromEntries(mine.goals.map((g: any) => [g.metric, g]));
    expect(byKey.wa_replied).toMatchObject({ actual: 1, pending: null });
    // respondeu logo em seguida: 0 minuto de horário de trabalho
    expect(byKey.wa_response_minutes).toMatchObject({ actual: 0, pending: null, status: 'done' });
  });

  it('o realizado de WhatsApp de outra pessoa não conta para quem não respondeu', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const pn = await connect(s);
    await deliver(inbound(pn, '5511988887777', 'oi'));
    const [conv] = await conversations(s);
    await call(t.app, s, 'POST', `/api/whatsapp/conversations/${conv.id}/messages`, { text: 'Olá!' }); // o dono respondeu
    const month = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 7);
    await call(t.app, s, 'PUT', '/api/goals/defaults', { month, items: [{ metric: 'wa_replied', target: 10 }, { metric: 'wa_response_minutes', target: 15 }, { metric: 'calls_done', target: 50 }] });
    const byKey = Object.fromEntries((await call(t.app, seller, 'GET', '/api/goals/me')).json().goals.map((g: any) => [g.metric, g]));
    expect([byKey.wa_replied.actual, byKey.wa_response_minutes.actual]).toEqual([0, null]);
  });
});

describe('Telefone vindo da Meta', () => {
  it('põe o 9 que falta no celular brasileiro; fixo e estrangeiro ficam como vieram', () => {
    expect(canonicalWaPhone('551188883333')).toBe('5511988883333');
    expect(canonicalWaPhone('5511988883333')).toBe('5511988883333');
    expect(canonicalWaPhone('551133334444')).toBe('551133334444');
    expect(canonicalWaPhone('14155550123')).toBe('14155550123');
  });
});
