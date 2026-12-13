import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, can, useApi } from '../lib/api';
import { useSession } from '../lib/session';

/**
 * LeverAI: chat com o assistente que consulta os dados da empresa (só leitura, com as
 * permissões de quem pergunta). A conversa fica só neste navegador (sessionStorage).
 */
interface Msg { role: 'user' | 'assistant'; content: string; error?: boolean }

const MAX_TURNS = 30;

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
  const status = useApi<{ enabled: boolean }>('/leverai/status');
  const [msgs, setMsgs] = useState<Msg[]>(() => {
    try { return JSON.parse(sessionStorage.getItem(key) ?? '[]'); } catch { return []; }
  });
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    try { sessionStorage.setItem(key, JSON.stringify(msgs)); } catch { /* sem armazenamento: segue só na tela */ }
    end.current?.scrollIntoView({ block: 'end' });
  }, [msgs, key, busy]);

  const isMgr = can(me.user.role, 'manager');
  const suggestions = isMgr
    ? ['Como está o faturamento deste mês comparado ao mês passado?', 'Quais produtos mais venderam nos últimos 90 dias e qual a margem?', 'Quais vendedores estão abaixo do ritmo este mês?', 'Quais leads em aberto estão parados há mais de 15 dias?']
    : ['Quais dos meus leads estão parados há mais de 7 dias?', 'Como estão minhas vendas este mês?', 'Quais clientes meus passaram do prazo de recompra?', 'O que tenho na agenda esta semana?'];

  async function send(q: string) {
    const question = q.trim();
    if (!question || busy) return;
    const next: Msg[] = [...msgs.filter((m) => !m.error), { role: 'user', content: question }];
    setMsgs(next);
    setText('');
    setBusy(true);
    try {
      // Só as últimas trocas (o servidor aceita até 30 mensagens), começando por uma pergunta
      let hist = next.slice(-MAX_TURNS).map(({ role, content }) => ({ role, content: content.slice(0, 8000) }));
      while (hist.length && hist[0].role !== 'user') hist = hist.slice(1);
      const r = await api<{ reply: string }>('/leverai/chat', { method: 'POST', body: { messages: hist } });
      setMsgs([...next, { role: 'assistant', content: r.reply }]);
    } catch (e) {
      setMsgs([...next, { role: 'assistant', content: (e as Error).message || 'Não foi possível responder agora.', error: true }]);
    } finally {
      setBusy(false);
      input.current?.focus();
    }
  }

  const off = status.data && !status.data.enabled;
  return (
    <div className="leverai">
      <div className="row between" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
        <div>
          <h1 style={{ marginBottom: '.15rem' }}>LeverAI</h1>
          <small className="muted">
            Pergunte sobre vendas, leads, clientes, produtos e agenda. Ele só consulta {isMgr ? 'os dados da empresa' : 'os seus dados'} e não altera nada.
          </small>
        </div>
        {msgs.length > 0 && <button type="button" className="secondary" onClick={() => setMsgs([])} disabled={busy}>Nova conversa</button>}
      </div>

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
              <span className="ai-who">{m.role === 'user' ? 'Você' : 'LeverAI'}</span>
              <div className="ai-bubble">{m.role === 'assistant' && !m.error ? <Rich text={m.content} /> : <p>{m.content}</p>}</div>
            </div>
          ))}
          {busy && <div className="ai-msg assistant"><span className="ai-who">LeverAI</span><div className="ai-bubble muted" role="status">Consultando os dados…</div></div>}
          <div ref={end} />
        </div>
        <form className="ai-form" onSubmit={(e) => { e.preventDefault(); send(text); }}>
          <textarea
            ref={input} rows={2} value={text} maxLength={8000} aria-label="Sua pergunta" placeholder="Pergunte algo sobre a empresa…"
            disabled={!!off}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(text); } }}
          />
          <button type="submit" disabled={busy || !text.trim() || !!off}>{busy ? 'Aguarde…' : 'Enviar'}</button>
        </form>
      </section>
      <p className="muted" style={{ fontSize: '.78rem' }}>
        O LeverAI pode errar: confira os números importantes nas telas do sistema. As perguntas e os dados consultados são enviados ao provedor de IA (Anthropic) para gerar a resposta; e-mails, telefones e documentos não são enviados.
      </p>
    </div>
  );
}
