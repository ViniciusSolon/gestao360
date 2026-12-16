import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';

const APP_SECRET = 'meta-app-secret-' + 'n'.repeat(24);
let t: TestCtx;
beforeAll(async () => { t = await createTestApp({ WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: 'verifica-' + 'n'.repeat(20) }); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.messaging.sent.length = 0; });

let pnSeq = 0;
let msgSeq = 0;
const newPn = () => `50933333${String(++pnSeq).padStart(4, '0')}`;
const TOKEN = 'EAAG-segredo-meta-123456';

async function waInbound(pn: string, from: string, text: string) {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '5511900000000', phone_number_id: pn },
    contacts: [{ wa_id: from, profile: { name: `Cliente ${from.slice(-4)}` } }],
    messages: [{ from, id: `wamid.NUM${++msgSeq}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }] }] });
  const sig = `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;
  const r = await t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: raw });
  expect(r.statusCode, r.body).toBe(200);
  await drainJobs(t.deps);
}
const add = (s: Session, body: object) => call(t.app, s, 'POST', '/api/whatsapp/numbers', body);
const list = async (s: Session) => (await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json();
const convs = async (tenantId: string, phone: string) =>
  (await t.db.platform.query(`SELECT id, number_id FROM wa_conversations WHERE tenant_id = $1 AND phone = $2 ORDER BY created_at`, [tenantId, phone])).rows;

describe('Vários números de WhatsApp', () => {
  it('cadastra, lista sem segredo, principal, desconecta e remove', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    const pn1 = newPn();
    const pn2 = newPn();
    const a = await add(s, { label: 'Vendas', phoneNumberId: pn1, accessToken: TOKEN });
    expect(a.statusCode, a.body).toBe(201);
    expect(a.json().is_default).toBe(true); // o primeiro vira principal
    expect(a.body).not.toContain(TOKEN);
    const b = await add(s, { label: 'Suporte', phoneNumberId: pn2, accessToken: TOKEN });
    expect(b.statusCode, b.body).toBe(201);
    expect(b.json().is_default).toBe(false);
    expect((await add(s, { phoneNumberId: pn2, accessToken: TOKEN })).json().error).toBe('number_exists');
    // vendedor vê a lista (para escolher por onde falar), mas não cadastra
    expect((await add(seller, { phoneNumberId: newPn(), accessToken: TOKEN })).statusCode).toBe(403);
    const l = await list(seller);
    expect(l.map((n: any) => [n.label, n.is_default])).toEqual([['Vendas', true], ['Suporte', false]]);
    expect(JSON.stringify(l)).not.toContain(TOKEN);
    expect(JSON.stringify(l)).not.toContain('secret_enc');
    // conferência na Meta guardou número e qualidade
    expect(l[0].quality).toBe('GREEN');
    expect(l[0].verified_name).toBe('Empresa Teste');

    // troca o principal
    expect((await call(t.app, s, 'POST', `/api/whatsapp/numbers/${b.json().id}/default`)).statusCode).toBe(200);
    expect((await list(s)).find((n: any) => n.is_default).id).toBe(b.json().id);
    // o canal "WhatsApp" antigo passa a mostrar o principal
    const ch = (await call(t.app, s, 'GET', '/api/channels')).json();
    expect(JSON.stringify(ch)).toContain(pn2);

    // desconectar mantém o número (histórico) mas sem token
    expect((await call(t.app, s, 'POST', `/api/whatsapp/numbers/${a.json().id}/disconnect`)).statusCode).toBe(200);
    const after = (await list(s)).find((n: any) => n.id === a.json().id);
    expect(after.connected).toBe(false);
    expect((await call(t.app, s, 'POST', `/api/whatsapp/numbers/${a.json().id}/default`)).json().error).toBe('number_disconnected');
    // reconectar com token novo
    expect((await call(t.app, s, 'PATCH', `/api/whatsapp/numbers/${a.json().id}`, { accessToken: 'EAAG-outro-token-654321' })).statusCode).toBe(200);
    expect((await list(s)).find((n: any) => n.id === a.json().id).connected).toBe(true);

    // remove só sem conversas
    await waInbound(pn1, '5511977770001', 'oi');
    expect((await call(t.app, s, 'DELETE', `/api/whatsapp/numbers/${a.json().id}`)).json().error).toBe('number_has_conversations');
    const c = await add(s, { phoneNumberId: newPn(), accessToken: TOKEN });
    expect((await call(t.app, s, 'DELETE', `/api/whatsapp/numbers/${c.json().id}`)).statusCode).toBe(200);
    expect((await list(s)).length).toBe(2);

    const actions = (await t.db.platform.query(`SELECT action, metadata::text AS m FROM audit_log WHERE tenant_id = $1 AND action LIKE 'whatsapp.number%'`, [s.tenantId])).rows;
    expect(actions.length).toBeGreaterThanOrEqual(5);
    expect(actions.map((x: any) => x.m).join(' ')).not.toContain('EAAG');
  });

  it('token recusado pela Meta fica registrado no cartão', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const r = await add(s, { phoneNumberId: newPn(), accessToken: 'EAAG-token-invalido-000' });
    expect(r.statusCode).toBe(201);
    const n = (await list(s))[0];
    expect(n.check_error).toBeTruthy();
    expect(n.quality).not.toBe('GREEN');
  });

  it('o mesmo número não pode estar conectado em duas empresas', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const other = await signup(t.app, { planCode: 'pro' });
    const pn = newPn();
    expect((await add(s, { phoneNumberId: pn, accessToken: TOKEN })).statusCode).toBe(201);
    expect((await add(other, { phoneNumberId: pn, accessToken: TOKEN })).json().error).toBe('number_in_use');
    // a outra empresa não enxerga os números desta
    expect(await list(other)).toEqual([]);
  });

  it('cada número tem suas conversas e a resposta sai pelo mesmo número', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const pn1 = newPn();
    const pn2 = newPn();
    // o primeiro pelo caminho antigo (Canais › WhatsApp), o segundo pelo novo
    expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId: pn1, accessToken: TOKEN })).statusCode).toBe(200);
    const n2 = (await add(s, { label: 'Suporte', phoneNumberId: pn2, accessToken: TOKEN })).json();
    const phone = '5511966660001';
    await waInbound(pn1, phone, 'oi pelo vendas');
    await waInbound(pn2, phone, 'oi pelo suporte');
    await waInbound(pn2, phone, 'de novo');
    const cs = await convs(s.tenantId, phone);
    expect(cs.length).toBe(2);
    const c2 = cs.find((x: any) => x.number_id === n2.id);
    expect(c2).toBeTruthy();

    const l = (await call(t.app, s, 'GET', `/api/whatsapp/conversations?number=${n2.id}`)).json();
    const items = l.items ?? l;
    expect(items.map((x: any) => x.id)).toEqual([c2.id]);
    expect(items[0].number_name).toBe('Suporte');

    const r = await call(t.app, s, 'POST', `/api/whatsapp/conversations/${c2.id}/messages`, { text: 'Resposta do suporte' });
    expect(r.statusCode, r.body).toBeLessThan(300);
    const out = t.messaging.sent.filter((x) => x.channel === 'whatsapp');
    expect(out.at(-1)!.from).toBe(pn2);

    // número desconectado: a conversa fica, mas não envia
    expect((await call(t.app, s, 'POST', `/api/whatsapp/numbers/${n2.id}/disconnect`)).statusCode).toBe(200);
    expect((await call(t.app, s, 'POST', `/api/whatsapp/conversations/${c2.id}/messages`, { text: 'x' })).json().error).toBe('number_disconnected');
    // e mensagens que chegam nele são ignoradas
    await waInbound(pn2, '5511966660002', 'alguém aí?');
    expect((await convs(s.tenantId, '5511966660002')).length).toBe(0);
  });

  it('abrir conversa: por número escolhido, ou reaproveita a mais recente', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const n1 = (await add(s, { label: 'Vendas', phoneNumberId: newPn(), accessToken: TOKEN })).json();
    const n2 = (await add(s, { label: 'Suporte', phoneNumberId: newPn(), accessToken: TOKEN })).json();
    const phone = '5511955550001';
    const o1 = await call(t.app, s, 'POST', '/api/whatsapp/conversations/open', { phone });
    expect(o1.statusCode, o1.body).toBeLessThan(300);
    const o2 = await call(t.app, s, 'POST', '/api/whatsapp/conversations/open', { phone, numberId: n2.id });
    expect(o2.statusCode, o2.body).toBeLessThan(300);
    const cs = await convs(s.tenantId, phone);
    expect(cs.map((x: any) => x.number_id).sort()).toEqual([n1.id, n2.id].sort());
    // sem número: usa a conversa mais recente com esse telefone
    const o3 = await call(t.app, s, 'POST', '/api/whatsapp/conversations/open', { phone });
    expect(o3.json().id ?? o3.json().conversationId).toBe(cs.find((x: any) => x.number_id === n2.id).id);
    // número de outra empresa: não encontra
    const other = await signup(t.app, { planCode: 'pro' });
    const n3 = (await add(other, { phoneNumberId: newPn(), accessToken: TOKEN })).json();
    expect((await call(t.app, s, 'POST', '/api/whatsapp/conversations/open', { phone, numberId: n3.id })).statusCode).toBeGreaterThanOrEqual(400);
  });
});
