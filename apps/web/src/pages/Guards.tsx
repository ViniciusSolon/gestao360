import type { ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { can } from '../lib/api';
import { useSession } from '../lib/session';

/** Só gerente para cima (o servidor também recusa; aqui é para não mostrar a tela). */
export function ManagerOnly({ children }: { children: ReactNode }) {
  const { me } = useSession();
  return can(me.user.role, 'manager') ? <>{children}</> : <Navigate to="/app" replace />;
}

/** /app/organizacao: administrador abre Usuários; gerente abre Gestão de metas. */
export function OrgIndex() {
  const { me } = useSession();
  return <Navigate to={can(me.user.role, 'admin') ? '/app/organizacao/usuarios' : '/app/organizacao/metas'} replace />;
}

/** Só administrador para cima. */
export function AdminOnly({ children }: { children: ReactNode }) {
  const { me } = useSession();
  return can(me.user.role, 'admin') ? <>{children}</> : <Navigate to="/app/organizacao" replace />;
}
