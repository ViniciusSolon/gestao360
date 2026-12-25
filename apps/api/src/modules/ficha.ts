/**
 * Ficha do cliente (Vendas › Carteira › cliente), migration 054.
 *
 * Junta numa tela só o que é do cliente: endereço, contatos (várias pessoas), propostas e
 * pedidos com os itens (produtos e preços de venda), além do que a rota de detalhe da Carteira
 * já entrega (compras faturadas, crédito, histórico).
 *
 * Quem vê o quê é o banco que decide (RLS): vendedor só abre clientes em que é o dono, e só
 * enxerga as propostas/pedidos dele. Custo e margem NUNCA saem daqui (nem para gestor): esta
 * é uma tela de venda; o custo fica só em Produtos.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { guard, idParam, optionalText, params } from './common.js';

const MAX_CONTACTS = 50;
const UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'] as const;

const emailField = z.string().trim().toLowerCase().email('E-mail inválido').max(200).optional().nullable().or(z.literal('')).transform((v) => v || null);

const addressBody = z.object({
  zip: z.string().trim().max(12).optional().nullable()
    .transform((v) => (v ? v.replace(/\D/g, '') : null))
    .refine((v) => v === null || v.length === 8, 'CEP precisa ter 8 dígitos'),
  street: optionalText(160),
  number: optionalText(20),
  complement: optionalText(80),
  district: optionalText(80),
  city: optionalText(80),
  state: z.string().trim().toUpperCase().optional().nullable().or(z.literal(''))
    .transform((v) => v || null)
    .refine((v) => v === null || (UFS as readonly string[]).includes(v), 'UF inválida'),
}).strict();

const contactBody = z.object({
  name: z.string().trim().min(1, 'Informe o nome').max(120),
  role: optionalText(80),
  phone: optionalText(40),
  email: emailField,
  isPrimary: z.boolean().optional(),
  notes: optionalText(500),
}).strict();

const contactCols = 'id, name, role, phone, email, is_primary, notes, created_at, updated_at';

async function visibleCustomer(c: Client, id: string) {
  const r = await c.query('SELECT id FROM customers WHERE id = $1', [id]);
  if (!r.rowCount) throw notFound('Cliente não encontrado');
}

async function event(c: Client, a: TenantAuth, customerId: string, type: string, data: object) {
  await c.query('INSERT INTO customer_events (tenant_id, customer_id, user_id, type, data) VALUES ($1,$2,$3,$4,$5)', [
    a.tenantId, customerId, a.userId, type, JSON.stringify(data),
  ]);
}

/** Endereço do cliente (null quando nada foi preenchido). */
async function loadAddress(c: Client, id: string) {
  const r = (await c.query(
    `SELECT address_zip AS zip, address_street AS street, address_number AS number, address_complement AS complement,
            address_district AS district, address_city AS city, address_state AS state
       FROM customers WHERE id = $1`, [id],
  )).rows[0];
  return r && Object.values(r).some((v) => v !== null) ? r : null;
}

/**
 * Propostas dos leads ligados ao cliente, cada uma com o pedido (quando aceita) e os itens.
 * Os itens trazem só preço de venda: nenhuma coluna de custo é lida.
 */
async function loadProposals(c: Client, customerId: string) {
  const props = (await c.query(
    `SELECT p.id, p.number, p.status, p.subtotal_cents, p.discount_cents, p.tax_cents, p.freight_cents, p.total_cents,
            p.payment_terms, p.valid_until::text AS valid_until, p.created_at, p.sent_at, p.decided_at,
            l.id AS lead_id, l.name AS lead_name, u.name AS owner_name,
            o.id AS order_id, o.created_at AS order_created_at, st.name AS order_stage_name
       FROM proposals p
       JOIN leads l ON l.id = p.lead_id
       LEFT JOIN users u ON u.id = p.owner_id
       LEFT JOIN orders o ON o.proposal_id = p.id
       LEFT JOIN order_stages st ON st.id = o.stage_id
      WHERE l.customer_id = $1
      ORDER BY p.created_at DESC, p.number DESC
      LIMIT 300`, [customerId],
  )).rows;
  if (!props.length) return [];
  const items = (await c.query(
    `SELECT i.proposal_id, i.description, pr.sku, i.quantity::text AS quantity, i.unit_price_cents, i.discount_bp, i.tax_rate_bp, i.total_cents
       FROM proposal_items i LEFT JOIN products pr ON pr.id = i.product_id
      WHERE i.proposal_id = ANY($1::uuid[])
      ORDER BY i.proposal_id, i.position`, [props.map((p) => p.id)],
  )).rows;
  const byProposal = new Map<string, unknown[]>();
  for (const it of items) {
    const { proposal_id, ...rest } = it;
    const list = byProposal.get(proposal_id) ?? [];
    list.push({ ...rest, quantity: Number(rest.quantity), unit_price_cents: Number(rest.unit_price_cents), total_cents: Number(rest.total_cents) });
    byProposal.set(proposal_id, list);
  }
  const n = (v: unknown) => Number(v);
  return props.map((p) => ({
    id: p.id, number: n(p.number), status: p.status,
    subtotal_cents: n(p.subtotal_cents), discount_cents: n(p.discount_cents), tax_cents: n(p.tax_cents), freight_cents: n(p.freight_cents), total_cents: n(p.total_cents),
    payment_terms: p.payment_terms, valid_until: p.valid_until, created_at: p.created_at, sent_at: p.sent_at, decided_at: p.decided_at,
    lead_id: p.lead_id, lead_name: p.lead_name, owner_name: p.owner_name,
    order: p.order_id ? { id: p.order_id, number: n(p.number), stage_name: p.order_stage_name, created_at: p.order_created_at } : null,
    items: byProposal.get(p.id) ?? [],
  }));
}

export async function fichaRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  /** Tudo o que a ficha precisa além do detalhe da Carteira: endereço, contatos, propostas e pedidos com itens. */
  app.get('/carteira/customers/:id/ficha', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      await visibleCustomer(c, id);
      const contacts = (await c.query(
        `SELECT ${contactCols} FROM customer_contacts WHERE customer_id = $1 ORDER BY is_primary DESC, lower(name)`, [id],
      )).rows;
      const proposals = await loadProposals(c, id);
      return {
        address: await loadAddress(c, id),
        contacts,
        proposals,
        orders: proposals.filter((p) => p.order).map((p) => ({ ...p.order!, proposal_id: p.id, total_cents: p.total_cents, owner_name: p.owner_name, items: p.items })),
      };
    });
  });

  app.put('/carteira/customers/:id/address', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = addressBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const r = await c.query(
        `UPDATE customers SET address_zip = $2, address_street = $3, address_number = $4, address_complement = $5,
                address_district = $6, address_city = $7, address_state = $8, updated_at = now()
          WHERE id = $1 RETURNING id`,
        [id, b.zip ?? null, b.street ?? null, b.number ?? null, b.complement ?? null, b.district ?? null, b.city ?? null, b.state ?? null],
      );
      if (!r.rowCount) throw notFound('Cliente não encontrado');
      await event(c, a, id, 'address', {});
      return { address: await loadAddress(c, id) };
    });
  });

  app.post('/carteira/customers/:id/contacts', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = contactBody.parse(req.body);
    const row = await db.withAuth(a, async (c) => {
      await visibleCustomer(c, id);
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`customer_contacts:${id}`]);
      const n = Number((await c.query('SELECT count(*) FROM customer_contacts WHERE customer_id = $1', [id])).rows[0].count);
      if (n >= MAX_CONTACTS) throw unprocessable(`No máximo ${MAX_CONTACTS} contatos por cliente`, 'too_many_contacts');
      // O primeiro contato já nasce como principal
      const primary = b.isPrimary ?? n === 0;
      if (primary) await c.query('UPDATE customer_contacts SET is_primary = false, updated_at = now() WHERE customer_id = $1 AND is_primary', [id]);
      const r = await c.query(
        `INSERT INTO customer_contacts (tenant_id, customer_id, name, role, phone, email, is_primary, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${contactCols}`,
        [a.tenantId, id, b.name, b.role ?? null, b.phone ?? null, b.email ?? null, primary, b.notes ?? null, a.userId],
      );
      await event(c, a, id, 'contact_added', { name: b.name });
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'customer.contact_added', targetType: 'customer', targetId: id });
      return r.rows[0];
    });
    return reply.status(201).send(row);
  });

  app.patch('/carteira/contacts/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = contactBody.partial().parse(req.body);
    return db.withAuth(a, async (c) => {
      const cur = (await c.query('SELECT customer_id FROM customer_contacts WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!cur) throw notFound('Contato não encontrado');
      if (b.isPrimary) {
        await c.query('UPDATE customer_contacts SET is_primary = false, updated_at = now() WHERE customer_id = $1 AND is_primary AND id <> $2', [cur.customer_id, id]);
      }
      const r = await c.query(
        `UPDATE customer_contacts SET
            name = coalesce($2, name),
            role = CASE WHEN $3::boolean THEN $4 ELSE role END,
            phone = CASE WHEN $5::boolean THEN $6 ELSE phone END,
            email = CASE WHEN $7::boolean THEN $8 ELSE email END,
            is_primary = coalesce($9, is_primary),
            notes = CASE WHEN $10::boolean THEN $11 ELSE notes END,
            updated_at = now()
          WHERE id = $1 RETURNING ${contactCols}`,
        [id, b.name ?? null, b.role !== undefined, b.role ?? null, b.phone !== undefined, b.phone ?? null,
          b.email !== undefined, b.email ?? null, b.isPrimary ?? null, b.notes !== undefined, b.notes ?? null],
      );
      return r.rows[0];
    });
  });

  app.delete('/carteira/contacts/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const r = await c.query('DELETE FROM customer_contacts WHERE id = $1 RETURNING customer_id, name', [id]);
      if (!r.rowCount) throw notFound('Contato não encontrado');
      await event(c, a, r.rows[0].customer_id, 'contact_removed', { name: r.rows[0].name });
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'customer.contact_removed', targetType: 'customer', targetId: r.rows[0].customer_id });
      return { ok: true };
    });
  });
}
