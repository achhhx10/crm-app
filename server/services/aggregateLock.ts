import { sql } from 'drizzle-orm';

/**
 * VERROUS D'AGRÉGAT PAR PROSPECT (SM3 — ordre de verrouillage unique).
 *
 * Le prospect (`contacts.id`) est l'agrégat partagé par TOUS les chemins qui
 * touchent la file et les sessions :
 *
 *   • claim / complete / release / skip / expire : `queue_items` puis
 *     `queue_claims` puis `call_sessions` ;
 *   • réaffectation admin : la même chaîne ;
 *   • cadence : `call_sessions` puis `queue_items` ;
 *   • refus d'un test candidat : `queue_claims` puis `queue_items` ;
 *   • anonymisation RGPD : `contacts` puis `queue_claims` puis `queue_items`.
 *
 * Les verrous de LIGNE ne peuvent pas être ordonnés entre des agrégats
 * différents : deux transactions qui prennent les mêmes lignes dans un ordre
 * opposé se bloquent mutuellement. La seule primitive qui sérialise
 * l'AGRÉGAT avant tout verrou de ligne est le verrou consultatif de
 * transaction PostgreSQL :
 *
 *     pg_advisory_xact_lock(42, contact_id)
 *
 * `42` est un espace de noms applicatif (deux entiers int4, pas un bigint) :
 * il n'entre pas en collision avec les usages « un seul bigint » d'autres
 * outils. Le verrou est libéré automatiquement au COMMIT/ROLLBACK.
 *
 * RÈGLE : `acquireContactAggregateLocksInTx` est appelé AVANT le premier
 * `FOR UPDATE` de la transaction. Pour une opération multi-contacts (refus
 * d'un test candidat), les identifiants sont triés en ordre croissant : deux
 * opérations qui se chevauchent prennent donc toujours les mêmes verrous dans
 * le même ordre.
 *
 * Le verrou est réentrant dans une transaction : `skipQueueItemInTx` peut le
 * reprendre après `anonymizeContact` sans se bloquer lui-même.
 */

/** Espace de noms applicatif des verrous d'agrégat prospect. */
export const CONTACT_AGGREGATE_LOCK_NAMESPACE = 42;

interface LockExecutor {
  execute(query: ReturnType<typeof sql>): Promise<unknown>;
}

/**
 * Normalise une liste de prospects : entiers positifs, sans doublon, triés.
 * Toute opération multi-contacts doit passer par cet ordre canonique.
 */
export function canonicalContactIds(
  contactIds: readonly number[] | number,
): number[] {
  const list = Array.isArray(contactIds) ? contactIds : [contactIds];
  return [...new Set(list.filter((id) => Number.isInteger(id) && id > 0))].sort(
    (left, right) => left - right,
  );
}

/**
 * Prend le verrou d'agrégat de chaque prospect, dans l'ordre canonique.
 *
 * Doit être appelé au tout début de la transaction, avant tout verrou de
 * ligne. Un identifiant invalide est ignoré (les appelants valident déjà leurs
 * entrées ; ce helper ne doit jamais transformer un `0` synthétique en verrou).
 */
export async function acquireContactAggregateLocksInTx(
  tx: LockExecutor,
  contactIds: readonly number[] | number,
): Promise<void> {
  for (const contactId of canonicalContactIds(contactIds)) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${CONTACT_AGGREGATE_LOCK_NAMESPACE}, ${contactId})`);
  }
}
