import { Fragment, useEffect, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, brl, useApi, useSubmit } from '../../lib/api';
import { dayBR } from '../receitas';
import { RiskBadge, type RiskLevel, type RiskView } from '../risco';

/**
 * Lever Gestão › Financeiro › Régua de cobrança (migration 073).
 * Lembretes das parcelas a receber antes do vencimento (mais cedo para risco alto de atraso), no
 * dia e depois, por WhatsApp e/ou e-mail. Textos editáveis e histórico do que saiu.
 * O envio é do worker, pela fila do Atendimento; o descadastro (opt-out) é sempre respeitado.
 */
type Step = 'before' | 'due' | 'after';
type Channel = 'whatsapp' | 'email';
interface Settings {
  enabled: boolean; channel: 'whatsapp' | 'email' | 'both';
  days_before_low: number; days_before_medium: number; days_before_high: number;
  on_due: boolean; days_after: number | null; send_hour: number; wa_template: string | null; wa_language: string | null;
}
interface Message { step: Step; channel: Channel; subject: string | null; body: string; custom: boolean }
interface Upcoming {
  id: string; customer_id: string; customer_name: string; due_date: string; number: number; installments: number;
  open_cents: number; risk: RiskView; remind_on: string | null;
}
interface Resp {
  canEdit: boolean; today: string; settings: Settings; messages: Message[]; variables: string[];
  channels: { whatsapp: boolean; email: boolean }; upcoming: Upcoming[];
}
interface Send {
  id: string; customer_id: string; customer_name: string; step: Step; channel: Channel; due_date: string;
  risk_level: RiskLevel | null; risk_reason: string | null; address: string | null; subject: string | null; body: string | null;
  status: 'queued' | 'skipped'; note: string | null; created_at: string; number: number; installments: number; amount_cents: number;
  delivery: 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'skipped'; delivery_error: string | null;
}

const STEP_TEXT: Record<Step, string> = { before: 'Antes do vencimento', due: 'No dia do vencimento', after: 'Depois do vencimento' };
const CHANNEL_TEXT: Record<Channel, string> = { whatsapp: 'WhatsApp', email: 'E-mail' };
const DELIVERY_TEXT: Record<Send['delivery'], string> = {
  sending: 'Na fila', sent: 'Enviada', delivered: 'Entregue', read: 'Lida', failed: 'Falhou', skipped: 'Não enviada',
};
const when = (iso: string) => new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

export function Regua() {
  const { data, error, reload } = useApi<Resp>('/dunning');
  const [days, setDays] = useState(30);
  const sends = useApi<Send[]>(`/dunning/sends?days=${days}`);
  if (error) return <div className="error" role="alert">{error.message}</div>;
  if (!data) return <p className="muted">Carregando…</p>;
  return (
    <section className="stack fin regua" aria-labelledby="regua-title">
      <div className="page-head fin-head">
        <div>
          <small className="muted">Lever Gestão · Financeiro</small>
          <h1 id="regua-title" style={{ margin: 0 }}>Régua de cobrança</h1>
        </div>
        <div className="row fin-head-actions">
          <a className="button secondary" href="/api/receivables/risk-export.csv" download
            title="Uma linha por parcela: datas, valores e o risco do cliente. O cliente aparece só como um código, sem nome, documento ou contato.">
            ⬇ Exportar histórico de pagamentos (CSV)
          </a>
        </div>
      </div>
      <p className="muted" style={{ margin: 0 }}>
        Lembra o cliente antes de a parcela vencer. Quem costuma atrasar (risco alto, pelo histórico de pagamento) recebe o lembrete mais cedo.
        As mensagens saem pelo WhatsApp e pelo e-mail do Atendimento e ficam na conversa do cliente. Quem pediu para não receber mensagens não recebe.
      </p>
      <SettingsCard data={data} onSaved={reload} />
      <MessagesCard data={data} onSaved={reload} />
      <UpcomingCard data={data} />
      <HistoryCard rows={sends.data} error={sends.error?.message} days={days} setDays={setDays} />
    </section>
  );
}

function SettingsCard({ data, onSaved }: { data: Resp; onSaved: () => void }) {
  const [s, setS] = useState<Settings>(data.settings);
  useEffect(() => setS(data.settings), [data.settings]);
  const save = useSubmit(async (next: Settings) => {
    await api('/dunning/settings', { method: 'PUT', body: next });
    onSaved();
  });
  const num = (k: keyof Settings) => (e: ChangeEvent<HTMLInputElement>) => setS({ ...s, [k]: e.target.value === '' ? null : Number(e.target.value) });
  const wantsWa = s.channel !== 'email';
  const wantsEmail = s.channel !== 'whatsapp';
  return (
    <form className="card stack" aria-label="Configuração da régua" onSubmit={(e) => { e.preventDefault(); save.run(s); }}>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '.5rem' }}>
        <h2 style={{ margin: 0, fontSize: '1rem' }}>Quando e por onde</h2>
        <span className={`badge ${data.settings.enabled ? 'active' : ''}`}>{data.settings.enabled ? '● Ligada' : '○ Desligada'}</span>
      </div>
      {data.settings.enabled && wantsWa && !data.channels.whatsapp && <div className="banner">O WhatsApp da empresa não está conectado: os lembretes por WhatsApp ficam como “não enviada”. Conecte em Marketing › Canais.</div>}
      {data.settings.enabled && wantsEmail && !data.channels.email && <div className="banner">O e-mail da empresa não está conectado: os lembretes por e-mail ficam como “não enviada”. Conecte em Marketing › Canais.</div>}
      <fieldset disabled={!data.canEdit} className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
        <label className="row" style={{ gap: '.5rem', alignItems: 'center' }}>
          <input type="checkbox" checked={s.enabled} onChange={(e) => setS({ ...s, enabled: e.target.checked })} />
          <span>Enviar lembretes automaticamente</span>
        </label>
        <div className="row wrap" style={{ gap: '.75rem 1.5rem' }}>
          <label className="stack" style={{ gap: '.25rem' }}><span>Canal</span>
            <select value={s.channel} onChange={(e) => setS({ ...s, channel: e.target.value as Settings['channel'] })}>
              <option value="both">WhatsApp e e-mail</option>
              <option value="whatsapp">Só WhatsApp</option>
              <option value="email">Só e-mail</option>
            </select>
          </label>
          <label className="stack" style={{ gap: '.25rem' }}><span>A partir de (horário de Brasília)</span>
            <select value={s.send_hour} onChange={(e) => setS({ ...s, send_hour: Number(e.target.value) })}>
              {Array.from({ length: 15 }, (_, i) => i + 6).map((h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
            </select>
          </label>
        </div>
        <div>
          <b style={{ fontSize: '.9rem' }}>Dias antes do vencimento, pelo risco de atraso do cliente</b>
          <div className="row wrap" style={{ gap: '.75rem 1.5rem', marginTop: '.35rem' }}>
            {([['days_before_high', 'high'], ['days_before_medium', 'medium'], ['days_before_low', 'low']] as const).map(([k, level]) => (
              <label key={k} className="stack" style={{ gap: '.25rem' }}>
                <span><RiskBadge risk={{ level, reason: '' }} compact />{level === 'medium' ? <small className="muted"> e sem histórico</small> : null}</span>
                <input type="number" min={0} max={30} style={{ width: '6rem' }} value={s[k]} onChange={num(k)} aria-label={`Dias antes para risco ${level}`} />
              </label>
            ))}
          </div>
          <small className="muted">0 = não manda lembrete antes. Risco alto avisa com mais antecedência que o médio, e o médio que o baixo.</small>
        </div>
        <div className="row wrap" style={{ gap: '.75rem 1.5rem', alignItems: 'flex-end' }}>
          <label className="row" style={{ gap: '.5rem', alignItems: 'center' }}>
            <input type="checkbox" checked={s.on_due} onChange={(e) => setS({ ...s, on_due: e.target.checked })} />
            <span>Lembrar no dia do vencimento</span>
          </label>
          <label className="stack" style={{ gap: '.25rem' }}><span>Lembrete de atraso: dias depois (vazio = não manda)</span>
            <input type="number" min={1} max={60} style={{ width: '6rem' }} value={s.days_after ?? ''} onChange={num('days_after')} />
          </label>
        </div>
        {wantsWa && (
          <div className="row wrap" style={{ gap: '.75rem 1.5rem' }}>
            <label className="stack" style={{ gap: '.25rem', flex: '1 1 220px' }}><span>Modelo aprovado do WhatsApp (opcional)</span>
              <input placeholder="ex.: lembrete_parcela" value={s.wa_template ?? ''} onChange={(e) => setS({ ...s, wa_template: e.target.value || null })} />
            </label>
            <label className="stack" style={{ gap: '.25rem' }}><span>Idioma do modelo</span>
              <input placeholder="pt_BR" style={{ width: '7rem' }} value={s.wa_language ?? ''} onChange={(e) => setS({ ...s, wa_language: e.target.value || null })} />
            </label>
            <small className="muted" style={{ flexBasis: '100%' }}>
              Sem modelo, o WhatsApp só vai para quem conversou com a empresa nas últimas 24 h (regra da Meta); os demais ficam no histórico como não enviados.
              Com modelo, as variáveis dele recebem, nesta ordem: nome do cliente, valor e vencimento.
            </small>
          </div>
        )}
        {save.error && <div className="error" role="alert">{save.error}</div>}
        {data.canEdit && <div className="row" style={{ justifyContent: 'flex-end' }}><button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar'}</button></div>}
      </fieldset>
    </form>
  );
}

function MessagesCard({ data, onSaved }: { data: Resp; onSaved: () => void }) {
  const [step, setStep] = useState<Step>('before');
  return (
    <section className="card stack" aria-label="Mensagens">
      <h2 style={{ margin: 0, fontSize: '1rem' }}>Mensagens</h2>
      <div className="fin-chips" role="tablist" aria-label="Etapa">
        {(['before', 'due', 'after'] as Step[]).map((x) => (
          <button key={x} type="button" role="tab" aria-selected={step === x} className={`fin-chip ${step === x ? 'on' : ''}`} onClick={() => setStep(x)}>{STEP_TEXT[x]}</button>
        ))}
      </div>
      <small className="muted">Variáveis: {data.variables.map((v) => <code key={v} style={{ marginRight: '.4rem' }}>{`{{${v}}}`}</code>)}</small>
      <div className="regua-msgs">
        {data.messages.filter((m) => m.step === step).map((m) => <MessageEditor key={`${m.step}-${m.channel}`} m={m} canEdit={data.canEdit} onSaved={onSaved} />)}
      </div>
    </section>
  );
}

function MessageEditor({ m, canEdit, onSaved }: { m: Message; canEdit: boolean; onSaved: () => void }) {
  const [subject, setSubject] = useState(m.subject ?? '');
  const [body, setBody] = useState(m.body);
  useEffect(() => { setSubject(m.subject ?? ''); setBody(m.body); }, [m.subject, m.body]);
  const dirty = body !== m.body || (m.channel === 'email' && subject !== (m.subject ?? ''));
  const save = useSubmit(async () => {
    await api(`/dunning/messages/${m.step}/${m.channel}`, { method: 'PUT', body: { subject: m.channel === 'email' ? subject : null, body } });
    onSaved();
  });
  const reset = useSubmit(async () => {
    await api(`/dunning/messages/${m.step}/${m.channel}`, { method: 'DELETE' });
    onSaved();
  });
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); save.run(); }}>
      <b>{CHANNEL_TEXT[m.channel]} {m.custom ? <small className="muted">(editada)</small> : <small className="muted">(padrão)</small>}</b>
      {m.channel === 'email' && (
        <label className="stack" style={{ gap: '.25rem' }}><span>Assunto</span>
          <input maxLength={200} value={subject} disabled={!canEdit} onChange={(e) => setSubject(e.target.value)} />
        </label>
      )}
      <label className="stack" style={{ gap: '.25rem' }}><span>Texto</span>
        <textarea rows={m.channel === 'email' ? 8 : 4} maxLength={4000} value={body} disabled={!canEdit} onChange={(e) => setBody(e.target.value)} />
      </label>
      {m.channel === 'email' && <small className="muted">O e-mail sai com um link de descadastro no final.</small>}
      {(save.error || reset.error) && <div className="error" role="alert">{save.error ?? reset.error}</div>}
      {canEdit && (
        <div className="row" style={{ gap: '.5rem', justifyContent: 'flex-end' }}>
          {m.custom && <button type="button" className="secondary sm" disabled={reset.busy} onClick={() => reset.run()}>Voltar ao padrão</button>}
          <button className="sm" disabled={!dirty || save.busy || !body.trim()}>{save.busy ? 'Salvando…' : 'Salvar texto'}</button>
        </div>
      )}
    </form>
  );
}

function UpcomingCard({ data }: { data: Resp }) {
  return (
    <section className="card stack" aria-label="Próximos vencimentos">
      <h2 style={{ margin: 0, fontSize: '1rem' }}>Vencendo nos próximos 14 dias</h2>
      {!data.settings.enabled && <small className="muted">A régua está desligada: nenhum lembrete sai enquanto ela não for ligada.</small>}
      <div className="table-wrap">
        <table className="rtable fin-table">
          <thead><tr><th>Vencimento</th><th>Cliente</th><th className="num">Saldo</th><th>Risco de atraso</th><th>Primeiro lembrete</th></tr></thead>
          <tbody>
            {data.upcoming.map((u) => (
              <tr key={u.id}>
                <td data-label="Vencimento">{dayBR(u.due_date)}</td>
                <td className="cell-main">
                  <Link to={`/app/gestao/financeiro/receitas?t=${u.id}`}>{u.customer_name}</Link>
                  <small className="muted cell-sub">parcela {u.number}/{u.installments}</small>
                </td>
                <td data-label="Saldo" className="num">{brl(u.open_cents)}</td>
                <td data-label="Risco"><RiskBadge risk={u.risk} /><small className="muted cell-sub">{u.risk.reason}</small></td>
                <td data-label="Lembrete">{u.remind_on ? (u.remind_on < data.today ? 'já passou' : dayBR(u.remind_on)) : '—'}</td>
              </tr>
            ))}
            {!data.upcoming.length && <tr><td colSpan={5} className="muted">Nenhuma parcela em aberto vencendo nos próximos 14 dias.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function HistoryCard({ rows, error, days, setDays }: { rows: Send[] | null; error?: string; days: number; setDays: (n: number) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <section className="card stack" aria-label="Histórico de envios">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '.5rem' }}>
        <h2 style={{ margin: 0, fontSize: '1rem' }}>Histórico</h2>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Período">
          <option value={7}>Últimos 7 dias</option>
          <option value={30}>Últimos 30 dias</option>
          <option value={90}>Últimos 90 dias</option>
          <option value={365}>Último ano</option>
        </select>
      </div>
      {error && <div className="error" role="alert">{error}</div>}
      <div className="table-wrap">
        <table className="rtable fin-table">
          <thead><tr><th>Quando</th><th>Cliente</th><th>Etapa</th><th>Canal</th><th>Risco</th><th>Situação</th></tr></thead>
          <tbody>
            {(rows ?? []).map((r) => (
              <Fragment key={r.id}>
                <tr className="fin-row" onClick={() => setOpen(open === r.id ? null : r.id)}>
                  <td data-label="Quando">{when(r.created_at)}</td>
                  <td className="cell-main">{r.customer_name}<small className="muted cell-sub">parcela {r.number}/{r.installments} · vence {dayBR(r.due_date)} · {brl(r.amount_cents)}</small></td>
                  <td data-label="Etapa">{STEP_TEXT[r.step]}</td>
                  <td data-label="Canal">{CHANNEL_TEXT[r.channel]}{r.address && <small className="muted cell-sub">{r.address}</small>}</td>
                  <td data-label="Risco">{r.risk_level ? <RiskBadge risk={{ level: r.risk_level, reason: r.risk_reason ?? '' }} compact /> : <small className="muted">sem histórico</small>}</td>
                  <td data-label="Situação">
                    <span className={`badge regua-${r.delivery}`}>{DELIVERY_TEXT[r.delivery]}</span>
                    {(r.note || r.delivery_error) && <small className="muted cell-sub">{r.note ?? r.delivery_error}</small>}
                  </td>
                </tr>
                {open === r.id && r.body && (
                  <tr><td colSpan={6}>
                    {r.subject && <div><b>{r.subject}</b></div>}
                    <pre className="regua-body">{r.body}</pre>
                  </td></tr>
                )}
              </Fragment>
            ))}
            {rows && !rows.length && <tr><td colSpan={6} className="muted">Nenhum lembrete neste período.</td></tr>}
            {!rows && !error && <tr><td colSpan={6} className="muted">Carregando…</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}
