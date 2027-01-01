import type { Client } from '../db/db.js';
import { atLeast, type Role } from '../auth/roles.js';

/**
 * Gestão de acesso (migration 030): itens do menu, o cargo que vê por padrão (`min`) e o
 * cargo mais baixo para quem o item pode ser LIBERADO (`floor`). Item com floor igual ao
 * min não desce de cargo (ex.: Usuários, Canais). `locked`: não pode ser escondido.
 * A tela (apps/web/src/lib/access.ts) usa as mesmas chaves.
 */
export interface AccessItem { key: string; group: string; min: Role; floor: Role; locked?: boolean }

export const ACCESS_ITEMS: AccessItem[] = [
  { key: 'atendimento.whatsapp', group: 'atendimento', min: 'seller', floor: 'seller' },
  { key: 'atendimento.email', group: 'atendimento', min: 'seller', floor: 'seller' },
  { key: 'carteira.clientes', group: 'carteira', min: 'seller', floor: 'seller' },
  { key: 'carteira.saude', group: 'carteira', min: 'manager', floor: 'seller' },
  { key: 'indicadores.gestao', group: 'indicadores', min: 'manager', floor: 'seller' },
  { key: 'indicadores.pessoal', group: 'indicadores', min: 'seller', floor: 'seller' },
  { key: 'indicadores.produtos', group: 'indicadores', min: 'seller', floor: 'seller' },
  { key: 'marketing.campanhas', group: 'marketing', min: 'manager', floor: 'seller' },
  { key: 'marketing.canais', group: 'marketing', min: 'manager', floor: 'manager' },
  { key: 'organizacao.usuarios', group: 'organizacao', min: 'admin', floor: 'admin' },
  { key: 'organizacao.metas', group: 'organizacao', min: 'manager', floor: 'manager' },
  { key: 'organizacao.acesso', group: 'organizacao', min: 'admin', floor: 'admin', locked: true },
  { key: 'organizacao.parametros', group: 'organizacao', min: 'manager', floor: 'manager' },
  { key: 'funil', group: 'funil', min: 'seller', floor: 'seller' },
  { key: 'cadastros.produtos', group: 'cadastros', min: 'seller', floor: 'seller' },
  { key: 'cadastros.leads', group: 'cadastros', min: 'seller', floor: 'seller' },
  { key: 'agenda', group: 'agenda', min: 'seller', floor: 'seller' },
  { key: 'propostas', group: 'propostas', min: 'seller', floor: 'seller' },
  { key: 'leverai', group: 'leverai', min: 'seller', floor: 'seller' },
  { key: 'automacoes', group: 'automacoes', min: 'manager', floor: 'manager' },
];
export const ACCESS_GROUPS = ['atendimento', 'carteira', 'indicadores', 'marketing', 'organizacao', 'funil', 'cadastros', 'agenda', 'propostas', 'leverai', 'automacoes'];
export const CONFIG_ROLES = ['seller', 'manager', 'admin'] as const;
export type ConfigRole = (typeof CONFIG_ROLES)[number];
const BY_KEY = new Map(ACCESS_ITEMS.map((i) => [i.key, i]));
export const isAccessKey = (k: string) => BY_KEY.has(k);
/** Ordem padrão: grupos e, dentro de cada grupo, as abas na ordem do catálogo. */
export const DEFAULT_ORDER = [...ACCESS_GROUPS, ...ACCESS_ITEMS.filter((i) => i.key !== i.group).map((i) => i.key)];

export interface ResolvedAccess { items: Record<string, boolean>; order: string[] }

/** O que o cargo pode ter para o item: null = não pode mudar; senão os valores aceitos. */
export function allowedValues(role: ConfigRole, key: string): { canShow: boolean; canHide: boolean } {
  const it = BY_KEY.get(key);
  if (!it) return { canShow: false, canHide: false };
  return { canShow: atLeast(role, it.floor), canHide: !it.locked };
}

/** Acesso efetivo do cargo: padrão do cargo + ajustes válidos gravados. Proprietário: tudo. */
export function resolveAccess(role: Role, row: { items?: Record<string, unknown>; menu_order?: unknown } | null): ResolvedAccess {
  const items: Record<string, boolean> = {};
  for (const it of ACCESS_ITEMS) {
    let v = atLeast(role, it.min);
    const o = role === 'owner' ? undefined : row?.items?.[it.key];
    if (o === true && atLeast(role, it.floor)) v = true;
    if (o === false && !it.locked) v = false;
    items[it.key] = v;
  }
  const saved = role === 'owner' || !Array.isArray(row?.menu_order) ? [] : (row!.menu_order as unknown[]).filter((k): k is string => typeof k === 'string' && DEFAULT_ORDER.includes(k));
  const order = [...new Set([...saved, ...DEFAULT_ORDER])];
  return { items, order };
}

export async function loadAccess(c: Client, tenantId: string, role: Role): Promise<ResolvedAccess> {
  if (role === 'owner') return resolveAccess(role, null);
  const row = (await c.query('SELECT items, menu_order FROM role_access WHERE tenant_id = $1 AND role = $2', [tenantId, role])).rows[0] ?? null;
  return resolveAccess(role, row);
}
