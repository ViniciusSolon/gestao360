import { useState, type FormEvent } from 'react';
import { api, can, dateTimeBR, useApi, useSubmit } from '../lib/api';
import { useSession } from '../lib/session';

/**
 * Caixas de e-mail próprias (IMAP + SMTP):
 *  - "Meu e-mail": cada pessoa conecta o próprio e-mail da empresa; os e-mails de clientes
 *    aparecem na Caixa de e-mail e as respostas saem por ele.
 *  - "E-mail de marketing": um por empresa, só para campanhas (respostas vão para o dono do lead).
 * A senha é testada antes de salvar, fica cifrada e nunca volta para a tela.
 */

export interface MailboxInfo {
  id: string; kind: 'seller' | 'marketing'; email: string; display_name: string;
  imap_host: string; imap_port: number; smtp_host: string; smtp_port: number; username: string;
  secret_hint: string | null; status: 'active' | 'error'; last_error: string | null; last_sync_at: string | null;
}
interface TeamRow { user_id: string; name: string; login_email: string; role: string; email: string | null; status: string | null; last_error: string | null; last_sync_at: string | null }
interface MailboxesResp { mine: MailboxInfo | null; marketing: MailboxInfo | null; team: TeamRow[] | null }

type PresetKey = 'hostinger' | 'google' | 'microsoft' | 'outro';
const PRESETS: Record<PresetKey, { label: string; imapHost: string; smtpHost: string; smtpPort: 465 | 587; help: string }> = {
  hostinger: { label: 'Hostinger', imapHost: 'imap.hostinger.com', smtpHost: 'smtp.hostinger.com', smtpPort: 465, help: 'Use a mesma senha do Webmail da Hostinger.' },
  google: {
    label: 'Google Workspace / Gmail', imapHost: 'imap.gmail.com', smtpHost: 'smtp.gmail.com', smtpPort: 465,
    help: 'O Google não aceita a senha normal: ative a verificação em duas etapas e crie uma "senha de app" (Conta Google › Segurança › Senhas de app). Cole aqui os 16 caracteres.',
  },
  microsoft: {
    label: 'Microsoft 365 / Outlook', imapHost: 'outlook.office365.com', smtpHost: 'smtp.office365.com', smtpPort: 587,
    help: 'Muitas empresas têm o acesso por senha bloqueado no Microsoft 365. Se der erro de senha, o administrador precisa liberar IMAP/SMTP para esta caixa, ou aguarde o botão "Entrar com Microsoft" (próxima fase).',
  },
  outro: { label: 'Outro provedor', imapHost: '', smtpHost: '', smtpPort: 465, help: 'Pegue os dados de IMAP e SMTP no painel do seu provedor de e-mail.' },
};
const guessPreset = (m: MailboxInfo | null): PresetKey =>
  !m ? 'hostinger'
    : (Object.keys(PRESETS) as PresetKey[]).find((k) => k !== 'outro' && PRESETS[k].imapHost === m.imap_host) ?? 'outro';

function statusBadge(m: { status: string | null; last_error?: string | null } | null) {
  if (!m?.status) return <span className="badge">Não conectado</span>;
  return m.status === 'active' ? <span className="badge active">Conectado</span> : <span className="badge lost">Com erro</span>;
}

/** Formulário de conexão (meu e-mail, de alguém da equipe, ou o de marketing). */
export function MailboxForm({ path, current, defaultName, onSaved, onCancel }: {
  path: string; current: MailboxInfo | null; defaultName: string; onSaved: () => void; onCancel?: () => void;
}) {
  const [preset, setPreset] = useState<PresetKey>(guessPreset(current));
  const [email, setEmail] = useState(current?.email ?? '');
  const [displayName, setDisplayName] = useState(current?.display_name ?? defaultName);
  const [username, setUsername] = useState(current && current.username !== current.email ? current.username : '');
  const [password, setPassword] = useState('');
  const [imapHost, setImapHost] = useState(current?.imap_host ?? PRESETS.hostinger.imapHost);
  const [smtpHost, setSmtpHost] = useState(current?.smtp_host ?? PRESETS.hostinger.smtpHost);
  const [smtpPort, setSmtpPort] = useState<465 | 587>((current?.smtp_port as 465 | 587) ?? 465);
  const [advanced, setAdvanced] = useState(preset === 'outro' || !!username);
  const pick = (k: PresetKey) => {
    setPreset(k);
    if (k !== 'outro') { setImapHost(PRESETS[k].imapHost); setSmtpHost(PRESETS[k].smtpHost); setSmtpPort(PRESETS[k].smtpPort); }
    else setAdvanced(true);
  };
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api(path, {
      method: 'PUT',
      body: {
        email, displayName, imapHost, imapPort: 993, smtpHost, smtpPort,
        ...(username.trim() ? { username: username.trim() } : {}),
        ...(password ? { password } : {}),
      },
    });
    setPassword('');
    onSaved();
  });
  return (
    <form className="stack" onSubmit={save.run} autoComplete="off">
      <label>Provedor
        <select value={preset} onChange={(e) => pick(e.target.value as PresetKey)}>
          {(Object.keys(PRESETS) as PresetKey[]).map((k) => <option key={k} value={k}>{PRESETS[k].label}</option>)}
        </select>
      </label>
      <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>{PRESETS[preset].help}</p>
      <div className="grid two">
        <label>E-mail
          <input type="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="voce@suaempresa.com.br" />
        </label>
        <label>Nome que o cliente vê
          <input required maxLength={80} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        </label>
      </div>
      <label>Senha da caixa {current?.secret_hint && <small className="muted">(salva: {current.secret_hint}; deixe em branco para manter)</small>}
        <input type="password" autoComplete="new-password" maxLength={500} required={!current} value={password} onChange={(e) => setPassword(e.target.value)} />
      </label>
      <button type="button" className="secondary sm" style={{ justifySelf: 'start' }} onClick={() => setAdvanced((v) => !v)} aria-expanded={advanced}>
        {advanced ? 'Ocultar servidores' : 'Mostrar servidores (avançado)'}
      </button>
      {advanced && (
        <div className="stack" style={{ gap: '.6rem' }}>
          <div className="grid two">
            <label>Servidor de entrada (IMAP)
              <input required value={imapHost} onChange={(e) => { setImapHost(e.target.value.trim().toLowerCase()); setPreset('outro'); }} placeholder="imap.seuprovedor.com" />
            </label>
            <label>Porta IMAP
              <input value="993 (SSL)" disabled />
            </label>
          </div>
          <div className="grid two">
            <label>Servidor de saída (SMTP)
              <input required value={smtpHost} onChange={(e) => { setSmtpHost(e.target.value.trim().toLowerCase()); setPreset('outro'); }} placeholder="smtp.seuprovedor.com" />
            </label>
            <label>Porta SMTP
              <select value={smtpPort} onChange={(e) => setSmtpPort(Number(e.target.value) as 465 | 587)}>
                <option value={465}>465 (SSL)</option>
                <option value={587}>587 (STARTTLS)</option>
              </select>
            </label>
          </div>
          <label>Usuário <small className="muted">(só se for diferente do e-mail)</small>
            <input maxLength={254} value={username} onChange={(e) => setUsername(e.target.value)} />
          </label>
        </div>
      )}
      {save.error && <p className="error" role="alert">{save.error}</p>}
      <div className="row end" style={{ gap: '.5rem' }}>
        {onCancel && <button type="button" className="secondary" onClick={onCancel}>Cancelar</button>}
        <button type="submit" disabled={save.busy}>{save.busy ? 'Testando conexão…' : current ? 'Testar e salvar' : 'Testar e conectar'}</button>
      </div>
    </form>
  );
}

interface SyncReport { ok: boolean; error: string | null; imported: number; skipped: { from: string; subject: string; reason: string }[] }
const REASON: Record<string, string> = {
  proprio: 'enviado por esta mesma caixa',
  automatico: 'newsletter, lista ou resposta automática',
  interno: 'colega da empresa (mesmo domínio)',
  repetido: 'já estava no sistema',
  remetente_invalido: 'remetente inválido',
};

/** "Ler agora": lê a caixa na hora (últimos 7 dias) e mostra o que entrou e o que foi ignorado. */
function SyncNow({ path, onDone }: { path: string; onDone: () => void }) {
  const [report, setReport] = useState<SyncReport | null>(null);
  const run = useSubmit(async () => {
    setReport(null);
    // a API só pede a leitura; o worker lê e grava o resultado (busca até ~2 minutos)
    const { requestId } = await api<{ requestId: string }>(`${path}/sync`, { method: 'POST', body: { days: 7 } });
    for (let i = 0; i < 80; i++) {
      await new Promise((ok) => setTimeout(ok, i < 10 ? 1000 : 2000));
      const r = await api<SyncReport & { done: boolean }>(`${path}/sync/${requestId}`);
      if (r.done) { setReport(r); onDone(); return; }
    }
    throw new Error('A leitura está demorando. O resultado aparece na Caixa de e-mail quando terminar.');
  });
  return (
    <div className="stack" style={{ gap: '.4rem' }}>
      <div>
        <button type="button" className="secondary sm" disabled={run.busy} onClick={() => run.run()}>
          {run.busy ? 'Lendo a caixa…' : 'Ler agora (últimos 7 dias)'}
        </button>
      </div>
      {run.error && <p className="error" style={{ margin: 0 }}>{run.error}</p>}
      {report && (
        <div className="muted" role="status" style={{ fontSize: '.85rem' }}>
          {!report.ok ? <span className="error">{report.error}</span> : <>
            <strong>{report.imported ? `${report.imported} e-mail(s) novo(s) na Caixa de e-mail.` : 'Nenhum e-mail novo.'}</strong>
            {report.skipped.length > 0 && <>
              {' '}Ignorados:
              <ul style={{ margin: '.3rem 0 0', paddingLeft: '1.1rem' }}>
                {report.skipped.slice(0, 20).map((x, i) => (
                  <li key={i}>{x.from || '(sem remetente)'}{x.subject ? ` · “${x.subject}”` : ''}: {REASON[x.reason] ?? x.reason}</li>
                ))}
              </ul>
            </>}
            {!report.imported && !report.skipped.length && ' A Caixa de entrada não tem e-mails dos últimos 7 dias. Confira se o e-mail não caiu no Spam (o sistema lê só a Caixa de entrada).'}
          </>}
        </div>
      )}
    </div>
  );
}

/** Situação de uma caixa conectada + ações. */
function MailboxSummary({ m, path, onEdit, onRemove, onSynced, busy }: {
  m: MailboxInfo; path: string; onEdit: () => void; onRemove: () => void; onSynced: () => void; busy: boolean;
}) {
  return (
    <div className="stack" style={{ gap: '.5rem' }}>
      <div className="row between wrap" style={{ gap: '.5rem' }}>
        <div>
          <strong>{m.display_name}</strong> <span className="muted">&lt;{m.email}&gt;</span>
        </div>
        {statusBadge(m)}
      </div>
      {m.status === 'error' && m.last_error && <p className="error" style={{ margin: 0 }}>{m.last_error}</p>}
      <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>
        {m.imap_host} · {m.smtp_host}:{m.smtp_port}
        {' · '}{m.last_sync_at ? `lido em ${dateTimeBR(m.last_sync_at)}` : 'primeira leitura em até 1 minuto'}
      </p>
      <div className="row" style={{ gap: '.5rem' }}>
        <button type="button" className="secondary sm" onClick={onEdit}>Alterar</button>
        <button type="button" className="secondary sm" disabled={busy} onClick={onRemove}>Desconectar</button>
      </div>
      <SyncNow path={path} onDone={onSynced} />
    </div>
  );
}

/** Cartão de uma caixa (conectada → resumo; senão → formulário). */
export function MailboxCard({ title, intro, path, current, defaultName, onChanged, confirmText }: {
  title: string; intro: string; path: string; current: MailboxInfo | null; defaultName: string; onChanged: () => void; confirmText: string;
}) {
  const [editing, setEditing] = useState(false);
  const remove = useSubmit(async () => {
    if (!window.confirm(confirmText)) return;
    await api(path, { method: 'DELETE' });
    onChanged();
  });
  return (
    <section className="card stack" aria-label={title}>
      <h2 style={{ margin: 0 }}>{title}</h2>
      <p className="muted" style={{ margin: 0 }}>{intro}</p>
      {current && !editing
        ? <MailboxSummary m={current} path={path} onEdit={() => setEditing(true)} onRemove={() => remove.run()} onSynced={onChanged} busy={remove.busy} />
        : <MailboxForm path={path} current={current} defaultName={defaultName}
            onSaved={() => { setEditing(false); onChanged(); }} onCancel={current ? () => setEditing(false) : undefined} />}
      {remove.error && <p className="error">{remove.error}</p>}
    </section>
  );
}

/**
 * "Login" da Caixa de e-mail: quem ainda não conectou o próprio e-mail vê esta tela no lugar
 * da caixa. Gerente pode seguir sem conectar (para acompanhar as conversas da equipe).
 */
export function MailLogin({ onConnected, onSkip }: { onConnected: () => void; onSkip?: () => void }) {
  const { me } = useSession();
  return (
    <div className="mail-login">
      <div className="card stack mail-login-card">
        <div className="inbox-icon mail" aria-hidden>✉</div>
        <h1 style={{ margin: 0 }}>Entre com o seu e-mail da empresa</h1>
        <p className="muted" style={{ margin: 0 }}>
          Os e-mails de clientes que chegarem nele aparecem aqui, ligados ao lead, e as suas respostas saem por ele
          (com cópia na pasta Enviados). Só você vê a sua caixa; a senha é testada e guardada cifrada.
        </p>
        <MailboxForm path="/mailboxes/me" current={null} defaultName={me.user.name} onSaved={onConnected} />
        {onSkip && (
          <button type="button" className="secondary sm" style={{ justifySelf: 'center' }} onClick={onSkip}>
            Ver as conversas da equipe sem conectar
          </button>
        )}
      </div>
    </div>
  );
}

/** Conta conectada (cabeçalho da Caixa de e-mail): e-mail, "Sair" e os detalhes (ler agora, alterar senha). */
export function MailAccount({ mine, onChanged }: { mine: MailboxInfo; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const logout = useSubmit(async () => {
    if (!window.confirm(`Sair do e-mail ${mine.email}? As conversas já recebidas continuam aqui; e-mails novos param de chegar até você entrar de novo.`)) return;
    await api('/mailboxes/me', { method: 'DELETE' });
    onChanged();
  });
  return (
    <div className="mail-account">
      <button type="button" className={`badge ${mine.status === 'active' ? 'active' : 'lost'} mail-account-email`} onClick={() => setOpen(true)}
        title={mine.status === 'active' ? 'Detalhes da conta' : mine.last_error ?? 'Com erro'}>
        {mine.status === 'active' ? mine.email : `${mine.email} · com erro`}
      </button>
      <button type="button" className="secondary sm" disabled={logout.busy} onClick={() => logout.run()}>Sair do e-mail</button>
      {logout.error && <span className="error">{logout.error}</span>}
      {open && (
        <div className="modal-bg" role="dialog" aria-modal="true" aria-label="Minha conta de e-mail" onClick={() => setOpen(false)}>
          <div className="card modal stack" onClick={(e) => e.stopPropagation()}>
            <div className="row between"><strong>Minha conta de e-mail</strong><button type="button" className="secondary sm" onClick={() => setOpen(false)}>Fechar</button></div>
            <MailboxCard
              title="Minha caixa" path="/mailboxes/me" current={mine} defaultName={mine.display_name} onChanged={() => { onChanged(); }}
              intro="Só você vê esta caixa. O sistema lê a Caixa de entrada a cada minuto e ignora newsletters, respostas automáticas e colegas."
              confirmText="Sair do seu e-mail? As conversas já recebidas continuam aqui."
            />
          </div>
        </div>
      )}
    </div>
  );
}

/** E-mail da equipe (gerente): quem já entrou com o próprio e-mail; dá para conectar por alguém. */
export function TeamMailboxes() {
  const { me } = useSession();
  const { data, error, reload } = useApi<MailboxesResp>(can(me.user.role, 'manager') ? '/mailboxes' : null);
  const [forUser, setForUser] = useState<TeamRow | null>(null);
  if (!can(me.user.role, 'manager')) return null;
  return (
    <section className="card stack" aria-label="E-mail da equipe" style={{ marginTop: '1rem' }}>
      <h2 style={{ margin: 0 }}>E-mail da equipe</h2>
      <p className="muted" style={{ margin: 0 }}>Cada pessoa entra com o próprio e-mail na Caixa de e-mail. Aqui você vê quem já entrou e pode conectar por alguém (vai precisar da senha da caixa).</p>
      {error && <p className="error">{error.message}</p>}
      {data?.team && (
        <div className="table-scroll">
          <table>
            <thead><tr><th>Pessoa</th><th>E-mail conectado</th><th>Situação</th><th /></tr></thead>
            <tbody>
              {data.team.map((u) => (
                <tr key={u.user_id}>
                  <td>{u.name}</td>
                  <td>{u.email ?? <span className="muted">—</span>}{u.status === 'error' && u.last_error && <div className="error" style={{ fontSize: '.8rem' }}>{u.last_error}</div>}</td>
                  <td>{statusBadge(u)}</td>
                  <td>{u.user_id !== me.user.id && <button type="button" className="secondary sm" onClick={() => setForUser(u)}>{u.email ? 'Alterar' : 'Conectar'}</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {forUser && (
        <div className="modal-bg" role="dialog" aria-modal="true" aria-label={`E-mail de ${forUser.name}`} onClick={() => setForUser(null)}>
          <div className="card modal stack" onClick={(e) => e.stopPropagation()}>
            <strong>E-mail de {forUser.name}</strong>
            <MailboxForm path={`/mailboxes/users/${forUser.user_id}`} current={null} defaultName={forUser.name}
              onSaved={() => { setForUser(null); reload(); }} onCancel={() => setForUser(null)} />
          </div>
        </div>
      )}
    </section>
  );
}

/** Cartão do e-mail de marketing (Marketing › Canais). */
export function MarketingMailbox() {
  const { me } = useSession();
  const { data, error, reload } = useApi<MailboxesResp>('/mailboxes');
  if (!can(me.user.role, 'manager')) return null;
  return (
    <div style={{ marginTop: '1rem' }}>
      {error && <p className="error">{error.message}</p>}
      {data && (
        <MailboxCard
          title="E-mail de marketing" path="/mailboxes/marketing" current={data.marketing} defaultName="Marketing" onChanged={reload}
          intro="Caixa usada só pelas campanhas (ex.: marketing@suaempresa.com.br). As respostas dos clientes caem nela e vão para o dono do lead (ou para o rodízio, se não for lead). Se for do mesmo domínio do e-mail da Resend acima, as campanhas saem com este endereço."
          confirmText="Desconectar o e-mail de marketing? As respostas das próximas campanhas voltam para o e-mail da empresa."
        />
      )}
    </div>
  );
}
