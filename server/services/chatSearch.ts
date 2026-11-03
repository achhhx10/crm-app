import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { chatChannels, chatMessages, users } from '../db/schema.js';
import {
  ChatError,
  listChannels,
  type ChatActor,
  type ChatChannelKind,
} from './chat.js';

/**
 * RECHERCHE DANS LE CHAT — lecture transverse, périmètre identique à la liste
 * des canaux.
 *
 * Le filtre d'accès n'est PAS réimplémenté ici : `listChannels` est la seule
 * autorité qui décide quels canaux l'utilisateur peut lire (général, équipe,
 * admin, custom, direct). Une recherche ne peut donc pas élargir le périmètre
 * d'un agent, ni révéler un message direct à un admin non participant.
 *
 * La requête SQL est unique : messages + canaux + auteurs. Les canaux sont
 * restreints par leurs identifiants déjà filtrés ; `deleted_at IS NULL` retire
 * les tombstones ; `ILIKE ... ESCAPE '\'` rend `%`, `_` et `\` littéraux.
 */

export const CHAT_SEARCH_QUERY_MIN = 2;
export const CHAT_SEARCH_QUERY_MAX = 100;
export const CHAT_SEARCH_LIMIT_DEFAULT = 20;
export const CHAT_SEARCH_LIMIT_MAX = 50;

export interface ChatSearchResult {
  id: number;
  channelId: number;
  channelSlug: string;
  channelName: string;
  channelKind: ChatChannelKind;
  authorId: number | null;
  authorName: string | null;
  body: string;
  createdAt: string;
  parentMessageId: number | null;
  /** Une réponse de fil ; `rootMessageId` porte alors la racine. */
  isReply: boolean;
  /** Id de la racine : la réponse elle-même pour un message racine. */
  rootMessageId: number;
}

export interface ChatSearchPage {
  results: ChatSearchResult[];
  hasMore: boolean;
}

export interface ChatSearchOptions {
  q: string;
  before?: number;
  limit?: number;
}

/**
 * Neutralise les jokers LIKE. L'ordre est important : le backslash doit être
 * échappé en premier, sinon `%` deviendrait `\%` puis `\\%` et le motif
 * chercherait un vrai backslash.
 */
export function escapeChatSearchLike(term: string): string {
  return term.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** Motif LIKE littéral, borné par `%` pour une recherche « contient ». */
export function buildChatSearchLike(term: string): string {
  return `%${escapeChatSearchLike(term)}%`;
}

function normalizeLimit(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return CHAT_SEARCH_LIMIT_DEFAULT;
  }
  return Math.min(value, CHAT_SEARCH_LIMIT_MAX);
}

function iso(value: Date | string | null): string {
  if (!value) return new Date(0).toISOString();
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export async function searchChatMessages(
  user: ChatActor,
  options: ChatSearchOptions,
): Promise<ChatSearchPage> {
  const q = String(options.q ?? '').trim();
  if (q.length < CHAT_SEARCH_QUERY_MIN || q.length > CHAT_SEARCH_QUERY_MAX) {
    throw new ChatError(
      400,
      'invalid_query',
      `La recherche doit contenir entre ${CHAT_SEARCH_QUERY_MIN} et ${CHAT_SEARCH_QUERY_MAX} caractères`,
    );
  }

  // Autorité d'accès unique : aucun canal hors de cette liste ne peut être lu.
  // `includeArchived` conserve l'historique relisible des canaux archivés.
  const channels = await listChannels(user, { includeArchived: true });
  if (channels.length === 0) return { results: [], hasMore: false };

  const channelIds = channels.map((channel) => channel.id);
  const limit = normalizeLimit(options.limit);
  const conditions = [
    inArray(chatMessages.channelId, channelIds),
    isNull(chatMessages.deletedAt),
    sql`${chatMessages.body} ILIKE ${buildChatSearchLike(q)} ESCAPE '\\'`,
  ];
  if (
    typeof options.before === 'number' &&
    Number.isInteger(options.before) &&
    options.before > 0
  ) {
    conditions.push(lt(chatMessages.id, options.before));
  }

  const rows = await db
    .select({
      id: chatMessages.id,
      channelId: chatMessages.channelId,
      channelSlug: chatChannels.slug,
      channelName: chatChannels.name,
      channelKind: chatChannels.kind,
      authorId: chatMessages.authorId,
      authorName: users.name,
      body: chatMessages.body,
      createdAt: chatMessages.createdAt,
      parentMessageId: chatMessages.parentMessageId,
    })
    .from(chatMessages)
    .innerJoin(chatChannels, eq(chatMessages.channelId, chatChannels.id))
    .leftJoin(users, eq(chatMessages.authorId, users.id))
    .where(and(...conditions))
    .orderBy(desc(chatMessages.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const results = rows.slice(0, limit).map((row): ChatSearchResult => {
    const parentMessageId = row.parentMessageId ?? null;
    return {
      id: row.id,
      channelId: row.channelId,
      channelSlug: row.channelSlug,
      channelName: row.channelName,
      channelKind: row.channelKind as ChatChannelKind,
      authorId: row.authorId,
      authorName: row.authorName ?? null,
      body: row.body,
      createdAt: iso(row.createdAt),
      parentMessageId,
      isReply: parentMessageId !== null,
      rootMessageId: parentMessageId ?? row.id,
    };
  });

  return { results, hasMore };
}
