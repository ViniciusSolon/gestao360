import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, brl, useApi, useSubmit } from '../../lib/api';
import { GESTAO_BASE } from '../menu';
import { dayBR } from '../financeiro';
import { TransferDialog } from './FluxoCaixa';
import type { PickOption } from '../FiltroPainel';

/**
 * Lever Gestão › Financeiro › Resgates: transferências entre contas (resgate de aplicação, depósito
 * do caixa no banco). Mudam o saldo de cada conta, não o total; não são receita nem despesa.
 */
interface Transfer {
  id: string; fromAccount: string; toAccount: string; amountCents: number; date: string; note: string | null;
  status: 'done' | 'canceled'; createdBy: string | null;
}
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const back = (n: number) => new Date(Date.parse(`${today()}T12:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

export function Resgates() {
  const [from, setFrom] = useState(back(90));
  const [to, setTo] = useState(today());
  const [creating, setCreating] = useState(false);
  const { data, error, reload } = useApi<{ canWrite: boolean; items: Transfer[] }>(`/gestao/fluxo-caixa/transferencias?from=${from}&to=${to}`);
  const accounts = (useApi<{ items: (PickOption & { kind: string })[] }>('/finance/options').data?.items ?? []).filter((o) => o.kind === 'account' && o.active);
  const cancel = useSubmit(async (id: string) => {
    if (!window.confirm('Cancelar esta transferência? Os saldos das duas contas voltam ao que eram (o registro fica).')) return;
    await api(`/gestao/fluxo-caixa/transferencias/${id}/cancelar`, { method: 'POST' });
    reload();
  });
  const done = data?.items.filter((x) => x.status === 'done') ?? [];
  return (
    <section className="stack fin fc" aria-labelledby="rg-title">
      <div className="page-head fin-head">
        <div>
          <small className="muted">Lever Gestão · Financeiro</small>
          <h1 id="rg-title" style={{ margin: 0 }}>Resgates e transferências</h1>
        </div>
        <div className="row dre-filters">
          <label className="dre-sel">De<input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></label>
          <label className="dre-sel">até<input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></label>
          {data?.canWrite && <button type="button" onClick={() => setCreating(true)}>Nova transferência</button>}
        </div>
      </div>
      <p className="muted dre-note">Mudam o saldo de cada conta, mas não o total, e não entram na DRE. Os saldos estão no <Link to={`${GESTAO_BASE}/financeiro/fluxo`}>Fluxo de caixa</Link>.</p>
      {error && <div className="error" role="alert">{error.status === 403 ? 'Seu perfil não vê o financeiro. O administrador libera em Organização › Gestão de acesso.' : error.message}</div>}
      {cancel.error && <div className="error" role="alert">{cancel.error}</div>}
      {!data && !error && <p className="muted">Carregando…</p>}
      {data && (data.items.length === 0 ? <div className="card"><p className="muted" style={{ margin: 0 }}>Nenhuma transferência no período.</p></div> : (
        <div className="card fc-card">
          <p className="muted dre-note">{done.length} transferência{done.length === 1 ? '' : 's'} · {brl(done.reduce((s, x) => s + x.amountCents, 0))} movimentados</p>
          <ul className="fc-items">
            {data.items.map((x) => (
              <li key={x.id} className={x.status === 'canceled' ? 'fc-canceled' : ''}>
                <span>
                  <b>{x.fromAccount} → {x.toAccount}</b>
                  <small className="muted">{[dayBR(x.date), x.note, x.createdBy, x.status === 'canceled' ? 'cancelada' : null].filter(Boolean).join(' · ')}</small>
                </span>
                <span className="row" style={{ gap: '.6rem' }}>
                  <b>{brl(x.amountCents)}</b>
                  {data.canWrite && x.status === 'done' && <button type="button" className="link-btn" disabled={cancel.busy} onClick={() => cancel.run(x.id)}>Cancelar</button>}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {creating && <TransferDialog accounts={accounts} onClose={() => setCreating(false)} onSaved={() => { setCreating(false); reload(); }} />}
    </section>
  );
}
