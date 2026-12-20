/**
 * Regras de preço das propostas. Rodam SOMENTE no servidor: o cliente manda
 * produto, quantidade e desconto desejado; preço e tributo vêm do banco.
 */
import type { Role } from '../auth/roles.js';
import { forbidden, unprocessable } from './errors.js';

/** Desconto máximo por item (em basis points: 1000 = 10%) por papel. */
export const MAX_DISCOUNT_BP: Record<Role, number> = {
  seller: 1000,
  manager: 2000,
  admin: 3000,
  owner: 3000,
};

export const MAX_FREIGHT_CENTS = 10_000_000_00; // R$ 10 milhões
export const MAX_QUANTITY = 1_000_000;

/**
 * Alíquotas do produto (basis points: 100 = 1%).
 *  - taxRateBp: "outros impostos" (a alíquota única antiga) — por fora;
 *  - IPI e Imposto Seletivo — por fora;
 *  - CBS e IBS (reforma, LC 214/2025) — por fora quando já cobrados; em 2026 (teste) só informativos;
 *  - ICMS e PIS/COFINS — por dentro: já estão no preço, só aparecem destacados.
 * Base de todos: valor do item com desconto (estimativa; não substitui a nota fiscal).
 */
export interface TaxRates {
  taxRateBp: number;
  ipiBp?: number;
  icmsBp?: number;
  pisCofinsBp?: number;
  cbsBp?: number;
  ibsBp?: number;
  isBp?: number;
}

export interface PricedProduct extends TaxRates {
  id: string;
  name: string;
  priceCents: number;
}

/** Valor de cada imposto do item, em centavos. */
export interface TaxBreakdown {
  other: number;
  ipi: number;
  is: number;
  cbs: number;
  ibs: number;
  icms: number;
  pisCofins: number;
}

export const TAX_KEYS = ['other', 'ipi', 'is', 'cbs', 'ibs', 'icms', 'pisCofins'] as const;

/** Quais impostos somam no total (por fora). CBS/IBS/IS só a partir de 2027. */
export function addedTaxes(reformCharged: boolean): (keyof TaxBreakdown)[] {
  return reformCharged ? ['other', 'ipi', 'is', 'cbs', 'ibs'] : ['other', 'ipi'];
}

/** Ano em que a CBS/IBS deixa a fase de teste (2026: destacados, mas compensados). */
export const REFORM_CHARGED_FROM_YEAR = 2027;
export function reformChargedAt(d: Date = new Date()): boolean {
  const year = Number(new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'America/Sao_Paulo' }).format(d));
  return year >= REFORM_CHARGED_FROM_YEAR;
}

export interface ItemInput {
  productId: string;
  quantity: number;
  discountBp: number;
}

export interface PricedItem {
  productId: string;
  description: string;
  quantity: number;
  unitPriceCents: number;
  discountBp: number;
  taxRateBp: number;
  ipiBp: number;
  icmsBp: number;
  pisCofinsBp: number;
  cbsBp: number;
  ibsBp: number;
  isBp: number;
  reformCharged: boolean;
  taxes: TaxBreakdown;
  grossCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
}

export interface Totals {
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  freightCents: number;
  totalCents: number;
}

/** Arredondamento half-up em BigInt: (a * b) / d */
function mulDiv(a: bigint, b: bigint, d: bigint): bigint {
  return (a * b * 2n + d) / (2n * d);
}

export function priceItem(product: PricedProduct, input: ItemInput, opts: { reformCharged?: boolean } = {}): PricedItem {
  if (!(input.quantity > 0) || input.quantity > MAX_QUANTITY) throw unprocessable('Quantidade inválida', 'invalid_quantity');
  const qtyMilli = BigInt(Math.round(input.quantity * 1000));
  if (qtyMilli <= 0n) throw unprocessable('Quantidade inválida', 'invalid_quantity');
  const unit = BigInt(product.priceCents);
  const gross = mulDiv(unit, qtyMilli, 1000n);
  const discount = mulDiv(gross, BigInt(input.discountBp), 10000n);
  const net = gross - discount;
  const rates = {
    ipiBp: product.ipiBp ?? 0, icmsBp: product.icmsBp ?? 0, pisCofinsBp: product.pisCofinsBp ?? 0,
    cbsBp: product.cbsBp ?? 0, ibsBp: product.ibsBp ?? 0, isBp: product.isBp ?? 0,
  };
  const on = (bp: number) => Number(mulDiv(net, BigInt(bp), 10000n));
  const taxes: TaxBreakdown = {
    other: on(product.taxRateBp), ipi: on(rates.ipiBp), is: on(rates.isBp), cbs: on(rates.cbsBp), ibs: on(rates.ibsBp),
    icms: on(rates.icmsBp), pisCofins: on(rates.pisCofinsBp),
  };
  const reformCharged = !!opts.reformCharged;
  const tax = addedTaxes(reformCharged).reduce((s, k) => s + taxes[k], 0);
  return {
    productId: product.id,
    description: product.name,
    quantity: Number(qtyMilli) / 1000,
    unitPriceCents: product.priceCents,
    discountBp: input.discountBp,
    taxRateBp: product.taxRateBp,
    ...rates,
    reformCharged,
    taxes,
    grossCents: Number(gross),
    discountCents: Number(discount),
    taxCents: tax,
    totalCents: Number(net) + tax,
  };
}

export function assertDiscountAllowed(role: Role, discountBp: number) {
  if (!Number.isInteger(discountBp) || discountBp < 0 || discountBp > 10000) {
    throw unprocessable('Desconto inválido', 'invalid_discount');
  }
  if (discountBp > MAX_DISCOUNT_BP[role]) {
    throw forbidden(`Desconto acima do permitido para o seu papel (máx. ${MAX_DISCOUNT_BP[role] / 100}%)`);
  }
}

export function sumTotals(items: PricedItem[], freightCents: number): Totals {
  if (!Number.isInteger(freightCents) || freightCents < 0 || freightCents > MAX_FREIGHT_CENTS) {
    throw unprocessable('Frete inválido', 'invalid_freight');
  }
  const subtotal = items.reduce((s, i) => s + i.grossCents, 0);
  const discount = items.reduce((s, i) => s + i.discountCents, 0);
  const tax = items.reduce((s, i) => s + i.taxCents, 0);
  return {
    subtotalCents: subtotal,
    discountCents: discount,
    taxCents: tax,
    freightCents,
    totalCents: subtotal - discount + tax + freightCents,
  };
}

/** Pontuação simples de lead (0–100) — regra de negócio do servidor. */
export function scoreLead(l: {
  email?: string | null;
  phone?: string | null;
  company?: string | null;
  valueCents?: number | null;
  channel?: string | null;
}): number {
  let s = 0;
  if (l.email) s += 15;
  if (l.phone) s += 15;
  if (l.company) s += 20;
  const v = l.valueCents ?? 0;
  if (v >= 50_000_00) s += 30;
  else if (v >= 10_000_00) s += 20;
  else if (v > 0) s += 10;
  if (l.channel === 'indicacao') s += 20;
  else if (l.channel === 'site' || l.channel === 'evento') s += 10;
  return Math.min(100, s);
}

export const MQL_THRESHOLD = 50;

/** Recalcula os impostos de um item JÁ GRAVADO (cópia das alíquotas), só para exibir. */
export function storedItemTaxes(row: any): PricedItem | null {
  try {
    return priceItem(
      {
        id: row.product_id ?? '', name: '', priceCents: Number(row.unit_price_cents), taxRateBp: Number(row.tax_rate_bp ?? 0),
        ipiBp: Number(row.ipi_bp ?? 0), icmsBp: Number(row.icms_bp ?? 0), pisCofinsBp: Number(row.pis_cofins_bp ?? 0),
        cbsBp: Number(row.cbs_bp ?? 0), ibsBp: Number(row.ibs_bp ?? 0), isBp: Number(row.is_bp ?? 0),
      },
      { productId: row.product_id ?? '', quantity: Number(row.quantity), discountBp: Number(row.discount_bp ?? 0) },
      { reformCharged: !!row.reform_charged },
    );
  } catch {
    return null;
  }
}

export const TAX_LABEL: Record<keyof TaxBreakdown, string> = {
  other: 'Outros impostos', ipi: 'IPI', is: 'Imposto Seletivo', cbs: 'CBS', ibs: 'IBS', icms: 'ICMS', pisCofins: 'PIS/COFINS',
};

export interface TaxSummaryLine { key: keyof TaxBreakdown; label: string; cents: number; rates: number[] }

/**
 * Resumo dos impostos da proposta:
 *  - added: somam no total (por fora);
 *  - included: já estão no preço (ICMS, PIS/COFINS);
 *  - informative: CBS/IBS/IS de 2026 (destacados, compensados; não somam).
 */
export function taxSummary(items: any[]) {
  const acc = new Map<string, { cents: number; rates: Set<number>; group: 'added' | 'included' | 'informative' }>();
  for (const row of items) {
    const p = storedItemTaxes(row);
    if (!p) continue;
    const added = new Set(addedTaxes(p.reformCharged));
    const rateOf: Record<keyof TaxBreakdown, number> = {
      other: p.taxRateBp, ipi: p.ipiBp, is: p.isBp, cbs: p.cbsBp, ibs: p.ibsBp, icms: p.icmsBp, pisCofins: p.pisCofinsBp,
    };
    for (const k of TAX_KEYS) {
      if (!rateOf[k]) continue;
      const group = added.has(k) ? 'added' : k === 'icms' || k === 'pisCofins' ? 'included' : 'informative';
      const id = `${group}:${k}`;
      const cur = acc.get(id) ?? { cents: 0, rates: new Set<number>(), group };
      cur.cents += p.taxes[k];
      cur.rates.add(rateOf[k]);
      acc.set(id, cur);
    }
  }
  const out = { added: [] as TaxSummaryLine[], included: [] as TaxSummaryLine[], informative: [] as TaxSummaryLine[] };
  for (const k of TAX_KEYS) {
    for (const g of ['added', 'included', 'informative'] as const) {
      const v = acc.get(`${g}:${k}`);
      if (v) out[g].push({ key: k, label: TAX_LABEL[k], cents: v.cents, rates: [...v.rates].sort((a, b) => a - b) });
    }
  }
  return out;
}
