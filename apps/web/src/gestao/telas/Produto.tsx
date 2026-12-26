import { useEffect, useMemo, useRef, useState } from 'react';
import { api, brl, toCents, useApi, useSubmit } from '../../lib/api';
import { uploadImage } from '../../pages/Products';
import { EstoquePainel } from './estoque';
import type { Levels } from './indicadores';
import { TYPE_LABEL, productImage, type ProductType } from './Produtos';

/**
 * Cadastro do produto (Lever Gestão › Produtos): Principal (dados básicos, tributação, preços,
 * comissão), Detalhes (peso, medidas, cores, tamanho) e Estoque (saldos, movimentar, histórico).
 * O mesmo cadastro do CRM. Custo e margem só aparecem para gerente para cima.
 */
interface Product {
  id: string; code: number; sku: string; name: string; description: string | null; active: boolean; price_cents: number;
  min_price_cents: number | null; previous_price_cents: number | null; cost_cents?: number | null; commission_bp: number;
  ncm: string | null; cest: string | null; cclass_trib: string | null; cst_ibs_cbs: string | null; unit: string; origin: number;
  barcode: string | null; original_code: string | null; category_id: string | null; production_type: 'own' | 'third';
  manufacturer_cnpj: string | null; product_type: ProductType; inventoriable: boolean; extra_info: string | null;
  tax_rate_bp: number; ipi_bp: number; icms_bp: number; pis_cofins_bp: number; cbs_bp: number; ibs_bp: number; is_bp: number;
  gross_weight_kg: number | null; net_weight_kg: number | null; height_cm: number | null; width_cm: number | null; length_cm: number | null;
  color_primary: string | null; color_secondary: string | null; size: string | null;
  photo_url: string | null; image_updated_at: string | null;
}
interface Detail {
  canEdit: boolean; product: Product;
  locations: { id: string; code: string; name: string; is_default: boolean; active: boolean; position: number }[];
  balances?: { by: Record<string, number>; total: number };
  levels: Levels;
  stock: { view: boolean; move: boolean; min: boolean };
}
type Tab = 'principal' | 'detalhes' | 'estoque';

const ORIGINS: [number, string][] = [
  [0, '0 – Nacional'], [1, '1 – Estrangeira, importação direta'], [2, '2 – Estrangeira, adquirida no mercado interno'],
  [3, '3 – Nacional, conteúdo de importação acima de 40% e até 70%'], [4, '4 – Nacional, processos produtivos básicos'],
  [5, '5 – Nacional, conteúdo de importação de até 40%'], [6, '6 – Estrangeira, importação direta, sem similar nacional (CAMEX)'],
  [7, '7 – Estrangeira, mercado interno, sem similar nacional (CAMEX)'], [8, '8 – Nacional, conteúdo de importação acima de 70%'],
];
const UNITS = ['UN', 'CX', 'PC', 'KG', 'G', 'L', 'ML', 'M', 'M2', 'M3', 'PAR', 'DZ', 'FD', 'RL', 'KIT', 'JG', 'SC', 'TB'];

// Rascunho: tudo texto (como está nos campos)
type Draft = Record<
  'sku' | 'name' | 'description' | 'price' | 'minPrice' | 'cost' | 'commission' | 'ncm' | 'cest' | 'cclassTrib' | 'cstIbsCbs' | 'unit' | 'origin'
  | 'barcode' | 'originalCode' | 'categoryId' | 'productionType' | 'manufacturerCnpj' | 'productType' | 'extraInfo'
  | 'taxRate' | 'ipi' | 'icms' | 'pisCofins' | 'cbs' | 'ibs' | 'is' | 'grossWeight' | 'netWeight' | 'height' | 'width' | 'length'
  | 'colorPrimary' | 'colorSecondary' | 'size', string> & { active: boolean; inventoriable: boolean };

const money = (c: number | null | undefined) => (c === null || c === undefined ? '' : (c / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const pct = (bp: number) => (bp ? (bp / 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 }) : '');
const dec = (v: number | null) => (v === null ? '' : v.toLocaleString('pt-BR', { maximumFractionDigits: 3 }));
const parseDec = (v: string) => { const t = v.trim(); if (!t) return null; const n = Number(t.replace(/\./g, '').replace(',', '.')); return Number.isFinite(n) ? n : NaN; };
const toBp = (v: string) => { const n = parseDec(v); return n === null ? 0 : Math.round(n * 100); };
const ncmFmt = (v: string) => v.replace(/\D/g, '').slice(0, 8).replace(/^(\d{4})(\d{1,2})?(\d{1,2})?$/, (_, a, b, c) => [a, b, c].filter(Boolean).join('.'));

function draftOf(p: Product | null): Draft {
  return {
    sku: p?.sku ?? '', name: p?.name ?? '', description: p?.description ?? '', active: p?.active ?? true,
    price: money(p?.price_cents ?? null), minPrice: money(p?.min_price_cents), cost: money(p?.cost_cents), commission: pct(p?.commission_bp ?? 0),
    ncm: p?.ncm ? ncmFmt(p.ncm) : '', cest: p?.cest ?? '', cclassTrib: p?.cclass_trib ?? '', cstIbsCbs: p?.cst_ibs_cbs ?? '', unit: p?.unit ?? 'UN',
    origin: String(p?.origin ?? 0), barcode: p?.barcode ?? '', originalCode: p?.original_code ?? '', categoryId: p?.category_id ?? '',
    productionType: p?.production_type ?? 'third', manufacturerCnpj: p?.manufacturer_cnpj ?? '', productType: p?.product_type ?? 'normal',
    inventoriable: p?.inventoriable ?? true, extraInfo: p?.extra_info ?? '',
    taxRate: pct(p?.tax_rate_bp ?? 0), ipi: pct(p?.ipi_bp ?? 0), icms: pct(p?.icms_bp ?? 0), pisCofins: pct(p?.pis_cofins_bp ?? 0),
    cbs: pct(p?.cbs_bp ?? 0), ibs: pct(p?.ibs_bp ?? 0), is: pct(p?.is_bp ?? 0),
    grossWeight: dec(p?.gross_weight_kg ?? null), netWeight: dec(p?.net_weight_kg ?? null), height: dec(p?.height_cm ?? null),
    width: dec(p?.width_cm ?? null), length: dec(p?.length_cm ?? null),
    colorPrimary: p?.color_primary ?? '', colorSecondary: p?.color_secondary ?? '', size: p?.size ?? '',
  };
}

/** Corpo da API a partir do rascunho (na edição, só o que mudou). */
function bodyOf(d: Draft, base: Draft | null, withCost: boolean): { body: Record<string, unknown>; problem: string | null } {
  const out: Record<string, unknown> = {};
  const nums: [keyof Draft, string][] = [['grossWeight', 'grossWeightKg'], ['netWeight', 'netWeightKg'], ['height', 'heightCm'], ['width', 'widthCm'], ['length', 'lengthCm']];
  for (const [k] of nums) if (Number.isNaN(parseDec(d[k] as string))) return { body: {}, problem: 'Peso e medidas: use números (ex.: 1,250)' };
  if (!d.sku.trim()) return { body: {}, problem: 'Informe o código do produto' };
  if (!d.name.trim()) return { body: {}, problem: 'Informe a descrição do produto' };
  if (!d.price.trim()) return { body: {}, problem: 'Informe o preço de venda' };
  for (const [k, l] of [['price', 'Preço de venda'], ['minPrice', 'Preço mínimo'], ['cost', 'Preço de custo']] as const) {
    if (d[k].trim() && !(toCents(d[k]) >= 0)) return { body: {}, problem: `${l}: valor inválido (ex.: 32,00)` };
  }
  for (const [k, l] of [['commission', 'Comissão'], ['icms', 'ICMS'], ['pisCofins', 'PIS/COFINS'], ['ipi', 'IPI'], ['taxRate', 'Outros impostos'], ['cbs', 'CBS'], ['ibs', 'IBS']] as const) {
    const v = parseDec(d[k]);
    if (v !== null && !(v >= 0 && v <= 100)) return { body: {}, problem: `${l}: percentual entre 0 e 100` };
  }
  const all: Record<string, unknown> = {
    sku: d.sku.trim(), name: d.name.trim(), description: d.description, active: d.active, priceCents: toCents(d.price),
    minPriceCents: d.minPrice.trim() ? toCents(d.minPrice) : null, commissionBp: toBp(d.commission),
    ncm: d.ncm || null, cest: d.cest || null, cclassTrib: d.cclassTrib || null, cstIbsCbs: d.cstIbsCbs || null, unit: d.unit, origin: Number(d.origin),
    barcode: d.barcode || null, originalCode: d.originalCode, categoryId: d.categoryId || null, productionType: d.productionType,
    manufacturerCnpj: d.manufacturerCnpj || null, productType: d.productType, inventoriable: d.inventoriable, extraInfo: d.extraInfo,
    taxRateBp: toBp(d.taxRate), ipiBp: toBp(d.ipi), icmsBp: toBp(d.icms), pisCofinsBp: toBp(d.pisCofins), cbsBp: toBp(d.cbs), ibsBp: toBp(d.ibs), isBp: toBp(d.is),
    colorPrimary: d.colorPrimary || null, colorSecondary: d.colorSecondary || null, size: d.size,
    ...Object.fromEntries(nums.map(([k, api]) => [api, parseDec(d[k] as string)])),
    ...(withCost ? { costCents: d.cost.trim() ? toCents(d.cost) : null } : {}),
  };
  if (!base) return { body: all, problem: null };
  const before = bodyOf(base, null, withCost).body;
  for (const [k, v] of Object.entries(all)) if (JSON.stringify(v) !== JSON.stringify(before[k])) out[k] = v;
  return { body: out, problem: null };
}

export function ProdutoTela({ id, onClose, onCreated }: { id: string | null; onClose: () => void; onCreated: (id: string) => void }) {
  const det = useApi<Detail>(id ? `/gestao/products/${id}` : null);
  const cats = useApi<{ canManage: boolean; items: { id: string; name: string; active: boolean }[] }>('/gestao/product-categories');
  const d = det.data;
  const [tab, setTab] = useState<Tab>('principal');
  const [draft, setDraft] = useState<Draft>(() => draftOf(null));
  const base = useMemo(() => (d ? draftOf(d.product) : null), [d]);
  useEffect(() => { if (base) setDraft(base); }, [base]);
  const canEdit = id ? !!d?.canEdit : true;
  const withCost = !id || (d ? 'cost_cents' in d.product : false);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((x) => ({ ...x, [k]: v }));
  const { body, problem } = bodyOf(draft, id ? base : null, withCost);
  const dirty = !id || Object.keys(body).length > 0;
  const [saved, setSaved] = useState(false);

  const save = useSubmit(async () => {
    if (problem) { setTab('principal'); throw new Error(problem); }
    if (!id) {
      const r = await api<Detail>('/gestao/products', { method: 'POST', body });
      onCreated(r.product.id);
      return;
    }
    await api(`/gestao/products/${id}`, { method: 'PATCH', body });
    await det.reload();
    setSaved(true);
    setTimeout(() => setSaved(false), 2500);
  });

  const price = toCents(draft.price || '0');
  const cost = draft.cost.trim() ? toCents(draft.cost) : null;
  const margin = cost !== null && price > 0 ? ((price - cost) / price) * 100 : null;
  const markup = cost ? price / cost : null;

  if (id && det.error) return <section className="stack"><button type="button" className="secondary" onClick={onClose}>← Voltar</button><div className="error" role="alert">{det.error.message}</div></section>;
  if (id && !d) return <p className="muted">Carregando…</p>;
  const p = d?.product;
  const ro = !canEdit;

  return (
    <div className="ped prodf">
      <div className="ped-bar">
        <button type="button" className="secondary" onClick={() => { if (!id || !dirty || confirm('Sair sem salvar as alterações?')) onClose(); }}>← Voltar</button>
        <h1 id="pf-title">{p ? <>{p.name} <small className="muted">#{p.code}</small></> : 'Novo produto'}</h1>
        <span className="ped-bar-spacer" />
        {canEdit && tab !== 'estoque' && <button type="submit" form="pf-form" disabled={save.busy || !dirty}>{save.busy ? 'Salvando…' : saved && !dirty ? '✓ Salvo' : id ? 'Salvar cadastro' : 'Cadastrar'}</button>}
      </div>
      {save.error && <div className="error" role="alert">{save.error}</div>}
      {ro && <p className="muted" style={{ margin: 0 }}>Seu cargo pode ver o cadastro e o estoque; gerente para cima altera.</p>}

      <div className="ped-tabs" role="tablist" aria-label="Seções do produto">
        {([['principal', 'Principal'], ['detalhes', 'Detalhes'], ['estoque', 'Estoque']] as const).filter(([k]) => k !== 'estoque' || id).map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>

      <form id="pf-form" className="stack" hidden={tab === 'estoque'} onSubmit={(e) => { e.preventDefault(); save.run(); }} aria-labelledby="pf-title">
      {tab === 'principal' && <>
        <section className="card ped-sec prodf-sec">
          <div className="prodf-side"><h2>Dados básicos</h2><small className="muted">Informações principais do cadastro</small></div>
          <div className="prodf-body">
            <div className="prodf-top">
              {p ? <Foto p={p} canEdit={canEdit} onChanged={det.reload} /> : <div className="prodf-ph muted">Foto depois de cadastrar</div>}
              <label className="switch"><input type="checkbox" disabled={ro} checked={draft.active} onChange={(e) => set('active', e.target.checked)} /> {draft.active ? 'Ativo' : 'Inativo'}</label>
            </div>
            <div className="ped-fields">
              <F id="pf-sku" label="Código do produto" req><input id="pf-sku" maxLength={60} disabled={ro} value={draft.sku} onChange={(e) => set('sku', e.target.value)} placeholder="Ex.: 1862" /></F>
              <F id="pf-cat" label="Categoria"><Categoria value={draft.categoryId} onChange={(v) => set('categoryId', v)} cats={cats.data} onAdded={cats.reload} disabled={ro} /></F>
              <F id="pf-name" label="Descrição" req wide><input id="pf-name" maxLength={200} disabled={ro} value={draft.name} onChange={(e) => set('name', e.target.value)} placeholder="Descrição do produto" /></F>
              <F id="pf-ncm" label="Classificação fiscal (NCM)"><input id="pf-ncm" inputMode="numeric" disabled={ro} value={draft.ncm} onChange={(e) => set('ncm', ncmFmt(e.target.value))} placeholder="0000.00.00" /></F>
              <F id="pf-cest" label="CEST"><input id="pf-cest" inputMode="numeric" maxLength={9} disabled={ro} value={draft.cest} onChange={(e) => set('cest', e.target.value.replace(/\D/g, '').slice(0, 7))} placeholder="Só com substituição tributária" /></F>
              <F id="pf-unit" label="Unidade">
                <input id="pf-unit" list="pf-units" maxLength={6} disabled={ro} value={draft.unit} onChange={(e) => set('unit', e.target.value.toUpperCase())} />
                <datalist id="pf-units">{UNITS.map((u) => <option key={u} value={u} />)}</datalist>
              </F>
              <F id="pf-origin" label="Origem">
                <select id="pf-origin" disabled={ro} value={draft.origin} onChange={(e) => set('origin', e.target.value)}>{ORIGINS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
              </F>
              <F id="pf-bar" label="Código de barras (GTIN/EAN)"><input id="pf-bar" inputMode="numeric" maxLength={14} disabled={ro} value={draft.barcode} onChange={(e) => set('barcode', e.target.value.replace(/\D/g, ''))} /></F>
              <F id="pf-orig" label="Código original"><input id="pf-orig" maxLength={60} disabled={ro} value={draft.originalCode} onChange={(e) => set('originalCode', e.target.value)} placeholder="Código do fabricante" /></F>
              <F id="pf-ptype" label="Tipo de produto">
                <select id="pf-ptype" disabled={ro} value={draft.productType} onChange={(e) => { set('productType', e.target.value); if (e.target.value === 'service') set('inventoriable', false); }}>
                  {Object.entries(TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </F>
              <F id="pf-prod" label="Tipo de produção">
                <select id="pf-prod" disabled={ro} value={draft.productionType} onChange={(e) => set('productionType', e.target.value)}>
                  <option value="third">Terceiros</option><option value="own">Própria</option>
                </select>
              </F>
              <F id="pf-mcnpj" label="CNPJ do fabricante"><input id="pf-mcnpj" inputMode="numeric" disabled={ro} value={draft.manufacturerCnpj} onChange={(e) => set('manufacturerCnpj', e.target.value.replace(/\D/g, '').slice(0, 14))} /></F>
              <div className="fin-field">
                <span className="fin-label">Estoque</span>
                <label className="prodf-check"><input type="checkbox" disabled={ro || draft.productType === 'service'} checked={draft.inventoriable} onChange={(e) => set('inventoriable', e.target.checked)} /> Controla estoque (inventariável)</label>
              </div>
              <F id="pf-extra" label="Informações adicionais" wide><textarea id="pf-extra" rows={3} maxLength={2000} disabled={ro} value={draft.extraInfo} onChange={(e) => set('extraInfo', e.target.value)} /></F>
            </div>
          </div>
        </section>

        <section className="card ped-sec prodf-sec">
          <div className="prodf-side"><h2>Tributação</h2><small className="muted">Alíquotas usadas na proposta e na nota</small></div>
          <div className="prodf-body ped-fields prodf-tax">
            <F id="pf-icms" label="ICMS (%) — no preço"><input id="pf-icms" inputMode="decimal" disabled={ro} value={draft.icms} onChange={(e) => set('icms', e.target.value)} placeholder="0" /></F>
            <F id="pf-pis" label="PIS/COFINS (%) — no preço"><input id="pf-pis" inputMode="decimal" disabled={ro} value={draft.pisCofins} onChange={(e) => set('pisCofins', e.target.value)} placeholder="0" /></F>
            <F id="pf-ipi" label="IPI (%) — por fora"><input id="pf-ipi" inputMode="decimal" disabled={ro} value={draft.ipi} onChange={(e) => set('ipi', e.target.value)} placeholder="0" /></F>
            <F id="pf-other" label="Outros impostos (%) — por fora"><input id="pf-other" inputMode="decimal" disabled={ro} value={draft.taxRate} onChange={(e) => set('taxRate', e.target.value)} placeholder="0" /></F>
            <F id="pf-cbs" label="CBS (%)"><input id="pf-cbs" inputMode="decimal" disabled={ro} value={draft.cbs} onChange={(e) => set('cbs', e.target.value)} placeholder="0" /></F>
            <F id="pf-ibs" label="IBS (%)"><input id="pf-ibs" inputMode="decimal" disabled={ro} value={draft.ibs} onChange={(e) => set('ibs', e.target.value)} placeholder="0" /></F>
            <F id="pf-cct" label="Classificação tributária (cClassTrib)"><input id="pf-cct" inputMode="numeric" maxLength={6} disabled={ro} value={draft.cclassTrib} onChange={(e) => set('cclassTrib', e.target.value.replace(/\D/g, ''))} /></F>
            <F id="pf-cst" label="CST do IBS/CBS"><input id="pf-cst" inputMode="numeric" maxLength={3} disabled={ro} value={draft.cstIbsCbs} onChange={(e) => set('cstIbsCbs', e.target.value.replace(/\D/g, ''))} /></F>
          </div>
        </section>

        <section className="card ped-sec prodf-sec">
          <div className="prodf-side"><h2>Preços</h2>{p?.previous_price_cents != null && <small className="muted">Preço anterior: {brl(p.previous_price_cents)}</small>}</div>
          <div className="prodf-body ped-fields">
            {withCost && <F id="pf-cost" label="Preço de custo (R$)"><input id="pf-cost" inputMode="decimal" disabled={ro} value={draft.cost} onChange={(e) => set('cost', e.target.value)} placeholder="0,00" /></F>}
            <F id="pf-price" label="Preço de venda (R$)" req><input id="pf-price" inputMode="decimal" disabled={ro} value={draft.price} onChange={(e) => set('price', e.target.value)} placeholder="0,00" /></F>
            <F id="pf-min" label="Preço mínimo (R$)"><input id="pf-min" inputMode="decimal" disabled={ro} value={draft.minPrice} onChange={(e) => set('minPrice', e.target.value)} placeholder="0,00" /></F>
            {withCost && (
              <div className="fin-field">
                <span className="fin-label">Margem e markup</span>
                <div className="prodf-calc">
                  <span>Margem: <b>{margin === null ? '—' : `${margin.toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`}</b></span>
                  <span>Markup: <b>{markup === null ? '—' : `${markup.toLocaleString('pt-BR', { maximumFractionDigits: 4 })}×`}</b></span>
                </div>
                <small className="muted">Margem: quanto do preço de venda é lucro sobre o custo. Markup: preço ÷ custo.</small>
              </div>
            )}
            {withCost && !ro && <MarkupInline cost={cost} onApply={(cents) => set('price', money(cents))} />}
          </div>
        </section>

        <section className="card ped-sec prodf-sec">
          <div className="prodf-side"><h2>Comissão sobre venda</h2></div>
          <div className="prodf-body ped-fields">
            <F id="pf-com" label="Percentual de comissão (%)"><input id="pf-com" inputMode="decimal" disabled={ro} value={draft.commission} onChange={(e) => set('commission', e.target.value)} placeholder="0" /></F>
          </div>
        </section>
      </>}

      {tab === 'detalhes' && (
        <section className="card ped-sec prodf-sec">
          <div className="prodf-side"><h2>Características</h2><small className="muted">Peso, medidas, cor e tamanho</small></div>
          <div className="prodf-body ped-fields">
            <F id="pf-gw" label="Peso bruto (kg)"><input id="pf-gw" inputMode="decimal" disabled={ro} value={draft.grossWeight} onChange={(e) => set('grossWeight', e.target.value)} /></F>
            <F id="pf-nw" label="Peso líquido (kg)"><input id="pf-nw" inputMode="decimal" disabled={ro} value={draft.netWeight} onChange={(e) => set('netWeight', e.target.value)} /></F>
            <F id="pf-h" label="Altura (cm)"><input id="pf-h" inputMode="decimal" disabled={ro} value={draft.height} onChange={(e) => set('height', e.target.value)} /></F>
            <F id="pf-w" label="Largura (cm)"><input id="pf-w" inputMode="decimal" disabled={ro} value={draft.width} onChange={(e) => set('width', e.target.value)} /></F>
            <F id="pf-l" label="Comprimento (cm)"><input id="pf-l" inputMode="decimal" disabled={ro} value={draft.length} onChange={(e) => set('length', e.target.value)} /></F>
            <F id="pf-size" label="Tamanho"><input id="pf-size" maxLength={40} disabled={ro} value={draft.size} onChange={(e) => set('size', e.target.value)} placeholder="Ex.: 52 L, G, 40x30" /></F>
            <Cor id="pf-c1" label="Cor primária" value={draft.colorPrimary} onChange={(v) => set('colorPrimary', v)} disabled={ro} />
            <Cor id="pf-c2" label="Cor secundária" value={draft.colorSecondary} onChange={(v) => set('colorSecondary', v)} disabled={ro} />
          </div>
        </section>
      )}

      </form>

      {tab === 'estoque' && d && (
        <EstoquePainel productId={d.product.id} unit={d.product.unit} locations={d.locations} balances={d.balances} levels={d.levels} canMove={d.stock.move}
          inventoriable={d.product.inventoriable && d.product.product_type !== 'service'} onChanged={det.reload} />
      )}
    </div>
  );
}

function F({ id, label, req, wide, children }: { id: string; label: string; req?: boolean; wide?: boolean; children: React.ReactNode }) {
  return (
    <div className={`fin-field ${wide ? 'fin-wide' : ''}`}>
      <label htmlFor={id}>{label}{req && <> <abbr title="obrigatório">*</abbr></>}</label>
      {children}
    </div>
  );
}

function Cor({ id, label, value, onChange, disabled }: { id: string; label: string; value: string; onChange: (v: string) => void; disabled: boolean }) {
  return (
    <div className="fin-field">
      <label htmlFor={id}>{label}</label>
      <div className="row prodf-color">
        <input id={id} type="color" disabled={disabled} value={value || '#ffffff'} onChange={(e) => onChange(e.target.value)} />
        <span className="muted">{value || 'sem cor'}</span>
        {value && !disabled && <button type="button" className="sm secondary" onClick={() => onChange('')}>Tirar</button>}
      </div>
    </div>
  );
}

function MarkupInline({ cost, onApply }: { cost: number | null; onApply: (cents: number) => void }) {
  const [m, setM] = useState('');
  const n = Number(m.replace(',', '.'));
  return (
    <div className="fin-field">
      <label htmlFor="pf-mk">Aplicar markup (×) ao custo</label>
      <div className="row prodf-mk">
        <input id="pf-mk" inputMode="decimal" value={m} onChange={(e) => setM(e.target.value)} placeholder="Ex.: 1,4286" />
        <button type="button" className="secondary" disabled={!cost || !(n > 0)} onClick={() => cost && onApply(Math.round(cost * n))}>Aplicar</button>
      </div>
      {!cost && <small className="muted">Informe o custo para usar o markup.</small>}
    </div>
  );
}

function Categoria({ value, onChange, cats, onAdded, disabled }: {
  value: string; onChange: (v: string) => void; cats: { canManage: boolean; items: { id: string; name: string; active: boolean }[] } | null; onAdded: () => void; disabled: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const add = useSubmit(async () => {
    const r = await api<{ id: string }>('/gestao/product-categories', { method: 'POST', body: { name: name.trim() } });
    setName(''); setAdding(false); onAdded(); onChange(r.id);
  });
  if (adding) {
    return (
      <div className="row prodf-mk">
        <input autoFocus maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Nova categoria" aria-label="Nova categoria"
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (name.trim()) add.run(); } if (e.key === 'Escape') setAdding(false); }} />
        <button type="button" disabled={!name.trim() || add.busy} onClick={() => add.run()}>Salvar</button>
        <button type="button" className="secondary" onClick={() => setAdding(false)}>×</button>
        {add.error && <small className="error">{add.error}</small>}
      </div>
    );
  }
  return (
    <select id="pf-cat" disabled={disabled} value={value} onChange={(e) => (e.target.value === '__new' ? setAdding(true) : onChange(e.target.value))}>
      <option value="">Sem categoria</option>
      {(cats?.items ?? []).filter((c) => c.active || c.id === value).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      {cats?.canManage && <option value="__new">＋ Cadastrar categoria…</option>}
    </select>
  );
}

function Foto({ p, canEdit, onChanged }: { p: Product; canEdit: boolean; onChanged: () => void }) {
  const src = productImage(p);
  const ref = useRef<HTMLInputElement>(null);
  const up = useSubmit(async (file: File) => { await uploadImage(p.id, file); onChanged(); });
  const del = useSubmit(async () => { await api(`/products/${p.id}/image`, { method: 'DELETE' }); onChanged(); });
  return (
    <div className="prodf-foto">
      {src ? <img src={src} alt={`Foto de ${p.name}`} /> : <span className="prodf-ph">{p.name.split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase()}</span>}
      {canEdit && (
        <div className="row" style={{ gap: '.35rem', flexWrap: 'wrap' }}>
          <button type="button" className="sm secondary" disabled={up.busy} onClick={() => ref.current?.click()}>{up.busy ? 'Enviando…' : src ? 'Trocar foto' : 'Enviar foto'}</button>
          {p.image_updated_at && <button type="button" className="sm secondary" disabled={del.busy} onClick={() => del.run()}>Remover</button>}
          <input ref={ref} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) up.run(f); e.target.value = ''; }} />
        </div>
      )}
      {(up.error || del.error) && <small className="error">{up.error || del.error}</small>}
    </div>
  );
}
