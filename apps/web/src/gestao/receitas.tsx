import { useState, type FormEvent } from 'react';
import { api, brl, toCents, useApi, useSubmit } from '../lib/api';

/**
 * Títulos a receber (migration 055): peças usadas em Financeiro › Receitas, Pedidos e na ficha do
 * cliente. Situação sempre com cor E texto: paga (azul), em aberto, vencida (vermelho), cancelada.
 */
export type Situation = 'open' | 'overdue' | 'paid' | 'canceled';
export interface Parcela {
  id: string; order_id: string; customer_id: string; customer_name: string; order_number: number; proposal_id: string;
  number: number; installments: number; due_date: string; amount_cents: number; paid_cents: number; open_cents: number;
  paid_on: string | null; status: 'open' | 'paid' | 'canceled'; situation: Situation; days_late: number;
}
export interface ReceivablesResp {
  canSettle: boolean; today: string; rows: Parcela[];
  totals: { open_cents: number; overdue_cents: number; overdue_count: number; received_month_cents: number };
}

export const RECEITAS_PATH = '/app/gestao/financeiro/receitas';
export const SITUATION_LABEL: Record<Situation, string> = { paid: 'Paga', open: 'Em aberto', overdue: 'Vencida', canceled: 'Cancelada' };

/** "AAAA-MM-DD" → "DD/MM/AAAA" sem passar por fuso horário. */
export const dayBR = (d: string | null | undefined) => (d ? d.slice(0, 10).split('-').reverse().join('/') : '—');

export function SituationBadge({ p }: { p: Pick<Parcela, 'situation' | 'days_late' | 'paid_cents' | 'status'> }) {
  const partial = p.status === 'open' && p.paid_cents > 0;
  return (
    <span className={`badge rec-${p.situation}`}>
      {p.situation === 'paid' ? '✓ ' : p.situation === 'overdue' ? '⚠ ' : ''}
      {SITUATION_LABEL[p.situation]}
      {p.situation === 'overdue' && ` há ${p.days_late} dia${p.days_late === 1 ? '' : 's'}`}
      {partial && ' · parcial'}
    </span>
  );
}

const centsToInput = (c: number) => (c / 100).toFixed(2).replace('.', ',');

/** Baixa manual: valor (total ou parcial), data do pagamento e observação. */
export function PayDialog({ p, today, onClose, onSaved }: { p: Parcela; today: string; onClose: () => void; onSaved: () => void }) {
  const [value, setValue] = useState(centsToInput(p.open_cents));
  const [paidOn, setPaidOn] = useState(today);
  const [note, setNote] = useState('');
  const cents = toCents(value);
  const valid = Number.isFinite(cents) && cents > 0 && cents <= p.open_cents;
  const save = useSubmit(async () => {
    await api(`/receivables/${p.id}/payments`, { method: 'POST', body: { amountCents: cents, paidOn, note: note || null } });
    onSaved();
  });
  const submit = (e: FormEvent) => { e.preventDefault(); if (valid) save.run(); };
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="pay-title" onClick={onClose}>
      <form className="card modal stack" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2 id="pay-title" style={{ margin: 0 }}>Dar baixa · parcela {p.number}/{p.installments}</h2>
        <small className="muted">{p.customer_name} · pedido nº {p.order_number} · vence {dayBR(p.due_date)}</small>
        <div className="row wrap" style={{ gap: '.5rem 1.5rem' }}>
          <div><small className="muted">Valor da parcela</small><div><b>{brl(p.amount_cents)}</b></div></div>
          <div><small className="muted">Já pago</small><div>{brl(p.paid_cents)}</div></div>
          <div><small className="muted">Saldo</small><div><b>{brl(p.open_cents)}</b></div></div>
        </div>
        <label className="stack" style={{ gap: '.25rem' }}>
          <span>Valor recebido (R$)</span>
          <input autoFocus inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} />
        </label>
        {Number.isFinite(cents) && cents > p.open_cents && <small className="error">O valor passa do saldo da parcela ({brl(p.open_cents)}).</small>}
        {valid && cents < p.open_cents && <small className="muted">Pagamento parcial: a parcela continua em aberto com {brl(p.open_cents - cents)}.</small>}
        <label className="stack" style={{ gap: '.25rem' }}>
          <span>Data do pagamento</span>
          <input type="date" required max={today} value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
        </label>
        <label className="stack" style={{ gap: '.25rem' }}>
          <span>Observação (opcional)</span>
          <input maxLength={300} placeholder="Ex.: Pix, boleto, depósito" value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        {save.error && <div className="error" role="alert">{save.error}</div>}
        <div className="row" style={{ gap: '.5rem', justifyContent: 'flex-end' }}>
          <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
          <button disabled={save.busy || !valid}>{save.busy ? 'Salvando…' : 'Confirmar baixa'}</button>
        </div>
      </form>
    </div>
  );
}

/** Mesma leitura do servidor (apps/api/src/modules/receivables.ts) para a prévia. */
export function parseCondition(text: string): number[] | null {
  const t = text.toLowerCase();
  const nums = (t.match(/\d+/g) ?? []).map(Number);
  if (!nums.length) return /vista/.test(t) ? [0] : null;
  if (nums.length > 24 || nums.some((n) => n > 720)) return null;
  for (let i = 1; i < nums.length; i++) if (nums[i] <= nums[i - 1]) return null;
  return nums;
}
const addDaysISO = (iso: string, d: number) => {
  const x = new Date(`${iso}T12:00:00Z`);
  x.setUTCDate(x.getUTCDate() + d);
  return x.toISOString().slice(0, 10);
};

/**
 * Parcelas de um pedido (aberto pelo botão "Parcelas" em Pedidos): gera pela condição de
 * pagamento quando ainda não tem; depois mostra as parcelas com baixa e cancelamento.
 */
export function OrderReceivablesDialog({ order, onClose }: {
  order: { id: string; number: number; total_cents: number | string; name: string; payment_terms: string | null; date: string };
  onClose: (changed: boolean) => void;
}) {
  const r = useApi<ReceivablesResp>(`/receivables?orderId=${order.id}`);
  const [changed, setChanged] = useState(false);
  const [paying, setPaying] = useState<Parcela | null>(null);
  const reload = () => { setChanged(true); r.reload(); };
  const active = r.data?.rows.filter((x) => x.status !== 'canceled') ?? [];
  const close = () => onClose(changed);
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="ordrec-title" onClick={close}>
      <div className="card modal stack rec-modal" onClick={(e) => e.stopPropagation()}>
        <h2 id="ordrec-title" style={{ margin: 0 }}>Parcelas do pedido nº {order.number}</h2>
        <small className="muted">{order.name} · total {brl(order.total_cents)}</small>
        {r.error && <div className="error" role="alert">{r.error.message}</div>}
        {!r.data && !r.error && <p className="muted">Carregando…</p>}
        {r.data && !active.length && <GenerateForm order={order} onDone={reload} />}
        {r.data && r.data.rows.length > 0 && (
          <>
            {!r.data.canSettle && <small className="muted">Seu cargo pode ver as parcelas, mas não dar baixa. O administrador libera em Organização › Gestão de acesso.</small>}
            <ParcelaList rows={r.data.rows} canSettle={r.data.canSettle} onPay={setPaying} onChanged={reload} />
          </>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="secondary" onClick={close}>Fechar</button></div>
      </div>
      {paying && r.data && <PayDialog p={paying} today={r.data.today} onClose={() => setPaying(null)} onSaved={() => { setPaying(null); reload(); }} />}
    </div>
  );
}

function GenerateForm({ order, onDone }: { order: { id: string; total_cents: number | string; payment_terms: string | null; date: string }; onDone: () => void }) {
  const suggested = order.payment_terms && parseCondition(order.payment_terms) ? order.payment_terms : '30/60/90';
  const [cond, setCond] = useState(suggested);
  const [base, setBase] = useState(order.date.slice(0, 10));
  const days = parseCondition(cond);
  const total = Number(order.total_cents);
  const gen = useSubmit(async () => {
    await api(`/orders/${order.id}/receivables`, { method: 'POST', body: { condition: cond, baseDate: base } });
    onDone();
  });
  const preview = days
    ? days.map((d, i) => ({ due: addDaysISO(base, d), cents: Math.floor(total / days.length) + (i < total % days.length ? 1 : 0) }))
    : [];
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); if (days) gen.run(); }}>
      <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>
        Este pedido ainda não tem parcelas. Informe a condição de pagamento em dias (ex.: 30/60/90, 0/30 para entrada + 30, ou “à vista”).
        {order.payment_terms && <> Na proposta: <i>{order.payment_terms}</i>.</>}
      </p>
      <div className="row wrap" style={{ gap: '.5rem' }}>
        <label className="stack" style={{ gap: '.25rem', flex: '1 1 160px' }}>
          <span>Condição de pagamento</span>
          <input value={cond} maxLength={200} onChange={(e) => setCond(e.target.value)} />
        </label>
        <label className="stack" style={{ gap: '.25rem', flex: '1 1 140px' }}>
          <span>Contar a partir de</span>
          <input type="date" required value={base} onChange={(e) => setBase(e.target.value)} />
        </label>
      </div>
      {!days && <small className="error">Use os prazos em dias, em ordem crescente (ex.: 30/60/90).</small>}
      {preview.length > 0 && (
        <ul className="rec-list">
          {preview.map((p, i) => (
            <li key={i}><span className="muted">{i + 1}/{preview.length}</span><span>vence {dayBR(p.due)}</span><b className="num">{brl(p.cents)}</b></li>
          ))}
        </ul>
      )}
      {gen.error && <div className="error" role="alert">{gen.error}</div>}
      <div className="row" style={{ justifyContent: 'flex-end' }}><button disabled={gen.busy || !days}>{gen.busy ? 'Gerando…' : `Gerar ${preview.length || ''} parcela${preview.length === 1 ? '' : 's'}`}</button></div>
    </form>
  );
}

/** Lista compacta de parcelas (cabe em modal e na ficha do cliente; vira bloco no celular). */
export function ParcelaList({ rows, canSettle, onPay, onChanged, showOrder }: {
  rows: Parcela[]; canSettle: boolean; onPay?: (p: Parcela) => void; onChanged?: () => void; showOrder?: boolean;
}) {
  const cancel = useSubmit(async (p: Parcela) => {
    if (!confirm(`Cancelar o saldo de ${brl(p.open_cents)} da parcela ${p.number}/${p.installments}? O que já foi pago continua registrado.`)) return;
    await api(`/receivables/${p.id}/cancel`, { method: 'POST' });
    onChanged?.();
  });
  return (
    <>
      <ul className="rec-list">
        {rows.map((p) => (
          <li key={p.id} className={`rec-li rec-li-${p.situation}`}>
            <span className="muted">{showOrder ? `Pedido ${p.order_number} · ` : ''}{p.number}/{p.installments}</span>
            <span>vence {dayBR(p.due_date)}{p.paid_on && <small className="muted"> · pago {dayBR(p.paid_on)}</small>}</span>
            <b className="num">{brl(p.amount_cents)}{p.status === 'open' && p.paid_cents > 0 && <small className="muted"> (falta {brl(p.open_cents)})</small>}</b>
            <SituationBadge p={p} />
            {canSettle && onPay && p.status === 'open' && (
              <span className="row rec-actions" style={{ gap: '.3rem' }}>
                <button type="button" className="sm" onClick={() => onPay(p)}>Dar baixa</button>
                <button type="button" className="secondary sm" disabled={cancel.busy} onClick={() => cancel.run(p)}>Cancelar</button>
              </span>
            )}
          </li>
        ))}
      </ul>
      {cancel.error && <div className="error" role="alert">{cancel.error}</div>}
    </>
  );
}

/** Botão "Parcelas" do pedido (lista e kanban): mostra quantas e se há vencida. */
export function ParcelasButton({ count, overdue, onClick }: { count: number; overdue: number; onClick: () => void }) {
  return (
    <button type="button" className={count ? (overdue ? 'sm rec-btn-overdue' : 'secondary sm') : 'secondary sm'} draggable={false} onClick={onClick}
      title={overdue ? `${overdue} parcela(s) vencida(s)` : undefined}>
      {count ? `${overdue ? '⚠ ' : '💰 '}Parcelas (${count})` : '💰 Gerar parcelas'}
    </button>
  );
}
