import { loadAccess } from '../lib/access.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { hashPassword, newToken, sha256, verifyPassword } from '../lib/crypto.js';
import { conflict, gone, unauthorized, unprocessable } from '../lib/errors.js';
import { audit, consumeSeat } from '../lib/limits.js';
import { throttle } from '../lib/throttle.js';
import {
  SESSION_TTL_MS,
  cookieNames,
  authOf,
  setSessionCookie,
  tenantIsUsable,
} from '../auth/guards.js';
import { sessionOnly } from './common.js';
import { applyInviteDetails } from './users.js';
import { issuePasswordReset, SELF_RESET_TTL_MS } from '../lib/password-reset.js';
import { enqueue } from '../jobs/queue.js';
import type { Client } from '../db/db.js';

const password = z.string().min(10, 'A senha precisa ter ao menos 10 caracteres').max(200);
const email = z.string().trim().toLowerCase().email().max(200);

const loginBody = z.object({ email, password: z.string().min(1).max(200) });
/** O nome só é pedido quando o convite não trouxe um (convites da plataforma já trazem). */
const acceptBody = z.object({ token: z.string().min(20).max(200), name: z.string().trim().min(1).max(120).optional(), password });
const inviteQuery = z.object({ token: z.string().min(20).max(200) });

const ROLE_LABEL: Record<string, string> = { owner: 'Proprietário', admin: 'Administrador', manager: 'Gerente', seller: 'Vendedor' };

async function createSession(c: Client, tenantId: string, userId: string) {
  const token = newToken();
  await c.query(`INSERT INTO sessions (token_hash, tenant_id, user_id, expires_at) VALUES ($1, $2, $3, $4)`, [
    sha256(token),
    tenantId,
    userId,
    new Date(Date.now() + SESSION_TTL_MS),
  ]);
  return token;
}

export async function authRoutes(app: FastifyInstance, deps: Deps) {
  const { db, config } = deps;
  const TENANT_COOKIE = cookieNames(config.cookieSecure).tenant;
  // Rate limit no Postgres por IP e por e-mail (SEC-08/SEC-10)
  const limits = (route: string, ip: string, email?: string) =>
    throttle(db.app, [
      { key: `${route}:ip:${ip}`, max: config.AUTH_RATE_LIMIT_PER_MIN, windowSeconds: 60 },
      ...(email ? [{ key: `${route}:email:${email}`, max: config.AUTH_EMAIL_LIMIT_PER_15MIN, windowSeconds: 900 }] : []),
    ]);

  // Não existe cadastro público: a plataforma cria a empresa e envia o link de acesso
  // (lib/tenants.ts). Sem rota de signup, ninguém de fora consegue criar conta.

  /** Dados do convite para a tela "Você foi convidado para…" (antes de definir a senha). */
  app.get('/auth/invite', async (req) => {
    const { token } = inviteQuery.parse(req.query);
    await limits('invite-info', req.ip);
    const inv = await db.withAnon(async (c) => (await c.query('SELECT * FROM auth_invite_lookup($1)', [sha256(token)])).rows[0]);
    if (!inv) throw gone('Link inválido, expirado ou já utilizado');
    return { tenantName: inv.tenant_name, name: inv.name, email: inv.email, role: inv.role, roleLabel: ROLE_LABEL[inv.role] ?? inv.role };
  });

  app.post('/auth/login', async (req, reply) => {
    const b = loginBody.parse(req.body);
    await limits('login', req.ip, b.email);
    const user = await db.withAnon(async (c) => (await c.query('SELECT * FROM auth_login_lookup($1)', [b.email])).rows[0]);
    const ok = await verifyPassword(b.password, user?.password_hash ?? null);
    if (!user || !ok || !user.active) throw unauthorized('E-mail ou senha inválidos');
    const token = await db.withTenant(user.tenant_id, async (c) => {
      await audit(c, { tenantId: user.tenant_id, actorType: 'user', actorId: user.user_id, action: 'user.login', ip: req.ip });
      return createSession(c, user.tenant_id, user.user_id);
    });
    setSessionCookie(reply, TENANT_COOKIE, token, config.cookieSecure, SESSION_TTL_MS);
    return { ok: true };
  });

  app.post('/auth/logout', { preHandler: sessionOnly(deps) }, async (req, reply) => {
    const auth = authOf(req);
    const token = req.cookies[TENANT_COOKIE]!;
    await db.withAuth(auth, (c) => c.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]));
    reply.clearCookie(TENANT_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/auth/me', { preHandler: sessionOnly(deps) }, async (req) => {
    const a = authOf(req);
    const usable = tenantIsUsable(a);
    // Menu do cargo (Gestão de acesso): itens visíveis e ordem
    const access = await db.withAuth(a, (c) => loadAccess(c, a.tenantId, a.role));
    return {
      access,
      user: { id: a.userId, name: a.name, email: a.email, role: a.role },
      tenant: {
        id: a.tenantId,
        name: a.tenantName,
        status: a.tenantStatus,
        trialEndsAt: a.trialEndsAt,
        usable: usable.ok,
        blockedReason: usable.ok ? null : usable.reason,
      },
    };
  });

  app.post('/auth/accept-invite', async (req, reply) => {
    const b = acceptBody.parse(req.body);
    await limits('accept-invite', req.ip);
    const tokenHash = sha256(b.token);
    const inv = await db.withAnon(async (c) => (await c.query('SELECT * FROM auth_invite_lookup($1)', [tokenHash])).rows[0]);
    if (!inv) throw gone('Convite inválido, expirado ou já utilizado');
    const name = inv.name ?? b.name;
    if (!name) throw unprocessable('Informe seu nome', 'name_required');
    const pwHash = await hashPassword(b.password);
    const token = await db.withTenant(inv.tenant_id, async (c) => {
      // Operação atômica: só um aceite "vence"; o segundo não encontra linha pendente
      const upd = await c.query(
        `UPDATE invites SET accepted_at = now()
          WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()
          RETURNING id`,
        [inv.invite_id],
      );
      if (!upd.rowCount) throw conflict('Convite já utilizado', 'invite_used');
      await consumeSeat(c);
      const u = await c.query(
        `INSERT INTO users (tenant_id, name, email, password_hash, role) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [inv.tenant_id, name, inv.email, pwHash, inv.role],
      );
      // Cadastro feito pelo administrador no "Novo usuário" (perfil, departamento, squads…)
      await applyInviteDetails(c, inv.tenant_id, u.rows[0].id, inv.invite_id);
      await audit(c, { tenantId: inv.tenant_id, actorType: 'user', actorId: u.rows[0].id, action: 'invite.accepted', targetId: inv.invite_id, ip: req.ip });
      return createSession(c, inv.tenant_id, u.rows[0].id);
    });
    setSessionCookie(reply, TENANT_COOKIE, token, config.cookieSecure, SESSION_TTL_MS);
    return reply.status(201).send({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Esqueci minha senha
  // ---------------------------------------------------------------------------
  const GENERIC = { ok: true, message: 'Se este e-mail tiver uma conta ativa, enviamos um link para criar uma nova senha. Confira a caixa de entrada e o spam.' };

  /**
   * Sempre responde a mesma coisa (não revela se o e-mail existe). Limite por IP e por
   * e-mail. Usuário inativo ou de conta bloqueada não recebe link.
   */
  app.post('/auth/password/forgot', async (req) => {
    const b = z.object({ email }).parse(req.body);
    await throttle(db.app, [
      { key: `pw-forgot:ip:${req.ip}`, max: 5, windowSeconds: 900 },
      { key: `pw-forgot:email:${b.email}`, max: 3, windowSeconds: 3600 },
    ]);
    const user = await db.withAnon(async (c) => (await c.query('SELECT * FROM auth_login_lookup($1)', [b.email])).rows[0]);
    if (!user || !user.active) return GENERIC;
    await db.withTenant(user.tenant_id, async (c) => {
      const t = (await c.query(`SELECT status FROM tenants WHERE id = $1`, [user.tenant_id])).rows[0];
      if (!t || !['active', 'past_due', 'trialing'].includes(t.status)) return;
      const u = (await c.query('SELECT name, email FROM users WHERE id = $1', [user.user_id])).rows[0];
      const r = await issuePasswordReset(c, config.APP_PUBLIC_URL, { tenantId: user.tenant_id, userId: user.user_id, createdBy: null, ttlMs: SELF_RESET_TTL_MS });
      await enqueue(c, { type: 'email.password_reset', tenantId: user.tenant_id, payload: { to: u.email, name: u.name, url: r.url, byAdmin: false }, dedupeKey: `email:pwreset:${sha256(r.url)}` });
      await audit(c, { tenantId: user.tenant_id, actorType: 'user', actorId: user.user_id, action: 'auth.password_reset_requested', ip: req.ip });
    });
    return GENERIC;
  });

  /** Dados para a tela "Criar nova senha" (antes de digitar a senha). */
  app.get('/auth/password/reset', async (req) => {
    const { token } = z.object({ token: z.string().min(20).max(200) }).parse(req.query);
    await limits('pw-reset-info', req.ip);
    const r = await db.withAnon(async (c) => (await c.query('SELECT * FROM auth_password_reset_lookup($1)', [sha256(token)])).rows[0]);
    if (!r) throw gone('Link inválido, vencido ou já usado. Peça um novo em "Esqueci minha senha".');
    // e-mail mascarado: só para a pessoa reconhecer a conta
    const [local, domain] = String(r.email).split('@');
    return { name: r.name, email: `${local.slice(0, 2)}${'•'.repeat(Math.max(1, local.length - 2))}@${domain}` };
  });

  /** Grava a nova senha: link de uso único; derruba as sessões abertas da pessoa. */
  app.post('/auth/password/reset', async (req) => {
    const b = z.object({ token: z.string().min(20).max(200), password }).parse(req.body);
    await limits('pw-reset', req.ip);
    const r = await db.withAnon(async (c) => (await c.query('SELECT * FROM auth_password_reset_lookup($1)', [sha256(b.token)])).rows[0]);
    if (!r) throw gone('Link inválido, vencido ou já usado. Peça um novo em "Esqueci minha senha".');
    const pwHash = await hashPassword(b.password);
    await db.withTenant(r.tenant_id, async (c) => {
      // Atômico: dois envios ao mesmo tempo — só um troca a senha
      const used = await c.query(
        'UPDATE password_resets SET used_at = now() WHERE id = $1 AND used_at IS NULL AND expires_at > now() RETURNING id', [r.reset_id],
      );
      if (!used.rowCount) throw gone('Este link já foi usado. Peça um novo em "Esqueci minha senha".');
      await c.query('UPDATE users SET password_hash = $2 WHERE id = $1 AND active', [r.user_id, pwHash]);
      await c.query('DELETE FROM sessions WHERE user_id = $1', [r.user_id]);
      await audit(c, { tenantId: r.tenant_id, actorType: 'user', actorId: r.user_id, action: 'auth.password_reset_done', ip: req.ip });
    });
    return { ok: true };
  });
}
