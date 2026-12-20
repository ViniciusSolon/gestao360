import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { authOf } from '../auth/guards.js';
import { guard } from './common.js';

/**
 * Notificações dentro do sistema (migration 045): hoje criadas pela ação "Enviar notificação"
 * das automações. Cada pessoa vê e marca como lidas só as suas (o banco garante).
 */
const readBody = z.object({ ids: z.array(z.coerce.number().int().positive()).max(200).optional() });

export async function notificationRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/notifications', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      const rows = (await c.query(
        `SELECT n.id, n.title, n.body, n.lead_id, l.name AS lead_name, n.read_at, n.created_at, au.name AS automation_name
           FROM notifications n LEFT JOIN leads l ON l.id = n.lead_id LEFT JOIN automations au ON au.id = n.automation_id
          WHERE n.user_id = $1 ORDER BY n.id DESC LIMIT 30`, [a.userId])).rows;
      const unread = (await c.query('SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL', [a.userId])).rows[0].n;
      return {
        unread,
        notifications: rows.map((r) => ({
          id: Number(r.id), title: r.title, body: r.body, leadId: r.lead_id, leadName: r.lead_name,
          automationName: r.automation_name, readAt: r.read_at, createdAt: r.created_at,
        })),
      };
    });
  });

  /** Marca como lidas (as escolhidas, ou todas). */
  app.post('/notifications/read', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const b = readBody.parse(req.body ?? {});
    return db.withAuth(a, async (c) => {
      const r = b.ids?.length
        ? await c.query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL AND id = ANY($2)', [a.userId, b.ids])
        : await c.query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [a.userId]);
      return { marked: r.rowCount ?? 0 };
    });
  });
}
