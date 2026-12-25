import { dateTimeBR } from './api';

/** Dias de calendário (no fuso do aparelho) desde que o card entrou na fase atual. */
export function daysInStage(enteredAt: string, now = new Date()): number {
  const d = new Date(enteredAt);
  const a = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const b = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.max(0, Math.round((b - a) / 86_400_000));
}

/** Selo "⏱ 5 dias" (na fase atual) nos cards do kanban (vendas e pedidos). Coluna stage_entered_at (migration 056). */
export function StageAge({ at }: { at: string | null | undefined }) {
  if (!at) return null;
  const n = daysInStage(at);
  const text = n === 0 ? 'hoje' : n === 1 ? '1 dia' : `${n} dias`;
  return (
    <span className="stage-age" title={`Nesta fase desde ${dateTimeBR(at)}`}>
      <span className="sr-only">{n === 0 ? 'Entrou nesta fase' : 'Nesta fase há'}</span>
      <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
        <circle cx="12" cy="13" r="8" /><path d="M12 9v4l2.5 2.5M9.5 2.5h5" />
      </svg>
      {text}
    </span>
  );
}
