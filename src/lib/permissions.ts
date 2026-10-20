/**
 * Rôles et permissions canoniques (F0.4).
 *
 * Depuis F0.2, le serveur n'écrit plus que deux valeurs : `admin` et `agent`.
 * `demarcheur` reste un ALIAS D'ENTRÉE (jeton émis avant la migration, corps de
 * requête d'anciens clients) : il est toujours lu comme `agent`, jamais renvoyé.
 *
 * Ce module est volontairement PUR : aucune lecture de `localStorage`, aucun
 * import de `api.ts`. C'est la seule façon de pouvoir le tester sans DOM et de
 * garantir qu'une décision d'accès ne dépende pas d'un état de stockage
 * corrompu. Les composants passent l'utilisateur courant en argument.
 */

export type CanonicalRole = 'admin' | 'agent';

/** Forme minimale nécessaire pour décider d'un rôle. */
export interface RoleBearer {
  role?: string | null;
}

/** Libellés affichés, écrits une seule fois. */
export const ROLE_LABELS: Record<CanonicalRole, string> = {
  admin: 'Admin',
  agent: 'Agent',
};

/**
 * Réduit n'importe quelle valeur historique au rôle canonique.
 *
 * La règle est identique à `server/middleware/policy.ts::normalizeRole` : seul
 * `admin` est administrateur, tout le reste est un agent. Ne PAS élargir cette
 * fonction à d'autres rôles sans modifier le contrat serveur en même temps.
 */
export function normalizeRole(role: string | null | undefined): CanonicalRole {
  return role === 'admin' ? 'admin' : 'agent';
}

/** Rôle canonique d'un utilisateur, ou `null` s'il n'y a pas d'utilisateur. */
export function roleOf(user: RoleBearer | null | undefined): CanonicalRole | null {
  return user ? normalizeRole(user.role) : null;
}

/** L'admin est le seul rôle global. */
export function isAdmin(user: RoleBearer | null | undefined): boolean {
  return roleOf(user) === 'admin';
}

/**
 * Accès à l'espace d'administration (`/admin/*`, `/users`, `/import`).
 *
 * Explicite plutôt qu'un `role === 'admin'` dispersé : les gardes de route et
 * les écrans appellent la même fonction, donc une évolution de la règle
 * (délégation, rôle lecture seule…) ne peut pas n'être appliquée qu'à moitié.
 */
export function canAccessAdmin(user: RoleBearer | null | undefined): boolean {
  return isAdmin(user);
}

/**
 * Accès à l'espace de travail (prospects, pipeline, appels…).
 *
 * Tout utilisateur authentifié y a accès : l'admin n'est pas privé des écrans
 * de terrain, il voit simplement un périmètre plus large. Cette fonction
 * répond donc « existe-t-il une session avec un rôle exploitable ? », pas
 * « le rôle est-il exactement agent ».
 */
export function canAccessAgent(user: RoleBearer | null | undefined): boolean {
  return roleOf(user) !== null;
}

/** Libellé humain d'un rôle (« Admin » / « Agent »). */
export function roleLabel(role: string | null | undefined): string {
  return ROLE_LABELS[normalizeRole(role)];
}
