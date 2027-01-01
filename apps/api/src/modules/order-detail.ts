/**
 * Tela do pedido (Lever Gestão › Vendas › Pedidos, migration 059): Cliente, Itens e Conclusão.
 *
 * Junta o que já se sabe (proposta, cliente, cobrança) e aponta o que falta para a nota fiscal.
 * Com tudo preenchido, a nota emitida é registrada (número, série e chave de acesso) e as
 * parcelas da cobrança entram em Financeiro › Receitas. A emissão pelo emissor (Focus NFe) fica
 * em order-nfe.ts e usa os mesmos dados; o registro manual serve para nota emitida em outro sistema.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { schedule } from '../lib/payment-plan.js';
import { taxSummary } from '../lib/pricing.js';
import { guard, idParam, params } from './common.js';
import { creditStatus, creditUsedSql } from './credit.js';
import { loadPayment, paymentInput, resolvePayment, savePayment } from './order-payment.js';
import { SITUATION_SQL } from './receivables.js';
import { stockOutForOrder } from './stock.js';
import { UFS } from '../lib/uf.js';

export type PendingTab = 'cliente' | 'itens' | 'conclusao';
export interface Pending { key: string; label: string; tab: PendingTab }

const clearable = <T extends z.ZodTypeAny>(s: T) => s.nullable().optional();
const patchBody = z.object({
  cfop: clearable(z.string().trim().regex(/^[1-7][0-9]{3}$/, 'CFOP tem 4 dígitos, ex.: 5102')),
  nfModel: z.enum(['nfe', 'nfce']).optional(),
  nfPurpose: z.number().int().min(1).max(4).optional(),
  nfPresence: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(9)]).optional(),
  tracking: clearable(z.string().trim().max(80)),
  extraInfo: clearable(z.string().trim().max(5000)),
  internalNotes: clearable(z.string().trim().max(5000)),
  payment: paymentInput.optional(),
}).strict();

const invoiceBody = z.object({
  number: z.number().int().min(1).max(999_999_999),
  series: z.number().int().min(0).max(999),
  key: z.string().transform((v) => v.replace(/\D/g, '')).refine((v) => /^[0-9]{44}$/.test(v), 'A chave de acesso tem 44 dígitos'),
  issuedOn: z.string().date(),
}).strict();

/** Dígito verificador da chave de acesso (módulo 11, pesos 2 a 9 da direita para a esquerda). */
export function nfKeyDigitOk(key: string): boolean {
  let sum = 0;
  let w = 2;
  for (let i = 42; i >= 0; i--) {
    sum += Number(key[i]) * w;
    w = w === 9 ? 2 : w + 1;
  }
  const r = sum % 11;
  const dv = r < 2 ? 0 : 11 - r;
  return dv === Number(key[43]);
}

const empty = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && !v.trim());

export async function loadOrder(c: Client, id: string, forUpdate = false) {
  const o = (await c.query(
    `SELECT o.*, o.nf_issued_on::text AS nf_issued_on, p.number, p.status AS proposal_status, p.subtotal_cents, p.discount_cents, p.tax_cents,
            p.freight_cents, p.total_cents, p.owner_id, u.name AS owner_name, p.lead_id, p.decided_at,
            l.name AS lead_name, l.company AS lead_company, l.email AS lead_email, l.phone AS lead_phone, l.cnpj AS lead_cnpj,
            l.customer_id, st.name AS stage_name
       FROM orders o JOIN proposals p ON p.id = o.proposal_id JOIN leads l ON l.id = p.lead_id
       LEFT JOIN users u ON u.id = p.owner_id LEFT JOIN order_stages st ON st.id = o.stage_id
      WHERE o.id = $1${forUpdate ? ' FOR UPDATE OF o' : ''}`, [id],
  )).rows[0];
  if (!o) throw notFound('Pedido não encontrado');
  return o;
}

async function loadCustomer(c: Client, id: string | null) {
  if (!id) return null;
  const cu = (await c.query(
    `SELECT cu.id, cu.name, cu.cnpj, cu.email, cu.phone, cu.mobile, cu.state_registration, cu.credit_limit_cents,
            ${creditUsedSql('cu')} AS credit_used_cents,
            cu.address_zip AS zip, cu.address_street AS street, cu.address_number AS addr_number, cu.address_complement AS complement,
            cu.address_district AS district, cu.address_city AS city, cu.address_state AS state,
            (SELECT name FROM customer_contacts cc WHERE cc.customer_id = cu.id ORDER BY is_primary DESC, created_at LIMIT 1) AS contact_name
       FROM customers cu WHERE cu.id = $1`, [id],
  )).rows[0];
  if (!cu) return null;
  const limit = cu.credit_limit_cents === null ? null : Number(cu.credit_limit_cents);
  const used = Number(cu.credit_used_cents);
  return {
    id: cu.id, name: cu.name, cnpj: cu.cnpj, email: cu.email, phone: cu.phone, mobile: cu.mobile, state_registration: cu.state_registration,
    contact_name: cu.contact_name,
    address: { zip: cu.zip, street: cu.street, number: cu.addr_number, complement: cu.complement, district: cu.district, city: cu.city, state: cu.state },
    credit: { status: creditStatus(limit), limit_cents: limit, used_cents: used, available_cents: limit === null ? null : limit - used },
  };
}

type Customer = Awaited<ReturnType<typeof loadCustomer>>;
type Payment = Awaited<ReturnType<typeof loadPayment>>;

/** O que falta para a nota fiscal, com a aba onde se preenche. */
export function pendingFor(o: Record<string, any>, cu: Customer, items: Record<string, any>[], pay: Payment): Pending[] {
  const out: Pending[] = [];
  const add = (key: string, label: string, tab: PendingTab) => out.push({ key, label, tab });
  if (!cu) add('customer', 'Cadastro do cliente', 'cliente');
  else {
    const doc = (cu.cnpj ?? '').replace(/[^0-9A-Z]/g, '');
    if (!doc) add('cnpj', 'CNPJ ou CPF do cliente', 'cliente');
    else if (doc.length === 14 && !cu.state_registration) add('ie', 'Inscrição estadual do cliente (ou ISENTO)', 'cliente');
    const ad = cu.address;
    const missing = [['zip', 'CEP'], ['street', 'rua'], ['number', 'número'], ['district', 'bairro'], ['city', 'cidade'], ['state', 'UF']]
      .filter(([k]) => empty(ad[k as keyof typeof ad])).map(([, l]) => l);
    if (missing.length) add('address', `Endereço de faturamento (${missing.join(', ')})`, 'cliente');
    if (cu.credit.limit_cents === null) add('credit', 'Crédito do cliente (Cadastros › Clientes; pode ser zero)', 'cliente');
  }
  if (!o.cfop) add('cfop', 'CFOP principal', 'itens');
  for (const it of items) if (!it.ncm) add(`ncm:${it.product_id}`, `NCM do produto “${it.description}” (Produtos)`, 'itens');
  if (!pay?.mode) add('pay_mode', 'Pagamento: à vista ou a prazo', 'conclusao');
  else if (!pay.installments.length) add('occurrence', 'Ocorrência das parcelas', 'conclusao');
  if (!pay?.method) add('method', 'Forma de pagamento', 'conclusao');
  return out;
}

/** O emissor está conectado? (sem o token) */
async function fiscalInfo(c: Client) {
  const r = (await c.query('SELECT environment FROM tenant_fiscal')).rows[0];
  return { configured: !!r, environment: (r?.environment ?? null) as 'homologacao' | 'producao' | null };
}

export async function detail(c: Client, a: TenantAuth, id: string) {
  const o = await loadOrder(c, id);
  const items = (await c.query(
    `SELECT i.id, i.product_id, pr.sku, i.description, pr.ncm, pr.unit, pr.origin, pr.cest, i.quantity, i.unit_price_cents, i.discount_bp, i.tax_rate_bp, i.total_cents,
            i.ipi_bp, i.icms_bp, i.pis_cofins_bp, i.cbs_bp, i.ibs_bp, i.is_bp, i.reform_charged
       FROM proposal_items i LEFT JOIN products pr ON pr.id = i.product_id WHERE i.proposal_id = $1 ORDER BY i.position`, [o.proposal_id],
  )).rows;
  const customer = await loadCustomer(c, o.customer_id);
  const payment = await loadPayment(c, o.proposal_id);
  const receivables = (await c.query(
    `SELECT r.id, r.number, r.installments, r.due_date::text AS due_date, r.amount_cents, r.paid_cents, r.status, ${SITUATION_SQL('r')} AS situation
       FROM receivables r WHERE r.order_id = $1 ORDER BY r.status = 'canceled', r.number`, [id],
  )).rows.map((r) => ({ ...r, amount_cents: Number(r.amount_cents), paid_cents: Number(r.paid_cents) }));
  const canEdit = atLeast(a.role, 'manager');
  return {
    canEdit,
    canEditCustomer: canEdit,
    order: {
      id: o.id, number: o.number, proposal_id: o.proposal_id, stage_id: o.stage_id, stage_name: o.stage_name, created_at: o.created_at, decided_at: o.decided_at,
      nf_model: o.nf_model, nf_purpose: o.nf_purpose, nf_presence: o.nf_presence, cfop: o.cfop, tracking: o.tracking,
      extra_info: o.extra_info, internal_notes: o.internal_notes, nf_status: o.nf_status, nf_number: o.nf_number,
      nf_series: o.nf_series, nf_key: o.nf_key, nf_issued_on: o.nf_issued_on, delivery_state: o.delivery_state,
    },
    emission: o.nf_emission ? {
      status: o.nf_emission as 'processing' | 'error' | 'authorized', env: o.nf_env, message: o.nf_message, attempts: o.nf_attempts,
      sent_at: o.nf_sent_at, has_danfe: !!o.nf_danfe_path, has_xml: !!o.nf_xml_path,
    } : null,
    fiscal: await fiscalInfo(c),
    proposal: {
      id: o.proposal_id, number: o.number, subtotal_cents: Number(o.subtotal_cents), discount_cents: Number(o.discount_cents),
      tax_cents: Number(o.tax_cents), freight_cents: Number(o.freight_cents), total_cents: Number(o.total_cents),
      owner_id: o.owner_id, owner_name: o.owner_name, items, taxes: taxSummary(items),
    },
    lead: { id: o.lead_id, name: o.lead_name, company: o.lead_company, email: o.lead_email, phone: o.lead_phone, cnpj: o.lead_cnpj },
    customer,
    payment,
    receivables,
    pending: pendingFor(o, customer, items, payment),
  };
}

function lockedError(e: unknown): never {
  if ((e as { code?: string }).code === '55000') throw unprocessable('O pedido já tem nota registrada: os dados da nota não mudam mais.', 'invoice_issued');
  throw e;
}

export async function orderDetailRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/orders/:id', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, (c) => detail(c, a, id));
  });

  /** Dados da nota e cobrança do pedido (gerente para cima). */
  app.patch('/orders/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = patchBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const o = await loadOrder(c, id, true);
      const touchesNote = ['cfop', 'nfModel', 'nfPurpose', 'nfPresence', 'extraInfo', 'payment'].some((k) => (b as Record<string, unknown>)[k] !== undefined);
      if (o.nf_emission === 'processing' && touchesNote) {
        throw conflict('A nota deste pedido está em processamento no emissor: os dados da nota não mudam agora. Clique em Atualizar.', 'emission_processing');
      }
      const set = (col: string, v: unknown, sets: string[], vals: unknown[]) => { vals.push(v); sets.push(`${col} = $${vals.length + 1}`); };
      const sets: string[] = [];
      const vals: unknown[] = [];
      if (b.cfop !== undefined) set('cfop', b.cfop || null, sets, vals);
      if (b.nfModel !== undefined) set('nf_model', b.nfModel, sets, vals);
      if (b.nfPurpose !== undefined) set('nf_purpose', b.nfPurpose, sets, vals);
      if (b.nfPresence !== undefined) set('nf_presence', b.nfPresence, sets, vals);
      if (b.tracking !== undefined) set('tracking', b.tracking || null, sets, vals);
      if (b.extraInfo !== undefined) set('extra_info', b.extraInfo || null, sets, vals);
      if (b.internalNotes !== undefined) set('internal_notes', b.internalNotes || null, sets, vals);
      if (sets.length) {
        await c.query('SAVEPOINT order_patch');
        await c.query(`UPDATE orders SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, [id, ...vals])
          .catch(async (e) => { await c.query('ROLLBACK TO SAVEPOINT order_patch'); lockedError(e); });
      }
      if (b.payment) {
        const cur = (await c.query('SELECT * FROM proposals WHERE id = $1', [o.proposal_id])).rows[0];
        const pay = await resolvePayment(c, b.payment, cur);
        if (!schedule(pay.pay_mode, pay.pay_occurrence, '2000-01-01', Number(o.total_cents))) {
          throw unprocessable('Valor do pedido menor que o número de parcelas', 'too_many_installments');
        }
        await savePayment(c, o.proposal_id, pay);
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'order.updated', targetId: id, metadata: { fields: Object.keys(b) } });
      return detail(c, a, id);
    });
  });

  /**
   * UF de entrega do pedido (072): campo próprio para o BI, no lugar de "entrega MG" na
   * observação. Como mover a fase, qualquer papel pode mudar; vendedor só nos pedidos dele
   * (o banco garante). Continua editável depois da nota. null limpa.
   */
  app.put('/orders/:id/delivery-state', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { deliveryState } = z.object({
      deliveryState: z.string().trim().toUpperCase().pipe(z.enum(UFS, { error: 'UF inválida' })).nullable(),
    }).strict().parse(req.body);
    return db.withAuth(a, async (c) => {
      const r = await c.query(
        `UPDATE orders SET delivery_state = $2, updated_at = now() WHERE id = $1
          RETURNING id, delivery_state`, [id, deliveryState],
      );
      if (!r.rowCount) throw notFound('Pedido não encontrado');
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'order.delivery_state', targetId: id, metadata: { deliveryState } });
      return r.rows[0];
    });
  });

  /**
   * Registra a nota emitida e lança as parcelas da cobrança em Receitas.
   * Só com tudo o que a nota pede preenchido; a chave tem de bater com modelo, série e número.
   */
  app.post('/orders/:id/invoice', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = invoiceBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const o = await loadOrder(c, id, true);
      if (o.nf_status === 'issued') throw conflict('Este pedido já tem nota registrada', 'already_issued');
      const d = await detail(c, a, id);
      if (d.pending.length) {
        throw unprocessable(`Falta preencher para a nota: ${d.pending.map((p) => p.label).join('; ')}.`, 'pending_data');
      }
      if (!nfKeyDigitOk(b.key)) throw unprocessable('Chave de acesso inválida (dígito verificador não confere)', 'invalid_key');
      const model = b.key.slice(20, 22);
      if (model !== (o.nf_model === 'nfce' ? '65' : '55')) throw unprocessable(`A chave é de outro modelo (${model}); este pedido é ${o.nf_model === 'nfce' ? 'NFC-e (65)' : 'NF-e (55)'}`, 'invalid_key');
      if (Number(b.key.slice(22, 25)) !== b.series || Number(b.key.slice(25, 34)) !== b.number) {
        throw unprocessable('Série ou número não conferem com a chave de acesso', 'invalid_key');
      }
      if (o.nf_emission === 'processing') throw conflict('A nota deste pedido está em processamento no emissor', 'emission_processing');
      const created = await registerIssued(c, a, o, d, b);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'order.invoice_registered', targetId: id,
        metadata: { number: b.number, series: b.series, receivables: created } });
      return { ...(await detail(c, a, id)), receivablesCreated: created };
    });
  });
}

type Detail = Awaited<ReturnType<typeof detail>>;
export interface IssuedNote { number: number; series: number; key: string; issuedOn: string }

/**
 * Marca a nota como emitida e lança as parcelas da cobrança em Receitas (se o pedido ainda não
 * tem parcelas ativas). Usado no registro manual e na nota autorizada pelo emissor.
 */
export async function registerIssued(c: Client, a: TenantAuth, o: Record<string, any>, d: Detail, b: IssuedNote): Promise<number> {
  const id = o.id as string;
  try {
    await c.query('SAVEPOINT order_invoice');
    await c.query(
      `UPDATE orders SET nf_status = 'issued', nf_number = $2, nf_series = $3, nf_key = $4, nf_issued_on = $5,
              nf_issued_at = now(), nf_issued_by = $6, updated_at = now() WHERE id = $1`,
      [id, b.number, b.series, b.key, b.issuedOn, a.userId],
    );
  } catch (e) {
    if ((e as { code?: string }).code === '23505') {
      await c.query('ROLLBACK TO SAVEPOINT order_invoice');
      throw conflict('Esta chave de acesso já foi registrada em outro pedido', 'duplicate_key');
    }
    throw e;
  }
  // Parcelas: se o pedido já tinha parcelas (geradas antes desta tela), ficam as que existem
  const active = (await c.query("SELECT count(*)::int AS n FROM receivables WHERE order_id = $1 AND status <> 'canceled'", [id])).rows[0].n;
  let created = 0;
  if (!active) {
    const paidBefore = Number((await c.query('SELECT coalesce(sum(paid_cents), 0) AS v FROM receivables WHERE order_id = $1', [id])).rows[0].v);
    const pay = d.payment!;
    const total = Number(o.total_cents) - paidBefore;
    const plan = total > 0 ? schedule(pay.mode!, pay.occurrence, pay.base_date, total) : [];
    if (plan === null) throw unprocessable('Valor do pedido menor que o número de parcelas', 'too_many_installments');
    const doc = `${o.nf_model === 'nfce' ? 'NFC-e' : 'NF-e'} ${b.number}`;
    for (const p of plan) {
      await c.query(
        `INSERT INTO receivables (tenant_id, order_id, customer_id, number, installments, due_date, amount_cents, created_by,
                                  issue_date, account_id, method_id, center_id, category_id, seller_id, document)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [a.tenantId, id, d.customer!.id, p.number, p.installments, p.due_date, p.amount_cents, a.userId,
          b.issuedOn, pay.account?.id ?? null, pay.method?.id ?? null, pay.center?.id ?? null, pay.category?.id ?? null, o.owner_id, doc],
      );
      created++;
    }
  }
  // Estoque: a venda sai do local padrão
  await stockOutForOrder(c, a, id, o.proposal_id);
  return created;
}

