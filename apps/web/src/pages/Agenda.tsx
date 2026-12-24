import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, can, useApi, usePagedApi, useSubmit } from '../lib/api';
import { LoadMore } from '../lib/LoadMore';
import { useSession } from '../lib/session';
import { useIsMobile } from '../lib/useMedia';

// ---------------------------------------------------------------------------
// Tipos e calendários (um por tipo de atividade)
// ---------------------------------------------------------------------------
type ActType = 'call' | 'meeting' | 'task' | 'email' | 'note' | 'visit';
interface Act {
  id: string; lead_id: string | null; lead_name: string | null; customer_id?: string | null; customer_name?: string | null; type: ActType; title: string; notes: string | null;
  due_at: string | null; done_at: string | null; assigned_to: string; assigned_name: string | null; meeting_url: string | null;
}
const CALS: { type: ActType; label: string; icon: string; color: string }[] = [
  { type: 'call', label: 'Ligações', icon: '📞', color: 'var(--s1)' },
  { type: 'meeting', label: 'Reuniões', icon: '🎥', color: 'var(--s7)' },
  { type: 'task', label: 'Tarefas', icon: '☑', color: 'var(--s2)' },
  { type: 'email', label: 'E-mails', icon: '✉', color: 'var(--s4)' },
  { type: 'visit', label: 'Visitas', icon: '📍', color: 'var(--s3)' },
  { type: 'note', label: 'Notas', icon: '📝', color: 'var(--s5)' },
];
const CAL = Object.fromEntries(CALS.map((c) => [c.type, c])) as Record<ActType, (typeof CALS)[number]>;
type View = 'day' | 'week' | 'month';
const WEEKDAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const HOURS = Array.from({ length: 16 }, (_, i) => i + 7); // 07h às 22h
const HOUR_PX = 52;

// ---------------------------------------------------------------------------
// Datas (sempre no fuso do navegador)
// ---------------------------------------------------------------------------
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const startOfWeek = (d: Date) => addDays(startOfDay(d), -d.getDay());
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const hm = (d: Date) => d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function range(view: View, cursor: Date): { from: Date; to: Date; days: Date[] } {
  if (view === 'day') { const f = startOfDay(cursor); return { from: f, to: addDays(f, 1), days: [f] }; }
  if (view === 'week') { const f = startOfWeek(cursor); return { from: f, to: addDays(f, 7), days: Array.from({ length: 7 }, (_, i) => addDays(f, i)) }; }
  const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const f = startOfWeek(first);
  const days = Array.from({ length: 42 }, (_, i) => addDays(f, i));
  return { from: f, to: addDays(f, 42), days };
}
function title(view: View, cursor: Date) {
  if (view === 'month') return cap(cursor.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' }));
  if (view === 'day') return cap(cursor.toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }));
  const f = startOfWeek(cursor), l = addDays(f, 6);
  const sameMonth = f.getMonth() === l.getMonth();
  return `${f.getDate()}${sameMonth ? '' : ` de ${f.toLocaleDateString('pt-BR', { month: 'short' })}`} – ${l.getDate()} de ${l.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })}`;
}

const pref = <T,>(k: string, def: T): T => { try { const v = localStorage.getItem(k); return v ? (JSON.parse(v) as T) : def; } catch { return def; } };
const save = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sem armazenamento */ } };

// ---------------------------------------------------------------------------
// Página
// ---------------------------------------------------------------------------
export function Agenda() {
  const { me } = useSession();
  const isMgr = can(me.user.role, 'manager');
  const [view, setView] = useState<View>(() => pref('agenda-view', 'month'));
  const [cursor, setCursor] = useState(() => startOfDay(new Date()));
  const [scope, setScope] = useState<'mine' | 'team'>('mine');
  const [hidden, setHidden] = useState<ActType[]>(() => pref('agenda-hidden', []));
  const [showDone, setShowDone] = useState<boolean>(() => pref('agenda-done', true));
  const [editing, setEditing] = useState<{ act?: Act; date?: Date } | null>(null);
  const [opened, setOpened] = useState<Act | null>(null);
  // Celular: mês compacto (pontos) + lista do dia escolhido; filtros recolhidos
  const mobile = useIsMobile();
  const [selDay, setSelDay] = useState(() => startOfDay(new Date()));
  const [filtersOpen, setFiltersOpen] = useState(false);
  useEffect(() => save('agenda-view', view), [view]);
  useEffect(() => save('agenda-hidden', hidden), [hidden]);
  useEffect(() => save('agenda-done', showDone), [showDone]);

  const { from, to, days } = range(view, cursor);
  const mine = scope === 'mine' || !isMgr;
  const paged = usePagedApi<Act>(`/activities?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}&mine=${mine}`);
  const { data, reload, error, setData } = paged;
  const undated = useApi<Act[]>(`/activities?open=true&mine=${mine}`);

  const visible = useMemo(
    () => (data ?? []).filter((a) => a.due_at && !hidden.includes(a.type) && (showDone || !a.done_at)).sort((a, b) => a.due_at!.localeCompare(b.due_at!)),
    [data, hidden, showDone],
  );
  const byDay = useMemo(() => {
    const m = new Map<string, Act[]>();
    for (const a of visible) { const k = ymd(new Date(a.due_at!)); m.set(k, [...(m.get(k) ?? []), a]); }
    return m;
  }, [visible]);
  const noDate = (undated.data ?? []).filter((a) => !a.due_at && !hidden.includes(a.type));

  const move = (n: number) => setCursor((c) => (view === 'month' ? new Date(c.getFullYear(), c.getMonth() + n, 1) : addDays(c, view === 'week' ? 7 * n : n)));
  const goDay = (d: Date) => { setCursor(d); setView('day'); };

  // Arrastar para outro dia/horário: muda só a data (e a hora, na semana/dia)
  const reschedule = useSubmit(async (id: string, when: Date) => {
    setData((rows) => rows?.map((r) => (r.id === id ? { ...r, due_at: when.toISOString() } : r)) ?? null);
    try { await api(`/activities/${id}`, { method: 'PATCH', body: { dueAt: when.toISOString() } }); } finally { reload(); }
  });
  const dropOnDay = (e: React.DragEvent, day: Date, hour?: number) => {
    e.preventDefault();
    const id = e.dataTransfer.getData('text/activity');
    const act = data?.find((a) => a.id === id);
    if (!act?.due_at) return;
    const old = new Date(act.due_at);
    const when = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour ?? old.getHours(), hour === undefined ? old.getMinutes() : 0);
    if (when.getTime() !== old.getTime()) reschedule.run(id, when);
  };

  const today = startOfDay(new Date());
  const chip = (a: Act, compact = false) => (
    // div (e não <button>): alguns navegadores não iniciam arrasto a partir de botões
    <div
      key={a.id}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); setOpened(a); } }}
      className={`ev ${a.done_at ? 'done' : ''} ${!a.done_at && new Date(a.due_at!) < new Date() ? 'late' : ''}`}
      style={{ ['--ev' as string]: CAL[a.type].color }}
      draggable={!a.done_at}
      onDragStart={(e) => { e.dataTransfer.setData('text/activity', a.id); e.stopPropagation(); }}
      onClick={(e) => { e.stopPropagation(); setOpened(a); }}
      title={`${hm(new Date(a.due_at!))} · ${a.title}${a.lead_name ?? a.customer_name ? ` · ${a.lead_name ?? a.customer_name}` : ''}`}
    >
      <span className="ev-time">{hm(new Date(a.due_at!))}</span>
      <span className="ev-title">{a.title}</span>
      {!compact && (a.lead_name ?? a.customer_name) && <span className="ev-lead">{a.lead_name ?? a.customer_name}</span>}
    </div>
  );

  return (
    <div className="agenda">
      <aside className={`cal-side${filtersOpen ? ' open' : ''}`}>
        <button type="button" className="secondary cal-filters-toggle" aria-expanded={filtersOpen} aria-controls="cal-filters" onClick={() => setFiltersOpen((o) => !o)}>
          <span>Calendários</span>
          <span className="muted">{CALS.length - hidden.length} de {CALS.length}{showDone ? '' : ' · sem concluídas'}{noDate.length ? ` · ${noDate.length} sem data` : ''}</span>
          <span className="chev" aria-hidden>▾</span>
        </button>
        <div className="cal-filters" id="cal-filters">
        <div className="cal-side-head">
          <b>Calendários</b>
          <button type="button" className="icon-btn" aria-label="Novo evento" onClick={() => setEditing({ date: cursor })}>+</button>
        </div>
        <div className="cal-group">Atividades</div>
        {CALS.map((c) => {
          const on = !hidden.includes(c.type);
          return (
            <label key={c.type} className="cal-item">
              <input type="checkbox" checked={on} onChange={() => setHidden(on ? [...hidden, c.type] : hidden.filter((x) => x !== c.type))} style={{ accentColor: c.color }} />
              <span className="cal-dot" style={{ background: c.color }} aria-hidden />
              <span aria-hidden>{c.icon}</span> {c.label}
            </label>
          );
        })}
        <label className="cal-item" style={{ marginTop: '.5rem' }}>
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} /> Mostrar concluídas
        </label>
        {!!noDate.length && (
          <>
            <div className="cal-group">Sem data ({noDate.length})</div>
            <div className="cal-nodate">
              {noDate.slice(0, 8).map((a) => (
                <button key={a.id} type="button" className="cal-nodate-item" onClick={() => setOpened(a)}>
                  <span className="cal-dot" style={{ background: CAL[a.type].color }} aria-hidden /> {a.title}
                </button>
              ))}
            </div>
          </>
        )}
        </div>
      </aside>

      <section className="cal-main">
        <LoadMore p={paged} shown={data?.length ?? 0} noun="atividades neste período" />
        <div className="cal-toolbar">
          <button type="button" className="secondary" onClick={() => setCursor(startOfDay(new Date()))}>Hoje</button>
          <button type="button" className="icon-btn nav" aria-label="Anterior" onClick={() => move(-1)}>‹</button>
          <button type="button" className="icon-btn nav" aria-label="Próximo" onClick={() => move(1)}>›</button>
          <h1 className="cal-title">{title(view, cursor)}</h1>
          <div className="cal-toolbar-right">
            {isMgr && (
              <div className="seg" role="group" aria-label="De quem">
                <button type="button" className={scope === 'mine' ? 'on' : ''} aria-pressed={scope === 'mine'} onClick={() => setScope('mine')}>👤 Meus</button>
                <button type="button" className={scope === 'team' ? 'on' : ''} aria-pressed={scope === 'team'} onClick={() => setScope('team')}>👥 Time</button>
              </div>
            )}
            <div className="seg" role="group" aria-label="Visualização">
              {([['day', 'Dia'], ['week', 'Semana'], ['month', 'Mês']] as [View, string][]).map(([v, l]) => (
                <button key={v} type="button" className={view === v ? 'on' : ''} aria-pressed={view === v} onClick={() => setView(v)}>{l}</button>
              ))}
            </div>
            <button type="button" className="btn-new-ev" onClick={() => setEditing({ date: mobile && view === 'month' ? selDay : cursor })} aria-label="Novo evento">
              <span aria-hidden>+</span><span className="btn-new-ev-lbl"> Novo evento</span>
            </button>
          </div>
        </div>
        {(error || reschedule.error) && <p className="error">{error?.message ?? reschedule.error}</p>}

        {view === 'month' ? (
          <div className="cal-month">
            {WEEKDAYS.map((w) => <div key={w} className="cal-wd">{w}</div>)}
            {days.map((d) => {
              const evs = byDay.get(ymd(d)) ?? [];
              const out = d.getMonth() !== cursor.getMonth();
              return (
                <div
                  key={d.toISOString()}
                  className={`cal-cell ${out ? 'out' : ''} ${sameDay(d, today) ? 'today' : ''} ${mobile && sameDay(d, selDay) ? 'sel' : ''}`}
                  onClick={() => (mobile ? setSelDay(d) : setEditing({ date: d }))}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => dropOnDay(e, d)}
                >
                  <button type="button" className="cal-daynum" onClick={(e) => { e.stopPropagation(); if (mobile) setSelDay(d); else goDay(d); }}
                    aria-label={`${mobile ? 'Escolher' : 'Ver'} o dia ${d.toLocaleDateString('pt-BR')}${evs.length ? ` (${evs.length} evento${evs.length > 1 ? 's' : ''})` : ''}`} aria-pressed={mobile ? sameDay(d, selDay) : undefined}>{d.getDate()}</button>
                  {mobile && !!evs.length && (
                    <span className="cal-dots" aria-hidden>{evs.slice(0, 4).map((a) => <i key={a.id} style={{ background: CAL[a.type].color }} />)}</span>
                  )}
                  <div className="cal-evs">
                    {evs.slice(0, 3).map((a) => chip(a, true))}
                    {evs.length > 3 && <button type="button" className="ev-more" onClick={(e) => { e.stopPropagation(); goDay(d); }}>+{evs.length - 3} mais</button>}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
        {view === 'month' && mobile && (
          <section className="cal-daylist" aria-label={`Eventos de ${selDay.toLocaleDateString('pt-BR')}`}>
            <div className="row between">
              <h2>{cap(selDay.toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' }))}</h2>
              <button type="button" className="secondary sm" onClick={() => goDay(selDay)}>Ver dia</button>
            </div>
            {(byDay.get(ymd(selDay)) ?? []).map((a) => chip(a))}
            {!(byDay.get(ymd(selDay)) ?? []).length && <p className="muted">Nada marcado neste dia.</p>}
          </section>
        )}
        {view !== 'month' && (
          <TimeGrid days={days} byDay={byDay} today={today} chip={chip} onSlot={(d, h) => setEditing({ date: new Date(d.getFullYear(), d.getMonth(), d.getDate(), h) })}
            onDrop={dropOnDay} onDayClick={goDay} single={view === 'day'} />
        )}
      </section>

      {opened && (
        <EventDetails act={opened} onClose={() => setOpened(null)} onEdit={() => { setEditing({ act: opened }); setOpened(null); }}
          onChanged={() => { setOpened(null); reload(); undated.reload(); }} />
      )}
      {editing && (
        <EventForm act={editing.act} date={editing.date} isMgr={isMgr} onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); reload(); undated.reload(); }} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Semana / Dia: grade de horários
// ---------------------------------------------------------------------------
function TimeGrid({ days, byDay, today, chip, onSlot, onDrop, onDayClick, single }: {
  days: Date[]; byDay: Map<string, Act[]>; today: Date; chip: (a: Act, compact?: boolean) => JSX.Element;
  onSlot: (d: Date, h: number) => void; onDrop: (e: React.DragEvent, d: Date, h?: number) => void; onDayClick: (d: Date) => void; single: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => { scroller.current?.scrollTo({ top: HOUR_PX * 1.5 }); }, []); // começa perto das 8h30
  const now = new Date();
  const nowTop = (now.getHours() - HOURS[0] + now.getMinutes() / 60) * HOUR_PX;
  return (
    <div className="cal-time" style={{ ['--cols' as string]: days.length }}>
      <div className="cal-time-head">
        <div />
        {days.map((d) => (
          <button key={d.toISOString()} type="button" className={`cal-time-day ${sameDay(d, today) ? 'today' : ''}`} onClick={() => onDayClick(d)} disabled={single}>
            <span>{WEEKDAYS[d.getDay()]}</span><b>{d.getDate()}</b>
          </button>
        ))}
      </div>
      <div className="cal-time-body" ref={scroller}>
        <div className="cal-hours">{HOURS.map((h) => <div key={h} style={{ height: HOUR_PX }}>{String(h).padStart(2, '0')}:00</div>)}</div>
        {days.map((d) => {
          const evs = byDay.get(ymd(d)) ?? [];
          return (
            <div key={d.toISOString()} className={`cal-col ${sameDay(d, today) ? 'today' : ''}`}>
              {HOURS.map((h) => (
                <div key={h} className="cal-slot" style={{ height: HOUR_PX }} onClick={() => onSlot(d, h)}
                  onDragOver={(e) => e.preventDefault()} onDrop={(e) => onDrop(e, d, h)} />
              ))}
              {evs.map((a, i) => {
                const t = new Date(a.due_at!);
                const top = Math.max(0, (t.getHours() - HOURS[0] + t.getMinutes() / 60) * HOUR_PX);
                // eventos no mesmo horário ficam lado a lado
                const twins = evs.filter((x) => Math.abs(new Date(x.due_at!).getTime() - t.getTime()) < 30 * 60000);
                const idx = twins.indexOf(a);
                return (
                  <div key={a.id} className="cal-abs" style={{ top, height: HOUR_PX * 0.9 - 2, left: `${(idx / twins.length) * 100}%`, width: `${100 / twins.length}%`, zIndex: 2 + i }}>
                    {chip(a, !single)}
                  </div>
                );
              })}
              {sameDay(d, today) && nowTop > 0 && nowTop < HOURS.length * HOUR_PX && <div className="cal-now" style={{ top: nowTop }} aria-hidden />}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detalhes do evento
// ---------------------------------------------------------------------------
function EventDetails({ act, onClose, onEdit, onChanged }: { act: Act; onClose: () => void; onEdit: () => void; onChanged: () => void }) {
  const done = useSubmit(async () => { await api(`/activities/${act.id}/complete`, { method: 'POST' }); onChanged(); });
  const del = useSubmit(async () => { await api(`/activities/${act.id}`, { method: 'DELETE' }); onChanged(); });
  const c = CAL[act.type];
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="ev-title" onClick={onClose}>
      <div className="card modal stack ev-details" onClick={(e) => e.stopPropagation()} style={{ ['--ev' as string]: c.color }}>
        <div className="ev-details-head">
          <span className="ev-type"><span aria-hidden>{c.icon}</span> {c.label.replace(/s$/, '').replace(/õe$/, 'ão')}</span>
          {act.done_at ? <span className="badge won">Concluída</span> : act.due_at && new Date(act.due_at) < new Date() ? <span className="badge lost">Atrasada</span> : null}
        </div>
        <h2 id="ev-title" style={{ margin: 0 }}>{act.title}</h2>
        <dl className="cp-dl">
          <div><dt>Quando</dt><dd>{act.due_at ? new Date(act.due_at).toLocaleString('pt-BR', { dateStyle: 'full', timeStyle: 'short' }) : 'Sem data'}</dd></div>
          <div><dt>Responsável</dt><dd>{act.assigned_name ?? '—'}</dd></div>
          {act.lead_id && <div><dt>Lead</dt><dd><Link to={`/app/leads/${act.lead_id}`}>{act.lead_name ?? 'abrir'}</Link></dd></div>}
          {act.customer_id && <div><dt>Cliente da carteira</dt><dd><Link to={`/app/carteira/${act.customer_id}`}>{act.customer_name ?? 'abrir'}</Link></dd></div>}
          {act.meeting_url && <div><dt>Reunião</dt><dd><a href={act.meeting_url} target="_blank" rel="noopener noreferrer">Entrar na chamada</a></dd></div>}
        </dl>
        {act.notes && <p className="muted" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{act.notes}</p>}
        {(done.error || del.error) && <p className="error">{done.error ?? del.error}</p>}
        <div className="row">
          {!act.done_at && <button type="button" disabled={done.busy} onClick={() => done.run()}>✓ Concluir</button>}
          {!act.done_at && <button type="button" className="secondary" onClick={onEdit}>Editar</button>}
          <button type="button" className="secondary" disabled={del.busy} onClick={() => confirm('Excluir este evento?') && del.run()}>Excluir</button>
          <button type="button" className="secondary" onClick={onClose} style={{ marginLeft: 'auto' }}>Fechar</button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Novo / editar evento
// ---------------------------------------------------------------------------
function EventForm({ act, date, isMgr, onClose, onSaved }: { act?: Act; date?: Date; isMgr: boolean; onClose: () => void; onSaved: () => void }) {
  const { me } = useSession();
  const base = act?.due_at ? new Date(act.due_at) : date ?? new Date();
  const hasHour = !!act?.due_at || (date && (date.getHours() || date.getMinutes()));
  const [f, setF] = useState({
    type: (act?.type ?? 'call') as ActType,
    title: act?.title ?? '',
    day: ymd(base),
    time: hasHour ? hm(base) : '09:00',
    leadId: act?.lead_id ?? '',
    assignedTo: act?.assigned_to ?? me.user.id,
    meetingUrl: act?.meeting_url ?? '',
    notes: act?.notes ?? '',
  });
  const leads = useApi<any[]>(act ? null : '/leads?status=open');
  const users = useApi<any[]>(isMgr ? '/users' : null);
  const submit = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    const [hh, mm] = f.time.split(':').map(Number);
    const [y, mo, d] = f.day.split('-').map(Number);
    const dueAt = new Date(y, mo - 1, d, hh, mm).toISOString();
    const body: Record<string, unknown> = { type: f.type, title: f.title, dueAt, notes: f.notes || null, meetingUrl: f.type === 'meeting' && f.meetingUrl ? f.meetingUrl : null };
    if (isMgr) body.assignedTo = f.assignedTo;
    if (act) await api(`/activities/${act.id}`, { method: 'PATCH', body });
    else await api('/activities', { method: 'POST', body: { ...body, leadId: f.leadId || null } });
    onSaved();
  });
  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="evf-title" onClick={onClose}>
      <form className="card modal stack" onClick={(e) => e.stopPropagation()} onSubmit={submit.run}>
        <h2 id="evf-title" style={{ margin: 0 }}>{act ? 'Editar evento' : 'Novo evento'}</h2>
        <div className="ev-type-pick" role="radiogroup" aria-label="Tipo">
          {CALS.map((c) => (
            <button key={c.type} type="button" role="radio" aria-checked={f.type === c.type} className={f.type === c.type ? 'on' : ''}
              style={{ ['--ev' as string]: c.color }} onClick={() => setF({ ...f, type: c.type })}>
              <span aria-hidden>{c.icon}</span> {c.label.replace(/s$/, '').replace(/õe$/, 'ão')}
            </button>
          ))}
        </div>
        <label>Título<input required autoFocus maxLength={200} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Ex.: Ligar para confirmar a proposta" /></label>
        <div className="form-grid">
          <label>Dia<input type="date" required value={f.day} onChange={(e) => setF({ ...f, day: e.target.value })} /></label>
          <label>Hora<input type="time" required value={f.time} onChange={(e) => setF({ ...f, time: e.target.value })} /></label>
        </div>
        {!act && (
          <label>Lead (opcional)
            <select value={f.leadId} onChange={(e) => setF({ ...f, leadId: e.target.value })}>
              <option value="">Sem lead</option>
              {leads.data?.map((l) => <option key={l.id} value={l.id}>{l.name}{l.company ? ` — ${l.company}` : ''}</option>)}
            </select>
          </label>
        )}
        {isMgr && (
          <label>Responsável
            <select value={f.assignedTo} onChange={(e) => setF({ ...f, assignedTo: e.target.value })}>
              {(users.data ?? [{ id: me.user.id, name: me.user.name }]).filter((u: any) => u.status !== 'inactive').map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </label>
        )}
        {f.type === 'meeting' && (
          <label>Link da videochamada<input type="url" pattern="https://.*" value={f.meetingUrl} onChange={(e) => setF({ ...f, meetingUrl: e.target.value })} placeholder="https://meet.google.com/…" /></label>
        )}
        <label>Observações<textarea rows={3} maxLength={5000} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></label>
        {submit.error && <p className="error">{submit.error}</p>}
        <div className="row">
          <button disabled={submit.busy}>{submit.busy ? 'Salvando…' : act ? 'Salvar' : 'Criar evento'}</button>
          <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
        </div>
      </form>
    </div>
  );
}
