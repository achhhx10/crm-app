import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bell, CheckCheck } from 'lucide-react';
import { api } from '../lib/api';
import { subscribeLiveStream } from '../hooks/useLiveEvents';

/**
 * Badge + tiroir de notifications (cahier des charges §5, P3).
 * - recharge au retour sur l'onglet (visibilitychange) et toutes les 60 s ;
 * - écoute aussi le flux SSE pour l'immédiat. La connexion est celle du hub
 *   partagé (`subscribeLiveStream`, voir useLiveEvents) : un seul EventSource
 *   par onglet, mutualisé avec le fil d'activité et le chat. Le polling 60 s
 *   reste le filet de sécurité si le flux est coupé.
 */

export interface NotificationRow {
  id: number;
  kind: string;
  severity: string;
  title: string;
  body: string | null;
  link: string | null;
  readAt: string | null;
  createdAt: string;
}

export function useNotifications() {
  const [rows, setRows] = useState<NotificationRow[]>([]);
  const [unread, setUnread] = useState(0);

  const load = useCallback(async () => {
    // Quota serveur (429) : on conserve l'état affiché et on ne tire pas. Le
    // bandeau de `Layout` explique la pause ; le prochain tick reprendra.
    if (api.isRateLimited()) return;
    try {
      const res = await api.notifications(false);
      setRows(res.notifications || []);
      setUnread(res.unread || 0);
    } catch { /* on garde l'état précédent */ }
  }, []);

  useEffect(() => {
    void load();
    const off = subscribeLiveStream({
      events: {
        notification: (ev) => {
          try {
            const n = JSON.parse((ev as MessageEvent).data) as NotificationRow;
            // Le SSE peut être en avance sur le polling : on incrémente localement.
            setRows((prev) => [{ ...n, readAt: null }, ...prev.filter((r) => r.id !== n.id)].slice(0, 50));
            setUnread((u) => u + 1);
          } catch {
            /* charge utile illisible : ignorée */
          }
        },
      },
    });
    const onVisible = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', onVisible);
    const poll = setInterval(() => void load(), 60_000);
    return () => { off(); document.removeEventListener('visibilitychange', onVisible); clearInterval(poll); };
  }, [load]);

  const markRead = async (id: number) => {
    try {
      await api.readNotification(id);
      setRows((prev) => prev.map((r) => (r.id === id ? { ...r, readAt: new Date().toISOString() } : r)));
      setUnread((u) => Math.max(0, u - 1));
    } catch { /* refreshed at next poll */ }
  };

  const markAllRead = async () => {
    const unreadRows = rows.filter((r) => !r.readAt);
    await Promise.all(unreadRows.map((r) => markRead(r.id)));
  };

  return { rows, unread, reload: load, markRead, markAllRead };
}

export function NotificationBell() {
  const { rows, unread, markRead, markAllRead } = useNotifications();
  const [open, setOpen] = React.useState(false);
  const panelRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  return (
    <div className="relative" ref={panelRef}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={unread > 0 ? `Notifications (${unread} non lues)` : 'Notifications'}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <Bell className="h-5 w-5" aria-hidden="true" />
        {unread > 0 && (
          <span className="pointer-events-none absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-none text-destructive-foreground">
            {unread > 9 ? '9+' : unread}
          </span>
        )}
      </button>
      {open && (
        <div className="absolute right-0 top-12 z-50 w-80 rounded-lg border border-border bg-card p-1 shadow-lg">
          <div className="flex items-center justify-between px-3 py-2">
            <span className="text-sm font-medium">Notifications</span>
            {unread > 0 && (
              <button type="button" onClick={() => void markAllRead()} className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                <CheckCheck className="h-3.5 w-3.5" aria-hidden="true" /> Tout lire
              </button>
            )}
          </div>
          {rows.length === 0 ? (
            <p className="px-3 py-4 text-sm text-muted-foreground">Rien à signaler.</p>
          ) : (
            <ul className="max-h-80 overflow-y-auto" aria-live="polite">
              {rows.slice(0, 20).map((n) => (
                <li key={n.id} className={`px-3 py-2 text-sm ${n.readAt ? '' : 'bg-primary/5'}`}>
                  <div className="flex items-start gap-2">
                    <span
                      aria-hidden="true"
                      className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${n.readAt ? 'bg-transparent' : n.severity === 'warn' || n.severity === 'critical' ? 'bg-destructive' : 'bg-primary'}`}
                    />
                    <div className="min-w-0 flex-1">
                      {n.link ? (
                        <Link
                          to={n.link}
                          onClick={() => { void markRead(n.id); setOpen(false); }}
                          className="font-medium underline-offset-2 hover:underline"
                        >
                          {n.title}
                        </Link>
                      ) : (
                        <span className="font-medium">{n.title}</span>
                      )}
                      {n.body && <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{n.body}</p>}
                      <p className="mt-0.5 text-[11px] text-muted-foreground">
                        {new Date(n.createdAt).toLocaleString('fr-CH', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                      </p>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}