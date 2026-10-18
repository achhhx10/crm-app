import { sql, and, type SQL } from 'drizzle-orm';
import { contacts } from '../db/schema.js';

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
 * ATTENTION : ceci est un filtre de LECTURE. Il autorise un rep à voir un
 * prospect non assigné (la file de prospects) — ce qui est voulu — mais la
 * lecture ne dit rien du droit d'ÉCRIRE dessus. Pour ça, voir
 * `canWriteContact` plus bas. Confondre les deux était le défaut.
 */
export function ownedContacts(user: ScopedUser | undefined, userId: number): SQL {
  const ownership = isAdmin(user)
    ? sql`1=1`
    : sql`(${contacts.assignedTo} = ${userId} OR ${contacts.assignedTo} IS NULL)`;
  return and(ownership, sql`${contacts.archivedAt} IS NULL`) as SQL;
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
//   non assigné  lecture : tout le monde (c'est la file)  écriture : réservé à celui qui l'a travaillé*
//   assigné      lecture : l'assigné + admin              écriture : l'assigné + admin
//   archivé      lecture : l'assigné + admin              écriture : personne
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
// - LA FILE PARTAGÉE RESTE OUVRABLE. `assigned_to IS NULL` n'est pas « le
//   prospect de personne » : c'est la file de prospects à traiter. La lecture
//   y reste ouverte à tous, et l'écriture y passe par une revendication
//   implicite : l'appelant a-t-il déjà laissé une trace à SON nom (appel, note
//   ou RDV) ? Si oui, il continue d'utiliser le prospect ; sinon, il doit
//   d'abord le travailler. C'est ce qui ferme « n'importe quel rep peut noyer
//   les 500 prospects de la file » sans casser le travail terrain.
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