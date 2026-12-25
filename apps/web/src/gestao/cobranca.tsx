import { useId } from 'react';
import { brl, useApi } from '../lib/api';
import { describePlan, parseOccurrence, schedule, type Installment, type PayMode } from '../lib/paymentPlan';
import { OptionSelect, dayBR, type OptionsResp } from './financeiro';

/**
 * Cobrança da proposta/pedido: conta, forma de pagamento, centro de resultado, categoria,
 * data de lançamento, à vista ou a prazo e a ocorrência ("2x" mensal ou "30/40/51" dias).
 * As listas são as da empresa (Financeiro); gerente cadastra opção nova no próprio campo.
 */
export interface PaymentView {
  mode: PayMode | null; occurrence: string | null; base_date: string; base_date_set: boolean; terms: string | null;
  account: { id: string; name: string } | null; method: { id: string; name: string } | null;
  center: { id: string; name: string } | null; category: { id: string; name: string } | null;
  installments: Installment[];
}
export interface PaymentDraft {
  mode: PayMode | null; occurrence: string; baseDate: string;
  accountId: string | null; methodId: string | null; centerId: string | null; categoryId: string | null;
}

export const todayISO = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
export const emptyDraft = (): PaymentDraft => ({ mode: null, occurrence: '', baseDate: todayISO(), accountId: null, methodId: null, centerId: null, categoryId: null });
export const draftFrom = (p: PaymentView | null | undefined): PaymentDraft => p ? {
  mode: p.mode, occurrence: p.occurrence ?? '', baseDate: p.base_date,
  accountId: p.account?.id ?? null, methodId: p.method?.id ?? null, centerId: p.center?.id ?? null, categoryId: p.category?.id ?? null,
} : emptyDraft();
/** Corpo para a API (undefined = sem cobrança escolhida). */
export const draftBody = (d: PaymentDraft) => d.mode ? {
  mode: d.mode, occurrence: d.mode === 'term' ? d.occurrence.trim() || null : null, baseDate: d.baseDate || null,
  accountId: d.accountId, methodId: d.methodId, centerId: d.centerId, categoryId: d.categoryId,
} : undefined;
/** Problema da cobrança para mostrar antes de salvar (null = ok). */
export function draftProblem(d: PaymentDraft, totalCents: number): string | null {
  if (!d.mode) return null;
  if (d.mode === 'term' && !parseOccurrence(d.occurrence)) return 'Ocorrência inválida: use "2x" (mensal) ou os prazos em dias, ex.: 30/40/51.';
  if (totalCents > 0 && !schedule(d.mode, d.occurrence, d.baseDate || todayISO(), totalCents)) return 'Valor menor que o número de parcelas.';
  return null;
}

export function usePaymentOptions() {
  return useApi<OptionsResp>('/proposals/payment-options');
}

export interface InstallmentStatus { number: number; situation: string; label: string }

export function PaymentFields({ value, onChange, totalCents, sellerName, disabled, statuses }: {
  value: PaymentDraft; onChange: (d: PaymentDraft) => void; totalCents: number; sellerName?: string | null; disabled?: boolean;
  /** Situação real das parcelas já lançadas em Receitas (tela do pedido, depois da nota). */
  statuses?: InstallmentStatus[];
}) {
  const id = useId();
  const opts = usePaymentOptions();
  const set = <K extends keyof PaymentDraft>(k: K, v: PaymentDraft[K]) => onChange({ ...value, [k]: v });
  const plan = value.mode && totalCents > 0 ? schedule(value.mode, value.occurrence, value.baseDate || todayISO(), totalCents) : null;
  const problem = value.mode === 'term' && value.occurrence.trim() ? draftProblem(value, totalCents) : null;
  const methodName = opts.data?.items.find((o) => o.id === value.methodId)?.name ?? '—';
  return (
    <div className="cob">
      <div className="cob-grid">
        <OptionSelect kind="account" label="Conta financeira" value={value.accountId} onChange={(v) => set('accountId', v)} options={opts.data} onAdded={opts.reload} disabled={disabled} />
        <OptionSelect kind="method" label="Forma de pagamento" value={value.methodId} onChange={(v) => set('methodId', v)} options={opts.data} onAdded={opts.reload} disabled={disabled} />
        <OptionSelect kind="center" label="Centro de resultado" value={value.centerId} onChange={(v) => set('centerId', v)} options={opts.data} onAdded={opts.reload} disabled={disabled} />
        <div className="fin-field">
          <span className="fin-label">Vendedor</span>
          <div className="cob-static">{sellerName || '—'}</div>
        </div>
        <OptionSelect kind="category_in" label="Categoria" value={value.categoryId} onChange={(v) => set('categoryId', v)} options={opts.data} onAdded={opts.reload} disabled={disabled} />
        <div className="fin-field">
          <label htmlFor={`${id}-base`}>Data de lançamento</label>
          <input id={`${id}-base`} type="date" value={value.baseDate} disabled={disabled} onChange={(e) => set('baseDate', e.target.value)} />
        </div>
        <div className="fin-field">
          <span className="fin-label">Valor total</span>
          <div className="cob-static cob-total">{brl(totalCents)}</div>
        </div>
        <fieldset className="fin-field cob-mode" disabled={disabled}>
          <legend className="fin-label">Pagamento</legend>
          <label className="cob-radio"><input type="radio" name={`${id}-mode`} checked={value.mode === 'cash'} onChange={() => set('mode', 'cash')} /> À vista</label>
          <label className="cob-radio"><input type="radio" name={`${id}-mode`} checked={value.mode === 'term'} onChange={() => onChange({ ...value, mode: 'term', occurrence: value.occurrence || '2x' })} /> A prazo</label>
        </fieldset>
        {value.mode === 'term' && (
          <div className="fin-field">
            <label htmlFor={`${id}-occ`}>Ocorrência</label>
            <input id={`${id}-occ`} value={value.occurrence} disabled={disabled} maxLength={60} placeholder="2x  ou  30/40/51" aria-invalid={!!problem || undefined}
              aria-describedby={`${id}-occ-help`} onChange={(e) => set('occurrence', e.target.value)} />
            <small id={`${id}-occ-help`} className={problem ? 'error' : 'muted'}>
              {problem ?? (describePlan('term', value.occurrence) ? `${describePlan('term', value.occurrence)} a partir do lançamento` : '"2x" = parcelas mensais · "30/40/51" = prazos em dias')}
            </small>
          </div>
        )}
      </div>
      {value.mode && plan && (
        <div className="table-wrap">
          <table className="cob-table">
            <thead><tr><th>Vencimento</th><th>Parcela</th><th className="num">Valor</th><th>Forma de pgto</th><th>Status</th></tr></thead>
            <tbody>
              {plan.map((p) => {
                const st = statuses?.find((s) => s.number === p.number);
                return (
                  <tr key={p.number}>
                    <td>{dayBR(p.due_date)}</td>
                    <td>Venda de produto [{p.number}/{p.installments}]</td>
                    <td className="num">{brl(p.amount_cents)}</td>
                    <td>{methodName}</td>
                    <td>{st ? <span className={`badge rec-${st.situation}`}>{st.label}</span> : <span className="muted">Prevista</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!value.mode && <p className="muted" style={{ margin: 0 }}>Escolha à vista ou a prazo para ver as parcelas.</p>}
    </div>
  );
}
