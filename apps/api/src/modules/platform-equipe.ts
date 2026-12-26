/**
 * Painel da plataforma › Equipe (migration 068): o Proprietário convida e gerencia as contas do
 * painel pela tela, sem terminal.
 *
 *  - Cargos: superadmin = "Proprietário" (dono da Lever: pode tudo, recupera a própria senha por
 *    e-mail) e support = "Suporte" (só consulta; quem refaz o acesso dele é o Proprietário).
 *  - Convite por e-mail (48 h, uso único, 5 tentativas): a pessoa cria a senha e cadastra o app
 *    autenticador; o código precisa conferir com o segredo gerado no convite. Ao ativar, recebe
 *    os códigos de recuperação uma única vez.
 *  - "Refazer acesso" apaga senha, autenticador, códigos e sessões da conta e manda outro convite.
 *  - Ninguém muda o próprio cargo nem se desativa: sempre sobra um Proprietário (quem está agindo).
 */
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { hashPassword, newToken, sha256 } from '../lib/crypto.js';
import { conflict, gone, notFound, unauthorized, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { base32Encode, decryptSecret, encryptSecret, newRecoveryCodes, newTotpSecret, normalizeRecoveryCode, otpauthUrl, verifyTotp } from '../lib/totp.js';
import { enqueue } from '../jobs/queue.js';
import type { Client } from '../db/db.js';
import { idParam, params } from './common.js';

export const ROLE_LABEL = { superadmin: 'Proprietário', support: 'Suporte' } as const;
const INVITE_TTL_MS = 48 * 60 * 60 * 1000;
const MAX_INVITE_ATTEMPTS = 5;
const ISSUER = 'Lever 360 Painel';

const roleEnum = z.enum(['superadmin', 'support']);
const inviteBody = z.object({
  email: z.string().trim().toLowerCase().email().max(200),
  name: z.string().trim().min(1).max(120),
  role: roleEnum,
}).strict();
const patchBody = z.object({ name: z.string().trim().min(1).max(120).optional(), role: roleEnum.optional(), active: z.boolean().optional() })
  .strict().refine((b) => Object.keys(b).length > 0, 'Nada para alterar');
const tokenSchema = z.string().min(20).max(200);

export async function platformTeamRoutes(app: FastifyInstance, deps: Deps, h: {
  pre: { preHandler: preHandlerHookHandler[] };
  preWrite: { preHandler: preHandlerHookHandler[] };
  loginLimits: (route: string, ip: string, email?: string) => Promise<unknown>;
}) {
  const { db, config } = deps;
  const mfaKey = () => config.PLATFORM_MFA_KEY!;

  /** Novo convite da conta: invalida os anteriores e manda o e-mail. */
  async function sendInvite(c: Client, admin: { id: string; email: string; name: string; role: 'superadmin' | 'support' }, by: { adminId: string; name: string }, reset: boolean) {
    await c.query('UPDATE platform_invites SET used_at = now() WHERE admin_id = $1 AND used_at IS NULL', [admin.id]);
    const token = newToken();
    await c.query(
      'INSERT INTO platform_invites (admin_id, token_hash, totp_secret_enc, expires_at, created_by) VALUES ($1, $2, $3, $4, $5)',
      [admin.id, sha256(token), encryptSecret(newTotpSecret(), mfaKey()), new Date(Date.now() + INVITE_TTL_MS), by.adminId],
    );
    const url = `${config.APP_PUBLIC_URL}/admin/convite?token=${encodeURIComponent(token)}`;
    await enqueue(c, {
      type: 'email.platform_invite',
      payload: { to: admin.email, name: admin.name, url, role: ROLE_LABEL[admin.role], invitedBy: by.name, reset },
      dedupeKey: `email:platform-invite:${sha256(token)}`,
    });
  }

  const row = (r: any) => ({
    id: r.id, email: r.email, name: r.name, role: r.role, roleLabel: ROLE_LABEL[r.role as 'superadmin'],
    active: r.active, createdAt: r.created_at,
    // pendente = ainda não ativou (sem senha/autenticador)
    status: !r.active ? 'inactive' : r.ready ? 'active' : 'pending',
    inviteExpiresAt: r.invite_expires_at, invitedBy: r.invited_by,
  });
  const listSql = `
    SELECT a.id, a.email, a.name, a.role, a.active, a.created_at, a.totp_secret_enc IS NOT NULL AS ready, cb.name AS invited_by,
           (SELECT max(i.expires_at) FROM platform_invites i WHERE i.admin_id = a.id AND i.used_at IS NULL AND i.expires_at > now()) AS invite_expires_at
      FROM platform_admins a LEFT JOIN platform_admins cb ON cb.id = a.created_by`;

  app.get('/team', h.pre, async (req) => {
    const rows = (await db.platform.query(`${listSql} ORDER BY a.active DESC, (a.role = 'superadmin') DESC, lower(a.name)`)).rows;
    return { me: req.platformAuth!.adminId, canManage: req.platformAuth!.role === 'superadmin', items: rows.map(row) };
  });

  app.post('/team', h.preWrite, async (req, reply) => {
    const me = req.platformAuth!;
    const b = inviteBody.parse(req.body);
    const created = await db.withPlatform(async (c) => {
      const exists = (await c.query('SELECT 1 FROM platform_admins WHERE lower(email) = $1', [b.email])).rowCount;
      if (exists) throw conflict('Já existe uma conta do painel com esse e-mail', 'email_taken');
      const r = (await c.query(
        'INSERT INTO platform_admins (email, name, role, password_hash, totp_secret_enc, created_by) VALUES ($1, $2, $3, NULL, NULL, $4) RETURNING id',
        [b.email, b.name, b.role, me.adminId],
      )).rows[0];
      await sendInvite(c, { id: r.id, email: b.email, name: b.name, role: b.role }, { adminId: me.adminId, name: me.name }, false);
      await audit(c, { tenantId: null, actorType: 'platform_admin', actorId: me.adminId, action: 'platform.admin_invited', targetId: r.id, metadata: { role: b.role }, ip: req.ip });
      return (await c.query(`${listSql} WHERE a.id = $1`, [r.id])).rows[0];
    });
    return reply.status(201).send(row(created));
  });

  /** Reenviar convite (pendente) ou refazer o acesso (perdeu o celular, esqueceu a senha do Suporte). */
  app.post('/team/:id/invite', h.preWrite, async (req) => {
    const me = req.platformAuth!;
    const { id } = params(idParam, req);
    if (id === me.adminId) throw unprocessable('Para a sua própria conta, use "Esqueci minha senha" na tela de entrada.', 'self');
    return db.withPlatform(async (c) => {
      const a = (await c.query('SELECT id, email, name, role, active, totp_secret_enc IS NOT NULL AS ready FROM platform_admins WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!a) throw notFound('Conta não encontrada');
      if (!a.active) throw unprocessable('Reative a conta antes de mandar o convite', 'inactive');
      const reset = a.ready;
      if (reset) {
        // o acesso antigo deixa de valer na hora
        await c.query('UPDATE platform_admins SET password_hash = NULL, totp_secret_enc = NULL, totp_last_step = NULL WHERE id = $1', [id]);
        await c.query('DELETE FROM platform_recovery_codes WHERE admin_id = $1', [id]);
        await c.query('UPDATE platform_password_resets SET used_at = now() WHERE admin_id = $1 AND used_at IS NULL', [id]);
      }
      await c.query('DELETE FROM platform_sessions WHERE admin_id = $1', [id]);
      await c.query('DELETE FROM platform_login_challenges WHERE admin_id = $1', [id]);
      await sendInvite(c, a, { adminId: me.adminId, name: me.name }, reset);
      await audit(c, { tenantId: null, actorType: 'platform_admin', actorId: me.adminId, action: reset ? 'platform.admin_access_reset' : 'platform.admin_invite_resent', targetId: id, ip: req.ip });
      return row((await c.query(`${listSql} WHERE a.id = $1`, [id])).rows[0]);
    });
  });

  app.patch('/team/:id', h.preWrite, async (req) => {
    const me = req.platformAuth!;
    const { id } = params(idParam, req);
    const b = patchBody.parse(req.body);
    if (id === me.adminId && (b.role !== undefined || b.active !== undefined)) {
      throw unprocessable('Você não pode mudar o próprio cargo nem desativar a própria conta. Peça a outro Proprietário.', 'self');
    }
    return db.withPlatform(async (c) => {
      // trava os Proprietários: dois pedidos ao mesmo tempo não deixam o painel sem nenhum
      await c.query(`SELECT id FROM platform_admins WHERE role = 'superadmin' FOR UPDATE`);
      const a = (await c.query('SELECT id, role, active FROM platform_admins WHERE id = $1', [id])).rows[0];
      if (!a) throw notFound('Conta não encontrada');
      const sets: string[] = []; const vals: unknown[] = [id];
      if (b.name !== undefined) { vals.push(b.name); sets.push(`name = $${vals.length}`); }
      if (b.role !== undefined) { vals.push(b.role); sets.push(`role = $${vals.length}`); }
      if (b.active !== undefined) { vals.push(b.active); sets.push(`active = $${vals.length}`); }
      await c.query(`UPDATE platform_admins SET ${sets.join(', ')} WHERE id = $1`, vals);
      const owners = (await c.query(`SELECT count(*)::int AS n FROM platform_admins WHERE role = 'superadmin' AND active AND totp_secret_enc IS NOT NULL`)).rows[0].n;
      if (owners < 1) throw unprocessable('O painel precisa de pelo menos um Proprietário ativo', 'last_owner');
      if (b.active === false) {
        await c.query('DELETE FROM platform_sessions WHERE admin_id = $1', [id]);
        await c.query('DELETE FROM platform_login_challenges WHERE admin_id = $1', [id]);
        await c.query('UPDATE platform_invites SET used_at = now() WHERE admin_id = $1 AND used_at IS NULL', [id]);
      }
      await audit(c, { tenantId: null, actorType: 'platform_admin', actorId: me.adminId, action: 'platform.admin_updated', targetId: id,
        metadata: { ...(b.role ? { role: b.role } : {}), ...(b.active !== undefined ? { active: b.active } : {}), ...(b.name ? { name: true } : {}) }, ip: req.ip });
      return row((await c.query(`${listSql} WHERE a.id = $1`, [id])).rows[0]);
    });
  });

  // ------------------------------------------------------------ Aceitar o convite
  const inviteGone = () => gone('Convite inválido, vencido ou já usado. Peça um novo a um Proprietário do painel.');
  const inviteLookup = async (token: string) => (await db.platform.query(
    `SELECT i.id, i.admin_id, i.totp_secret_enc, a.name, a.email, a.role FROM platform_invites i JOIN platform_admins a ON a.id = i.admin_id
      WHERE i.token_hash = $1 AND i.used_at IS NULL AND i.expires_at > now() AND i.attempts < $2 AND a.active AND a.totp_secret_enc IS NULL`,
    [sha256(token), MAX_INVITE_ATTEMPTS],
  )).rows[0] as { id: string; admin_id: string; totp_secret_enc: string; name: string; email: string; role: 'superadmin' | 'support' } | undefined;

  /** Dados da tela de ativação: nome, cargo e o segredo para cadastrar no autenticador. */
  app.get('/auth/invite', async (req) => {
    const { token } = z.object({ token: tokenSchema }).parse(req.query);
    await h.loginLimits('invite-info', req.ip);
    const i = await inviteLookup(token);
    if (!i) throw inviteGone();
    const secret = decryptSecret(i.totp_secret_enc, mfaKey());
    return { name: i.name, email: i.email, role: i.role, roleLabel: ROLE_LABEL[i.role], otpauthUrl: otpauthUrl(ISSUER, i.email, secret), secret: base32Encode(secret) };
  });

  /** Ativa: senha nova + código do autenticador recém-cadastrado. Devolve os códigos de recuperação (uma vez). */
  app.post('/auth/invite', async (req) => {
    const b = z.object({
      token: tokenSchema,
      password: z.string().min(14, 'A senha do painel precisa ter ao menos 14 caracteres').max(200),
      code: z.string().regex(/^\d{6}$/, 'Código de 6 dígitos'),
    }).strict().parse(req.body);
    await h.loginLimits('invite', req.ip);
    // a tentativa conta fora da transação, para valer mesmo com o código errado
    const inv = (await db.platform.query(
      `UPDATE platform_invites SET attempts = attempts + 1
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() AND attempts < $2 RETURNING id, admin_id, totp_secret_enc`,
      [sha256(b.token), MAX_INVITE_ATTEMPTS],
    )).rows[0];
    if (!inv) throw inviteGone();
    const step = verifyTotp(decryptSecret(inv.totp_secret_enc, mfaKey()), b.code);
    if (step === null) throw unauthorized('Código inválido. Confira se cadastrou a conta certa no app autenticador e se o horário do celular está certo.');
    const pwHash = await hashPassword(b.password);
    const codes = newRecoveryCodes();
    await db.withPlatform(async (c) => {
      const done = await c.query('UPDATE platform_invites SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id', [inv.id]);
      if (!done.rowCount) throw inviteGone();
      const upd = await c.query(
        `UPDATE platform_admins SET password_hash = $2, totp_secret_enc = $3, totp_last_step = $4
          WHERE id = $1 AND active AND totp_secret_enc IS NULL`,
        [inv.admin_id, pwHash, inv.totp_secret_enc, step],
      );
      if (!upd.rowCount) throw inviteGone();
      await c.query('DELETE FROM platform_recovery_codes WHERE admin_id = $1', [inv.admin_id]);
      for (const code of codes) await c.query('INSERT INTO platform_recovery_codes (admin_id, code_hash) VALUES ($1, $2)', [inv.admin_id, sha256(normalizeRecoveryCode(code))]);
      await audit(c, { tenantId: null, actorType: 'platform_admin', actorId: inv.admin_id, action: 'platform.admin_activated', ip: req.ip });
    });
    return { ok: true, recoveryCodes: codes };
  });
}
