import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { authOf } from '../auth/guards.js';
import { notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { ACCESS_ITEMS, allowedValues, CONFIG_ROLES, DEFAULT_ORDER, isAccessKey, resolveAccess } from '../lib/access.js';
import { featureGuard, idParam, params } from './common.js';

/**
 * Organização › Gestão de acesso (migration 030): o que cada cargo vê no menu e em que ordem.
 * Só administrador ou proprietário. O proprietário sempre vê tudo.
 */
const roleParam = z.object({ role: z.enum(CONFIG_ROLES) });
const numberAccessBody = z.object({
  restricted: z.boolean(),
  sellerIds: z.array(z.string().uuid()).max(500),
});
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

  /**
   * Números de WhatsApp da empresa por vendedor (migration 052): cada número fica liberado para
   * todos os vendedores (padrão) ou só para os escolhidos. Números próprios de vendedor ficam de fora.
   */
  app.get('/access/wa-numbers', pre, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      const numbers = (await c.query(
        `SELECT n.id, coalesce(n.label, CASE WHEN n.display_phone IS NOT NULL THEN '+' || n.display_phone END, 'ID ' || n.phone_number_id, 'WhatsApp (QR Code)') AS name,
                n.provider, n.is_default, (n.secret_enc IS NOT NULL) AS connected, n.sellers_restricted AS restricted,
                coalesce((SELECT array_agg(ws.user_id ORDER BY ws.created_at) FROM wa_number_sellers ws WHERE ws.number_id = n.id), '{}') AS seller_ids
           FROM wa_numbers n WHERE n.owner_user_id IS NULL ORDER BY n.is_default DESC, n.created_at`,
      )).rows;
      const sellers = (await c.query(`SELECT id, name FROM users WHERE role = 'seller' AND active ORDER BY name`)).rows;
      return { numbers, sellers };
    });
  });

  app.put('/access/wa-numbers/:id', pre, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = numberAccessBody.parse(req.body);
    const ids = [...new Set(b.sellerIds)];
    return db.withAuth(a, async (c) => {
      const n = (await c.query('SELECT id FROM wa_numbers WHERE id = $1 AND owner_user_id IS NULL FOR UPDATE', [id])).rows[0];
      if (!n) throw notFound('Número não encontrado');
      if (ids.length) {
        const ok = Number((await c.query(`SELECT count(*) FROM users WHERE id = ANY($1::uuid[]) AND role = 'seller'`, [ids])).rows[0].count);
        if (ok !== ids.length) throw unprocessable('Escolha apenas vendedores desta empresa', 'invalid_user');
      }
      await c.query('UPDATE wa_numbers SET sellers_restricted = $2, updated_at = now() WHERE id = $1', [id, b.restricted]);
      await c.query('DELETE FROM wa_number_sellers WHERE number_id = $1', [id]);
      if (b.restricted && ids.length) {
        await c.query(
          `INSERT INTO wa_number_sellers (tenant_id, number_id, user_id, created_by) SELECT $1, $2, u, $4 FROM unnest($3::uuid[]) u`,
          [a.tenantId, id, ids, a.userId],
        );
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'access.wa_number_updated', targetId: id, metadata: { restricted: b.restricted, sellers: b.restricted ? ids.length : null }, ip: req.ip });
      return { id, restricted: b.restricted, seller_ids: b.restricted ? ids : [] };
    });
  });
}
