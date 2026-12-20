import { useEffect, useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { api, brl, can, dateTimeBR, formatCnpj, LEGACY_SOURCES, SOURCES, maskCnpj, toCents, useApi, usePagedApi, useSubmit } from '../lib/api';
import { LoadMore } from '../lib/LoadMore';
import { useSession } from '../lib/session';
import { WaButton } from '../lib/whatsapp';
import { usePipelines, type Pipeline, type Stage } from '../lib/pipelines';

export interface Lead {
  id: string; name: string; company: string | null; cnpj: string | null; phone?: string | null; stage_id: string; status: string; score: number; is_mql: boolean;
  value_cents: string; owner_name: string | null; channel: string; created_at: string; updated_at: string; is_recurring?: boolean;
  inactivity?: 'ok' | 'attention' | 'risk' | 'critical' | null; inactive_days?: number | null;
}

const INACT_LABEL = { attention: 'Atenção', risk: 'Em risco', critical: 'Crítico' } as const;

const shortDate = (d: string) => new Date(d).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' });

/** /app/funil abre o primeiro funil. */
export function KanbanIndex() {
  const { me } = useSession();
  const { data } = usePipelines(me.tenant.id);
  if (!data) return <div className="muted">Carregando…</div>;
  if (!data.length) return <div className="muted">Nenhum funil.</div>;
  return <Navigate to={`/app/funil/${data[0].id}`} replace />;
}

/** Um funil por tela (cada funil fica no menu, embaixo de "Funil (Kanban)"). */
export function Kanban() {
  const { pipelineId } = useParams();
  const { me } = useSession();
  const nav = useNavigate();
  const pipes = usePipelines(me.tenant.id);
  const leads = usePagedApi<Lead>('/leads');
  const [over, setOver] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [q, setQ] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const isAdmin = can(me.user.role, 'admin');
  const all = pipes.data ?? [];
  const p = all.find((x) => x.id === pipelineId);
  useEffect(() => { setErr(null); setQ(''); setCreating(false); }, [pipelineId]);

  const move = async (leadId: string, stage: Stage) => {
    const lead = leads.data?.find((l) => l.id === leadId);
    if (!lead || lead.stage_id === stage.id) return;
    let lostReason: string | undefined;
    if (stage.kind === 'lost') {
      lostReason = prompt('Motivo da perda:') ?? undefined;
      if (!lostReason) return;
    }
    // atualização otimista; o servidor é a fonte da verdade
    leads.setData((ls) => ls?.map((l) => (l.id === leadId ? { ...l, stage_id: stage.id } : l)) ?? null);
    try {
      await api(`/leads/${leadId}/move`, { method: 'POST', body: { stageId: stage.id, lostReason } });
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
    leads.reload();
  };

  /** Ações de administrador (funil/etapa). Mostra o erro do servidor (ex.: etapa com leads). */
  const admin = useSubmit(async (fn: () => Promise<unknown>) => {
    await fn();
    await pipes.reload();
  });

  if (!pipes.data) return <div className="muted">Carregando…</div>;
  if (!p) return <div className="center">Funil não encontrado. <Link to="/app/funil">Ver funis</Link></div>;

  const renamePipeline = () => {
    const name = prompt('Novo nome do funil:', p.name)?.trim();
    if (name && name !== p.name) admin.run(() => api(`/pipelines/${p.id}`, { method: 'PATCH', body: { name } }));
  };
  const deletePipeline = () => {
    if (!confirm(`Excluir o funil "${p.name}" e as etapas dele? (só funciona se não houver leads nele)`)) return;
    admin.run(async () => {
      await api(`/pipelines/${p.id}`, { method: 'DELETE' });
      nav('/app/funil', { replace: true });
    });
  };
  const newStage = () => {
    const name = prompt(`Nome da nova etapa em "${p.name}":`)?.trim();
    if (!name) return;
    const probability = Number(prompt('Probabilidade de fechamento (0-100):', '50'));
    admin.run(() => api('/stages', { method: 'POST', body: { name, pipelineId: p.id, probability: Number.isFinite(probability) ? Math.min(100, Math.max(0, Math.round(probability))) : 0 } }));
  };
  const deleteStage = (s: Stage, count: number) => {
    if (count > 0) { admin.setError(`A etapa "${s.name}" tem ${count} lead(s). Mova-os para outra etapa antes de excluir.`); return; }
    if (confirm(`Excluir a etapa "${s.name}"?`)) admin.run(() => api(`/stages/${s.id}`, { method: 'DELETE' }));
  };

  // Busca por nome, empresa ou CNPJ (com ou sem máscara)
  const qCnpj = q.toUpperCase().replace(/[^0-9A-Z]/g, '');
  const stageIds = new Set(p.stages.map((s) => s.id));
  const inPipe = (leads.data ?? []).filter((l) => stageIds.has(l.stage_id));
  const visible = inPipe.filter(
    (l) =>
      !q ||
      `${l.name} ${l.company ?? ''}`.toLowerCase().includes(q.toLowerCase()) ||
      (qCnpj.length >= 3 && !!l.cnpj?.includes(qCnpj)),
  );

  return (
    <div>
      <div className="row between kanban-head">
        <div>
          <h1 style={{ marginBottom: '.2rem' }}>{p.name}</h1>
          <small className="muted">{inPipe.length} lead(s) · {brl(inPipe.reduce((a, l) => a + Number(l.value_cents), 0))}</small>
        </div>
        <div className="row">
          <input placeholder="Nome, empresa ou CNPJ" aria-label="Buscar por nome, empresa ou CNPJ" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 240 }} />
          <button onClick={() => setCreating(true)} disabled={!p.stages.some((s) => s.kind === 'open')}>+ Novo lead</button>
          <button className="secondary" onClick={() => setRulesOpen(true)} title="Em quantos dias sem contato o card muda de cor">⏱ Inatividade</button>
          {isAdmin && <>
            <button className="secondary" disabled={admin.busy} onClick={newStage}>+ Etapa</button>
            <button className="secondary" disabled={admin.busy} onClick={renamePipeline}>Renomear</button>
            {all.length > 1 && <button className="secondary" disabled={admin.busy} onClick={deletePipeline}>Excluir funil</button>}
          </>}
        </div>
      </div>
      {(err || admin.error) && <div className="error" role="alert">{err ?? admin.error}</div>}
      <LoadMore p={leads} shown={leads.data?.length ?? 0} noun="leads (de todos os funis)" />
      <div className="kanban">
        {p.stages.map((s) => {
          const items = visible.filter((l) => l.stage_id === s.id);
          const total = items.reduce((a, l) => a + Number(l.value_cents), 0);
          const allInStage = inPipe.filter((l) => l.stage_id === s.id).length;
          return (
            <div
              key={s.id}
              className={`col ${over === s.id ? 'over' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setOver(s.id); }}
              onDragLeave={() => setOver(null)}
              onDrop={(e) => { setOver(null); move(e.dataTransfer.getData('text/lead'), s); }}
            >
              <h3>
                <span>{s.name} <span className="muted">({items.length})</span></span>
                <span className="col-tools">
                  <span className="muted">{brl(total)}</span>
                  {isAdmin && (
                    <button type="button" className="icon-btn" aria-label={`Excluir etapa ${s.name}`} title="Excluir etapa"
                      disabled={admin.busy} onClick={() => deleteStage(s, allInStage)}>×</button>
                  )}
                </span>
              </h3>
              {items.map((l) => (
                <div key={l.id} className={`lead ${l.inactivity && l.inactivity !== 'ok' ? `inact-${l.inactivity}` : ''}`} draggable onDragStart={(e) => e.dataTransfer.setData('text/lead', l.id)}>
                  {l.inactivity && l.inactivity !== 'ok' && (
                    <span className={`inact-pill inact-${l.inactivity}`} title={`${l.inactive_days} dias sem contato`}>
                      {INACT_LABEL[l.inactivity]} · {l.inactive_days}d
                    </span>
                  )}
                  <Link to={`/app/leads/${l.id}`} className="t">{l.name}</Link>
                  <div className="s">{l.company ?? '—'} · {brl(l.value_cents)}</div>
                  {l.cnpj && <div className="s cnpj">CNPJ {formatCnpj(l.cnpj)}</div>}
                  <div className="s row">
                    <span>Score {l.score}</span>{l.is_mql && <span className="badge">MQL</span>}{l.is_recurring && <span className="badge recurring" title="Cliente recorrente">Recorrente</span>}<span>{l.owner_name ?? 'sem responsável'}</span>
                  </div>
                  <div className="s lead-dates">
                    <span title={`Criado em ${dateTimeBR(l.created_at)}`}>Criado {shortDate(l.created_at)}</span>
                    <span title={`Atualizado em ${dateTimeBR(l.updated_at)}`}>Atualizado {shortDate(l.updated_at)}</span>
                  </div>
                  <div className="lead-actions">
                    <Link to={`/app/leads/${l.id}`} className="lead-open" aria-label={`Abrir ${l.name}`} draggable={false}>Abrir →</Link>
                    <WaButton phone={l.phone} name={l.name} leadId={l.id} />
                  </div>
                </div>
              ))}
            </div>
          );
        })}
      </div>
      {rulesOpen && <InactivityRules canEdit={isAdmin} onClose={() => setRulesOpen(false)} onSaved={() => { setRulesOpen(false); leads.reload(); }} />}
      {creating && (
        <NewLead
          pipelines={all}
          initial={p}
          onClose={() => setCreating(false)}
          onCreated={() => { setCreating(false); leads.reload(); }}
        />
      )}
    </div>
  );
}

export function NewLead({ pipelines, initial, onClose, onCreated }: { pipelines: Pipeline[]; initial: Pipeline; onClose: () => void; onCreated: () => void }) {
  const [pipelineId, setPipelineId] = useState(initial.id);
  const stageId = pipelines.find((p) => p.id === pipelineId)?.stages.find((s) => s.kind === 'open')?.id;
  const [f, setF] = useState({ name: '', company: '', cnpj: '', email: '', phone: '', channel: 'google_ads', campaign: '', value: '', recurring: false });
  const set = (k: Exclude<keyof typeof f, 'recurring'>) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const submit = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api('/leads', {
      method: 'POST',
      body: {
        name: f.name, company: f.company || null, cnpj: f.cnpj || null, email: f.email || null, phone: f.phone || null, channel: f.channel, campaign: f.campaign || null,
        valueCents: f.value ? toCents(f.value) : 0, stageId, isRecurring: f.recurring,
      },
    });
    onCreated();
  });
  return (
    <div className="modal-bg" onClick={onClose}>
      <form className="card modal stack" onClick={(e) => e.stopPropagation()} onSubmit={submit.run}>
        <h2 style={{ marginTop: 0 }}>Novo lead</h2>
        <div className="form-grid">
          {pipelines.length > 1 && (
            <label>Funil
              <select value={pipelineId} onChange={(e) => setPipelineId(e.target.value)}>
                {pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
          )}
          <label>Nome*<input required value={f.name} onChange={set('name')} /></label>
          <label>Empresa<input value={f.company} onChange={set('company')} /></label>
          <label>CNPJ<input value={f.cnpj} onChange={(e) => setF({ ...f, cnpj: maskCnpj(e.target.value) })} placeholder="00.000.000/0000-00" autoComplete="off" /></label>
          <label>E-mail<input type="email" value={f.email} onChange={set('email')} /></label>
          <label>Telefone<input value={f.phone} onChange={set('phone')} /></label>
          <label>Fonte
            <select value={f.channel} onChange={set('channel')}>
              {SOURCES.filter(([k]) => !LEGACY_SOURCES.has(k)).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              <optgroup label="Outras">
                {SOURCES.filter(([k]) => LEGACY_SOURCES.has(k)).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </optgroup>
            </select>
          </label>
          <label>Campanha<input value={f.campaign} onChange={set('campaign')} placeholder="Ex.: Black Friday" /></label>
          <label>Valor estimado (R$)<input inputMode="decimal" value={f.value} onChange={set('value')} placeholder="0,00" /></label>
          <label className="chk" style={{ alignSelf: 'end', paddingBottom: '.5rem' }}>
            <input type="checkbox" checked={f.recurring} onChange={(e) => setF({ ...f, recurring: e.target.checked })} />
            Cliente recorrente (já comprou antes)
          </label>
        </div>
        {submit.error && <div className="error">{submit.error}</div>}
        <div className="row"><button disabled={submit.busy}>Salvar</button><button type="button" className="secondary" onClick={onClose}>Cancelar</button></div>
      </form>
    </div>
  );
}

interface Rules {
  attentionDays: number; riskDays: number; criticalDays: number;
  countCall: boolean; countEmail: boolean; countMeeting: boolean; countTask: boolean; countWhatsapp: boolean;
}
const COUNTS: [keyof Rules, string, string][] = [
  ['countCall', '📞', 'Ligação realizada'],
  ['countEmail', '✉', 'E-mail enviado'],
  ['countMeeting', '🎥', 'Reunião agendada ou realizada'],
  ['countWhatsapp', '💬', 'WhatsApp respondido (quando o WhatsApp for conectado)'],
  ['countTask', '☑', 'Tarefa concluída'],
];

/** Regras de inatividade: prazos e o que conta como contato de verdade. */
function InactivityRules({ canEdit, onClose, onSaved }: { canEdit: boolean; onClose: () => void; onSaved: () => void }) {
  const { data } = useApi<Rules>('/settings/inactivity');
  const [f, setF] = useState<Rules | null>(null);
  const v = f ?? data;
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api('/settings/inactivity', { method: 'PUT', body: v });
    onSaved();
  });
  if (!v) return null;
  const set = (k: keyof Rules, val: number | boolean) => setF({ ...v, [k]: val });
  const levels: [keyof Rules, string, string][] = [['attentionDays', 'attention', 'Atenção'], ['riskDays', 'risk', 'Em risco'], ['criticalDays', 'critical', 'Crítico']];
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="ir-title" onClick={onClose}>
      <form className="card modal stack" onClick={(e) => e.stopPropagation()} onSubmit={save.run}>
        <div>
          <h2 id="ir-title" style={{ margin: 0 }}>⏱ Regras de inatividade</h2>
          <p className="muted" style={{ margin: '.25rem 0 0', fontSize: '.88rem' }}>Em quantos dias sem contato o card muda de cor sozinho.</p>
        </div>
        {levels.map(([k, cls, label]) => (
          <label key={k} className={`ir-level inact-${cls}`}>
            <span className={`inact-dot inact-${cls}`} aria-hidden />
            <span className="ir-name">{label}</span>
            <input type="number" min={1} max={365} required disabled={!canEdit} value={v[k] as number}
              onChange={(e) => set(k, Number(e.target.value))} aria-label={`${label}: dias sem contato`} />
            <span className="muted">dias sem contato</span>
          </label>
        ))}
        <fieldset>
          <legend><b>O que conta como contato de verdade?</b></legend>
          <p className="muted" style={{ margin: '.1rem 0 .5rem', fontSize: '.85rem' }}>Essas ações reiniciam o prazo. Abrir o card sem fazer nada não conta.</p>
          <div className="stack" style={{ gap: '.4rem' }}>
            {COUNTS.map(([k, icon, label]) => (
              <label key={k} className="chk">
                <input type="checkbox" disabled={!canEdit} checked={v[k] as boolean} onChange={(e) => set(k, e.target.checked)} />
                <span aria-hidden>{icon}</span> {label}
              </label>
            ))}
          </div>
        </fieldset>
        {save.error && <p className="error">{save.error}</p>}
        <div className="row">
          {canEdit ? <button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar regras'}</button> : <span className="muted">Só administradores mudam as regras.</span>}
          <button type="button" className="secondary" onClick={onClose}>Fechar</button>
        </div>
      </form>
    </div>
  );
}
