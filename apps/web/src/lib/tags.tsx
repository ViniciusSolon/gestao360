import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, useApi, useSubmit } from './api';

export interface Tag { id: string; name: string; color: string; leads?: number }
export interface StageLite { id: string; name: string; kind: string; pipeline_id: string }

/** Cores prontas para escolher (a pessoa pode trocar depois). */
export const TAG_COLORS = ['#2563eb', '#16a34a', '#dc2626', '#d97706', '#9333ea', '#0891b2', '#db2777', '#65a30d', '#475569', '#ca8a04'];

/** Texto preto ou branco, o que tiver mais contraste com a cor da etiqueta. */
function inkFor(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (l + 0.05) / 0.05 > 1.05 / (l + 0.05) ? '#111111' : '#ffffff';
}

export function TagChip({ tag, onRemove, small }: { tag: Pick<Tag, 'name' | 'color'>; onRemove?: () => void; small?: boolean }) {
  return (
    <span className={`tag-chip ${small ? 'sm' : ''}`} style={{ background: tag.color, color: inkFor(tag.color) }}>
      {tag.name}
      {onRemove && <button type="button" aria-label={`Tirar a etiqueta ${tag.name}`} onClick={onRemove} style={{ color: 'inherit' }}>×</button>}
    </span>
  );
}

/** Etapa do funil mostrada como etiqueta (contorno, para diferenciar das etiquetas livres). */
export function StageChip({ name, kind, small }: { name: string; kind?: string; small?: boolean }) {
  return <span className={`stage-chip ${kind ?? ''} ${small ? 'sm' : ''}`} title="Etapa do funil">{name}</span>;
}

export function ColorPick({ value, onChange, label }: { value: string; onChange: (c: string) => void; label: string }) {
  return (
    <div className="tag-colors" role="radiogroup" aria-label={label}>
      {TAG_COLORS.map((c) => (
        <button key={c} type="button" role="radio" aria-checked={value === c} aria-label={c} className={value === c ? 'on' : ''}
          style={{ background: c }} onClick={() => onChange(c)} />
      ))}
    </div>
  );
}

/** Fecha o popover ao clicar fora ou apertar Esc. */
function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) close(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, close]);
  return ref;
}

/**
 * Etiquetas de um lead: mostra, tira (×) e põe (lista com busca; dá para criar uma nova
 * ali mesmo). A etapa do funil aparece junto, sempre atualizada pelo CRM.
 */
export function LeadTagsEditor({ leadId, tags, stage, onSaved }: {
  leadId: string; tags: Tag[]; stage?: { name: string; kind?: string } | null; onSaved: () => void;
}) {
  const all = useApi<Tag[]>('/tags');
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [color, setColor] = useState(TAG_COLORS[0]);
  const close = useMemo(() => () => { setOpen(false); setQ(''); }, []);
  const ref = useDismiss(open, close);
  const save = useSubmit(async (ids: string[]) => {
    await api(`/leads/${leadId}/tags`, { method: 'PUT', body: { tagIds: ids } });
    onSaved();
  });
  const create = useSubmit(async (e?: FormEvent) => {
    e?.preventDefault();
    const t = await api<Tag>('/tags', { method: 'POST', body: { name: q.trim(), color } });
    all.reload();
    setQ('');
    await api(`/leads/${leadId}/tags`, { method: 'PUT', body: { tagIds: [...tags.map((x) => x.id), t.id] } });
    onSaved();
  });
  const ids = tags.map((t) => t.id);
  const shown = (all.data ?? []).filter((t) => t.name.toLowerCase().includes(q.trim().toLowerCase()));
  const exact = (all.data ?? []).some((t) => t.name.toLowerCase() === q.trim().toLowerCase());

  return (
    <div className="tag-editor">
      <div className="tag-list">
        {stage && <StageChip name={stage.name} kind={stage.kind} />}
        {tags.map((t) => <TagChip key={t.id} tag={t} onRemove={() => save.run(ids.filter((x) => x !== t.id))} />)}
        <div className="tag-pop-wrap" ref={ref}>
          <button type="button" className="secondary sm" aria-expanded={open} onClick={() => setOpen(!open)}>＋ Etiqueta</button>
          {open && (
            <div className="tag-pop" role="dialog" aria-label="Etiquetas do lead">
              <input type="search" autoFocus placeholder="Buscar ou criar etiqueta" aria-label="Buscar ou criar etiqueta" value={q}
                maxLength={40} onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && q.trim() && !exact) { e.preventDefault(); create.run(); } }} />
              <ul className="tag-options">
                {shown.map((t) => (
                  <li key={t.id}>
                    <label>
                      <input type="checkbox" checked={ids.includes(t.id)} disabled={save.busy}
                        onChange={(e) => save.run(e.target.checked ? [...ids, t.id] : ids.filter((x) => x !== t.id))} />
                      <TagChip tag={t} small />
                    </label>
                  </li>
                ))}
                {all.data && !shown.length && !q && <li className="muted">Nenhuma etiqueta ainda. Digite um nome para criar.</li>}
              </ul>
              {q.trim() && !exact && (
                <form className="tag-create" onSubmit={create.run}>
                  <ColorPick value={color} onChange={setColor} label="Cor da nova etiqueta" />
                  <button className="sm" disabled={create.busy}>Criar “{q.trim()}”</button>
                </form>
              )}
              {(save.error || create.error) && <p className="error" role="alert">{save.error || create.error}</p>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Filtro por etapas do funil e etiquetas (qualquer uma marcada). */
export function TagFilter({ stages, tags, selStages, selTags, onChange, onManage }: {
  stages: StageLite[]; tags: Tag[]; selStages: string[]; selTags: string[];
  onChange: (stages: string[], tags: string[]) => void; onManage?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const close = useMemo(() => () => setOpen(false), []);
  const ref = useDismiss(open, close);
  const n = selStages.length + selTags.length;
  const match = (s: string) => s.toLowerCase().includes(q.trim().toLowerCase());
  const toggle = (list: string[], id: string, on: boolean) => (on ? [...list, id] : list.filter((x) => x !== id));
  return (
    <div className="tag-pop-wrap" ref={ref}>
      <button type="button" className={`icon-btn ${n ? 'on' : ''}`} aria-expanded={open} title="Filtrar por etiqueta ou etapa"
        aria-label={`Filtrar por etiqueta ou etapa${n ? ` (${n} marcadas)` : ''}`} onClick={() => setOpen(!open)}>🏷{n ? <small> {n}</small> : null}</button>
      {open && (
        <div className="tag-pop right" role="dialog" aria-label="Filtrar por etiqueta ou etapa">
          <input type="search" autoFocus placeholder="Pesquisar" aria-label="Pesquisar etiqueta ou etapa" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="tag-options-scroll">
            <p className="tag-group">Etapas do funil</p>
            <ul className="tag-options">
              {stages.filter((s) => match(s.name)).map((s) => (
                <li key={s.id}><label><input type="checkbox" checked={selStages.includes(s.id)} onChange={(e) => onChange(toggle(selStages, s.id, e.target.checked), selTags)} /> <StageChip name={s.name} kind={s.kind} small /></label></li>
              ))}
            </ul>
            <p className="tag-group">Etiquetas</p>
            <ul className="tag-options">
              {tags.filter((t) => match(t.name)).map((t) => (
                <li key={t.id}><label><input type="checkbox" checked={selTags.includes(t.id)} onChange={(e) => onChange(selStages, toggle(selTags, t.id, e.target.checked))} /> <TagChip tag={t} small /></label></li>
              ))}
              {!tags.length && <li className="muted">Nenhuma etiqueta criada.</li>}
            </ul>
          </div>
          <div className="row between" style={{ gap: '.4rem' }}>
            <button type="button" className="secondary sm" disabled={!n} onClick={() => onChange([], [])}>Limpar</button>
            {onManage && <button type="button" className="secondary sm" onClick={() => { setOpen(false); onManage(); }}>Gerenciar etiquetas</button>}
          </div>
        </div>
      )}
    </div>
  );
}

/** Gerente: criar, renomear, trocar a cor e excluir etiquetas. */
export function TagManager({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const list = useApi<Tag[]>('/tags');
  const [nw, setNw] = useState({ name: '', color: TAG_COLORS[0] });
  const [edit, setEdit] = useState<Record<string, { name: string; color: string }>>({});
  const after = () => { list.reload(); onChanged(); };
  const add = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api('/tags', { method: 'POST', body: nw });
    setNw({ name: '', color: nw.color });
    after();
  });
  const saveOne = useSubmit(async (id: string) => {
    await api(`/tags/${id}`, { method: 'PATCH', body: edit[id] });
    setEdit(({ [id]: _, ...rest }) => rest);
    after();
  });
  const del = useSubmit(async (t: Tag) => {
    if (!confirm(`Excluir a etiqueta “${t.name}”? Ela sai de ${t.leads ?? 0} lead(s).`)) return;
    await api(`/tags/${t.id}`, { method: 'DELETE' });
    after();
  });
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal card stack" role="dialog" aria-modal="true" aria-label="Gerenciar etiquetas">
        <div className="row between"><h2 style={{ margin: 0 }}>Etiquetas</h2><button type="button" className="icon-btn" aria-label="Fechar" onClick={onClose}>✕</button></div>
        <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>As etapas do funil já aparecem como etiqueta e mudam sozinhas quando o lead muda de etapa. Aqui ficam as etiquetas livres (VIP, urgente, indicação…).</p>
        <form className="stack tag-new" onSubmit={add.run}>
          <div className="row" style={{ gap: '.4rem' }}>
            <input required maxLength={40} placeholder="Nova etiqueta" aria-label="Nome da nova etiqueta" value={nw.name} onChange={(e) => setNw({ ...nw, name: e.target.value })} />
            <button disabled={add.busy || !nw.name.trim()}>Criar</button>
          </div>
          <ColorPick value={nw.color} onChange={(c) => setNw({ ...nw, color: c })} label="Cor da nova etiqueta" />
          {add.error && <p className="error" role="alert">{add.error}</p>}
        </form>
        <ul className="tag-manage">
          {list.data?.map((t) => {
            const e = edit[t.id];
            return (
              <li key={t.id}>
                {e ? (
                  <form className="stack" style={{ gap: '.4rem' }} onSubmit={(ev) => { ev.preventDefault(); saveOne.run(t.id); }}>
                    <input required maxLength={40} aria-label="Nome da etiqueta" value={e.name} onChange={(ev) => setEdit({ ...edit, [t.id]: { ...e, name: ev.target.value } })} />
                    <ColorPick value={e.color} onChange={(c) => setEdit({ ...edit, [t.id]: { ...e, color: c } })} label={`Cor de ${t.name}`} />
                    <div className="row" style={{ gap: '.4rem' }}>
                      <button className="sm" disabled={saveOne.busy}>Salvar</button>
                      <button type="button" className="secondary sm" onClick={() => setEdit(({ [t.id]: _, ...rest }) => rest)}>Cancelar</button>
                    </div>
                  </form>
                ) : (
                  <div className="row between" style={{ gap: '.4rem' }}>
                    <span><TagChip tag={t} /> <small className="muted">{t.leads ?? 0} lead(s)</small></span>
                    <span className="row nowrap" style={{ gap: '.3rem' }}>
                      <button type="button" className="secondary sm" onClick={() => setEdit({ ...edit, [t.id]: { name: t.name, color: t.color } })}>Editar</button>
                      <button type="button" className="secondary sm" disabled={del.busy} onClick={() => del.run(t)}>Excluir</button>
                    </span>
                  </div>
                )}
              </li>
            );
          })}
          {list.data && !list.data.length && <li className="muted">Nenhuma etiqueta ainda.</li>}
        </ul>
        {(saveOne.error || del.error) && <p className="error" role="alert">{saveOne.error || del.error}</p>}
      </div>
    </div>
  );
}
