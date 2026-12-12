import { createHmac, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';
import { htmlToText, inboundTarget, parseAddress, previewOf } from '../src/messaging/email-inbox.js';
import { parseReceivedEmail, type ReceivedEmail } from '../src/messaging/providers.js';
import { verifyStandardWebhook } from '../src/modules/webhooks.js';

const DOMAIN = 'in.teste.lever360.com.br';
const SECRET = `whsec_${randomBytes(24).toString('base64')}`;
const ENV = { EMAIL_INBOUND_DOMAIN: DOMAIN, EMAIL_INBOUND_API_KEY: 're_inbound_teste_123', EMAIL_WEBHOOK_SECRET: SECRET };

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(ENV); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  t.messaging.sent.length = 0;
  t.messaging.receivedEmails.clear();
});

function sign(raw: string, id = `msg_${randomBytes(6).toString('hex')}`, ts = Math.floor(Date.now() / 1000), secret = SECRET) {
  const sig = createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${id}.${ts}.${raw}`).digest('base64');
  return { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${sig}` };
}
async function post(body: object, headers?: Record<string, string>, app = t.app) {
  const raw = JSON.stringify(body);
  return app.inject({ method: 'POST', url: '/api/webhooks/email', headers: { 'content-type': 'application/json', ...(headers ?? sign(raw)) }, payload: raw });
}

let seq = 0;
/** Simula a Resend recebendo um e-mail: guarda o conteúdo e manda o aviso assinado. */
async function receive(to: string, e: Partial<ReceivedEmail> & { from: string }, id = `rcv${++seq}${Date.now()}`) {
  const full: ReceivedEmail = { to: [to], cc: [], subject: 'Orçamento', text: 'Olá, quero um orçamento.', html: null, messageId: `<m${id}@cliente.com>`, headers: {}, attachments: [], ...e };
  t.messaging.receivedEmails.set(id, full);
  const r = await post({ type: 'email.received', created_at: new Date().toISOString(),
    data: { email_id: id, created_at: new Date().toISOString(), from: full.from, to: full.to, cc: full.cc, bcc: [], received_for: full.to, message_id: full.messageId, subject: full.subject, attachments: [] } });
  expect(r.statusCode, r.body).toBe(200);
  await drainJobs(t.deps);
  return id;
}
async function connectEmail(s: Session) {
  expect((await call(t.app, s, 'PUT', '/api/channels/email', { fromName: 'Usaplast', fromEmail: 'vendas@usaplast.com.br', apiKey: 're_cliente_segredo_1' })).statusCode).toBe(200);
}
const inboxAddress = async (s: Session) => (await call(t.app, s, 'GET', '/api/email/inbox')).json().address as string;
const list = async (s: Session, qs = '') => (await call(t.app, s, 'GET', `/api/email/conversations${qs}`)).json();
const detail = (s: Session, id: string) => call(t.app, s, 'GET', `/api/email/conversations/${id}`);
const leadsCount = async (tenantId: string) => (await t.db.platform.query('SELECT count(*)::int AS n FROM leads WHERE tenant_id = $1', [tenantId])).rows[0].n;
const lastSent = () => t.messaging.sent.at(-1) as { channel: string; to: string; payload: any; idempotencyKey?: string };

describe('Webhook de e-mail (Resend)', () => {
  it('sem configuração no servidor: 503', async () => {
    const off = await createTestApp({});
    try {
      expect((await post({ type: 'email.received', data: { email_id: 'x' } }, undefined, off.app)).statusCode).toBe(503);
    } finally {
      await off.app.close(); await off.db.close();
    }
  });

  it('assinatura errada, de outro segredo ou aviso antigo: 401 e nada na fila', async () => {
    const body = JSON.stringify({ type: 'email.received', data: { email_id: 'abc' } });
    const bad = sign(body);
    bad['webhook-signature'] = 'v1,' + Buffer.alloc(32).toString('base64');
    expect((await post(JSON.parse(body), bad)).statusCode).toBe(401);
    expect((await post(JSON.parse(body), sign(body, 'msg_1', undefined, `whsec_${randomBytes(24).toString('base64')}`))).statusCode).toBe(401);
    expect((await post(JSON.parse(body), sign(body, 'msg_2', Math.floor(Date.now() / 1000) - 600))).statusCode).toBe(401);
    expect((await post(JSON.parse(body), {})).statusCode).toBe(401);
    expect((await t.db.platform.query(`SELECT count(*)::int AS n FROM jobs WHERE type = 'email.received'`)).rows[0].n).toBe(0);
  });

  it('outros tipos de aviso são ignorados; o mesmo e-mail avisado duas vezes entra uma vez só', async () => {
    expect((await post({ type: 'email.delivered', data: { email_id: 'abc' } })).json()).toMatchObject({ ignored: true });
    const body = { type: 'email.received', data: { email_id: 'dup123', to: ['x@y.com'] } };
    expect((await post(body)).json()).toMatchObject({ duplicate: false });
    expect((await post(body)).json()).toMatchObject({ duplicate: true });
  });
});

describe('Caixa de e-mail: recebimento', () => {
  it('e-mail no endereço de encaminhamento: conversa ligada ao lead pelo e-mail, para o responsável dele', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const other = await addMember(t.app, s, 'seller');
    const lead = await createLead(t.app, s, { name: 'Bruna Lima', email: 'Bruna@Cliente.com.br', ownerId: seller.userId });
    const addr = await inboxAddress(s);
    expect(addr).toMatch(new RegExp(`^a-[a-f0-9]{32}@${DOMAIN.replace(/\./g, '\\.')}$`));
    expect(await inboxAddress(s)).toBe(addr); // sempre o mesmo

    await receive(addr, { from: 'Bruna Lima <bruna@cliente.com.br>', subject: 'Orçamento de caixas', text: 'Bom dia!\nPreciso de 500 caixas.\n\n> citação antiga' });
    const [c] = await list(seller);
    expect(c).toMatchObject({ email: 'bruna@cliente.com.br', lead_id: lead.id, lead_name: 'Bruna Lima', assigned_to: seller.userId, unread_count: 1,
      last_subject: 'Orçamento de caixas', last_message_preview: 'Bom dia!' });
    const d = (await detail(seller, c.id)).json();
    expect(d.messages).toHaveLength(1);
    expect(d.messages[0]).toMatchObject({ direction: 'in', from_email: 'bruna@cliente.com.br', from_name: 'Bruna Lima', subject: 'Orçamento de caixas', status: 'received', has_html: false });
    expect(d).not.toHaveProperty('reply_token');
    // Outro vendedor não vê; gerente/dono vê
    expect(await list(other)).toHaveLength(0);
    expect((await detail(other, c.id)).statusCode).toBe(404);
    expect(await list(s)).toHaveLength(1);
    expect(await leadsCount(s.tenantId)).toBe(1);
  });

  it('remetente desconhecido: conversa sem lead (não cria lead) e vai para um vendedor pelo rodízio', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    await receive(await inboxAddress(s), { from: 'promo@newsletter.com', subject: 'Oferta!' });
    const [c] = await list(s);
    expect(c).toMatchObject({ email: 'promo@newsletter.com', lead_id: null, assigned_to: seller.userId });
    expect(await leadsCount(s.tenantId)).toBe(0);
  });

  it('e-mail só com HTML: vira texto na tela e a versão formatada fica disponível só para a empresa', async () => {
    const s = await signup(t.app);
    const html = '<html><head><style>p{color:red}</style></head><body><p>Olá&nbsp;equipe</p><p>Segue o pedido &amp; dúvidas<br>Obrigada</p><script>alert(1)</script></body></html>';
    await receive(await inboxAddress(s), { from: 'ana@cliente.com', text: null, html });
    const [c] = await list(s);
    const m = (await detail(s, c.id)).json().messages[0];
    expect(m.body_text).toBe('Olá equipe\nSegue o pedido & dúvidas\nObrigada');
    expect(m.has_html).toBe(true);
    expect((await call(t.app, s, 'GET', `/api/email/messages/${m.id}/html`)).json().html).toBe(html);
    const s2 = await signup(t.app);
    expect((await call(t.app, s2, 'GET', `/api/email/messages/${m.id}/html`)).statusCode).toBe(404);
  });

  it('endereço inexistente ou de outro domínio: descarta sem buscar o conteúdo; e-mail do próprio domínio é ignorado', async () => {
    const s = await signup(t.app);
    const addr = await inboxAddress(s);
    for (const to of [`a-${'0'.repeat(32)}@${DOMAIN}`, `c-${'1'.repeat(32)}@${DOMAIN}`, addr.replace(DOMAIN, 'outro.com')]) {
      const body = { type: 'email.received', data: { email_id: `nao${++seq}`, to: [to], from: 'x@y.com' } };
      expect((await post(body)).statusCode).toBe(200); // conteúdo não existe no simulador: se buscasse, o job falharia
    }
    await receive(addr, { from: `robo@${DOMAIN}` });
    await drainJobs(t.deps);
    expect((await t.db.platform.query(`SELECT count(*)::int AS n FROM jobs WHERE type = 'email.received' AND status <> 'done'`)).rows[0].n).toBe(0);
    expect(await list(s)).toHaveLength(0);
  });

  it('isolamento: o endereço de uma empresa nunca entrega na outra', async () => {
    const a = await signup(t.app);
    const b = await signup(t.app);
    await createLead(t.app, b, { name: 'Mesmo Cliente', email: 'cli@x.com' });
    await receive(await inboxAddress(a), { from: 'cli@x.com' });
    expect(await list(a)).toHaveLength(1);
    expect(await list(b)).toHaveLength(0);
    const [c] = await list(a);
    expect(c.lead_id).toBeNull(); // o lead da outra empresa não é usado
    expect((await detail(b, c.id)).statusCode).toBe(404);
  });

  it('conversa encerrada reabre quando o cliente escreve de novo; lead criado depois é ligado', async () => {
    const s = await signup(t.app);
    const addr = await inboxAddress(s);
    await receive(addr, { from: 'novo@cliente.com' });
    const [c] = await list(s);
    expect((await call(t.app, s, 'PATCH', `/api/email/conversations/${c.id}`, { status: 'closed' })).statusCode).toBe(200);
    expect(await list(s)).toHaveLength(0);
    const lead = await createLead(t.app, s, { name: 'Novo Cliente', email: 'novo@cliente.com' });
    await receive(addr, { from: 'novo@cliente.com', subject: 'De novo' });
    const [again] = await list(s);
    expect(again).toMatchObject({ id: c.id, status: 'open', unread_count: 2, lead_id: lead.id });
  });
});

describe('Caixa de e-mail: responder e enviar', () => {
  it('responder: sai pela conta da empresa, encadeado, com "Responder para" da conversa; a resposta do cliente volta para a mesma conversa', async () => {
    const s = await signup(t.app);
    await connectEmail(s);
    const lead = await createLead(t.app, s, { name: 'Carlos', email: 'carlos@cliente.com' });
    await receive(await inboxAddress(s), { from: 'carlos@cliente.com', subject: 'Prazo de entrega', messageId: '<orig-1@cliente.com>' });
    const [c] = await list(s);
    expect((await call(t.app, s, 'POST', `/api/email/conversations/${c.id}/read`)).statusCode).toBe(200);

    const r = await call(t.app, s, 'POST', `/api/email/conversations/${c.id}/reply`, { text: 'Olá Carlos,\nEntregamos em 5 dias <úteis>.' });
    expect(r.statusCode, r.body).toBe(201);
    const sent = lastSent();
    expect(sent.channel).toBe('email');
    expect(sent.to).toBe('carlos@cliente.com');
    expect(sent.idempotencyKey).toBe(`email-msg-${r.json().id}`);
    expect(sent.payload.subject).toBe('Re: Prazo de entrega');
    expect(sent.payload.headers).toEqual({ 'In-Reply-To': '<orig-1@cliente.com>', References: '<orig-1@cliente.com>' });
    expect(sent.payload.replyTo).toMatch(new RegExp(`^c-[a-f0-9]{32}@${DOMAIN.replace(/\./g, '\\.')}$`));
    expect(sent.payload.html).toContain('5 dias &lt;úteis&gt;.');
    expect(sent.payload.html).toContain('Olá Carlos,<br>');
    const d = (await detail(s, c.id)).json();
    expect(d.messages.at(-1)).toMatchObject({ direction: 'out', from_email: 'vendas@usaplast.com.br', subject: 'Re: Prazo de entrega', status: 'sent' });
    expect(d.unread_count).toBe(0);
    // Conta como contato do lead (regra de inatividade com "e-mail" marcado — padrão)
    const ld = (await call(t.app, s, 'GET', `/api/leads/${lead.id}`)).json();
    expect(new Date(ld.last_contact_at).getTime()).toBe(new Date(d.messages.at(-1).created_at).getTime());

    // O cliente responde (de outro endereço dele, como acontece com "responder a todos")
    await receive(sent.payload.replyTo, { from: 'Carlos <carlos.pessoal@gmail.com>', subject: 'Re: Re: Prazo de entrega', text: 'Perfeito, obrigado!\n\nEm seg., 1 de dez., Usaplast escreveu:\n> Entregamos' });
    const convs = await list(s);
    expect(convs).toHaveLength(1);
    expect(convs[0]).toMatchObject({ id: c.id, unread_count: 1, last_message_preview: 'Perfeito, obrigado!' });
  });

  it('falha do provedor: 502 e a mensagem fica como falhou; sem canal de e-mail: 422', async () => {
    const s = await signup(t.app);
    await receive(await inboxAddress(s), { from: 'falha@cliente.com' });
    const [c] = await list(s);
    expect((await call(t.app, s, 'POST', `/api/email/conversations/${c.id}/reply`, { text: 'oi' })).json()).toMatchObject({ error: 'channel_not_configured' });
    await connectEmail(s);
    const r = await call(t.app, s, 'POST', `/api/email/conversations/${c.id}/reply`, { text: 'oi' });
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ status: 'failed' });
    expect((await detail(s, c.id)).json().messages.at(-1)).toMatchObject({ status: 'failed', error: expect.stringContaining('simulado') });
    // E-mail novo que falha: a conversa existe mesmo assim (200, status "failed")
    const lead = await createLead(t.app, s, { name: 'Falha', email: 'falha2@cliente.com' });
    const n = await call(t.app, s, 'POST', '/api/email/conversations', { leadId: lead.id, subject: 'Oi', text: 'Teste' });
    expect(n.statusCode).toBe(200);
    expect(n.json()).toMatchObject({ status: 'failed', conversationId: expect.any(String) });
  });

  it('assunto com quebra de linha é recusado (não injeta cabeçalho)', async () => {
    const s = await signup(t.app);
    await connectEmail(s);
    await receive(await inboxAddress(s), { from: 'x@cliente.com' });
    const [c] = await list(s);
    expect((await call(t.app, s, 'POST', `/api/email/conversations/${c.id}/reply`, { text: 'oi', subject: 'a\r\nBcc: z@z.com' })).statusCode).toBe(400);
  });

  it('e-mail novo para um lead: abre a conversa com o e-mail do lead; vendedor só para os próprios leads', async () => {
    const s = await signup(t.app);
    await connectEmail(s);
    const seller = await addMember(t.app, s, 'seller');
    const other = await addMember(t.app, s, 'seller');
    const lead = await createLead(t.app, s, { name: 'Diana', email: 'DIANA@empresa.com', ownerId: seller.userId });
    const noEmail = await createLead(t.app, s, { name: 'Sem E-mail', ownerId: seller.userId });

    const r = await call(t.app, s, 'POST', '/api/email/conversations', { leadId: lead.id, subject: 'Proposta Lever', text: 'Olá Diana' });
    expect(r.statusCode, r.body).toBe(201);
    expect(lastSent()).toMatchObject({ to: 'diana@empresa.com', payload: { subject: 'Proposta Lever', headers: {} } });
    const c = (await detail(seller, r.json().conversationId)).json();
    expect(c).toMatchObject({ email: 'diana@empresa.com', lead_id: lead.id, assigned_to: seller.userId });

    // Segundo e-mail para o mesmo lead usa a mesma conversa
    const r2 = await call(t.app, s, 'POST', '/api/email/conversations', { leadId: lead.id, subject: 'Lembrete', text: 'Oi de novo' });
    expect(r2.json().conversationId).toBe(r.json().conversationId);

    expect((await call(t.app, s, 'POST', '/api/email/conversations', { leadId: noEmail.id, subject: 'x', text: 'y' })).json()).toMatchObject({ error: 'lead_without_email' });
    expect((await call(t.app, other, 'POST', '/api/email/conversations', { leadId: lead.id, subject: 'x', text: 'y' })).statusCode).toBe(404);
    expect((await call(t.app, seller, 'POST', `/api/email/conversations/${c.id}/reply`, { text: 'pelo vendedor' })).statusCode).toBe(201);
    expect((await call(t.app, other, 'POST', `/api/email/conversations/${c.id}/reply`, { text: 'intruso' })).statusCode).toBe(404);
  });

  it('ligar ao lead criado pela tela; transferir só gerente', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const seller2 = await addMember(t.app, s, 'seller');
    await receive(await inboxAddress(s), { from: 'eva@cliente.com' });
    const [c] = await list(s);
    expect((await call(t.app, s, 'POST', `/api/email/conversations/${c.id}/link-lead`)).json()).toMatchObject({ error: 'lead_not_found' });
    const lead = await createLead(t.app, s, { name: 'Eva', email: 'eva@cliente.com' });
    expect((await call(t.app, s, 'POST', `/api/email/conversations/${c.id}/link-lead`)).json()).toEqual({ leadId: lead.id });
    expect((await call(t.app, seller, 'PATCH', `/api/email/conversations/${c.id}`, { assignedTo: seller2.userId })).statusCode).toBe(403);
    expect((await call(t.app, s, 'PATCH', `/api/email/conversations/${c.id}`, { assignedTo: seller2.userId })).statusCode).toBe(200);
    expect(await list(seller2)).toHaveLength(1);
  });
});

describe('Funções de e-mail', () => {
  it('parseAddress / inboundTarget', () => {
    expect(parseAddress('"Ana Souza" <Ana@X.com>')).toEqual({ email: 'ana@x.com', name: 'Ana Souza' });
    expect(parseAddress('ana@x.com')).toEqual({ email: 'ana@x.com', name: null });
    expect(parseAddress('sem arroba')).toBeNull();
    const tok = 'a'.repeat(32);
    expect(inboundTarget([`a-${tok}@d.com`, `Resp <c-${'b'.repeat(32)}@d.com>`], 'd.com')).toEqual({ kind: 'conversation', token: 'b'.repeat(32) });
    expect(inboundTarget([`a-${tok}@d.com`], 'd.com')).toEqual({ kind: 'inbox', token: tok });
    expect(inboundTarget([`a-${tok}@outro.com`, 'x@d.com', 'a-curto@d.com'], 'd.com')).toBeNull();
  });

  it('htmlToText / previewOf', () => {
    expect(htmlToText('<div>Linha 1</div><div>Linha&#32;2 &#x41;</div>')).toBe('Linha 1\nLinha 2 A');
    expect(previewOf('\n> antigo\nNovo texto', 'Assunto')).toBe('Novo texto');
    expect(previewOf('On Mon, Bob wrote:\n> x', 'Assunto')).toBe('Assunto');
    expect(previewOf(null, null)).toBe('(sem assunto)');
  });

  it('verifyStandardWebhook aceita qualquer uma das assinaturas do cabeçalho', () => {
    const raw = Buffer.from('{"a":1}');
    const h = sign(raw.toString(), 'msg_x');
    expect(verifyStandardWebhook(SECRET, raw, { id: 'msg_x', timestamp: h['webhook-timestamp'], signature: `v1,AAAA ${h['webhook-signature']}` })).toBe(true);
    expect(verifyStandardWebhook(SECRET, Buffer.from('{"a":2}'), { id: 'msg_x', timestamp: h['webhook-timestamp'], signature: h['webhook-signature'] })).toBe(false);
  });

  it('parseReceivedEmail tolera campos ausentes', () => {
    expect(parseReceivedEmail({ from: 'a@b.com', headers: { 'X-Teste': '1' }, attachments: [{ filename: 'p.pdf', size: 10, content_type: 'application/pdf' }] })).toEqual({
      from: 'a@b.com', to: [], cc: [], subject: '', text: null, html: null, messageId: null, headers: { 'x-teste': '1' },
      attachments: [{ filename: 'p.pdf', size: 10, contentType: 'application/pdf' }],
    });
  });
});
