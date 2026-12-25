import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, brl, can, dateBR, formatCnpj, useApi, usePagedApi, useSubmit } from '../../lib/api';
import { LoadMore } from '../../lib/LoadMore';
import { useSession } from '../../lib/session';
import { WaButton } from '../../lib/whatsapp';
import { StageAge } from '../../lib/StageAge';
import { CreditBadge, CreditButton, type CreditStatus } from '../credito';
import { OrderReceivablesDialog, ParcelasButton } from '../receitas';

interface Fase { id: string; name: string; position: number }
interface Pedido {
  id: string; stage_id: string | null; stage_name: string | null; created_at: string;
  proposal_id: string; number: number; total_cents: string; decided_at: string | null;
  lead_id: string; lead_name: string; company: string | null; cnpj: string | null; phone: string | null; owner_name: string | null;
  customer_id: string | null; credit_status: CreditStatus; credit_limit_cents: number | null; credit_available_cents: number | null;
  payment_terms: string | null; receivables_count: number; receivables_overdue: number;
  stage_entered_at: string;
}
const creditOf = (p: Pedido) => ({ status: p.credit_status, limit: p.credit_limit_cents, available: p.credit_available_cents });

type View = 'lista' | 'kanban';
const VIEW_KEY = 'lever.pedidos.view';
const savedView = (): View => {
  try { return localStorage.getItem(VIEW_KEY) === 'kanban' ? 'kanban' : 'lista'; } catch { return 'lista'; }
};

/**
 * Pedidos: toda proposta aceita (ganha no funil) vira um pedido, que anda pelas fases que a
 * empresa cadastra aqui. Sem fases cadastradas, a tela mostra só o aviso para cadastrar.
 */
export function Pedidos() {
  const { me } = useSession();
  const isAdmin = can(me.user.role, 'admin');
  const fases = useApi<Fase[]>('/order-stages');
  const [view, setViewState] = useState<View>(savedView);
  const [editing, setEditing] = useState(false);
  const [q, setQ] = useState('');
  const [term, setTerm] = useState('');
  const [parcelas, setParcelas] = useState<Pedido | null>(null);
  const ready = !!fases.data?.length;
  const rows = usePagedApi<Pedido>(ready ? `/orders${term ? `?q=${encodeURIComponent(term)}` : ''}` : null);
  const setView = (v: View) => { setViewState(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* sem armazenamento */ } };

  if (fases.error) return <div className="error" role="alert">{fases.error.message}</div>;
  if (!fases.data) return <div className="muted">Carregando…</div>;

  const onFasesChanged = () => { fases.reload(); rows.reload(); };
  const openParcelas = (p: Pedido) => setParcelas(p);

  return (
    <section className="stack" aria-labelledby="ped-title">
      <div className="row between wrap">
        <div>
          <small className="muted">Lever Gestão · Vendas</small>
          <h1 id="ped-title" style={{ margin: 0 }}>Pedidos</h1>
        </div>
        {ready && (
          <div className="row wrap">
            <div className="seg" role="group" aria-label="Visão">
              <button type="button" className={view === 'lista' ? 'on' : ''} aria-pressed={view === 'lista'} onClick={() => setView('lista')}>☰ Lista</button>
              <button type="button" className={view === 'kanban' ? 'on' : ''} aria-pressed={view === 'kanban'} onClick={() => setView('kanban')}>▦ Kanban</button>
            </div>
            <form className="row" onSubmit={(e) => { e.preventDefault(); setTerm(q.trim()); }}>
              <input aria-label="Buscar por nome, empresa, CNPJ ou número" placeholder="Nome, CNPJ ou nº" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 230 }} />
              <button className="secondary">Buscar</button>
            </form>
            {isAdmin && <button type="button" className="secondary" onClick={() => setEditing(true)}>⚙ Fases</button>}
          </div>
        )}
      </div>

      {!ready ? (
        <div className="card stack aviso-fases" role="status">
          <h2 style={{ margin: 0 }}>⚠️ Cadastre as fases do pedido para ver seus pedidos</h2>
          <p style={{ margin: 0 }}>
            Toda proposta aceita vira um pedido. Antes de ver os pedidos, cadastre as <b>fases do negócio</b>: são as colunas
            do kanban de pedidos (ex.: Aguardando análise → Em separação → Faturado → Entregue).
          </p>
          {isAdmin
            ? <FasesEditor fases={fases.data} onChanged={onFasesChanged} />
            : <p className="muted" style={{ margin: 0 }}>Peça a um administrador da empresa para cadastrar as fases.</p>}
        </div>
      ) : (
        <>
          <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>Toda proposta aceita (arrastada para Ganho no funil ou marcada como aceita) vira um pedido aqui.</p>
          {rows.error && <div className="error" role="alert">{rows.error.message}</div>}
          {view === 'lista'
            ? <Lista rows={rows.data} loading={rows.loading} hasMore={rows.hasMore} first={fases.data[0]} onParcelas={openParcelas} />
            : <Kanban fases={fases.data} rows={rows.data ?? []} onMoved={rows.reload} onParcelas={openParcelas} />}
          <LoadMore p={rows} shown={rows.data?.length ?? 0} noun="pedidos" />
        </>
      )}

      {parcelas && (
        <OrderReceivablesDialog
          order={{ id: parcelas.id, number: parcelas.number, total_cents: parcelas.total_cents, name: parcelas.company || parcelas.lead_name, payment_terms: parcelas.payment_terms, date: parcelas.decided_at ?? parcelas.created_at }}
          onClose={(changed) => { setParcelas(null); if (changed) rows.reload(); }} />
      )}

      {editing && (
        <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="fases-title" onClick={() => setEditing(false)}>
          <div className="card modal stack" onClick={(e) => e.stopPropagation()}>
            <h2 id="fases-title" style={{ margin: 0 }}>⚙ Fases do pedido</h2>
            <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>São as colunas do kanban de pedidos. Pedido novo entra na primeira fase.</p>
            <FasesEditor fases={fases.data} onChanged={onFasesChanged} />
            <div className="row"><button type="button" className="secondary" onClick={() => setEditing(false)}>Fechar</button></div>
          </div>
        </div>
      )}
    </section>
  );
}

/** Cadastro das fases: criar, renomear, mudar a ordem e excluir (só administrador). */
function FasesEditor({ fases, onChanged }: { fases: Fase[]; onChanged: () => void }) {
  const [name, setName] = useState('');
  const act = useSubmit(async (fn: () => Promise<unknown>) => { await fn(); onChanged(); });
  const add = (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n) return;
    act.run(async () => { await api('/order-stages', { method: 'POST', body: { name: n } }); setName(''); });
  };
  const move = (i: number, d: -1 | 1) => {
    const ids = fases.map((f) => f.id);
    [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
    act.run(() => api('/order-stages/order', { method: 'PUT', body: { ids } }));
  };
  const rename = (f: Fase) => {
    const n = prompt('Novo nome da fase:', f.name)?.trim();
    if (n && n !== f.name) act.run(() => api(`/order-stages/${f.id}`, { method: 'PATCH', body: { name: n } }));
  };
  const remove = (f: Fase) => {
    if (confirm(`Excluir a fase "${f.name}"? (só funciona se não houver pedidos nela)`)) act.run(() => api(`/order-stages/${f.id}`, { method: 'DELETE' }));
  };
  return (
    <div className="stack" style={{ gap: '.4rem' }}>
      {fases.length > 0 && (
        <ol className="fases-list">
          {fases.map((f, i) => (
            <li key={f.id} className="row between">
              <span><span className="muted">{i + 1}.</span> {f.name}</span>
              <span className="row" style={{ gap: '.2rem' }}>
                <button type="button" className="icon-btn" aria-label={`Subir ${f.name}`} disabled={act.busy || i === 0} onClick={() => move(i, -1)}>↑</button>
                <button type="button" className="icon-btn" aria-label={`Descer ${f.name}`} disabled={act.busy || i === fases.length - 1} onClick={() => move(i, 1)}>↓</button>
                <button type="button" className="icon-btn" aria-label={`Renomear ${f.name}`} disabled={act.busy} onClick={() => rename(f)}>✎</button>
                <button type="button" className="icon-btn" aria-label={`Excluir ${f.name}`} disabled={act.busy} onClick={() => remove(f)}>×</button>
              </span>
            </li>
          ))}
        </ol>
      )}
      <form className="row" onSubmit={add}>
        <input aria-label="Nome da nova fase" placeholder={fases.length ? 'Nova fase' : 'Ex.: Aguardando análise'} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        <button disabled={act.busy || !name.trim()}>+ Adicionar fase</button>
      </form>
      {act.error && <div className="error" role="alert">{act.error}</div>}
    </div>
  );
}

function Lista({ rows, loading, hasMore, first, onParcelas }: { rows: Pedido[] | null; loading: boolean; hasMore: boolean; first: Fase; onParcelas: (p: Pedido) => void }) {
  const list = rows ?? [];
  const total = list.reduce((a, p) => a + Number(p.total_cents), 0);
  return (
    <div className="table-wrap">
      <table className="pedidos rtable">
        <thead>
          <tr><th>Data</th><th>Nº doc.</th><th>Nome / Razão social</th><th>Fase</th><th>Crédito</th><th>Parcelas</th><th>Status</th><th className="num">Valor</th></tr>
        </thead>
        <tbody>
          {list.map((p) => (
            <tr key={p.id}>
              <td data-label="Data">{dateBR(p.decided_at ?? p.created_at)}</td>
              <td className="cell-kicker"><Link to={`/app/propostas/${p.proposal_id}`}>{p.number}</Link></td>
              <td className="cell-main">
                <Link to={`/app/leads/${p.lead_id}`}>{p.company || p.lead_name}</Link>
                {p.cnpj && <div className="muted" style={{ fontSize: '.78rem' }}>CNPJ {formatCnpj(p.cnpj)}</div>}
                {p.customer_id && <div style={{ fontSize: '.8rem' }}><Link to={`/app/carteira/${p.customer_id}?aba=pedidos`}>Ficha do cliente →</Link></div>}
              </td>
              <td data-label="Fase"><span className="badge sent">{p.stage_name ?? first.name}</span></td>
              <td data-label="Crédito" className="cell-wide">
                <div className="row wrap" style={{ gap: '.35rem' }}>
                  <CreditBadge c={creditOf(p)} />
                  <CreditButton orderId={p.id} customerId={p.customer_id} status={p.credit_status} />
                </div>
              </td>
              <td data-label="Parcelas"><ParcelasButton count={p.receivables_count} overdue={p.receivables_overdue} onClick={() => onParcelas(p)} /></td>
              <td data-label="Status"><span className="badge draft">Pendente</span></td>
              <td className="num cell-total">{brl(p.total_cents)}</td>
            </tr>
          ))}
          {!loading && !list.length && <tr><td colSpan={8} className="muted">Nenhum pedido ainda. Quando uma proposta for aceita, ela aparece aqui.</td></tr>}
          {loading && !rows && <tr><td colSpan={8} className="muted">Carregando…</td></tr>}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={7}>{list.length} registro{list.length === 1 ? '' : 's'}{hasMore ? ' (há mais)' : ''}</td>
            <td className="num"><b>Total: {brl(total)}</b></td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/** Kanban de pedidos: uma coluna por fase; arrastar o card muda a fase. Pedido sem fase fica na primeira. */
function Kanban({ fases, rows, onMoved, onParcelas }: { fases: Fase[]; rows: Pedido[]; onMoved: () => void; onParcelas: (p: Pedido) => void }) {
  const [over, setOver] = useState<string | null>(null);
  const [local, setLocal] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const stageOf = (p: Pedido) => local[p.id] ?? p.stage_id ?? fases[0].id;
  const move = async (orderId: string, stageId: string) => {
    const p = rows.find((x) => x.id === orderId);
    if (!p || stageOf(p) === stageId) return;
    setLocal((m) => ({ ...m, [orderId]: stageId }));
    try {
      await api(`/orders/${orderId}/stage`, { method: 'POST', body: { stageId } });
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
    setLocal((m) => { const n = { ...m }; delete n[orderId]; return n; });
    onMoved();
  };
  return (
    <>
      {err && <div className="error" role="alert">{err}</div>}
      <div className="kanban">
        {fases.map((f) => {
          const items = rows.filter((p) => stageOf(p) === f.id);
          const total = items.reduce((a, p) => a + Number(p.total_cents), 0);
          return (
            <div key={f.id} className={`col ${over === f.id ? 'over' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setOver(f.id); }}
              onDragLeave={() => setOver(null)}
              onDrop={(e) => { setOver(null); move(e.dataTransfer.getData('text/order'), f.id); }}>
              <h3>
                <span>{f.name} <span className="muted">({items.length})</span></span>
                <span className="muted">{brl(total)}</span>
              </h3>
              {items.map((p) => (
                <div key={p.id} className="lead order-card" data-id={p.id} draggable onDragStart={(e) => e.dataTransfer.setData('text/order', p.id)}>
                  <div className="row between">
                    <Link to={`/app/propostas/${p.proposal_id}`} className="t" draggable={false}>🧾 Pedido nº {p.number}</Link>
                    <span className="s">{dateBR(p.decided_at ?? p.created_at)}</span>
                  </div>
                  <div className="pc-total">{brl(p.total_cents)}</div>
                  <Link to={`/app/leads/${p.lead_id}`} className="s" draggable={false}>{p.company || p.lead_name}</Link>
                  {p.cnpj && <div className="s cnpj">CNPJ {formatCnpj(p.cnpj)}</div>}
                  <div className="s">{p.owner_name ?? 'sem responsável'}</div>
                  <div className="order-credit">
                    {p.credit_status !== 'undefined' && <CreditBadge c={creditOf(p)} />}
                    <div className="order-credit-actions">
                      <CreditButton orderId={p.id} customerId={p.customer_id} status={p.credit_status} card />
                      {p.customer_id && (
                        <Link to={`/app/carteira/${p.customer_id}?aba=pedidos`} className="credit-cta ficha-link" draggable={false}
                          aria-label={`Ficha do cliente ${p.company || p.lead_name}`}>Ficha</Link>
                      )}
                    </div>
                    <div className="order-parcelas">
                      <ParcelasButton count={p.receivables_count} overdue={p.receivables_overdue} onClick={() => onParcelas(p)} />
                    </div>
                  </div>
                  <div className="lead-actions">
                    <Link to={`/app/propostas/${p.proposal_id}`} className="lead-open" aria-label={`Abrir pedido nº ${p.number}`} draggable={false}>Abrir →</Link>
                    <StageAge at={p.stage_entered_at} />
                    <WaButton phone={p.phone} name={p.lead_name} leadId={p.lead_id} compact className="card-wa" />
                  </div>
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </>
  );
}
