import { WaButton } from '../lib/whatsapp';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, brl, can, dateTimeBR, formatCnpj, maskCnpj, toCents, useApi, useSubmit } from '../lib/api';
import { useSession } from '../lib/session';
import { CLIENTES_PATH, CreditBadge } from '../gestao/credito';
import { RiskPanel, type PaymentRiskFull } from '../gestao/risco';
import { ParcelaList, RECEITAS_PATH, type Parcela } from '../gestao/receitas';
import { Contatos, EnderecoCard, ExpandBtn, ItensLista, PedidosLista, PropostasLista, enderecoTexto, type Ficha, type PropostaFicha } from './FichaCliente';

/* ---------------------------------------------------------------- tipos */

export type CycleStatus = 'nunca_comprou' | 'em_dia' | 'a_vencer' | 'atrasado' | 'inativo';
type Band = 'ate29' | 'd30' | 'd60' | 'd90' | null;
export interface Customer {
  id: string; name: string; cnpj: string | null; email: string | null; phone: string | null;
  owner_id: string | null; owner_name: string | null; cycle_days: number; abc: 'A' | 'B' | 'C'; abc_manual: string | null;
  delay_reason: string | null; delay_note: string | null;
  last_on: string | null; last_cents: number | null; ticket_3m: number | null; purchases: number;
  next_action_id: string | null; next_action_title: string | null; next_action_at: string | null;
  nextOn: string | null; daysToNext: number | null; idleDays: number | null; status: CycleStatus; band: Band;
}

export const STATUS_LABEL: Record<CycleStatus, string> = {
  nunca_comprou: 'Nunca comprou', em_dia: 'Em dia', a_vencer: 'A vencer', atrasado: 'Em risco', inativo: 'Inativo (90+)',
};
const BAND_LABEL: Record<string, string> = { ate29: 'Até 29 dias', d30: '30–59 dias', d60: '60–89 dias', d90: '90+ dias' };
export const REASONS: Record<string, string> = {
  estoque: 'Estoque cheio', preco: 'Preço', prazo: 'Prazo de entrega', concorrente: 'Comprou de outro',
  financeiro: 'Problema financeiro', insatisfacao: 'Insatisfação', outro: 'Outro',
};
const SOURCE_LABEL: Record<string, string> = { proposal: 'Proposta aceita', manual: 'Registro manual', import: 'Planilha do ERP', lead: 'Lead ganho' };

/** "2026-12-31" → "31/12/2026" (sem passar por Date: evita voltar um dia no fuso). */
export const dBR = (iso: string | null | undefined) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '—');
const todayISO = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);

function cycleText(c: Customer) {
  if (c.daysToNext === null) return '';
  if (c.status === 'inativo') return `${c.idleDays} dias sem comprar`;
  if (c.daysToNext > 0) return `faltam ${c.daysToNext} dia(s)`;
  if (c.daysToNext === 0) return 'vence hoje';
  return `${-c.daysToNext} dia(s) de atraso`;
}

export function StatusBadge({ c }: { c: Pick<Customer, 'status'> }) {
  return <span className={`badge cart-${c.status}`}>{STATUS_LABEL[c.status]}</span>;
}

/* ---------------------------------------------------------------- lista */

const FILTERS: { key: string; label: string; test: (c: Customer) => boolean; help: string }[] = [
  { key: 'todos', label: 'Todos', test: () => true, help: '' },
  { key: 'd30', label: '30 dias sem comprar', test: (c) => c.band === 'd30', help: 'Perdeu o ciclo mensal, mas ainda é cliente ativo. Contato direto em até 24 h e registre o motivo. É a lista de dinheiro esquecido: abra toda manhã.' },
  { key: 'a_vencer', label: 'A vencer (7 dias)', test: (c) => c.status === 'a_vencer', help: 'Próxima compra prevista em até 7 dias: revise o histórico e faça o primeiro contato do ciclo.' },
  { key: 'atrasado', label: 'Em risco', test: (c) => c.status === 'atrasado', help: 'Passou da data prevista e não comprou: contato direto no mesmo dia e motivo registrado.' },
  { key: 'd60', label: '60 dias', test: (c) => c.band === 'd60', help: 'Risco alto: perdeu dois ciclos. Ligação (não só mensagem) com oferta de reativação. O gestor revisa toda semana.' },
  { key: 'd90', label: '90+ (inativos)', test: (c) => c.band === 'd90', help: 'Fora da carteira ativa: campanha de reativação em 3 toques ao longo de 15 dias. Sem resposta, o gestor devolve para a base.' },
  { key: 'sem_acao', label: 'Sem próxima ação', test: (c) => !!c.owner_id && c.status !== 'inativo' && c.status !== 'nunca_comprou' && !c.next_action_at, help: 'Regra de ouro: nenhum cliente da carteira fica sem próxima ação com data. Meta: zero.' },
  { key: 'em_dia', label: 'Em dia', test: (c) => c.status === 'em_dia', help: 'Comprou e está longe do vencimento: pós-venda e base.' },
  { key: 'nunca', label: 'Nunca comprou', test: (c) => c.status === 'nunca_comprou', help: 'Cadastrado sem compra registrada. Registre a última compra para o ciclo começar a contar.' },
];

export function CarteiraList() {
  const { me } = useSession();
  const isMgr = can(me.user.role, 'manager');
  const [sp, setSp] = useSearchParams();
  const filter = sp.get('f') ?? 'todos';
  const ownerId = sp.get('dono') ?? '';
  const abc = sp.get('abc') ?? '';
  const [q, setQ] = useState('');
  const [qd, setQd] = useState('');
  const [creating, setCreating] = useState(false);
  useEffect(() => { const t = setTimeout(() => setQd(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  const qs = new URLSearchParams(Object.entries({ q: qd, ...(ownerId === 'none' ? { unowned: 'true' } : { ownerId }) }).filter(([, v]) => v)).toString();
  const { data, loading, reload } = useApi<Customer[]>(`/carteira/customers?${qs}`);
  const users = useApi<any[]>(isMgr ? '/users' : null);
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };

  const base = useMemo(() => (data ?? []).filter((c) => !abc || c.abc === abc), [data, abc]);
  const counts = useMemo(() => Object.fromEntries(FILTERS.map((f) => [f.key, base.filter(f.test).length])), [base]);
  const current = FILTERS.find((f) => f.key === filter) ?? FILTERS[0];
  const rows = base.filter(current.test).sort((a, b) => (a.daysToNext ?? 9999) - (b.daysToNext ?? 9999));

  return (
    <div>
      <div className="row between">
        <div>
          <h1 style={{ marginBottom: '.2rem' }}>Carteira</h1>
          <small className="muted">{isMgr ? 'Base de clientes da empresa: um cliente, um dono.' : 'Seus clientes. Carteira primeiro, prospecção depois.'}</small>
        </div>
        <button onClick={() => setCreating(true)}>+ Novo cliente</button>
      </div>
      <div className="cart-chips" role="tablist" aria-label="Filtro da carteira">
        {FILTERS.map((f) => (
          <button key={f.key} type="button" role="tab" aria-selected={filter === f.key} className={filter === f.key ? 'on' : ''} onClick={() => set('f', f.key === 'todos' ? '' : f.key)}>
            {f.label} <span className="n">{counts[f.key] ?? 0}</span>
          </button>
        ))}
      </div>
      {current.help && <p className="muted cart-help">{current.help}</p>}
      <div className="filters-bar">
        <input type="search" placeholder="Nome, e-mail ou CNPJ" aria-label="Buscar cliente" value={q} onChange={(e) => setQ(e.target.value)} />
        <select aria-label="Curva ABC" value={abc} onChange={(e) => set('abc', e.target.value)}>
          <option value="">Curvas A, B e C</option>
          <option value="A">Curva A</option><option value="B">Curva B</option><option value="C">Curva C</option>
        </select>
        {isMgr && (
          <select aria-label="Dono da carteira" value={ownerId} onChange={(e) => set('dono', e.target.value)}>
            <option value="">Todos os donos</option>
            <option value="none">Sem dono (fila do gestor)</option>
            {users.data?.filter((u) => u.status !== 'inactive').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        )}
        <span className="muted filters-sum">{loading ? 'Carregando…' : `${rows.length} cliente(s)`}</span>
      </div>
      <div className="table-scroll">
        <table className="rtable">
          <thead>
            <tr><th>Cliente</th><th>Curva</th><th>Situação</th><th>Última compra</th><th>Próxima prevista</th><th className="num">Ticket 3 meses</th><th>Próxima ação</th>{isMgr && <th>Dono</th>}</tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.id}>
                <td className="cell-main">
                  <Link to={`/app/carteira/${c.id}`} className="row-link"><b>{c.name}</b></Link>
                  {c.cnpj && <small className="muted cell-sub">CNPJ {formatCnpj(c.cnpj)}</small>}
                </td>
                <td data-label="Curva"><span className={`abc abc-${c.abc}`} title={c.abc_manual ? 'Fixada pelo gestor' : 'Calculada pelo faturamento dos últimos 12 meses'}>{c.abc}</span></td>
                <td data-label="Situação"><StatusBadge c={c} />{c.delay_reason && <small className="muted cell-sub">Motivo: {REASONS[c.delay_reason]}</small>}</td>
                <td data-label="Última compra">{c.last_on ? <>{dBR(c.last_on)}<small className="muted cell-sub">{brl(c.last_cents)} · {c.idleDays} dia(s)</small></> : <span className="muted">—</span>}</td>
                <td data-label="Próxima prevista">{c.nextOn ? <>{dBR(c.nextOn)}<small className="muted cell-sub">{cycleText(c)}</small></> : '—'}</td>
                <td className="num" data-label="Ticket 3 meses">{c.ticket_3m === null ? '—' : brl(c.ticket_3m)}</td>
                <td data-label="Próxima ação">{c.next_action_at ? <>{dateTimeBR(c.next_action_at)}<small className="muted cell-sub">{c.next_action_title}</small></> : <span className="cart-noaction">sem próxima ação</span>}</td>
                {isMgr && <td data-label="Dono">{c.owner_name ?? <span className="muted">sem dono</span>}</td>}
              </tr>
            ))}
            {data && !rows.length && <tr><td colSpan={isMgr ? 8 : 7} className="muted">Nenhum cliente neste filtro.</td></tr>}
          </tbody>
        </table>
      </div>
      {creating && <NewCustomer isMgr={isMgr} users={users.data ?? []} meId={me.user.id} onClose={() => setCreating(false)} onCreated={() => { setCreating(false); reload(); }} />}
    </div>
  );
}

function NewCustomer({ isMgr, users, meId, onClose, onCreated }: { isMgr: boolean; users: any[]; meId: string; onClose: () => void; onCreated: () => void }) {
  const [f, setF] = useState({ name: '', cnpj: '', email: '', phone: '', cycleDays: '30', ownerId: meId });
  const save = useSubmit(async () => {
    await api('/carteira/customers', { method: 'POST', body: {
      name: f.name, cnpj: f.cnpj || null, email: f.email || null, phone: f.phone || null, cycleDays: Number(f.cycleDays),
      ...(isMgr ? { ownerId: f.ownerId || null } : {}),
    } });
    onCreated();
  });
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="nc-title" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <form className="card modal grid" onSubmit={(e) => { e.preventDefault(); save.run(); }}>
        <h2 id="nc-title" style={{ margin: 0 }}>Novo cliente na carteira</h2>
        <label>Nome / razão social<input required maxLength={160} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <label>CNPJ (opcional)<input autoCapitalize="characters" autoCorrect="off" spellCheck={false} value={f.cnpj} onChange={(e) => setF({ ...f, cnpj: maskCnpj(e.target.value) })} placeholder="00.000.000/0000-00" /></label>
        <div className="grid two">
          <label>E-mail<input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
          <label>Telefone / WhatsApp<input type="tel" autoComplete="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></label>
        </div>
        <div className="grid two">
          <label>Ciclo de compra (dias)<input type="number" min={7} max={365} required value={f.cycleDays} onChange={(e) => setF({ ...f, cycleDays: e.target.value })} /></label>
          {isMgr && (
            <label>Dono da carteira
              <select value={f.ownerId} onChange={(e) => setF({ ...f, ownerId: e.target.value })}>
                <option value="">Sem dono (fila do gestor)</option>
                {users.filter((u) => u.status !== 'inactive').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
            </label>
          )}
        </div>
        {save.error && <p className="error">{save.error}</p>}
        <div className="row end"><button type="button" className="secondary" onClick={onClose}>Cancelar</button><button disabled={save.busy}>Cadastrar</button></div>
      </form>
    </div>
  );
}

/* ---------------------------------------------------------------- ficha */

const SCRIPTS = [
  { key: 'd5', label: 'D-5 · levantamento', text: 'Oi, [nome], tudo bem? Pela sua última compra, seu pedido do mês deve estar chegando. Como está o estoque aí? Quer que eu monte o pedido igual ao do mês passado ou mudou alguma coisa?' },
  { key: 'd3', label: 'D-3 · pedido montado', text: '[nome], montei seu pedido do mês: [itens/resumo], total de [valor], entrega em [prazo]. Confere para mim se está certo que eu já deixo reservado.' },
  { key: 'd1', label: 'D-1 · follow-up', text: '[nome], só confirmando seu pedido para não atrasar sua entrega. Posso fechar do jeito que montei ou quer ajustar alguma coisa?' },
  { key: 'risco', label: 'D+1 · em risco', text: '[nome], notei que esse mês seu pedido ainda não saiu. Aconteceu alguma coisa? Se for estoque, preço ou prazo, me fala que a gente resolve.' },
  { key: 'pos', label: 'Pós-venda', text: '[nome], chegou tudo certo aí? Qualquer falta me avisa. Já deixo seu próximo pedido programado para [data], pode ser?' },
];

const TABS = [
  ['geral', 'Visão geral'], ['contatos', 'Contatos'], ['propostas', 'Propostas'], ['pedidos', 'Pedidos'],
  ['compras', 'Compras / Notas'], ['financeiro', 'Financeiro e crédito'], ['historico', 'Ciclo e histórico'],
] as const;
type Tab = (typeof TABS)[number][0];

/**
 * Ficha do cliente: tudo do cliente numa tela (visão geral, contatos, propostas, pedidos com itens,
 * compras, crédito e histórico). Mesma rota para o vendedor (só os clientes dele) e para o gestor;
 * Gestão › Cadastros › Clientes e Pedidos trazem para cá.
 */
export function CarteiraDetail() {
  const { id } = useParams();
  const { me } = useSession();
  const isMgr = can(me.user.role, 'manager');
  const [sp, setSp] = useSearchParams();
  const tab: Tab = (TABS.find(([k]) => k === sp.get('aba'))?.[0] ?? 'geral');
  const setTab = (k: Tab) => { const n = new URLSearchParams(sp); if (k === 'geral') n.delete('aba'); else n.set('aba', k); setSp(n, { replace: true }); };
  const { data: c, error, reload } = useApi<any>(`/carteira/customers/${id}`);
  const fichaApi = useApi<Ficha>(`/carteira/customers/${id}/ficha`);
  const users = useApi<any[]>(isMgr ? '/users' : null);
  const loaded = !!c;
  // Celular: a faixa de abas rola de lado; a aba aberta fica sempre à vista
  useEffect(() => {
    if (loaded) document.getElementById(`tab-${tab}`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tab, loaded]);
  if (error) return <p className="error">{error.status === 404 ? 'Cliente não encontrado (ou não está na sua carteira).' : error.message}</p>;
  if (!c) return <p className="muted">Carregando…</p>;
  const cust = c as Customer & { purchase_list: any[]; events: any[]; actions: any[]; leads: any[]; suggested_cycle: number | null };
  const ficha = fichaApi.data;
  const reloadAll = () => { reload(); fichaApi.reload(); };
  const count: Partial<Record<Tab, number>> = {
    contatos: ficha?.contacts.length, propostas: ficha?.proposals.length, pedidos: ficha?.orders.length, compras: cust.purchase_list.length,
    financeiro: c.receivables?.overdue_count || undefined,
  };
  const primary = ficha?.contacts.find((x) => x.is_primary) ?? ficha?.contacts[0];
  const addr = enderecoTexto(ficha?.address ?? null);
  const onKeyTabs = (e: React.KeyboardEvent) => {
    const i = TABS.findIndex(([k]) => k === tab);
    const j = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : null;
    if (j === null) return;
    e.preventDefault();
    const k = TABS[(j + TABS.length) % TABS.length][0];
    setTab(k);
    document.getElementById(`tab-${k}`)?.focus();
  };
  return (
    <div className="cart-detail ficha">
      <p className="ficha-back"><Link to="/app/carteira">← Carteira</Link>{isMgr && <> · <Link to={`${CLIENTES_PATH}?c=${cust.id}`}>Cadastros › Clientes</Link></>}</p>
      <div className="row between wrap ficha-head">
        <div style={{ minWidth: 0 }}>
          <h1 style={{ marginBottom: '.2rem' }}>{cust.name} <span className={`abc abc-${cust.abc}`} title={`Curva ${cust.abc}`}>{cust.abc}</span></h1>
          <small className="muted">
            {cust.cnpj ? `CNPJ ${formatCnpj(cust.cnpj)} · ` : ''}Dono: {cust.owner_name ?? 'sem dono'}
          </small>
        </div>
        <StatusBadge c={cust} />
      </div>
      {c.receivables?.overdue_count > 0 && (
        <div className="rec-alert" role="alert">
          <b>⚠ Cliente em atraso:</b> {c.receivables.overdue_count} parcela{c.receivables.overdue_count === 1 ? '' : 's'} vencida{c.receivables.overdue_count === 1 ? '' : 's'}, {brl(c.receivables.overdue_cents)} em aberto.
          {tab !== 'financeiro' && <> <button type="button" className="link-btn" onClick={() => setTab('financeiro')}>Ver parcelas →</button></>}
        </div>
      )}

      <div className="ficha-tabs" role="tablist" aria-label="Ficha do cliente" onKeyDown={onKeyTabs}>
        {TABS.map(([k, label]) => (
          <button key={k} type="button" role="tab" id={`tab-${k}`} aria-selected={tab === k} aria-controls="ficha-panel" tabIndex={tab === k ? 0 : -1} onClick={() => setTab(k)}>
            {label}{count[k] !== undefined && <span className="ft-count">{count[k]}</span>}
          </button>
        ))}
      </div>

      <div id="ficha-panel" role="tabpanel" aria-labelledby={`tab-${tab}`} className="ficha-panel">
        {fichaApi.error && <p className="error" role="alert">{fichaApi.error.message}</p>}
        {tab === 'geral' && (
          <>
            <div className="grid cart-kpis">
              <div className="card kpi"><div className="label">Última compra</div><div className="value">{dBR(cust.last_on)}</div><div className="origin">{cust.last_on ? `${brl(cust.last_cents)} · ${cust.idleDays} dia(s) atrás` : 'Nenhuma compra registrada'}</div></div>
              <div className="card kpi"><div className="label">Próxima compra prevista</div><div className="value">{dBR(cust.nextOn)}</div><div className="origin">{cycleText(cust) || 'Registre a última compra'}</div></div>
              <div className="card kpi"><div className="label">Ticket médio (3 meses)</div><div className="value">{cust.ticket_3m === null ? '—' : brl(cust.ticket_3m)}</div><div className="origin">{cust.purchases} compra(s) no total</div></div>
              <div className="card kpi"><div className="label">Tempo sem comprar</div><div className="value">{cust.band ? BAND_LABEL[cust.band] : '—'}</div><div className="origin">Curva {cust.abc}{cust.abc_manual ? ' (fixada pelo gestor)' : ' (pelo faturamento)'}</div></div>
            </div>
            <div className="cart-cols">
              <div className="grid">
                <NextActions cust={cust} onChange={reload} />
                <Scripts cust={cust} />
              </div>
              <div className="grid">
                <section className="card stack" aria-labelledby="cad-title">
                  <h2 id="cad-title" style={{ margin: 0, fontSize: '1rem' }}>Cadastro</h2>
                  <dl className="ficha-dl">
                    <dt>Contato principal</dt>
                    <dd>{primary ? <>{primary.name}{primary.role ? ` (${primary.role})` : ''}{primary.phone && <><br /><a href={`tel:${primary.phone.replace(/[^\d+]/g, '')}`}>{primary.phone}</a></>}{primary.email && <><br /><a href={`mailto:${primary.email}`}>{primary.email}</a></>}</> : <span className="muted">nenhum</span>}</dd>
                    <dt>Telefone da empresa</dt><dd>{cust.phone ?? <span className="muted">—</span>}</dd>
                    <dt>E-mail da empresa</dt><dd>{cust.email ?? <span className="muted">—</span>}</dd>
                    <dt>Endereço</dt><dd>{addr ?? <span className="muted">não cadastrado</span>}</dd>
                  </dl>
                  <button type="button" className="secondary sm" style={{ alignSelf: 'flex-start' }} onClick={() => setTab('contatos')}>Contatos e endereço →</button>
                </section>
                <CreditCard credit={c.credit} customerId={cust.id} isMgr={isMgr} />
                {ficha && (
                  <section className="card stack" aria-labelledby="res-title">
                    <h2 id="res-title" style={{ margin: 0, fontSize: '1rem' }}>Resumo comercial</h2>
                    <dl className="ficha-dl">
                      <dt>Propostas em aberto</dt><dd>{ficha.proposals.filter((p) => p.status === 'draft' || p.status === 'sent').length}</dd>
                      <dt>Pedidos</dt><dd>{ficha.orders.length} · {brl(ficha.orders.reduce((a, o) => a + o.total_cents, 0))}</dd>
                      <dt>Compras faturadas</dt><dd>{cust.purchase_list.length} · {brl(cust.purchase_list.reduce((a: number, p: any) => a + p.amount_cents, 0))}</dd>
                    </dl>
                  </section>
                )}
              </div>
            </div>
          </>
        )}
        {tab === 'contatos' && (
          ficha ? (
            <div className="cart-cols">
              <Contatos customerId={cust.id} contacts={ficha.contacts} onChange={reloadAll} />
              <div className="grid">
                <EnderecoCard key={JSON.stringify(ficha.address)} customerId={cust.id} address={ficha.address} onChange={reloadAll} />
                <CompanyCard cust={cust} onChange={reload} />
              </div>
            </div>
          ) : <p className="muted">Carregando…</p>
        )}
        {tab === 'propostas' && (ficha ? <PropostasLista proposals={ficha.proposals} /> : <p className="muted">Carregando…</p>)}
        {tab === 'pedidos' && (ficha ? <PedidosLista orders={ficha.orders} /> : <p className="muted">Carregando…</p>)}
        {tab === 'compras' && <Purchases cust={cust} isMgr={isMgr} proposals={ficha?.proposals ?? []} onChange={reloadAll} />}
        {tab === 'financeiro' && (
          <div className="cart-cols">
            <div className="grid">
              <CreditCard credit={c.credit} customerId={cust.id} isMgr={isMgr} />
              <section className="card stack" aria-labelledby="fin-title">
                <h2 id="fin-title" style={{ margin: 0, fontSize: '1rem' }}>Faturamento</h2>
                <dl className="ficha-dl">
                  <dt>Últimos 12 meses</dt><dd>{brl(sumSince(cust.purchase_list, 365))}</dd>
                  <dt>Últimos 3 meses</dt><dd>{brl(sumSince(cust.purchase_list, 90))}</dd>
                  <dt>Desde o início</dt><dd>{brl(cust.purchase_list.reduce((a: number, p: any) => a + p.amount_cents, 0))}</dd>
                </dl>
                <small className="muted">O crédito usado é o que ainda não foi recebido dos pedidos: cada parcela paga volta para o disponível.</small>
              </section>
            </div>
            <ReceivablesCard rec={c.receivables} risk={c.payment_risk} isMgr={isMgr} />
          </div>
        )}
        {tab === 'historico' && (
          <div className="cart-cols">
            <div className="grid">
              <CycleCard cust={cust} isMgr={isMgr} onChange={reload} />
              <ReasonCard cust={cust} onChange={reload} />
              {isMgr && <ManagerCard cust={cust} users={users.data ?? []} onChange={reload} />}
            </div>
            <div className="grid"><History cust={cust} /></div>
          </div>
        )}
      </div>
    </div>
  );
}

const sumSince = (list: any[], days: number) => {
  const from = new Date(Date.now() - 3 * 3600_000 - days * 86400_000).toISOString().slice(0, 10);
  return list.filter((p) => p.purchased_on > from).reduce((a, p) => a + p.amount_cents, 0);
};

/** Crédito do cliente (definido pelo financeiro em Lever Gestão › Cadastros › Clientes). */
function CreditCard({ credit, customerId, isMgr }: { credit: any; customerId: string; isMgr: boolean }) {
  const nav = useNavigate();
  if (!credit) return null;
  return (
    <section className="card stack" aria-label="Crédito do cliente">
      <h2 style={{ margin: 0, fontSize: '1rem' }}>💳 Crédito</h2>
      <CreditBadge c={{ status: credit.status, limit: credit.limit_cents, available: credit.available_cents }} />
      <small className="muted">Usado (pedidos ainda não recebidos): {brl(credit.used_cents)}</small>
      {credit.status === 'undefined' && <small className="muted">Os pedidos deste cliente só passam da primeira fase depois que o financeiro definir o crédito.</small>}
      {isMgr && <button type="button" className="secondary sm" style={{ alignSelf: 'flex-start' }} onClick={() => nav(`${CLIENTES_PATH}?c=${customerId}`)}>{credit.status === 'undefined' ? 'Definir crédito' : 'Ver crédito'} →</button>}
    </section>
  );
}

/** Contas a receber do cliente: cada parcela com data, valor e situação (paga em azul, vencida em vermelho). */
function ReceivablesCard({ rec, risk, isMgr }: { rec: { rows: Parcela[]; open_cents: number; overdue_cents: number; overdue_count: number } | undefined; risk?: PaymentRiskFull; isMgr: boolean }) {
  if (!rec) return null;
  return (
    <section className="card stack" aria-label="Contas a receber do cliente">
      <h2 style={{ margin: 0, fontSize: '1rem' }}>💰 Contas a receber</h2>
      <RiskPanel risk={risk} />
      {rec.rows.length ? (
        <>
          <small className="muted">
            Em aberto: <b>{brl(rec.open_cents)}</b>
            {rec.overdue_count > 0 && <span className="credit-neg"> · vencido {brl(rec.overdue_cents)}</span>}
          </small>
          <ParcelaList rows={rec.rows} canSettle={false} showOrder />
        </>
      ) : <small className="muted">Nenhuma parcela gerada para os pedidos deste cliente.</small>}
      {isMgr && <Link to={`${RECEITAS_PATH}`} className="sm" style={{ alignSelf: 'flex-start' }}>Abrir Financeiro › Receitas →</Link>}
    </section>
  );
}

function NextActions({ cust, onChange }: { cust: any; onChange: () => void }) {
  const [f, setF] = useState({ type: 'call', title: '', date: '', time: '09:00' });
  const add = useSubmit(async () => {
    const dueAt = new Date(`${f.date}T${f.time}:00-03:00`).toISOString();
    await api('/activities', { method: 'POST', body: { customerId: cust.id, type: f.type, title: f.title, dueAt } });
    setF({ ...f, title: '', date: '' });
    onChange();
  });
  const done = useSubmit(async (actId: string) => { await api(`/activities/${actId}/complete`, { method: 'POST' }); onChange(); });
  const open = cust.actions.filter((a: any) => !a.done_at);
  const closed = cust.actions.filter((a: any) => a.done_at).slice(0, 5);
  return (
    <section className="card">
      <h2 style={{ marginTop: 0 }}>Próxima ação</h2>
      {!open.some((a: any) => a.due_at) && <p className="cart-noaction">Cliente sem próxima ação com data. Agende agora: cliente sem tarefa é cliente esquecido.</p>}
      <ul className="cart-actions">
        {open.map((a: any) => (
          <li key={a.id}>
            <div><b>{a.title}</b>{a.automatic && <span className="badge" title="Criada automaticamente pela Carteira">auto</span>}<small className="muted cell-sub">{a.due_at ? dateTimeBR(a.due_at) : 'sem data'} · {a.assigned_name}</small></div>
            <button type="button" className="secondary" disabled={done.busy} onClick={() => done.run(a.id)}>Concluir</button>
          </li>
        ))}
      </ul>
      <form className="cart-form" onSubmit={(e) => { e.preventDefault(); add.run(); }}>
        <select aria-label="Tipo" value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>
          <option value="call">Ligação</option><option value="task">Tarefa</option><option value="meeting">Reunião</option><option value="visit">Visita</option><option value="email">E-mail</option>
        </select>
        <input aria-label="O que fazer" placeholder="O que fazer (ex.: montar pedido do mês)" required maxLength={200} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
        <input aria-label="Data" type="date" required value={f.date} min={todayISO()} onChange={(e) => setF({ ...f, date: e.target.value })} />
        <input aria-label="Hora" type="time" required value={f.time} onChange={(e) => setF({ ...f, time: e.target.value })} />
        <button disabled={add.busy}>Agendar</button>
      </form>
      {(add.error || done.error) && <p className="error">{add.error || done.error}</p>}
      {closed.length > 0 && <details><summary className="muted">Últimas concluídas</summary><ul className="cart-actions">{closed.map((a: any) => <li key={a.id}><div>{a.title}<small className="muted cell-sub">concluída {dateTimeBR(a.done_at)}</small></div></li>)}</ul></details>}
      {cust.leads.length > 0 && <p className="muted" style={{ marginBottom: 0 }}>Oportunidades: {cust.leads.map((l: any, i: number) => <span key={l.id}>{i ? ', ' : ''}<Link to={`/app/leads/${l.id}`}>{l.name}</Link></span>)}</p>}
    </section>
  );
}

function Purchases({ cust, isMgr, proposals, onChange }: { cust: any; isMgr: boolean; proposals: PropostaFicha[]; onChange: () => void }) {
  const [f, setF] = useState({ on: todayISO(), value: '', ref: '' });
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const byProposal = useMemo(() => new Map(proposals.map((p) => [p.id, p])), [proposals]);
  const add = useSubmit(async () => {
    const amountCents = toCents(f.value);
    if (!Number.isFinite(amountCents) || amountCents < 0) throw new Error('Valor inválido');
    await api(`/carteira/customers/${cust.id}/purchases`, { method: 'POST', body: { purchasedOn: f.on, amountCents, reference: f.ref || null } });
    setF({ on: todayISO(), value: '', ref: '' });
    onChange();
  });
  const del = useSubmit(async (pid: string) => {
    if (!confirm('Remover este lançamento? Fica registrado no histórico do cliente.')) return;
    await api(`/carteira/purchases/${pid}`, { method: 'DELETE' });
    onChange();
  });
  const cols = isMgr ? 6 : 5;
  return (
    <section className="card">
      <h2 style={{ marginTop: 0 }}>Compras faturadas e notas</h2>
      <p className="muted" style={{ marginTop: 0 }}>Proposta aceita entra sozinha, com o pedido e os itens. Pedido fechado fora do sistema: registre aqui com o nº do pedido ou da NF (a próxima compra prevista é recalculada na hora).</p>
      <form className="cart-form" onSubmit={(e) => { e.preventDefault(); add.run(); }}>
        <input aria-label="Data da compra" type="date" required max={todayISO()} value={f.on} onChange={(e) => setF({ ...f, on: e.target.value })} />
        <input aria-label="Valor" placeholder="Valor (R$)" inputMode="decimal" required value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} />
        <input aria-label="Pedido ou NF" placeholder="Nº do pedido / NF" maxLength={60} value={f.ref} onChange={(e) => setF({ ...f, ref: e.target.value })} />
        <button disabled={add.busy}>Registrar compra</button>
      </form>
      {(add.error || del.error) && <p className="error" role="alert">{add.error || del.error}</p>}
      <div className="table-wrap">
        <table className="rtable ficha-table">
          <thead><tr><th>Data</th><th>Pedido / NF</th><th>Origem</th><th className="num">Valor</th><th />{isMgr && <th />}</tr></thead>
          <tbody>
            {cust.purchase_list.map((p: any) => {
              const prop = p.proposal_id ? byProposal.get(p.proposal_id) : undefined;
              return (
                <Fragment key={p.id}>
                  <tr>
                    <td className="cell-kicker">{dBR(p.purchased_on)}</td>
                    <td data-label="Pedido / NF">
                      {p.order_id ? <b>Pedido nº {p.proposal_number}</b> : (p.reference ?? <span className="muted">—</span>)}
                      {p.order_id && p.order_stage_name && <small className="muted cell-sub">fase: {p.order_stage_name}</small>}
                      {p.order_id && p.reference && <small className="muted cell-sub">{p.reference}</small>}
                    </td>
                    <td data-label="Origem">{SOURCE_LABEL[p.source] ?? p.source}{p.seller_name && <small className="muted cell-sub">{p.seller_name}</small>}</td>
                    <td className="num cell-total">{brl(p.amount_cents)}</td>
                    <td className="cell-wide">
                      {prop ? (
                        <ExpandBtn open={!!open[p.id]} controls={`ci-${p.id}`} onClick={() => setOpen((o) => ({ ...o, [p.id]: !o[p.id] }))}>
                          {open[p.id] ? 'Ocultar itens' : `Ver itens (${prop.items.length})`}
                        </ExpandBtn>
                      ) : <small className="muted">{p.proposal_id ? 'Itens só para o vendedor da proposta' : 'Sem itens (lançado à mão ou por planilha)'}</small>}
                    </td>
                    {isMgr && <td className="cell-wide">{(p.source === 'manual' || p.source === 'import') && <button type="button" className="link-btn" onClick={() => del.run(p.id)}>remover</button>}</td>}
                  </tr>
                  {prop && open[p.id] && (
                    <tr className="row-detail" id={`ci-${p.id}`}>
                      <td colSpan={cols}><ItensLista items={prop.items} totals={{ discount: prop.discount_cents, freight: prop.freight_cents, tax: prop.tax_cents, total: prop.total_cents }} /></td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {!cust.purchase_list.length && <tr><td colSpan={cols} className="muted">Nenhuma compra registrada.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Scripts({ cust }: { cust: any }) {
  const first = (cust.name as string).split(/\s+/)[0];
  const [copied, setCopied] = useState<string | null>(null);
  return (
    <section className="card">
      <h2 style={{ marginTop: 0 }}>Roteiros de WhatsApp</h2>
      <p className="muted" style={{ marginTop: 0 }}>Troque os campos entre colchetes antes de enviar.</p>
      <div className="cart-scripts">
        {SCRIPTS.map((s) => {
          const text = s.text.replace('[nome]', first).replace('[data]', cust.nextOn ? dBR(cust.nextOn) : '[data]');
          return (
            <div key={s.key} className="cart-script">
              <b>{s.label}</b>
              <p>{text}</p>
              <div className="row">
                <button type="button" className="secondary" onClick={async () => { await navigator.clipboard?.writeText(text).catch(() => {}); setCopied(s.key); }}>{copied === s.key ? 'Copiado ✓' : 'Copiar'}</button>
                <WaButton phone={cust.phone} name={cust.name} customerId={cust.id} draft={text} label="Abrir no WhatsApp" />
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function CycleCard({ cust, isMgr, onChange }: { cust: any; isMgr: boolean; onChange: () => void }) {
  const [cycle, setCycle] = useState(String(cust.cycle_days));
  const save = useSubmit(async (body: object) => { await api(`/carteira/customers/${cust.id}`, { method: 'PATCH', body }); onChange(); });
  return (
    <section className="card">
      <h2 style={{ marginTop: 0 }}>Ciclo de compra</h2>
      <form className="row" onSubmit={(e) => { e.preventDefault(); save.run({ cycleDays: Number(cycle) }); }}>
        <label className="row" style={{ gap: '.4rem' }}>Compra a cada <input style={{ width: '5rem' }} type="number" min={7} max={365} value={cycle} onChange={(e) => setCycle(e.target.value)} aria-label="Ciclo em dias" /> dias</label>
        <button className="secondary" disabled={save.busy || Number(cycle) === cust.cycle_days}>Salvar</button>
      </form>
      {cust.suggested_cycle && cust.suggested_cycle !== cust.cycle_days && (
        <p className="muted">Pelo histórico, este cliente compra a cada ~{cust.suggested_cycle} dias. <button type="button" className="link-btn" onClick={() => { setCycle(String(cust.suggested_cycle)); save.run({ cycleDays: cust.suggested_cycle }); }}>Usar {cust.suggested_cycle} dias</button></p>
      )}
      {isMgr && (
        <label className="row" style={{ gap: '.4rem', marginTop: '.5rem' }}>Curva ABC
          <select value={cust.abc_manual ?? ''} onChange={(e) => save.run({ abcManual: e.target.value || null })}>
            <option value="">Automática (agora: {cust.abc_manual ? '—' : cust.abc})</option>
            <option value="A">Fixar A</option><option value="B">Fixar B</option><option value="C">Fixar C</option>
          </select>
        </label>
      )}
      <p className="muted" style={{ marginBottom: '.3rem' }}>{cust.abc === 'A' ? 'Curva A: contato pessoal (visita ou ligação), nunca só mensagem automática.' : cust.abc === 'B' ? 'Curva B: WhatsApp com roteiro e ligação se atrasar.' : 'Curva C: cadência mais leve; esforço concentrado quando entra em risco.'}</p>
      {save.error && <p className="error">{save.error}</p>}
    </section>
  );
}

/** Dados da empresa (nome, CNPJ, e-mail e telefone gerais). As pessoas ficam em Contatos. */
function CompanyCard({ cust, onChange }: { cust: any; onChange: () => void }) {
  const [edit, setEdit] = useState(false);
  const [f, setF] = useState({ name: cust.name, cnpj: formatCnpj(cust.cnpj), email: cust.email ?? '', phone: cust.phone ?? '' });
  const save = useSubmit(async (body: object) => { await api(`/carteira/customers/${cust.id}`, { method: 'PATCH', body }); setEdit(false); onChange(); });
  return (
    <section className="card stack" aria-labelledby="emp-title">
      <div className="row between wrap">
        <h2 id="emp-title" style={{ margin: 0 }}>Dados da empresa</h2>
        {!edit && <button type="button" className="secondary sm" onClick={() => setEdit(true)}>Editar</button>}
      </div>
      {!edit && (
        <dl className="ficha-dl">
          <dt>Razão social / nome</dt><dd>{cust.name}</dd>
          <dt>CNPJ</dt><dd>{cust.cnpj ? formatCnpj(cust.cnpj) : <span className="muted">—</span>}</dd>
          <dt>Telefone</dt><dd>{cust.phone ?? <span className="muted">—</span>}</dd>
          <dt>E-mail</dt><dd>{cust.email ?? <span className="muted">—</span>}</dd>
        </dl>
      )}
      {edit && (
        <form className="grid" onSubmit={(e) => { e.preventDefault(); save.run({ name: f.name, cnpj: f.cnpj || null, email: f.email || null, phone: f.phone || null }); }}>
          <label>Nome<input required maxLength={160} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
          <label>CNPJ<input autoCapitalize="characters" autoCorrect="off" spellCheck={false} value={f.cnpj} onChange={(e) => setF({ ...f, cnpj: maskCnpj(e.target.value) })} /></label>
          <label>E-mail<input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
          <label>Telefone / WhatsApp<input type="tel" autoComplete="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></label>
          <div className="row" style={{ gap: '.5rem' }}>
            <button disabled={save.busy}>Salvar dados</button>
            <button type="button" className="secondary" onClick={() => setEdit(false)}>Cancelar</button>
          </div>
        </form>
      )}
      {save.error && <p className="error" role="alert">{save.error}</p>}
    </section>
  );
}

function ReasonCard({ cust, onChange }: { cust: any; onChange: () => void }) {
  const [reason, setReason] = useState(cust.delay_reason ?? '');
  const [note, setNote] = useState(cust.delay_note ?? '');
  const save = useSubmit(async () => { await api(`/carteira/customers/${cust.id}`, { method: 'PATCH', body: { delayReason: reason || null, delayNote: note || null } }); onChange(); });
  return (
    <section className="card">
      <h2 style={{ marginTop: 0 }}>Motivo de atraso ou perda do ciclo</h2>
      <form className="grid" onSubmit={(e) => { e.preventDefault(); save.run(); }}>
        <select aria-label="Motivo" value={reason} onChange={(e) => setReason(e.target.value)}>
          <option value="">Sem motivo registrado</option>
          {Object.entries(REASONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <input aria-label="Detalhe do motivo" placeholder="O que trava e quem decide (opcional)" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        <button className="secondary" disabled={save.busy}>Registrar motivo</button>
      </form>
      {save.error && <p className="error">{save.error}</p>}
    </section>
  );
}

function ManagerCard({ cust, users, onChange }: { cust: any; users: any[]; onChange: () => void }) {
  const [owner, setOwner] = useState(cust.owner_id ?? '');
  const tr = useSubmit(async () => {
    if (!owner && !confirm('Devolver o cliente para a base (sem dono)? Só o gestor verá o cliente até realocar.')) return;
    await api(`/carteira/customers/${cust.id}/transfer`, { method: 'POST', body: { ownerId: owner || null } });
    onChange();
  });
  return (
    <section className="card">
      <h2 style={{ marginTop: 0 }}>Dono da carteira</h2>
      <p className="muted" style={{ marginTop: 0 }}>Um cliente, um dono. Quem recebe vê compras, conversas e motivos anteriores; as tarefas automáticas abertas vão junto.</p>
      <form className="row" onSubmit={(e) => { e.preventDefault(); tr.run(); }}>
        <select aria-label="Novo dono" value={owner} onChange={(e) => setOwner(e.target.value)}>
          <option value="">Sem dono (devolver para a base)</option>
          {users.filter((u) => u.status !== 'inactive').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
        <button disabled={tr.busy || owner === (cust.owner_id ?? '')}>Transferir</button>
      </form>
      {tr.error && <p className="error">{tr.error}</p>}
    </section>
  );
}

const EVENT_LABEL: Record<string, (d: any) => string> = {
  created: (d) => `Cliente criado${d.from === 'proposal' ? ' pela proposta aceita' : d.from === 'import' ? ' pela planilha' : d.from === 'won_lead' ? ' a partir de lead ganho' : ''}`,
  transferred: (d) => (d.to ? `Transferido${d.bulk ? ' (carteira em bloco)' : ''}` : 'Devolvido para a base (sem dono)'),
  purchase: (d) => `Compra registrada: ${brl(d.amountCents)} em ${dBR(d.on)}`,
  purchase_removed: (d) => `Lançamento removido: ${brl(d.amountCents)}${d.reference ? ` (${d.reference})` : ''}`,
  delay_reason: (d) => `Motivo registrado: ${REASONS[d.reason] ?? d.reason}${d.note ? ` — ${d.note}` : ''}`,
  cycle: (d) => `Ciclo alterado de ${d.from} para ${d.to} dias`,
  abc: (d) => (d.to ? `Curva fixada em ${d.to}` : 'Curva voltou a ser automática'),
  activity_created: (d) => `Ação agendada: ${d.title}`,
  credit_set: (d) => (d.to === 0 ? 'Crédito não liberado' : `Crédito definido: ${brl(d.to)}`),
  contact_added: (d) => `Contato adicionado: ${d.name}`,
  contact_removed: (d) => `Contato removido: ${d.name}`,
  address: () => 'Endereço atualizado',
};

function History({ cust }: { cust: any }) {
  if (!cust.events.length) return null;
  return (
    <section className="card">
      <h2 style={{ marginTop: 0 }}>Histórico</h2>
      <ul className="cart-history">
        {cust.events.map((e: any, i: number) => (
          <li key={i}><span>{(EVENT_LABEL[e.type] ?? (() => e.type))(e.data)}</span><small className="muted">{dateTimeBR(e.created_at)}{e.user_name ? ` · ${e.user_name}` : ''}</small></li>
        ))}
      </ul>
    </section>
  );
}

/* ---------------------------------------------------------------- gestão */

const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`);

export function CarteiraHealth() {
  const { me } = useSession();
  // Tela pode ser liberada para vendedor (Gestão de acesso): ele vê a própria carteira; as ações de gestão ficam com o gerente
  const isMgr = can(me.user.role, 'manager');
  const [month, setMonth] = useState(todayISO().slice(0, 7));
  const { data: h, reload } = useApi<any>(`/carteira/health?month=${month}`);
  const users = useApi<any[]>(isMgr ? '/users' : null);
  const nav = useNavigate();
  const t = h?.totals;
  const delta = t && t.ticketCents !== null && t.ticketPrevCents ? (t.ticketCents - t.ticketPrevCents) / t.ticketPrevCents : null;
  return (
    <div>
      <div className="row between">
        <div>
          <h1 style={{ marginBottom: '.2rem' }}>Saúde da carteira</h1>
          <small className="muted">Segunda, 15 minutos: clientes em risco e parados além do prazo, por vendedor.</small>
        </div>
        <label className="row" style={{ gap: '.4rem' }}>Mês <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} /></label>
      </div>
      {!h ? <p className="muted">Carregando…</p> : (
        <>
          <div className="grid cart-kpis">
            <div className="card kpi"><div className="label">Taxa de recompra</div><div className="value">{pct(t.rebuyRate)}</div><div className="origin">da carteira ativa ({t.active}) comprou no mês</div></div>
            <div className="card kpi"><div className="label">Carteira ativada</div><div className="value">{pct(t.activatedRate)}</div><div className="origin">teve contato ou compra no mês</div></div>
            <div className="card kpi"><div className="label">Atraso médio</div><div className="value">{t.avgDelayDays === null ? '—' : `${t.avgDelayDays} dia(s)`}</div><div className="origin">depois da data prevista</div></div>
            <div className="card kpi"><div className="label">Ticket médio</div><div className="value">{t.ticketCents === null ? '—' : brl(t.ticketCents)}</div><div className="origin">{delta === null ? 'sem mês anterior para comparar' : `${delta >= 0 ? '+' : ''}${Math.round(delta * 100)}% vs. mês anterior`}</div></div>
            <div className="card kpi"><div className="label">Em risco agora</div><div className="value">{t.atRisk}</div><div className="origin">passaram da data e não compraram</div></div>
            <div className="card kpi"><div className="label">Sem próxima ação</div><div className="value">{t.noAction}</div><div className="origin">meta: zero</div></div>
            <div className="card kpi"><div className="label">Sem dono</div><div className="value"><Link to="/app/carteira?dono=none">{t.unowned}</Link></div><div className="origin">fila do gestor</div></div>
          </div>

          <section className="card" style={{ marginTop: '1rem' }}>
            <h2 style={{ marginTop: 0 }}>Por vendedor</h2>
            <div className="table-scroll">
              <table>
                <thead><tr><th>Vendedor</th><th className="num">Clientes</th><th className="num">Recompra</th><th className="num">Em dia</th><th className="num">A vencer</th><th className="num">Em risco</th><th className="num">30–59</th><th className="num">60–89</th><th className="num">90+</th><th className="num">Sem ação</th><th className="num">Atraso médio</th></tr></thead>
                <tbody>
                  {h.sellers.map((s: any) => (
                    <tr key={s.ownerId} className="clickable" onClick={() => nav(`/app/carteira?dono=${s.ownerId}`)}>
                      <td><b>{s.ownerName}</b></td>
                      <td className="num">{s.total}</td>
                      <td className="num">{s.active ? pct(s.rebought / s.active) : '—'}</td>
                      <td className="num">{s.status.em_dia}</td><td className="num">{s.status.a_vencer}</td>
                      <td className="num">{s.status.atrasado}</td>
                      <td className="num">{s.band.d30}</td><td className={`num ${s.band.d60 ? 'cart-warn' : ''}`}>{s.band.d60}</td><td className="num">{s.band.d90}</td>
                      <td className={`num ${s.noAction ? 'cart-warn' : ''}`}>{s.noAction}</td>
                      <td className="num">{s.avgDelayDays === null ? '—' : `${s.avgDelayDays} d`}</td>
                    </tr>
                  ))}
                  {!h.sellers.length && <tr><td colSpan={11} className="muted">Nenhum cliente com dono ainda. Use as ferramentas abaixo para montar a carteira.</td></tr>}
                </tbody>
              </table>
            </div>
            <p className="muted" style={{ marginBottom: 0 }}>Carteira saudável tem quase ninguém acima de 60 dias.</p>
          </section>

          <div className="cart-cols" style={{ marginTop: '1rem' }}>
            <section className="card">
              <h2 style={{ marginTop: 0 }}>Alertas ({h.alerts.length})</h2>
              <ul className="cart-alerts">
                {h.alerts.map((a: any, i: number) => (
                  <li key={i} className={`al-${a.kind}`}><Link to={`/app/carteira/${a.customerId}`}>{a.name}</Link> <span className="muted">· {a.detail}{a.ownerName ? ` · ${a.ownerName}` : ''}</span></li>
                ))}
                {!h.alerts.length && <li className="muted">Nenhum alerta. 👏</li>}
              </ul>
            </section>
            <section className="card">
              <h2 style={{ marginTop: 0 }}>Motivos mais comuns</h2>
              {t.reasons.length ? (
                <ul className="cart-reasons">{t.reasons.map((r: any) => <li key={r.reason}><span>{r.label}</span><b>{r.n}</b></li>)}</ul>
              ) : <p className="muted">Nenhum motivo registrado nos clientes atrasados.</p>}
            </section>
          </div>

          {isMgr && <>
            <h2 style={{ marginTop: '1.5rem' }}>Montar e manter a carteira</h2>
            <div className="cart-cols">
              <ImportCsv onDone={reload} />
              <WonLeads users={users.data ?? []} onDone={reload} />
              <TransferAll users={users.data ?? []} onDone={reload} />
            </div>
          </>}
        </>
      )}
    </div>
  );
}

function ImportCsv({ onDone }: { onDone: () => void }) {
  const [csv, setCsv] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [res, setRes] = useState<any>(null);
  // O texto vai como argumento: logo depois do setCsv o estado ainda não mudou
  const run = useSubmit(async (dryRun: boolean, text: string | null) => {
    if (!text) return;
    const r = await api('/carteira/import', { method: 'POST', body: { csv: text, dryRun } });
    setRes(r);
    if (!dryRun) { setCsv(null); onDone(); }
  });
  return (
    <section className="card">
      <h3 style={{ marginTop: 0 }}>Importar compras do ERP (planilha)</h3>
      <p className="muted" style={{ marginTop: 0 }}>CSV com as colunas <b>cnpj</b> (ou <b>cliente</b>), <b>data</b>, <b>valor</b>, <b>pedido</b> (ou <b>nota fiscal</b>) e, opcional, <b>vendedor</b> (e-mail). Reimportar a mesma planilha não duplica: o nº do pedido/NF é a chave.</p>
      <input type="file" accept=".csv,text/csv" aria-label="Planilha CSV" onChange={async (e) => {
        const file = e.target.files?.[0];
        setRes(null);
        if (!file) return;
        if (file.size > 2_000_000) { alert('Planilha maior que 2 MB: divida em partes.'); return; }
        const buf = await file.arrayBuffer();
        let text = new TextDecoder('utf-8').decode(buf);
        if (text.includes('�')) text = new TextDecoder('windows-1252').decode(buf); // Excel em português
        setCsv(text); setName(file.name);
        run.run(true, text);
      }} />
      {res && (
        <div className="cart-import">
          <p><b>{res.dryRun ? `Simulação de ${name}` : 'Importado'}:</b> {res.inserted} compra(s) {res.dryRun ? 'a importar' : 'importada(s)'}, {res.duplicates} já existiam, {res.createdCustomers} cliente(s) novo(s), {res.errorCount} linha(s) com erro.</p>
          {res.errors.length > 0 && <ul className="error">{res.errors.slice(0, 15).map((e: any) => <li key={`${e.line}-${e.error}`}>Linha {e.line}: {e.error}</li>)}</ul>}
          {res.dryRun && csv && res.inserted > 0 && <button disabled={run.busy} onClick={() => run.run(false, csv)}>Confirmar importação</button>}
        </div>
      )}
      {run.error && <p className="error">{run.error}</p>}
    </section>
  );
}

function WonLeads({ users, onDone }: { users: any[]; onDone: () => void }) {
  const pre = useApi<any>('/carteira/won-leads');
  const [owners, setOwners] = useState<Record<string, string>>({});
  const [res, setRes] = useState<any>(null);
  const run = useSubmit(async () => {
    const body = Object.fromEntries(Object.entries(owners).map(([k, v]) => [k, v || null]));
    setRes(await api('/carteira/won-leads', { method: 'POST', body: { owners: body } }));
    pre.reload(); onDone();
  });
  const groups = pre.data?.groups ?? [];
  const conflicts = groups.filter((g: any) => g.conflict);
  return (
    <section className="card">
      <h3 style={{ marginTop: 0 }}>Trazer leads ganhos para a carteira</h3>
      <p className="muted" style={{ marginTop: 0 }}>Leads ganhos viram clientes (um por CNPJ), com as compras das propostas aceitas. Nada é apagado.</p>
      {pre.loading ? <p className="muted">Carregando…</p> : !groups.length ? <p className="muted">Todos os leads ganhos já estão na carteira.</p> : (
        <>
          <p>{groups.length} cliente(s) a trazer{conflicts.length ? `, ${conflicts.length} com o mesmo CNPJ em vendedores diferentes:` : '.'}</p>
          {conflicts.map((g: any) => (
            <label key={g.key} className="cart-conflict">
              <span><b>{g.name}</b> <small className="muted">CNPJ {formatCnpj(g.cnpj)} · {g.leads.map((l: any) => l.ownerName ?? 'sem dono').join(', ')}</small></span>
              <select value={owners[g.cnpj] ?? '__'} onChange={(e) => setOwners({ ...owners, [g.cnpj]: e.target.value })}>
                <option value="__" disabled>Escolha o dono…</option>
                {g.owners.filter((o: any) => o.id).map((o: any) => <option key={o.id} value={o.id}>{o.name}</option>)}
                {users.filter((u) => u.status !== 'inactive' && !g.owners.some((o: any) => o.id === u.id)).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                <option value="">Sem dono (decido depois)</option>
              </select>
            </label>
          ))}
          {conflicts.length > 0 && <p className="muted">Sem escolha, o cliente em conflito fica de fora até você decidir.</p>}
          <button disabled={run.busy} onClick={() => run.run()}>Trazer para a carteira</button>
        </>
      )}
      {res && <p>{res.customers} cliente(s) criado(s), {res.purchases} compra(s) registrada(s){res.skipped ? `, ${res.skipped} lead(s) aguardando sua escolha` : ''}.</p>}
      {run.error && <p className="error">{run.error}</p>}
    </section>
  );
}

function TransferAll({ users, onDone }: { users: any[]; onDone: () => void }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [res, setRes] = useState<number | null>(null);
  const run = useSubmit(async () => {
    const fromName = users.find((u) => u.id === from)?.name, toName = users.find((u) => u.id === to)?.name;
    if (!confirm(`Transferir TODA a carteira de ${fromName} para ${toName}?`)) return;
    const r = await api('/carteira/transfer-all', { method: 'POST', body: { fromUserId: from, toUserId: to } });
    setRes(r.moved); onDone();
  });
  return (
    <section className="card">
      <h3 style={{ marginTop: 0 }}>Vendedor saiu: transferir a carteira em bloco</h3>
      <p className="muted" style={{ marginTop: 0 }}>A carteira nunca fica órfã. O histórico vai junto.</p>
      <form className="grid" onSubmit={(e) => { e.preventDefault(); run.run(); }}>
        <select aria-label="De" required value={from} onChange={(e) => setFrom(e.target.value)}>
          <option value="">De…</option>
          {users.map((u) => <option key={u.id} value={u.id}>{u.name}{u.status === 'inactive' ? ' (inativo)' : ''}</option>)}
        </select>
        <select aria-label="Para" required value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">Para…</option>
          {users.filter((u) => u.status !== 'inactive' && u.id !== from).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
        <button disabled={run.busy || !from || !to}>Transferir carteira</button>
      </form>
      {res !== null && <p>{res} cliente(s) transferido(s).</p>}
      {run.error && <p className="error">{run.error}</p>}
    </section>
  );
}
