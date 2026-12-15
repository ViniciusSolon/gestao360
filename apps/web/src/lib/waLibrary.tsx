import { useEffect, useState, type FormEvent } from 'react';
import { api, useApi, useSubmit } from './api';

export interface QuickReply { id: string; shortcut: string; body: string }
export interface WaTemplate { id: string; name: string; language: string; label: string; body: string; params: number }

/** Troca {nome} pelo primeiro nome do contato e {vendedor} por quem atende. */
export function fillQuick(body: string, ctx: { contact: string | null; me: string }) {
  const first = (ctx.contact ?? '').trim().split(/\s+/)[0] ?? '';
  return body.replace(/\{nome\}/gi, first).replace(/\{vendedor\}/gi, ctx.me.trim().split(/\s+/)[0] ?? '').replace(/ {2,}/g, ' ').replace(/ ([,!?.])/g, '$1');
}

/** Texto do modelo com as variáveis preenchidas (as vazias ficam como {{n}}). */
export function previewTemplate(body: string, values: string[]) {
  return body.replace(/\{\{(\d{1,2})\}\}/g, (m, n) => values[Number(n) - 1]?.trim() || m);
}

/** Lista que aparece sobre o campo de mensagem ao digitar "/". */
export function QuickPicker({ items, query, onPick, active }: { items: QuickReply[]; query: string; onPick: (q: QuickReply) => void; active: number }) {
  const list = filterQuick(items, query);
  if (!list.length) return <div className="wa-quick" role="listbox" aria-label="Respostas rápidas"><p className="muted">Nenhuma resposta rápida com “/{query}”.</p></div>;
  return (
    <div className="wa-quick" role="listbox" aria-label="Respostas rápidas">
      {list.map((q, i) => (
        <button key={q.id} type="button" role="option" aria-selected={i === active} className={i === active ? 'on' : ''}
          onMouseDown={(e) => { e.preventDefault(); onPick(q); }}>
          <strong>/{q.shortcut}</strong> <span className="muted">{q.body}</span>
        </button>
      ))}
    </div>
  );
}
export const filterQuick = (items: QuickReply[], query: string) => {
  const q = query.toLowerCase();
  return items.filter((x) => x.shortcut.startsWith(q) || (q.length >= 2 && x.body.toLowerCase().includes(q))).slice(0, 8);
};

/** Gerente: cadastra respostas rápidas e os modelos aprovados na Meta. */
export function LibraryManager({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [tab, setTab] = useState<'quick' | 'tpl'>('quick');
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal card stack" role="dialog" aria-modal="true" aria-label="Respostas rápidas e modelos">
        <div className="row between"><h2 style={{ margin: 0 }}>Respostas e modelos</h2><button type="button" className="icon-btn" aria-label="Fechar" onClick={onClose}>✕</button></div>
        <div className="seg" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'quick'} className={tab === 'quick' ? 'on' : ''} onClick={() => setTab('quick')}>Respostas rápidas</button>
          <button type="button" role="tab" aria-selected={tab === 'tpl'} className={tab === 'tpl' ? 'on' : ''} onClick={() => setTab('tpl')}>Modelos da Meta</button>
        </div>
        {tab === 'quick' ? <QuickAdmin onChanged={onChanged} /> : <TemplateAdmin onChanged={onChanged} />}
      </div>
    </div>
  );
}

function QuickAdmin({ onChanged }: { onChanged: () => void }) {
  const list = useApi<QuickReply[]>('/whatsapp/quick-replies');
  const [f, setF] = useState({ id: '', shortcut: '', body: '' });
  const after = () => { list.reload(); onChanged(); };
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    const body = { shortcut: f.shortcut, body: f.body };
    if (f.id) await api(`/whatsapp/quick-replies/${f.id}`, { method: 'PATCH', body });
    else await api('/whatsapp/quick-replies', { method: 'POST', body });
    setF({ id: '', shortcut: '', body: '' });
    after();
  });
  const del = useSubmit(async (q: QuickReply) => {
    if (!confirm(`Excluir a resposta “/${q.shortcut}”?`)) return;
    await api(`/whatsapp/quick-replies/${q.id}`, { method: 'DELETE' });
    after();
  });
  return (
    <>
      <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>No atendimento, digite <strong>/</strong> e o atalho para usar. <code>{'{nome}'}</code> vira o primeiro nome do contato e <code>{'{vendedor}'}</code> o de quem atende. O texto entra no campo para revisar antes de enviar.</p>
      <form className="stack" onSubmit={save.run} aria-label={f.id ? 'Editar resposta rápida' : 'Nova resposta rápida'}>
        <label>Atalho<span className="row nowrap" style={{ gap: '.25rem' }}><span aria-hidden>/</span>
          <input required maxLength={31} value={f.shortcut} onChange={(e) => setF({ ...f, shortcut: e.target.value.toLowerCase() })} placeholder="bomdia" /></span></label>
        <label>Texto<textarea required rows={3} maxLength={1000} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} placeholder="Bom dia, {nome}! Aqui é {vendedor}, como posso ajudar?" /></label>
        {save.error && <p className="error" role="alert">{save.error}</p>}
        <div className="row end" style={{ gap: '.4rem' }}>
          {f.id && <button type="button" className="secondary" onClick={() => setF({ id: '', shortcut: '', body: '' })}>Cancelar</button>}
          <button disabled={save.busy || !f.shortcut.trim() || !f.body.trim()}>{f.id ? 'Salvar' : 'Adicionar'}</button>
        </div>
      </form>
      <ul className="lib-list">
        {list.data?.map((q) => (
          <li key={q.id}>
            <div><strong>/{q.shortcut}</strong><p className="muted">{q.body}</p></div>
            <span className="row nowrap" style={{ gap: '.25rem' }}>
              <button type="button" className="icon-btn" aria-label={`Editar /${q.shortcut}`} onClick={() => setF(q)}>✎</button>
              <button type="button" className="icon-btn" aria-label={`Excluir /${q.shortcut}`} onClick={() => del.run(q)}>🗑</button>
            </span>
          </li>
        ))}
        {list.data && !list.data.length && <li className="muted">Nenhuma resposta rápida ainda.</li>}
      </ul>
      {del.error && <p className="error" role="alert">{del.error}</p>}
    </>
  );
}

function TemplateAdmin({ onChanged }: { onChanged: () => void }) {
  const list = useApi<WaTemplate[]>('/whatsapp/templates');
  const empty = { id: '', name: '', language: 'pt_BR', label: '', body: '' };
  const [f, setF] = useState(empty);
  const after = () => { list.reload(); onChanged(); };
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    if (f.id) await api(`/whatsapp/templates/${f.id}`, { method: 'PATCH', body: { label: f.label, body: f.body } });
    else await api('/whatsapp/templates', { method: 'POST', body: { name: f.name, language: f.language, label: f.label, body: f.body } });
    setF(empty);
    after();
  });
  const del = useSubmit(async (t: WaTemplate) => {
    if (!confirm(`Tirar o modelo “${t.label}” da lista? (Na Meta ele continua existindo.)`)) return;
    await api(`/whatsapp/templates/${t.id}`, { method: 'DELETE' });
    after();
  });
  return (
    <>
      <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>Cadastre aqui os modelos <strong>já aprovados</strong> no Gerenciador do WhatsApp da Meta, com o mesmo nome e idioma. Copie o texto com as variáveis <code>{'{{1}}'}</code>, <code>{'{{2}}'}</code>… para o vendedor preencher. Eles são usados quando passam 24 h sem resposta do cliente.</p>
      <form className="stack" onSubmit={save.run} aria-label={f.id ? 'Editar modelo' : 'Novo modelo'}>
        <div className="form-grid">
          <label>Nome na Meta<input required disabled={!!f.id} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="retomar_contato" pattern="[a-z0-9_]+" /></label>
          <label>Idioma<input required disabled={!!f.id} value={f.language} onChange={(e) => setF({ ...f, language: e.target.value })} placeholder="pt_BR" /></label>
        </div>
        <label>Nome para a equipe<input required maxLength={80} value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} placeholder="Retomar contato" /></label>
        <label>Texto do modelo<textarea required rows={3} maxLength={1024} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} placeholder="Olá {{1}}, tudo bem? Podemos continuar a conversa sobre {{2}}?" /></label>
        {save.error && <p className="error" role="alert">{save.error}</p>}
        <div className="row end" style={{ gap: '.4rem' }}>
          {f.id && <button type="button" className="secondary" onClick={() => setF(empty)}>Cancelar</button>}
          <button disabled={save.busy}>{f.id ? 'Salvar' : 'Adicionar'}</button>
        </div>
      </form>
      <ul className="lib-list">
        {list.data?.map((t) => (
          <li key={t.id}>
            <div><strong>{t.label}</strong> <small className="muted">{t.name} · {t.language}</small><p className="muted">{t.body}</p></div>
            <span className="row nowrap" style={{ gap: '.25rem' }}>
              <button type="button" className="icon-btn" aria-label={`Editar ${t.label}`} onClick={() => setF({ id: t.id, name: t.name, language: t.language, label: t.label, body: t.body })}>✎</button>
              <button type="button" className="icon-btn" aria-label={`Excluir ${t.label}`} onClick={() => del.run(t)}>🗑</button>
            </span>
          </li>
        ))}
        {list.data && !list.data.length && <li className="muted">Nenhum modelo cadastrado ainda.</li>}
      </ul>
      {del.error && <p className="error" role="alert">{del.error}</p>}
    </>
  );
}
