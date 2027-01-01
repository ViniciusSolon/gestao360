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
import { todaySP } from '../lib/carteira.js';
import { featureGuard, guard, idParam, params } from './common.js';
import { loadCarteira } from './carteira.js';

/**
 * Quanto do pedido `co` (SQL, com a proposta `cp`) ainda usa crédito (Financeiro › Receitas, migration 055):
 *  - pedido sem parcelas: o valor do pedido;
 *  - pedido com parcelas: o saldo das parcelas em aberto (aberta ou vencida). O que é pago volta
 *    para o disponível; parcela cancelada deixa de usar crédito (todas canceladas = 0).
 */
export const orderCreditOpenSql = (co: string, cp: string) =>
  `(CASE WHEN NOT EXISTS (SELECT 1 FROM receivables cr WHERE cr.order_id = ${co}.id) THEN ${cp}.total_cents
         ELSE (SELECT coalesce(sum(cr.amount_cents - cr.paid_cents), 0) FROM receivables cr WHERE cr.order_id = ${co}.id AND cr.status = 'open')
    END)`;

/** Crédito usado pelo cliente `cu` (SQL): soma do que cada pedido dele ainda usa. */
export const creditUsedSql = (cu: string) =>
  `(SELECT coalesce(sum(${orderCreditOpenSql('co', 'cp')}), 0)::bigint
     FROM orders co JOIN proposals cp ON cp.id = co.proposal_id
     JOIN leads cl ON cl.id = cp.lead_id WHERE cl.customer_id = ${cu}.id)`;

export type CreditStatus = 'undefined' | 'blocked' | 'granted';
export const creditStatus = (limit: number | null): CreditStatus => (limit === null ? 'undefined' : limit === 0 ? 'blocked' : 'granted');

export async function canSetCredit(c: Client): Promise<boolean> {
  return (await c.query('SELECT credit_can_set() AS ok')).rows[0].ok === true;
}

/**
 * Trilha da liberação (migration 073): o pedido saiu da primeira fase. Guarda quem liberou, quando e
 * o crédito do cliente naquele instante. Só a primeira saída conta (voltar e avançar de novo não regrava).
 */
export async function registerCreditRelease(c: Client, orderId: string, tenantId: string, userId: string, stageName: string) {
  await c.query(
    `INSERT INTO credit_releases (tenant_id, order_id, customer_id, released_by, kind, limit_cents, used_cents, order_total_cents, stage_name)
     SELECT $2, o.id, cu.id, $3,
            CASE WHEN cu.credit_limit_cents = 0 THEN 'no_credit' WHEN x.used > cu.credit_limit_cents THEN 'over_limit' ELSE 'within' END,
            cu.credit_limit_cents, x.used, p.total_cents, $4
       FROM orders o JOIN proposals p ON p.id = o.proposal_id JOIN leads l ON l.id = p.lead_id
       JOIN customers cu ON cu.id = l.customer_id
       CROSS JOIN LATERAL (SELECT ${creditUsedSql('cu')} AS used) x
      WHERE o.id = $1 AND cu.credit_limit_cents IS NOT NULL
     ON CONFLICT (tenant_id, order_id) DO NOTHING`,
    [orderId, tenantId, userId, stageName.slice(0, 60)],
  );
}

export type ReleaseKind = 'no_credit' | 'over_limit' | 'within';
export interface OrderCredit {
  order_id: string; number: number; total_cents: number; open_cents: number; ordered_at: string; stage_name: string | null;
  in_first_stage: boolean;
  /** Quem tirou o pedido da primeira fase. source 'trail' = trilha (073); 'history' = histórico de fases antigo (sem o crédito do momento). */
  release: null | {
    source: 'trail' | 'history'; by_name: string | null; at: string; kind: ReleaseKind | null;
    limit_cents: number | null; available_cents: number | null;
  };
}
export type NegativeCause =
  | { type: 'release'; order: OrderCredit }
  | { type: 'pending'; order: OrderCredit }
  | { type: 'credit_reduced'; from_cents: number | null; to_cents: number; by_name: string | null; at: string };

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);

/**
 * Análise de crédito do cliente: métricas de compra (as mesmas compras faturadas da Carteira),
 * concentração no faturamento da empresa, pedidos que usam o crédito com quem liberou cada um e,
 * quando o disponível fica negativo, o porquê.
 */
export async function loadCreditAnalysis(c: Client, id: string) {
  const today = todaySP();
  const [cart] = await loadCarteira(c, today, { id }); // última compra, ticket de 3 meses, curva ABC
  if (!cart) throw notFound('Cliente não encontrado');
  const cr = (await c.query(
    `SELECT cu.credit_limit_cents, cu.credit_set_at, su.name AS credit_set_by_name, ${creditUsedSql('cu')} AS used
       FROM customers cu LEFT JOIN users su ON su.id = cu.credit_set_by WHERE cu.id = $1`, [id],
  )).rows[0];
  const limit = num(cr.credit_limit_cents);
  const used = Number(cr.used);
  const available = limit === null ? null : limit - used;

  // Compras faturadas (customer_purchases, a mesma base da Carteira e da curva ABC)
  const m = (await c.query(
    `SELECT coalesce(sum(amount_cents), 0)::bigint AS total,
            coalesce(sum(amount_cents) FILTER (WHERE purchased_on > $2::date - 365), 0)::bigint AS last_12m,
            coalesce(sum(amount_cents) FILTER (WHERE purchased_on > $2::date - 60), 0)::bigint AS last_2m,
            count(*) FILTER (WHERE purchased_on > $2::date - 60)::int AS count_2m,
            max(amount_cents) AS largest,
            (array_agg(purchased_on::text ORDER BY amount_cents DESC, purchased_on DESC))[1] AS largest_on,
            round(avg(amount_cents))::bigint AS ticket_avg
       FROM customer_purchases WHERE customer_id = $1`, [id, today],
  )).rows[0];
  // Faturamento da empresa (gestor+ enxerga todas as compras; o RLS continua valendo)
  const co = (await c.query(
    `SELECT coalesce(sum(amount_cents), 0)::bigint AS total,
            coalesce(sum(amount_cents) FILTER (WHERE purchased_on > $1::date - 365), 0)::bigint AS last_12m
       FROM customer_purchases`, [today],
  )).rows[0];
  const metrics = {
    total_cents: Number(m.total), last_12m_cents: Number(m.last_12m),
    largest_cents: num(m.largest), largest_on: m.largest_on as string | null,
    last_2m_cents: Number(m.last_2m), last_2m_count: m.count_2m as number,
    ticket_avg_cents: num(m.ticket_avg), ticket_3m_cents: cart.ticket_3m,
    purchases: cart.purchases, last_on: cart.last_on, last_cents: cart.last_cents,
  };
  const concentration = {
    company_12m_cents: Number(co.last_12m), company_total_cents: Number(co.total),
    pct_12m: pct(metrics.last_12m_cents, Number(co.last_12m)), pct_total: pct(metrics.total_cents, Number(co.total)),
    abc: cart.abc,
  };

  // Pedidos do cliente, quanto cada um ainda usa do crédito e quem liberou
  const orders: OrderCredit[] = (await c.query(
    `WITH first AS (SELECT id, name FROM order_stages ORDER BY position, created_at LIMIT 1)
     SELECT o.id AS order_id, p.number, p.total_cents, ${orderCreditOpenSql('o', 'p')} AS open_cents,
            coalesce(p.decided_at, o.created_at) AS ordered_at, st.name AS stage_name,
            (o.stage_id IS NULL OR o.stage_id = (SELECT id FROM first)) AS in_first_stage,
            r.released_at, r.kind, r.limit_cents AS r_limit, r.used_cents AS r_used, ru.name AS r_by,
            h.created_at AS h_at, hu.name AS h_by
       FROM orders o JOIN proposals p ON p.id = o.proposal_id JOIN leads l ON l.id = p.lead_id
       LEFT JOIN order_stages st ON st.id = o.stage_id
       LEFT JOIN credit_releases r ON r.order_id = o.id
       LEFT JOIN users ru ON ru.id = r.released_by
       -- Pedido liberado antes da trilha: a primeira mudança de fase para fora da primeira no histórico
       LEFT JOIN LATERAL (
         SELECT a.actor_id, a.created_at FROM audit_log a
          WHERE r.id IS NULL AND a.action = 'order.stage_changed' AND a.target_id = o.id::text
            AND a.metadata->>'stage' IS DISTINCT FROM (SELECT name FROM first)
          ORDER BY a.created_at LIMIT 1) h ON true
       LEFT JOIN users hu ON hu.id = h.actor_id
      WHERE l.customer_id = $1
      ORDER BY coalesce(p.decided_at, o.created_at), p.number`, [id],
  )).rows.map((x) => ({
    order_id: x.order_id, number: Number(x.number), total_cents: Number(x.total_cents), open_cents: Number(x.open_cents),
    ordered_at: x.ordered_at, stage_name: x.stage_name, in_first_stage: x.in_first_stage,
    release: x.released_at
      ? { source: 'trail' as const, by_name: x.r_by, at: x.released_at, kind: x.kind, limit_cents: Number(x.r_limit), available_cents: Number(x.r_limit) - Number(x.r_used) }
      : x.h_at && !x.in_first_stage
        ? { source: 'history' as const, by_name: x.h_by, at: x.h_at, kind: null, limit_cents: null, available_cents: null }
        : null,
  }));

  const creditChanges = (await c.query(
    `SELECT e.data, e.created_at, u.name AS user_name FROM customer_events e LEFT JOIN users u ON u.id = e.user_id
      WHERE e.customer_id = $1 AND e.type = 'credit_set' ORDER BY e.created_at`, [id],
  )).rows.map((e) => ({ from_cents: num(e.data?.from), to_cents: Number(e.data?.to), by_name: e.user_name as string | null, at: e.created_at as string }));

  // Saldo negativo explicado
  let negative: null | { over_cents: number; causes: NegativeCause[] } = null;
  if (available !== null && available < 0) {
    const causes: NegativeCause[] = [];
    const open = orders.filter((o) => o.open_cents > 0);
    for (const o of open) {
      // Liberado sem crédito / acima do crédito (ou sem o crédito do momento, quando veio do histórico antigo)
      if (o.release && o.release.kind !== 'within') causes.push({ type: 'release', order: o });
    }
    // Pedidos que ainda não saíram da primeira fase, mas já contam no usado e passam do limite
    let acc = 0;
    for (const o of open) {
      acc += o.open_cents;
      if (!o.release && acc > limit!) causes.push({ type: 'pending', order: o });
    }
    // O crédito foi reduzido depois que o cliente já tinha pedidos em aberto
    const firstOpen = open[0]?.ordered_at ? new Date(open[0].ordered_at).getTime() : Infinity;
    for (const ch of creditChanges) {
      if (ch.from_cents !== null && ch.to_cents < ch.from_cents && new Date(ch.at).getTime() >= firstOpen) {
        causes.push({ type: 'credit_reduced', ...ch });
      }
    }
    negative = { over_cents: -available, causes };
  }

  // Histórico do crédito (mais recente primeiro): definições do limite e liberações de pedidos
  const history = [
    ...creditChanges.map((ch) => ({ type: 'credit_set' as const, ...ch })),
    ...orders.filter((o) => o.release).map((o) => ({
      type: 'release' as const, order_id: o.order_id, number: o.number, total_cents: o.total_cents, ...o.release!,
    })),
  ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

  return {
    customer: { id: cart.id, name: cart.name, cnpj: cart.cnpj, owner_name: cart.owner_name },
    credit: {
      status: creditStatus(limit), limit_cents: limit, used_cents: used, available_cents: available,
      set_at: cr.credit_set_at, set_by_name: cr.credit_set_by_name,
    },
    metrics, concentration, orders, negative, history,
  };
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

  /** Análise de crédito do cliente (mesma permissão de ver Cadastros › Clientes). */
  app.get('/gestao/customers/:id/credit-analysis', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => ({ canSetCredit: await canSetCredit(c), ...(await loadCreditAnalysis(c, id)) }));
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
