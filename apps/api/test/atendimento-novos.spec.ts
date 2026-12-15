import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';

const APP_SECRET = 'meta-app-secret-' + 'n'.repeat(24);

let t: TestCtx;
beforeAll(async () => {
  t = await createTestApp({ WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: 'verifica-' + 'n'.repeat(20) });
});
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.messaging.sent.length = 0; });

let pnSeq = 0;
let msgSeq = 0;
async function connectWa(s: Session) {
  const phoneNumberId = `40987654${String(++pnSeq).padStart(4, '0')}`;
  expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId, accessToken: 'EAAG-segredo-meta-999999' })).statusCode).toBe(200);
  return phoneNumberId;
}
async function waInbound(pn: string, from: string, text: string, secondsAgo = 0) {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '5511900000000', phone_number_id: pn },
    contacts: [{ wa_id: from, profile: { name: `Cliente ${from.slice(-4)}` } }],
    messages: [{ from, id: `wamid.NOV${++msgSeq}`, timestamp: String(Math.floor(Date.now() / 1000) - secondsAgo), type: 'text', text: { body: text } }] } }] }] });
  const sig = `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;
  const r = await t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: raw });
  expect(r.statusCode, r.body).toBe(200);
  await drainJobs(t.deps);
}
const box = async (s: Session, b: string, qs = '') => {
  const r = await call(t.app, s, 'GET', `/api/whatsapp/conversations?box=${b}${qs}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as any[];
};
const counts = async (s: Session) => (await call(t.app, s, 'GET', '/api/whatsapp/conversations/counts')).json();
const claim = (s: Session, id: string) => call(t.app, s, 'POST', `/api/whatsapp/conversations/${id}/claim`);
const leadOf = async (leadId: string) => (await t.db.platform.query('SELECT owner_id FROM leads WHERE id = $1', [leadId])).rows[0];

/** Empresa com rodízio desligado (contatos novos caem em "Novos"), dois vendedores e um gerente. */
async function setup() {
  const s = await signup(t.app, { planCode: 'pro' });
  const ana = await addMember(t.app, s, 'seller');
  const bia = await addMember(t.app, s, 'seller');
  const mgr = await addMember(t.app, s, 'manager');
  expect((await call(t.app, s, 'PUT', '/api/settings/attendance', { autoAssign: false, emailPerSeller: true })).statusCode).toBe(200);
  const pn = await connectWa(s);
  return { s, ana, bia, mgr, pn };
}

describe('Atendimento: caixas Novos / Meus / Outros / Concluídos', () => {
  it('contato novo cai em Novos: todo vendedor vê, mas só responde depois de Iniciar', async () => {
    const { s, ana, bia, pn } = await setup();
    await waInbound(pn, '5511966661111', 'Quero um orçamento');
    for (const v of [ana, bia, s]) {
      const novos = await box(v, 'novos');
      expect(novos).toHaveLength(1);
      expect(novos[0]).toMatchObject({ assigned_to: null, unread_count: 1, last_message_preview: 'Quero um orçamento' });
    }
    expect(await counts(ana)).toEqual({ novos: 1, novos_unread: 1, meus: 0, meus_unread: 0 });
    // a lista antiga do vendedor continua só com as conversas dele
    expect((await call(t.app, ana, 'GET', '/api/whatsapp/conversations')).json()).toHaveLength(0);

    const id = (await box(ana, 'novos'))[0].id;
    const detail = await call(t.app, ana, 'GET', `/api/whatsapp/conversations/${id}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().messages.map((m: any) => m.body)).toEqual(['Quero um orçamento']);

    const send = await call(t.app, ana, 'POST', `/api/whatsapp/conversations/${id}/messages`, { text: 'Oi!' });
    expect(send.statusCode).toBe(409);
    expect(send.json().error).toBe('claim_first');
    expect(t.messaging.sent).toHaveLength(0);
    expect((await call(t.app, ana, 'PATCH', `/api/whatsapp/conversations/${id}`, { status: 'closed' })).json().error).toBe('claim_first');
    // abrir para ler não tira o "não lida" de Novos dos outros
    await call(t.app, ana, 'POST', `/api/whatsapp/conversations/${id}/read`);
    expect((await box(bia, 'novos'))[0].unread_count).toBe(1);
    // "Outros" é só do gerente
    expect((await call(t.app, ana, 'GET', '/api/whatsapp/conversations?box=outros')).statusCode).toBe(403);
  });

  it('Iniciar: a conversa e o lead vão para a carteira do vendedor; some de Novos para os outros', async () => {
    const { s, ana, bia, pn } = await setup();
    await waInbound(pn, '5511966662222', 'Oi');
    const conv = (await box(ana, 'novos'))[0];
    expect((await leadOf(conv.lead_id)).owner_id).toBeNull();

    expect((await claim(ana, conv.id)).statusCode).toBe(200);
    expect((await claim(ana, conv.id)).statusCode).toBe(200); // repetir o clique não dá erro
    expect((await leadOf(conv.lead_id)).owner_id).toBe(ana.userId);
    expect((await box(ana, 'meus')).map((c) => c.id)).toEqual([conv.id]);
    expect(await box(ana, 'novos')).toHaveLength(0);
    expect(await box(bia, 'novos')).toHaveLength(0);
    expect((await call(t.app, bia, 'GET', `/api/whatsapp/conversations/${conv.id}`)).statusCode).toBe(404);
    expect((await claim(bia, conv.id)).statusCode).toBe(404);
    // o lead aparece para ela no CRM, com registro no histórico
    expect((await call(t.app, ana, 'GET', `/api/leads/${conv.lead_id}`)).statusCode).toBe(200);
    const ev = (await t.db.platform.query(`SELECT user_id, data FROM lead_events WHERE lead_id = $1 AND type = 'updated'`, [conv.lead_id])).rows;
    expect(ev).toEqual([{ user_id: ana.userId, data: ['ownerId', 'atendimento'] }]);
    const aud = await t.db.platform.query(`SELECT actor_id FROM audit_log WHERE action = 'whatsapp.conversation_claimed' AND target_id = $1`, [conv.id]);
    expect(aud.rows).toEqual([{ actor_id: ana.userId }]);
    // agora responde
    expect((await call(t.app, ana, 'POST', `/api/whatsapp/conversations/${conv.id}/messages`, { text: 'Olá!' })).statusCode).toBe(201);
    // e o gerente vê em "Outros"
    expect((await box(s, 'outros')).map((c) => c.id)).toEqual([conv.id]);
  });

  it('dois vendedores clicam em Iniciar ao mesmo tempo: só um fica com a conversa', async () => {
    const { ana, bia, pn } = await setup();
    await waInbound(pn, '5511966663333', 'Oi');
    const conv = (await box(ana, 'novos'))[0];
    const rs = await Promise.all([claim(ana, conv.id), claim(bia, conv.id)]);
    const codes = rs.map((r) => r.statusCode).sort();
    expect(codes[0]).toBe(200);
    expect([404, 409]).toContain(codes[1]);
    const winner = rs[0].statusCode === 200 ? ana : bia;
    const row = (await t.db.platform.query('SELECT assigned_to FROM wa_conversations WHERE id = $1', [conv.id])).rows[0];
    expect(row.assigned_to).toBe(winner.userId);
    expect((await leadOf(conv.lead_id)).owner_id).toBe(winner.userId);
  });

  it('lead que já é de outro vendedor não pode ser pego; o dono pode', async () => {
    const { s, ana, bia, pn } = await setup();
    await createLead(t.app, s, { name: 'Cliente da Ana', phone: '(11) 96666-4444', ownerId: ana.userId });
    await waInbound(pn, '5511966664444', 'Oi');
    const conv = (await box(s, 'outros'))[0];
    expect(conv.assigned_to).toBe(ana.userId);
    // gerente devolve para Novos
    expect((await call(t.app, s, 'PATCH', `/api/whatsapp/conversations/${conv.id}`, { assignedTo: null })).statusCode).toBe(200);
    expect((await box(bia, 'novos')).map((c) => c.id)).toEqual([conv.id]);
    const r = await claim(bia, conv.id);
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('lead_owned');
    expect((await claim(ana, conv.id)).statusCode).toBe(200);
    expect((await box(ana, 'meus')).map((c) => c.id)).toEqual([conv.id]);
  });

  it('o banco recusa o vendedor gravar em conversa de Novos mesmo fora da API', async () => {
    const { ana, pn } = await setup();
    await waInbound(pn, '5511966665555', 'Oi');
    const conv = (await box(ana, 'novos'))[0];
    const asAna = { tenantId: ana.tenantId, userId: ana.userId, role: 'seller' };
    await expect(t.db.withAuth(asAna, (c) => c.query(
      `INSERT INTO wa_messages (tenant_id, conversation_id, direction, type, body, status, sent_by) VALUES ($1, $2, 'out', 'text', 'x', 'sending', $3)`,
      [ana.tenantId, conv.id, ana.userId]))).rejects.toThrow();
    const upd = await t.db.withAuth(asAna, (c) => c.query('UPDATE wa_conversations SET assigned_to = $2 WHERE id = $1', [conv.id, ana.userId]));
    expect(upd.rowCount).toBe(0);
    const row = (await t.db.platform.query('SELECT assigned_to FROM wa_conversations WHERE id = $1', [conv.id])).rows[0];
    expect(row.assigned_to).toBeNull();
  });

  it('gerente transfere (com o lead) e acompanha em Outros; concluídos ficam na caixa Concluídos', async () => {
    const { s, ana, bia, mgr, pn } = await setup();
    await waInbound(pn, '5511966666666', 'Oi');
    const conv = (await box(mgr, 'novos'))[0];
    const tr = await call(t.app, mgr, 'PATCH', `/api/whatsapp/conversations/${conv.id}`, { assignedTo: bia.userId, moveLead: true });
    expect(tr.statusCode, tr.body).toBe(200);
    expect((await leadOf(conv.lead_id)).owner_id).toBe(bia.userId);
    expect((await box(mgr, 'outros')).map((c) => c.assigned_name)).toEqual([expect.any(String)]);
    expect(await counts(mgr)).toMatchObject({ novos: 0, outros: 1, outros_unread: 1 });
    expect((await box(bia, 'meus')).map((c) => c.id)).toEqual([conv.id]);

    // transferir sem o lead mantém o dono do lead
    await call(t.app, mgr, 'PATCH', `/api/whatsapp/conversations/${conv.id}`, { assignedTo: ana.userId });
    expect((await leadOf(conv.lead_id)).owner_id).toBe(bia.userId);
    expect((await box(ana, 'meus')).map((c) => c.id)).toEqual([conv.id]);

    expect((await call(t.app, ana, 'PATCH', `/api/whatsapp/conversations/${conv.id}`, { status: 'closed' })).statusCode).toBe(200);
    expect(await box(ana, 'meus')).toHaveLength(0);
    expect((await box(ana, 'concluidos')).map((c) => c.id)).toEqual([conv.id]);
    expect(await box(bia, 'concluidos')).toHaveLength(0);
    expect((await box(s, 'concluidos'))[0]).toMatchObject({ id: conv.id, assigned_to: ana.userId });
    const aud = await t.db.platform.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'whatsapp.conversation_transferred' AND target_id = $1`, [conv.id]);
    expect(aud.rows[0].n).toBe(2);
  });

  it('ordenar (mais recentes / mais antigos primeiro) e só não lidas', async () => {
    const { s, ana, pn } = await setup();
    await waInbound(pn, '5511966667771', 'primeiro', 300);
    await waInbound(pn, '5511966667772', 'segundo', 100);
    await waInbound(pn, '5511966667773', 'terceiro', 10);
    expect((await box(ana, 'novos')).map((c) => c.last_message_preview)).toEqual(['terceiro', 'segundo', 'primeiro']);
    expect((await box(ana, 'novos', '&sort=oldest')).map((c) => c.last_message_preview)).toEqual(['primeiro', 'segundo', 'terceiro']);
    const ids = await box(s, 'novos');
    await call(t.app, s, 'POST', `/api/whatsapp/conversations/${ids[0].id}/read`); // gerente lê uma
    expect((await box(ana, 'novos', '&unread=true')).map((c) => c.last_message_preview)).toEqual(['segundo', 'primeiro']);
  });

  it('vendedor abre conversa do PRÓPRIO lead que estava em Novos: passa a ser dele', async () => {
    const { s, ana, pn } = await setup();
    const lead = await createLead(t.app, s, { name: 'Lead da Ana', phone: '(11) 96666-8888', ownerId: ana.userId });
    await waInbound(pn, '5511966668888', 'Oi');
    const conv = (await box(s, 'outros'))[0];
    await call(t.app, s, 'PATCH', `/api/whatsapp/conversations/${conv.id}`, { assignedTo: null });
    const r = await call(t.app, ana, 'POST', '/api/whatsapp/conversations/open', { leadId: lead.id });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().conversationId).toBe(conv.id);
    expect((await box(ana, 'meus')).map((c) => c.id)).toEqual([conv.id]);
  });

  it('Novo atendimento pelo número: liga ao lead dele; número de lead/cliente de outro vendedor é recusado', async () => {
    const { s, ana, bia, mgr } = await setup();
    await connectWa(s);
    const lead = await createLead(t.app, s, { name: 'Lead da Ana', phone: '(21) 97777-1111', ownerId: ana.userId });
    await t.db.platform.query(
      `INSERT INTO customers (tenant_id, name, phone, owner_id) VALUES ($1, 'Cliente da Bia', '+55 (21) 97777-2222', $2)`, [s.tenantId, bia.userId]);
    const open = (v: Session, phone: string, name?: string) => call(t.app, v, 'POST', '/api/whatsapp/conversations/open', { phone, ...(name ? { name } : {}) });

    // o número do próprio lead: conversa ligada ao lead, na carteira dela
    const r1 = await open(ana, '21 97777-1111');
    expect(r1.statusCode, r1.body).toBe(200);
    const d1 = (await call(t.app, ana, 'GET', `/api/whatsapp/conversations/${r1.json().conversationId}`)).json();
    expect(d1).toMatchObject({ lead_id: lead.id, assigned_to: ana.userId, phone: '5521977771111' });

    // número do lead da Ana ou do cliente da Bia: o outro vendedor não abre
    for (const [v, phone] of [[bia, '(21) 97777-1111'], [ana, '21977772222'], [ana, '+55 21 97777-2222']] as const) {
      const r = await open(v, phone);
      expect(r.statusCode, phone).toBe(409);
      expect(r.json().error).toBe('lead_owned');
    }
    // número novo: conversa sem lead, com o nome informado, de quem abriu
    const r2 = await open(bia, '(31) 98888-0000', 'Fulano');
    expect(r2.statusCode).toBe(200);
    expect((await box(bia, 'meus')).map((c) => [c.phone, c.contact_name, c.lead_id])).toEqual([['5531988880000', 'Fulano', null]]);
    // inválido
    expect((await open(bia, '123456789')).statusCode).toBe(422);
    // o gerente pode abrir qualquer um; a conversa vai para o dono do lead
    const r3 = await open(mgr, '21977771111');
    expect(r3.json().conversationId).toBe(r1.json().conversationId);
  });
});
