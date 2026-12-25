/**
 * Cobrança da proposta/pedido (migration 059): conta, forma de pagamento, centro, categoria,
 * data de lançamento, à vista ou a prazo e a ocorrência. As parcelas saem de lib/payment-plan.
 */
import { z } from 'zod';
import type { Client } from '../db/db.js';
import { unprocessable } from '../lib/errors.js';
import { describePlan, parseOccurrence, schedule, type PayMode } from '../lib/payment-plan.js';

const optId = z.string().uuid().nullable().optional();
export const paymentInput = z.object({
  mode: z.enum(['cash', 'term']),
  occurrence: z.string().trim().max(60).nullable().optional(),
  baseDate: z.string().date().nullable().optional(),
  accountId: optId,
  methodId: optId,
  centerId: optId,
  categoryId: optId,
});
export type PaymentInput = z.infer<typeof paymentInput>;

const KINDS = { accountId: 'account', methodId: 'method', centerId: 'center', categoryId: 'category_in' } as const;
const COLS = { accountId: 'pay_account_id', methodId: 'pay_method_id', centerId: 'pay_center_id', categoryId: 'pay_category_id' } as const;

export interface PaymentCols {
  pay_mode: PayMode; pay_occurrence: string | null; pay_base_date: string | null;
  pay_account_id: string | null; pay_method_id: string | null; pay_center_id: string | null; pay_category_id: string | null;
  payment_terms: string | null;
}

/**
 * Confere a cobrança e devolve as colunas da proposta. Opção desativada só vale se já era a
 * da proposta (`current`), igual aos títulos.
 */
export async function resolvePayment(c: Client, p: PaymentInput, current: Record<string, unknown> | null = null): Promise<PaymentCols> {
  const occurrence = p.mode === 'term' ? (p.occurrence?.trim() || null) : null;
  if (p.mode === 'term' && !parseOccurrence(occurrence)) {
    throw unprocessable('Ocorrência inválida. Use "2x" (parcelas mensais) ou os prazos em dias, em ordem, ex.: 30/40/51.', 'invalid_occurrence');
  }
  for (const k of Object.keys(KINDS) as (keyof typeof KINDS)[]) {
    const id = p[k];
    if (!id) continue;
    const o = (await c.query('SELECT kind, active FROM fin_options WHERE id = $1', [id])).rows[0];
    if (!o || o.kind !== KINDS[k]) throw unprocessable('Opção inválida para este campo', 'invalid_option');
    if (!o.active && current?.[COLS[k]] !== id) throw unprocessable('Esta opção foi desativada', 'inactive_option');
  }
  return {
    pay_mode: p.mode, pay_occurrence: occurrence, pay_base_date: p.baseDate ?? null,
    pay_account_id: p.accountId ?? null, pay_method_id: p.methodId ?? null, pay_center_id: p.centerId ?? null, pay_category_id: p.categoryId ?? null,
    payment_terms: describePlan(p.mode, occurrence),
  };
}

/** Data de lançamento efetiva: a escolhida ou o dia em que a proposta foi criada (Brasília). */
export const BASE_DATE_SQL = (p: string) => `coalesce(${p}.pay_base_date, (${p}.created_at AT TIME ZONE 'America/Sao_Paulo')::date)::text`;

/** A cobrança da proposta, com os nomes das opções e as parcelas calculadas. */
export async function loadPayment(c: Client, proposalId: string) {
  const r = (await c.query(
    `SELECT p.pay_mode, p.pay_occurrence, ${BASE_DATE_SQL('p')} AS base_date, p.pay_base_date::text AS pay_base_date, p.total_cents, p.payment_terms,
            p.pay_account_id, ac.name AS account_name, p.pay_method_id, me.name AS method_name,
            p.pay_center_id, ce.name AS center_name, p.pay_category_id, ca.name AS category_name
       FROM proposals p
       LEFT JOIN fin_options ac ON ac.id = p.pay_account_id LEFT JOIN fin_options me ON me.id = p.pay_method_id
       LEFT JOIN fin_options ce ON ce.id = p.pay_center_id LEFT JOIN fin_options ca ON ca.id = p.pay_category_id
      WHERE p.id = $1`, [proposalId],
  )).rows[0];
  if (!r) return null;
  const installments = r.pay_mode ? schedule(r.pay_mode, r.pay_occurrence, r.base_date, Number(r.total_cents)) : null;
  return {
    mode: r.pay_mode as PayMode | null, occurrence: r.pay_occurrence as string | null, base_date: r.base_date as string,
    base_date_set: r.pay_base_date !== null, terms: r.payment_terms as string | null,
    account: r.pay_account_id ? { id: r.pay_account_id, name: r.account_name } : null,
    method: r.pay_method_id ? { id: r.pay_method_id, name: r.method_name } : null,
    center: r.pay_center_id ? { id: r.pay_center_id, name: r.center_name } : null,
    category: r.pay_category_id ? { id: r.pay_category_id, name: r.category_name } : null,
    installments: installments ?? [],
  };
}

/** Grava a cobrança na proposta (o banco recusa se o pedido já tem nota registrada). */
export async function savePayment(c: Client, proposalId: string, cols: PaymentCols) {
  try {
    await c.query('SAVEPOINT save_payment');
    await c.query(
      `UPDATE proposals SET pay_mode = $2, pay_occurrence = $3, pay_base_date = $4, pay_account_id = $5, pay_method_id = $6,
              pay_center_id = $7, pay_category_id = $8, payment_terms = coalesce($9, payment_terms) WHERE id = $1`,
      [proposalId, cols.pay_mode, cols.pay_occurrence, cols.pay_base_date, cols.pay_account_id, cols.pay_method_id, cols.pay_center_id, cols.pay_category_id, cols.payment_terms],
    );
  } catch (e) {
    if ((e as { code?: string }).code === '55000') {
      await c.query('ROLLBACK TO SAVEPOINT save_payment');
      throw unprocessable('O pedido já tem nota registrada: a cobrança não muda mais.', 'invoice_issued');
    }
    throw e;
  }
}
