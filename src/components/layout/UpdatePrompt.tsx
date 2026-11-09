import React from 'react';
import { RefreshCw, X } from 'lucide-react';
import { Button } from '../ui/button';
import { FOCUS_RING } from '../ui/focus';
import { cn } from '../../lib/utils';

/**
 * PROMPT DE MISE À JOUR PWA.
 *
 * Après un déploiement, un téléphone peut encore exécuter l'ancien bundle
 * precaché : il appelle alors l'ancienne API et affiche « Impossible de joindre
 * le serveur » alors que le serveur est très bien joignable. Ce bandeau rend la
 * bascule visible : l'utilisateur voit qu'une nouvelle version existe et décide
 * quand recharger (pas de rechargement surprise au milieu d'une saisie).
 *
 * Il est monté dans `main.tsx`, donc présent pour TOUS les utilisateurs, y
 * compris avant connexion. Il est volontairement non bloquant : ni overlay, ni
 * focus forcé, ni `role="dialog"`. Il se place juste au-dessus de la barre de
 * navigation mobile (52 px + zone sûre iPhone) et en bas à droite sur desktop.
 *
 * La vue est séparée de l'enregistrement du service worker pour rester
 * testable en SSR (`renderToStaticMarkup`) : aucun accès à `navigator` ni au
 * module virtuel `virtual:pwa-register` ici.
 */

export const UPDATE_PROMPT_TEST_ID = 'pwa-update-prompt';
export const UPDATE_PROMPT_TITLE_ID = 'pwa-update-prompt-title';

export interface UpdatePromptProps {
  /** Une version plus récente attend d'être prise en compte. */
  needRefresh: boolean;
  /** Bascule sur la nouvelle version et recharge la page. */
  onReload: () => void | Promise<void>;
  /** Masque le bandeau pour la session courante. */
  onDismiss: () => void;
  /** Rechargement en cours (verrouille le bouton et l'annonce). */
  reloading?: boolean;
}

/**
 * Vue pure du bandeau — exportée pour les tests SSR, comme `BriefBannerView`.
 */
export function UpdatePrompt({
  needRefresh,
  onReload,
  onDismiss,
  reloading = false,
}: UpdatePromptProps) {
  if (!needRefresh) return null;

  return (
    <div
      data-testid={UPDATE_PROMPT_TEST_ID}
      role="status"
      aria-live="polite"
      aria-atomic="false"
      className={cn(
        // `fixed` + z-index au-dessus de la barre mobile (z-20), sous les
        // dialogues (z-50) : le bandeau ne capture jamais toute la page.
        'fixed inset-x-0 z-30 px-3 pb-3 sm:px-4',
        // Barre mobile = 52 px + safe-area : on laisse un petit air au-dessus.
        // Dès `md`, la barre disparaît et le bandeau revient à 16 px du bord.
        'bottom-[calc(4.25rem+env(safe-area-inset-bottom))] md:bottom-4',
      )}
    >
      <div className="mx-auto flex max-w-2xl flex-wrap items-center gap-2 rounded-lg border border-border bg-card/95 px-3 py-2 text-card-foreground shadow-lg backdrop-blur sm:flex-nowrap sm:gap-3 sm:px-4">
        <p id={UPDATE_PROMPT_TITLE_ID} className="min-w-0 flex-1 text-sm font-medium">
          Une nouvelle version est disponible.
        </p>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <Button
            size="sm"
            onClick={() => void onReload()}
            disabled={reloading}
            aria-busy={reloading}
          >
            <RefreshCw
              className={cn('h-4 w-4', reloading && 'animate-spin')}
              aria-hidden="true"
            />
            {reloading ? 'Rechargement…' : 'Recharger'}
          </Button>
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Fermer le bandeau de mise à jour"
            className={cn(
              'inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground',
              FOCUS_RING,
            )}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}

export interface UpdateServiceWorker {
  /** Même signature que `updateServiceWorker` de `virtual:pwa-register`. */
  (reloadPage?: boolean): Promise<void>;
}

export interface ReloadToUpdateOptions {
  /** `updateServiceWorker` renvoyé par `useRegisterSW`. */
  updateServiceWorker: UpdateServiceWorker;
  /** Rechargement réel (injecté pour les tests). */
  reload: () => void;
  /**
   * Conteneur de service workers. Par défaut `navigator.serviceWorker` ;
   * injectable pour tester la logique sans vrai service worker.
   */
  serviceWorker?: Pick<
    ServiceWorkerContainer,
    'addEventListener' | 'removeEventListener' | 'getRegistration'
  > | null;
  /** Garde-fou si `controllerchange` n'arrive jamais. */
  activationTimeoutMs?: number;
}

export const UPDATE_ACTIVATION_TIMEOUT_MS = 2_000;

/**
 * Recharge la page vers la nouvelle version.
 *
 * `registerType: 'autoUpdate'` change le contrat de `updateServiceWorker` :
 * avec `skipWaiting`/`clientsClaim`, le service worker s'active tout seul et
 * `updateServiceWorker(true)` ne recharge PAS la page (il ne fait rien dans ce
 * mode). Un bouton qui se contenterait de l'appeler serait donc inerte sur les
 * téléphones — exactement le cas que ce bandeau doit couvrir.
 *
 * On attend donc l'activation d'un éventuel worker `waiting`, puis on recharge
 * nous-mêmes. Le même code fonctionne si l'app repasse un jour en
 * `registerType: 'prompt'` : `updateServiceWorker(true)` envoie alors
 * `SKIP_WAITING`, `controllerchange` débloque l'attente, puis on recharge.
 * Un timeout évite de laisser l'utilisateur coincé si le navigateur ne
 * déclenche pas `controllerchange`.
 */
export async function reloadToUpdate({
  updateServiceWorker,
  reload,
  serviceWorker = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined,
  activationTimeoutMs = UPDATE_ACTIVATION_TIMEOUT_MS,
}: ReloadToUpdateOptions): Promise<void> {
  let waiting: ServiceWorker | null = null;
  try {
    waiting = (await serviceWorker?.getRegistration())?.waiting ?? null;
  } catch {
    waiting = null;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onControllerChange: (() => void) | undefined;

  const activated = waiting
    ? new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (onControllerChange) {
            serviceWorker?.removeEventListener('controllerchange', onControllerChange);
          }
          resolve();
        };
        onControllerChange = finish;
        serviceWorker?.addEventListener('controllerchange', finish, { once: true });
        timer = setTimeout(finish, activationTimeoutMs);
      })
    : Promise.resolve();

  try {
    await updateServiceWorker(true);
  } catch {
    // Message SKIP_WAITING refusé (worker déjà activé, navigateur restrictif,
    // onglet déconnecté) : on recharge quand même, c'est le seul recours.
  }

  await activated;
  reload();
}
