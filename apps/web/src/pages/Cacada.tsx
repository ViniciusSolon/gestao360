import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { api, dateTimeBR, useApi, useSubmit } from '../lib/api';

/**
 * Caçadas ao vivo: busca negócios locais (API oficial do Google Places) e mostra no mapa, com
 * radar, enquanto chegam. "Bairro a bairro" passa do limite de 60 lugares por busca do Google.
 */

interface Rect { south: number; west: number; north: number; east: number }
interface City { name: string; lat: number; lon: number; viewport: Rect }
interface Bairro { name: string; lat: number; lon: number }
interface Status { enabled: boolean; dailyLimit: number; usedToday: number }
interface Hunt {
  id: string; query: string; city: string; mode: 'cidade' | 'bairros'; center_lat: number; center_lon: number;
  status: 'running' | 'done' | 'canceled' | 'failed' | 'limit'; sweeps_total: number; sweeps_done: number;
  places_found: number; requests: number; error: string | null; created_at: string; created_by_name?: string | null;
}
interface Sweep extends Rect { idx: number; label: string | null; status: 'pending' | 'running' | 'done' | 'failed'; pages: number; found: number; error: string | null }
interface Place {
  id: number; sweep_idx: number | null; name: string; category: string | null; phone: string | null; website: string | null;
  address: string | null; bairro: string | null; lat: number; lon: number; rating: number | null; reviews: number | null;
  maps_url: string | null; lead_id: string | null;
}
interface FeedItem { id: number; text: string; tone: 'info' | 'stage' | 'done' | 'bad' | 'place' }

const POLL_MS = 1200;
const STATUS_LABEL: Record<Hunt['status'], string> = {
  running: 'Caçando…', done: 'Concluída', canceled: 'Parada', failed: 'Falhou', limit: 'Limite do dia',
};

export function Cacada() {
  const status = useApi<Status>('/prospect/status');
  const history = useApi<Hunt[]>('/prospect/hunts');
  const [huntId, setHuntId] = useState<string | null>(null);
  const st = status.data;

  if (status.error) return <p className="error">{status.error.message}</p>;
  if (!st) return <p className="muted">Carregando…</p>;
  if (!st.enabled) {
    return (
      <section className="card hunt-off">
        <h2 style={{ marginTop: 0 }}>🎯 Caçada de clientes</h2>
        <p>Busque negócios por tipo e cidade (ex.: <b>dentista em Porto Alegre</b>) e veja os lugares aparecendo no mapa em tempo real, bairro a bairro.</p>
        <p className="muted">A Caçada ainda não foi ativada para a sua empresa. Fale com a Lever 360 para ativar.</p>
      </section>
    );
  }
  return (
    <div className="hunt">
      {huntId
        ? <LiveHunt key={huntId} id={huntId} onBack={() => { setHuntId(null); history.reload(); status.reload(); }} onUsage={status.reload} />
        : <NewHunt st={st} onStarted={(id) => { setHuntId(id); status.reload(); }} onUsage={status.reload} />}
      {!huntId && !!history.data?.length && (
        <section className="card hunt-history">
          <h3 style={{ marginTop: 0 }}>Caçadas anteriores</h3>
          <ul>
            {history.data.map((h) => (
              <li key={h.id}>
                <button type="button" className="link-btn" onClick={() => setHuntId(h.id)}>{h.query} · {h.city}</button>
                <small className="muted"> {dateTimeBR(h.created_at)} · {h.places_found} lugares · {STATUS_LABEL[h.status]}{h.created_by_name ? ` · ${h.created_by_name}` : ''}</small>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function NewHunt({ st, onStarted, onUsage }: { st: Status; onStarted: (id: string) => void; onUsage: () => void }) {
  const [query, setQuery] = useState('');
  const [cityText, setCityText] = useState('');
  const [area, setArea] = useState<{ city: City; bairros: Bairro[]; source: 'osm' | 'zonas' } | null>(null);
  const [mode, setMode] = useState<'cidade' | 'bairros'>('bairros');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const left = Math.max(0, st.dailyLimit - st.usedToday);

  const findCity = useSubmit(async (e?: FormEvent) => {
    e?.preventDefault();
    const r = await api<{ city: City; bairros: Bairro[]; source: 'osm' | 'zonas' }>('/prospect/areas', { method: 'POST', body: { city: cityText.trim() } });
    setArea(r);
    setPicked(new Set(r.bairros.slice(0, 80).map((b) => b.name)));
    setMode(r.bairros.length ? 'bairros' : 'cidade');
    onUsage();
  });
  const start = useSubmit(async () => {
    if (!area) return;
    const bairros = area.bairros.filter((b) => picked.has(b.name)).slice(0, 80);
    const h = await api<Hunt>('/prospect/hunts', { method: 'POST', body: { query: query.trim(), city: area.city, mode, bairros: mode === 'bairros' ? bairros : [] } });
    onStarted(h.id);
  });
  const visible = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (area?.bairros ?? []).filter((b) => !f || b.name.toLowerCase().includes(f));
  }, [area, filter]);
  const n = mode === 'bairros' ? picked.size : 1;
  const maxCalls = n * 3;

  return (
    <section className="card hunt-new">
      <h2 style={{ marginTop: 0 }}>🎯 Nova caçada</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        Busque negócios por tipo e cidade e veja os lugares aparecendo no mapa. O Google entrega no máximo 60 lugares por busca:
        varrendo <b>bairro a bairro</b>, a caçada passa desse limite.
      </p>
      <form className="hunt-form" onSubmit={findCity.run}>
        <label>O que procurar<input required minLength={2} maxLength={120} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Ex.: dentista, pet shop, academia" /></label>
        <label>Cidade<input required minLength={2} maxLength={120} value={cityText} onChange={(e) => { setCityText(e.target.value); setArea(null); }} placeholder="Ex.: Porto Alegre, RS" /></label>
        <button className="secondary" disabled={findCity.busy || cityText.trim().length < 2}>{findCity.busy ? 'Buscando…' : area ? 'Buscar de novo' : 'Buscar cidade'}</button>
      </form>
      {findCity.error && <p className="error">{findCity.error}</p>}

      {area && (
        <div className="stack" style={{ gap: '.7rem', marginTop: '.8rem' }}>
          <p style={{ margin: 0 }}>📍 <b>{area.city.name}</b></p>
          <div className="seg" role="radiogroup" aria-label="Como varrer">
            <button type="button" role="radio" aria-checked={mode === 'bairros'} className={mode === 'bairros' ? 'on' : ''} onClick={() => setMode('bairros')} disabled={!area.bairros.length}>
              Bairro a bairro ({area.bairros.length} {area.source === 'zonas' ? 'zonas' : 'bairros'})
            </button>
            <button type="button" role="radio" aria-checked={mode === 'cidade'} className={mode === 'cidade' ? 'on' : ''} onClick={() => setMode('cidade')}>Cidade inteira (até 60)</button>
          </div>
          {area.source === 'zonas' && mode === 'bairros' && <small className="muted">Esta cidade não tem bairros no mapa aberto: dividimos em zonas de ~2,5 km.</small>}
          {mode === 'bairros' && (
            <div className="hunt-bairros">
              <div className="row wrap" style={{ gap: '.4rem' }}>
                <input type="search" placeholder="Filtrar bairros" aria-label="Filtrar bairros" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ flex: 1, minWidth: 160 }} />
                <button type="button" className="secondary sm" onClick={() => setPicked(new Set(area.bairros.slice(0, 80).map((b) => b.name)))}>Todos</button>
                <button type="button" className="secondary sm" onClick={() => setPicked(new Set())}>Nenhum</button>
              </div>
              <div className="hunt-bairros-list" role="group" aria-label="Bairros">
                {visible.map((b) => (
                  <label key={b.name} className="hunt-chk">
                    <input type="checkbox" checked={picked.has(b.name)} onChange={(e) => setPicked((s) => {
                      const x = new Set(s);
                      if (e.target.checked) { if (x.size < 80) x.add(b.name); } else x.delete(b.name);
                      return x;
                    })} /> {b.name}
                  </label>
                ))}
              </div>
              <small className="muted">{picked.size} selecionado(s){area.bairros.length > 80 ? ' · no máximo 80 por caçada' : ''}</small>
            </div>
          )}
          <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>
            Esta caçada usa até <b>{maxCalls}</b> busca(s) no Google. Hoje restam <b>{left}</b> de {st.dailyLimit}.
            {maxCalls > left ? ' Ela vai parar quando o limite acabar.' : ''}
          </p>
          {start.error && <p className="error">{start.error}</p>}
          <div>
            <button type="button" disabled={start.busy || query.trim().length < 2 || (mode === 'bairros' && !picked.size) || left < 1} onClick={() => start.run()}>
              {start.busy ? 'Iniciando…' : '▶ Iniciar varredura'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function LiveHunt({ id, onBack, onUsage }: { id: string; onBack: () => void; onUsage: () => void }) {
  const [hunt, setHunt] = useState<Hunt | null>(null);
  const [sweeps, setSweeps] = useState<Sweep[]>([]);
  const [places, setPlaces] = useState<Place[]>([]);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState<'todos' | 'sem_site' | 'telefone'>('todos');
  const [focus, setFocus] = useState<number | null>(null);
  const cursor = useRef(0);
  const prevSweeps = useRef<Map<number, string>>(new Map());
  const feedSeq = useRef(0);
  const firstLoad = useRef(true);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const push = (items: Omit<FeedItem, 'id'>[]) => {
      if (!items.length) return;
      setFeed((f) => [...items.map((x) => ({ ...x, id: ++feedSeq.current })).reverse(), ...f].slice(0, 60));
    };
    const tick = async () => {
      try {
        const r = await api<{ hunt: Hunt; sweeps: Sweep[]; places: Place[] }>(`/prospect/hunts/${id}?after=${cursor.current}`);
        if (stop) return;
        const items: Omit<FeedItem, 'id'>[] = [];
        const total = r.sweeps.length;
        if (!firstLoad.current) {
          for (const s of r.sweeps) {
            const before = prevSweeps.current.get(s.idx);
            const where = s.label ?? 'cidade inteira';
            if (s.status === 'running' && before === 'pending') items.push({ tone: 'stage', text: `📍 ${total > 1 ? `${s.idx + 1}/${total} · ` : ''}${where}` });
            if (s.status === 'done' && before !== 'done') items.push({ tone: 'done', text: `✔ ${where}: ${s.found} lugares novos` });
            if (s.status === 'failed' && before !== 'failed') items.push({ tone: 'bad', text: `✖ ${where}: ${s.error ?? 'falhou'}` });
          }
          for (const p of r.places.slice(-8)) items.push({ tone: 'place', text: `＋ ${p.name}${p.rating != null ? ` · ★ ${p.rating.toFixed(1)}` : ''}` });
        } else if (r.hunt.status === 'running') {
          items.push({ tone: 'info', text: `🛰 Caçando “${r.hunt.query}” em ${r.hunt.city}` });
        }
        prevSweeps.current = new Map(r.sweeps.map((s) => [s.idx, s.status]));
        if (r.places.length) {
          cursor.current = r.places[r.places.length - 1].id;
          setPlaces((all) => [...all, ...r.places]);
        }
        if (!firstLoad.current && r.hunt.status !== 'running' && hunt?.status === 'running') {
          items.push({ tone: r.hunt.status === 'done' ? 'done' : 'bad', text: r.hunt.status === 'done' ? `🏁 Caçada concluída: ${r.hunt.places_found} lugares` : `■ ${STATUS_LABEL[r.hunt.status]}${r.hunt.error ? `: ${r.hunt.error}` : ''}` });
        }
        firstLoad.current = false;
        push(items);
        setHunt(r.hunt);
        setSweeps(r.sweeps);
        setErr(null);
        if (r.hunt.status === 'running') timer = setTimeout(tick, POLL_MS);
        else onUsage();
      } catch (e) {
        if (stop) return;
        setErr((e as Error).message);
        timer = setTimeout(tick, POLL_MS * 3);
      }
    };
    tick();
    return () => { stop = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, hunt?.status === 'running']);

  const cancel = useSubmit(async () => {
    await api(`/prospect/hunts/${id}/cancel`, { method: 'POST' });
  });
  const toLead = useSubmit(async (p: Place) => {
    const l = await api<{ id: string }>(`/prospect/places/${p.id}/lead`, { method: 'POST' });
    setPlaces((all) => all.map((x) => (x.id === p.id ? { ...x, lead_id: l.id } : x)));
  });

  const shown = useMemo(() => {
    const list = filter === 'sem_site' ? places.filter((p) => !p.website) : filter === 'telefone' ? places.filter((p) => p.phone) : places;
    return [...list].reverse();
  }, [places, filter]);
  const active = sweeps.find((s) => s.status === 'running') ?? null;
  const running = hunt?.status === 'running';
  const pct = hunt && hunt.sweeps_total ? Math.round((hunt.sweeps_done / hunt.sweeps_total) * 100) : 0;
  const noSite = places.filter((p) => !p.website).length;

  return (
    <section className="hunt-live">
      <div className="row between wrap" style={{ gap: '.5rem' }}>
        <div>
          <button type="button" className="link-btn" onClick={onBack}>← Nova caçada</button>
          <h2 style={{ margin: '.2rem 0 0' }}>{hunt ? `${hunt.query} · ${hunt.city}` : 'Carregando…'}</h2>
        </div>
        {hunt && (
          <div className="row wrap" style={{ gap: '.4rem', alignItems: 'center' }}>
            <span className={`badge ${running ? 'hunt-on' : hunt.status === 'done' ? 'active' : hunt.status === 'canceled' ? 'draft' : 'lost'}`}>{STATUS_LABEL[hunt.status]}</span>
            {running && <button type="button" className="secondary sm" disabled={cancel.busy} onClick={() => cancel.run()}>■ Parar</button>}
          </div>
        )}
      </div>
      {err && <p className="error">{err}</p>}
      {cancel.error && <p className="error">{cancel.error}</p>}
      {hunt?.error && !running && <p className={hunt.status === 'limit' ? 'banner' : 'error'}>{hunt.error}</p>}

      {hunt && (
        <div className="hunt-stats" aria-live="polite">
          <div><b>{places.length}</b><small>lugares</small></div>
          <div><b>{noSite}</b><small>sem site</small></div>
          <div><b>{hunt.sweeps_done}/{hunt.sweeps_total}</b><small>{hunt.mode === 'bairros' ? 'bairros' : 'varredura'}</small></div>
          <div><b>{hunt.requests}</b><small>buscas no Google</small></div>
        </div>
      )}
      {hunt && running && <div className="hunt-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Progresso"><span style={{ width: `${Math.max(4, pct)}%` }} /></div>}

      <div className="hunt-grid">
        {hunt && <HuntMap hunt={hunt} sweeps={sweeps} places={places} active={active} running={running} focus={focus} />}
        <ol className="hunt-feed" aria-label="Acontecendo agora">
          {feed.length === 0 && <li className="muted">{running ? 'Ligando o radar…' : 'Sem eventos nesta sessão.'}</li>}
          {feed.map((f) => <li key={f.id} className={`hf-${f.tone}`}>{f.text}</li>)}
        </ol>
      </div>

      <div className="row between wrap" style={{ gap: '.5rem', marginTop: '.8rem' }}>
        <h3 style={{ margin: 0 }}>Lugares encontrados</h3>
        <div className="seg" role="group" aria-label="Filtro de lugares">
          <button type="button" className={filter === 'todos' ? 'on' : ''} aria-pressed={filter === 'todos'} onClick={() => setFilter('todos')}>Todos</button>
          <button type="button" className={filter === 'sem_site' ? 'on' : ''} aria-pressed={filter === 'sem_site'} onClick={() => setFilter('sem_site')}>Sem site</button>
          <button type="button" className={filter === 'telefone' ? 'on' : ''} aria-pressed={filter === 'telefone'} onClick={() => setFilter('telefone')}>Com telefone</button>
        </div>
      </div>
      {toLead.error && <p className="error">{toLead.error}</p>}
      <ul className="hunt-places">
        {shown.slice(0, 500).map((p) => (
          <li key={p.id} className={`card hunt-place${focus === p.id ? ' on' : ''}`}>
            <button type="button" className="hunt-place-main" onClick={() => setFocus(p.id)} title="Ver no mapa">
              <strong>{p.name}</strong>
              <small className="muted">{[p.category, p.bairro].filter(Boolean).join(' · ')}</small>
              <small>
                {p.rating != null ? `★ ${p.rating.toFixed(1)} (${p.reviews ?? 0})` : 'Sem avaliações'}
                {' · '}{p.website ? 'tem site' : <b className="hunt-gap">sem site</b>}
              </small>
            </button>
            <div className="hunt-place-actions">
              {p.phone && <a href={`tel:${p.phone.replace(/[^\d+]/g, '')}`} className="hunt-phone">{p.phone}</a>}
              <div className="row nowrap" style={{ gap: '.3rem' }}>
                {p.maps_url && <a className="secondary sm btn-link" href={p.maps_url} target="_blank" rel="noopener noreferrer">Maps</a>}
                {p.website && <a className="secondary sm btn-link" href={p.website} target="_blank" rel="noopener noreferrer nofollow">Site</a>}
                {p.lead_id
                  ? <Link className="sm btn-link hunt-lead-ok" to={`/app/leads/${p.lead_id}`}>✓ Lead</Link>
                  : <button type="button" className="sm" disabled={toLead.busy} onClick={() => toLead.run(p)}>+ Lead</button>}
              </div>
            </div>
          </li>
        ))}
      </ul>
      {places.length === 0 && !running && hunt && <p className="muted">Nenhum lugar encontrado.</p>}
      <p className="muted" style={{ fontSize: '.75rem' }}>Dados do Google (Places API). Mapa © colaboradores do OpenStreetMap.</p>
    </section>
  );
}

const pinIcon = (p: Place, fresh: boolean) => L.divIcon({
  className: `hunt-pin${p.website ? '' : ' gap'}${p.lead_id ? ' lead' : ''}${fresh ? ' fresh' : ''}`,
  iconSize: [14, 14],
  html: '<span></span>',
});
const SWEEP_STYLE: Record<Sweep['status'], L.PathOptions> = {
  pending: { color: '#94a3b8', weight: 1, dashArray: '4 4', fillOpacity: 0.02 },
  running: { color: '#22c55e', weight: 2, fillOpacity: 0.08 },
  done: { color: '#6366f1', weight: 1, fillOpacity: 0.05 },
  failed: { color: '#ef4444', weight: 1, fillOpacity: 0.05 },
};

function HuntMap({ hunt, sweeps, places, active, running, focus }: {
  hunt: Hunt; sweeps: Sweep[]; places: Place[]; active: Sweep | null; running: boolean; focus: number | null;
}) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const rects = useRef<L.LayerGroup | null>(null);
  const pins = useRef<Map<number, L.Marker>>(new Map());
  const radar = useRef<L.Marker | null>(null);
  const fitted = useRef(false);

  useEffect(() => {
    if (!el.current) return;
    const m = L.map(el.current, { zoomControl: true, attributionControl: true }).setView([hunt.center_lat, hunt.center_lon], 12);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
    }).addTo(m);
    rects.current = L.layerGroup().addTo(m);
    map.current = m;
    const markers = pins.current;
    return () => { m.remove(); map.current = null; markers.clear(); radar.current = null; fitted.current = false; };
  }, [hunt.id, hunt.center_lat, hunt.center_lon]);

  // varreduras (quadrados) e enquadramento inicial
  useEffect(() => {
    const m = map.current;
    const g = rects.current;
    if (!m || !g) return;
    g.clearLayers();
    for (const s of sweeps) {
      L.rectangle([[s.south, s.west], [s.north, s.east]], { ...SWEEP_STYLE[s.status], interactive: false }).addTo(g);
    }
    if (!fitted.current && sweeps.length) {
      const b = L.latLngBounds(sweeps.flatMap((s) => [[s.south, s.west], [s.north, s.east]] as [number, number][]));
      m.fitBounds(b, { padding: [16, 16] });
      fitted.current = true;
    }
  }, [sweeps]);

  // radar no bairro sendo varrido
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    if (!running) { radar.current?.remove(); radar.current = null; return; }
    const c: [number, number] = active ? [(active.south + active.north) / 2, (active.west + active.east) / 2] : [hunt.center_lat, hunt.center_lon];
    if (!radar.current) {
      radar.current = L.marker(c, { interactive: false, keyboard: false, icon: L.divIcon({ className: 'hunt-radar', iconSize: [200, 200], html: '<span class="hr-ring"></span><span class="hr-sweep"></span>' }) }).addTo(m);
    } else radar.current.setLatLng(c);
    if (active && !m.getBounds().contains(c)) m.panTo(c);
  }, [active?.idx, running, hunt.center_lat, hunt.center_lon]); // eslint-disable-line react-hooks/exhaustive-deps

  // lugares (os novos "pulam" no mapa)
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    const isFirst = pins.current.size === 0;
    for (const p of places) {
      const cur = pins.current.get(p.id);
      if (cur) { cur.setIcon(pinIcon(p, false)); continue; }
      const mk = L.marker([p.lat, p.lon], { icon: pinIcon(p, !isFirst), title: p.name, riseOnHover: true }).addTo(m);
      const box = document.createElement('div');
      const t = document.createElement('strong');
      t.textContent = p.name;
      const info = document.createElement('div');
      info.textContent = [p.category, p.rating != null ? `★ ${p.rating.toFixed(1)} (${p.reviews ?? 0})` : null, p.phone, p.website ? 'tem site' : 'sem site'].filter(Boolean).join(' · ');
      box.append(t, info);
      mk.bindPopup(box);
      pins.current.set(p.id, mk);
    }
  }, [places]);

  useEffect(() => {
    const mk = focus != null ? pins.current.get(focus) : null;
    if (mk && map.current) { map.current.setView(mk.getLatLng(), Math.max(map.current.getZoom(), 15)); mk.openPopup(); el.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
  }, [focus]);

  return <div ref={el} className="hunt-map" role="region" aria-label="Mapa da caçada" />;
}
