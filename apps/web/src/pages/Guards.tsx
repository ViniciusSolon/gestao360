import type { ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { can } from '../lib/api';
import { useSession } from '../lib/session';
import { firstOf, menuOf } from '../lib/access';

/** Só gerente para cima (o servidor também recusa; aqui é para não mostrar a tela). */
export function ManagerOnly({ children }: { children: ReactNode }) {
  const { me } = useSession();
  return can(me.user.role, 'manager') ? <>{children}</> : <Navigate to="/app" replace />;
}

/** /app/organizacao: abre a primeira aba de Organização que o cargo vê. */
export function OrgIndex() {
  const { me } = useSession();
  return <Navigate to={firstOf(me.access, 'organizacao') ?? '/app'} replace />;
}

/**
 * Tela controlada pela Gestão de acesso: sem o item no cargo, volta para o início.
 * (O servidor também recusa os dados das telas de gestão.)
 */
export function RequireFeature({ k, children }: { k: string; children: ReactNode }) {
  const { me } = useSession();
  return me.access?.items?.[k] ? <>{children}</> : <Navigate to="/app" replace />;
}

/** Só administrador para cima. */
export function AdminOnly({ children }: { children: ReactNode }) {
  const { me } = useSession();
  return can(me.user.role, 'admin') ? <>{children}</> : <Navigate to="/app/organizacao" replace />;
}

/** /app: abre a primeira tela do menu do cargo. */
export function AppIndex() {
  const { me } = useSession();
  const first = menuOf(me.access)[0];
  if (!first) return <div className="muted">Seu cargo ainda não tem nenhuma tela liberada. Fale com o administrador.</div>;
  return <Navigate to={first.key === 'funil' ? '/app/funil' : first.tabs[0].to} replace />;
}

/** Endereço de grupo (ex.: /app/marketing): primeira aba visível do grupo. */
export function GroupIndex({ group }: { group: string }) {
  const { me } = useSession();
  return <Navigate to={firstOf(me.access, group) ?? '/app'} replace />;
}
