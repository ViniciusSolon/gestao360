import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, brl, useApi, useSubmit } from '../../lib/api';
import { PayDialog, SITUATION_LABEL, SituationBadge, dayBR, type Parcela, type ReceivablesResp, type Situation } from '../receitas';

interface Filtros { customerId: string; situation: '' | Situation; from: string; to: string }
const EMPTY: Filtros = { customerId: '', situation: '', from: '', to: '' };

/**
 * Lever Gestão › Financeiro › Receitas: parcelas a receber dos pedidos, com filtros (cliente,
 * situação, período de vencimento), totais e baixa manual. Vencida = em aberto com vencimento
 * antes de hoje (calculado pelo servidor). Cor sempre acompanhada de texto.
 */
export function Receitas() {
  const [f, setF] = useState<Filtros>(EMPTY);
  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][]).toString();
  const { data, error, reload } = useApi<ReceivablesResp>(`/receivables${qs ? `?${qs}` : ''}`);
  const customers = useApi<{ id: string; name: string }[]>('/receivables/customers');
  const [paying, setPaying] = useState<Parcela | null>(null);
  const cancel = useSubmit(async (p: Parcela) => {
    if (!confirm(`Cancelar o saldo de ${brl(p.open_cents)} da parcela ${p.number}/${p.installments} (${p.customer_name})? O que já foi pago continua registrado.`)) return;
    await api(`/receivables/${p.id}/cancel`, { method: 'POST' });
    reload();
  });
  const set = (k: keyof Filtros, v: string) => setF((x) => ({ ...x, [k]: v }));
  const rows = data?.rows ?? [];
  const sum = (k: 'amount_cents' | 'paid_cents' | 'open_cents') => rows.reduce((a, r) => a + r[k], 0);
  const t = data?.totals;

  return (
    <section className="stack" aria-labelledby="rec-title">
      <div>
        <small className="muted">Lever Gestão · Financeiro</small>
        <h1 id="rec-title" style={{ margin: 0 }}>Receitas</h1>
      </div>
      <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>
        Parcelas a receber dos pedidos. Gere as parcelas em Vendas › Pedidos (botão “Gerar parcelas”) e dê baixa aqui quando o cliente pagar.
      </p>

      <div className="rec-kpis" role="group" aria-label="Totais">
        <div className="card kpi"><div className="label">A receber</div><div className="value">{t ? brl(t.open_cents) : '—'}</div><div className="origin">em aberto, ainda no prazo</div></div>
        <div className={`card kpi ${t?.overdue_cents ? 'rec-kpi-overdue' : ''}`}>
          <div className="label">Vencido</div><div className="value">{t ? brl(t.overdue_cents) : '—'}</div>
          <div className="origin">{t ? `${t.overdue_count} parcela${t.overdue_count === 1 ? '' : 's'} em atraso` : ''}</div>
        </div>
        <div className="card kpi rec-kpi-paid"><div className="label">Recebido no mês</div><div className="value">{t ? brl(t.received_month_cents) : '—'}</div><div className="origin">baixas com data neste mês</div></div>
      </div>

      <form className="rec-filters" onSubmit={(e) => e.preventDefault()} aria-label="Filtros">
        <label><span>Cliente</span>
          <select value={f.customerId} onChange={(e) => set('customerId', e.target.value)}>
            <option value="">Todos</option>
            {customers.data?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <label><span>Situação</span>
          <select value={f.situation} onChange={(e) => set('situation', e.target.value)}>
            <option value="">Todas</option>
            {(['open', 'overdue', 'paid', 'canceled'] as Situation[]).map((s) => <option key={s} value={s}>{SITUATION_LABEL[s]}</option>)}
          </select>
        </label>
        <label><span>Vencimento de</span><input type="date" value={f.from} onChange={(e) => set('from', e.target.value)} /></label>
        <label><span>até</span><input type="date" value={f.to} min={f.from || undefined} onChange={(e) => set('to', e.target.value)} /></label>
        {qs && <button type="button" className="secondary" onClick={() => setF(EMPTY)}>Limpar</button>}
      </form>

      {data && !data.canSettle && (
        <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>Seu cargo pode ver as receitas, mas não dar baixa. O administrador libera em Organização › Gestão de acesso.</p>
      )}
      {error && <div className="error" role="alert">{error.message}</div>}
      {cancel.error && <div className="error" role="alert">{cancel.error}</div>}

      <div className="table-wrap">
        <table className="pedidos rtable rec-table">
          <thead>
            <tr><th>Vencimento</th><th>Cliente</th><th>Pedido</th><th>Parcela</th><th className="num">Valor</th><th className="num">Pago</th><th className="num">Saldo</th><th>Situação</th><th /></tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id} className={`rec-tr rec-tr-${p.situation}`}>
                <td data-label="Vencimento" className="rec-due">{dayBR(p.due_date)}</td>
                <td className="cell-main"><Link to={`/app/carteira/${p.customer_id}`}>{p.customer_name}</Link></td>
                <td data-label="Pedido"><Link to={`/app/propostas/${p.proposal_id}`}>nº {p.order_number}</Link></td>
                <td data-label="Parcela">{p.number}/{p.installments}</td>
                <td data-label="Valor" className="num">{brl(p.amount_cents)}</td>
                <td data-label="Pago" className="num">{p.paid_cents ? <>{brl(p.paid_cents)}{p.paid_on && <small className="muted cell-sub">em {dayBR(p.paid_on)}</small>}</> : '—'}</td>
                <td data-label="Saldo" className="num"><b>{p.status === 'open' ? brl(p.open_cents) : '—'}</b></td>
                <td data-label="Situação"><SituationBadge p={p} /></td>
                <td className="cell-wide">
                  {data?.canSettle && p.status === 'open' && (
                    <span className="row" style={{ gap: '.3rem', flexWrap: 'nowrap' }}>
                      <button type="button" className="sm" onClick={() => setPaying(p)}>Dar baixa</button>
                      <button type="button" className="secondary sm" disabled={cancel.busy} onClick={() => cancel.run(p)}>Cancelar</button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
            {data && !rows.length && <tr><td colSpan={9} className="muted">{qs ? 'Nenhuma parcela com esses filtros.' : 'Nenhuma parcela ainda. Gere as parcelas de um pedido em Vendas › Pedidos.'}</td></tr>}
            {!data && !error && <tr><td colSpan={9} className="muted">Carregando…</td></tr>}
          </tbody>
          {rows.length > 0 && (
            <tfoot>
              <tr>
                <td colSpan={4}>{rows.length} parcela{rows.length === 1 ? '' : 's'}{rows.length >= 500 ? ' (mostrando as 500 primeiras)' : ''}</td>
                <td className="num rec-foot-extra"><b>{brl(sum('amount_cents'))}</b></td>
                <td className="num rec-foot-extra">{brl(sum('paid_cents'))}</td>
                <td className="num"><b>Saldo: {brl(sum('open_cents'))}</b></td>
                <td colSpan={2} className="rec-foot-extra" />
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {paying && data && <PayDialog p={paying} today={data.today} onClose={() => setPaying(null)} onSaved={() => { setPaying(null); reload(); customers.reload(); }} />}
    </section>
  );
}
