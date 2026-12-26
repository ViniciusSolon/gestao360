import { Fragment, useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, brl, useApi, useSubmit } from '../../lib/api';
import { GESTAO_BASE } from '../menu';

/**
 * Lever Gestão › Financeiro › DRE: demonstrativo de resultado mês a mês do ano, montado com as
 * receitas, as despesas e a baixa de estoque das notas. Competência (pela emissão) ou caixa
 * (pelas baixas). Cada categoria cai na linha que a empresa escolher em "Linhas da DRE".
 */
type Regime = 'accrual' | 'cash';
interface Child { id: string; name: string; values: number[]; total: number }
interface Line { key: string; label: string; kind: 'group' | 'total'; values: number[]; total: number; children: Child[] }
interface Category { id: string; kind: 'category_in' | 'category_out'; name: string; active: boolean; group: string | null; effective: string }
interface Dre {
  year: number; regime: Regime; center: string | null; cogsSource: 'stock' | 'expenses'; canManage: boolean;
  lines: Line[]; outside: Child[]; productsWithoutCost: number; categories: Category[];
  groups: { in: string[]; out: string[]; labels: Record<string, string> };
}
interface Option { id: string; kind: string; name: string; active: boolean }

const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const SIGN: Record<string, string> = { revenue: '', deduction: '(−) ', cogs: '(−) ', opex: '(−) ', financial_in: '(+) ', financial_out: '(−) ', other_in: '(+) ', other_out: '(−) ', income_tax: '(−) ' };
const thisYear = Number(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 4));
const pct = (v: number, base: number) => (base ? `${((v / base) * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%` : '—');
const money = (v: number) => (v === 0 ? '—' : brl(v));

export function Dre() {
  const [year, setYear] = useState(thisYear);
  const [regime, setRegime] = useState<Regime>(() => (localStorage.getItem('lever.dre.regime') === 'cash' ? 'cash' : 'accrual'));
  const [center, setCenter] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [config, setConfig] = useState(false);
  // no celular a tabela mostra um mês por vez (mais o total)
  const [month, setMonth] = useState(() => Number(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(5, 7)) - 1);
  const mcls = (i: number) => (i === month ? '' : ' dre-m-hide');
  useEffect(() => { localStorage.setItem('lever.dre.regime', regime); }, [regime]);
  const { data, error, reload } = useApi<Dre>(`/gestao/dre?year=${year}&regime=${regime}${center ? `&center=${center}` : ''}`);
  const centers = (useApi<{ items: Option[] }>('/finance/options').data?.items ?? []).filter((o) => o.kind === 'center');
  const toggle = (k: string) => setOpen((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });

  const L = (k: string) => data?.lines.find((l) => l.key === k);
  const net = L('net_revenue')?.total ?? 0;
  const years = [thisYear - 2, thisYear - 1, thisYear, thisYear + 1];

  return (
    <section className="stack fin dre" aria-labelledby="dre-title">
      <div className="page-head fin-head">
        <div>
          <small className="muted">Lever Gestão · Financeiro</small>
          <h1 id="dre-title" style={{ margin: 0 }}>DRE</h1>
        </div>
        <div className="row dre-filters" role="group" aria-label="Filtros da DRE">
          <label className="dre-sel"><span className="sr-only">Ano</span>
            <select value={year} onChange={(e) => setYear(Number(e.target.value))} aria-label="Ano">
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
          </label>
          <div className="seg" role="group" aria-label="Regime">
            <button type="button" className={regime === 'accrual' ? 'on' : ''} aria-pressed={regime === 'accrual'} onClick={() => setRegime('accrual')}>Competência</button>
            <button type="button" className={regime === 'cash' ? 'on' : ''} aria-pressed={regime === 'cash'} onClick={() => setRegime('cash')}>Caixa</button>
          </div>
          <label className="dre-sel"><span className="sr-only">Centro de resultado</span>
            <select value={center} onChange={(e) => setCenter(e.target.value)} aria-label="Centro de resultado">
              <option value="">Todos os centros</option>
              {centers.map((c) => <option key={c.id} value={c.id}>{c.name}{c.active ? '' : ' (inativo)'}</option>)}
            </select>
          </label>
          <label className="dre-sel dre-month"><span className="sr-only">Mês mostrado</span>
            <select value={month} onChange={(e) => setMonth(Number(e.target.value))} aria-label="Mês mostrado no celular">
              {MONTHS.map((m, i) => <option key={m} value={i}>{m}</option>)}
            </select>
          </label>
          {data?.canManage && <button type="button" className="secondary" onClick={() => setConfig(true)}>Linhas da DRE</button>}
        </div>
      </div>

      {error && <div className="error" role="alert">{error.status === 403 ? 'Seu perfil não vê o financeiro. O administrador libera em Organização › Gestão de acesso.' : error.message}</div>}
      {!data && !error && <p className="muted">Carregando…</p>}

      {data && <>
        <p className="muted dre-note">
          {regime === 'accrual'
            ? 'Competência: receitas e despesas no mês da emissão (a venda, no mês da nota); cancelados ficam fora.'
            : 'Caixa: o que foi recebido e pago no mês (baixas).'}
          {' '}{data.cogsSource === 'stock'
            ? 'Custo das vendas pelo estoque: quantidade vendida × custo atual do produto, no mês da nota.'
            : 'Custo das vendas pelas despesas das categorias de custo.'}
        </p>
        {data.productsWithoutCost > 0 && (
          <p className="dre-warn" role="status">⚠ {data.productsWithoutCost} produto{data.productsWithoutCost === 1 ? '' : 's'} vendido{data.productsWithoutCost === 1 ? '' : 's'} em {year} sem custo cadastrado: entra{data.productsWithoutCost === 1 ? '' : 'm'} com custo zero. <Link to={`${GESTAO_BASE}/produtos/produtos`}>Cadastrar custos</Link></p>
        )}

        {data.cogsSource === 'stock' && (L('cogs')?.total ?? 0) === 0 && (L('revenue')?.total ?? 0) > 0 && (
          <p className="dre-warn" role="status">ⓘ Nenhuma venda com nota baixou estoque em {year}, então o custo das vendas está zerado e a margem bruta fica em 100%.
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
            <table className="dre-table">
              <caption className="sr-only">Demonstrativo de resultado de {year}, por mês</caption>
              <thead>
                <tr>
                  <th scope="col" className="dre-first">Linha</th>
                  {MONTHS.map((m, i) => <th key={m} scope="col" className={`num${mcls(i)}`}>{m}</th>)}
                  <th scope="col" className="num">Total</th>
                  <th scope="col" className="num dre-pct" title="Sobre a receita líquida do ano">%</th>
                </tr>
              </thead>
              <tbody>
                {data.lines.map((l) => {
                  const can = l.kind === 'group' && l.children.length > 0;
                  const isOpen = open.has(l.key);
                  return (
                    <Fragment key={l.key}>
                      <tr className={l.kind === 'total' ? 'dre-total' : 'dre-group'}>
                        <th scope="row" className="dre-first">
                          {can
                            ? <button type="button" className="dre-exp" aria-expanded={isOpen} onClick={() => toggle(l.key)}>
                                <span aria-hidden>{isOpen ? '▾' : '▸'}</span> {SIGN[l.key] ?? ''}{l.label}
                              </button>
                            : <span className={l.kind === 'group' ? 'dre-nokids' : ''}>{l.kind === 'total' ? '= ' : SIGN[l.key] ?? ''}{l.label}</span>}
                        </th>
                        {l.values.map((v, i) => <td key={i} className={`num${v < 0 ? ' neg' : ''}${mcls(i)}`}>{money(v)}</td>)}
                        <td className={`num dre-sum${l.total < 0 ? ' neg' : ''}`}>{money(l.total)}</td>
                        <td className="num muted dre-pct">{l.total ? pct(l.total, net) : ''}</td>
                      </tr>
                      {isOpen && l.children.map((c) => (
                        <tr key={c.id} className="dre-child">
                          <th scope="row" className="dre-first">{c.name}</th>
                          {c.values.map((v, i) => <td key={i} className={`num${v < 0 ? ' neg' : ''}${mcls(i)}`}>{money(v)}</td>)}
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
            Entradas e saídas que mexem no caixa mas não são receita nem despesa: empréstimos, aportes, retiradas de sócios, compra de equipamentos
            {data.cogsSource === 'stock' ? ' e compras de mercadoria para o estoque (viram custo quando vendidas)' : ''}.
          </p>
          {data.outside.length === 0
            ? <p className="muted">Nada em {year}.</p>
            : <ul className="dre-out">{data.outside.map((o) => <li key={o.id}><span>{o.name}</span><b className={o.total < 0 ? 'neg' : ''}>{brl(o.total)}</b></li>)}</ul>}
        </div>

        {config && <Config data={data} onClose={() => setConfig(false)} onSaved={() => { setConfig(false); reload(); }} />}
      </>}
    </section>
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
