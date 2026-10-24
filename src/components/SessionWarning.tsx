import { useEffect, useState } from 'react';
import {
  REFRESH_SKEW_SECONDS,
  purgeSession,
  refreshAccessToken,
  secondsUntilExpiry,
} from '../lib/api';

/**
 * Seuil d'alerte : la MOITIÉ de la marge de rafraîchissement.
 *
 * Pourquoi pas 5 minutes « au hasard » ? Parce que le rafraîchissement
 * automatique (`refreshTokenIfNeeded`, `REFRESH_SKEW_SECONDS = 600`) renouvelle
 * le jeton dès qu'il reste 10 minutes. Une alerte posée à 300 s était donc
 * quasi inatteignable : le jeton avait déjà été renouvelé bien avant, et
 * l'écran ne prévenait jamais de rien.
 *
 * Ici, l'alerte se déclenche dans la moitié basse de cette fenêtre, c'est-à-dire
 * quand le renouvellement automatique a EU LIEU et n'a pas abouti (réseau coupé,
 * refresh refusé). C'est exactement le moment où l'utilisateur peut encore agir.
 */
export const SESSION_WARNING_SECONDS = Math.floor(REFRESH_SKEW_SECONDS / 2);

/** Faut-il alerter pour ce temps restant (secondes) ? Pur, donc testable. */
export function shouldWarnSession(remainingSeconds: number | null): boolean {
  return remainingSeconds !== null && remainingSeconds > 0 && remainingSeconds <= SESSION_WARNING_SECONDS;
}

/** Minutes affichées : jamais « 0 minute ». Pur, donc testable. */
export function sessionMinutesLeft(remainingSeconds: number): number {
  return Math.max(1, Math.ceil(remainingSeconds / 60));
}

const TICK_MS = 30_000;

/**
 * Fenêtre « session expirée bientôt ».
 *
 * Elle ne fait AUCUNE écriture directe dans `localStorage` : la purge passe par
 * `purgeSession()`, seul point qui émet `crm:session-cleared`. Le contexte
 * `AuthProvider` repasse alors en anonyme et `PrivateRoute` redirige via le
 * routeur — sans rechargement, donc sans le rebond « /login → accueil » qui
 * survenait quand le contexte gardait encore l'utilisateur en mémoire.
 */
export function SessionWarning() {
  const [show, setShow] = useState(false);
  const [minutesLeft, setMinutesLeft] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    let cancelled = false;

    const tick = async () => {
      const remaining = secondsUntilExpiry();
      if (cancelled) return;

      // Jeton absent ou illisible : plus rien à surveiller.
      if (remaining === null) {
        setShow(false);
        return;
      }

      if (remaining <= 0) {
        // Jeton mort : purge centralisée. Le routeur fait le reste.
        setShow(false);
        purgeSession();
        return;
      }

      if (!shouldWarnSession(remaining)) {
        setShow(false);
        return;
      }

      // Dans la fenêtre d'alerte : on tente le MÊME rafraîchissement que le
      // fournisseur de session (dédoublonné). S'il réussit, la session repart
      // pour un tour complet et il n'y a rien à signaler.
      const fresh = await refreshAccessToken();
      if (cancelled) return;
      if (fresh) {
        setShow(false);
        return;
      }

      setMinutesLeft(sessionMinutesLeft(secondsUntilExpiry() ?? remaining));
      setShow(true);
    };

    void tick();
    const timer = window.setInterval(() => {
      void tick();
    }, TICK_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const fresh = await refreshAccessToken();
      if (fresh) {
        setShow(false);
      } else {
        // Le refresh a échoué (réseau/refus) : on recalcule ce qu'il reste,
        // pour ne pas afficher un compte à rebours figé.
        const remaining = secondsUntilExpiry();
        if (remaining !== null && remaining > 0) setMinutesLeft(sessionMinutesLeft(remaining));
      }
    } finally {
      setRefreshing(false);
    }
  };

  if (!show) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      role="dialog"
      aria-modal="true"
      aria-labelledby="session-warning-title"
    >
      <div className="bg-background rounded-lg p-6 max-w-sm w-full mx-4 shadow-xl">
        <h2 id="session-warning-title" className="text-lg font-semibold mb-2">
          Session expire bientôt
        </h2>
        <p className="text-muted-foreground text-sm mb-4">
          Votre session expire dans {minutesLeft} minute{minutesLeft > 1 ? 's' : ''}.
        </p>
        <div className="flex gap-2 justify-end">
          <button
            type="button"
            onClick={() => purgeSession()}
            className="px-4 py-2 text-sm text-muted-foreground hover:bg-muted rounded-lg"
          >
            Déconnexion
          </button>
          <button
            type="button"
            onClick={() => void handleRefresh()}
            disabled={refreshing}
            className="px-4 py-2 text-sm bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 disabled:opacity-60"
          >
            {refreshing ? 'Renouvellement…' : 'Rester connecté'}
          </button>
        </div>
      </div>
    </div>
  );
}
