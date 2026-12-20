import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, can, maskCnpj, useApi } from '../lib/api';
import { useSession } from '../lib/session';

type Template = 'moderno' | 'classico';
type Font = 'helvetica' | 'times' | 'courier';
type Company = Partial<Record<'legalName' | 'cnpj' | 'ie' | 'address' | 'phone' | 'email' | 'site' | 'slogan' | 'headline' | 'footer', string>>;
type Options = Record<'showImages' | 'showSku' | 'showNcm' | 'showTaxes' | 'showSeller' | 'showDiscount', boolean>;
interface Branding {
  template: Template; primaryColor: string; accentColor: string; font: Font;
  hasLogo: boolean; company: Company; options: Options; updatedAt: string | null;
}
type Form = Omit<Branding, 'hasLogo' | 'updatedAt'>;

const TEMPLATES: { k: Template; title: string; desc: string }[] = [
  { k: 'moderno', title: 'Moderno', desc: 'Faixa com logo e frase, seções numeradas e total em destaque.' },
  { k: 'classico', title: 'Clássico', desc: 'Estilo pedido de ERP: dados da empresa no topo, faixas e tabela por item.' },
];

const PRESETS: { name: string; primary: string; accent: string }[] = [
  { name: 'Marinho e verde', primary: '#0f2a4a', accent: '#22c55e' },
  { name: 'Verde', primary: '#2f8f3a', accent: '#a3e635' },
  { name: 'Azul', primary: '#1d4ed8', accent: '#38bdf8' },
  { name: 'Grafite e laranja', primary: '#1f2937', accent: '#f97316' },
  { name: 'Vinho e dourado', primary: '#7f1d1d', accent: '#eab308' },
  { name: 'Roxo', primary: '#4c1d95', accent: '#c084fc' },
];

const FONTS: [Font, string][] = [['helvetica', 'Helvetica'], ['times', 'Times'], ['courier', 'Courier']];

const OPTIONS: [keyof Options, string][] = [
  ['showImages', 'Fotos dos produtos'],
  ['showSku', 'Código do produto'],
  ['showNcm', 'NCM'],
  ['showTaxes', 'Impostos'],
  ['showDiscount', 'Desconto por item'],
  ['showSeller', 'Vendedor'],
];

const COMPANY_FIELDS: { k: keyof Company; label: string; max: number; placeholder?: string; wide?: boolean }[] = [
  { k: 'legalName', label: 'Razão social / nome', max: 160 },
  { k: 'cnpj', label: 'CNPJ', max: 20, placeholder: '00.000.000/0000-00' },
  { k: 'ie', label: 'Inscrição estadual', max: 30 },
  { k: 'phone', label: 'Telefone', max: 40 },
  { k: 'email', label: 'E-mail', max: 200 },
  { k: 'site', label: 'Site', max: 200, placeholder: 'www.suaempresa.com.br' },
  { k: 'address', label: 'Endereço', max: 240, wide: true },
];

const LOGO_MAX = 1024 * 1024;

/** Logo grande é reduzido no navegador (máx. 800 px), mantendo PNG para não perder a transparência. */
async function prepareLogo(file: File): Promise<Blob> {
  if (!['image/png', 'image/jpeg'].includes(file.type)) throw new Error('Use o logo em PNG ou JPEG.');
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) throw new Error('Não foi possível ler esta imagem.');
  if (file.size <= LOGO_MAX && Math.max(bmp.width, bmp.height) <= 1600) return file;
  for (const max of [800, 500]) {
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png', 0.9));
    if (blob && blob.size <= LOGO_MAX) return blob;
  }
  throw new Error('O logo continua grande demais mesmo reduzido (máx. 1 MB).');
}

const toForm = (b: Branding): Form => ({
  template: b.template, primaryColor: b.primaryColor, accentColor: b.accentColor, font: b.font,
  company: { ...b.company, cnpj: b.company.cnpj ? maskCnpj(b.company.cnpj) : '' }, options: b.options,
});

export function ProposalTemplate() {
  const { me } = useSession();
  const isAdmin = can(me.user.role, 'admin');
  const saved = useApi<Branding>('/proposal-branding');
  const [form, setForm] = useState<Form | null>(null);
  const [dirty, setDirty] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [logoV, setLogoV] = useState(0);
  const [hasLogo, setHasLogo] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const previewSeq = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (saved.data && !form) { setForm(toForm(saved.data)); setHasLogo(saved.data.hasLogo); }
  }, [saved.data, form]);

  // Pré-visualização: gera o PDF de exemplo 600 ms depois da última mudança
  useEffect(() => {
    if (!form || !isAdmin) return;
    const seq = ++previewSeq.current;
    const t = setTimeout(async () => {
      try {
        const res = await fetch('/api/proposal-branding/preview', {
          method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form),
        });
        if (!res.ok) {
          const d = await res.json().catch(() => null);
          throw new Error(d?.issues?.[0]?.message ?? d?.message ?? `Erro ${res.status}`);
        }
        const url = URL.createObjectURL(await res.blob());
        if (seq !== previewSeq.current) { URL.revokeObjectURL(url); return; }
        setPreview((old) => { if (old) URL.revokeObjectURL(old); return url; });
        setPreviewErr(null);
      } catch (e) {
        if (seq === previewSeq.current) setPreviewErr(e instanceof Error ? e.message : 'Não foi possível gerar a prévia');
      }
    }, 600);
    return () => clearTimeout(t);
  }, [form, isAdmin, logoV]);

  useEffect(() => () => { setPreview((old) => { if (old) URL.revokeObjectURL(old); return null; }); }, []);

  if (saved.error) return <div className="error">{saved.error.message}</div>;
  if (!form) return <div className="muted">Carregando…</div>;

  const set = (patch: Partial<Form>) => { setForm({ ...form, ...patch }); setDirty(true); setMsg(null); };
  const setCompany = (k: keyof Company, v: string) => set({ company: { ...form.company, [k]: k === 'cnpj' ? maskCnpj(v) : v } });
  const setOption = (k: keyof Options, v: boolean) => set({ options: { ...form.options, [k]: v } });

  async function save() {
    if (!form) return;
    setBusy(true); setMsg(null);
    try {
      const r = await api<Branding>('/proposal-branding', { method: 'PUT', body: form });
      setForm(toForm(r)); setDirty(false);
      setMsg({ kind: 'ok', text: 'Modelo salvo. As próximas propostas (PDF, e-mail e link) já saem assim.' });
    } catch (e) {
      const text = e instanceof ApiError && e.issues?.length ? e.issues.map((i) => i.message).join('; ') : (e as Error).message;
      setMsg({ kind: 'error', text });
    } finally { setBusy(false); }
  }

  async function uploadLogo(file: File) {
    setBusy(true); setMsg(null);
    try {
      const blob = await prepareLogo(file);
      const res = await fetch('/api/proposal-branding/logo', { method: 'PUT', credentials: 'include', headers: { 'Content-Type': blob.type }, body: blob });
      if (!res.ok) {
        const d = await res.json().catch(() => null);
        throw new Error(res.status === 413 ? 'Logo maior que 1 MB.' : d?.message ?? `Erro ${res.status}`);
      }
      setHasLogo(true); setLogoV((v) => v + 1);
      setMsg({ kind: 'ok', text: 'Logo enviado.' });
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function removeLogo() {
    setBusy(true);
    try {
      await api('/proposal-branding/logo', { method: 'DELETE' });
      setHasLogo(false); setLogoV((v) => v + 1);
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); } finally { setBusy(false); }
  }

  const ro = !isAdmin || busy;

  return (
    <div>
      <div className="row between">
        <div>
          <Link to="/app/propostas" className="muted">← Propostas</Link>
          <h1>Modelo da proposta</h1>
          <p className="muted">A cara do PDF que o cliente recebe: modelo, cores, logo e os dados da sua empresa.</p>
        </div>
        {isAdmin && <button onClick={save} disabled={busy || !dirty}>{busy ? 'Salvando…' : dirty ? 'Salvar modelo' : 'Salvo'}</button>}
      </div>
      {!isAdmin && <div className="muted" role="status">Só o administrador muda o modelo. Você está vendo como ele está configurado.</div>}
      {msg && <div className={msg.kind === 'ok' ? 'pt-ok' : 'error'} role="status">{msg.text}</div>}

      <div className="pt-grid">
        <div className="pt-form">
          <section className="card">
            <h2>Modelo</h2>
            <div className="pt-templates" role="radiogroup" aria-label="Modelo">
              {TEMPLATES.map((t) => (
                <button key={t.k} type="button" role="radio" aria-checked={form.template === t.k} disabled={ro}
                  className={`pt-template${form.template === t.k ? ' on' : ''}`} onClick={() => set({ template: t.k })}>
                  <TemplateThumb k={t.k} primary={form.primaryColor} accent={form.accentColor} />
                  <strong>{t.title}</strong>
                  <span className="muted">{t.desc}</span>
                </button>
              ))}
            </div>
          </section>

          <section className="card">
            <h2>Cores e fonte</h2>
            <div className="pt-presets">
              {PRESETS.map((p) => (
                <button key={p.name} type="button" className="pt-preset" disabled={ro} title={p.name} aria-label={`Cores: ${p.name}`}
                  onClick={() => set({ primaryColor: p.primary, accentColor: p.accent })}>
                  <span style={{ background: p.primary }} /><span style={{ background: p.accent }} />
                </button>
              ))}
            </div>
            <div className="pt-row">
              <label>Cor principal
                <span className="pt-color"><input type="color" value={form.primaryColor} disabled={ro} onChange={(e) => set({ primaryColor: e.target.value })} /><code>{form.primaryColor}</code></span>
              </label>
              <label>Cor de destaque
                <span className="pt-color"><input type="color" value={form.accentColor} disabled={ro} onChange={(e) => set({ accentColor: e.target.value })} /><code>{form.accentColor}</code></span>
              </label>
              <label>Fonte
                <select value={form.font} disabled={ro} onChange={(e) => set({ font: e.target.value as Font })}>
                  {FONTS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </label>
            </div>
          </section>

          <section className="card">
            <h2>Logo</h2>
            <div className="pt-logo">
              <div className="pt-logo-box" style={{ background: form.template === 'moderno' ? form.primaryColor : '#fff' }}>
                {hasLogo ? <img src={`/api/proposal-branding/logo?v=${logoV}`} alt="Logo atual" /> : <span className="muted">Sem logo</span>}
              </div>
              {isAdmin && (
                <div className="pt-logo-actions">
                  <input ref={fileRef} type="file" accept="image/png,image/jpeg" hidden onChange={(e) => e.target.files?.[0] && uploadLogo(e.target.files[0])} />
                  <button type="button" disabled={busy} onClick={() => fileRef.current?.click()}>{hasLogo ? 'Trocar logo' : 'Enviar logo'}</button>
                  {hasLogo && <button type="button" className="secondary" disabled={busy} onClick={removeLogo}>Remover</button>}
                  <span className="muted small">PNG (de preferência com fundo transparente) ou JPEG, até 1 MB.</span>
                </div>
              )}
            </div>
          </section>

          <section className="card">
            <h2>Dados da empresa</h2>
            <div className="pt-fields">
              {COMPANY_FIELDS.map((f) => (
                <label key={f.k} className={f.wide ? 'wide' : undefined}>{f.label}
                  <input value={form.company[f.k] ?? ''} maxLength={f.max} placeholder={f.placeholder} disabled={ro} onChange={(e) => setCompany(f.k, e.target.value)} />
                </label>
              ))}
            </div>
          </section>

          <section className="card">
            <h2>Textos</h2>
            <div className="pt-fields">
              <label className="wide">Título da proposta
                <input value={form.company.headline ?? ''} maxLength={120} placeholder="Ex.: Soluções para coleta de resíduos" disabled={ro} onChange={(e) => setCompany('headline', e.target.value)} />
              </label>
              <label className="wide">Frase / slogan
                <input value={form.company.slogan ?? ''} maxLength={120} placeholder="Ex.: Plástico com Propósito, Mundo com Futuro." disabled={ro} onChange={(e) => setCompany('slogan', e.target.value)} />
              </label>
              <label className="wide">Observação no rodapé
                <textarea rows={3} value={form.company.footer ?? ''} maxLength={600} placeholder="Ex.: Frete CIF para pedidos acima de R$ 5.000,00." disabled={ro} onChange={(e) => setCompany('footer', e.target.value)} />
              </label>
            </div>
          </section>

          <section className="card">
            <h2>O que aparece no PDF</h2>
            <div className="pt-options">
              {OPTIONS.map(([k, label]) => (
                <label key={k} className="switch"><input type="checkbox" checked={form.options[k]} disabled={ro} onChange={(e) => setOption(k, e.target.checked)} /> {label}</label>
              ))}
            </div>
            <p className="muted small">Fotos: entram as fotos enviadas no cadastro do produto (JPEG ou PNG). Valores sempre saem como estão na proposta.</p>
          </section>
        </div>

        {isAdmin && (
          <aside className="pt-preview card" aria-label="Pré-visualização">
            <div className="row between"><h2>Pré-visualização</h2><span className="row small"><span className="muted">proposta de exemplo</span>{preview && <a href={preview} target="_blank" rel="noopener">Abrir PDF</a>}</span></div>
            {previewErr && <div className="error" role="status">{previewErr}</div>}
            {preview ? <iframe title="Pré-visualização do PDF" src={`${preview}#toolbar=0&view=FitH`} /> : <div className="muted">Gerando…</div>}
          </aside>
        )}
      </div>
    </div>
  );
}

/** Miniatura do layout com as cores escolhidas. */
function TemplateThumb({ k, primary, accent }: { k: Template; primary: string; accent: string }) {
  if (k === 'moderno') {
    return (
      <svg viewBox="0 0 120 150" className="pt-thumb" aria-hidden>
        <rect width="120" height="150" fill="#fff" />
        <rect width="120" height="22" fill={primary} />
        <rect y="22" width="120" height="2" fill={accent} />
        <rect x="8" y="30" width="70" height="6" rx="1" fill={primary} />
        <rect x="8" y="42" width="6" height="3" fill={accent} /><rect x="16" y="42" width="30" height="3" fill={primary} />
        <rect x="8" y="48" width="104" height="14" rx="2" fill="#e2e8f0" />
        <rect x="8" y="68" width="6" height="3" fill={accent} /><rect x="16" y="68" width="24" height="3" fill={primary} />
        <rect x="8" y="74" width="104" height="6" fill={primary} />
        {[0, 1, 2].map((i) => <rect key={i} x="8" y={83 + i * 9} width="104" height="6" fill={i % 2 ? '#f1f5f9' : '#fff'} stroke="#e2e8f0" strokeWidth=".5" />)}
        <rect x="8" y="116" width="58" height="22" rx="2" fill="#e2e8f0" />
        <rect x="70" y="116" width="42" height="22" rx="2" fill={primary} />
        <rect x="74" y="121" width="20" height="3" fill={accent} />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 120 150" className="pt-thumb" aria-hidden>
      <rect width="120" height="150" fill="#fff" />
      <rect x="6" y="6" width="108" height="22" fill="none" stroke="#94a3b8" strokeWidth=".8" />
      <rect x="10" y="11" width="24" height="12" fill="#e2e8f0" />
      <rect x="40" y="11" width="50" height="3" fill="#334155" /><rect x="40" y="17" width="60" height="2" fill="#94a3b8" /><rect x="40" y="21" width="44" height="2" fill="#94a3b8" />
      <rect x="6" y="31" width="108" height="6" fill={primary} />
      <rect x="6" y="39" width="108" height="16" fill="none" stroke="#94a3b8" strokeWidth=".8" />
      <rect x="6" y="58" width="108" height="6" fill={primary} />
      {[0, 1].map((i) => (
        <g key={i}>
          <rect x="6" y={67 + i * 24} width="108" height="5" fill={accent} opacity=".35" />
          <rect x="6" y={67 + i * 24} width="108" height="21" fill="none" stroke="#94a3b8" strokeWidth=".8" />
          <rect x="9" y={74 + i * 24} width="14" height="11" fill="#e2e8f0" />
        </g>
      ))}
      <rect x="6" y="116" width="108" height="6" fill={primary} />
      <rect x="6" y="124" width="108" height="12" fill="none" stroke="#94a3b8" strokeWidth=".8" />
    </svg>
  );
}
