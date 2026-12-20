import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, CHANNEL_KEY, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';
import { openSecret } from '../src/lib/secretbox.js';
import { parseMetaTemplate, type MetaTemplate } from '../src/messaging/providers.js';

const APP_SECRET = 'meta-app-secret-' + 'c'.repeat(24);
const APP_ID = '3871576319686141';
const CONFIG_ID = '2126850984701425';
let t: TestCtx;
beforeAll(async () => {
  t = await createTestApp({ WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: 'verifica-' + 'c'.repeat(20), WHATSAPP_APP_ID: APP_ID, WHATSAPP_ES_CONFIG_ID: CONFIG_ID });
});
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  const m = t.messaging;
  m.sent.length = 0;
  m.metaWabas.clear(); m.metaGrants.clear(); m.metaRegisterFail.clear();
  m.metaSubscribed.length = 0; m.metaRegistered.length = 0; m.metaAppId = '';
});

let seq = 0;
const newPn = () => `60755555${String(++seq).padStart(4, '0')}`;
const newWaba = () => `70766666${String(++seq).padStart(4, '0')}`;
function waba(phones: string[], templates: MetaTemplate[] = []) {
  const id = newWaba();
  t.messaging.metaWabas.set(id, { phones: phones.map((p) => ({ id: p, displayNumber: `5521${p.slice(-9)}`, verifiedName: 'Loja Teste' })), templates });
  return id;
}
const connect = (s: Session, body: object) => call(t.app, s, 'POST', '/api/whatsapp/numbers/meta', body);
const code = () => `codigo-da-meta-${++seq}`;
const tpl = (o: Partial<MetaTemplate> & { id: string; name: string }): MetaTemplate =>
  ({ language: 'pt_BR', status: 'APPROVED', category: 'UTILITY', rejectedReason: null, body: 'Olá {{1}}', params: 1, sendable: true, ...o });

async function metaWebhook(entryId: string, field: string, value: object) {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: entryId, changes: [{ field, value }] }] });
  const sig = `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;
  const r = await t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: raw });
  expect(r.statusCode, r.body).toBe(200);
  await drainJobs(t.deps);
}

describe('Conectar com a Meta (cadastro incorporado)', () => {
  it('entrega só os ids públicos (o vendedor também, para conectar o próprio número)', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const r = await call(t.app, s, 'GET', '/api/whatsapp/meta-signup');
    expect(r.json()).toEqual({ ready: true, appId: APP_ID, configId: CONFIG_ID, graphVersion: 'v23.0',
      unofficialReady: false, unofficialSellers: false, unofficialAllowed: true });
    expect(r.body).not.toContain(APP_SECRET);
    const seller = await addMember(t.app, s, 'seller');
    const rs = await call(t.app, seller, 'GET', '/api/whatsapp/meta-signup');
    expect(rs.json()).toEqual({ ready: true, appId: APP_ID, configId: CONFIG_ID, graphVersion: 'v23.0',
      unofficialReady: false, unofficialSellers: false, unofficialAllowed: false });
    expect(rs.body).not.toContain(APP_SECRET);
  });

  it('sem o app configurado no servidor, fica indisponível', async () => {
    const t2 = await createTestApp({ WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: 'verifica-' + 'c'.repeat(20) });
    try {
      const s = await signup(t2.app, { planCode: 'pro' });
      expect((await call(t2.app, s, 'GET', '/api/whatsapp/meta-signup')).json().ready).toBe(false);
      const r = await call(t2.app, s, 'POST', '/api/whatsapp/numbers/meta', { code: code(), wabaId: newWaba() });
      expect(r.json().error).toBe('meta_signup_off');
    } finally {
      await t2.app.close(); await t2.db.close();
    }
  });

  it('conecta: troca o código, assina a conta, registra o número e guarda tudo cifrado', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const pn = newPn();
    const w = waba([pn]);
    const r = await connect(s, { code: code(), wabaId: w, phoneNumberId: pn, label: 'Vendas' });
    expect(r.statusCode, r.body).toBe(201);
    const n = r.json();
    expect(n).toMatchObject({ connection: 'embedded', phone_number_id: pn, waba_id: w, connected: true, is_default: true, label: 'Vendas', quality: 'GREEN', warning: null });
    expect(t.messaging.metaSubscribed).toEqual([w]);
    expect(t.messaging.metaRegistered.map((x) => x.phoneNumberId)).toEqual([pn]);
    const pin = t.messaging.metaRegistered[0].pin;
    expect(pin).toMatch(/^\d{6}$/);
    // token e PIN nunca voltam para a tela nem vão para a auditoria
    const all = JSON.stringify((await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json()) + r.body;
    expect(all).not.toContain('fake-biz-token');
    expect(all).not.toContain('pin_enc');
    const row = (await t.db.platform.query('SELECT secret_enc, pin_enc FROM wa_numbers WHERE id = $1', [n.id])).rows[0];
    expect(openSecret(row.secret_enc, CHANNEL_KEY)).toMatch(/^fake-biz-token\./);
    expect(openSecret(row.pin_enc, CHANNEL_KEY)).toBe(pin);
    const aud = (await t.db.platform.query(`SELECT action, metadata::text AS m FROM audit_log WHERE tenant_id = $1 AND target_id = $2`, [s.tenantId, n.id])).rows;
    expect(aud.map((x) => x.action)).toContain('whatsapp.number_added');
    expect(aud.map((x) => x.m).join()).not.toContain('fake-biz-token');
    expect(aud.map((x) => x.m).join()).not.toContain(pin);

    // conta com um número só: o id do número pode faltar
    const pn2 = newPn();
    const w2 = waba([pn2]);
    const r2 = await connect(s, { code: code(), wabaId: w2 });
    expect(r2.statusCode, r2.body).toBe(201);
    expect(r2.json()).toMatchObject({ phone_number_id: pn2, is_default: false });
    // conta com dois números: precisa dizer qual
    const w3 = waba([newPn(), newPn()]);
    expect((await connect(s, { code: code(), wabaId: w3 })).json().error).toBe('choose_number');
  });

  it('não confia no navegador: conta, número e app são conferidos na Meta', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const pn = newPn();
    const w = waba([pn]);
    const other = waba([newPn()]);
    // número que não é da conta
    expect((await connect(s, { code: code(), wabaId: w, phoneNumberId: newPn() })).json().error).toBe('meta_denied');
    // conta que o código não liberou
    const c1 = code();
    t.messaging.metaGrants.set(c1, [other]);
    expect((await connect(s, { code: c1, wabaId: w, phoneNumberId: pn })).json().error).toBe('meta_denied');
    // token de outro app
    t.messaging.metaAppId = '1234567890';
    expect((await connect(s, { code: code(), wabaId: w, phoneNumberId: pn })).json().error).toBe('meta_denied');
    t.messaging.metaAppId = '';
    // código recusado pela Meta
    const bad = await connect(s, { code: 'codigo-invalido-xyz', wabaId: w, phoneNumberId: pn });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error).toBe('provider_error');
    // nada foi gravado nem registrado
    expect((await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json()).toEqual([]);
    expect(t.messaging.metaRegistered).toEqual([]);
    expect(t.messaging.metaSubscribed).toEqual([]);
    // gerente e vendedor só conectam o próprio número: nunca para a empresa nem para outra pessoa
    const manager = await addMember(t.app, s, 'manager');
    const seller = await addMember(t.app, s, 'seller');
    const forOther = await connect(manager, { code: code(), wabaId: w, phoneNumberId: pn, ownerUserId: seller.userId });
    expect(forOther.statusCode).toBe(403);
    expect(t.messaging.metaSubscribed).toEqual([]); // recusado antes de mexer na Meta
    const own = await connect(manager, { code: code(), wabaId: w, phoneNumberId: pn });
    expect(own.statusCode, own.body).toBe(201);
    expect(own.json()).toMatchObject({ owner_user_id: manager.userId, is_default: false });
  });

  it('número já conectado em outra empresa é recusado antes de mexer na Meta', async () => {
    const a = await signup(t.app, { planCode: 'pro' });
    const b = await signup(t.app, { planCode: 'pro' });
    const pn = newPn();
    const w = waba([pn]);
    expect((await connect(a, { code: code(), wabaId: w, phoneNumberId: pn })).statusCode).toBe(201);
    t.messaging.metaRegistered.length = 0;
    const r = await connect(b, { code: code(), wabaId: w, phoneNumberId: pn });
    expect(r.json().error).toBe('number_in_use');
    expect(t.messaging.metaRegistered).toEqual([]);
    // B não enxerga o número de A
    expect((await call(t.app, b, 'GET', '/api/whatsapp/numbers')).json()).toEqual([]);
  });

  it('coexistência (app do celular): não registra; falha no registro vira aviso no cartão', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const pn = newPn();
    const w = waba([pn]);
    const r = await connect(s, { code: code(), wabaId: w, phoneNumberId: pn, coexistence: true });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ connection: 'coexistence', connected: true });
    expect(t.messaging.metaRegistered).toEqual([]);
    expect((await t.db.platform.query('SELECT pin_enc FROM wa_numbers WHERE id = $1', [r.json().id])).rows[0].pin_enc).toBeNull();

    const pn2 = newPn();
    const w2 = waba([pn2]);
    t.messaging.metaRegisterFail.add(pn2);
    const f = await connect(s, { code: code(), wabaId: w2, phoneNumberId: pn2 });
    expect(f.statusCode, f.body).toBe(201);
    expect(f.json().warning).toContain('não ativou o número');
    expect(f.json().check_error).toContain('não ativou o número');
    expect((await t.db.platform.query('SELECT pin_enc FROM wa_numbers WHERE id = $1', [f.json().id])).rows[0].pin_enc).toBeNull();
  });

  it('reconecta um número manual pela Meta sem perder as conversas', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const pn = newPn();
    const man = await call(t.app, s, 'POST', '/api/whatsapp/numbers', { label: 'Antigo', phoneNumberId: pn, accessToken: 'EAAG-token-manual-123' });
    expect(man.statusCode, man.body).toBe(201);
    expect(man.json().waba_id).toBeNull();
    const w = waba([pn]);
    const r = await connect(s, { code: code(), wabaId: w, phoneNumberId: pn });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ id: man.json().id, connection: 'embedded', waba_id: w, label: 'Antigo', is_default: true });
    const row = (await t.db.platform.query('SELECT secret_enc FROM wa_numbers WHERE id = $1', [man.json().id])).rows[0];
    expect(openSecret(row.secret_enc, CHANNEL_KEY)).toMatch(/^fake-biz-token\./);
    expect((await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json()).toHaveLength(1);
  });
});

describe('Modelos da Meta', () => {
  it('sincroniza: importa, liga o cadastrado à mão e só deixa usar o que foi aprovado', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const pn = newPn();
    const w = waba([pn], [
      tpl({ id: '501', name: 'boas_vindas', body: 'Olá {{1}}, tudo bem?' }),
      tpl({ id: '502', name: 'promo_natal', status: 'PENDING', category: 'MARKETING', body: 'Promoção!', params: 0 }),
      tpl({ id: '503', name: 'cobranca', status: 'REJECTED', rejectedReason: 'INVALID_FORMAT', body: 'Pague', params: 0 }),
      tpl({ id: '504', name: 'catalogo_foto', body: 'Veja', params: 0, sendable: false }),
      tpl({ id: '505', name: 'pedido_pronto', body: 'Seu pedido {{1}} está pronto' }),
    ]);
    // cadastrado à mão antes, com apelido próprio
    const man = await call(t.app, s, 'POST', '/api/whatsapp/templates', { name: 'pedido_pronto', language: 'pt_BR', label: 'Pedido pronto (meu)', body: 'Texto antigo {{1}}' });
    expect(man.statusCode, man.body).toBe(201);
    // sem conta ligada a um número: avisa
    expect((await call(t.app, s, 'POST', '/api/whatsapp/templates/sync')).json().error).toBe('no_waba');
    expect((await connect(s, { code: code(), wabaId: w, phoneNumberId: pn })).statusCode).toBe(201);

    const seller = await addMember(t.app, s, 'seller');
    expect((await call(t.app, seller, 'POST', '/api/whatsapp/templates/sync')).statusCode).toBe(403);
    const r = await call(t.app, s, 'POST', '/api/whatsapp/templates/sync');
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ accounts: 1, imported: 4, updated: 1, skipped: 0, errors: [] });

    const all = (await call(t.app, s, 'GET', '/api/whatsapp/templates?all=1')).json();
    const by = Object.fromEntries(all.map((x: any) => [x.name, x]));
    expect(by.boas_vindas).toMatchObject({ label: 'Boas vindas', status: 'APPROVED', params: 1, meta_id: '501', waba_id: w });
    expect(by.cobranca).toMatchObject({ status: 'REJECTED', rejected_reason: 'INVALID_FORMAT' });
    expect(by.pedido_pronto).toMatchObject({ id: man.json().id, label: 'Pedido pronto (meu)', body: 'Seu pedido {{1}} está pronto', meta_id: '505', status: 'APPROVED' });
    // para usar (envio): só aprovados que a Lever consegue preencher
    const usable = (await call(t.app, seller, 'GET', '/api/whatsapp/templates')).json().map((x: any) => x.name).sort();
    expect(usable).toEqual(['boas_vindas', 'pedido_pronto']);

    // sincronizar de novo não duplica
    expect((await call(t.app, s, 'POST', '/api/whatsapp/templates/sync')).json()).toMatchObject({ imported: 0, updated: 5 });
    // texto de modelo da Meta não muda aqui; apelido muda
    expect((await call(t.app, s, 'PATCH', `/api/whatsapp/templates/${by.boas_vindas.id}`, { body: 'Outro' })).json().error).toBe('meta_template_locked');
    expect((await call(t.app, s, 'PATCH', `/api/whatsapp/templates/${by.boas_vindas.id}`, { label: 'Saudação' })).json().label).toBe('Saudação');
  });

  it('envia para aprovação e recebe o resultado pelo webhook', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const other = await signup(t.app, { planCode: 'pro' });
    const pn = newPn();
    const w = waba([pn]);
    const n = (await connect(s, { code: code(), wabaId: w, phoneNumberId: pn })).json();
    const body = { numberId: n.id, name: 'retorno_orcamento', language: 'pt_BR', category: 'UTILITY', label: 'Retorno do orçamento', body: 'Oi {{1}}, seu orçamento {{2}} está pronto.' };
    expect((await call(t.app, s, 'POST', '/api/whatsapp/templates/submit', { ...body, examples: ['Ana'] })).json().error).toBe('examples_required');
    const r = await call(t.app, s, 'POST', '/api/whatsapp/templates/submit', { ...body, examples: ['Ana', '123'] });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ status: 'PENDING', category: 'UTILITY', params: 2, waba_id: w });
    const metaId = r.json().meta_id;
    expect(t.messaging.metaWabas.get(w)!.templates.map((x) => x.name)).toContain('retorno_orcamento');
    expect((await call(t.app, s, 'POST', '/api/whatsapp/templates/submit', { ...body, examples: ['Ana', '123'] })).json().error).toBe('template_exists');
    // recusado pela Meta na hora: nada é gravado
    const bad = await call(t.app, s, 'POST', '/api/whatsapp/templates/submit', { ...body, name: 'modelo_recusado', examples: ['Ana', '1'] });
    expect(bad.json().error).toBe('provider_error');
    expect((await call(t.app, s, 'GET', '/api/whatsapp/templates?all=1')).json().map((x: any) => x.name)).toEqual(['retorno_orcamento']);
    // pendente não aparece para envio
    expect((await call(t.app, s, 'GET', '/api/whatsapp/templates')).json()).toEqual([]);
    // gerente pode enviar; vendedor não
    const seller = await addMember(t.app, s, 'seller');
    expect((await call(t.app, seller, 'POST', '/api/whatsapp/templates/submit', { ...body, name: 'x_y', examples: ['a', 'b'] })).statusCode).toBe(403);

    // aviso de outra conta com o mesmo id não mexe
    await metaWebhook(newWaba(), 'message_template_status_update', { event: 'REJECTED', message_template_id: Number(metaId), reason: 'SPAM' });
    expect((await call(t.app, s, 'GET', '/api/whatsapp/templates?all=1')).json()[0].status).toBe('PENDING');
    // aprovado
    await metaWebhook(w, 'message_template_status_update', { event: 'APPROVED', message_template_id: Number(metaId), message_template_name: 'retorno_orcamento', reason: 'NONE' });
    const ok = (await call(t.app, s, 'GET', '/api/whatsapp/templates')).json();
    expect(ok.map((x: any) => [x.name, x.status, x.rejected_reason])).toEqual([['retorno_orcamento', 'APPROVED', null]]);
    // pausado depois: sai da lista de envio
    await metaWebhook(w, 'message_template_status_update', { event: 'PAUSED', message_template_id: Number(metaId), reason: 'LOW_QUALITY' });
    expect((await call(t.app, s, 'GET', '/api/whatsapp/templates')).json()).toEqual([]);
    // a outra empresa não vê nada
    expect((await call(t.app, other, 'GET', '/api/whatsapp/templates?all=1')).json()).toEqual([]);
  });

  it('lê o formato da Meta e marca o que a Lever ainda não preenche', () => {
    const base = { id: '1', name: 'x', language: 'pt_BR', status: 'APPROVED', category: 'UTILITY' };
    expect(parseMetaTemplate({ ...base, components: [{ type: 'BODY', text: 'Oi {{1}} e {{2}}' }, { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Sim' }] }] }))
      .toMatchObject({ params: 2, sendable: true, body: 'Oi {{1}} e {{2}}' });
    expect(parseMetaTemplate({ ...base, components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Oi' }] })!.sendable).toBe(false);
    expect(parseMetaTemplate({ ...base, components: [{ type: 'HEADER', format: 'TEXT', text: 'Olá {{1}}' }, { type: 'BODY', text: 'Oi' }] })!.sendable).toBe(false);
    expect(parseMetaTemplate({ ...base, components: [{ type: 'BODY', text: 'Oi' }, { type: 'BUTTONS', buttons: [{ type: 'URL', url: 'https://x.com/{{1}}' }] }] })!.sendable).toBe(false);
    expect(parseMetaTemplate({ ...base, components: [{ type: 'BODY', text: 'Oi {{nome}}' }] })!.sendable).toBe(false);
    expect(parseMetaTemplate({ ...base, category: 'AUTHENTICATION', components: [{ type: 'BODY', text: 'Código {{1}}' }] })!.sendable).toBe(false);
    expect(parseMetaTemplate({ ...base, status: 'REJECTED', rejected_reason: 'NONE', components: [{ type: 'BODY', text: 'Oi' }] })!.rejectedReason).toBeNull();
    expect(parseMetaTemplate({ ...base, name: 'Nome Inválido', components: [{ type: 'BODY', text: 'Oi' }] })).toBeNull();
    expect(parseMetaTemplate({ ...base, components: [] })).toBeNull();
  });
});
