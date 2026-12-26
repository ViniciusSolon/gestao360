import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cookieOf, createTestApp, MFA_KEY, ORIGIN, resetDb, signup, type TestCtx } from './helpers.js';
import { provisionPlatformAdmin } from '../src/lib/platform-admin.js';
import { base32Decode, totp } from '../src/lib/totp.js';
import { drainJobs } from '../src/jobs/runner.js';

/** Painel da plataforma › Equipe (migration 068): Proprietário convida e gerencia as contas do painel. */
let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.email.sent.length = 0; });

const OWNER = 'dono@lever.com';
const PW = 'senha-do-dono-forte-1';
const call = (method: string, url: string, payload?: unknown, cookie?: string) =>
  t.app.inject({ method: method as 'GET', url: `/api/platform${url}`, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}) }, payload: payload as object });
/** Libera o código do passo atual de novo (a ativação/login de teste usa o mesmo passo de 30 s). */
const freshStep = () => t.db.platform.query('UPDATE platform_admins SET totp_last_step = NULL');
async function login(email: string, password: string, secret: Buffer) {
  const l = await call('POST', '/auth/login', { email, password });
  if (l.statusCode !== 200) return l.statusCode;
  await freshStep();
  const r = await call('POST', '/auth/mfa', { challenge: l.json().challenge, code: totp(secret) });
  return r.statusCode === 200 ? cookieOf(r, 'g360_admin_sid') : r.statusCode;
}
async function owner() {
  const { secret } = await provisionPlatformAdmin(t.db.platform, { email: OWNER, name: 'Dono', role: 'superadmin', password: PW }, MFA_KEY);
  return (await login(OWNER, PW, secret)) as string;
}
async function lastInvite() {
  await drainJobs(t.deps);
  const m = t.email.sent.at(-1)!.html.match(/\/admin\/convite\?token=([^"&]+)/);
  return decodeURIComponent(m![1]);
}
async function activate(token: string, password: string) {
  const info = await call('GET', `/auth/invite?token=${encodeURIComponent(token)}`);
  expect(info.statusCode, info.body).toBe(200);
  const secret = base32Decode(info.json().secret);
  const r = await call('POST', '/auth/invite', { token, password, code: totp(secret) });
  expect(r.statusCode, r.body).toBe(200);
  return { secret, recoveryCodes: r.json().recoveryCodes as string[], info: info.json() };
}

describe('Painel da plataforma: equipe', () => {
  it('Proprietário convida o Suporte pela tela; o convidado cria a senha e cadastra o autenticador pelo link; Suporte só consulta', async () => {
    const sid = await owner();
    const inv = await call('POST', '/team', { email: 'Suporte@Lever.com', name: 'Ana Suporte', role: 'support' }, sid);
    expect(inv.statusCode, inv.body).toBe(201);
    expect(inv.json()).toMatchObject({ email: 'suporte@lever.com', role: 'support', roleLabel: 'Suporte', status: 'pending', invitedBy: 'Dono' });
    const token = await lastInvite();
    expect(t.email.sent.at(-1)).toMatchObject({ to: 'suporte@lever.com', subject: 'Convite para o painel da plataforma — Lever 360' });
    expect(t.email.sent.at(-1)!.html).toContain('<strong>Suporte</strong>');
    // antes de ativar, não entra (não tem senha)
    expect(await login('suporte@lever.com', 'qualquer-senha-forte', Buffer.alloc(20))).toBe(401);

    const info = await call('GET', `/auth/invite?token=${encodeURIComponent(token)}`);
    expect(info.json()).toMatchObject({ name: 'Ana Suporte', email: 'suporte@lever.com', roleLabel: 'Suporte' });
    expect(info.json().otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    const secret = base32Decode(info.json().secret);
    expect((await call('POST', '/auth/invite', { token, password: 'curta', code: totp(secret) })).statusCode).toBe(400);
    expect((await call('POST', '/auth/invite', { token, password: 'senha-do-suporte-forte', code: '000000' })).statusCode).toBe(401);
    const ok = await call('POST', '/auth/invite', { token, password: 'senha-do-suporte-forte', code: totp(secret) });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().recoveryCodes).toHaveLength(8);
    // uso único
    expect((await call('POST', '/auth/invite', { token, password: 'outra-senha-forte-123', code: totp(secret) })).statusCode).toBe(410);
    expect((await call('GET', `/auth/invite?token=${encodeURIComponent(token)}`)).statusCode).toBe(410);

    const sup = await login('suporte@lever.com', 'senha-do-suporte-forte', secret);
    expect(typeof sup).toBe('string');
    // código de recuperação do convite funciona no login
    const l = await call('POST', '/auth/login', { email: 'suporte@lever.com', password: 'senha-do-suporte-forte' });
    expect((await call('POST', '/auth/mfa', { challenge: l.json().challenge, recoveryCode: ok.json().recoveryCodes[0] })).statusCode).toBe(200);

    const team = await call('GET', '/team', undefined, sup as string);
    expect(team.json()).toMatchObject({ canManage: false });
    expect(team.json().items.map((x: any) => [x.email, x.roleLabel, x.status])).toEqual([['dono@lever.com', 'Proprietário', 'active'], ['suporte@lever.com', 'Suporte', 'active']]);
    expect((await call('POST', '/team', { email: 'x@lever.com', name: 'X', role: 'support' }, sup as string)).statusCode).toBe(403);
    expect((await call('PATCH', `/team/${team.json().items[0].id}`, { active: false }, sup as string)).statusCode).toBe(403);
    // sem sessão, nada
    expect((await call('GET', '/team')).statusCode).toBe(401);

    const audit = (await t.db.platform.query(`SELECT action FROM audit_log WHERE action LIKE 'platform.admin_%' ORDER BY id`)).rows.map((r) => r.action);
    expect(audit).toEqual(['platform.admin_invited', 'platform.admin_activated']);
    expect(JSON.stringify((await t.db.platform.query('SELECT metadata FROM audit_log')).rows)).not.toContain('senha-do-suporte-forte');
  });

  it('refazer o acesso do Suporte derruba a senha e o autenticador antigos; desativar derruba a sessão; nunca fica sem Proprietário', async () => {
    const sid = await owner();
    const me = (await call('GET', '/me', undefined, sid)).json().adminId;
    expect((await call('POST', '/team', { email: 'sup@lever.com', name: 'Sup', role: 'support' }, sid)).statusCode).toBe(201);
    const first = await lastInvite();
    // reenviar convite ainda pendente: o link anterior deixa de valer
    const supId = (await call('GET', '/team', undefined, sid)).json().items.find((x: any) => x.email === 'sup@lever.com').id;
    expect((await call('POST', `/team/${supId}/invite`, undefined, sid)).statusCode).toBe(200);
    expect((await call('GET', `/auth/invite?token=${encodeURIComponent(first)}`)).statusCode).toBe(410);
    const { secret } = await activate(await lastInvite(), 'senha-antiga-do-sup-1');
    const supSid = await login('sup@lever.com', 'senha-antiga-do-sup-1', secret) as string;

    // mesmo e-mail de novo: recusa
    expect((await call('POST', '/team', { email: 'SUP@lever.com', name: 'Outro', role: 'support' }, sid)).json().error).toBe('email_taken');

    // refazer acesso (perdeu o celular): senha e autenticador antigos não valem mais, sessão cai
    const reset = await call('POST', `/team/${supId}/invite`, undefined, sid);
    expect(reset.json()).toMatchObject({ status: 'pending' });
    expect(t.email.sent.length).toBeGreaterThan(0);
    const token2 = await lastInvite();
    expect(t.email.sent.at(-1)!.subject).toBe('Refaça seu acesso ao painel — Lever 360');
    expect((await call('GET', '/me', undefined, supSid)).statusCode).toBe(401);
    expect(await login('sup@lever.com', 'senha-antiga-do-sup-1', secret)).toBe(401);
    const again = await activate(token2, 'senha-nova-do-sup-22');
    expect(typeof (await login('sup@lever.com', 'senha-nova-do-sup-22', again.secret))).toBe('string');

    // a própria conta: nem cargo, nem desativar, nem refazer acesso (use "Esqueci minha senha")
    expect((await call('PATCH', `/team/${me}`, { role: 'support' }, sid)).json().error).toBe('self');
    expect((await call('PATCH', `/team/${me}`, { active: false }, sid)).json().error).toBe('self');
    expect((await call('POST', `/team/${me}/invite`, undefined, sid)).json().error).toBe('self');
    expect((await call('PATCH', `/team/${me}`, { name: 'Dono da Lever' }, sid)).statusCode).toBe(200);

    // promover a Proprietário e voltar; desativar derruba a sessão; conta inativa não recebe convite
    const sup2 = await login('sup@lever.com', 'senha-nova-do-sup-22', again.secret) as string;
    expect((await call('PATCH', `/team/${supId}`, { role: 'superadmin' }, sid)).json()).toMatchObject({ roleLabel: 'Proprietário' });
    expect((await call('PATCH', `/team/${supId}`, { role: 'support' }, sid)).json()).toMatchObject({ roleLabel: 'Suporte' });
    expect((await call('PATCH', `/team/${supId}`, { active: false }, sid)).json()).toMatchObject({ status: 'inactive' });
    expect((await call('GET', '/me', undefined, sup2)).statusCode).toBe(401);
    expect(await login('sup@lever.com', 'senha-nova-do-sup-22', again.secret)).toBe(401);
    expect((await call('POST', `/team/${supId}/invite`, undefined, sid)).json().error).toBe('inactive');
    expect((await call('PATCH', `/team/${supId}`, {}, sid)).statusCode).toBe(400);
    expect((await call('PATCH', '/team/00000000-0000-0000-0000-000000000000', { active: false }, sid)).statusCode).toBe(404);
  });

  it('esqueci minha senha é só do Proprietário; convite cai com 5 códigos errados ou vencido; quem é de empresa cliente não entra', async () => {
    const sid = await owner();
    expect((await call('POST', '/team', { email: 'sup@lever.com', name: 'Sup', role: 'support' }, sid)).statusCode).toBe(201);
    const token = await lastInvite();
    for (let i = 0; i < 5; i++) expect((await call('POST', '/auth/invite', { token, password: 'senha-do-suporte-forte', code: '111111' })).statusCode).toBe(401);
    const info = await call('GET', `/auth/invite?token=${encodeURIComponent(token)}`);
    expect(info.statusCode).toBe(410);
    const supId = (await call('GET', '/team', undefined, sid)).json().items.find((x: any) => x.email === 'sup@lever.com').id;
    await call('POST', `/team/${supId}/invite`, undefined, sid);
    const t2 = await lastInvite();
    await t.db.platform.query(`UPDATE platform_invites SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL`);
    expect((await call('GET', `/auth/invite?token=${encodeURIComponent(t2)}`)).statusCode).toBe(410);
    await call('POST', `/team/${supId}/invite`, undefined, sid);
    await activate(await lastInvite(), 'senha-do-suporte-forte');

    // Suporte pede link: mesma resposta, nenhum e-mail
    t.email.sent.length = 0;
    const a = await call('POST', '/auth/password/forgot', { email: 'sup@lever.com' });
    const b = await call('POST', '/auth/password/forgot', { email: OWNER });
    expect(a.json()).toEqual(b.json());
    await drainJobs(t.deps);
    expect(t.email.sent.map((m) => m.to)).toEqual([OWNER]);
    // link do Proprietário que virou Suporte antes de usar: não vale
    const m = t.email.sent[0].html.match(/\/admin\/redefinir-senha\?token=([^"&]+)/)!;
    const ownerId = (await t.db.platform.query('SELECT id FROM platform_admins WHERE email = $1', [OWNER])).rows[0].id;
    await t.db.platform.query(`UPDATE platform_admins SET role = 'superadmin' WHERE email = 'sup@lever.com'`);
    await t.db.platform.query(`UPDATE platform_admins SET role = 'support' WHERE id = $1`, [ownerId]);
    expect((await call('GET', `/auth/password/reset?token=${m[1]}`)).statusCode).toBe(410);

    // usuário de empresa cliente (mesmo Proprietário dela) não acessa o painel
    const s = await signup(t.app);
    expect((await t.app.inject({ method: 'GET', url: '/api/platform/team', headers: { cookie: s.cookie } })).statusCode).toBe(401);
  });
});
