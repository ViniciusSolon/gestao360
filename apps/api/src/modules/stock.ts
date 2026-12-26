/**
 * Estoque (Lever Gestão › Produtos, migration 061).
 *
 * O saldo de cada produto em cada local é a soma do livro de movimentos (stock_movements), que
 * só recebe linhas novas. Entrada, saída, ajuste (informa o saldo contado) e transferência entre
 * locais são de quem tem a permissão "movimentar" (padrão: gerente para cima; o administrador
 * escolhe os perfis em stock_settings, migration 063). Os indicadores (EA, SC, ED...) e quem os
 * vê ficam em stock-levels.ts. A venda baixa sozinha quando a
 * nota do pedido é registrada ou autorizada (saída do local padrão; o saldo pode ficar negativo,
 * para a nota nunca travar por estoque — fica à vista na lista).
 */
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { guard, idParam, params } from './common.js';
import { alertBelowMin, requireStock, stockLevels, stockPerms } from './stock-levels.js';

export const MAX_QTY = 1_000_000_000;
const qty = z.number().finite().min(0).max(MAX_QTY).refine((v) => Math.abs(Math.round(v * 1000) - v * 1000) < 1e-6, 'Até 3 casas decimais');

export interface StockLocation { id: string; code: string; name: string; is_default: boolean; active: boolean; position: number }

export async function listLocations(c: Client): Promise<StockLocation[]> {
  return (await c.query('SELECT id, code, name, is_default, active, position FROM stock_locations ORDER BY position, code')).rows;
}

/** Local padrão; cria "EST – Estoque principal" se a empresa ainda não tem nenhum (gerente+). */
export async function defaultLocation(c: Client, tenantId: string): Promise<StockLocation> {
  const r = (await c.query('SELECT id, code, name, is_default, active, position FROM stock_locations WHERE is_default')).rows[0];
  if (r) return r;
  const any = (await c.query('SELECT id FROM stock_locations WHERE active ORDER BY position, code LIMIT 1')).rows[0];
  if (any) {
    return (await c.query('UPDATE stock_locations SET is_default = true WHERE id = $1 RETURNING id, code, name, is_default, active, position', [any.id])).rows[0];
  }
  return (await c.query(
    `INSERT INTO stock_locations (tenant_id, code, name, is_default) VALUES ($1, 'EST', 'Estoque principal', true)
     RETURNING id, code, name, is_default, active, position`, [tenantId],
  )).rows[0];
}

/** Saldo por local de um produto: { localId: quantidade } e o total. */
export async function balancesOf(c: Client, productId: string) {
  const rows = (await c.query('SELECT location_id, sum(quantity)::float8 AS q FROM stock_movements WHERE product_id = $1 GROUP BY location_id', [productId])).rows;
  const by: Record<string, number> = {};
  for (const r of rows) by[r.location_id] = round3(r.q);
  return { by, total: round3(rows.reduce((s, r) => s + r.q, 0)) };
}

export const round3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * Baixa de estoque da venda (nota registrada/autorizada): uma saída por produto no local padrão.
 * Produto de serviço ou que não controla estoque fica de fora. Roda uma vez por pedido.
 */
export async function stockOutForOrder(c: Client, a: TenantAuth, orderId: string, proposalId: string): Promise<number> {
  const items = (await c.query(
    `SELECT i.product_id, sum(i.quantity)::numeric AS q
       FROM proposal_items i JOIN products p ON p.id = i.product_id
      WHERE i.proposal_id = $1 AND p.inventoriable AND p.product_type <> 'service'
      GROUP BY i.product_id`, [proposalId],
  )).rows;
  if (!items.length) return 0;
  const loc = await defaultLocation(c, a.tenantId);
  let n = 0;
  for (const it of items) {
    const r = await c.query(
      `INSERT INTO stock_movements (tenant_id, product_id, location_id, quantity, kind, order_id, note, created_by)
       VALUES ($1, $2, $3, -$4::numeric, 'sale', $5, 'Baixa da venda (nota do pedido)', $6)
       ON CONFLICT (tenant_id, order_id, product_id, location_id) WHERE kind = 'sale' DO NOTHING`,
      [a.tenantId, it.product_id, loc.id, it.q, orderId, a.userId],
    );
    n += r.rowCount ?? 0;
  }
  return n;
}

const locationBody = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,6}$/, 'Sigla com até 6 letras ou números (ex.: EM)'),
  name: z.string().trim().min(1).max(80),
  isDefault: z.boolean().optional(),
  active: z.boolean().optional(),
  position: z.number().int().min(0).max(999).optional(),
}).strict();

const movementBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('in'), productId: z.string().uuid(), locationId: z.string().uuid(), quantity: qty, note: z.string().trim().max(300).optional() }).strict(),
  z.object({ kind: z.literal('out'), productId: z.string().uuid(), locationId: z.string().uuid(), quantity: qty, note: z.string().trim().max(300).optional() }).strict(),
  /** ajuste: informa o saldo contado; o movimento é a diferença */
  z.object({ kind: z.literal('adjust'), productId: z.string().uuid(), locationId: z.string().uuid(), quantity: qty, note: z.string().trim().max(300).optional() }).strict(),
  z.object({ kind: z.literal('transfer'), productId: z.string().uuid(), locationId: z.string().uuid(), toLocationId: z.string().uuid(), quantity: qty, note: z.string().trim().max(300).optional() }).strict(),
]);

function dupCode(e: unknown): never {
  if ((e as { code?: string }).code === '23505') throw conflict('Já existe um local com esta sigla', 'duplicate_code');
  throw e;
}

export async function stockRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/stock/locations', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      const { move } = await stockPerms(c);
      if (move || atLeast(a.role, 'manager')) await defaultLocation(c, a.tenantId);
      return { canManage: move, items: await listLocations(c) };
    });
  });

  app.post('/stock/locations', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const b = locationBody.parse(req.body);
    const row = await db.withAuth(a, async (c) => {
      await requireStock(c, 'move', 'Sem permissão para cuidar dos locais de estoque');
      await defaultLocation(c, a.tenantId);
      if (b.isDefault) await c.query('UPDATE stock_locations SET is_default = false WHERE is_default');
      await c.query('SAVEPOINT loc');
      const r = await c.query(
        `INSERT INTO stock_locations (tenant_id, code, name, is_default, position)
         VALUES ($1, $2, $3, $4, coalesce($5, (SELECT coalesce(max(position), 0) + 1 FROM stock_locations))) RETURNING *`,
        [a.tenantId, b.code, b.name, !!b.isDefault, b.position ?? null],
      ).catch(async (e) => { await c.query('ROLLBACK TO SAVEPOINT loc'); dupCode(e); });
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'stock.location_created', targetId: r.rows[0].id, metadata: { code: b.code } });
      return r.rows[0];
    });
    return reply.status(201).send(row);
  });

  app.patch('/stock/locations/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = locationBody.partial().parse(req.body);
    return db.withAuth(a, async (c) => {
      await requireStock(c, 'move', 'Sem permissão para cuidar dos locais de estoque');
      const cur = (await c.query('SELECT * FROM stock_locations WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!cur) throw notFound('Local não encontrado');
      if (b.active === false && (cur.is_default && b.isDefault !== false)) throw unprocessable('Escolha outro local padrão antes de desativar este', 'default_location');
      if (b.isDefault === false && cur.is_default) throw unprocessable('Marque outro local como padrão (sempre há um)', 'default_location');
      if (b.isDefault && !cur.is_default) await c.query('UPDATE stock_locations SET is_default = false WHERE is_default');
      await c.query('SAVEPOINT loc');
      const r = await c.query(
        `UPDATE stock_locations SET code = coalesce($2, code), name = coalesce($3, name), is_default = coalesce($4, is_default),
                active = coalesce($5, active), position = coalesce($6, position) WHERE id = $1 RETURNING *`,
        [id, b.code ?? null, b.name ?? null, b.isDefault ?? null, b.isDefault ? true : (b.active ?? null), b.position ?? null],
      ).catch(async (e) => { await c.query('ROLLBACK TO SAVEPOINT loc'); dupCode(e); });
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'stock.location_updated', targetId: id, metadata: b });
      return r.rows[0];
    });
  });

  /** Entrada, saída, ajuste (saldo contado) ou transferência. Devolve o saldo novo. */
  app.post('/stock/movements', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const b = movementBody.parse(req.body);
    const out = await db.withAuth(a, async (c) => {
      await requireStock(c, 'move', 'Sem permissão para movimentar o estoque');
      // trava o produto: dois ajustes ao mesmo tempo não se atropelam
      const p = (await c.query('SELECT id, name, inventoriable, product_type FROM products WHERE id = $1 FOR UPDATE', [b.productId])).rows[0];
      if (!p) throw notFound('Produto não encontrado');
      if (!p.inventoriable || p.product_type === 'service') throw unprocessable('Este produto não controla estoque (serviço ou "não inventariável")', 'not_inventoriable');
      const locs = await listLocations(c);
      const loc = (id: string) => {
        const l = locs.find((x) => x.id === id);
        if (!l) throw notFound('Local de estoque não encontrado');
        if (!l.active) throw unprocessable(`O local ${l.code} está desativado`, 'inactive_location');
        return l;
      };
      const from = loc(b.locationId);
      const before = await balancesOf(c, b.productId);
      const levelsBefore = await stockLevels(c, [b.productId]);
      const ins = (locationId: string, q: number, kind: string, transferId: string | null = null) => c.query(
        `INSERT INTO stock_movements (tenant_id, product_id, location_id, quantity, kind, note, transfer_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [a.tenantId, b.productId, locationId, q, kind, b.note || null, transferId, a.userId],
      );
      if (b.kind === 'adjust') {
        const diff = round3(b.quantity - (before.by[from.id] ?? 0));
        if (!diff) throw unprocessable('O saldo contado é igual ao saldo atual', 'no_change');
        await ins(from.id, diff, 'adjust');
      } else {
        if (!(b.quantity > 0)) throw unprocessable('Informe uma quantidade maior que zero', 'invalid_quantity');
        if (b.kind === 'in') await ins(from.id, b.quantity, 'in');
        else if (b.kind === 'out') await ins(from.id, -b.quantity, 'out');
        else {
          const to = loc(b.toLocationId);
          if (to.id === from.id) throw unprocessable('Escolha locais diferentes para transferir', 'same_location');
          const t = randomUUID();
          await ins(from.id, -b.quantity, 'transfer', t);
          await ins(to.id, b.quantity, 'transfer', t);
        }
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'stock.moved', targetId: b.productId,
        metadata: { kind: b.kind, quantity: b.quantity, location: from.code, ...(b.kind === 'transfer' ? { to: locs.find((x) => x.id === b.toLocationId)?.code } : {}) } });
      await alertBelowMin(c, a, levelsBefore, await stockLevels(c, [b.productId]));
      return balancesOf(c, b.productId);
    });
    return reply.status(201).send(out);
  });

  app.get('/gestao/products/:id/movements', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { limit, offset } = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
    return db.withAuth(a, async (c) => {
      await requireStock(c, 'view', 'Sem permissão para ver os saldos de estoque');
      if (!(await c.query('SELECT 1 FROM products WHERE id = $1', [id])).rowCount) throw notFound('Produto não encontrado');
      const rows = (await c.query(
        `SELECT m.id, m.quantity::float8 AS quantity, m.kind, m.note, m.created_at, m.order_id, l.code AS location_code, l.name AS location_name,
                u.name AS user_name, pr.number AS proposal_number,
                -- saldo do local logo após o movimento
                (SELECT sum(x.quantity) FROM stock_movements x WHERE x.product_id = m.product_id AND x.location_id = m.location_id
                    AND (x.created_at, x.id) <= (m.created_at, m.id))::float8 AS balance_after
           FROM stock_movements m JOIN stock_locations l ON l.id = m.location_id LEFT JOIN users u ON u.id = m.created_by
           LEFT JOIN orders o ON o.id = m.order_id LEFT JOIN proposals pr ON pr.id = o.proposal_id
          WHERE m.product_id = $1 ORDER BY m.created_at DESC, m.id DESC LIMIT $2 OFFSET $3`, [id, limit + 1, offset],
      )).rows;
      return { rows: rows.slice(0, limit).map((r) => ({ ...r, quantity: round3(r.quantity), balance_after: round3(r.balance_after) })), nextOffset: rows.length > limit ? offset + limit : null };
    });
  });
}
