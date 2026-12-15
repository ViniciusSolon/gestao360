import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';
import { isWithinHours, type DayHours } from '../src/modules/goals.js';

const APP_SECRET = 'meta-app-secret-' + 'h'.repeat(24);
let t: TestCtx;
beforeAll(async () => { t = await createTestApp({ WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: 'verifica-' + 'h'.repeat(20) }); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.messaging.sent.length = 0; });

let pnSeq = 0;
let msgSeq = 0;
async function connectWa(s: Session) {
  const phoneNumberId = `40911111${String(++pnSeq).padStart(4, '0')}`;
  expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId, accessToken: 'EAAG-segredo-meta-999999' })).statusCode).toBe(200);
  return phoneNumberId;
}
async function waInbound(pn: string, from: string, text: string, secondsAgo = 0) {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '5511900000000', phone_number_id: pn },
    contacts: [{ wa_id: from, profile: { name: `Cliente ${from.slice(-4)}` } }],
    messages: [{ from, id: `wamid.FDH${++msgSeq}`, timestamp: String(Math.floor(Date.now() / 1000) - secondsAgo), type: 'text', text: { body: text } }] } }] }] });
  const sig = `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;
  const r = await t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: raw });
  expect(r.statusCode, r.body).toBe(200);
  await drainJobs(t.deps);
}
/** Deixa a empresa FECHADA agora: só abre num dia da semana que não é hoje (Brasília). */
async function closedNow(s: Session) {
  const today = new Date(Date.now() - 3 * 3600000).getUTCDay();
  const days = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ weekday: d, open: d === (today + 3) % 7, opens: '08:00', closes: '18:00' }));
  expect((await call(t.app, s, 'PUT', '/api/settings/business-hours', days)).statusCode).toBe(200);
}
const awayMsgs = async (tenantId: string) =>
  (await t.db.platform.query(`SELECT body, status, sent_by FROM wa_messages WHERE tenant_id = $1 AND auto = 'away' ORDER BY id`, [tenantId])).rows;

describe('Horário de trabalho', () => {
  const hours: DayHours[] = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ weekday: d, open: d >= 1 && d <= 5, opens: '08:00', closes: '18:00' }));
  it('confere o instante no fuso de Brasília', () => {
    // 2026-12-14 é segunda-feira
    expect(isWithinHours(new Date('2026-12-14T11:00:00Z'), hours)).toBe(true); // 08:00 em Brasília
    expect(isWithinHours(new Date('2026-12-14T10:59:00Z'), hours)).toBe(false); // 07:59
    expect(isWithinHours(new Date('2026-12-14T20:59:00Z'), hours)).toBe(true); // 17:59
    expect(isWithinHours(new Date('2026-12-14T21:00:00Z'), hours)).toBe(false); // 18:00 fecha
    expect(isWithinHours(new Date('2026-12-13T15:00:00Z'), hours)).toBe(false); // domingo
    expect(isWithinHours(new Date('2026-12-15T02:30:00Z'), hours)).toBe(false); // segunda 23:30 (UTC já é terça)
  });
});

describe('Fora do horário', () => {
  it('começa desligado: nada é enviado', async () => {
    const s = await signup(t.app);
    const pn = await connectWa(s);
    await closedNow(s);
    const st = (await call(t.app, s, 'GET', '/api/whatsapp/settings')).json();
    expect(st).toMatchObject({ awayEnabled: false, openNow: false });
    await waInbound(pn, '5511988880001', 'Oi');
    expect(await awayMsgs(s.tenantId)).toEqual([]);
    expect(t.messaging.sent).toEqual([]);
  });

  it('ligado: responde uma vez fora do horário, sem contar como vendedor e sem repetir em 12 h', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    const pn = await connectWa(s);
    await closedNow(s);
    expect((await call(t.app, seller, 'PUT', '/api/whatsapp/settings', { awayEnabled: true, awayMessage: 'Voltamos amanhã às 8h.' })).statusCode).toBe(403);
    expect((await call(t.app, s, 'PUT', '/api/whatsapp/settings', { awayEnabled: true, awayMessage: '  ' })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/whatsapp/settings', { awayEnabled: true, awayMessage: 'Voltamos amanhã às 8h.' })).statusCode).toBe(200);
    await waInbound(pn, '5511988880002', 'Oi, boa noite');
    await waInbound(pn, '5511988880002', 'Alguém aí?');
    expect(await awayMsgs(s.tenantId)).toEqual([{ body: 'Voltamos amanhã às 8h.', status: 'sent', sent_by: null }]);
    expect(t.messaging.sent).toHaveLength(1);
    expect(t.messaging.sent[0]).toMatchObject({ channel: 'whatsapp', to: '5511988880002', payload: { text: 'Voltamos amanhã às 8h.' } });
    // a conversa continua mostrando a mensagem do cliente e não lida
    const conv = (await t.db.platform.query(`SELECT last_message_preview, unread_count FROM wa_conversations WHERE tenant_id = $1`, [s.tenantId])).rows[0];
    expect(conv).toEqual({ last_message_preview: 'Alguém aí?', unread_count: 2 });
    // outro cliente recebe o seu aviso
    await waInbound(pn, '5511988880003', 'Olá');
    expect(await awayMsgs(s.tenantId)).toHaveLength(2);
    // depois de 12 h, o mesmo cliente recebe de novo
    await t.db.platform.query(`UPDATE wa_messages SET created_at = now() - interval '13 hours' WHERE tenant_id = $1 AND auto = 'away'`, [s.tenantId]);
    await waInbound(pn, '5511988880002', 'Bom dia?');
    expect(await awayMsgs(s.tenantId)).toHaveLength(3);
    // aviso atrasado da Meta (mensagem antiga) não dispara resposta
    await waInbound(pn, '5511988880004', 'mensagem velha', 3600);
    expect(await awayMsgs(s.tenantId)).toHaveLength(3);
    // auditoria da configuração
    expect((await t.db.platform.query(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action = 'whatsapp.settings'`, [s.tenantId])).rows[0].n).toBe(1);
  });

  it('quem pediu para não receber mensagens não recebe o aviso', async () => {
    const s = await signup(t.app);
    const pn = await connectWa(s);
    await closedNow(s);
    await call(t.app, s, 'PUT', '/api/whatsapp/settings', { awayEnabled: true, awayMessage: 'Fora do horário.' });
    await t.db.platform.query(`INSERT INTO contact_opt_outs (tenant_id, channel, address, source) VALUES ($1, 'whatsapp', '5511988880005', 'manual')`, [s.tenantId]);
    await waInbound(pn, '5511988880005', 'Oi');
    expect(await awayMsgs(s.tenantId)).toEqual([{ body: 'Fora do horário.', status: 'failed', sent_by: null }]);
    expect(t.messaging.sent).toEqual([]);
  });
});

describe('Consumo', () => {
  it('conta recebidas, enviadas, modelos, automáticas e por vendedor; só gerente vê', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    const pn = await connectWa(s);
    await closedNow(s);
    await call(t.app, s, 'PUT', '/api/whatsapp/settings', { awayEnabled: true, awayMessage: 'Fora do horário.' });
    await waInbound(pn, '5511988880006', 'Oi');
    const conv = (await t.db.platform.query(`SELECT id FROM wa_conversations WHERE tenant_id = $1`, [s.tenantId])).rows[0];
    // rodízio padrão: a conversa já cai com o dono (único vendedor)
    expect((await call(t.app, s, 'POST', `/api/whatsapp/conversations/${conv.id}/messages`, { text: 'Olá!' })).statusCode).toBe(201);
    expect((await call(t.app, s, 'POST', `/api/whatsapp/conversations/${conv.id}/template`, { template: 'retomar', params: [] })).statusCode).toBe(201);
    expect((await call(t.app, seller, 'GET', '/api/whatsapp/usage')).statusCode).toBe(403);
    const u = (await call(t.app, s, 'GET', '/api/whatsapp/usage')).json();
    expect(u).toMatchObject({ received: 1, sent_text: 1, sent_templates: 1, auto_replies: 1, failed: 0, new_conversations: 1 });
    expect(u.by_user).toEqual([{ id: s.userId, name: expect.any(String), sent_text: 1, sent_templates: 1, conversations: 1 }]);
    expect((await call(t.app, s, 'GET', '/api/whatsapp/usage?month=2020-01')).json()).toMatchObject({ month: '2020-01', received: 0, by_user: [] });
    expect((await call(t.app, s, 'GET', '/api/whatsapp/usage?month=2020-13')).statusCode).toBe(400);
  });
});
