import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { openSecret, sealSecret, secretHint } from '../lib/secretbox.js';
import { throttle } from '../lib/throttle.js';
import { ProviderError } from '../messaging/providers.js';
import { validHost, type MailboxConfig } from '../messaging/mailbox.js';
import { requireChannelKey } from './channels.js';
import { enqueue } from '../jobs/queue.js';
import { guard } from './common.js';

/**
 * Caixas de e-mail próprias (migration 029):
 *  - "Meu e-mail": cada pessoa conecta o próprio e-mail da empresa (IMAP + SMTP).
 *    O gerente também pode conectar pela pessoa.
 *  - "E-mail de marketing": um por empresa, só para campanhas (gerente ou acima).
 * Antes de salvar, testa o login nos dois servidores. A senha nunca volta para a tela.
 */

const host = z.string().trim().toLowerCase().max(253).refine(validHost, 'Servidor inválido. Use o nome, ex.: imap.hostinger.com');
const body = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  displayName: z.string().trim().min(1).max(80),
  username: z.string().trim().max(254).optional(), // vazio = o próprio e-mail
  password: z.string().min(1).max(500).optional(), // vazio na edição = mantém a salva
  imapHost: host,
  imapPort: z.literal(993).default(993),
  smtpHost: host,
  smtpPort: z.union([z.literal(465), z.literal(587)]).default(465),
});
type Body = z.infer<typeof body>;
const userParam = z.object({ userId: z.string().uuid() });
const syncBody = z.object({ days: z.number().int().min(0).max(30).default(7) });

type Target = { kind: 'seller'; userId: string } | { kind: 'marketing' };

async function loadTarget(c: Client, t: Target, lock = false) {
  const r = t.kind === 'seller'
    ? await c.query(`SELECT * FROM user_mailboxes WHERE kind = 'seller' AND user_id = $1 ${lock ? 'FOR UPDATE' : ''}`, [t.userId])
    : await c.query(`SELECT * FROM user_mailboxes WHERE kind = 'marketing' ${lock ? 'FOR UPDATE' : ''}`);
  return r.rows[0] ?? null;
}

const publicRow = (r: any) =>
  r && {
    id: r.id, kind: r.kind, user_id: r.user_id, email: r.email, display_name: r.display_name,
    imap_host: r.imap_host, imap_port: r.imap_port, smtp_host: r.smtp_host, smtp_port: r.smtp_port,
    username: r.username, secret_hint: r.secret_hint, status: r.status, last_error: r.last_error,
    last_sync_at: r.last_sync_at, updated_at: r.updated_at,
  };

export async function mailboxRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  /** Minha caixa; para gerente ou acima, também a de marketing e a situação da equipe. */
  app.get('/mailboxes', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      const mine = await loadTarget(c, { kind: 'seller', userId: a.userId });
      if (!atLeast(a.role, 'manager')) return { mine: publicRow(mine), marketing: null, team: null };
      const marketing = await loadTarget(c, { kind: 'marketing' });
      const team = (
        await c.query(
          `SELECT u.id AS user_id, u.name, u.email AS login_email, u.role, m.email, m.status, m.last_error, m.last_sync_at
             FROM users u LEFT JOIN user_mailboxes m ON m.user_id = u.id AND m.kind = 'seller'
            WHERE u.active ORDER BY u.name`,
        )
      ).rows;
      return { mine: publicRow(mine), marketing: publicRow(marketing), team };
    });
  });

  /**
   * Conecta ou altera. Testa o login (IMAP e SMTP) ANTES de gravar: senha errada não salva.
   * Trocar o endereço ou o servidor de leitura recomeça a leitura do ponto atual da caixa.
   */
  async function save(a: TenantAuth, t: Target, b: Body, ip: string) {
    const key = requireChannelKey(deps);
    await throttle(db.app, [{ key: `mailbox-test:user:${a.userId}`, max: 10, windowSeconds: 600 }]);
    const current = await db.withAuth(a, async (c) => {
      if (t.kind === 'seller') {
        const u = (await c.query('SELECT 1 FROM users WHERE id = $1 AND active', [t.userId])).rowCount;
        if (!u) throw notFound('Pessoa não encontrada');
      }
      return loadTarget(c, t);
    });
    const password = b.password ?? (current ? openSecret(current.secret_enc, key) : null);
    if (!password) throw unprocessable('Informe a senha da caixa de e-mail', 'password_required');
    const cfg: MailboxConfig = {
      email: b.email, displayName: b.displayName, username: b.username || b.email, password,
      imap: { host: b.imapHost, port: b.imapPort }, smtp: { host: b.smtpHost, port: b.smtpPort },
    };
    try {
      await deps.messaging.verifyMailbox(cfg); // fora da transação: fala com servidor externo
    } catch (e) {
      throw unprocessable(e instanceof ProviderError ? e.message : 'Não foi possível conectar à caixa de e-mail', 'mailbox_connect_failed');
    }
    const sealed = sealSecret(password, key);
    const hint = secretHint(password);
    return db.withAuth(a, async (c) => {
      const cur = await loadTarget(c, t, true);
      try {
        let row;
        if (!cur) {
          row = (await c.query(
            `INSERT INTO user_mailboxes (tenant_id, kind, user_id, email, display_name, imap_host, imap_port, smtp_host, smtp_port,
                                         username, secret_enc, secret_hint, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
            [a.tenantId, t.kind, t.kind === 'seller' ? t.userId : null, cfg.email, cfg.displayName, cfg.imap.host, cfg.imap.port,
             cfg.smtp.host, cfg.smtp.port, cfg.username, sealed, hint, a.userId],
          )).rows[0];
        } else {
          const restart = cur.email !== cfg.email || cur.imap_host !== cfg.imap.host || cur.username !== cfg.username;
          row = (await c.query(
            `UPDATE user_mailboxes SET email = $2, display_name = $3, imap_host = $4, imap_port = $5, smtp_host = $6, smtp_port = $7,
                    username = $8, secret_enc = $9, secret_hint = $10, status = 'active', last_error = NULL, updated_at = now(),
                    uid_validity = CASE WHEN $11 THEN NULL ELSE uid_validity END,
                    last_uid = CASE WHEN $11 THEN 0 ELSE last_uid END,
                    last_sync_at = CASE WHEN $11 THEN NULL ELSE last_sync_at END
              WHERE id = $1 RETURNING *`,
            [cur.id, cfg.email, cfg.displayName, cfg.imap.host, cfg.imap.port, cfg.smtp.host, cfg.smtp.port, cfg.username, sealed, hint, restart],
          )).rows[0];
        }
        await audit(c, {
          tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: cur ? 'mailbox.updated' : 'mailbox.connected',
          targetType: 'mailbox', targetId: row.id, ip,
        });
        return publicRow(row);
      } catch (e: any) {
        if (e?.code === '23505') throw conflict('Este e-mail já está conectado em outra caixa da empresa', 'mailbox_email_taken');
        throw e;
      }
    });
  }

  async function remove(a: TenantAuth, t: Target, ip: string) {
    return db.withAuth(a, async (c) => {
      const cur = await loadTarget(c, t, true);
      if (!cur) throw notFound('Nenhuma caixa conectada');
      await c.query('DELETE FROM user_mailboxes WHERE id = $1', [cur.id]);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'mailbox.removed', targetType: 'mailbox', targetId: cur.id, ip });
      return { ok: true };
    });
  }

  /**
   * "Ler agora": pede ao worker para ler a caixa (relendo os últimos N dias; nada duplica). A
   * API pública não tem o banco da plataforma em produção, então quem lê é o worker (job
   * mailbox.sync_now). A tela busca o resultado (o que entrou e o que foi ignorado) pelo id.
   */
  async function syncNow(a: TenantAuth, t: Target, days: number) {
    requireChannelKey(deps);
    await throttle(db.app, [{ key: `mailbox-sync:user:${a.userId}`, max: 6, windowSeconds: 600 }]);
    return db.withAuth(a, async (c) => {
      const cur = await loadTarget(c, t);
      if (!cur) throw notFound('Nenhuma caixa conectada');
      if (cur.sync_locked_until && new Date(cur.sync_locked_until) > new Date()) {
        throw conflict('A caixa está sendo lida agora. Tente de novo em alguns segundos.', 'mailbox_busy');
      }
      const requestId = randomUUID();
      await enqueue(c, { type: 'mailbox.sync_now', tenantId: a.tenantId, payload: { mailboxId: cur.id, days, requestId }, dedupeKey: `mailbox-sync-now:${requestId}` });
      return { requestId };
    });
  }
  /** Resultado do "Ler agora": pronto quando o worker gravou o resultado deste pedido. */
  async function syncResult(a: TenantAuth, t: Target, requestId: string) {
    return db.withAuth(a, async (c) => {
      const cur = await loadTarget(c, t);
      if (!cur) throw notFound('Nenhuma caixa conectada');
      const r = cur.sync_report;
      if (!r || r.requestId !== requestId) return { done: false };
      return { done: true, ok: r.ok, error: r.error, imported: r.imported, skipped: r.skipped ?? [] };
    });
  }
  const requestParam = z.object({ requestId: z.string().uuid() });
  app.post('/mailboxes/me/sync', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    reply.code(202);
    return syncNow(a, { kind: 'seller', userId: a.userId }, syncBody.parse(req.body ?? {}).days);
  });
  app.get('/mailboxes/me/sync/:requestId', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return syncResult(a, { kind: 'seller', userId: a.userId }, requestParam.parse(req.params).requestId);
  });
  app.post('/mailboxes/marketing/sync', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    reply.code(202);
    return syncNow(a, { kind: 'marketing' }, syncBody.parse(req.body ?? {}).days);
  });
  app.get('/mailboxes/marketing/sync/:requestId', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    return syncResult(a, { kind: 'marketing' }, requestParam.parse(req.params).requestId);
  });

  app.put('/mailboxes/me', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return save(a, { kind: 'seller', userId: a.userId }, body.parse(req.body), req.ip);
  });
  app.delete('/mailboxes/me', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return remove(a, { kind: 'seller', userId: a.userId }, req.ip);
  });

  /** Gerente conecta/desconecta pela pessoa da equipe. */
  app.put('/mailboxes/users/:userId', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { userId } = userParam.parse(req.params);
    return save(a, { kind: 'seller', userId }, body.parse(req.body), req.ip);
  });
  app.delete('/mailboxes/users/:userId', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { userId } = userParam.parse(req.params);
    return remove(a, { kind: 'seller', userId }, req.ip);
  });

  app.put('/mailboxes/marketing', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    return save(a, { kind: 'marketing' }, body.parse(req.body), req.ip);
  });
  app.delete('/mailboxes/marketing', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    return remove(a, { kind: 'marketing' }, req.ip);
  });

}
