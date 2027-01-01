import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTenantParams } from './params';

/**
 * Janela de motivos de perda: abre ao mover lead ou proposta para Perdido e ao marcar a proposta
 * como Recusada. A pessoa escolhe um motivo da lista (ou "Outro") e pode detalhar. O texto
 * gravado é "Motivo" ou "Motivo: detalhe" (até 300 caracteres, mesmo limite do servidor).
 */
/** Padrão; a empresa muda a lista em Configurações › Parâmetros › Motivos de perda. */
export const LOST_REASONS = [
  'Preço alto',
  'Comprou do concorrente',
  'Sem orçamento no momento',
  'Prazo de entrega',
  'Condição de pagamento',
  'Produto não atende',
  'Cliente não respondeu',
  'Desistiu ou adiou a compra',
] as const;
const OTHER = 'Outro';
const MAX = 300;

export function composeLostReason(reason: string, detail: string): string {
  const d = detail.trim();
  if (reason === OTHER) return d.slice(0, MAX);
  return (d ? `${reason}: ${d}` : reason).slice(0, MAX);
}

function LostReasonDialog({ title, subtitle, confirmLabel, onClose }: {
  title: string; subtitle?: string; confirmLabel: string; onClose: (reason: string | null) => void;
}) {
  const reasons = useTenantParams()?.params.vendas.lostReasons ?? LOST_REASONS;
  const [reason, setReason] = useState('');
  const [detail, setDetail] = useState('');
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => {
    first.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const isOther = reason === OTHER;
  const valid = !!reason && (!isOther || detail.trim().length > 0);
  const submit = (e: FormEvent) => { e.preventDefault(); if (valid) onClose(composeLostReason(reason, detail)); };
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="lost-title" onClick={() => onClose(null)}>
      <form className="card modal stack lost-modal" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2 id="lost-title" style={{ margin: 0 }}>{title}</h2>
        {subtitle && <small className="muted">{subtitle}</small>}
        <fieldset className="lost-reasons">
          <legend>Qual foi o motivo da perda?</legend>
          {[...reasons, OTHER].map((r, i) => (
            <label key={r} className={`lost-opt ${reason === r ? 'on' : ''}`}>
              <input ref={i === 0 ? first : undefined} type="radio" name="lost-reason" value={r} checked={reason === r} onChange={() => setReason(r)} />
              <span>{r}</span>
            </label>
          ))}
        </fieldset>
        <label className="stack" style={{ gap: '.25rem' }}>
          <span>{isOther ? 'Descreva o motivo' : 'Detalhes (opcional)'}</span>
          <textarea rows={2} maxLength={MAX - 40} required={isOther} value={detail} onChange={(e) => setDetail(e.target.value)}
            placeholder={isOther ? 'Ex.: cliente fechou a empresa' : 'Ex.: concorrente cobrou 8% a menos'} />
        </label>
        <div className="row" style={{ gap: '.5rem', justifyContent: 'flex-end' }}>
          <button type="button" className="secondary" onClick={() => onClose(null)}>Cancelar</button>
          <button className="danger" disabled={!valid}>{confirmLabel}</button>
        </div>
      </form>
    </div>
  );
}

export interface LostReasonAsk { title: string; subtitle?: string; confirmLabel?: string }

/**
 * `const [askLost, lostDialog] = useLostReason();` — `await askLost({ title })` abre a janela e
 * devolve o motivo, ou null se a pessoa cancelar. Renderize `lostDialog` na tela.
 */
export function useLostReason(): [(q: LostReasonAsk) => Promise<string | null>, ReactNode] {
  const [req, setReq] = useState<LostReasonAsk | null>(null);
  const resolver = useRef<((v: string | null) => void) | null>(null);
  const ask = useCallback((q: LostReasonAsk) => new Promise<string | null>((resolve) => {
    resolver.current?.(null); // pergunta anterior ainda aberta: conta como cancelada
    resolver.current = resolve;
    setReq(q);
  }), []);
  const close = useCallback((v: string | null) => {
    resolver.current?.(v);
    resolver.current = null;
    setReq(null);
  }, []);
  const dialog = req ? <LostReasonDialog title={req.title} subtitle={req.subtitle} confirmLabel={req.confirmLabel ?? 'Marcar como perdido'} onClose={close} /> : null;
  return [ask, dialog];
}
