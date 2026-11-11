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
 * `FOR UPDATE` de la transaction. Pour une opération multi-contacts
 * (distribution, affectation en masse), les identifiants sont triés en ordre
 * croissant : deux opérations qui se chevauchent prennent donc toujours les
 * mêmes verrous dans le même ordre.
 *
 * EXCEPTION CONTRÔLÉE — claim : il verrouille d'abord la ligne d'item avec
 * `SKIP LOCKED` (non bloquant) puis tente 42 avec
 * `pg_try_advisory_xact_lock`. Un refus ne l'attend jamais : il saute le
 * candidat. Ainsi aucun cycle d'attente n'est possible, et un claim ne tient
 * jamais deux verrous prospect à la fois.
 *
 * ORDRE GLOBAL : 43 (quota agent) avant 42 (agrégat prospect) pour toute
 * transaction qui prend les deux (claim, endSession). Les chemins qui ne
 * prennent que 42 (affectation de contacts) ne peuvent donc pas former de
 * cycle avec eux.
 *
 * Le verrou est réentrant dans une transaction : `skipQueueItemInTx` peut le
 * reprendre après `anonymizeContact` sans se bloquer lui-même.
 */

/** Espace de noms applicatif des verrous d'agrégat prospect. */
export const CONTACT_AGGREGATE_LOCK_NAMESPACE = 42;

/**
 * Espace de noms applicatif des quotas d'agent.
 *
 * `maxConcurrent`, `dailyCalls` et `dailyRdv` sont lus puis écrits en READ
 * COMMITTED : sans sérialisation par agent, deux claims (ou un claim et une
 * session directe) peuvent lire le même compteur sous la limite et la
 * dépasser ensemble. Ce verrou est pris AVANT la lecture du compteur et
 * relâché au COMMIT ; il ne couvre que la transaction courte de décision.
 *
 * ORDRE GLOBAL : 43 (agent) PUIS 42 (prospect). Toutes les transactions qui
 * prennent les deux suivent cet ordre, ce qui interdit le cycle
 * `claim tient 42 et attend 43` / `endSession tient 43 et attend 42`.
 */
export const AGENT_QUOTA_LOCK_NAMESPACE = 43;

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

/**
 * ALIAS EXPLICITE pour les opérations multi-contacts (distribution).
 *
 * Le nom dit l'intention : on verrouille un ENSEMBLE de prospects, dédupliqué
 * et trié, avant les inserts. Les deux fonctions sont volontairement
 * identiques — un seul ordre canonique doit exister, pas deux variantes qui
 * pourraient diverger.
 */
export async function lockContactAggregates(
  tx: LockExecutor,
  contactIds: readonly number[] | number,
): Promise<void> {
  await acquireContactAggregateLocksInTx(tx, contactIds);
}

/**
 * Variante NON BLOQUANTE : ne prend un verrou que s'il est immédiatement
 * disponible. Renvoie `false` sans attendre si l'un des prospects est déjà
 * verrouillé par une autre transaction.
 *
 * Réservée au claim, qui doit pouvoir sauter un prospect occupé et essayer le
 * suivant sans jamais attendre. ATTENTION : les verrous déjà pris avant le
 * refus restent tenus jusqu'au COMMIT ; l'appelant doit donc l'utiliser avec
 * UN SEUL identifiant (cas du claim) pour garantir qu'un refus ne laisse
 * aucun verrou derrière lui.
 */
export async function tryAcquireContactAggregateLocksInTx(
  tx: LockExecutor,
  contactIds: readonly number[] | number,
): Promise<boolean> {
  const ids = canonicalContactIds(contactIds);
  if (ids.length === 0) return true;
  if (ids.length > 1) {
    throw new Error('tryAcquireContactAggregateLocksInTx : un seul prospect à la fois');
  }
  const result = (await tx.execute(
    sql`SELECT pg_try_advisory_xact_lock(${CONTACT_AGGREGATE_LOCK_NAMESPACE}, ${ids[0]}) AS locked`,
  )) as { rows?: Array<{ locked: unknown }> } | Array<{ locked: unknown }>;
  const row = Array.isArray(result) ? result[0] : result?.rows?.[0];
  return row?.locked === true || row?.locked === 1 || row?.locked === '1' || row?.locked === 't' || row?.locked === 'true';
}

/**
 * Sérialise les quotas d'UN agent. À prendre au tout début de la transaction,
 * avant la lecture du compteur et AVANT tout verrou d'agrégat prospect (43
 * puis 42). Le verrou est réentrant : deux appels dans la même transaction ne
 * se bloquent pas.
 */
export async function lockAgentQuotaInTx(
  tx: LockExecutor,
  agentId: number,
): Promise<void> {
  if (!Number.isInteger(agentId) || agentId <= 0) return;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${AGENT_QUOTA_LOCK_NAMESPACE}, ${agentId})`);
}
