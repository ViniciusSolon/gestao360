import { useRef, useState, type FormEvent } from 'react';
import { api, ApiError, brl, can, toCents, useApi, useSubmit } from '../lib/api';
import { useSession } from '../lib/session';
import { useIsMobile } from '../lib/useMedia';

interface Product {
  id: string; sku: string; name: string; description: string | null; ncm: string | null; price_cents: string; tax_rate_bp: number;
  ipi_bp: number; icms_bp: number; pis_cofins_bp: number; cbs_bp: number; ibs_bp: number; is_bp: number;
  cclass_trib: string | null; cst_ibs_cbs: string | null;
  photo_url: string | null; image_updated_at: string | null; active: boolean;
  /** Só vem para gerente/administrador/proprietário (o servidor nem manda para vendedor). */
  cost_cents?: number | null;
}

// ---- Impostos (atuais e reforma tributária) ----
type TaxForm = Record<'other' | 'ipi' | 'icms' | 'pisCofins' | 'cbs' | 'ibs' | 'is' | 'cclassTrib' | 'cstIbsCbs', string>;
const EMPTY_TAX: TaxForm = { other: '0', ipi: '0', icms: '0', pisCofins: '0', cbs: '0', ibs: '0', is: '0', cclassTrib: '', cstIbsCbs: '' };
const TAX_FIELDS: { k: keyof TaxForm; label: string; hint: string }[] = [
  { k: 'ipi', label: 'IPI (%)', hint: 'soma no total' },
  { k: 'icms', label: 'ICMS (%)', hint: 'já no preço; só destacado' },
  { k: 'pisCofins', label: 'PIS/COFINS (%)', hint: 'já no preço; só destacado' },
  { k: 'cbs', label: 'CBS (%)', hint: 'reforma · 2026 informativo (0,9%)' },
  { k: 'ibs', label: 'IBS (%)', hint: 'reforma · 2026 informativo (0,1%)' },
  { k: 'is', label: 'Imposto Seletivo (%)', hint: 'reforma · a partir de 2027' },
  { k: 'other', label: 'Outros impostos (%)', hint: 'soma no total' },
];
const pctToBp = (v: string) => Math.round(Number((v || '0').replace(',', '.')) * 100);
const bpToPct = (bp: number) => String(bp / 100).replace('.', ',');
const taxFormOf = (p: Product): TaxForm => ({
  other: bpToPct(p.tax_rate_bp), ipi: bpToPct(p.ipi_bp), icms: bpToPct(p.icms_bp), pisCofins: bpToPct(p.pis_cofins_bp),
  cbs: bpToPct(p.cbs_bp), ibs: bpToPct(p.ibs_bp), is: bpToPct(p.is_bp), cclassTrib: p.cclass_trib ?? '', cstIbsCbs: p.cst_ibs_cbs ?? '',
});
const taxBody = (t: TaxForm) => ({
  taxRateBp: pctToBp(t.other), ipiBp: pctToBp(t.ipi), icmsBp: pctToBp(t.icms), pisCofinsBp: pctToBp(t.pisCofins),
  cbsBp: pctToBp(t.cbs), ibsBp: pctToBp(t.ibs), isBp: pctToBp(t.is), cclassTrib: t.cclassTrib || null, cstIbsCbs: t.cstIbsCbs || null,
});
/** Resumo curto para a tabela: "IPI 3,25% · ICMS 18% · CBS 0,9%". */
function taxText(p: Product) {
  const parts: [string, number][] = [['IPI', p.ipi_bp], ['ICMS', p.icms_bp], ['PIS/COFINS', p.pis_cofins_bp], ['CBS', p.cbs_bp], ['IBS', p.ibs_bp], ['IS', p.is_bp], ['Outros', p.tax_rate_bp]];
  const t = parts.filter(([, bp]) => bp).map(([k, bp]) => `${k} ${bpToPct(bp)}%`).join(' · ');
  return t || '—';
}

function TaxFields({ t, onChange }: { t: TaxForm; onChange: (t: TaxForm) => void }) {
  const set = (k: keyof TaxForm) => (e: { target: { value: string } }) => onChange({ ...t, [k]: e.target.value });
  return (
    <div className="tax-fields">
      {TAX_FIELDS.map((f) => (
        <label key={f.k}>{f.label}<input inputMode="decimal" pattern="[0-9]+([.,][0-9]{1,2})?" value={t[f.k]} onChange={set(f.k)} /><small className="muted">{f.hint}</small></label>
      ))}
      <label>Classificação tributária<input inputMode="numeric" pattern="[0-9]{6}" maxLength={6} placeholder="cClassTrib (6 dígitos)" value={t.cclassTrib} onChange={set('cclassTrib')} /><small className="muted">IBS/CBS · opcional</small></label>
      <label>CST IBS/CBS<input inputMode="numeric" pattern="[0-9]{3}" maxLength={3} placeholder="3 dígitos" value={t.cstIbsCbs} onChange={set('cstIbsCbs')} /><small className="muted">opcional</small></label>
    </div>
  );
}

function TaxCell({ p, editable, onChanged }: { p: Product; editable: boolean; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [t, setT] = useState<TaxForm>(EMPTY_TAX);
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api(`/products/${p.id}`, { method: 'PATCH', body: taxBody(t) });
    setOpen(false);
    onChanged();
  });
  if (!editable) return <span className="small">{taxText(p)}</span>;
  return (
    <>
      <button type="button" className="secondary tax-btn" title="Editar impostos" onClick={() => { setT(taxFormOf(p)); setOpen(true); }}>{taxText(p)}</button>
      {open && (
        <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby={`tax-${p.id}`} onClick={() => setOpen(false)}>
          <form className="modal card" onSubmit={save.run} onClick={(e) => e.stopPropagation()}>
            <h2 id={`tax-${p.id}`}>Impostos · {p.name}</h2>
            <TaxFields t={t} onChange={setT} />
            <p className="muted small">Propostas já feitas não mudam: cada proposta guarda as alíquotas do dia em que foi criada.</p>
            {save.error && <div className="error">{save.error}</div>}
            <div className="row"><button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar impostos'}</button><button type="button" className="secondary" onClick={() => setOpen(false)}>Cancelar</button></div>
          </form>
        </div>
      )}
    </>
  );
}

const MAX_BYTES = 2 * 1024 * 1024;
const ACCEPT = 'image/jpeg,image/png,image/webp';

/**
 * Foto grande (celular tira de 4 a 10 MB) é reduzida no navegador para no máximo
 * 1600 px e JPEG, antes de enviar. O servidor confere de novo tamanho e formato.
 */
async function prepareImage(file: File): Promise<Blob> {
  if (!ACCEPT.split(',').includes(file.type)) throw new Error('Use uma imagem JPEG, PNG ou WebP.');
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) throw new Error('Não foi possível ler esta imagem.');
  const MAX = 1600;
  if (file.size <= MAX_BYTES && bmp.width <= MAX && bmp.height <= MAX) return file;
  const scale = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff'; // PNG transparente vira fundo branco no JPEG
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  for (const q of [0.85, 0.7, 0.55]) {
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', q));
    if (blob && blob.size <= MAX_BYTES) return blob;
  }
  throw new Error('A imagem continua grande demais mesmo reduzida (máx. 2 MB).');
}

export async function uploadImage(productId: string, file: File) {
  const blob = await prepareImage(file);
  const res = await fetch(`/api/products/${productId}/image`, {
    method: 'PUT', credentials: 'include', headers: { 'Content-Type': blob.type || 'image/jpeg' }, body: blob,
  });
  if (!res.ok) {
    const d = await res.json().catch(() => null);
    throw new ApiError(res.status, d?.error ?? 'error', res.status === 413 ? 'Imagem maior que 2 MB.' : d?.message ?? `Erro ${res.status}`);
  }
}

const imageSrc = (p: Product) =>
  p.image_updated_at ? `/api/products/${p.id}/image?v=${encodeURIComponent(p.image_updated_at)}` : p.photo_url;

export function Products() {
  const { me } = useSession();
  const { data, reload } = useApi<Product[]>('/products');
  const empty = { sku: '', name: '', price: '', ncm: '', cost: '' };
  const [f, setF] = useState(empty);
  const [tax, setTax] = useState<TaxForm>(EMPTY_TAX);
  const [showTax, setShowTax] = useState(false);
  const [newFile, setNewFile] = useState<File | null>(null);
  const [newPreview, setNewPreview] = useState<string | null>(null);
  const newInput = useRef<HTMLInputElement>(null);
  // Celular: o cadastro fica recolhido atrás de "+ Novo produto" para a lista aparecer primeiro
  const mobile = useIsMobile();
  const [formOpen, setFormOpen] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  // Prévia via data: (a CSP do site já permite; não precisa liberar blob:)
  const pickNew = (file: File | undefined) => {
    setNewFile(file ?? null);
    setNewPreview(null);
    if (!file) return;
    const r = new FileReader();
    r.onload = () => setNewPreview(typeof r.result === 'string' ? r.result : null);
    r.readAsDataURL(file);
  };
  const submit = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    const p = await api<Product>('/products', {
      method: 'POST',
      body: { sku: f.sku, name: f.name, priceCents: toCents(f.price), ncm: f.ncm || null, ...taxBody(tax), ...(f.cost.trim() ? { costCents: toCents(f.cost) } : {}) },
    });
    setF(empty);
    setTax(EMPTY_TAX);
    setFormOpen(false);
    try {
      if (newFile) await uploadImage(p.id, newFile);
    } finally {
      pickNew(undefined);
      if (newInput.current) newInput.current.value = '';
      reload();
    }
  });
  const toggle = async (p: Product) => { await api(`/products/${p.id}`, { method: 'PATCH', body: { active: !p.active } }); reload(); };
  const editable = can(me.user.role, 'manager');
  const [editing, setEditing] = useState<Product | null>(null);
  const [q, setQ] = useState('');
  // Busca por nome ou SKU (sem diferenciar maiúsculas, acentos nem traços do SKU)
  const norm = (v: string) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const nq = norm(q.trim());
  const visible = (data ?? []).filter(
    (p) => !nq || norm(p.name).includes(nq) || norm(p.sku).replace(/[^a-z0-9]/g, '').includes(nq.replace(/[^a-z0-9]/g, '') || nq),
  );

  return (
    <div>
      <div className="row between page-head">
        <h1>Catálogo de produtos</h1>
        {editable && mobile && !formOpen && <button type="button" onClick={() => setFormOpen(true)}>+ Novo produto</button>}
      </div>
      {editable && (!mobile || formOpen) && (
        <form className="card form-grid" onSubmit={submit.run} style={{ marginBottom: '1rem' }}>
          <div className="photo-field">
            <span className="photo-label">Foto</span>
            <button type="button" className="photo-drop" onClick={() => newInput.current?.click()} aria-label={newFile ? 'Trocar foto' : 'Escolher foto do produto'}>
              {newPreview ? <img src={newPreview} alt="" /> : <span>+ Foto</span>}
            </button>
            <input ref={newInput} type="file" accept={ACCEPT} hidden onChange={(e) => pickNew(e.target.files?.[0])} />
          </div>
          <label>SKU<input required autoCapitalize="characters" autoCorrect="off" spellCheck={false} value={f.sku} onChange={set('sku')} /></label>
          <label>Nome<input required value={f.name} onChange={set('name')} /></label>
          <label>Preço (R$)<input required inputMode="decimal" value={f.price} onChange={set('price')} /></label>
          <label>NCM<input pattern="[0-9]{8}" inputMode="numeric" value={f.ncm} onChange={set('ncm')} placeholder="8 dígitos" /></label>
          <label title="Só gerentes, administradores e o proprietário veem o custo">Custo (R$) <small className="muted">· não aparece para vendedores</small><input inputMode="decimal" value={f.cost} onChange={set('cost')} placeholder="opcional" /></label>
          <div className="tax-section">
            <button type="button" className="secondary" aria-expanded={showTax} onClick={() => setShowTax(!showTax)}>{showTax ? '▾' : '▸'} Impostos (atuais e reforma tributária)</button>
            {showTax && <TaxFields t={tax} onChange={setTax} />}
          </div>
          <div className="row" style={{ alignSelf: 'end' }}>
            <button disabled={submit.busy}>{submit.busy ? 'Salvando…' : 'Adicionar'}</button>
            {mobile && <button type="button" className="secondary" onClick={() => setFormOpen(false)}>Cancelar</button>}
          </div>
          {submit.error && <div className="error">{submit.error}</div>}
        </form>
      )}
      <div className="row between prod-search">
        <input type="search" placeholder="Buscar por nome ou SKU" aria-label="Buscar produto por nome ou SKU" value={q} onChange={(e) => setQ(e.target.value)} />
        {data && <span className="muted">{visible.length === data.length ? `${data.length} produtos` : `${visible.length} de ${data.length} produtos`}</span>}
      </div>
      <table className="rtable prod-table">
        <thead><tr><th>Foto</th><th>SKU</th><th>Produto</th><th>NCM</th><th className="num">Preço</th><th>Impostos</th>{editable && <th className="num" title="Visível só para gerentes, administradores e o proprietário">Custo · margem</th>}<th>Status</th></tr></thead>
        <tbody>
          {visible.map((p) => (
            <tr key={p.id}>
              <td className="cell-photo"><ProductPhoto p={p} editable={editable} onChanged={reload} /></td>
              <td className="cell-kicker">{p.sku}</td><td className="cell-main">{p.name}</td><td data-label="NCM">{p.ncm ?? '—'}</td>
              <td className="num" data-label="Preço">{brl(p.price_cents)}</td><td data-label="Impostos"><TaxCell p={p} editable={editable} onChanged={reload} /></td>
              {editable && <td className="num" data-label="Custo · margem"><CostCell p={p} onChanged={reload} /></td>}
              <td data-label="Status">
                {editable ? (
                  <span className="row" style={{ gap: '.35rem', flexWrap: 'nowrap' }}>
                    <button className="secondary" onClick={() => toggle(p)}>{p.active ? 'Ativo' : 'Inativo'}</button>
                    <button type="button" className="secondary" aria-label={`Editar ${p.name}`} onClick={() => setEditing(p)}>✎ Editar</button>
                  </span>
                ) : p.active ? 'Ativo' : 'Inativo'}
              </td>
            </tr>
          ))}
          {data && !visible.length && <tr><td colSpan={editable ? 8 : 7} className="muted">Nenhum produto encontrado para “{q}”.</td></tr>}
        </tbody>
      </table>
      {editing && <ProductEditDialog p={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); reload(); }} />}
    </div>
  );
}

const centsText = (c: number | string | null | undefined) => (c === null || c === undefined ? '' : (Number(c) / 100).toFixed(2).replace('.', ','));

/**
 * Editar produto já cadastrado (gerente+): SKU, nome, descrição, preço, NCM, custo, impostos e
 * situação. A foto continua no clique da foto na lista. Propostas já feitas guardam o preço da
 * época: mudar o preço aqui só vale para as próximas.
 */
function ProductEditDialog({ p, onClose, onSaved }: { p: Product; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({
    sku: p.sku, name: p.name, description: p.description ?? '', price: centsText(p.price_cents), ncm: p.ncm ?? '',
    cost: centsText(p.cost_cents), active: p.active,
  });
  const [tax, setTax] = useState<TaxForm>(taxFormOf(p));
  const [showTax, setShowTax] = useState(false);
  const set = (k: 'sku' | 'name' | 'description' | 'price' | 'ncm' | 'cost') => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    const priceCents = toCents(f.price);
    if (!Number.isFinite(priceCents) || priceCents < 0) throw new Error('Preço inválido');
    const costCents = f.cost.trim() ? toCents(f.cost) : null;
    if (costCents !== null && (!Number.isFinite(costCents) || costCents < 0)) throw new Error('Custo inválido');
    await api(`/products/${p.id}`, {
      method: 'PATCH',
      body: {
        sku: f.sku.trim(), name: f.name.trim(), description: f.description.trim() || null, priceCents, ncm: f.ncm.trim() || null,
        active: f.active, ...taxBody(tax), ...(p.cost_cents !== undefined ? { costCents } : {}),
      },
    });
    onSaved();
  });
  const priceChanged = Number.isFinite(toCents(f.price)) && toCents(f.price) !== Number(p.price_cents);
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="prod-edit-title" onClick={onClose}>
      <form className="card modal stack prod-edit" onClick={(e) => e.stopPropagation()} onSubmit={save.run}>
        <h2 id="prod-edit-title" style={{ margin: 0 }}>Editar produto</h2>
        <div className="prod-edit-grid">
          <label>SKU<input required maxLength={60} autoCapitalize="characters" autoCorrect="off" spellCheck={false} value={f.sku} onChange={set('sku')} /></label>
          <label>Nome<input required maxLength={200} value={f.name} onChange={set('name')} /></label>
          <label>Preço (R$)<input required inputMode="decimal" value={f.price} onChange={set('price')} /></label>
          <label>NCM<input pattern="[0-9]{8}" inputMode="numeric" maxLength={8} placeholder="8 dígitos" value={f.ncm} onChange={set('ncm')} /></label>
          {p.cost_cents !== undefined && (
            <label title="Só gerentes, administradores e o proprietário veem o custo">Custo (R$) <small className="muted">· vazio apaga</small><input inputMode="decimal" value={f.cost} onChange={set('cost')} placeholder="opcional" /></label>
          )}
          <label className="chk prod-edit-active"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> Ativo (aparece nas propostas novas)</label>
          <label className="prod-edit-wide">Descrição<textarea rows={3} maxLength={2000} value={f.description} onChange={set('description')} placeholder="Aparece na proposta (opcional)" /></label>
        </div>
        {priceChanged && <small className="muted">O novo preço vale para as próximas propostas; as já feitas mantêm o preço da época.</small>}
        <div className="tax-section">
          <button type="button" className="secondary" aria-expanded={showTax} onClick={() => setShowTax(!showTax)}>{showTax ? '▾' : '▸'} Impostos ({taxText(p)})</button>
          {showTax && <TaxFields t={tax} onChange={setTax} />}
        </div>
        {save.error && <div className="error" role="alert">{save.error}</div>}
        <div className="row" style={{ gap: '.5rem', justifyContent: 'flex-end' }}>
          <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
          <button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar alterações'}</button>
        </div>
      </form>
    </div>
  );
}

/** Custo e margem (só gerente+). Margem = (preço − custo) / preço. */
function CostCell({ p, onChanged }: { p: Product; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [v, setV] = useState('');
  const save = useSubmit(async () => {
    const costCents = v.trim() ? toCents(v) : null;
    if (costCents !== null && (!Number.isFinite(costCents) || costCents < 0)) throw new Error('Custo inválido');
    await api(`/products/${p.id}`, { method: 'PATCH', body: { costCents } });
    setEditing(false);
    onChanged();
  });
  const price = Number(p.price_cents);
  const cost = p.cost_cents ?? null;
  if (editing) {
    return (
      <form className="cost-edit" onSubmit={(e) => { e.preventDefault(); save.run(); }}>
        <input autoFocus inputMode="decimal" aria-label={`Custo de ${p.name}`} placeholder="R$ (vazio apaga)" value={v} onChange={(e) => setV(e.target.value)} />
        <button disabled={save.busy}>OK</button>
        <button type="button" className="secondary" onClick={() => setEditing(false)}>×</button>
        {save.error && <small className="error">{save.error}</small>}
      </form>
    );
  }
  const margin = cost !== null && price > 0 ? (price - cost) / price : null;
  return (
    <button type="button" className="link-btn cost-btn" onClick={() => { setV(cost === null ? '' : (cost / 100).toFixed(2).replace('.', ',')); setEditing(true); }}>
      {cost === null ? 'cadastrar custo' : <>{brl(cost)}{margin !== null && <small className={`cell-sub ${margin < 0 ? 'error' : 'muted'}`}>margem {(Math.round(margin * 1000) / 10).toLocaleString('pt-BR')}%</small>}</>}
    </button>
  );
}

/** Miniatura clicável: abre o seletor de arquivo e já envia. */
function ProductPhoto({ p, editable, onChanged }: { p: Product; editable: boolean; onChanged: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const src = imageSrc(p);
  const up = useSubmit(async (file: File) => {
    await uploadImage(p.id, file);
    onChanged();
  });
  const remove = useSubmit(async () => {
    await api(`/products/${p.id}/image`, { method: 'DELETE' });
    onChanged();
  });
  const img = src ? <img src={src} alt="" referrerPolicy="no-referrer" /> : <span aria-hidden>{editable ? '+' : '—'}</span>;
  if (!editable) return <div className="thumb">{img}</div>;
  return (
    <div className="thumb-wrap">
      <button type="button" className={`thumb ${up.busy ? 'busy' : ''}`} disabled={up.busy}
        onClick={() => input.current?.click()} title={src ? 'Clique para trocar a foto' : 'Clique para enviar uma foto'}
        aria-label={`${src ? 'Trocar' : 'Enviar'} foto de ${p.name}`}>
        {img}
      </button>
      <input ref={input} type="file" accept={ACCEPT} hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) up.run(f); }} />
      {p.image_updated_at && (
        <button type="button" className="icon-btn" aria-label={`Remover foto de ${p.name}`} title="Remover foto"
          disabled={remove.busy} onClick={() => confirm('Remover a foto deste produto?') && remove.run()}>×</button>
      )}
      {(up.error || remove.error) && <div className="error thumb-err">{up.error ?? remove.error}</div>}
    </div>
  );
}
