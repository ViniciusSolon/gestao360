import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { brl, useApi } from '../../lib/api';
import { GESTAO_BASE } from '../menu';
import { qtyBR, useStockCfg, type StockCfg } from './indicadores';

/**
 * Lever Gestão › Produtos › Painel do estoque: valor parado e em movimento, situação dos
 * produtos (abaixo do mínimo, disponível negativo, ruptura), entradas × saídas no período,
 * valor por categoria, curva ABC e as listas de reposição, ruptura, parados e mais vendidos.
 * Valores a custo ou a preço de venda (o produto sem custo fica fora da base "custo").
 */
type Base = 'cost' | 'price';
interface Item {
  id: string; code: number; sku: string; name: string; unit: string; ea: number; sc: number; ed: number; em: number | null; need: number;
  need_kind: 'np' | 'nc'; coverage: number | null; out_qty: number; cost_cents: number | null; price_cents: number; abc: 'A' | 'B' | 'C' | null;
  stock_cost: number; stock_price: number; out_price: number;
}
interface Money { stock: number; committed: number; out: number; idle: number; need: number }
interface Bucket { start: string; moves: number; cost: { in: number; out: number; sale: number }; price: { in: number; out: number; sale: number } }
interface Dash {
  days: number; unit: 'day' | 'week' | 'month'; ruptureDays: number;
  counts: Record<'products' | 'withStock' | 'withoutStock' | 'withoutCost' | 'withMin' | 'below' | 'short' | 'committed' | 'np' | 'nc' | 'idle' | 'rupture' | 'moving', number>;
  value: Record<Base, Money>; turnover: Record<Base, number | null>;
  abc: Record<'A' | 'B' | 'C', { items: number; value: number }>;
  series: Bucket[]; categories: { name: string; cost: number; price: number; items: number }[];
  lists: Record<'replenish' | 'rupture' | 'idle' | 'topOut', Item[]>;
}

const PERIODS = [[30, '30 dias'], [90, '90 dias'], [180, '6 meses'], [365, '12 meses']] as const;
const PROD = `${GESTAO_BASE}/produtos/produtos`;
const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
/** R$ compacto para eixos e rótulos: "R$ 12,4 mil", "R$ 1,2 mi". */
const brlShort = (c: number) => {
  const v = c / 100; const a = Math.abs(v);
  const f = (x: number, s: string) => `R$ ${x.toLocaleString('pt-BR', { maximumFractionDigits: x < 10 ? 1 : 0 })} ${s}`;
  return a >= 1e6 ? f(v / 1e6, 'mi') : a >= 1e3 ? f(v / 1e3, 'mil') : `R$ ${Math.round(v).toLocaleString('pt-BR')}`;
};
const bucketLabel = (iso: string, unit: Dash['unit'], long = false) => {
  const [y, m, d] = iso.split('-').map(Number);
  if (unit === 'month') return long ? `${MONTHS[m - 1]} de ${y}` : `${MONTHS[m - 1]}${m === 1 ? `/${String(y).slice(2)}` : ''}`;
  if (unit === 'week') return long ? `semana de ${d}/${m}` : `${d}/${m}`;
  return long ? `${d}/${m}/${y}` : `${d}/${m}`;
};

export function PainelEstoque() {
  const [days, setDays] = useState<number>(() => Number(localStorage.getItem('lever.painel.dias')) || 90);
  const [base, setBase] = useState<Base>(() => (localStorage.getItem('lever.painel.base') === 'price' ? 'price' : 'cost'));
  useEffect(() => { localStorage.setItem('lever.painel.dias', String(days)); localStorage.setItem('lever.painel.base', base); }, [days, base]);
  const { data, error } = useApi<Dash>(`/gestao/stock/dashboard?days=${days}`);
  const cfg = useStockCfg().data;
  const L = cfg?.labels;
  const v = data?.value[base];
  const turnover = data?.turnover[base];
  const period = PERIODS.find((p) => p[0] === days)?.[1] ?? `${days} dias`;

  return (
    <section className="stack fin pe" aria-labelledby="pe-title">
      <div className="page-head fin-head">
        <div>
          <small className="muted">Lever Gestão · Produtos</small>
          <h1 id="pe-title" style={{ margin: 0 }}>Painel do estoque</h1>
        </div>
        <div className="row pe-filters" role="group" aria-label="Filtros do painel">
          <div className="seg" role="group" aria-label="Período">
            {PERIODS.map(([d, l]) => <button key={d} type="button" className={days === d ? 'on' : ''} aria-pressed={days === d} onClick={() => setDays(d)}>{l}</button>)}
          </div>
          <div className="seg" role="group" aria-label="Valores a">
            <button type="button" className={base === 'cost' ? 'on' : ''} aria-pressed={base === 'cost'} onClick={() => setBase('cost')}>Custo</button>
            <button type="button" className={base === 'price' ? 'on' : ''} aria-pressed={base === 'price'} onClick={() => setBase('price')}>Preço de venda</button>
          </div>
        </div>
      </div>

      {error && <div className="error" role="alert">{error.status === 403 ? 'Seu perfil não vê os saldos de estoque. O administrador libera em Organização › Gestão de acesso › Estoque.' : error.message}</div>}
      {!data && !error && <p className="muted">Carregando…</p>}

      {data && v && L && <>
        {base === 'cost' && data.counts.withoutCost > 0 && (
          <p className="muted pe-note">ⓘ {data.counts.withoutCost} de {data.counts.products} produto{data.counts.products === 1 ? '' : 's'} sem custo cadastrado ficam fora dos valores a custo. <Link to={PROD}>Cadastrar custos</Link> ou veja a preço de venda.</p>
        )}

        <div className="pe-kpis">
          <Kpi label="Valor em estoque" value={brl(v.stock)} sub={`${data.counts.withStock} de ${data.counts.products} produtos com saldo`} />
          <Kpi label={`Comprometido (${L.sc})`} value={brl(v.committed)} sub={`${data.counts.committed} produto${data.counts.committed === 1 ? '' : 's'} em pedidos sem nota`} />
          <Kpi label={`Giro em ${period}`} value={turnover == null ? '—' : `${turnover.toLocaleString('pt-BR', { maximumFractionDigits: 2 })}×`}
            sub={`saídas de ${brl(v.out)} sobre o valor em estoque`} />
          <Kpi label="Estoque parado" value={brl(v.idle)} sub={`${data.counts.idle} produto${data.counts.idle === 1 ? '' : 's'} sem saída em ${period}`} />
          <Kpi label={`Reposição (${L.np}/${L.nc})`} value={brl(v.need)} sub={`${data.counts.np} a produzir · ${data.counts.nc} a comprar`} />
        </div>

        <div className="pe-status" role="list" aria-label="Situação dos produtos">
          <Status tone="serious" icon="⚠" label="Abaixo do mínimo" n={data.counts.below} sub={`de ${data.counts.withMin} com mínimo (${L.em})`} to={`${PROD}?nivel=below_min`} />
          <Status tone="critical" icon="⛔" label={`Disponível negativo (${L.ed} < 0)`} n={data.counts.short} sub="vendido além do estoque" to={`${PROD}?nivel=short`} />
          <Status tone="warning" icon="⏳" label="Ruptura em breve" n={data.counts.rupture} sub={`acaba em menos de ${data.ruptureDays} dias no ritmo atual`} />
          <Status tone="neutral" icon="○" label="Sem estoque" n={data.counts.withoutStock} sub={`${L.ea} zerado ou negativo`} />
        </div>

        <div className="pe-grid">
          <article className="card pe-card pe-wide" aria-labelledby="pe-mov">
            <Movimentos data={data} base={base} />
          </article>
          <article className="card pe-card" aria-labelledby="pe-cat">
            <Categorias data={data} base={base} />
          </article>
          <article className="card pe-card" aria-labelledby="pe-abc">
            <Abc data={data} />
          </article>
        </div>

        <div className="pe-grid">
          <Lista id="pe-rep" title={`Repor agora (${L.np}/${L.nc})`} empty="Nenhum produto abaixo do mínimo."
            hint={`Necessidade = ${L.em} − ${L.ed}. ${L.np}: produzir (produção própria); ${L.nc}: comprar (terceiros).`}
            rows={data.lists.replenish} cfg={cfg!} cols={['ed', 'em', 'need']} />
          <Lista id="pe-rup" title="Ruptura em breve" empty={`Nenhum produto acaba em menos de ${data.ruptureDays} dias.`}
            hint={`Dias de cobertura = ${L.ed} ÷ saída média por dia em ${period}.`} rows={data.lists.rupture} cfg={cfg!} cols={['ed', 'out', 'coverage']} />
          <Lista id="pe-top" title={`Mais saídas em ${period}`} empty="Nenhuma saída no período." hint="Pelo valor de venda. Classe da curva ABC ao lado."
            rows={data.lists.topOut} cfg={cfg!} cols={['out', 'outValue', 'abc']} />
          <Lista id="pe-idle" title="Parados" empty={`Todo produto com saldo teve saída em ${period}.`} hint={`Com saldo e sem saída em ${period}, pelo valor em estoque.`}
            rows={data.lists.idle} cfg={cfg!} cols={['ea', 'stock']} base={base} />
        </div>
      </>}
    </section>
  );
}

function Kpi({ label, value, sub }: { label: string; value: string; sub: string }) {
  return <div className="card pe-kpi"><small>{label}</small><b>{value}</b><span className="muted">{sub}</span></div>;
}

function Status({ tone, icon, label, n, sub, to }: { tone: 'critical' | 'serious' | 'warning' | 'neutral'; icon: string; label: string; n: number; sub: string; to?: string }) {
  const body = <><span className="pe-st-icon" aria-hidden="true">{icon}</span><span className="pe-st-txt"><b>{n}</b> {label}<small className="muted">{sub}</small></span>{to && n > 0 && <span className="pe-st-go" aria-hidden="true">›</span>}</>;
  const cls = `card pe-st pe-st-${n > 0 ? tone : 'zero'}`;
  return <div role="listitem" className="pe-st-li">{to && n > 0 ? <Link className={cls} to={to}>{body}</Link> : <div className={cls}>{body}</div>}</div>;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(260, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/** Ticks "redondos" de 0 até max (inclusive). */
function niceTicks(max: number, n = 3) {
  if (max <= 0) return [0];
  const raw = max / n; const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((f) => f * mag).find((s) => s >= raw)!;
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => i * step);
}
/** Barra com a ponta de dado arredondada (4px) e o lado da linha de base reto. */
function barPath(x: number, w: number, y0: number, y1: number) {
  const h = Math.abs(y1 - y0); const r = Math.min(4, w / 2, h);
  if (h < 0.5) return '';
  if (y1 < y0) return `M${x},${y0}V${y1 + r}Q${x},${y1} ${x + r},${y1}H${x + w - r}Q${x + w},${y1} ${x + w},${y1 + r}V${y0}Z`;
  return `M${x},${y0}V${y1 - r}Q${x},${y1} ${x + r},${y1}H${x + w - r}Q${x + w},${y1} ${x + w},${y1 - r}V${y0}Z`;
}

/** Entradas (acima da linha) × saídas (abaixo), em R$, por dia, semana ou mês. Um eixo só. */
function Movimentos({ data, base }: { data: Dash; base: Base }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const s = data.series.map((b) => ({ ...b, in: b[base].in, out: b[base].out, sale: b[base].sale }));
  const totIn = s.reduce((a, b) => a + b.in, 0); const totOut = s.reduce((a, b) => a + b.out, 0);
  const H = 220; const padL = 64; const padR = 8; const padT = 10; const padB = 24;
  const up = niceTicks(Math.max(1, ...s.map((b) => b.in)), 3); const down = niceTicks(Math.max(1, ...s.map((b) => b.out)), 3);
  const maxUp = up[up.length - 1]; const maxDown = down[down.length - 1];
  const plotH = H - padT - padB; const zero = padT + plotH * (maxUp / (maxUp + maxDown));
  const y = (val: number) => zero - (val / (maxUp + maxDown)) * plotH;
  const plotW = width - padL - padR; const slot = plotW / Math.max(1, s.length);
  const bw = Math.max(2, Math.min(28, slot - 2)); // 2px de respiro entre as barras
  const every = Math.ceil(s.length / Math.max(2, Math.floor(plotW / 56)));
  const unitName = { day: 'dia', week: 'semana', month: 'mês' }[data.unit];
  const h = hover !== null ? s[hover] : null;

  return (
    <>
      <div className="pe-card-head">
        <div>
          <h2 id="pe-mov">Entradas × saídas</h2>
          <small className="muted">Por {unitName}, a {base === 'cost' ? 'custo' : 'preço de venda'}. Transferências entre locais ficam de fora.</small>
        </div>
        <button type="button" className="sm secondary" aria-pressed={table} onClick={() => setTable((x) => !x)}>{table ? 'Ver gráfico' : 'Ver tabela'}</button>
      </div>
      <div className="pe-legend" aria-hidden={table}>
        <span><i className="pe-sw pe-s1" /> Entradas <b>{brl(totIn)}</b></span>
        <span><i className="pe-sw pe-s2" /> Saídas <b>{brl(totOut)}</b></span>
      </div>
      {table ? (
        <div className="table-wrap pe-table">
          <table className="rtable">
            <thead><tr><th>Período</th><th className="num">Entradas</th><th className="num">Saídas</th><th className="num">Vendas (nota)</th><th className="num">Saldo</th></tr></thead>
            <tbody>{s.map((b) => (
              <tr key={b.start}><td data-label="Período">{bucketLabel(b.start, data.unit, true)}</td><td data-label="Entradas" className="num">{brl(b.in)}</td>
                <td data-label="Saídas" className="num">{brl(b.out)}</td><td data-label="Vendas" className="num">{brl(b.sale)}</td><td data-label="Saldo" className="num">{brl(b.in - b.out)}</td></tr>
            ))}</tbody>
          </table>
        </div>
      ) : (
        <div ref={ref} className="pe-chart" onMouseLeave={() => setHover(null)}>
          <svg width={width} height={H} role="img" aria-label={`Entradas de ${brl(totIn)} e saídas de ${brl(totOut)} no período`}>
            {[...up.map((t) => ({ t, yy: y(t) })), ...down.slice(1).map((t) => ({ t: -t, yy: y(-t) }))].map(({ t, yy }) => (
              <g key={t}>
                <line x1={padL} x2={width - padR} y1={yy} y2={yy} className={t === 0 ? 'pe-base' : 'pe-grid-l'} />
                <text x={padL - 8} y={yy} dy="0.32em" textAnchor="end" className="pe-tick">{t === 0 ? 'R$ 0' : `${t < 0 ? '−' : ''}${brlShort(Math.abs(t))}`}</text>
              </g>
            ))}
            {s.map((b, i) => {
              const x = padL + i * slot + (slot - bw) / 2;
              return (
                <g key={b.start} className={hover !== null && hover !== i ? 'pe-dim' : ''}>
                  <path d={barPath(x, bw, zero - 1, y(b.in))} className="pe-s1-fill" />
                  <path d={barPath(x, bw, zero + 1, y(-b.out))} className="pe-s2-fill" />
                  {i % every === 0 && <text x={padL + i * slot + slot / 2} y={H - 6} textAnchor="middle" className="pe-tick">{bucketLabel(b.start, data.unit)}</text>}
                  <rect x={padL + i * slot} y={padT} width={slot} height={plotH} fill="transparent"
                    onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={-1} />
                </g>
              );
            })}
          </svg>
          {h && hover !== null && (
            <div className="pe-tip" style={{ left: Math.min(width - 190, Math.max(0, padL + hover * slot + slot / 2 - 95)) }} role="status">
              <b>{bucketLabel(h.start, data.unit, true)}</b>
              <span><i className="pe-sw pe-s1" /> Entradas <b>{brl(h.in)}</b></span>
              <span><i className="pe-sw pe-s2" /> Saídas <b>{brl(h.out)}</b></span>
              <span className="muted">vendas com nota {brl(h.sale)} · {h.moves} moviment{h.moves === 1 ? 'o' : 'os'}</span>
            </div>
          )}
        </div>
      )}
    </>
  );
}

/** Valor em estoque por categoria: barras horizontais, uma cor (magnitude), valor na ponta. */
function Categorias({ data, base }: { data: Dash; base: Base }) {
  const all = [...data.categories].sort((a, b) => b[base] - a[base]);
  const rows = all.length > 8 ? [...all.slice(0, 7), all.slice(7).reduce((o, c) => ({ name: `Outras (${all.length - 7})`, cost: o.cost + c.cost, price: o.price + c.price, items: o.items + c.items }), { name: '', cost: 0, price: 0, items: 0 })] : all;
  const max = Math.max(1, ...rows.map((r) => r[base]));
  const total = rows.reduce((a, r) => a + r[base], 0);
  return (
    <>
      <div className="pe-card-head"><div><h2 id="pe-cat">Valor por categoria</h2><small className="muted">Estoque de hoje, a {base === 'cost' ? 'custo' : 'preço de venda'}.</small></div></div>
      {!rows.length ? <p className="muted">Nenhum produto com saldo.</p> : (
        <ul className="pe-hbars">
          {rows.map((r) => (
            <li key={r.name} title={`${r.name}: ${brl(r[base])} · ${r.items} produto${r.items === 1 ? '' : 's'} · ${total ? Math.round((r[base] / total) * 100) : 0}% do total`}>
              <span className="pe-hb-name">{r.name}</span>
              <span className="pe-hb-track"><span className="pe-hb-bar" style={{ width: `${Math.max(r[base] ? 1 : 0, (r[base] / max) * 100)}%` }} /></span>
              <span className="pe-hb-val">{brlShort(r[base])}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function Abc({ data }: { data: Dash }) {
  const total = data.abc.A.value + data.abc.B.value + data.abc.C.value;
  const DESC = { A: 'até 80% do valor vendido', B: 'os 15% seguintes', C: 'os 5% finais' } as const;
  return (
    <>
      <div className="pe-card-head"><div><h2 id="pe-abc">Curva ABC</h2><small className="muted">{data.counts.moving} produto{data.counts.moving === 1 ? '' : 's'} com saída no período, pelo valor de venda.</small></div></div>
      <table className="pe-abc">
        <thead><tr><th>Classe</th><th className="num">Produtos</th><th>% do valor</th></tr></thead>
        <tbody>
          {(['A', 'B', 'C'] as const).map((k) => {
            const pct = total ? (data.abc[k].value / total) * 100 : 0;
            return (
              <tr key={k}>
                <td><span className={`pe-abc-k k-${k}`}>{k}</span><small className="muted"> {DESC[k]}</small></td>
                <td className="num">{data.abc[k].items}</td>
                <td><div className="pe-abc-bar"><span className="pe-hb-track"><span className="pe-hb-bar" style={{ width: `${pct}%` }} /></span><span className="pe-abc-pct">{Math.round(pct)}%</span></div></td>
              </tr>
            );
          })}
          <tr className="pe-abc-idle"><td><span className="pe-abc-k">—</span><small className="muted"> sem saída</small></td><td className="num">{data.counts.products - data.counts.moving}</td><td /></tr>
        </tbody>
      </table>
    </>
  );
}

type Col = 'ea' | 'ed' | 'em' | 'need' | 'out' | 'coverage' | 'outValue' | 'abc' | 'stock';
function Lista({ id, title, hint, empty, rows, cfg, cols, base = 'cost' }: { id: string; title: string; hint: string; empty: string; rows: Item[]; cfg: StockCfg; cols: Col[]; base?: Base }) {
  const L = cfg.labels;
  const head: Record<Col, string> = { ea: L.ea, ed: L.ed, em: L.em, need: `${L.np}/${L.nc}`, out: 'Saídas', coverage: 'Dias', outValue: 'Valor', abc: 'ABC', stock: 'Valor' };
  const cell = (r: Item, c: Col) => {
    switch (c) {
      case 'ea': return qtyBR(r.ea);
      case 'ed': return <span className={r.ed < 0 ? 'pe-neg' : ''}>{qtyBR(r.ed)}</span>;
      case 'em': return r.em == null ? '—' : qtyBR(r.em);
      case 'need': return <b>{qtyBR(r.need)} <small className="muted">{L[r.need_kind]}</small></b>;
      case 'out': return qtyBR(r.out_qty);
      case 'coverage': return r.coverage == null ? '—' : <b className={r.coverage < 7 ? 'pe-neg' : ''}>{r.coverage}</b>;
      case 'outValue': return brl(r.out_price);
      case 'abc': return r.abc ? <span className={`pe-abc-k k-${r.abc}`}>{r.abc}</span> : '—';
      case 'stock': return brl(base === 'cost' && r.cost_cents != null ? r.stock_cost : r.stock_price);
    }
  };
  return (
    <article className="card pe-card" aria-labelledby={id}>
      <div className="pe-card-head"><div><h2 id={id}>{title}</h2><small className="muted">{hint}</small></div></div>
      {!rows.length ? <p className="muted pe-empty">✓ {empty}</p> : (
        <div className="pe-list-wrap"><table className="pe-list">
          <thead><tr><th>Produto</th>{cols.map((c) => <th key={c} className="num">{head[c]}</th>)}</tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}>
              <td className="cell-main"><Link to={`${PROD}?produto=${r.id}`}>{r.name}</Link><small className="muted cell-sub">{r.sku} · {r.unit}</small></td>
              {cols.map((c) => <td key={c} data-label={head[c]} className="num">{cell(r, c)}</td>)}
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </article>
  );
}
