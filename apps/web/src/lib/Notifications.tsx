import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, dateTimeBR } from './api';
import { Icon } from './icons';

interface Note {
  id: number; title: string; body: string | null; leadId: string | null; leadName: string | null;
  automationName: string | null; readAt: string | null; createdAt: string;
}

/** Sino de notificações (hoje vindas da ação "Enviar notificação" das automações). Atualiza a cada minuto. */
export function NotificationBell({ compact = false }: { compact?: boolean }) {
  const [data, setData] = useState<{ unread: number; notifications: Note[] } | null>(null);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const load = useCallback(() => {
    if (document.visibilityState === 'hidden') return;
    api<{ unread: number; notifications: Note[] }>('/notifications').then(setData).catch(() => undefined);
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [load]);
  useEffect(() => {
    if (!open) return;
    const h = (e: PointerEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', h);
    document.addEventListener('keydown', k);
    return () => { document.removeEventListener('pointerdown', h); document.removeEventListener('keydown', k); };
  }, [open]);
  const markAll = async () => {
    await api('/notifications/read', { method: 'POST', body: {} }).catch(() => undefined);
    load();
  };
  const markOne = (id: number) => {
    api('/notifications/read', { method: 'POST', body: { ids: [id] } }).then(load).catch(() => undefined);
  };
  const unread = data?.unread ?? 0;
  return (
    <div className={`notif${compact ? ' compact' : ''}`} ref={box}>
      <button type="button" className={compact ? 'tap-icon notif-btn' : 'secondary notif-btn'} aria-expanded={open} aria-haspopup="dialog"
        aria-label={unread ? `Notificações: ${unread} não lidas` : 'Notificações'} onClick={() => { setOpen((o) => !o); if (!open) load(); }}>
        {compact ? <Icon name="bell" /> : '🔔 Notificações'}{unread > 0 && <span className="notif-count">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && (
        <div className="card notif-pop" role="dialog" aria-label="Notificações">
          <div className="row between">
            <strong>Notificações</strong>
            {unread > 0 && <button type="button" className="link-btn sm" onClick={markAll}>Marcar todas como lidas</button>}
          </div>
          {!data?.notifications.length && <p className="muted sm">Nada por aqui ainda.</p>}
          <ul className="notif-list">
            {data?.notifications.map((n) => (
              <li key={n.id} className={n.readAt ? '' : 'unread'}>
                <b>{n.title}</b>
                {n.body && <p className="sm">{n.body}</p>}
                <small className="muted">
                  {n.automationName ? `Automação: ${n.automationName} · ` : ''}{dateTimeBR(n.createdAt)}
                </small>
                <div className="row wrap">
                  {n.leadId && <Link className="sm" to={`/app/leads/${n.leadId}`} onClick={() => { markOne(n.id); setOpen(false); }}>Abrir {n.leadName ?? 'lead'}</Link>}
                  {!n.readAt && <button type="button" className="link-btn sm" onClick={() => markOne(n.id)}>Marcar como lida</button>}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
