import { useState, type FormEvent } from 'react';
import { api, can, dateTimeBR, useApi, useSubmit } from '../lib/api';
import { useSession } from '../lib/session';
import { CHANNEL_INFO, type Channel, type ChannelInfo } from './Campaigns';
import { MarketingMailbox, TeamMailboxes } from './Mailboxes';
import { WaNumbers } from './WaNumbers';

/**
 * Canais: cada empresa conecta as PRÓPRIAS contas (Resend, WhatsApp da Meta, Zenvia).
 * O token é enviado uma vez, fica cifrado no servidor e nunca volta para a tela.
 */
export function Channels() {
  const { me } = useSession();
  const { data, error, reload } = useApi<ChannelInfo[]>('/channels');
  const isAdmin = can(me.user.role, 'admin');
  return (
    <div className="cp">
      <h1>Canais</h1>
      <p className="muted">
        Conecte as contas da sua empresa para enviar campanhas. As mensagens saem em nome da sua empresa e o custo de
        cada envio é cobrado direto pelo provedor. Os tokens ficam guardados cifrados e não aparecem mais depois de salvos.
      </p>
      {error && <p className="error">{error.message}</p>}
      {data?.[0] && !data[0].serverReady && (
        <div className="banner">O servidor ainda não está pronto para guardar credenciais (falta a chave de cifragem). Fale com o suporte.</div>
      )}
      {data?.[0]?.mode === 'fake' && <div className="banner">Modo de teste: os envios são simulados e não saem de verdade.</div>}
      {!isAdmin && <p className="muted">Só administradores conectam ou alteram canais.</p>}
      <WaNumbers editable={isAdmin && !!data?.[0]?.serverReady}
        extra={<div className="card wan-extra"><WaReceive />{isAdmin && <WaCalling />}</div>} />
      <h2 style={{ marginBottom: '.3rem' }}>Campanhas: e-mail e SMS</h2>
      <div className="cp-channels">
        {data?.filter((c) => c.channel !== 'whatsapp').map((c) => <ChannelCard key={c.channel} info={c} editable={isAdmin && c.serverReady} onChanged={reload} />)}
      </div>
      <MarketingMailbox />
      <TeamMailboxes />
      <AttendanceSettings canEdit={can(me.user.role, 'manager')} emailDomain={data?.find((c) => c.channel === 'email')?.settings?.fromEmail?.split('@')[1] ?? null} />
    </div>
  );
}

/** Como o Atendimento distribui as conversas e de qual e-mail os vendedores enviam. Gerente ou acima altera. */
function AttendanceSettings({ canEdit, emailDomain }: { canEdit: boolean; emailDomain: string | null }) {
  const { data, error, reload } = useApi<{ autoAssign: boolean; emailPerSeller: boolean }>('/settings/attendance');
  const save = useSubmit(async (next: { autoAssign: boolean; emailPerSeller: boolean }) => {
    await api('/settings/attendance', { method: 'PUT', body: next });
    await reload();
  });
  return (
    <section className="card cp-attendance" aria-labelledby="att-title">
      <h2 id="att-title" style={{ marginTop: 0 }}>Atendimento: distribuição e remetente</h2>
      {error && <p className="error">{error.message}</p>}
      {data && (
        <div className="stack" style={{ gap: '.9rem' }}>
          <label className="cp-toggle">
            <input type="checkbox" checked={data.autoAssign} disabled={!canEdit || save.busy} onChange={(e) => save.run({ ...data, autoAssign: e.target.checked })} />
            <span>
              <strong>Rodízio automático</strong>
              <small className="muted">
                {data.autoAssign
                  ? 'Ligado: conversa nova (WhatsApp ou e-mail) de quem ainda não é lead vai para o vendedor com menos conversas abertas.'
                  : 'Desligado: conversa nova de quem ainda não é lead fica "sem responsável" e o gestor encaminha para o vendedor.'}
                {' '}Cliente que já é lead sempre vai para o dono do lead.
              </small>
            </span>
          </label>
          <label className="cp-toggle">
            <input type="checkbox" checked={data.emailPerSeller} disabled={!canEdit || save.busy} onChange={(e) => save.run({ ...data, emailPerSeller: e.target.checked })} />
            <span>
              <strong>E-mail de cada vendedor</strong>
              <small className="muted">
                {data.emailPerSeller
                  ? `Ligado: e-mails do Atendimento e das propostas saem com o e-mail de login do vendedor${emailDomain ? ` quando ele for @${emailDomain}` : ''} (o domínio verificado da empresa); os demais saem pelo e-mail da empresa com o nome do vendedor.`
                  : 'Desligado: tudo sai pelo e-mail da empresa, com o nome do vendedor.'}
                {' '}As respostas dos clientes voltam para a Caixa de e-mail.
              </small>
            </span>
          </label>
          {!canEdit && <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>Só gerente ou administrador altera.</p>}
          {save.error && <p className="error">{save.error}</p>}
        </div>
      )}
    </section>
  );
}

const FIELDS: Record<Channel, { key: string; label: string; placeholder?: string; help?: string }[]> = {
  email: [
    { key: 'fromName', label: 'Nome do remetente', placeholder: 'Ex.: Usaplast' },
    { key: 'fromEmail', label: 'E-mail do remetente', placeholder: 'contato@suaempresa.com.br', help: 'O domínio precisa estar verificado no Resend.' },
  ],
  whatsapp: [
    { key: 'phoneNumberId', label: 'Phone number ID', placeholder: 'Ex.: 109876543210', help: 'No painel da Meta: WhatsApp → Configuração da API.' },
  ],
  sms: [
    { key: 'from', label: 'Remetente (conta Zenvia)', placeholder: 'Ex.: nome-da-conta', help: 'Identificador de remetente cadastrado na Zenvia.' },
  ],
};
const SECRET: Record<Channel, { key: string; label: string; help: string }> = {
  email: { key: 'apiKey', label: 'API key do Resend', help: 'resend.com → API Keys → Create (permissão “Sending access”).' },
  whatsapp: { key: 'accessToken', label: 'Token de acesso permanente', help: 'Meta Business → Usuários do sistema → Gerar token (whatsapp_business_messaging).' },
  sms: { key: 'apiToken', label: 'Token da API Zenvia', help: 'app.zenvia.com → Integrações → API → Tokens.' },
};

function ChannelCard({ info, editable, onChanged }: { info: ChannelInfo; editable: boolean; onChanged: () => void }) {
  const ch = info.channel;
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<Record<string, string>>({});
  const [secret, setSecret] = useState('');
  const [testTo, setTestTo] = useState('');
  const [testMsg, setTestMsg] = useState<string | null>(null);

  const startEdit = () => {
    setForm({ ...(ch === 'whatsapp' ? { defaultLanguage: 'pt_BR' } : {}), ...info.settings });
    setSecret('');
    setEditing(true);
  };
  const save = useSubmit(async () => {
    await api(`/channels/${ch}`, { method: 'PUT', body: { ...form, ...(secret.trim() ? { [SECRET[ch].key]: secret.trim() } : {}) } });
    setEditing(false);
    setSecret('');
    onChanged();
  });
  const disconnect = useSubmit(async () => {
    await api(`/channels/${ch}`, { method: 'DELETE' });
    onChanged();
  });
  const test = useSubmit(async () => {
    setTestMsg(null);
    await api(`/channels/${ch}/test`, { method: 'POST', body: { to: testTo } });
    setTestMsg(ch === 'whatsapp' ? 'Enviado! (template “hello_world” da Meta)' : 'Enviado! Confira se chegou.');
  });

  return (
    <section className="card cp-channel" aria-labelledby={`ch-${ch}`}>
      <div className="row between">
        <div className="row">
          <div className={`cp-icon cp-icon-${ch}`} aria-hidden>{CHANNEL_INFO[ch].icon}</div>
          <div>
            <h2 id={`ch-${ch}`}>{CHANNEL_INFO[ch].label}</h2>
            <small className="muted">via {CHANNEL_INFO[ch].provider}</small>
          </div>
        </div>
        {info.configured ? <span className="badge active">Conectado</span> : <span className="badge">Não conectado</span>}
      </div>

      {!editing && info.configured && (
        <dl className="cp-dl">
          {FIELDS[ch].map((f) => <div key={f.key}><dt>{f.label}</dt><dd>{info.settings[f.key]}</dd></div>)}
          <div><dt>{SECRET[ch].label}</dt><dd><code>{info.secretHint}</code></dd></div>
          {info.updatedAt && <div><dt>Atualizado</dt><dd>{dateTimeBR(info.updatedAt)}</dd></div>}
        </dl>
      )}

      {editing ? (
        <form className="stack" onSubmit={(e: FormEvent) => { e.preventDefault(); save.run(); }}>
          {FIELDS[ch].map((f) => (
            <label key={f.key}>{f.label}
              <input value={form[f.key] ?? ''} placeholder={f.placeholder} required onChange={(e) => setForm({ ...form, [f.key]: e.target.value })} />
              {f.help && <small className="muted">{f.help}</small>}
            </label>
          ))}
          <label>{SECRET[ch].label}
            <input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} required={!info.configured}
              placeholder={info.configured ? 'Deixe em branco para manter o atual' : ''} />
            <small className="muted">{SECRET[ch].help}</small>
          </label>
          {save.error && <p className="error">{save.error}</p>}
          <div className="row">
            <button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar'}</button>
            <button type="button" className="secondary" onClick={() => setEditing(false)}>Cancelar</button>
          </div>
        </form>
      ) : editable && (
        <div className="row">
          <button className={info.configured ? 'secondary' : ''} onClick={startEdit}>{info.configured ? 'Alterar' : 'Conectar'}</button>
          {info.configured && (
            <button className="secondary" disabled={disconnect.busy}
              onClick={() => confirm(`Desconectar ${CHANNEL_INFO[ch].label}? Campanhas deste canal não poderão ser enviadas.`) && disconnect.run()}>
              Desconectar
            </button>
          )}
        </div>
      )}
      {disconnect.error && <p className="error">{disconnect.error}</p>}
      {ch === 'whatsapp' && info.configured && !editing && <WaReceive />}
      {ch === 'email' && info.configured && !editing && editable && <EmailReceive />}
      {ch === 'whatsapp' && info.configured && !editing && editable && <WaCalling />}

      {!editing && editable && info.configured && (
        <form className="cp-test" onSubmit={(e: FormEvent) => { e.preventDefault(); test.run(); }}>
          <label>Enviar teste para
            <input value={testTo} onChange={(e) => setTestTo(e.target.value)} required
              placeholder={ch === 'email' ? 'voce@empresa.com.br' : '(11) 98888-7777'} inputMode={ch === 'email' ? 'email' : 'tel'} />
          </label>
          <button className="secondary" disabled={test.busy}>{test.busy ? 'Enviando…' : 'Testar'}</button>
          {test.error && <p className="error">{test.error}</p>}
          {testMsg && <p className="cp-ok">{testMsg}</p>}
        </form>
      )}
    </section>
  );
}

/** Caixa de e-mail: endereço para a empresa encaminhar o e-mail de atendimento dela. */
function EmailReceive() {
  const { data, error } = useApi<{ address: string | null }>('/email/inbox');
  const [copied, setCopied] = useState(false);
  if (error) return <p className="error">{error.message}</p>;
  if (!data) return null;
  return (
    <div className="cp-receive">
      <h3>Receber e-mails (Atendimento)</h3>
      {data.address ? <>
        <p className="muted">
          As respostas aos e-mails enviados pelo sistema já voltam para a Caixa de e-mail. Para receber também os e-mails que os
          clientes mandam direto para a empresa, configure o e-mail de atendimento (ex.: vendas@suaempresa.com.br) para
          <strong> encaminhar automaticamente</strong> para este endereço:
        </p>
        <div className="row wrap">
          <code className="cp-url" style={{ wordBreak: 'break-all' }}>{data.address}</code>
          <button type="button" className="secondary sm" onClick={() => navigator.clipboard?.writeText(data.address!).then(() => setCopied(true)).catch(() => {})}>{copied ? 'Copiado' : 'Copiar'}</button>
        </div>
        <p className="muted" style={{ fontSize: '.8rem' }}>Não divulgue este endereço: qualquer e-mail enviado para ele entra no Atendimento da empresa.</p>
      </> : (
        <p className="muted">O envio está pronto. O recebimento de e-mails ainda não foi configurado no servidor pelo suporte.</p>
      )}
    </div>
  );
}

/** Atendimento: o que falta para RECEBER mensagens (webhook da Meta apontando para o servidor). */
function WaReceive() {
  const { data } = useApi<{ webhookReady: boolean; webhookPath: string }>('/whatsapp/status');
  const [copied, setCopied] = useState(false);
  if (!data) return null;
  const url = `${location.origin}${data.webhookPath}`;
  return (
    <div className="cp-receive">
      <h3>Receber mensagens (Atendimento)</h3>
      {data.webhookReady
        ? <p className="muted">Servidor pronto. Na Meta (WhatsApp › Configuração › Webhook), use esta URL de retorno e assine o campo <code>messages</code>:</p>
        : <p className="muted">O servidor ainda não está recebendo mensagens: o suporte precisa configurar o segredo do app da Meta no servidor. Depois, use esta URL na Meta:</p>}
      <div className="row">
        <code className="cp-url">{url}</code>
        <button type="button" className="secondary sm" onClick={() => navigator.clipboard?.writeText(url).then(() => setCopied(true))}>{copied ? 'Copiado' : 'Copiar'}</button>
      </div>
    </div>
  );
}

interface CallNumber { id: string; name: string; provider: string; connected: boolean; owner_user_id: string | null; is_default: boolean }

/** Ligações pelo WhatsApp: liga/desliga num número oficial da empresa (configuração na Meta). */
function WaCalling() {
  const nums = useApi<CallNumber[]>('/whatsapp/numbers');
  const official = (nums.data ?? []).filter((n) => n.provider === 'meta' && n.connected && !n.owner_user_id);
  const [picked, setPicked] = useState<string | null>(null);
  const numberId = picked ?? official.find((n) => n.is_default)?.id ?? official[0]?.id ?? null;
  const qs = numberId ? `?numberId=${numberId}` : '';
  const { data, error, reload } = useApi<{ enabled: boolean; callback: boolean; displayNumber: string | null }>(nums.data ? `/whatsapp/calling${qs}` : null);
  const [copied, setCopied] = useState(false);
  const toggle = useSubmit(async (enabled: boolean) => {
    await api('/whatsapp/calling', { method: 'PUT', body: { enabled, ...(numberId ? { numberId } : {}) } });
    await reload();
  });
  const link = data?.displayNumber ? `https://wa.me/call/${data.displayNumber.replace(/\D/g, '')}` : null;
  const copy = async () => {
    if (!link) return;
    try { await navigator.clipboard.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* sem permissão: o link fica visível para copiar à mão */ }
  };
  return (
    <div className="cp-receive">
      <h3>Ligações pelo WhatsApp</h3>
      {official.length > 1 && (
        <label className="row" style={{ gap: '.5rem', alignItems: 'center', marginBottom: '.4rem' }}>
          <span className="muted">Número:</span>
          <select value={numberId ?? ''} onChange={(e) => setPicked(e.target.value)} aria-label="Número das ligações">
            {official.map((n) => <option key={n.id} value={n.id}>{n.name}{n.is_default ? ' (principal)' : ''}</option>)}
          </select>
        </label>
      )}
      <p className="muted">
        Com as ligações ligadas, o cliente vê o botão de ligar na conversa com a empresa e a ligação toca aqui no sistema,
        para quem cuida da conversa. A Meta só libera ligações em números com limite de mensagens de pelo menos 2.000 clientes por dia (o número de teste não precisa).
        O cliente pode levar algum tempo para ver o botão depois da mudança.
      </p>
      <p className="muted">
        Para a empresa ligar para o cliente, ele precisa autorizar antes: na conversa, use “Pedir permissão para ligar”.
        Com o retorno automático ligado, quem ligou para a empresa e não foi atendido já autoriza o retorno da ligação.
      </p>
      {error && (
        <div className="error" role="alert">
          {error.message}
          {official.length > 1 && <> Se outro número já está conectado pela Meta, escolha-o acima.</>}
        </div>
      )}
      {data && (
        <div className="row wrap" style={{ gap: '.6rem', alignItems: 'center' }}>
          <span className={`badge ${data.enabled ? 'active' : ''}`}>{data.enabled ? 'Ligações ligadas' : 'Ligações desligadas'}</span>
          {data.enabled && <span className={`badge ${data.callback ? 'active' : ''}`}>{data.callback ? 'Retorno automático ligado' : 'Retorno automático desligado'}</span>}
          <button type="button" className="secondary sm" disabled={toggle.busy} onClick={() => toggle.run(!data.enabled)}>
            {toggle.busy ? 'Salvando…' : data.enabled ? 'Desligar ligações' : 'Ligar ligações'}
          </button>
        </div>
      )}
      {data?.enabled && link && (
        <div className="row wrap" style={{ gap: '.5rem', alignItems: 'center', marginTop: '.6rem' }}>
          <span className="muted" style={{ fontSize: '.85rem' }}>Link para o cliente ligar (site, e-mail, assinatura):</span>
          <code style={{ wordBreak: 'break-all' }}>{link}</code>
          <button type="button" className="secondary sm" onClick={copy}>{copied ? 'Copiado' : 'Copiar link'}</button>
        </div>
      )}
      {toggle.error && <p className="error">{toggle.error}</p>}
    </div>
  );
}
