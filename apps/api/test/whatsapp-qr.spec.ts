import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, CHANNEL_KEY, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';
import { openSecret } from '../src/lib/secretbox.js';
import { parseEvoMessage } from '../src/messaging/evolution-inbox.js';

const EVO_KEY = 'evo-global-key-' + 'q'.repeat(30);
let t: TestCtx;
beforeAll(async () => { t = await createTestApp({ EVOLUTION_API_KEY: EVO_KEY }); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  t.messaging.sent.length = 0;
  t.messaging.evoInstances.clear();
  t.messaging.evoDown = false;
});

let seq = 0;
const create = (s: Session, body: object = { label: 'Celular da loja', acceptRisk: true }) => call(t.app, s, 'POST', '/api/whatsapp/numbers/unofficial', body);
const instanceOf = async (id: string) => (await t.db.platform.query('SELECT evo_instance FROM wa_numbers WHERE id = $1', [id])).rows[0].evo_instance as string;
const hookToken = async (id: string) => t.messaging.evoInstances.get(await instanceOf(id))!.webhook.token;

async function evoHook(token: string | null, body: object) {
  return t.app.inject({
    method: 'POST', url: '/api/webhooks/evolution', payload: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token ? { 'x-lever-token': token } : {}) },
  });
}
async function hook(id: string, event: string, data: unknown) {
  const r = await evoHook(await hookToken(id), { event, instance: await instanceOf(id), data, apikey: 'EVOKEY-segredo-da-instancia', destination: 'http://api:3333/x', date_time: new Date().toISOString() });
  expect(r.statusCode, r.body).toBe(200);
  await drainJobs(t.deps);
  return r;
}
const msg = (from: string, text: string, o: { fromMe?: boolean; id?: string; jid?: string } = {}) => ({
  key: { remoteJid: o.jid ?? `${from}@s.whatsapp.net`, fromMe: !!o.fromMe, id: o.id ?? `3EB0TESTE${++seq}` },
  pushName: 'Maria Cliente', message: { conversation: text }, messageType: 'conversation', messageTimestamp: Math.floor(Date.now() / 1000),
});
async function connected(s: Session) {
  const n = (await create(s)).json();
  t.messaging.evoInstances.get(await instanceOf(n.id))!.state = 'open'; // o celular leu o QR
  await hook(n.id, 'connection.update', { instance: 'x', state: 'open', statusReason: 200, wuid: '5521988887777@s.whatsapp.net', profileName: 'Loja da Maria' });
  return n;
}

describe('WhatsApp não oficial (QR Code)', () => {
  it('só o dono cria, aceitando o termo de risco; nasce desconectado e a chave fica cifrada', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const admin = await addMember(t.app, s, 'admin');
    expect((await create(admin)).statusCode).toBe(403);
    expect((await create(s, { label: 'x' })).statusCode).toBe(400);
    expect((await create(s, { label: 'x', acceptRisk: false })).statusCode).toBe(400);
    const r = await create(s);
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ provider: 'evolution', connection: 'unofficial', connected: false, evo_state: 'qr', label: 'Celular da loja', is_default: false });
    expect(r.json().risk_accepted_at).toBeTruthy();
    expect(r.body).not.toContain('EVOKEY');
    const row = (await t.db.platform.query('SELECT evo_key_enc, evo_token_hash, secret_enc, risk_accepted_by FROM wa_numbers WHERE id = $1', [r.json().id])).rows[0];
    expect(row.secret_enc).toBeNull();
    expect(openSecret(row.evo_key_enc, CHANNEL_KEY)).toMatch(/^EVOKEY-/);
    expect(row.evo_token_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(row.evo_token_hash).not.toBe(await hookToken(r.json().id)); // guarda só o hash
    expect(row.risk_accepted_by).toBe(s.userId);
    const aud = (await t.db.platform.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND target_id = $2 ORDER BY id`, [s.tenantId, r.json().id])).rows.map((x) => x.action);
    expect(aud).toEqual(['whatsapp.unofficial_risk_accepted', 'whatsapp.number_added']);
    // a instância nasceu com o webhook interno e o token no cabeçalho
    const inst = t.messaging.evoInstances.get(await instanceOf(r.json().id))!;
    expect(inst.webhook.url).toBe('http://api:3333/api/webhooks/evolution');
    expect(inst.webhook.token).toMatch(/^[a-f0-9]{64}$/);
  });

  it('servidor de QR fora do ar: não deixa cadastro pela metade; sem a chave no servidor, fica desligado', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    t.messaging.evoDown = true;
    const r = await create(s);
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toBe('provider_error');
    expect((await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json()).toEqual([]);

    const t2 = await createTestApp({});
    try {
      const s2 = await signup(t2.app, { planCode: 'pro' });
      expect((await call(t2.app, s2, 'POST', '/api/whatsapp/numbers/unofficial', { acceptRisk: true })).json().error).toBe('unofficial_off');
      expect((await t2.app.inject({ method: 'POST', url: '/api/webhooks/evolution', payload: '{}', headers: { 'content-type': 'application/json' } })).statusCode).toBe(404);
    } finally {
      await t2.app.close(); await t2.db.close();
    }
  });

  it('QR Code → conectado pelo aviso; aviso sem token ou com token errado é recusado', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const other = await signup(t.app, { planCode: 'pro' });
    const n = (await create(s)).json();
    const qr = await call(t.app, s, 'GET', `/api/whatsapp/numbers/${n.id}/qr`);
    expect(qr.json()).toMatchObject({ state: 'qr' });
    expect(qr.json().qr).toMatch(/^data:image\/png;base64,/);
    expect((await call(t.app, other, 'GET', `/api/whatsapp/numbers/${n.id}/qr`)).statusCode).toBe(404);
    const seller = await addMember(t.app, s, 'seller');
    expect((await call(t.app, seller, 'GET', `/api/whatsapp/numbers/${n.id}/qr`)).statusCode).toBe(403);

    const open = { event: 'connection.update', data: { state: 'open', statusReason: 200, wuid: '5521988887777@s.whatsapp.net', profileName: 'Loja da Maria' } };
    expect((await evoHook(null, open)).statusCode).toBe(401);
    expect((await evoHook('a'.repeat(64), open)).statusCode).toBe(401);
    expect((await evoHook('nao-hex', open)).statusCode).toBe(401);
    await drainJobs(t.deps);
    expect((await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json()[0].connected).toBe(false);
    // evento que não interessa: ignorado sem gravar
    expect((await evoHook(await hookToken(n.id), { event: 'chats.upsert', data: {} })).json().ignored).toBe(true);

    await hook(n.id, 'connection.update', open.data);
    const l = (await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json()[0];
    expect(l).toMatchObject({ connected: true, evo_state: 'open', display_phone: '5521988887777', verified_name: 'Loja da Maria', name: 'Celular da loja' });
    // a chave da instância que vem no corpo do aviso não é guardada na fila
    const jobs = (await t.db.platform.query(`SELECT payload::text AS p FROM jobs WHERE type = 'whatsapp.evolution'`)).rows.map((x) => x.p).join();
    expect(jobs).not.toContain('EVOKEY-segredo');
    expect(jobs).not.toContain('destination');
  });

  it('recebe, responde sem janela de 24 h, mostra o que saiu do celular e atualiza o status', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const n = await connected(s);
    await hook(n.id, 'messages.upsert', msg('5521977776666', 'Oi, tem disponível?'));
    // repetido, grupo, reação e LID sem número: ignorados
    await hook(n.id, 'messages.upsert', msg('5521977776666', 'Oi, tem disponível?', { id: `3EB0TESTE${seq}` }));
    await hook(n.id, 'messages.upsert', msg('x', 'grupo', { jid: '120363000000@g.us' }));
    await hook(n.id, 'messages.upsert', { key: { remoteJid: '5521977776666@s.whatsapp.net', fromMe: false, id: '3EB0REACAO1' }, messageType: 'reactionMessage', message: { reactionMessage: { text: '👍' } } });
    await hook(n.id, 'messages.upsert', msg('x', 'lid', { jid: '99999999@lid' }));

    const conv = (await call(t.app, s, 'GET', '/api/whatsapp/conversations')).json();
    const list = Array.isArray(conv) ? conv : conv.conversations ?? conv.items;
    expect(list).toHaveLength(1);
    const c = list[0];
    expect(c).toMatchObject({ phone: '5521977776666', contact_name: 'Maria Cliente', window_open: true, number_provider: 'evolution' });
    const det = (await call(t.app, s, 'GET', `/api/whatsapp/conversations/${c.id}`)).json();
    expect(det.messages.map((m: any) => [m.direction, m.body])).toEqual([['in', 'Oi, tem disponível?']]);

    // 3 dias depois a Meta exigiria modelo; aqui o texto continua liberado
    await t.db.platform.query(`UPDATE wa_conversations SET last_inbound_at = now() - interval '3 days' WHERE id = $1`, [c.id]);
    await call(t.app, s, 'POST', `/api/whatsapp/conversations/${c.id}/claim`);
    const sent = await call(t.app, s, 'POST', `/api/whatsapp/conversations/${c.id}/messages`, { text: 'Tem sim!' });
    expect(sent.statusCode, sent.body).toBe(201);
    const out = t.messaging.sent.at(-1)!;
    expect(out).toMatchObject({ to: '5521977776666', from: await instanceOf(n.id) });
    // modelo não existe aqui
    const tpl = await call(t.app, s, 'POST', `/api/whatsapp/conversations/${c.id}/template`, { template: 'boas_vindas', params: [] });
    expect(tpl.json().error).toBe('not_official');

    const waId = (await t.db.platform.query(`SELECT wa_message_id FROM wa_messages WHERE id = $1`, [sent.json().id])).rows[0].wa_message_id;
    // o eco da mensagem que a Lever mandou não duplica
    await hook(n.id, 'messages.upsert', msg('5521977776666', 'Tem sim!', { fromMe: true, id: waId }));
    // o vendedor respondeu pelo celular: aparece como enviada
    await hook(n.id, 'messages.upsert', msg('5521977776666', 'Mandei a foto pelo celular', { fromMe: true }));
    await hook(n.id, 'messages.update', { keyId: waId, remoteJid: '5521977776666@s.whatsapp.net', fromMe: true, status: 'DELIVERY_ACK' });
    await hook(n.id, 'messages.update', { keyId: waId, remoteJid: '5521977776666@s.whatsapp.net', fromMe: true, status: 'SERVER_ACK' }); // não volta
    const det2 = (await call(t.app, s, 'GET', `/api/whatsapp/conversations/${c.id}`)).json();
    expect(det2.messages.map((m: any) => [m.direction, m.body, m.status])).toEqual([
      ['in', 'Oi, tem disponível?', 'received'],
      ['out', 'Tem sim!', 'delivered'],
      ['out', 'Mandei a foto pelo celular', 'sent'],
    ]);
  });

  it('celular desconectou: número para; desconectar pela Lever tira o aparelho; remover apaga a instância', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const n = await connected(s);
    // queda momentânea não desliga
    await hook(n.id, 'connection.update', { state: 'close', statusReason: 428 });
    expect((await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json()[0].connected).toBe(true);
    // saiu do aparelho (401): precisa de QR novo
    await hook(n.id, 'connection.update', { state: 'close', statusReason: 401 });
    const off = (await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json()[0];
    expect(off).toMatchObject({ connected: false, evo_state: 'close' });
    expect(off.check_error).toContain('novo QR Code');
    // reconecta lendo o QR de novo
    t.messaging.evoInstances.get(await instanceOf(n.id))!.state = 'open';
    expect((await call(t.app, s, 'GET', `/api/whatsapp/numbers/${n.id}/qr`)).json().state).toBe('open');
    expect((await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json()[0]).toMatchObject({ connected: true, check_error: null });
    // token da Meta não se aplica
    expect((await call(t.app, s, 'PATCH', `/api/whatsapp/numbers/${n.id}`, { accessToken: 'EAAG-qualquer-123' })).json().error).toBe('not_meta');

    expect((await call(t.app, s, 'POST', `/api/whatsapp/numbers/${n.id}/disconnect`)).statusCode).toBe(200);
    expect(t.messaging.evoInstances.get(await instanceOf(n.id))!.state).toBe('close');
    expect((await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json()[0].connected).toBe(false);
    const inst = await instanceOf(n.id);
    expect((await call(t.app, s, 'DELETE', `/api/whatsapp/numbers/${n.id}`)).statusCode).toBe(200);
    expect(t.messaging.evoInstances.has(inst)).toBe(false);
    // aviso de número removido é recusado
    expect((await evoHook('b'.repeat(64), { event: 'connection.update', data: { state: 'open' } })).statusCode).toBe(401);
  });

  it('nunca é o número principal: campanhas e modelos ficam só na API oficial', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const qr = await connected(s);
    const d = await call(t.app, s, 'POST', `/api/whatsapp/numbers/${qr.id}/default`);
    expect(d.statusCode).toBe(422);
    expect(d.json().error).toBe('not_official');
    // só com o QR conectado, o canal de campanhas continua "não configurado"
    let ch = (await call(t.app, s, 'GET', '/api/channels')).json().find((x: { channel: string }) => x.channel === 'whatsapp');
    expect(ch.configured).toBe(false);
    // o primeiro número oficial vira o principal e é o das campanhas
    const meta = await call(t.app, s, 'POST', '/api/whatsapp/numbers', { label: 'Oficial', phoneNumberId: '5550001', accessToken: 'EAAG-token-oficial-123' });
    expect(meta.statusCode, meta.body).toBe(201);
    expect(meta.json().is_default).toBe(true);
    ch = (await call(t.app, s, 'GET', '/api/channels')).json().find((x: { channel: string }) => x.channel === 'whatsapp');
    expect(ch).toMatchObject({ configured: true });
    expect(ch.settings.phoneNumberId).toBe('5550001');
    const list = (await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json();
    expect(list.filter((n: { is_default: boolean }) => n.is_default).map((n: { id: string }) => n.id)).toEqual([meta.json().id]);
  });

  it('lê o formato da EvolutionAPI', () => {
    const base = { messageTimestamp: 1700000000, pushName: 'Ana' };
    expect(parseEvoMessage({ ...base, key: { remoteJid: '5511988887777@s.whatsapp.net', id: '3EB0A1', fromMe: false }, messageType: 'conversation', message: { conversation: 'oi' } }))
      .toMatchObject({ phone: '5511988887777', type: 'text', body: 'oi', name: 'Ana', fromMe: false });
    // número antigo sem o 9 vira o formato único
    expect(parseEvoMessage({ ...base, key: { remoteJid: '551188887777@s.whatsapp.net', id: '3EB0A2' }, messageType: 'conversation', message: { conversation: 'oi' } })!.phone).toBe('5511988887777');
    expect(parseEvoMessage({ ...base, key: { remoteJid: '1@lid', remoteJidAlt: '5511988887777@s.whatsapp.net', id: '3EB0A3' }, messageType: 'conversation', message: { conversation: 'oi' } })!.phone).toBe('5511988887777');
    expect(parseEvoMessage({ ...base, key: { remoteJid: '5511988887777@s.whatsapp.net', id: '3EB0A4' }, messageType: 'imageMessage', message: { imageMessage: { caption: 'foto' } } }))
      .toMatchObject({ type: 'image', body: 'foto' });
    expect(parseEvoMessage({ ...base, key: { remoteJid: 'status@broadcast', id: '3EB0A5' }, messageType: 'conversation', message: { conversation: 'x' } })).toBeNull();
    expect(parseEvoMessage({ ...base, key: { remoteJid: '5511988887777@s.whatsapp.net', id: '3EB0A6' }, messageType: 'protocolMessage', message: {} })).toBeNull();
    expect(parseEvoMessage({ ...base, key: { remoteJid: '5511988887777@s.whatsapp.net', id: "x'; DROP" }, messageType: 'conversation', message: { conversation: 'x' } })).toBeNull();
  });
});
