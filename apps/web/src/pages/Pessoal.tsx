import { useState } from 'react';
import { Link, Navigate, NavLink, Outlet } from 'react-router-dom';
import { brl, can, dateTimeBR, useApi } from '../lib/api';
import { useSession } from '../lib/session';
import { MyGoals } from './Metas';

interface Kpi { value: number; origin: string }
interface Dash {
  kpis: Record<'leads' | 'mqls' | 'wonCount' | 'wonValueCents' | 'conversionRate' | 'forecastCents', Kpi> & { openProposals: Kpi & { valueCents: number } };
  forecastByTemperature: { hot: number; warm: number; cold: number; proposals: number };
}
interface RankRow { position: number; userId: string; name: string; won: number; valueCents: number; me: boolean }
interface LeadRow { id: string; name: string; company: string | null; status: string; inactivity: 'ok' | 'attention' | 'risk' | 'critical' | null; inactive_days: number | null; value_cents: string }
interface Act { id: string; title: string; type: string; due_at: string | null; done_at: string | null; lead_id: string | null; lead_name: string | null }

const iso = (d: Date) => d.toISOString().slice(0, 10);
const INACT_LABEL = { attention: 'Atenção', risk: 'Em risco', critical: 'Crítico' } as const;

/** Indicadores → Gestão: Comercial e Marketing em abas (gerente para cima). */
export function Gestao() {
  const { me } = useSession();
  // Gestão: padrão de gerente para cima; a Gestão de acesso pode liberar para vendedor
  if (!me.access.items['indicadores.gestao']) return <Navigate to="/app/indicadores/pessoal" replace />;
  return (
    <div>
      <div className="page-tabs" role="tablist" aria-label="Indicadores de gestão">
        <NavLink to="/app/indicadores/gestao/comercial" role="tab">Comercial</NavLink>
        <NavLink to="/app/indicadores/gestao/marketing" role="tab">Marketing</NavLink>
      </div>
      <Outlet />
    </div>
  );
}

/**
 * Indicadores → Pessoal: os números da própria pessoa (para o vendedor no dia a dia).
 * O ranking mostra todos os vendedores (só totais).
 */
export function Pessoal() {
  const { me } = useSession();
  const [from, setFrom] = useState(iso(new Date(Date.now() - 30 * 86400000)));
  const [to, setTo] = useState(iso(new Date()));
  const dash = useApi<Dash>(`/dashboard?scope=me&from=${from}&to=${to}`);
  const rank = useApi<RankRow[]>(`/dashboard/ranking?from=${from}&to=${to}`);
  // Só os leads em que a pessoa é a responsável (vale também para gerente/admin aqui)
  const leads = useApi<LeadRow[]>(`/leads?status=open&ownerId=${me.user.id}`);
  const startToday = new Date(); startToday.setHours(0, 0, 0, 0);
  const endToday = new Date(startToday.getTime() + 86400000);
  const acts = useApi<Act[]>(`/activities?mine=true&open=true&to=${encodeURIComponent(endToday.toISOString())}`);

  const k = dash.data?.kpis;
  const cards: [string, string, string][] = k ? [
    ['Meus leads no período', String(k.leads.value), k.leads.origin],
    ['Propostas abertas', `${k.openProposals.value} · ${brl(k.openProposals.valueCents)}`, k.openProposals.origin],
    ['Negócios ganhos', String(k.wonCount.value), k.wonCount.origin],
    ['Valor vendido', brl(k.wonValueCents.value), k.wonValueCents.origin],
    ['Conversão', `${(k.conversionRate.value * 100).toFixed(1)}%`, k.conversionRate.origin],
    ['Previsão de fechamento', brl(k.forecastCents.value), k.forecastCents.origin],
  ] : [];
  const alerts = (leads.data ?? []).filter((l) => l.inactivity && l.inactivity !== 'ok').sort((a, b) => (b.inactive_days ?? 0) - (a.inactive_days ?? 0));
  const myRank = rank.data?.find((r) => r.me);
  const maxRank = Math.max(1, ...(rank.data ?? []).map((r) => r.valueCents));
  const overdue = (acts.data ?? []).filter((a) => a.due_at && new Date(a.due_at) < startToday);
  const today = (acts.data ?? []).filter((a) => a.due_at && new Date(a.due_at) >= startToday);

  return (
    <div className="pessoal">
      <div className="row between">
        <div>
          <h1 style={{ marginBottom: '.15rem' }}>Olá, {me.user.name.split(' ')[0]}!</h1>
          <small className="muted">Seus números {myRank ? <>· você está em <b>{myRank.position}º</b> no ranking</> : null}</small>
        </div>
        <div className="row">
          <input type="date" aria-label="De" value={from} onChange={(e) => setFrom(e.target.value)} style={{ width: 160 }} />
          <input type="date" aria-label="Até" value={to} onChange={(e) => setTo(e.target.value)} style={{ width: 160 }} />
        </div>
      </div>
      {dash.error && <p className="error">{dash.error.message}</p>}

      <div className="kpi-row">
        {cards.map(([label, value, origin]) => (
          <div key={label} className="card kpi" title={origin}>
            <div className="label">{label}</div>
            <div className="value">{value}</div>
          </div>
        ))}
      </div>

      <MyGoals />

      <div className="pessoal-grid">
        <section className="card">
          <h2 className="sec-title">Minha agenda de hoje</h2>
          {!acts.data ? <p className="muted">Carregando…</p> : !today.length && !overdue.length ? (
            <p className="muted">Nada para hoje. <Link to="/app/agenda">Abrir a agenda</Link></p>
          ) : (
            <ul className="plain-list">
              {overdue.map((a) => (
                <li key={a.id} className="late"><span className="badge lost">Atrasada</span> {a.title}{a.lead_name && <> · <Link to={`/app/leads/${a.lead_id}`}>{a.lead_name}</Link></>} <small className="muted">{dateTimeBR(a.due_at)}</small></li>
              ))}
              {today.map((a) => (
                <li key={a.id}><b>{new Date(a.due_at!).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</b> {a.title}{a.lead_name && <> · <Link to={`/app/leads/${a.lead_id}`}>{a.lead_name}</Link></>}</li>
              ))}
            </ul>
          )}
        </section>

        <section className="card">
          <h2 className="sec-title">Leads pedindo contato</h2>
          {!leads.data ? <p className="muted">Carregando…</p> : !alerts.length ? <p className="muted">Nenhum lead parado. 👏</p> : (
            <ul className="plain-list">
              {alerts.slice(0, 8).map((l) => (
                <li key={l.id}>
                  <span className={`inact-pill inact-${l.inactivity}`}>{INACT_LABEL[l.inactivity as keyof typeof INACT_LABEL]}</span>{' '}
                  <Link to={`/app/leads/${l.id}`}>{l.name}</Link>{l.company ? ` — ${l.company}` : ''} <small className="muted">{l.inactive_days} dias sem contato</small>
                </li>
              ))}
              {alerts.length > 8 && <li className="muted">e mais {alerts.length - 8}…</li>}
            </ul>
          )}
        </section>

        <section className="card">
          <h2 className="sec-title">Ranking de vendedores</h2>
          {!rank.data ? <p className="muted">Carregando…</p> : (
            <ol className="rank">
              {rank.data.map((r) => (
                <li key={r.userId} className={r.me ? 'me' : ''}>
                  <span className="rank-pos">{r.position <= 3 ? ['🥇', '🥈', '🥉'][r.position - 1] : `${r.position}º`}</span>
                  <span className="rank-name">{r.name}{r.me && ' (você)'}</span>
                  <span className="rank-bar"><span style={{ width: `${(r.valueCents / maxRank) * 100}%` }} /></span>
                  <span className="rank-val">{brl(r.valueCents)} <small className="muted">· {r.won} ganho(s)</small></span>
                </li>
              ))}
            </ol>
          )}
        </section>

        {!!dash.data?.forecastByTemperature.proposals && (
          <section className="card">
            <h2 className="sec-title">Minhas propostas para fechar este mês</h2>
            <div className="temp-sum">
              <div className="temp temp-hot">🔥 Quente <b>{brl(dash.data.forecastByTemperature.hot)}</b></div>
              <div className="temp temp-warm">🌤 Morno <b>{brl(dash.data.forecastByTemperature.warm)}</b></div>
              <div className="temp temp-cold">❄ Frio <b>{brl(dash.data.forecastByTemperature.cold)}</b></div>
            </div>
            <p className="muted" style={{ margin: '.6rem 0 0', fontSize: '.85rem' }}><Link to="/app/propostas">Ver minhas propostas</Link></p>
          </section>
        )}
      </div>
    </div>
  );
}
