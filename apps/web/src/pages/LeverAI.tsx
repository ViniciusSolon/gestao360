import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, can, useApi } from '../lib/api';
import { useSession } from '../lib/session';
import { Cacada } from './Cacada';

/**
 * LeverAI: chat com o assistente que consulta os dados da empresa, com as permissões de quem
 * pergunta. Dois modos: Pergunta (só consulta) e Agente (também PROPÕE ações; cada proposta
 * vira um cartão e só executa quando a pessoa clica em Confirmar). A conversa fica só neste
 * navegador (sessionStorage).
 */
interface Attachment { id: string; title: string; columns: { key: string; label: string }[]; rows: Record<string, string | number | null>[]; truncated: boolean }
type ActionStatus = 'pending' | 'done' | 'cancelled' | 'expired';
interface ActionCard {
  id: string; kind: string; title: string; columns: { key: string; label: string }[]; rows: Record<string, string | number | null>[];
  expiresAt: string; status: ActionStatus; result?: { ok: number; falhas: { item: string; motivo: string }[] }; error?: string;
  message?: { label: string; text: string };
}
const SENDS = new Set(['send_whatsapp', 'send_email']);
interface Msg { role: 'user' | 'assistant'; content: string; error?: boolean; voice?: boolean; attachments?: Attachment[]; actions?: ActionCard[] }
type Mode = 'pergunta' | 'agente' | 'cacada';
const STATUS_PT: Record<ActionStatus, string> = { pending: 'aguardando confirmação', done: 'confirmada e executada', cancelled: 'cancelada', expired: 'vencida, não executada' };

/** Proposta do modo Agente: nada acontece até a pessoa clicar em Confirmar (chamada direta, sem a IA). */
function ActionCardView({ c, onChange }: { c: ActionCard; onChange: (c: ActionCard) => void }) {
  const [busy, setBusy] = useState<'' | 'confirm' | 'cancel'>('');
  const expired = c.status === 'pending' && new Date(c.expiresAt).getTime() < Date.now();
  async function act(kind: 'confirm' | 'cancel') {
    setBusy(kind);
    try {
      const r = await api<{ status: 'done' | 'cancelled'; result?: ActionCard['result'] }>(`/leverai/actions/${c.id}/${kind}`, { method: 'POST' });
      onChange({ ...c, status: r.status, result: r.result, error: undefined });
    } catch (e) {
      const err = e as Error & { code?: string };
      const status: ActionStatus = /venceu/.test(err.message) ? 'expired' : /cancelada/.test(err.message) ? 'cancelled' : c.status;
      onChange({ ...c, status, error: err.message });
    } finally {
      setBusy('');
    }
  }
  const pending = c.status === 'pending' && !expired;
  return (
    <div className={`ai-action ${c.status}`} role="group" aria-label={`Proposta: ${c.title}`}>
      <div className="ai-table-head">
        <div><span className="ai-action-tag">Proposta</span> <b>{c.title}</b></div>
        <small className={`ai-action-status ${expired ? 'expired' : c.status}`}>{expired ? STATUS_PT.expired : STATUS_PT[c.status]}</small>
      </div>
      {c.message && (
        <div className="ai-action-msg">
          <small className="muted">{c.message.label}</small>
          <p>{c.message.text}</p>
        </div>
      )}
      {c.rows.length > 0 && (
        <div className="table-scroll">
          <table>
            <thead><tr>{c.columns.map((col) => <th key={col.key}>{col.label}</th>)}</tr></thead>
            <tbody>{c.rows.slice(0, 50).map((r, i) => <tr key={i}>{c.columns.map((col) => <td key={col.key}>{r[col.key] ?? '—'}</td>)}</tr>)}</tbody>
          </table>
          {c.rows.length > 50 && <small className="muted">Mostrando 50 de {c.rows.length}. A ação vale para todos os {c.rows.length}.</small>}
        </div>
      )}
      {c.result && (
        <p className="ai-action-result" role="status">
          ✓ {SENDS.has(c.kind) ? `${c.result.ok} mensagem(ns) na fila de envio. Acompanhe a entrega no Atendimento` : `${c.result.ok} feito(s)`}
          {c.result.falhas.length ? `; ${c.result.falhas.length} não deu(ram) certo:` : '.'}
        </p>
      )}
      {!!c.result?.falhas.length && <ul className="ai-action-fails">{c.result.falhas.slice(0, 20).map((f, i) => <li key={i}><b>{f.item}</b>: {f.motivo}</li>)}</ul>}
      {c.error && <p className="ai-action-error" role="alert">{c.error}</p>}
      {pending && (
        <div className="row" style={{ gap: '.4rem', marginTop: '.5rem', flexWrap: 'wrap' }}>
          <button type="button" onClick={() => act('confirm')} disabled={!!busy}>{busy === 'confirm' ? 'Executando…' : SENDS.has(c.kind) ? 'Confirmar envio' : 'Confirmar'}</button>
          <button type="button" className="secondary" onClick={() => act('cancel')} disabled={!!busy}>Cancelar</button>
          <small className="muted" style={{ alignSelf: 'center' }}>Nada foi feito ainda. Para mudar algo, peça ao LeverAI uma nova proposta.</small>
        </div>
      )}
    </div>
  );
}

/** Célula de CSV segura: aspas e proteção contra fórmula no Excel (=, @, +/- seguidos de texto). */
function csvCell(v: unknown) {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=@\t\r]/.test(s) || (/^[+-]/.test(s) && /[^\d\s().+-]/.test(s))) s = `'${s}`;
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Tabela com dados sensíveis: veio do servidor direto para a tela (a IA não viu os valores). */
function DataTable({ a }: { a: Attachment }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const tsv = [a.columns.map((c) => c.label), ...a.rows.map((r) => a.columns.map((c) => String(r[c.key] ?? '')))].map((l) => l.join('\t')).join('\n');
    try { await navigator.clipboard.writeText(tsv); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* sem permissão de área de transferência */ }
  };
  const download = () => {
    const csv = '\ufeff' + [a.columns.map((c) => csvCell(c.label)).join(';'), ...a.rows.map((r) => a.columns.map((c) => csvCell(r[c.key])).join(';'))].join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url; link.download = `${a.title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'lista'}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="ai-table">
      <div className="ai-table-head">
        <div><b>{a.title}</b> <small className="muted">· {a.rows.length} registro(s){a.truncated ? ' (limite de 1000; refine o pedido)' : ''}</small></div>
        <div className="row" style={{ gap: '.35rem' }}>
          <button type="button" className="secondary sm" onClick={copy} disabled={!a.rows.length}>{copied ? 'Copiado' : 'Copiar'}</button>
          <button type="button" className="secondary sm" onClick={download} disabled={!a.rows.length}>Baixar CSV</button>
        </div>
      </div>
      <small className="muted ai-private">🔒 Dados mostrados só para você, direto do sistema. A IA não recebeu esses valores.</small>
      {!a.rows.length ? <p className="muted" style={{ margin: '.4rem 0 0' }}>Nenhum registro encontrado.</p> : (
        <div className="table-scroll">
          <table>
            <thead><tr>{a.columns.map((c) => <th key={c.key}>{c.label}</th>)}</tr></thead>
            <tbody>
              {a.rows.slice(0, 200).map((r, i) => <tr key={i}>{a.columns.map((c) => <td key={c.key}>{r[c.key] ?? '—'}</td>)}</tr>)}
            </tbody>
          </table>
          {a.rows.length > 200 && <small className="muted">Mostrando 200 de {a.rows.length}. Baixe o CSV para ver todos.</small>}
        </div>
      )}
    </div>
  );
}

const MAX_TURNS = 30;
const MAX_REC_SECONDS = 120;

/** Formato de gravação que o navegador suporta (Chrome/Firefox: WebM/Opus; Safari: MP4/AAC). */
function recordingType() {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const t of ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']) if (MediaRecorder.isTypeSupported(t)) return t;
  return '';
}
const canRecord = () => typeof window !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && recordingType() !== null;

/**
 * Microfone: grava até 2 min e manda o áudio só para a transcrição (o servidor não guarda).
 * O texto transcrito segue o mesmo caminho do digitado: ações continuam pedindo Confirmar.
 */
function useRecorder(onAudio: (blob: Blob) => void) {
  const [state, setState] = useState<'idle' | 'recording'>('idle');
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState('');
  const rec = useRef<{ mr: MediaRecorder; stream: MediaStream; chunks: Blob[]; cancel: boolean; timer: number } | null>(null);
  const stopAll = () => {
    const r = rec.current;
    if (!r) return;
    window.clearInterval(r.timer);
    r.stream.getTracks().forEach((tr) => tr.stop());
  };
  useEffect(() => () => { if (rec.current) { rec.current.cancel = true; if (rec.current.mr.state !== 'inactive') rec.current.mr.stop(); stopAll(); } }, []);
  async function start() {
    setError('');
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setError('Não consegui usar o microfone. Permita o acesso ao microfone para este site no navegador e tente de novo.');
      return;
    }
    const type = recordingType() || undefined;
    const mr = new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: 32000 });
    const r = { mr, stream, chunks: [] as Blob[], cancel: false, timer: 0 };
    rec.current = r;
    mr.ondataavailable = (e) => { if (e.data.size) r.chunks.push(e.data); };
    mr.onstop = () => {
      stopAll();
      rec.current = null;
      setState('idle');
      if (!r.cancel && r.chunks.length) onAudio(new Blob(r.chunks, { type: mr.mimeType || type || 'audio/webm' }));
    };
    mr.start();
    setSeconds(0);
    setState('recording');
    const began = Date.now();
    r.timer = window.setInterval(() => {
      const s = Math.floor((Date.now() - began) / 1000);
      setSeconds(s);
      if (s >= MAX_REC_SECONDS && mr.state === 'recording') mr.stop();
    }, 250);
  }
  const finish = (cancel = false) => { const r = rec.current; if (!r) return; r.cancel = cancel; if (r.mr.state !== 'inactive') r.mr.stop(); };
  return { state, seconds, error, setError, start, stop: () => finish(false), cancel: () => finish(true) };
}
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/** Markdown bem simples e seguro (sem HTML): **negrito**, listas "- " / "1. " e parágrafos. */
function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**') && part.length > 4 ? <b key={i}>{part.slice(2, -2)}</b> : <Fragment key={i}>{part}</Fragment>);
}
function Rich({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flush = () => {
    if (!list) return;
    const Tag = list.ordered ? 'ol' : 'ul';
    blocks.push(<Tag key={blocks.length}>{list.items.map((it, i) => <li key={i}>{inline(it)}</li>)}</Tag>);
    list = null;
  };
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line), num = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || num) {
      const ordered = !!num && !bullet;
      if (list && list.ordered !== ordered) flush();
      if (!list) list = { ordered, items: [] };
      list.items.push((bullet ?? num)![1]);
      continue;
    }
    flush();
    if (!line.trim()) continue;
    const h = /^#{1,4}\s+(.*)$/.exec(line);
    blocks.push(h ? <p key={blocks.length}><b>{inline(h[1])}</b></p> : <p key={blocks.length}>{inline(line)}</p>);
  }
  flush();
  return <>{blocks}</>;
}

export function LeverAI() {
  const { me } = useSession();
  const key = `leverai:${me.user.id}`;
  const status = useApi<{ enabled: boolean; voice?: boolean }>('/leverai/status');
  const [msgs, setMsgs] = useState<Msg[]>(() => {
    try { return JSON.parse(sessionStorage.getItem(key) ?? '[]'); } catch { return []; }
  });
  const modeKey = `leverai-mode:${me.user.id}`;
  const [mode, setModeState] = useState<Mode>(() => {
    try {
      const m = sessionStorage.getItem(modeKey);
      return m === 'agente' || m === 'cacada' ? m : 'pergunta';
    } catch { return 'pergunta'; }
  });
  const setMode = (m: Mode) => { setModeState(m); try { sessionStorage.setItem(modeKey, m); } catch { /* só na tela */ } input.current?.focus(); };
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const reviewKey = `leverai-voice-review:${me.user.id}`;
  const [review, setReviewState] = useState(() => { try { return localStorage.getItem(reviewKey) === '1'; } catch { return false; } });
  const setReview = (v: boolean) => { setReviewState(v); try { localStorage.setItem(reviewKey, v ? '1' : '0'); } catch { /* só nesta tela */ } };
  const recorder = useRecorder(async (blob) => {
    setTranscribing(true);
    try {
      const res = await fetch('/api/leverai/transcribe', { method: 'POST', credentials: 'include', headers: { 'Content-Type': blob.type || 'audio/webm' }, body: blob });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.message ?? 'Não consegui transcrever o áudio.');
      const said = String(data.text ?? '').trim();
      if (review) { setText((t) => (t.trim() ? `${t.trim()} ${said}` : said)); input.current?.focus(); }
      else await send(said, true);
    } catch (e) {
      recorder.setError((e as Error).message);
    } finally {
      setTranscribing(false);
    }
  });
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    try { sessionStorage.setItem(key, JSON.stringify(msgs)); } catch { /* sem armazenamento: segue só na tela */ }
    end.current?.scrollIntoView({ block: 'end' });
  }, [msgs, key, busy]);

  const isMgr = can(me.user.role, 'manager');
  const agentSuggestions = isMgr
    ? ['Mande WhatsApp para os leads sem resposta há 30 dias', 'Mova para Negociação os leads em Proposta enviada parados há mais de 15 dias', 'Crie uma ligação amanhã às 10h para cada lead parado há 30 dias', 'Marque como feitas as tarefas atrasadas de hoje']
    : ['Mande WhatsApp para os meus leads sem resposta há 30 dias', 'Mova para Negociação meus leads em Proposta enviada parados há 15 dias', 'Crie uma ligação amanhã às 10h para cada lead meu parado há 30 dias', 'Marque como feitas minhas tarefas atrasadas'];
  const suggestions = mode === 'agente' ? agentSuggestions : isMgr
    ? ['Como está o faturamento deste mês comparado ao mês passado?', 'Quais produtos mais venderam nos últimos 90 dias e qual a margem?', 'Quais vendedores estão abaixo do ritmo este mês?', 'Quais leads em aberto estão parados há mais de 15 dias?']
    : ['Quais dos meus leads estão parados há mais de 7 dias?', 'Como estão minhas vendas este mês?', 'Quais clientes meus passaram do prazo de recompra?', 'O que tenho na agenda esta semana?'];

  async function send(q: string, voice = false) {
    const question = q.trim();
    if (!question || busy) return;
    const next: Msg[] = [...msgs.filter((m) => !m.error), { role: 'user', content: question, ...(voice ? { voice: true } : {}) }];
    setMsgs(next);
    setText('');
    setBusy(true);
    try {
      // Só as últimas trocas (o servidor aceita até 30 mensagens), começando por uma pergunta
      // Das propostas, só o título e a situação voltam como texto (para a IA saber o que já foi feito)
      let hist = next.slice(-MAX_TURNS).map(({ role, content, actions }) => ({
        role, content: (content + (actions ?? []).map((x) => `\n[Proposta: ${x.title} — ${STATUS_PT[x.status]}]`).join('')).slice(0, 8000),
      }));
      while (hist.length && hist[0].role !== 'user') hist = hist.slice(1);
      // Só o texto volta para a IA; as tabelas com dados sensíveis ficam só nesta tela
      const r = await api<{ reply: string; attachments?: Attachment[]; actions?: ActionCard[] }>('/leverai/chat', { method: 'POST', body: { mode, messages: hist } });
      setMsgs([...next, {
        role: 'assistant', content: r.reply,
        ...(r.attachments?.length ? { attachments: r.attachments } : {}), ...(r.actions?.length ? { actions: r.actions } : {}),
      }]);
    } catch (e) {
      setMsgs([...next, { role: 'assistant', content: (e as Error).message || 'Não foi possível responder agora.', error: true }]);
    } finally {
      setBusy(false);
      input.current?.focus();
    }
  }

  const off = status.data && !status.data.enabled;
  const voiceOn = !!status.data?.voice && canRecord();
  const updateAction = (mi: number, card: ActionCard) =>
    setMsgs((all) => all.map((m, i) => (i === mi ? { ...m, actions: m.actions?.map((x) => (x.id === card.id ? card : x)) } : m)));
  return (
    <div className="leverai">
      <div className="row between" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
        <div>
          <h1 style={{ marginBottom: '.15rem' }}>LeverAI</h1>
          <small className="muted">
            {mode === 'cacada'
              ? 'Caçada de clientes: busque negócios por tipo e cidade e veja os lugares chegando no mapa, bairro a bairro.'
              : mode === 'agente'
              ? `Peça ações: mandar WhatsApp e e-mail, mover cards, criar tarefas, atualizar leads. Ele prepara e você confirma cada uma${isMgr ? '' : ' (só nos seus leads)'}.`
              : `Pergunte sobre vendas, leads, clientes, produtos e agenda. Ele só consulta ${isMgr ? 'os dados da empresa' : 'os seus dados'} e não altera nada.`}
          </small>
        </div>
        {msgs.length > 0 && mode !== 'cacada' && <button type="button" className="secondary" onClick={() => setMsgs([])} disabled={busy}>Nova conversa</button>}
      </div>

      <div className={`ai-mode${isMgr ? ' three' : ''}`} role="radiogroup" aria-label="Modo do LeverAI">
        <button type="button" role="radio" aria-checked={mode === 'pergunta'} className={mode === 'pergunta' ? 'on' : ''} onClick={() => setMode('pergunta')} disabled={busy}>
          <b>💬 Pergunta</b><small>Só consulta os dados</small>
        </button>
        <button type="button" role="radio" aria-checked={mode === 'agente'} className={mode === 'agente' ? 'on agent' : ''} onClick={() => setMode('agente')} disabled={busy}>
          <b>⚡ Agente</b><small>Executa ações com a sua confirmação</small>
        </button>
        {isMgr && (
          <button type="button" role="radio" aria-checked={mode === 'cacada'} className={mode === 'cacada' ? 'on hunt-mode' : ''} onClick={() => setMode('cacada')} disabled={busy}>
            <b>🎯 Caçada</b><small>Prospecção ao vivo no mapa</small>
          </button>
        )}
      </div>

      {mode === 'cacada' && isMgr ? <Cacada /> : <>

      {off && <p className="card muted" role="status">O LeverAI ainda não foi ativado nesta instalação. Fale com o administrador do sistema.</p>}

      <section className="card ai-chat" aria-label="Conversa com o LeverAI">
        <div className="ai-log" aria-live="polite">
          {msgs.length === 0 && (
            <div className="ai-empty">
              <p><b>Olá, {me.user.name.split(' ')[0]}!</b> Sou o LeverAI. Posso analisar os números da {me.tenant.name} para você.</p>
              <div className="ai-suggest">
                {suggestions.map((s) => <button key={s} type="button" className="secondary" disabled={busy || !!off} onClick={() => send(s)}>{s}</button>)}
              </div>
            </div>
          )}
          {msgs.map((m, i) => (
            <div key={i} className={`ai-msg ${m.role}${m.error ? ' err' : ''}`}>
              <span className="ai-who">{m.role === 'user' ? (m.voice ? 'Você · 🎤 por voz' : 'Você') : 'LeverAI'}</span>
              <div className="ai-bubble">{m.role === 'assistant' && !m.error ? <Rich text={m.content} /> : <p>{m.content}</p>}</div>
              {m.attachments?.map((a) => <DataTable key={a.id} a={a} />)}
              {m.actions?.map((c) => <ActionCardView key={c.id} c={c} onChange={(card) => updateAction(i, card)} />)}
            </div>
          ))}
          {busy && <div className="ai-msg assistant"><span className="ai-who">LeverAI</span><div className="ai-bubble muted" role="status">Consultando os dados…</div></div>}
          <div ref={end} />
        </div>
        <form className="ai-form" onSubmit={(e) => { e.preventDefault(); send(text); }}>
          <textarea
            ref={input} rows={2} value={text} maxLength={8000} aria-label={mode === 'agente' ? 'O que você quer que o LeverAI faça' : 'Sua pergunta'}
            placeholder={mode === 'agente' ? 'Ex.: mova os leads parados há 30 dias para Perdido…' : 'Pergunte algo sobre a empresa…'}
            disabled={!!off}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(text); } }}
          />
          {voiceOn && recorder.state === 'idle' && (
            <button type="button" className="secondary ai-mic" onClick={recorder.start} disabled={busy || transcribing || !!off}
              aria-label="Falar em vez de digitar" title="Falar em vez de digitar">{transcribing ? '…' : '🎤'}</button>
          )}
          <button type="submit" disabled={busy || transcribing || !text.trim() || !!off}>{busy ? 'Aguarde…' : 'Enviar'}</button>
        </form>
        {voiceOn && (recorder.state === 'recording' || transcribing || recorder.error) && (
          <div className="ai-rec" role="status">
            {recorder.state === 'recording' && (
              <>
                <span className="ai-rec-dot" aria-hidden="true" /> Gravando {mmss(recorder.seconds)} <small className="muted">(até {mmss(MAX_REC_SECONDS)})</small>
                <button type="button" onClick={recorder.stop}>{review ? 'Parar e transcrever' : 'Parar e enviar'}</button>
                <button type="button" className="secondary" onClick={recorder.cancel}>Descartar</button>
              </>
            )}
            {transcribing && <span>Transcrevendo o áudio…</span>}
            {recorder.error && recorder.state === 'idle' && !transcribing && <span className="ai-action-error">{recorder.error}</span>}
          </div>
        )}
        {voiceOn && (
          <label className="ai-review">
            <input type="checkbox" checked={review} onChange={(e) => setReview(e.target.checked)} /> Revisar o texto do áudio antes de enviar
          </label>
        )}
      </section>
      <p className="muted" style={{ fontSize: '.78rem' }}>
        O LeverAI pode errar: confira os números importantes nas telas do sistema e a lista de cada proposta antes de confirmar. As perguntas e os números consultados são enviados ao provedor de IA (OpenAI) para gerar a resposta. Telefones, e-mails e documentos nunca são enviados: quando você pede contatos, a lista sai do sistema direto para esta tela (marcada com 🔒). Áudios gravados no 🎤 vão para a OpenAI só para virar texto e não ficam guardados; evite ditar telefones ou documentos.
      </p>
      </>}
    </div>
  );
}
