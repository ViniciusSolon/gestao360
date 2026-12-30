import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useSession } from '../lib/session';
import { RunAutomationButton } from './RunAutomation';
import { WaButton } from '../lib/whatsapp';
import { EmailLeadButton } from './EmailInbox';
import { usePipelines } from '../lib/pipelines';
import { useLostReason } from '../lib/lostReason';
import { LeadTagsEditor } from '../lib/tags';
import { api, brl, CHANNELS, LEGACY_SOURCES, PROPOSAL_STATUS, SOURCES, dateBR, dateTimeBR, formatCnpj, maskCnpj, toCents, useApi, useSubmit } from '../lib/api';

const EVENT_LABEL: Record<string, string> = {
  created: 'Lead criado', updated: 'Dados atualizados', stage_changed: 'Mudou de etapa', activity_created: 'Atividade criada',
  activity_done: 'Atividade concluída', proposal_created: 'Proposta criada', proposal_updated: 'Proposta editada', proposal_accepted: 'Proposta aceita',
  tags_changed: 'Etiquetas', conversation_closed: 'Atendimento finalizado', note: 'Nota',
};

/** Texto do histórico para mudança de etiquetas. */
const tagsText = (d: any) => [d?.added?.length ? `+ ${d.added.join(', ')}` : '', d?.removed?.length ? `− ${d.removed.join(', ')}` : ''].filter(Boolean).join(' · ');

/** CNPJ do lead com edição no lugar. A máscara é só visual; o servidor valida os dígitos. */
function CnpjField({ leadId, value, onSaved }: { leadId: string; value: string | null; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [v, setV] = useState('');
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api(`/leads/${leadId}`, { method: 'PATCH', body: { cnpj: v || null } });
    setEditing(false);
    onSaved();
  });
  if (!editing) {
    return (
      <div>
        <div className="muted">CNPJ</div>
        {value ? formatCnpj(value) : '—'}{' '}
        <button
          type="button"
          className="secondary"
          aria-label={value ? 'Editar CNPJ' : 'Adicionar CNPJ'}
          style={{ padding: '.1rem .5rem', fontSize: '.8rem' }}
          onClick={() => { setV(formatCnpj(value)); setEditing(true); }}
        >
          {value ? 'Editar' : 'Adicionar'}
        </button>
      </div>
    );
  }
  return (
    <form onSubmit={save.run}>
      <label>CNPJ
        <input autoFocus value={v} onChange={(e) => setV(maskCnpj(e.target.value))} placeholder="00.000.000/0000-00" />
      </label>
      <div className="row" style={{ marginTop: '.4rem' }}>
        <button disabled={save.busy} style={{ padding: '.25rem .6rem' }}>Salvar</button>
        <button type="button" className="secondary" style={{ padding: '.25rem .6rem' }} onClick={() => { setEditing(false); save.setError(null); }}>Cancelar</button>
      </div>
      {save.error && <div className="error">{save.error}</div>}
    </form>
  );
}

/** Funil e etapa do lead: dá para mudar de etapa ou levar o lead para outro funil. */
function StageField({ leadId, stageId, onSaved }: { leadId: string; stageId: string; onSaved: () => void }) {
  const { me } = useSession();
  const { data } = usePipelines(me.tenant.id);
  const [askLost, lostDialog] = useLostReason();
  const move = useSubmit(async (to: string) => {
    const stage = data?.flatMap((p) => p.stages).find((s) => s.id === to);
    let lostReason: string | undefined;
    if (stage?.kind === 'lost') {
      lostReason = (await askLost({ title: 'Perder este lead', subtitle: `Mover para ${stage.name}` })) ?? undefined;
      if (!lostReason) return;
    }
    await api(`/leads/${leadId}/move`, { method: 'POST', body: { stageId: to, lostReason } });
    onSaved();
  });
  return (
    <label>
      <span className="muted">Funil e etapa</span>
      <select value={stageId} disabled={move.busy || !data} onChange={(e) => move.run(e.target.value)}>
        {data?.map((p) => (
          <optgroup key={p.id} label={p.name}>
            {p.stages.map((s) => <option key={s.id} value={s.id}>{p.name} › {s.name}</option>)}
          </optgroup>
        ))}
      </select>
      {move.error && <span className="error">{move.error}</span>}
      {lostDialog}
    </label>
  );
}

/** Cliente recorrente: já comprou e volta a comprar. */
function RecurringField({ leadId, value, onSaved }: { leadId: string; value: boolean; onSaved: () => void }) {
  const save = useSubmit(async (v: boolean) => {
    await api(`/leads/${leadId}`, { method: 'PATCH', body: { isRecurring: v } });
    onSaved();
  });
  return (
    <div>
      <div className="muted">Cliente recorrente</div>
      <label className="switch">
        <input type="checkbox" checked={value} disabled={save.busy} onChange={(e) => save.run(e.target.checked)} />
        <span>{value ? 'Sim' : 'Não'}</span>
      </label>
      {save.error && <div className="error">{save.error}</div>}
    </div>
  );
}

const centsToInput = (c: number | string | null) => {
  const n = Number(c ?? 0);
  return n ? (n / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '';
};

/** Dados do lead: leitura com "Editar cadastro"; a edição salva tudo de uma vez (PATCH só com o que mudou). */
function LeadInfo({ lead, onSaved }: { lead: any; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const initial = () => ({
    name: lead.name ?? '', company: lead.company ?? '', cnpj: formatCnpj(lead.cnpj), email: lead.email ?? '', phone: lead.phone ?? '',
    channel: lead.channel ?? 'outro', campaign: lead.campaign ?? '', value: centsToInput(lead.value_cents),
    instagram: lead.instagram ?? '', notes: lead.notes ?? '', birthDate: lead.birth_date ?? '',
  });
  const [f, setF] = useState(initial);
  const set = (k: keyof ReturnType<typeof initial>) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    const cents = f.value.trim() ? toCents(f.value) : 0;
    if (!Number.isFinite(cents) || cents < 0) throw new Error('Valor inválido. Use, por exemplo, 1.500,00');
    const before = initial();
    const body: Record<string, unknown> = {};
    if (f.name.trim() !== before.name) body.name = f.name.trim();
    if (f.company.trim() !== before.company) body.company = f.company.trim() || null;
    if (f.cnpj !== before.cnpj) body.cnpj = f.cnpj || null;
    if (f.email.trim() !== before.email) body.email = f.email.trim() || null;
    if (f.phone.trim() !== before.phone) body.phone = f.phone.trim() || null;
    if (f.channel !== before.channel) body.channel = f.channel;
    if (f.campaign.trim() !== before.campaign) body.campaign = f.campaign.trim() || null;
    if (cents !== Number(lead.value_cents ?? 0)) body.valueCents = cents;
    if (f.instagram.trim() !== before.instagram) body.instagram = f.instagram.trim() || null;
    if (f.notes.trim() !== before.notes) body.notes = f.notes.trim() || null;
    if (f.birthDate !== before.birthDate) body.birthDate = f.birthDate || null;
    if (Object.keys(body).length) await api(`/leads/${lead.id}`, { method: 'PATCH', body });
    setEditing(false);
    onSaved();
  });

  if (editing) {
    return (
      <form className="card stack lead-edit" onSubmit={save.run} aria-label="Editar cadastro do lead">
        <div className="row between"><strong>Editar cadastro</strong></div>
        <div className="form-grid">
          <label>Nome<input required maxLength={160} value={f.name} onChange={set('name')} /></label>
          <label>Empresa<input maxLength={160} value={f.company} onChange={set('company')} /></label>
          <label>CNPJ<input autoCapitalize="characters" autoCorrect="off" spellCheck={false} value={f.cnpj} onChange={(e) => setF((x) => ({ ...x, cnpj: maskCnpj(e.target.value) }))} placeholder="00.000.000/0000-00" /></label>
          <label>E-mail<input type="email" maxLength={200} value={f.email} onChange={set('email')} placeholder="nome@empresa.com.br" /></label>
          <label>Telefone<input type="tel" maxLength={40} value={f.phone} onChange={set('phone')} placeholder="(21) 99999-9999" /></label>
          <label>Fonte
            <select value={f.channel} onChange={set('channel')}>
              {SOURCES.filter(([k]) => !LEGACY_SOURCES.has(k) || k === f.channel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label>Campanha<input maxLength={120} value={f.campaign} onChange={set('campaign')} placeholder="Opcional" /></label>
          <label>Valor (R$)<input inputMode="decimal" value={f.value} onChange={set('value')} placeholder="0,00" /></label>
          <label>Instagram<input maxLength={80} value={f.instagram} onChange={set('instagram')} placeholder="@usuario" /></label>
          <label>Data de nascimento<input type="date" min="1900-01-01" max={new Date().toISOString().slice(0, 10)} value={f.birthDate} onChange={set('birthDate')} /></label>
          <label style={{ gridColumn: '1 / -1' }}>Notas internas<textarea rows={3} maxLength={2000} value={f.notes} onChange={set('notes')} placeholder="Só a sua equipe vê" /></label>
        </div>
        {save.error && <div className="error" role="alert">{save.error}</div>}
        <div className="row end" style={{ gap: '.5rem' }}>
          <button type="button" className="secondary" onClick={() => { setEditing(false); save.setError(null); }}>Cancelar</button>
          <button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar'}</button>
        </div>
      </form>
    );
  }
  return (
    <div className="card stack">
      <div className="row between">
        <strong>Cadastro</strong>
        <button type="button" className="secondary sm" onClick={() => { setF(initial()); setEditing(true); }}>Editar cadastro</button>
      </div>
      <div className="form-grid">
        <StageField leadId={lead.id} stageId={lead.stage_id} onSaved={onSaved} />
        <div><div className="muted">Empresa</div>{lead.company ?? '—'}</div>
        <CnpjField leadId={lead.id} value={lead.cnpj} onSaved={onSaved} />
        <div><div className="muted">E-mail</div>{lead.email ?? '—'}</div>
        <div><div className="muted">Telefone</div>{lead.phone ?? '—'} <WaButton phone={lead.phone} name={lead.name} leadId={lead.id} /></div>
        <div><div className="muted">Fonte</div>{CHANNELS[lead.channel] ?? lead.channel}{lead.campaign ? ` · ${lead.campaign}` : ''}</div>
        <div><div className="muted">Valor</div>{brl(lead.value_cents)}</div>
        {lead.birth_date && <div><div className="muted">Aniversário</div>{lead.birth_date.split('-').reverse().join('/')}</div>}
        {lead.instagram && <div><div className="muted">Instagram</div><a href={`https://instagram.com/${lead.instagram}`} target="_blank" rel="noreferrer">@{lead.instagram}</a></div>}
        <div><div className="muted">Pontuação</div>{lead.score} {lead.is_mql && <span className="badge">MQL</span>}</div>
        <RecurringField leadId={lead.id} value={!!lead.is_recurring} onSaved={onSaved} />
        <div style={{ gridColumn: '1 / -1' }}><div className="muted">Etiquetas</div><LeadTagsEditor leadId={lead.id} tags={lead.tags ?? []} onSaved={onSaved} /></div>
        {lead.lost_reason && <div><div className="muted">Motivo da perda</div>{lead.lost_reason}</div>}
        {lead.notes && <div style={{ gridColumn: '1 / -1' }}><div className="muted">Notas internas</div><p className="lead-notes">{lead.notes}</p></div>}
      </div>
    </div>
  );
}

export function LeadDetail() {
  const { id } = useParams();
  const { data: lead, error, reload } = useApi<any>(`/leads/${id}`);
  const [act, setAct] = useState({ type: 'call', title: '', dueAt: '', meetingUrl: '' });
  const addActivity = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api('/activities', {
      method: 'POST',
      body: { leadId: id, type: act.type, title: act.title, dueAt: act.dueAt ? new Date(act.dueAt).toISOString() : null, meetingUrl: act.meetingUrl || null },
    });
    setAct({ type: 'call', title: '', dueAt: '', meetingUrl: '' });
    reload();
  });
  if (error) return <div className="error">{error.message}</div>;
  if (!lead) return <div className="muted">Carregando…</div>;
  return (
    <div className="stack">
      <div className="row between">
        <h1>{lead.name} <span className={`badge ${lead.status}`}>{lead.status}</span></h1>
        <div className="row" style={{ gap: '.5rem' }}>
          <RunAutomationButton leadId={lead.id} />
          <EmailLeadButton leadId={lead.id} email={lead.email} leadName={lead.name} />
          <Link to={`/app/propostas/nova?leadId=${lead.id}`}><button>Nova proposta</button></Link>
        </div>
      </div>
      <LeadInfo lead={lead} onSaved={reload} />

      <h2>Atividades</h2>
      <form className="card form-grid" onSubmit={addActivity.run}>
        <label>Tipo<select value={act.type} onChange={(e) => setAct({ ...act, type: e.target.value })}>
          <option value="call">Ligação</option><option value="meeting">Reunião</option><option value="task">Tarefa</option><option value="email">E-mail</option><option value="visit">Visita</option><option value="note">Nota</option>
        </select></label>
        <label>Título<input required value={act.title} onChange={(e) => setAct({ ...act, title: e.target.value })} /></label>
        <label>Quando<input type="datetime-local" value={act.dueAt} onChange={(e) => setAct({ ...act, dueAt: e.target.value })} /></label>
        {act.type === 'meeting' && <label>Link da videochamada (https)<input type="url" pattern="https://.*" value={act.meetingUrl} onChange={(e) => setAct({ ...act, meetingUrl: e.target.value })} /></label>}
        <div className="row" style={{ alignSelf: 'end' }}><button disabled={addActivity.busy}>Adicionar</button></div>
        {addActivity.error && <div className="error">{addActivity.error}</div>}
      </form>
      <table><tbody>
        {lead.activities.map((a: any) => <tr key={a.id}><td>{a.title}</td><td>{a.type}</td><td>{dateTimeBR(a.due_at)}</td><td>{a.done_at ? 'concluída' : 'aberta'}</td></tr>)}
        {!lead.activities.length && <tr><td className="muted">Nenhuma atividade</td></tr>}
      </tbody></table>

      <h2>Propostas</h2>
      <table><tbody>
        {lead.proposals.map((p: any) => <tr key={p.id}><td><Link to={`/app/propostas/${p.id}`}>#{p.number}</Link></td><td><span className={`badge ${p.status}`}>{PROPOSAL_STATUS[p.status] ?? p.status}</span></td><td className="num">{brl(p.total_cents)}</td></tr>)}
        {!lead.proposals.length && <tr><td className="muted">Nenhuma proposta</td></tr>}
      </tbody></table>

      <h2>Histórico</h2>
      <div className="card stack">
        {lead.events.map((e: any) => (
          <div key={e.id} className="row between"><span>{EVENT_LABEL[e.type] ?? e.type}{e.data?.stageName ? `: ${e.data.stageName}` : ''}{e.data?.title ? `: ${e.data.title}` : ''}{e.type === 'tags_changed' ? `: ${tagsText(e.data)}` : ''}</span><span className="muted">{e.user_name ?? (e.automation_name ? `Automação: ${e.automation_name}` : '')} · {dateTimeBR(e.created_at)}</span></div>
        ))}
      </div>
    </div>
  );
}
