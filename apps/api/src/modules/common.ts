import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { requireRole, requireUsableTenant, tenantSession } from '../auth/guards.js';
import type { Role } from '../auth/roles.js';
import { atLeast } from '../auth/roles.js';
import { forbidden } from '../lib/errors.js';
import { loadAccess } from '../lib/access.js';

/** Sessão válida + tenant utilizável (+ papel mínimo, se informado). */
export function guard(deps: Deps, minRole?: Role): preHandlerAsyncHookHandler[] {
  const list: preHandlerAsyncHookHandler[] = [tenantSession(deps.db, deps.config.cookieSecure), requireUsableTenant];
  if (minRole) list.push(requireRole(minRole));
  return list;
}

/**
 * Tela controlada pela Gestão de acesso: o cargo precisa ter o item ligado (padrão do cargo
 * ou liberado pela empresa). Com mais de uma chave, basta uma. `minRole` continua valendo
 * por cima (ações de gestão dentro de uma tela liberada seguem só para gerente).
 */
export function featureGuard(deps: Deps, keys: string | string[], minRole?: Role): preHandlerAsyncHookHandler[] {
  const list = guard(deps, minRole);
  const wanted = Array.isArray(keys) ? keys : [keys];
  list.push(async (req) => {
    const a = req.auth!;
    if (minRole && !atLeast(a.role, minRole)) throw forbidden();
    const acc = await deps.db.withAuth(a, (c) => loadAccess(c, a.tenantId, a.role));
    if (!wanted.some((k) => acc.items[k])) throw forbidden('Seu cargo não tem acesso a esta tela');
  });
  return list;
}

/** Só sessão (rotas que precisam funcionar com conta suspensa, ex.: cobrança, /me). */
export function sessionOnly(deps: Deps, minRole?: Role): preHandlerAsyncHookHandler[] {
  const list: preHandlerAsyncHookHandler[] = [tenantSession(deps.db, deps.config.cookieSecure)];
  if (minRole) list.push(requireRole(minRole));
  return list;
}

export const idParam = z.object({ id: z.string().uuid() });

export function params<T extends z.ZodTypeAny>(schema: T, req: FastifyRequest): z.infer<T> {
  return schema.parse(req.params);
}

export const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));
