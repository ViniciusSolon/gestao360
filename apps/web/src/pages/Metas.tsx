import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, brl, toCents, useApi, useSubmit } from '../lib/api';

// ---------------------------------------------------------------------------
// Tipos e formatação
// ---------------------------------------------------------------------------
type Unit = 'count' | 'money' | 'minutes';
type Status = 'done' | 'on_track' | 'behind' | 'far_behind' | 'pending' | 'none';
export interface Metric { key: string; label: string; unit: Unit; kind: 'cumulative' | 'average' | 'snapshot'; better: 'up' | 'down'; pending?: string; help: string }
export interface Goal {
  metric: string; label: string; unit: Unit; kind: string; better: 'up' | 'down'; pending: string | null; help: string;
  target: number; actual: number | null; percent: number | null; status: Status; remaining: number | null; perDay: number | null;
}
interface Pace { totalDays: number; elapsedDays: number; daysLeft: number; fraction: number }
interface DayHours { weekday: number; open: boolean; opens: string; closes: string }
interface Admin {
  month: string; pace: Pace; hours: DayHours[];
  defaults: { metric: string; target: number }[];
  team: Goal[];
  sellers: { id: string; name: string; color: string | null; source: 'default' | 'custom'; goals: Goal[] }[];
}

export const fmtVal = (unit: Unit, v: number | null) =>
  v === null ? '—' : unit === 'money' ? brl(v) : unit === 'minutes' ? `${Math.round(v)} min` : v.toLocaleString('pt-BR');
const STATUS_LABEL: Record<Status, string> = {
  done: 'Meta batida', on_track: 'No ritmo', behind: 'Um pouco atrás', far_behind: 'Muito atrás', pending: 'Aguardando conexão', none: 'Sem dados',
};
const thisMonth = () => new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 7);
const monthLabel = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
const shiftMonth = (m: string, n: number) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7); };
const unitWord = (g: Goal) => g.label.toLowerCase().replace(/ realizadas| enviadas| ganhos| respondidas/g, '').replace('de follow-up', '').trim();

/** Barra de progresso da meta: "Ligações 87/150 · 58%", cor pelo ritmo do mês e sugestão por dia. */
export function GoalBar({ g, daysLeft, showTip = true }: { g: Goal; daysLeft: number; showTip?: boolean }) {
  const pct = g.better === 'down'
    ? g.actual === null ? 0 : g.actual <= g.target ? 100 : Math.max(5, Math.round((g.target / Math.max(1, g.actual)) * 100))
    : Math.min(100, g.percent ?? 0);
  return (
    <div className={`goal st-${g.status}`}>
      <div className="goal-head">
        <span className="goal-name" title={g.help}>{g.label}</span>
        <span className="goal-nums">
          {g.pending ? <span className="muted">{g.pending}</span> : <>
            <b>{fmtVal(g.unit, g.actual)}</b>/{fmtVal(g.unit, g.target)}{g.percent !== null && g.better === 'up' && <> · {g.percent}%</>}
          </>}
        </span>
      </div>
      <div className="goal-track" role="progressbar" aria-label={g.label} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: `${pct}%` }} />
      </div>
      <div className="goal-foot">
        <span className="goal-status">{STATUS_LABEL[g.status]}</span>
        {showTip && g.status !== 'done' && g.remaining !== null && g.remaining > 0 && g.perDay && (
          <span className="goal-tip">Faltam {fmtVal(g.unit, g.remaining)} {g.unit === 'count' ? unitWord(g) : ''} em {daysLeft} dia{daysLeft === 1 ? '' : 's'} út{daysLeft === 1 ? 'il' : 'eis'} = ~{fmtVal(g.unit, g.perDay)} por dia</span>
        )}
        {g.better === 'down' && g.metric === 'critical_leads' && g.actual !== null && g.actual > g.target && (
          <span className="goal-tip">Faça contato com {g.actual - g.target} lead(s) parado(s) para voltar à meta</span>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Painel Pessoal: minhas metas + histórico
// ---------------------------------------------------------------------------
export function MyGoals() {
  const { data, error } = useApi<{ month: string; pace: Pace; source: string; goals: Goal[] }>('/goals/me');
  const hist = useApi<{ month: string; goals: Goal[] }[]>('/goals/history?months=6');
  if (error) return <p className="error">{error.message}</p>;
  if (!data) return null;
  return (
    <section className="card my-goals">
      <div className="row between">
        <h2 className="sec-title" style={{ margin: 0 }}>Minhas metas de {monthLabel(data.month)}</h2>
        <small className="muted">{data.pace.daysLeft} dia(s) útil(eis) restante(s) · {Math.round(data.pace.fraction * 100)}% do mês</small>
      </div>
      {!data.goals.length ? <p className="muted">Seu gestor ainda não definiu metas para este mês.</p> : (
        <div className="goal-list">{data.goals.map((g) => <GoalBar key={g.metric} g={g} daysLeft={data.pace.daysLeft} />)}</div>
      )}
      {!!hist.data?.some((h) => h.goals.length) && <History rows={hist.data!} />}
    </section>
  );
}

function History({ rows }: { rows: { month: string; goals: Goal[] }[] }) {
  const metrics = [...new Map(rows.flatMap((r) => r.goals.map((g) => [g.metric, g] as const))).values()];
  return (
    <details className="goal-history">
      <summary>Histórico mês a mês</summary>
      <div className="table-scroll">
        <table>
          <thead><tr><th>Mês</th>{metrics.map((m) => <th key={m.metric}>{m.label}</th>)}</tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.month}>
                <td>{monthLabel(r.month)}</td>
                {metrics.map((m) => {
                  const g = r.goals.find((x) => x.metric === m.metric);
                  return <td key={m.metric}>{g ? <span className={`hist st-${g.status}`}>{fmtVal(g.unit, g.actual)} / {fmtVal(g.unit, g.target)}</span> : <span className="muted">—</span>}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

// ---------------------------------------------------------------------------
// Organização → Gestão de metas (gerente e administrador)
// ---------------------------------------------------------------------------
export function GoalsAdmin() {
  const [month, setMonth] = useState(thisMonth());
  const { data, error, reload } = useApi<Admin>(`/goals?month=${month}`);
  const metrics = useApi<Metric[]>('/goals/metrics');
  const [editing, setEditing] = useState<{ kind: 'default' | 'team' | 'user'; userId?: string; name?: string; items: { metric: string; target: number }[] } | null>(null);
  const [histUser, setHistUser] = useState('');
  const hist = useApi<{ month: string; goals: Goal[] }[]>(histUser ? `/goals/history?months=6&userId=${histUser}` : null);
  const copy = useSubmit(async () => {
    await api('/goals/copy', { method: 'POST', body: { from: shiftMonth(month, -1), to: month } });
    reload();
  });
  const resetUser = useSubmit(async (userId: string) => {
    await api(`/goals/users/${userId}?month=${month}`, { method: 'DELETE' });
    reload();
  });
  useEffect(() => { if (data?.sellers.length && !histUser) setHistUser(data.sellers[0].id); }, [data, histUser]);

  // Colunas da tabela da equipe = todas as metas usadas por alguém no mês
  const cols = useMemo(() => {
    const seen = new Map<string, string>();
    for (const s of data?.sellers ?? []) for (const g of s.goals) seen.set(g.metric, g.label);
    return [...seen.entries()];
  }, [data]);
  const label = (k: string) => metrics.data?.find((m) => m.key === k)?.label ?? k;

  return (
    <div className="goals-admin">
      <div className="row between">
        <div>
          <h1 style={{ marginBottom: '.15rem' }}>Gestão de metas</h1>
          <small className="muted">Metas do mês dos vendedores e do time. O realizado é calculado na hora pela agenda, pelo funil e pelas propostas.</small>
        </div>
        <div className="row">
          <button type="button" className="icon-btn nav" aria-label="Mês anterior" onClick={() => setMonth(shiftMonth(month, -1))}>‹</button>
          <input type="month" aria-label="Mês" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} style={{ width: 170 }} />
          <button type="button" className="icon-btn nav" aria-label="Próximo mês" onClick={() => setMonth(shiftMonth(month, 1))}>›</button>
          <button type="button" className="secondary" disabled={copy.busy}
            onClick={() => confirm(`Copiar as metas de ${monthLabel(shiftMonth(month, -1))} para ${monthLabel(month)}? As metas deste mês serão substituídas.`) && copy.run()}>
            Copiar do mês anterior
          </button>
        </div>
      </div>
      {(error || copy.error || resetUser.error) && <p className="error">{error?.message ?? copy.error ?? resetUser.error}</p>}
      {data && <p className="muted pace-line">{monthLabel(month)}: {data.pace.totalDays} dias úteis · {Math.round(data.pace.fraction * 100)}% do mês já passou · {data.pace.daysLeft} restante(s)</p>}

      {data && <>
        <section className="card">
          <div className="row between">
            <h2 className="sec-title" style={{ margin: 0 }}>Equipe</h2>
            <small className="muted">Cada vendedor tem de 3 a 5 metas. Sem ajuste, vale o padrão da empresa.</small>
          </div>
          {!data.sellers.length ? <p className="muted">Nenhum vendedor ativo. Cadastre em Organização → Usuários (perfil de nível Vendedor).</p> : (
            <div className="table-scroll">
              <table className="goals-table">
                <thead><tr><th>Vendedor</th>{cols.map(([k, l]) => <th key={k}>{l}</th>)}<th /></tr></thead>
                <tbody>
                  {data.sellers.map((s) => (
                    <tr key={s.id}>
                      <td><b>{s.name}</b><small className="muted cell-sub">{s.source === 'custom' ? 'Metas ajustadas' : 'Padrão da empresa'}</small></td>
                      {cols.map(([k]) => {
                        const g = s.goals.find((x) => x.metric === k);
                        return (
                          <td key={k}>
                            {g ? (
                              <span className={`cell-goal st-${g.status}`} title={`${STATUS_LABEL[g.status]} — ${g.help}`}>
                                <span className="cell-dot" aria-hidden />{g.pending ? 'aguardando' : <>{fmtVal(g.unit, g.actual)}/{fmtVal(g.unit, g.target)}</>}
                                {g.percent !== null && g.better === 'up' && !g.pending && <small> {g.percent}%</small>}
                              </span>
                            ) : <span className="muted">—</span>}
                          </td>
                        );
                      })}
                      <td className="nowrap">
                        <button type="button" className="secondary sm" onClick={() => setEditing({ kind: 'user', userId: s.id, name: s.name, items: s.goals.map(({ metric, target }) => ({ metric, target })) })}>Ajustar</button>
                        {s.source === 'custom' && <button type="button" className="secondary sm" disabled={resetUser.busy} onClick={() => resetUser.run(s.id)}>Voltar ao padrão</button>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <div className="goals-grid">
          <section className="card">
            <div className="row between">
              <h2 className="sec-title" style={{ margin: 0 }}>Padrão da empresa</h2>
              <button type="button" className="secondary sm" onClick={() => setEditing({ kind: 'default', items: data.defaults })}>Editar padrão</button>
            </div>
            {!data.defaults.length ? <p className="muted">Sem padrão para este mês. Defina 3 a 5 metas que valem para todo vendedor.</p> : (
              <ul className="plain-list" style={{ marginTop: '.6rem' }}>
                {data.defaults.map((d) => {
                  const m = metrics.data?.find((x) => x.key === d.metric);
                  return <li key={d.metric}>{label(d.metric)}: <b>{m ? fmtVal(m.unit, d.target) : d.target}</b>{m?.better === 'down' && ' (máximo)'}</li>;
                })}
              </ul>
            )}
          </section>

          <section className="card">
            <div className="row between">
              <h2 className="sec-title" style={{ margin: 0 }}>Metas do time</h2>
              <button type="button" className="secondary sm" onClick={() => setEditing({ kind: 'team', items: data.team.map(({ metric, target }) => ({ metric, target })) })}>Editar metas do time</button>
            </div>
            {!data.team.length ? <p className="muted">Sem metas do time para este mês.</p> : (
              <div className="goal-list" style={{ marginTop: '.6rem' }}>{data.team.map((g) => <GoalBar key={g.metric} g={g} daysLeft={data.pace.daysLeft} />)}</div>
            )}
          </section>
        </div>

        <section className="card">
          <div className="row between">
            <h2 className="sec-title" style={{ margin: 0 }}>Histórico mês a mês</h2>
            <select aria-label="Vendedor do histórico" value={histUser} onChange={(e) => setHistUser(e.target.value)} style={{ width: 'auto' }}>
              {data.sellers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          {hist.data && (hist.data.some((h) => h.goals.length) ? <HistoryOpen rows={hist.data} /> : <p className="muted">Sem metas nos últimos 6 meses.</p>)}
        </section>

        <BusinessHours hours={data.hours} onSaved={reload} />
      </>}

      {editing && metrics.data && (
        <GoalEditor
          metrics={metrics.data} initial={editing.items} min={editing.kind === 'team' ? 1 : 3} max={editing.kind === 'team' ? metrics.data.length : 5}
          title={editing.kind === 'default' ? `Padrão da empresa · ${monthLabel(month)}` : editing.kind === 'team' ? `Metas do time · ${monthLabel(month)}` : `Metas de ${editing.name} · ${monthLabel(month)}`}
          onClose={() => setEditing(null)}
          onSave={async (items) => {
            const url = editing.kind === 'default' ? '/goals/defaults' : editing.kind === 'team' ? '/goals/team' : `/goals/users/${editing.userId}`;
            await api(url, { method: 'PUT', body: { month, items } });
            setEditing(null);
            reload();
          }}
        />
      )}
    </div>
  );
}

function HistoryOpen({ rows }: { rows: { month: string; goals: Goal[] }[] }) {
  const metrics = [...new Map(rows.flatMap((r) => r.goals.map((g) => [g.metric, g] as const))).values()];
  return (
    <div className="table-scroll" style={{ marginTop: '.6rem' }}>
      <table>
        <thead><tr><th>Mês</th>{metrics.map((m) => <th key={m.metric}>{m.label}</th>)}</tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.month}>
              <td>{monthLabel(r.month)}</td>
              {metrics.map((m) => {
                const g = r.goals.find((x) => x.metric === m.metric);
                return <td key={m.metric}>{g ? <span className={`hist st-${g.status}`}>{fmtVal(g.unit, g.actual)} / {fmtVal(g.unit, g.target)}</span> : <span className="muted">—</span>}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Escolher de 3 a 5 metas (ou 1+ para o time) e os valores. */
function GoalEditor({ metrics, initial, min, max, title, onClose, onSave }: {
  metrics: Metric[]; initial: { metric: string; target: number }[]; min: number; max: number; title: string;
  onClose: () => void; onSave: (items: { metric: string; target: number }[]) => Promise<void>;
}) {
  const toInput = (m: Metric, v: number) => (m.unit === 'money' ? (v / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 }) : String(v));
  const [sel, setSel] = useState<Record<string, string>>(() =>
    Object.fromEntries(initial.map((i) => [i.metric, toInput(metrics.find((m) => m.key === i.metric)!, i.target)])),
  );
  const count = Object.keys(sel).length;
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    if (count < min || count > max) throw new Error(min === max ? `Escolha ${min} metas` : `Escolha de ${min} a ${max} metas`);
    const items = Object.entries(sel).map(([metric, v]) => {
      const m = metrics.find((x) => x.key === metric)!;
      const target = m.unit === 'money' ? toCents(v) : Number(v.replace(',', '.'));
      if (!Number.isFinite(target) || target < 0) throw new Error(`Valor inválido em "${m.label}"`);
      return { metric, target };
    });
    await onSave(items);
  });
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="ge-title" onClick={onClose}>
      <form className="card modal stack goal-editor" onClick={(e) => e.stopPropagation()} onSubmit={save.run}>
        <div>
          <h2 id="ge-title" style={{ margin: 0 }}>{title}</h2>
          <small className={count < min || count > max ? 'error' : 'muted'}>{count} selecionada(s) · {min === 1 ? `até ${max}` : `escolha de ${min} a ${max}`}</small>
        </div>
        <div className="ge-list">
          {metrics.map((m) => {
            const on = m.key in sel;
            return (
              <div key={m.key} className={`ge-row ${on ? 'on' : ''}`}>
                <label className="chk" title={m.help}>
                  <input type="checkbox" checked={on} disabled={!on && count >= max}
                    onChange={(e) => {
                      const next = { ...sel };
                      if (e.target.checked) next[m.key] = m.key === 'critical_leads' ? '0' : ''; else delete next[m.key];
                      setSel(next);
                    }} />
                  <span>{m.label}{m.pending && <small className="muted"> · {m.pending.toLowerCase()}</small>}</span>
                </label>
                {on && (
                  <span className="ge-target">
                    {m.unit === 'money' && <span className="muted">R$</span>}
                    <input required inputMode="decimal" aria-label={`Meta de ${m.label}`} value={sel[m.key]} onChange={(e) => setSel({ ...sel, [m.key]: e.target.value })}
                      placeholder={m.unit === 'money' ? '0,00' : m.unit === 'minutes' ? 'min' : '0'} />
                    {m.better === 'down' && <small className="muted">máx.</small>}
                    {m.unit === 'minutes' && <small className="muted">min</small>}
                  </span>
                )}
              </div>
            );
          })}
        </div>
        {save.error && <p className="error">{save.error}</p>}
        <div className="row">
          <button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar metas'}</button>
          <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
        </div>
      </form>
    </div>
  );
}

const WEEK = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

/** Horário de trabalho: usado no ritmo das metas e no tempo de resposta do WhatsApp. */
function BusinessHours({ hours, onSaved }: { hours: DayHours[]; onSaved: () => void }) {
  const [h, setH] = useState(hours);
  useEffect(() => setH(hours), [hours]);
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api('/settings/business-hours', { method: 'PUT', body: h });
    onSaved();
  });
  const set = (i: number, patch: Partial<DayHours>) => setH(h.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  return (
    <form className="card stack" onSubmit={save.run}>
      <div>
        <h2 className="sec-title" style={{ margin: 0 }}>Horário de trabalho</h2>
        <small className="muted">Define os dias úteis do ritmo das metas e o tempo de resposta no WhatsApp (só conta dentro do horário).</small>
      </div>
      <div className="bh-grid">
        {h.map((d, i) => (
          <div key={d.weekday} className={`bh-row ${d.open ? '' : 'closed'}`}>
            <label className="chk"><input type="checkbox" checked={d.open} onChange={(e) => set(i, { open: e.target.checked })} /> {WEEK[d.weekday]}</label>
            <input type="time" aria-label={`${WEEK[d.weekday]}: abre`} value={d.opens} disabled={!d.open} onChange={(e) => set(i, { opens: e.target.value })} />
            <span className="muted">às</span>
            <input type="time" aria-label={`${WEEK[d.weekday]}: fecha`} value={d.closes} disabled={!d.open} onChange={(e) => set(i, { closes: e.target.value })} />
          </div>
        ))}
      </div>
      {save.error && <p className="error">{save.error}</p>}
      <div><button disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar horário'}</button></div>
    </form>
  );
}
