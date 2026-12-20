import { useState } from 'react';
import { Link } from 'react-router-dom';
import { brl, dateBR, formatCnpj, usePagedApi } from '../../lib/api';
import { LoadMore } from '../../lib/LoadMore';

interface Pedido {
  id: string; number: number; total_cents: string; decided_at: string | null; created_at: string;
  lead_id: string; lead_name: string; company: string | null; cnpj: string | null; owner_name: string | null;
}

/**
 * Pedidos: toda proposta aceita (ganha no funil) vira um pedido.
 * Por enquanto é a lista das propostas aceitas; o detalhe do pedido (fases, faturamento) vem depois.
 */
export function Pedidos() {
  const [q, setQ] = useState('');
  const [term, setTerm] = useState('');
  const rows = usePagedApi<Pedido>(`/proposals?status=accepted${term ? `&q=${encodeURIComponent(term)}` : ''}`);
  const list = rows.data ?? [];
  const total = list.reduce((a, p) => a + Number(p.total_cents), 0);
  return (
    <section className="stack" aria-labelledby="ped-title">
      <div className="row between wrap">
        <div>
          <small className="muted">Lever Gestão · Vendas</small>
          <h1 id="ped-title" style={{ margin: 0 }}>Pedidos</h1>
        </div>
        <form className="row" onSubmit={(e) => { e.preventDefault(); setTerm(q.trim()); }}>
          <input aria-label="Buscar por nome, empresa ou CNPJ" placeholder="Nome, empresa ou CNPJ" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 240 }} />
          <button className="secondary">Buscar</button>
        </form>
      </div>
      <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>Toda proposta aceita (arrastada para Ganho no funil ou marcada como aceita) vira um pedido aqui.</p>
      {rows.error && <div className="error" role="alert">{rows.error.message}</div>}
      <div className="table-wrap">
        <table className="pedidos">
          <thead>
            <tr><th>Data</th><th>Nº doc.</th><th>Nome / Razão social</th><th>Fase</th><th>Tipo</th><th>Status</th><th className="num">Valor</th></tr>
          </thead>
          <tbody>
            {list.map((p) => (
              <tr key={p.id}>
                <td>{dateBR(p.decided_at ?? p.created_at)}</td>
                <td><Link to={`/app/propostas/${p.id}`}>{p.number}</Link></td>
                <td>
                  <Link to={`/app/leads/${p.lead_id}`}>{p.company || p.lead_name}</Link>
                  {p.cnpj && <div className="muted" style={{ fontSize: '.78rem' }}>CNPJ {formatCnpj(p.cnpj)}</div>}
                </td>
                <td><span className="badge sent">Aguardando análise</span></td>
                <td>Pedido</td>
                <td><span className="badge draft">Pendente</span></td>
                <td className="num">{brl(p.total_cents)}</td>
              </tr>
            ))}
            {!rows.loading && !list.length && <tr><td colSpan={7} className="muted">Nenhum pedido ainda. Quando uma proposta for aceita, ela aparece aqui.</td></tr>}
            {rows.loading && !rows.data && <tr><td colSpan={7} className="muted">Carregando…</td></tr>}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={6}>{list.length} registro{list.length === 1 ? '' : 's'}{rows.hasMore ? ' (há mais)' : ''}</td>
              <td className="num"><b>Total: {brl(total)}</b></td>
            </tr>
          </tfoot>
        </table>
      </div>
      <LoadMore p={rows} shown={list.length} noun="pedidos" />
    </section>
  );
}
