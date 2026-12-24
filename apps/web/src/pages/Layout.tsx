import { useEffect, useRef, useState, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { api, can, ROLE_LABEL } from '../lib/api';
import { useSession } from '../lib/session';
import { createPipelineInteractive, usePipelines } from '../lib/pipelines';
import { ThemeToggle } from '../lib/theme';
import { CallDock } from '../lib/calls';
import { NotificationBell } from '../lib/Notifications';
import { menuOf } from '../lib/access';
import { GESTAO_BASE, GESTAO_MENU } from '../gestao/menu';
import { GROUP_ICON, Icon } from '../lib/icons';
import { useIsMobile } from '../lib/useMedia';

interface TabItem { key: string; label: string; to: string; base: string }

/** Barra inferior do celular: até 4 atalhos do menu do cargo + "Menu" (abre a gaveta com tudo). */
function TabBar({ items, onMenu, menuOpen }: { items: TabItem[]; onMenu: () => void; menuOpen: boolean }) {
  const { pathname } = useLocation();
  const activeKey = items.find((t) => pathname === t.base || pathname.startsWith(`${t.base}/`) || pathname.startsWith(`${t.base}-`))?.key;
  return (
    <nav className="tabbar" aria-label="Atalhos">
      {items.map((t) => (
        <NavLink key={t.key} to={t.to} className={activeKey === t.key ? 'on' : ''} aria-current={activeKey === t.key ? 'page' : undefined}>
          <span className="tab-ic"><Icon name={GROUP_ICON[t.key] ?? 'more'} /></span>
          <span className="tab-lbl">{t.label}</span>
        </NavLink>
      ))}
      <button type="button" className={menuOpen || !activeKey ? 'on' : ''} onClick={onMenu} aria-haspopup="dialog" aria-expanded={menuOpen} aria-controls="app-nav">
        <span className="tab-ic"><Icon name="menu" /></span>
        <span className="tab-lbl">Menu</span>
      </button>
    </nav>
  );
}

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

  const mobile = useIsMobile();
  const [drawer, setDrawer] = useState(false);
  const navRef = useRef<HTMLElement>(null);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  // Gaveta do celular: fecha ao navegar e ao virar desktop
  useEffect(() => { setDrawer(false); }, [pathname]);
  useEffect(() => { if (!mobile) setDrawer(false); }, [mobile]);
  useEffect(() => {
    // Fora da tela a gaveta não recebe foco nem é lida pelo leitor de tela
    if (navRef.current) navRef.current.inert = mobile && !drawer;
    if (!mobile || !drawer) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeBtn.current?.focus();
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawer(false); };
    document.addEventListener('keydown', k);
    const btn = menuBtn.current;
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', k);
      btn?.focus({ preventScroll: true });
    };
  }, [mobile, drawer]);

  const menu = menuOf(me.access);
  const tabs: TabItem[] = inGestao
    ? GESTAO_MENU.slice(0, 4).map((g) => ({ key: g.key, label: g.label, to: `${GESTAO_BASE}/${g.items[0].path}`, base: `${GESTAO_BASE}/${g.key}` }))
    : menu.slice(0, 4).map((g) => ({ key: g.key, label: g.key === 'funil' ? 'Funil' : g.label, to: g.tabs[0].to, base: g.base }));
  // Título da barra superior: o grupo em que a pessoa está
  const here = inGestao
    ? GESTAO_MENU.find((g) => pathname.startsWith(`${GESTAO_BASE}/${g.key}`))?.label ?? 'Lever Gestão'
    : menu.find((g) => pathname.startsWith(g.base))?.label ?? (pathname.startsWith('/app/leads') ? 'Lead' : pathname.startsWith('/app/conta') ? 'Minha conta' : 'Lever 360');

  const logout = async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    nav('/login');
  };
  return (
    <div className={`shell${mobile ? ' is-mobile' : ''}${drawer ? ' drawer-open' : ''}`}>
      {mobile && (
        <header className="topbar">
          <button ref={menuBtn} type="button" className="tap-icon" onClick={() => setDrawer(true)} aria-label="Abrir menu" aria-haspopup="dialog" aria-expanded={drawer} aria-controls="app-nav">
            <Icon name="menu" />
          </button>
          <div className="topbar-title">{here}</div>
          <NotificationBell compact />
        </header>
      )}
      <nav ref={navRef} className="side" id="app-nav" aria-label="Menu principal"
        {...(mobile ? { role: 'dialog', 'aria-modal': drawer ? true : undefined } : {})}>
        {mobile && (
          <button ref={closeBtn} type="button" className="tap-icon drawer-close" onClick={() => setDrawer(false)} aria-label="Fechar menu">
            <Icon name="close" />
          </button>
        )}
        <div className="brand">Lever 360</div>
        <div className="tenant">{me.tenant.name} · {me.user.name} ({ROLE_LABEL[me.user.role]})</div>
        {!mobile && <NotificationBell />}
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
        {!inGestao && menu.map((g) => {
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
      {mobile && drawer && <div className="scrim" aria-hidden onClick={() => setDrawer(false)} />}
      <main className="main">
        {!me.tenant.usable && <div className="banner">{me.tenant.blockedReason} Fale com a nossa equipe para regularizar.</div>}
        {me.tenant.status === 'past_due' && <div className="banner">Pagamento pendente. Fale com a nossa equipe para evitar bloqueio.</div>}
        <Outlet />
      </main>
      {me.tenant.usable && <CallDock />}
      {mobile && <TabBar items={tabs} onMenu={() => setDrawer(true)} menuOpen={drawer} />}
    </div>
  );
}
