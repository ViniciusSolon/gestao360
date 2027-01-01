import { useEffect, useState } from 'react';
import { api } from './api';

/** Configurações › Parâmetros: os padrões da empresa (GET /params). */
export interface TenantParams {
  conciliacao: { movementDays: number; titleDays: number; autoDays: number };
  extrato: { period: 'month' | 'last30' | 'next30' };
  fluxo: { horizon: 30 | 60 | 90; scenario: 'confirmed' | 'all' };
  vendas: { lostReasons: string[] };
}
export interface ParamsResp { canEdit: boolean; params: TenantParams; defaults: TenantParams }

let cache: Promise<ParamsResp> | null = null;
let current: TenantParams | null = null;
/** Já carregados (ou null): para "Limpar filtros" voltar ao padrão da empresa. */
export const currentTenantParams = () => current;
const listeners = new Set<(p: ParamsResp) => void>();

/** Lê uma vez por carregamento da página; quem salva chama setTenantParams e todos atualizam. */
export function loadTenantParams(): Promise<ParamsResp> {
  cache ??= api<ParamsResp>('/params').then((r) => { current = r.params; return r; }).catch((e) => { cache = null; throw e; });
  return cache;
}
export function setTenantParams(p: ParamsResp) {
  cache = Promise.resolve(p);
  current = p.params;
  listeners.forEach((f) => f(p));
}
export function useTenantParams(): ParamsResp | null {
  const [p, setP] = useState<ParamsResp | null>(null);
  useEffect(() => {
    let live = true;
    loadTenantParams().then((r) => live && setP(r)).catch(() => { /* fica no padrão de quem usa */ });
    listeners.add(setP);
    return () => { live = false; listeners.delete(setP); };
  }, []);
  return p;
}
