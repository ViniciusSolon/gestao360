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

/** Botão "WhatsApp" que abre a conversa com o lead (desabilitado se não houver celular válido). */
export function WaButton({ phone, name, compact = false }: { phone: string | null | undefined; name: string; compact?: boolean }) {
  const href = waLink(phone);
  if (!href) {
    return (
      <span className={`wa-btn disabled ${compact ? 'compact' : ''}`} title="Lead sem telefone válido (DDD + número)" aria-disabled="true">
        <WaIcon /> {!compact && 'WhatsApp'}
      </span>
    );
  }
  return (
    <a className={`wa-btn ${compact ? 'compact' : ''}`} href={href} target="_blank" rel="noopener noreferrer" draggable={false}
      aria-label={`Falar com ${name} no WhatsApp`} title={`Falar com ${name} no WhatsApp`} onClick={(e) => e.stopPropagation()}>
      <WaIcon /> {!compact && 'WhatsApp'}
    </a>
  );
}
