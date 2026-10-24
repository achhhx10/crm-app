import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Check, Megaphone, X } from 'lucide-react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { api, type BriefReceipts, type BriefRow } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useNotifications } from '../NotificationBell';

/**
 * Briefs 2.0 — bannière globale + reçus de lecture.
 *
 * La bannière vit dans `Layout`, donc sur TOUTES les pages : un brief publié
 * par l'admin apparaît sans que l'agent ait à ouvrir « Ma journée ». Elle
 * n'ouvre pas de second flux SSE : elle consomme `useNotifications`, qui
 * partage l'`EventSource` de la cloche. Un polling de 60 s sert de filet de
 * sécurité si le flux est coupé.
 *
 * La page « Ma journée » garde sa carte (voir `TodayPage`) : la bannière est
 * masquée sur `/today` pour ne pas afficher deux fois la même instruction.
 */

const dateFmt = new Intl.DateTimeFormat('fr-CH', {
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

function formatDate(value: string | null | undefined): string {
  if (!value) return '';
  try {
    return dateFmt.format(new Date(value));
  } catch {
    return '';
  }
}

export interface BriefBannerViewProps {
  brief: BriefRow | null;
  onAck: () => void | Promise<void>;
  onDismiss: () => void;
  acking?: boolean;
}

/**
 * Vue pure de la bannière — exportée pour les tests SSR (le harnais E2E du
 * projet rend les composants avec `renderToStaticMarkup`, sans effets).
 */
export function BriefBannerView({ brief, onAck, onDismiss, acking = false }: BriefBannerViewProps) {
  if (!brief) return null;
  // Résumé de la bannière : la consigne structurée si elle existe, sinon
  // l'objectif effectif. On ne rend JAMAIS `brief.body` : pour un brief
  // structuré, ce corps dupliquerait les rubriques de la carte.
  const summary = brief.sections?.action ?? brief.sections?.objective ?? null;
  const priority = brief.priority ?? 'normal';
  const priorityLabel = priority === 'urgent' ? 'Urgent' : priority === 'important' ? 'Important' : null;
  return (
    <section
      data-testid="brief-banner"
      aria-label="Brief de l'équipe"
      aria-live="polite"
      className="border-b border-primary/25 bg-primary/5"
    >
      <div className="flex flex-wrap items-start gap-3 px-4 py-3 sm:px-6">
        <Megaphone className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold text-foreground">{brief.title}</p>
            {priorityLabel && (
              <Badge variant={priority === 'urgent' ? 'destructive' : 'default'}>{priorityLabel}</Badge>
            )}
          </div>
          {summary && (
            <p className="mt-0.5 whitespace-pre-wrap text-sm text-muted-foreground line-clamp-2">
              {summary}
            </p>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            Brief de l&apos;équipe
            {brief.createdByName ? ` · ${brief.createdByName}` : ''}
            {brief.createdAt ? ` · ${formatDate(brief.createdAt)}` : ''}
          </p>
        </div>
        <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto">
          <Button size="sm" onClick={() => void onAck()} disabled={acking} className="min-h-[36px]">
            <Check className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {acking ? 'Un instant…' : "J'ai lu"}
          </Button>
          <Link
            to="/today"
            className="rounded-md px-2 py-1.5 text-sm font-medium text-primary underline-offset-2 hover:underline"
          >
            Voir tous
          </Link>
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Masquer ce brief"
            className="ml-auto rounded-md p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
    </section>
  );
}

export function BriefBanner() {
  const location = useLocation();
  const { isAdmin } = useAuth();
  const [briefs, setBriefs] = useState<BriefRow[]>([]);
  const [dismissed, setDismissed] = useState<number[]>([]);
  const [acking, setAcking] = useState<number | null>(null);
  const [loaded, setLoaded] = useState(false);
  const { rows } = useNotifications();
  const lastNotificationId = useRef(0);

  const load = useCallback(async () => {
    // L'admin voit TOUS les briefs dans `GET /briefs` (pas seulement ceux qui
    // le ciblent) : sans cette garde, il verrait la bannière de chaque brief
    // qu'il publie. La bannière est un canal agent.
    if (isAdmin) return;
    // Quota serveur (429) : on garde la bannière courante et on attend la fin
    // de la fenêtre plutôt que d'entretenir le refus.
    if (api.isRateLimited()) return;
    try {
      const res = await api.briefs(true);
      setBriefs(res.briefs || []);
    } catch {
      /* le prochain tick réessaiera */
    } finally {
      setLoaded(true);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (isAdmin) {
      setLoaded(true);
      return;
    }
    void load();
    const timer = setInterval(() => void load(), 60_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load, isAdmin]);

  // `useNotifications` réutilise l'EventSource de la cloche : une nouvelle
  // notification `brief.published` déclenche une relecture, sans second flux.
  useEffect(() => {
    const newest = rows.reduce((max, row) => Math.max(max, row.id), 0);
    if (newest <= lastNotificationId.current) return;
    const isBrief = rows.some((row) => row.id === newest && row.kind === 'brief.published');
    lastNotificationId.current = newest;
    if (isBrief) void load();
  }, [rows, load]);

  const current = useMemo(
    () => briefs.find((brief) => !brief.acked && !dismissed.includes(brief.id)) ?? null,
    [briefs, dismissed],
  );

  // La carte de « Ma journée » couvre déjà les briefs sur cette page.
  if (isAdmin) return null;
  if (location.pathname === '/today') return null;
  if (!loaded) return null;

  const acknowledge = async (id: number) => {
    setAcking(id);
    try {
      await api.ackBrief(id);
      setBriefs((prev) => prev.filter((brief) => brief.id !== id));
    } catch {
      /* on garde la bannière : le polling resynchronisera */
    } finally {
      setAcking(null);
    }
  };

  return (
    <BriefBannerView
      brief={current}
      acking={acking === current?.id}
      onAck={() => (current ? acknowledge(current.id) : undefined)}
      onDismiss={() => {
        if (current) setDismissed((prev) => [...prev, current.id]);
      }}
    />
  );
}

export interface BriefReceiptListProps {
  receipts: BriefReceipts | null;
  loading?: boolean;
}

/**
 * Détail des accusés de lecture d'un brief (admin).
 *
 * Composant pur, rendu après chargement de `GET /briefs/:id/receipts`, pour
 * que l'admin voie immédiatement qui a lu et qui est « en attente ».
 */
export function BriefReceiptList({ receipts, loading = false }: BriefReceiptListProps) {
  if (loading) {
    return <p className="px-3 py-2 text-sm text-muted-foreground">Chargement des accusés…</p>;
  }
  if (!receipts) return null;
  return (
    <div data-testid="brief-receipts" className="mt-2 rounded-md border border-border bg-muted/30 p-3">
      <p className="text-xs text-muted-foreground">
        {receipts.acked}/{receipts.brief.targetCount} ont lu
        {receipts.pending > 0 ? ` · ${receipts.pending} en attente` : ''}
      </p>
      <ul className="mt-2 divide-y">
        {receipts.targets.map((target) => (
          <li
            key={target.userId}
            data-testid={`brief-receipt-target-${target.userId}`}
            className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm"
          >
            <span className="min-w-0 truncate">{target.name}</span>
            {target.ackedAt ? (
              <span className="text-xs text-emerald-600 dark:text-emerald-400">
                Lu · {formatDate(target.ackedAt)}
              </span>
            ) : (
              <span className="text-xs font-medium text-amber-600 dark:text-amber-400">En attente</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
