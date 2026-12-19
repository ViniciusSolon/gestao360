import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, dateTimeBR, useApi, useSubmit } from '../lib/api';
import { useSession } from '../lib/session';
import { loadFacebookSdk, runEmbeddedSignup, type MetaSignupConfig } from '../lib/metaSignup';

/** Número de WhatsApp da empresa (sem o token, que nunca volta para a tela). */
export interface WaNumber {
  id: string;
  name: string;
  label: string | null;
  provider: 'meta' | 'evolution';
  connection: 'manual' | 'embedded' | 'coexistence' | 'unofficial';
  phone_number_id: string | null;
  waba_id: string | null;
  default_language: string;
  secret_hint: string | null;
  connected: boolean;
  is_default: boolean;
  display_phone: string | null;
  verified_name: string | null;
  quality: 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN' | null;
  checked_at: string | null;
  check_error: string | null;
  conversations: number;
  updated_at: string;
  /** Só na conexão não oficial (QR Code). */
  evo_state: 'qr' | 'connecting' | 'open' | 'close' | null;
  risk_accepted_at: string | null;
}

const QUALITY: Record<string, { label: string; cls: string; help: string }> = {
  GREEN: { label: 'Estável', cls: 'wan-q-green', help: 'Qualidade alta na Meta' },
  YELLOW: { label: 'Atenção', cls: 'wan-q-yellow', help: 'Qualidade média: clientes estão bloqueando ou denunciando' },
  RED: { label: 'Crítico', cls: 'wan-q-red', help: 'Qualidade baixa: risco de limite de envios' },
  UNKNOWN: { label: 'Sem avaliação', cls: '', help: 'A Meta ainda não avaliou este número' },
};
const CONNECTION: Record<WaNumber['connection'], string> = {
  manual: 'Cloud API (ID + token)',
  embedded: 'Conectado com a Meta',
  coexistence: 'WhatsApp Business App (QR)',
  unofficial: 'QR Code (não oficial)',
};

export const fmtWaPhone = (d: string | null) => {
  if (!d) return null;
  const x = d.replace(/\D/g, '');
  if (x.startsWith('55') && (x.length === 12 || x.length === 13)) {
    const ddd = x.slice(2, 4);
    const n = x.slice(4);
    return `+55 (${ddd}) ${n.slice(0, n.length - 4)}-${n.slice(-4)}`;
  }
  return `+${x}`;
};

/** “Canais de atendimento”: um cartão por número de WhatsApp + “Novo canal”. */
export function WaNumbers({ editable, extra }: { editable: boolean; extra?: ReactNode }) {
  const { data, error, reload } = useApi<WaNumber[]>('/whatsapp/numbers');
  const [adding, setAdding] = useState(false);
  return (
    <section className="wan" aria-labelledby="wan-title">
      <div className="row between wrap" style={{ gap: '.5rem' }}>
        <div>
          <h2 id="wan-title" style={{ margin: 0 }}>Canais de atendimento (WhatsApp)</h2>
          <small className="muted">Cada número tem as próprias conversas; a resposta sai pelo mesmo número. O principal é usado nas campanhas e no LeverAI.</small>
        </div>
        {editable && <button onClick={() => setAdding(true)}>+ Novo canal</button>}
      </div>
      {error && <p className="error">{error.message}</p>}
      {data && data.length === 0 && (
        <div className="card wan-empty">
          <p style={{ margin: 0 }}>Nenhum número de WhatsApp conectado.</p>
          {editable ? <small className="muted">Clique em “Novo canal” para conectar o primeiro.</small> : <small className="muted">Peça a um administrador para conectar.</small>}
        </div>
      )}
      <div className="wan-grid">
        {data?.map((n) => <NumberCard key={n.id} n={n} editable={editable} onChanged={reload} />)}
      </div>
      {data?.some((n) => n.connected) && extra}
      {adding && <NewChannel onClose={() => setAdding(false)} onCreated={() => { setAdding(false); reload(); }} />}
    </section>
  );
}

function NumberCard({ n, editable, onChanged }: { n: WaNumber; editable: boolean; onChanged: () => void }) {
  const [mode, setMode] = useState<null | 'edit' | 'test' | 'qr'>(null);
  const evo = n.provider === 'evolution';
  const [label, setLabel] = useState(n.label ?? '');
  const [token, setToken] = useState('');
  const [waba, setWaba] = useState(n.waba_id ?? '');
  const [testTo, setTestTo] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const q = QUALITY[n.quality ?? 'UNKNOWN'] ?? QUALITY.UNKNOWN;
  const act = useSubmit(async (path: string, method?: string, body?: unknown) => {
    setMsg(null);
    await api(`/whatsapp/numbers/${n.id}${path}`, { method: method ?? 'POST', body });
    onChanged();
  });
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api(`/whatsapp/numbers/${n.id}`, { method: 'PATCH', body: {
      label: label.trim() || null, ...(token.trim() ? { accessToken: token.trim() } : {}),
      ...(n.connection === 'manual' ? { wabaId: waba.trim() || null } : {}),
    } });
    setMode(null);
    setToken('');
    onChanged();
  });
  const test = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    setMsg(null);
    await api(`/whatsapp/numbers/${n.id}/test`, { method: 'POST', body: { to: testTo } });
    setMsg('Enviado! (modelo “hello_world” da Meta)');
  });
  const err = act.error ?? save.error ?? test.error;
  return (
    <article className={`card wan-card${n.connected ? '' : ' off'}`} aria-label={`WhatsApp ${n.name}`}>
      <div className="row between" style={{ alignItems: 'flex-start' }}>
        <div className="row" style={{ gap: '.6rem', alignItems: 'flex-start' }}>
          <div className="cp-icon cp-icon-whatsapp" aria-hidden>🟢</div>
          <div style={{ minWidth: 0 }}>
            <strong className="wan-name">{n.name}</strong>
            <small className="muted wan-sub">
              {[fmtWaPhone(n.display_phone), n.verified_name].filter(Boolean).join(' · ') || (evo ? (n.connected ? 'Conectado por QR Code' : 'Aguardando a leitura do QR Code') : `ID ${n.phone_number_id}`)}
            </small>
          </div>
        </div>
        {n.is_default && <span className="badge wan-default">Principal</span>}
      </div>
      <div className="row wrap wan-badges">
        <span className={`badge ${n.connected ? 'active' : 'lost'}`}>{n.connected ? 'Conectado' : 'Desconectado'}</span>
        {n.connected && !evo && <span className={`badge ${q.cls}`} title={q.help}>{q.label}</span>}
        {evo
          ? <span className="badge lost" title="Fora da API oficial: o WhatsApp pode bloquear o número">Não oficial · QR Code</span>
          : <span className="badge draft">Meta · {CONNECTION[n.connection]}</span>}
      </div>
      <dl className="wan-dl">
        {n.phone_number_id && <div><dt>ID do número</dt><dd>{n.phone_number_id}</dd></div>}
        {n.waba_id && <div><dt>Conta (WABA)</dt><dd>{n.waba_id}</dd></div>}
        {evo && n.risk_accepted_at && <div><dt>Risco aceito</dt><dd>{dateTimeBR(n.risk_accepted_at)}</dd></div>}
        {n.secret_hint && n.connected && !evo && <div><dt>Token</dt><dd><code>{n.secret_hint}</code></dd></div>}
        <div><dt>Conversas</dt><dd>{n.conversations}</dd></div>
        {n.checked_at && <div><dt>Conferido</dt><dd>{dateTimeBR(n.checked_at)}</dd></div>}
      </dl>
      {n.check_error && <p className="error" style={{ fontSize: '.85rem' }}>{evo ? n.check_error : `A Meta recusou a conferência: ${n.check_error}`}</p>}
      {evo && n.connected && <small className="muted">Só texto: sem modelos, campanhas, mídia nem ligações. O celular precisa ficar ligado e com internet.</small>}
      {mode === 'qr' && <QrStep numberId={n.id} onDone={() => { setMode(null); onChanged(); }} onCancel={() => { setMode(null); onChanged(); }} />}

      {mode === 'edit' && (
        <form className="stack wan-form" onSubmit={save.run}>
          <label>Nome do canal<input maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Ex.: Vendas, Suporte" /></label>
          {n.connection === 'manual' && (
            <label>ID da conta do WhatsApp (WABA) — opcional
              <input inputMode="numeric" pattern="\d{5,30}" value={waba} onChange={(e) => setWaba(e.target.value)} placeholder="Para sincronizar os modelos da Meta" />
            </label>
          )}
          {!evo && (
            <label>{n.connected ? 'Token novo (opcional)' : 'Token de acesso permanente'}
              <input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} required={!n.connected}
                placeholder={n.connected ? 'Deixe em branco para manter o atual' : ''} />
            </label>
          )}
          <div className="row">
            <button disabled={save.busy}>{save.busy ? 'Salvando…' : n.connected || evo ? 'Salvar' : 'Reconectar'}</button>
            <button type="button" className="secondary" onClick={() => setMode(null)}>Cancelar</button>
          </div>
        </form>
      )}
      {mode === 'test' && (
        <form className="cp-test" onSubmit={test.run}>
          <label>Enviar teste para<input value={testTo} onChange={(e) => setTestTo(e.target.value)} required inputMode="tel" placeholder="(11) 98888-7777" /></label>
          <button className="secondary" disabled={test.busy}>{test.busy ? 'Enviando…' : 'Enviar'}</button>
        </form>
      )}

      {editable && !mode && (
        <div className="row wrap wan-actions">
          {n.connected ? (
            <>
              {!evo && <button className="secondary sm" onClick={() => setMode('test')}>Testar</button>}
              <button className="secondary sm" disabled={act.busy} onClick={() => act.run('/check')}>{evo ? 'Conferir conexão' : 'Conferir na Meta'}</button>
              <button className="secondary sm" onClick={() => setMode('edit')}>Editar</button>
              {!n.is_default && !evo && <button className="secondary sm" disabled={act.busy} onClick={() => act.run('/default')}>Tornar principal</button>}
              <button className="secondary sm" disabled={act.busy}
                onClick={() => confirm(`Desconectar ${n.name}? As conversas ficam guardadas, mas não dá para responder por este número até reconectar.`) && act.run('/disconnect')}>
                Desconectar
              </button>
            </>
          ) : (
            <>
              {evo
                ? <button className="sm" onClick={() => setMode('qr')}>Gerar QR Code</button>
                : <button className="sm" onClick={() => setMode('edit')}>Reconectar</button>}
              {evo && <button className="secondary sm" onClick={() => setMode('edit')}>Editar</button>}
              {n.conversations === 0 && (
                <button className="secondary sm" disabled={act.busy} onClick={() => confirm(`Remover ${n.name} da lista?`) && act.run('', 'DELETE')}>Remover</button>
              )}
            </>
          )}
        </div>
      )}
      {err && <p className="error">{err}</p>}
      {msg && <p className="cp-ok">{msg}</p>}
    </article>
  );
}

type Kind = 'cloud' | 'meta' | 'coexistence' | 'unofficial';
const KINDS: { kind: Kind; title: string; desc: string; tag?: string; disabled?: string }[] = [
  { kind: 'cloud', title: 'WhatsApp Cloud API', desc: 'API oficial da Meta. Cole o ID do número e o token permanente do painel da Meta.', tag: 'Recomendado' },
  { kind: 'meta', title: 'Conectar com a Meta', desc: 'Entre com sua conta do Facebook e escolha o número, sem copiar token.', tag: 'Mais fácil' },
  { kind: 'coexistence', title: 'WhatsApp Business App (QR Code)', desc: 'Use o número que já está no app WhatsApp Business do celular, ao mesmo tempo que no sistema.' },
  { kind: 'unofficial', title: 'API não oficial (QR Code)', desc: 'Conexão por QR sem a Meta, como no WhatsApp Web. Só texto, e o número pode ser bloqueado pelo WhatsApp.', tag: 'Não recomendado' },
];

/** Mostra o QR Code e pergunta de novo a cada 3 s até o celular conectar. */
function QrStep({ numberId, onDone, onCancel }: { numberId: string; onDone: () => void; onCancel: () => void }) {
  const [st, setSt] = useState<{ state: string; qr: string | null; pairingCode: string | null } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const r = await api<{ state: string; qr: string | null; pairingCode: string | null }>(`/whatsapp/numbers/${numberId}/qr`);
        if (!alive) return;
        setErr(null);
        setSt(r);
        if (r.state === 'open') { onDone(); return; }
      } catch (e) {
        if (!alive) return;
        setErr((e as Error).message);
      }
      timer = setTimeout(tick, 3000);
    };
    tick();
    return () => { alive = false; clearTimeout(timer); };
  }, [numberId]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="stack wan-qr" aria-live="polite">
      <ol className="muted wan-steps">
        <li>No celular, abra o WhatsApp do número que vai usar.</li>
        <li>Toque em <em>Aparelhos conectados</em> → <em>Conectar um aparelho</em>.</li>
        <li>Aponte a câmera para o QR Code abaixo.</li>
      </ol>
      <div className="wan-qr-box">
        {st?.qr ? <img src={st.qr} alt="QR Code para conectar o WhatsApp" width={240} height={240} />
          : <span className="muted">{err ? 'Sem QR Code' : st?.state === 'connecting' ? 'Conectando…' : 'Gerando o QR Code…'}</span>}
      </div>
      {st?.pairingCode && <small className="muted">Ou use o código: <code>{st.pairingCode}</code></small>}
      <small className="muted">O QR Code muda sozinho a cada poucos segundos. Esta tela fecha quando conectar.</small>
      {err && <p className="error" role="alert">{err}</p>}
      <div className="row"><button type="button" className="secondary" onClick={onCancel}>Fechar</button></div>
    </div>
  );
}

/** Conexão não oficial: termo de risco (só o dono aceita) e depois o QR Code. */
function UnofficialConnect({ onBack, onCreated }: { onBack: () => void; onCreated: () => void }) {
  const { me } = useSession();
  const owner = me.user.role === 'owner';
  const [label, setLabel] = useState('');
  const [accept, setAccept] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const go = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    const n = await api<WaNumber>('/whatsapp/numbers/unofficial', { method: 'POST', body: { label: label.trim() || null, acceptRisk: true } });
    setCreated(n.id);
  });
  if (created) {
    return (
      <div className="stack">
        <strong>Leia o QR Code com o celular</strong>
        <QrStep numberId={created} onDone={onCreated} onCancel={onCreated} />
      </div>
    );
  }
  return (
    <form className="stack" onSubmit={go.run}>
      <button type="button" className="link-btn" onClick={onBack} style={{ alignSelf: 'flex-start' }}>← Outras formas de conectar</button>
      <strong>API não oficial (QR Code)</strong>
      <div className="wan-risk" role="note">
        <strong>Antes de continuar, leia:</strong>
        <ul>
          <li>Esta conexão não usa a API oficial da Meta. Ela imita o WhatsApp Web e vai contra os termos de uso do WhatsApp.</li>
          <li><strong>O WhatsApp pode bloquear o número a qualquer momento</strong>, sem aviso e sem recurso. Não use o número principal da empresa.</li>
          <li>O celular precisa ficar ligado e com internet. Se ele sair de “Aparelhos conectados”, o canal cai.</li>
          <li>Só texto: sem modelos aprovados, campanhas, mídia nem ligações.</li>
          <li>A Lever não se responsabiliza por bloqueios. O aceite fica registrado com seu nome, data e hora.</li>
        </ul>
      </div>
      <label>Nome do canal (opcional)<input maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Ex.: Vendas, Suporte" /></label>
      {owner ? (
        <label className="row nowrap" style={{ gap: '.5rem', alignItems: 'flex-start' }}>
          <input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} style={{ width: 'auto', marginTop: '.2rem' }} />
          <span>Sou o dono da empresa, entendo e aceito os riscos</span>
        </label>
      ) : (
        <p className="muted" role="status">Só o dono da empresa pode aceitar o risco e conectar este tipo de número.</p>
      )}
      {go.error && <p className="error" role="alert">{go.error}</p>}
      <div className="row">
        <button disabled={!owner || !accept || go.busy}>{go.busy ? 'Preparando…' : 'Aceitar e gerar QR Code'}</button>
      </div>
    </form>
  );
}

/** Conecta pela janela da Meta (cadastro incorporado) — número novo na Cloud API ou o do app do celular. */
function MetaConnect({ cfg, coexistence, onBack, onCreated }: { cfg: MetaSignupConfig; coexistence: boolean; onBack: () => void; onCreated: () => void }) {
  const [fb, setFb] = useState<any>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [warning, setWarning] = useState<string | null>(null);
  useEffect(() => {
    // carrega antes do clique: o navegador só deixa abrir a janela da Meta direto no clique
    loadFacebookSdk(cfg.appId!, cfg.graphVersion).then(setFb, (e: Error) => setLoadErr(e.message));
  }, [cfg.appId, cfg.graphVersion]);
  const go = useSubmit(async () => {
    setWarning(null);
    const r = await runEmbeddedSignup(fb, cfg.configId!, coexistence);
    const n = await api<{ warning: string | null }>('/whatsapp/numbers/meta', { method: 'POST', body: { ...r, coexistence, label: label.trim() || null } });
    if (n.warning) setWarning(n.warning);
    else onCreated();
  });
  return (
    <div className="stack">
      <button type="button" className="link-btn" onClick={onBack} style={{ alignSelf: 'flex-start' }}>← Outras formas de conectar</button>
      <strong>{coexistence ? 'WhatsApp Business App (QR Code)' : 'Conectar com a Meta'}</strong>
      {coexistence ? (
        <ol className="muted wan-steps">
          <li>Clique no botão abaixo e entre com o Facebook do dono da empresa.</li>
          <li>Escolha <em>conectar o app WhatsApp Business</em> e informe o número.</li>
          <li>No celular, o WhatsApp Business mostra um QR Code ou um aviso: confirme.</li>
          <li>Pronto: as conversas novas aparecem no celular e na Lever ao mesmo tempo.</li>
        </ol>
      ) : (
        <ol className="muted wan-steps">
          <li>Clique no botão abaixo e entre com o Facebook do dono da empresa.</li>
          <li>Escolha (ou crie) o portfólio da empresa e a conta do WhatsApp.</li>
          <li>Escolha o número e confirme o código que chega por SMS ou ligação.</li>
          <li>A Lever ativa o número sozinha. Não precisa copiar nenhum token.</li>
        </ol>
      )}
      {coexistence && <small className="muted">O número precisa estar no app WhatsApp Business (não o comum), atualizado, e em uso há alguns dias.</small>}
      <label>Nome do canal (opcional)<input maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Ex.: Vendas, Suporte" /></label>
      {loadErr && <p className="error" role="alert">{loadErr}</p>}
      {go.error && <p className="error" role="alert">{go.error}</p>}
      {warning && (
        <div className="stack">
          <p className="error" role="alert">O número foi salvo, mas: {warning}</p>
          <button type="button" className="secondary" onClick={onCreated}>Fechar</button>
        </div>
      )}
      {!warning && (
        <div className="row">
          <button type="button" disabled={!fb || go.busy} onClick={() => go.run()}>
            {go.busy ? 'Aguardando a Meta…' : !fb && !loadErr ? 'Carregando…' : 'Abrir janela da Meta'}
          </button>
        </div>
      )}
    </div>
  );
}

/** “Novo canal”: Cloud API (ID + token), Conectar com a Meta e app do celular (coexistência). */
function NewChannel({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [kind, setKind] = useState<Kind | null>(null);
  const meta = useApi<MetaSignupConfig>('/whatsapp/meta-signup');
  const metaOff = meta.data && !meta.data.ready ? 'Indisponível no servidor' : !meta.data ? 'Carregando…' : null;
  const [f, setF] = useState({ label: '', phoneNumberId: '', accessToken: '', defaultLanguage: 'pt_BR' });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api('/whatsapp/numbers', { method: 'POST', body: { ...f, label: f.label.trim() || null, phoneNumberId: f.phoneNumberId.trim(), accessToken: f.accessToken.trim() } });
    onCreated();
  });
  return (
    <div className="modal-bg" role="presentation" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="card modal stack" role="dialog" aria-modal="true" aria-label="Novo canal" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
        <div className="row between"><strong>Novo canal</strong><button type="button" className="icon-btn" aria-label="Fechar" onClick={onClose}>✕</button></div>
        {(kind === 'meta' || kind === 'coexistence') && meta.data?.ready ? (
          <MetaConnect cfg={meta.data} coexistence={kind === 'coexistence'} onBack={() => setKind(null)} onCreated={onCreated} />
        ) : kind === 'unofficial' && meta.data?.unofficialReady ? (
          <UnofficialConnect onBack={() => setKind(null)} onCreated={onCreated} />
        ) : kind !== 'cloud' ? (
          <div className="wan-kinds" role="list">
            {KINDS.map((k) => {
              const off = k.disabled ?? (k.kind === 'meta' || k.kind === 'coexistence' ? metaOff
                : k.kind === 'unofficial' ? (!meta.data ? 'Carregando…' : meta.data.unofficialReady ? null : 'Não ativada no servidor') : null);
              return (
              <button key={k.kind} type="button" role="listitem" className="wan-kind" disabled={!!off} onClick={() => setKind(k.kind)}>
                <span className="row between" style={{ gap: '.5rem' }}>
                  <strong>{k.title}</strong>
                  {k.tag && !off && <span className={`badge ${k.kind === 'unofficial' ? 'lost' : 'active'}`}>{k.tag}</span>}
                  {off && <span className={`badge ${k.kind === 'unofficial' ? 'lost' : 'past_due'}`}>{off}</span>}
                </span>
                <small className="muted">{k.desc}</small>
              </button>
              );
            })}
          </div>
        ) : (
          <form className="stack" onSubmit={save.run}>
            <button type="button" className="link-btn" onClick={() => setKind(null)} style={{ alignSelf: 'flex-start' }}>← Outras formas de conectar</button>
            <label>Nome do canal<input autoFocus maxLength={60} value={f.label} onChange={set('label')} placeholder="Ex.: Vendas, Suporte, Filial SP" /></label>
            <label>ID do número (Phone number ID)
              <input required inputMode="numeric" pattern="\d{5,30}" value={f.phoneNumberId} onChange={set('phoneNumberId')} placeholder="Ex.: 109876543210" />
              <small className="muted">No painel da Meta: WhatsApp → Configuração da API.</small>
            </label>
            <label>Token de acesso permanente
              <input required type="password" autoComplete="off" minLength={8} value={f.accessToken} onChange={set('accessToken')} />
              <small className="muted">Meta Business → Usuários do sistema → Gerar token (whatsapp_business_messaging). Fica cifrado e não aparece mais.</small>
            </label>
            <label>Idioma dos modelos<input value={f.defaultLanguage} onChange={set('defaultLanguage')} pattern="[a-z]{2}(_[A-Z]{2})?" /></label>
            {save.error && <p className="error">{save.error}</p>}
            <div className="row">
              <button disabled={save.busy}>{save.busy ? 'Conectando…' : 'Conectar'}</button>
              <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
