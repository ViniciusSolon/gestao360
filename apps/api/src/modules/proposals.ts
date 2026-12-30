import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { pageQuery, pageRows, pageSql } from '../lib/paging.js';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { normalizeBrPhone } from '../lib/phone.js';
import { throttle } from '../lib/throttle.js';
import { ProviderError } from '../messaging/providers.js';
import { loadChannelCreds, requireChannelKey } from './channels.js';
import { idempotentTx } from '../lib/idempotency.js';
import { audit, nextCounter } from '../lib/limits.js';
import { assertDiscountAllowed, priceItem, reformChargedAt, sumTotals, taxSummary, type PricedItem } from '../lib/pricing.js';
import { guard, idParam, optionalText, params } from './common.js';
import { loadAttendanceSettings, senderFor } from '../lib/attendance.js';
import { loadVisibleLead } from './leads.js';
import { takeIfUnassigned } from './whatsapp.js';
import { ensureOutboundConversation } from './wa-numbers.js';
import { loadBranding, loadProposalPdfData } from './proposal-branding.js';
import { acceptEffects, loadVisibleProposal, placeProposal } from './proposal-board.js';
import { brandingFromRow, renderProposalPdf } from '../proposals/pdf.js';
import { loadPayment, paymentInput, resolvePayment, savePayment } from './order-payment.js';
import { schedule } from '../lib/payment-plan.js';
import { seedOptions } from './finance.js';

const proposalBody = z.object({
  leadId: z.string().uuid(),
  items: z
    .array(
      z.object({
        productId: z.string().uuid(),
        quantity: z.number().positive().max(1_000_000),
        discountPercent: z.number().min(0).max(100).default(0),
      }),
    )
    .min(1)
    .max(200),
  freightCents: z.number().int().min(0).default(0),
  paymentTerms: optionalText(500),
  validUntil: z.string().date().optional().nullable(),
  notes: optionalText(5000),
  ownerId: z.string().uuid().optional(),
  temperature: z.enum(['hot', 'warm', 'cold']).nullable().optional(),
  expectedCloseDate: z.string().date().nullable().optional(),
  /** Cobrança: conta, forma, centro, categoria, lançamento, à vista/a prazo e ocorrência (059). */
  payment: paymentInput.optional(),
});
/** Edição do que não mexe em valor: responsável, temperatura e previsão de fechamento. */
const proposalPatch = z.object({
  ownerId: z.string().uuid().optional(),
  temperature: z.enum(['hot', 'warm', 'cold']).nullable().optional(),
  expectedCloseDate: z.string().date().nullable().optional(),
  payment: paymentInput.optional(),
});
/** Edição completa (rascunho ou enviada): tudo da criação menos o lead. */
const proposalEdit = proposalBody.omit({ leadId: true });
const listQuery = z.object({
  leadId: z.string().uuid().optional(),
  status: z.enum(['draft', 'sent', 'accepted', 'rejected']).optional(),
  ownerId: z.string().uuid().optional(),
  temperature: z.enum(['hot', 'warm', 'cold']).optional(),
  q: z.string().trim().max(100).optional(),
  createdFrom: z.string().date().optional(),
  createdTo: z.string().date().optional(),
  closeFrom: z.string().date().optional(),
  closeTo: z.string().date().optional(),
  ...pageQuery(500),
});

/** Responsável da proposta: vendedor só pode ser ele mesmo; gerente+ escolhe um usuário ativo. */
async function resolveProposalOwner(c: Client, a: TenantAuth, requested: string | undefined) {
  if (!requested || requested === a.userId) return a.userId;
  if (!atLeast(a.role, 'manager')) throw forbidden('Vendedor só pode ser o responsável das próprias propostas');
  const u = (await c.query('SELECT 1 FROM users WHERE id = $1 AND active', [requested])).rowCount;
  if (!u) throw unprocessable('Responsável não encontrado ou inativo', 'invalid_owner');
  return requested;
}

type ItemIn = { productId: string; quantity: number; discountPercent: number };
/**
 * Preço dos itens. Produto que já estava na proposta mantém o preço e os impostos da época
 * (mesmo se o cadastro mudou ou ele foi desativado); produto novo entra pelo cadastro atual, ativo.
 */
async function priceItems(c: Client, items: ItemIn[], discounts: number[], kept: Map<string, any> = new Map()) {
  const ids = [...new Set(items.map((i) => i.productId))];
  const prods = (
    await c.query(`SELECT id, name, price_cents, tax_rate_bp, ipi_bp, icms_bp, pis_cofins_bp, cbs_bp, ibs_bp, is_bp, cclass_trib, active
                     FROM products WHERE id = ANY($1::uuid[])`, [ids])
  ).rows;
  const byId = new Map(prods.map((p) => [p.id, p]));
  // CBS/IBS em 2026 são só informativos; a partir de 2027 somam (fica gravado no item)
  const reformCharged = reformChargedAt();
  const priced: PricedItem[] = items.map((it, idx) => {
    const old = kept.get(it.productId);
    if (old) {
      return priceItem(
        {
          id: it.productId, name: old.description, priceCents: Number(old.unit_price_cents), taxRateBp: old.tax_rate_bp,
          ipiBp: old.ipi_bp, icmsBp: old.icms_bp, pisCofinsBp: old.pis_cofins_bp, cbsBp: old.cbs_bp, ibsBp: old.ibs_bp, isBp: old.is_bp,
        },
        { productId: it.productId, quantity: it.quantity, discountBp: discounts[idx] },
        { reformCharged: old.reform_charged },
      );
    }
    const p = byId.get(it.productId);
    if (!p || !p.active) throw unprocessable('Produto inexistente ou inativo', 'invalid_product');
    return priceItem(
      {
        id: p.id, name: p.name, priceCents: Number(p.price_cents), taxRateBp: p.tax_rate_bp,
        ipiBp: p.ipi_bp, icmsBp: p.icms_bp, pisCofinsBp: p.pis_cofins_bp, cbsBp: p.cbs_bp, ibsBp: p.ibs_bp, isBp: p.is_bp,
      },
      { productId: it.productId, quantity: it.quantity, discountBp: discounts[idx] },
      { reformCharged },
    );
  });
  const cclass = (id: string) => kept.get(id)?.cclass_trib ?? byId.get(id)?.cclass_trib ?? null;
  return { priced, cclass };
}

async function insertItems(c: Client, tenantId: string, proposalId: string, priced: PricedItem[], cclass: (id: string) => string | null) {
  for (const [i, it] of priced.entries()) {
    await c.query(
      `INSERT INTO proposal_items (tenant_id, proposal_id, product_id, description, quantity, unit_price_cents, discount_bp, tax_rate_bp, total_cents, position,
                                   ipi_bp, icms_bp, pis_cofins_bp, cbs_bp, ibs_bp, is_bp, cclass_trib, reform_charged)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [tenantId, proposalId, it.productId, it.description, it.quantity, it.unitPriceCents, it.discountBp, it.taxRateBp, it.totalCents, i,
        it.ipiBp, it.icmsBp, it.pisCofinsBp, it.cbsBp, it.ibsBp, it.isBp, cclass(it.productId), it.reformCharged],
    );
  }
}

const brl = (cents: number | string) =>
  (Number(cents) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

export async function proposalRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  /** Opções ativas para a cobrança da proposta (o vendedor também escolhe; só gerente+ cadastra). */
  app.get('/proposals/payment-options', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      if (atLeast(a.role, 'manager')) await seedOptions(c, a.tenantId);
      return {
      canManage: atLeast(a.role, 'manager'),
      items: (await c.query(
        `SELECT id, kind, name, active FROM fin_options WHERE kind IN ('account', 'method', 'center', 'category_in') ORDER BY kind, active DESC, lower(name)`,
      )).rows,
      };
    });
  });

  app.get('/proposals', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const f = listQuery.parse(req.query);
    const pg = pageSql(f, 500);
    return db.withAuth(a, async (c) => {
      // Vendedor: só propostas em que ele é o responsável (o banco garante o mesmo — migration 018)
      const scope = atLeast(a.role, 'manager') ? 'true' : 'p.owner_id = $11';
      const qText = f.q ? `%${f.q.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
      const qCnpj = f.q ? f.q.toUpperCase().replace(/[^0-9A-Z]/g, '') : '';
      const params: unknown[] = [f.leadId ?? null, f.status ?? null, f.ownerId ?? null, f.temperature ?? null, qText, qCnpj.length >= 3 ? `%${qCnpj}%` : null,
        f.createdFrom ?? null, f.createdTo ?? null, f.closeFrom ?? null, f.closeTo ?? null];
      if (!atLeast(a.role, 'manager')) params.push(a.userId);
      const r = await c.query(
        `SELECT p.id, p.number, p.status, p.total_cents, p.created_at, p.sent_at, p.decided_at, p.lead_id, l.name AS lead_name, l.company, l.cnpj,
                p.owner_id, u.name AS owner_name, p.temperature, p.expected_close_date
           FROM proposals p JOIN leads l ON l.id = p.lead_id LEFT JOIN users u ON u.id = p.owner_id
          WHERE ($1::uuid IS NULL OR p.lead_id = $1) AND ($2::text IS NULL OR p.status = $2)
            AND ($3::uuid IS NULL OR p.owner_id = $3) AND ($4::text IS NULL OR p.temperature = $4)
            AND ($5::text IS NULL OR lower(l.name) LIKE $5 OR lower(coalesce(l.company, '')) LIKE $5 OR ($6::text IS NOT NULL AND l.cnpj LIKE $6))
            -- Datas no fuso de Brasília (o dia que o usuário vê na tela)
            AND ($7::date IS NULL OR (p.created_at AT TIME ZONE 'America/Sao_Paulo')::date >= $7)
            AND ($8::date IS NULL OR (p.created_at AT TIME ZONE 'America/Sao_Paulo')::date <= $8)
            AND ($9::date IS NULL OR p.expected_close_date >= $9)
            AND ($10::date IS NULL OR p.expected_close_date <= $10)
            AND ${scope}
          ORDER BY p.number DESC ${pg.sql}`,
        params,
      );
      return pageRows(reply, r.rows, pg);
    });
  });

  /** Cria proposta. Preços e tributos vêm do banco; o cliente só informa produto, quantidade e desconto. */
  app.post('/proposals', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const b = proposalBody.parse(req.body);
    const discounts = b.items.map((i) => Math.round(i.discountPercent * 100));
    discounts.forEach((d) => assertDiscountAllowed(a.role, d));

    const res = await idempotentTx(db, req, a, 'POST /proposals', async (c) => {
      await loadVisibleLead(c, a, b.leadId);
      const { priced, cclass } = await priceItems(c, b.items, discounts);
      const t = sumTotals(priced, b.freightCents);
      const ownerId = await resolveProposalOwner(c, a, b.ownerId);
      const pay = b.payment ? await resolvePayment(c, b.payment) : null;
      if (pay && !schedule(pay.pay_mode, pay.pay_occurrence, '2000-01-01', t.totalCents)) {
        throw unprocessable('Valor da proposta menor que o número de parcelas', 'too_many_installments');
      }
      const number = await nextCounter(c, a.tenantId, 'proposal');
      const p = (
        await c.query(
          `INSERT INTO proposals (tenant_id, number, lead_id, subtotal_cents, discount_cents, tax_cents, freight_cents, total_cents,
                                  payment_terms, valid_until, notes, created_by, owner_id, temperature, expected_close_date)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
          [a.tenantId, number, b.leadId, t.subtotalCents, t.discountCents, t.taxCents, t.freightCents, t.totalCents, b.paymentTerms ?? pay?.payment_terms ?? null, b.validUntil ?? null, b.notes, a.userId,
            ownerId, b.temperature ?? null, b.expectedCloseDate ?? null],
        )
      ).rows[0];
      if (pay) await savePayment(c, p.id, { ...pay, payment_terms: b.paymentTerms ?? pay.payment_terms });
      await insertItems(c, a.tenantId, p.id, priced, cclass);
      await c.query(`INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data) VALUES ($1,$2,$3,'proposal_created',$4)`, [
        a.tenantId, b.leadId, a.userId, JSON.stringify({ proposalId: p.id, number, totalCents: t.totalCents }),
      ]);
      return { status: 201, body: { ...p, items: priced } };
    });
    return reply.status(res.status).send(res.body);
  });

  app.get('/proposals/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const p = await loadVisibleProposal(c, a, id);
      const items = (await c.query('SELECT * FROM proposal_items WHERE proposal_id = $1 ORDER BY position', [id])).rows;
      const owner = p.owner_id ? (await c.query('SELECT name FROM users WHERE id = $1', [p.owner_id])).rows[0]?.name ?? null : null;
      const { share_token: _t, ...rest } = p;
      const order = (await c.query(
        `SELECT o.id, o.nf_status, o.nf_number, o.nf_series, o.tracking, st.name AS stage_name
           FROM orders o LEFT JOIN order_stages st ON st.id = o.stage_id WHERE o.proposal_id = $1`, [id],
      )).rows[0] ?? null;
      return { ...rest, owner_name: owner, items, taxes: taxSummary(items), payment: await loadPayment(c, id), order };
    });
  });

  async function transition(req: any, from: string, to: string, extra: (c: Client, p: any, a: TenantAuth) => Promise<void> = async () => {}, lostReason?: string | null) {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const p = await loadVisibleProposal(c, a, id, true);
      // Atômico: só transiciona se o status atual for o esperado
      const col = to === 'sent' ? 'sent_at' : 'decided_at';
      const r = await c.query(`UPDATE proposals SET status = $2, ${col} = now() WHERE id = $1 AND status = $3 RETURNING *`, [id, to, from]);
      if (!r.rowCount) throw conflict(`Proposta não está em "${from}" (atual: ${p.status})`, 'invalid_status');
      await extra(c, r.rows[0], a);
      // Funil: enviada ganha card na etapa da proposta; aceita vai para Ganho; recusada para Perdido
      await placeProposal(c, a, id, lostReason);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: `proposal.${to}`, targetType: 'proposal', targetId: id, ip: req.ip, ...(lostReason ? { metadata: { lostReason } } : {}) });
      return r.rows[0];
    });
  }

  /** Responsável, temperatura e previsão de fechamento (não mexe em valores). */
  app.patch('/proposals/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = proposalPatch.parse(req.body);
    return db.withAuth(a, async (c) => {
      const p = await loadVisibleProposal(c, a, id, true);
      const ownerId = b.ownerId === undefined ? undefined : await resolveProposalOwner(c, a, b.ownerId);
      if (ownerId !== undefined && ownerId !== p.owner_id && !atLeast(a.role, 'manager') && p.owner_id && p.owner_id !== a.userId) {
        throw forbidden('Só gerentes trocam o responsável de propostas de outra pessoa');
      }
      const r = await c.query(
        `UPDATE proposals SET owner_id = coalesce($2, owner_id),
                temperature = CASE WHEN $3::boolean THEN $4 ELSE temperature END,
                expected_close_date = CASE WHEN $5::boolean THEN $6::date ELSE expected_close_date END
          WHERE id = $1 RETURNING id, owner_id, temperature, expected_close_date`,
        [id, ownerId ?? null, b.temperature !== undefined, b.temperature ?? null, b.expectedCloseDate !== undefined, b.expectedCloseDate ?? null],
      );
      if (b.payment) {
        const pay = await resolvePayment(c, b.payment, p);
        await savePayment(c, id, pay);
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'proposal.updated', targetType: 'proposal', targetId: id, metadata: b, ip: req.ip });
      return { ...r.rows[0], payment: await loadPayment(c, id) };
    });
  });

  /**
   * Editar a proposta já criada: itens, frete, validade, condição, responsável, temperatura,
   * previsão e cobrança. Só em rascunho ou enviada (o banco também trava). Itens que já estavam
   * mantêm o preço da época; o total é recalculado aqui, nunca vem do navegador.
   */
  app.put('/proposals/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = proposalEdit.parse(req.body);
    const discounts = b.items.map((i) => Math.round(i.discountPercent * 100));
    return db.withAuth(a, async (c) => {
      const p = await loadVisibleProposal(c, a, id, true);
      if (p.status !== 'draft' && p.status !== 'sent') {
        throw conflict(p.status === 'accepted' ? 'Proposta aceita já virou pedido e não pode ser editada' : 'Proposta recusada não pode ser editada', 'not_editable');
      }
      const old = (await c.query('SELECT * FROM proposal_items WHERE proposal_id = $1 ORDER BY position', [id])).rows;
      const kept = new Map(old.map((i) => [i.product_id, i]));
      // Desconto: o limite do papel vale para o que mudou; desconto que já estava (dado por um gerente) pode ficar
      b.items.forEach((it, idx) => { if (kept.get(it.productId)?.discount_bp !== discounts[idx]) assertDiscountAllowed(a.role, discounts[idx]); });
      const { priced, cclass } = await priceItems(c, b.items, discounts, kept);
      const t = sumTotals(priced, b.freightCents);
      const ownerId = b.ownerId === undefined ? p.owner_id : await resolveProposalOwner(c, a, b.ownerId);
      if (ownerId !== p.owner_id && !atLeast(a.role, 'manager') && p.owner_id && p.owner_id !== a.userId) {
        throw forbidden('Só gerentes trocam o responsável de propostas de outra pessoa');
      }
      const pay = b.payment ? await resolvePayment(c, b.payment, p) : null;
      const mode = pay ? pay.pay_mode : p.pay_mode;
      const occ = pay ? pay.pay_occurrence : p.pay_occurrence;
      if (mode && !schedule(mode, occ, '2000-01-01', t.totalCents)) {
        throw unprocessable('Valor da proposta menor que o número de parcelas', 'too_many_installments');
      }
      await c.query('DELETE FROM proposal_items WHERE proposal_id = $1', [id]);
      await insertItems(c, a.tenantId, id, priced, cclass);
      await c.query(
        `UPDATE proposals SET subtotal_cents = $2, discount_cents = $3, tax_cents = $4, freight_cents = $5, total_cents = $6,
                valid_until = $7, notes = $8, owner_id = $9,
                temperature = CASE WHEN $10::boolean THEN $11 ELSE temperature END,
                expected_close_date = CASE WHEN $12::boolean THEN $13::date ELSE expected_close_date END
          WHERE id = $1`,
        [id, t.subtotalCents, t.discountCents, t.taxCents, t.freightCents, t.totalCents, b.validUntil ?? null, b.notes ?? null, ownerId,
          b.temperature !== undefined, b.temperature ?? null, b.expectedCloseDate !== undefined, b.expectedCloseDate ?? null],
      );
      if (pay) await savePayment(c, id, { ...pay, payment_terms: b.paymentTerms ?? pay.payment_terms });
      else if ('paymentTerms' in (req.body as object)) {
        await c.query('UPDATE proposals SET payment_terms = $2 WHERE id = $1', [id, b.paymentTerms ?? null]);
      }
      await c.query(`INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data) VALUES ($1,$2,$3,'proposal_updated',$4)`, [
        a.tenantId, p.lead_id, a.userId, JSON.stringify({ proposalId: id, number: p.number, fromCents: Number(p.total_cents), totalCents: t.totalCents }),
      ]);
      await audit(c, {
        tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'proposal.edited', targetType: 'proposal', targetId: id, ip: req.ip,
        metadata: { fromCents: Number(p.total_cents), totalCents: t.totalCents, items: b.items.length },
      });
      const items = (await c.query('SELECT * FROM proposal_items WHERE proposal_id = $1 ORDER BY position', [id])).rows;
      const row = (await c.query('SELECT * FROM proposals WHERE id = $1', [id])).rows[0];
      const { share_token: _t, ...rest } = row;
      return { ...rest, items, taxes: taxSummary(items), payment: await loadPayment(c, id) };
    });
  });

  app.post('/proposals/:id/send', { preHandler: guard(deps) }, (req) => transition(req, 'draft', 'sent'));
  /** Recusada: o motivo escolhido na janela de motivos de perda fica na proposta e vai para o lead. */
  app.post('/proposals/:id/reject', { preHandler: guard(deps) }, (req) => {
    const { lostReason } = z.object({ lostReason: optionalText(300) }).parse(req.body ?? {});
    return transition(req, 'sent', 'rejected', async (c, p) => {
      if (lostReason) await c.query('UPDATE proposals SET lost_reason = $2 WHERE id = $1', [p.id, lostReason]);
    }, lostReason);
  });
  app.post('/proposals/:id/accept', { preHandler: guard(deps) }, (req) =>
    transition(req, 'sent', 'accepted', (c, p, a) => acceptEffects(c, a, p)),
  );

  app.get('/proposals/:id/pdf', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { data, branding } = await db.withAuth(a, async (c) => {
      const proposal = await loadVisibleProposal(c, a, id);
      return { data: await loadProposalPdfData(c, proposal), branding: await loadBranding(c, a.tenantName) };
    });
    const pdf = await renderProposalPdf(data, branding);
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `inline; filename="proposta-${data.proposal.number}.pdf"`)
      .send(pdf);
  });

  /**
   * Link da proposta para o cliente (sem login). Reaproveita o link atual se ainda valer
   * por mais de 7 dias; senão gera outro (30 dias). Rascunho passa a "enviada".
   * Tudo num UPDATE só (atômico, sem corrida entre dois cliques).
   */
  async function shareLink(c: Client, a: TenantAuth, id: string, ip: string, via: 'whatsapp' | 'email', markSent = true) {
    await loadVisibleProposal(c, a, id);
    const r = await c.query(
      `UPDATE proposals SET
          share_token      = CASE WHEN share_token IS NOT NULL AND share_expires_at > now() + interval '7 days' THEN share_token ELSE $2 END,
          share_expires_at = CASE WHEN share_token IS NOT NULL AND share_expires_at > now() + interval '7 days' THEN share_expires_at ELSE now() + interval '30 days' END,
          status  = CASE WHEN status = 'draft' AND $3 THEN 'sent' ELSE status END,
          sent_at = CASE WHEN status = 'draft' AND $3 THEN now() ELSE sent_at END
        WHERE id = $1 AND status IN ('draft', 'sent', 'accepted')
        RETURNING id, number, status, sent_at, total_cents, lead_id, share_token, share_expires_at`,
      [id, randomBytes(32).toString('base64url'), markSent],
    );
    if (!r.rowCount) throw conflict('Proposta recusada não pode ser enviada', 'invalid_status');
    if (markSent) await placeProposal(c, a, id);
    await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'proposal.shared', targetType: 'proposal', targetId: id, metadata: { via }, ip });
    const p = r.rows[0];
    return { ...p, url: `${deps.config.APP_PUBLIC_URL}/api/public/propostas/${p.share_token}` };
  }

  const messageFor = (p: { number: number; total_cents: string | number }, lead: { name: string }, tenantName: string, url: string) =>
    `Olá, ${String(lead.name).split(/\s+/)[0]}! Segue a proposta comercial nº ${p.number} da ${tenantName}, no valor de ${brl(p.total_cents)}.\n\nVeja aqui: ${url}`;

  /** WhatsApp: devolve o link do wa.me com a mensagem pronta (abre no WhatsApp do vendedor). */
  app.post('/proposals/:id/share/whatsapp', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const p = await shareLink(c, a, id, req.ip, 'whatsapp');
      const lead = (await c.query('SELECT name, phone FROM leads WHERE id = $1', [p.lead_id])).rows[0];
      const phone = normalizeBrPhone(lead.phone);
      const text = messageFor(p, lead, a.tenantName, p.url);
      const whatsappUrl = `https://wa.me/${phone ?? ''}?text=${encodeURIComponent(text)}`;
      return { status: p.status, url: p.url, expiresAt: p.share_expires_at, whatsappUrl, phoneFound: !!phone };
    });
  });

  /**
   * WhatsApp integrado (Atendimento): gera o link, garante a conversa com o lead e devolve o
   * texto pronto para o vendedor enviar pelo chat do sistema. Sem WhatsApp conectado, 422
   * (a tela usa o WhatsApp do vendedor, rota acima).
   */
  app.post('/proposals/:id/share/whatsapp-chat', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      if (!(await c.query(`SELECT 1 FROM wa_numbers WHERE secret_enc IS NOT NULL`)).rowCount) {
        throw unprocessable('Conecte o WhatsApp da empresa em Marketing › Canais', 'channel_not_configured');
      }
      await loadVisibleProposal(c, a, id);
      const lead = (await c.query('SELECT l.id, l.name, l.phone, l.owner_id FROM leads l JOIN proposals p ON p.lead_id = l.id WHERE p.id = $1', [id])).rows[0];
      const phone = normalizeBrPhone(lead?.phone);
      if (!lead || !phone) throw unprocessable('O lead não tem um celular válido para o WhatsApp', 'missing_phone');
      const p = await shareLink(c, a, id, req.ip, 'whatsapp');
      const assignee = a.role === 'seller' ? a.userId : (lead.owner_id ?? a.userId);
      const conv = await ensureOutboundConversation(c, a, { phone, name: String(lead.name), leadId: lead.id, assignee });
      if (!conv) throw conflict('A conversa de WhatsApp deste cliente está com outro vendedor', 'conversation_taken');
      await takeIfUnassigned(c, a, conv);
      return { status: p.status, url: p.url, conversationId: conv.id, windowOpen: !!conv.window_open, text: messageFor(p, lead, a.tenantName, p.url) };
    });
  });

  /**
   * E-mail: envia pela conta de e-mail da empresa (Resend, Marketing → Canais) com o PDF anexo.
   * Sem e-mail conectado, devolve 422 e a tela oferece abrir no e-mail do próprio vendedor.
   * Idempotency-Key obrigatória: clique duplo não manda dois e-mails (o Resend deduplica).
   */
  app.post('/proposals/:id/share/email', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = z.object({ to: z.string().trim().toLowerCase().email().max(200).optional(), message: optionalText(2000) }).parse(req.body ?? {});
    const idem = req.headers['idempotency-key'];
    if (typeof idem !== 'string' || idem.length < 8 || idem.length > 200) throw badRequest('Header Idempotency-Key obrigatório (8 a 200 caracteres)', 'idempotency_key_required');

    // 1) Confere tudo e gera o link (transação curta; nada de chamada externa aqui dentro)
    const prep = await db.withAuth(a, async (c) => {
      const visible = await loadVisibleProposal(c, a, id);
      const leadEmail = (await c.query('SELECT email FROM leads WHERE id = $1', [visible.lead_id])).rows[0]?.email as string | null;
      const to = b.to ?? leadEmail?.toLowerCase();
      const connected = (await c.query(`SELECT 1 FROM tenant_channels WHERE channel = 'email'`)).rowCount;
      if (!connected) throw unprocessable('Conecte o e-mail da empresa em Marketing → Canais para enviar pelo sistema', 'channel_not_configured');
      if (!to) throw unprocessable('O lead não tem e-mail; informe o destinatário', 'missing_email');
      // Só vira "enviada" depois que o provedor aceitar o e-mail (passo 3)
      const p = await shareLink(c, a, id, req.ip, 'email', false);
      const lead = (await c.query('SELECT name, company, cnpj FROM leads WHERE id = $1', [p.lead_id])).rows[0];
      const full = (await c.query('SELECT * FROM proposals WHERE id = $1', [id])).rows[0];
      const pdfData = await loadProposalPdfData(c, full);
      const branding = await loadBranding(c, a.tenantName);
      return { p, lead, full, pdfData, branding, to: to as string };
    });
    const key = requireChannelKey(deps);
    const { ch, sender } = await db.withAuth(a, async (c) => {
      const ch = await loadChannelCreds(c, a.tenantId, 'email', key);
      if (!ch || ch.channel !== 'email') return { ch, sender: null };
      // Remetente: o e-mail do próprio vendedor (mesmo domínio da empresa) ou o da empresa
      const me = (await c.query('SELECT name, email FROM users WHERE id = $1', [a.userId])).rows[0] ?? null;
      return { ch, sender: senderFor(ch.creds, me, (await loadAttendanceSettings(c, a.tenantId)).emailPerSeller) };
    });
    if (!ch || ch.channel !== 'email' || !sender) throw unprocessable('Conecte o e-mail da empresa em Marketing → Canais', 'channel_not_configured');

    // 2) Envia (fora da transação)
    const pdf = await renderProposalPdf(prep.pdfData, prep.branding);
    const text = (b.message ? `${b.message}\n\n` : '') + messageFor(prep.p, prep.lead, a.tenantName, prep.p.url);
    const html = text
      .split(/\n{2,}/)
      .map((para) => `<p>${escapeHtml(para).replace(/\n/g, '<br>').replace(escapeHtml(prep.p.url), `<a href="${escapeHtml(prep.p.url)}">${escapeHtml(prep.p.url)}</a>`)}</p>`)
      .join('');
    try {
      const r = await deps.messaging.sendEmail(
        { ...ch.creds, ...sender },
        {
          to: prep.to, subject: `Proposta comercial nº ${prep.p.number} — ${a.tenantName}`, html, text, headers: {},
          attachments: [{ filename: `proposta-${prep.p.number}.pdf`, contentBase64: pdf.toString('base64') }],
        },
        `proposal-${id}-${idem}`,
      );
      // 3) Aceito pelo provedor: rascunho passa a "enviada" (atômico)
      const st = await db.withAuth(a, async (c) => {
        const status = (await c.query(
          `UPDATE proposals SET status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END,
                  sent_at = CASE WHEN status = 'draft' THEN now() ELSE sent_at END
            WHERE id = $1 RETURNING status`, [id],
        )).rows[0]?.status;
        if (status === 'sent') await placeProposal(c, a, id); // card no funil
        return status;
      });
      return { ok: true, to: prep.to, status: st, url: prep.p.url, id: r.id };
    } catch (e) {
      if (e instanceof ProviderError) throw unprocessable(`O provedor de e-mail recusou: ${e.message}`, 'provider_error');
      throw e;
    }
  });

  /** Para o "abrir no meu e-mail" (sem conta conectada): só gera o link e o texto. */
  app.post('/proposals/:id/share/link', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const p = await shareLink(c, a, id, req.ip, 'email');
      const lead = (await c.query('SELECT name, email FROM leads WHERE id = $1', [p.lead_id])).rows[0];
      return {
        status: p.status, url: p.url, expiresAt: p.share_expires_at, to: lead.email ?? '',
        subject: `Proposta comercial nº ${p.number} — ${a.tenantName}`, text: messageFor(p, lead, a.tenantName, p.url),
      };
    });
  });
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

/** PDF da proposta pelo link enviado ao cliente (sem login). */
export async function publicProposalRoutes(app: FastifyInstance, deps: Deps) {
  app.get('/propostas/:token', async (req, reply) => {
    await throttle(deps.db.app, [{ key: `proposal-link:ip:${req.ip}`, max: 60, windowSeconds: 60 }]);
    const { token } = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).safeParse(req.params).data ?? {};
    if (!token) throw notFound('Link inválido ou vencido');
    const loaded = await deps.db.withAnon(async (c) => {
      const d = (await c.query('SELECT proposal_by_share_token($1) AS d', [token])).rows[0]?.d;
      if (!d) return null;
      const brand = (await c.query('SELECT * FROM proposal_branding_by_share_token($1)', [token])).rows[0];
      const imgs = (await c.query('SELECT product_id, content FROM proposal_images_by_share_token($1)', [token])).rows;
      return { d, brand, imgs };
    });
    if (!loaded) throw notFound('Link inválido ou vencido');
    const data = loaded.d;
    const images = new Map<string, Buffer>(loaded.imgs.map((r: any) => [r.product_id, r.content]));
    const pdf = await renderProposalPdf(
      { proposal: data.proposal, lead: data.lead, seller: data.seller, items: data.items, images },
      brandingFromRow(loaded.brand, data.tenantName),
    );
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `inline; filename="proposta-${data.proposal.number}.pdf"`)
      .header('Cache-Control', 'private, no-store')
      .header('X-Robots-Tag', 'noindex')
      .header('Referrer-Policy', 'no-referrer')
      .send(pdf);
  });
}
