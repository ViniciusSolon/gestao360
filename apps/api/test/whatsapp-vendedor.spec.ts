import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';

const APP_SECRET = 'meta-app-secret-' + 'v'.repeat(24);
const EVO_KEY = 'evo-global-key-' + 'v'.repeat(30);
let t: TestCtx;
beforeAll(async () => {
  t = await createTestApp({ WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: 'verifica-' + 'v'.repeat(20), EVOLUTION_API_KEY: EVO_KEY });
});
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.messaging.sent.length = 0; t.messaging.evoInstances.clear(); });

let pnSeq = 0;
let msgSeq = 0;
const newPn = () => `50944444${String(++pnSeq).padStart(4, '0')}`;
const TOKEN = 'EAAG-segredo-meta-vendedor-1';

async function waInbound(pn: string, from: string, text: string) {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '5511900000000', phone_number_id: pn },
    contacts: [{ wa_id: from, profile: { name: `Cliente ${from.slice(-4)}` } }],
    messages: [{ from, id: `wamid.VEND${++msgSeq}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }] }] });
  const sig = `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;
  const r = await t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: raw });
  expect(r.statusCode, r.body).toBe(200);
  await drainJobs(t.deps);
}
const add = (s: Session, body: object) => call(t.app, s, 'POST', '/api/whatsapp/numbers', body);
const list = async (s: Session) => (await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json() as any[];
const convOf = async (tenantId: string, phone: string) =>
  (await t.db.platform.query(`SELECT id, number_id, assigned_to, menu_state FROM wa_conversations WHERE tenant_id = $1 AND phone = $2`, [tenantId, phone])).rows[0];

/** Empresa com número principal + vendedora Ana com o número dela + vendedor Beto. */
async function setup() {
  const s = await signup(t.app, { planCode: 'pro' });
  const ana = await addMember(t.app, s, 'seller');
  const beto = await addMember(t.app, s, 'seller');
  const mgr = await addMember(t.app, s, 'manager');
  const pnCo = newPn();
  const pnAna = newPn();
  const co = (await add(s, { label: 'Empresa', phoneNumberId: pnCo, accessToken: TOKEN })).json();
  const r = await add(s, { label: 'Ana', phoneNumberId: pnAna, accessToken: TOKEN, ownerUserId: ana.userId });
  expect(r.statusCode, r.body).toBe(201);
  return { s, ana, beto, mgr, co, anaNum: r.json(), pnCo, pnAna };
}

describe('WhatsApp do vendedor', () => {
  it('administrador vincula ao vendedor; cada vendedor enxerga só os números da empresa e os dele', async () => {
    const { s, ana, beto, co, anaNum } = await setup();
    expect(anaNum).toMatchObject({ owner_user_id: ana.userId, is_default: false });
    expect(anaNum.owner_name).toBeTruthy();
    expect((await list(s)).map((n) => n.label)).toEqual(['Empresa', 'Ana']);
    expect((await list(ana)).map((n) => n.label)).toEqual(['Empresa', 'Ana']);
    expect((await list(beto)).map((n) => n.label)).toEqual(['Empresa']);
    // número de vendedor não vira principal, e o principal não vira de vendedor
    expect((await call(t.app, s, 'POST', `/api/whatsapp/numbers/${anaNum.id}/default`)).json().error).toBe('seller_number');
    expect((await call(t.app, s, 'PATCH', `/api/whatsapp/numbers/${co.id}`, { ownerUserId: ana.userId })).json().error).toBe('default_number');
    // vendedor mexe no dele, não no da empresa nem no do outro; e não muda o dono
    expect((await call(t.app, ana, 'PATCH', `/api/whatsapp/numbers/${anaNum.id}`, { label: 'Ana Vendas' })).statusCode).toBe(200);
    expect((await call(t.app, ana, 'PATCH', `/api/whatsapp/numbers/${co.id}`, { label: 'x' })).statusCode).toBe(403);
    expect((await call(t.app, beto, 'PATCH', `/api/whatsapp/numbers/${anaNum.id}`, { label: 'x' })).statusCode).toBe(404);
    expect((await call(t.app, beto, 'POST', `/api/whatsapp/numbers/${anaNum.id}/disconnect`)).statusCode).toBe(404);
    expect((await call(t.app, ana, 'PATCH', `/api/whatsapp/numbers/${anaNum.id}`, { ownerUserId: beto.userId })).statusCode).toBe(403);
    // o banco também barra (não só a API): Beto não enxerga nem altera o número da Ana
    const asBeto = await t.db.withAuth({ tenantId: s.tenantId, userId: beto.userId, role: 'seller' } as any, async (c) => ({
      sel: (await c.query('SELECT 1 FROM wa_numbers WHERE id = $1', [anaNum.id])).rowCount,
      upd: (await c.query(`UPDATE wa_numbers SET label = 'invadido' WHERE id = $1`, [anaNum.id])).rowCount,
    }));
    expect(asBeto).toEqual({ sel: 0, upd: 0 });
    // campanhas continuam só no número da empresa
    const ch = (await call(t.app, s, 'GET', '/api/channels')).json().find((x: any) => x.channel === 'whatsapp');
    expect(ch.settings.phoneNumberId).toBe(co.phone_number_id);
  });

  it('mensagem no número da Ana cai com ela; outro vendedor não vê; gestor vê e não passa para outro vendedor', async () => {
    const { s, ana, beto, mgr, pnAna } = await setup();
    // menu automático ligado na empresa: mesmo assim o número da Ana não passa pelo menu
    const menu = await call(t.app, s, 'PUT', '/api/whatsapp/menu', { enabled: true, greeting: 'Olá! Escolha:', options: [{ label: 'Financeiro', target: 'rotation' }] });
    expect(menu.statusCode, menu.body).toBe(200);
    await waInbound(pnAna, '5511977770001', 'Oi Ana');
    const conv = await convOf(s.tenantId, '5511977770001');
    expect(conv.assigned_to).toBe(ana.userId); // sem rodízio e sem menu
    expect(conv.menu_state).toBeNull();
    const lead = (await t.db.platform.query('SELECT owner_id FROM leads l JOIN wa_conversations w ON w.lead_id = l.id WHERE w.id = $1', [conv.id])).rows[0];
    expect(lead.owner_id).toBe(ana.userId);

    expect((await call(t.app, ana, 'GET', `/api/whatsapp/conversations/${conv.id}`)).statusCode).toBe(200);
    expect((await call(t.app, beto, 'GET', `/api/whatsapp/conversations/${conv.id}`)).statusCode).toBe(404);
    expect((await call(t.app, beto, 'GET', '/api/whatsapp/conversations')).json()).toHaveLength(0);
    expect((await call(t.app, mgr, 'GET', `/api/whatsapp/conversations/${conv.id}`)).statusCode).toBe(200);
    expect((await call(t.app, s, 'GET', `/api/whatsapp/conversations/${conv.id}`)).statusCode).toBe(200);

    // transferir: para outro vendedor não; para o gestor sim
    const toBeto = await call(t.app, mgr, 'PATCH', `/api/whatsapp/conversations/${conv.id}`, { assignedTo: beto.userId });
    expect(toBeto.json().error).toBe('seller_number');
    expect((await call(t.app, mgr, 'PATCH', `/api/whatsapp/conversations/${conv.id}`, { assignedTo: mgr.userId })).statusCode).toBe(200);
    expect((await call(t.app, mgr, 'POST', `/api/whatsapp/conversations/${conv.id}/messages`, { text: 'Gestor respondendo' })).statusCode).toBe(201);
    // devolvida sem responsável: nem assim aparece para o Beto
    await call(t.app, mgr, 'PATCH', `/api/whatsapp/conversations/${conv.id}`, { assignedTo: null });
    expect((await call(t.app, beto, 'GET', '/api/whatsapp/conversations?box=novos')).json()).toHaveLength(0);
    expect((await call(t.app, ana, 'GET', '/api/whatsapp/conversations?box=novos')).json()).toHaveLength(1);

    // número da empresa continua como antes (rodízio para qualquer vendedor)
  });

  it('vendedor abre conversa pelo próprio número', async () => {
    const { s, ana, beto, anaNum, co } = await setup();
    const a = await call(t.app, ana, 'POST', '/api/whatsapp/conversations/open', { phone: '11966665555' });
    expect(a.statusCode, a.body).toBeLessThan(300);
    expect((await convOf(s.tenantId, '5511966665555')).number_id).toBe(anaNum.id);
    // sem número próprio: o da empresa
    await call(t.app, beto, 'POST', '/api/whatsapp/conversations/open', { phone: '11955554444' });
    expect((await convOf(s.tenantId, '5511955554444')).number_id).toBe(co.id);
    // e não consegue escolher o número da Ana
    expect((await call(t.app, beto, 'POST', '/api/whatsapp/conversations/open', { phone: '11944443333', numberId: anaNum.id })).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('QR Code não oficial: vendedor só depois que o dono libera, aceitando o risco', async () => {
    const { s, ana, beto } = await setup();
    const body = { label: 'Celular da Ana', acceptRisk: true };
    expect((await call(t.app, ana, 'POST', '/api/whatsapp/numbers/unofficial', body)).statusCode).toBe(403);
    expect((await call(t.app, ana, 'GET', '/api/whatsapp/meta-signup')).json()).toMatchObject({ unofficialSellers: false, unofficialAllowed: false });
    // só o dono libera, e precisa aceitar o risco
    const admin = await addMember(t.app, s, 'admin');
    expect((await call(t.app, admin, 'PUT', '/api/whatsapp/unofficial-policy', { allowSellers: true, acceptRisk: true })).statusCode).toBe(403);
    expect((await call(t.app, s, 'PUT', '/api/whatsapp/unofficial-policy', { allowSellers: true })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/whatsapp/unofficial-policy', { allowSellers: true, acceptRisk: true })).statusCode).toBe(200);
    expect((await call(t.app, ana, 'GET', '/api/whatsapp/meta-signup')).json()).toMatchObject({ unofficialSellers: true, unofficialAllowed: true });
    // vendedor cria o dele; não cria para outro
    expect((await call(t.app, ana, 'POST', '/api/whatsapp/numbers/unofficial', { ...body, ownerUserId: beto.userId })).statusCode).toBe(403);
    const r = await call(t.app, ana, 'POST', '/api/whatsapp/numbers/unofficial', body);
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ owner_user_id: ana.userId, is_default: false, provider: 'evolution' });
    expect((await list(beto)).some((n) => n.provider === 'evolution')).toBe(false);
    expect((await call(t.app, ana, 'GET', `/api/whatsapp/numbers/${r.json().id}/qr`)).statusCode).toBe(200);
    expect((await call(t.app, beto, 'GET', `/api/whatsapp/numbers/${r.json().id}/qr`)).statusCode).toBe(404);
    const aud = (await t.db.platform.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND action LIKE 'whatsapp.unofficial%' ORDER BY id`, [s.tenantId])).rows.map((x) => x.action);
    expect(aud).toEqual(['whatsapp.unofficial_sellers_allowed', 'whatsapp.unofficial_risk_accepted']);
    // dono bloqueia de novo
    await call(t.app, s, 'PUT', '/api/whatsapp/unofficial-policy', { allowSellers: false });
    expect((await call(t.app, ana, 'POST', '/api/whatsapp/numbers/unofficial', body)).statusCode).toBe(403);
  });

  it('vendedor desativado: número volta para a empresa desconectado e as conversas ficam com quem desativou', async () => {
    const { s, ana, beto, anaNum, pnAna } = await setup();
    await waInbound(pnAna, '5511977770002', 'Oi');
    const conv = await convOf(s.tenantId, '5511977770002');
    expect(conv.assigned_to).toBe(ana.userId);
    const r = await call(t.app, s, 'PATCH', `/api/users/${ana.userId}`, { status: 'inactive' });
    expect(r.statusCode, r.body).toBe(200);
    const n = (await list(s)).find((x) => x.id === anaNum.id);
    expect(n).toMatchObject({ owner_user_id: null, connected: false });
    expect((await convOf(s.tenantId, '5511977770002')).assigned_to).toBe(s.userId);
    expect((await call(t.app, beto, 'GET', `/api/whatsapp/conversations/${conv.id}`)).statusCode).toBe(404);
  });
});
