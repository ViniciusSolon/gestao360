import { useEffect, useMemo, useState } from 'react';
import { api, brl, useApi } from '../../lib/api';
import { AccountChecks, FilterPanel, FilterSection, MultiPick, type AccountOption, type PickOption } from '../FiltroPainel';
import { dayBR, FinPayDialog, type Titulo } from '../financeiro';
import { currentTenantParams, loadTenantParams, useTenantParams, type TenantParams } from '../../lib/params';

/**
 * Lever Gestão › Financeiro › Extrato: o movimento das contas linha a linha, com o saldo correndo.
 * Pago = o que entrou ou saiu de verdade; Em aberto e Vencido = títulos que vencem no período
 * (entram no saldo como previsão).
 */
type Status = 'open' | 'overdue' | 'paid' | 'reconciled';
interface Row {
  key: string; date: string; status: Exclude<Status, 'reconciled'>; reconciled: boolean; dir: 'in' | 'out'; src: 'receivable' | 'payable' | 'cash' | 'transfer'; ref: string;
  kind: 'receitas' | 'despesas' | null; document: string | null; installment: string | null; dueDate: string | null;
  description: string; party: string | null; center: string | null; category: string | null; account: string | null;
  subtotal: number; adjust: number | null; value: number; paidBefore: number; balance: number;
}
interface Data {
  today: string; from: string; to: string; filtered: boolean; canWrite: boolean; truncated: boolean;
  items: Row[]; counts: Record<Exclude<Status, 'reconciled'>, number>; reconciledCount: number;
  totals: { opening: number; income: number; expense: number; net: number; closing: number; realizedClosing: number };
  options: { accounts: AccountOption[]; centers: PickOption[]; categories: (PickOption & { kind: 'in' | 'out' })[] };
}
interface Filters { from: string; to: string; accounts: string[]; centers: string[]; categories: string[] }

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const monthEnd = (iso: string) => { const [y, m] = iso.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
type Period = TenantParams['extrato']['period'];
/** Período ao abrir: o padrão da empresa (Configurações › Parâmetros). */
const periodOf = (p: Period) => {
  const t = today();
  if (p === 'last30') return { from: addDays(t, -29), to: t };
  if (p === 'next30') return { from: t, to: addDays(t, 29) };
  return { from: `${t.slice(0, 7)}-01`, to: monthEnd(t) };
};
const DEFAULTS = (p: Period = currentTenantParams()?.extrato.period ?? 'month'): Filters => ({ ...periodOf(p), accounts: [], centers: [], categories: [] });
const STORE = 'lever.extrato.filtros';
const STATUS: { key: Status; label: string }[] = [{ key: 'open', label: 'Em aberto' }, { key: 'overdue', label: 'Vencido' }, { key: 'paid', label: 'Pago' }, { key: 'reconciled', label: 'Conciliado' }];
const ALL: Status[] = ['open', 'overdue', 'paid', 'reconciled'];
const SRC: Record<Row['src'], string> = { receivable: 'Receita', payable: 'Despesa', cash: 'Avulso', transfer: 'Transferência' };
const signed = (r: Row) => (r.dir === 'in' ? r.value : -r.value);

function loadFilters(p: Period): Filters {
  try {
    const f = JSON.parse(localStorage.getItem(STORE) ?? 'null');
    // o período não fica salvo: abre sempre no período padrão da empresa
    if (f) return { ...DEFAULTS(p), accounts: f.accounts ?? [], centers: f.centers ?? [], categories: f.categories ?? [] };
  } catch { /* filtros salvos inválidos */ }
  return DEFAULTS(p);
}

export function Extrato() {
  const tp = useTenantParams();
  const [failed, setFailed] = useState(false);
  useEffect(() => { loadTenantParams().catch(() => setFailed(true)); }, []);
  if (!tp && !failed) return <p className="muted" role="status">Carregando…</p>;
  return <ExtratoTela period={tp?.params.extrato.period ?? 'month'} />;
}

function ExtratoTela({ period }: { period: Period }) {
  const [filters, setFilters] = useState<Filters>(() => loadFilters(period));
  const [status, setStatus] = useState<Status[]>(ALL);
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [panel, setPanel] = useState(false);
  const [pay, setPay] = useState<{ kind: 'receitas' | 'despesas'; t: Titulo; today: string } | null>(null);
  const [payErr, setPayErr] = useState<string | null>(null);
  useEffect(() => { const h = setTimeout(() => setQ(search.trim()), 300); return () => clearTimeout(h); }, [search]);
  useEffect(() => { localStorage.setItem(STORE, JSON.stringify({ accounts: filters.accounts, centers: filters.centers, categories: filters.categories })); }, [filters]);
  const qs = useMemo(() => {
    const p = new URLSearchParams({ from: filters.from, to: filters.to, status: status.join(',') });
    for (const k of ['accounts', 'centers', 'categories'] as const) if (filters[k].length) p.set(k, filters[k].join(','));
    if (q) p.set('q', q);
    return p.toString();
  }, [filters, status, q]);
  const { data, error, reload } = useApi<Data>(`/gestao/extrato?${qs}`);
  const active = (['accounts', 'centers', 'categories'] as const).filter((k) => filters[k].length).length;
  const toggle = (s: Status) => {
    const next = status.includes(s) ? status.filter((x) => x !== s) : [...status, s];
    setStatus(next.length ? next : ALL);
  };
  const openPay = async (r: Row) => {
    setPayErr(null);
    try {
      const d = await api<{ title: Titulo; today: string }>(`/finance/${r.kind}/${r.ref}`);
      setPay({ kind: r.kind!, t: d.title, today: d.today });
    } catch (e) { setPayErr((e as Error).message); }
  };
  const accName = data && filters.accounts.length
    ? data.options.accounts.filter((a) => filters.accounts.includes(a.id ?? 'none')).map((a) => a.name).join(', ')
    : 'Todas as contas';

  return (
    <section className="stack fin ext" aria-labelledby="ext-title">
      <div className="page-head fin-head">
        <div>
          <small className="muted">Lever Gestão · Financeiro</small>
          <h1 id="ext-title" style={{ margin: 0 }}>Extrato</h1>
          {data && <small className="muted">{accName} · {dayBR(data.from)} a {dayBR(data.to)}</small>}
        </div>
        <div className="row dre-filters" role="group" aria-label="Ações">
          <button type="button" className="secondary" disabled={!data?.items.length} onClick={() => data && exportCsv(data)}>Exportar CSV</button>
        </div>
      </div>

      <div className="ext-bar">
        <label className="ext-search">
          <span className="sr-only">Buscar no extrato</span>
          <input type="search" placeholder="Buscar descrição, cliente, documento…" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        <button type="button" className="secondary filter-btn" onClick={() => setPanel(true)} aria-haspopup="dialog">
          <span aria-hidden>☰</span> Filtros{active ? <span className="ext-count">{active}</span> : null}
        </button>
        <div className="ext-chips" role="group" aria-label="Situação">
          {STATUS.map((s) => (
            <button key={s.key} type="button" className={`ext-chip ${s.key}${status.includes(s.key) ? ' on' : ''}`} aria-pressed={status.includes(s.key)} onClick={() => toggle(s.key)}>
              <span className="ext-dot" aria-hidden>{s.key === 'overdue' ? '!' : s.key === 'paid' ? '✓' : s.key === 'reconciled' ? '✓✓' : ''}</span>
              {s.label}{data && status.includes(s.key) ? <small> {s.key === 'reconciled' ? data.reconciledCount : data.counts[s.key]}</small> : null}
            </button>
          ))}
        </div>
      </div>

      {error && <div className="error" role="alert">{error.status === 403 ? 'Seu perfil não vê o financeiro. O administrador libera em Organização › Gestão de acesso.' : error.message}</div>}
      {payErr && <div className="error" role="alert">{payErr}</div>}
      {!data && !error && <p className="muted">Carregando…</p>}

      {data && <>
        {data.filtered && <p className="muted dre-note">Com filtro de categoria ou centro, o saldo começa em zero (é o resultado do filtro, não o saldo das contas).</p>}
        {data.truncated && <p className="dre-warn" role="status">ⓘ Mostrando as 3.000 primeiras linhas. Diminua o período ou filtre por conta.</p>}
        <div className="card ext-card">
          <div className="table-wrap">
            <table className="ext-table">
              <caption className="sr-only">Extrato de {dayBR(data.from)} a {dayBR(data.to)}</caption>
              <thead>
                <tr>
                  <th scope="col">Data · Doc</th><th scope="col">Descrição</th><th scope="col" className="ext-opt">Centro de resultado</th><th scope="col" className="ext-opt">Conta</th>
                  <th scope="col" className="num ext-opt">Subtotal</th><th scope="col" className="num ext-opt">Acrésc/Desc</th><th scope="col" className="num">Créd/Déb</th>
                  <th scope="col" className="num">Saldo</th><th scope="col">Situação</th>
                </tr>
              </thead>
              <tbody>
                {data.items.length === 0 && <tr><td colSpan={9} className="ext-empty">Nenhum lançamento no período{q ? ` com “${q}”` : ''}.</td></tr>}
                {data.items.map((r) => (
                  <tr key={r.key} className={r.status === 'paid' ? '' : 'ext-planned'}>
                    <td className="ext-date">
                      <b>{dayBR(r.date)}</b>
                      <small className="muted">{[r.document, r.installment && `parc. ${r.installment}`].filter(Boolean).join(' · ') || SRC[r.src]}</small>
                    </td>
                    <td className="ext-desc">
                      <span>{r.description}</span>
                      <small className="muted">{[r.party, r.category].filter(Boolean).join(' · ')}{r.paidBefore > 0 && ` · já ${r.dir === 'in' ? 'recebido' : 'pago'} ${brl(r.paidBefore)}`}</small>
                    </td>
                    <td className="ext-opt">{r.center ?? <span className="muted">—</span>}</td>
                    <td className="ext-opt">{r.account}</td>
                    <td className="num ext-opt">{brl(r.subtotal)}</td>
                    <td className="num ext-opt">{r.adjust ? brl(r.adjust) : <span className="muted">—</span>}</td>
                    <td className={`num ext-val ${r.dir === 'in' ? 'pos' : 'neg'}`}>{brl(signed(r))}</td>
                    <td className={`num ext-bal ${r.balance < 0 ? 'neg' : ''}`}>{brl(r.balance)}</td>
                    <td className="ext-stc"><div className="ext-st">
                      <span className={`badge rec-${r.reconciled ? 'reconciled' : r.status}`}>{r.reconciled ? 'Conciliado' : r.status === 'paid' ? (r.dir === 'in' ? 'Recebido' : 'Pago') : r.status === 'overdue' ? 'Vencido' : 'Em aberto'}</span>
                      {r.status !== 'paid' && r.kind && data.canWrite && <button type="button" className="link-btn" onClick={() => openPay(r)}>Baixar</button>}
                    </div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <dl className="ext-totals">
            <div><dt>Saldo inicial</dt><dd className={data.totals.opening < 0 ? 'neg' : ''}>{brl(data.totals.opening)}</dd></div>
            <div><dt>Total de receitas</dt><dd className="pos">{brl(data.totals.income)}</dd></div>
            <div><dt>Total de despesas</dt><dd className="neg">{brl(-data.totals.expense)}</dd></div>
            <div><dt>Total parcial</dt><dd className={data.totals.net < 0 ? 'neg' : ''}>{brl(data.totals.net)}</dd></div>
            <div className="ext-final"><dt>Total acumulado</dt><dd className={data.totals.closing < 0 ? 'neg' : ''}>{brl(data.totals.closing)}</dd></div>
          </dl>
          {status.some((s) => s !== 'paid') && data.totals.closing !== data.totals.realizedClosing && (
            <p className="muted dre-note ext-note">Só com o que já foi pago, o saldo fica em <b>{brl(data.totals.realizedClosing)}</b>. O total acumulado inclui os títulos em aberto e vencidos.</p>
          )}
        </div>
      </>}

      {panel && data && <ExtFilters initial={filters} data={data} onClose={() => setPanel(false)} onApply={(f) => { setFilters(f); setPanel(false); }} />}
      {pay && <FinPayDialog kind={pay.kind} t={pay.t} today={pay.today} onClose={() => setPay(null)} onSaved={() => { setPay(null); reload(); }} />}
    </section>
  );
}

function ExtFilters({ initial, data, onClose, onApply }: { initial: Filters; data: Data; onClose: () => void; onApply: (f: Filters) => void }) {
  const [f, setF] = useState(initial);
  const set = <K extends keyof Filters>(k: K, v: Filters[K]) => setF((x) => ({ ...x, [k]: v }));
  const bad = f.from > f.to ? 'O fim do período vem antes do início.' : null;
  return (
    <FilterPanel onClose={onClose} onClear={() => setF(DEFAULTS())} onApply={() => { if (!bad) onApply(f); }}>
      <FilterSection title="Conta financeira" action={f.accounts.length > 0 && <button type="button" className="link-btn" onClick={() => set('accounts', [])}>Desmarcar</button>}>
        <AccountChecks accounts={data.options.accounts} value={f.accounts} onChange={(v) => set('accounts', v)} />
        <p className="muted dre-note">Nenhuma marcada = todas.</p>
      </FilterSection>
      <FilterSection title="Período">
        <div className="fsec-row">
          <label>De<input type="date" required value={f.from} onChange={(e) => set('from', e.target.value)} /></label>
          <label>até<input type="date" required value={f.to} min={f.from} onChange={(e) => set('to', e.target.value)} /></label>
        </div>
        {bad && <p className="error" role="alert">{bad}</p>}
        <p className="muted dre-note">Pago pela data da baixa; em aberto e vencido pela data de vencimento.</p>
      </FilterSection>
      <FilterSection title="Outros filtros">
        <MultiPick label="Centro de resultados" value={f.centers} onChange={(v) => set('centers', v)} options={data.options.centers} noneLabel="Sem centro" />
        <MultiPick label="Categoria" value={f.categories} onChange={(v) => set('categories', v)}
          options={data.options.categories.map((c) => ({ ...c, hint: c.kind === 'in' ? '· receita' : '· despesa' }))} />
      </FilterSection>
    </FilterPanel>
  );
}

function exportCsv(d: Data) {
  const money = (c: number) => (c / 100).toFixed(2).replace('.', ',');
  const cell = (v: string | null) => {
    const s = v ?? '';
    // aspas e fórmula: o Excel não executa o conteúdo
    const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const head = ['Data', 'Documento', 'Parcela', 'Tipo', 'Descrição', 'Cliente/Fornecedor', 'Categoria', 'Centro de resultado', 'Conta', 'Subtotal', 'Acrésc/Desc', 'Créd/Déb', 'Saldo', 'Situação'];
  const lines = d.items.map((r) => [
    cell(dayBR(r.date)), cell(r.document), cell(r.installment), cell(SRC[r.src]), cell(r.description), cell(r.party), cell(r.category), cell(r.center), cell(r.account),
    money(r.subtotal), r.adjust ? money(r.adjust) : '', money(signed(r)), money(r.balance),
    cell(r.reconciled ? 'Conciliado' : r.status === 'paid' ? 'Pago' : r.status === 'overdue' ? 'Vencido' : 'Em aberto'),
  ].join(';'));
  const blob = new Blob(['\ufeff' + [head.map(cell).join(';'), ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `extrato-${d.from}-a-${d.to}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
