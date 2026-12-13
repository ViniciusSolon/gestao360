import { useState, type MouseEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from './api';

/** Telefone brasileiro → número do wa.me (55 + DDD + número). null se não der para usar. */
export function waNumber(phone: string | null | undefined): string | null {
  if (!phone) return null;
  let d = phone.replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10 || d.length === 11) d = `55${d}`;
  if (!/^55\d{10,11}$/.test(d)) return null;
  return d;
}

export const waLink = (phone: string | null | undefined, text?: string) => {
  const n = waNumber(phone);
  return n ? `https://wa.me/${n}${text ? `?text=${encodeURIComponent(text)}` : ''}` : null;
};

/** Ícone de conversa do WhatsApp (balão com telefone). */
export function WaIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden focusable="false">
      <path fill="currentColor" d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2Zm0 18.2a8.2 8.2 0 0 1-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2Z" />
      <path fill="currentColor" d="M16.6 14.3c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.2-.4.2-.4.7-1.3.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.2 5.2 0 0 0 1.1 2.7 11.9 11.9 0 0 0 4.6 4c1.7.7 2.4.8 3.2.7.5-.1 1.5-.6 1.7-1.2.2-.6.2-1.1.1-1.2l-.5-.3Z" />
    </svg>
  );
}

/**
 * Botão "WhatsApp" do sistema: abre (ou cria) a conversa do contato no Atendimento, dentro do
 * sistema, com a mensagem pronta quando houver. Desabilitado se não houver celular válido.
 */
export function WaButton({ phone, name, leadId, customerId, draft, label = 'WhatsApp', compact = false, className = '' }: {
  phone: string | null | undefined; name: string; leadId?: string; customerId?: string; draft?: string;
  label?: string; compact?: boolean; className?: string;
}) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!waNumber(phone)) {
    return (
      <span className={`wa-btn disabled ${compact ? 'compact' : ''} ${className}`} title="Sem telefone válido (DDD + número)" aria-disabled="true">
        <WaIcon /> {!compact && label}
      </span>
    );
  }
  const open = async (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ conversationId: string }>('/whatsapp/conversations/open', { method: 'POST', body: leadId ? { leadId } : { customerId } });
      navigate(`/app/atendimento/whatsapp?c=${r.conversationId}`, draft ? { state: { draft } } : undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className={`wa-btn ${compact ? 'compact' : ''} ${className}`} disabled={busy} draggable={false} onClick={open}
        onPointerDown={(e) => e.stopPropagation()}
        aria-label={`Conversar com ${name} no WhatsApp (Atendimento)`} title={`Conversar com ${name} no WhatsApp (Atendimento)`}>
        <WaIcon /> {!compact && label}
      </button>
      {error && <span className="error wa-btn-error" role="alert">{error}</span>}
    </>
  );
}
