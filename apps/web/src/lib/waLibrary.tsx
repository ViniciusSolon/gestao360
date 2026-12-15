import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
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

interface DayHours { weekday: number; open: boolean; opens: string; closes: string }
interface InboxSettingsData { awayEnabled: boolean; awayMessage: string; hours: DayHours[]; openNow: boolean }
interface Usage {
  month: string; received: number; sent_text: number; sent_templates: number; auto_replies: number; failed: number; new_conversations: number;
  by_user: { id: string; name: string; sent_text: number; sent_templates: number; conversations: number }[];
}
const WEEK = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const thisMonth = () => new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 7);

/** Gerente: fora do horário, menu automático e consumo do WhatsApp no mês. */
export function InboxSettings({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<'away' | 'menu' | 'usage'>('away');
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal card stack" role="dialog" aria-modal="true" aria-label="Automação e consumo">
        <div className="row between"><h2 style={{ margin: 0 }}>Automação e consumo</h2><button type="button" className="icon-btn" aria-label="Fechar" onClick={onClose}>✕</button></div>
        <div className="seg" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'away'} className={tab === 'away' ? 'on' : ''} onClick={() => setTab('away')}>Fora do horário</button>
          <button type="button" role="tab" aria-selected={tab === 'menu'} className={tab === 'menu' ? 'on' : ''} onClick={() => setTab('menu')}>Menu automático</button>
          <button type="button" role="tab" aria-selected={tab === 'usage'} className={tab === 'usage' ? 'on' : ''} onClick={() => setTab('usage')}>Consumo</button>
        </div>
        {tab === 'away' ? <AwaySettings /> : tab === 'menu' ? <MenuSettings /> : <UsageReport />}
      </div>
    </div>
  );
}

function AwaySettings() {
  const st = useApi<InboxSettingsData>('/whatsapp/settings');
  const [f, setF] = useState<{ awayEnabled: boolean; awayMessage: string } | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => { if (st.data && !f) setF({ awayEnabled: st.data.awayEnabled, awayMessage: st.data.awayMessage }); }, [st.data, f]);
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api('/whatsapp/settings', { method: 'PUT', body: f });
    setSaved(true);
    st.reload();
  });
  if (!st.data || !f) return <p className="muted">{st.error?.message ?? 'Carregando…'}</p>;
  const open = st.data.hours.filter((h) => h.open);
  return (
    <form className="stack" onSubmit={save.run}>
      <label className="row nowrap" style={{ gap: '.5rem' }}>
        <input type="checkbox" checked={f.awayEnabled} onChange={(e) => { setF({ ...f, awayEnabled: e.target.checked }); setSaved(false); }} />
        Responder automaticamente fora do horário
      </label>
      <label>Mensagem<textarea rows={4} maxLength={1000} required value={f.awayMessage} onChange={(e) => { setF({ ...f, awayMessage: e.target.value }); setSaved(false); }} /></label>
      <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>
        Vai uma vez por cliente a cada 12 h, só quando ele escreve fora do horário. Não conta como resposta do vendedor: a conversa continua esperando atendimento.
      </p>
      <div className="wa-hours" aria-label="Horário de trabalho">
        <strong>Horário de trabalho</strong> <span className={`badge ${st.data.openNow ? 'active' : ''}`}>{st.data.openNow ? 'Aberto agora' : 'Fechado agora'}</span>
        <p className="muted" style={{ margin: '.25rem 0 0', fontSize: '.85rem' }}>
          {open.length ? open.map((h) => `${WEEK[h.weekday]} ${h.opens}–${h.closes}`).join(' · ') : 'Nenhum dia aberto'}
          {' · '}<Link to="/app/organizacao/metas">alterar em Organização › Metas</Link>
        </p>
      </div>
      {save.error && <p className="error" role="alert">{save.error}</p>}
      <div className="row end" style={{ gap: '.5rem' }}>
        {saved && <span className="muted" role="status">Salvo</span>}
        <button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar'}</button>
      </div>
    </form>
  );
}

function UsageReport() {
  const [month, setMonth] = useState(thisMonth());
  const u = useApi<Usage>(`/whatsapp/usage?month=${month}`);
  const d = u.data;
  const cards: [string, number | undefined, string?][] = [
    ['Recebidas', d?.received],
    ['Enviadas (texto)', d?.sent_text, 'Dentro das 24 h após o cliente escrever: a Meta não cobra.'],
    ['Modelos enviados', d?.sent_templates, 'A Meta cobra por modelo entregue, conforme a categoria do modelo.'],
    ['Automáticas', d?.auto_replies],
    ['Falhas no envio', d?.failed],
    ['Conversas novas', d?.new_conversations],
  ];
  return (
    <div className="stack">
      <label className="row nowrap" style={{ gap: '.5rem' }}>Mês<input type="month" value={month} max={thisMonth()} onChange={(e) => e.target.value && setMonth(e.target.value)} /></label>
      {u.error && <p className="error">{u.error.message}</p>}
      <div className="wa-usage">
        {cards.map(([label, n, hint]) => (
          <div key={label} className="wa-usage-card" title={hint}>
            <span className="muted">{label}</span>
            <strong>{n ?? '…'}</strong>
            {hint && <small className="muted">{hint}</small>}
          </div>
        ))}
      </div>
      {!!d?.by_user.length && (
        <div style={{ overflowX: 'auto' }}><table className="table wa-usage-table" aria-label="Por vendedor">
          <thead><tr><th>Vendedor</th><th>Textos</th><th>Modelos</th><th>Conversas</th></tr></thead>
          <tbody>{d.by_user.map((r) => <tr key={r.id}><td>{r.name}</td><td>{r.sent_text}</td><td>{r.sent_templates}</td><td>{r.conversations}</td></tr>)}</tbody>
        </table></div>
      )}
      <p className="muted" style={{ margin: 0, fontSize: '.8rem' }}>O valor cobrado aparece na fatura da Meta (Gerenciador do WhatsApp). Aqui é a contagem pelo Lever 360.</p>
    </div>
  );
}

interface MenuOpt { label: string; target: 'novos' | 'rotation' | 'user'; userId: string | null; tagId: string | null; reply: string | null }
interface MenuData { enabled: boolean; greeting: string; options: MenuOpt[] }

/** Menu automático: saudação com opções numeradas para o contato novo escolher o destino. */
function MenuSettings() {
  const menu = useApi<MenuData>('/whatsapp/menu');
  const users = useApi<{ id: string; name: string; role: string; status: string }[]>('/users');
  const tags = useApi<{ id: string; name: string }[]>('/tags');
  const [f, setF] = useState<MenuData | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => { if (menu.data && !f) setF(menu.data); }, [menu.data, f]);
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api('/whatsapp/menu', { method: 'PUT', body: f });
    setSaved(true);
  });
  if (!f) return <p className="muted">{menu.error?.message ?? 'Carregando…'}</p>;
  const up = (patch: Partial<MenuData>) => { setF({ ...f, ...patch }); setSaved(false); };
  const setOpt = (i: number, patch: Partial<MenuOpt>) => up({ options: f.options.map((o, j) => (j === i ? { ...o, ...patch } : o)) });
  const move = (i: number, d: number) => { const o = [...f.options]; [o[i], o[i + d]] = [o[i + d], o[i]]; up({ options: o }); };
  const active = (users.data ?? []).filter((u) => u.status === 'active');
  const preview = `${f.greeting}\n\n${f.options.map((o, i) => `${i + 1} - ${o.label || '…'}`).join('\n')}`;
  return (
    <form className="stack" onSubmit={save.run}>
      <label className="row nowrap" style={{ gap: '.5rem' }}>
        <input type="checkbox" checked={f.enabled} onChange={(e) => up({ enabled: e.target.checked })} />
        Mandar o menu para contatos novos
      </label>
      <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>
        Vale para quem escreve pela primeira vez (ou cujo lead ainda não tem vendedor). O cliente responde com o número e a conversa vai para o destino da opção. Se responder outra coisa, o menu é lembrado uma vez; depois a conversa fica em Novos.
      </p>
      <label>Saudação<textarea rows={2} maxLength={600} required value={f.greeting} onChange={(e) => up({ greeting: e.target.value })} /></label>
      <ol className="menu-opts">
        {f.options.map((o, i) => (
          <li key={i} className="menu-opt">
            <div className="row between nowrap">
              <strong>Opção {i + 1}</strong>
              <span className="row nowrap" style={{ gap: '.2rem' }}>
                <button type="button" className="icon-btn" aria-label={`Subir opção ${i + 1}`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                <button type="button" className="icon-btn" aria-label={`Descer opção ${i + 1}`} disabled={i === f.options.length - 1} onClick={() => move(i, 1)}>↓</button>
                <button type="button" className="icon-btn" aria-label={`Remover opção ${i + 1}`} onClick={() => up({ options: f.options.filter((_, j) => j !== i) })}>🗑</button>
              </span>
            </div>
            <label>Texto da opção<input required maxLength={60} value={o.label} onChange={(e) => setOpt(i, { label: e.target.value })} placeholder="Vendas" /></label>
            <div className="form-grid">
              <label>Enviar para
                <select value={o.target} onChange={(e) => setOpt(i, { target: e.target.value as MenuOpt['target'], userId: e.target.value === 'user' ? o.userId : null })}>
                  <option value="novos">Novos (qualquer vendedor pega)</option>
                  <option value="rotation">Rodízio entre vendedores</option>
                  <option value="user">Um vendedor</option>
                </select>
              </label>
              {o.target === 'user' && (
                <label>Vendedor
                  <select required value={o.userId ?? ''} onChange={(e) => setOpt(i, { userId: e.target.value || null })}>
                    <option value="">Escolha…</option>
                    {active.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </label>
              )}
              <label>Etiqueta (opcional)
                <select value={o.tagId ?? ''} onChange={(e) => setOpt(i, { tagId: e.target.value || null })}>
                  <option value="">Nenhuma</option>
                  {tags.data?.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </label>
            </div>
            <label>Resposta ao escolher (opcional)<input maxLength={1000} value={o.reply ?? ''} onChange={(e) => setOpt(i, { reply: e.target.value || null })} placeholder="Certo! Um vendedor já vai te atender." /></label>
          </li>
        ))}
      </ol>
      {f.options.length < 9 && (
        <button type="button" className="secondary" onClick={() => up({ options: [...f.options, { label: '', target: 'novos', userId: null, tagId: null, reply: null }] })}>＋ Adicionar opção</button>
      )}
      <div>
        <div className="muted" style={{ fontSize: '.8rem', marginBottom: '.2rem' }}>Como o cliente vê</div>
        <p className="wa-tpl-preview" aria-label="Prévia do menu">{preview}</p>
      </div>
      {save.error && <p className="error" role="alert">{save.error}</p>}
      <div className="row end" style={{ gap: '.5rem' }}>
        {saved && <span className="muted" role="status">Salvo</span>}
        <button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar'}</button>
      </div>
    </form>
  );
}
