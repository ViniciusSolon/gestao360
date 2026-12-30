import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import type { Client } from '../db/db.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { guard, idParam, optionalText, params } from './common.js';

/** Campos do produto SEM padrão (base da edição parcial). */
const productFields = z.object({
  sku: z.string().trim().min(1).max(60),
  name: z.string().trim().min(1).max(200),
  description: optionalText(2000),
  priceCents: z.number().int().min(0).max(1e12),
  ncm: z.string().regex(/^[0-9]{8}$/, 'NCM deve ter 8 dígitos').optional().nullable(),
  taxRateBp: z.number().int().min(0).max(10000),
  /** Impostos (basis points: 100 = 1%). Como cada um entra no total: lib/pricing.ts */
  ipiBp: z.number().int().min(0).max(10000),
  icmsBp: z.number().int().min(0).max(10000),
  pisCofinsBp: z.number().int().min(0).max(10000),
  cbsBp: z.number().int().min(0).max(10000),
  ibsBp: z.number().int().min(0).max(10000),
  isBp: z.number().int().min(0).max(10000),
  /** Classificação tributária do IBS/CBS (cClassTrib) e CST; null = apagar */
  cclassTrib: z.string().regex(/^[0-9]{6}$/, 'Classificação tributária (cClassTrib) deve ter 6 dígitos').nullable(),
  cstIbsCbs: z.string().regex(/^[0-9]{3}$/, 'CST deve ter 3 dígitos').nullable(),
  photoUrl: z.string().url().max(500).regex(/^https:\/\//, 'Use um link https').optional().nullable(),
  active: z.boolean(),
  /** Custo (só gerente+; o banco esconde do vendedor). null = apagar o custo. */
  costCents: z.number().int().min(0).max(1e12).nullable(),
});
/** Criação: padrões só aqui. */
const productBody = productFields.extend({
  taxRateBp: z.number().int().min(0).max(10000).default(0),
  ipiBp: z.number().int().min(0).max(10000).default(0),
  icmsBp: z.number().int().min(0).max(10000).default(0),
  pisCofinsBp: z.number().int().min(0).max(10000).default(0),
  cbsBp: z.number().int().min(0).max(10000).default(0),
  ibsBp: z.number().int().min(0).max(10000).default(0),
  isBp: z.number().int().min(0).max(10000).default(0),
  cclassTrib: z.string().regex(/^[0-9]{6}$/, 'Classificação tributária (cClassTrib) deve ter 6 dígitos').nullable().optional(),
  cstIbsCbs: z.string().regex(/^[0-9]{3}$/, 'CST deve ter 3 dígitos').nullable().optional(),
  active: z.boolean().default(true),
  costCents: z.number().int().min(0).max(1e12).nullable().optional(),
});
/** Edição: sem padrões, senão ativar/desativar zerava o tributo e editar reativava o produto. */
const productPatch = productFields.partial();

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

/**
 * Descobre o tipo da imagem pelo CONTEÚDO (não confia no nome nem no Content-Type).
 * Só JPEG, PNG e WebP: SVG fica de fora porque pode carregar script.
 */
export function sniffImage(b: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Grava (ou apaga, com null) o custo do produto. O banco (migration 028) só aceita
 * de gerente, administrador ou proprietário; aqui a checagem é repetida.
 */
async function saveCost(c: Client, a: TenantAuth, productId: string, costCents: number | null | undefined) {
  if (costCents === undefined) return undefined;
  if (!atLeast(a.role, 'manager')) return undefined;
  if (costCents === null) {
    await c.query('DELETE FROM product_costs WHERE product_id = $1', [productId]);
    return null;
  }
  await c.query(
    `INSERT INTO product_costs (tenant_id, product_id, cost_cents, updated_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (tenant_id, product_id) DO UPDATE SET cost_cents = EXCLUDED.cost_cents, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [a.tenantId, productId, costCents, a.userId],
  );
  return costCents;
}

async function costOf(c: Client, a: TenantAuth, productId: string) {
  if (!atLeast(a.role, 'manager')) return undefined;
  const r = await c.query('SELECT cost_cents FROM product_costs WHERE product_id = $1', [productId]);
  return r.rows[0] ? Number(r.rows[0].cost_cents) : null;
}

export async function productRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/products', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { active } = z.object({ active: z.enum(['true', 'false']).optional() }).parse(req.query);
    // Custo: só gerente para cima recebe o campo (vendedor nem vê a coluna)
    const withCost = atLeast(a.role, 'manager');
    return db.withAuth(a, async (c) => {
      const r = await c.query(
        `SELECT p.id, p.sku, p.name, p.description, p.price_cents, p.ncm, p.tax_rate_bp, p.photo_url, p.active,
                p.ipi_bp, p.icms_bp, p.pis_cofins_bp, p.cbs_bp, p.ibs_bp, p.is_bp, p.cclass_trib, p.cst_ibs_cbs,
                i.updated_at AS image_updated_at${withCost ? ', pc.cost_cents' : ''}
           FROM products p LEFT JOIN product_images i ON i.product_id = p.id
           ${withCost ? 'LEFT JOIN product_costs pc ON pc.product_id = p.id' : ''}
          WHERE ($1::boolean IS NULL OR p.active = $1) ORDER BY p.name`,
        [active === undefined ? null : active === 'true'],
      );
      return withCost ? r.rows.map((x) => ({ ...x, cost_cents: x.cost_cents === null ? null : Number(x.cost_cents) })) : r.rows;
    });
  });

  app.post('/products', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const b = productBody.parse(req.body);
    const row = await db.withAuth(a, async (c) => {
      const r = await c.query(
        `INSERT INTO products (tenant_id, sku, name, description, price_cents, ncm, tax_rate_bp, photo_url, active,
                               ipi_bp, icms_bp, pis_cofins_bp, cbs_bp, ibs_bp, is_bp, cclass_trib, cst_ibs_cbs)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
        [a.tenantId, b.sku, b.name, b.description, b.priceCents, b.ncm ?? null, b.taxRateBp, b.photoUrl ?? null, b.active,
          b.ipiBp, b.icmsBp, b.pisCofinsBp, b.cbsBp, b.ibsBp, b.isBp, b.cclassTrib ?? null, b.cstIbsCbs ?? null],
      );
      const cost = await saveCost(c, a, r.rows[0].id, b.costCents);
      return { ...r.rows[0], cost_cents: cost ?? null };
    });
    return reply.status(201).send(row);
  });

  app.patch('/products/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = productPatch.parse(req.body);
    // Descrição, NCM e link da foto: enviar o campo vazio (ou null) apaga; não enviar mantém
    const sent = (k: string) => typeof req.body === 'object' && req.body !== null && k in req.body;
    return db.withAuth(a, async (c) => {
      const r = await c.query(
        `UPDATE products SET sku = coalesce($2, sku), name = coalesce($3, name),
                description = CASE WHEN $20::boolean THEN $4 ELSE description END,
                price_cents = coalesce($5, price_cents), ncm = CASE WHEN $21::boolean THEN $6 ELSE ncm END, tax_rate_bp = coalesce($7, tax_rate_bp),
                photo_url = CASE WHEN $22::boolean THEN $8 ELSE photo_url END, active = coalesce($9, active),
                ipi_bp = coalesce($10, ipi_bp), icms_bp = coalesce($11, icms_bp), pis_cofins_bp = coalesce($12, pis_cofins_bp),
                cbs_bp = coalesce($13, cbs_bp), ibs_bp = coalesce($14, ibs_bp), is_bp = coalesce($15, is_bp),
                cclass_trib = CASE WHEN $16::boolean THEN $17 ELSE cclass_trib END,
                cst_ibs_cbs = CASE WHEN $18::boolean THEN $19 ELSE cst_ibs_cbs END
          WHERE id = $1 RETURNING *`,
        [id, b.sku ?? null, b.name ?? null, b.description ?? null, b.priceCents ?? null, b.ncm ?? null, b.taxRateBp ?? null, b.photoUrl ?? null, b.active ?? null,
          b.ipiBp ?? null, b.icmsBp ?? null, b.pisCofinsBp ?? null, b.cbsBp ?? null, b.ibsBp ?? null, b.isBp ?? null,
          b.cclassTrib !== undefined, b.cclassTrib ?? null, b.cstIbsCbs !== undefined, b.cstIbsCbs ?? null,
          sent('description'), sent('ncm'), sent('photoUrl')],
      ).catch((e) => {
        if ((e as { code?: string }).code === '23505') throw conflict('Já existe outro produto com este SKU', 'duplicate_sku');
        throw e;
      });
      if (!r.rowCount) throw notFound('Produto não encontrado');
      await saveCost(c, a, id, b.costCents);
      return { ...r.rows[0], cost_cents: await costOf(c, a, id) };
    });
  });

  // ---- Foto do produto (upload direto, guardada no Postgres) ----
  await app.register(async (img) => {
    // Corpo cru da imagem (até 2 MB); o tipo real é conferido pelos bytes
    img.addContentTypeParser(/^image\//, { parseAs: 'buffer', bodyLimit: MAX_IMAGE_BYTES }, (_req, body, done) => done(null, body));

    img.put('/products/:id/image', { preHandler: guard(deps, 'manager'), bodyLimit: MAX_IMAGE_BYTES }, async (req) => {
      const a = authOf(req);
      const { id } = params(idParam, req);
      const body = req.body;
      if (!Buffer.isBuffer(body) || !body.length) throw badRequest('Envie a imagem (JPEG, PNG ou WebP)');
      const mime = sniffImage(body);
      if (!mime) throw badRequest('Formato não aceito. Use JPEG, PNG ou WebP.');
      return db.withAuth(a, async (c) => {
        const exists = (await c.query('SELECT 1 FROM products WHERE id = $1', [id])).rowCount;
        if (!exists) throw notFound('Produto não encontrado');
        const r = await c.query(
          `INSERT INTO product_images (tenant_id, product_id, mime, content) VALUES ($1, $2, $3, $4)
           ON CONFLICT (tenant_id, product_id) DO UPDATE SET mime = EXCLUDED.mime, content = EXCLUDED.content, updated_at = now()
           RETURNING updated_at`,
          [a.tenantId, id, mime, body],
        );
        return { ok: true, imageUpdatedAt: r.rows[0].updated_at };
      });
    });
  });

  app.get('/products/:id/image', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const row = await db.withAuth(a, async (c) => (await c.query('SELECT mime, content FROM product_images WHERE product_id = $1', [id])).rows[0]);
    if (!row) throw notFound('Produto sem foto');
    return reply
      .header('Content-Type', row.mime)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'")
      // A URL leva ?v=<data da foto>: trocar a foto muda a URL, então pode guardar em cache
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .send(row.content);
  });

  app.delete('/products/:id/image', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const r = await c.query('DELETE FROM product_images WHERE product_id = $1', [id]);
      if (!r.rowCount) throw notFound('Produto sem foto');
      return { ok: true };
    });
  });
}
