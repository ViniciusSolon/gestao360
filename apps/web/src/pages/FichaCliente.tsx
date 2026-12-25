import { Fragment, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, brl, dateBR, PROPOSAL_STATUS, useSubmit } from '../lib/api';
import { WaButton } from '../lib/whatsapp';

/* Ficha do cliente (Vendas › Carteira › cliente): contatos, endereço, propostas e pedidos com itens.
   Dados de GET /carteira/customers/:id/ficha. Custo e margem não vêm da API (tela de venda). */

export interface Contato {
  id: string; name: string; role: string | null; phone: string | null; email: string | null; is_primary: boolean; notes: string | null;
}
export interface Endereco {
  zip: string | null; street: string | null; number: string | null; complement: string | null;
  district: string | null; city: string | null; state: string | null;
}
export interface Item {
  description: string; sku: string | null; quantity: number; unit_price_cents: number; discount_bp: number; tax_rate_bp: number; total_cents: number;
}
export interface PropostaFicha {
  id: string; number: number; status: string; total_cents: number; discount_cents: number; freight_cents: number; tax_cents: number;
  payment_terms: string | null; created_at: string; sent_at: string | null; decided_at: string | null;
  lead_id: string; lead_name: string; owner_name: string | null;
  order: { id: string; number: number; stage_name: string | null; created_at: string } | null;
  items: Item[];
}
export interface PedidoFicha {
  id: string; number: number; proposal_id: string; stage_name: string | null; created_at: string; total_cents: number; owner_name: string | null; items: Item[];
}
export interface Ficha { address: Endereco | null; contacts: Contato[]; proposals: PropostaFicha[]; orders: PedidoFicha[] }

const qty = (n: number) => n.toLocaleString('pt-BR', { maximumFractionDigits: 3 });
const pctBp = (bp: number) => `${(bp / 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;
const fmtZip = (z: string | null) => (z && z.length === 8 ? `${z.slice(0, 5)}-${z.slice(5)}` : z ?? '');

export function enderecoTexto(a: Endereco | null): string | null {
  if (!a) return null;
  const l1 = [a.street, a.number].filter(Boolean).join(', ');
  const l2 = [a.complement, a.district].filter(Boolean).join(' · ');
  const l3 = [a.city, a.state].filter(Boolean).join('/');
  return [l1, l2, l3, a.zip ? `CEP ${fmtZip(a.zip)}` : ''].filter(Boolean).join(' — ') || null;
}

/** Situação da proposta com cor E texto (o texto vai junto para quem não distingue cores). */
export function PropostaStatus({ status }: { status: string }) {
  const icon: Record<string, string> = { draft: '✎', sent: '⏳', accepted: '✓', rejected: '✕' };
  return <span className={`badge ${status}`}><span aria-hidden="true">{icon[status] ?? ''} </span>{PROPOSAL_STATUS[status] ?? status}</span>;
}
/** Fase do pedido: sempre com o nome da fase escrito. */
export function FaseBadge({ name }: { name: string | null }) {
  return <span className="badge sent"><span aria-hidden="true">▸ </span>{name ?? 'Sem fase'}</span>;
}

/** Produtos e preços do pedido/proposta, sem abrir PDF. */
export function ItensLista({ items, totals }: { items: Item[]; totals?: { discount: number; freight: number; tax: number; total: number } }) {
  if (!items.length) return <p className="muted" style={{ margin: 0 }}>Sem itens.</p>;
  return (
    <div className="ficha-items">
      <ul>
        {items.map((it, i) => (
          <li key={i}>
            <div className="fi-desc"><b>{it.description}</b>{it.sku && <small className="muted"> · {it.sku}</small>}</div>
            <div className="fi-calc">
              {qty(it.quantity)} × {brl(it.unit_price_cents)}
              {it.discount_bp > 0 && <small className="muted"> (desc. {pctBp(it.discount_bp)})</small>}
            </div>
            <div className="fi-total">{brl(it.total_cents)}</div>
          </li>
        ))}
      </ul>
      {totals && (
        <dl className="fi-sum">
          {totals.discount > 0 && <><dt>Desconto</dt><dd>− {brl(totals.discount)}</dd></>}
          {totals.tax > 0 && <><dt>Impostos</dt><dd>{brl(totals.tax)}</dd></>}
          {totals.freight > 0 && <><dt>Frete</dt><dd>{brl(totals.freight)}</dd></>}
          <dt>Total</dt><dd><b>{brl(totals.total)}</b></dd>
        </dl>
      )}
    </div>
  );
}

/** Botão de expandir linha (lista vira cartões no celular). */
export function ExpandBtn({ open, onClick, controls, children }: { open: boolean; onClick: () => void; controls: string; children: ReactNode }) {
  return (
    <button type="button" className="secondary sm expand-btn" aria-expanded={open} aria-controls={controls} onClick={onClick}>
      <span aria-hidden="true" className="chev">{open ? '▾' : '▸'}</span> {children}
    </button>
  );
}

/* ---------------------------------------------------------------- Contatos */

const emptyContact = { name: '', role: '', phone: '', email: '', isPrimary: false };

export function Contatos({ customerId, contacts, onChange }: { customerId: string; contacts: Contato[]; onChange: () => void }) {
  const [editing, setEditing] = useState<string | 'new' | null>(contacts.length ? null : 'new');
  const del = useSubmit(async (c: Contato) => {
    if (!confirm(`Remover o contato "${c.name}"? Fica registrado no histórico do cliente.`)) return;
    await api(`/carteira/contacts/${c.id}`, { method: 'DELETE' });
    onChange();
  });
  const primary = useSubmit(async (c: Contato) => { await api(`/carteira/contacts/${c.id}`, { method: 'PATCH', body: { isPrimary: true } }); onChange(); });
  return (
    <section className="card stack" aria-labelledby="ct-title">
      <div className="row between wrap">
        <h2 id="ct-title" style={{ margin: 0 }}>Contatos</h2>
        {editing !== 'new' && <button type="button" className="sm" onClick={() => setEditing('new')}>+ Novo contato</button>}
      </div>
      <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>As pessoas do cliente: comprador, financeiro, sócio… O principal aparece na visão geral.</p>
      {editing === 'new' && <ContatoForm customerId={customerId} onDone={() => { setEditing(null); onChange(); }} onCancel={contacts.length ? () => setEditing(null) : undefined} />}
      {(del.error || primary.error) && <p className="error" role="alert">{del.error || primary.error}</p>}
      <ul className="ficha-contacts">
        {contacts.map((c) => (
          <li key={c.id}>
            {editing === c.id ? (
              <ContatoForm customerId={customerId} c={c} onDone={() => { setEditing(null); onChange(); }} onCancel={() => setEditing(null)} />
            ) : (
              <>
                <div className="fc-head">
                  <b>{c.name}</b>
                  {c.is_primary && <span className="badge accepted">★ Principal</span>}
                  {c.role && <small className="muted">{c.role}</small>}
                </div>
                <div className="fc-info">
                  {c.phone && <a href={`tel:${c.phone.replace(/[^\d+]/g, '')}`}>📞 {c.phone}</a>}
                  {c.email && <a href={`mailto:${c.email}`}>✉ {c.email}</a>}
                  {!c.phone && !c.email && <small className="muted">Sem telefone nem e-mail</small>}
                </div>
                {c.notes && <small className="muted">{c.notes}</small>}
                <div className="row wrap fc-actions">
                  {c.phone && <WaButton phone={c.phone} name={c.name} customerId={customerId} compact />}
                  <button type="button" className="secondary sm" onClick={() => setEditing(c.id)}>Editar</button>
                  {!c.is_primary && <button type="button" className="secondary sm" disabled={primary.busy} onClick={() => primary.run(c)}>Tornar principal</button>}
                  <button type="button" className="link-btn" disabled={del.busy} onClick={() => del.run(c)}>Remover</button>
                </div>
              </>
            )}
          </li>
        ))}
      </ul>
      {!contacts.length && editing !== 'new' && <p className="muted" style={{ margin: 0 }}>Nenhum contato cadastrado.</p>}
    </section>
  );
}

function ContatoForm({ customerId, c, onDone, onCancel }: { customerId: string; c?: Contato; onDone: () => void; onCancel?: () => void }) {
  const [f, setF] = useState(c ? { name: c.name, role: c.role ?? '', phone: c.phone ?? '', email: c.email ?? '', isPrimary: c.is_primary } : emptyContact);
  const save = useSubmit(async () => {
    const body = { name: f.name, role: f.role || null, phone: f.phone || null, email: f.email || null, isPrimary: f.isPrimary };
    if (c) await api(`/carteira/contacts/${c.id}`, { method: 'PATCH', body });
    else await api(`/carteira/customers/${customerId}/contacts`, { method: 'POST', body });
    onDone();
  });
  return (
    <form className="ficha-form" onSubmit={(e) => { e.preventDefault(); save.run(); }} aria-label={c ? `Editar ${c.name}` : 'Novo contato'}>
      <label>Nome<input required maxLength={120} autoComplete="off" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
      <label>Cargo<input maxLength={80} placeholder="Ex.: Comprador" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })} /></label>
      <label>Telefone / WhatsApp<input type="tel" maxLength={40} autoComplete="off" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></label>
      <label>E-mail<input type="email" maxLength={200} autoComplete="off" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
      <label className="row ff-check"><input type="checkbox" checked={f.isPrimary} onChange={(e) => setF({ ...f, isPrimary: e.target.checked })} /> Contato principal</label>
      {save.error && <p className="error ff-full" role="alert">{save.error}</p>}
      <div className="row ff-full" style={{ gap: '.5rem' }}>
        <button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar contato'}</button>
        {onCancel && <button type="button" className="secondary" onClick={onCancel}>Cancelar</button>}
      </div>
    </form>
  );
}

/* ---------------------------------------------------------------- Endereço */

const UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'];

export function EnderecoCard({ customerId, address, onChange }: { customerId: string; address: Endereco | null; onChange: () => void }) {
  const [edit, setEdit] = useState(false);
  const a = address;
  const [f, setF] = useState({
    zip: fmtZip(a?.zip ?? null), street: a?.street ?? '', number: a?.number ?? '', complement: a?.complement ?? '',
    district: a?.district ?? '', city: a?.city ?? '', state: a?.state ?? '',
  });
  const save = useSubmit(async () => {
    const n = (v: string) => v.trim() || null;
    await api(`/carteira/customers/${customerId}/address`, {
      method: 'PUT',
      body: { zip: n(f.zip), street: n(f.street), number: n(f.number), complement: n(f.complement), district: n(f.district), city: n(f.city), state: n(f.state) },
    });
    setEdit(false);
    onChange();
  });
  const text = enderecoTexto(a);
  return (
    <section className="card stack" aria-labelledby="end-title">
      <div className="row between wrap">
        <h2 id="end-title" style={{ margin: 0 }}>Endereço</h2>
        {!edit && <button type="button" className="secondary sm" onClick={() => setEdit(true)}>{text ? 'Editar' : '+ Cadastrar endereço'}</button>}
      </div>
      {!edit && (text ? <p style={{ margin: 0 }}>{text}</p> : <p className="muted" style={{ margin: 0 }}>Endereço não cadastrado.</p>)}
      {edit && (
        <form className="ficha-form" onSubmit={(e) => { e.preventDefault(); save.run(); }} aria-label="Endereço do cliente">
          <label>CEP<input inputMode="numeric" autoComplete="postal-code" maxLength={9} placeholder="00000-000" value={f.zip} onChange={(e) => setF({ ...f, zip: e.target.value })} /></label>
          <label className="ff-wide">Rua / avenida<input maxLength={160} autoComplete="address-line1" value={f.street} onChange={(e) => setF({ ...f, street: e.target.value })} /></label>
          <label>Número<input maxLength={20} value={f.number} onChange={(e) => setF({ ...f, number: e.target.value })} /></label>
          <label>Complemento<input maxLength={80} autoComplete="address-line2" value={f.complement} onChange={(e) => setF({ ...f, complement: e.target.value })} /></label>
          <label>Bairro<input maxLength={80} value={f.district} onChange={(e) => setF({ ...f, district: e.target.value })} /></label>
          <label>Cidade<input maxLength={80} autoComplete="address-level2" value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })} /></label>
          <label>UF
            <select value={f.state} onChange={(e) => setF({ ...f, state: e.target.value })}>
              <option value="">—</option>
              {UFS.map((u) => <option key={u} value={u}>{u}</option>)}
            </select>
          </label>
          {save.error && <p className="error ff-full" role="alert">{save.error}</p>}
          <div className="row ff-full" style={{ gap: '.5rem' }}>
            <button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar endereço'}</button>
            <button type="button" className="secondary" onClick={() => setEdit(false)}>Cancelar</button>
          </div>
        </form>
      )}
    </section>
  );
}

/* ---------------------------------------------------------------- Propostas e pedidos */

export function PropostasLista({ proposals }: { proposals: PropostaFicha[] }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const toggle = (id: string) => setOpen((o) => ({ ...o, [id]: !o[id] }));
  const sum = (st: string) => proposals.filter((p) => p.status === st).reduce((a, p) => a + p.total_cents, 0);
  return (
    <section className="card stack" aria-labelledby="pr-title">
      <h2 id="pr-title" style={{ margin: 0 }}>Propostas ({proposals.length})</h2>
      {proposals.length > 0 && (
        <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>
          Em aberto: {brl(sum('draft') + sum('sent'))} · Aceitas: {brl(sum('accepted'))} · Recusadas: {brl(sum('rejected'))}
        </p>
      )}
      <div className="table-wrap">
        <table className="rtable ficha-table">
          <thead><tr><th>Nº</th><th>Data</th><th>Situação</th><th>Pedido</th><th>Vendedor</th><th className="num">Valor</th><th /></tr></thead>
          <tbody>
            {proposals.map((p) => (
              <Fragment key={p.id}>
                <tr>
                  <td className="cell-kicker"><Link to={`/app/propostas/${p.id}`}>Proposta nº {p.number}</Link></td>
                  <td data-label="Data">{dateBR(p.created_at)}{p.decided_at && <small className="muted cell-sub">decidida {dateBR(p.decided_at)}</small>}</td>
                  <td data-label="Situação"><PropostaStatus status={p.status} /></td>
                  <td data-label="Pedido">{p.order ? <>Pedido nº {p.order.number}</> : <span className="muted">—</span>}</td>
                  <td data-label="Vendedor">{p.owner_name ?? '—'}</td>
                  <td className="num cell-total">{brl(p.total_cents)}</td>
                  <td className="cell-wide">
                    <ExpandBtn open={!!open[p.id]} controls={`pi-${p.id}`} onClick={() => toggle(p.id)}>
                      {open[p.id] ? 'Ocultar itens' : `Ver itens (${p.items.length})`}
                    </ExpandBtn>
                  </td>
                </tr>
                {open[p.id] && (
                  <tr className="row-detail" id={`pi-${p.id}`}>
                    <td colSpan={7}><ItensLista items={p.items} totals={{ discount: p.discount_cents, freight: p.freight_cents, tax: p.tax_cents, total: p.total_cents }} /></td>
                  </tr>
                )}
              </Fragment>
            ))}
            {!proposals.length && <tr><td colSpan={7} className="muted">Nenhuma proposta para este cliente (ou nenhuma que você possa ver).</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function PedidosLista({ orders }: { orders: PedidoFicha[] }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const toggle = (id: string) => setOpen((o) => ({ ...o, [id]: !o[id] }));
  const total = orders.reduce((a, o) => a + o.total_cents, 0);
  return (
    <section className="card stack" aria-labelledby="pd-title">
      <h2 id="pd-title" style={{ margin: 0 }}>Pedidos de venda ({orders.length})</h2>
      {orders.length > 0 && <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>Total em pedidos: {brl(total)}</p>}
      <div className="table-wrap">
        <table className="rtable ficha-table">
          <thead><tr><th>Pedido</th><th>Data</th><th>Fase</th><th>Vendedor</th><th className="num">Valor</th><th /></tr></thead>
          <tbody>
            {orders.map((o) => (
              <Fragment key={o.id}>
                <tr>
                  <td className="cell-kicker">
                    Pedido nº {o.number}
                    <small className="muted cell-sub"><Link to={`/app/propostas/${o.proposal_id}`}>proposta nº {o.number}</Link></small>
                  </td>
                  <td data-label="Data">{dateBR(o.created_at)}</td>
                  <td data-label="Fase"><FaseBadge name={o.stage_name} /></td>
                  <td data-label="Vendedor">{o.owner_name ?? '—'}</td>
                  <td className="num cell-total">{brl(o.total_cents)}</td>
                  <td className="cell-wide">
                    <ExpandBtn open={!!open[o.id]} controls={`oi-${o.id}`} onClick={() => toggle(o.id)}>
                      {open[o.id] ? 'Ocultar itens' : `Ver itens (${o.items.length})`}
                    </ExpandBtn>
                  </td>
                </tr>
                {open[o.id] && (
                  <tr className="row-detail" id={`oi-${o.id}`}>
                    <td colSpan={6}><ItensLista items={o.items} totals={{ discount: 0, freight: 0, tax: 0, total: o.total_cents }} /></td>
                  </tr>
                )}
              </Fragment>
            ))}
            {!orders.length && <tr><td colSpan={6} className="muted">Nenhum pedido ainda. Proposta aceita vira pedido.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}
