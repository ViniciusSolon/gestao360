import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, brl, useApi, useSubmit } from '../../lib/api';
import { ProdutoTela } from './Produto';
import { LocaisDialog } from './estoque';
import { IndicadoresDialog, edState, indColumns, needLabel, useStockCfg, type Levels } from './indicadores';

/**
 * Lever Gestão › Produtos › Produtos: o cadastro (o mesmo do CRM) com o estoque.
 * Visão "Normal" (NCM, tipo, preço) ou "Estoque" (indicadores EA, SC, ED, EM e NP/NC, e o saldo
 * em cada local, que se abre num clique). Siglas e quem vê o quê: Configurar indicadores. Filtros,
 * ordenação pelas colunas, e no menu ⋯: imprimir, atualizar, aplicar markup e reajuste de preços.
 */
export interface Location { id: string; code: string; name: string; is_default: boolean; active: boolean }
interface Row extends Levels {
  id: string; code: number; sku: string; name: string; ncm: string | null; product_type: ProductType; unit: string; price_cents: number;
  active: boolean; inventoriable: boolean; photo_url: string | null; image_updated_at: string | null; category_name: string | null;
  balances?: Record<string, number>; total_stock?: number;
}
interface ListResp { canEdit: boolean; total: number; locations: Location[]; rows: Row[]; nextOffset: number | null }
export type ProductType = 'normal' | 'raw_material' | 'consumption' | 'service';
export const TYPE_LABEL: Record<ProductType, string> = { normal: 'Normal', raw_material: 'Matéria-prima', consumption: 'Uso e consumo', service: 'Serviço' };

interface Filters {
  status: 'active' | 'inactive' | 'all'; ncm: '' | 'with' | 'without'; photo: '' | 'with' | 'without'; inventory: '' | 'yes' | 'no';
  type: '' | ProductType; production: '' | 'own' | 'third'; categoryId: string; codeFrom: string; codeTo: string; codes: string;
  createdFrom: string; createdTo: string; balance: '' | 'positive' | 'zero' | 'negative'; level: '' | 'below_min' | 'committed' | 'short';
}
const NO_FILTERS: Filters = { status: 'active', ncm: '', photo: '', inventory: '', type: '', production: '', categoryId: '', codeFrom: '', codeTo: '', codes: '', createdFrom: '', createdTo: '', balance: '', level: '' };
const PAGE = 100;

export const qtyBR = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 3 });
export const ncmFmt = (n: string | null) => (n ? n.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1.$2.$3') : '—');
const initials = (s: string) => s.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
export const productImage = (p: { id: string; image_updated_at: string | null; photo_url: string | null }) =>
  p.image_updated_at ? `/api/products/${p.id}/image?v=${encodeURIComponent(p.image_updated_at)}` : p.photo_url;

export function Produtos() {
  const [params, setParams] = useSearchParams();
  const openId = params.get('produto');
  // ?nivel= (vindo do Painel do estoque): abre na visão Estoque com o filtro de indicadores
  const nivel = params.get('nivel');
  const levelFromUrl = (['below_min', 'committed', 'short'] as const).find((x) => x === nivel) ?? '';
  const [view, setView] = useState<'normal' | 'estoque'>(() => (levelFromUrl || localStorage.getItem('lever.produtos.view') === 'estoque' ? 'estoque' : 'normal'));
  useEffect(() => localStorage.setItem('lever.produtos.view', view), [view]);
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => { const h = setTimeout(() => setQuery(q.trim()), 300); return () => clearTimeout(h); }, [q]);
  const [f, setF] = useState<Filters>(() => ({ ...NO_FILTERS, level: levelFromUrl }));
  const [showFilters, setShowFilters] = useState(!!levelFromUrl);
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' }>({ key: 'name', dir: 'asc' });
  const [limit, setLimit] = useState(PAGE);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState(false);
  const [pricing, setPricing] = useState<null | 'markup' | 'adjust'>(null);
  const [locs, setLocs] = useState(false);
  const [cfgOpen, setCfgOpen] = useState(false);
  const [showLocs, setShowLocs] = useState(() => localStorage.getItem('lever.produtos.locais') === '1');
  useEffect(() => localStorage.setItem('lever.produtos.locais', showLocs ? '1' : '0'), [showLocs]);
  const stock = useStockCfg();
  const cfg = stock.data;
  const cols = indColumns(cfg);
  const L = cfg?.labels;

  const qs = new URLSearchParams(Object.entries({ ...f, q: query, sort: sort.key, dir: sort.dir, limit: String(limit) })
    .filter(([k, v]) => v && !(k === 'status' && v === 'active')) as [string, string][]).toString();
  const { data, error, reload } = useApi<ListResp>(`/gestao/products?${qs}`);
  useEffect(() => { setLimit(PAGE); setSel(new Set()); }, [query, f, sort]);
  const rows = data?.rows ?? [];
  const locations = showLocs ? data?.locations ?? [] : [];
  const activeFilters = (Object.keys(NO_FILTERS) as (keyof Filters)[]).filter((k) => f[k] !== NO_FILTERS[k]).length;
  const cats = useApi<{ items: { id: string; name: string; active: boolean }[] }>('/gestao/product-categories');

  const open = (id: string | 'novo') => setParams((p) => { p.set('produto', id); return p; });
  const close = () => { setParams((p) => { p.delete('produto'); return p; }); reload(); };
  const sortBy = (key: string) => setSort((s) => ({ key, dir: s.key === key && s.dir === 'asc' ? 'desc' : 'asc' }));
  const allSel = rows.length > 0 && rows.every((r) => sel.has(r.id));
  const toggleAll = () => setSel(allSel ? new Set() : new Set(rows.map((r) => r.id)));
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  if (openId) return <ProdutoTela id={openId === 'novo' ? null : openId} onClose={close} onCreated={(id) => setParams((p) => { p.set('produto', id); return p; })} />;

  const Th = ({ k, label, num, title }: { k: string; label: string; num?: boolean; title?: string }) => (
    <th className={num ? 'num' : ''} aria-sort={sort.key === k ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'} title={title}>
      <button type="button" className="th-sort" onClick={() => sortBy(k)}>{label}<span aria-hidden="true">{sort.key === k ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ' ▾'}</span></button>
    </th>
  );

  return (
    <section className="stack fin prod" aria-labelledby="prod-title">
      <div className="page-head fin-head">
        <div>
          <small className="muted">Lever Gestão · Produtos</small>
          <h1 id="prod-title" style={{ margin: 0 }}>Produtos</h1>
        </div>
        <div className="row fin-head-actions">
          <div className="prod-menu">
            <button type="button" className="secondary" aria-haspopup="menu" aria-expanded={menu} aria-label="Mais ações" onClick={() => setMenu((x) => !x)}>⋯</button>
            {menu && (
              <div className="card prod-menu-pop" role="menu" onMouseLeave={() => setMenu(false)}>
                <button type="button" role="menuitem" onClick={() => { setMenu(false); window.print(); }}>🖨 Imprimir</button>
                <button type="button" role="menuitem" onClick={() => { setMenu(false); reload(); }}>↻ Atualizar</button>
                {data?.canEdit && <>
                  <button type="button" role="menuitem" disabled={!sel.size} onClick={() => { setMenu(false); setPricing('markup'); }}>% Aplicar markup{sel.size ? ` (${sel.size})` : ''}</button>
                  <button type="button" role="menuitem" disabled={!sel.size} onClick={() => { setMenu(false); setPricing('adjust'); }}>$ Reajuste de preços{sel.size ? ` (${sel.size})` : ''}</button>
                </>}
                {cfg?.can.move && <button type="button" role="menuitem" onClick={() => { setMenu(false); setLocs(true); }}>📦 Locais de estoque</button>}
                {cfg?.can.configure && <button type="button" role="menuitem" onClick={() => { setMenu(false); setCfgOpen(true); }}>⚙ Configurar indicadores</button>}
                {!sel.size && data?.canEdit && <small className="muted">Marque produtos na lista para markup e reajuste.</small>}
              </div>
            )}
          </div>
          {data?.canEdit && <button type="button" onClick={() => open('novo')}>＋ Adicionar</button>}
        </div>
      </div>

      <div className="fin-toolbar">
        <input type="search" className="fin-search" placeholder="Buscar descrição, código, código de barras" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar produtos" />
        <button type="button" className={`secondary fin-filter-btn ${activeFilters ? 'on' : ''}`} aria-expanded={showFilters} onClick={() => setShowFilters((x) => !x)}>
          ☰ Filtros{activeFilters ? ` (${activeFilters})` : ''}
        </button>
        <div className="seg prod-view" role="group" aria-label="Visão">
          <button type="button" className={view === 'normal' ? 'on' : ''} aria-pressed={view === 'normal'} onClick={() => setView('normal')}>Normal</button>
          <button type="button" className={view === 'estoque' ? 'on' : ''} aria-pressed={view === 'estoque'} onClick={() => setView('estoque')}>Estoque</button>
        </div>
      </div>

      {showFilters && (
        <form className="card fin-filters prod-filters" onSubmit={(e) => e.preventDefault()} aria-label="Filtros">
          <Radio label="Status" value={f.status} set={(v) => setF({ ...f, status: v })} opts={[['active', 'Ativos'], ['inactive', 'Inativos'], ['all', 'Todos']]} />
          <Radio label="NCM" value={f.ncm} set={(v) => setF({ ...f, ncm: v })} opts={[['with', 'Com NCM'], ['without', 'Sem NCM'], ['', 'Todos']]} />
          <Radio label="Fotos" value={f.photo} set={(v) => setF({ ...f, photo: v })} opts={[['with', 'Com fotos'], ['without', 'Sem fotos'], ['', 'Todos']]} />
          <Radio label="Inventário" value={f.inventory} set={(v) => setF({ ...f, inventory: v })} opts={[['yes', 'Inventariável'], ['no', 'Não inventariável'], ['', 'Todos']]} />
          <label><span>Código interno de</span><input inputMode="numeric" value={f.codeFrom} onChange={(e) => setF({ ...f, codeFrom: e.target.value.replace(/\D/g, '') })} placeholder="Código inicial" /></label>
          <label><span>até</span><input inputMode="numeric" value={f.codeTo} onChange={(e) => setF({ ...f, codeTo: e.target.value.replace(/\D/g, '') })} placeholder="Código final" /></label>
          <label className="prod-f-wide"><span>Códigos do produto (separe com ; )</span><input value={f.codes} onChange={(e) => setF({ ...f, codes: e.target.value })} placeholder="Ex.: 1862;1917" /></label>
          <label><span>Cadastro de</span><input type="date" value={f.createdFrom} onChange={(e) => setF({ ...f, createdFrom: e.target.value })} /></label>
          <label><span>até</span><input type="date" value={f.createdTo} min={f.createdFrom || undefined} onChange={(e) => setF({ ...f, createdTo: e.target.value })} /></label>
          <label><span>Tipo de produto</span>
            <select value={f.type} onChange={(e) => setF({ ...f, type: e.target.value as Filters['type'] })}>
              <option value="">Todos</option>{Object.entries(TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label><span>Tipo de produção</span>
            <select value={f.production} onChange={(e) => setF({ ...f, production: e.target.value as Filters['production'] })}>
              <option value="">Todos</option><option value="own">Própria</option><option value="third">Terceiros</option>
            </select>
          </label>
          {cfg?.can.view && <label><span>Saldo ({L?.ea})</span>
            <select value={f.balance} onChange={(e) => setF({ ...f, balance: e.target.value as Filters['balance'] })}>
              <option value="">Todos</option><option value="positive">Com saldo</option><option value="zero">Zerado</option><option value="negative">Negativo</option>
            </select>
          </label>}
          <label><span>Indicadores</span>
            <select value={f.level} onChange={(e) => setF({ ...f, level: e.target.value as Filters['level'] })}>
              <option value="">Todos</option>
              {cfg?.can.view && <option value="below_min">Abaixo do mínimo ({L?.ed} &lt; {L?.em})</option>}
              {cfg?.can.view && <option value="committed">Com comprometido ({L?.sc})</option>}
              <option value="short">Disponível negativo ({L?.ed} &lt; 0)</option>
            </select>
          </label>
          <label><span>Categoria</span>
            <select value={f.categoryId} onChange={(e) => setF({ ...f, categoryId: e.target.value })}>
              <option value="">Todas</option>{(cats.data?.items ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}{c.active ? '' : ' (desativada)'}</option>)}
            </select>
          </label>
          {activeFilters > 0 && <button type="button" className="secondary" onClick={() => setF(NO_FILTERS)}>Limpar</button>}
        </form>
      )}

      {error && <div className="error" role="alert">{error.message}</div>}

      {view === 'estoque' && cfg && L && (
        <div className="row between ind-legend">
          <small className="muted">
            {cols.map((k) => (k === 'need' ? `${needLabel(cfg)} ${cfg.names.np.toLowerCase()} / compra` : `${L[k]} ${cfg.names[k].toLowerCase()}`)).join(' · ')}
          </small>
          {cfg.can.view && (data?.locations.length ?? 0) > 0 && (
            <label className="switch"><input type="checkbox" checked={showLocs} onChange={(e) => setShowLocs(e.target.checked)} /> Saldo por local</label>
          )}
        </div>
      )}

      <div className="table-wrap">
        <table className={`rtable gp-table prod-${view}`}>
          <thead>
            <tr>
              <th className="prod-ck"><input type="checkbox" aria-label="Marcar todos" checked={allSel} onChange={toggleAll} /></th>
              {view === 'normal' && <th className="prod-ph" aria-label="Foto" />}
              <Th k="code" label="Código" />
              <Th k="name" label="Descrição" />
              {view === 'normal' ? <><Th k="ncm" label="NCM" /><Th k="type" label="Tipo" /><Th k="price" label="Preço" num /></> : <>
                <Th k="price" label="Preço" num />
                {locations.map((l) => <Th key={l.id} k={`loc:${l.id}`} label={l.code} num title={l.name} />)}
                {cfg && L && cols.map((k) => k === 'need'
                  ? <Th key={k} k="need" label={needLabel(cfg)} num title={`${cfg.names.np} (produção própria) ou ${cfg.names.nc.toLowerCase()} (terceiros)`} />
                  : <Th key={k} k={k === 'ea' ? 'total' : k} label={L[k]} num title={cfg.names[k]} />)}
              </>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const img = productImage(r);
              return (
                <tr key={r.id} className={`prod-row ${r.active ? '' : 'off'}`} onClick={() => open(r.id)}>
                  <td className="prod-ck" onClick={(e) => e.stopPropagation()}><input type="checkbox" aria-label={`Marcar ${r.name}`} checked={sel.has(r.id)} onChange={() => toggle(r.id)} /></td>
                  {view === 'normal' && <td className="prod-ph">{img ? <img src={img} alt="" loading="lazy" /> : <span className={`prod-av av-${r.code % 6}`} aria-hidden="true">{initials(r.name)}</span>}</td>}
                  <td data-label="Código" className="prod-code" title={`Código interno ${r.code}`}>{r.sku}</td>
                  <td className="cell-main">
                    <button type="button" className="linklike" onClick={(e) => { e.stopPropagation(); open(r.id); }}>{r.name}</button>
                    {(!r.active || r.category_name) && <small className="muted cell-sub">{[!r.active && 'Inativo', r.category_name].filter(Boolean).join(' · ')}</small>}
                  </td>
                  {view === 'normal' ? <>
                    <td data-label="NCM">{ncmFmt(r.ncm)}</td>
                    <td data-label="Tipo">{TYPE_LABEL[r.product_type]}</td>
                    <td data-label="Preço" className="num">{brl(r.price_cents)}</td>
                  </> : <>
                    <td data-label="Preço" className="num">{brl(r.price_cents)}</td>
                    {locations.map((l) => <Qty key={l.id} label={l.code} v={r.ed !== null && r.balances ? r.balances[l.id] ?? 0 : null} />)}
                    {cfg && L && cols.map((k) => {
                      if (r.ed === null) return <Qty key={k} label={k === 'need' ? needLabel(cfg) : L[k]} v={null} />;
                      if (k === 'ed') return <Qty key={k} label={L.ed} v={r.ed} strong cls={edState(r)} />;
                      if (k === 'em') return <Qty key={k} label={L.em} v={r.em ?? null} empty="—" />;
                      if (k === 'need') {
                        const nk = r.need_kind ?? 'np';
                        return cfg.hidden.includes(nk) ? <Qty key={k} label={needLabel(cfg)} v={null} empty="" />
                          : <Qty key={k} label={L[nk]} v={r.em == null ? null : r.need ?? 0} empty="—" cls={r.need ? 'low' : 'zero'} suffix={r.need ? ` ${L[nk]}` : ''} />;
                      }
                      return <Qty key={k} label={L[k]} v={(k === 'ea' ? r.ea : r.sc) ?? 0} />;
                    })}
                  </>}
                </tr>
              );
            })}
            {data && !rows.length && (
              <tr><td colSpan={view === 'normal' ? 7 : 4 + locations.length + cols.length} className="muted fin-empty">
                {query || activeFilters ? 'Nenhum produto com esses filtros.' : 'Nenhum produto cadastrado ainda.'}
              </td></tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="row between prod-foot">
        <span><b>{data?.total ?? '…'}</b> registro{data?.total === 1 ? '' : 's'}{sel.size ? ` · ${sel.size} marcado${sel.size === 1 ? '' : 's'}` : ''}</span>
        {data?.nextOffset != null && <button type="button" className="secondary" onClick={() => setLimit((l) => l + PAGE)}>Carregar mais</button>}
      </div>

      {pricing && <PrecoDialog mode={pricing} ids={[...sel]} onClose={() => setPricing(null)} onDone={() => { setPricing(null); setSel(new Set()); reload(); }} />}
      {locs && <LocaisDialog onClose={() => { setLocs(false); reload(); }} />}
      {cfgOpen && <IndicadoresDialog onClose={() => { setCfgOpen(false); stock.reload(); reload(); }} />}
    </section>
  );
}

function Qty({ v, label, strong, cls, empty, suffix = '' }: { v: number | null; label: string; strong?: boolean; cls?: string; empty?: string; suffix?: string }) {
  return (
    <td data-label={label} className={`num prod-qty ${cls ?? `${v !== null && v < 0 ? 'neg' : ''} ${v === 0 ? 'zero' : ''}`}`}>
      {v === null ? <span className="muted" title={empty === undefined ? 'Não controla estoque' : undefined}>{empty ?? '—'}</span> : strong ? <b>{qtyBR(v)}</b> : <>{qtyBR(v)}<span className="sr-only">{suffix}</span></>}
    </td>
  );
}

function Radio<T extends string>({ label, value, set, opts }: { label: string; value: T; set: (v: T) => void; opts: [T, string][] }) {
  return (
    <fieldset className="prod-radio">
      <legend>{label}</legend>
      {opts.map(([v, l]) => (
        <label key={v || 'all'} className="prod-r"><input type="radio" checked={value === v} onChange={() => set(v)} /> {l}</label>
      ))}
    </fieldset>
  );
}

/** Markup sobre o custo ou reajuste percentual dos produtos marcados. */
function PrecoDialog({ mode, ids, onClose, onDone }: { mode: 'markup' | 'adjust'; ids: string[]; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState(mode === 'markup' ? '1,4286' : '10');
  const n = Number(v.replace(/\./g, '').replace(',', '.'));
  const [res, setRes] = useState<null | { updated: number; skippedNoCost: number }>(null);
  const valid = useMemo(() => (mode === 'markup' ? n >= 0.01 && n <= 100 : n >= -90 && n <= 1000 && n !== 0), [mode, n]);
  const run = useSubmit(async () => {
    setRes(await api('/gestao/products/prices', { method: 'POST', body: mode === 'markup' ? { mode, ids, markup: n } : { mode, ids, percent: n } }));
  });
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="pd-title" onClick={onClose}>
      <form className="card modal stack" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); if (valid) run.run(); }}>
        <div className="row between">
          <h2 id="pd-title" style={{ margin: 0 }}>{mode === 'markup' ? 'Aplicar markup' : 'Reajuste de preços'}</h2>
          <button type="button" className="tap-icon" aria-label="Fechar" onClick={onClose}>×</button>
        </div>
        {res ? (
          <>
            <p style={{ margin: 0 }}>✓ {res.updated} preço{res.updated === 1 ? '' : 's'} alterado{res.updated === 1 ? '' : 's'}.
              {res.skippedNoCost > 0 && ` ${res.skippedNoCost} produto${res.skippedNoCost === 1 ? '' : 's'} sem custo ficou de fora.`} O preço anterior fica guardado em cada produto.</p>
            <div><button type="button" onClick={onDone}>Fechar</button></div>
          </>
        ) : (
          <>
            <p className="muted" style={{ margin: 0 }}>
              {mode === 'markup'
                ? `Preço de venda = custo × markup, nos ${ids.length} produto(s) marcado(s). Produto sem custo fica como está.`
                : `Muda o preço de venda dos ${ids.length} produto(s) marcado(s). Use número negativo para baixar.`}
            </p>
            <div className="fin-field">
              <label htmlFor="pd-v">{mode === 'markup' ? 'Markup (×)' : 'Percentual (%)'}</label>
              <input id="pd-v" inputMode="decimal" value={v} onChange={(e) => setV(e.target.value)} autoFocus />
              <small className="muted">{mode === 'markup' ? 'Ex.: 1,4286 deixa 30% de margem sobre a venda; 2 dobra o custo.' : 'Ex.: 10 sobe 10%; -5 baixa 5%. Arredonda para o centavo.'}</small>
            </div>
            {run.error && <div className="error" role="alert">{run.error}</div>}
            <div className="row" style={{ gap: '.5rem' }}>
              <button type="submit" disabled={!valid || run.busy}>{run.busy ? 'Aplicando…' : 'Aplicar'}</button>
              <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}
