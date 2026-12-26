import { useEffect, useState } from 'react';
import { api, dateTimeBR, useApi, useSubmit } from '../../lib/api';
import { IndicadoresCards, useStockCfg, type Levels } from './indicadores';

/**
 * Estoque do Lever Gestão: locais (personalizáveis por quem movimenta o estoque) e o painel do
 * produto (indicadores, saldo por local, entrada, saída, ajuste pelo saldo contado, transferência
 * e histórico). Quem não pode ver os saldos enxerga só os indicadores liberados.
 */
interface Loc { id: string; code: string; name: string; is_default: boolean; active: boolean; position: number }
const qtyBR = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 3 });
const KIND: Record<string, string> = { in: 'Entrada', out: 'Saída', adjust: 'Ajuste', transfer: 'Transferência', sale: 'Venda' };

function useEsc(onClose: () => void) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
}

export function LocaisDialog({ onClose }: { onClose: () => void }) {
  useEsc(onClose);
  const { data, reload } = useApi<{ canManage: boolean; items: Loc[] }>('/stock/locations');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const add = useSubmit(async () => {
    await api('/stock/locations', { method: 'POST', body: { code: code.trim(), name: name.trim() } });
    setCode(''); setName(''); reload();
  });
  const patch = useSubmit(async (id: string, body: Partial<{ code: string; name: string; isDefault: boolean; active: boolean }>) => {
    await api(`/stock/locations/${id}`, { method: 'PATCH', body });
    reload();
  });
  const can = !!data?.canManage;
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="loc-title" onClick={onClose}>
      <div className="card modal stack" onClick={(e) => e.stopPropagation()}>
        <div className="row between">
          <h2 id="loc-title" style={{ margin: 0 }}>Locais de estoque</h2>
          <button type="button" className="tap-icon" aria-label="Fechar" onClick={onClose}>×</button>
        </div>
        <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>
          Cada local pode virar uma coluna na visão Estoque (ex.: MAT – Matriz, FIL – Filial; marque “Saldo por local”). A venda sai do local <b>padrão</b> quando a nota do pedido é emitida.
        </p>
        <ul className="fin-opt-list est-locs">
          {(data?.items ?? []).map((l) => <LocRow key={l.id} l={l} can={can} onSave={(b) => patch.run(l.id, b)} />)}
        </ul>
        {can && (
          <form className="fin-add est-add" onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); if (code.trim() && name.trim()) add.run(); }}>
            <input maxLength={6} placeholder="Sigla" value={code} onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} aria-label="Sigla do novo local" />
            <input maxLength={80} placeholder="Nome do local" value={name} onChange={(e) => setName(e.target.value)} aria-label="Nome do novo local" />
            <button disabled={add.busy || !code.trim() || !name.trim()}>Adicionar</button>
          </form>
        )}
        {(add.error || patch.error) && <div className="error" role="alert">{add.error || patch.error}</div>}
      </div>
    </div>
  );
}

function LocRow({ l, can, onSave }: { l: Loc; can: boolean; onSave: (b: Partial<{ code: string; name: string; isDefault: boolean; active: boolean }>) => void }) {
  const [code, setCode] = useState(l.code);
  const [name, setName] = useState(l.name);
  useEffect(() => { setCode(l.code); setName(l.name); }, [l.code, l.name]);
  const commit = () => {
    const b: Partial<{ code: string; name: string }> = {};
    if (code.trim() && code !== l.code) b.code = code.trim(); else setCode(l.code);
    if (name.trim() && name.trim() !== l.name) b.name = name.trim(); else setName(l.name);
    if (Object.keys(b).length) onSave(b);
  };
  const enter = (e: React.KeyboardEvent<HTMLInputElement>) => e.key === 'Enter' && e.currentTarget.blur();
  return (
    <li className={l.active ? '' : 'off'}>
      <input className="est-code" value={code} disabled={!can} maxLength={6} aria-label="Sigla" onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} onBlur={commit} onKeyDown={enter} />
      <input value={name} disabled={!can} maxLength={80} aria-label="Nome do local" onChange={(e) => setName(e.target.value)} onBlur={commit} onKeyDown={enter} />
      {l.is_default ? <span className="badge">Padrão</span> : can && l.active && <button type="button" className="sm secondary" onClick={() => onSave({ isDefault: true })}>Tornar padrão</button>}
      {!l.is_default && (
        <label className="switch">
          <input type="checkbox" checked={l.active} disabled={!can} onChange={(e) => onSave({ active: e.target.checked })} />
          {l.active ? 'Ativo' : 'Desativado'}
        </label>
      )}
    </li>
  );
}

interface Movement {
  id: string; quantity: number; kind: string; note: string | null; created_at: string; location_code: string; location_name: string;
  user_name: string | null; proposal_number: number | null; balance_after: number;
}

/** Painel de estoque do produto: saldos, movimentar e histórico. */
export function EstoquePainel({ productId, unit, locations, balances, levels, canMove: canEdit, inventoriable, onChanged }: {
  productId: string; unit: string; locations: Loc[]; balances?: { by: Record<string, number>; total: number }; levels: Levels;
  canMove: boolean; inventoriable: boolean; onChanged: () => void;
}) {
  const cfg = useStockCfg();
  const hist = useApi<{ rows: Movement[]; nextOffset: number | null }>(balances ? `/gestao/products/${productId}/movements?limit=100` : null);
  const active = locations.filter((l) => l.active);
  const def = active.find((l) => l.is_default) ?? active[0];
  const [kind, setKind] = useState<'in' | 'out' | 'adjust' | 'transfer'>('in');
  const [loc, setLoc] = useState(def?.id ?? '');
  const [to, setTo] = useState('');
  const [qty, setQty] = useState('');
  const [note, setNote] = useState('');
  const [locs, setLocs] = useState(false);
  useEffect(() => { if (!loc && def) setLoc(def.id); }, [def, loc]);
  const n = Number(qty.replace(/\./g, '').replace(',', '.'));
  const valid = qty.trim() !== '' && Number.isFinite(n) && (kind === 'adjust' ? n >= 0 : n > 0) && !!loc && (kind !== 'transfer' || (!!to && to !== loc));
  const send = useSubmit(async () => {
    await api('/stock/movements', { method: 'POST', body: { kind, productId, locationId: loc, quantity: n, ...(kind === 'transfer' ? { toLocationId: to } : {}), ...(note.trim() ? { note: note.trim() } : {}) } });
    setQty(''); setNote('');
    hist.reload(); onChanged();
  });
  const shown = balances ? locations.filter((l) => l.active || balances.by[l.id]) : [];

  if (!inventoriable) {
    return <section className="card ped-sec"><p className="muted" style={{ margin: 0 }}>Este produto não controla estoque (serviço ou marcado como não inventariável na aba Principal).</p></section>;
  }
  return (
    <>
      {cfg.data && <IndicadoresCards productId={productId} unit={unit} levels={levels} cfg={cfg.data} onChanged={onChanged} />}
      {balances && <section className="card ped-sec" aria-labelledby="est-h">
        <div className="ped-sec-head"><h2 id="est-h">Saldo em estoque</h2>{canEdit && <button type="button" className="sm secondary" onClick={() => setLocs(true)}>⚙ Locais</button>}</div>
        <div className="est-cards">
          {shown.map((l) => {
            const v = balances.by[l.id] ?? 0;
            return (
              <div key={l.id} className={`est-card ${v < 0 ? 'neg' : ''}`}>
                <small>{l.code}{l.is_default ? ' · padrão' : ''}</small>
                <b>{qtyBR(v)} <span className="muted">{unit}</span></b>
                <span className="muted">{l.name}</span>
              </div>
            );
          })}
          <div className={`est-card total ${balances.total < 0 ? 'neg' : ''}`}><small>Total</small><b>{qtyBR(balances.total)} <span className="muted">{unit}</span></b><span className="muted">todos os locais</span></div>
        </div>
      </section>}

      {canEdit && (
        <section className="card ped-sec" aria-labelledby="mov-h">
          <div className="ped-sec-head"><h2 id="mov-h">Movimentar</h2></div>
          <form className="stack" onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); if (valid) send.run(); }}>
            <fieldset className="cob-mode">
              <legend className="fin-label">Tipo</legend>
              {(['in', 'out', 'adjust', 'transfer'] as const).map((k) => (
                <label key={k} className="cob-radio"><input type="radio" name="mov-kind" checked={kind === k} onChange={() => setKind(k)} /> {KIND[k]}</label>
              ))}
            </fieldset>
            <div className="ped-fields">
              <div className="fin-field">
                <label htmlFor="mov-loc">{kind === 'transfer' ? 'De' : 'Local'}</label>
                <select id="mov-loc" value={loc} onChange={(e) => setLoc(e.target.value)}>
                  {active.map((l) => <option key={l.id} value={l.id}>{l.code} – {l.name}</option>)}
                </select>
              </div>
              {kind === 'transfer' && (
                <div className="fin-field">
                  <label htmlFor="mov-to">Para</label>
                  <select id="mov-to" value={to} onChange={(e) => setTo(e.target.value)}>
                    <option value="">Selecione</option>
                    {active.filter((l) => l.id !== loc).map((l) => <option key={l.id} value={l.id}>{l.code} – {l.name}</option>)}
                  </select>
                </div>
              )}
              <div className="fin-field">
                <label htmlFor="mov-qty">{kind === 'adjust' ? `Saldo contado (${unit})` : `Quantidade (${unit})`}</label>
                <input id="mov-qty" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} placeholder={kind === 'adjust' && balances ? `Hoje: ${qtyBR(balances.by[loc] ?? 0)}` : '0'} />
                {kind === 'adjust' && balances && qty.trim() !== '' && Number.isFinite(n) && (
                  <small className="muted">Diferença: {qtyBR(n - (balances.by[loc] ?? 0))} {unit}</small>
                )}
              </div>
              <div className="fin-field">
                <label htmlFor="mov-note">Observação</label>
                <input id="mov-note" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} placeholder={kind === 'in' ? 'Ex.: NF 1234 do fornecedor' : kind === 'adjust' ? 'Ex.: inventário de dezembro' : ''} />
              </div>
            </div>
            {send.error && <div className="error" role="alert">{send.error}</div>}
            <div><button type="submit" disabled={!valid || send.busy}>{send.busy ? 'Lançando…' : `Lançar ${KIND[kind].toLowerCase()}`}</button></div>
          </form>
        </section>
      )}

      {balances && <section className="card ped-sec" aria-labelledby="hist-h">
        <div className="ped-sec-head"><h2 id="hist-h">Movimentações</h2></div>
        <div className="table-wrap">
          <table className="rtable est-hist">
            <thead><tr><th>Data</th><th>Tipo</th><th>Local</th><th className="num">Quantidade</th><th className="num">Saldo no local</th><th>Observação</th></tr></thead>
            <tbody>
              {(hist.data?.rows ?? []).map((m) => (
                <tr key={m.id}>
                  <td data-label="Data">{dateTimeBR(m.created_at)}</td>
                  <td data-label="Tipo"><span className={`badge est-k-${m.kind}`}>{KIND[m.kind] ?? m.kind}</span></td>
                  <td data-label="Local" title={m.location_name}>{m.location_code}</td>
                  <td data-label="Quantidade" className={`num ${m.quantity < 0 ? 'est-neg' : 'est-pos'}`}>{m.quantity > 0 ? '+' : ''}{qtyBR(m.quantity)}</td>
                  <td data-label="Saldo" className="num">{qtyBR(m.balance_after)}</td>
                  <td data-label="Observação" className="cell-main">
                    {m.note ?? '—'}{m.proposal_number ? ` · pedido ${m.proposal_number}` : ''}
                    {m.user_name && <small className="muted cell-sub">{m.user_name}</small>}
                  </td>
                </tr>
              ))}
              {hist.data && !hist.data.rows.length && <tr><td colSpan={6} className="muted fin-empty">Nenhuma movimentação ainda.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>}
      {locs && <LocaisDialog onClose={() => { setLocs(false); onChanged(); }} />}
    </>
  );
}
