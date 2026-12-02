import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, ORIGIN, resetDb, signup, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.email.sent.length = 0; });

const post = (url: string, payload: Record<string, unknown>) => t.app.inject({ method: 'POST', url, headers: { origin: ORIGIN }, payload });
const login = (email: string, password: string) => post('/api/auth/login', { email, password });
const lastLink = () => {
  const html = t.email.sent.at(-1)!.html;
  return decodeURIComponent(html.match(/redefinir-senha\?token=([^"&]+)/)![1]);
};
const emailOf = async (userId: string) => (await t.db.platform.query('SELECT email FROM users WHERE id = $1', [userId])).rows[0].email as string;

describe('Esqueci minha senha', () => {
  it('quando pede pelo e-mail, então recebe link de uso único e entra com a senha nova (a antiga deixa de valer)', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const email = await emailOf(seller.userId);
    const r = await post('/api/auth/password/forgot', { email: email.toUpperCase() });
    expect(r.json().ok).toBe(true);
    await drainJobs(t.deps);
    expect(t.email.sent.at(-1)).toMatchObject({ to: email, subject: 'Redefinir sua senha — Gestão 360°' });
    const token = lastLink();
    const info = (await t.app.inject({ method: 'GET', url: `/api/auth/password/reset?token=${encodeURIComponent(token)}` })).json();
    expect(info.email).toMatch(/^.{2}•+@exemplo\.com$/);
    expect((await post('/api/auth/password/reset', { token, password: 'nova-senha-forte-9' })).statusCode).toBe(200);
    expect((await login(email, 'nova-senha-forte-9')).statusCode).toBe(200);
    expect((await login(email, 'senha-forte-123')).statusCode).toBe(401);
    // uso único
    expect((await post('/api/auth/password/reset', { token, password: 'outra-senha-forte-1' })).statusCode).toBe(410);
  });

  it('quando troca a senha, então as sessões abertas caem', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    expect((await call(t.app, seller, 'GET', '/api/leads')).statusCode).toBe(200);
    await post('/api/auth/password/forgot', { email: await emailOf(seller.userId) });
    await drainJobs(t.deps);
    await post('/api/auth/password/reset', { token: lastLink(), password: 'nova-senha-forte-9' });
    expect((await call(t.app, seller, 'GET', '/api/leads')).statusCode).toBe(401);
  });

  it('e-mail que não existe ou usuário inativo: mesma resposta, nenhum e-mail sai', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    await call(t.app, s, 'PATCH', `/api/users/${seller.userId}`, { status: 'inactive' });
    const a = await post('/api/auth/password/forgot', { email: 'ninguem@exemplo.com' });
    const b = await post('/api/auth/password/forgot', { email: await emailOf(seller.userId) });
    expect(a.json()).toEqual(b.json());
    await drainJobs(t.deps);
    expect(t.email.sent.filter((m) => m.subject.includes('Redefinir'))).toHaveLength(0);
  });

  it('só o link mais recente vale; link vencido ou adulterado = 410', async () => {
    const s = await signup(t.app);
    const email = await emailOf(s.userId);
    await post('/api/auth/password/forgot', { email });
    await drainJobs(t.deps);
    const first = lastLink();
    await post('/api/auth/password/forgot', { email });
    await drainJobs(t.deps);
    const second = lastLink();
    expect((await post('/api/auth/password/reset', { token: first, password: 'nova-senha-forte-9' })).statusCode).toBe(410);
    expect((await post('/api/auth/password/reset', { token: `${second}x`, password: 'nova-senha-forte-9' })).statusCode).toBe(410);
    await t.db.platform.query(`UPDATE password_resets SET expires_at = now() - interval '1 minute'`);
    expect((await post('/api/auth/password/reset', { token: second, password: 'nova-senha-forte-9' })).statusCode).toBe(410);
  });

  it('dois envios ao mesmo tempo com o mesmo link: só um troca a senha', async () => {
    const s = await signup(t.app);
    const email = await emailOf(s.userId);
    await post('/api/auth/password/forgot', { email });
    await drainJobs(t.deps);
    const token = lastLink();
    const rs = await Promise.all(['senha-um-forte-11', 'senha-dois-forte-22'].map((pw) => post('/api/auth/password/reset', { token, password: pw })));
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 410]);
  });

  it('senha curta = 400; muitos pedidos para o mesmo e-mail = 429', async () => {
    const s = await signup(t.app);
    const email = await emailOf(s.userId);
    await post('/api/auth/password/forgot', { email });
    await drainJobs(t.deps);
    expect((await post('/api/auth/password/reset', { token: lastLink(), password: 'curta' })).statusCode).toBe(400);
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await post('/api/auth/password/forgot', { email })).statusCode);
    expect(codes).toContain(429);
  });
});

describe('Link de nova senha gerado pelo administrador', () => {
  it('administrador gera o link (volta para ele e vai por e-mail); a pessoa troca a senha', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const r = await call(t.app, s, 'POST', `/api/users/${seller.userId}/password-reset-link`);
    expect(r.statusCode, r.body).toBe(200);
    const token = decodeURIComponent(new URL(r.json().url).searchParams.get('token')!);
    await drainJobs(t.deps);
    expect(t.email.sent.at(-1)!.html).toContain('Um administrador da sua empresa');
    expect((await post('/api/auth/password/reset', { token, password: 'nova-senha-forte-9' })).statusCode).toBe(200);
    expect((await login(await emailOf(seller.userId), 'nova-senha-forte-9')).statusCode).toBe(200);
  });

  it('gerente/vendedor não geram; ninguém gera para o proprietário; outra empresa não gera', async () => {
    const s = await signup(t.app);
    const other = await signup(t.app);
    const admin = await addMember(t.app, s, 'admin');
    const mgr = await addMember(t.app, s, 'manager');
    expect((await call(t.app, mgr, 'POST', `/api/users/${admin.userId}/password-reset-link`)).statusCode).toBe(403);
    expect((await call(t.app, admin, 'POST', `/api/users/${s.userId}/password-reset-link`)).statusCode).toBe(403);
    expect((await call(t.app, other, 'POST', `/api/users/${mgr.userId}/password-reset-link`)).statusCode).toBe(404);
  });
});
