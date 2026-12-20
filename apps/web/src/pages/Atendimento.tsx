import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { api, brl, can, useApi, useSubmit } from '../lib/api';
import { useSession } from '../lib/session';
import { fmtDuration, startWhatsAppCall } from '../lib/calls';
import { initials, usePoll, when } from '../lib/inbox';
import { EmailInbox } from './EmailInbox';
import { InboxSettings, LibraryManager, QuickPicker, fillQuick, filterQuick, previewTemplate, type QuickReply, type WaTemplate } from '../lib/waLibrary';
import { fmtWaPhone, WaNumbers, type WaNumber } from './WaNumbers';
import { LeadTagsEditor, StageChip, TagChip, TagFilter, TagManager, type StageLite, type Tag } from '../lib/tags';

/**
 * Atendimento: WhatsApp (API oficial da Meta) e e-mail.
 * As conversas chegam pelo webhook; a tela consulta o servidor a cada poucos segundos.
 */
export function Atendimento({ channel }: { channel: 'whatsapp' | 'email' }) {
  return channel === 'whatsapp' ? <WhatsAppInbox /> : <EmailInbox />;
}

interface WaStatus { connected: boolean; serverReady: boolean; webhookReady: boolean; webhookPath: string; mode: 'live' | 'fake' }
interface ConvRow {
  id: string; phone: string; contact_name: string | null; lead_id: string | null; lead_name: string | null;
  assigned_to: string | null; assigned_name: string | null; status: 'open' | 'closed'; unread_count: number;
  last_message_at: string | null; last_message_preview: string | null; window_open: boolean;
  stage_id?: string | null; stage_name?: string | null; stage_kind?: string | null; tags?: Tag[];
  number_id?: string | null; number_name?: string | null; number_connected?: boolean;
}
interface Msg {
  id: string; direction: 'in' | 'out'; type: string; body: string | null; template: string | null;
  status: 'received' | 'sending' | 'sent' | 'delivered' | 'read' | 'failed'; error: string | null; created_at: string; sent_by_name: string | null; auto?: 'away' | 'menu' | null;
}
interface CallPermission { status: 'no_permission' | 'temporary' | 'permanent'; expiresAt: string | null; canRequest: boolean; canCall: boolean; nextRequestAt: string | null }
interface CallRow {
  id: string; direction: 'in' | 'out'; status: 'ringing' | 'calling' | 'answering' | 'active' | 'ended' | 'missed' | 'rejected' | 'failed';
  created_at: string; duration_seconds: number | null; answered_by_name: string | null;
}
interface ConvDetail extends ConvRow {
  window_open: boolean; window_closes_at: string | null; number_display?: string | null;
  /** 'evolution' = número por QR Code (não oficial): só texto, sem ligações nem modelos. */
  number_provider?: 'meta' | 'evolution' | null;
  lead: { id: string; name: string; company: string | null; email: string | null; phone: string | null; status: string; value_cents: number; stage_id: string; stage_name: string; owner_name: string | null; tags: Tag[] } | null;
  messages: Msg[];
  calls: CallRow[];
}
type TimelineItem = { kind: 'msg'; at: string; m: Msg } | { kind: 'call'; at: string; k: CallRow };

/** Texto da ligação no histórico da conversa. */
function callText(k: CallRow) {
  // Sem aviso de fim da Meta depois de 2 min: não fica "tocando" para sempre no histórico
  if ((k.status === 'ringing' || k.status === 'calling') && Date.now() - new Date(k.created_at).getTime() > 120_000) {
    return k.direction === 'out' ? 'Ligação feita · não completada' : 'Ligação não completada';
  }
  if (k.direction === 'out') {
    const by = k.answered_by_name ? ` por ${k.answered_by_name}` : '';
    switch (k.status) {
      case 'calling': return `Chamando o cliente${by}…`;
      case 'answering': case 'active': return `Em ligação${k.answered_by_name ? ` com ${k.answered_by_name}` : ''}`;
      case 'ended': return `Ligação feita${by}${k.duration_seconds != null ? ` · ${fmtDuration(k.duration_seconds)}` : ''}`;
      case 'rejected': return `Ligação feita${by} · o cliente recusou`;
      case 'missed': return `Ligação feita${by} · o cliente não atendeu`;
      default: return `Ligação feita${by} · não completada`;
    }
  }
  switch (k.status) {
    case 'ringing': return 'Ligação tocando…';
    case 'answering': case 'active': return `Em ligação${k.answered_by_name ? ` com ${k.answered_by_name}` : ''}`;
    case 'ended': return `Ligação atendida${k.answered_by_name ? ` por ${k.answered_by_name}` : ''}${k.duration_seconds != null ? ` · ${fmtDuration(k.duration_seconds)}` : ''}`;
    case 'missed': return 'Ligação perdida';
    case 'rejected': return `Ligação recusada${k.answered_by_name ? ` por ${k.answered_by_name}` : ''}`;
    default: return 'Ligação não completada';
  }
}

const POLL_MS = 5000;
const prettyPhone = (p: string) => (p.length >= 12 && p.startsWith('55') ? `(${p.slice(2, 4)}) ${p.slice(4, -4)}-${p.slice(-4)}` : `+${p}`);
const convName = (c: ConvRow) => c.lead_name || c.contact_name || prettyPhone(c.phone);
const TICKS: Record<Msg['status'], string> = { received: '', sending: '🕓', sent: '✓', delivered: '✓✓', read: '✓✓', failed: '!' };
const TICK_LABEL: Record<Msg['status'], string> = { received: '', sending: 'Enviando', sent: 'Enviada', delivered: 'Entregue', read: 'Lida', failed: 'Falhou' };


type Box = 'novos' | 'meus' | 'outros' | 'concluidos';
interface Counts { novos: number; novos_unread: number; meus: number; meus_unread: number; outros?: number; outros_unread?: number }
const BOX_EMPTY: Record<Box, string> = {
  novos: 'Nenhum contato novo esperando atendimento.',
  meus: 'Nenhum atendimento com você agora.',
  outros: 'Nenhum atendimento com os outros vendedores.',
  concluidos: 'Nenhum atendimento concluído.',
};
const store = {
  get: (k: string) => { try { return sessionStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { sessionStorage.setItem(k, v); } catch { /* sem armazenamento */ } },
};

function WhatsAppInbox() {
  const { me } = useSession();
  const isMgr = can(me.user.role, 'manager');
  const status = useApi<WaStatus>('/whatsapp/status');
  const [box, setBoxState] = useState<Box>(() => {
    const v = store.get('wa.box') as Box | null;
    return v && (v !== 'outros' || isMgr) && BOX_EMPTY[v] ? v : 'novos';
  });
  const setBox = (b: Box) => { setBoxState(b); store.set('wa.box', b); };
  const [onlyUnread, setOnlyUnread] = useState(false);
  const [sort, setSortState] = useState<'recent' | 'oldest'>(() => (store.get('wa.sort') === 'oldest' ? 'oldest' : 'recent'));
  const setSort = (v: 'recent' | 'oldest') => { setSortState(v); store.set('wa.sort', v); };
  const [menu, setMenu] = useState(false);
  const [q, setQ] = useState('');
  const [fStages, setFStages] = useState<string[]>([]);
  const [fTags, setFTags] = useState<string[]>([]);
  const [managing, setManaging] = useState(false);
  const [contacts, setContacts] = useState(false);
  const [newContact, setNewContact] = useState(false);
  const [library, setLibrary] = useState(false);
  const [myWa, setMyWa] = useState(false);
  const [settings, setSettings] = useState(false);
  const [libVersion, setLibVersion] = useState(0);
  const stages = useApi<StageLite[]>('/stages');
  const allTags = useApi<Tag[]>('/tags');
  // Vários números: filtro, chip na lista e escolha do número ao iniciar conversa
  const numbers = useApi<WaNumber[]>('/whatsapp/numbers');
  const multi = (numbers.data?.length ?? 0) > 1;
  const [fNumber, setFNumber] = useState('');
  const [newNumber, setNewNumber] = useState('');
  const [list, setList] = useState<ConvRow[] | null>(null);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [listErr, setListErr] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const newRef = useRef<HTMLInputElement>(null);
  // "Enviar proposta" chega com a mensagem pronta (texto + link) no estado da navegação
  const nav = useLocation().state as { draft?: string; draftUrl?: string } | null;
  const [draftFor] = useState(() => (nav?.draft || nav?.draftUrl ? params.get('c') : null));
  const [openId, setOpenIdState] = useState<string | null>(params.get('c'));
  // "Abrir conversa" do cartão de ligação chega com ?c=<id>
  useEffect(() => { const c = params.get('c'); if (c) setOpenIdState(c); }, [params]);
  const setOpenId = (id: string | null) => {
    setOpenIdState(id);
    if (params.has('c')) setParams((p) => { p.delete('c'); return p; }, { replace: true });
  };

  const loadList = useCallback(async () => {
    const qs = new URLSearchParams({ box, sort, ...(onlyUnread ? { unread: 'true' } : {}), ...(q.trim() ? { q: q.trim() } : {}),
      ...(fStages.length ? { stages: fStages.join(',') } : {}), ...(fTags.length ? { tags: fTags.join(',') } : {}), ...(fNumber ? { number: fNumber } : {}) });
    try {
      const [l, c] = await Promise.all([api<ConvRow[]>(`/whatsapp/conversations?${qs}`), api<Counts>('/whatsapp/conversations/counts')]);
      setList(l);
      setCounts(c);
      setListErr(null);
    } catch (e) {
      setListErr((e as Error).message);
    }
  }, [box, sort, onlyUnread, q, fStages, fTags, fNumber]);
  useEffect(() => { setList(null); }, [box]);
  useEffect(() => { const t = setTimeout(loadList, q ? 300 : 0); return () => clearTimeout(t); }, [loadList, q]);
  usePoll(loadList, POLL_MS);

  // Novo atendimento digitando o número
  const [newPhone, setNewPhone] = useState('');
  const startNew = useSubmit(async () => {
    const r = await api<{ conversationId: string }>('/whatsapp/conversations/open', { method: 'POST', body: { phone: `55${newPhone.replace(/\D/g, '')}`, ...(newNumber ? { numberId: newNumber } : {}) } });
    setNewPhone('');
    setBox('meus');
    setOpenId(r.conversationId);
  });

  const st = status.data;
  const tabs: [Box, string, number | undefined, string][] = [
    ['novos', 'Novos', counts?.novos, 'contatos esperando atendimento'],
    ['meus', 'Meus', counts?.meus_unread, 'com mensagens não lidas'],
    ...(isMgr ? [['outros', 'Outros', counts?.outros_unread, 'com mensagens não lidas'] as [Box, string, number | undefined, string]] : []),
  ];

  return (
    <div className={`inbox ${openId ? 'has-open' : ''}`}>
      <aside className="inbox-list">
        <div className="inbox-list-head">
          <h1>WhatsApp</h1>
          {st && (st.connected
            ? <span className="badge active" title={st.webhookReady ? 'Recebendo mensagens' : 'O servidor ainda não está recebendo mensagens'}>{st.webhookReady ? 'Conectado' : 'Conectado · sem recebimento'}</span>
            : <span className="badge">Não conectado</span>)}
        </div>
        <div className="wa-boxes">
          <div className="wa-tabs" role="tablist" aria-label="Caixas do atendimento">
            {tabs.map(([k, label, n, hint]) => (
              <button key={k} type="button" role="tab" aria-selected={box === k} className={box === k ? 'on' : ''} onClick={() => setBox(k)}>
                {label}{!!n && <span className="wa-count" aria-label={`${n} ${hint}`}>{n > 999 ? '999+' : n}</span>}
              </button>
            ))}
          </div>
          <div className="row nowrap" style={{ gap: '.25rem' }}>
            <button type="button" className={`icon-btn ${contacts ? 'on' : ''}`} aria-pressed={contacts}
              title="Contatos" aria-label="Contatos" onClick={() => setContacts(!contacts)}>👥</button>
            <button type="button" className={`icon-btn ${box === 'concluidos' && !contacts ? 'on' : ''}`} aria-pressed={box === 'concluidos' && !contacts}
              title="Concluídos" aria-label="Atendimentos concluídos" onClick={() => { setContacts(false); setBox(box === 'concluidos' ? 'meus' : 'concluidos'); }}>🗄</button>
            <div className="wa-menu">
              <button type="button" className="icon-btn" aria-haspopup="menu" aria-expanded={menu} title="Opções" aria-label="Opções" onClick={() => setMenu(!menu)}>⋮</button>
              {menu && (
                <div role="menu" className="wa-menu-list" onKeyDown={(e) => e.key === 'Escape' && setMenu(false)}>
                  <button type="button" role="menuitem" autoFocus onClick={() => { setMenu(false); setContacts(false); setTimeout(() => newRef.current?.focus()); }}>＋ Novo atendimento</button>
                  <button type="button" role="menuitem" onClick={() => { setMenu(false); setNewContact(true); }}>＋ Novo contato</button>
                  <button type="button" role="menuitem" onClick={() => { setMenu(false); setContacts(true); }}>👥 Contatos</button>
                  {isMgr && <button type="button" role="menuitem" onClick={() => { setMenu(false); setLibrary(true); }}>⚡ Respostas e modelos</button>}
                  {isMgr && <button type="button" role="menuitem" onClick={() => { setMenu(false); setSettings(true); }}>⚙ Automação e consumo</button>}
                  {can(me.user.role, 'admin')
                    ? <Link role="menuitem" className="wa-menu-link" to="/app/marketing/canais" onClick={() => setMenu(false)}>📱 Números de WhatsApp</Link>
                    : <button type="button" role="menuitem" onClick={() => { setMenu(false); setMyWa(true); }}>📱 Meu WhatsApp</button>}
                </div>
              )}
            </div>
          </div>
        </div>
        {contacts
          ? <ContactsPanel onOpen={(convId) => { setContacts(false); setBox('meus'); setOpenId(convId); }} onNew={() => setNewContact(true)} />
          : <>
        {box === 'concluidos' && <p className="muted wa-box-note">Atendimentos concluídos{isMgr ? ' de todos os vendedores' : ''}. Se o cliente escrever de novo, a conversa volta a ficar aberta.</p>}
        <input type="search" placeholder="Buscar nome ou telefone" aria-label="Buscar conversa" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="row between wrap" style={{ gap: '.4rem' }}>
          <div className="seg inbox-filters" role="group" aria-label="Filtro">
            <button type="button" className={!onlyUnread ? 'on' : ''} aria-pressed={!onlyUnread} onClick={() => setOnlyUnread(false)}>Todas</button>
            <button type="button" className={onlyUnread ? 'on' : ''} aria-pressed={onlyUnread} onClick={() => setOnlyUnread(true)}>Apenas não lidas</button>
          </div>
          <TagFilter stages={stages.data ?? []} tags={allTags.data ?? []} selStages={fStages} selTags={fTags}
            onChange={(s, t) => { setFStages(s); setFTags(t); }} onManage={isMgr ? () => setManaging(true) : undefined} />
          {multi && (
            <select className="wa-sort" aria-label="Número da empresa" value={fNumber} onChange={(e) => setFNumber(e.target.value)}>
              <option value="">Todos os números</option>
              {numbers.data!.map((n) => <option key={n.id} value={n.id}>{n.name}{n.connected ? '' : ' (desconectado)'}</option>)}
            </select>
          )}
          <select className="wa-sort" aria-label="Ordenar" value={sort} onChange={(e) => setSort(e.target.value as 'recent' | 'oldest')}>
            <option value="recent">Últimas interações primeiro</option>
            <option value="oldest">Mais antigos primeiro</option>
          </select>
        </div>
        {listErr && <p className="error">{listErr}</p>}
        <ul className="wa-convs" aria-label="Conversas">
          {list?.map((c) => (
            <li key={c.id}>
              <button type="button" className={`wa-conv ${openId === c.id ? 'on' : ''} ${c.unread_count ? 'unread' : ''}`} onClick={() => setOpenId(c.id)} aria-current={openId === c.id}>
                <span className="wa-avatar" aria-hidden>{initials(convName(c))}</span>
                <span className="wa-conv-main">
                  <span className="wa-conv-top"><strong>{convName(c)}</strong><small className="muted">{when(c.last_message_at)}</small></span>
                  <span className="wa-conv-bottom">
                    <span className="muted wa-preview">{c.last_message_preview ?? ''}</span>
                    {c.unread_count > 0 && <span className="wa-unread" aria-label={`${c.unread_count} não lidas`}>{c.unread_count}</span>}
                  </span>
                  <span className="wa-conv-tags">
                    {multi && c.number_name && <span className={`wan-chip${c.number_connected === false ? ' off' : ''}`} title="Número da empresa">📱 {c.number_name}</span>}
                    {(box === 'outros' || box === 'concluidos') && <span className="wa-owner">{c.assigned_name ?? 'Sem responsável'}</span>}
                    {c.stage_name && <StageChip name={c.stage_name} kind={c.stage_kind ?? undefined} small />}
                    {(c.tags ?? []).slice(0, 2).map((t) => <TagChip key={t.id} tag={t} small />)}
                    {(c.tags?.length ?? 0) > 2 && <small className="muted">+{(c.tags?.length ?? 0) - 2}</small>}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
        {list && !list.length && (
          <p className="muted" style={{ fontSize: '.88rem' }}>{q || onlyUnread || fStages.length || fTags.length ? 'Nenhuma conversa encontrada.' : BOX_EMPTY[box]}</p>
        )}
        <form className="wa-new" onSubmit={(e: FormEvent) => { e.preventDefault(); startNew.run(); }}>
          {multi && (
            <select aria-label="Conversar pelo número" value={newNumber} onChange={(e) => setNewNumber(e.target.value)} style={{ flexBasis: '100%' }}>
              <option value="">Pelo número da última conversa (ou o principal)</option>
              {numbers.data!.filter((n) => n.connected).map((n) => <option key={n.id} value={n.id}>Pelo número {n.name}</option>)}
            </select>
          )}
          <span className="wa-ddi" aria-hidden>+55</span>
          <input ref={newRef} type="tel" inputMode="tel" placeholder="(00) 00000-0000" aria-label="Novo atendimento: DDD e número" value={newPhone}
            onChange={(e) => setNewPhone(e.target.value)} maxLength={20} />
          <button className="secondary sm" disabled={startNew.busy || newPhone.replace(/\D/g, '').length < 10}>{startNew.busy ? 'Abrindo…' : 'Conversar'}</button>
          {startNew.error && <p className="error" role="alert">{startNew.error}</p>}
        </form>
        </>}
      </aside>

      {openId
        ? <Thread key={openId} id={openId} isMgr={isMgr} multi={multi} libVersion={libVersion} onBack={() => setOpenId(null)} onChanged={loadList} onClaimed={() => setBox('meus')}
            draft={openId === draftFor ? nav?.draft ?? null : null} draftUrl={openId === draftFor ? nav?.draftUrl ?? null : null} />
        : <section className="inbox-thread"><NoThread st={st} admin={can(me.user.role, 'admin')} /></section>}
      {settings && <InboxSettings onClose={() => setSettings(false)} />}
      {myWa && (
        <div className="modal-bg" role="presentation" onClick={(e) => e.target === e.currentTarget && setMyWa(false)}>
          <div className="card modal wan-mine-modal stack" role="dialog" aria-modal="true" aria-label="Meu WhatsApp" onKeyDown={(e) => e.key === 'Escape' && setMyWa(false)}>
            <div className="row between"><span /><button type="button" className="icon-btn" aria-label="Fechar" onClick={() => setMyWa(false)}>✕</button></div>
            <WaNumbers mine editable={false} />
          </div>
        </div>
      )}
      {library && <LibraryManager onClose={() => setLibrary(false)} onChanged={() => setLibVersion((v) => v + 1)} />}
      {managing && <TagManager onClose={() => setManaging(false)} onChanged={() => { allTags.reload(); loadList(); }} />}
      {newContact && <NewContact onClose={() => setNewContact(false)} onCreated={() => { setNewContact(false); setContacts(true); }}
        onOpen={(convId) => { setNewContact(false); setContacts(false); setBox('meus'); setOpenId(convId); }} />}
    </div>
  );
}

interface ContactRow { id: string; name: string; company: string | null; phone: string | null; email: string | null; instagram: string | null; owner_name: string | null; conversation_id: string | null; tags: Tag[] }

/** Agrupa pela primeira letra do nome, sem acento ("Álvaro" fica no A); o resto vai para "#". */
function letterOf(name: string) {
  const ch = name.trim().normalize('NFD').replace(/[̀-ͯ]/g, '').charAt(0).toUpperCase();
  return /[A-Z]/.test(ch) ? ch : '#';
}

function fmtPhone(p: string | null) {
  if (!p) return null;
  const d = p.replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return p;
}

/** Contatos: os leads que a pessoa enxerga, em ordem alfabética, com atalho para conversar. */
function ContactsPanel({ onOpen, onNew }: { onOpen: (convId: string) => void; onNew: () => void }) {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<ContactRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  useEffect(() => {
    const t = setTimeout(() => {
      api<ContactRow[]>(`/contacts${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`).then((r) => { setRows(r); setErr(null); }).catch((e) => setErr((e as Error).message));
    }, q ? 300 : 0);
    return () => clearTimeout(t);
  }, [q]);
  const talk = async (c: ContactRow) => {
    setOpening(c.id);
    setErr(null);
    try {
      const r = await api<{ conversationId: string }>('/whatsapp/conversations/open', { method: 'POST', body: { leadId: c.id } });
      onOpen(r.conversationId);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setOpening(null);
    }
  };
  const groups: [string, ContactRow[]][] = [];
  for (const c of rows ?? []) {
    const l = letterOf(c.name);
    const g = groups.find(([k]) => k === l);
    if (g) g[1].push(c); else groups.push([l, [c]]);
  }
  groups.sort(([a], [b]) => (a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b)));
  return (
    <div className="wa-contacts">
      <div className="row between">
        <strong>Contatos</strong>
        <button type="button" className="secondary sm" onClick={onNew}>＋ Novo contato</button>
      </div>
      <input type="search" placeholder="Buscar nome, telefone, e-mail ou Instagram" aria-label="Buscar contato" value={q} onChange={(e) => setQ(e.target.value)} />
      {err && <p className="error" role="alert">{err}</p>}
      {!rows && !err && <p className="muted">Carregando…</p>}
      {rows && !rows.length && <p className="muted" style={{ fontSize: '.88rem' }}>{q ? 'Nenhum contato encontrado.' : 'Nenhum contato ainda. Crie o primeiro em “Novo contato”.'}</p>}
      {groups.map(([letter, list]) => (
        <section key={letter} aria-label={`Letra ${letter}`}>
          <h3 className="wa-letter">{letter}</h3>
          <ul className="wa-contact-list">
            {list.map((c) => (
              <li key={c.id} className="wa-contact">
                <span className="wa-avatar" aria-hidden>{initials(c.name)}</span>
                <span className="wa-conv-main">
                  <strong>{c.name}</strong>
                  <small className="muted">{[fmtPhone(c.phone), c.company, c.instagram ? `@${c.instagram}` : null].filter(Boolean).join(' · ') || 'Sem telefone'}</small>
                  {!!c.tags.length && <span className="wa-conv-tags">{c.tags.slice(0, 3).map((t) => <TagChip key={t.id} tag={t} small />)}</span>}
                </span>
                <span className="row nowrap" style={{ gap: '.25rem' }}>
                  {c.phone && <button type="button" className="sm" disabled={opening === c.id} onClick={() => talk(c)}
                    aria-label={`Conversar com ${c.name}`}>{opening === c.id ? '…' : 'Conversar'}</button>}
                  <Link to={`/app/leads/${c.id}`} className="icon-btn" title="Editar contato" aria-label={`Editar ${c.name}`}>✎</Link>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {rows && rows.length >= 500 && <p className="muted" style={{ fontSize: '.8rem' }}>Mostrando os 500 primeiros. Use a busca para achar os demais.</p>}
    </div>
  );
}

/** Novo contato: vira um lead (quem cria fica como responsável, para vendedor). */
function NewContact({ onClose, onCreated, onOpen }: { onClose: () => void; onCreated: () => void; onOpen: (convId: string) => void }) {
  const [f, setF] = useState({ name: '', email: '', phone: '', instagram: '', notes: '' });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const [talkAfter, setTalkAfter] = useState(true);
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    const digits = f.phone.replace(/\D/g, '');
    if (digits && (digits.length < 10 || digits.length > 11)) throw new Error('Telefone: informe DDD e número (10 ou 11 dígitos).');
    const lead = await api<{ id: string }>('/leads', {
      method: 'POST',
      body: { name: f.name.trim(), email: f.email.trim() || null, phone: digits ? `55${digits}` : null, channel: 'whatsapp',
        instagram: f.instagram.trim() || null, notes: f.notes.trim() || null },
    });
    if (digits && talkAfter) {
      const r = await api<{ conversationId: string }>('/whatsapp/conversations/open', { method: 'POST', body: { leadId: lead.id } });
      onOpen(r.conversationId);
    } else onCreated();
  });
  return (
    <div className="modal-bg" role="presentation" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <form className="card modal stack" role="dialog" aria-modal="true" aria-label="Novo contato" onSubmit={save.run}
        onKeyDown={(e) => e.key === 'Escape' && onClose()}>
        <div className="row between"><strong>Novo contato</strong><button type="button" className="icon-btn" aria-label="Fechar" onClick={onClose}>✕</button></div>
        <label>Nome<input required autoFocus maxLength={160} value={f.name} onChange={set('name')} /></label>
        <label>E-mail<input type="email" maxLength={200} value={f.email} onChange={set('email')} placeholder="nome@empresa.com.br" /></label>
        <label>WhatsApp
          <span className="wa-new" style={{ margin: 0 }}>
            <span className="wa-ddi" aria-hidden>+55</span>
            <input type="tel" inputMode="tel" maxLength={20} value={f.phone} onChange={set('phone')} placeholder="(00) 00000-0000" aria-label="DDD e número" />
          </span>
        </label>
        <label>Instagram<input maxLength={80} value={f.instagram} onChange={set('instagram')} placeholder="@usuario" /></label>
        <label>Notas internas<textarea rows={3} maxLength={2000} value={f.notes} onChange={set('notes')} placeholder="Só a sua equipe vê" /></label>
        {f.phone.replace(/\D/g, '').length >= 10 && (
          <label className="row nowrap" style={{ gap: '.4rem' }}><input type="checkbox" checked={talkAfter} onChange={(e) => setTalkAfter(e.target.checked)} /> Abrir a conversa ao salvar</label>
        )}
        <p className="muted" style={{ fontSize: '.8rem', margin: 0 }}>O contato entra como lead no funil{' '}e você fica como responsável.</p>
        {save.error && <p className="error" role="alert">{save.error}</p>}
        <div className="row end" style={{ gap: '.5rem' }}>
          <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
          <button disabled={save.busy || !f.name.trim()}>{save.busy ? 'Salvando…' : 'Salvar'}</button>
        </div>
      </form>
    </div>
  );
}

function NoThread({ st, admin }: { st: WaStatus | null; admin: boolean }) {
  const ready = st?.connected && st.webhookReady;
  return (
    <div className="inbox-empty">
      <div className="inbox-icon wa" aria-hidden>💬</div>
      {ready ? <>
        <h2>Escolha uma conversa</h2>
        <p className="muted">Mensagens novas aparecem sozinhas. Cada conversa fica ligada ao lead pelo telefone, e a sua resposta conta como contato no card.</p>
      </> : <>
        <h2>Converse com seus leads pelo WhatsApp, aqui dentro</h2>
        <p className="muted">
          {!st ? 'Carregando…'
            : !st.connected ? 'Falta conectar o número da empresa (API oficial do WhatsApp, da Meta).'
            : 'O número está conectado, mas o servidor ainda não recebe mensagens: falta configurar o webhook da Meta no servidor.'}
        </p>
        {st && (admin
          ? <Link to="/app/marketing/canais"><button type="button">{st.connected ? 'Ver configuração' : 'Conectar WhatsApp'}</button></Link>
          : <p className="muted" style={{ fontSize: '.85rem' }}>Um administrador da sua empresa fará a conexão.</p>)}
      </>}
    </div>
  );
}

function timeline(conv: ConvDetail): TimelineItem[] {
  const items: TimelineItem[] = [
    ...conv.messages.map((m) => ({ kind: 'msg' as const, at: m.created_at, m })),
    ...(conv.calls ?? []).map((k) => ({ kind: 'call' as const, at: k.created_at, k })),
  ];
  return items.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
}

function Thread({ id, isMgr, multi = false, libVersion = 0, onBack, onChanged, onClaimed, draft = null, draftUrl = null }: {
  id: string; isMgr: boolean; multi?: boolean; libVersion?: number; onBack: () => void; onChanged: () => void; onClaimed: () => void; draft?: string | null; draftUrl?: string | null;
}) {
  const { data: conv, error, reload } = useApi<ConvDetail>(`/whatsapp/conversations/${id}`);
  const users = useApi<{ id: string; name: string; status: string }[]>(isMgr ? '/users' : null);
  const [text, setText] = useState(draft ?? '');
  const [linkCopied, setLinkCopied] = useState(false);
  const [tpl, setTpl] = useState({ template: '', params: '' });
  const { me } = useSession();
  const quick = useApi<QuickReply[]>(`/whatsapp/quick-replies?v=${libVersion}`);
  const catalog = useApi<WaTemplate[]>(`/whatsapp/templates?v=${libVersion}`);
  const [quickIdx, setQuickIdx] = useState(0);
  const [quickOpen, setQuickOpen] = useState(false);
  const quickQuery = /^\/([^\s]*)$/.exec(text)?.[1] ?? null;
  const showQuick = (quickQuery !== null || quickOpen) && !!quick.data;
  const quickList = showQuick ? filterQuick(quick.data ?? [], quickQuery ?? '') : [];
  const pickQuick = (q: QuickReply) => {
    const filled = fillQuick(q.body, { contact: conv?.lead?.name ?? conv?.contact_name ?? null, me: me.user.name });
    setText((t) => (quickQuery !== null ? filled : t ? `${t} ${filled}` : filled));
    setQuickOpen(false);
    setQuickIdx(0);
  };
  const [tplId, setTplId] = useState('');
  const [tplVals, setTplVals] = useState<string[]>([]);
  const chosen = catalog.data?.find((t) => t.id === tplId) ?? null;
  const [sendErr, setSendErr] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const lastCount = useRef(0);
  usePoll(reload, POLL_MS);

  // Ao abrir (e quando chegam mensagens novas): marca como lida e rola até o fim
  const count = (conv?.messages.length ?? 0) + (conv?.calls?.length ?? 0);
  useEffect(() => {
    if (!conv) return;
    if (conv.unread_count > 0) api(`/whatsapp/conversations/${id}/read`, { method: 'POST' }).then(onChanged).catch(() => {});
    if (count !== lastCount.current) endRef.current?.scrollIntoView({ block: 'end' });
    lastCount.current = count;
  }, [conv, count, id, onChanged]);

  const after = (r: { status: string; error: string | null }) => {
    setSendErr(r.status === 'failed' ? `Não foi enviada: ${r.error ?? 'erro do WhatsApp'}` : null);
    reload();
    onChanged();
  };
  const sendText = useSubmit(async () => {
    const body = text.trim();
    if (!body) return;
    try {
      const r = await api(`/whatsapp/conversations/${id}/messages`, { method: 'POST', body: { text: body } });
      setText('');
      after(r);
    } catch (e: any) {
      if (e?.status === 502) { setText(''); after({ status: 'failed', error: null }); return; }
      throw e;
    }
  });
  const sendTpl = useSubmit(async () => {
    const params = chosen ? tplVals.slice(0, chosen.params).map((s) => (s ?? '').trim()) : tpl.params.split('|').map((s) => s.trim()).filter(Boolean);
    if (chosen && params.some((p) => !p)) throw new Error('Preencha todas as variáveis do modelo.');
    const body = chosen ? { template: chosen.name, language: chosen.language, params } : { template: tpl.template.trim(), params };
    try {
      const r = await api(`/whatsapp/conversations/${id}/template`, { method: 'POST', body });
      setTpl({ template: '', params: '' });
      setTplVals([]);
      after(r);
    } catch (e: any) {
      if (e?.status === 502) { after({ status: 'failed', error: null }); return; }
      throw e;
    }
  });
  // Ligações feitas pela empresa: só com permissão do cliente (a Meta confere)
  const [perm, setPerm] = useState<CallPermission | null>(null);
  const [callMsg, setCallMsg] = useState<string | null>(null);
  const loadPerm = useCallback(() => {
    api<CallPermission>(`/whatsapp/conversations/${id}/call-permission`).then(setPerm).catch(() => setPerm(null));
  }, [id]);
  useEffect(() => { setPerm(null); setCallMsg(null); loadPerm(); }, [loadPerm]);
  const lastCallPermMsg = conv?.messages.filter((m) => m.type === 'call_permission' && m.direction === 'in').at(-1)?.id;
  useEffect(() => { if (lastCallPermMsg) loadPerm(); }, [lastCallPermMsg, loadPerm]);
  const sendCall = async (path: string, ok: string) => {
    setCallMsg(null);
    try {
      const r = await api<{ status: string; error: string | null }>(`/whatsapp/conversations/${id}/${path}`, { method: 'POST', body: {} });
      setCallMsg(ok);
      after(r);
    } catch (e: any) {
      if (e?.status === 502) { after({ status: 'failed', error: null }); return; }
      throw e;
    } finally {
      loadPerm();
    }
  };
  const askPerm = useSubmit(() => sendCall('call-permission-request', 'Pedido enviado. Quando o cliente autorizar, o botão Ligar aparece aqui.'));
  const sendCallBtn = useSubmit(() => sendCall('call-button', 'Botão enviado. Quando o cliente tocar nele, a ligação toca aqui no sistema.'));
  const patch = useSubmit(async (body: Record<string, unknown>) => {
    await api(`/whatsapp/conversations/${id}`, { method: 'PATCH', body });
    setTransfer(null);
    reload();
    onChanged();
  });
  const claim = useSubmit(async () => {
    await api(`/whatsapp/conversations/${id}/claim`, { method: 'POST' });
    onClaimed();
    reload();
    onChanged();
  });
  const [transfer, setTransfer] = useState<{ to: string; moveLead: boolean } | null>(null);
  const [showSide, setShowSide] = useState(false);

  if (error) return <section className="inbox-thread"><p className="error">{error.message}</p></section>;
  if (!conv) return <section className="inbox-thread"><p className="muted">Carregando…</p></section>;
  const name = convName(conv);
  const waiting = conv.status === 'open' && !conv.assigned_to;
  const official = conv.number_provider !== 'evolution';

  return (
    <>
      <section className="wa-thread" aria-label={`Conversa com ${name}`}>
        <header className="wa-thread-head">
          <button type="button" className="secondary sm wa-back" onClick={onBack} aria-label="Voltar para a lista">←</button>
          <span className="wa-avatar" aria-hidden>{initials(name)}</span>
          <div className="wa-thread-title">
            <strong>{name}</strong>
            <small className="muted">{prettyPhone(conv.phone)}{conv.assigned_name ? ` · com ${conv.assigned_name}` : ''}
              {(multi || conv.number_connected === false) && conv.number_name && (
                <> · <span className={`wan-chip${conv.number_connected === false ? ' off' : ''}`} title={fmtWaPhone(conv.number_display ?? null) ?? 'Número da empresa'}>
                  📱 {conv.number_name}{conv.number_connected === false ? ' (desconectado)' : ''}</span></>
              )}
            </small>
          </div>
          <div className="row nowrap" style={{ gap: '.4rem' }}>
            <button type="button" className="secondary sm wa-side-toggle" aria-expanded={showSide} onClick={() => setShowSide(!showSide)}>Lead</button>
            {perm?.canCall && official && !(waiting && !isMgr) && (
              <button type="button" className="sm call-accept" title="Ligar pelo WhatsApp"
                onClick={() => startWhatsAppCall({ conversationId: conv.id, phone: conv.phone, name })}>📞 Ligar</button>
            )}
            {isMgr && (
              <button type="button" className="secondary sm" aria-expanded={!!transfer}
                onClick={() => setTransfer(transfer ? null : { to: conv.assigned_to ?? '', moveLead: true })}>⇄ Transferir</button>
            )}
            {!waiting && (
              <button type="button" className="secondary sm" disabled={patch.busy}
                onClick={() => patch.run({ status: conv.status === 'open' ? 'closed' : 'open' })}>
                {conv.status === 'open' ? 'Concluir' : 'Reabrir'}
              </button>
            )}
            {waiting && <button type="button" className="sm" disabled={claim.busy} onClick={() => claim.run()}>{claim.busy ? 'Iniciando…' : 'Iniciar atendimento'}</button>}
          </div>
        </header>
        {transfer && users.data && (
          <form className="wa-transfer" onSubmit={(e: FormEvent) => {
            e.preventDefault();
            patch.run(transfer.to ? { assignedTo: transfer.to, moveLead: transfer.moveLead && !!conv.lead_id } : { assignedTo: null });
          }}>
            <label>Transferir para
              <select value={transfer.to} onChange={(e) => setTransfer({ ...transfer, to: e.target.value })}>
                <option value="">Ninguém (devolver para Novos)</option>
                {users.data.filter((u) => u.status !== 'inactive').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
            </label>
            {conv.lead_id && transfer.to && (
              <label className="wa-closed-toggle"><input type="checkbox" checked={transfer.moveLead} onChange={(e) => setTransfer({ ...transfer, moveLead: e.target.checked })} /> Passar também o lead para a carteira dessa pessoa</label>
            )}
            <div className="row" style={{ gap: '.4rem' }}>
              <button className="sm" disabled={patch.busy || (transfer.to || null) === conv.assigned_to}>{patch.busy ? 'Transferindo…' : 'Transferir'}</button>
              <button type="button" className="secondary sm" onClick={() => setTransfer(null)}>Cancelar</button>
            </div>
          </form>
        )}
        {waiting && (
          <div className="wa-waiting" role="status">
            <strong>Contato novo, ainda sem vendedor.</strong> {isMgr ? 'Inicie você ou transfira para um vendedor.' : 'Clique em Iniciar atendimento para assumir: a conversa e o lead passam para a sua carteira.'}
          </div>
        )}
        {(patch.error || claim.error) && <p className="error" style={{ margin: '.5rem 1rem' }}>{patch.error || claim.error}</p>}
        {perm && official && !(waiting && !isMgr) && <CallBar perm={perm} windowOpen={conv.window_open} busy={askPerm.busy || sendCallBtn.busy}
          onAsk={() => askPerm.run()} onButton={() => sendCallBtn.run()}
          note={askPerm.error || sendCallBtn.error || callMsg} isError={!!(askPerm.error || sendCallBtn.error)} />}

        <div className="wa-msgs" role="log" aria-live="polite">
          {timeline(conv).map((it, i, all) => {
            const day = new Date(it.at).toLocaleDateString('pt-BR');
            const prevDay = i ? new Date(all[i - 1].at).toLocaleDateString('pt-BR') : null;
            if (it.kind === 'call') {
              const k = it.k;
              return (
                <div key={`call-${k.id}`} className="wa-msg-wrap">
                  {day !== prevDay && <div className="wa-day"><span>{day}</span></div>}
                  <div className={`wa-call ${k.status}`}>
                    <span aria-hidden>📞</span> {callText(k)}
                    <small className="muted"> · {new Date(k.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</small>
                  </div>
                </div>
              );
            }
            const m = it.m;
            return (
              <div key={m.id} className="wa-msg-wrap">
                {day !== prevDay && <div className="wa-day"><span>{day}</span></div>}
                <div className={`wa-msg ${m.direction} ${m.status === 'failed' ? 'failed' : ''}`}>
                  {m.template && <small className="wa-tpl">Modelo: {m.template}</small>}
                  {CALL_MSG[m.type] && <small className="wa-tpl">📞 {CALL_MSG[m.type]}</small>}
                  {m.body ? <p>{m.body}</p> : <p className="muted"><em>{m.type === 'text' ? '' : `[${m.type}]`}</em></p>}
                  <span className="wa-meta">
                    {m.direction === 'out' && m.sent_by_name && <span>{m.sent_by_name} · </span>}
                    {m.auto && <span>{m.auto === 'away' ? 'Resposta automática (fora do horário)' : 'Menu automático'} · </span>}
                    {new Date(m.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}
                    {m.direction === 'out' && <span className={`wa-tick ${m.status}`} title={TICK_LABEL[m.status]} aria-label={TICK_LABEL[m.status]}> {TICKS[m.status]}</span>}
                  </span>
                  {m.status === 'failed' && m.error && <small className="wa-err">{m.error}</small>}
                </div>
              </div>
            );
          })}
          <div ref={endRef} />
        </div>

        {sendErr && <p className="error" style={{ margin: '0 1rem' }}>{sendErr}</p>}
        {waiting && !isMgr ? null : conv.window_open ? (
          <form className="wa-compose" onSubmit={(e: FormEvent) => { e.preventDefault(); sendText.run(); }}>
            {showQuick && <QuickPicker items={quick.data ?? []} query={quickQuery ?? ''} active={quickIdx} onPick={pickQuick} />}
            <button type="button" className="icon-btn" title="Respostas rápidas (ou digite /)" aria-label="Respostas rápidas" aria-expanded={showQuick}
              onClick={() => setQuickOpen(!quickOpen)}>⚡</button>
            <textarea value={text} onChange={(e) => { setText(e.target.value); setQuickIdx(0); }} placeholder="Escreva uma mensagem ou / para respostas rápidas" rows={2} maxLength={4096} aria-label="Mensagem"
              onBlur={() => setQuickOpen(false)}
              onKeyDown={(e) => {
                if (showQuick && quickList.length) {
                  if (e.key === 'ArrowDown') { e.preventDefault(); setQuickIdx((i) => (i + 1) % quickList.length); return; }
                  if (e.key === 'ArrowUp') { e.preventDefault(); setQuickIdx((i) => (i - 1 + quickList.length) % quickList.length); return; }
                  if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickQuick(quickList[Math.min(quickIdx, quickList.length - 1)]); return; }
                }
                if (e.key === 'Escape' && showQuick) { setQuickOpen(false); if (quickQuery !== null) setText(''); return; }
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendText.run(); }
              }} />
            <button disabled={sendText.busy || !text.trim()}>{sendText.busy ? 'Enviando…' : 'Enviar'}</button>
            {sendText.error && <p className="error">{sendText.error}</p>}
          </form>
        ) : (
          <form className="wa-compose tpl" onSubmit={(e: FormEvent) => { e.preventDefault(); sendTpl.run(); }}>
            {draftUrl && (
              <div className="wa-draft-note" role="status">
                <span>Link da proposta pronto para enviar num modelo aprovado:</span>
                <code style={{ wordBreak: 'break-all' }}>{draftUrl}</code>
                <button type="button" className="secondary sm" onClick={() => navigator.clipboard?.writeText(draftUrl).then(() => setLinkCopied(true)).catch(() => {})}>{linkCopied ? 'Copiado' : 'Copiar link'}</button>
              </div>
            )}
            <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>
              Passaram 24 h desde a última mensagem do cliente. Pela regra do WhatsApp, agora só dá para enviar um <strong>modelo aprovado</strong> pela Meta. Quando o cliente responder, a conversa livre volta.
            </p>
            {!!catalog.data?.length && (
              <div className="wa-tpl-pick">
                <select aria-label="Modelo" value={tplId} onChange={(e) => { setTplId(e.target.value); setTplVals([]); }}>
                  <option value="">Escolha um modelo…</option>
                  {catalog.data.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                  <option value="__manual">Outro (digitar o nome)</option>
                </select>
                {chosen && <>
                  {Array.from({ length: chosen.params }, (_, i) => (
                    <input key={i} required maxLength={1024} aria-label={`Variável ${i + 1}`} placeholder={`{{${i + 1}}}${i === 0 && (conv.lead?.name ?? conv.contact_name) ? ` (ex.: ${(conv.lead?.name ?? conv.contact_name ?? '').split(' ')[0]})` : ''}`}
                      value={tplVals[i] ?? ''} onChange={(e) => setTplVals((v) => { const n = [...v]; n[i] = e.target.value; return n; })} />
                  ))}
                  <p className="wa-tpl-preview" aria-label="Prévia do modelo">{previewTemplate(chosen.body, tplVals)}</p>
                  <div className="row end"><button disabled={sendTpl.busy}>{sendTpl.busy ? 'Enviando…' : 'Enviar modelo'}</button></div>
                </>}
              </div>
            )}
            {(!catalog.data?.length || tplId === '__manual') && <div className="row wrap" style={{ gap: '.5rem' }}>
              <input value={tpl.template} onChange={(e) => setTpl({ ...tpl, template: e.target.value })} placeholder="Nome do modelo (ex.: retomar_contato)" aria-label="Nome do modelo" required pattern="[a-z0-9_]+" />
              <input value={tpl.params} onChange={(e) => setTpl({ ...tpl, params: e.target.value })} placeholder="Variáveis separadas por | (opcional)" aria-label="Variáveis do modelo" />
              <button disabled={sendTpl.busy}>{sendTpl.busy ? 'Enviando…' : 'Enviar modelo'}</button>
            </div>}
            {sendTpl.error && <p className="error">{sendTpl.error}</p>}
          </form>
        )}
      </section>

      <aside className={`inbox-side ${showSide ? 'open' : ''}`} aria-label="Lead da conversa">
        <div className="row between"><h3>Lead da conversa</h3><button type="button" className="icon-btn wa-side-toggle" aria-label="Fechar painel do lead" onClick={() => setShowSide(false)}>✕</button></div>
        {conv.lead ? (
          <dl className="wa-lead">
            <div><dt>Nome</dt><dd><Link to={`/app/leads/${conv.lead.id}`}>{conv.lead.name}</Link></dd></div>
            {conv.lead.company && <div><dt>Empresa</dt><dd>{conv.lead.company}</dd></div>}
            <div><dt>Etapa</dt><dd>{conv.lead.stage_name}{conv.lead.status !== 'open' ? ` (${conv.lead.status === 'won' ? 'ganho' : 'perdido'})` : ''}</dd></div>
            <div><dt>Valor</dt><dd>{brl(conv.lead.value_cents)}</dd></div>
            <div><dt>Responsável</dt><dd>{conv.lead.owner_name ?? '—'}</dd></div>
            {conv.lead.email && <div><dt>E-mail</dt><dd>{conv.lead.email}</dd></div>}
            <div><dt>Etiquetas</dt><dd><LeadTagsEditor leadId={conv.lead.id} tags={conv.lead.tags ?? []} onSaved={() => { reload(); onChanged(); }} /></dd></div>
          </dl>
        ) : (
          <p className="muted">{conv.lead_id ? 'O lead desta conversa é de outro vendedor.' : 'Conversa sem lead (o limite de leads do plano pode ter sido atingido).'}</p>
        )}
        {conv.lead && (
          <div className="stack" style={{ gap: '.4rem', marginTop: '.8rem' }}>
            <Link to={`/app/leads/${conv.lead.id}`}><button type="button" className="secondary sm" style={{ width: '100%' }}>Abrir lead</button></Link>
            <Link to={`/app/propostas/nova?leadId=${conv.lead.id}`}><button type="button" className="sm" style={{ width: '100%' }}>Nova proposta</button></Link>
          </div>
        )}
        {conv.window_open && official && conv.window_closes_at && (
          <p className="muted" style={{ fontSize: '.8rem', marginTop: '1rem' }}>
            Conversa livre até {new Date(conv.window_closes_at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}.
          </p>
        )}
      </aside>
    </>
  );
}

const CALL_MSG: Record<string, string> = { call_permission: 'Permissão para ligar', call_button: 'Botão de ligar' };
const ddmm = (d: string) => new Date(d).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/** Situação da permissão de ligar e as ações possíveis nesta conversa. */
function CallBar({ perm, windowOpen, busy, onAsk, onButton, note, isError }: {
  perm: CallPermission; windowOpen: boolean; busy: boolean; onAsk: () => void; onButton: () => void; note: string | null; isError: boolean;
}) {
  const label = perm.status === 'permanent' ? 'Pode ligar (sempre)'
    : perm.status === 'temporary' ? `Pode ligar${perm.expiresAt ? ` até ${ddmm(perm.expiresAt)}` : ''}`
    : 'Sem permissão para ligar';
  return (
    <div className="wa-callbar">
      <span className={`badge ${perm.canCall ? 'active' : 'draft'}`}>📞 {label}</span>
      {!perm.canCall && windowOpen && (perm.canRequest
        ? <button type="button" className="secondary sm" disabled={busy} onClick={onAsk}>Pedir permissão para ligar</button>
        : <small className="muted">{perm.nextRequestAt ? `Novo pedido a partir de ${ddmm(perm.nextRequestAt)}` : 'Limite de pedidos atingido (1 por dia, 2 por semana)'}</small>)}
      {windowOpen && <button type="button" className="secondary sm" disabled={busy} onClick={onButton}>Enviar botão de ligar</button>}
      {!windowOpen && !perm.canCall && <small className="muted">Para pedir permissão, o cliente precisa ter falado nas últimas 24 h.</small>}
      {note && <small className={isError ? 'error' : 'muted'} role="status">{note}</small>}
    </div>
  );
}
