import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ChatChannel, type ChatMessage } from '../lib/api';
import { useLiveEvents } from './useLiveEvents';

/**
 * État du chat interne (P2.1).
 *
 * UN SEUL flux SSE : `useLiveEvents` est réutilisé (pas de second EventSource
 * dédié) ; les événements `chat.message` servent de signal de rafraîchissement,
 * le contenu étant relu depuis l'API. En cas de coupure du flux, un polling
 * discret (30 s) recharge les canaux (badges compris) ET le fil actif : le
 * libellé « Actualisation périodique » ne promet donc pas un rafraîchissement
 * qui n'existe pas.
 *
 * Le non-lu n'est JAMAIS calculé localement : `channels[].unread` vient du
 * serveur. Le seul état local est l'optimisme d'affichage (curseur remis à 0
 * après un `POST /read`), corrigé au prochain chargement.
 */

/** Émis sur `window` quand le badge de navigation doit se rafraîchir. */
export const CHAT_UNREAD_EVENT = 'crm:chat-unread';

/** Cadence du repli quand le flux SSE n'est pas connecté. */
export const CHAT_POLL_INTERVAL_MS = 30_000;

/** Fusionne deux pages par id, ordre chronologique, sans doublon. */
export function mergeMessages(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  if (incoming.length === 0) return existing;
  const byId = new Map<number, ChatMessage>();
  for (const message of existing) byId.set(message.id, message);
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

const PAGE_SIZE = 50;

/** Id le plus récent d'une page (0 si elle est vide). */
function newestMessageId(messages: ChatMessage[]): number {
  let newest = 0;
  for (const message of messages) {
    if (message.id > newest) newest = message.id;
  }
  return newest;
}

export interface UseChatResult {
  channels: ChatChannel[];
  activeChannel: ChatChannel | null;
  messages: ChatMessage[];
  hasMore: boolean;
  loadingChannels: boolean;
  loadingMessages: boolean;
  loadingOlder: boolean;
  sending: boolean;
  error: string | null;
  connected: boolean;
  sendMessage: (body: string, mentions: number[]) => Promise<ChatMessage | null>;
  loadOlder: () => Promise<void>;
  refresh: () => Promise<void>;
  clearError: () => void;
}

export function useChat(activeChannelId: number | null): UseChatResult {
  const { events, connected, ready } = useLiveEvents(40);

  const [channels, setChannels] = useState<ChatChannel[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingChannels, setLoadingChannels] = useState(true);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Dernier id affiché : permet au polling de ne marquer lu que s'il y a
  // réellement du nouveau, sans POST /read inutile toutes les 30 s.
  const lastMessageIdRef = useRef(0);
  // Canal réellement affiché : une réponse partie avant un changement de canal
  // ne doit pas fusionner ses messages dans le nouveau fil.
  const activeChannelRef = useRef<number | null>(null);

  const loadChannels = useCallback(async (silent = false) => {
    // Quota serveur (429) : le repli de polling s'abstient pendant la fenêtre.
    if (api.isRateLimited()) {
      setLoadingChannels(false);
      return [];
    }
    try {
      const res = await api.chat.channels();
      setChannels(res.channels || []);
      if (!silent) setError(null);
      return res.channels || [];
    } catch (err) {
      if (!silent) {
        setError(err instanceof Error ? err.message : 'Chargement des canaux impossible');
      }
      return [];
    } finally {
      setLoadingChannels(false);
    }
  }, []);

  const loadTail = useCallback(async (channelId: number) => {
    const page = await api.chat.messages(channelId, { limit: PAGE_SIZE });
    if (activeChannelRef.current !== channelId) return page;
    const newest = newestMessageId(page.messages);
    if (newest > lastMessageIdRef.current) lastMessageIdRef.current = newest;
    setMessages((prev) => mergeMessages(prev, page.messages));
    setHasMore((prev) => prev || page.hasMore);
    return page;
  }, []);

  // Canaux : chargement initial + polling de repli + retour d'onglet.
  useEffect(() => {
    void loadChannels();
    const timer = setInterval(() => void loadChannels(true), 30_000);
    const onFocus = () => void loadChannels(true);
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [loadChannels]);

  // Changement de canal : on repart d'une page propre, puis on marque lu.
  useEffect(() => {
    setMessages([]);
    setHasMore(false);
    lastMessageIdRef.current = 0;
    activeChannelRef.current = activeChannelId;
    if (!activeChannelId) {
      setLoadingMessages(false);
      return;
    }

    let cancelled = false;
    setLoadingMessages(true);
    void (async () => {
      try {
        const page = await api.chat.messages(activeChannelId, { limit: PAGE_SIZE });
        if (cancelled) return;
        lastMessageIdRef.current = newestMessageId(page.messages);
        setMessages(page.messages);
        setHasMore(page.hasMore);
        setError(null);

        // Marquer lu seulement APRÈS l'affichage : si la requête échoue, le
        // badge reste honnête plutôt que de mentir sur des messages non vus.
        try {
          await api.chat.markRead(activeChannelId);
          if (cancelled) return;
          setChannels((prev) =>
            prev.map((channel) => (channel.id === activeChannelId ? { ...channel, unread: 0 } : channel)),
          );
          window.dispatchEvent(new CustomEvent(CHAT_UNREAD_EVENT));
        } catch {
          /* le prochain chargement corrigera le non-lu */
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Chargement des messages impossible');
      } finally {
        if (!cancelled) setLoadingMessages(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeChannelId]);

  // Repli sans SSE : le fil actif est rafraîchi toutes les 30 s, comme la liste
  // des canaux. Le libellé « Actualisation périodique » dit donc la vérité,
  // y compris pour les nouveaux messages du canal ouvert. On ne marque lu que
  // si la page contient réellement un message plus récent que l'affichage.
  useEffect(() => {
    if (!activeChannelId || connected) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'hidden' || api.isRateLimited()) return;
      const before = lastMessageIdRef.current;
      void loadTail(activeChannelId)
        .then(async (page) => {
          // Le canal a pu changer pendant la requête : ne pas marquer lu un fil
          // que l'utilisateur a déjà quitté (le badge doit rester honnête).
          if (activeChannelRef.current !== activeChannelId) return;
          if (newestMessageId(page.messages) <= before) return;
          await api.chat.markRead(activeChannelId);
          if (activeChannelRef.current !== activeChannelId) return;
          setChannels((prev) =>
            prev.map((channel) =>
              channel.id === activeChannelId ? { ...channel, unread: 0 } : channel,
            ),
          );
          window.dispatchEvent(new CustomEvent(CHAT_UNREAD_EVENT));
        })
        .catch(() => {
          // Le curseur est remis à sa valeur d'avant le tick : si le POST
          // /read a échoué, le tick suivant redétectera le message et
          // réessaiera, au lieu de laisser le badge mentir. Ne pas écraser le
          // curseur du nouveau canal si l'utilisateur a changé de fil.
          if (activeChannelRef.current === activeChannelId) lastMessageIdRef.current = before;
        });
    }, CHAT_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [activeChannelId, connected, loadTail]);

  // SSE : le premier lot reçu à la connexion est l'historique initial, pas du
  // nouveau. On l'enregistre comme déjà vu pour éviter un double chargement.
  const seenRef = useRef(0);
  const bootstrappedRef = useRef(false);

  useEffect(() => {
    if (!ready) return;
    if (!bootstrappedRef.current) {
      bootstrappedRef.current = true;
      seenRef.current = events.reduce((max, event) => Math.max(max, event.id), 0);
      return;
    }

    const fresh = events.filter((event) => event.id > seenRef.current);
    if (fresh.length === 0) return;
    seenRef.current = fresh.reduce((max, event) => Math.max(max, event.id), seenRef.current);

    const chatEvents = fresh.filter((event) => event.kind.startsWith('chat.message'));
    if (chatEvents.length === 0) return;

    // Le badge et la liste des canaux suivent tous les canaux, pas seulement
    // celui qui est ouvert.
    void loadChannels(true);
    window.dispatchEvent(new CustomEvent(CHAT_UNREAD_EVENT));

    if (activeChannelId === null) return;
    const concernsActive = chatEvents.some(
      (event) => Number(event.payload?.channelId) === activeChannelId,
    );
    if (!concernsActive) return;

    // Une édition ou un tombstone ne crée pas de non-lu : le message existait
    // déjà. Seul un vrai `chat.message` avance le curseur.
    const hasNewMessage = chatEvents.some((event) => event.kind === 'chat.message');
    void loadTail(activeChannelId).catch(() => {
      /* le polling suivant couvre */
    });
    if (!hasNewMessage) return;

    // Même précaution que le polling : un événement reçu juste avant un
    // changement de canal ne doit pas marquer lu le fil que l'on vient de
    // quitter.
    if (activeChannelRef.current !== activeChannelId) return;

    void api.chat
      .markRead(activeChannelId)
      .then(() => {
        if (activeChannelRef.current !== activeChannelId) return;
        setChannels((prev) =>
          prev.map((channel) => (channel.id === activeChannelId ? { ...channel, unread: 0 } : channel)),
        );
        window.dispatchEvent(new CustomEvent(CHAT_UNREAD_EVENT));
      })
      .catch(() => {
        /* idem */
      });
  }, [events, ready, activeChannelId, loadChannels, loadTail]);

  const sendMessage = useCallback(
    async (body: string, mentions: number[]): Promise<ChatMessage | null> => {
      if (!activeChannelId) return null;
      setSending(true);
      try {
        const res = await api.chat.send(activeChannelId, { body, mentions });
        setMessages((prev) => mergeMessages(prev, [res.message]));
        setChannels((prev) =>
          prev.map((channel) =>
            channel.id === activeChannelId
              ? {
                  ...channel,
                  unread: 0,
                  lastMessageAt: res.message.createdAt,
                  lastMessagePreview: res.message.body.slice(0, 140),
                }
              : channel,
          ),
        );
        setError(null);
        window.dispatchEvent(new CustomEvent(CHAT_UNREAD_EVENT));
        return res.message;
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Envoi impossible');
        throw err;
      } finally {
        setSending(false);
      }
    },
    [activeChannelId],
  );

  const loadOlder = useCallback(async () => {
    if (!activeChannelId || !hasMore || loadingOlder || messages.length === 0) return;
    setLoadingOlder(true);
    try {
      const oldest = messages[0].id;
      const page = await api.chat.messages(activeChannelId, { before: oldest, limit: PAGE_SIZE });
      setMessages((prev) => mergeMessages(page.messages, prev));
      setHasMore(page.hasMore);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chargement des messages plus anciens impossible');
    } finally {
      setLoadingOlder(false);
    }
  }, [activeChannelId, hasMore, loadingOlder, messages]);

  const refresh = useCallback(async () => {
    await loadChannels(true);
    if (activeChannelId) await loadTail(activeChannelId);
  }, [activeChannelId, loadChannels, loadTail]);

  const activeChannel = useMemo(
    () => channels.find((channel) => channel.id === activeChannelId) ?? null,
    [channels, activeChannelId],
  );

  return {
    channels,
    activeChannel,
    messages,
    hasMore,
    loadingChannels,
    loadingMessages,
    loadingOlder,
    sending,
    error,
    connected,
    sendMessage,
    loadOlder,
    refresh,
    clearError: () => setError(null),
  };
}
