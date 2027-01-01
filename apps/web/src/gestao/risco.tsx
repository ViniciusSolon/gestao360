/**
 * Risco de atraso do cliente (apps/api/src/lib/payment-risk.ts): regras simples sobre o histórico
 * de pagamento, sempre com o motivo em texto. Cor E texto (nunca só cor).
 */
export type RiskLevel = 'low' | 'medium' | 'high';
export interface RiskView { level: RiskLevel | null; reason: string }
export interface PaymentRiskFull extends RiskView {
  stats: {
    paid_count: number; recent_count: number; avg_delay_days: number | null; stddev_delay_days: number | null;
    on_time_rate: number | null; trend_days: number | null; overdue_count: number; max_overdue_days: number;
  };
}

export const RISK_TEXT: Record<RiskLevel, string> = { low: 'Risco baixo', medium: 'Risco médio', high: 'Risco alto' };

export function RiskBadge({ risk, compact }: { risk: RiskView | null | undefined; compact?: boolean }) {
  if (!risk) return null;
  const label = risk.level ? RISK_TEXT[risk.level] : 'Sem histórico';
  return (
    <span className={`badge risk-badge risk-${risk.level ?? 'none'}`} title={risk.reason}>
      {risk.level === 'high' ? '⚠ ' : ''}{label}
      {!compact && <span className="sr-only">: {risk.reason}</span>}
    </span>
  );
}

/** Bloco da ficha: faixa, motivo e os números que levaram a ela. */
export function RiskPanel({ risk }: { risk: PaymentRiskFull | null | undefined }) {
  if (!risk) return null;
  const s = risk.stats;
  return (
    <div className={`risk-panel risk-panel-${risk.level ?? 'none'}`} aria-label="Risco de atraso da próxima parcela">
      <div className="row" style={{ gap: '.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
        <b>Risco de atraso da próxima parcela:</b> <RiskBadge risk={risk} compact />
      </div>
      <small>{risk.reason}.</small>
      {s.recent_count > 0 && (
        <small className="muted">
          {s.recent_count} parcela{s.recent_count === 1 ? '' : 's'} paga{s.recent_count === 1 ? '' : 's'} consideradas · atraso médio {s.avg_delay_days} dia{s.avg_delay_days === 1 ? '' : 's'}
          {s.stddev_delay_days ? ` (±${s.stddev_delay_days})` : ''} · em dia {Math.round((s.on_time_rate ?? 0) * 100)}%
          {s.trend_days !== null && s.trend_days !== 0 ? ` · tendência ${s.trend_days > 0 ? '+' : ''}${s.trend_days} dias` : ''}
        </small>
      )}
    </div>
  );
}
