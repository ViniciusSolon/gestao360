// Cópia de apps/api/src/lib/payment-plan.ts: mesma regra, para a prévia na tela (o servidor recalcula).
/**
 * Regra de parcelamento da proposta/pedido (migration 059).
 *
 * - À vista: uma parcela, vencendo na data de lançamento.
 * - A prazo, ocorrência "Nx" (ex.: "2x", "10x"): N parcelas mensais, a 1ª um mês depois do lançamento.
 * - A prazo, ocorrência em dias (ex.: "30/40/51", "0/30", "28 35 42"): uma parcela por prazo,
 *   contado em dias corridos a partir do lançamento.
 * O total é dividido em partes iguais; os centavos que sobram vão um em cada, a partir da 1ª.
 */
export type PayMode = 'cash' | 'term';
export type Occurrence = { kind: 'monthly'; count: number } | { kind: 'days'; days: number[] };

export const MAX_MONTHLY = 60;
export const MAX_DAY_TERMS = 24;
export const MAX_DAYS = 720;

export function parseOccurrence(text: string | null | undefined): Occurrence | null {
  if (!text) return null;
  const t = text.trim().toLowerCase();
  const x = /^(\d{1,2})\s*x$/.exec(t);
  if (x) {
    const count = Number(x[1]);
    return count >= 1 && count <= MAX_MONTHLY ? { kind: 'monthly', count } : null;
  }
  if (!/^[\d\s/,;e-]+(dias?)?$/.test(t)) return null;
  const days = (t.match(/\d+/g) ?? []).map(Number);
  if (!days.length || days.length > MAX_DAY_TERMS || days.some((d) => d > MAX_DAYS)) return null;
  for (let i = 1; i < days.length; i++) if (days[i] <= days[i - 1]) return null;
  return { kind: 'days', days };
}

/** Soma meses como o Postgres: 31/01 + 1 mês = 28 (ou 29)/02. */
export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
}
export function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
export function splitCents(total: number, n: number): number[] {
  const base = Math.floor(total / n);
  const rest = total - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < rest ? 1 : 0));
}

export interface Installment { number: number; installments: number; due_date: string; amount_cents: number }

/** Parcelas da regra, ou null se a ocorrência não for válida. */
export function schedule(mode: PayMode, occurrence: string | null | undefined, baseDate: string, totalCents: number): Installment[] | null {
  let dues: string[];
  if (mode === 'cash') dues = [baseDate];
  else {
    const o = parseOccurrence(occurrence);
    if (!o) return null;
    dues = o.kind === 'monthly'
      ? Array.from({ length: o.count }, (_, i) => addMonths(baseDate, i + 1))
      : o.days.map((d) => addDays(baseDate, d));
  }
  if (totalCents < dues.length) return null;
  const values = splitCents(totalCents, dues.length);
  return dues.map((due_date, i) => ({ number: i + 1, installments: dues.length, due_date, amount_cents: values[i] }));
}

/** Texto curto da condição, para o PDF e as listas ("À vista", "2x mensal", "30/40/51 dias"). */
export function describePlan(mode: PayMode | null | undefined, occurrence: string | null | undefined): string | null {
  if (mode === 'cash') return 'À vista';
  const o = mode === 'term' ? parseOccurrence(occurrence) : null;
  if (!o) return null;
  return o.kind === 'monthly' ? `${o.count}x mensal` : `${o.days.join('/')} dias`;
}
