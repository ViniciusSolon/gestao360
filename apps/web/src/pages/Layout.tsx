import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { api, can, ROLE_LABEL } from '../lib/api';
import { useSession } from '../lib/session';
import { createPipelineInteractive, usePipelines } from '../lib/pipelines';
import { ThemeToggle } from '../lib/theme';
import { CallDock } from '../lib/calls';
import { NotificationBell } from '../lib/Notifications';
import { menuOf } from '../lib/access';
import { GESTAO_BASE, GESTAO_MENU } from '../gestao/menu';

/** Grupo expansível do menu: clicar abre as abas e já leva para a primeira. */
function NavGroup({ id, label, base, tabs, alsoActive, extra }: { id: string; label: string; base: string; tabs: { to: string; label: string }[]; alsoActive?: boolean; extra?: ReactNode }) {
  const nav = useNavigate();
  const { pathname } = useLocation();
  const inside = !!alsoActive || pathname.startsWith(base);
  const [open, setOpen] = useState(inside);
  useEffect(() => { if (inside) setOpen(true); }, [inside]);
  return (
    <div className={`nav-group ${open ? 'open' : ''}`}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          if (!open && !inside && tabs[0]) nav(tabs[0].to);
          setOpen(!open || !inside);
        }}
      >
        <span>{label}</span><span className="chev" aria-hidden>▾</span>
      </button>
      {open && (
        <div className="nav-sub" id={id}>
          {tabs.map((t) => <NavLink key={t.to} to={t.to}>{t.label}</NavLink>)}
          {extra}
        </div>
      )}
    </div>
  );
}

export function AppLayout() {
  const { me } = useSession();
  const nav = useNavigate();
  const { pathname } = useLocation();
  const pipelines = usePipelines(me.tenant.id);
  // Dois módulos: Lever Vendas (CRM) e Lever Gestão (ERP, em construção: gestores para cima)
  const showGestao = can(me.user.role, 'manager');
  const inGestao = showGestao && pathname.startsWith(GESTAO_BASE);

  const logout = async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    nav('/login');
  };
  return (
    <div className="shell">
      <nav className="side">
        <div className="brand">Lever 360</div>
        <div className="tenant">{me.tenant.name} · {me.user.name} ({ROLE_LABEL[me.user.role]})</div>
        <NotificationBell />
        {showGestao && (
          <div className="seg module-switch" role="group" aria-label="Módulo">
            <NavLink to="/app" end className={() => (inGestao ? '' : 'on')} aria-current={inGestao ? undefined : 'page'}>Vendas</NavLink>
            <NavLink to={`${GESTAO_BASE}/dashboard`} className={() => (inGestao ? 'on' : '')} aria-current={inGestao ? 'page' : undefined}>Gestão</NavLink>
          </div>
        )}
        {inGestao && GESTAO_MENU.map((g) => (g.items.length === 1
          ? <NavLink key={g.key} to={`${GESTAO_BASE}/${g.items[0].path}`}>{g.label}</NavLink>
          : <NavGroup key={g.key} id={`nav-g-${g.key}`} label={g.label} base={`${GESTAO_BASE}/${g.key}`}
              tabs={g.items.map((i) => ({ to: `${GESTAO_BASE}/${i.path}`, label: i.label }))} />))}
        {/* Menu montado pela Gestão de acesso: o que o cargo vê e em que ordem */}
        {!inGestao && menuOf(me.access).map((g) => {
          if (g.key === 'funil') {
            return (
              <NavGroup
                key={g.key} id="nav-funis" label={g.label} base={g.base}
                tabs={(pipelines.data ?? []).map((p) => ({ to: `/app/funil/${p.id}`, label: p.name }))}
                extra={can(me.user.role, 'admin') && (
                  <button type="button" className="nav-add" onClick={async () => {
                    try { const p = await createPipelineInteractive(); if (p) nav(`/app/funil/${p.id}`); } catch (e) { alert((e as Error).message); }
                  }}>+ Novo funil</button>
                )}
              />
            );
          }
          if (g.tabs.length === 1 && g.tabs[0].key === g.key) return <NavLink key={g.key} to={g.tabs[0].to}>{g.label}</NavLink>;
          return <NavGroup key={g.key} id={`nav-${g.key}`} label={g.label} base={g.base} tabs={g.tabs} />;
        })}
        <div className="spacer" />
        {can(me.user.role, 'admin') && <NavLink to="/app/conta">👑 Minha conta</NavLink>}
        <ThemeToggle />
        <button className="secondary" onClick={logout}>Sair</button>
      </nav>
      <main className="main">
        {!me.tenant.usable && <div className="banner">{me.tenant.blockedReason} Fale com a nossa equipe para regularizar.</div>}
        {me.tenant.status === 'past_due' && <div className="banner">Pagamento pendente. Fale com a nossa equipe para evitar bloqueio.</div>}
        <Outlet />
      </main>
      {me.tenant.usable && <CallDock />}
    </div>
  );
}
