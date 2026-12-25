/**
 * Crédito do cliente (migration 053) — Lever Gestão › Cadastros › Clientes e Pedidos.
 *
 * credit_limit_cents NULL = "Definir crédito"; 0 = "Crédito não liberado"; > 0 = "Crédito de R$ X".
 * Usado = pedidos do cliente − valor recebido nas parcelas (055); disponível = limite − usado (pode
 * ficar negativo: o valor do crédito não trava o pedido).
 * Quem define: o proprietário e os perfis marcados em Gestão de acesso (o banco confere de novo).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf } from '../auth/guards.js';
import { forbidden, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { featureGuard, guard, idParam, params } from './common.js';

/**
 * Crédito usado pelo cliente `cu` (SQL), pedido a pedido (Financeiro › Receitas, migration 055):
 *  - pedido sem parcelas: o valor do pedido;
 *  - pedido com parcelas: o saldo das parcelas em aberto (aberta ou vencida). O que é pago volta
 *    para o disponível; parcela cancelada deixa de usar crédito (todas canceladas = 0).
 */
export const creditUsedSql = (cu: string) =>
  `(SELECT coalesce(sum(CASE WHEN NOT EXISTS (SELECT 1 FROM receivables cr WHERE cr.order_id = co.id) THEN cp.total_cents
            ELSE (SELECT coalesce(sum(cr.amount_cents - cr.paid_cents), 0) FROM receivables cr WHERE cr.order_id = co.id AND cr.status = 'open')
          END), 0)::bigint
     FROM orders co JOIN proposals cp ON cp.id = co.proposal_id
     JOIN leads cl ON cl.id = cp.lead_id WHERE cl.customer_id = ${cu}.id)`;

export type CreditStatus = 'undefined' | 'blocked' | 'granted';
export const creditStatus = (limit: number | null): CreditStatus => (limit === null ? 'undefined' : limit === 0 ? 'blocked' : 'granted');

export async function canSetCredit(c: Client): Promise<boolean> {
  return (await c.query('SELECT credit_can_set() AS ok')).rows[0].ok === true;
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const listQuery = z.object({ q: z.string().trim().max(100).optional(), id: z.string().uuid().optional() });

export async function creditRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  /** Cadastros › Clientes (Gestão): clientes com crédito, usado e disponível. */
  app.get('/gestao/customers', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const f = listQuery.parse(req.query);
    const q = f.q ? `%${f.q.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    const qCnpj = f.q ? f.q.toUpperCase().replace(/[^0-9A-Z]/g, '') : '';
    return db.withAuth(a, async (c) => {
      const rows = (await c.query(
        `SELECT cu.id, cu.name, cu.cnpj, cu.email, cu.phone, cu.created_at, u.name AS owner_name,
                cu.credit_limit_cents, cu.credit_set_at, su.name AS credit_set_by_name,
                ${creditUsedSql('cu')} AS credit_used_cents,
                (SELECT count(*)::int FROM orders o JOIN proposals p ON p.id = o.proposal_id JOIN leads l ON l.id = p.lead_id WHERE l.customer_id = cu.id) AS orders,
                (SELECT l.name FROM leads l WHERE l.customer_id = cu.id ORDER BY l.created_at DESC LIMIT 1) AS contact_name,
                (SELECT count(*)::int FROM receivables r WHERE r.customer_id = cu.id AND r.status = 'open' AND r.due_date < receivable_today()) AS overdue_count
           FROM customers cu
           LEFT JOIN users u ON u.id = cu.owner_id
           LEFT JOIN users su ON su.id = cu.credit_set_by
          WHERE ($1::uuid IS NULL OR cu.id = $1)
            AND ($2::text IS NULL OR lower(cu.name) LIKE $2 OR lower(coalesce(cu.email, '')) LIKE $2
                 OR ($3::text IS NOT NULL AND cu.cnpj LIKE $3))
          ORDER BY (cu.credit_limit_cents IS NULL AND EXISTS (SELECT 1 FROM leads l JOIN proposals p ON p.lead_id = l.id JOIN orders o ON o.proposal_id = p.id WHERE l.customer_id = cu.id)) DESC,
                   cu.name
          LIMIT 500`,
        [f.id ?? null, q, qCnpj.length >= 3 ? `%${qCnpj}%` : null],
      )).rows.map((r) => {
        const limit = num(r.credit_limit_cents);
        const used = Number(r.credit_used_cents);
        return { ...r, credit_limit_cents: limit, credit_used_cents: used, credit_available_cents: limit === null ? null : limit - used, credit_status: creditStatus(limit) };
      });
      return { canSetCredit: await canSetCredit(c), customers: rows };
    });
  });

  /** Define o crédito do cliente (0 = crédito não liberado). */
  app.put('/gestao/customers/:id/credit', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { creditCents } = z.object({ creditCents: z.number().int().min(0).max(100_000_000_000) }).parse(req.body);
    return db.withAuth(a, async (c) => {
      if (!(await canSetCredit(c))) throw forbidden('Seu cargo não pode liberar crédito. O administrador libera em Organização › Gestão de acesso.');
      const ex = (await c.query('SELECT 1 FROM customers WHERE id = $1', [id])).rowCount;
      if (!ex) throw notFound('Cliente não encontrado');
      await c.query('SELECT credit_set_customer($1, $2)', [id, creditCents]);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'customer.credit_set', targetId: id, metadata: { creditCents } });
      return { ok: true, credit_limit_cents: creditCents, credit_status: creditStatus(creditCents) };
    });
  });

  /** Gestão de acesso: quais perfis (cargos) podem liberar crédito. */
  app.get('/access/credit-approvers', { preHandler: featureGuard(deps, 'organizacao.acesso', 'admin') }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => (await c.query(
      `SELECT p.id, p.name, p.role, EXISTS (SELECT 1 FROM credit_approver_profiles cp WHERE cp.profile_id = p.id) AS allowed,
              (SELECT count(*)::int FROM users u WHERE u.profile_id = p.id AND u.active) AS users
         FROM user_profiles p ORDER BY p.name`,
    )).rows);
  });

  app.put('/access/credit-approvers', { preHandler: featureGuard(deps, 'organizacao.acesso', 'admin') }, async (req) => {
    const a = authOf(req);
    const { profileIds } = z.object({ profileIds: z.array(z.string().uuid()).max(100) }).parse(req.body);
    const ids = [...new Set(profileIds)];
    return db.withAuth(a, async (c) => {
      const found = (await c.query('SELECT id FROM user_profiles WHERE id = ANY($1::uuid[])', [ids])).rowCount;
      if (found !== ids.length) throw unprocessable('Perfil inválido', 'invalid_profile');
      await c.query('DELETE FROM credit_approver_profiles WHERE NOT (profile_id = ANY($1::uuid[]))', [ids]);
      for (const pid of ids) {
        await c.query('INSERT INTO credit_approver_profiles (tenant_id, profile_id, created_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [a.tenantId, pid, a.userId]);
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'access.credit_approvers_updated', metadata: { profileIds: ids } });
      return { ok: true };
    });
  });
}
