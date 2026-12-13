import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, brl, can, useApi, useSubmit } from '../lib/api';
import { useSession } from '../lib/session';
import { initials, usePoll, when } from '../lib/inbox';
import { MailAccount, MailLogin, type MailboxInfo } from './Mailboxes';

/**
 * Caixa de e-mail do Atendimento: os e-mails dos clientes chegam pelo endereço de
 * encaminhamento da empresa (ou como resposta a um e-mail enviado daqui) e a resposta
 * sai pela conta de e-mail da empresa, com o "Responder para" voltando para esta conversa.
 */

interface EmStatus {
  sendReady: boolean; fromEmail: string | null; receiveReady: boolean;
  /** E-mail próprio conectado (Meu e-mail): recebe e envia por ele. */
  mailbox: { email: string; status: 'active' | 'error'; lastError: string | null } | null;
}
const isReady = (st: EmStatus | null) => !!st && (st.mailbox?.status === 'active' || (st.sendReady && st.receiveReady));
interface ConvRow {
  id: string; email: string; contact_name: string | null; lead_id: string | null; lead_name: string | null;
  assigned_to: string | null; assigned_name: string | null; status: 'open' | 'closed'; unread_count: number;
  last_subject: string | null; last_message_at: string | null; last_message_preview: string | null;
}
interface Attachment { filename: string; contentType: string; size: number }
interface Msg {
  id: string; direction: 'in' | 'out'; from_email: string; from_name: string | null; to_emails: string[]; cc_emails: string[];
  subject: string | null; body_text: string | null; has_html: boolean; attachments: Attachment[];
  status: 'received' | 'sending' | 'sent' | 'failed'; error: string | null; created_at: string; sent_by_name: string | null;
}
interface ConvDetail extends Omit<ConvRow, 'lead_name'> {
  lead: { id: string; name: string; company: string | null; email: string | null; phone: string | null; status: string; value_cents: number; stage_name: string; owner_name: string | null } | null;
  messages: Msg[];
}

const POLL_MS = 8000;
const convName = (c: { lead_name?: string | null; contact_name: string | null; email: string; lead?: { name: string } | null }) =>
  c.lead_name || c.lead?.name || c.contact_name || c.email;
const replySubject = (s: string | null) => (!s ? '' : /^(re|res|resp)\s*:/i.test(s) ? s : `Re: ${s}`);
const fmtSize = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const STATUS_LABEL: Record<Msg['status'], string> = { received: '', sending: 'Enviando…', sent: 'Enviado', failed: 'Não enviado' };

/** Separa o texto novo da mensagem citada ("Em ..., escreveu:" / linhas com ">"). */
function splitQuote(text: string): [string, string | null] {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => /^\s*>/.test(l) || /^\s*(em|on)\s.+(escreveu|wrote):\s*$/i.test(l) || /^-{2,}\s*(mensagem original|original message)/i.test(l.trim()));
  if (i <= 0) return [text, null];
  return [lines.slice(0, i).join('\n').trimEnd(), lines.slice(i).join('\n')];
}

export function EmailInbox() {
  const { me } = useSession();
  const isMgr = can(me.user.role, 'manager');
  const status = useApi<EmStatus>('/email/status');
  const account = useApi<{ mine: MailboxInfo | null }>('/mailboxes');
  const [skipLogin, setSkipLogin] = useState(false);
  const accountChanged = () => { account.reload(); status.reload(); };
  const [filter, setFilter] = useState<'all' | 'unread' | 'mine'>(isMgr ? 'all' : 'mine');
  const [closed, setClosed] = useState(false);
  const [q, setQ] = useState('');
  const [list, setList] = useState<ConvRow[] | null>(null);
  const [listErr, setListErr] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const [openId, setOpenIdState] = useState<string | null>(params.get('c'));
  useEffect(() => { const c = params.get('c'); if (c) setOpenIdState(c); }, [params]);
  const setOpenId = (id: string | null) => {
    setOpenIdState(id);
    if (params.has('c')) setParams((p) => { p.delete('c'); return p; }, { replace: true });
  };

  const loadList = useCallback(async () => {
    const qs = new URLSearchParams({ filter, status: closed ? 'closed' : 'open', ...(q.trim() ? { q: q.trim() } : {}) });
    try {
      setList(await api<ConvRow[]>(`/email/conversations?${qs}`));
      setListErr(null);
    } catch (e) {
      setListErr((e as Error).message);
    }
  }, [filter, closed, q]);
  useEffect(() => { const t = setTimeout(loadList, q ? 300 : 0); return () => clearTimeout(t); }, [loadList, q]);
  usePoll(loadList, POLL_MS);

  const st = status.data;
  const unread = (list ?? []).reduce((s, c) => s + (c.unread_count > 0 ? 1 : 0), 0);

  // Sem o próprio e-mail conectado: a caixa abre como "login" (gerente pode seguir sem conectar)
  if (account.data && !account.data.mine && !skipLogin) {
    return <MailLogin onConnected={accountChanged} onSkip={isMgr ? () => setSkipLogin(true) : undefined} />;
  }
  const mine = account.data?.mine ?? null;

  return (
    <div className={`inbox ${openId ? 'has-open' : ''}`}>
      <aside className="inbox-list">
        <div className="inbox-list-head">
          <h1>Caixa de e-mail</h1>
          {mine
            ? null
            : st && <button type="button" className="badge" onClick={() => setSkipLogin(false)} title="Entrar com o seu e-mail">Entrar com meu e-mail</button>}
        </div>
        {mine && <MailAccount mine={mine} onChanged={accountChanged} />}
        <input type="search" placeholder="Buscar nome, e-mail ou assunto" aria-label="Buscar conversa" value={q} onChange={(e) => setQ(e.target.value)} />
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
                <span className="wa-avatar em" aria-hidden>{initials(convName(c))}</span>
                <span className="wa-conv-main">
                  <span className="wa-conv-top"><strong>{convName(c)}</strong><small className="muted">{when(c.last_message_at)}</small></span>
                  {c.last_subject && <span className="em-conv-subject">{c.last_subject}</span>}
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
            {q ? 'Nenhuma conversa encontrada.' : filter === 'mine' ? 'Nenhuma conversa com você agora.' : 'Nenhum e-mail ainda.'}
          </p>
        )}
      </aside>

      {openId
        ? <Thread key={openId} id={openId} isMgr={isMgr} canSend={!!st?.sendReady} onBack={() => setOpenId(null)} onChanged={loadList} />
        : <section className="inbox-thread"><NoThread st={st} admin={can(me.user.role, 'admin')} onLogin={() => setSkipLogin(false)} /></section>}
    </div>
  );
}

function NoThread({ st, admin, onLogin }: { st: EmStatus | null; admin: boolean; onLogin: () => void }) {
  const ready = isReady(st);
  return (
    <div className="inbox-empty">
      <div className="inbox-icon mail" aria-hidden>✉</div>
      {ready ? <>
        <h2>Escolha uma conversa</h2>
        <p className="muted">E-mails novos aparecem sozinhos. Cada conversa fica ligada ao lead pelo e-mail, e a sua resposta conta como contato no card.</p>
      </> : <>
        <h2>Seus e-mails com clientes, junto do funil</h2>
        <p className="muted">
          {!st ? 'Carregando…'
            : !st.sendReady ? 'Conecte o seu e-mail da empresa: os e-mails de clientes chegam aqui e as respostas saem por ele.'
            : 'O envio está pronto, mas o servidor ainda não recebe e-mails: o suporte precisa configurar o recebimento.'}
        </p>
        {st && !st.mailbox && <button type="button" onClick={onLogin}>Entrar com o meu e-mail</button>}
        {st && !st.sendReady && !st.mailbox && admin && (
          <p className="muted" style={{ fontSize: '.85rem' }}>Ou conecte o e-mail geral da empresa em <Link to="/app/marketing/canais">Marketing › Canais</Link>.</p>
        )}
      </>}
    </div>
  );
}

/** Versão formatada do e-mail, isolada: sem scripts, sem imagens de fora (evita rastreio), links em nova aba. */
function HtmlView({ id, onClose }: { id: string; onClose: () => void }) {
  const { data, error } = useApi<{ html: string }>(`/email/messages/${id}/html`);
  const doc = data
    ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"><base target="_blank">${data.html}`
    : '';
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-label="E-mail formatado" onClick={onClose}>
      <div className="card modal stack em-html-modal" onClick={(e) => e.stopPropagation()}>
        <div className="row between"><strong>E-mail formatado</strong><button type="button" className="secondary sm" onClick={onClose}>Fechar</button></div>
        <p className="muted" style={{ margin: 0, fontSize: '.8rem' }}>Imagens externas ficam bloqueadas por segurança.</p>
        {error && <p className="error">{error.message}</p>}
        {data && <iframe title="E-mail formatado" className="em-html" sandbox="allow-popups allow-popups-to-escape-sandbox" srcDoc={doc} />}
      </div>
    </div>
  );
}

function MsgCard({ m }: { m: Msg }) {
  const [showQuote, setShowQuote] = useState(false);
  const [html, setHtml] = useState(false);
  const [main, quote] = splitQuote(m.body_text ?? '');
  const who = m.direction === 'out' ? (m.sent_by_name ? `${m.sent_by_name} (${m.from_email})` : m.from_email) : (m.from_name ? `${m.from_name} <${m.from_email}>` : m.from_email);
  return (
    <article className={`em-msg ${m.direction} ${m.status === 'failed' ? 'failed' : ''}`}>
      <header className="em-msg-head">
        <strong className="em-from">{who}</strong>
        <small className="muted">{new Date(m.created_at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</small>
      </header>
      {m.direction === 'out' && <small className="muted">Para {m.to_emails.join(', ')}</small>}
      {m.cc_emails.length > 0 && <small className="muted">Cópia: {m.cc_emails.join(', ')}</small>}
      {m.subject && <div className="em-subject">{m.subject}</div>}
      <p className="em-body">{main || <em className="muted">(sem texto)</em>}</p>
      {quote && (showQuote
        ? <p className="em-body em-quote">{quote}</p>
        : <button type="button" className="link-btn" onClick={() => setShowQuote(true)}>Mostrar mensagem anterior</button>)}
      {m.attachments.length > 0 && (
        <ul className="em-atts">
          {m.attachments.map((a, i) => <li key={i}>📎 {a.filename} <small className="muted">({fmtSize(a.size)})</small></li>)}
          <li className="muted" style={{ fontSize: '.78rem' }}>Os anexos ainda não são importados: peça ao cliente se precisar do arquivo.</li>
        </ul>
      )}
      <footer className="em-msg-foot">
        {m.has_html && <button type="button" className="link-btn" onClick={() => setHtml(true)}>Ver formatado</button>}
        {m.direction === 'out' && <small className={m.status === 'failed' ? 'error' : 'muted'}>{STATUS_LABEL[m.status]}</small>}
      </footer>
      {m.status === 'failed' && m.error && <small className="wa-err">{m.error}</small>}
      {html && <HtmlView id={m.id} onClose={() => setHtml(false)} />}
    </article>
  );
}

function Thread({ id, isMgr, canSend, onBack, onChanged }: { id: string; isMgr: boolean; canSend: boolean; onBack: () => void; onChanged: () => void }) {
  const { data: conv, error, reload } = useApi<ConvDetail>(`/email/conversations/${id}`);
  const users = useApi<{ id: string; name: string; status: string }[]>(isMgr ? '/users' : null);
  const [text, setText] = useState('');
  const [subject, setSubject] = useState<string | null>(null);
  const [sendErr, setSendErr] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const lastCount = useRef(0);
  usePoll(reload, POLL_MS);

  const count = conv?.messages.length ?? 0;
  useEffect(() => {
    if (!conv) return;
    if (conv.unread_count > 0) api(`/email/conversations/${id}/read`, { method: 'POST' }).then(onChanged).catch(() => {});
    if (count !== lastCount.current) endRef.current?.scrollIntoView({ block: 'end' });
    lastCount.current = count;
  }, [conv, count, id, onChanged]);

  const send = useSubmit(async () => {
    const body = text.trim();
    if (!body) return;
    const subj = (subject ?? replySubject(conv?.last_subject ?? null)).trim();
    try {
      const r = await api<{ status: string; error: string | null }>(`/email/conversations/${id}/reply`, { method: 'POST', body: { text: body, ...(subj ? { subject: subj } : {}) } });
      setSendErr(r.status === 'failed' ? `Não foi enviado: ${r.error ?? 'erro do provedor de e-mail'}` : null);
      setText('');
      setSubject(null);
    } catch (e: any) {
      if (e?.status !== 502) throw e;
      setText('');
      setSendErr('Não foi enviado: erro do provedor de e-mail');
    }
    reload();
    onChanged();
  });
  const patch = useSubmit(async (body: Record<string, string>) => {
    await api(`/email/conversations/${id}`, { method: 'PATCH', body });
    reload();
    onChanged();
  });
  const createLead = useSubmit(async () => {
    if (!conv) return;
    await api('/leads', { method: 'POST', body: { name: (conv.contact_name || conv.email.split('@')[0]).slice(0, 120), email: conv.email, channel: 'email' } });
    await api(`/email/conversations/${id}/link-lead`, { method: 'POST' });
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
          <span className="wa-avatar em" aria-hidden>{initials(name)}</span>
          <div className="wa-thread-title">
            <strong>{name}</strong>
            <small className="muted">{conv.email}{conv.assigned_name ? ` · com ${conv.assigned_name}` : ''}</small>
          </div>
          <div className="row nowrap" style={{ gap: '.4rem' }}>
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

        <div className="wa-msgs em-msgs" role="log" aria-live="polite">
          {conv.messages.map((m) => <MsgCard key={m.id} m={m} />)}
          <div ref={endRef} />
        </div>

        {sendErr && <p className="error" style={{ margin: '0 1rem' }}>{sendErr}</p>}
        {canSend ? (
          <form className="wa-compose em-compose" onSubmit={(e: FormEvent) => { e.preventDefault(); send.run(); }}>
            <input value={subject ?? replySubject(conv.last_subject)} onChange={(e) => setSubject(e.target.value)} placeholder="Assunto" aria-label="Assunto" maxLength={200} />
            <div className="row" style={{ gap: '.5rem', alignItems: 'flex-end' }}>
              <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Escreva a resposta (Ctrl+Enter envia)" rows={4} maxLength={50000} aria-label="Resposta"
                onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send.run(); } }} />
              <button disabled={send.busy || !text.trim()}>{send.busy ? 'Enviando…' : 'Enviar'}</button>
            </div>
            {send.error && <p className="error">{send.error}</p>}
          </form>
        ) : (
          <p className="muted wa-compose" style={{ fontSize: '.85rem' }}>Para responder, conecte a conta de e-mail da empresa em Organização › Canais.</p>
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
            {conv.lead.phone && <div><dt>Telefone</dt><dd>{conv.lead.phone}</dd></div>}
          </dl>
        ) : conv.lead_id ? (
          <p className="muted">O lead desta conversa é de outro vendedor.</p>
        ) : (
          <div className="stack" style={{ gap: '.5rem' }}>
            <p className="muted" style={{ margin: 0 }}>Este e-mail não é de nenhum lead.</p>
            <button type="button" className="sm" disabled={createLead.busy} onClick={() => createLead.run()}>{createLead.busy ? 'Criando…' : 'Criar lead com este e-mail'}</button>
            {createLead.error && <p className="error">{createLead.error}</p>}
          </div>
        )}
        {conv.lead && (
          <div className="stack" style={{ gap: '.4rem', marginTop: '.8rem' }}>
            <Link to={`/app/leads/${conv.lead.id}`}><button type="button" className="secondary sm" style={{ width: '100%' }}>Abrir lead</button></Link>
            <Link to={`/app/propostas/nova?leadId=${conv.lead.id}`}><button type="button" className="sm" style={{ width: '100%' }}>Nova proposta</button></Link>
          </div>
        )}
      </aside>
    </>
  );
}

/** Botão "Enviar e-mail" da página do lead: abre a conversa de e-mail com o lead. */
export function EmailLeadButton({ leadId, email, leadName }: { leadId: string; email: string | null; leadName: string }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ subject: '', text: '' });
  const [done, setDone] = useState<{ conversationId: string; failed: string | null } | null>(null);
  const send = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    const r = await api<{ conversationId: string; status: string; error: string | null }>('/email/conversations', { method: 'POST', body: { leadId, subject: form.subject.trim(), text: form.text.trim() } });
    setDone({ conversationId: r.conversationId, failed: r.status === 'failed' ? (r.error ?? 'erro do provedor de e-mail') : null });
  });
  if (!email) return null;
  const close = () => { setOpen(false); setDone(null); setForm({ subject: '', text: '' }); send.setError(null); };
  return (
    <>
      <button type="button" className="secondary" onClick={() => setOpen(true)}>✉ Enviar e-mail</button>
      {open && (
        <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="em-new-title" onClick={close}>
          {done ? (
            <div className="card modal stack" onClick={(e) => e.stopPropagation()}>
              <h2 id="em-new-title" style={{ margin: 0 }}>{done.failed ? 'E-mail não enviado' : 'E-mail enviado'}</h2>
              <p className={done.failed ? 'error' : 'muted'} style={{ margin: 0 }}>{done.failed ?? `A resposta de ${leadName} vai aparecer na Caixa de e-mail do Atendimento.`}</p>
              <div className="row" style={{ gap: '.5rem' }}>
                <Link to={`/app/atendimento/email?c=${done.conversationId}`}><button type="button">Abrir conversa</button></Link>
                <button type="button" className="secondary" onClick={close}>Fechar</button>
              </div>
            </div>
          ) : (
            <form className="card modal stack" onClick={(e) => e.stopPropagation()} onSubmit={send.run}>
              <h2 id="em-new-title" style={{ margin: 0 }}>E-mail para {leadName}</h2>
              <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>Para: {email}</p>
              <label>Assunto<input value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} required maxLength={200} /></label>
              <label>Mensagem<textarea value={form.text} onChange={(e) => setForm({ ...form, text: e.target.value })} required rows={8} maxLength={50000} /></label>
              {send.error && <p className="error">{send.error}</p>}
              <div className="row" style={{ gap: '.5rem' }}>
                <button disabled={send.busy}>{send.busy ? 'Enviando…' : 'Enviar'}</button>
                <button type="button" className="secondary" onClick={close}>Cancelar</button>
              </div>
            </form>
          )}
        </div>
      )}
    </>
  );
}
