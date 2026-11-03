import { and, asc, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { chatAttachments, chatDrafts, chatMessageReports } from '../db/schema.js';
import type { ChatStorage } from './chatStorage.js';
import { deleteChatAttachmentObjects } from './chat.js';

/**
 * MAINTENANCE DU CHAT — purge des brouillons inactifs et des pièces jointes
 * orphelines.
 *
 * Un upload crée une ligne `chat_attachments.message_id = NULL`; l'envoi la
 * rattache dans la MÊME transaction que le message. Si l'utilisateur abandonne
 * la composition (fermeture d'onglet, crash, envoi refusé), la ligne reste en
 * base avec ses octets. Sans purge, ces uploads s'accumulent silencieusement.
 *
 * Le seuil de 24 h est volontaire : un brouillon peut rester ouvert longtemps,
 * et une pièce jointe uploadée doit survivre à une coupure réseau avant d'être
 * envoyée. En dessous de ce délai, une ligne `message_id IS NULL` est un upload
 * EN COURS, pas un déchet.
 *
 * La suppression est CONDITIONNELLE (`message_id IS NULL` répété dans le
 * DELETE) : si l'upload est rattaché entre le SELECT et le DELETE, la ligne est
 * conservée. Le service ne lève jamais : un échec de purge est loggé et ne doit
 * ni arrêter le worker ni remonter à l'utilisateur.
 */

/** Âge minimal d'un orphelin avant purge (protège les uploads en cours). */
export const ORPHAN_ATTACHMENT_HOURS = 24;
/** Nombre de lignes sélectionnées/supprimées par lot. */
export const ORPHAN_ATTACHMENT_BATCH = 200;
/** Nombre maximal de lots par tick (borne le travail d'un worker). */
export const ORPHAN_ATTACHMENT_MAX_BATCHES = 10;

export interface PurgeOrphanChatAttachmentsOptions {
  /** Ancienneté minimale en heures (défaut 24). */
  hours?: number;
  /** Taille d'un lot (défaut 200). */
  batch?: number;
  /** Nombre maximal de lots par appel (défaut 10). */
  maxBatches?: number;
  /** Journalisation d'erreur (console par défaut, injectable en test). */
  logger?: (message: string, detail?: unknown) => void;
  /** Driver de stockage injectable (tests S3, futur worker dédié). */
  storage?: ChatStorage;
}

export interface PurgeOrphanChatAttachmentsResult {
  /** Lignes réellement supprimées. */
  deleted: number;
  /** Somme des `size` supprimés (octets logiques). */
  bytes: number;
  /** Nombre de lots exécutés (SELECT + DELETE). */
  batches: number;
  /** Objets S3 réellement supprimés après le commit des lignes. */
  objectsDeleted: number;
  /** Objets S3 dont la suppression a échoué (best-effort, ligne déjà purgée). */
  objectErrors: number;
}

const defaultLogger = (message: string, detail?: unknown): void => {
  if (detail === undefined) console.error(message);
  else console.error(message, detail);
};

/**
 * BROUILLONS INACTIFS (Lot 3, rétention 30 jours).
 *
 * Un brouillon est sauvé côté serveur à chaque frappe (autosave débouncé). Il
 * n'est supprimé que par un envoi réussi ou un corps vide : sans balayage, les
 * brouillons abandonnés restent indéfiniment. La purge est volontairement
 * conservatrice (30 jours) et bornée par lot pour ne jamais bloquer un tick.
 *
 * La suppression revalide le seuil (`updated_at < cutoff`) : une sauvegarde
 * concurrente entre le SELECT et le DELETE fait SURVIVRE le brouillon. Un
 * onglet resté ouvert ne perd donc jamais le texte en cours d'écriture.
 */

/** Rétention par défaut d'un brouillon inactif. */
export const DRAFT_PURGE_DAYS = 30;
/** Nombre de brouillons sélectionnés/supprimés par lot. */
export const DRAFT_PURGE_BATCH = 200;
/** Nombre maximal de lots par tick (borne le travail d'un worker). */
export const DRAFT_PURGE_MAX_BATCHES = 10;

export interface PurgeStaleChatDraftsOptions {
  /** Rétention en jours (défaut 30). */
  days?: number;
  /** Taille d'un lot (défaut 200). */
  batch?: number;
  /** Nombre maximal de lots par appel (défaut 10). */
  maxBatches?: number;
  /** Journalisation d'erreur (console par défaut, injectable en test). */
  logger?: (message: string, detail?: unknown) => void;
}

export interface PurgeStaleChatDraftsResult {
  /** Lignes réellement supprimées. */
  deleted: number;
  /** Nombre de lots exécutés (SELECT + DELETE). */
  batches: number;
}

/** Une purge lente ne doit pas s'empiler avec le tick suivant. */
let purgingDrafts = false;

/**
 * Supprime par lots les brouillons dont `updated_at` dépasse la rétention.
 * Retourne toujours un résultat (jamais d'exception).
 */
export async function purgeStaleChatDrafts(
  options: PurgeStaleChatDraftsOptions = {},
): Promise<PurgeStaleChatDraftsResult> {
  const logger = options.logger ?? defaultLogger;
  const rawDays = Number(options.days ?? DRAFT_PURGE_DAYS);
  const days = Number.isFinite(rawDays) && rawDays >= 0 ? rawDays : DRAFT_PURGE_DAYS;
  const batch = normalizePositiveInteger(options.batch, DRAFT_PURGE_BATCH);
  const maxBatches = normalizePositiveInteger(options.maxBatches, DRAFT_PURGE_MAX_BATCHES);

  const result: PurgeStaleChatDraftsResult = { deleted: 0, batches: 0 };

  if (purgingDrafts) {
    logger('[chat] purge des brouillons déjà en cours, tick ignoré');
    return result;
  }
  purgingDrafts = true;

  try {
    // Seuil calculé par PostgreSQL : aucune dérive avec l'horloge applicative.
    const cutoff = sql`NOW() - make_interval(days => ${days})`;

    while (result.batches < maxBatches) {
      const rows = await db
        .select({ id: chatDrafts.id })
        .from(chatDrafts)
        .where(lt(chatDrafts.updatedAt, cutoff))
        .orderBy(asc(chatDrafts.updatedAt), asc(chatDrafts.id))
        .limit(batch);

      if (rows.length === 0) break;

      result.batches += 1;
      const ids = rows.map((row) => row.id);

      // Revalidation du seuil : un autosave entre SELECT et DELETE doit gagner.
      const removed = await db
        .delete(chatDrafts)
        .where(and(inArray(chatDrafts.id, ids), lt(chatDrafts.updatedAt, cutoff)))
        .returning({ id: chatDrafts.id });

      result.deleted += removed.length;

      // Le lot était incomplet : il n'y a plus de brouillon assez ancien.
      if (rows.length < batch) break;
    }

    return result;
  } catch (error) {
    logger('[chat] purge des brouillons impossible (non bloquant)', error);
    return result;
  } finally {
    purgingDrafts = false;
  }
}

function normalizePositiveInteger(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Une purge lente ne doit pas s'empiler avec le tick suivant. */
let purging = false;

/**
 * Supprime par lots les pièces jointes non rattachées plus anciennes que
 * `hours`. Retourne toujours un résultat (jamais d'exception).
 */
export async function purgeOrphanChatAttachments(
  options: PurgeOrphanChatAttachmentsOptions = {},
): Promise<PurgeOrphanChatAttachmentsResult> {
  const logger = options.logger ?? defaultLogger;
  const rawHours = Number(options.hours ?? ORPHAN_ATTACHMENT_HOURS);
  const hours = Number.isFinite(rawHours) && rawHours >= 0 ? rawHours : ORPHAN_ATTACHMENT_HOURS;
  const batch = normalizePositiveInteger(options.batch, ORPHAN_ATTACHMENT_BATCH);
  const maxBatches = normalizePositiveInteger(
    options.maxBatches,
    ORPHAN_ATTACHMENT_MAX_BATCHES,
  );

  const result: PurgeOrphanChatAttachmentsResult = {
    deleted: 0,
    bytes: 0,
    batches: 0,
    objectsDeleted: 0,
    objectErrors: 0,
  };

  if (purging) {
    logger('[chat] purge des orphelins déjà en cours, tick ignoré');
    return result;
  }
  purging = true;

  try {
    // Le seuil est calculé par PostgreSQL : aucune dérive entre l'horloge du
    // process et `chat_attachments.created_at`.
    const cutoff = sql`NOW() - make_interval(hours => ${hours})`;

    while (result.batches < maxBatches) {
      const rows = await db
        .select({ id: chatAttachments.id })
        .from(chatAttachments)
        .where(and(isNull(chatAttachments.messageId), lt(chatAttachments.createdAt, cutoff)))
        .orderBy(asc(chatAttachments.id))
        .limit(batch);

      if (rows.length === 0) break;

      result.batches += 1;
      const ids = rows.map((row) => row.id);

      // `message_id IS NULL` est revalidé ici : une pièce rattachée entre le
      // SELECT et le DELETE doit survivre (aucune course avec l'envoi).
      const removed = await db
        .delete(chatAttachments)
        .where(and(inArray(chatAttachments.id, ids), isNull(chatAttachments.messageId)))
        .returning({
          size: chatAttachments.size,
          storageDriver: chatAttachments.storageDriver,
          storageKey: chatAttachments.storageKey,
        });

      result.deleted += removed.length;
      result.bytes += removed.reduce((sum, row) => sum + Number(row.size ?? 0), 0);

      // Les objets S3 sont supprimés APRÈS le DELETE SQL : la ligne purgée ne
      // doit jamais survivre à un objet devenu inaccessible, et une panne S3
      // ne doit pas annuler une purge déjà commitée.
      const cleanup = await deleteChatAttachmentObjects(removed, {
        storage: options.storage,
        logger,
      });
      result.objectsDeleted += cleanup.objectsDeleted;
      result.objectErrors += cleanup.objectErrors;

      // Le lot était incomplet : il n'y a plus d'orphelin assez ancien.
      if (rows.length < batch) break;
    }

    return result;
  } catch (error) {
    logger('[chat] purge des pièces jointes orphelines impossible (non bloquant)', error);
    return result;
  } finally {
    purging = false;
  }
}

/**
 * SIGNALEMENTS TRAITÉS (Lot 4c, rétention 365 jours après décision).
 *
 * Un signalement `resolved` ou `dismissed` porte une date de décision
 * (`resolved_at`). Sans purge, la file historique et la table croissent
 * indéfiniment. La rétention part de la DÉCISION, jamais de la création : une
 * ligne restée pending n'a pas de date de décision et n'est jamais éligible.
 *
 * La suppression revalide le statut ET le seuil dans le DELETE : une décision
 * concurrente ne peut pas transformer une ligne pending en ligne supprimable
 * entre le SELECT et le DELETE. Une erreur de base est loggée et avalée : un
 * tick de maintenance ne doit jamais arrêter le worker.
 */

/** Rétention par défaut d'un signalement traité, à partir de `resolved_at`. */
export const REPORT_RETENTION_DAYS = 365;
/** Nombre de signalements sélectionnés/supprimés par lot. */
export const REPORT_PURGE_BATCH = 200;
/** Nombre maximal de lots par tick (borne le travail d'un worker). */
export const REPORT_PURGE_MAX_BATCHES = 10;

export interface PurgeStaleChatReportsOptions {
  /** Rétention en jours après `resolved_at` (défaut 365). */
  days?: number;
  /** Taille d'un lot (défaut 200). */
  batch?: number;
  /** Nombre maximal de lots par appel (défaut 10). */
  maxBatches?: number;
  /** Journalisation d'erreur (console par défaut, injectable en test). */
  logger?: (message: string, detail?: unknown) => void;
}

export interface PurgeStaleChatReportsResult {
  /** Lignes réellement supprimées. */
  deleted: number;
  /** Lignes supprimées dont le statut était `resolved`. */
  resolved: number;
  /** Lignes supprimées dont le statut était `dismissed`. */
  dismissed: number;
  /** Nombre de lots exécutés (SELECT + DELETE). */
  batches: number;
}

/** Une purge lente ne doit pas s'empiler avec le tick suivant. */
let purgingReports = false;

/**
 * Supprime par lots les signalements traités dont `resolved_at` dépasse la
 * rétention. Les `pending` ne sont JAMAIS éligibles. Retourne toujours un
 * résultat (jamais d'exception).
 */
export async function purgeStaleChatReports(
  options: PurgeStaleChatReportsOptions = {},
): Promise<PurgeStaleChatReportsResult> {
  const logger = options.logger ?? defaultLogger;
  const rawDays = Number(options.days ?? REPORT_RETENTION_DAYS);
  const days =
    Number.isFinite(rawDays) && rawDays >= 0 ? rawDays : REPORT_RETENTION_DAYS;
  const batch = normalizePositiveInteger(options.batch, REPORT_PURGE_BATCH);
  const maxBatches = normalizePositiveInteger(options.maxBatches, REPORT_PURGE_MAX_BATCHES);

  const result: PurgeStaleChatReportsResult = {
    deleted: 0,
    resolved: 0,
    dismissed: 0,
    batches: 0,
  };

  if (purgingReports) {
    logger('[chat] purge des signalements déjà en cours, tick ignoré');
    return result;
  }
  purgingReports = true;

  try {
    // Seuil calculé par PostgreSQL : même horloge que `resolved_at`.
    const cutoff = sql`NOW() - make_interval(days => ${days})`;
    const decidedStatuses = ['resolved', 'dismissed'];
    const isDecided = inArray(chatMessageReports.status, decidedStatuses);
    const olderThanCutoff = lt(chatMessageReports.resolvedAt, cutoff);

    while (result.batches < maxBatches) {
      // Les pending sont exclus deux fois : statut et `resolved_at` NULL.
      const rows = await db
        .select({ id: chatMessageReports.id })
        .from(chatMessageReports)
        .where(and(isDecided, olderThanCutoff))
        .orderBy(asc(chatMessageReports.resolvedAt), asc(chatMessageReports.id))
        .limit(batch);

      if (rows.length === 0) break;

      result.batches += 1;
      const ids = rows.map((row) => row.id);

      // Revalidation du statut ET du seuil : une ligne redevenue pending (ou
      // re-datée par une décision concurrente) survit au DELETE.
      const removed = await db
        .delete(chatMessageReports)
        .where(and(inArray(chatMessageReports.id, ids), isDecided, olderThanCutoff))
        .returning({ status: chatMessageReports.status });

      result.deleted += removed.length;
      for (const row of removed) {
        if (row.status === 'resolved') result.resolved += 1;
        else if (row.status === 'dismissed') result.dismissed += 1;
      }

      // Le lot était incomplet : il n'y a plus de signalement assez ancien.
      if (rows.length < batch) break;
    }

    return result;
  } catch (error) {
    logger('[chat] purge des signalements impossible (non bloquant)', error);
    return result;
  } finally {
    purgingReports = false;
  }
}
