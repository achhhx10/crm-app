import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { chatMessages, chatReads, users } from '../db/schema.js';
import { emitEphemeral } from '../utils/events.js';
import {
  ChatError,
  assertReplyParent,
  channelMembers,
  getChannelForUser,
  type ChatActor,
} from './chat.js';

/**
 * CHAT INTERNE (Lot 3) — présence éphémère : frappe et accusés de lecture.
 *
 * Ces deux contrats sont VOLONTAIREMENT séparés du service `chat.ts` :
 *   - ils ne lisent/écrivent aucun message (à l'exception du curseur de
 *     lecture, déjà géré par `markChannelRead`) ;
 *   - ils ne diffusent RIEN via `activity_events` : `emitEphemeral` reste en
 *     mémoire, sans id, sans rejeu et sans persistance ;
 *   - la liste de visibilité est calculée à partir des MEMBRES RÉELS du canal
 *     (`channelMembers`), jamais élargie par un bypass admin. Un admin hors
 *     d'un direct ne reçoit donc ni le nom de l'acteur ni son état de frappe.
 *
 * Aucun payload ne transporte le corps d'un message : la frappe n'est qu'un
 * signal de courte durée, pas un brouillon partagé.
 */

/** Signal de frappe : `threadRootId` vaut null pour le composeur du canal. */
export interface ChatTypingSignal {
  channelId: number;
  userId: number;
  name: string;
  threadRootId: number | null;
  at: string;
}

/** Curseur d'un pair dans un direct — jamais la liste complète des membres. */
export interface ChatDirectPeerReceipt {
  userId: number;
  lastReadAt: string | null;
  hasRead: boolean;
}

export interface ChatDirectReceipts {
  mode: 'direct';
  channelId: number;
  messageId: number;
  /** Horodatage du message : permet au client de recalculer `hasRead` sur SSE. */
  lastMessageAt: string;
  peer: ChatDirectPeerReceipt;
}

/**
 * Agrégat d'un canal de groupe.
 *
 * `lastMessageId` / `lastMessageAt` décrivent LE message interrogé (le dernier
 * message de l'appelant au moment du chargement) : le client peut ainsi vérifier
 * que l'agrégat qu'il affiche correspond toujours à la bulle concernée.
 * `lastReadAt` est le curseur le PLUS RÉCENT parmi les autres membres, jamais
 * une collection de curseurs : un canal de 200 personnes ne fuit pas la
 * présence individuelle de chacun.
 */
export interface ChatGroupReceipts {
  mode: 'group';
  channelId: number;
  messageId: number;
  readCount: number;
  totalMembers: number;
  lastMessageId: number;
  lastMessageAt: string;
  lastReadAt: string | null;
}

export type ChatMessageReceipts = ChatDirectReceipts | ChatGroupReceipts;

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function timeOf(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

/**
 * Diffuse un signal de frappe aux autres membres du canal.
 *
 * Ordre des contrôles (identique à l'envoi d'un message) :
 *   1. accès au canal (404/403) ;
 *   2. archivage (409) : un canal gelé ne produit plus de présence ;
 *   3. parent de fil valide (racine du même canal, non supprimée) ;
 *   4. membres réels, puis émission éphémère.
 *
 * Le payload ne contient NI corps NI brouillon : uniquement l'identité minimale
 * nécessaire au libellé (« Alice écrit… ») et le contexte du fil.
 */
export async function signalTyping(
  user: ChatActor,
  channelId: number,
  parentMessageId: number | null = null,
): Promise<void> {
  const channel = await getChannelForUser(user, channelId);
  if (channel.isArchived) {
    throw new ChatError(
      409,
      'channel_archived',
      'Ce canal est archivé : l’indicateur de frappe est désactivé',
    );
  }

  const threadRootId = parentMessageId ?? null;
  if (threadRootId !== null) {
    // Réutilise la règle du fil : une réponse ne peut viser qu'une RACINE du
    // même canal, active. Un id d'un autre canal reste un 400 stable.
    await assertReplyParent(channelId, threadRootId);
  }

  const [author] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, user.userId))
    .limit(1);

  const members = await channelMembers(channel);
  // Pour un direct, `channelMembers` ne renvoie QUE les deux participants :
  // aucun admin observateur n'est ajouté ici. Pour un canal général, l'ensemble
  // est borné par `channelMembers` (comptes actifs) et le quota de la route
  // (240 signaux / 15 min / IP + utilisateur) évite une rafale de scripts.
  const visibleUserIds = members
    .map((member) => member.id)
    .filter((memberId) => memberId !== user.userId);

  const payload: ChatTypingSignal = {
    channelId,
    userId: user.userId,
    name: author?.name?.trim() || 'Un collègue',
    threadRootId,
    at: new Date().toISOString(),
  };

  emitEphemeral({
    kind: 'chat.typing',
    actorUserId: user.userId,
    payload: { ...payload },
    visibleUserIds,
  });
}

/**
 * Accusés de lecture d'un message.
 *
 * Une SEULE requête `chat_reads` pour tous les membres autres que l'appelant :
 * pas de N+1, pas de curseur exposé individuellement dans un groupe. Le direct
 * fait exception par nature : il n'y a qu'un pair, et son curseur est la
 * réponse attendue par l'interface (« Lu »).
 *
 * Un message supprimé (tombstone) ou appartenant à un autre canal répond 404
 * `message_not_found` : on ne confirme jamais l'existence d'une ligne d'un
 * autre canal, même quand l'appelant y a accès.
 */
export async function getChannelReceipts(
  user: ChatActor,
  channelId: number,
  messageId: number,
): Promise<ChatMessageReceipts> {
  const channel = await getChannelForUser(user, channelId);

  const [message] = await db
    .select({
      id: chatMessages.id,
      channelId: chatMessages.channelId,
      createdAt: chatMessages.createdAt,
      deletedAt: chatMessages.deletedAt,
    })
    .from(chatMessages)
    .where(and(eq(chatMessages.id, messageId), eq(chatMessages.channelId, channelId)))
    .limit(1);

  if (!message || message.deletedAt) {
    throw new ChatError(404, 'message_not_found', 'Message introuvable');
  }

  const members = await channelMembers(channel);
  const others = members.filter((member) => member.id !== user.userId);

  const rows = others.length
    ? await db
        .select({ userId: chatReads.userId, lastReadAt: chatReads.lastReadAt })
        .from(chatReads)
        .where(
          and(
            eq(chatReads.channelId, channelId),
            inArray(
              chatReads.userId,
              others.map((member) => member.id),
            ),
          ),
        )
    : [];

  const messageAt = timeOf(message.createdAt);
  const byUser = new Map(rows.map((row) => [row.userId, row]));

  if (channel.kind === 'direct') {
    // Un direct sain porte exactement deux membres. On ne prend que l'autre ;
    // les données anciennes ou incomplètes ne doivent pas inventer un pair.
    const peer = others[0] ?? null;
    const row = peer ? byUser.get(peer.id) : undefined;
    const lastReadAt = iso(row?.lastReadAt ?? null);
    const hasRead = lastReadAt !== null && timeOf(lastReadAt) >= messageAt;
    return {
      mode: 'direct',
      channelId,
      messageId,
      lastMessageAt: iso(message.createdAt) ?? new Date(messageAt).toISOString(),
      peer: {
        userId: peer?.id ?? 0,
        lastReadAt,
        hasRead,
      },
    };
  }

  let readCount = 0;
  let latestReadAt: string | null = null;
  for (const row of rows) {
    const readAt = iso(row.lastReadAt);
    if (readAt === null) continue;
    if (timeOf(readAt) >= messageAt) readCount += 1;
    if (latestReadAt === null || timeOf(readAt) > timeOf(latestReadAt)) {
      latestReadAt = readAt;
    }
  }

  return {
    mode: 'group',
    channelId,
    messageId,
    readCount,
    // L'appelant est exclu du dénominateur : « Lu par 2/3 » compte les AUTRES
    // membres, pas l'auteur du message.
    totalMembers: others.length,
    lastMessageId: message.id,
    lastMessageAt: iso(message.createdAt) ?? new Date(messageAt).toISOString(),
    lastReadAt: latestReadAt,
  };
}
