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

export type CanonicalRole = 'admin' | 'agent' | 'manager';

/** Forme minimale nécessaire pour décider d'un rôle. */
export interface RoleBearer {
  role?: string | null;
}

/** Libellés affichés, écrits une seule fois. */
export const ROLE_LABELS: Record<CanonicalRole, string> = {
  admin: 'Admin',
  agent: 'Agent',
  manager: 'Manager',
};

/**
 * Réduit n'importe quelle valeur historique au rôle canonique.
 *
 * La règle est identique à `server/middleware/policy.ts::normalizeRole` : seul
 * `admin` est administrateur, tout le reste est un agent. Ne PAS élargir cette
 * fonction à d'autres rôles sans modifier le contrat serveur en même temps.
 */
export function normalizeRole(role: string | null | undefined): CanonicalRole {
  if (role === 'admin') return 'admin';
  if (role === 'manager') return 'manager';
  return 'agent';
}

/** Rôle canonique d'un utilisateur, ou `null` s'il n'y a pas d'utilisateur. */
export function roleOf(user: RoleBearer | null | undefined): CanonicalRole | null {
  return user ? normalizeRole(user.role) : null;
}

/** L'admin est le seul rôle global. */
export function isAdmin(user: RoleBearer | null | undefined): boolean {
  return roleOf(user) === 'admin';
}

/** Manager métier : espace scopé, jamais l'administration globale. */
export function isManager(user: RoleBearer | null | undefined): boolean {
  return roleOf(user) === 'manager';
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
 * Accès au poste d'appel agent (`/phoning`, file de travail).
 *
 * Le cockpit agent est un espace de TRAVAIL : il claim des fiches, démarre des
 * appels et écrit des comptes rendus. Un admin n'y entre donc jamais, même en
 * lecture : il dispose de `/admin/agents/:id` (supervision en lecture seule,
 * auditée). Cette fonction est volontairement STRICTE — l'ancienne règle
 * « tout utilisateur authentifié » laissait l'admin ouvrir un cockpit qui
 * refusait ensuite chaque action, ce qui donnait une navigation incohérente.
 *
 * Les pages de consultation partagées (prospects, pipeline, messagerie…)
 * restent accessibles à l'admin : elles ne sont pas l'espace de travail agent.
 */
export function canAccessAgent(user: RoleBearer | null | undefined): boolean {
  return roleOf(user) === 'agent';
}

/** Accès à l'espace manager (`/manager`). */
export function canAccessManager(user: RoleBearer | null | undefined): boolean {
  return isManager(user);
}

/**
 * Éditeur de revues d'appels (`/coaching`).
 *
 * La revue d'appel est un ACTE DE FORMATION : elle est écrite par
 * l'encadrement (admin global ou manager de périmètre) et lue par l'agent dans
 * son parcours (`/training?tab=retours`). Un agent n'entre donc plus dans
 * l'éditeur — il est redirigé vers ses retours.
 *
 * Les deux rôles n'écrivent pas par les mêmes routes (admin : `/api/coaching`,
 * manager : `/api/manager`, strictement scopé) ; cette fonction ne dit que
 * « cet utilisateur encadre », jamais « il peut modifier n'importe quel
 * appel ». Le serveur reste la barrière.
 */
export function canEditCoaching(user: RoleBearer | null | undefined): boolean {
  const role = roleOf(user);
  return role === 'admin' || role === 'manager';
}

/** Chemin d'accueil d'un rôle. */
export function homePathForRole(role: string | null | undefined): string {
  const canonical = normalizeRole(role);
  if (canonical === 'admin') return ADMIN_HOME_PATH;
  if (canonical === 'manager') return MANAGER_HOME_PATH;
  return '/today';
}

/** Tout utilisateur authentifié, quel que soit son rôle canonique. */
export function canAccessWorkspace(user: RoleBearer | null | undefined): boolean {
  return roleOf(user) !== null;
}

/**
 * Destination d'un utilisateur qui demande l'écran des affaires.
 *
 * Admin, agent et manager y entrent : depuis MP-1, le manager peut tenir un
 * portefeuille personnel et conclure ses propres affaires. L'API des deals
 * applique déjà la portée « non-admin = ses deals », il n'y a donc pas de
 * portefeuille vide à craindre pour lui.
 * Cette fonction est la SEULE décision de destination pour `/pipeline` et
 * `/deals`, afin qu'une redirection de signet ne puisse pas atterrir ailleurs.
 */
export function affairesLandingForRole(_role: string | null | undefined): string {
  return AFFAIRES_PATH;
}

/** L'écran des affaires est ouvert à l'admin, aux agents et aux managers. */
export function canAccessAffaires(user: RoleBearer | null | undefined): boolean {
  const role = roleOf(user);
  return role === 'admin' || role === 'agent' || role === 'manager';
}

/**
 * Groupes repliables de la barre latérale.
 *
 * Le libellé EST la section : la Sidebar n'a pas de seconde table de titres à
 * maintenir. L'ordre des valeurs n'est pas l'ordre d'affichage — celui-ci est
 * donné par l'ordre des entrées dans `NAV_MATRIX` (voir
 * `navigationSectionsForRole`).
 *
 * Admin : trois groupes lisibles, jamais 16 entrées à plat.
 * Agent : la journée, la vente, la formation, l'équipe.
 * Les commentaires restent HORS de l'union : le contrat de test lit les
 * littéraux entre guillemets et ne doit pas confondre une apostrophe de
 * commentaire avec une section.
 */
export type NavSection =
  | 'Piloter'
  | 'Équipe & formation'
  | 'Système'
  | 'Prospection'
  | 'Agir'
  | 'Vendre'
  | 'Apprendre'
  | 'Équipe'
  | 'Mon périmètre';

export interface NavEntry {
  /** Identifiant stable, utilisé par la Sidebar pour choisir l'icône. */
  key: string;
  /** Rôle qui voit cette entrée. */
  role: CanonicalRole;
  /** Section de la barre latérale (regroupement repliable). */
  section: NavSection;
  to: string;
  label: string;
  /**
   * Titre d'écran (en-tête, h1) quand il doit différer du libellé de menu.
   * Par défaut le libellé fait foi : `pageTitleForPath` dérive le titre.
   */
  title?: string;
  /** `NavLink.end` : n'activer l'entrée que sur le chemin exact. */
  end?: boolean;
}

/**
 * CHEMINS PARTAGÉS — une seule source de vérité.
 *
 * Ces trois chemins sont utilisés par la matrice de navigation, par la garde
 * de route et par les écrans (accueil agent, académie). Les dupliquer serait
 * une source de dérive : une entrée de menu et son écran finiraient par
 * pointer ailleurs, et l'agent chercherait son parcours à un endroit qui
 * n'existe plus.
 */
export const AGENT_ACADEMY_PATH = '/training';
/**
 * L'onglet « Mes retours » de Formation.
 *
 * Les revues d'appels publiées ne sont plus un écran agent séparé : elles sont
 * le SECOND onglet de `/training`. Ce chemin est écrit une seule fois afin que
 * l'ancienne URL (`/coaching`), les notifications et les liens internes
 * atterrissent tous au même endroit.
 */
export const TRAINING_PARCOURS_TAB = 'parcours';
export const TRAINING_RETOURS_TAB = 'retours';
export const TRAINING_RETURNS_PATH = `${AGENT_ACADEMY_PATH}?tab=${TRAINING_RETOURS_TAB}`;
/**
 * Éditeur de revues d'appels (`/coaching`) — admin et manager.
 *
 * L'ancien nom est conservé comme alias : des écrans et des tests le lisent
 * encore, et une constante renommée ne doit pas casser un signet.
 */
export const COACHING_PATH = '/coaching';
/** @deprecated Utiliser `COACHING_PATH` (l'éditeur n'est plus un écran agent). */
export const AGENT_COACHING_PATH = COACHING_PATH;
export const AGENT_PHONING_PATH = '/phoning';
/**
 * « Mon suivi » — l'historique PERSONNEL de l'agent (chiffres, tendance,
 * relances, axes de coaching). C'est le pendant « passé » de `/today` : le
 * même chemin est utilisé par la navigation, la route et l'écran pour qu'une
 * entrée de menu ne puisse pas pointer ailleurs que son écran.
 */
export const AGENT_FOLLOWUPS_PATH = '/followups';
/**
 * Accueil de l'admin : le Pilotage.
 *
 * Il n'y a qu'UN accueil d'administration. Le Tableau de bord historique (`/`)
 * faisait doublon avec le Pilotage : ses blocs uniques (origines, objections,
 * diagnostics) vivent désormais dans l'onglet Synthèse, et `/` ne sert plus que
 * de redirection pour les signets.
 */
export const ADMIN_HOME_PATH = '/admin/pilotage';
/** Onglet par défaut du Pilotage : la Synthèse. */
export const ADMIN_HOME_TAB = 'synthese';
/** Cible complète de la redirection `/` pour un admin. */
export const ADMIN_HOME_REDIRECT = `${ADMIN_HOME_PATH}?tab=${ADMIN_HOME_TAB}`;
/** Accueil du rôle manager (scope département/pays). */
export const MANAGER_HOME_PATH = '/manager';
/**
 * ÉCRAN UNIQUE DES AFFAIRES — `/affaires`.
 *
 * Une affaire EST un deal : le module `deals` (montants, signature, lignes de
 * devis) est le seul objet commercial de vérité. `/pipeline` (kanban d'ÉTAPES
 * de prospection) et `/deals` (écran historique, jamais relié au menu) ne sont
 * plus que des redirections pour les signets. Le suivi par étape reste sur la
 * fiche Prospect, où `stage` est déjà éditable.
 */
export const AFFAIRES_PATH = '/affaires';
/** Page canonique de conformité (une seule porte, URL stable). */
export const ADMIN_COMPLIANCE_PATH = '/admin/conformite';
/**
 * File de modération des signalements de messages.
 *
 * Chemin écrit une seule fois : la matrice, la route et les liens internes
 * doivent tous désigner le même écran. Réservé à l'administration.
 */
export const ADMIN_MODERATION_PATH = '/admin/moderation';
/**
 * Attribution de masse des prospects — `/admin/attribution`.
 *
 * Écran admin unique : filtres → aperçu en lecture seule → confirmation →
 * annulation pendant 5 minutes. Réservé à l'administration, comme les routes
 * API `/contacts/bulk-assign/filter*`.
 */
export const ADMIN_ATTRIBUTION_PATH = '/admin/attribution';
/**
 * RÉPARTITION DES PROSPECTS — `/admin/repartition`.
 *
 * Écran de LECTURE SEULE : « quel agent a combien de prospects, et dans
 * quelles villes ? ». Il ne déplace jamais un prospect ; l'attribution de
 * masse garde son propre assistant (`/admin/attribution`). Réservé à
 * l'administration, comme `GET /api/admin/distribution`.
 */
export const ADMIN_DISTRIBUTION_PATH = '/admin/repartition';

/**
 * CONSOLE DE FORMATION DE L'ADMIN — `/admin/formation`.
 *
 * Elle répond à « mon rep a-t-il fini sa formation ? » et donne les actions
 * pour valider, certifier, révoquer — et savoir QUI est bloqué et POURQUOI.
 *
 * C'est le pendant ADMIN de l'académie agent (`/training`) : deux espaces,
 * deux rôles, un seul domaine métier (la certification N1).
 */
export const ADMIN_TRAINING_PATH = '/admin/formation';
/** Socle D20/D21 : après-vente/production et commissions (inactif). */
export const ADMIN_PRODUCTION_PATH = '/admin/production';
/** Catalogue d'offres (P06). */
export const ADMIN_CATALOGUE_PATH = '/admin/catalogue';

/**
 * MATRICE DE NAVIGATION — SOURCE UNIQUE.
 *
 * Une seule liste décrit ce que chaque rôle voit dans la barre latérale. Les
 * routes elles-mêmes gardent leurs propres protections serveur (`requireAdmin`,
 * `requireRole('agent')`) : cette matrice est un contrat d'AFFICHAGE, pas une
 * autorisation. La faire vivre ici évite le scénario historique où l'admin
 * voyait « Prospection » alors que la page et l'API le refusaient.
 *
 * Règles :
 *   - un agent ne voit AUCUNE entrée `/admin/*` ni `/users` ;
 *   - un admin ne voit AUCUNE action agent (phoning, suivi, formation
 *     opérationnelle) ; il voit en revanche la supervision en lecture seule,
 *     qui pointe vers `/admin/live` puis `/admin/agents/:id`.
 */
export const NAV_MATRIX: readonly NavEntry[] = [
  // --- Agent : son espace de travail quotidien, rien d'administratif. -------
  // L'ordre suit la journée de travail et le découpage en sections : ce que
  // je fais maintenant (Agir), ce que je vends (Vendre), ce que j'apprends
  // (Apprendre), puis l'équipe (Messagerie).
  { key: 'agent-today', role: 'agent', section: 'Agir', to: '/today', label: 'Ma journée' },
  { key: 'agent-phoning', role: 'agent', section: 'Agir', to: '/phoning', label: 'Prospection' },
  { key: 'agent-followups', role: 'agent', section: 'Agir', to: AGENT_FOLLOWUPS_PATH, label: 'Relances & suivi' },
  { key: 'agent-contacts', role: 'agent', section: 'Vendre', to: '/contacts', label: 'Mes prospects' },
  // « Affaires » remplace le pipeline d'ÉTAPES : c'est le même objet que les
  // deals (montants, signatures), pas un second suivi parallèle. L'étape de
  // prospection se change sur la fiche prospect.
  //
  // La clé `admin-prospection` est PARTAGÉE avec l'entrée admin : `key` sert
  // uniquement à choisir l'icône dans la Sidebar (GitBranch), et l'ajouter
  // dupliquerait la table d'icônes pour le même écran. Les deux entrées ne
  // sont jamais rendues ensemble (une par rôle).
  { key: 'admin-prospection', role: 'agent', section: 'Vendre', to: AFFAIRES_PATH, label: 'Ventes' },
  // V2 lot 2 : l'entrée « Formation » est le SEUL accès à la formation. La
  // revue d'appel est un acte de formation : les retours publiés sont
  // désormais l'onglet `?tab=retours` de `/training`, pas un écran séparé.
  // L'agent passe ainsi de 7 à 6 entrées d'espace de travail (la messagerie
  // reste une commodité partagée, hors décompte).
  { key: 'agent-training', role: 'agent', section: 'Apprendre', to: AGENT_ACADEMY_PATH, label: 'Formation' },
  { key: 'agent-messages', role: 'agent', section: 'Équipe', to: '/chat', label: 'Messagerie' },

  // --- Manager : espace scopé, pas les réglages globaux. --------------------
  // MP-2 — le manager « player-coach » prospecte son portefeuille personnel.
  // Ce groupe reprend les quatre gestes du quotidien ; il ne remplace pas le
  // groupe « Mon périmètre » (Mon équipe) ni la messagerie.
  //
  // Les clés d'icône sont PARTAGÉES avec l'agent (même écran, même pictogramme),
  // comme `admin-prospection` l'est déjà entre agent et admin. `key` ne sert
  // qu'à choisir l'icône dans la Sidebar : aucune collision d'affichage, les
  // entrées d'un rôle restant uniques.
  { key: 'agent-today', role: 'manager', section: 'Prospection', to: '/today', label: 'Aujourd’hui', end: true },
  { key: 'agent-phoning', role: 'manager', section: 'Prospection', to: AGENT_PHONING_PATH, label: 'Appeler' },
  { key: 'agent-contacts', role: 'manager', section: 'Prospection', to: '/contacts', label: 'Prospects' },
  { key: 'admin-prospection', role: 'manager', section: 'Prospection', to: AFFAIRES_PATH, label: 'Ventes' },

  // `/coaching` n'est plus une entrée de menu : l'éditeur de revues reste
  // accessible par deep link et par l'onglet Coaching de `/manager`. Son
  // titre d'écran vit dans `NON_NAV_TITLES`.
  { key: 'manager-home', role: 'manager', section: 'Mon périmètre', to: MANAGER_HOME_PATH, label: 'Mon équipe', end: true },
  { key: 'manager-messages', role: 'manager', section: 'Équipe', to: '/chat', label: 'Messagerie' },

  // --- Admin : pilotage et supervision, jamais les actions agent. ----------
  // Un seul accueil admin : le Pilotage (onglet Synthèse par défaut). `/
  // n'est plus une entrée de menu : il ne reste qu'une redirection pour les
  // signets. « Ma journée » est la liste personnelle de l'admin.
  //
  // L'audit F2 a ramené les 16 entrées à TROIS groupes lisibles :
  //   1. « Piloter » — ce que l'admin fait au quotidien ;
  //   2. « Équipe & formation » — les personnes et leurs contenus ;
  //   3. « Système » — les réglages et données de référence.
  // Les routes et les clés sont inchangées : seul le rangement bouge.
  // `/coaching` reste un outil d'encadrement hors menu, conservé par deep link.
  { key: 'admin-today', role: 'admin', section: 'Piloter', to: '/today', label: 'Ma journée', end: true },
  { key: 'admin-pilotage', role: 'admin', section: 'Piloter', to: ADMIN_HOME_PATH, label: 'Pilotage' },
  { key: 'admin-supervision', role: 'admin', section: 'Piloter', to: '/admin/live', label: 'Supervision' },
  { key: 'admin-compliance', role: 'admin', section: 'Piloter', to: ADMIN_COMPLIANCE_PATH, label: 'Conformité' },
  // File de signalements de messages : même section que la conformité, car
  // c'est un acte de pilotage (et non une action de l'espace agent).
  { key: 'admin-moderation', role: 'admin', section: 'Piloter', to: ADMIN_MODERATION_PATH, label: 'Modération' },

  { key: 'admin-prospects', role: 'admin', section: 'Piloter', to: '/contacts', label: 'Prospects' },
  // Après « Prospects » : l'attribution est l'action de masse sur le même
  // objet, pas un réglage d'organisation.
  {
    key: 'admin-attribution',
    role: 'admin',
    section: 'Piloter',
    to: ADMIN_ATTRIBUTION_PATH,
    label: 'Attribution',
    title: 'Attribution des prospects',
  },
  // Après « Attribution » : la répartition est la LECTURE qui précède ou suit
  // l'action de masse. Deux écrans distincts, jamais de mutation ici.
  {
    key: 'admin-distribution',
    role: 'admin',
    section: 'Piloter',
    to: ADMIN_DISTRIBUTION_PATH,
    label: 'Répartition',
  },
  // Les lots et les charges : le stock, là où /contacts fait la sélection fine.
  {
    key: 'admin-portfolios',
    role: 'admin',
    section: 'Piloter',
    to: '/admin/portefeuilles',
    label: 'Portefeuilles',
  },
  // La clé historique `admin-prospection` est conservée : elle porte l'icône
  // GitBranch de la barre latérale. Le libellé et la cible, eux, sont ceux de
  // l'écran unique des affaires.
  { key: 'admin-prospection', role: 'admin', section: 'Piloter', to: AFFAIRES_PATH, label: 'Ventes' },
  { key: 'admin-campaigns', role: 'admin', section: 'Piloter', to: '/admin/campaigns', label: 'Campagnes' },

  // V2 lot 2 : « Équipe » (les comptes) et « Formation » (la console N1) sont
  // DEUX entrées distinctes. « Équipe & Formation » promettait une seule
  // page pour deux sujets sans rapport : l'admin ne trouvait ni la gestion
  // des comptes ni la console de certification.
  { key: 'admin-team', role: 'admin', section: 'Équipe & formation', to: '/users', label: 'Équipe' },
  { key: 'admin-training', role: 'admin', section: 'Équipe & formation', to: ADMIN_TRAINING_PATH, label: 'Formation' },
  // P3.2 : la bibliothèque d'argumentaires est le contenu de formation de
  // l'équipe — elle appartient au même groupe que la console N1.
  { key: 'admin-scripts', role: 'admin', section: 'Équipe & formation', to: '/admin/scripts', label: 'Argumentaires' },
  { key: 'admin-messages', role: 'admin', section: 'Équipe & formation', to: '/chat', label: 'Messagerie' },

  // Réglages et données de référence : rarement consultés, donc en bas.
  { key: 'admin-import', role: 'admin', section: 'Système', to: '/import', label: 'Import' },
  { key: 'admin-catalogue', role: 'admin', section: 'Système', to: ADMIN_CATALOGUE_PATH, label: 'Catalogue' },
  // D20/D21 : le socle production/commissions est visible, mais inactif tant
  // que les décisions PENDING ne sont pas tranchées.
  { key: 'admin-production', role: 'admin', section: 'Système', to: ADMIN_PRODUCTION_PATH, label: 'Production & commissions' },
] as const;

/** Entrées de navigation du rôle canonique de l'utilisateur (jamais null). */
export function navigationForRole(user: RoleBearer | null | undefined): NavEntry[] {
  const role = roleOf(user);
  if (role === null) return [];
  return NAV_MATRIX.filter((entry) => entry.role === role);
}

/** Une section de la barre latérale et ses entrées, dans l'ordre d'affichage. */
export interface NavSectionGroup {
  section: NavSection;
  entries: NavEntry[];
}

/**
 * Regroupe les entrées d'un rôle par section.
 *
 * L'ordre des sections est celui de leur PREMIÈRE entrée dans `NAV_MATRIX` :
 * une section n'a pas de table d'ordre séparée à maintenir. Le regroupement
 * est exhaustif et sans doublon (chaque entrée appartient à une seule
 * section), donc l'interface ne peut pas perdre une entrée en la repliant.
 */
export function navigationSectionsForRole(
  user: RoleBearer | null | undefined,
): NavSectionGroup[] {
  const groups = new Map<NavSection, NavEntry[]>();
  for (const entry of navigationForRole(user)) {
    const entries = groups.get(entry.section);
    if (entries) entries.push(entry);
    else groups.set(entry.section, [entry]);
  }
  return Array.from(groups, ([section, entries]) => ({ section, entries }));
}

/**
 * Titres des écrans qui ne sont PAS des entrées de menu.
 *
 * La matrice couvre tout ce qui se clique dans la barre latérale ; ces routes
 * restent accessibles par un lien contextuel (fiche, journal d'appels, mode
 * terrain…). Elles n'ont pas de libellé de menu à réutiliser, donc leur titre
 * vit ici — à côté de la matrice, jamais dupliqué dans le Header.
 */
export const NON_NAV_TITLES: Readonly<Record<string, string>> = {
  '/contacts/:id': 'Fiche prospect',
  // L'éditeur de revues d'appels n'est plus une entrée de menu : c'est un
  // outil d'encadrement conservé par deep link, avec son propre h1.
  '/coaching': 'Revues d’appels',
  '/calls': 'Appels',
  '/referrals': 'Recommandations',
  '/terrain': 'Terrain',
  '/regles-portefeuille': 'Règles de portefeuille',
  '/onboarding/demo': 'Prise en main (démonstration)',
  '/settings': 'Mon compte',
  '/admin/health': 'Santé du service',
  '/admin/agents/:id': 'Vue agent — lecture seule',
};

/** Préfixes dynamiques (`/contacts/42`, `/admin/agents/7`). */
const DYNAMIC_TITLES: ReadonlyArray<readonly [prefix: string, title: string]> = [
  ['/contacts/', NON_NAV_TITLES['/contacts/:id']],
  ['/admin/agents/', NON_NAV_TITLES['/admin/agents/:id']],
];

/** Chemin d'une entrée de matrice, sans d'éventuels paramètres de requête. */
function matrixPath(to: string): string {
  return to.split('?')[0];
}

/**
 * Titre d'écran d'un chemin — la matrice de navigation fait foi.
 *
 * Ordre de résolution :
 *   1. une entrée de NAV_MATRIX ayant ce chemin (`title` puis `label`) ;
 *   2. un titre explicite de route non navigable (`NON_NAV_TITLES`) ;
 *   3. un titre dynamique (`/contacts/:id`, `/admin/agents/:id`) ;
 *   4. `null` : le Header n'affiche aucun h1 plutôt que d'inventer « CRM ».
 *
 * Le Header ne possède donc plus sa propre table : changer un libellé de la
 * matrice met à jour le menu ET l'en-tête, sans dérive possible.
 */
export function pageTitleForPath(pathname: string): string | null {
  const entry = NAV_MATRIX.find((candidate) => matrixPath(candidate.to) === pathname);
  if (entry) return entry.title ?? entry.label;

  const exact = NON_NAV_TITLES[pathname];
  if (exact) return exact;

  for (const [prefix, title] of DYNAMIC_TITLES) {
    if (pathname.startsWith(prefix)) return title;
  }
  return null;
}

/** Libellé humain d'un rôle (« Admin » / « Agent »). */
export function roleLabel(role: string | null | undefined): string {
  return ROLE_LABELS[normalizeRole(role)];
}
