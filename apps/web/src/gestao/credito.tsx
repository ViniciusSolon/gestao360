import { useNavigate } from 'react-router-dom';
import { api, brl, useSubmit } from '../lib/api';

/** Situação do crédito do cliente (migration 053). */
export type CreditStatus = 'undefined' | 'blocked' | 'granted';
export interface CreditInfo { status: CreditStatus; limit: number | null; available: number | null }

export const CLIENTES_PATH = '/app/gestao/cadastros/clientes';

/** "Definir crédito" · "Crédito não liberado" · "Crédito de R$ X" (com o disponível embaixo). */
export function CreditBadge({ c, compact }: { c: CreditInfo; compact?: boolean }) {
  if (c.status === 'undefined') return <span className="badge sent credit-badge">⚠ Definir crédito</span>;
  if (c.status === 'blocked') return <span className="badge rejected credit-badge">Crédito não liberado</span>;
  return (
    <span className="credit-granted">
      <span className="badge accepted credit-badge">Crédito de {brl(c.limit)}</span>
      {!compact && c.available !== null && (
        <small className={c.available < 0 ? 'credit-neg' : 'muted'}>
          {c.available < 0 ? `${brl(-c.available)} acima do crédito` : `disponível ${brl(c.available)}`}
        </small>
      )}
    </span>
  );
}

/**
 * Botão que leva a Cadastros › Clientes com o cliente do pedido aberto para definir o crédito.
 * Pedido antigo sem cliente ligado: cria o cadastro do cliente com os dados do lead antes.
 */
export function CreditButton({ orderId, customerId, status, card }: { orderId: string; customerId: string | null; status: CreditStatus; card?: boolean }) {
  const nav = useNavigate();
  const go = useSubmit(async () => {
    const id = customerId ?? (await api<{ customerId: string }>(`/orders/${orderId}/customer`, { method: 'POST' })).customerId;
    nav(`${CLIENTES_PATH}?c=${id}`);
  });
  // No card do kanban: sem crédito definido o botão é o próprio aviso (largura toda, em âmbar)
  if (card) {
    return (
      <button type="button" className={`credit-cta ${status === 'undefined' ? 'todo' : ''}`} disabled={go.busy} draggable={false}
        title={go.error ?? undefined} onClick={() => go.run()}>
        {status === 'undefined' ? '⚠ Definir crédito' : 'Ver crédito'}
      </button>
    );
  }
  return (
    <button type="button" className={status === 'undefined' ? 'sm' : 'secondary sm'} disabled={go.busy} draggable={false}
      title={go.error ?? undefined} onClick={() => go.run()}>
      {status === 'undefined' ? '💳 Definir crédito' : '💳 Crédito'}
    </button>
  );
}
