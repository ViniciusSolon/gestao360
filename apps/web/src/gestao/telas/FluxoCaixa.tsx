import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, brl, toCents, useApi, useSubmit } from '../../lib/api';
import { GESTAO_BASE } from '../menu';
import { AccountChecks, FilterPanel, FilterSection, MultiPick, type AccountOption, type PickOption } from '../FiltroPainel';
import { centsToInput, dayBR, MoneyInput } from '../financeiro';
import { currentTenantParams, loadTenantParams, useTenantParams } from '../../lib/params';

/**
 * Lever Gestão › Financeiro › Fluxo de caixa: saldo de hoje por conta, projeção dos próximos 30/60/90
 * dias pelos vencimentos (com o dia em que falta dinheiro) e o realizado no período, dia a dia.
 * A DRE diz se a empresa dá lucro; o fluxo diz se vai faltar dinheiro.
 */
type Scenario = 'confirmed' | 'all';
type Group = 'day' | 'week' | 'month';
interface Acc extends AccountOption { openingCents: number | null; openingDate: string | null }
interface Day { date: string; in: number; out: number; net: number; balance: number }
interface Period { key: string; from: string; to: string; in: number; out: number; net: number; balance: number }
interface Part { id: string | null; name: string; in: number; out: number }
interface Flow {
  today: string; from: string; to: string; group: Group; horizon: number; scenario: Scenario; filtered: boolean; canWrite: boolean;
  accounts: Acc[]; totalBalance: number;
  realized: { opening: number; in: number; out: number; closing: number; days: Day[]; periods: Period[]; byCategory: Part[]; byCenter: Part[] };
  projection: {
    start: number; until: string; days: Day[]; firstNegative: Day | null; lowest: Day; in: number; out: number;
    overdue: { receivableCents: number; receivableCount: number; payableCents: number; payableCount: number };
  };
  options: { accounts: PickOption[]; centers: PickOption[]; categories: (PickOption & { kind: 'in' | 'out' })[]; methods: PickOption[] };
}
interface Filters { from: string; to: string; group: Group; accounts: string[]; centers: string[]; categories: string[]; scenario: Scenario }

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const DEFAULTS = (scenario: Scenario = currentTenantParams()?.fluxo.scenario ?? 'confirmed'): Filters => ({ from: `${today().slice(0, 7)}-01`, to: today(), group: 'day', accounts: [], centers: [], categories: [], scenario });
const GROUP_LABEL: Record<Group, string> = { day: 'Dia', week: 'Semana', month: 'Mês' };
const short = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const money = (v: number) => (v === 0 ? '—' : brl(v));

export function FluxoCaixa() {
  const tp = useTenantParams();
  const [failed, setFailed] = useState(false);
  useEffect(() => { loadTenantParams().catch(() => setFailed(true)); }, []);
  if (!tp && !failed) return <p className="muted" role="status">Carregando…</p>;
  // projeção e cenário ao abrir: o padrão da empresa (Configurações › Parâmetros)
  return <FluxoTela initial={tp?.params.fluxo ?? { horizon: 30, scenario: 'confirmed' }} />;
}

function FluxoTela({ initial }: { initial: { horizon: number; scenario: Scenario } }) {
  const [filters, setFilters] = useState<Filters>(() => DEFAULTS(initial.scenario));
  const [horizon, setHorizon] = useState(initial.horizon);
  const [panel, setPanel] = useState(false);
  const [dayOpen, setDayOpen] = useState<string | null>(null);
  const [dialog, setDialog] = useState<null | 'transfer' | 'entry' | { opening: Acc }>(null);
  const [allDays, setAllDays] = useState(false);
  const [ver, setVer] = useState(0);
  const saved = () => { setDialog(null); setVer((v) => v + 1); reload(); };
  const q = useMemo(() => {
    const p = new URLSearchParams({ from: filters.from, to: filters.to, group: filters.group, scenario: filters.scenario, horizon: String(horizon) });
    for (const k of ['accounts', 'centers', 'categories'] as const) if (filters[k].length) p.set(k, filters[k].join(','));
    return p.toString();
  }, [filters, horizon]);
  const { data, error, reload } = useApi<Flow>(`/gestao/fluxo-caixa?${q}`);
  const active = (['accounts', 'centers', 'categories'] as const).filter((k) => filters[k].length).length;
  const pr = data?.projection;
  const moved = (d: Day) => d.in !== 0 || d.out !== 0;

  return (
    <section className="stack fin fc" aria-labelledby="fc-title">
      <div className="page-head fin-head">
        <div>
          <small className="muted">Lever Gestão · Financeiro</small>
          <h1 id="fc-title" style={{ margin: 0 }}>Fluxo de caixa</h1>
        </div>
        <div className="row dre-filters" role="group" aria-label="Ações">
          <button type="button" className="secondary filter-btn" onClick={() => setPanel(true)} aria-haspopup="dialog">
            <span aria-hidden>☰</span> Filtros{active ? ` (${active})` : ''}
          </button>
          {data?.canWrite && <>
            <button type="button" className="secondary" onClick={() => setDialog('transfer')}>Transferir entre contas</button>
            <button type="button" onClick={() => setDialog('entry')}>Lançamento avulso</button>
          </>}
        </div>
      </div>

      {error && <div className="error" role="alert">{error.status === 403 ? 'Seu perfil não vê o financeiro. O administrador libera em Organização › Gestão de acesso.' : error.message}</div>}
      {!data && !error && <p className="muted">Carregando…</p>}

      {data && pr && <>
        {/* 1. saldo hoje por conta */}
        <h2 className="fc-h2">Saldo hoje</h2>
        <div className="fc-accounts">
          <div className="card fc-acc fc-total">
            <small>Total</small><b className={data.totalBalance < 0 ? 'neg' : ''}>{brl(data.totalBalance)}</b>
            <span className="muted">em {data.accounts.length} conta{data.accounts.length === 1 ? '' : 's'}</span>
          </div>
          {data.accounts.map((a) => (
            <div key={a.id ?? 'none'} className="card fc-acc">
              <small>{a.name}{!a.active && ' (inativa)'}</small>
              <b className={a.balanceCents < 0 ? 'neg' : ''}>{brl(a.balanceCents)}</b>
              {a.id ? (
                <span className="muted">
                  {a.openingDate ? `saldo inicial ${brl(a.openingCents ?? 0)} em ${dayBR(a.openingDate)}` : 'sem saldo inicial'}
                  {data.canWrite && <> · <button type="button" className="link-btn" onClick={() => setDialog({ opening: a })}>{a.openingDate ? 'alterar' : 'informar'}</button></>}
                </span>
              ) : <span className="muted">baixas sem conta informada</span>}
            </div>
          ))}
        </div>
        {data.accounts.some((a) => a.id && !a.openingDate) && (
          <p className="dre-warn" role="status">ⓘ Sem o saldo inicial, o sistema só conhece as entradas e saídas, não o saldo de verdade. Informe “saldo em dd/mm” de cada conta (o saldo do extrato do banco naquele dia).</p>
        )}

        {/* 2. projeção */}
        <div className="card fc-card">
          <div className="fc-card-head">
            <h2 className="fc-h2">Projeção</h2>
            <div className="row" style={{ gap: '.5rem', flexWrap: 'wrap' }}>
              <div className="seg" role="group" aria-label="Horizonte">
                {[30, 60, 90].map((h) => <button key={h} type="button" className={horizon === h ? 'on' : ''} aria-pressed={horizon === h} onClick={() => setHorizon(h)}>{h} dias</button>)}
              </div>
              <div className="seg" role="group" aria-label="Cenário">
                <button type="button" className={filters.scenario === 'confirmed' ? 'on' : ''} aria-pressed={filters.scenario === 'confirmed'} onClick={() => setFilters({ ...filters, scenario: 'confirmed' })}>Confirmados</button>
                <button type="button" className={filters.scenario === 'all' ? 'on' : ''} aria-pressed={filters.scenario === 'all'} onClick={() => setFilters({ ...filters, scenario: 'all' })}>Com previstos</button>
              </div>
            </div>
          </div>
          {pr.firstNegative ? (
            <p className="fc-alert" role="alert"><span aria-hidden>⚠</span> <b>Em {dayBR(pr.firstNegative.date)} faltam {brl(-pr.firstNegative.balance)}.</b> O saldo fica negativo nesse dia{pr.lowest.balance < pr.firstNegative.balance ? ` e chega a ${brl(pr.lowest.balance)} em ${dayBR(pr.lowest.date)}` : ''}.</p>
          ) : !data.filtered && <p className="fc-okmsg" role="status"><span aria-hidden>✓</span> O saldo não fica negativo nos próximos {horizon} dias (menor saldo: {brl(pr.lowest.balance)} em {dayBR(pr.lowest.date)}).</p>}
          <div className="pe-kpis">
            <Kpi label={data.filtered ? 'Início (filtro)' : 'Saldo hoje'} value={brl(pr.start)} />
            <Kpi label="A receber" value={brl(pr.in)} tone="pos" />
            <Kpi label="A pagar" value={brl(pr.out)} tone="neg" />
            <Kpi label={`Saldo em ${dayBR(pr.until)}`} value={brl(pr.days.at(-1)?.balance ?? pr.start)} tone={(pr.days.at(-1)?.balance ?? 0) < 0 ? 'neg' : undefined} />
          </div>
          <BalanceChart days={pr.days} label={`Saldo projetado dia a dia, de ${dayBR(data.today)} a ${dayBR(pr.until)}`} onPick={setDayOpen} />
          {(pr.overdue.receivableCount > 0 || pr.overdue.payableCount > 0) && (
            <div className="fc-overdue">
              <b>Vencidos e não baixados (fora da projeção)</b>
              <span>A receber: {brl(pr.overdue.receivableCents)} em {pr.overdue.receivableCount} título{pr.overdue.receivableCount === 1 ? '' : 's'} · <Link to={`${GESTAO_BASE}/financeiro/receitas`}>ver</Link></span>
              <span>A pagar: {brl(pr.overdue.payableCents)} em {pr.overdue.payableCount} título{pr.overdue.payableCount === 1 ? '' : 's'} · <Link to={`${GESTAO_BASE}/financeiro/despesas`}>ver</Link></span>
              <small className="muted">Não entram como garantidos porque podem não entrar (ou já foram pagos e falta dar baixa).</small>
            </div>
          )}
          <DayTable days={allDays ? pr.days : pr.days.filter((d, i) => i === 0 || moved(d))} onPick={setDayOpen} caption="Projeção dia a dia" />
          <button type="button" className="link-btn" onClick={() => setAllDays(!allDays)}>{allDays ? 'Mostrar só os dias com movimento' : 'Mostrar todos os dias'}</button>
        </div>

        {/* 3. realizado */}
        <div className="card fc-card">
          <div className="fc-card-head">
            <h2 className="fc-h2">Realizado de {dayBR(data.from)} a {dayBR(data.to)}</h2>
            <div className="seg" role="group" aria-label="Agrupar por">
              {(Object.keys(GROUP_LABEL) as Group[]).map((g) => <button key={g} type="button" className={filters.group === g ? 'on' : ''} aria-pressed={filters.group === g} onClick={() => setFilters({ ...filters, group: g })}>{GROUP_LABEL[g]}</button>)}
            </div>
          </div>
          {data.filtered && <p className="muted dre-note">Com filtro de categoria ou centro, o saldo acumulado começa em zero no início do período (é o resultado do filtro, não o saldo das contas).</p>}
          <div className="pe-kpis">
            <Kpi label="Saldo inicial" value={brl(data.realized.opening)} />
            <Kpi label="Entradas" value={brl(data.realized.in)} tone="pos" />
            <Kpi label="Saídas" value={brl(data.realized.out)} tone="neg" />
            <Kpi label="Saldo final" value={brl(data.realized.closing)} tone={data.realized.closing < 0 ? 'neg' : undefined} />
          </div>
          <BalanceChart days={data.realized.days} label={`Saldo realizado dia a dia, de ${dayBR(data.from)} a ${dayBR(data.to)}`} onPick={setDayOpen} />
          <PeriodTable periods={data.realized.periods} group={data.group} onPick={setDayOpen} />
          <div className="fc-parts">
            <Parts title="Por categoria" parts={data.realized.byCategory} />
            <Parts title="Por centro de resultado" parts={data.realized.byCenter} />
          </div>
        </div>

        <Avulsos key={ver} canWrite={data.canWrite} onChanged={reload} />
      </>}

      {panel && data && <FcFilters initial={filters} data={data} onClose={() => setPanel(false)} onApply={(f) => { setFilters(f); setPanel(false); }} />}
      {dayOpen && <DayDialog date={dayOpen} filters={filters} onClose={() => setDayOpen(null)} />}
      {dialog === 'transfer' && data && <TransferDialog accounts={data.options.accounts.filter((a) => a.active)} onClose={() => setDialog(null)} onSaved={saved} />}
      {dialog === 'entry' && data && <EntryDialog data={data} onClose={() => setDialog(null)} onSaved={saved} />}
      {dialog && typeof dialog === 'object' && <OpeningDialog acc={dialog.opening} onClose={() => setDialog(null)} onSaved={saved} />}
    </section>
  );
}

function Kpi({ label, value, tone }: { label: string; value: string; tone?: 'neg' | 'pos' }) {
  return <div className="card pe-kpi"><small>{label}</small><b className={tone}>{value}</b></div>;
}

/** Linha do saldo dia a dia (uma série): zero marcado, área abaixo de zero destacada, dica ao passar o mouse. */
function BalanceChart({ days, label, onPick }: { days: Day[]; label: string; onPick: (d: string) => void }) {
  const [hover, setHover] = useState<number | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  if (days.length < 2) return null;
  const W = 720; const H = 180; const PL = 8; const PR = 8; const PT = 14; const PB = 6;
  const vals = days.map((d) => d.balance);
  let min = Math.min(0, ...vals); let max = Math.max(0, ...vals);
  if (min === max) max = min + 100;
  const pad = (max - min) * 0.08; min -= min < 0 ? pad : 0; max += pad;
  const x = (i: number) => PL + (i / (days.length - 1)) * (W - PL - PR);
  const y = (v: number) => PT + ((max - v) / (max - min)) * (H - PT - PB);
  const path = days.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(d.balance).toFixed(1)}`).join('');
  const zero = y(0);
  const ticks = [0, Math.floor((days.length - 1) / 2), days.length - 1];
  const pick = (clientX: number) => {
    const r = svg.current!.getBoundingClientRect();
    const i = Math.round(((clientX - r.left) / r.width * W - PL) / (W - PL - PR) * (days.length - 1));
    return Math.max(0, Math.min(days.length - 1, i));
  };
  const h = hover !== null ? days[hover] : null;
  return (
    <figure className="fc-chart">
      <svg ref={svg} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} preserveAspectRatio="none"
        onMouseMove={(e) => setHover(pick(e.clientX))} onMouseLeave={() => setHover(null)} onClick={(e) => onPick(days[pick(e.clientX)].date)}>
        <defs>
          <clipPath id="fc-below"><rect x="0" y={zero} width={W} height={Math.max(0, H - zero)} /></clipPath>
        </defs>
        <line x1={PL} x2={W - PR} y1={zero} y2={zero} className="fc-zero" />
        <path d={`${path}L${x(days.length - 1)},${zero}L${x(0)},${zero}Z`} className="fc-area-neg" clipPath="url(#fc-below)" />
        <path d={path} className="fc-line" vectorEffect="non-scaling-stroke" />
        {h && <line x1={x(hover!)} x2={x(hover!)} y1={PT} y2={H - PB} className="fc-cross" />}
      </svg>
      <div className="fc-ticks" aria-hidden>{ticks.map((i) => <span key={i}>{short(days[i].date)}</span>)}</div>
      {h && (
        <div className="fc-tip" style={{ left: `${(x(hover!) / W) * 100}%` }} role="status">
          <b>{dayBR(h.date)}</b>
          <span>Saldo <b className={h.balance < 0 ? 'neg' : ''}>{brl(h.balance)}</b></span>
          {h.in > 0 && <span>Entradas {brl(h.in)}</span>}
          {h.out > 0 && <span>Saídas {brl(h.out)}</span>}
        </div>
      )}
      <figcaption className="muted">Clique num dia para ver os lançamentos.</figcaption>
    </figure>
  );
}

function DayTable({ days, onPick, caption }: { days: Day[]; onPick: (d: string) => void; caption: string }) {
  return (
    <div className="table-wrap">
      <table className="fc-table">
        <caption className="sr-only">{caption}</caption>
        <thead><tr><th scope="col">Data</th><th scope="col" className="num">Entradas</th><th scope="col" className="num">Saídas</th><th scope="col" className="num fc-net">Saldo do dia</th><th scope="col" className="num">Saldo acumulado</th></tr></thead>
        <tbody>
          {days.map((d) => (
            <tr key={d.date}>
              <th scope="row"><button type="button" className="link-btn" onClick={() => onPick(d.date)}>{dayBR(d.date)}</button></th>
              <td className="num pos">{money(d.in)}</td>
              <td className="num neg">{d.out ? brl(-d.out) : '—'}</td>
              <td className={`num fc-net${d.net < 0 ? ' neg' : ''}`}>{money(d.net)}</td>
              <td className={`num fc-bal${d.balance < 0 ? ' neg' : ''}`}>{brl(d.balance)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PeriodTable({ periods, group, onPick }: { periods: Period[]; group: Group; onPick: (d: string) => void }) {
  const label = (p: Period) => (group === 'day' ? dayBR(p.from) : group === 'week' ? `${short(p.from)} a ${short(p.to)}` : `${p.from.slice(5, 7)}/${p.from.slice(0, 4)}`);
  return (
    <div className="table-wrap">
      <table className="fc-table">
        <caption className="sr-only">Realizado por {GROUP_LABEL[group].toLowerCase()}</caption>
        <thead><tr><th scope="col">{GROUP_LABEL[group]}</th><th scope="col" className="num">Entradas</th><th scope="col" className="num">Saídas</th><th scope="col" className="num fc-net">Resultado</th><th scope="col" className="num">Saldo acumulado</th></tr></thead>
        <tbody>
          {periods.map((p) => (
            <tr key={p.key}>
              <th scope="row">{group === 'day' ? <button type="button" className="link-btn" onClick={() => onPick(p.from)}>{label(p)}</button> : label(p)}</th>
              <td className="num pos">{money(p.in)}</td>
              <td className="num neg">{p.out ? brl(-p.out) : '—'}</td>
              <td className={`num fc-net${p.net < 0 ? ' neg' : ''}`}>{money(p.net)}</td>
              <td className={`num fc-bal${p.balance < 0 ? ' neg' : ''}`}>{brl(p.balance)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Parts({ title, parts }: { title: string; parts: Part[] }) {
  return (
    <div>
      <h3 className="fc-h3">{title}</h3>
      {parts.length === 0 ? <p className="muted">Nada no período.</p> : (
        <table className="fc-table fc-parts-table">
          <thead><tr><th scope="col">Nome</th><th scope="col" className="num">Entradas</th><th scope="col" className="num">Saídas</th></tr></thead>
          <tbody>{parts.map((p) => <tr key={p.id ?? p.name}><th scope="row">{p.name}</th><td className="num pos">{money(p.in)}</td><td className="num neg">{p.out ? brl(-p.out) : '—'}</td></tr>)}</tbody>
        </table>
      )}
    </div>
  );
}

interface DayItem { dir: 'in' | 'out'; v: number; src: string; ref: string; description: string | null; party: string | null; account: string | null; category: string | null; center: string | null; recurring?: boolean }
const SRC: Record<string, string> = { receivable: 'Receita', payable: 'Despesa', cash: 'Avulso', transfer: 'Transferência', order: 'Pedido sem nota' };

/** Os lançamentos de um dia: o que entrou/saiu e o que vence. */
function DayDialog({ date, filters, onClose }: { date: string; filters: Filters; onClose: () => void }) {
  const p = new URLSearchParams({ date, scenario: filters.scenario });
  for (const k of ['accounts', 'centers', 'categories'] as const) if (filters[k].length) p.set(k, filters[k].join(','));
  const { data, error } = useApi<{ realized: DayItem[]; projected: DayItem[] }>(`/gestao/fluxo-caixa/dia?${p}`);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  const list = (items: DayItem[], empty: string) => (items.length === 0 ? <p className="muted">{empty}</p> : (
    <ul className="fc-items">
      {items.map((i, n) => (
        <li key={`${i.ref}-${n}`}>
          <span>
            <b>{i.description ?? SRC[i.src]}</b>
            <small className="muted">{[SRC[i.src], i.party, i.account, i.category, i.center, i.recurring ? 'recorrente' : null].filter(Boolean).join(' · ')}</small>
          </span>
          <b className={i.dir === 'in' ? 'pos' : 'neg'}>{brl(i.dir === 'in' ? i.v : -i.v)}</b>
        </li>
      ))}
    </ul>
  ));
  return (
    <div className="modal-bg" role="presentation" onClick={onClose}>
      <div className="modal card stack fc" role="dialog" aria-modal="true" aria-labelledby="fc-day" onClick={(e) => e.stopPropagation()}>
        <h2 id="fc-day" className="dre-h2">{dayBR(date)}</h2>
        {error && <p className="error">{error.message}</p>}
        {!data && !error && <p className="muted">Carregando…</p>}
        {data && <>
          <h3 className="fc-h3">Entrou e saiu</h3>
          {list(data.realized, 'Nenhum movimento nesse dia.')}
          {date >= today() && <><h3 className="fc-h3">Vence nesse dia (em aberto)</h3>{list(data.projected, 'Nada vencendo.')}</>}
        </>}
        <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="secondary" onClick={onClose}>Fechar</button></div>
      </div>
    </div>
  );
}

function FcFilters({ initial, data, onClose, onApply }: { initial: Filters; data: Flow; onClose: () => void; onApply: (f: Filters) => void }) {
  const [f, setF] = useState(initial);
  const set = <K extends keyof Filters>(k: K, v: Filters[K]) => setF((x) => ({ ...x, [k]: v }));
  const bad = f.from > f.to ? 'O fim do período vem antes do início.' : null;
  return (
    <FilterPanel onClose={onClose} onClear={() => setF(DEFAULTS())} onApply={() => { if (!bad) onApply(f); }}>
      <FilterSection title="Conta financeira" action={f.accounts.length > 0 && <button type="button" className="link-btn" onClick={() => set('accounts', [])}>Desmarcar</button>}>
        <AccountChecks accounts={data.accounts} value={f.accounts} onChange={(v) => set('accounts', v)} />
        <p className="muted dre-note">Nenhuma marcada = todas.</p>
      </FilterSection>
      <FilterSection title="Realizado">
        <div className="fsec-row">
          <label>Período<input type="date" required value={f.from} max={today()} onChange={(e) => set('from', e.target.value)} /></label>
          <label>até<input type="date" required value={f.to} min={f.from} onChange={(e) => set('to', e.target.value)} /></label>
        </div>
        {bad && <p className="error" role="alert">{bad}</p>}
        <label>Agrupar por
          <select value={f.group} onChange={(e) => set('group', e.target.value as Group)}>
            {(Object.keys(GROUP_LABEL) as Group[]).map((g) => <option key={g} value={g}>{GROUP_LABEL[g]}</option>)}
          </select>
        </label>
      </FilterSection>
      <FilterSection title="Projeção">
        <div className="fsec-radios" role="radiogroup" aria-label="Cenário">
          <label><input type="radio" name="fc-sc" checked={f.scenario === 'confirmed'} onChange={() => set('scenario', 'confirmed')} /> Só confirmados</label>
          <label><input type="radio" name="fc-sc" checked={f.scenario === 'all'} onChange={() => set('scenario', 'all')} /> Com previstos e recorrentes</label>
        </div>
        <p className="muted dre-note">Previstos: pedidos ainda sem nota, pela cobrança do pedido. Recorrentes: receitas e despesas mensais.</p>
      </FilterSection>
      <FilterSection title="Outros filtros">
        <MultiPick label="Centro de resultados" value={f.centers} onChange={(v) => set('centers', v)} options={data.options.centers} noneLabel="Sem centro" />
        <MultiPick label="Categoria" value={f.categories} onChange={(v) => set('categories', v)}
          options={data.options.categories.map((c) => ({ ...c, hint: c.kind === 'in' ? '· receita' : '· despesa' }))} />
      </FilterSection>
    </FilterPanel>
  );
}

export function Dialog({ title, onClose, onSubmit, busy, error, ok, children, submitLabel = 'Salvar' }: {
  title: string; onClose: () => void; onSubmit: () => void; busy: boolean; error: string | null; ok: boolean; children: React.ReactNode; submitLabel?: string;
}) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <div className="modal-bg" role="presentation" onClick={onClose}>
      <form className="card modal stack" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => { e.preventDefault(); if (ok) onSubmit(); }}>
        <h2 className="dre-h2">{title}</h2>
        {children}
        {error && <div className="error" role="alert">{error}</div>}
        <div className="row" style={{ gap: '.5rem', justifyContent: 'flex-end' }}>
          <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
          <button disabled={busy || !ok}>{busy ? 'Salvando…' : submitLabel}</button>
        </div>
      </form>
    </div>
  );
}

function OpeningDialog({ acc, onClose, onSaved }: { acc: Acc; onClose: () => void; onSaved: () => void }) {
  const [value, setValue] = useState(acc.openingCents !== null ? centsToInput(Math.abs(acc.openingCents)) : '');
  const [neg, setNeg] = useState((acc.openingCents ?? 0) < 0);
  const [date, setDate] = useState(acc.openingDate ?? today());
  const cents = value.trim() === '' ? 0 : toCents(value);
  const save = useSubmit(async (clear?: boolean) => {
    await api(`/gestao/fluxo-caixa/contas/${acc.id}/saldo-inicial`, { method: 'PUT', body: clear ? { openingCents: null, openingDate: null } : { openingCents: neg ? -cents : cents, openingDate: date } });
    onSaved();
  });
  return (
    <Dialog title={`Saldo inicial · ${acc.name}`} onClose={onClose} onSubmit={() => save.run()} busy={save.busy} error={save.error} ok={Number.isFinite(cents) && !!date}>
      <p className="muted dre-note">O saldo da conta no começo do dia escolhido (o do extrato do banco). A partir dele o Lever soma as baixas, transferências e lançamentos.</p>
      <label>Saldo em<input type="date" required max={today()} value={date} onChange={(e) => setDate(e.target.value)} /></label>
      <label>Valor<MoneyInput value={value} onChange={setValue} /></label>
      <label className="chk"><input type="checkbox" checked={neg} onChange={(e) => setNeg(e.target.checked)} /> Saldo negativo (cheque especial)</label>
      {acc.openingDate && <button type="button" className="link-btn" onClick={() => save.run(true)}>Remover saldo inicial</button>}
    </Dialog>
  );
}

export function TransferDialog({ accounts, onClose, onSaved }: { accounts: PickOption[]; onClose: () => void; onSaved: () => void }) {
  const [from, setFrom] = useState(accounts[0]?.id ?? '');
  const [to, setTo] = useState(accounts[1]?.id ?? '');
  const [value, setValue] = useState('');
  const [date, setDate] = useState(today());
  const [note, setNote] = useState('');
  const cents = toCents(value);
  const ok = !!from && !!to && from !== to && Number.isFinite(cents) && cents > 0;
  const save = useSubmit(async () => {
    await api('/gestao/fluxo-caixa/transferencias', { method: 'POST', body: { fromAccountId: from, toAccountId: to, amountCents: cents, date, note: note || null } });
    onSaved();
  });
  return (
    <Dialog title="Transferir entre contas" onClose={onClose} onSubmit={() => save.run()} busy={save.busy} error={save.error} ok={ok}>
      <p className="muted dre-note">Resgate, depósito do caixa no banco, aplicação: muda o saldo de cada conta, mas não o total. Não é receita nem despesa.</p>
      <div className="fsec-row">
        <label>De<select value={from} onChange={(e) => setFrom(e.target.value)}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
        <label>Para<select value={to} onChange={(e) => setTo(e.target.value)}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
      </div>
      {from && from === to && <small className="error">Escolha duas contas diferentes.</small>}
      <div className="fsec-row">
        <label>Valor<MoneyInput value={value} onChange={setValue} /></label>
        <label>Data<input type="date" required max={today()} value={date} onChange={(e) => setDate(e.target.value)} /></label>
      </div>
      <label>Observação (opcional)<input maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></label>
    </Dialog>
  );
}

function EntryDialog({ data, onClose, onSaved }: { data: Flow; onClose: () => void; onSaved: () => void }) {
  const [dir, setDir] = useState<'in' | 'out'>('out');
  const accounts = data.options.accounts.filter((a) => a.active);
  const [account, setAccount] = useState(accounts[0]?.id ?? '');
  const [value, setValue] = useState('');
  const [date, setDate] = useState(today());
  const [desc, setDesc] = useState('');
  const [category, setCategory] = useState('');
  const [center, setCenter] = useState('');
  const cents = toCents(value);
  const ok = !!account && Number.isFinite(cents) && cents > 0 && desc.trim().length > 0;
  const save = useSubmit(async () => {
    await api('/gestao/fluxo-caixa/lancamentos', { method: 'POST', body: { direction: dir, accountId: account, amountCents: cents, date, description: desc.trim(), categoryId: category || null, centerId: center || null } });
    onSaved();
  });
  const cats = data.options.categories.filter((c) => c.kind === dir && c.active);
  return (
    <Dialog title="Lançamento avulso de caixa" onClose={onClose} onSubmit={() => save.run()} busy={save.busy} error={save.error} ok={ok}>
      <p className="muted dre-note">Dinheiro que entrou ou saiu sem título: tarifa bancária, sangria, suprimento. Já conta como realizado.</p>
      <div className="seg" role="group" aria-label="Tipo">
        <button type="button" className={dir === 'out' ? 'on' : ''} aria-pressed={dir === 'out'} onClick={() => { setDir('out'); setCategory(''); }}>Saída</button>
        <button type="button" className={dir === 'in' ? 'on' : ''} aria-pressed={dir === 'in'} onClick={() => { setDir('in'); setCategory(''); }}>Entrada</button>
      </div>
      <label>Descrição<input required maxLength={200} placeholder={dir === 'out' ? 'Ex.: Tarifa do boleto, sangria' : 'Ex.: Suprimento de caixa'} value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
      <div className="fsec-row">
        <label>Valor<MoneyInput value={value} onChange={setValue} /></label>
        <label>Data<input type="date" required max={today()} value={date} onChange={(e) => setDate(e.target.value)} /></label>
      </div>
      <label>Conta<select value={account} onChange={(e) => setAccount(e.target.value)}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
      <div className="fsec-row">
        <label>Categoria
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">Sem categoria (fora da DRE)</option>
            {cats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <label>Centro
          <select value={center} onChange={(e) => setCenter(e.target.value)}>
            <option value="">Sem centro</option>
            {data.options.centers.filter((c) => c.active).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
      </div>
      <small className="muted">Com categoria (ex.: tarifa em “Despesas financeiras”), entra na DRE. Sem categoria (sangria, suprimento), só mexe no caixa.</small>
    </Dialog>
  );
}

interface Entry { id: string; direction: 'in' | 'out'; account: string; date: string; amountCents: number; description: string; category: string | null; center: string | null; status: 'done' | 'canceled'; createdBy: string | null }

/** Lançamentos avulsos dos últimos 90 dias, com estorno. */
function Avulsos({ canWrite, onChanged }: { canWrite: boolean; onChanged: () => void }) {
  const { data, reload } = useApi<{ items: Entry[] }>('/gestao/fluxo-caixa/lancamentos');
  const cancel = useSubmit(async (id: string) => {
    if (!window.confirm('Estornar este lançamento? Ele deixa de contar no saldo (o registro fica).')) return;
    await api(`/gestao/fluxo-caixa/lancamentos/${id}/cancelar`, { method: 'POST' });
    reload(); onChanged();
  });
  if (!data || data.items.length === 0) return null;
  return (
    <div className="card fc-card">
      <h2 className="fc-h2">Lançamentos avulsos (90 dias)</h2>
      {cancel.error && <p className="error" role="alert">{cancel.error}</p>}
      <ul className="fc-items">
        {data.items.map((e) => (
          <li key={e.id} className={e.status === 'canceled' ? 'fc-canceled' : ''}>
            <span>
              <b>{e.description}</b>
              <small className="muted">{[dayBR(e.date), e.account, e.category ?? 'sem categoria', e.center, e.createdBy, e.status === 'canceled' ? 'estornado' : null].filter(Boolean).join(' · ')}</small>
            </span>
            <span className="row" style={{ gap: '.6rem' }}>
              <b className={e.direction === 'in' ? 'pos' : 'neg'}>{brl(e.direction === 'in' ? e.amountCents : -e.amountCents)}</b>
              {canWrite && e.status === 'done' && <button type="button" className="link-btn" disabled={cancel.busy} onClick={() => cancel.run(e.id)}>Estornar</button>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
