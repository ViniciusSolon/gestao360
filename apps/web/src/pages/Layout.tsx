import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { api, can, ROLE_LABEL } from '../lib/api';
import { useSession } from '../lib/session';
import { createPipelineInteractive, usePipelines } from '../lib/pipelines';
import { ThemeToggle } from '../lib/theme';
import { CallDock } from '../lib/calls';

/** Abas de Indicadores. A primeira é Marketing (gerente para cima). */
export function indicatorTabs(role: Parameters<typeof can>[0]) {
  return [
    ...(can(role, 'manager') ? [{ to: '/app/indicadores/gestao', label: 'Gestão' }] : []),
    { to: '/app/indicadores/pessoal', label: 'Pessoal' },
  ];
}

/** Atendimento: primeiro item do menu. */
export const atendimentoTabs = [
  { to: '/app/atendimento/whatsapp', label: 'WhatsApp' },
  { to: '/app/atendimento/email', label: 'Caixa de e-mail' },
  { to: '/app/atendimento/meu-email', label: 'Meu e-mail' },
];

/** Carteira (recompra): clientes de todos; saúde da carteira só gerente para cima. */
export function carteiraTabs(role: Parameters<typeof can>[0]) {
  return [
    { to: '/app/carteira', label: 'Clientes' },
    ...(can(role, 'manager') ? [{ to: '/app/carteira-saude', label: 'Saúde da carteira' }] : []),
  ];
}

/** Abas de Marketing (gerente para cima). */
export const marketingTabs = [
  { to: '/app/marketing/campanhas', label: 'Campanhas' },
  { to: '/app/marketing/canais', label: 'Canais' },
];

/** Cadastros: Produtos e Cadastro de Leads. */
export const cadastroTabs = [
  { to: '/app/cadastros/produtos', label: 'Produtos' },
  { to: '/app/cadastros/leads', label: 'Cadastro de Leads' },
];

/** Abas de Organização (administrador para cima). */
export function orgTabs(role: Parameters<typeof can>[0]) {
  return [
    ...(can(role, 'admin') ? [{ to: '/app/organizacao/usuarios', label: 'Usuários' }] : []),
    { to: '/app/organizacao/metas', label: 'Gestão de metas' },
  ];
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

  const logout = async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    nav('/login');
  };
  return (
    <div className="shell">
      <nav className="side">
        <div className="brand">Lever 360</div>
        <div className="tenant">{me.tenant.name} · {me.user.name} ({ROLE_LABEL[me.user.role]})</div>
        <NavGroup id="nav-atendimento" label="Atendimento" base="/app/atendimento" tabs={atendimentoTabs} />
        <NavGroup id="nav-carteira" label="Carteira" base="/app/carteira" tabs={carteiraTabs(me.user.role)} />
        <NavGroup id="nav-indicadores" label="Indicadores" base="/app/indicadores" tabs={indicatorTabs(me.user.role)} />
        {can(me.user.role, 'manager') && <NavGroup id="nav-marketing" label="Marketing" base="/app/marketing" tabs={marketingTabs} />}
        {can(me.user.role, 'manager') && <NavGroup id="nav-org" label="Organização" base="/app/organizacao" tabs={orgTabs(me.user.role)} />}
        <NavGroup
          id="nav-funis" label="Funil (Kanban)" base="/app/funil"
          tabs={(pipelines.data ?? []).map((p) => ({ to: `/app/funil/${p.id}`, label: p.name }))}
          extra={can(me.user.role, 'admin') && (
            <button type="button" className="nav-add" onClick={async () => {
              try { const p = await createPipelineInteractive(); if (p) nav(`/app/funil/${p.id}`); } catch (e) { alert((e as Error).message); }
            }}>+ Novo funil</button>
          )}
        />
        <NavGroup id="nav-cadastros" label="Cadastros" base="/app/cadastros" tabs={cadastroTabs} />
        <NavLink to="/app/agenda">Agenda</NavLink>
        <NavLink to="/app/propostas">Propostas</NavLink>
        <div className="spacer" />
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
