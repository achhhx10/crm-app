import { sql, and, eq, inArray, type SQL } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { contacts, contactAssignments, deals } from '../db/schema.js';

/**
 * Shared row-level scopes for reporting.
 *
 * These live here rather than inside a router because the SQL smoke test needs
 * to render them without opening a database connection: importing a route
 * module pulls in the `db` singleton, which aborts on a missing DATABASE_URL.
 * They were previously duplicated as a local `sql` template in the test, which
 * drifted from production and hid the archived_at filter.
 */

export interface ScopedUser {
  role?: string;
  userId: number;
}

export function isAdmin(user: ScopedUser | undefined): boolean {
  return user?.role === 'admin';
}

/**
 * Base scope for every contact-based metric (prospects, qualified, funnel,
 * sources).
 *
 * Archived rows are excluded here rather than per query so a future aggregate
 * cannot silently count rows the prospect list already hides. Deals, calls and
 * referrals deliberately keep their history and are scoped separately.
 *
 * ATTENTION : ceci est un filtre de LECTURE. Il n'autorise ni n'interdit quoi que
 * ce soit en ÉCRITURE — les deux règles sont distinctes et vivent l'une à
 * côté de l'autre. Confondre les deux était le défaut.
 *
 * RÈGLE DE VISIBILITÉ (décision client, appliquée) :
 *
 *   admin          → voit TOUT, y compris la file partagée
 *   rep            → voit UNIQUEMENT les prospects qui lui sont attribués
 *
 * Le prospect non assigné (`assigned_to IS NULL`) n'est plus une file
 * partagée lisible par tous : c'est une file RÉSERVÉE À L'ADMIN. Le rep qui
 * veut travailler un prospect de la file doit se le faire attribuer.
 *
 * Ce changement porte sur la LECTURE seule. `canWriteContact` plus bas n'est
 * pas touché, et le drapeau `ENFORCE_SHARED_QUEUE_WRITE` reste à `false`.
 */
export function ownedContacts(user: ScopedUser | undefined, userId: number): SQL {
  const ownership = isAdmin(user)
    ? sql`1=1`
    : eq(contacts.assignedTo, userId);
  return and(ownership, sql`${contacts.archivedAt} IS NULL`) as SQL;
}

/**
 * La MÊME règle de lecture, pour une table jointe sous un alias et écrite en
 * SQL brut (« Ma journée », `utils/today.ts`).
 *
 * Elle existe pour supprimer une copie de la règle : tant que `today.ts`
 * réécrivait `(c.assigned_to = $1 OR c.assigned_to IS NULL)` en dur, changer
 * `ownedContacts` seul n'aurait rien changé à l'écran « Ma journée » — le rep
 * aurait continué à voir la file partagée sans que rien ne le signale.
 *
 * L'alias est validé parce qu'il est interpolé en `sql.raw` : un alias venu
 * d'une requête ne doit pas pouvoir injecter de SQL ici.
 */
export function ownedContactsAliased(
  alias: string,
  user: ScopedUser | undefined,
  userId: number,
): SQL {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) {
    throw new Error(`Alias SQL invalide : ${alias}`);
  }
  return isAdmin(user)
    ? sql`TRUE`
    : sql`${sql.raw(alias)}.assigned_to = ${userId}`;
}

/**
 * Règle de LECTURE d'une fiche unique, hors requête (route `/contacts/:id`,
 * `/contacts/:id/notes`, `/referrals/contact/:id`, `/quotes/:id/views`…).
 *
 * Existait en quatre copies locales (`contactExtras.ts`, `contacts.ts` ×2,
 * `referrals.ts`, `field.ts`), toutes écrites « l'admin, ou le propriétaire, ou
 * le prospect de personne ». Elles sont remplacées par cet appel : c'est
 * exactement le mécanisme qui rend la règle invisible quand on ne corrige que
 * le helper central.
 *
 * `archivedAt` n'est délibérément pas testé ici : l'archivage ferme les LISTES
 * (`ownedContacts`), pas la LECTURE d'une fiche — la fusion de doublons archive
 * une fiche dont l'historique doit rester auditable. Comportement inchangé.
 */
export function canReadContact(
  user: ScopedUser | undefined,
  contact: { assignedTo: number | null },
): boolean {
  if (isAdmin(user)) return true;
  return contact.assignedTo === user?.userId;
}

/**
 * Variante « avant » de `canReadContact`, qui laissait passer la file
 * partagée.
 *
 * Elle ne sert PLUS à la lecture : elle est réservée au chemin d'ÉCRITURE, où
 * le comportement doit rester rigoureusement identique à ce qu'il était. Sans
 * elle, durcir `canReadContact` aurait fermé au passage la porte de l'écriture
 * sur la file partagée — c'est-à-dire activé `ENFORCE_SHARED_QUEUE_WRITE` par
 * la porte de derrière, sans que personne ne l'ait décidé. Conserver les deux
 * variantes rend cette confusion impossible.
 */
export function canReachContactForWrite(
  user: ScopedUser | undefined,
  contact: { assignedTo: number | null },
): boolean {
  if (isAdmin(user)) return true;
  if (contact.assignedTo !== null) return contact.assignedTo === user?.userId;
  return true;
}

// ---------------------------------------------------------------------------
// ÉCRITURE : la règle d'ownership des sous-ressources (notes, RDV, devis…)
//
// `ownedContacts` ci-dessus est un filtre de LECTURE. L'écriture obéit à une
// règle plus stricte, centralisée ici parce qu'elle concerne plusieurs routes
// et qu'elle était jusqu'ici rejouée — et dégradée — route par route
// (`contactExtras.ts`, `field.ts`, `calls.ts`, `deals.ts`, `referrals.ts` ne
// testaient que `assigned_to`, jamais `archived_at`).
//
// Les trois états d'un prospect sont distincts, et le code les confondait :
//
//   non assigné  lecture : l'admin seul              écriture : réservé à celui qui l'a travaillé*
//   assigné      lecture : l'assigné + admin         écriture : l'assigné + admin
//   archivé      lecture : l'assigné + admin         écriture : personne
//
//   * règle implémentée mais pas encore appliquée (voir ENFORCE_SHARED_QUEUE_WRITE)
//
// Choix assumés :
//
// - L'ARCHIVAGE EST UN GEL, pas un simple drapeau d'affichage. Un prospect
//   archivé disparaît des listes, du pipeline et des relances ; s'il restait
//   modifiable, n'importe quel rep le faisait réapparaître indirectement en y
//   empilant appels, notes et RDV. L'admin n'est pas exempté : seul le
//   contre-passage explicite (`POST /api/contacts/:id/restore`, réservé à
//   l'admin) rouvre l'écriture. Motif : un archivage doit être réversible,
//   pas contournable en douce.
//
// - L'ARCHIVAGE NE FERME PAS LA LECTURE. `ownedContacts` masque déjà les
//   archivés partout où l'on compte ou l'on liste ; l'historique d'un archivé
//   reste lisible par son assigné et par l'admin, parce que la fusion de
//   doublons (`quality.ts`) archive le doublon en conservant ses liens : couper
//   la lecture casserait l'audit et la traçabilité.
//
// - LA FILE PARTAGÉE N'EST PLUS LISIBLE QUE PAR L'ADMIN (décision client).
//   `assigned_to IS NULL` n'est plus une file ouverte à tous : la lecture en est
//   fermée aux reps (`ownedContacts` / `canReadContact` plus haut). C'est un
//   changement de LECTURE, et rien d'autre.
//
//   CONSÉQUENCE À CONNAÎTRE, signalée et non corrigée ici : l'écriture, elle,
//   est inchangée. Un rep qui connaît l'`id` d'un prospect de la file peut donc
//   encore y écrire si `canWriteContact` l'y autorise (c'est le cas avec
//   `ENFORCE_SHARED_QUEUE_WRITE = false`). Comme il ne peut plus le voir nulle
//   part dans l'interface, ce chemin n'est plus atteignable par l'IHM — mais il
//   reste atteignable par un appel d'API direct. Fermer ça serait changer la
//   règle d'ÉCRITURE, ce qui n'était pas demandé ici.
//
//   ATTENTION : cette branche est implémentée ici mais PAS ENCORE APPLIQUÉE par
//   `contactExtras.ts`, qui la garde derrière `ENFORCE_SHARED_QUEUE_WRITE`.
//   Motif et condition d'activation : voir le drapeau dans ce fichier. Le gel
//   d'archive, lui, est appliqué immédiatement.
//
// - CAS « JE CRÉE PUIS JE TRAVAILLE » : jamais touché. Toutes les voies de
//   création affectent la ligne à son auteur — `POST /api/contacts`
//   (`contacts.ts`), import Excel et import batch (`import.ts`) font tous
//   `assignedTo = req.user.userId`. Un rep qui crée un prospect est donc
//   immédiatement dans le cas « assigné à moi », le plus permissif de la règle.
//   Seul le seed de démo (`devSeed.ts`) crée des prospects non assignés.
// ---------------------------------------------------------------------------

/** Motif d'un refus d'écriture, à recopier tel quel côté client. */
export type ContactWriteBlock =
  | 'archived'
  | 'assigned_elsewhere'
  | 'shared_not_started';

export type ContactWriteDecision =
  | { ok: true }
  | { ok: false; reason: ContactWriteBlock };

/** Colonnes minimales d'un prospect pour trancher une écriture. */
export interface ContactOwnershipRow {
  assignedTo: number | null;
  archivedAt: Date | string | null;
}

export interface ContactWriteContext {
  /**
   * L'appelant a-t-il déjà laissé une trace à son nom sur ce prospect
   * (appel, note ou RDV) ? Porté par l'appelant : la décision reste une
   * fonction pure, testable sans base.
   */
  hasWorkedIt?: boolean;
}

/**
 * Décide si `user` a le droit d'ÉCRIRE sur ce prospect.
 *
 * Fonction pure et sans dépendance `db` : à réutiliser telle quelle par les
 * routes qui réimplémentent aujourd'hui la règle (`calls.ts`, `deals.ts`,
 * `referrals.ts`, `field.ts`), plutôt que de la rejouer et de la dégrader.
 */
export function canWriteContact(
  user: ScopedUser | undefined,
  contact: ContactOwnershipRow,
  ctx: ContactWriteContext = {},
): ContactWriteDecision {
  if (!user) return { ok: false, reason: 'assigned_elsewhere' };
  // Gel d'archive : vérifié AVANT le cas admin, sinon l'admin resterait une
  // porte dérobée et l'invariant « archivé = gelé » serait faux.
  if (contact.archivedAt) return { ok: false, reason: 'archived' };
  if (isAdmin(user)) return { ok: true };
  if (contact.assignedTo === user.userId) return { ok: true };
  if (contact.assignedTo !== null) return { ok: false, reason: 'assigned_elsewhere' };
  // File partagée : ouverte à celui qui l'a déjà travaillée.
  if (ctx.hasWorkedIt) return { ok: true };
  return { ok: false, reason: 'shared_not_started' };
}

export interface ContactWriteRefusal {
  status: 403 | 409;
  message: string;
}

/**
 * Réponses canoniques : une seule table, sinon chaque route invente son code
 * et le front ne peut pas les traiter uniformément.
 *
 * 409 (et non 403) pour l'archive : ce n'est pas un problème de droit d'accès
 * mais d'état du prospect — 403 dirait à tort à l'utilisateur qu'il n'est pas
 * le bienvenu, alors qu'il l'est et qu'il suffit de restaurer le prospect.
 */
export const CONTACT_WRITE_REFUSALS: Record<ContactWriteBlock, ContactWriteRefusal> = {
  archived: {
    status: 409,
    message: 'Prospect archivé : le restaurer pour le modifier',
  },
  assigned_elsewhere: {
    status: 403,
    message: 'Accès interdit',
  },
  shared_not_started: {
    status: 403,
    message: "Prospect partagé : saisissez un appel pour le revendiquer avant de le documenter",
  },
};

// ---------------------------------------------------------------------------
// RÔLES : prédicat unique pour les portefeuilles « agent »
// ---------------------------------------------------------------------------

/**
 * Rôles qui désignent un commercial.
 *
 * `agent` est la valeur canonique (F0.2). `demarcheur` est l'alias historique
 * encore présent dans des bases non migrées, dans des jetons déjà émis et dans
 * `server/seed.ts`. Toute requête SQL qui filtre les portefeuilles doit passer
 * par ce tableau : un `role = 'demarcheur'` seul se vide silencieusement dès
 * que la migration des rôles est appliquée (leçon F0.2).
 */
export const AGENT_ROLES = ['agent', 'demarcheur'] as const;

/** Prédicat SQL équivalent, pour les requêtes qui joignent `users`. */
export function agentRolePredicate(column: Parameters<typeof inArray>[0]): SQL {
  return inArray(column, [...AGENT_ROLES]) as SQL;
}

// ---------------------------------------------------------------------------
// HISTORIQUE D'ASSIGNATION ET PROPAGATION AUX DEALS (F0.3)
// ---------------------------------------------------------------------------

/**
 * Contexte minimal accepté par les helpers d'écriture : une base Drizzle ou
 * une transaction Drizzle. Le type reste volontairement structurel pour que
 * les routes puissent passer `db` ou `tx` sans conversion.
 */
export type OwnershipDatabase = PgDatabase<any, any, any>;

/**
 * Cadre d'un mouvement d'ownership, recopié dans `contact_assignments.reason`.
 *
 * Les raisons `queue_*` sont écrites par `services/ownership.ts` et
 * `services/queue.ts` : elles rendent démontrable qu'un claim ou une
 * distribution a déplacé le prospect (et non l'inverse).
 */
export type AssignmentReason =
  | 'single_update'
  | 'bulk_assign'
  | 'portfolio_reset'
  | 'backfill'
  | 'merge'
  | 'campaign_distribution'
  | 'queue_reassign'
  | 'queue_claim'
  | 'queue_claim_transfer'
  | 'manager_reassign'
  /** Reprise automatique par une règle de portefeuille (R1-R5). */
  | 'portfolio_rule';

export interface ContactOwnershipChange {
  contactId: number;
  /** Propriétaire AVANT l'opération (NULL = file partagée). */
  fromUserId: number | null;
  /** Propriétaire APRÈS l'opération (NULL = retour à la file partagée). */
  toUserId: number | null;
  reason: AssignmentReason;
}

/**
 * Écrit une ligne d'historique par prospect dont le propriétaire a RÉELLEMENT
 * changé. Renvoie le nombre de lignes écrites.
 *
 * Un mouvement sans changement (`from === to`) n'est pas une assignation : il
 * ne doit pas polluer l'historique. C'est la même règle que l'audit des routes
 * de masse, qui ne journalise que les lignes effectivement modifiées.
 */
export async function recordContactAssignments(
  database: OwnershipDatabase,
  changes: ContactOwnershipChange[],
  assignedBy: number | null,
): Promise<number> {
  const rows = changes
    .filter((change) => change.fromUserId !== change.toUserId)
    .map((change) => ({
      contactId: change.contactId,
      fromUserId: change.fromUserId,
      toUserId: change.toUserId,
      assignedBy,
      reason: change.reason,
    }));
  if (rows.length === 0) return 0;
  await database.insert(contactAssignments).values(rows);
  return rows.length;
}

/**
 * Fait suivre aux deals le propriétaire de leur contact (contact = source de
 * vérité). Renvoie le nombre de deals réassignés.
 *
 * `ownerId === null` est un NO-OP assumé : lors d'une remise à zéro de
 * portefeuille (contact rendu à la file partagée), mettre `deals.assigned_to`
 * à NULL effacerait l'attribution du chiffre d'affaires — y compris des deals
 * signés. Il n'y a pas de « nouveau propriétaire » à suivre, donc on ne
 * réécrit rien ; l'historique commercial reste attribué à son commercial.
 *
 * `IS DISTINCT FROM` évite de réécrire les deals déjà cohérents (idempotence).
 */
export async function moveDealsToContactOwner(
  database: OwnershipDatabase,
  contactIds: number[],
  ownerId: number | null,
): Promise<number> {
  if (ownerId === null || contactIds.length === 0) return 0;
  const moved = await database
    .update(deals)
    .set({ assignedTo: ownerId })
    .where(and(
      inArray(deals.contactId, contactIds),
      sql`${deals.assignedTo} IS DISTINCT FROM ${ownerId}`,
    ))
    .returning({ id: deals.id });
  return moved.length;
}

// ---------------------------------------------------------------------------
// NORMALISATION DES IDENTIFIANTS DE CONTACT
// ---------------------------------------------------------------------------

/** Chiffres seuls, comme l'expression des index uniques de la migration 0004. */
export function phoneDigits(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\D/g, '');
}

/**
 * Normalise un téléphone pour le stockage à l'import.
 *
 * Objectif : que deux écritures de la MÊME ligne téléphonique produisent la
 * même valeur, sinon l'index unique sur les chiffres ne détecte pas le doublon.
 * Règles (volontairement simples, sans dépendance externe) :
 *   • « 00xx » → « +xx » (préfixe international composé) ;
 *   • numéro suisse national à 10 chiffres commençant par 0 → +41 + 9 chiffres ;
 *   • numéro déjà international (41 + 9 chiffres) → +41… ;
 *   • tout le reste conserve ses chiffres, sans « + » si la valeur locale
 *     commençait par 0 (on ne devine pas le pays).
 *
 * Retourne NULL pour une valeur vide : la colonne reste NULL (les index
 * ignorent explicitement les vides).
 */
export function normalizePhone(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (text === '') return null;

  let digits = phoneDigits(text);
  if (digits === '') return null;
  if (digits.startsWith('00')) digits = digits.slice(2);

  // Suisse : 0NN NNN NN NN → +41NNNNNNNNN (9 chiffres après l'indicatif).
  if (digits.length === 10 && digits.startsWith('0') && /[2-9]/.test(digits[1])) {
    return `+41${digits.slice(1)}`;
  }
  // Déjà au format international suisse.
  if (digits.length === 11 && digits.startsWith('41')) {
    return `+${digits}`;
  }
  // International hors Suisse, ou numéro local non reconnu.
  return digits.startsWith('0') ? digits : `+${digits}`;
}

/**
 * Normalise un e-mail pour le stockage : trim + minuscules, vide → NULL.
 * Même normalisation que l'index `lower(btrim(email))` de la migration 0004.
 */
export function normalizeEmail(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().toLowerCase();
  return text === '' ? null : text;
}