import { useMemo, useState } from 'react';
import { brl, can, useApi } from '../lib/api';
import { useSession } from '../lib/session';

/**
 * Indicadores › Produtos: o que foi vendido (propostas aceitas, pela data da decisão).
 * Vendedor vê as próprias vendas; custo e margem só aparecem para gerente para cima.
 */
interface Row {
  id: string; sku: string; name: string; active: boolean; quantity: number; revenueCents: number; proposals: number; customers: number;
  avgUnitCents: number; avgDiscountPercent: number; sharePercent: number; prevRevenueCents: number; growthPercent: number | null;
  topSeller: string | null; marginCents?: number | null; marginPercent?: number | null;
}
interface Resp {
  from: string; to: string; showsMargin: boolean;
  summary: { days: number; prevFrom: string; prevTo: string; revenueCents: number; prevRevenueCents: number; growthPercent: number | null;
    quantity: number; productsSold: number; proposals: number; avgTicketCents: number; marginCents?: number; productsWithoutCost?: number };
  products: Row[];
  bySeller: { id: string | null; name: string; proposals: number; revenueCents: number; quantity: number }[];
  unsold: { id: string; sku: string; name: string }[];
}

const ymd = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(d);
const br = (s: string) => s.split('-').reverse().join('/');
const qty = (n: number) => n.toLocaleString('pt-BR', { maximumFractionDigits: 3 });
const pct = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${n.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`);

function presets() {
  const t = ymd(new Date());
  const [y, m] = t.split('-').map(Number);
  const first = `${y}-${String(m).padStart(2, '0')}-01`;
  const pm = m === 1 ? [y - 1, 12] : [y, m - 1];
  const prevFirst = `${pm[0]}-${String(pm[1]).padStart(2, '0')}-01`;
  const prevLast = ymd(new Date(Date.UTC(y, m - 1, 0, 12)));
  return [
    { key: 'mes', label: 'Este mês', from: first, to: t },
    { key: 'anterior', label: 'Mês passado', from: prevFirst, to: prevLast },
    { key: '90', label: '90 dias', from: ymd(new Date(Date.now() - 89 * 86400000)), to: t },
    { key: 'ano', label: 'Este ano', from: `${y}-01-01`, to: t },
  ];
}

function Growth({ v }: { v: number | null }) {
  if (v === null) return <small className="muted">sem base</small>;
  return <small className={v >= 0 ? 'up' : 'down'}>{v >= 0 ? '▲' : '▼'} {pct(Math.abs(v))}</small>;
}

export function ProductMetrics() {
  const { me } = useSession();
  const isMgr = can(me.user.role, 'manager');
  const ps = useMemo(presets, []);
  const [range, setRange] = useState({ from: ps[0].from, to: ps[0].to });
  const [owner, setOwner] = useState('');
  const [sort, setSort] = useState<'revenue' | 'quantity' | 'growth' | 'margin'>('revenue');
  const users = useApi<{ id: string; name: string; active: boolean }[]>(isMgr ? '/users' : null);
  const q = `/indicadores/produtos?from=${range.from}&to=${range.to}${owner ? `&ownerId=${owner}` : ''}`;
  const { data, error, loading } = useApi<Resp>(range.from && range.to ? q : null);
  const preset = ps.find((p) => p.from === range.from && p.to === range.to)?.key;

  const rows = useMemo(() => {
    const list = [...(data?.products ?? [])];
    const val = (r: Row) => (sort === 'quantity' ? r.quantity : sort === 'growth' ? r.growthPercent ?? -Infinity : sort === 'margin' ? r.marginCents ?? -Infinity : r.revenueCents);
    return list.sort((a, b) => val(b) - val(a));
  }, [data, sort]);
  const maxRev = Math.max(1, ...rows.map((r) => r.revenueCents));
  const maxSeller = Math.max(1, ...(data?.bySeller ?? []).map((r) => r.revenueCents));
  const s = data?.summary;

  return (
    <div className="pm">
      <div className="row between" style={{ flexWrap: 'wrap', gap: '.75rem' }}>
        <div>
          <h1 style={{ marginBottom: '.15rem' }}>Produtos vendidos</h1>
          <small className="muted">Propostas aceitas no período{isMgr ? '' : ' (as suas)'} · comparação com os {s?.days ?? ''} dias anteriores</small>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
          <div className="seg" role="group" aria-label="Período">
            {ps.map((p) => (
              <button key={p.key} type="button" className={preset === p.key ? 'on' : ''} aria-pressed={preset === p.key} onClick={() => setRange({ from: p.from, to: p.to })}>{p.label}</button>
            ))}
          </div>
          <input type="date" aria-label="De" value={range.from} max={range.to} onChange={(e) => setRange({ ...range, from: e.target.value })} style={{ width: 150 }} />
          <input type="date" aria-label="Até" value={range.to} min={range.from} onChange={(e) => setRange({ ...range, to: e.target.value })} style={{ width: 150 }} />
          {isMgr && (
            <select aria-label="Vendedor" value={owner} onChange={(e) => setOwner(e.target.value)} style={{ width: 180 }}>
              <option value="">Toda a equipe</option>
              {(users.data ?? []).filter((u) => u.active).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          )}
        </div>
      </div>
      {error && <p className="error" role="alert">{error.message}</p>}

      {s && (
        <div className="kpi-row">
          <div className="card kpi" title="Soma dos itens das propostas aceitas (com impostos, sem frete)">
            <div className="label">Faturamento em produtos</div>
            <div className="value">{brl(s.revenueCents)}</div>
            <div className="sub"><Growth v={s.growthPercent} /> <span className="muted">antes {brl(s.prevRevenueCents)}</span></div>
          </div>
          <div className="card kpi"><div className="label">Unidades vendidas</div><div className="value">{qty(s.quantity)}</div></div>
          <div className="card kpi"><div className="label">Produtos diferentes</div><div className="value">{s.productsSold}</div></div>
          <div className="card kpi"><div className="label">Vendas (propostas)</div><div className="value">{s.proposals}</div></div>
          <div className="card kpi"><div className="label">Ticket médio</div><div className="value">{brl(s.avgTicketCents)}</div></div>
          {data!.showsMargin && (
            <div className="card kpi" title="Valor líquido (sem impostos, com desconto) menos o custo ATUAL cadastrado do produto">
              <div className="label">Margem bruta</div>
              <div className="value">{brl(s.marginCents ?? 0)}</div>
              {!!s.productsWithoutCost && <div className="sub">{s.productsWithoutCost} sem custo cadastrado</div>}
            </div>
          )}
        </div>
      )}

      <section className="card" aria-label="Ranking de produtos">
        <div className="row between" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
          <h2 className="sec-title" style={{ margin: 0 }}>Ranking de produtos</h2>
          <label className="row" style={{ display: 'flex', gap: '.4rem', alignItems: 'center' }}>
            <span className="muted">Ordenar por</span>
            <select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)} style={{ width: 'auto' }}>
              <option value="revenue">Faturamento</option>
              <option value="quantity">Quantidade</option>
              <option value="growth">Crescimento</option>
              {data?.showsMargin && <option value="margin">Margem</option>}
            </select>
          </label>
        </div>
        {loading && !data ? <p className="muted">Carregando…</p> : !rows.length ? <p className="muted">Nenhuma venda no período.</p> : (
          <div className="table-scroll" style={{ marginTop: '.75rem' }}>
            <table className="pm-table">
              <thead>
                <tr>
                  <th>#</th><th>Produto</th><th className="num">Qtd.</th><th className="num">Faturamento</th><th>Participação</th>
                  <th className="num">vs. anterior</th><th className="num">Preço médio</th><th className="num">Desc. médio</th>
                  <th className="num">Clientes</th>{data!.showsMargin && <th className="num">Margem</th>}{isMgr && <th>Quem mais vendeu</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.id}>
                    <td className="muted">{i + 1}</td>
                    <td><b>{r.name}</b><small className="muted" style={{ display: 'block' }}>{r.sku}{!r.active && ' · inativo'}</small></td>
                    <td className="num">{qty(r.quantity)}</td>
                    <td className="num">{brl(r.revenueCents)}</td>
                    <td style={{ minWidth: 120 }}>
                      <span className="rank-bar" style={{ display: 'block' }}><span style={{ width: `${(r.revenueCents / maxRev) * 100}%` }} /></span>
                      <small className="muted">{pct(r.sharePercent)}</small>
                    </td>
                    <td className="num"><Growth v={r.growthPercent} /></td>
                    <td className="num">{brl(r.avgUnitCents)}</td>
                    <td className="num">{pct(r.avgDiscountPercent)}</td>
                    <td className="num">{r.customers}</td>
                    {data!.showsMargin && <td className="num">{r.marginCents === null || r.marginCents === undefined ? <small className="muted">sem custo</small> : <>{brl(r.marginCents)}<small className="muted" style={{ display: 'block' }}>{pct(r.marginPercent)}</small></>}</td>}
                    {isMgr && <td>{r.topSeller ?? '—'}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="pessoal-grid" style={{ marginTop: '1rem' }}>
        {isMgr && (
          <section className="card">
            <h2 className="sec-title">Vendas de produtos por vendedor</h2>
            {!data?.bySeller.length ? <p className="muted">Nenhuma venda no período.</p> : (
              <ol className="rank">
                {data.bySeller.map((r, i) => (
                  <li key={r.id ?? i}>
                    <span className="rank-pos">{i + 1}º</span>
                    <span className="rank-name">{r.name}</span>
                    <span className="rank-bar"><span style={{ width: `${(r.revenueCents / maxSeller) * 100}%` }} /></span>
                    <span className="rank-val">{brl(r.revenueCents)} <small className="muted">{qty(r.quantity)} un. · {r.proposals} venda(s)</small></span>
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}
        <section className="card">
          <h2 className="sec-title">Produtos ativos sem venda no período</h2>
          {!data ? <p className="muted">Carregando…</p> : !data.unsold.length ? <p className="muted">Todos os produtos ativos venderam. 👏</p> : (
            <ul className="plain-list">
              {data.unsold.slice(0, 15).map((p) => <li key={p.id}>{p.name} <small className="muted">{p.sku}</small></li>)}
              {data.unsold.length > 15 && <li className="muted">e mais {data.unsold.length - 15}…</li>}
            </ul>
          )}
        </section>
      </div>
      {s && <p className="muted" style={{ fontSize: '.8rem' }}>Período {br(data!.from)} a {br(data!.to)}; comparado a {br(s.prevFrom)} a {br(s.prevTo)}.</p>}
    </div>
  );
}
