import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  ApiError,
  type ChatAttachment,
  type ChatCancelLeaveRequestResult,
  type ChatChannel,
  type ChatChannelPrefs,
  type ChatChannelPrefsPatch,
  type ChatMarkUnreadResult,
  type ChatMessage,
  type ChatReactionCode,
  type LeaveChannelResult,
} from '../lib/api';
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

/**
 * Aperçu local d'un message envoyé. Un message « pièce jointe seule » a un
 * corps vide : l'aperçu de canal affiche `Pièce jointe`, jamais une chaîne vide.
 */
export function chatMessagePreview(body: string): string {
  const singleLine = body.replace(/\s+/g, ' ').trim();
  if (singleLine.length === 0) return 'Pièce jointe';
  return singleLine.length > 140 ? `${singleLine.slice(0, 139)}…` : singleLine;
}

/**
 * Bascule locale d'une réaction, pour l'affichage optimiste.
 *
 * Miroir exact du contrat serveur : si `reactedByMe` est vrai, le clic suivant
 * retire la réaction (compteur -1, chip supprimée à zéro) ; sinon il l'ajoute
 * (compteur +1, `reactedByMe` vrai). Les réactions des autres ne bougent pas.
 * Fonction pure exportée : testable sans navigateur.
 */
export function applyReactionToggle(message: ChatMessage, reaction: ChatReactionCode): ChatMessage {
  const current = message.reactions ?? [];
  const existing = current.find((entry) => entry.reaction === reaction);

  if (existing?.reactedByMe) {
    const next = current
      .map((entry) =>
        entry.reaction === reaction
          ? { ...entry, count: Math.max(0, entry.count - 1), reactedByMe: false }
          : entry,
      )
      .filter((entry) => entry.count > 0);
    return { ...message, reactions: next };
  }

  if (existing) {
    return {
      ...message,
      reactions: current.map((entry) =>
        entry.reaction === reaction
          ? { ...entry, count: entry.count + 1, reactedByMe: true }
          : entry,
      ),
    };
  }

  return {
    ...message,
    reactions: [...current, { reaction, count: 1, reactedByMe: true }],
  };
}

const PAGE_SIZE = 50;
const THREAD_PAGE_SIZE = 50;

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
  /**
   * `true` : la liste contient aussi les canaux masqués pour l'appelant
   * (`prefs.archived`) et globalement archivés. Par défaut `false`, comme le
   * contrat serveur.
   */
  includeArchived: boolean;
  /** Bascule la vue « Archivés » et recharge la liste depuis le serveur. */
  setIncludeArchived: (value: boolean) => void;
  /** Canaux non mis en sourdine ayant du non-lu (badge / notifications). */
  unreadChannels: ChatChannel[];
  /** Somme du non-lu des canaux NON mis en sourdine (badge de navigation). */
  unreadCount: number;
  /**
   * Envoie un message. `attachmentIds` provient de `uploadAttachment` ; le
   * corps peut être vide s'il y a au moins une pièce jointe.
   */
  sendMessage: (
    body: string,
    mentions: number[],
    attachmentIds?: number[],
  ) => Promise<ChatMessage | null>;
  /**
   * Upload d'une image déjà validée côté client. La progression est locale à
   * l'appelant ; en cas d'échec, `error` est renseigné et `null` est renvoyé
   * (jamais d'exception : le composeur garde le fichier et peut réessayer).
   */
  uploadAttachment: (
    channelId: number,
    file: File,
    onProgress?: (percent: number) => void,
  ) => Promise<ChatAttachment | null>;
  /**
   * Réponses du fil ouvert. `threadRoot` est null quand aucun fil n'est
   * affiché ; les cinq autres valeurs décrivent son chargement et son envoi.
   */
  threadRoot: ChatMessage | null;
  threadReplies: ChatMessage[];
  threadHasMore: boolean;
  threadLoading: boolean;
  threadLoadingOlder: boolean;
  threadSending: boolean;
  /** Ouvre un fil (recharge la queue des réponses). */
  openThread: (rootId: number) => Promise<void>;
  /** Ferme le fil et annule tout chargement en vol. */
  closeThread: () => void;
  /** Charge les réponses plus anciennes (curseur `before`). */
  loadOlderReplies: () => Promise<void>;
  /** Répond dans le fil ouvert ; renvoie le message créé ou null. */
  sendReply: (
    body: string,
    mentions: number[],
    attachmentIds?: number[],
  ) => Promise<ChatMessage | null>;
  /**
   * Toggle optimiste d'une réaction. En cas d'échec serveur, l'état exact
   * d'AVANT le clic est restauré pour ce message et `error` est renseigné ;
   * la promesse se résout toujours (pas d'exception pour l'UI).
   */
  toggleReaction: (messageId: number, reaction: ChatReactionCode) => Promise<void>;
  loadOlder: () => Promise<void>;
  refresh: () => Promise<void>;
  clearError: () => void;
  /**
   * À utiliser à la place de `api.chat.setChannelPrefs` : met à jour
   * `channels[].prefs` immédiatement puis confirme avec la réponse serveur.
   * En cas d'échec, les préférences précédentes sont restaurées et `error` est
   * renseigné ; la fonction renvoie `null` (jamais d'exception pour l'UI).
   */
  setChannelPrefs: (
    channelId: number,
    patch: ChatChannelPrefsPatch,
  ) => Promise<ChatChannelPrefs | null>;
  /**
   * Quitte un canal selon son type. Met la liste à jour (retrait pour un
   * `custom`, masquage pour un `direct`) puis recharge l'état serveur.
   * `CHANNEL_NOT_LEAVABLE` est traduit en message actionnable dans `error`.
   * Renvoie `null` en cas d'échec (après avoir renseigné `error`).
   */
  leaveChannel: (channelId: number) => Promise<LeaveChannelResult | null>;
  /** Annule la demande de retrait legacy en attente (404 → message dédié). */
  cancelLeaveRequest: (channelId: number) => Promise<ChatCancelLeaveRequestResult | null>;
  /** Marque le canal comme non lu et réconcilie le non-lu local. */
  markChannelUnread: (channelId: number) => Promise<ChatMarkUnreadResult | null>;
  /** Marque le canal comme lu (curseur serveur) et remet son badge à zéro. */
  markChannelRead: (channelId: number) => Promise<void>;
}

const CHAT_ERROR_FALLBACK = 'Action impossible sur ce canal';

/**
 * Traduit les codes stables du contrat chat en messages français actionnables.
 *
 * On teste `code`, jamais le message serveur : le texte peut changer sans
 * casser l'écran, et un 400 `CHANNEL_NOT_LEAVABLE` doit proposer une
 * alternative (sourdine / masquage) plutôt qu'un « Bad Request ».
 */
export function chatActionError(err: unknown, fallback = CHAT_ERROR_FALLBACK): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'CHANNEL_NOT_LEAVABLE':
        return 'Ce canal est obligatoire : utilisez « Mettre en sourdine » ou « Masquer » pour ne plus le suivre.';
      case 'channel_forbidden':
        return 'Vous n’avez pas accès à ce canal.';
      case 'channel_not_found':
        return 'Ce canal n’existe plus ou ne vous est plus accessible.';
      case 'leave_request_not_found':
        return 'Aucune demande de retrait en attente.';
      case 'no_messages':
        return 'Ce canal ne contient aucun message à marquer non lu.';
      case 'invalid_prefs':
        return 'Réglage invalide : chaque préférence doit être un booléen.';
      case 'not_member':
        return 'Vous n’êtes plus membre de ce canal.';
      case 'attachment_too_large':
        return 'Image trop volumineuse : 2 Mio maximum.';
      case 'unsupported_attachment_type':
        return 'Format non supporté : JPEG, PNG ou WebP uniquement.';
      case 'too_many_attachments':
        return 'Trois pièces jointes maximum par message.';
      case 'body_required':
        return 'Écrivez un message ou joignez une image.';
      case 'attachment_not_found':
        return 'Cette pièce jointe n’existe plus.';
      case 'attachment_forbidden':
        return 'Cette pièce jointe appartient à un autre utilisateur.';
      case 'invalid_attachment':
      case 'invalid_attachments':
        return 'Pièce jointe invalide.';
      default:
        return err.message || fallback;
    }
  }
  return err instanceof Error ? err.message : fallback;
}

/**
 * Applique un patch de préférences en local.
 *
 * Les horodatages sont posés côté client uniquement pour l'affichage
 * optimiste ; la réponse du serveur les remplace immédiatement après. Un champ
 * absent du patch conserve sa valeur (PATCH partiel).
 */
function applyPrefsPatch(prefs: ChatChannelPrefs, patch: ChatChannelPrefsPatch): ChatChannelPrefs {
  const now = new Date().toISOString();
  return {
    pinned: patch.pinned ?? prefs.pinned,
    muted: patch.muted ?? prefs.muted,
    archived: patch.archived ?? prefs.archived,
    pinnedAt:
      patch.pinned === undefined ? prefs.pinnedAt : patch.pinned ? now : null,
    mutedAt: patch.muted === undefined ? prefs.mutedAt : patch.muted ? now : null,
    archivedAt:
      patch.archived === undefined ? prefs.archivedAt : patch.archived ? now : null,
  };
}

export function useChat(activeChannelId: number | null): UseChatResult {
  const { events, connected, ready } = useLiveEvents(40);

  const [channels, setChannels] = useState<ChatChannel[]>([]);
  const [includeArchived, setIncludeArchivedState] = useState(false);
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
  // Dernière liste connue : sert de snapshot AVANT une mise à jour optimiste
  // (rollback des préférences) sans dépendre d'un rendu intermédiaire.
  const channelsRef = useRef<ChatChannel[]>([]);
  // Miroir synchrone du fil : sert de snapshot avant une bascule de réaction
  // optimiste, sans dépendre du moment où React exécute l'updater.
  const messagesRef = useRef<ChatMessage[]>([]);
  // État du fil ouvert. `threadRequestRef` invalide les réponses d'un fil
  // quitté (ou d'un autre fil) : aucune réponse tardive ne peut écraser l'état
  // courant, comme pour les messages du canal.
  const [threadRoot, setThreadRoot] = useState<ChatMessage | null>(null);
  const [threadReplies, setThreadReplies] = useState<ChatMessage[]>([]);
  const [threadHasMore, setThreadHasMore] = useState(false);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadLoadingOlder, setThreadLoadingOlder] = useState(false);
  const [threadSending, setThreadSending] = useState(false);
  const threadRootRef = useRef<ChatMessage | null>(null);
  const threadRepliesRef = useRef<ChatMessage[]>([]);
  const threadRequestRef = useRef(0);

  useEffect(() => {
    channelsRef.current = channels;
  }, [channels]);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    threadRootRef.current = threadRoot;
  }, [threadRoot]);

  useEffect(() => {
    threadRepliesRef.current = threadReplies;
  }, [threadReplies]);

  // Changement de canal : le fil appartenait au canal précédent, on le ferme
  // avant que ses réponses ne puissent se mélanger au nouveau contexte.
  useEffect(() => {
    threadRequestRef.current += 1;
    threadRootRef.current = null;
    threadRepliesRef.current = [];
    setThreadRoot(null);
    setThreadReplies([]);
    setThreadHasMore(false);
    setThreadLoading(false);
    setThreadLoadingOlder(false);
    setThreadSending(false);
  }, [activeChannelId]);

  /**
   * Recharge la liste. `includeArchived` vient de l'état : le passage à la vue
   * « Archivés » relance donc ce callback (et son polling) avec le bon filtre.
   */
  const loadChannels = useCallback(async (silent = false) => {
    // Quota serveur (429) : le repli de polling s'abstient pendant la fenêtre.
    if (api.isRateLimited()) {
      setLoadingChannels(false);
      return [];
    }
    try {
      const res = await api.chat.channels({ includeArchived });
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
  }, [includeArchived]);

  const loadTail = useCallback(async (channelId: number) => {
    const page = await api.chat.messages(channelId, { limit: PAGE_SIZE });
    if (activeChannelRef.current !== channelId) return page;
    const newest = newestMessageId(page.messages);
    if (newest > lastMessageIdRef.current) lastMessageIdRef.current = newest;
    setMessages((prev) => mergeMessages(prev, page.messages));
    setHasMore((prev) => prev || page.hasMore);
    return page;
  }, []);

  /**
   * Recharge la queue du fil déjà ouvert. On fusionne par id : les réponses
   * plus anciennes déjà chargées restent en place, une réponse reçue par SSE
   * ne peut pas créer de doublon.
   */
  const loadThreadTail = useCallback(async (rootId: number) => {
    const page = await api.chat.replies(rootId, { limit: THREAD_PAGE_SIZE });
    if (threadRootRef.current?.id !== rootId) return page;
    setThreadRoot(page.root);
    setThreadReplies((prev) => mergeMessages(prev, page.replies));
    setThreadHasMore((prev) => prev || page.hasMore);
    return page;
  }, []);

  const openThread = useCallback(async (rootId: number) => {
    const requestId = ++threadRequestRef.current;
    threadRootRef.current = null;
    setThreadRoot(null);
    setThreadLoading(true);
    setThreadHasMore(false);
    setThreadReplies([]);
    try {
      const page = await api.chat.replies(rootId, { limit: THREAD_PAGE_SIZE });
      if (threadRequestRef.current !== requestId) return;
      setThreadRoot(page.root);
      setThreadReplies(page.replies);
      setThreadHasMore(page.hasMore);
      setError(null);
    } catch (err) {
      if (threadRequestRef.current !== requestId) return;
      setThreadRoot(null);
      setThreadReplies([]);
      setError(chatActionError(err, 'Chargement du fil impossible'));
    } finally {
      if (threadRequestRef.current === requestId) setThreadLoading(false);
    }
  }, []);

  const closeThread = useCallback(() => {
    threadRequestRef.current += 1;
    threadRootRef.current = null;
    threadRepliesRef.current = [];
    setThreadRoot(null);
    setThreadReplies([]);
    setThreadHasMore(false);
    setThreadLoading(false);
    setThreadLoadingOlder(false);
    setThreadSending(false);
  }, []);

  const loadOlderReplies = useCallback(async () => {
    const root = threadRootRef.current;
    const oldest = threadRepliesRef.current[0]?.id;
    if (!root || !oldest || !threadHasMore || threadLoading || threadLoadingOlder) return;
    setThreadLoadingOlder(true);
    try {
      const page = await api.chat.replies(root.id, { before: oldest, limit: THREAD_PAGE_SIZE });
      if (threadRootRef.current?.id !== root.id) return;
      setThreadReplies((prev) => mergeMessages(page.replies, prev));
      setThreadHasMore(page.hasMore);
    } catch (err) {
      setError(chatActionError(err, 'Chargement des réponses impossible'));
    } finally {
      setThreadLoadingOlder(false);
    }
  }, [threadHasMore, threadLoading, threadLoadingOlder]);

  const sendReply = useCallback(
    async (
      body: string,
      mentions: number[],
      attachmentIds: number[] = [],
    ): Promise<ChatMessage | null> => {
      const root = threadRootRef.current;
      if (!root) return null;
      setThreadSending(true);
      try {
        const res = await api.chat.send(root.channelId, {
          body,
          mentions,
          parentMessageId: root.id,
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
        });
        setThreadReplies((prev) => mergeMessages(prev, [res.message]));
        // La racine affichée dans le canal et dans le panneau garde le même
        // compteur : la réponse optimiste est immédiatement cohérente, puis le
        // prochain chargement remplace le tout par la valeur serveur.
        const withReply = (message: ChatMessage): ChatMessage =>
          message.id === root.id
            ? {
                ...message,
                replyCount: (Number(message.replyCount) || 0) + 1,
                lastReplyAt: res.message.createdAt,
              }
            : message;
        setMessages((prev) => prev.map(withReply));
        setThreadRoot((prev) => (prev ? withReply(prev) : prev));
        setChannels((prev) =>
          prev.map((channel) =>
            channel.id === root.channelId
              ? {
                  ...channel,
                  unread: 0,
                  lastMessageAt: res.message.createdAt,
                  lastMessagePreview: chatMessagePreview(res.message.body),
                }
              : channel,
          ),
        );
        setError(null);
        window.dispatchEvent(new CustomEvent(CHAT_UNREAD_EVENT));
        return res.message;
      } catch (err) {
        setError(chatActionError(err, 'Envoi de la réponse impossible'));
        throw err;
      } finally {
        setThreadSending(false);
      }
    },
    [],
  );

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

    // `chat.message` = nouveau message ; `updated` / `deleted` = cycle de vie
    // du même message ; `reaction` = agrégat modifié. Les trois rechargent le
    // fil actif, seul un VRAI nouveau message avance le curseur de lecture.
    const newMessageEvents = fresh.filter((event) => event.kind === 'chat.message');
    const lifecycleEvents = fresh.filter(
      (event) => event.kind === 'chat.message.updated' || event.kind === 'chat.message.deleted',
    );
    /**
     * Réaction : on recharge la QUEUE autoritative (50 derniers) au lieu
     * d'appliquer un delta local. Le payload ne porte qu'un événement
     * (userId/reaction/added) et plusieurs peuvent arriver dans le même lot ;
     * relire la page évite de dériver sur les compteurs. Limite connue : un
     * message plus ancien que la queue n'est pas rafraîchi par SSE — la
     * réaction de l'utilisateur, elle, est déjà corrigée par la réponse HTTP.
     */
    const reactionEvents = fresh.filter((event) => event.kind === 'chat.message.reaction');
    // `chat.channel.updated` : préférences (épinglé/sourdine/masqué), départ
    // d'un membership ou archivage d'un canal. Le payload ne porte qu'un
    // diff partiel : la liste est rechargée depuis le serveur, seule source
    // de vérité pour l'ordre (épinglés d'abord) et les canaux visibles.
    const channelUpdatedEvents = fresh.filter((event) => event.kind === 'chat.channel.updated');
    if (
      newMessageEvents.length === 0 &&
      lifecycleEvents.length === 0 &&
      reactionEvents.length === 0 &&
      channelUpdatedEvents.length === 0
    ) {
      return;
    }

    // Le badge et la liste des canaux suivent tous les canaux, pas seulement
    // celui qui est ouvert. Une réaction seule ne change ni l'aperçu ni le
    // non-lu : on ne réveille pas le badge de navigation pour elle.
    if (
      newMessageEvents.length > 0 ||
      lifecycleEvents.length > 0 ||
      channelUpdatedEvents.length > 0
    ) {
      void loadChannels(true);
      window.dispatchEvent(new CustomEvent(CHAT_UNREAD_EVENT));
    }

    if (activeChannelId === null) return;

    // Le fil actif a été quitté / masqué / archivé : ne pas recharger ses
    // messages, la liste autoritative le retirera de `activeChannel`.
    const activeChannelRemoved = channelUpdatedEvents.some(
      (event) =>
        Number(event.payload?.channelId) === activeChannelId &&
        (event.payload?.left === true ||
          event.payload?.hidden === true ||
          event.payload?.channelArchived === true),
    );
    if (activeChannelRemoved) return;

    const messageEvents = [...newMessageEvents, ...lifecycleEvents, ...reactionEvents];
    const concernsActive = messageEvents.some(
      (event) => Number(event.payload?.channelId) === activeChannelId,
    );
    if (!concernsActive) return;

    // Fil ouvert : une réponse de CE fil (ou une édition / suppression /
    // réaction dans le canal, dont on ne connaît pas le parent) recharge la
    // queue du fil. Un message racine continue de suivre le comportement du
    // canal ; il ne pollue jamais la liste des réponses.
    const activeThread = threadRootRef.current;
    if (activeThread) {
      const threadTouched = messageEvents.some((event) => {
        if (Number(event.payload?.channelId) !== activeChannelId) return false;
        if (event.kind !== 'chat.message') return true;
        return Number(event.payload?.parentMessageId) === activeThread.id;
      });
      if (threadTouched) {
        void loadThreadTail(activeThread.id).catch(() => {
          /* le polling suivant couvre */
        });
      }
    }

    // Une édition, un tombstone ou une réaction ne crée pas de non-lu : le
    // message existait déjà. Seul un vrai `chat.message` avance le curseur.
    const hasNewMessage = newMessageEvents.length > 0;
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
  }, [events, ready, activeChannelId, loadChannels, loadTail, loadThreadTail]);

  const sendMessage = useCallback(
    async (
      body: string,
      mentions: number[],
      attachmentIds: number[] = [],
    ): Promise<ChatMessage | null> => {
      if (!activeChannelId) return null;
      setSending(true);
      try {
        const res = await api.chat.send(activeChannelId, {
          body,
          mentions,
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
        });
        setMessages((prev) => mergeMessages(prev, [res.message]));
        setChannels((prev) =>
          prev.map((channel) =>
            channel.id === activeChannelId
              ? {
                  ...channel,
                  unread: 0,
                  lastMessageAt: res.message.createdAt,
                  lastMessagePreview: chatMessagePreview(res.message.body),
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

  /**
   * Upload d'une image. Le fichier est déjà validé (taille/type) par le
   * composeur ; le serveur reste seul juge du format réel et de l'accès.
   * La promesse ne rejette jamais : l'erreur est exposée via `error`.
   */
  const uploadAttachment = useCallback(
    async (
      channelId: number,
      file: File,
      onProgress?: (percent: number) => void,
    ): Promise<ChatAttachment | null> => {
      try {
        const attachment = await api.chat.uploadAttachment(channelId, file, onProgress);
        setError(null);
        return attachment;
      } catch (err) {
        setError(chatActionError(err, "Envoi de l'image impossible"));
        return null;
      }
    },
    [],
  );

  /**
   * Réactions : bascule immédiate dans `messages`, puis remplacement par
   * l'agrégat serveur (qui inclut les réactions des autres). En cas d'échec,
   * seule la liste `reactions` du message est restaurée depuis le snapshot :
   * un message édité/supprimé entre-temps garde son état le plus récent.
   */
  const toggleReaction = useCallback(
    async (messageId: number, reaction: ChatReactionCode): Promise<void> => {
      const snapshot = messagesRef.current.find((message) => message.id === messageId);
      if (!snapshot) return;

      setMessages((prev) =>
        prev.map((message) =>
          message.id === messageId ? applyReactionToggle(message, reaction) : message,
        ),
      );

      try {
        const res = await api.chat.toggleReaction(messageId, reaction);
        setMessages((prev) =>
          prev.map((message) =>
            message.id === messageId ? { ...message, reactions: res.reactions } : message,
          ),
        );
        setError(null);
      } catch (err) {
        setMessages((prev) =>
          prev.map((message) =>
            message.id === messageId
              ? { ...message, reactions: snapshot.reactions ?? [] }
              : message,
          ),
        );
        setError(chatActionError(err, 'Réaction impossible'));
      }
    },
    [],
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
    const root = threadRootRef.current;
    if (root) await loadThreadTail(root.id);
  }, [activeChannelId, loadChannels, loadTail, loadThreadTail]);

  // Miroir synchrone de `includeArchived` : évite de relancer un chargement
  // (et un indicateur) quand l'écran réapplique la même valeur.
  const includeArchivedRef = useRef(false);

  const setIncludeArchived = useCallback((value: boolean) => {
    if (includeArchivedRef.current === value) return;
    includeArchivedRef.current = value;
    setIncludeArchivedState(value);
    setLoadingChannels(true);
  }, []);

  /**
   * Préférences : mise à jour optimiste de `channels[].prefs`, puis remplacement
   * par la réponse serveur. En cas d'échec, SEULES les préférences du canal
   * sont restaurées (snapshot pris avant l'écriture) pour ne pas écraser un
   * rafraîchissement concurrent venu du SSE.
   */
  const setChannelPrefs = useCallback(
    async (channelId: number, patch: ChatChannelPrefsPatch): Promise<ChatChannelPrefs | null> => {
      const snapshot = channelsRef.current.find((channel) => channel.id === channelId);
      if (!snapshot) return null;

      setChannels((prev) =>
        prev.map((channel) =>
          channel.id === channelId
            ? { ...channel, prefs: applyPrefsPatch(channel.prefs, patch) }
            : channel,
        ),
      );

      try {
        const res = await api.chat.setChannelPrefs(channelId, patch);
        setChannels((prev) =>
          prev.map((channel) =>
            channel.id === channelId ? { ...channel, prefs: res.prefs } : channel,
          ),
        );
        setError(null);
        // Le serveur réordonne (« épinglés d'abord ») et retire un canal
        // masqué de la liste par défaut : un rechargement silencieux aligne
        // l'ordre et la visibilité sur l'état autoritatif.
        void loadChannels(true);
        return res.prefs;
      } catch (err) {
        setChannels((prev) =>
          prev.map((channel) =>
            channel.id === channelId ? { ...channel, prefs: snapshot.prefs } : channel,
          ),
        );
        setError(chatActionError(err, 'Mise à jour des préférences impossible'));
        return null;
      }
    },
    [loadChannels],
  );

  /**
   * Quitter un canal. Le serveur décide de la sémantique (`custom` → retrait,
   * `direct` → masquage) ; on la reflète sans l'inventer. Les canaux
   * obligatoires sont refusés en 400 `CHANNEL_NOT_LEAVABLE`.
   */
  const leaveChannel = useCallback(
    async (channelId: number): Promise<LeaveChannelResult | null> => {
      try {
        const res = await api.chat.leaveChannel(channelId);
        // Un `custom` n'est plus accessible (membership supprimée) ; un
        // `direct` masqué disparaît de la liste par défaut mais reste visible
        // dans la vue « Archivés ».
        const shouldDrop = res.kind === 'custom' || (res.hidden === true && !includeArchived);
        if (shouldDrop) {
          setChannels((prev) => prev.filter((channel) => channel.id !== channelId));
        }
        setError(null);
        // Confirme `left` / `channelArchived` et l'éventuel masquage serveur.
        void loadChannels(true);
        window.dispatchEvent(new CustomEvent(CHAT_UNREAD_EVENT));
        return res;
      } catch (err) {
        setError(chatActionError(err, 'Impossible de quitter ce canal'));
        return null;
      }
    },
    [includeArchived, loadChannels],
  );

  const cancelLeaveRequest = useCallback(
    async (channelId: number): Promise<ChatCancelLeaveRequestResult | null> => {
      try {
        const res = await api.chat.cancelLeaveRequest(channelId);
        setError(null);
        return res;
      } catch (err) {
        setError(chatActionError(err, 'Annulation de la demande impossible'));
        return null;
      }
    },
    [],
  );

  const markChannelUnread = useCallback(
    async (channelId: number): Promise<ChatMarkUnreadResult | null> => {
      try {
        const res = await api.chat.markChannelUnread(channelId);
        setChannels((prev) =>
          prev.map((channel) =>
            channel.id === channelId ? { ...channel, unread: res.unread } : channel,
          ),
        );
        setError(null);
        window.dispatchEvent(new CustomEvent(CHAT_UNREAD_EVENT));
        return res;
      } catch (err) {
        setError(chatActionError(err, 'Marquage non lu impossible'));
        return null;
      }
    },
    [],
  );

  const markChannelRead = useCallback(async (channelId: number): Promise<void> => {
    try {
      const res = await api.chat.markRead(channelId);
      setChannels((prev) =>
        prev.map((channel) =>
          channel.id === channelId ? { ...channel, unread: res.unread ?? 0 } : channel,
        ),
      );
      setError(null);
      window.dispatchEvent(new CustomEvent(CHAT_UNREAD_EVENT));
    } catch (err) {
      setError(chatActionError(err, 'Marquage lu impossible'));
    }
  }, []);

  // Le serveur exclut déjà les canaux en sourdine de `/chat/unread` ; la liste
  // des canaux, elle, porte encore leur non-lu. Le badge de navigation doit
  // donc filtrer ici pour ne pas compter deux fois ni réveiller l'utilisateur
  // sur un canal qu'il a explicitement mis en sourdine.
  const unreadChannels = useMemo(
    () => channels.filter((channel) => !channel.prefs.muted && channel.unread > 0),
    [channels],
  );
  const unreadCount = useMemo(
    () => unreadChannels.reduce((sum, channel) => sum + channel.unread, 0),
    [unreadChannels],
  );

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
    includeArchived,
    setIncludeArchived,
    unreadChannels,
    unreadCount,
    sendMessage,
    uploadAttachment,
    threadRoot,
    threadReplies,
    threadHasMore,
    threadLoading,
    threadLoadingOlder,
    threadSending,
    openThread,
    closeThread,
    loadOlderReplies,
    sendReply,
    toggleReaction,
    loadOlder,
    refresh,
    clearError: () => setError(null),
    setChannelPrefs,
    leaveChannel,
    cancelLeaveRequest,
    markChannelUnread,
    markChannelRead,
  };
}
