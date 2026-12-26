/**
 * Cadastro completo de produtos (Lever Gestão › Produtos, migration 061).
 *
 * É o mesmo cadastro do CRM (tabela products): aqui entram os dados fiscais e de estoque
 * (código interno, unidade, CEST, origem, código de barras, categoria, tipos), os preços
 * (custo — escondido do vendedor pelo banco —, mínimo, anterior), comissão, peso e medidas.
 * A lista traz o saldo por local de estoque e filtra como a tela pede.
 * Ajuste de preço em massa: markup sobre o custo ou reajuste percentual (gerente para cima).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { guard, idParam, params } from './common.js';
import { balancesOf, listLocations, round3 } from './stock.js';
import { committedSql, levelFields, levelOf, stockLevels, stockPerms } from './stock-levels.js';

const bp = z.number().int().min(0).max(10000);
const money = z.number().int().min(0).max(1e12);
const measure = (max: number) => z.number().finite().min(0).max(max).nullable();
const text = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable();
const digitsOnly = (re: RegExp, msg: string) => z.string().transform((v) => v.replace(/\D/g, '')).transform((v) => v || null)
  .refine((v) => v === null || re.test(v), msg).nullable();

/** Campos do cadastro (sem padrão: a edição parcial manda só o que mudou). */
const fields = z.object({
  sku: z.string().trim().min(1).max(60),
  name: z.string().trim().min(1).max(200),
  description: text(2000),
  active: z.boolean(),
  priceCents: money,
  minPriceCents: money.nullable(),
  costCents: money.nullable(),
  commissionBp: bp,
  ncm: digitsOnly(/^[0-9]{8}$/, 'NCM tem 8 dígitos'),
  cest: digitsOnly(/^[0-9]{7}$/, 'CEST tem 7 dígitos'),
  cclassTrib: digitsOnly(/^[0-9]{6}$/, 'Classificação tributária (cClassTrib) tem 6 dígitos'),
  cstIbsCbs: digitsOnly(/^[0-9]{3}$/, 'CST do IBS/CBS tem 3 dígitos'),
  unit: z.string().trim().toUpperCase().regex(/^[A-Z0-9./²³-]{1,6}$/, 'Unidade com até 6 caracteres (ex.: UN, CX, KG)'),
  origin: z.number().int().min(0).max(8),
  barcode: digitsOnly(/^([0-9]{8}|[0-9]{12,14})$/, 'Código de barras (GTIN/EAN) tem 8, 12, 13 ou 14 dígitos'),
  originalCode: text(60),
  categoryId: z.string().uuid().nullable(),
  productionType: z.enum(['own', 'third']),
  manufacturerCnpj: digitsOnly(/^[0-9]{14}$/, 'CNPJ do fabricante tem 14 dígitos'),
  productType: z.enum(['normal', 'raw_material', 'consumption', 'service']),
  inventoriable: z.boolean(),
  extraInfo: text(2000),
  taxRateBp: bp, ipiBp: bp, icmsBp: bp, pisCofinsBp: bp, cbsBp: bp, ibsBp: bp, isBp: bp,
  grossWeightKg: measure(1e6), netWeightKg: measure(1e6),
  heightCm: measure(1e5), widthCm: measure(1e5), lengthCm: measure(1e5),
  colorPrimary: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable(),
  colorSecondary: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable(),
  size: text(40),
});
export const productCreateBody = fields.partial().required({ sku: true, name: true, priceCents: true }).strict();
const patchBody = fields.partial().strict();

/** campo da API → coluna */
export const PRODUCT_COLS: Record<string, string> = {
  sku: 'sku', name: 'name', description: 'description', active: 'active', priceCents: 'price_cents', minPriceCents: 'min_price_cents',
  commissionBp: 'commission_bp', ncm: 'ncm', cest: 'cest', cclassTrib: 'cclass_trib', cstIbsCbs: 'cst_ibs_cbs', unit: 'unit', origin: 'origin',
  barcode: 'barcode', originalCode: 'original_code', categoryId: 'category_id', productionType: 'production_type',
  manufacturerCnpj: 'manufacturer_cnpj', productType: 'product_type', inventoriable: 'inventoriable', extraInfo: 'extra_info',
  taxRateBp: 'tax_rate_bp', ipiBp: 'ipi_bp', icmsBp: 'icms_bp', pisCofinsBp: 'pis_cofins_bp', cbsBp: 'cbs_bp', ibsBp: 'ibs_bp', isBp: 'is_bp',
  grossWeightKg: 'gross_weight_kg', netWeightKg: 'net_weight_kg', heightCm: 'height_cm', widthCm: 'width_cm', lengthCm: 'length_cm',
  colorPrimary: 'color_primary', colorSecondary: 'color_secondary', size: 'size',
};

const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(['active', 'inactive', 'all']).default('active'),
  ncm: z.enum(['with', 'without']).optional(),
  photo: z.enum(['with', 'without']).optional(),
  inventory: z.enum(['yes', 'no']).optional(),
  type: z.enum(['normal', 'raw_material', 'consumption', 'service']).optional(),
  production: z.enum(['own', 'third']).optional(),
  categoryId: z.string().uuid().optional(),
  codeFrom: z.coerce.number().int().min(0).optional(),
  codeTo: z.coerce.number().int().min(0).optional(),
  /** códigos do produto separados por ; ou , */
  codes: z.string().max(2000).optional(),
  createdFrom: z.string().date().optional(),
  createdTo: z.string().date().optional(),
  balance: z.enum(['positive', 'zero', 'negative']).optional(),
  /** indicadores: abaixo do mínimo, com necessidade, com comprometido, disponível negativo */
  level: z.enum(['below_min', 'need', 'committed', 'short']).optional(),
  sort: z.string().regex(/^(code|sku|name|ncm|type|price|total|sc|ed|em|need|loc:[0-9a-f-]{36})$/).default('name'),
  dir: z.enum(['asc', 'desc']).default('asc'),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

const priceBody = z.discriminatedUnion('mode', [
  /** preço = custo × markup (ex.: 1,4286) */
  z.object({ mode: z.literal('markup'), ids: z.array(z.string().uuid()).min(1).max(1000), markup: z.number().min(0.01).max(100) }).strict(),
  /** preço × (1 + percentual/100); negativo baixa */
  z.object({ mode: z.literal('adjust'), ids: z.array(z.string().uuid()).min(1).max(1000), percent: z.number().min(-90).max(1000) }).strict(),
]);

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

async function categoryOk(c: Client, id: string | null | undefined) {
  if (!id) return;
  const r = (await c.query('SELECT active FROM product_categories WHERE id = $1', [id])).rows[0];
  if (!r) throw unprocessable('Categoria não encontrada', 'invalid_category');
  if (!r.active) throw unprocessable('Categoria desativada', 'invalid_category');
}

export async function saveCost(c: Client, a: TenantAuth, productId: string, cost: number | null | undefined) {
  if (cost === undefined || !atLeast(a.role, 'manager')) return;
  if (cost === null) await c.query('DELETE FROM product_costs WHERE product_id = $1', [productId]);
  else {
    await c.query(
      `INSERT INTO product_costs (tenant_id, product_id, cost_cents, updated_by) VALUES ($1,$2,$3,$4)
       ON CONFLICT (tenant_id, product_id) DO UPDATE SET cost_cents = EXCLUDED.cost_cents, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [a.tenantId, productId, cost, a.userId],
    );
  }
}

function dupCat(e: unknown): never {
  if ((e as { code?: string }).code === '23505') throw conflict('Já existe uma categoria com este nome', 'duplicate_name');
  throw e;
}

function skuError(e: unknown): never {
  if ((e as { code?: string }).code === '23505') throw conflict('Já existe um produto com este código', 'duplicate_sku');
  throw e;
}

async function detail(c: Client, a: TenantAuth, id: string) {
  const p = (await c.query(
    `SELECT p.*, pc_.name AS category_name, i.updated_at AS image_updated_at FROM products p
       LEFT JOIN product_categories pc_ ON pc_.id = p.category_id LEFT JOIN product_images i ON i.product_id = p.id WHERE p.id = $1`, [id],
  )).rows[0];
  if (!p) throw notFound('Produto não encontrado');
  const manager = atLeast(a.role, 'manager');
  const perms = await stockPerms(c);
  const cost = manager ? (await c.query('SELECT cost_cents FROM product_costs WHERE product_id = $1', [id])).rows[0] : undefined;
  return {
    canEdit: manager,
    product: {
      ...p,
      code: Number(p.code), price_cents: Number(p.price_cents), min_price_cents: num(p.min_price_cents), previous_price_cents: num(p.previous_price_cents),
      gross_weight_kg: num(p.gross_weight_kg), net_weight_kg: num(p.net_weight_kg), height_cm: num(p.height_cm), width_cm: num(p.width_cm), length_cm: num(p.length_cm),
      min_stock: perms.view || perms.min ? num(p.min_stock) : undefined,
      ...(manager ? { cost_cents: cost ? Number(cost.cost_cents) : null } : {}),
    },
    locations: await listLocations(c),
    ...(perms.view ? { balances: await balancesOf(c, id) } : {}),
    levels: levelFields((await stockLevels(c, [id])).get(id), perms.view),
    stock: perms,
  };
}

export async function gestaoProductRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/gestao/products', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const f = listQuery.parse(req.query);
    return db.withAuth(a, async (c) => {
      const perms = await stockPerms(c);
      // sem "ver saldos": só o disponível (ED); filtros e ordens que revelam o resto ficam de fora
      if (!perms.view) {
        f.balance = undefined;
        if (f.level !== 'short') f.level = undefined;
        if (!['code', 'sku', 'name', 'ncm', 'type', 'price', 'ed'].includes(f.sort)) f.sort = 'name';
      }
      const where: string[] = [];
      const vals: unknown[] = [];
      const v = (x: unknown) => { vals.push(x); return `$${vals.length}`; };
      if (f.status !== 'all') where.push(`p.active = ${f.status === 'active'}`);
      if (f.q) {
        const like = v(`%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
        const code = /^[0-9]{1,15}$/.test(f.q) ? ` OR p.code = ${v(Number(f.q))}` : '';
        where.push(`(p.name ILIKE ${like} OR p.sku ILIKE ${like} OR p.barcode ILIKE ${like} OR p.original_code ILIKE ${like}${code})`);
      }
      if (f.ncm) where.push(`p.ncm IS ${f.ncm === 'with' ? 'NOT ' : ''}NULL`);
      if (f.photo) where.push(`${f.photo === 'with' ? '' : 'NOT '}(i.product_id IS NOT NULL OR p.photo_url IS NOT NULL)`);
      if (f.inventory) where.push(`(p.inventoriable AND p.product_type <> 'service') = ${f.inventory === 'yes'}`);
      if (f.type) where.push(`p.product_type = ${v(f.type)}`);
      if (f.production) where.push(`p.production_type = ${v(f.production)}`);
      if (f.categoryId) where.push(`p.category_id = ${v(f.categoryId)}`);
      if (f.codeFrom !== undefined) where.push(`p.code >= ${v(f.codeFrom)}`);
      if (f.codeTo !== undefined) where.push(`p.code <= ${v(f.codeTo)}`);
      if (f.codes) {
        const list = f.codes.split(/[;,]/).map((x) => x.trim().toLowerCase()).filter(Boolean).slice(0, 200);
        if (list.length) where.push(`lower(p.sku) = ANY(${v(list)}::text[])`);
      }
      if (f.createdFrom) where.push(`p.created_at >= (${v(f.createdFrom)}::date AT TIME ZONE 'America/Sao_Paulo')`);
      if (f.createdTo) where.push(`p.created_at < ((${v(f.createdTo)}::date + 1) AT TIME ZONE 'America/Sao_Paulo')`);
      if (f.balance) where.push(`coalesce(s.total, 0) ${f.balance === 'positive' ? '> 0' : f.balance === 'zero' ? '= 0' : '< 0'}`);
      const stockable = `(p.inventoriable AND p.product_type <> 'service')`;
      const ed = '(coalesce(s.total, 0) - coalesce(cm.qty, 0))';
      const need = `greatest(0, p.min_stock - ${ed})`;
      if (f.level === 'below_min' || f.level === 'need') where.push(`${stockable} AND p.min_stock > 0 AND ${ed} < p.min_stock`);
      if (f.level === 'committed') where.push(`coalesce(cm.qty, 0) > 0`);
      if (f.level === 'short') where.push(`${stockable} AND ${ed} < 0`);

      const from = `FROM products p LEFT JOIN product_images i ON i.product_id = p.id
        LEFT JOIN product_categories cat ON cat.id = p.category_id
        LEFT JOIN LATERAL (
          SELECT jsonb_object_agg(x.location_id, x.q) AS b, sum(x.q) AS total
            FROM (SELECT location_id, sum(quantity) AS q FROM stock_movements m WHERE m.product_id = p.id GROUP BY location_id) x
        ) s ON true
        LEFT JOIN (${committedSql}) cm ON cm.product_id = p.id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
      const total = (await c.query(`SELECT count(*)::int AS n ${from}`, vals)).rows[0].n;
      // ordenação depois da contagem (o parâmetro do local só entra na consulta das linhas)
      const dir = f.dir === 'desc' ? 'DESC' : 'ASC';
      const order = f.sort.startsWith('loc:') ? `coalesce((s.b->>${v(f.sort.slice(4))})::numeric, 0) ${dir}, p.name`
        : `${({ code: 'p.code', sku: 'lower(p.sku)', name: 'lower(p.name)', ncm: 'p.ncm', type: 'p.product_type', price: 'p.price_cents', total: 'coalesce(s.total, 0)',
          sc: 'coalesce(cm.qty, 0)', ed: `CASE WHEN ${stockable} THEN ${ed} END`, em: 'p.min_stock', need: `CASE WHEN ${stockable} THEN ${need} END` } as const)[f.sort as 'code']} ${dir} NULLS LAST, p.code`;
      const rows = (await c.query(
        `SELECT p.id, p.code, p.sku, p.name, p.ncm, p.product_type, p.production_type, p.unit, p.price_cents, p.active, p.inventoriable,
                p.photo_url, i.updated_at AS image_updated_at, cat.name AS category_name, coalesce(s.b, '{}'::jsonb) AS balances,
                coalesce(s.total, 0)::float8 AS total_stock, coalesce(cm.qty, 0)::float8 AS committed, p.min_stock::float8 AS min_stock
           ${from} ORDER BY ${order} LIMIT ${f.limit + 1} OFFSET ${f.offset}`, vals,
      )).rows;
      return {
        canEdit: atLeast(a.role, 'manager'),
        stock: perms,
        total,
        locations: perms.view ? (await listLocations(c)).filter((l) => l.active) : [],
        rows: rows.slice(0, f.limit).map(({ balances, total_stock, committed, min_stock, ...r }) => {
          const stocked = r.inventoriable && r.product_type !== 'service';
          const lv = stocked ? levelOf(total_stock, committed, min_stock, r.production_type) : undefined;
          return {
            ...r, code: Number(r.code), price_cents: Number(r.price_cents),
            ...(perms.view ? {
              total_stock: round3(total_stock),
              balances: Object.fromEntries(Object.entries(balances as Record<string, number>).map(([k, q]) => [k, round3(Number(q))])),
            } : {}),
            ...levelFields(lv, perms.view),
            ...(!perms.view && perms.min ? { em: min_stock } : {}),
          };
        }),
        nextOffset: rows.length > f.limit ? f.offset + f.limit : null,
      };
    });
  });

  app.get('/gestao/products/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, (c) => detail(c, a, id));
  });

  app.post('/gestao/products', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const b = productCreateBody.parse(req.body);
    const out = await db.withAuth(a, async (c) => {
      await categoryOk(c, b.categoryId);
      if (b.productType === 'service') b.inventoriable = false;
      const entries = Object.entries(b).filter(([k, x]) => k in PRODUCT_COLS && x !== undefined);
      const cols = ['tenant_id', ...entries.map(([k]) => PRODUCT_COLS[k])];
      const vals = [a.tenantId, ...entries.map(([, x]) => x)];
      await c.query('SAVEPOINT prod');
      const r = await c.query(`INSERT INTO products (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, vals)
        .catch(async (e) => { await c.query('ROLLBACK TO SAVEPOINT prod'); skuError(e); });
      const id = r.rows[0].id as string;
      await saveCost(c, a, id, b.costCents);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'product.created', targetId: id, metadata: { sku: b.sku } });
      return detail(c, a, id);
    });
    return reply.status(201).send(out);
  });

  app.patch('/gestao/products/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = patchBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      if (!(await c.query('SELECT 1 FROM products WHERE id = $1', [id])).rowCount) throw notFound('Produto não encontrado');
      await categoryOk(c, b.categoryId);
      if (b.productType === 'service') b.inventoriable = false;
      const entries = Object.entries(b).filter(([k, x]) => k in PRODUCT_COLS && x !== undefined);
      if (entries.length) {
        await c.query('SAVEPOINT prod');
        await c.query(
          `UPDATE products SET ${entries.map(([k], i) => `${PRODUCT_COLS[k]} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`,
          [id, ...entries.map(([, x]) => x)],
        ).catch(async (e) => { await c.query('ROLLBACK TO SAVEPOINT prod'); skuError(e); });
      }
      await saveCost(c, a, id, b.costCents);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'product.updated', targetId: id, metadata: { fields: Object.keys(b) } });
      return detail(c, a, id);
    });
  });

  /** Preço em massa: markup sobre o custo (produto sem custo fica de fora) ou reajuste %. */
  app.post('/gestao/products/prices', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const b = priceBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const rows = (await c.query(
        'SELECT p.id, p.price_cents, pc.cost_cents FROM products p LEFT JOIN product_costs pc ON pc.product_id = p.id WHERE p.id = ANY($1::uuid[]) FOR UPDATE OF p', [b.ids],
      )).rows;
      let updated = 0;
      let skipped = 0;
      for (const r of rows) {
        const price = b.mode === 'markup'
          ? (r.cost_cents === null ? null : Math.round(Number(r.cost_cents) * b.markup))
          : Math.round(Number(r.price_cents) * (1 + b.percent / 100));
        if (price === null) { skipped++; continue; }
        if (price === Number(r.price_cents)) continue;
        await c.query('UPDATE products SET price_cents = $2, updated_at = now() WHERE id = $1', [r.id, price]);
        updated++;
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'product.prices_changed', targetType: 'product',
        metadata: { mode: b.mode, ...(b.mode === 'markup' ? { markup: b.markup } : { percent: b.percent }), updated, skipped } });
      return { updated, skippedNoCost: skipped, notFound: b.ids.length - rows.length };
    });
  });

  // ---- Categorias (lista da empresa; gerente cadastra na hora) ----
  app.get('/gestao/product-categories', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => ({
      canManage: atLeast(a.role, 'manager'),
      items: (await c.query('SELECT id, name, active FROM product_categories ORDER BY lower(name)')).rows,
    }));
  });

  const catBody = z.object({ name: z.string().trim().min(1).max(80), active: z.boolean().optional() }).strict();
  app.post('/gestao/product-categories', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const b = catBody.parse(req.body);
    const row = await db.withAuth(a, async (c) => {
      await c.query('SAVEPOINT cat');
      return (await c.query('INSERT INTO product_categories (tenant_id, name) VALUES ($1, $2) RETURNING id, name, active', [a.tenantId, b.name])
        .catch(async (e) => { await c.query('ROLLBACK TO SAVEPOINT cat'); dupCat(e); })).rows[0];
    });
    return reply.status(201).send(row);
  });
  app.patch('/gestao/product-categories/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = catBody.partial().parse(req.body);
    return db.withAuth(a, async (c) => {
      await c.query('SAVEPOINT cat');
      const r = await c.query('UPDATE product_categories SET name = coalesce($2, name), active = coalesce($3, active) WHERE id = $1 RETURNING id, name, active',
        [id, b.name ?? null, b.active ?? null]).catch(async (e) => { await c.query('ROLLBACK TO SAVEPOINT cat'); dupCat(e); });
      if (!r.rowCount) throw notFound('Categoria não encontrada');
      return r.rows[0];
    });
  });
}
