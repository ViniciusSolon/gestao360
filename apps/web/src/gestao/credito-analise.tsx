import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, brl, dateBR, formatCnpj, toCents, useApi, useSubmit } from '../lib/api';
import { CreditBadge, type CreditStatus } from './credito';

/* Resposta de GET /gestao/customers/:id/credit-analysis */
type ReleaseKind = 'no_credit' | 'over_limit' | 'within';
interface Release { source: 'trail' | 'history'; by_name: string | null; at: string; kind: ReleaseKind | null; limit_cents: number | null; available_cents: number | null }
interface OrderCredit {
  order_id: string; number: number; total_cents: number; open_cents: number; ordered_at: string;
  stage_name: string | null; in_first_stage: boolean; release: Release | null;
}
type Cause =
  | { type: 'release'; order: OrderCredit }
  | { type: 'pending'; order: OrderCredit }
  | { type: 'credit_reduced'; from_cents: number | null; to_cents: number; by_name: string | null; at: string };
type HistoryItem =
  | ({ type: 'release'; order_id: string; number: number; total_cents: number } & Release)
  | { type: 'credit_set'; from_cents: number | null; to_cents: number; by_name: string | null; at: string };
export interface CreditAnalysis {
  canSetCredit: boolean;
  customer: { id: string; name: string; cnpj: string | null; owner_name: string | null };
  credit: { status: CreditStatus; limit_cents: number | null; used_cents: number; available_cents: number | null; set_at: string | null; set_by_name: string | null };
  metrics: {
    total_cents: number; last_12m_cents: number; largest_cents: number | null; largest_on: string | null;
    last_2m_cents: number; last_2m_count: number; ticket_avg_cents: number | null; ticket_3m_cents: number | null;
    purchases: number; last_on: string | null; last_cents: number | null;
  };
  concentration: { company_12m_cents: number; company_total_cents: number; pct_12m: number | null; pct_total: number | null; abc: 'A' | 'B' | 'C' };
  orders: OrderCredit[];
  negative: null | { over_cents: number; causes: Cause[] };
  history: HistoryItem[];
}

/** Datas "só dia" (AAAA-MM-DD) vêm sem fuso: não passam por Date para não voltar um dia. */
const day = (iso: string | null) => (iso ? iso.slice(0, 10).split('-').reverse().join('/') : '—');
const who = (n: string | null) => n ?? 'usuário removido';
const pctBR = (v: number | null) => (v === null ? '—' : `${v.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`);

/** Frase do motivo: "Pedido nº 12 liberado sem crédito por Fulana em 23/12/2026". */
export function causeText(c: Cause): string {
  if (c.type === 'credit_reduced') {
    return `Crédito reduzido${c.from_cents !== null ? ` de ${brl(c.from_cents)}` : ''} para ${brl(c.to_cents)} por ${who(c.by_name)} em ${dateBR(c.at)}`;
  }
  const o = c.order;
  const head = `Pedido nº ${o.number} (${brl(o.open_cents)} em aberto)`;
  if (c.type === 'pending') {
    return o.in_first_stage
      ? `${head} ainda na primeira fase, aguardando liberação: já conta no crédito usado`
      : `${head} saiu da primeira fase sem registro de quem liberou`;
  }
  const r = o.release!;
  if (r.source === 'history') return `${head} liberado por ${who(r.by_name)} em ${dateBR(r.at)} (antes da trilha de crédito, sem o saldo do momento)`;
  if (r.kind === 'no_credit') return `${head} liberado sem crédito por ${who(r.by_name)} em ${dateBR(r.at)}`;
  return `${head} liberado acima do crédito por ${who(r.by_name)} em ${dateBR(r.at)}; o disponível ficou em ${brl(r.available_cents)}`;
}

function historyText(h: HistoryItem): string {
  if (h.type === 'credit_set') {
    const to = h.to_cents === 0 ? 'crédito não liberado (R$ 0)' : brl(h.to_cents);
    return h.from_cents === null ? `Crédito definido: ${to}` : `Crédito alterado de ${brl(h.from_cents)} para ${to}`;
  }
  const what = h.source === 'history' ? 'liberado (sem o saldo do momento)'
    : h.kind === 'no_credit' ? 'liberado sem crédito'
      : h.kind === 'over_limit' ? `liberado acima do crédito (disponível ${brl(h.available_cents)})`
        : `liberado dentro do crédito (disponível ${brl(h.available_cents)})`;
  return `Pedido nº ${h.number} (${brl(h.total_cents)}) ${what}`;
}

/** Risco de depender do cliente pela fatia do faturamento de 12 meses. */
function concentrationRisk(p: number | null) {
  if (p === null) return { label: 'Sem faturamento na empresa ainda', cls: 'muted' };
  if (p >= 30) return { label: 'Concentração alta: a empresa depende muito deste cliente', cls: 'credit-neg' };
  if (p >= 15) return { label: 'Concentração relevante: acompanhe', cls: 'ca-warn' };
  return { label: 'Concentração baixa', cls: 'muted' };
}

function Metric({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="ca-metric">
      <small className="muted">{label}</small>
      <b>{value}</b>
      {sub && <small className="muted">{sub}</small>}
    </div>
  );
}

/**
 * Análise de crédito do cliente (Lever Gestão › Cadastros › Clientes): o que ele compra, quanto
 * pesa no faturamento da empresa, o crédito e, quando o disponível fica negativo, o porquê.
 * Quem pode definir o crédito (cargo em Gestão de acesso) também altera o limite aqui.
 */
export function CreditAnalysisDialog({ customerId, onClose, onSaved }: { customerId: string; onClose: () => void; onSaved: () => void }) {
  const { data, error, reload } = useApi<CreditAnalysis>(`/gestao/customers/${customerId}/credit-analysis`);
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="ca-title" onClick={onClose}>
      <div className="card modal ca-modal stack" onClick={(e) => e.stopPropagation()}>
        <div className="row between" style={{ alignItems: 'flex-start', gap: '.5rem' }}>
          <div style={{ minWidth: 0 }}>
            <small className="muted">Análise de crédito</small>
            <h2 id="ca-title" style={{ margin: 0, overflowWrap: 'anywhere' }}>{data?.customer.name ?? 'Cliente'}</h2>
            {data?.customer.cnpj && <small className="muted">CNPJ {formatCnpj(data.customer.cnpj)}</small>}
          </div>
          <button type="button" className="secondary sm" onClick={onClose} aria-label="Fechar">✕</button>
        </div>
        {error && <div className="error" role="alert">{error.message}</div>}
        {!data && !error && <p className="muted">Carregando…</p>}
        {data && <Body a={data} onSaved={() => { reload(); onSaved(); }} />}
      </div>
    </div>
  );
}

function Body({ a, onSaved }: { a: CreditAnalysis; onSaved: () => void }) {
  const { credit: c, metrics: m, concentration: k, negative } = a;
  const risk = concentrationRisk(k.pct_12m);
  return (
    <>
      {/* Crédito */}
      <section className="stack" aria-label="Crédito" style={{ gap: '.5rem' }}>
        <CreditBadge c={{ status: c.status, limit: c.limit_cents, available: c.available_cents }} />
        <div className="ca-grid">
          <Metric label="Limite" value={c.limit_cents === null ? 'Não definido' : brl(c.limit_cents)} />
          <Metric label="Usado (pedidos não recebidos)" value={brl(c.used_cents)} />
          <div className="ca-metric">
            <small className="muted">Disponível</small>
            <b className={c.available_cents !== null && c.available_cents < 0 ? 'credit-neg' : ''}>{c.available_cents === null ? '—' : brl(c.available_cents)}</b>
          </div>
        </div>
        {c.set_at && <small className="muted">Limite definido por {who(c.set_by_name)} em {dateBR(c.set_at)}.</small>}
      </section>

      {/* Saldo negativo explicado */}
      {negative && (
        <section className="ca-negative" role="status" aria-label="Por que o disponível está negativo">
          <b>Por que o disponível está negativo ({brl(negative.over_cents)} acima do crédito)</b>
          {negative.causes.length ? (
            <ul>{negative.causes.map((x, i) => <li key={i}>{causeText(x)}</li>)}</ul>
          ) : (
            <p style={{ margin: 0 }}>Os pedidos em aberto somam {brl(c.used_cents)}, acima do limite de {brl(c.limit_cents)}.</p>
          )}
        </section>
      )}

      {/* Métricas de compra (compras faturadas da Carteira) */}
      <section className="stack" aria-label="Compras do cliente" style={{ gap: '.5rem' }}>
        <h3 className="ca-h">Compras</h3>
        <div className="ca-grid">
          <Metric label="Faturamento total" value={brl(m.total_cents)} sub={`${m.purchases} compra${m.purchases === 1 ? '' : 's'}`} />
          <Metric label="Últimos 12 meses" value={brl(m.last_12m_cents)} />
          <Metric label="Maior venda" value={m.largest_cents === null ? '—' : brl(m.largest_cents)} sub={m.largest_on ? `em ${day(m.largest_on)}` : undefined} />
          <Metric label="Últimos 2 meses" value={brl(m.last_2m_cents)} sub={`${m.last_2m_count} compra${m.last_2m_count === 1 ? '' : 's'}`} />
          <Metric label="Ticket médio" value={m.ticket_avg_cents === null ? '—' : brl(m.ticket_avg_cents)} sub={m.ticket_3m_cents === null ? undefined : `3 meses: ${brl(m.ticket_3m_cents)}`} />
          <Metric label="Última compra" value={day(m.last_on)} sub={m.last_cents === null ? undefined : brl(m.last_cents)} />
        </div>
      </section>

      {/* Concentração */}
      <section className="stack" aria-label="Concentração no faturamento" style={{ gap: '.35rem' }}>
        <h3 className="ca-h">Concentração</h3>
        <div>
          <b>{pctBR(k.pct_12m)}</b> do faturamento da empresa nos últimos 12 meses
          <span className="muted"> · {pctBR(k.pct_total)} do total · curva {k.abc}</span>
        </div>
        <div className="ca-bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={k.pct_12m ?? 0} aria-label="Participação no faturamento de 12 meses">
          <span style={{ width: `${Math.min(100, k.pct_12m ?? 0)}%` }} />
        </div>
        <small className={risk.cls}>{risk.label}. Faturamento da empresa em 12 meses: {brl(k.company_12m_cents)}.</small>
      </section>

      {/* Histórico */}
      {a.history.length > 0 && (
        <section className="stack" aria-label="Histórico do crédito" style={{ gap: '.35rem' }}>
          <h3 className="ca-h">Histórico do crédito</h3>
          <ul className="ca-history">
            {a.history.map((h, i) => (
              <li key={i}>
                <span>{historyText(h)}</span>
                <small className="muted">{who(h.by_name)} · {dateBR(h.at)}</small>
              </li>
            ))}
          </ul>
        </section>
      )}

      <CreditForm a={a} onSaved={onSaved} />
      <Link className="btn secondary sm" style={{ alignSelf: 'flex-start' }} to={`/app/carteira/${a.customer.id}`}>Abrir a ficha do cliente →</Link>
    </>
  );
}

function CreditForm({ a, onSaved }: { a: CreditAnalysis; onSaved: () => void }) {
  const c = a.credit;
  const [value, setValue] = useState(c.limit_cents ? (c.limit_cents / 100).toFixed(2).replace('.', ',') : '');
  const save = useSubmit(async (cents: number) => {
    await api(`/gestao/customers/${a.customer.id}/credit`, { method: 'PUT', body: { creditCents: cents } });
    onSaved();
  });
  const cents = toCents(value);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (Number.isFinite(cents) && cents > 0) save.run(cents);
  };
  if (!a.canSetCredit) {
    return <p className="muted" style={{ margin: 0 }}>Seu cargo pode ver a análise, mas não definir o crédito. O administrador escolhe quem libera crédito em Organização › Gestão de acesso.</p>;
  }
  return (
    <form className="stack ca-form" onSubmit={submit}>
      <label className="stack" style={{ gap: '.25rem' }}>
        <span>Limite de crédito (R$)</span>
        <input inputMode="decimal" placeholder="Ex.: 10.000,00" value={value} onChange={(e) => setValue(e.target.value)} />
      </label>
      {Number.isFinite(cents) && cents > 0 && (
        <small className="muted">
          Disponível depois de salvar: {brl(cents - c.used_cents)}
          {cents < c.used_cents ? ' (os pedidos passam do crédito; o cliente paga o resto de outra forma, o pedido não trava)' : ''}
        </small>
      )}
      {save.error && <div className="error" role="alert">{save.error}</div>}
      <div className="row between wrap" style={{ gap: '.5rem' }}>
        <button type="button" className="secondary" disabled={save.busy}
          onClick={() => confirm(`Marcar "${a.customer.name}" como crédito não liberado (R$ 0)?`) && save.run(0)}>Não liberar crédito (R$ 0)</button>
        <button disabled={save.busy || !Number.isFinite(cents) || cents <= 0}>{save.busy ? 'Salvando…' : 'Liberar crédito'}</button>
      </div>
    </form>
  );
}
