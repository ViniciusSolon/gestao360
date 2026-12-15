import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';
import { menuChoice, menuText } from '../src/messaging/whatsapp-inbox.js';

const APP_SECRET = 'meta-app-secret-' + 'm'.repeat(24);
let t: TestCtx;
beforeAll(async () => { t = await createTestApp({ WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: 'verifica-' + 'm'.repeat(20) }); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.messaging.sent.length = 0; });

let pnSeq = 0;
let msgSeq = 0;
async function connectWa(s: Session) {
  const phoneNumberId = `40922222${String(++pnSeq).padStart(4, '0')}`;
  expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId, accessToken: 'EAAG-segredo-meta-999999' })).statusCode).toBe(200);
  return phoneNumberId;
}
async function waInbound(pn: string, from: string, text: string, secondsAgo = 0) {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '5511900000000', phone_number_id: pn },
    contacts: [{ wa_id: from, profile: { name: `Cliente ${from.slice(-4)}` } }],
    messages: [{ from, id: `wamid.MNU${++msgSeq}`, timestamp: String(Math.floor(Date.now() / 1000) - secondsAgo), type: 'text', text: { body: text } }] } }] }] });
  const sig = `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;
  const r = await t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: raw });
  expect(r.statusCode, r.body).toBe(200);
  await drainJobs(t.deps);
}

const autos = async (tenantId: string) =>
  (await t.db.platform.query(`SELECT body, auto, status FROM wa_messages WHERE tenant_id = $1 AND direction = 'out' ORDER BY id`, [tenantId])).rows;
const convOf = async (tenantId: string, phone: string) =>
  (await t.db.platform.query(`SELECT c.*, l.owner_id AS lead_owner FROM wa_conversations c LEFT JOIN leads l ON l.id = c.lead_id WHERE c.tenant_id = $1 AND c.phone = $2`, [tenantId, phone])).rows[0];

async function setupMenu() {
  const s = await signup(t.app, { planCode: 'pro' });
  const ana = await addMember(t.app, s, 'seller');
  const bia = await addMember(t.app, s, 'seller');
  const pn = await connectWa(s);
  pns.set(s.tenantId, pn);
  const vip = (await call(t.app, s, 'POST', '/api/tags', { name: 'Suporte', color: '#2563eb' })).json();
  const r = await call(t.app, s, 'PUT', '/api/whatsapp/menu', {
    enabled: true, greeting: 'Olá! Escolha:',
    options: [
      { label: 'Comprar', target: 'user', userId: ana.userId, reply: 'Já te passo para a Ana!' },
      { label: 'Suporte', target: 'novos', tagId: vip.id },
      { label: 'Financeiro', target: 'rotation' },
    ],
  });
  expect(r.statusCode, r.body).toBe(200);
  return { s, ana, bia, pn, vip };
}

describe('Menu automático: texto e leitura da resposta', () => {
  it('monta o texto e entende o número', () => {
    expect(menuText('Olá!', [{ position: 1, label: 'Vendas' }, { position: 2, label: 'Suporte' }])).toBe('Olá!\n\n1 - Vendas\n2 - Suporte');
    expect(menuChoice('2')).toBe(2);
    expect(menuChoice(' 2) ')).toBe(2);
    expect(menuChoice('opção 3')).toBe(3);
    expect(menuChoice('1 - vendas')).toBe(1);
    expect(menuChoice('quero comprar')).toBeNull();
    expect(menuChoice('12')).toBeNull();
    expect(menuChoice('2026 foi bom')).toBeNull();
    expect(menuChoice(null)).toBeNull();
  });
});

describe('Menu automático', () => {
  it('gerente configura; vendedor não; validações', async () => {
    const { s, ana } = await setupMenu();
    const m = (await call(t.app, s, 'GET', '/api/whatsapp/menu')).json();
    expect(m.options.map((o: any) => [o.position, o.label, o.target])).toEqual([[1, 'Comprar', 'user'], [2, 'Suporte', 'novos'], [3, 'Financeiro', 'rotation']]);
    expect((await call(t.app, ana, 'GET', '/api/whatsapp/menu')).statusCode).toBe(403);
    expect((await call(t.app, ana, 'PUT', '/api/whatsapp/menu', { enabled: false, greeting: 'x', options: [] })).statusCode).toBe(403);
    expect((await call(t.app, s, 'PUT', '/api/whatsapp/menu', { enabled: true, greeting: 'x', options: [] })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/whatsapp/menu', { enabled: true, greeting: 'x', options: [{ label: 'A', target: 'user' }] })).statusCode).toBe(400);
    const other = await signup(t.app);
    const otherUser = (await call(t.app, other, 'GET', '/api/auth/me')).json().user.id;
    expect((await call(t.app, s, 'PUT', '/api/whatsapp/menu', { enabled: true, greeting: 'x', options: [{ label: 'A', target: 'user', userId: otherUser }] })).json().error).toBe('invalid_user');
  });

  it('contato novo recebe o menu e fica sem responsável; "1" vai para o vendedor escolhido com o lead', async () => {
    const { s, ana } = await setupMenu();
    await waInbound(pn0(s), '5511977770001', 'Oi');
    let conv = await convOf(s.tenantId, '5511977770001');
    expect(conv).toMatchObject({ assigned_to: null, menu_state: 'pending', lead_owner: null });
    expect(await autos(s.tenantId)).toEqual([{ body: 'Olá! Escolha:\n\n1 - Comprar\n2 - Suporte\n3 - Financeiro', auto: 'menu', status: 'sent' }]);
    await waInbound(pn0(s), '5511977770001', '1');
    conv = await convOf(s.tenantId, '5511977770001');
    expect(conv).toMatchObject({ assigned_to: ana.userId, menu_state: 'done', lead_owner: ana.userId });
    expect((await autos(s.tenantId)).at(-1)).toEqual({ body: 'Já te passo para a Ana!', auto: 'menu', status: 'sent' });
    // depois de resolvido, o menu não volta
    await waInbound(pn0(s), '5511977770001', '2');
    expect(await autos(s.tenantId)).toHaveLength(2);
    expect((await convOf(s.tenantId, '5511977770001')).assigned_to).toBe(ana.userId);
  });

  it('"2" fica em Novos com etiqueta; resposta errada lembra uma vez e depois desiste', async () => {
    const { s, vip } = await setupMenu();
    await waInbound(pn0(s), '5511977770002', 'Oi');
    await waInbound(pn0(s), '5511977770002', '2');
    const conv = await convOf(s.tenantId, '5511977770002');
    expect(conv).toMatchObject({ assigned_to: null, menu_state: 'done' });
    const tags = (await t.db.platform.query('SELECT tag_id FROM lead_tags WHERE lead_id = $1', [conv.lead_id])).rows;
    expect(tags).toEqual([{ tag_id: vip.id }]);
    // outro contato responde errado duas vezes
    await waInbound(pn0(s), '5511977770003', 'Oi');
    await waInbound(pn0(s), '5511977770003', 'quero falar com alguém');
    expect((await convOf(s.tenantId, '5511977770003')).menu_state).toBe('retry');
    expect((await autos(s.tenantId)).at(-1).body).toMatch(/^Não entendi\. Responda só com o número de uma das opções:\n\n1 - Comprar/);
    const before = (await autos(s.tenantId)).length;
    await waInbound(pn0(s), '5511977770003', 'alô??');
    expect(await autos(s.tenantId)).toHaveLength(before);
    expect(await convOf(s.tenantId, '5511977770003')).toMatchObject({ menu_state: 'done', assigned_to: null });
  });

  it('"3" usa o rodízio; vendedor que assume no meio tira o menu; lead que já tem dono não recebe menu', async () => {
    const { s, ana, bia } = await setupMenu();
    await waInbound(pn0(s), '5511977770004', 'Oi');
    await waInbound(pn0(s), '5511977770004', '3');
    const c4 = await convOf(s.tenantId, '5511977770004');
    expect([ana.userId, bia.userId]).toContain(c4.assigned_to);
    // vendedor assume antes de o cliente escolher
    await waInbound(pn0(s), '5511977770005', 'Oi');
    const c5 = await convOf(s.tenantId, '5511977770005');
    expect((await call(t.app, bia, 'POST', `/api/whatsapp/conversations/${c5.id}/claim`)).statusCode).toBe(200);
    const n = (await autos(s.tenantId)).length;
    await waInbound(pn0(s), '5511977770005', '1');
    expect(await autos(s.tenantId)).toHaveLength(n);
    expect(await convOf(s.tenantId, '5511977770005')).toMatchObject({ assigned_to: bia.userId, menu_state: 'done' });
    // número de lead que já tem vendedor: vai direto para ele, sem menu
    await call(t.app, ana, 'POST', '/api/leads', { name: 'Cliente da Ana', phone: '5511977770006' });
    await waInbound(pn0(s), '5511977770006', 'Oi');
    expect(await convOf(s.tenantId, '5511977770006')).toMatchObject({ assigned_to: ana.userId, menu_state: null });
    expect(await autos(s.tenantId)).toHaveLength(n);
  });

  it('desligado: nada muda (rodízio normal, sem mensagem)', async () => {
    const { s } = await setupMenu();
    const m = (await call(t.app, s, 'GET', '/api/whatsapp/menu')).json();
    expect((await call(t.app, s, 'PUT', '/api/whatsapp/menu', { ...m, enabled: false })).statusCode).toBe(200);
    await waInbound(pn0(s), '5511977770007', 'Oi');
    expect((await convOf(s.tenantId, '5511977770007')).menu_state).toBeNull();
    expect((await convOf(s.tenantId, '5511977770007')).assigned_to).not.toBeNull();
    expect(await autos(s.tenantId)).toEqual([]);
  });
});

const pns = new Map<string, string>();
function pn0(s: Session) { return pns.get(s.tenantId)!; }
