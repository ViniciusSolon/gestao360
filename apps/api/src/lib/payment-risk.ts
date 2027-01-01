/**
 * Risco de atraso da próxima parcela de um cliente (Financeiro › Receitas, ficha do cliente e
 * régua de cobrança). De propósito SEM modelo de ML: regras simples sobre o histórico de
 * pagamento, para qualquer pessoa entender por que o cliente está em cada faixa.
 *
 * Entradas (só datas, nenhum dado pessoal):
 *  - parcelas PAGAS (vencimento e data do pagamento, que é a do último pagamento da parcela);
 *  - vencimentos das parcelas EM ABERTO já vencidas (atraso que ainda está acontecendo).
 *
 * Medidas:
 *  - atraso de uma parcela paga = dias entre o vencimento e o pagamento (pagar antes conta 0);
 *  - média e variação (desvio padrão) do atraso nas últimas RECENT parcelas pagas;
 *  - taxa em dia = parcelas pagas até o vencimento ÷ parcelas consideradas;
 *  - tendência = atraso médio das parcelas que venceram nos últimos 3 meses menos o dos 3 meses
 *    anteriores (positiva = piorando). Só existe com parcela paga nos dois períodos.
 *
 * Faixas (vale a mais alta que alguma regra der):
 *  - atraso médio: < 3 dias baixo; 3 a 9 médio; 10 ou mais alto;
 *  - taxa em dia (com 3 parcelas ou mais): abaixo de 80% já é médio;
 *  - parcela vencida em aberto: médio; vencida há mais de 15 dias: alto;
 *  - tendência piorando 5 dias ou mais: sobe uma faixa.
 * Com menos de MIN_PAID parcelas pagas e nada vencido, não há histórico para dizer (level null).
 */
import { diffDays } from './carteira.js';

export const RECENT = 5;
export const MIN_PAID = 2;
export const HISTORY_DAYS = 730;
const MEDIUM_AVG = 3;
const HIGH_AVG = 10;
const ON_TIME_OK = 0.8;
const HIGH_OVERDUE_DAYS = 15;
const TREND_DAYS = 5;

export type RiskLevel = 'low' | 'medium' | 'high';
export const RISK_LABEL: Record<RiskLevel, string> = { low: 'baixo', medium: 'médio', high: 'alto' };

export interface RiskHistory {
  /** parcelas pagas: vencimento e data do pagamento (AAAA-MM-DD) */
  paid: { due: string; paidOn: string }[];
  /** vencimentos das parcelas em aberto já vencidas */
  overdue: string[];
}

export interface PaymentRisk {
  /** null = sem histórico suficiente */
  level: RiskLevel | null;
  /** explicação curta, em português, pronta para a tela */
  reason: string;
  stats: {
    paid_count: number;
    recent_count: number;
    avg_delay_days: number | null;
    stddev_delay_days: number | null;
    on_time_rate: number | null;
    trend_days: number | null;
    overdue_count: number;
    max_overdue_days: number;
  };
}

const ORDER: (RiskLevel | null)[] = [null, 'low', 'medium', 'high'];
const maxLevel = (a: RiskLevel | null, b: RiskLevel | null) => (ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b);
const up = (l: RiskLevel | null): RiskLevel => (l === 'high' || l === 'medium' ? 'high' : 'medium');
const round1 = (n: number) => Math.round(n * 10) / 10;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const delayOf = (p: { due: string; paidOn: string }) => Math.max(0, diffDays(p.paidOn, p.due));
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

export function assessRisk(h: RiskHistory, today: string): PaymentRisk {
  const paid = h.paid.filter((p) => diffDays(today, p.due) <= HISTORY_DAYS).sort((a, b) => (a.due < b.due ? 1 : a.due > b.due ? -1 : 0));
  const recent = paid.slice(0, RECENT);
  const delays = recent.map(delayOf);
  const overdueDays = h.overdue.map((d) => diffDays(today, d)).filter((d) => d > 0);
  const maxOverdue = overdueDays.length ? Math.max(...overdueDays) : 0;

  const avg = delays.length ? mean(delays) : null;
  const sd = delays.length ? Math.sqrt(mean(delays.map((d) => (d - avg!) ** 2))) : null;
  const onTime = delays.length ? delays.filter((d) => d === 0).length / delays.length : null;
  const inWindow = (from: number, to: number) => paid.filter((p) => { const age = diffDays(today, p.due); return age >= from && age < to; }).map(delayOf);
  const last3 = inWindow(0, 91);
  const prev3 = inWindow(91, 182);
  const trend = last3.length && prev3.length ? mean(last3) - mean(prev3) : null;

  const stats: PaymentRisk['stats'] = {
    paid_count: paid.length,
    recent_count: recent.length,
    avg_delay_days: avg === null ? null : round1(avg),
    stddev_delay_days: sd === null ? null : round1(sd),
    on_time_rate: onTime === null ? null : round1(onTime * 100) / 100,
    trend_days: trend === null ? null : round1(trend),
    overdue_count: overdueDays.length,
    max_overdue_days: maxOverdue,
  };

  if (paid.length < MIN_PAID && !overdueDays.length) {
    return {
      level: null,
      reason: paid.length ? 'Sem histórico suficiente: só 1 parcela paga até agora' : 'Sem histórico: nenhuma parcela paga ainda',
      stats,
    };
  }

  let level: RiskLevel | null = null;
  const reasons: string[] = [];
  if (paid.length >= MIN_PAID) {
    const n = recent.length;
    const a = Math.round(avg!);
    const s = Math.round(sd!);
    level = avg! >= HIGH_AVG ? 'high' : avg! >= MEDIUM_AVG ? 'medium' : 'low';
    reasons.push(a === 0 && onTime === 1
      ? `pagou em dia as últimas ${n} parcelas`
      : `atrasou em média ${plural(a, 'dia', 'dias')}${s >= 1 ? ` (variação de ±${s})` : ''} nas últimas ${n} parcelas`);
    if (n >= 3 && onTime! < ON_TIME_OK) {
      level = maxLevel(level, 'medium');
      reasons.push(`pagou em dia ${Math.round(onTime! * n)} de ${n}`);
    }
  }
  if (overdueDays.length) {
    level = maxLevel(level, maxOverdue > HIGH_OVERDUE_DAYS ? 'high' : 'medium');
    reasons.push(overdueDays.length === 1
      ? `tem 1 parcela vencida há ${plural(maxOverdue, 'dia', 'dias')}`
      : `tem ${overdueDays.length} parcelas vencidas (a mais antiga há ${plural(maxOverdue, 'dia', 'dias')})`);
  }
  if (trend !== null && trend >= TREND_DAYS) {
    level = up(level);
    reasons.push(`atraso aumentando nos últimos 3 meses (de ${Math.round(mean(prev3))} para ${Math.round(mean(last3))} dias em média)`);
  } else if (trend !== null && trend <= -TREND_DAYS) {
    reasons.push(`atraso diminuindo nos últimos 3 meses (de ${Math.round(mean(prev3))} para ${Math.round(mean(last3))} dias em média)`);
  }
  const text = reasons.join('; ');
  return { level, reason: text.charAt(0).toUpperCase() + text.slice(1), stats };
}
