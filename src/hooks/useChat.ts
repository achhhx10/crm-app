import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  ApiError,
  currentUser,
  userFacingErrorMessage,
  type ChatAttachment,
  type ChatBookmark,
  type ChatCancelLeaveRequestResult,
  type ChatChannel,
  type ChatChannelPrefs,
  type ChatChannelPrefsPatch,
  type ChatMarkUnreadResult,
  type ChatMessage,
  type ChatMessageReceipts,
  type ChatPin,
  type ChatReactionCode,
  type ChatThreadReadResult,
  type LeaveChannelResult,
} from '../lib/api';
import { useLiveEvents, type EphemeralLiveEvent } from './useLiveEvents';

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

/**
 * Présence éphémère (Lot 3).
 *
 * - `TYPING_EXPIRY_MS` : un signal de frappe sans renouvellement disparaît au
 *   bout de 3 s. Le serveur n'en rejoue aucun, c'est donc la seule borne qui
 *   empêche un indicateur fantôme après une coupure réseau.
 * - `TYPING_SWEEP_INTERVAL_MS` : balayage local toutes les secondes (assez
 *   précis pour un libellé, sans rendu par frappe).
 * - `TYPING_THROTTLE_MS` : au plus un POST toutes les 2,5 s par contexte
 *   (canal ou fil), ce qui laisse l'indicateur vivant sans inonder l'API.
 */
export const TYPING_EXPIRY_MS = 3_000;
export const TYPING_SWEEP_INTERVAL_MS = 1_000;
export const TYPING_THROTTLE_MS = 2_500;

/** Signal de frappe normalisé côté client, filtré par canal et par fil. */
export interface ChatTypingUser {
  userId: number;
  name: string;
  channelId: number;
  threadRootId: number | null;
  /** Horodatage local (ms) : sert au balayage d'expiration, pas à l'affichage. */
  at: number;
}

/**
 * Libellé accessible de la frappe — fonction pure, sans DOM.
 *
 * Les doublons de nom sont fusionnés : deux onglets d'une même personne ne
 * doivent pas produire « Alice et Alice écrivent… ».
 */
export function typingLabel(names: string[]): string | null {
  const clean = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
  if (clean.length === 0) return null;
  if (clean.length === 1) return `${clean[0]} écrit…`;
  if (clean.length === 2) return `${clean[0]} et ${clean[1]} écrivent…`;
  return `${clean.length} personnes écrivent…`;
}

/**
 * Libellé d'accusé de lecture.
 *
 * Direct : « Lu » dès que le pair a un curseur >= au message.
 * Groupe : « Lu par N/M » uniquement quand au moins un autre membre a lu ; le
 * dénominateur exclut l'appelant (contrat serveur). `null` = rien à afficher,
 * ce qui laisse la bulle sans bruit visuel tant que personne n'a lu.
 */
export function chatReadReceiptLabel(
  receipts: ChatMessageReceipts | null | undefined,
): string | null {
  if (!receipts) return null;
  if (receipts.mode === 'direct') return receipts.peer.hasRead ? 'Lu' : null;
  if (receipts.totalMembers <= 0 || receipts.readCount <= 0) return null;
  const read = Math.min(receipts.readCount, receipts.totalMembers);
  return `Lu par ${read}/${receipts.totalMembers}`;
}

/** `threadRootId` d'un payload éphémère : null, entier positif, ou invalide. */
function normalizeThreadRootId(raw: unknown): number | null | undefined {
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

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

/**
 * Applique le drapeau de signet à un message, sans toucher au reste.
 *
 * Fonction pure exportée : le rollback d'un échec serveur doit restaurer
 * EXACTEMENT l'état d'avant le clic, y compris si un événement SSE a modifié
 * le corps entre-temps (on ne remplace que `bookmarked`).
 */
export function applyBookmarkFlag(message: ChatMessage, bookmarked: boolean): ChatMessage {
  if ((message.bookmarked === true) === bookmarked) return message;
  return { ...message, bookmarked };
}

/** Nom canonique d'un canal direct, sans dépendre de l'ordre des participants. */
function channelDisplayName(channel: ChatChannel, selfUserId: number | null): string {
  if (channel.kind !== 'direct') return channel.name;
  const others = channel.members
    .filter((member) => selfUserId === null || member.id !== selfUserId)
    .map((member) => member.name);
  return others.length > 0 ? others.join(', ') : channel.name;
}

/**
 * Construit l'entrée optimiste du panneau de signets à partir du message
 * cliqué. Le serveur reste l'autorité (`bookmarkedAt` exact) : cette entrée
 * évite un aller-retour visible, puis la prochaine page chargée la remplace.
 */
export function bookmarkItemFromMessage(
  message: ChatMessage,
  channel: ChatChannel,
  selfUserId: number | null,
  bookmarkedAt = new Date().toISOString(),
): ChatBookmark {
  return {
    messageId: message.id,
    rootMessageId: message.parentMessageId ?? message.id,
    channel: {
      id: channel.id,
      slug: channel.slug,
      name: channelDisplayName(channel, selfUserId),
      kind: channel.kind,
      isArchived: channel.isArchived,
    },
    authorId: message.authorId,
    authorName: message.authorName,
    body: message.deletedAt ? null : message.body,
    createdAt: message.createdAt,
    editedAt: message.editedAt,
    deleted: message.deletedAt !== null,
    parentMessageId: message.parentMessageId,
    bookmarkedAt,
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
   * Transfère le texte d'un message vers 1 à 5 canaux (Lot 4c), puis recharge
   * la liste des canaux et la queue du canal actif si une copie y a été créée.
   * Rejette en cas d'échec (l'UI de dialogue traduit le code via
   * `chatForwardErrorMessage`) et renseigne aussi `error` pour la bannière.
   * Aucune pièce jointe, mention ou notification n'est transférée.
   */
  forwardMessage: (messageId: number, channelIds: number[]) => Promise<ChatMessage[]>;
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
  /**
   * Marque le fil comme lu (Lot 4a) et remet à zéro `threadUnread` sur la
   * racine locale. Ne touche JAMAIS au curseur du canal.
   */
  markThreadRead: (rootId: number) => Promise<ChatThreadReadResult | null>;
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
  /**
   * Signets personnels de l'appelant (Lot 4a). Le toggle est optimiste sur le
   * message affiché ET sur le panneau ; un échec restaure les deux.
   */
  bookmarks: ChatBookmark[];
  bookmarksHasMore: boolean;
  bookmarksLoading: boolean;
  /** Charge la première page (`reset`) ou la suivante (curseur composite). */
  loadBookmarks: (reset?: boolean) => Promise<void>;
  /** Ajoute/retire un signet ; renvoie l'état confirmé ou null en cas d'échec. */
  toggleBookmark: (messageId: number) => Promise<boolean | null>;
  /** Épingles du canal actif (Lot 4a), plus récentes d'abord. */
  pins: ChatPin[];
  pinsLoading: boolean;
  /** Recharge les épingles du canal actif (ou d'un canal explicite). */
  loadPins: (channelId?: number) => Promise<void>;
  /** Épingle/désépingle un message du canal actif ; null en cas d'échec. */
  toggleMessagePin: (messageId: number) => Promise<boolean | null>;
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
  /** Signaux de frappe du canal actif, hors fil (triés du plus ancien au plus récent). */
  typingUsers: ChatTypingUser[];
  /** Signaux de frappe du fil OUVERT uniquement. */
  threadTypingUsers: ChatTypingUser[];
  /** Libellé prêt à rendre pour le composeur du canal (« Alice écrit… »). */
  typingLabel: string | null;
  /** Libellé prêt à rendre pour le composeur du fil ouvert. */
  threadTypingLabel: string | null;
  /**
   * Émet un signal de frappe, throttlé à 2,5 s par canal/fil. Ne rejette
   * jamais : un échec de présence ne doit pas gêner l'écriture du message.
   */
  sendTyping: (parentMessageId?: number | null) => Promise<void>;
  /**
   * Accusés indexés par id de message. Un seul état par message : le canal et
   * le fil peuvent afficher deux libellés différents sans se voler la place.
   */
  receipts: Record<number, ChatMessageReceipts>;
  /** Charge (ou recharge) les accusés d'un message du canal actif. */
  loadReceipts: (messageId: number) => Promise<ChatMessageReceipts | null>;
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
      case 'channel_archived':
        return 'Ce canal est archivé : il ne reçoit plus de messages.';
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
      case 'pin_limit':
        return 'Ce canal a atteint la limite de 50 messages épinglés. Désépinglez-en un avant d’en ajouter un autre.';
      case 'pin_requires_root':
        return 'Seul un message racine peut être épinglé, pas une réponse de fil.';
      case 'message_not_found':
        return 'Ce message n’existe plus.';
      case 'invalid_forward':
      case 'invalid_forward_targets':
        return 'Choisissez entre 1 et 5 canaux valides pour ce transfert.';
      case 'too_many_forward_targets':
        return 'Cinq canaux maximum par transfert.';
      case 'forward_empty_body':
        return 'Ce message ne contient pas de texte à transférer : les pièces jointes ne sont pas copiées.';
      case 'forward_failed':
        return 'Le transfert n’a pas pu être finalisé. Réessayez.';
      case 'message_deleted':
        return 'Ce message a été supprimé : son signet reste consultable, mais l’action n’est plus possible.';
      default:
        return err.message || fallback;
    }
  }
  return err instanceof Error ? err.message : fallback;
}

/**
 * Traduit les refus du transfert en messages actionnables pour la modale.
 *
 * Le code stable vient du serveur ; les pannes réseau / 429 passent par
 * `userFacingErrorMessage` pour ne jamais afficher un texte anglais brut.
 */
export function chatForwardErrorMessage(
  error: unknown,
  fallback = 'Transfert impossible. Réessayez.',
): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'invalid_forward':
      case 'invalid_forward_targets':
        return 'Choisissez entre 1 et 5 canaux valides.';
      case 'too_many_forward_targets':
        return 'Cinq canaux maximum par transfert.';
      case 'forward_empty_body':
        return 'Ce message ne contient que des pièces jointes : il n’y a pas de texte à transférer.';
      case 'forward_failed':
        return 'Le transfert n’a pas pu être finalisé. Réessayez.';
      case 'message_deleted':
        return 'Ce message a été supprimé : il ne peut plus être transféré.';
      case 'message_not_found':
        return 'Ce message n’existe plus.';
      case 'channel_forbidden':
        return 'Vous n’avez pas accès à un des canaux choisis.';
      case 'channel_archived':
        return 'Un des canaux choisis est archivé : il ne reçoit plus de messages.';
      default:
        return error.message || fallback;
    }
  }
  return userFacingErrorMessage(error, fallback);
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
  const { events, ephemeral, connected, ready } = useLiveEvents(40);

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

  // Présence éphémère : map userId -> dernier signal (canal + fil + horodatage).
  // Un même utilisateur ne peut avoir qu'un signal actif à la fois ; le balayage
  // de 1 s retire les entrées de plus de 3 s.
  const [typingUsers, setTypingUsers] = useState<Record<number, ChatTypingUser>>({});
  const [receipts, setReceipts] = useState<Record<number, ChatMessageReceipts>>({});
  const receiptsRef = useRef<Record<number, ChatMessageReceipts>>({});
  // Signets et épingles (Lot 4a). Deux états indépendants : un signet est
  // personnel, une épingle est partagée par le canal. Les miroirs synchrones
  // servent aux rollbacks optimistes sans dépendre du rendu React.
  const [bookmarks, setBookmarks] = useState<ChatBookmark[]>([]);
  const [bookmarksHasMore, setBookmarksHasMore] = useState(false);
  const [bookmarksLoading, setBookmarksLoading] = useState(false);
  const bookmarksRef = useRef<ChatBookmark[]>([]);
  const bookmarksLoadedRef = useRef(false);
  const [pins, setPins] = useState<ChatPin[]>([]);
  const [pinsLoading, setPinsLoading] = useState(false);
  const pinsRef = useRef<ChatPin[]>([]);
  const pinsRequestRef = useRef(0);
  // Identité figée au montage : l'écran de chat est déjà derrière l'auth et un
  // changement de compte provoque un remontage complet.
  const [selfUserId] = useState<number | null>(() => currentUser()?.id ?? null);
  // Throttle du signal de frappe, PAR contexte (canal:racine). Changer de fil
  // autorise immédiatement un premier signal sans attendre la fenêtre.
  const typingThrottleRef = useRef<{ key: string; at: number }>({ key: '', at: 0 });
  // Objets déjà traités du flux éphémère : `useLiveEvents` ne fournit pas d'id,
  // donc on s'appuie sur l'identité des objets (WeakSet) plutôt que sur la
  // longueur du tableau borné à 50.
  const ephemeralSeenRef = useRef<WeakSet<EphemeralLiveEvent>>(new WeakSet());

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

  useEffect(() => {
    receiptsRef.current = receipts;
  }, [receipts]);

  useEffect(() => {
    bookmarksRef.current = bookmarks;
  }, [bookmarks]);

  useEffect(() => {
    pinsRef.current = pins;
  }, [pins]);

  // Expiration : un signal de frappe n'est jamais « annulé » par le serveur ;
  // sans ce balayage, une coupure réseau laisserait « Alice écrit… » à vie.
  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      setTypingUsers((prev) => {
        let changed = false;
        const next: Record<number, ChatTypingUser> = {};
        for (const [key, entry] of Object.entries(prev)) {
          if (now - entry.at < TYPING_EXPIRY_MS) {
            next[Number(key)] = entry;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, TYPING_SWEEP_INTERVAL_MS);
    return () => clearInterval(timer);
  }, []);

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
    // Les accusés sont indexés par message : on repart d'une table vide pour
    // ne pas conserver de libellés d'un canal déjà quitté. Les signaux de
    // frappe restent filtrés par `channelId` au rendu et expirent seuls.
    receiptsRef.current = {};
    setReceipts({});
    typingThrottleRef.current = { key: '', at: 0 };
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

  /**
   * Marque un fil lu côté serveur et répercute le zéro localement sur la
   * racine (liste du canal ET panneau). Aucun appel à `markRead` de canal :
   * lire un fil ne déplace jamais le curseur horodaté du canal.
   */
  const markThreadRead = useCallback(
    async (rootId: number): Promise<ChatThreadReadResult | null> => {
      try {
        const result = await api.chat.markThreadRead(rootId);
        const clearUnread = (message: ChatMessage): ChatMessage =>
          message.id === rootId ? { ...message, threadUnread: 0 } : message;
        setMessages((prev) => prev.map(clearUnread));
        setThreadRoot((prev) => (prev && prev.id === rootId ? clearUnread(prev) : prev));
        setError(null);
        // Le non-lu du canal peut baisser (les réponses lues ne comptent plus),
        // même si son curseur n'a pas bougé : le badge de navigation se recharge.
        window.dispatchEvent(new CustomEvent(CHAT_UNREAD_EVENT));
        return result;
      } catch (err) {
        setError(chatActionError(err, 'Marquage du fil lu impossible'));
        return null;
      }
    },
    [],
  );

  /**
   * Charge une page de signets. La première page remplace l'état ; les
   * suivantes fusionnent par `messageId` (le serveur peut décaler une ligne
   * entre deux requêtes si un signet est créé). Le curseur est composite
   * (`bookmarkedAt` + `messageId`) : deux signets de la même milliseconde ne
   * sont jamais perdus.
   */
  const loadBookmarks = useCallback(async (reset = true): Promise<void> => {
    setBookmarksLoading(true);
    try {
      const last = reset ? null : bookmarksRef.current[bookmarksRef.current.length - 1];
      const page = await api.chat.listBookmarks({
        before: last?.bookmarkedAt ?? undefined,
        beforeId: last?.messageId,
        limit: 50,
      });
      setBookmarks((prev) => {
        const byId = new Map<number, ChatBookmark>();
        const incoming = reset ? page.bookmarks : [...prev, ...page.bookmarks];
        for (const item of incoming) byId.set(item.messageId, item);
        const next = [...byId.values()].sort((a, b) => {
          const byDate = Date.parse(b.bookmarkedAt) - Date.parse(a.bookmarkedAt);
          return byDate !== 0 ? byDate : b.messageId - a.messageId;
        });
        bookmarksRef.current = next;
        return next;
      });
      setBookmarksHasMore(page.hasMore);
      bookmarksLoadedRef.current = true;
      setError(null);
    } catch (err) {
      setError(chatActionError(err, 'Chargement des signets impossible'));
    } finally {
      setBookmarksLoading(false);
    }
  }, []);

  /**
   * Toggle d'un signet. L'état bascule immédiatement sur TOUTES les copies du
   * message (liste, racine de fil, réponses) et sur le panneau ; un échec
   * restaure le snapshot exact. Aucun événement SSE n'est émis : le signet est
   * personnel, les autres membres n'ont rien à recharger.
   */
  const toggleBookmark = useCallback(
    async (messageId: number): Promise<boolean | null> => {
      const message =
        messagesRef.current.find((entry) => entry.id === messageId) ??
        (threadRootRef.current?.id === messageId ? threadRootRef.current : null) ??
        threadRepliesRef.current.find((entry) => entry.id === messageId) ??
        null;
      const snapshot = bookmarksRef.current;
      const existingBookmark = snapshot.find((item) => item.messageId === messageId) ?? null;
      // Le panneau peut retirer un signet d'un AUTRE canal, dont le message
      // n'est pas chargé : la présence dans la liste suffit pour un retrait.
      if (!message && !existingBookmark) return null;

      const wasBookmarked = message ? message.bookmarked === true : true;
      const nextBookmarked = !wasBookmarked;
      const channel =
        message !== null
          ? channelsRef.current.find((entry) => entry.id === message.channelId) ?? null
          : null;

      const applyFlag = (flag: boolean) => {
        const update = (entry: ChatMessage) =>
          entry.id === messageId ? applyBookmarkFlag(entry, flag) : entry;
        setMessages((prev) => prev.map(update));
        setThreadRoot((prev) => (prev ? update(prev) : prev));
        setThreadReplies((prev) => prev.map(update));
        setBookmarks((prev) => {
          const next = flag
            ? message && channel
              ? [
                  bookmarkItemFromMessage(message, channel, selfUserId),
                  ...prev.filter((item) => item.messageId !== messageId),
                ]
              : prev
            : prev.filter((item) => item.messageId !== messageId);
          bookmarksRef.current = next;
          return next;
        });
      };

      applyFlag(nextBookmarked);

      try {
        const res = await api.chat.toggleBookmark(messageId);
        if (res.bookmarked !== nextBookmarked) {
          applyFlag(res.bookmarked);
        }
        // Le serveur est l'autorité pour `bookmarkedAt` et le nom du canal :
        // un rechargement silencieux remplace l'entrée optimiste si le panneau
        // a déjà été ouvert. Sinon, la prochaine ouverture chargera la vérité.
        if (bookmarksLoadedRef.current) void loadBookmarks(true);
        setError(null);
        return res.bookmarked;
      } catch (err) {
        // Rollback : le drapeau du message ET le panneau reviennent à l'état
        // d'avant. `applyBookmarkFlag` ne touche pas au corps ni aux réactions.
        applyFlag(wasBookmarked);
        setBookmarks(snapshot);
        bookmarksRef.current = snapshot;
        setError(chatActionError(err, 'Mise à jour du signet impossible'));
        return null;
      }
    },
    [loadBookmarks, selfUserId],
  );

  /**
   * Charge les épingles d'un canal. Une réponse tardive d'un ancien canal ne
   * peut pas écraser le bandeau courant (`pinsRequestRef` + vérification de
   * `activeChannelRef`).
   */
  const loadPins = useCallback(async (channelId?: number): Promise<void> => {
    const target = channelId ?? activeChannelRef.current;
    if (!target) {
      setPins([]);
      pinsRef.current = [];
      setPinsLoading(false);
      return;
    }
    const requestId = ++pinsRequestRef.current;
    setPinsLoading(true);
    try {
      const res = await api.chat.pins(target);
      if (requestId !== pinsRequestRef.current || activeChannelRef.current !== target) return;
      setPins(res.pins);
      pinsRef.current = res.pins;
      setError(null);
    } catch (err) {
      if (requestId === pinsRequestRef.current) {
        setError(chatActionError(err, 'Chargement des messages épinglés impossible'));
      }
    } finally {
      if (requestId === pinsRequestRef.current) setPinsLoading(false);
    }
  }, []);

  /**
   * Épingle/désépingle une racine du canal actif. Optimiste, puis rechargement
   * autoritatif (le serveur peut refuser le 51e pin ou un canal archivé) ;
   * un échec restaure la liste d'avant le clic.
   */
  const toggleMessagePin = useCallback(
    async (messageId: number): Promise<boolean | null> => {
      const channelId = activeChannelRef.current;
      if (!channelId) return null;
      const message = messagesRef.current.find((entry) => entry.id === messageId);
      if (!message || message.parentMessageId !== null) return null;

      const snapshot = pinsRef.current;
      const wasPinned = snapshot.some((pin) => pin.messageId === messageId);
      const nextPinned = !wasPinned;

      if (nextPinned) {
        const optimistic: ChatPin = {
          messageId,
          channelId,
          pinnedAt: new Date().toISOString(),
          pinnedBy: selfUserId,
          pinnedByName: null,
          authorId: message.authorId,
          authorName: message.authorName,
          body: message.body,
          createdAt: message.createdAt,
          editedAt: message.editedAt,
          parentMessageId: null,
        };
        const next = [optimistic, ...snapshot.filter((pin) => pin.messageId !== messageId)];
        setPins(next);
        pinsRef.current = next;
      } else {
        const next = snapshot.filter((pin) => pin.messageId !== messageId);
        setPins(next);
        pinsRef.current = next;
      }

      try {
        const res = nextPinned
          ? await api.chat.pin(channelId, messageId)
          : await api.chat.unpin(channelId, messageId);
        if (activeChannelRef.current === channelId) {
          await loadPins(channelId);
        }
        setError(null);
        return res.pinned;
      } catch (err) {
        setPins(snapshot);
        pinsRef.current = snapshot;
        setError(chatActionError(err, 'Épinglage impossible'));
        return null;
      }
    },
    [loadPins, selfUserId],
  );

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
      // SEULEMENT après un chargement réussi : un 403/404 ne doit pas écrire
      // de curseur. Le serveur recalcule `MAX(reply.id)` au moment de l'appel.
      void markThreadRead(rootId);
    } catch (err) {
      if (threadRequestRef.current !== requestId) return;
      setThreadRoot(null);
      setThreadReplies([]);
      setError(chatActionError(err, 'Chargement du fil impossible'));
    } finally {
      if (threadRequestRef.current === requestId) setThreadLoading(false);
    }
  }, [markThreadRead]);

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
        window.dispatchEvent(
          new CustomEvent('onboarding:event', { detail: { key: 'chat-message-sent' } }),
        );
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

  // Épingles : état propre au canal. On repart d'un tableau vide avant le
  // chargement pour ne jamais afficher le bandeau du canal précédent.
  useEffect(() => {
    pinsRequestRef.current += 1;
    setPins([]);
    pinsRef.current = [];
    setPinsLoading(false);
    if (activeChannelId) void loadPins(activeChannelId);
  }, [activeChannelId, loadPins]);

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
    // `chat.channel.pin` : une épingle partagée a changé. Le payload ne porte
    // que des identifiants ; le bandeau recharge la liste autoritative.
    const pinEvents = fresh.filter((event) => event.kind === 'chat.channel.pin');
    if (
      newMessageEvents.length === 0 &&
      lifecycleEvents.length === 0 &&
      reactionEvents.length === 0 &&
      channelUpdatedEvents.length === 0 &&
      pinEvents.length === 0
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

    // Une épingle modifiée ne crée ni message ni non-lu : on recharge
    // uniquement le bandeau, puis on s'arrête si c'était le seul changement.
    const activePinChanged = pinEvents.some(
      (event) => Number(event.payload?.channelId) === activeChannelId,
    );
    if (activePinChanged) void loadPins(activeChannelId);
    if (newMessageEvents.length === 0 && lifecycleEvents.length === 0 && reactionEvents.length === 0) {
      return;
    }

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
  }, [events, ready, activeChannelId, loadChannels, loadTail, loadThreadTail, loadPins]);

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
   * Transfère le texte d'un message (Lot 4c). Le serveur crée une copie par
   * canal cible dans une transaction ; on recharge ensuite les canaux (badges
   * et aperçus) et la queue du canal actif si une copie y est apparue. Le
   * rafraîchissement est best-effort : un transfert réussi ne doit jamais
   * devenir une erreur parce qu'un rechargement a échoué (SSE + polling
   * rattraperont). L'échec métier est mappé par `chatForwardErrorMessage`
   * dans la modale ; la bannière reçoit le même code via `chatActionError`.
   */
  const forwardMessage = useCallback(
    async (messageId: number, channelIds: number[]): Promise<ChatMessage[]> => {
      try {
        const result = await api.chat.forwardMessage(messageId, channelIds);
        const copies = result.messages ?? [];
        try {
          await loadChannels(true);
          const active = activeChannelRef.current;
          if (active && copies.some((copy) => copy.channelId === active)) {
            await loadTail(active);
          }
        } catch {
          /* rechargement best-effort : SSE ou polling suivant */
        }
        setError(null);
        return copies;
      } catch (err) {
        setError(chatActionError(err, 'Transfert impossible'));
        throw err;
      }
    },
    [loadChannels, loadTail],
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
    if (activeChannelId) {
      await loadTail(activeChannelId);
      await loadPins(activeChannelId);
    }
    const root = threadRootRef.current;
    if (root) await loadThreadTail(root.id);
  }, [activeChannelId, loadChannels, loadPins, loadTail, loadThreadTail]);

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
        // Le serveur purge les curseurs de fil du canal : les badges locaux
        // repartent de zéro, cohérents avec le prochain chargement.
        setMessages((prev) =>
          prev.map((message) => (message.threadUnread > 0 ? { ...message, threadUnread: 0 } : message)),
        );
        setThreadRoot((prev) => (prev ? { ...prev, threadUnread: 0 } : prev));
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
      // Lire le canal efface aussi les badges de fil côté serveur : on aligne
      // immédiatement la liste et le panneau sur ce contrat.
      setMessages((prev) =>
        prev.map((message) => (message.threadUnread > 0 ? { ...message, threadUnread: 0 } : message)),
      );
      setThreadRoot((prev) => (prev ? { ...prev, threadUnread: 0 } : prev));
      setError(null);
      window.dispatchEvent(new CustomEvent(CHAT_UNREAD_EVENT));
    } catch (err) {
      setError(chatActionError(err, 'Marquage lu impossible'));
    }
  }, []);

  /**
   * Accusés d'un message du canal actif. Les erreurs sont silencieuses : un
   * libellé « Lu » manquant ne doit jamais transformer un fil lisible en écran
   * d'erreur, et un 429 ne doit pas être entretenu par des re-tentatives.
   */
  const loadReceipts = useCallback(async (messageId: number): Promise<ChatMessageReceipts | null> => {
    const channelId = activeChannelRef.current;
    if (!channelId || api.isRateLimited()) return null;
    try {
      const receipt = await api.chat.receipts(channelId, messageId);
      if (activeChannelRef.current !== channelId || receipt.channelId !== channelId) {
        return receipt;
      }
      setReceipts((prev) => {
        const next = { ...prev, [messageId]: receipt };
        receiptsRef.current = next;
        return next;
      });
      return receipt;
    } catch {
      return null;
    }
  }, []);

  /**
   * Throttle de frappe (leading edge) : le PREMIER changement part tout de
   * suite, les suivants dans la même fenêtre de 2,5 s sont ignorés. Le serveur
   * n'est jamais appelé pour un simple accusé de lecture ou une frappe déjà
   * expirée. Aucun `error` n'est renseigné : la présence est non critique.
   */
  const sendTyping = useCallback(async (parentMessageId?: number | null): Promise<void> => {
    const channelId = activeChannelRef.current;
    if (!channelId || api.isRateLimited()) return;
    const parent =
      typeof parentMessageId === 'number' && parentMessageId > 0 ? parentMessageId : null;
    const key = `${channelId}:${parent ?? 'root'}`;
    const now = Date.now();
    const previous = typingThrottleRef.current;
    if (previous.key === key && now - previous.at < TYPING_THROTTLE_MS) return;
    typingThrottleRef.current = { key, at: now };
    try {
      await api.chat.sendTyping(channelId, parent);
    } catch {
      /* signal éphémère : un échec ne bloque jamais la saisie */
    }
  }, []);

  /**
   * Flux éphémère : frappe et lecture.
   *
   * On ne traite QUE les nouveaux objets (WeakSet) : la liste est bornée à 50
   * côté `useLiveEvents`, donc une progression par index perdrait des signaux
   * quand elle sature. Aucun de ces événements ne déclenche `markRead` — la
   * frappe et l'accusé d'un pair ne sont pas une lecture locale.
   */
  useEffect(() => {
    const fresh = ephemeral.filter((event) => !ephemeralSeenRef.current.has(event));
    if (fresh.length === 0) return;
    for (const event of fresh) ephemeralSeenRef.current.add(event);

    setTypingUsers((prev) => {
      let next: Record<number, ChatTypingUser> | null = null;
      for (const event of fresh) {
        if (event.kind !== 'chat.typing') continue;
        const payload = event.payload ?? {};
        const channelId = Number(payload.channelId);
        const userId = Number(payload.userId ?? event.actorUserId);
        if (!Number.isInteger(channelId) || channelId <= 0) continue;
        if (!Number.isInteger(userId) || userId <= 0) continue;
        if (selfUserId !== null && userId === selfUserId) continue;
        const threadRootId = normalizeThreadRootId(payload.threadRootId);
        if (threadRootId === undefined) continue;
        const parsedAt = Date.parse(String(payload.at ?? event.createdAt));
        const at = Number.isFinite(parsedAt) ? parsedAt : Date.now();
        const rawName = typeof payload.name === 'string' ? payload.name.trim() : '';
        next = next ?? { ...prev };
        next[userId] = {
          userId,
          name: rawName.slice(0, 80) || 'Quelqu’un',
          channelId,
          threadRootId,
          at,
        };
      }
      return next ?? prev;
    });

    const readEvents = fresh.filter((event) => event.kind === 'chat.read');
    if (readEvents.length === 0) return;

    // Direct : le curseur du pair suffit à basculer « Lu » sans requête.
    setReceipts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const event of readEvents) {
        const payload = event.payload ?? {};
        const channelId = Number(payload.channelId);
        const userId = Number(payload.userId ?? event.actorUserId);
        const lastReadAt = typeof payload.lastReadAt === 'string' ? payload.lastReadAt : event.createdAt;
        if (!Number.isInteger(channelId) || (selfUserId !== null && userId === selfUserId)) continue;
        for (const [key, receipt] of Object.entries(next)) {
          if (receipt.channelId !== channelId) continue;
          if (receipt.mode !== 'direct' || receipt.peer.userId !== userId) continue;
          next[Number(key)] = {
            ...receipt,
            peer: {
              ...receipt.peer,
              lastReadAt,
              hasRead: Date.parse(lastReadAt) >= Date.parse(receipt.lastMessageAt),
            },
          };
          changed = true;
        }
      }
      if (changed) receiptsRef.current = next;
      return changed ? next : prev;
    });

    // Groupe : le serveur ne donne pas la liste des lecteurs (confidentialité),
    // donc seul un refetch de l'agrégat peut incrémenter `readCount` sans
    // double comptage si le même pair relit deux fois.
    const activeId = activeChannelRef.current;
    if (activeId === null) return;
    const activeRead = readEvents.some(
      (event) => Number(event.payload?.channelId) === activeId,
    );
    if (!activeRead) return;
    const groupMessageIds = [
      ...new Set(
        Object.values(receiptsRef.current)
          .filter((receipt) => receipt.channelId === activeId && receipt.mode === 'group')
          .map((receipt) => receipt.messageId),
      ),
    ];
    for (const messageId of groupMessageIds) {
      void loadReceipts(messageId);
    }
  }, [ephemeral, loadReceipts, selfUserId]);

  const channelTypingUsers = useMemo(
    () =>
      Object.values(typingUsers)
        .filter(
          (entry) =>
            entry.channelId === activeChannelId &&
            entry.threadRootId === null &&
            (selfUserId === null || entry.userId !== selfUserId),
        )
        .sort((a, b) => a.at - b.at),
    [typingUsers, activeChannelId, selfUserId],
  );

  const activeThreadId = threadRoot?.id ?? null;
  const threadTypingUsers = useMemo(
    () =>
      Object.values(typingUsers)
        .filter(
          (entry) =>
            activeThreadId !== null &&
            entry.channelId === activeChannelId &&
            entry.threadRootId === activeThreadId &&
            (selfUserId === null || entry.userId !== selfUserId),
        )
        .sort((a, b) => a.at - b.at),
    [typingUsers, activeChannelId, activeThreadId, selfUserId],
  );

  const channelTypingLabel = useMemo(
    () => typingLabel(channelTypingUsers.map((entry) => entry.name)),
    [channelTypingUsers],
  );
  const threadTypingText = useMemo(
    () => typingLabel(threadTypingUsers.map((entry) => entry.name)),
    [threadTypingUsers],
  );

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
    forwardMessage,
    uploadAttachment,
    threadRoot,
    threadReplies,
    threadHasMore,
    threadLoading,
    threadLoadingOlder,
    threadSending,
    openThread,
    markThreadRead,
    closeThread,
    loadOlderReplies,
    sendReply,
    toggleReaction,
    bookmarks,
    bookmarksHasMore,
    bookmarksLoading,
    loadBookmarks,
    toggleBookmark,
    pins,
    pinsLoading,
    loadPins,
    toggleMessagePin,
    loadOlder,
    refresh,
    clearError: () => setError(null),
    setChannelPrefs,
    leaveChannel,
    cancelLeaveRequest,
    markChannelUnread,
    markChannelRead,
    typingUsers: channelTypingUsers,
    threadTypingUsers,
    typingLabel: channelTypingLabel,
    threadTypingLabel: threadTypingText,
    sendTyping,
    receipts,
    loadReceipts,
  };
}
