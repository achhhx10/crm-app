/**
 * Onglets d'écran pilotés par l'URL — source unique.
 *
 * Un onglet n'est pas un état local : c'est un paramètre `?tab=` que l'on peut
 * recharger (F5), partager et retrouver avec le bouton Retour. Les quatre
 * écrans à onglets déclarent ici leurs identifiants ; une valeur absente ou
 * inconnue retombe TOUJOURS sur le premier onglet, sans lever d'erreur.
 *
 * Ce module est volontairement PUR (aucun import React ni react-router) :
 * la règle « inconnu → défaut » est testable en Node, sans navigateur.
 */

export const TAB_PARAM = 'tab';

/** Onglets de chaque écran, dans l'ordre d'affichage (premier = défaut). */
export const PAGE_TABS = {
  campaigns: ['overview', 'queue', 'settings'],
  production: ['production', 'payments', 'commissions'],
  manager: ['equipe', 'prospects', 'coaching'],
  coaching: ['calls', 'reviews'],
  users: ['comptes', 'equipes', 'candidats'],
  // MP-2 — le manager voit deux périmètres sur /contacts ; l'agent et l'admin
  // n'utilisent que le premier. Le défaut reste « mes prospects ».
  contacts: ['prospects', 'equipe'],
} as const satisfies Record<string, readonly string[]>;

export type PageTabKey = keyof typeof PAGE_TABS;
export type TabOf<K extends PageTabKey> = (typeof PAGE_TABS)[K][number];

/**
 * Lit l'onglet demandé dans les paramètres de recherche.
 *
 * `params` est volontairement réduit à `get` : la fonction accepte aussi bien
 * un `URLSearchParams` qu'un objet de test. Une valeur vide, inconnue ou
 * d'un autre écran ne peut pas produire d'écran vide : elle retombe sur le
 * défaut de l'écran.
 */
export function readTab<K extends PageTabKey>(
  key: K,
  params: Pick<URLSearchParams, 'get'>,
): TabOf<K> {
  const allowed = PAGE_TABS[key] as readonly string[];
  const fallback = allowed[0] as TabOf<K>;
  const raw = params.get(TAB_PARAM);
  return raw && allowed.includes(raw) ? (raw as TabOf<K>) : fallback;
}

/**
 * Paramètres de recherche avec l'onglet demandé.
 *
 * Les autres paramètres de l'écran sont conservés (filtres, recherche…). Le
 * changement est poussé dans l'historique par `setSearchParams` : le Retour
 * ramène donc l'onglet précédent, pas la page précédente.
 */
export function withTab<K extends PageTabKey>(
  _key: K,
  current: URLSearchParams,
  tab: TabOf<K>,
): URLSearchParams {
  const next = new URLSearchParams(current);
  next.set(TAB_PARAM, tab);
  return next;
}
