/**
 * Pedidos (Lever Gestão → Vendas → Pedidos), migration 051.
 *
 * Toda proposta aceita vira um pedido (orders, um por proposta). O pedido anda pelas FASES que a
 * empresa cadastra (order_stages = colunas do kanban de pedidos). Pedido sem fase aparece na
 * primeira coluna. Vendedor vê só os pedidos das propostas dele (o banco garante).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { pageQuery, pageRows, pageSql } from '../lib/paging.js';
import { guard, idParam, params } from './common.js';
import { creditStatus, creditUsedSql, registerCreditRelease } from './credit.js';
import { orderCommits, orderStockCheck } from './stock-levels.js';

const MAX_STAGES = 30;
const stageName = z.string().trim().min(1, 'Informe o nome da fase').max(60);
const listQuery = z.object({
  stageId: z.string().uuid().optional(),
  q: z.string().trim().max(100).optional(),
  ...pageQuery(500),
});

/** Cria o pedido da proposta aceita (na primeira fase, se a empresa já cadastrou fases). */
export async function createOrderForProposal(c: Client, a: TenantAuth, proposalId: string) {
  await c.query(
    `INSERT INTO orders (tenant_id, proposal_id, stage_id)
     VALUES ($1, $2, (SELECT id FROM order_stages ORDER BY position, created_at LIMIT 1))
     ON CONFLICT DO NOTHING`,
    [a.tenantId, proposalId],
  );
}

const stagesSql = 'SELECT id, name, position FROM order_stages ORDER BY position, created_at';

export async function orderRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  // ---- Fases do pedido (colunas do kanban) ----
  app.get('/order-stages', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => (await c.query(stagesSql)).rows);
  });

  app.post('/order-stages', { preHandler: guard(deps, 'admin') }, async (req, reply) => {
    const a = authOf(req);
    const { name } = z.object({ name: stageName }).parse(req.body);
    const row = await db.withAuth(a, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`order_stages:${a.tenantId}`]);
      const n = Number((await c.query('SELECT count(*) FROM order_stages')).rows[0].count);
      if (n >= MAX_STAGES) throw unprocessable(`No máximo ${MAX_STAGES} fases`, 'too_many_stages');
      const r = await c.query(
        `INSERT INTO order_stages (tenant_id, name, position)
         VALUES ($1, $2, (SELECT coalesce(max(position) + 1, 0) FROM order_stages)) RETURNING id, name, position`,
        [a.tenantId, name],
      );
      // Pedidos que estavam sem fase entram na primeira fase cadastrada
      if (n === 0) await c.query('UPDATE orders SET stage_id = $1, updated_at = now() WHERE stage_id IS NULL', [r.rows[0].id]);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'order_stage.created', targetId: r.rows[0].id });
      return r.rows[0];
    });
    return reply.status(201).send(row);
  });

  app.patch('/order-stages/:id', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { name } = z.object({ name: stageName }).parse(req.body);
    return db.withAuth(a, async (c) => {
      const r = await c.query('UPDATE order_stages SET name = $2 WHERE id = $1 RETURNING id, name, position', [id, name]);
      if (!r.rowCount) throw notFound('Fase não encontrada');
      return r.rows[0];
    });
  });

  /** Nova ordem das fases: lista com todos os ids, na ordem desejada. */
  app.put('/order-stages/order', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    const { ids } = z.object({ ids: z.array(z.string().uuid()).min(1).max(MAX_STAGES) }).parse(req.body);
    return db.withAuth(a, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`order_stages:${a.tenantId}`]);
      const cur = (await c.query('SELECT id FROM order_stages')).rows.map((r) => r.id as string);
      if (cur.length !== ids.length || new Set(ids).size !== ids.length || !ids.every((x) => cur.includes(x))) {
        throw unprocessable('Envie todas as fases, cada uma uma vez', 'invalid_order');
      }
      for (const [i, sid] of ids.entries()) await c.query('UPDATE order_stages SET position = $2 WHERE id = $1', [sid, i]);
      return (await c.query(stagesSql)).rows;
    });
  });

  /** Exclui fase sem pedidos (o banco impede apagar fase com pedido). */
  app.delete('/order-stages/:id', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      try {
        await c.query('SAVEPOINT del_order_stage');
        const r = await c.query('DELETE FROM order_stages WHERE id = $1 RETURNING id', [id]);
        if (!r.rowCount) throw notFound('Fase não encontrada');
      } catch (e) {
        if ((e as { code?: string }).code === '23503') {
          await c.query('ROLLBACK TO SAVEPOINT del_order_stage');
          throw conflict('Esta fase tem pedidos; mova-os para outra fase antes de excluir', 'stage_has_orders');
        }
        throw e;
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'order_stage.deleted', targetId: id });
      return { ok: true };
    });
  });

  // ---- Pedidos ----
  app.get('/orders', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const f = listQuery.parse(req.query);
    const pg = pageSql(f, 500);
    const qText = f.q ? `%${f.q.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    const qCnpj = f.q ? f.q.toUpperCase().replace(/[^0-9A-Z]/g, '') : '';
    return db.withAuth(a, async (c) => {
      const r = await c.query(
        `SELECT o.id, o.stage_id, st.name AS stage_name, o.created_at, o.updated_at, o.stage_entered_at,
                p.id AS proposal_id, p.number, p.total_cents, p.decided_at, p.payment_terms, o.nf_status, o.nf_number, o.nf_model,
                p.lead_id, l.name AS lead_name, l.company, l.cnpj, l.phone, u.name AS owner_name,
                cu.id AS customer_id, cu.name AS customer_name, cu.credit_limit_cents,
                CASE WHEN cu.id IS NULL THEN 0 ELSE ${creditUsedSql('cu')} END AS credit_used_cents,
                (SELECT count(*)::int FROM receivables r WHERE r.order_id = o.id AND r.status <> 'canceled') AS receivables_count,
                (SELECT count(*)::int FROM receivables r WHERE r.order_id = o.id AND r.status = 'open' AND r.due_date < receivable_today()) AS receivables_overdue
           FROM orders o
           JOIN proposals p ON p.id = o.proposal_id
           JOIN leads l ON l.id = p.lead_id
           LEFT JOIN customers cu ON cu.id = l.customer_id
           LEFT JOIN order_stages st ON st.id = o.stage_id
           LEFT JOIN users u ON u.id = p.owner_id
          WHERE ($1::uuid IS NULL OR o.stage_id = $1)
            AND ($2::text IS NULL OR lower(l.name) LIKE $2 OR lower(coalesce(l.company, '')) LIKE $2
                 OR p.number::text = $4 OR ($3::text IS NOT NULL AND l.cnpj LIKE $3))
          ORDER BY coalesce(p.decided_at, o.created_at) DESC, p.number DESC ${pg.sql}`,
        [f.stageId ?? null, qText, qCnpj.length >= 3 ? `%${qCnpj}%` : null, f.q ?? null],
      );
      const rows = r.rows.map((x) => {
        const limit = x.credit_limit_cents === null ? null : Number(x.credit_limit_cents);
        const used = Number(x.credit_used_cents);
        return { ...x, credit_limit_cents: limit, credit_used_cents: used, credit_available_cents: limit === null ? null : limit - used, credit_status: creditStatus(limit) };
      });
      return pageRows(reply, rows, pg);
    });
  });

  /**
   * Garante o cadastro do cliente do pedido (Cadastros › Clientes) e devolve o id dele.
   * Pedidos antigos podem ter o lead sem cliente ligado; o cliente nasce com os dados do lead.
   */
  app.post('/orders/:id/customer', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const o = (await c.query(
        `SELECT p.id AS proposal_id, l.customer_id FROM orders o JOIN proposals p ON p.id = o.proposal_id JOIN leads l ON l.id = p.lead_id WHERE o.id = $1`, [id],
      )).rows[0];
      if (!o) throw notFound('Pedido não encontrado');
      if (o.customer_id) return { customerId: o.customer_id };
      const r = await c.query('SELECT carteira_register_sale($1) AS id', [o.proposal_id]);
      return { customerId: r.rows[0].id };
    });
  });

  /** Arrastar o pedido para outra fase. */
  app.post('/orders/:id/stage', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { stageId } = z.object({ stageId: z.string().uuid() }).parse(req.body);
    return db.withAuth(a, async (c) => {
      const st = (await c.query('SELECT id, name FROM order_stages WHERE id = $1', [stageId])).rows[0];
      if (!st) throw unprocessable('Fase inválida', 'invalid_stage');
      // Só sai da primeira fase com o crédito do cliente definido (0 também vale; o valor não trava)
      const first = (await c.query('SELECT id FROM order_stages ORDER BY position, created_at LIMIT 1')).rows[0]?.id;
      if (stageId !== first) {
        const cr = (await c.query(
          `SELECT cu.id AS customer_id, cu.credit_limit_cents FROM orders o JOIN proposals p ON p.id = o.proposal_id
             JOIN leads l ON l.id = p.lead_id LEFT JOIN customers cu ON cu.id = l.customer_id WHERE o.id = $1`, [id],
        )).rows[0];
        if (!cr) throw notFound('Pedido não encontrado');
        if (cr.credit_limit_cents === null) {
          throw unprocessable('Defina o crédito do cliente antes de avançar o pedido (Cadastros › Clientes). Pode ser zero.', 'credit_required');
        }
      }
      const release = stageId !== first;
      const wasCommitting = await orderCommits(c, id);
      const r = await c.query('UPDATE orders SET stage_id = $2, updated_at = now() WHERE id = $1 RETURNING id, stage_id', [id, stageId]);
      if (!r.rowCount) throw notFound('Pedido não encontrado');
      // Estoque: chegou na fase que compromete? Com "bloquear", sem disponível não avança
      await orderStockCheck(c, a, id, wasCommitting);
      // Saiu da primeira fase: registra a liberação com o crédito do momento (só a primeira vez)
      if (release) await registerCreditRelease(c, id, a.tenantId, a.userId, st.name);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'order.stage_changed', targetId: id, metadata: { stage: st.name } });
      return r.rows[0];
    });
  });
}
