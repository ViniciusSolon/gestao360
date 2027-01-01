import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { brl, formatCnpj, useApi } from '../../lib/api';
import { CreditBadge, type CreditStatus } from '../credito';
import { CreditAnalysisDialog } from '../credito-analise';

interface Cliente {
  id: string; name: string; cnpj: string | null; email: string | null; phone: string | null; created_at: string;
  owner_name: string | null; contact_name: string | null; orders: number;
  credit_status: CreditStatus; credit_limit_cents: number | null; credit_used_cents: number; credit_available_cents: number | null;
  credit_set_at: string | null; credit_set_by_name: string | null; overdue_count: number;
}
interface Resp { canSetCredit: boolean; customers: Cliente[] }

/**
 * Lever Gestão › Cadastros › Clientes. Todo lead que vira pedido entra aqui com os dados dele
 * (é o mesmo cliente da Carteira do CRM). Aqui o financeiro define o crédito de cada cliente.
 */
export function Clientes() {
  const [params, setParams] = useSearchParams();
  const focus = params.get('c');
  const [q, setQ] = useState('');
  const [term, setTerm] = useState('');
  const { data, error, reload } = useApi<Resp>(`/gestao/customers${term ? `?q=${encodeURIComponent(term)}` : ''}`);
  const [editing, setEditing] = useState<Cliente | null>(null);

  // Veio do pedido ("Definir crédito"): abre o cliente direto
  useEffect(() => {
    if (!focus || !data) return;
    const c = data.customers.find((x) => x.id === focus);
    if (c) {
      setEditing(c);
      document.getElementById(`cli-${c.id}`)?.scrollIntoView({ block: 'center' });
    }
  }, [focus, data]);
  const close = () => { setEditing(null); if (focus) { params.delete('c'); setParams(params, { replace: true }); } };

  const pend = data?.customers.filter((c) => c.credit_status === 'undefined' && c.orders > 0).length ?? 0;

  return (
    <section className="stack" aria-labelledby="cli-title">
      <div className="row between wrap">
        <div>
          <small className="muted">Lever Gestão · Cadastros</small>
          <h1 id="cli-title" style={{ margin: 0 }}>Clientes</h1>
        </div>
        <form className="row" onSubmit={(e) => { e.preventDefault(); setTerm(q.trim()); }}>
          <input aria-label="Buscar cliente por nome, e-mail ou CNPJ" placeholder="Nome, e-mail ou CNPJ" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 230 }} />
          <button className="secondary">Buscar</button>
        </form>
      </div>
      <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>
        Todo lead que vira pedido entra aqui com os dados dele (é o mesmo cliente da Carteira). O pedido só passa da primeira
        fase depois que o crédito do cliente for definido; pode ser R$ 0 (crédito não liberado). Os pedidos do cliente usam o crédito
        e o que é recebido em Financeiro › Receitas volta para o disponível.
      </p>
      {pend > 0 && <div className="info-box" role="status">⚠ {pend} cliente{pend === 1 ? '' : 's'} com pedido aguardando a definição do crédito.</div>}
      {data && !data.canSetCredit && (
        <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>
          Seu cargo pode ver o crédito, mas não definir. O administrador escolhe quem libera crédito em Organização › Gestão de acesso.
        </p>
      )}
      {error && <div className="error" role="alert">{error.message}</div>}
      <div className="table-wrap">
        <table className="pedidos rtable">
          <thead>
            <tr><th>Cliente</th><th>Contato</th><th>Responsável</th><th className="num">Pedidos</th><th>Crédito</th><th className="num">Usado</th><th className="num">Disponível</th><th /></tr>
          </thead>
          <tbody>
            {data?.customers.map((c) => (
              <tr key={c.id} id={`cli-${c.id}`} className={focus === c.id ? 'row-focus' : ''}>
                <td className="cell-main">
                  <Link to={`/app/carteira/${c.id}`}>{c.name}</Link>
                  {c.cnpj && <div className="muted" style={{ fontSize: '.78rem' }}>CNPJ {formatCnpj(c.cnpj)}</div>}
                  {c.overdue_count > 0 && <div><span className="badge rec-overdue">⚠ Em atraso · {c.overdue_count} parcela{c.overdue_count === 1 ? '' : 's'}</span></div>}
                </td>
                <td data-label="Contato" className="cell-wide" style={{ fontSize: '.85rem' }}>
                  {c.contact_name && <div>{c.contact_name}</div>}
                  {c.email && <div className="muted">{c.email}</div>}
                  {c.phone && <div className="muted">{c.phone}</div>}
                </td>
                <td data-label="Responsável">{c.owner_name ?? <span className="muted">sem responsável</span>}</td>
                <td className="num" data-label="Pedidos">{c.orders}</td>
                <td data-label="Crédito"><CreditBadge c={{ status: c.credit_status, limit: c.credit_limit_cents, available: c.credit_available_cents }} compact /></td>
                <td className="num" data-label="Usado">{brl(c.credit_used_cents)}</td>
                <td data-label="Disponível" className={`num ${c.credit_available_cents !== null && c.credit_available_cents < 0 ? 'credit-neg' : ''}`}>
                  {c.credit_available_cents === null ? '—' : brl(c.credit_available_cents)}
                  {c.credit_available_cents !== null && c.credit_available_cents < 0 && (
                    <div><button type="button" className="link-btn" onClick={() => setEditing(c)}>Por quê?</button></div>
                  )}
                </td>
                <td className="cell-wide">
                  <div className="row wrap" style={{ gap: '.35rem' }}>
                    <button type="button" className={c.credit_status === 'undefined' ? 'sm' : 'secondary sm'} onClick={() => setEditing(c)}>
                      {c.credit_status === 'undefined' ? 'Definir crédito' : 'Análise de crédito'}
                    </button>
                    <Link className="btn secondary sm" to={`/app/carteira/${c.id}`} aria-label={`Abrir a ficha de ${c.name}`}>Ficha →</Link>
                  </div>
                </td>
              </tr>
            ))}
            {data && !data.customers.length && <tr><td colSpan={8} className="muted">Nenhum cliente ainda. Quando uma proposta for aceita, o cliente aparece aqui.</td></tr>}
            {!data && !error && <tr><td colSpan={8} className="muted">Carregando…</td></tr>}
          </tbody>
        </table>
      </div>
      {editing && <CreditAnalysisDialog customerId={editing.id} onClose={close} onSaved={reload} />}
    </section>
  );
}
