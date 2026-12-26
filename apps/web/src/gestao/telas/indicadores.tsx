import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, dateBR, useApi, useSubmit } from '../../lib/api';

/**
 * Indicadores de estoque: EA (atual), SC (comprometido), ED (disponível), EM (mínimo) e a
 * necessidade, NP (produção própria) ou NC (compra, terceiros). Siglas, regra de venda além do
 * disponível, fase do pedido que compromete e quem vê / movimenta / define o mínimo / recebe o
 * aviso: tudo escolhido pelo administrador (IndicadoresDialog).
 */
export type Ind = 'ea' | 'sc' | 'ed' | 'em' | 'np' | 'nc';
export const INDS: Ind[] = ['ea', 'sc', 'ed', 'em', 'np', 'nc'];
type Perm = 'view' | 'move' | 'min' | 'alert';
export interface StockCfg {
  names: Record<Ind, string>; labels: Record<Ind, string>; hidden: Ind[]; oversell: 'none' | 'warn' | 'block';
  can: { view: boolean; move: boolean; min: boolean; configure: boolean };
  commitStageId?: string | null; minAlert?: boolean; perm?: Record<Perm, string[] | null>;
  stages?: { id: string; name: string }[]; profiles?: { id: string; name: string; role: string; users: number }[];
}
export interface Levels { ea?: number; sc?: number; ed: number | null; em?: number | null; need?: number; need_kind?: 'np' | 'nc' }

export const useStockCfg = () => useApi<StockCfg>('/stock/settings');
export const qtyBR = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 3 });
/** Situação do disponível: negativo (vendeu mais do que tem), abaixo do mínimo ou ok. */
export const edState = (l: Levels) =>
  l.ed === null ? '' : l.ed < 0 ? 'neg' : l.em != null && l.em > 0 && l.ed < l.em ? 'low' : '';
/** Colunas de indicadores visíveis, na ordem; NP e NC dividem uma coluna (necessidade). */
export const indColumns = (cfg: StockCfg | null): ('ea' | 'sc' | 'ed' | 'em' | 'need')[] => {
  if (!cfg) return ['ed'];
  if (!cfg.can.view) return cfg.can.min && !cfg.hidden.includes('em') ? ['ed', 'em'] : ['ed'];
  const cols = (['ea', 'sc', 'ed', 'em'] as const).filter((k) => !cfg.hidden.includes(k));
  return [...cols, ...(cfg.hidden.includes('np') && cfg.hidden.includes('nc') ? [] : ['need' as const])];
};
export const needLabel = (cfg: StockCfg) => [!cfg.hidden.includes('np') && cfg.labels.np, !cfg.hidden.includes('nc') && cfg.labels.nc].filter(Boolean).join('/');

function useEsc(onClose: () => void) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
}

/** Cartões do produto (aba Estoque): EA, SC (abre os pedidos), ED, EM (editável) e necessidade. */
export function IndicadoresCards({ productId, unit, levels, cfg, onChanged }: {
  productId: string; unit: string; levels: Levels; cfg: StockCfg; onChanged: () => void;
}) {
  const L = cfg.labels;
  const show = (k: Ind) => !cfg.hidden.includes(k);
  const [min, setMin] = useState(levels.em != null ? String(levels.em).replace('.', ',') : '');
  useEffect(() => { setMin(levels.em != null ? String(levels.em).replace('.', ',') : ''); }, [levels.em]);
  const [orders, setOrders] = useState(false);
  const n = min.trim() === '' ? null : Number(min.replace(/\./g, '').replace(',', '.'));
  const save = useSubmit(async () => {
    await api(`/gestao/products/${productId}/min-stock`, { method: 'PUT', body: { minStock: n } });
    onChanged();
  });
  const changed = n !== (levels.em ?? null) && (n === null || (Number.isFinite(n) && n >= 0));
  const st = edState(levels);
  const needK = levels.need_kind ?? 'np';
  const Card = ({ k, v, sub, cls = '', onClick }: { k: Ind; v: number; sub: string; cls?: string; onClick?: () => void }) => {
    const body = <><small title={cfg.names[k]}>{L[k]} · {cfg.names[k]}</small><b>{qtyBR(v)} <span className="muted">{unit}</span></b><span className="muted">{sub}</span></>;
    return onClick ? <button type="button" className={`est-card ind-card ${cls}`} onClick={onClick}>{body}</button> : <div className={`est-card ind-card ${cls}`}>{body}</div>;
  };
  return (
    <section className="card ped-sec" aria-labelledby="ind-h">
      <div className="ped-sec-head"><h2 id="ind-h">Indicadores</h2></div>
      <div className="est-cards">
        {cfg.can.view && levels.ea !== undefined && show('ea') && <Card k="ea" v={levels.ea} sub="todos os locais" cls={levels.ea < 0 ? 'neg' : ''} />}
        {cfg.can.view && levels.sc !== undefined && show('sc') && (
          <Card k="sc" v={levels.sc} sub={levels.sc ? 'ver pedidos ›' : 'nenhum pedido'} onClick={levels.sc ? () => setOrders(true) : undefined} />
        )}
        {levels.ed !== null && <Card k="ed" v={levels.ed} sub={st === 'neg' ? 'vendido além do estoque' : st === 'low' ? 'abaixo do mínimo' : `${L.ea} − ${L.sc}`} cls={`total ${st}`} />}
        {(cfg.can.view || cfg.can.min) && show('em') && (
          <div className={`est-card ind-card ind-min`}>
            <small>{L.em} · {cfg.names.em}</small>
            {cfg.can.min ? (
              <form className="ind-min-form" onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); if (changed) save.run(); }}>
                <input inputMode="decimal" value={min} onChange={(e) => setMin(e.target.value)} placeholder="Sem mínimo" aria-label={`${cfg.names.em} (${unit})`} />
                <button className="sm" disabled={!changed || save.busy}>{save.busy ? '…' : 'Salvar'}</button>
              </form>
            ) : <b>{levels.em != null ? <>{qtyBR(levels.em)} <span className="muted">{unit}</span></> : <span className="muted">—</span>}</b>}
            <span className="muted">{save.error || 'um por produto'}</span>
          </div>
        )}
        {cfg.can.view && levels.need !== undefined && show(needK) && (
          <Card k={needK} v={levels.need} sub={levels.em == null ? 'defina o mínimo' : needK === 'np' ? 'produzir (produção própria)' : 'comprar (terceiros)'} cls={levels.need > 0 ? 'low' : ''} />
        )}
      </div>
      {orders && <ComprometidoDialog productId={productId} unit={unit} label={`${L.sc} · ${cfg.names.sc}`} onClose={() => setOrders(false)} />}
    </section>
  );
}

function ComprometidoDialog({ productId, unit, label, onClose }: { productId: string; unit: string; label: string; onClose: () => void }) {
  useEsc(onClose);
  const { data, error } = useApi<{ order_id: string; proposal_number: number; customer_name: string; stage_name: string | null; qty: number; accepted_at: string }[]>(`/gestao/products/${productId}/commitments`);
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="sc-title" onClick={onClose}>
      <div className="card modal stack" onClick={(e) => e.stopPropagation()}>
        <div className="row between">
          <h2 id="sc-title" style={{ margin: 0 }}>{label}</h2>
          <button type="button" className="tap-icon" aria-label="Fechar" onClick={onClose}>×</button>
        </div>
        <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>Pedidos aceitos que ainda não têm nota. Quando a nota sai, a quantidade deixa o comprometido e sai do estoque.</p>
        {error && <div className="error" role="alert">{error.message}</div>}
        <div className="table-wrap">
          <table className="rtable">
            <thead><tr><th>Pedido</th><th>Cliente</th><th>Fase</th><th>Aceito em</th><th className="num">Quantidade</th></tr></thead>
            <tbody>
              {(data ?? []).map((r) => (
                <tr key={r.order_id}>
                  <td data-label="Pedido"><Link to={`/app/gestao/vendas/pedidos?pedido=${r.order_id}`}>nº {r.proposal_number}</Link></td>
                  <td data-label="Cliente" className="cell-main">{r.customer_name}</td>
                  <td data-label="Fase">{r.stage_name ?? '—'}</td>
                  <td data-label="Aceito em">{r.accepted_at ? dateBR(r.accepted_at) : '—'}</td>
                  <td data-label="Quantidade" className="num">{qtyBR(r.qty)} {unit}</td>
                </tr>
              ))}
              {data && !data.length && <tr><td colSpan={5} className="muted fin-empty">Nenhum pedido comprometendo este produto.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

const PERMS: { k: Perm; label: string; def: string; help: string }[] = [
  { k: 'view', label: 'Ver saldos', def: 'Todos', help: 'Veem EA, SC, mínimo, necessidade e os saldos por local. Quem não vê enxerga só o disponível (ED).' },
  { k: 'move', label: 'Movimentar estoque', def: 'Gerente para cima', help: 'Entrada, saída, ajuste, transferência, locais e migração de inventário. A baixa da venda pela nota acontece sempre.' },
  { k: 'min', label: 'Definir o estoque mínimo', def: 'Gerente para cima', help: 'Alteram o EM de cada produto.' },
  { k: 'alert', label: 'Recebem o aviso de mínimo', def: 'Gerente para cima', help: 'Notificação quando um produto fica abaixo do mínimo.' },
];

/** Configuração dos indicadores (só administrador e proprietário). */
export function IndicadoresDialog({ onClose, onSaved }: { onClose: () => void; onSaved?: () => void }) {
  useEsc(onClose);
  const { data, error } = useStockCfg();
  const [labels, setLabels] = useState<Record<Ind, string> | null>(null);
  const [hidden, setHidden] = useState<Ind[]>([]);
  const [stage, setStage] = useState('');
  const [oversell, setOversell] = useState<StockCfg['oversell']>('warn');
  const [minAlert, setMinAlert] = useState(true);
  const [perm, setPerm] = useState<Record<Perm, string[] | null>>({ view: null, move: null, min: null, alert: null });
  const [ok, setOk] = useState(false);
  useEffect(() => {
    if (!data || labels) return;
    setLabels(data.labels); setHidden(data.hidden); setStage(data.commitStageId ?? ''); setOversell(data.oversell);
    setMinAlert(data.minAlert ?? true); if (data.perm) setPerm(data.perm);
  }, [data, labels]);
  const save = useSubmit(async () => {
    await api('/stock/settings', { method: 'PUT', body: { labels, hidden, commitStageId: stage || null, oversell, minAlert, perm } });
    setOk(true); onSaved?.();
  });
  const dup = labels ? INDS.find((k, i) => INDS.findIndex((x) => labels[x] === labels[k]) !== i) : undefined;
  const bad = labels ? INDS.some((k) => !/^[A-Z0-9]{1,4}$/.test(labels[k])) : true;
  const togglePerm = (k: Perm, id: string) => setPerm((p) => {
    const cur = new Set(p[k] ?? []);
    if (cur.has(id)) cur.delete(id); else cur.add(id);
    return { ...p, [k]: [...cur] };
  });
  const L = labels ?? data?.labels;

  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="ic-title" onClick={onClose}>
      <form className="card modal stack ind-cfg" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); if (!dup && !bad) save.run(); }}>
        <div className="row between">
          <h2 id="ic-title" style={{ margin: 0 }}>Indicadores de estoque</h2>
          <button type="button" className="tap-icon" aria-label="Fechar" onClick={onClose}>×</button>
        </div>
        {error && <div className="error" role="alert">{error.message}</div>}
        {data && !data.can.configure && <div className="error" role="alert">Só o administrador altera estas regras.</div>}
        {data && labels && L && <>
          <fieldset className="ind-fs">
            <legend>Siglas e colunas</legend>
            <p className="muted ind-help">As siglas aparecem na lista de produtos, no produto e nos avisos. Desmarque o que sua empresa não usa (o disponível sempre aparece).</p>
            <div className="ind-labels">
              {INDS.map((k) => (
                <label key={k} className={`ind-lab ${hidden.includes(k) ? 'off' : ''}`}>
                  <input type="checkbox" checked={!hidden.includes(k)} disabled={k === 'ed'} aria-label={`Mostrar ${data.names[k]}`}
                    onChange={(e) => setHidden((h) => (e.target.checked ? h.filter((x) => x !== k) : [...h, k]))} />
                  <input className="ind-sigla" value={labels[k]} maxLength={4} aria-label={`Sigla de ${data.names[k]}`}
                    onChange={(e) => setLabels({ ...labels, [k]: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') })} />
                  <span>{data.names[k]}</span>
                </label>
              ))}
            </div>
            {dup && <small className="error">A sigla {labels[dup]} está repetida.</small>}
          </fieldset>

          <fieldset className="ind-fs">
            <legend>Quando a venda compromete o estoque ({L.sc})</legend>
            <select value={stage} onChange={(e) => setStage(e.target.value)} aria-label="Fase do pedido que compromete">
              <option value="">Ao aceitar a proposta (o pedido nasce)</option>
              {(data.stages ?? []).map((s) => <option key={s.id} value={s.id}>Quando o pedido chega em “{s.name}” (ou depois)</option>)}
            </select>
            <p className="muted ind-help">Sai do comprometido quando a nota do pedido é registrada, e aí baixa do estoque atual ({L.ea}).
              {!(data.stages ?? []).length && ' Cadastre as fases em Vendas › Pedidos para escolher uma fase.'}</p>
          </fieldset>

          <fieldset className="ind-fs">
            <legend>Venda além do disponível ({L.ed})</legend>
            {([['none', 'Não avisar'], ['warn', 'Avisar na proposta e no pedido'], ['block', 'Bloquear: não aceita a proposta nem leva o pedido à fase que compromete']] as const).map(([v, l]) => (
              <label key={v} className="cob-radio"><input type="radio" name="ind-over" checked={oversell === v} onChange={() => setOversell(v)} /> {l}</label>
            ))}
          </fieldset>

          <fieldset className="ind-fs">
            <legend>Quem pode</legend>
            <p className="muted ind-help">Administrador e proprietário sempre podem tudo. “Padrão” segue o cargo; ao escolher perfis, só eles.</p>
            {PERMS.map((p) => (
              <div key={p.k} className="ind-perm">
                <div className="row between">
                  <b>{p.label}</b>
                  <label className="switch">
                    <input type="checkbox" checked={perm[p.k] === null} onChange={(e) => setPerm({ ...perm, [p.k]: e.target.checked ? null : [] })} />
                    Padrão ({p.def})
                  </label>
                </div>
                <small className="muted">{p.help}</small>
                {perm[p.k] !== null && (
                  <div className="ind-profiles">
                    {(data.profiles ?? []).map((pr) => (
                      <label key={pr.id} className="ind-prof"><input type="checkbox" checked={perm[p.k]!.includes(pr.id)} onChange={() => togglePerm(p.k, pr.id)} /> {pr.name} <small className="muted">({pr.users})</small></label>
                    ))}
                    {!(data.profiles ?? []).length && <small className="muted">Crie cargos em Usuários › Perfis de acesso.</small>}
                  </div>
                )}
                {p.k === 'alert' && (
                  <label className="switch"><input type="checkbox" checked={minAlert} onChange={(e) => setMinAlert(e.target.checked)} /> Enviar o aviso de mínimo</label>
                )}
              </div>
            ))}
          </fieldset>

          {save.error && <div className="error" role="alert">{save.error}</div>}
          <div className="row" style={{ gap: '.5rem' }}>
            <button type="submit" disabled={save.busy || !!dup || bad || !data.can.configure}>{save.busy ? 'Salvando…' : ok ? '✓ Salvo' : 'Salvar'}</button>
            <button type="button" className="secondary" onClick={onClose}>Fechar</button>
          </div>
        </>}
      </form>
    </div>
  );
}
