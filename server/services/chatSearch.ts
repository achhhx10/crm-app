import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { chatChannels, chatMessages, users } from '../db/schema.js';
import {
  ChatError,
  getChannelForUser,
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
  /** Restreint à un canal accessible ; validé par `getChannelForUser`. */
  channelId?: number;
  /** Restreint à un auteur (id utilisateur positif). */
  authorId?: number;
  /** Borne basse INCLUSE, au format `YYYY-MM-DD` (date serveur). */
  from?: string;
  /** Borne haute INCLUSE, au format `YYYY-MM-DD` (jour entier). */
  to?: string;
}

const CHAT_SEARCH_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Valide une date `YYYY-MM-DD` réelle (pas seulement 4-2-2 chiffres) :
 * `2026-02-30` doit être refusée avant d'atteindre `::date` en SQL.
 */
export function isValidChatSearchDate(value: unknown): value is string {
  if (typeof value !== 'string' || !CHAT_SEARCH_DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function normalizePositiveId(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ChatError(400, 'invalid_query', `${label} invalide`);
  }
  return parsed;
}

function normalizeDate(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (!isValidChatSearchDate(value)) {
    throw new ChatError(400, 'invalid_query', `${label} doit être au format AAAA-MM-JJ`);
  }
  return value;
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

  // Filtres avancés : typage et dates revalidés ici, même si la route le fait
  // déjà — le service reste la dernière barrière avant le SQL.
  const channelFilter = normalizePositiveId(options.channelId, 'Identifiant de canal');
  const authorFilter = normalizePositiveId(options.authorId, 'Identifiant d’auteur');
  const from = normalizeDate(options.from, 'La date de début');
  const to = normalizeDate(options.to, 'La date de fin');
  if (from && to && from > to) {
    throw new ChatError(
      400,
      'invalid_date_range',
      'La date de début doit précéder ou égaler la date de fin',
    );
  }

  // Un canal explicitement filtré doit d'abord être accessible. `listChannels`
  // reste néanmoins la seule autorité : on ne retire jamais un id de la liste
  // filtrée, on intersecte.
  if (channelFilter !== undefined) {
    await getChannelForUser(user, channelFilter);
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
  if (channelFilter !== undefined) {
    conditions.push(eq(chatMessages.channelId, channelFilter));
  }
  if (authorFilter !== undefined) {
    conditions.push(eq(chatMessages.authorId, authorFilter));
  }
  // Dates calculées par PostgreSQL : `to` est INCLUSIF via le jour suivant.
  // Aucune conversion JS ne peut décaler le fuseau du serveur.
  if (from) {
    conditions.push(sql`${chatMessages.createdAt} >= ${from}::date`);
  }
  if (to) {
    conditions.push(sql`${chatMessages.createdAt} < (${to}::date + INTERVAL '1 day')`);
  }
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
