import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';

/**
 * Autosave / restauration des brouillons de chat.
 *
 * Un brouillon est lié à un CONTEXTE exact : utilisateur + canal + racine de fil
 * (`null` pour le composeur du canal). Changer de contexte annule le timer,
 * ignore la réponse de l'ancien GET et repart de zéro : un brouillon de
 * #général ne doit jamais apparaître dans #équipe.
 *
 * Écritures :
 *   - frappe → PUT différé de 800 ms (une requête par pause, pas par touche) ;
 *   - blur → PUT immédiat si le corps a changé ;
 *   - envoi réussi → DELETE, après avoir annulé le timer et vidé l'état local.
 *
 * Les PUT et DELETE passent par une FILE SÉRIELLE : un blur qui précède de
 * quelques millisecondes un envoi ne peut pas recréer le brouillon APRÈS le
 * DELETE. En cas de course entre onglets, le serveur applique le dernier
 * écrivain (UPSERT) ; aucune fusion locale n'est tentée.
 *
 * Aucun corps de brouillon n'est journalisé : le hook n'écrit rien dans la
 * console ni dans un événement, et les erreurs réseau sont avalées
 * (l'utilisateur garde son texte local et peut réessayer).
 */

/** Délai d'inactivité avant l'enregistrement automatique. */
export const DRAFT_DEBOUNCE_MS = 800;

export interface UseChatDraftOptions {
  userId?: number | null;
  channelId?: number | null;
  /** `null`/absent = composeur du canal ; entier = fil de cette racine. */
  parentMessageId?: number | null;
  /** Surcharge réservée aux tests ; la production garde 800 ms. */
  debounceMs?: number;
}

export interface ChatDraftController {
  /** Corps restauré au montage — à passer à `MessageComposer.initialBody`. */
  initialBody: string;
  /** GET initial en vol. */
  loading: boolean;
  /** Un brouillon non vide existe pour ce contexte. */
  hasDraft: boolean;
  /** À appeler à chaque changement du textarea. */
  onChange: (body: string) => void;
  /** Enregistre immédiatement (blur / fermeture imminente). */
  saveNow: () => Promise<void>;
  /** Annule le timer et supprime le brouillon (envoi réussi). */
  clear: () => Promise<void>;
}

/** Clé stable du contexte — exportée pour les tests de cloisonnement. */
export function chatDraftKey(
  userId: number | null | undefined,
  channelId: number | null | undefined,
  parentMessageId: number | null | undefined,
): string | null {
  if (typeof userId !== 'number' || userId <= 0) return null;
  if (typeof channelId !== 'number' || channelId <= 0) return null;
  const parent =
    typeof parentMessageId === 'number' && parentMessageId > 0 ? parentMessageId : null;
  return `${userId}:${channelId}:${parent === null ? 'root' : parent}`;
}

export function useChatDraft({
  userId,
  channelId,
  parentMessageId = null,
  debounceMs = DRAFT_DEBOUNCE_MS,
}: UseChatDraftOptions): ChatDraftController {
  const parent =
    typeof parentMessageId === 'number' && parentMessageId > 0 ? parentMessageId : null;
  const key = chatDraftKey(userId, channelId, parent);

  const [restored, setRestored] = useState<{ key: string | null; body: string }>({
    key: null,
    body: '',
  });
  const [loading, setLoading] = useState(false);
  const [hasDraft, setHasDraft] = useState(false);
  // La clé est comparée PENDANT le rendu : au changement de canal, l'ancien
  // brouillon n'est jamais passé une frame au nouveau composeur.
  const initialBody = restored.key === key ? restored.body : '';

  // Refs synchrones : les callbacks différés lisent TOUJOURS le contexte et le
  // corps les plus récents, sans dépendre d'un rendu intermédiaire.
  const keyRef = useRef<string | null>(key);
  const bodyRef = useRef('');
  const dirtyRef = useRef(false);
  const touchedRef = useRef(false);
  const versionRef = useRef(0);
  const requestIdRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  keyRef.current = key;

  const cancelTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  /**
   * File d'écriture : chaque PUT/DELETE attend le précédent. Une erreur est
   * absorbée pour ne jamais bloquer les écritures suivantes.
   */
  const enqueue = useCallback((task: () => Promise<unknown>): Promise<void> => {
    const run = queueRef.current.then(task, task);
    queueRef.current = run.catch(() => undefined);
    return run.then(
      () => undefined,
      () => undefined,
    );
  }, []);

  // Restauration au montage et à chaque changement de contexte.
  useEffect(() => {
    const requestId = ++requestIdRef.current;
    cancelTimer();
    dirtyRef.current = false;
    touchedRef.current = false;
    bodyRef.current = '';
    setRestored({ key, body: '' });
    setHasDraft(false);

    if (key === null || typeof channelId !== 'number') {
      setLoading(false);
      return;
    }

    setLoading(true);
    let active = true;
    void api.chat
      .getDraft(channelId, parent)
      .then(({ draft }) => {
        if (!active || requestId !== requestIdRef.current) return;
        // L'utilisateur a déjà commencé à taper : sa frappe gagne sur un GET
        // plus lent (réseau lent, onglet réactivé).
        if (touchedRef.current) return;
        const body = draft?.body ?? '';
        bodyRef.current = body;
        setRestored({ key, body });
        setHasDraft(body.trim().length > 0);
      })
      .catch(() => {
        // Hors ligne : le composeur reste utilisable, aucun brouillon serveur.
      })
      .finally(() => {
        if (active && requestId === requestIdRef.current) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [key, channelId, parent, cancelTimer]);

  // Annule un timer en attente au démontage : aucun PUT ne part pour un
  // contexte qui n'existe plus.
  useEffect(() => cancelTimer, [cancelTimer]);

  const put = useCallback(
    (contextKey: string, targetChannelId: number, targetParent: number | null) => {
      const body = bodyRef.current;
      const version = versionRef.current;
      return enqueue(async () => {
        try {
          await api.chat.putDraft(targetChannelId, body, targetParent);
          if (keyRef.current === contextKey && version === versionRef.current) {
            dirtyRef.current = false;
          }
        } catch {
          // Le brouillon local reste intact ; le prochain blur/retry réessaie.
        }
      });
    },
    [enqueue],
  );

  const onChange = useCallback(
    (body: string) => {
      if (key === null) return;
      touchedRef.current = true;
      dirtyRef.current = true;
      versionRef.current += 1;
      bodyRef.current = body;
      setHasDraft(body.trim().length > 0);
      cancelTimer();

      const contextKey = key;
      const targetChannelId = channelId;
      if (typeof targetChannelId !== 'number') return;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (keyRef.current !== contextKey) return;
        void put(contextKey, targetChannelId, parent);
      }, debounceMs);
    },
    [key, channelId, parent, debounceMs, cancelTimer, put],
  );

  const saveNow = useCallback(async () => {
    if (key === null || typeof channelId !== 'number' || !dirtyRef.current) return;
    cancelTimer();
    await put(key, channelId, parent);
  }, [key, channelId, parent, cancelTimer, put]);

  const clear = useCallback(async () => {
    cancelTimer();
    // Invalide un GET qui serait encore en vol : il ne doit pas réafficher le
    // brouillon que l'envoi vient de supprimer.
    touchedRef.current = true;
    dirtyRef.current = false;
    versionRef.current += 1;
    bodyRef.current = '';
    setRestored({ key, body: '' });
    setHasDraft(false);

    if (key === null || typeof channelId !== 'number') return;
    await enqueue(async () => {
      try {
        await api.chat.deleteDraft(channelId, parent);
      } catch {
        // Le POST /messages a déjà supprimé le brouillon dans sa transaction ;
        // un DELETE idempotent qui échoue ne doit pas remonter à l'utilisateur.
      }
    });
  }, [key, channelId, parent, cancelTimer, enqueue]);

  return { initialBody, loading, hasDraft, onChange, saveNow, clear };
}
