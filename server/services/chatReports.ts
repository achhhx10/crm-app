import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  chatAttachments,
  chatChannelPins,
  chatMessageReactions,
  chatMessageReports,
  chatMessages,
  chatChannels,
  users,
} from '../db/schema.js';
import { audit } from '../utils/audit.js';
import { emitEvent } from '../utils/events.js';
import {
  ChatError,
  channelMembers,
  deleteChatAttachmentObjects,
  getChannelForUser,
  type ChatActor,
  type ChatChannelKind,
} from './chat.js';
import type { ChatStorage } from './chatStorage.js';

/**
 * SIGNALEMENTS DE MESSAGES (Lot 4b) — service de modération.
 *
 * Contrat de confidentialité, appliqué AVANT toute lecture de contenu :
 *   - `createReport` ne charge JAMAIS le corps du message ni ses mentions. Il
 *     ne lit que `id`, `channel_id`, `author_id` et `deleted_at` : un
 *     signalement n'a pas besoin de recopier ce qu'il dénonce.
 *   - La file admin ne sélectionne jamais le corps d'un message direct. Les
 *     aperçus sont chargés dans une SECONDE requête, uniquement pour les
 *     messages dont le canal n'est pas `direct`. Un admin non participant ne
 *     peut donc pas lire un DM par la file de signalements.
 *   - Les audits ne contiennent ni note de signalement, ni note de résolution,
 *     ni corps de message : uniquement des identifiants, des statuts et la
 *     provenance de l'action.
 *
 * Les écritures de décision (resolve / dismiss / tombstone) verrouillent la
 * ligne de signalement (`SELECT ... FOR UPDATE`) pour qu'une double décision
 * concurrente ne produise jamais deux audits contradictoires. Sur PGlite (une
 * seule connexion), TOUT appel `db` hors transaction est fait APRÈS le commit :
 * une requête Drizzle depuis l'intérieur d'une transaction se bloquerait.
 */

export const CHAT_REPORT_REASONS = ['spam', 'harassment', 'offensive', 'other'] as const;
export type ChatReportReason = (typeof CHAT_REPORT_REASONS)[number];

export const CHAT_REPORT_STATUSES = ['pending', 'resolved', 'dismissed'] as const;
export type ChatReportStatus = (typeof CHAT_REPORT_STATUSES)[number];

export const CHAT_REPORT_STATUS_FILTERS = ['pending', 'resolved', 'dismissed', 'all'] as const;
export type ChatReportStatusFilter = (typeof CHAT_REPORT_STATUS_FILTERS)[number];

export const CHAT_REPORT_NOTE_MAX = 500;
const REPORT_LIMIT_DEFAULT = 25;
const REPORT_LIMIT_MAX = 100;
/** Note de résolution posée par un tombstone quand l'admin n'en fournit pas. */
export const CHAT_REPORT_TOMBSTONE_NOTE = 'Message supprimé par la modération';

function isReportReason(value: unknown): value is ChatReportReason {
  return typeof value === 'string' && (CHAT_REPORT_REASONS as readonly string[]).includes(value);
}

function isReportStatusFilter(value: unknown): value is ChatReportStatusFilter {
  return (
    typeof value === 'string' &&
    (CHAT_REPORT_STATUS_FILTERS as readonly string[]).includes(value)
  );
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeReason(value: unknown): ChatReportReason {
  if (!isReportReason(value)) {
    throw new ChatError(400, 'invalid_reason', 'Le motif doit valoir spam, harassment, offensive ou other');
  }
  return value;
}

/**
 * Note libre : NULL ou 1..500 caractères. On refuse un type non chaîne plutôt
 * que de le convertir (`String({})` produirait « [object Object] »).
 */
function normalizeNote(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new ChatError(400, 'invalid_note', 'La note doit être une chaîne de caractères');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > CHAT_REPORT_NOTE_MAX) {
    throw new ChatError(400, 'invalid_note', `La note ne peut pas dépasser ${CHAT_REPORT_NOTE_MAX} caractères`);
  }
  return trimmed;
}

function normalizeResolutionNote(value: unknown): string | null {
  return normalizeNote(value);
}

function normalizeLimit(value: unknown): number {
  const raw = Number(value);
  if (!Number.isInteger(raw) || raw <= 0) return REPORT_LIMIT_DEFAULT;
  return Math.min(raw, REPORT_LIMIT_MAX);
}

function encodeCursor(row: { createdAt: Date | string; id: number }): string {
  const createdAt = iso(row.createdAt);
  if (!createdAt) {
    throw new ChatError(500, 'report_cursor_unavailable', 'Horodatage du signalement indisponible');
  }
  return `${createdAt}|${row.id}`;
}

function decodeCursor(value: unknown): { createdAt: Date; id: number } | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') {
    throw new ChatError(400, 'invalid_cursor', 'Curseur de signalements invalide');
  }
  const separator = value.lastIndexOf('|');
  if (separator <= 0) {
    throw new ChatError(400, 'invalid_cursor', 'Curseur de signalements invalide');
  }
  const createdAt = new Date(value.slice(0, separator));
  const id = Number(value.slice(separator + 1));
  if (Number.isNaN(createdAt.getTime()) || !Number.isInteger(id) || id <= 0) {
    throw new ChatError(400, 'invalid_cursor', 'Curseur de signalements invalide');
  }
  return { createdAt, id };
}

function assertAdmin(actor: ChatActor): void {
  if (actor.role !== 'admin') {
    throw new ChatError(403, 'admin_required', 'Réservé aux administrateurs');
  }
}

export interface CreateReportInput {
  reason: unknown;
  note?: unknown;
}

export interface ChatReportCreated {
  id: number;
  messageId: number;
  status: 'pending';
  createdAt: string;
}

/**
 * Crée un signalement PENDING pour le message `messageId`.
 *
 * Ordre des refus :
 *   1. message inconnu -> 404 `message_not_found` ;
 *   2. canal hors périmètre -> 403 `channel_forbidden` (ou 404 canal inconnu) ;
 *   3. propre message -> 400 `cannot_report_own` ;
 *   4. message supprimé -> 409 `message_deleted` ;
 *   5. signalement pending déjà existant -> 409 `already_reported`.
 *
 * L'unicité est garantie par l'index partiel `(reporter_id, message_id) WHERE
 * status = 'pending'`. Le prédicat `where` de `onConflictDoNothing` doit
 * correspondre EXACTEMENT à l'index, sinon PostgreSQL ne peut pas l'inférer.
 * Après résolution ou rejet, la même personne peut signaler de nouveau.
 */
export async function createReport(
  actor: ChatActor,
  messageId: number,
  input: CreateReportInput,
): Promise<ChatReportCreated> {
  const reason = normalizeReason(input.reason);
  const note = normalizeNote(input.note);

  // Projection minimale : le corps et les mentions ne sont JAMAIS chargés.
  const [message] = await db
    .select({
      id: chatMessages.id,
      channelId: chatMessages.channelId,
      authorId: chatMessages.authorId,
      deletedAt: chatMessages.deletedAt,
    })
    .from(chatMessages)
    .where(eq(chatMessages.id, messageId))
    .limit(1);

  if (!message) {
    throw new ChatError(404, 'message_not_found', 'Message introuvable');
  }

  // 403/404 du canal AVANT d'exposer l'auteur ou l'état de suppression.
  await getChannelForUser(actor, message.channelId);

  if (message.authorId !== null && message.authorId === actor.userId) {
    throw new ChatError(400, 'cannot_report_own', 'Vous ne pouvez pas signaler votre propre message');
  }
  if (message.deletedAt) {
    throw new ChatError(409, 'message_deleted', 'Ce message a été supprimé');
  }

  const [inserted] = await db
    .insert(chatMessageReports)
    .values({
      messageId,
      reporterId: actor.userId,
      reason,
      note,
      status: 'pending',
    })
    .onConflictDoNothing({
      target: [chatMessageReports.reporterId, chatMessageReports.messageId],
      where: sql`${chatMessageReports.status} = 'pending'`,
    })
    .returning();

  if (!inserted) {
    throw new ChatError(409, 'already_reported', 'Vous avez déjà signalé ce message');
  }

  // Audit sans note ni corps : la preuve reste utile sans recopier le contenu.
  await audit({
    entity: 'chat_message_report',
    entityId: inserted.id,
    action: 'create',
    actorUserId: actor.userId,
    after: {
      reportId: inserted.id,
      messageId,
      channelId: message.channelId,
      reason,
      status: 'pending',
    },
  });

  return {
    id: inserted.id,
    messageId,
    status: 'pending',
    createdAt: iso(inserted.createdAt) ?? new Date().toISOString(),
  };
}

export interface ChatReportReporter {
  id: number;
  name: string;
}

export interface ChatReportChannel {
  id: number;
  slug: string;
  name: string;
  kind: ChatChannelKind;
  isArchived: boolean;
}

export interface ChatReportItem {
  id: number;
  messageId: number;
  channel: ChatReportChannel;
  reporter: ChatReportReporter | null;
  reason: ChatReportReason;
  note: string | null;
  status: ChatReportStatus;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: number | null;
  resolutionNote: string | null;
  messageDeleted: boolean;
  messageAuthorName: string | null;
  /**
   * Aperçu du corps, UNIQUEMENT pour les canaux non directs et les messages
   * actifs. Toujours `null` pour un DM : aucun corps ne sort de l'API.
   */
  messagePreview: string | null;
}

export interface ChatReportCounts {
  pending: number;
  resolved: number;
  dismissed: number;
}

export interface ChatReportsPage {
  reports: ChatReportItem[];
  counts: ChatReportCounts;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface ListReportsOptions {
  status?: unknown;
  cursor?: unknown;
  limit?: unknown;
}

/**
 * File de modération paginée (keyset `created_at DESC, id DESC`).
 *
 * `counts` porte toujours les trois statuts, indépendamment du filtre courant :
 * les onglets de la console admin ne doivent pas danser quand on change
 * d'onglet. Aucun corps direct n'est sélectionné (voir `loadPreviews`).
 */
export async function listReports(
  actor: ChatActor,
  options: ListReportsOptions = {},
): Promise<ChatReportsPage> {
  assertAdmin(actor);

  const status = isReportStatusFilter(options.status) ? options.status : 'pending';
  if (options.status !== undefined && !isReportStatusFilter(options.status)) {
    throw new ChatError(400, 'invalid_status', 'Le statut doit valoir pending, resolved, dismissed ou all');
  }
  const cursor = decodeCursor(options.cursor);
  const limit = normalizeLimit(options.limit);

  const conditions = [];
  if (status !== 'all') {
    conditions.push(eq(chatMessageReports.status, status));
  }
  if (cursor) {
    // Comparaison composite : (created_at, id) < (curseur, id).
    conditions.push(
      sql`(
        ${chatMessageReports.createdAt} < ${cursor.createdAt}
        OR (
          ${chatMessageReports.createdAt} = ${cursor.createdAt}
          AND ${chatMessageReports.id} < ${cursor.id}
        )
      )`,
    );
  }

  const rows = await db
    .select({
      id: chatMessageReports.id,
      messageId: chatMessageReports.messageId,
      reporterId: chatMessageReports.reporterId,
      reason: chatMessageReports.reason,
      note: chatMessageReports.note,
      status: chatMessageReports.status,
      resolvedBy: chatMessageReports.resolvedBy,
      resolvedAt: chatMessageReports.resolvedAt,
      resolutionNote: chatMessageReports.resolutionNote,
      createdAt: chatMessageReports.createdAt,
      channelId: chatChannels.id,
      channelSlug: chatChannels.slug,
      channelName: chatChannels.name,
      channelKind: chatChannels.kind,
      channelArchived: chatChannels.isArchived,
      messageAuthorId: chatMessages.authorId,
      messageDeletedAt: chatMessages.deletedAt,
      // Sous-requêtes de noms : évite deux alias de `users` dans la même
      // requête et ne charge que le nom, jamais le contenu du message.
      reporterName: sql<string | null>`(
        SELECT reporter.name FROM users reporter
         WHERE reporter.id = ${chatMessageReports.reporterId}
      )`,
      messageAuthorName: sql<string | null>`(
        SELECT message_author.name FROM users message_author
         WHERE message_author.id = ${chatMessages.authorId}
      )`,
    })
    .from(chatMessageReports)
    .innerJoin(chatMessages, eq(chatMessages.id, chatMessageReports.messageId))
    .innerJoin(chatChannels, eq(chatChannels.id, chatMessages.channelId))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(chatMessageReports.createdAt), desc(chatMessageReports.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);

  // Compteurs par statut : requête séparée, jamais filtrée par l'onglet.
  const countRows = await db
    .select({
      status: chatMessageReports.status,
      count: sql<number>`COUNT(*)::int`,
    })
    .from(chatMessageReports)
    .groupBy(chatMessageReports.status);
  const counts: ChatReportCounts = { pending: 0, resolved: 0, dismissed: 0 };
  for (const row of countRows) {
    if (row.status === 'pending' || row.status === 'resolved' || row.status === 'dismissed') {
      counts[row.status] = Number(row.count) || 0;
    }
  }

  // SECONDE requête, uniquement sur les messages non directs et actifs :
  // aucun corps de DM n'est jamais sélectionné.
  const previewableIds = [
    ...new Set(
      page
        .filter((row) => row.channelKind !== 'direct' && row.messageDeletedAt === null)
        .map((row) => row.messageId),
    ),
  ];
  const previewById = new Map<number, string | null>();
  if (previewableIds.length > 0) {
    const previewRows = await db
      .select({
        id: chatMessages.id,
        preview: sql<string | null>`left(replace(${chatMessages.body}, E'\n', ' '), 140)`,
      })
      .from(chatMessages)
      .where(inArray(chatMessages.id, previewableIds));
    for (const row of previewRows) previewById.set(row.id, row.preview ?? null);
  }

  const reports = page.map((row): ChatReportItem => {
    const messageDeleted = row.messageDeletedAt !== null;
    return {
      id: row.id,
      messageId: row.messageId,
      channel: {
        id: row.channelId,
        slug: row.channelSlug,
        name: row.channelName,
        kind: row.channelKind as ChatChannelKind,
        isArchived: row.channelArchived,
      },
      reporter:
        row.reporterId === null
          ? null
          : { id: row.reporterId, name: row.reporterName ?? 'Compte supprimé' },
      reason: row.reason as ChatReportReason,
      note: row.note ?? null,
      status: row.status as ChatReportStatus,
      createdAt: iso(row.createdAt) ?? new Date().toISOString(),
      resolvedAt: iso(row.resolvedAt),
      resolvedBy: row.resolvedBy ?? null,
      resolutionNote: row.resolutionNote ?? null,
      messageDeleted,
      messageAuthorName: row.messageAuthorName ?? null,
      messagePreview: messageDeleted ? null : (previewById.get(row.messageId) ?? null),
    };
  });

  const last = page[page.length - 1];
  return {
    reports,
    counts,
    hasMore,
    nextCursor: last ? encodeCursor(last) : null,
  };
}

export interface ChatReportDecision {
  id: number;
  messageId: number;
  status: 'resolved' | 'dismissed';
  resolvedAt: string;
  resolvedBy: number;
  resolutionNote: string | null;
}

interface DecisionOptions {
  resolutionNote?: unknown;
  /** Driver injectable : le tombstone nettoie les objets S3 après le commit. */
  storage?: ChatStorage;
  logger?: (message: string, detail?: unknown) => void;
}

async function decideReport(
  actor: ChatActor,
  reportId: number,
  status: 'resolved' | 'dismissed',
  options: DecisionOptions,
): Promise<ChatReportDecision> {
  assertAdmin(actor);
  const resolutionNote = normalizeResolutionNote(options.resolutionNote);

  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: chatMessageReports.id, status: chatMessageReports.status })
      .from(chatMessageReports)
      .where(eq(chatMessageReports.id, reportId))
      .limit(1)
      .for('update');

    if (!row) {
      throw new ChatError(404, 'report_not_found', 'Signalement introuvable');
    }
    if (row.status !== 'pending') {
      throw new ChatError(409, 'already_decided', 'Ce signalement a déjà été traité');
    }

    const [result] = await tx
      .update(chatMessageReports)
      .set({
        status,
        resolvedAt: sql`NOW()`,
        resolvedBy: actor.userId,
        resolutionNote,
      })
      .where(eq(chatMessageReports.id, reportId))
      .returning();

    return result;
  });

  // Audit HORS transaction : identifiants et statut seulement, ni note ni corps.
  await audit({
    entity: 'chat_message_report',
    entityId: reportId,
    action: status === 'resolved' ? 'resolve' : 'dismiss',
    actorUserId: actor.userId,
    before: { status: 'pending' },
    after: {
      status,
      resolvedBy: actor.userId,
      messageId: updated.messageId,
    },
  });

  return {
    id: updated.id,
    messageId: updated.messageId,
    status,
    resolvedAt: iso(updated.resolvedAt) ?? new Date().toISOString(),
    resolvedBy: actor.userId,
    resolutionNote: updated.resolutionNote ?? null,
  };
}

/** Marque le signalement comme traité (`resolved`). */
export async function resolveReport(
  actor: ChatActor,
  reportId: number,
  options: DecisionOptions = {},
): Promise<ChatReportDecision> {
  return decideReport(actor, reportId, 'resolved', options);
}

/** Rejette le signalement (`dismissed`) : aucune action sur le message. */
export async function dismissReport(
  actor: ChatActor,
  reportId: number,
  options: DecisionOptions = {},
): Promise<ChatReportDecision> {
  return decideReport(actor, reportId, 'dismissed', options);
}

export interface TombstoneReportResult {
  report: ChatReportDecision;
  message: {
    id: number;
    channelId: number;
    deletedAt: string;
    deletedBy: number;
  };
}

/**
 * MODÉRATION PAR TOMBSTONE depuis un signalement PENDING.
 *
 * Volontairement INDÉPENDANT de `deleteMessage` :
 *   - celui-ci exige l'accès au canal, donc un admin non participant ne peut
 *     pas modérer un DM signalé (`channel_forbidden`) ;
 *   - son audit recopie le corps AVANT suppression, ce qui ferait fuiter le
 *     contenu d'un DM dans le journal d'audit.
 *
 * Ici le service ne charge que `id/channel_id/author_id/deleted_at`, supprime
 * les octets/réactions/épingles, pose le tombstone, puis audite avec
 * `{ source: 'report', reportId, channelId, authorId }` — jamais de corps.
 * Le signalement passe à `resolved` avec une note de résolution documentée
 * (celle de l'admin, sinon `CHAT_REPORT_TOMBSTONE_NOTE`).
 */
export async function tombstoneReportedMessage(
  actor: ChatActor,
  reportId: number,
  options: DecisionOptions = {},
): Promise<TombstoneReportResult> {
  assertAdmin(actor);
  const requestedNote = normalizeResolutionNote(options.resolutionNote);
  const resolutionNote = requestedNote ?? CHAT_REPORT_TOMBSTONE_NOTE;

  const outcome = await db.transaction(async (tx) => {
    const [report] = await tx
      .select({
        id: chatMessageReports.id,
        messageId: chatMessageReports.messageId,
        status: chatMessageReports.status,
      })
      .from(chatMessageReports)
      .where(eq(chatMessageReports.id, reportId))
      .limit(1)
      .for('update');

    if (!report) {
      throw new ChatError(404, 'report_not_found', 'Signalement introuvable');
    }
    if (report.status !== 'pending') {
      throw new ChatError(409, 'already_decided', 'Ce signalement a déjà été traité');
    }

    // Projection minimale : aucun corps, aucune mention.
    const [message] = await tx
      .select({
        id: chatMessages.id,
        channelId: chatMessages.channelId,
        authorId: chatMessages.authorId,
        deletedAt: chatMessages.deletedAt,
      })
      .from(chatMessages)
      .where(eq(chatMessages.id, report.messageId))
      .limit(1);
    if (!message) {
      // Le signalement est supprimé en cascade avec le message : ce cas ne
      // devrait pas être atteint, mais on refuse sans exposer de détail.
      throw new ChatError(404, 'message_not_found', 'Message introuvable');
    }

    const [channel] = await tx
      .select({
        id: chatChannels.id,
        slug: chatChannels.slug,
        name: chatChannels.name,
        kind: chatChannels.kind,
        teamId: chatChannels.teamId,
        isArchived: chatChannels.isArchived,
      })
      .from(chatChannels)
      .where(eq(chatChannels.id, message.channelId))
      .limit(1);
    if (!channel) {
      throw new ChatError(404, 'channel_not_found', 'Canal introuvable');
    }

    // Mêmes nettoyages physiques que la suppression auteur/admin, mais sans
    // passer par la garde d'accès du canal. Les clés S3 sont collectées AVANT
    // le DELETE : elles servent au nettoyage best-effort après le commit.
    const removedAttachments = await tx
      .select({
        storageDriver: chatAttachments.storageDriver,
        storageKey: chatAttachments.storageKey,
        data: chatAttachments.data,
      })
      .from(chatAttachments)
      .where(eq(chatAttachments.messageId, message.id));
    await tx.delete(chatAttachments).where(eq(chatAttachments.messageId, message.id));
    await tx.delete(chatMessageReactions).where(eq(chatMessageReactions.messageId, message.id));
    await tx.delete(chatChannelPins).where(eq(chatChannelPins.messageId, message.id));

    let deletedAt = message.deletedAt;
    let deletedBy = actor.userId;
    if (!message.deletedAt) {
      const [tombstoned] = await tx
        .update(chatMessages)
        .set({
          body: '',
          mentions: sql`'{}'::integer[]`,
          deletedAt: sql`NOW()`,
          deletedBy: actor.userId,
        })
        .where(eq(chatMessages.id, message.id))
        .returning({
          deletedAt: chatMessages.deletedAt,
          deletedBy: chatMessages.deletedBy,
        });
      deletedAt = tombstoned?.deletedAt ?? null;
      deletedBy = tombstoned?.deletedBy ?? actor.userId;
    }

    const [updatedReport] = await tx
      .update(chatMessageReports)
      .set({
        status: 'resolved',
        resolvedAt: sql`NOW()`,
        resolvedBy: actor.userId,
        resolutionNote,
      })
      .where(eq(chatMessageReports.id, reportId))
      .returning();

    /**
     * Le message n'existe plus : TOUS les signalements pending qui le visaient
     * sont clos dans la MÊME transaction. Sans cela, les autres signalements
     * restaient `pending` avec `messageDeleted = true` et les compteurs de la
     * console invitaient l'admin à traiter un message déjà supprimé.
     *
     * Les signalements frères reçoivent la note générique de tombstone (la
     * note saisie par l'admin est propre à la décision qu'il vient de prendre).
     */
    const siblingReports = await tx
      .update(chatMessageReports)
      .set({
        status: 'resolved',
        resolvedAt: sql`NOW()`,
        resolvedBy: actor.userId,
        resolutionNote: CHAT_REPORT_TOMBSTONE_NOTE,
      })
      .where(and(
        eq(chatMessageReports.messageId, message.id),
        eq(chatMessageReports.status, 'pending'),
        ne(chatMessageReports.id, reportId),
      ))
      .returning({ id: chatMessageReports.id });

    return {
      report: updatedReport,
      siblingReports,
      message: {
        id: message.id,
        channelId: message.channelId,
        authorId: message.authorId,
        deletedAt,
        deletedBy,
      },
      channel,
      removedAttachments,
    };
  });

  // Les objets S3 sont supprimés APRÈS le commit de la transaction : une
  // panne de bucket est loggée et n'annule ni le tombstone ni le signalement.
  await deleteChatAttachmentObjects(outcome.removedAttachments, {
    storage: options.storage,
    logger: options.logger,
  });

  // Audits HORS transaction. Aucun corps, aucune note de signalement.
  await audit({
    entity: 'chat_message',
    entityId: outcome.message.id,
    action: 'delete',
    actorUserId: actor.userId,
    after: {
      source: 'report',
      reportId,
      channelId: outcome.message.channelId,
      authorId: outcome.message.authorId,
    },
  });
  await audit({
    entity: 'chat_message_report',
    entityId: reportId,
    action: 'resolve',
    actorUserId: actor.userId,
    before: { status: 'pending' },
    after: {
      status: 'resolved',
      resolvedBy: actor.userId,
      messageId: outcome.message.id,
      source: 'tombstone',
    },
  });

  // Chaque signalement frère clos par le tombstone laisse sa propre preuve.
  // Aucun corps, aucune note de signalement recopiée.
  for (const sibling of outcome.siblingReports) {
    await audit({
      entity: 'chat_message_report',
      entityId: sibling.id,
      action: 'resolve',
      actorUserId: actor.userId,
      before: { status: 'pending' },
      after: {
        status: 'resolved',
        resolvedBy: actor.userId,
        messageId: outcome.message.id,
        source: 'tombstone',
        siblingOf: reportId,
      },
    });
  }

  // SSE : uniquement les membres réels du canal. Pour un DM, `channelMembers`
  // renvoie STRICTEMENT les deux participants — l'admin modérateur non
  // participant ne reçoit donc pas l'événement.
  const members = await channelMembers(outcome.channel);
  await emitEvent({
    kind: 'chat.message.deleted',
    actor: { userId: actor.userId, role: actor.role },
    summary: `Message supprimé dans #${outcome.channel.slug}`,
    payload: {
      channelId: outcome.message.channelId,
      messageId: outcome.message.id,
      authorId: outcome.message.authorId,
      deletedBy: outcome.message.deletedBy,
      source: 'report',
      reportId,
    },
    visibleUserIds: members.map((member) => member.id),
    dedupeKey: `chat-message-delete:${outcome.message.id}`,
  });

  return {
    report: {
      id: outcome.report.id,
      messageId: outcome.report.messageId,
      status: 'resolved',
      resolvedAt: iso(outcome.report.resolvedAt) ?? new Date().toISOString(),
      resolvedBy: actor.userId,
      resolutionNote: outcome.report.resolutionNote ?? null,
    },
    message: {
      id: outcome.message.id,
      channelId: outcome.message.channelId,
      deletedAt: iso(outcome.message.deletedAt) ?? new Date().toISOString(),
      deletedBy: outcome.message.deletedBy,
    },
  };
}
