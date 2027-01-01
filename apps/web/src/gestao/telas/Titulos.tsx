import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, brl, can, toCents, useApi, useSubmit } from '../../lib/api';
import { useSession } from '../../lib/session';
import {
  FinPayDialog, KIND_TEXT, MoneyInput, OptionSelect, OptionsManager, PartyPicker, SITUATION_TEXT, SituationBadge,
  addMonths, centsToInput, dayBR, splitCents, useFinOptions,
  type DetailResp, type Kind, type ListResp, type Party, type Situation, type Titulo,
} from '../financeiro';
import { RiskBadge } from '../risco';

/**
 * Lever Gestão › Financeiro › Receitas / Despesas.
 * Lista (busca, situação, filtros por período e pelas listas da empresa, totais) e o formulário
 * do título (?novo=1 ou ?t=<id>): cliente/fornecedor, dados do título, valores, parcelamento ou
 * recorrência, baixa e cancelamento. Lançar e editar: o financeiro; ver: gerente para cima.
 */
export function Titulos({ kind }: { kind: Kind }) {
  const [sp, setSp] = useSearchParams();
  const open = sp.get('t');
  const isNew = sp.get('novo') === '1';
  const close = () => setSp((p) => { p.delete('t'); p.delete('novo'); return p; });
  if (isNew || open) return <TituloForm key={open ?? 'novo'} kind={kind} id={open} onClose={close} onOpen={(id) => setSp({ t: id })} />;
  return <TitulosList kind={kind} onOpen={(id) => setSp({ t: id })} onNew={() => setSp({ novo: '1' })} />;
}

interface Filters { from: string; to: string; accountId: string; methodId: string; centerId: string; categoryId: string }
const NO_FILTERS: Filters = { from: '', to: '', accountId: '', methodId: '', centerId: '', categoryId: '' };
const STATUS_CHIPS: Situation[] = ['open', 'overdue', 'paid', 'canceled'];

function TitulosList({ kind, onOpen, onNew }: { kind: Kind; onOpen: (id: string) => void; onNew: () => void }) {
  const T = KIND_TEXT[kind];
  const { me } = useSession();
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [sit, setSit] = useState<Situation[]>(['open', 'overdue']);
  const [f, setF] = useState<Filters>(NO_FILTERS);
  const [showFilters, setShowFilters] = useState(false);
  const [managing, setManaging] = useState(false);
  const [paying, setPaying] = useState<Titulo | null>(null);
  // Receitas: "risco alto vencendo nos próximos 7 dias" (quem cobrar antes)
  const [riskSoon, setRiskSoon] = useState(false);
  const opts = useFinOptions();
  useEffect(() => { const h = setTimeout(() => setQuery(q.trim()), 300); return () => clearTimeout(h); }, [q]);
  const riskQs = kind === 'receitas' && riskSoon ? { risk: 'high', dueWithin: '7' } : {};
  const qs = new URLSearchParams(Object.entries({ ...f, q: query, situations: sit.join(','), ...riskQs }).filter(([, v]) => v) as [string, string][]).toString();
  const { data, error, reload } = useApi<ListResp>(`/finance/${kind}${qs ? `?${qs}` : ''}`);
  const rows = data?.rows ?? [];
  const t = data?.totals;
  const activeFilters = Object.values(f).filter(Boolean).length;
  const toggle = (s: Situation) => setSit((x) => (x.includes(s) ? x.filter((y) => y !== s) : [...x, s]));
  const optionsOf = (k: string) => (opts.data?.items ?? []).filter((o) => o.kind === k);
  const sum = (k: 'amount_cents' | 'open_cents') => rows.reduce((a, r) => a + r[k], 0);

  return (
    <section className="stack fin" aria-labelledby="fin-title">
      <div className="page-head fin-head">
        <div>
          <small className="muted">Lever Gestão · Financeiro</small>
          <h1 id="fin-title" style={{ margin: 0 }}>{T.title}</h1>
        </div>
        <div className="row fin-head-actions">
          {can(me.user.role, 'manager') && <button type="button" className="secondary" onClick={() => setManaging(true)}>⚙ Opções</button>}
          {data?.canEdit && <button type="button" onClick={onNew}>＋ Nova {T.one}</button>}
        </div>
      </div>

      <div className="rec-kpis" role="group" aria-label="Totais">
        <div className="card kpi"><div className="label">{T.open}</div><div className="value">{t ? brl(t.open_cents) : '—'}</div><div className="origin">em aberto, ainda no prazo</div></div>
        <div className={`card kpi ${t?.overdue_cents ? 'rec-kpi-overdue' : ''}`}>
          <div className="label">Vencido</div><div className="value">{t ? brl(t.overdue_cents) : '—'}</div>
          <div className="origin">{t ? `${t.overdue_count} título${t.overdue_count === 1 ? '' : 's'} em atraso` : ''}</div>
        </div>
        <div className="card kpi rec-kpi-paid"><div className="label">{T.paidMonth}</div><div className="value">{t ? brl(t.paid_month_cents) : '—'}</div><div className="origin">baixas com data neste mês</div></div>
      </div>

      <div className="fin-toolbar">
        <input type="search" className="fin-search" placeholder={`Buscar descrição, ${T.partyLower} ou documento`} value={q}
          onChange={(e) => setQ(e.target.value)} aria-label={`Buscar ${T.title.toLowerCase()}`} />
        <button type="button" className={`secondary fin-filter-btn ${activeFilters ? 'on' : ''}`} aria-expanded={showFilters} onClick={() => setShowFilters((x) => !x)}>
          ☰ Filtros{activeFilters ? ` (${activeFilters})` : ''}
        </button>
        <div className="fin-chips" role="group" aria-label="Situação">
          {STATUS_CHIPS.map((s) => (
            <button key={s} type="button" className={`fin-chip fin-chip-${s} ${sit.includes(s) ? 'on' : ''}`} aria-pressed={sit.includes(s)} onClick={() => toggle(s)}>
              <span className="dot" aria-hidden="true" />{s === 'open' ? 'Em aberto' : s === 'overdue' ? 'Vencido' : s === 'paid' ? T.paid : 'Cancelado'}
            </button>
          ))}
        </div>
        {kind === 'receitas' && (
          <button type="button" className={`fin-chip risk-chip ${riskSoon ? 'on' : ''}`} aria-pressed={riskSoon} onClick={() => setRiskSoon((x) => !x)}
            title="Clientes com risco alto de atraso e parcela vencendo de hoje até 7 dias: vale cobrar antes">
            ⚠ Risco alto vencendo em 7 dias
          </button>
        )}
      </div>

      {showFilters && (
        <form className="card fin-filters" onSubmit={(e) => e.preventDefault()} aria-label="Filtros">
          <label><span>Vencimento de</span><input type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} /></label>
          <label><span>até</span><input type="date" value={f.to} min={f.from || undefined} onChange={(e) => setF({ ...f, to: e.target.value })} /></label>
          {([['accountId', 'account', 'Conta financeira'], ['methodId', 'method', 'Forma de pagamento'], ['centerId', 'center', 'Centro de resultado'], ['categoryId', T.category, 'Categoria']] as const).map(([key, k, label]) => (
            <label key={key}><span>{label}</span>
              <select value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value })}>
                <option value="">Todas</option>
                {optionsOf(k).map((o) => <option key={o.id} value={o.id}>{o.name}{o.active ? '' : ' (desativada)'}</option>)}
              </select>
            </label>
          ))}
          {activeFilters > 0 && <button type="button" className="secondary" onClick={() => setF(NO_FILTERS)}>Limpar filtros</button>}
        </form>
      )}

      {data && !data.canEdit && (
        <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>Seu cargo pode ver, mas não lançar nem dar baixa. O administrador libera em Organização › Gestão de acesso.</p>
      )}
      {error && <div className="error" role="alert">{error.message}</div>}

      <div className="table-wrap">
        <table className="pedidos rtable rec-table fin-table">
          <thead>
            <tr><th>Vencimento</th><th>Descrição</th><th>Categoria · Centro</th><th>Conta</th><th>Forma</th><th className="num">Total</th><th>Situação</th><th /></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className={`rec-tr rec-tr-${r.situation} fin-row`} onClick={() => onOpen(r.id)}>
                <td data-label="Vencimento" className="rec-due">{dayBR(r.due_date)}</td>
                <td className="cell-main">
                  <button type="button" className="linklike fin-desc" onClick={(e) => { e.stopPropagation(); onOpen(r.id); }}>{r.description}</button>
                  <small className="muted cell-sub">
                    {r.party_name}{r.installments > 1 ? ` · ${r.number}/${r.installments}` : ''}{r.plan === 'monthly' ? ' · recorrente' : ''}
                    {r.document ? ` · ${r.document}` : ''}{r.scheduled ? ' · agendada' : ''}
                  </small>
                </td>
                <td data-label="Categoria">{[r.category_name, r.center_name].filter(Boolean).join(' · ') || '—'}</td>
                <td data-label="Conta">{r.account_name ?? '—'}</td>
                <td data-label="Forma">{r.method_name ?? '—'}</td>
                <td data-label="Total" className="num cell-total">
                  <b>{brl(r.amount_cents)}</b>
                  {r.status === 'open' && r.paid_cents > 0 && <small className="muted cell-sub">saldo {brl(r.open_cents)}</small>}
                </td>
                <td data-label="Situação">
                  <SituationBadge kind={kind} t={r} />
                  {r.risk && <div className="cell-sub"><RiskBadge risk={r.risk} /></div>}
                </td>
                <td className="cell-menu" onClick={(e) => e.stopPropagation()}>
                  {data?.canEdit && r.status === 'open' && <button type="button" className="sm" onClick={() => setPaying(r)}>Dar baixa</button>}
                </td>
              </tr>
            ))}
            {data && !rows.length && (
              <tr><td colSpan={8} className="muted fin-empty">
                {riskSoon ? 'Nenhum cliente de risco alto com parcela vencendo nos próximos 7 dias.' : query || activeFilters || sit.length < 4 ? 'Nenhum título com esses filtros.' : `Nenhuma ${T.one} lançada ainda.`}
                {data.canEdit && <> <button type="button" className="linklike" onClick={onNew}>Lançar {T.one}</button></>}
              </td></tr>
            )}
            {!data && !error && <tr><td colSpan={8} className="muted">Carregando…</td></tr>}
          </tbody>
          {rows.length > 0 && (
            <tfoot>
              <tr>
                <td colSpan={5}>{rows.length} título{rows.length === 1 ? '' : 's'}{rows.length >= 500 ? ' (mostrando os 500 primeiros)' : ''}</td>
                <td className="num"><b>{brl(sum('amount_cents'))}</b></td>
                <td colSpan={2}>Saldo em aberto: <b>{brl(sum('open_cents'))}</b></td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {managing && <OptionsManager kind={kind} onClose={() => { setManaging(false); opts.reload(); }} />}
      {paying && data && <FinPayDialog kind={kind} t={paying} today={data.today} onClose={() => setPaying(null)} onSaved={() => { setPaying(null); reload(); }} />}
    </section>
  );
}

// ---------------------------------------------------------------------------- formulário

interface FormState {
  party: Party | null; description: string; issueDate: string; dueDate: string;
  accountId: string | null; methodId: string | null; centerId: string | null; categoryId: string | null; sellerId: string | null;
  subtotal: string; deductions: string; additions: string; document: string; notes: string; scheduled: boolean;
  plan: 'none' | 'installments' | 'monthly'; count: string;
}
const todayISO = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const empty = (): FormState => ({
  party: null, description: '', issueDate: todayISO(), dueDate: todayISO(), accountId: null, methodId: null, centerId: null,
  categoryId: null, sellerId: null, subtotal: '', deductions: '', additions: '', document: '', notes: '', scheduled: false, plan: 'none', count: '2',
});
const fromTitle = (t: Titulo): FormState => ({
  party: { id: t.party_id, name: t.party_name, cnpj: t.party_cnpj }, description: t.description, issueDate: t.issue_date, dueDate: t.due_date,
  accountId: t.account_id, methodId: t.method_id, centerId: t.center_id, categoryId: t.category_id, sellerId: t.seller_id,
  subtotal: centsToInput(t.subtotal_cents), deductions: centsToInput(t.deductions_cents), additions: centsToInput(t.additions_cents),
  document: t.document ?? '', notes: t.notes ?? '', scheduled: t.scheduled, plan: 'none', count: '2',
});
const cents0 = (v: string) => (v.trim() ? toCents(v) : 0);
const initials = (s: string) => s.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

function TituloForm({ kind, id, onClose, onOpen }: { kind: Kind; id: string | null; onClose: () => void; onOpen: (id: string) => void }) {
  const T = KIND_TEXT[kind];
  const detail = useApi<DetailResp>(id ? `/finance/${kind}/${id}` : null);
  const list = useApi<ListResp>(id ? null : `/finance/${kind}?situations=open`);
  const opts = useFinOptions();
  const users = useApi<{ id: string; name: string; active?: boolean }[]>('/users');
  const [s, setS] = useState<FormState | null>(id ? null : empty());
  const [paying, setPaying] = useState(false);
  const [tried, setTried] = useState(false);
  const d = detail.data;
  useEffect(() => { if (d) setS(fromTitle(d.title)); }, [d]);
  const canEdit = id ? !!d?.canEdit && d.title.status === 'open' : !!list.data?.canEdit;
  const fromOrder = !!d?.title.order_id;
  const moneyLocked = !!d && (d.title.paid_cents > 0 || fromOrder);

  const sub = s ? cents0(s.subtotal) : 0, ded = s ? cents0(s.deductions) : 0, add = s ? cents0(s.additions) : 0;
  const total = sub - ded + add;
  const count = s && s.plan !== 'none' ? Math.max(2, Math.min(60, Number(s.count) || 2)) : 1;
  const preview = useMemo(() => {
    if (!s || s.plan === 'none' || !Number.isFinite(total) || total <= 0) return [];
    const vals = s.plan === 'installments' ? splitCents(sub, count).map((v, i) => v - splitCents(ded, count)[i] + splitCents(add, count)[i]) : Array(count).fill(total);
    return vals.map((v, i) => ({ n: i + 1, due: addMonths(s.dueDate, i), v }));
  }, [s, sub, ded, add, total, count]);

  const save = useSubmit(async () => {
    if (!s) return;
    const body = {
      partyId: s.party?.id, description: s.description, issueDate: s.issueDate, dueDate: s.dueDate,
      accountId: s.accountId, methodId: s.methodId, centerId: s.centerId, categoryId: s.categoryId, sellerId: s.sellerId,
      document: s.document || null, notes: s.notes || null, ...(kind === 'despesas' ? { scheduled: s.scheduled } : {}),
      ...(moneyLocked ? {} : { subtotalCents: sub, deductionsCents: ded, additionsCents: add }),
    };
    if (id) {
      await api(`/finance/${kind}/${id}`, { method: 'PATCH', body: fromOrder ? { ...body, partyId: undefined } : body });
      detail.reload();
    } else {
      const rows = await api<Titulo[]>(`/finance/${kind}`, { method: 'POST', body: { ...body, plan: s.plan, ...(s.plan !== 'none' ? { count } : {}) } });
      onOpen(rows[0].id);
    }
  });
  const cancel = useSubmit(async () => {
    if (!d || !confirm(`Cancelar ${d.title.paid_cents ? `o saldo de ${brl(d.title.open_cents)} de` : ''} “${d.title.description}”? O que já foi pago continua registrado.`)) return;
    await api(`/finance/${kind}/${d.title.id}/cancel`, { method: 'POST' });
    detail.reload();
  });

  const problems: string[] = [];
  if (s) {
    if (!s.party) problems.push(`Escolha o ${T.partyLower}`);
    if (!s.description.trim()) problems.push('Informe a descrição');
    if (!moneyLocked && (!Number.isFinite(sub) || sub < 1)) problems.push('Informe o subtotal');
    if (!moneyLocked && Number.isFinite(total) && sub >= 1 && total < 1) problems.push('Deduções maiores que o subtotal');
    if (s.dueDate < s.issueDate) problems.push('Vencimento antes do lançamento');
  }
  const submit = (e: FormEvent) => { e.preventDefault(); setTried(true); if (!problems.length) save.run(); };
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setS((x) => (x ? { ...x, [k]: v } : x));

  if (detail.error) return <div className="stack"><button type="button" className="secondary" onClick={onClose}>← Voltar</button><div className="error" role="alert">{detail.error.message}</div></div>;
  if (!s) return <div className="muted">Carregando…</div>;
  const t = d?.title;
  const ro = !canEdit;

  return (
    <>
    <form className="fin-form" onSubmit={submit} aria-labelledby="tf-title" noValidate>
      <div className="fin-form-bar">
        <button type="button" className="secondary" onClick={onClose}>← Voltar</button>
        <h1 id="tf-title">{id ? T.One : `Nova ${T.one}`}{t && t.installments > 1 ? ` · ${t.number}/${t.installments}` : ''}</h1>
        {t && <SituationBadge kind={kind} t={t} />}
        <span className="fin-form-bar-spacer" />
        {t && canEdit && <button type="button" className="secondary" onClick={() => setPaying(true)}>Dar baixa</button>}
        {!ro && <button disabled={save.busy}>{save.busy ? 'Salvando…' : id ? 'Salvar' : `Lançar ${T.one}`}</button>}
      </div>
      {save.error && <div className="error" role="alert">{save.error}</div>}
      {cancel.error && <div className="error" role="alert">{cancel.error}</div>}
      {tried && !ro && problems.length > 0 && (
        <ul className="fin-problems" role="alert" aria-label="Falta preencher">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
      )}
      {id && d && !d.canEdit && <p className="muted" style={{ margin: 0 }}>Seu cargo pode ver, mas não alterar títulos.</p>}
      {t && t.status !== 'open' && <p className="muted" style={{ margin: 0 }}>Título {SITUATION_TEXT[kind][t.situation].toLowerCase()}: não pode mais ser alterado.</p>}

      <div className="fin-grid">
        {/* Coluna 1: quem, resumo e parcelamento */}
        <section className="card fin-col" aria-labelledby="fc-party">
          <h2 id="fc-party">{T.party}</h2>
          <div className="fin-who">
            <div className="fin-avatar" aria-hidden="true">{s.party ? initials(s.party.name) : '?'}</div>
            <div className="fin-who-name">{s.party?.name ?? <span className="muted">Nenhum {T.partyLower} escolhido</span>}</div>
          </div>
          <div className="fin-summary">
            <div><small className="muted">Parcela</small><b>{t ? `${t.number}/${t.installments}` : count > 1 ? `${count}x` : '1/1'}</b></div>
            <div><small className="muted">Total</small><b>{Number.isFinite(total) ? brl(t && moneyLocked ? t.amount_cents : total) : '—'}</b></div>
          </div>
          {!id && (
            <div className="fin-field">
              <label htmlFor="tf-plan">Parcelamento e recorrência</label>
              <select id="tf-plan" value={s.plan} onChange={(e) => set('plan', e.target.value as FormState['plan'])}>
                <option value="none">Nenhum</option>
                <option value="installments">Parcelado (divide o total)</option>
                <option value="monthly">Recorrente (todo mês)</option>
              </select>
              {s.plan !== 'none' && (
                <label className="fin-count">
                  <span>{s.plan === 'installments' ? 'Em quantas parcelas' : 'Por quantos meses'}</span>
                  <input type="number" inputMode="numeric" min={2} max={60} value={s.count} onChange={(e) => set('count', e.target.value)} />
                </label>
              )}
              {preview.length > 0 && (
                <ol className="fin-preview" aria-label="Parcelas que serão lançadas">
                  {preview.slice(0, 12).map((p) => <li key={p.n}><span>{p.n}/{count}</span><span>{dayBR(p.due)}</span><b>{brl(p.v)}</b></li>)}
                  {preview.length > 12 && <li className="muted">… e mais {preview.length - 12}</li>}
                </ol>
              )}
            </div>
          )}
          {d && d.group.length > 1 && (
            <div className="fin-field">
              <span className="fin-label">{t?.plan === 'monthly' ? 'Recorrência' : 'Parcelas'}</span>
              <ol className="fin-preview">
                {d.group.map((g) => (
                  <li key={g.id} className={g.id === t?.id ? 'here' : ''}>
                    <span>{g.number}/{g.installments}</span><span>{dayBR(g.due_date)}</span>
                    {g.id === t?.id ? <b>{brl(g.amount_cents)}</b> : <button type="button" className="linklike" onClick={() => onOpen(g.id)}>{brl(g.amount_cents)}</button>}
                    <span className={`fin-dot fin-dot-${g.situation}`} title={SITUATION_TEXT[kind][g.situation]}><span className="sr-only">{SITUATION_TEXT[kind][g.situation]}</span></span>
                  </li>
                ))}
              </ol>
            </div>
          )}
          {t?.order_id && <p className="muted fin-note">Parcela do <Link to={`/app/propostas/${t.proposal_id}`}>pedido nº {t.order_number}</Link>: valor e cliente vêm do pedido.</p>}
        </section>

        {/* Coluna 2: dados do título */}
        <section className="card fin-col" aria-labelledby="fc-data">
          <h2 id="fc-data">Dados do título</h2>
          <div className="fin-fields">
            <div className="fin-field fin-wide">
              <span className="fin-label">{T.party} <abbr title="obrigatório">*</abbr></span>
              <PartyPicker kind={kind} value={s.party} onChange={(p) => set('party', p)} disabled={ro || fromOrder} />
            </div>
            <div className="fin-field fin-wide">
              <label htmlFor="tf-desc">Descrição <abbr title="obrigatório">*</abbr></label>
              <input id="tf-desc" maxLength={200} disabled={ro} placeholder={kind === 'receitas' ? 'Ex.: Venda balcão, serviço de instalação' : 'Ex.: Aluguel, conta de luz, compra de material'}
                value={s.description} onChange={(e) => set('description', e.target.value)} />
            </div>
            <div className="fin-field">
              <label htmlFor="tf-issue">Data de lançamento</label>
              <input id="tf-issue" type="date" disabled={ro} value={s.issueDate} onChange={(e) => set('issueDate', e.target.value)} />
            </div>
            <div className="fin-field">
              <label htmlFor="tf-due">{s.plan === 'none' || id ? 'Data de vencimento' : '1º vencimento'}</label>
              <input id="tf-due" type="date" disabled={ro} min={s.issueDate} value={s.dueDate} onChange={(e) => set('dueDate', e.target.value)} />
            </div>
            <OptionSelect kind="account" label="Conta financeira" value={s.accountId} onChange={(v) => set('accountId', v)} options={opts.data} onAdded={opts.reload} disabled={ro} />
            <OptionSelect kind="method" label="Forma de pagamento" value={s.methodId} onChange={(v) => set('methodId', v)} options={opts.data} onAdded={opts.reload} disabled={ro} />
            <OptionSelect kind="center" label="Centro de resultado" value={s.centerId} onChange={(v) => set('centerId', v)} options={opts.data} onAdded={opts.reload} disabled={ro} />
            <OptionSelect kind={T.category} label="Categoria" value={s.categoryId} onChange={(v) => set('categoryId', v)} options={opts.data} onAdded={opts.reload} disabled={ro} />
            <div className="fin-field">
              <label htmlFor="tf-seller">Vendedor</label>
              <select id="tf-seller" disabled={ro} value={s.sellerId ?? ''} onChange={(e) => set('sellerId', e.target.value || null)}>
                <option value="">Nenhum</option>
                {(users.data ?? []).filter((u) => u.active !== false || u.id === s.sellerId).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
            </div>
            {kind === 'despesas' && (
              <div className="fin-field fin-switch">
                <span className="fin-label">Agendar pagamento</span>
                <label className="switch"><input type="checkbox" disabled={ro} checked={s.scheduled} onChange={(e) => set('scheduled', e.target.checked)} />{s.scheduled ? 'Agendado no banco' : 'Não agendado'}</label>
              </div>
            )}
            <div className="fin-field fin-wide">
              <label htmlFor="tf-notes">Observações</label>
              <textarea id="tf-notes" rows={3} maxLength={2000} disabled={ro} value={s.notes} onChange={(e) => set('notes', e.target.value)} placeholder="Digite observações…" />
            </div>
          </div>
        </section>

        {/* Coluna 3: valores */}
        <section className="card fin-col" aria-labelledby="fc-values">
          <h2 id="fc-values">Valores</h2>
          <div className="fin-field">
            <label htmlFor="tf-sub">Subtotal <abbr title="obrigatório">*</abbr></label>
            <MoneyInput id="tf-sub" value={s.subtotal} onChange={(v) => set('subtotal', v)} disabled={ro || moneyLocked} />
          </div>
          <div className="fin-field">
            <label htmlFor="tf-ded">(−) Deduções</label>
            <MoneyInput id="tf-ded" value={s.deductions} onChange={(v) => set('deductions', v)} disabled={ro || moneyLocked} />
          </div>
          <div className="fin-field">
            <label htmlFor="tf-add">(+) Acréscimos</label>
            <MoneyInput id="tf-add" value={s.additions} onChange={(v) => set('additions', v)} disabled={ro || moneyLocked} />
          </div>
          <div className={`fin-total ${kind}`} aria-live="polite">
            <span>Total{s.plan === 'installments' && !id ? ` (em ${count}x)` : s.plan === 'monthly' && !id ? ' por mês' : ''}</span>
            <b>{Number.isFinite(total) ? brl(t && moneyLocked ? t.amount_cents : total) : '—'}</b>
          </div>
          {moneyLocked && t && <small className="muted">{fromOrder ? 'O valor vem do pedido.' : 'Com pagamento registrado, o valor não muda mais.'}</small>}
          <div className="fin-field">
            <label htmlFor="tf-doc">Documento</label>
            <input id="tf-doc" maxLength={60} disabled={ro} placeholder="Nº da nota, boleto ou recibo" value={s.document} onChange={(e) => set('document', e.target.value)} />
          </div>
          {t && (
            <div className="fin-field">
              <span className="fin-label">Pagamentos</span>
              {d!.payments.length ? (
                <ul className="fin-payments">
                  {d!.payments.map((p) => <li key={p.id}><span>{dayBR(p.paid_on)}</span><b>{brl(p.amount_cents)}</b>{p.note && <small className="muted">{p.note}</small>}</li>)}
                </ul>
              ) : <small className="muted">Nenhum pagamento ainda.</small>}
              {t.status === 'open' && t.paid_cents > 0 && <small>Saldo: <b>{brl(t.open_cents)}</b></small>}
            </div>
          )}
          {t && canEdit && <button type="button" className="secondary danger-text" disabled={cancel.busy} onClick={() => cancel.run()}>Cancelar título</button>}
        </section>
      </div>

    </form>
    {paying && t && d && <FinPayDialog kind={kind} t={t} today={d.today} onClose={() => setPaying(false)} onSaved={() => { setPaying(false); detail.reload(); }} />}
    </>
  );
}
