import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cookieOf, createTestApp, MFA_KEY, ORIGIN, resetDb, signup, type TestCtx } from './helpers.js';
import { provisionPlatformAdmin } from '../src/lib/platform-admin.js';
import { totp } from '../src/lib/totp.js';
import { drainJobs } from '../src/jobs/runner.js';

/** Painel da plataforma (/admin) › Esqueci minha senha (migration 066). */
let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.email.sent.length = 0; });

const EMAIL = 'ops@nossaempresa.com';
const OLD = 'senha-admin-antiga-1';
const NEW = 'senha-admin-nova-forte-2';
const post = (url: string, payload: Record<string, unknown>, cookie?: string) =>
  t.app.inject({ method: 'POST', url: `/api/platform${url}`, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}) }, payload });
const lastLink = () => {
  const m = t.email.sent.at(-1)!.html.match(/\/admin\/redefinir-senha\?token=([^"&]+)/);
  return decodeURIComponent(m![1]);
};
/** Libera o código do passo atual de novo (o login de teste já usou o mesmo passo de 30 s). */
const freshStep = () => t.db.platform.query('UPDATE platform_admins SET totp_last_step = NULL');

async function newAdmin() {
  return provisionPlatformAdmin(t.db.platform, { email: EMAIL, name: 'Operações', role: 'superadmin', password: OLD }, MFA_KEY);
}
async function login(password: string, secret: Buffer) {
  const l = await post('/auth/login', { email: EMAIL, password });
  if (l.statusCode !== 200) return l.statusCode;
  await freshStep();
  const r = await post('/auth/mfa', { challenge: l.json().challenge, code: totp(secret) });
  return r.statusCode === 200 ? cookieOf(r, 'g360_admin_sid') : r.statusCode;
}
async function forgot() {
  const r = await post('/auth/password/forgot', { email: EMAIL.toUpperCase() });
  expect(r.statusCode, r.body).toBe(200);
  await drainJobs(t.deps);
  return lastLink();
}

describe('Painel da plataforma: esqueci minha senha', () => {
  it('link por e-mail + código do autenticador troca a senha; a antiga deixa de valer e as sessões caem', async () => {
    const { secret } = await newAdmin();
    const session = await login(OLD, secret);
    expect(typeof session).toBe('string');

    const token = await forgot();
    expect(t.email.sent.at(-1)).toMatchObject({ to: EMAIL, subject: 'Redefinir sua senha do painel — Lever 360' });
    const info = await t.app.inject({ method: 'GET', url: `/api/platform/auth/password/reset?token=${encodeURIComponent(token)}` });
    expect(info.json()).toEqual({ name: 'Operações', email: 'op•••@nossaempresa.com' });

    // só o link não basta: precisa do código
    expect((await post('/auth/password/reset', { token, password: NEW })).statusCode).toBe(400);
    expect((await post('/auth/password/reset', { token, password: NEW, code: '000000' })).statusCode).toBe(401);
    // senha curta para o painel
    await freshStep();
    expect((await post('/auth/password/reset', { token, password: 'curta-123', code: totp(secret) })).statusCode).toBe(400);

    await freshStep();
    const ok = await post('/auth/password/reset', { token, password: NEW, code: totp(secret) });
    expect(ok.statusCode, ok.body).toBe(200);
    // o mesmo código não vale duas vezes (anti-replay) e o link é de uso único
    expect((await post('/auth/password/reset', { token, password: 'outra-senha-admin-3', code: totp(secret) })).statusCode).toBe(410);

    expect((await t.app.inject({ method: 'GET', url: '/api/platform/me', headers: { cookie: session as string } })).statusCode).toBe(401);
    expect(await login(OLD, secret)).toBe(401);
    expect(typeof (await login(NEW, secret))).toBe('string');
    // a senha não vai para o banco em texto nem para a auditoria
    const audit = (await t.db.platform.query("SELECT action, metadata FROM audit_log WHERE action LIKE 'platform.password_reset%' ORDER BY id")).rows;
    expect(audit.map((a) => a.action)).toEqual(['platform.password_reset_requested', 'platform.password_reset_done']);
    expect(audit[1].metadata).toEqual({ mfa: 'totp' });
    expect(JSON.stringify(audit)).not.toContain(NEW);
  });

  it('código de recuperação também vale (e é gasto); 5 códigos errados derrubam o link; só o link mais recente vale', async () => {
    const { recoveryCodes, secret } = await newAdmin();
    const first = await forgot();
    const token = await forgot();
    expect(token).not.toBe(first);
    expect((await post('/auth/password/reset', { token: first, password: NEW, recoveryCode: recoveryCodes[0] })).statusCode).toBe(410);

    const ok = await post('/auth/password/reset', { token, password: NEW, recoveryCode: recoveryCodes[0] });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await t.db.platform.query('SELECT count(*)::int AS n FROM platform_recovery_codes WHERE used_at IS NOT NULL')).rows[0].n).toBe(1);

    // novo link: 5 códigos errados e ele cai, mesmo com o código certo depois
    const t2 = await forgot();
    for (let i = 0; i < 5; i++) expect((await post('/auth/password/reset', { token: t2, password: 'outra-senha-admin-3', code: '123456' })).statusCode).toBe(401);
    await freshStep();
    expect((await post('/auth/password/reset', { token: t2, password: 'outra-senha-admin-3', code: totp(secret) })).statusCode).toBe(410);
    expect(typeof (await login(NEW, secret))).toBe('string');
  });

  it('não revela quem é administrador; link vencido não vale; usuário de empresa cliente não recebe link do painel', async () => {
    const { secret } = await newAdmin();
    const s = await signup(t.app);
    const tenantEmail = (await t.db.platform.query('SELECT email FROM users WHERE id = $1', [s.userId])).rows[0].email;
    await drainJobs(t.deps);
    t.email.sent.length = 0; // e-mails do cadastro da empresa
    const a = await post('/auth/password/forgot', { email: 'ninguem@exemplo.com' });
    const b = await post('/auth/password/forgot', { email: tenantEmail });
    expect(a.json()).toEqual(b.json());
    await drainJobs(t.deps);
    expect(t.email.sent).toHaveLength(0);

    // administrador desativado também não recebe
    await t.db.platform.query('UPDATE platform_admins SET active = false');
    await post('/auth/password/forgot', { email: EMAIL });
    await drainJobs(t.deps);
    expect(t.email.sent).toHaveLength(0);
    await t.db.platform.query('UPDATE platform_admins SET active = true');

    const token = await forgot();
    await t.db.platform.query("UPDATE platform_password_resets SET expires_at = now() - interval '1 minute'");
    await freshStep();
    expect((await post('/auth/password/reset', { token, password: NEW, code: totp(secret) })).statusCode).toBe(410);
    expect((await t.app.inject({ method: 'GET', url: `/api/platform/auth/password/reset?token=${encodeURIComponent(token)}` })).statusCode).toBe(410);
    // o token de redefinição do painel não serve na rota das empresas, nem o contrário
    expect((await t.app.inject({ method: 'POST', url: '/api/auth/password/reset', headers: { origin: ORIGIN }, payload: { token, password: NEW } })).statusCode).toBe(410);
    expect(typeof (await login(OLD, secret))).toBe('string');
  });

  it('muitos pedidos de link pelo mesmo e-mail são barrados', async () => {
    await newAdmin();
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await post('/auth/password/forgot', { email: EMAIL })).statusCode);
    expect(codes).toEqual([200, 200, 200, 429]);
  });
});
