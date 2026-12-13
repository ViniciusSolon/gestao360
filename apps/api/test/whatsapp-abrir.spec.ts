import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const connect = async (s: Session) =>
  expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId: '109876543210', accessToken: 'EAAG-segredo-meta-999999' })).statusCode).toBe(200);
const open = (s: Session, body: object) => call(t.app, s, 'POST', '/api/whatsapp/conversations/open', body);
const convs = async (tenantId: string) =>
  (await t.db.platform.query('SELECT id, phone, lead_id, assigned_to, contact_name FROM wa_conversations WHERE tenant_id = $1', [tenantId])).rows;

describe('Botão de WhatsApp → conversa no Atendimento', () => {
  it('quando o WhatsApp da empresa não está conectado, então explica e não cria nada', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s, { phone: '(21) 96925-2843' });
    const r = await open(s, { leadId: lead.id });
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toBe('channel_not_configured');
    expect(await convs(s.tenantId)).toHaveLength(0);
  });

  it('quando abre pelo lead, então cria a conversa uma vez só, ligada ao lead e com o vendedor', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await connect(s);
    const seller = await addMember(t.app, s, 'seller');
    const lead = await createLead(t.app, seller, { name: 'Maria', phone: '+55 (21) 96925-2843' });
    const a = await open(seller, { leadId: lead.id });
    expect(a.statusCode, a.body).toBe(200);
    const b = await open(seller, { leadId: lead.id });
    expect(b.json().conversationId).toBe(a.json().conversationId);
    const list = await convs(s.tenantId);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ lead_id: lead.id, assigned_to: seller.userId, contact_name: 'Maria' });
    // e aparece no Atendimento do vendedor
    const mine = (await call(t.app, seller, 'GET', '/api/whatsapp/conversations')).json();
    expect(mine.map((c: any) => c.id)).toEqual([a.json().conversationId]);
  });

  it('quando o gerente abre, então a conversa fica com o dono do lead', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await connect(s);
    const seller = await addMember(t.app, s, 'seller');
    const lead = await createLead(t.app, seller, { phone: '21969252843' });
    expect((await open(s, { leadId: lead.id })).statusCode).toBe(200);
    expect((await convs(s.tenantId))[0].assigned_to).toBe(seller.userId);
  });

  it('quando o lead não tem celular válido, então 422', async () => {
    const s = await signup(t.app);
    await connect(s);
    const lead = await createLead(t.app, s, { phone: '123' });
    expect((await open(s, { leadId: lead.id })).json().error).toBe('missing_phone');
  });

  it('quando o vendedor tenta abrir lead de outro vendedor, então 404; se a conversa já é de outro, 409', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await connect(s);
    const a = await addMember(t.app, s, 'seller');
    const b = await addMember(t.app, s, 'seller');
    const leadA = await createLead(t.app, a, { phone: '21969252843' });
    expect((await open(b, { leadId: leadA.id })).statusCode).toBe(404);
    expect((await open(a, { leadId: leadA.id })).statusCode).toBe(200);
    const leadB = await createLead(t.app, b, { phone: '(21) 96925-2843' }); // mesmo número, lead do B
    const r = await open(b, { leadId: leadB.id });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('conversation_taken');
  });

  it('quando abre pela carteira, então usa o telefone do cliente', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await connect(s);
    const cu = (await call(t.app, s, 'POST', '/api/carteira/customers', { name: 'Padaria Sol', phone: '(11) 98888-7777' })).json();
    const r = await open(s, { customerId: cu.id });
    expect(r.statusCode, r.body).toBe(200);
    expect((await convs(s.tenantId))[0]).toMatchObject({ phone: '5511988887777', contact_name: 'Padaria Sol', assigned_to: s.userId });
    expect((await open(s, { customerId: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404);
  });
});

describe('Editar cadastro do lead', () => {
  it('quando edita empresa, CNPJ, e-mail, telefone, fonte e valor, então grava e registra no histórico', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s, { name: 'Lead WA', company: undefined, channel: 'whatsapp', valueCents: 0, phone: '+55 (21) 96925-2843' });
    const r = await call(t.app, s, 'PATCH', `/api/leads/${lead.id}`, {
      company: 'Metalúrgica Sul', cnpj: '11.222.333/0001-81', email: 'Compras@Sul.com.br', phone: '(21) 3333-4444', channel: 'indicacao', valueCents: 150000,
    });
    expect(r.statusCode, r.body).toBe(200);
    const d = (await call(t.app, s, 'GET', `/api/leads/${lead.id}`)).json();
    expect(d).toMatchObject({ company: 'Metalúrgica Sul', cnpj: '11222333000181', email: 'compras@sul.com.br', phone: '(21) 3333-4444', channel: 'indicacao' });
    expect(Number(d.value_cents)).toBe(150000);
    expect(d.events.some((e: any) => e.type === 'updated')).toBe(true);
    expect((await call(t.app, s, 'PATCH', `/api/leads/${lead.id}`, { cnpj: '11.222.333/0001-00' })).statusCode).toBe(400);
  });
});
