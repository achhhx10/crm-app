import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  chatChannels,
  chatMessageBookmarks,
  chatMessages,
  users,
  type ChatChannelKind,
} from '../db/schema.js';
import { ChatError, getChannelForUser, listChannels, type ChatActor } from './chat.js';

/**
 * SIGNETS PERSONNELS (Lot 4a, migration 0040) — service.
 *
 * Un signet est une donnée STRICTEMENT personnelle : la clé primaire
 * `(user_id, message_id)` rend le toggle idempotent et aucun compteur public
 * n'est exposé. Aucune notification n'est émise (contrairement aux mentions).
 *
 * La liste est filtrée par le périmètre RÉEL de l'appelant à chaque lecture :
 * on réutilise `listChannels(includeArchived: true)` — la même autorité que le
 * reste du chat — puis on ne garde que les messages des canaux accessibles.
 * Un signet posé sur un canal quitté (custom) ou une conversation directe dont
 * on n'est plus membre disparaît donc de la liste sans qu'aucune ligne ne soit
 * supprimée : si l'accès revient, le signet revient.
 *
 * Les tombstones survivent : le signet n'est jamais effacé par une suppression
 * de message. Le corps n'est en revanche JAMAIS renvoyé (`body: null`) et le
 * drapeau `deleted` permet à l'interface d'afficher « Message supprimé ».
 */

const BOOKMARK_LIMIT_DEFAULT = 50;
const BOOKMARK_LIMIT_MAX = 100;

export interface ChatBookmarkChannel {
  id: number;
  slug: string;
  name: string;
  kind: ChatChannelKind;
  isArchived: boolean;
}

export interface ChatBookmarkItem {
  messageId: number;
  /**
   * Racine à ouvrir pour le contexte : le message lui-même pour une racine,
   * son parent pour une réponse. Le client n'a pas à reconstruire cette règle.
   */
  rootMessageId: number;
  channel: ChatBookmarkChannel;
  authorId: number | null;
  authorName: string | null;
  /** Toujours `null` pour un tombstone : aucun corps ne sort de l'API. */
  body: string | null;
  createdAt: string;
  editedAt: string | null;
  deleted: boolean;
  parentMessageId: number | null;
  bookmarkedAt: string;
}

export interface ChatBookmarkPage {
  bookmarks: ChatBookmarkItem[];
  hasMore: boolean;
  /** Curseur keyset de la dernière ligne (identique à la ligne affichée). */
  nextBefore: string | null;
  nextBeforeId: number | null;
}

export interface ListBookmarksOptions {
  before?: string | Date | null;
  beforeId?: number | null;
  limit?: number | null;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeBefore(value: string | Date | null | undefined): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ChatError(400, 'invalid_before', 'Curseur de signets invalide');
  }
  return date;
}

function normalizeLimit(value: number | null | undefined): number {
  const raw = Number(value);
  if (!Number.isInteger(raw) || raw <= 0) return BOOKMARK_LIMIT_DEFAULT;
  return Math.min(raw, BOOKMARK_LIMIT_MAX);
}

/**
 * Ajoute ou retire le signet de l'appelant.
 *
 * `INSERT ... ON CONFLICT DO NOTHING` porte le toggle : si la ligne existe,
 * l'insertion n'affecte aucune ligne et le même appel la supprime. Aucun
 * doublon n'est possible, même sous double-clic.
 *
 * L'accès au canal est revérifié AVANT l'écriture (`getChannelForUser`). Un
 * canal archivé reste lisible : on peut donc signer un ancien message, geste
 * personnel qui ne crée aucune écriture visible des autres membres.
 */
export async function toggleBookmark(
  user: ChatActor,
  messageId: number,
): Promise<{ messageId: number; bookmarked: boolean }> {
  const [message] = await db
    .select({ channelId: chatMessages.channelId })
    .from(chatMessages)
    .where(eq(chatMessages.id, messageId))
    .limit(1);

  if (!message) {
    throw new ChatError(404, 'message_not_found', 'Message introuvable');
  }
  // 403/404 du canal avant toute écriture : un non-membre n'apprend rien.
  await getChannelForUser(user, message.channelId);

  const inserted = await db
    .insert(chatMessageBookmarks)
    .values({ userId: user.userId, messageId })
    .onConflictDoNothing({
      target: [chatMessageBookmarks.userId, chatMessageBookmarks.messageId],
    })
    .returning({ messageId: chatMessageBookmarks.messageId });

  if (inserted.length > 0) return { messageId, bookmarked: true };

  await db
    .delete(chatMessageBookmarks)
    .where(
      and(
        eq(chatMessageBookmarks.userId, user.userId),
        eq(chatMessageBookmarks.messageId, messageId),
      ),
    );

  return { messageId, bookmarked: false };
}

/**
 * Signets de l'appelant, du plus récent au plus ancien.
 *
 * Pagination keyset : `before` (horodatage ISO du signet) + `beforeId`
 * (message_id) départagent les signets créés dans la même milliseconde, sans
 * OFFSET donc sans doublon ni trou quand une nouvelle ligne arrive.
 *
 * Aucune agrégation admin, aucun email, aucun compteur global : uniquement le
 * contenu autorisé et les métadonnées nécessaires au clic (canal, auteur,
 * racine de fil).
 */
export async function listBookmarks(
  user: ChatActor,
  options: ListBookmarksOptions = {},
): Promise<ChatBookmarkPage> {
  const accessible = await listChannels(user, { includeArchived: true });
  if (accessible.length === 0) {
    return { bookmarks: [], hasMore: false, nextBefore: null, nextBeforeId: null };
  }

  const channelById = new Map(accessible.map((channel) => [channel.id, channel]));
  const before = normalizeBefore(options.before);
  const beforeId =
    typeof options.beforeId === 'number' &&
    Number.isInteger(options.beforeId) &&
    options.beforeId > 0
      ? options.beforeId
      : null;
  const limit = normalizeLimit(options.limit);

  const conditions = [
    eq(chatMessageBookmarks.userId, user.userId),
    inArray(chatMessages.channelId, [...channelById.keys()]),
  ];
  if (before) {
    if (beforeId) {
      // Comparaison composite : (created_at, message_id) < (before, beforeId).
      conditions.push(
        sql`(
          ${chatMessageBookmarks.createdAt} < ${before}
          OR (
            ${chatMessageBookmarks.createdAt} = ${before}
            AND ${chatMessageBookmarks.messageId} < ${beforeId}
          )
        )`,
      );
    } else {
      conditions.push(lt(chatMessageBookmarks.createdAt, before));
    }
  } else if (beforeId) {
    // Curseur d'id seul : accepté pour un premier lot sans horodatage stable.
    conditions.push(lt(chatMessageBookmarks.messageId, beforeId));
  }

  const rows = await db
    .select({
      messageId: chatMessageBookmarks.messageId,
      bookmarkedAt: chatMessageBookmarks.createdAt,
      channelId: chatChannels.id,
      channelSlug: chatChannels.slug,
      channelName: chatChannels.name,
      channelKind: chatChannels.kind,
      channelArchived: chatChannels.isArchived,
      authorId: chatMessages.authorId,
      authorName: users.name,
      body: chatMessages.body,
      messageCreatedAt: chatMessages.createdAt,
      editedAt: chatMessages.editedAt,
      deletedAt: chatMessages.deletedAt,
      parentMessageId: chatMessages.parentMessageId,
    })
    .from(chatMessageBookmarks)
    .innerJoin(chatMessages, eq(chatMessageBookmarks.messageId, chatMessages.id))
    .innerJoin(chatChannels, eq(chatMessages.channelId, chatChannels.id))
    .leftJoin(users, eq(chatMessages.authorId, users.id))
    .where(and(...conditions))
    .orderBy(desc(chatMessageBookmarks.createdAt), desc(chatMessageBookmarks.messageId))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).map((row) => {
    const deleted = row.deletedAt !== null;
    const parentMessageId = row.parentMessageId ?? null;
    return {
      messageId: row.messageId,
      rootMessageId: parentMessageId ?? row.messageId,
      channel: {
        id: row.channelId,
        slug: row.channelSlug,
        name: row.channelName,
        kind: row.channelKind as ChatChannelKind,
        isArchived: row.channelArchived,
      },
      authorId: row.authorId,
      authorName: row.authorName,
      // Tombstone : le corps ne sort JAMAIS, même pour son propre signet.
      body: deleted ? null : row.body,
      createdAt: iso(row.messageCreatedAt) ?? new Date().toISOString(),
      editedAt: iso(row.editedAt),
      deleted,
      parentMessageId,
      bookmarkedAt: iso(row.bookmarkedAt) ?? new Date().toISOString(),
    } satisfies ChatBookmarkItem;
  });

  const last = page[page.length - 1];
  return {
    bookmarks: page,
    hasMore,
    nextBefore: last?.bookmarkedAt ?? null,
    nextBeforeId: last?.messageId ?? null,
  };
}
