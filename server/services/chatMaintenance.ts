import { and, asc, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { chatAttachments } from '../db/schema.js';

/**
 * MAINTENANCE DU CHAT — purge des pièces jointes orphelines.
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
}

export interface PurgeOrphanChatAttachmentsResult {
  /** Lignes réellement supprimées. */
  deleted: number;
  /** Somme des `size` supprimés (octets logiques). */
  bytes: number;
  /** Nombre de lots exécutés (SELECT + DELETE). */
  batches: number;
}

const defaultLogger = (message: string, detail?: unknown): void => {
  if (detail === undefined) console.error(message);
  else console.error(message, detail);
};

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

  const result: PurgeOrphanChatAttachmentsResult = { deleted: 0, bytes: 0, batches: 0 };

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
        .returning({ size: chatAttachments.size });

      result.deleted += removed.length;
      result.bytes += removed.reduce((sum, row) => sum + Number(row.size ?? 0), 0);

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
