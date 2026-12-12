import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, brl, can, useApi, useSubmit } from '../lib/api';
import { useSession } from '../lib/session';
import { fmtDuration, startWhatsAppCall } from '../lib/calls';

/**
 * Atendimento: WhatsApp (API oficial da Meta) e, em breve, e-mail.
 * As conversas chegam pelo webhook; a tela consulta o servidor a cada poucos segundos.
 */
export function Atendimento({ channel }: { channel: 'whatsapp' | 'email' }) {
  return channel === 'whatsapp' ? <WhatsAppInbox /> : <EmailSoon />;
}

interface WaStatus { connected: boolean; serverReady: boolean; webhookReady: boolean; webhookPath: string; mode: 'live' | 'fake' }
interface ConvRow {
  id: string; phone: string; contact_name: string | null; lead_id: string | null; lead_name: string | null;
  assigned_to: string | null; assigned_name: string | null; status: 'open' | 'closed'; unread_count: number;
  last_message_at: string | null; last_message_preview: string | null; window_open: boolean;
}
interface Msg {
  id: string; direction: 'in' | 'out'; type: string; body: string | null; template: string | null;
  status: 'received' | 'sending' | 'sent' | 'delivered' | 'read' | 'failed'; error: string | null; created_at: string; sent_by_name: string | null;
}
interface CallPermission { status: 'no_permission' | 'temporary' | 'permanent'; expiresAt: string | null; canRequest: boolean; canCall: boolean; nextRequestAt: string | null }
interface CallRow {
  id: string; direction: 'in' | 'out'; status: 'ringing' | 'calling' | 'answering' | 'active' | 'ended' | 'missed' | 'rejected' | 'failed';
  created_at: string; duration_seconds: number | null; answered_by_name: string | null;
}
interface ConvDetail extends ConvRow {
  window_open: boolean; window_closes_at: string | null;
  lead: { id: string; name: string; company: string | null; email: string | null; phone: string | null; status: string; value_cents: number; stage_name: string; owner_name: string | null } | null;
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
const initials = (s: string) => s.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '#';
function when(d: string | null) {
  if (!d) return '';
  const dt = new Date(d);
  const today = new Date();
  if (dt.toDateString() === today.toDateString()) return dt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  return dt.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
}
const TICKS: Record<Msg['status'], string> = { received: '', sending: '🕓', sent: '✓', delivered: '✓✓', read: '✓✓', failed: '!' };
const TICK_LABEL: Record<Msg['status'], string> = { received: '', sending: 'Enviando', sent: 'Enviada', delivered: 'Entregue', read: 'Lida', failed: 'Falhou' };

/** Recarrega em intervalo enquanto a aba está visível. */
function usePoll(fn: () => void, ms: number) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const id = setInterval(() => { if (document.visibilityState === 'visible') ref.current(); }, ms);
    return () => clearInterval(id);
  }, [ms]);
}

function WhatsAppInbox() {
  const { me } = useSession();
  const isMgr = can(me.user.role, 'manager');
  const status = useApi<WaStatus>('/whatsapp/status');
  const [filter, setFilter] = useState<'all' | 'unread' | 'mine'>(isMgr ? 'all' : 'mine');
  const [closed, setClosed] = useState(false);
  const [q, setQ] = useState('');
  const [list, setList] = useState<ConvRow[] | null>(null);
  const [listErr, setListErr] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const [openId, setOpenIdState] = useState<string | null>(params.get('c'));
  // "Abrir conversa" do cartão de ligação chega com ?c=<id>
  useEffect(() => { const c = params.get('c'); if (c) setOpenIdState(c); }, [params]);
  const setOpenId = (id: string | null) => {
    setOpenIdState(id);
    if (params.has('c')) setParams((p) => { p.delete('c'); return p; }, { replace: true });
  };

  const loadList = useCallback(async () => {
    const qs = new URLSearchParams({ filter, status: closed ? 'closed' : 'open', ...(q.trim() ? { q: q.trim() } : {}) });
    try {
      setList(await api<ConvRow[]>(`/whatsapp/conversations?${qs}`));
      setListErr(null);
    } catch (e) {
      setListErr((e as Error).message);
    }
  }, [filter, closed, q]);
  useEffect(() => { const t = setTimeout(loadList, q ? 300 : 0); return () => clearTimeout(t); }, [loadList, q]);
  usePoll(loadList, POLL_MS);

  const st = status.data;
  const unread = (list ?? []).reduce((s, c) => s + (c.unread_count > 0 ? 1 : 0), 0);

  return (
    <div className={`inbox ${openId ? 'has-open' : ''}`}>
      <aside className="inbox-list">
        <div className="inbox-list-head">
          <h1>WhatsApp</h1>
          {st && (st.connected
            ? <span className="badge active" title={st.webhookReady ? 'Recebendo mensagens' : 'O servidor ainda não está recebendo mensagens'}>{st.webhookReady ? 'Conectado' : 'Conectado · sem recebimento'}</span>
            : <span className="badge">Não conectado</span>)}
        </div>
        <input type="search" placeholder="Buscar nome ou telefone" aria-label="Buscar conversa" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="row between wrap" style={{ gap: '.4rem' }}>
          <div className="seg inbox-filters" role="group" aria-label="Filtro">
            {([['mine', 'Minhas'], ['unread', `Não lidas${unread ? ` (${unread})` : ''}`], ['all', 'Todas']] as const).map(([k, l]) => (
              <button key={k} type="button" className={filter === k ? 'on' : ''} aria-pressed={filter === k} onClick={() => setFilter(k)}>{l}</button>
            ))}
          </div>
          <label className="wa-closed-toggle muted">
            <input type="checkbox" checked={closed} onChange={(e) => setClosed(e.target.checked)} /> Encerradas
          </label>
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
                  {isMgr && <small className="muted">{c.assigned_name ? `com ${c.assigned_name}` : 'sem responsável'}</small>}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {list && !list.length && (
          <p className="muted" style={{ fontSize: '.88rem' }}>
            {q ? 'Nenhuma conversa encontrada.' : filter === 'mine' ? 'Nenhuma conversa com você agora.' : 'Nenhuma conversa ainda.'}
          </p>
        )}
      </aside>

      {openId
        ? <Thread key={openId} id={openId} isMgr={isMgr} onBack={() => setOpenId(null)} onChanged={loadList} />
        : <section className="inbox-thread"><NoThread st={st} admin={can(me.user.role, 'admin')} /></section>}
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

function Thread({ id, isMgr, onBack, onChanged }: { id: string; isMgr: boolean; onBack: () => void; onChanged: () => void }) {
  const { data: conv, error, reload } = useApi<ConvDetail>(`/whatsapp/conversations/${id}`);
  const users = useApi<{ id: string; name: string; status: string }[]>(isMgr ? '/users' : null);
  const [text, setText] = useState('');
  const [tpl, setTpl] = useState({ template: '', params: '' });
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
    const params = tpl.params.split('|').map((s) => s.trim()).filter(Boolean);
    try {
      const r = await api(`/whatsapp/conversations/${id}/template`, { method: 'POST', body: { template: tpl.template.trim(), params } });
      setTpl({ template: '', params: '' });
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
  const patch = useSubmit(async (body: Record<string, string>) => {
    await api(`/whatsapp/conversations/${id}`, { method: 'PATCH', body });
    reload();
    onChanged();
  });

  if (error) return <section className="inbox-thread"><p className="error">{error.message}</p></section>;
  if (!conv) return <section className="inbox-thread"><p className="muted">Carregando…</p></section>;
  const name = convName(conv);

  return (
    <>
      <section className="wa-thread" aria-label={`Conversa com ${name}`}>
        <header className="wa-thread-head">
          <button type="button" className="secondary sm wa-back" onClick={onBack} aria-label="Voltar para a lista">←</button>
          <span className="wa-avatar" aria-hidden>{initials(name)}</span>
          <div className="wa-thread-title">
            <strong>{name}</strong>
            <small className="muted">{prettyPhone(conv.phone)}{conv.assigned_name ? ` · com ${conv.assigned_name}` : ''}</small>
          </div>
          <div className="row nowrap" style={{ gap: '.4rem' }}>
            {perm?.canCall && (
              <button type="button" className="sm call-accept" title="Ligar pelo WhatsApp"
                onClick={() => startWhatsAppCall({ conversationId: conv.id, phone: conv.phone, name })}>📞 Ligar</button>
            )}
            {isMgr && users.data && (
              <select aria-label="Transferir conversa" value={conv.assigned_to ?? ''} disabled={patch.busy}
                onChange={(e) => e.target.value && patch.run({ assignedTo: e.target.value })}>
                {!conv.assigned_to && <option value="">Sem responsável</option>}
                {users.data.filter((u) => u.status !== 'inactive').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
            )}
            <button type="button" className="secondary sm" disabled={patch.busy}
              onClick={() => patch.run({ status: conv.status === 'open' ? 'closed' : 'open' })}>
              {conv.status === 'open' ? 'Encerrar' : 'Reabrir'}
            </button>
          </div>
        </header>
        {patch.error && <p className="error" style={{ margin: '.5rem 1rem' }}>{patch.error}</p>}
        {perm && <CallBar perm={perm} windowOpen={conv.window_open} busy={askPerm.busy || sendCallBtn.busy}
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
        {conv.window_open ? (
          <form className="wa-compose" onSubmit={(e: FormEvent) => { e.preventDefault(); sendText.run(); }}>
            <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Escreva uma mensagem" rows={2} maxLength={4096} aria-label="Mensagem"
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendText.run(); } }} />
            <button disabled={sendText.busy || !text.trim()}>{sendText.busy ? 'Enviando…' : 'Enviar'}</button>
            {sendText.error && <p className="error">{sendText.error}</p>}
          </form>
        ) : (
          <form className="wa-compose tpl" onSubmit={(e: FormEvent) => { e.preventDefault(); sendTpl.run(); }}>
            <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>
              Passaram 24 h desde a última mensagem do cliente. Pela regra do WhatsApp, agora só dá para enviar um <strong>modelo aprovado</strong> pela Meta. Quando o cliente responder, a conversa livre volta.
            </p>
            <div className="row wrap" style={{ gap: '.5rem' }}>
              <input value={tpl.template} onChange={(e) => setTpl({ ...tpl, template: e.target.value })} placeholder="Nome do modelo (ex.: retomar_contato)" aria-label="Nome do modelo" required pattern="[a-z0-9_]+" />
              <input value={tpl.params} onChange={(e) => setTpl({ ...tpl, params: e.target.value })} placeholder="Variáveis separadas por | (opcional)" aria-label="Variáveis do modelo" />
              <button disabled={sendTpl.busy}>{sendTpl.busy ? 'Enviando…' : 'Enviar modelo'}</button>
            </div>
            {sendTpl.error && <p className="error">{sendTpl.error}</p>}
          </form>
        )}
      </section>

      <aside className="inbox-side">
        <h3>Lead da conversa</h3>
        {conv.lead ? (
          <dl className="wa-lead">
            <div><dt>Nome</dt><dd><Link to={`/app/leads/${conv.lead.id}`}>{conv.lead.name}</Link></dd></div>
            {conv.lead.company && <div><dt>Empresa</dt><dd>{conv.lead.company}</dd></div>}
            <div><dt>Etapa</dt><dd>{conv.lead.stage_name}{conv.lead.status !== 'open' ? ` (${conv.lead.status === 'won' ? 'ganho' : 'perdido'})` : ''}</dd></div>
            <div><dt>Valor</dt><dd>{brl(conv.lead.value_cents)}</dd></div>
            <div><dt>Responsável</dt><dd>{conv.lead.owner_name ?? '—'}</dd></div>
            {conv.lead.email && <div><dt>E-mail</dt><dd>{conv.lead.email}</dd></div>}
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
        {conv.window_open && conv.window_closes_at && (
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

function EmailSoon() {
  const { me } = useSession();
  return (
    <div className="inbox">
      <aside className="inbox-list">
        <div className="inbox-list-head">
          <h1>Caixa de e-mail</h1>
          <span className="badge">Não conectada</span>
        </div>
        <div className="inbox-empty-list">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="inbox-skel" aria-hidden>
              <span className="sk-avatar" /><span className="sk-lines"><span /><span /></span>
            </div>
          ))}
        </div>
      </aside>
      <section className="inbox-thread">
        <div className="inbox-empty">
          <div className="inbox-icon mail" aria-hidden>✉</div>
          <h2>Seus e-mails com clientes, junto do funil</h2>
          <p className="muted">Quando a caixa de e-mail for conectada, os e-mails trocados com os leads aparecem aqui e na página de cada lead, e contam como contato na regra de inatividade.</p>
          <ul className="inbox-steps">
            <li>Entrada e enviados ligados ao lead pelo e-mail</li>
            <li>Responder e encaminhar sem sair do sistema</li>
            <li>Modelos de resposta da empresa</li>
          </ul>
          {can(me.user.role, 'admin')
            ? <button type="button" disabled title="Disponível em breve">Conectar e-mail (em breve)</button>
            : <p className="muted" style={{ fontSize: '.85rem' }}>Um administrador da sua empresa fará a conexão.</p>}
        </div>
      </section>
      <aside className="inbox-side">
        <h3>Lead da conversa</h3>
        <p className="muted">Ao abrir uma conversa, os dados do lead aparecem aqui.</p>
        <Link to="/app/cadastros/leads">Ver meus leads</Link>
      </aside>
    </div>
  );
}
