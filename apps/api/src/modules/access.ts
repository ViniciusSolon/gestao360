import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { authOf } from '../auth/guards.js';
import { unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { ACCESS_ITEMS, allowedValues, CONFIG_ROLES, DEFAULT_ORDER, isAccessKey, resolveAccess } from '../lib/access.js';
import { featureGuard } from './common.js';

/**
 * Organização › Gestão de acesso (migration 030): o que cada cargo vê no menu e em que ordem.
 * Só administrador ou proprietário. O proprietário sempre vê tudo.
 */
const roleParam = z.object({ role: z.enum(CONFIG_ROLES) });
const putBody = z.object({
  items: z.record(z.string().max(60), z.boolean()).refine((o) => Object.keys(o).length <= 50, 'Itens demais'),
  order: z.array(z.string().max(60)).max(100),
});

export async function accessRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;
  const pre = { preHandler: featureGuard(deps, 'organizacao.acesso', 'admin') };

  app.get('/access', pre, async (req) => {
    const a = authOf(req);
    const rows = await db.withAuth(a, async (c) => (await c.query('SELECT role, items, menu_order FROM role_access')).rows);
    const roles = Object.fromEntries(CONFIG_ROLES.map((r) => {
      const row = rows.find((x) => x.role === r) ?? null;
      return [r, {
        ...resolveAccess(r, row),
        defaults: resolveAccess(r, null).items,
        rules: Object.fromEntries(ACCESS_ITEMS.map((it) => [it.key, allowedValues(r, it.key)])),
      }];
    }));
    return { defaultOrder: DEFAULT_ORDER, roles };
  });

  /** Grava o acesso de um cargo. Só guarda o que difere do padrão; recusa liberar o que não pode. */
  app.put('/access/:role', pre, async (req) => {
    const a = authOf(req);
    const { role } = roleParam.parse(req.params);
    const b = putBody.parse(req.body);
    const base = resolveAccess(role, null).items;
    const items: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(b.items)) {
      if (!isAccessKey(k)) throw unprocessable(`Item desconhecido: ${k}`, 'invalid_item');
      if (v === base[k]) continue;
      const rule = allowedValues(role, k);
      if (v && !rule.canShow) throw unprocessable('Este item não pode ser liberado para este cargo', 'item_not_grantable');
      if (!v && !rule.canHide) throw unprocessable('Este item não pode ser escondido', 'item_locked');
      items[k] = v;
    }
    if (b.order.some((k) => !DEFAULT_ORDER.includes(k))) throw unprocessable('Ordem com item desconhecido', 'invalid_item');
    const order = [...new Set(b.order)];
    await db.withAuth(a, async (c) => {
      await c.query(
        `INSERT INTO role_access (tenant_id, role, items, menu_order, updated_by) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, role) DO UPDATE SET items = EXCLUDED.items, menu_order = EXCLUDED.menu_order,
                updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [a.tenantId, role, JSON.stringify(items), JSON.stringify(order), a.userId],
      );
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'access.updated', targetType: 'role', metadata: { role }, ip: req.ip });
    });
    return resolveAccess(role, { items, menu_order: order });
  });
}
