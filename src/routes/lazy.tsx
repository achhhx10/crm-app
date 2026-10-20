import React from 'react';

/**
 * Rechargement de secours pour un chunk de page disparu.
 *
 * Après un déploiement, les anciens noms de chunks n'existent plus : un onglet
 * resté ouvert reçoit un 404 sur l'import dynamique et la page blanche serait
 * définitive. On retente une fois, puis on recharge l'application — au plus une
 * fois toutes les 30 s pour ne pas boucler si le serveur est réellement cassé.
 */
const PAGE_CHUNK_RELOAD_KEY = 'crm_page_chunk_reload';
const PAGE_CHUNK_RELOAD_TTL = 30_000;

export function lazyRetry(
  load: () => Promise<{ default: React.ComponentType<any> }>,
): React.LazyExoticComponent<React.ComponentType<any>> {
  return React.lazy(async () => {
    try {
      return await load();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      try {
        return await load();
      } catch (secondError) {
        const stamped = Number(sessionStorage.getItem(PAGE_CHUNK_RELOAD_KEY) || 0);
        if (!stamped || Date.now() - stamped > PAGE_CHUNK_RELOAD_TTL) {
          sessionStorage.setItem(PAGE_CHUNK_RELOAD_KEY, String(Date.now()));
          window.location.reload();
          await new Promise(() => {});
        }
        throw secondError;
      }
    }
  });
}

/** Fallback commun à toutes les pages chargées à la demande. */
export const pageLoadingFallback = (
  <div className="flex items-center justify-center h-64">
    <div className="animate-pulse text-muted-foreground">Chargement...</div>
  </div>
);
