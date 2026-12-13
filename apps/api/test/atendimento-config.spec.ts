import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';
import { senderFor } from '../src/lib/attendance.js';
import type { ReceivedEmail } from '../src/messaging/providers.js';

const APP_SECRET = 'meta-app-secret-' + 'd'.repeat(24);
const DOMAIN = 'in.teste.lever360.com.br';
const EM_SECRET = `whsec_${randomBytes(24).toString('base64')}`;

let t: TestCtx;
beforeAll(async () => {
  t = await createTestApp({
    WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: 'verifica-' + 'v'.repeat(20),
    EMAIL_INBOUND_DOMAIN: DOMAIN, EMAIL_INBOUND_API_KEY: 're_inbound_teste_123', EMAIL_WEBHOOK_SECRET: EM_SECRET,
  });
});
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.messaging.sent.length = 0; t.messaging.receivedEmails.clear(); });

// --- WhatsApp ---------------------------------------------------------------
let pnSeq = 0;
let msgSeq = 0;
async function connectWa(s: Session) {
  const phoneNumberId = `30987654${String(++pnSeq).padStart(4, '0')}`;
  expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId, accessToken: 'EAAG-segredo-meta-999999' })).statusCode).toBe(200);
  return phoneNumberId;
}
async function waInbound(pn: string, from: string, text: string) {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '5511900000000', phone_number_id: pn },
    contacts: [{ wa_id: from, profile: { name: 'Cliente' } }],
    messages: [{ from, id: `wamid.CFG${++msgSeq}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }] }] });
  const sig = `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;
  const r = await t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: raw });
  expect(r.statusCode, r.body).toBe(200);
  await drainJobs(t.deps);
}
const waConvs = async (s: Session) => (await call(t.app, s, 'GET', '/api/whatsapp/conversations')).json();

// --- E-mail -----------------------------------------------------------------
let emSeq = 0;
async function emailInbound(to: string, from: string, text = 'Olá') {
  const id = `cfg${++emSeq}${Date.now()}`;
  const e: ReceivedEmail = { from, to: [to], cc: [], subject: 'Assunto', text, html: null, messageId: `<${id}@x.com>`, headers: {}, attachments: [] };
  t.messaging.receivedEmails.set(id, e);
  const raw = JSON.stringify({ type: 'email.received', data: { email_id: id, to: [to], from } });
  const wid = `msg_${id}`, ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', Buffer.from(EM_SECRET.slice(6), 'base64')).update(`${wid}.${ts}.${raw}`).digest('base64');
  const r = await t.app.inject({ method: 'POST', url: '/api/webhooks/email', headers: { 'content-type': 'application/json', 'webhook-id': wid, 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}` }, payload: raw });
  expect(r.statusCode, r.body).toBe(200);
  await drainJobs(t.deps);
}
const inboxAddress = async (s: Session) => (await call(t.app, s, 'GET', '/api/email/inbox')).json().address as string;
const emConvs = async (s: Session) => (await call(t.app, s, 'GET', '/api/email/conversations')).json();
async function connectEmail(s: Session, fromEmail = 'vendas@usaplast.com.br') {
  expect((await call(t.app, s, 'PUT', '/api/channels/email', { fromName: 'Usaplast', fromEmail, apiKey: 're_cliente_segredo_1' })).statusCode).toBe(200);
}
const lastSent = () => t.messaging.sent.at(-1) as { to: string; payload: any };
const month = () => new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 7);
const goals = async (s: Session) => Object.fromEntries((await call(t.app, s, 'GET', '/api/goals/me')).json().goals.map((g: any) => [g.metric, g]));

describe('Configuração do Atendimento', () => {
  it('padrão: rodízio e e-mail por vendedor ligados; só gerente ou acima altera', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const mgr = await addMember(t.app, s, 'manager');
    expect((await call(t.app, seller, 'GET', '/api/settings/attendance')).json()).toEqual({ autoAssign: true, emailPerSeller: true });
    expect((await call(t.app, seller, 'PUT', '/api/settings/attendance', { autoAssign: false, emailPerSeller: true })).statusCode).toBe(403);
    const r = await call(t.app, mgr, 'PUT', '/api/settings/attendance', { autoAssign: false, emailPerSeller: false });
    expect(r.json()).toEqual({ autoAssign: false, emailPerSeller: false });
    expect((await call(t.app, seller, 'GET', '/api/settings/attendance')).json()).toEqual({ autoAssign: false, emailPerSeller: false });
    const other = await signup(t.app);
    expect((await call(t.app, other, 'GET', '/api/settings/attendance')).json()).toEqual({ autoAssign: true, emailPerSeller: true });
  });

  it('rodízio desligado: conversa nova (WhatsApp e e-mail) fica sem responsável; cliente que é lead vai para o dono', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    await call(t.app, s, 'PUT', '/api/settings/attendance', { autoAssign: false, emailPerSeller: true });
    const pn = await connectWa(s);
    await waInbound(pn, '5511977771111', 'oi');
    const [wa] = await waConvs(s);
    expect(wa.assigned_to).toBeNull();
    expect(await waConvs(seller)).toHaveLength(0);
    await emailInbound(await inboxAddress(s), 'novo@cliente.com');
    expect((await emConvs(s))[0].assigned_to).toBeNull();
    // gestor encaminha
    expect((await call(t.app, s, 'PATCH', `/api/whatsapp/conversations/${wa.id}`, { assignedTo: seller.userId })).statusCode).toBe(200);
    expect(await waConvs(seller)).toHaveLength(1);
    // lead existente continua indo para o dono
    await createLead(t.app, s, { name: 'Lead do Vendedor', phone: '(11) 97777-2222', email: 'lead@cliente.com', ownerId: seller.userId });
    await waInbound(pn, '5511977772222', 'oi');
    await emailInbound(await inboxAddress(s), 'lead@cliente.com');
    expect((await waConvs(seller)).map((c: any) => c.phone)).toContain('5511977772222');
    expect((await emConvs(seller)).map((c: any) => c.email)).toEqual(['lead@cliente.com']);
  });

  it('rodízio ligado (padrão): conversa nova vai para um vendedor', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const pn = await connectWa(s);
    await waInbound(pn, '5511977773333', 'oi');
    expect((await waConvs(s))[0].assigned_to).toBe(seller.userId);
  });
});

describe('E-mail de cada vendedor', () => {
  it('senderFor: mesmo domínio usa o e-mail do vendedor; outro domínio ou desligado usa o da empresa com o nome dele', () => {
    const company = { fromEmail: 'vendas@usaplast.com.br', fromName: 'Usaplast' };
    expect(senderFor(company, { name: 'Bia', email: 'Bia@Usaplast.com.br' }, true)).toEqual({ fromEmail: 'bia@usaplast.com.br', fromName: 'Bia' });
    expect(senderFor(company, { name: 'Bia', email: 'bia@gmail.com' }, true)).toEqual({ fromEmail: 'vendas@usaplast.com.br', fromName: 'Bia · Usaplast' });
    expect(senderFor(company, { name: 'Bia', email: 'bia@usaplast.com.br' }, false)).toEqual({ fromEmail: 'vendas@usaplast.com.br', fromName: 'Bia · Usaplast' });
    expect(senderFor(company, { name: 'A <b@x.com>\r\nBcc: y', email: 'z@usaplast.com.br' }, true).fromName).toBe('A b@x.comBcc: y');
  });

  it('resposta na Caixa de e-mail sai com o e-mail do vendedor (e o "Responder para" da conversa)', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller', `bia-${randomUUID().slice(0, 6)}@usaplast.com.br`);
    await connectEmail(s);
    await emailInbound(await inboxAddress(s), 'cli@cliente.com');
    const [c] = await emConvs(seller);
    expect((await call(t.app, seller, 'POST', `/api/email/conversations/${c.id}/reply`, { text: 'Oi!' })).statusCode).toBe(201);
    const sent = lastSent();
    expect(sent.payload.replyTo).toMatch(/^c-[a-f0-9]{32}@/);
    const msg = (await call(t.app, seller, 'GET', `/api/email/conversations/${c.id}`)).json().messages.at(-1);
    expect(msg.from_email).toMatch(/^bia-.*@usaplast\.com\.br$/);
    // Dono com e-mail de outro domínio: sai pelo e-mail da empresa
    await call(t.app, s, 'PATCH', `/api/email/conversations/${c.id}`, { assignedTo: s.userId });
    await call(t.app, s, 'POST', `/api/email/conversations/${c.id}/reply`, { text: 'Oi de novo' });
    const m2 = (await call(t.app, s, 'GET', `/api/email/conversations/${c.id}`)).json().messages.at(-1);
    expect(m2).toMatchObject({ from_email: 'vendas@usaplast.com.br', from_name: 'Dona · Usaplast' });
  });
});

describe('Proposta pelo chat do WhatsApp', () => {
  async function proposalFor(s: Session, leadId: string, owner: Session) {
    const prod = await createProduct(t.app, owner); // produto é cadastrado pelo gestor
    const r = await call(t.app, s, 'POST', '/api/proposals', { leadId, items: [{ productId: prod.id, quantity: 1 }] }, { 'idempotency-key': randomUUID() });
    expect(r.statusCode, r.body).toBe(201);
    return r.json();
  }

  it('abre (ou cria) a conversa do lead com o texto e o link; sem WhatsApp conectado: 422', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const lead = await createLead(t.app, seller, { name: 'Carla', phone: '(21) 98888-1234' });
    const p = await proposalFor(seller, lead.id, s);
    expect((await call(t.app, seller, 'POST', `/api/proposals/${p.id}/share/whatsapp-chat`)).json()).toMatchObject({ error: 'channel_not_configured' });
    await connectWa(s);
    const r = await call(t.app, seller, 'POST', `/api/proposals/${p.id}/share/whatsapp-chat`);
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ windowOpen: false, status: 'sent' });
    expect(body.text).toContain(body.url);
    const convs = await waConvs(seller);
    expect(convs).toEqual([expect.objectContaining({ id: body.conversationId, phone: '5521988881234', lead_id: lead.id, assigned_to: seller.userId })]);
    // de novo: mesma conversa
    expect((await call(t.app, seller, 'POST', `/api/proposals/${p.id}/share/whatsapp-chat`)).json().conversationId).toBe(body.conversationId);
  });

  it('conversa do mesmo número com outro vendedor: 409; lead sem celular: 422', async () => {
    const s = await signup(t.app);
    const a = await addMember(t.app, s, 'seller');
    const b = await addMember(t.app, s, 'seller');
    const pn = await connectWa(s);
    await createLead(t.app, s, { name: 'Do A', phone: '(11) 96666-1111', ownerId: a.userId });
    await waInbound(pn, '5511966661111', 'oi');
    const leadB = await createLead(t.app, b, { name: 'Mesmo número', phone: '(11) 96666-1111' });
    const pb = await proposalFor(b, leadB.id, s);
    expect((await call(t.app, b, 'POST', `/api/proposals/${pb.id}/share/whatsapp-chat`)).json()).toMatchObject({ error: 'conversation_taken' });
    const noPhone = await createLead(t.app, b, { name: 'Sem celular' });
    const pn2 = await proposalFor(b, noPhone.id, s);
    expect((await call(t.app, b, 'POST', `/api/proposals/${pn2.id}/share/whatsapp-chat`)).json()).toMatchObject({ error: 'missing_phone' });
  });
});

describe('Metas novas', () => {
  it('Conversas de WhatsApp iniciadas: conta só quando a 1ª mensagem da conversa foi da pessoa', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const pn = await connectWa(s);
    // iniciada pelo vendedor (modelo para um lead novo)
    const lead = await createLead(t.app, seller, { name: 'Prospect', phone: '(11) 95555-0001' });
    const prod = await createProduct(t.app, s);
    const p = (await call(t.app, seller, 'POST', '/api/proposals', { leadId: lead.id, items: [{ productId: prod.id, quantity: 1 }] }, { 'idempotency-key': randomUUID() })).json();
    const { conversationId } = (await call(t.app, seller, 'POST', `/api/proposals/${p.id}/share/whatsapp-chat`)).json();
    expect((await call(t.app, seller, 'POST', `/api/whatsapp/conversations/${conversationId}/template`, { template: 'proposta', params: ['x'] })).statusCode).toBe(201);
    // iniciada pelo cliente e respondida pelo vendedor: não conta como iniciada
    await waInbound(pn, '5511955550002', 'oi');
    const theirs = (await waConvs(seller)).find((c: any) => c.phone === '5511955550002');
    await call(t.app, seller, 'POST', `/api/whatsapp/conversations/${theirs.id}/messages`, { text: 'Olá!' });
    await call(t.app, s, 'PUT', '/api/goals/defaults', { month: month(), items: [{ metric: 'wa_started', target: 20 }, { metric: 'wa_replied', target: 20 }, { metric: 'calls_done', target: 50 }] });
    const g = await goals(seller);
    expect(g.wa_started).toMatchObject({ actual: 1, pending: null });
    expect(g.wa_replied.actual).toBe(2);
  });

  it('Tempo médio de resposta aos leads junta WhatsApp e e-mail; sem nenhum dos dois fica aguardando', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    await call(t.app, s, 'PUT', '/api/goals/defaults', { month: month(), items: [{ metric: 'response_minutes', target: 30 }, { metric: 'calls_done', target: 50 }, { metric: 'deals_won', target: 5 }] });
    expect((await goals(seller)).response_minutes).toMatchObject({ actual: null, pending: expect.stringContaining('conectados') });

    await connectEmail(s);
    await emailInbound(await inboxAddress(s), 'x@cliente.com');
    const [c] = await emConvs(seller);
    expect((await goals(seller)).response_minutes).toMatchObject({ actual: null, pending: null }); // ainda sem resposta
    await call(t.app, seller, 'POST', `/api/email/conversations/${c.id}/reply`, { text: 'Respondido' });
    const pn = await connectWa(s);
    await waInbound(pn, '5511955550003', 'oi');
    const wa = (await waConvs(seller))[0];
    await call(t.app, seller, 'POST', `/api/whatsapp/conversations/${wa.id}/messages`, { text: 'Olá!' });
    // respostas imediatas: 0 minuto de horário de trabalho, contando os dois canais
    expect((await goals(seller)).response_minutes).toMatchObject({ actual: 0, pending: null });
    // dados no banco: 1 par de cada canal
    expect((await t.db.platform.query(`SELECT count(*)::int AS n FROM email_messages WHERE direction = 'out' AND sent_by = $1`, [seller.userId])).rows[0].n).toBe(1);
  });
});
