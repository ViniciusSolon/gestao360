import { useApi } from './api';

/**
 * Estoque disponível (ED) dos produtos da proposta, para quem vende. Mostra só o disponível
 * (o resto do estoque é de quem tem a permissão "ver saldos"). O aviso segue a regra que o
 * administrador escolheu: não avisar, avisar ou bloquear o aceite.
 */
export interface Availability { oversell: 'none' | 'warn' | 'block'; label: string; items: Record<string, number> }

export function useAvailability(productIds: string[], proposalId?: string) {
  const ids = [...new Set(productIds.filter(Boolean))].sort();
  const qs = ids.length ? `ids=${ids.join(',')}${proposalId ? `&proposalId=${proposalId}` : ''}` : null;
  return useApi<Availability>(qs ? `/stock/availability?${qs}` : null).data;
}

const fmt = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 3 });

/** Quantidade pedida de cada produto, somando as linhas repetidas. */
export function qtyByProduct(items: { productId: string; quantity: number }[]) {
  const m = new Map<string, number>();
  for (const i of items) if (i.productId && Number.isFinite(i.quantity)) m.set(i.productId, (m.get(i.productId) ?? 0) + i.quantity);
  return m;
}

/** "Disponível (ED): 12" e, se o pedido passa do disponível, quanto falta (e se o aceite será bloqueado). */
export function Disponivel({ av, productId, wanted }: { av: Availability | null; productId: string; wanted: number }) {
  if (!av || !productId || !(productId in av.items)) return null;
  const ed = av.items[productId];
  const over = av.oversell !== 'none' && wanted > ed + 1e-9;
  return (
    <small className={`disp ${over ? (av.oversell === 'block' ? 'disp-block' : 'disp-warn') : ''}`} role={over ? 'alert' : undefined}>
      Disponível ({av.label}): {fmt(ed)}
      {over && (av.oversell === 'block'
        ? ` · faltam ${fmt(wanted - Math.max(0, ed))}: o aceite será bloqueado`
        : ` · faltam ${fmt(wanted - Math.max(0, ed))}`)}
    </small>
  );
}
