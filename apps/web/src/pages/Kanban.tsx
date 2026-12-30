import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { api, brl, can, dateTimeBR, formatCnpj, LEGACY_SOURCES, PROPOSAL_STATUS, SOURCES, maskCnpj, toCents, useApi, usePagedApi, useSubmit } from '../lib/api';
import { LoadMore } from '../lib/LoadMore';
import { useSession } from '../lib/session';
import { WaButton } from '../lib/whatsapp';
import { StageAge } from '../lib/StageAge';
import { proposalZone, usePipelines, type Pipeline, type Stage } from '../lib/pipelines';
import { useLostReason } from '../lib/lostReason';

export interface Lead {
  id: string; name: string; company: string | null; cnpj: string | null; phone?: string | null; stage_id: string; status: string; score: number; is_mql: boolean;
  value_cents: string; owner_name: string | null; channel: string; created_at: string; updated_at: string; is_recurring?: boolean;
  inactivity?: 'ok' | 'attention' | 'risk' | 'critical' | null; inactive_days?: number | null; has_proposal_card?: boolean; stage_entered_at?: string;
}

/** Card de proposta no funil (da etapa da proposta em diante). */
interface ProposalCard {
  id: string; number: number; status: string; total_cents: string; stage_id: string; sent_at: string | null; decided_at: string | null;
  valid_until: string | null; temperature: string | null; lost_reason?: string | null; lead_id: string; lead_name: string; company: string | null; cnpj: string | null;
  phone: string | null; owner_name: string | null; stage_entered_at?: string | null;
}

const INACT_LABEL = { attention: 'Atenção', risk: 'Em risco', critical: 'Crítico' } as const;

/**
 * "Mover para…": alternativa ao arrastar (que não funciona no toque do Android nem pelo teclado).
 * Aparece em telas de toque; usa as mesmas regras do arrastar.
 */
function MoveTo({ stages, current, name, onMove }: { stages: Stage[]; current: string; name: string; onMove: (s: Stage) => void }) {
  return (
    <select className="move-to" value="" aria-label={`Mover ${name} para outra etapa`}
      onChange={(e) => { const s = stages.find((x) => x.id === e.target.value); if (s) onMove(s); }}>
      <option value="" disabled>Mover para…</option>
      {stages.filter((s) => s.id !== current).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
    </select>
  );
}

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
  const board = useApi<ProposalCard[]>(pipelineId ? `/proposals/board?pipelineId=${pipelineId}` : null);
  const [linking, setLinking] = useState<{ lead: Lead; stage: Stage } | null>(null);
  const [askLost, lostDialog] = useLostReason();
  const [over, setOver] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [q, setQ] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  // Celular: uma coluna por vez (rolagem com snap) e abas com as etapas
  const boardRef = useRef<HTMLDivElement>(null);
  const [activeCol, setActiveCol] = useState(0);
  const isAdmin = can(me.user.role, 'admin');
  const all = pipes.data ?? [];
  const p = all.find((x) => x.id === pipelineId);
  useEffect(() => { setErr(null); setQ(''); setCreating(false); setActiveCol(0); boardRef.current?.scrollTo({ left: 0 }); }, [pipelineId]);
  const onBoardScroll = () => {
    const el = boardRef.current;
    if (!el) return;
    const cols = Array.from(el.children) as HTMLElement[];
    let best = 0;
    cols.forEach((c, i) => { if (Math.abs(c.offsetLeft - el.offsetLeft - el.scrollLeft) < Math.abs(cols[best].offsetLeft - el.offsetLeft - el.scrollLeft)) best = i; });
    if (best !== activeCol) setActiveCol(best);
  };
  const goCol = (i: number) => {
    const el = boardRef.current;
    const col = el?.children[i] as HTMLElement | undefined;
    if (!el || !col) return;
    const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ left: col.offsetLeft - el.offsetLeft - parseFloat(getComputedStyle(el).paddingLeft || '0'), behavior: smooth ? 'smooth' : 'auto' });
  };

  const move = async (leadId: string, stage: Stage) => {
    const lead = leads.data?.find((l) => l.id === leadId);
    if (!lead || lead.stage_id === stage.id) return;
    // Da etapa da proposta em diante o lead precisa de uma proposta: abre o popup para vincular
    if (p && proposalZone(p.stages, stage)) { setLinking({ lead, stage }); return; }
    let lostReason: string | undefined;
    if (stage.kind === 'lost') {
      lostReason = (await askLost({ title: `Perder o lead ${lead.name}`, subtitle: `Mover para ${stage.name}` })) ?? undefined;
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

  /** Arrastar card de proposta: etapa aberta = enviada; Ganho = aceita (vira pedido); Perdido = recusada. */
  const moveProposal = async (proposalId: string, stage: Stage) => {
    const card = board.data?.find((x) => x.id === proposalId);
    if (!card || card.stage_id === stage.id || !p) return;
    if (stage.kind !== 'lost' && !proposalZone(p.stages, stage)) {
      setErr('A proposta não volta para antes da etapa da proposta. Para tirar do funil, arraste para Perdido.');
      return;
    }
    let lostReason: string | undefined;
    if (stage.kind === 'lost') {
      lostReason = (await askLost({ title: `Proposta nº ${card.number} perdida`, subtitle: `${card.company || card.lead_name} · ${brl(card.total_cents)}`, confirmLabel: 'Marcar como recusada' })) ?? undefined;
      if (!lostReason) return;
    }
    if (stage.kind === 'won' && !confirm(`Marcar a proposta nº ${card.number} (${brl(card.total_cents)}) como aceita? Ela vira um pedido.`)) return;
    board.setData((cs) => cs?.map((x) => (x.id === proposalId ? { ...x, stage_id: stage.id } : x)) ?? null);
    try {
      await api(`/proposals/${proposalId}/stage`, { method: 'POST', body: { stageId: stage.id, lostReason } });
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
    board.reload();
    leads.reload();
  };

  const toggleProposalStage = (s: Stage) => {
    const on = !s.requires_proposal;
    const msg = on
      ? `Marcar "${s.name}" como etapa da proposta? Daqui em diante (e em Ganho) o card passa a ser a proposta, e o lead só entra com uma proposta vinculada.`
      : `Desmarcar "${s.name}"? O funil volta a ter só cards de lead.`;
    if (confirm(msg)) admin.run(async () => { await api(`/stages/${s.id}`, { method: 'PATCH', body: { requiresProposal: on } }); board.reload(); });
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
    if (count > 0) { admin.setError(`A etapa "${s.name}" tem ${count} card(s). Mova-os para outra etapa antes de excluir.`); return; }
    if (confirm(`Excluir a etapa "${s.name}"?`)) admin.run(() => api(`/stages/${s.id}`, { method: 'DELETE' }));
  };

  // Busca por nome, empresa ou CNPJ (com ou sem máscara)
  const qCnpj = q.toUpperCase().replace(/[^0-9A-Z]/g, '');
  const stageIds = new Set(p.stages.map((s) => s.id));
  // Lead com proposta no funil aparece pelo card da proposta (dois primeiros cards: só o lead; depois: lead + proposta)
  const inPipe = (leads.data ?? []).filter((l) => stageIds.has(l.stage_id) && !l.has_proposal_card);
  const cards = (board.data ?? []).filter((c) => stageIds.has(c.stage_id));
  const matches = (name: string, company: string | null, cnpj: string | null, extra = '') =>
    !q || `${name} ${company ?? ''} ${extra}`.toLowerCase().includes(q.toLowerCase()) || (qCnpj.length >= 3 && !!cnpj?.includes(qCnpj));
  const visible = inPipe.filter((l) => matches(l.name, l.company, l.cnpj));
  const visibleCards = cards.filter((c) => matches(c.lead_name, c.company, c.cnpj, `nº ${c.number} ${c.number}`));
  const hasProposalStage = p.stages.some((s) => s.requires_proposal);
  const headTotal = inPipe.reduce((a, l) => a + Number(l.value_cents), 0) + cards.reduce((a, c) => a + Number(c.total_cents), 0);

  return (
    <div>
      {lostDialog}
      <div className="row between kanban-head">
        <div>
          <h1 style={{ marginBottom: '.2rem' }}>{p.name}</h1>
          <small className="muted">{inPipe.length} lead(s){hasProposalStage && ` · ${cards.length} proposta(s)`} · {brl(headTotal)}</small>
        </div>
        <div className="row kanban-actions">
          <input type="search" className="kanban-search" placeholder="Nome, empresa ou CNPJ" aria-label="Buscar por nome, empresa ou CNPJ" value={q} onChange={(e) => setQ(e.target.value)} />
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
      <div className="stage-tabs" role="group" aria-label="Etapas do funil">
        {p.stages.map((s, i) => {
          const n = visible.filter((l) => l.stage_id === s.id).length + visibleCards.filter((c) => c.stage_id === s.id).length;
          return (
            <button key={s.id} type="button" className={i === activeCol ? 'on' : ''} aria-pressed={i === activeCol} onClick={() => goCol(i)}>
              {s.name} <span className="stage-tab-n">{n}</span>
            </button>
          );
        })}
      </div>
      <div className="kanban" ref={boardRef} onScroll={onBoardScroll}>
        {p.stages.map((s) => {
          const items = visible.filter((l) => l.stage_id === s.id);
          const pcs = visibleCards.filter((c) => c.stage_id === s.id);
          const total = items.reduce((a, l) => a + Number(l.value_cents), 0) + pcs.reduce((a, c) => a + Number(c.total_cents), 0);
          const allInStage = (leads.data ?? []).filter((l) => l.stage_id === s.id).length + cards.filter((c) => c.stage_id === s.id).length;
          const zone = proposalZone(p.stages, s);
          return (
            <div
              key={s.id}
              className={`col ${over === s.id ? 'over' : ''} ${zone ? 'proposal-zone' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setOver(s.id); }}
              onDragLeave={() => setOver(null)}
              onDrop={(e) => {
                setOver(null);
                const pid = e.dataTransfer.getData('text/proposal');
                if (pid) moveProposal(pid, s);
                else move(e.dataTransfer.getData('text/lead'), s);
              }}
            >
              <h3>
                <span>{s.name} <span className="muted">({items.length + pcs.length})</span></span>
                <span className="col-tools">
                  <span className="muted">{brl(total)}</span>
                  {isAdmin && s.kind === 'open' && (
                    <button type="button" className={`icon-btn stage-flag ${s.requires_proposal ? 'on' : ''}`} aria-pressed={!!s.requires_proposal}
                      aria-label={s.requires_proposal ? `Desmarcar ${s.name} como etapa da proposta` : `Marcar ${s.name} como etapa da proposta`}
                      title={s.requires_proposal ? 'Etapa da proposta (clique para desmarcar)' : 'Marcar como etapa da proposta'}
                      disabled={admin.busy} onClick={() => toggleProposalStage(s)}>📄</button>
                  )}
                  {isAdmin && (
                    <button type="button" className="icon-btn" aria-label={`Excluir etapa ${s.name}`} title="Excluir etapa"
                      disabled={admin.busy} onClick={() => deleteStage(s, allInStage)}>×</button>
                  )}
                </span>
              </h3>
              {s.requires_proposal && <div className="stage-note">📄 Etapa da proposta: daqui em diante o card é a proposta</div>}
              {pcs.map((c) => <ProposalCardView key={c.id} c={c} moveTo={<MoveTo stages={p.stages} current={s.id} name={`a proposta nº ${c.number}`} onMove={(st) => moveProposal(c.id, st)} />} />)}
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
                  {zone && (
                    <button type="button" className="link-proposal" onClick={() => setLinking({ lead: l, stage: s })}>📄 Vincular proposta</button>
                  )}
                  <div className="lead-actions">
                    <Link to={`/app/leads/${l.id}`} className="lead-open" aria-label={`Abrir ${l.name}`} draggable={false}>Abrir →</Link>
                    <StageAge at={l.stage_entered_at} />
                    <WaButton phone={l.phone} name={l.name} leadId={l.id} compact className="card-wa" />
                  </div>
                  <MoveTo stages={p.stages} current={s.id} name={l.name} onMove={(st) => move(l.id, st)} />
                </div>
              ))}
            </div>
          );
        })}
      </div>
      {linking && (
        <LinkProposal lead={linking.lead} stage={linking.stage} onClose={() => setLinking(null)}
          onLinked={() => { setLinking(null); board.reload(); leads.reload(); }} />
      )}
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

function ProposalCardView({ c, moveTo }: { c: ProposalCard; moveTo?: ReactNode }) {
  return (
    <div className={`lead proposal-card st-${c.status}`} data-id={c.id} draggable onDragStart={(e) => e.dataTransfer.setData('text/proposal', c.id)}>
      <div className="row between pc-head">
        <Link to={`/app/leads/${c.lead_id}`} className="t pc-lead" draggable={false}>{c.lead_name}</Link>
        <span className={`badge ${c.status}`}>{PROPOSAL_STATUS[c.status] ?? c.status}</span>
      </div>
      {c.company && <div className="s">{c.company}</div>}
      <Link to={`/app/propostas/${c.id}`} className="s pc-number" draggable={false}>📄 Proposta nº {c.number}</Link>
      <div className="pc-total">{brl(c.total_cents)}</div>
      {c.cnpj && <div className="s cnpj">CNPJ {formatCnpj(c.cnpj)}</div>}
      <div className="s">{c.owner_name ?? 'sem responsável'}</div>
      <div className="s lead-dates">
        {c.sent_at && <span title={`Enviada em ${dateTimeBR(c.sent_at)}`}>Enviada {shortDate(c.sent_at)}</span>}
        {c.decided_at && c.status !== 'sent' && <span title={dateTimeBR(c.decided_at)}>{c.status === 'accepted' ? 'Aceita' : 'Recusada'} {shortDate(c.decided_at)}</span>}
        {c.valid_until && c.status === 'sent' && <span>Válida até {shortDate(c.valid_until)}</span>}
      </div>
      {c.status === 'rejected' && c.lost_reason && <div className="s pc-lost" title={c.lost_reason}>Motivo: {c.lost_reason}</div>}
      <div className="lead-actions">
        <Link to={`/app/propostas/${c.id}`} className="lead-open" aria-label={`Abrir proposta nº ${c.number}`} draggable={false}>Abrir →</Link>
        {(c.status === 'draft' || c.status === 'sent') && (
          <Link to={`/app/propostas/${c.id}/editar`} className="lead-open lead-edit" aria-label={`Editar proposta nº ${c.number}`} title="Editar proposta" draggable={false}>✎</Link>
        )}
        <StageAge at={c.stage_entered_at} />
        <WaButton phone={c.phone} name={c.lead_name} leadId={c.lead_id} compact className="card-wa" />
      </div>
      {moveTo}
    </div>
  );
}

/**
 * Popup ao arrastar o lead para a etapa da proposta (ou depois): vincula uma proposta dele
 * que ainda não está no funil, ou cria uma nova (que já entra nessa etapa).
 */
function LinkProposal({ lead, stage, onClose, onLinked }: { lead: Lead; stage: Stage; onClose: () => void; onLinked: () => void }) {
  const nav = useNavigate();
  const detail = useApi<any>(`/leads/${lead.id}`);
  const free = ((detail.data?.proposals ?? []) as any[]).filter((x) => !x.stage_id && (x.status === 'draft' || x.status === 'sent'));
  const link = useSubmit(async (proposalId: string) => {
    await api(`/proposals/${proposalId}/stage`, { method: 'POST', body: { stageId: stage.id } });
    onLinked();
  });
  const won = stage.kind === 'won';
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="lp-title" onClick={onClose}>
      <div className="card modal stack" onClick={(e) => e.stopPropagation()}>
        <div>
          <h2 id="lp-title" style={{ margin: 0 }}>📄 Vincular proposta</h2>
          <p className="muted" style={{ margin: '.25rem 0 0', fontSize: '.9rem' }}>
            Para levar <b>{lead.name}</b> para <b>{stage.name}</b>, escolha a proposta. {won
              ? 'Ela será marcada como aceita e vira um pedido.'
              : 'Ela será marcada como enviada e vira o card do funil.'}
          </p>
        </div>
        {detail.loading && !detail.data && <div className="muted">Carregando propostas…</div>}
        {detail.data && !free.length && <div className="muted">Este lead não tem proposta fora do funil. Crie uma nova.</div>}
        {!!free.length && (
          <div className="stack" style={{ gap: '.4rem' }}>
            {free.map((x) => (
              <div key={x.id} className="row between link-row">
                <span><b>Proposta nº {x.number}</b> · {brl(x.total_cents)} <span className={`badge ${x.status}`}>{PROPOSAL_STATUS[x.status]}</span></span>
                <button type="button" disabled={link.busy} onClick={() => link.run(x.id)}>Vincular</button>
              </div>
            ))}
          </div>
        )}
        {link.error && <div className="error" role="alert">{link.error}</div>}
        <div className="row">
          <button type="button" onClick={() => nav(`/app/propostas/nova?leadId=${lead.id}&stageId=${stage.id}`)}>+ Criar nova proposta</button>
          <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
        </div>
      </div>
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
          <label>CNPJ<input autoCapitalize="characters" autoCorrect="off" spellCheck={false} value={f.cnpj} onChange={(e) => setF({ ...f, cnpj: maskCnpj(e.target.value) })} placeholder="00.000.000/0000-00" autoComplete="off" /></label>
          <label>E-mail<input type="email" value={f.email} onChange={set('email')} /></label>
          <label>Telefone<input type="tel" autoComplete="tel" value={f.phone} onChange={set('phone')} /></label>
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
