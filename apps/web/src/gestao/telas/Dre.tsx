import { Fragment, useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, brl, useApi, useSubmit } from '../../lib/api';
import { GESTAO_BASE } from '../menu';
import { useSession } from '../../lib/session';
import { AccountChecks, FilterPanel, FilterSection, MultiPick, type AccountOption, type PickOption } from '../FiltroPainel';

/**
 * Lever Gestão › Financeiro › DRE: demonstrativo de resultado do período, montado com as receitas,
 * as despesas, os lançamentos avulsos de caixa e a baixa de estoque das notas. Filtros no painel
 * lateral: tipo (sintético/analítico), data padrão (lançamento, vencimento ou pagamento), contas,
 * totalização (dia, mês, trimestre, ano), período, categoria, centro, vendedor e forma de pagamento.
 * Cada categoria cai na linha que a empresa escolher em "Linhas da DRE".
 */
type Basis = 'issue' | 'due' | 'paid';
type Totalization = 'day' | 'month' | 'quarter' | 'year';
interface Child { id: string; name: string; values: number[]; total: number }
interface Line { key: string; label: string; kind: 'group' | 'total'; values: number[]; total: number; children: Child[] }
interface Category { id: string; kind: 'category_in' | 'category_out'; name: string; active: boolean; group: string | null; effective: string }
interface Column { key: string; label: string; from: string; to: string }
interface Dre {
  from: string; to: string; basis: Basis; totalization: Totalization; columns: Column[];
  cogsSource: 'stock' | 'expenses'; canManage: boolean;
  lines: Line[]; outside: Child[]; productsWithoutCost: number; categories: Category[];
  options: { accounts: AccountOption[]; centers: PickOption[]; methods: PickOption[]; sellers: PickOption[] };
  groups: { in: string[]; out: string[]; labels: Record<string, string> };
}

interface Filters {
  type: 'synthetic' | 'analytic'; basis: Basis; totalization: Totalization; from: string; to: string;
  accounts: string[]; categories: string[]; centers: string[]; sellers: string[]; methods: string[];
}
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const DEFAULTS = (): Filters => {
  const y = today().slice(0, 4);
  return { type: 'synthetic', basis: 'issue', totalization: 'month', from: `${y}-01-01`, to: `${y}-12-31`, accounts: [], categories: [], centers: [], sellers: [], methods: [] };
};
const STORE = 'lever.dre.filtros';
function loadFilters(): Filters {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE) ?? 'null');
    // período salvo de outro ano vira o ano atual (ao abrir, o padrão é o ano corrente)
    if (raw && typeof raw === 'object') return { ...DEFAULTS(), ...raw, ...(raw.savedYear !== today().slice(0, 4) ? { from: DEFAULTS().from, to: DEFAULTS().to } : {}) };
  } catch { /* filtros salvos inválidos: usa o padrão */ }
  // primeira versão guardava só o regime
  return { ...DEFAULTS(), basis: localStorage.getItem('lever.dre.regime') === 'cash' ? 'paid' : 'issue' };
}
const BASIS_LABEL: Record<Basis, string> = { issue: 'Data de lançamento', due: 'Data de vencimento', paid: 'Data de pagamento' };
const TOT_LABEL: Record<Totalization, string> = { day: 'Diária', month: 'Mensal', quarter: 'Trimestral', year: 'Anual' };
const SIGN: Record<string, string> = { revenue: '', deduction: '(−) ', cogs: '(−) ', opex: '(−) ', financial_in: '(+) ', financial_out: '(−) ', other_in: '(+) ', other_out: '(−) ', income_tax: '(−) ' };
const pct = (v: number, base: number) => (base ? `${((v / base) * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%` : '—');
const money = (v: number) => (v === 0 ? '—' : brl(v));
const br = (iso: string) => iso.split('-').reverse().join('/');
const qs = (f: Filters) => {
  const p = new URLSearchParams({ from: f.from, to: f.to, totalization: f.totalization, basis: f.basis });
  for (const k of ['accounts', 'categories', 'centers', 'sellers', 'methods'] as const) if (f[k].length) p.set(k, f[k].join(','));
  return p.toString();
};
const activeCount = (f: Filters) => (['accounts', 'categories', 'centers', 'sellers', 'methods'] as const).filter((k) => f[k].length).length;

export function Dre() {
  const [filters, setFilters] = useState<Filters>(loadFilters);
  const [panel, setPanel] = useState(false);
  const [open, setOpen] = useState<Set<string> | null>(null); // null = segue o tipo (analítico abre tudo)
  const [config, setConfig] = useState(false);
  // no celular a tabela mostra uma coluna por vez (mais o total)
  const [col, setCol] = useState<number | null>(null);
  const { me } = useSession();
  useEffect(() => { localStorage.setItem(STORE, JSON.stringify({ ...filters, savedYear: today().slice(0, 4) })); }, [filters]);
  const { data, error, reload } = useApi<Dre>(`/gestao/dre?${qs(filters)}`);
  const apply = (f: Filters) => { setFilters(f); setOpen(null); setCol(null); setPanel(false); };

  const L = (k: string) => data?.lines.find((l) => l.key === k);
  const net = L('net_revenue')?.total ?? 0;
  const isOpen = (k: string) => (open ? open.has(k) : filters.type === 'analytic');
  const toggle = (k: string) => setOpen(() => {
    const base = new Set(open ?? (filters.type === 'analytic' ? data?.lines.map((l) => l.key) : []));
    if (base.has(k)) base.delete(k); else base.add(k);
    return base;
  });
  // coluna mostrada no celular: a de hoje, se estiver no período; senão a primeira
  const shownCol = col ?? Math.max(0, data?.columns.findIndex((c) => c.from <= today() && today() <= c.to) ?? 0);
  const ccls = (i: number) => (i === shownCol ? '' : ' dre-m-hide');
  const nm = (list: PickOption[] | AccountOption[], ids: string[]) => ids.map((id) => (list as { id: string | null; name: string }[]).find((o) => (o.id ?? 'none') === id)?.name ?? (id === 'none' ? 'Sem' : '?'));
  const chips = data ? [
    `${br(filters.from)} a ${br(filters.to)}`, TOT_LABEL[filters.totalization], BASIS_LABEL[filters.basis],
    filters.type === 'analytic' ? 'Analítico' : 'Sintético',
    ...(filters.accounts.length ? [`Contas: ${nm(data.options.accounts, filters.accounts).join(', ')}`] : []),
    ...(filters.categories.length ? [`Categorias: ${nm(data.categories, filters.categories).join(', ')}`] : []),
    ...(filters.centers.length ? [`Centros: ${nm(data.options.centers, filters.centers).join(', ')}`] : []),
    ...(filters.sellers.length ? [`Vendedores: ${nm(data.options.sellers, filters.sellers).join(', ')}`] : []),
    ...(filters.methods.length ? [`Formas: ${nm(data.options.methods, filters.methods).join(', ')}`] : []),
  ] : [];

  return (
    <section className="stack fin dre" aria-labelledby="dre-title">
      <div className="page-head fin-head">
        <div>
          <small className="muted">Lever Gestão · Financeiro</small>
          <h1 id="dre-title" style={{ margin: 0 }}>DRE</h1>
        </div>
        <div className="row dre-filters" role="group" aria-label="Filtros da DRE">
          {data && data.columns.length > 1 && (
            <label className="dre-sel dre-month"><span className="sr-only">Coluna mostrada</span>
              <select value={shownCol} onChange={(e) => setCol(Number(e.target.value))} aria-label="Coluna mostrada no celular">
                {data.columns.map((c, i) => <option key={c.key} value={i}>{c.label}</option>)}
              </select>
            </label>
          )}
          <button type="button" className="secondary filter-btn" onClick={() => setPanel(true)} aria-haspopup="dialog">
            <span aria-hidden>☰</span> Filtros{activeCount(filters) ? ` (${activeCount(filters)})` : ''}
          </button>
          {data?.canManage && <button type="button" className="secondary" onClick={() => setConfig(true)}>Linhas da DRE</button>}
        </div>
      </div>
      {chips.length > 0 && <ul className="filter-chips" aria-label="Filtros aplicados">{chips.map((c) => <li key={c}>{c}</li>)}</ul>}

      {error && <div className="error" role="alert">{error.status === 403 ? 'Seu perfil não vê o financeiro. O administrador libera em Organização › Gestão de acesso.' : error.message}</div>}
      {!data && !error && <p className="muted">Carregando…</p>}

      {data && <>
        <p className="muted dre-note">
          {data.basis === 'issue' && 'Pela data de lançamento (competência): receitas e despesas na data da emissão (a venda, na data da nota); cancelados ficam fora.'}
          {data.basis === 'due' && 'Pela data de vencimento: receitas e despesas no vencimento de cada parcela; cancelados ficam fora.'}
          {data.basis === 'paid' && 'Pela data de pagamento (caixa): o que foi recebido e pago no período (baixas).'}
          {' '}Lançamentos avulsos de caixa entram na data do lançamento.
          {' '}{data.cogsSource === 'stock'
            ? 'Custo das vendas pelo estoque: quantidade vendida × custo atual do produto, na data da nota.'
            : 'Custo das vendas pelas despesas das categorias de custo.'}
        </p>
        {data.productsWithoutCost > 0 && (
          <p className="dre-warn" role="status">⚠ {data.productsWithoutCost} produto{data.productsWithoutCost === 1 ? '' : 's'} vendido{data.productsWithoutCost === 1 ? '' : 's'} no período sem custo cadastrado: entra{data.productsWithoutCost === 1 ? '' : 'm'} com custo zero. <Link to={`${GESTAO_BASE}/produtos/produtos`}>Cadastrar custos</Link></p>
        )}

        {data.cogsSource === 'stock' && (L('cogs')?.total ?? 0) === 0 && (L('revenue')?.total ?? 0) > 0 && (
          <p className="dre-warn" role="status">ⓘ Nenhuma venda com nota baixou estoque no período, então o custo das vendas está zerado e a margem bruta fica em 100%.
            {data.canManage ? ' Se a empresa não controla estoque no Lever, em “Linhas da DRE” escolha o custo pelas despesas.' : ''}</p>
        )}

        <div className="pe-kpis">
          <Kpi label="Receita líquida" value={brl(net)} sub={`receita bruta de ${brl(L('revenue')?.total ?? 0)}`} />
          <Kpi label="Lucro bruto" value={brl(L('gross_profit')?.total ?? 0)} sub={`margem bruta de ${pct(L('gross_profit')?.total ?? 0, net)}`} />
          <Kpi label="Resultado operacional" value={brl(L('operating')?.total ?? 0)} sub={`margem operacional de ${pct(L('operating')?.total ?? 0, net)}`} />
          <Kpi label="Lucro líquido" value={brl(L('net_income')?.total ?? 0)} sub={`margem líquida de ${pct(L('net_income')?.total ?? 0, net)}`} tone={(L('net_income')?.total ?? 0) < 0 ? 'neg' : undefined} />
        </div>

        <div className="card dre-card">
          <div className="table-wrap">
            <table className="dre-table" style={{ ['--dre-min' as string]: `${Math.max(560, 330 + data.columns.length * 78)}px` }}>
              <caption className="sr-only">Demonstrativo de resultado de {br(data.from)} a {br(data.to)}</caption>
              <thead>
                <tr>
                  <th scope="col" className="dre-first">Linha</th>
                  {data.columns.length > 1 && data.columns.map((c, i) => <th key={c.key} scope="col" className={`num${ccls(i)}`} title={`${br(c.from)} a ${br(c.to)}`}>{c.label}</th>)}
                  <th scope="col" className="num">Total</th>
                  <th scope="col" className="num dre-pct" title="Sobre a receita líquida do período">%</th>
                </tr>
              </thead>
              <tbody>
                {data.lines.map((l) => {
                  const can = l.kind === 'group' && l.children.length > 0;
                  const opened = can && isOpen(l.key);
                  const many = data.columns.length > 1;
                  return (
                    <Fragment key={l.key}>
                      <tr className={l.kind === 'total' ? 'dre-total' : 'dre-group'}>
                        <th scope="row" className="dre-first">
                          {can
                            ? <button type="button" className="dre-exp" aria-expanded={opened} onClick={() => toggle(l.key)}>
                                <span aria-hidden>{opened ? '▾' : '▸'}</span> {SIGN[l.key] ?? ''}{l.label}
                              </button>
                            : <span className={l.kind === 'group' ? 'dre-nokids' : ''}>{l.kind === 'total' ? '= ' : SIGN[l.key] ?? ''}{l.label}</span>}
                        </th>
                        {many && l.values.map((v, i) => <td key={i} className={`num${v < 0 ? ' neg' : ''}${ccls(i)}`}>{money(v)}</td>)}
                        <td className={`num dre-sum${l.total < 0 ? ' neg' : ''}`}>{money(l.total)}</td>
                        <td className="num muted dre-pct">{l.total ? pct(l.total, net) : ''}</td>
                      </tr>
                      {opened && l.children.map((c) => (
                        <tr key={c.id} className="dre-child">
                          <th scope="row" className="dre-first">{c.name}</th>
                          {many && c.values.map((v, i) => <td key={i} className={`num${v < 0 ? ' neg' : ''}${ccls(i)}`}>{money(v)}</td>)}
                          <td className={`num dre-sum${c.total < 0 ? ' neg' : ''}`}>{money(c.total)}</td>
                          <td className="num muted dre-pct">{c.total ? pct(c.total, net) : ''}</td>
                        </tr>
                      ))}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card dre-card">
          <h2 className="dre-h2">Fora do resultado</h2>
          <p className="muted dre-note">
            Entradas e saídas que mexem no caixa mas não são receita nem despesa: empréstimos, aportes, retiradas de sócios, compra de equipamentos, suprimento e sangria sem categoria
            {data.cogsSource === 'stock' ? ' e compras de mercadoria para o estoque (viram custo quando vendidas)' : ''}.
          </p>
          {data.outside.length === 0
            ? <p className="muted">Nada no período.</p>
            : <ul className="dre-out">{data.outside.map((o) => <li key={o.id}><span>{o.name}</span><b className={o.total < 0 ? 'neg' : ''}>{brl(o.total)}</b></li>)}</ul>}
        </div>

        {config && <Config data={data} onClose={() => setConfig(false)} onSaved={() => { setConfig(false); reload(); }} />}
      </>}
      {panel && <DreFilters initial={filters} data={data} company={me.tenant.name} onClose={() => setPanel(false)} onApply={apply} />}
    </section>
  );
}

/** Painel "Filtros e ordenação" da DRE (só vale ao aplicar). */
function DreFilters({ initial, data, company, onClose, onApply }: {
  initial: Filters; data: Dre | null; company: string; onClose: () => void; onApply: (f: Filters) => void;
}) {
  const [f, setF] = useState(initial);
  const set = <K extends keyof Filters>(k: K, v: Filters[K]) => setF((x) => ({ ...x, [k]: v }));
  const cats = data?.categories ?? [];
  const bad = f.from > f.to ? 'O fim do período vem antes do início.' : null;
  return (
    <FilterPanel onClose={onClose} onClear={() => setF(DEFAULTS())} onApply={() => { if (!bad) onApply(f); }}>
      <FilterSection title="Empresa">
        <label>Empresa<select disabled value="x"><option value="x">{company}</option></select></label>
      </FilterSection>
      <FilterSection title="Tipo de DRE">
        <div className="fsec-radios" role="radiogroup" aria-label="Tipo de DRE">
          <label><input type="radio" name="dre-type" checked={f.type === 'synthetic'} onChange={() => set('type', 'synthetic')} /> Sintético</label>
          <label><input type="radio" name="dre-type" checked={f.type === 'analytic'} onChange={() => set('type', 'analytic')} /> Analítico</label>
        </div>
        <p className="muted dre-note">Sintético mostra só as linhas; analítico já abre cada linha por categoria.</p>
        <label>Data padrão
          <select value={f.basis} onChange={(e) => set('basis', e.target.value as Basis)}>
            {(Object.keys(BASIS_LABEL) as Basis[]).map((b) => <option key={b} value={b}>{BASIS_LABEL[b]}</option>)}
          </select>
        </label>
      </FilterSection>
      <FilterSection title="Conta financeira"
        action={f.accounts.length > 0 && <button type="button" className="link-btn" onClick={() => set('accounts', [])}>Desmarcar</button>}>
        {data ? <AccountChecks accounts={data.options.accounts} value={f.accounts} onChange={(v) => set('accounts', v)} /> : <p className="muted">Carregando…</p>}
        <p className="muted dre-note">Nenhuma marcada = todas. Saldo de hoje de cada conta.</p>
      </FilterSection>
      <FilterSection title={f.type === 'analytic' ? 'DRE Analítico' : 'DRE Sintético'}>
        <label>Tipo de totalização
          <select value={f.totalization} onChange={(e) => set('totalization', e.target.value as Totalization)}>
            {(Object.keys(TOT_LABEL) as Totalization[]).map((t) => <option key={t} value={t}>{TOT_LABEL[t]}</option>)}
          </select>
        </label>
        <div className="fsec-row">
          <label>Período<input type="date" required value={f.from} onChange={(e) => set('from', e.target.value)} /></label>
          <label>até<input type="date" required value={f.to} min={f.from} onChange={(e) => set('to', e.target.value)} /></label>
        </div>
        {bad && <p className="error" role="alert">{bad}</p>}
        {f.totalization === 'day' && <p className="muted dre-note">Diária: até 62 dias no período.</p>}
        <MultiPick label="Categoria" value={f.categories} onChange={(v) => set('categories', v)}
          options={cats.map((c) => ({ id: c.id, name: c.name, active: c.active, hint: c.kind === 'category_in' ? '· receita' : '· despesa' }))} />
        <MultiPick label="Centro de resultados" value={f.centers} onChange={(v) => set('centers', v)} options={data?.options.centers ?? []} noneLabel="Sem centro" />
        <MultiPick label="Vendedor" value={f.sellers} onChange={(v) => set('sellers', v)} options={data?.options.sellers ?? []} noneLabel="Sem vendedor" />
        <MultiPick label="Forma de pagamento" value={f.methods} onChange={(v) => set('methods', v)} options={data?.options.methods ?? []} noneLabel="Sem forma" />
      </FilterSection>
    </FilterPanel>
  );
}

function Kpi({ label, value, sub, tone }: { label: string; value: string; sub: string; tone?: 'neg' }) {
  return <div className="card pe-kpi"><small>{label}</small><b className={tone}>{value}</b><span className="muted">{sub}</span></div>;
}

/** Linhas da DRE: de onde vem o custo e em que linha cai cada categoria. */
function Config({ data, onClose, onSaved }: { data: Dre; onClose: () => void; onSaved: () => void }) {
  const [cogs, setCogs] = useState(data.cogsSource);
  const [groups, setGroups] = useState<Record<string, string>>(() => Object.fromEntries(data.categories.map((c) => [c.id, c.effective])));
  const save = useSubmit(useCallback(async () => {
    const changed = data.categories.filter((c) => groups[c.id] !== c.effective).map((c) => ({ id: c.id, group: groups[c.id] }));
    await api('/gestao/dre/settings', { method: 'PUT', body: { ...(cogs !== data.cogsSource ? { cogsSource: cogs } : {}), groups: changed } });
    onSaved();
  }, [cogs, groups, data, onSaved]));
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  const list = (kind: Category['kind'], title: string, opts: string[]) => (
    <fieldset className="dre-cfg-list">
      <legend>{title}</legend>
      {data.categories.filter((c) => c.kind === kind).map((c) => (
        <label key={c.id} className="dre-cfg-row">
          <span>{c.name}{c.active ? '' : <small className="muted"> (inativa)</small>}</span>
          <select value={groups[c.id]} onChange={(e) => setGroups((g) => ({ ...g, [c.id]: e.target.value }))}>
            {opts.map((o) => <option key={o} value={o}>{data.groups.labels[o]}</option>)}
          </select>
        </label>
      ))}
    </fieldset>
  );
  return (
    <div className="modal-bg" role="presentation" onClick={onClose}>
      <div className="modal card dre-cfg" role="dialog" aria-modal="true" aria-labelledby="dre-cfg-title" onClick={(e) => e.stopPropagation()}>
        <h2 id="dre-cfg-title" className="dre-h2">Linhas da DRE</h2>
        <fieldset className="dre-cfg-list">
          <legend>Custo das vendas</legend>
          <label className="dre-radio"><input type="radio" name="cogs" checked={cogs === 'stock'} onChange={() => setCogs('stock')} />
            <span><b>Pelo estoque</b> (recomendado): quantidade vendida × custo do produto, no mês da nota. As despesas da linha “Custo das vendas” (compra de mercadoria) ficam fora do resultado.</span></label>
          <label className="dre-radio"><input type="radio" name="cogs" checked={cogs === 'expenses'} onChange={() => setCogs('expenses')} />
            <span><b>Pelas despesas</b>: o custo é o que foi lançado nas categorias da linha “Custo das vendas”. Para quem não usa estoque.</span></label>
        </fieldset>
        {list('category_in', 'Categorias de receita', data.groups.in)}
        {list('category_out', 'Categorias de despesa', data.groups.out)}
        <p className="muted dre-note">As categorias são as mesmas de Receitas e Despesas. Para criar outra, use o cadastro de categorias nessas telas.</p>
        {save.error && <p className="error" role="alert">{save.error}</p>}
        <div className="row dre-cfg-actions">
          <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
          <button type="button" disabled={save.busy} onClick={() => save.run()}>{save.busy ? 'Salvando…' : 'Salvar'}</button>
        </div>
      </div>
    </div>
  );
}
