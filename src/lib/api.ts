import { canAccessAdmin, normalizeRole, type CanonicalRole } from './permissions';

// In production (split hosting) set VITE_API_URL to the Railway API URL,
// e.g. https://crm-api.up.railway.app/api. Defaults to same-origin /api.
export const API_BASE = (import.meta.env.VITE_API_URL as string | undefined) || '/api';

export type { CanonicalRole };

/* ------------------------------------------------------------------ *
 * Session : localStorage, un seul point d'écriture
 * ------------------------------------------------------------------ */

/**
 * Clés de session. Elles sont nommées ici et nulle part ailleurs dans le code
 * applicatif : deux orthographes différentes videraient la moitié de la
 * session au premier 401.
 */
export const SESSION_TOKEN_KEY = 'crm_token';
export const SESSION_USER_KEY = 'crm_user';

/**
 * Événement émis après toute purge de session (401, déconnexion).
 *
 * `AuthProvider` l'écoute pour repasser immédiatement en « anonyme ». Sans lui,
 * un composant garderait en mémoire un utilisateur dont le jeton vient d'être
 * effacé, et afficherait des actions qui échouent toutes en 401.
 */
export const SESSION_CLEARED_EVENT = 'crm:session-cleared';

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function getToken(): string | null {
  return storage()?.getItem(SESSION_TOKEN_KEY) ?? null;
}

/** Jeton courant (null si déconnecté). */
export function getSessionToken(): string | null {
  return getToken();
}

/** Écrit le jeton seul — utilisé par le rafraîchissement, qui n'a pas d'user. */
export function setSessionToken(token: string): void {
  storage()?.setItem(SESSION_TOKEN_KEY, token);
}

/** Alerte moteur (P1) — forme alignée sur server/db/schema.ts::alerts. */
export interface AlertRow {
  id: number;
  ruleCode: string;
  contactId: number | null;
  userId: number | null;
  openedAt: string;
  ackedAt: string | null;
  ackedBy: number | null;
  status: string;
  summary: string;
}

/**
 * Erreur d'API portant le statut HTTP.
 *
 * `request()` leva jusqu'ici une `Error` simple : les appelants ne pouvaient
 * afficher que `err.message` et ne pouvaient pas distinguer un 409 (la base a
 * changé sous l'aperçu) d'un 403 d'un 500. Étendre `Error` garde tous les
 * consommateurs existants (`instanceof Error`, `err.message`) inchangés.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly payload: Record<string, unknown> | null;

  constructor(status: number, message: string, payload: Record<string, unknown> | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

/** Événement d'activité temps réel (journal + flux SSE), forme alignée sur server/utils/events.ts. */
export interface LiveEvent {
  id: number;
  kind: string;
  actorUserId: number | null;
  actorName: string | null;
  contactId: number | null;
  dealId: number | null;
  summary: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

/** Présence déclarée d'un rep, telle que l'affiche la supervision live. */
export interface TeamLivePresence {
  status: 'online' | 'pause' | 'off';
  note: string | null;
  since: string | null;
  updatedAt: string | null;
  /** Déclaration plus vieille que 5 minutes : le point est affiché estompé. */
  stale: boolean;
}

/** Appel actuellement en cours (session `dialing` / `in_call` / `wrap_up`). */
export interface TeamLiveCurrentCall {
  id: number;
  state: string;
  contactId: number;
  contactName: string | null;
  queueItemId: number | null;
  campaignId: number | null;
  campaignName: string | null;
  startedAt: string | null;
  connectedAt: string | null;
  disposition: string | null;
}

/** Prise en charge de file active (claim non libéré et non expiré). */
export interface TeamLiveCurrentQueue {
  itemId: number;
  contactId: number;
  contactName: string | null;
  campaignId: number | null;
  campaignName: string | null;
  claimedAt: string;
  expiresAt: string;
}

/** Ligne du tableau « Équipe en direct » (`GET /admin/teams/live`). */
export interface TeamLiveMember {
  userId: number;
  name: string;
  email: string;
  status: 'actif' | 'inactif' | 'hors ligne';
  lastActivityAt: string | null;
  callsToday: number;
  rdvToday: number;
  conversionRate: number;
  dealsOpen: number;
  openAmount: number;
  dealsSigned: number;
  revenue: number;
  overdue: number;
  dueFollowUps: number;
  presence: TeamLivePresence;
  currentCall: TeamLiveCurrentCall | null;
  currentQueue: TeamLiveCurrentQueue | null;
}

/**
 * Compte commercial renvoyé par `GET /auth/users`.
 *
 * `disabledAt` est exposé par l'API : un compte désactivé ne peut plus recevoir
 * de prospects, il faut donc pouvoir l'exclure des sélecteurs côté interface.
 */
export interface TeamUser {
  id: number;
  name: string;
  email: string;
  /** Toujours canonique : `admin` ou `agent` (F0.2). */
  role: CanonicalRole;
  /** Équipe principale (`users.team_id`), null si non affecté. */
  teamId?: number | null;
  /** ISO string, ou null si le compte est actif. */
  disabledAt: string | null;
  /**
   * Nombre de prospects ACTIFS détenus. Sert à annoncer un refus de suppression
   * AVANT le clic : le serveur refuse un compte qui détient encore des
   * prospects actifs, et découvrir ce refus après avoir tapé le nom serait une
   * perte de temps déguisée en garde-fou.
   */
  prospectsActifs?: number;
}

/**
 * Réponse de `POST /auth/users/:id/disable` et `POST /auth/users/:id/enable`.
 *
 * Les deux routes sont idempotentes : rejouer l'action renvoie `success: true`
 * avec `alreadyDisabled` / `alreadyActive` plutôt qu'une erreur, et
 * `alreadyDisabled: true` ne réécrit PAS `disabledAt` (cette date est l'horloge
 * de révocation des sessions, cf. server/middleware/auth.ts).
 */
export interface AccountStateResult {
  success: true;
  /** État ATTEINT après l'appel, pas l'état demandé. */
  disabled: boolean;
  alreadyDisabled?: boolean;
  alreadyActive?: boolean;
  /** Absent quand la course concurrente a été perdue et l'état était déjà atteint. */
  user?: TeamUser;
}

/** Membre d'équipe renvoyé par `GET /auth/teams`. */
export interface TeamMember {
  teamId: number;
  userId: number;
  roleInTeam: CanonicalRole;
  name: string | null;
  email: string | null;
}

/** Équipe renvoyée par `GET /auth/teams` (admin uniquement). */
export interface Team {
  id: number;
  name: string;
  createdAt?: string;
  updatedAt?: string;
  members?: TeamMember[];
}

/* ------------------------------------------------------------------ *
 * Briefs 2.0 — ciblage, bannière, accusés de lecture
 * ------------------------------------------------------------------ */

/** Ligne renvoyée par `GET /briefs` (forme historique + Briefs 2.0). */
export interface BriefRow {
  id: number;
  title: string;
  body: string | null;
  /** Destinataires publiés (null/absent = brief historique « toute l'équipe »). */
  targetUserIds?: number[] | null;
  createdAt: string;
  createdByName: string | null;
  /** Dénominateur des accusés de lecture. */
  targetCount: number;
  /** L'utilisateur courant a-t-il acquitté ce brief ? */
  acked: boolean;
  /** Nombre d'acquittements enregistrés (résumé admin). */
  ackedBy: number;
}

/** Cible d'un brief avec son état d'acquittement. */
export interface BriefReceiptTarget {
  userId: number;
  name: string;
  /** ISO string, ou null tant que la personne n'a pas lu. */
  ackedAt: string | null;
}

/** Réponse de `GET /briefs/:id/receipts` (admin uniquement). */
export interface BriefReceipts {
  brief: { id: number; title: string; targetCount: number };
  targets: BriefReceiptTarget[];
  acked: number;
  pending: number;
}

/** Corps de `POST /briefs` — `teamIds` cible les membres actifs des équipes. */
export interface PublishBriefInput {
  title: string;
  body?: string | null;
  userIds?: number[] | null;
  teamIds?: number[] | null;
}

/**
 * Réponse de `POST /auth/users/:id/reset-password`.
 *
 * `temporaryPassword` n'est présent que lorsque l'admin n'a pas fourni de mot
 * de passe : le serveur en génère un et ne le renvoie qu'UNE fois. Il n'est
 * jamais stocké en clair, donc l'écran doit le montrer immédiatement et
 * prévenir qu'il ne pourra plus être réaffiché.
 */
export interface PasswordResetResult {
  success: true;
  userId: number;
  email: string;
  temporaryPassword?: string;
}

/** Réponse de `POST /auth/users/:id/revoke-sessions`. */
export interface RevokeSessionsResult {
  success: true;
  userId: number;
  sessionsRevoked: true;
}

/** Forme minimale d'un rep, pour filtrer sans dépendre de `TeamUser` complet. */
export interface RepLike {
  id: number;
  name: string;
  disabledAt?: string | null;
}

/**
 * Un compte désactivé ne peut plus se connecter ni recevoir de prospects : il ne
 * doit donc JAMAIS être proposé comme destinataire d'une affectation.
 */
export function isRepActive(rep: RepLike | null | undefined): boolean {
  return !!rep && !rep.disabledAt;
}

/**
 * Destinataires possibles d'une affectation : la roster moins les désactivés.
 *
 * À appliquer à la LECTURE, jamais à la source. `api.auth.users()` renvoie
 * volontairement tout le monde — un rep qui part reste l'auteur de son
 * historique, et l'admin doit pouvoir le voir dans les filtres et le réactiver.
 * C'est au moment de CHOISIR le destinataire qu'on filtre.
 *
 * `disabledAt` est optionnel dans `RepLike` parce que certains sélecteurs
 * recopient le compte dans un type plus pauvre (`ContactTeamMember` =
 * `{ id, name }`) et perdent le champ au passage : le filtre est alors correct
 * mais ne peut rien écarter tant que le type ne propage pas `disabledAt`.
 */
export function assignableReps<T extends RepLike>(reps: T[]): T[] {
  return reps.filter(isRepActive);
}

/**
 * Nom affiché d'un rep dans un CONTEXTE D'HISTORIQUE (filtre par commercial,
 * portefeuille, journal, auteur d'un appel). Un rep désactivé n'est pas effacé
 * de ces listes — il est distingué.
 */
export function repLabel(rep: RepLike): string {
  return isRepActive(rep) ? rep.name : `${rep.name} (désactivé)`;
}

/* ------------------------------------------------------------------ *
 * Règle de visibilité : un rep ne voit QUE son portefeuille
 * ------------------------------------------------------------------ */

/**
 * Règle de portée, en une phrase, écrite ici pour être reprise partout.
 *
 * Un rep ne voit que les prospects qui lui sont affectés. La file partagée
 * (`assigned_to IS NULL`) et les portefeuilles des collègues n'appartiennent
 * qu'à l'admin. Le serveur applique déjà cette règle ; l'interface, elle, doit
 * surtout ne PAS promettre ce qu'elle ne rendra pas.
 *
 * ⚠️ CE TEXTE EST DESTINÉ À L'ADMIN. Il nomme la file partagée, donc il ne
 * doit jamais être rendu à un rep : un rep qui lit « la file partagée est
 * réservée à l'administrateur » cherche une porte d'entrée. Pour un rep, la
 * règle se dit par `VISIBILITY_RULE_REP`, qui ne promet rien d'autre que son
 * propre portefeuille.
 */
export const SHARED_QUEUE_RULE =
  'Un rep ne voit que les prospects qui lui sont affectés. La file partagée et les portefeuilles des collègues sont réservés à l\'administrateur.';

/**
 * La MÊME règle, écrite pour un rep.
 *
 * Elle dit ce que le rep voit — et rien d'autre. Ni la file partagée, ni les
 * portefeuilles des collègues : les nommer n'apporterait rien au rep et
 * commencerait à lui faire chercher un accès qui n'existe pas.
 */
export const VISIBILITY_RULE_REP =
  'Vous ne voyez que les prospects qui vous sont attribués.';

/** Forme minimale de la session écrite par `LoginPage` dans `localStorage`. */
export interface SessionUser {
  id?: number;
  name?: string;
  email?: string;
  /** Canonique : `admin` ou `agent` (les anciens jetons `demarcheur` sont lus `agent`). */
  role?: CanonicalRole;
  /** Équipe principale, null si non affecté. */
  teamId?: number | null;
}

/** Utilisateur renvoyé par `/auth/login`, `/auth/me` et `/auth/users`. */
export interface AuthUser extends SessionUser {
  id: number;
  name: string;
  email: string;
  role: CanonicalRole;
  teamId: number | null;
}

/** Réponse de `POST /auth/login`. */
export interface LoginResult {
  token: string;
  user: AuthUser;
}

/** Réduit l'utilisateur au contrat de session avant de l'écrire. */
function asSessionUser(user: SessionUser): SessionUser {
  return {
    ...user,
    role: normalizeRole(user.role),
    teamId: user.teamId ?? null,
  };
}

/**
 * Session courante.
 *
 * Un seul point de lecture pour le rôle : chaque écran tranchait le même
 * `JSON.parse(localStorage.getItem('crm_user') || '{}').role === 'admin'` à sa
 * façon, et deux écrans ne pouvaient pas garantir la même décision. Une
 * entrée corrompue ne doit pas non plus faire tomber l'écran entier en plein
 * rendu — ici, elle se lit comme « pas d'admin ».
 *
 * Le rôle est NORMALISÉ à la lecture : une session écrite avant F0.2 porte
 * encore `demarcheur`, et aucun écran ne doit avoir à connaître cet alias.
 */
export function currentUser(): SessionUser | null {
  try {
    const raw = storage()?.getItem(SESSION_USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return asSessionUser(parsed as SessionUser);
  } catch {
    return null;
  }
}

/** Enregistre le jeton et l'utilisateur ensemble — jamais l'un sans l'autre. */
export function saveSession(token: string, user: SessionUser): void {
  setSessionToken(token);
  storage()?.setItem(SESSION_USER_KEY, JSON.stringify(asSessionUser(user)));
}

/** Met à jour l'utilisateur stocké (après /me, une édition de profil…). */
export function updateSessionUser(user: SessionUser): void {
  storage()?.setItem(SESSION_USER_KEY, JSON.stringify(asSessionUser(user)));
}

/**
 * Purge la session locale.
 *
 * Ne redirige pas : c'est le rôle de `handleUnauthorized` ou de l'appelant
 * (déconnexion volontaire, qui doit pouvoir afficher son propre écran).
 */
export function purgeSession(): void {
  const s = storage();
  s?.removeItem(SESSION_TOKEN_KEY);
  s?.removeItem(SESSION_USER_KEY);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SESSION_CLEARED_EVENT));
  }
}

function redirectToLogin(): void {
  if (typeof window === 'undefined') return;
  // Déjà sur /login : recharger effacerait le message d'erreur en cours.
  if (window.location.pathname !== '/login') {
    window.location.assign('/login');
  }
}

/**
 * 401 : purger PUIS sortir. Appelé pour toutes les routes protégées, jamais
 * pour `POST /auth/login` (un mauvais mot de passe doit rester sur place).
 */
function handleUnauthorized(): void {
  purgeSession();
  redirectToLogin();
}

/** true = administrateur : seul rôle qui voit la file partagée et les filtres de portefeuille. */
export function isAdminUser(): boolean {
  return canAccessAdmin(currentUser());
}

/**
 * Le terme exact, écrit une seule fois.
 *
 * « Non assignés », « File partagée », « Sans propriétaire », « Personne » : la
 * règle a changé, mais pas le vocabulaire. Ces quatre libellés désignent la
 * MÊME file (`assigned_to IS NULL`). S'ils divergent d'un écran à l'autre, un
 * lecteur ne peut plus savoir de quoi on parle — et l'administrateur, qui doit
 * continuer à la piloter, perd sa repère.
 */
export const SHARED_QUEUE_TERM = 'file partagée';

/** Même terme, en début de phrase / d'option de liste. */
export const SHARED_QUEUE_LABEL = 'File partagée';

/**
 * Valeur du filtre de portefeuille qui désigne la file partagée.
 *
 * Le serveur accepte `unassigned` (et `none`, pour le retirer). Une seule
 * écriture est utilisée côté interface, pour que le libellé affiché et la
 * valeur envoyée ne puissent pas diverger.
 */
export const SHARED_QUEUE_FILTER_VALUE = 'unassigned';

/**
 * La portée, écrite À CÔTÉ d'un compteur.
 *
 * Un nombre seul ne dit pas de quoi il parle : « 15 prospects » se lit comme
 * les quinze premiers d'une liste de 28 000 — exactement la promesse que
 * l'écran ne peut plus tenir. La portée à côté lève le doute, et elle dépend
 * du rôle, puisque les deux rôles ne voient pas la même chose.
 *
 * Le suffixe est rendu tel quel (séparateur compris) : les deux formulations
 * ne commencent pas de la même façon (« dans votre portefeuille » vs « · tous
 * les portefeuilles… »), et c'est le rôle qui décide laquelle s'applique.
 */
export function scopeSuffix(admin: boolean): string {
  return admin
    ? ' · tous les portefeuilles et la file partagée'
    : ' dans votre portefeuille';
}

/**
 * Valeurs acceptées par le filtre de portefeuille (`?assignedTo=`).
 *
 * `unassigned` et `none` sont les deux écritures de la file partagée, et le
 * serveur les traite à l'identique. `me` veut dire MOI pour tout le monde
 * depuis que la portée d'un rep ne déborde plus sur la file : une valeur qui
 * promettait « moi et la file » ne doit pas survivre dans le contrat.
 * Le paramètre reste donc décrit ici, au seul endroit qui connaît le contrat
 * serveur, plutôt que dispersé dans des chaînes littérales de page.
 */
export type OwnerFilterValue = 'all' | 'me' | 'unassigned' | 'none' | (string & {});

/**
 * Filtre de portefeuille, une fois la règle de portée appliquée.
 *
 * Le contrôle est déjà rendu à l'admin seulement : le garder lisible dans
 * l'URL d'un rep n'a aucun sens. Un lien copié, un signet ou une session
 * vieille laisse `?assignedTo=unassigned` dans la barre d'adresse ; sans cette
 * fonction le rep verrait une table vide et un compteur à 0, sans comprendre
 * pourquoi — l'écran proposerait un résultat que l'interface lui-même ne sait
 * plus expliquer.
 *
 * Règle : un filtre que l'écran ne propose plus ne part plus dans la requête.
 */
export function ownerFilterFor(raw: string | null, admin: boolean): OwnerFilterValue {
  return admin ? (raw ?? 'all') : 'all';
}

/**
 * Aperçu (dry-run) d'une affectation en masse par ville — n'écrit rien.
 *
 * Les 13 champs ci-dessous ont été relevés sur la RÉPONSE RÉELLE de
 * `POST /contacts/bulk-assign/preview` (13/13 présents, aux noms exacts). La
 * version précédente n'en déclarait que 5 : les compteurs affichés, mais ni
 * `villesInconnues`, ni `plafond`, ni `depassePlafond`, ni `avertissement`. Le
 * typage ne signalait donc rien alors que le serveur envoyait déjà les quatre
 * derniers — ils étaient simplement invisibles du côté interface.
 */
export interface BulkAssignPreview {
  /** Taille de l'ENSEMBLE D'ÉCRITURE : villes + archives exclues + règle de non-vol, APRÈS quota. */
  total: number;
  /**
   * Périmètre AVANT le quota. `total < disponiblesTotal` signifie que le quota
   * a tronqué la demande — l'écran doit le dire, sinon « 50 » laisse croire
   * que la ville n'offrait que 50 prospects.
   */
  disponiblesTotal: number;
  /** Quota demandé, ou null pour « tout le périmètre ». */
  limite: number | null;
  /** Une ligne par ville demandée, dans l'ordre demandé, villes inconnues comprises. */
  parVille: Array<{
    ville: string;
    /** Lignes réellement écrites pour cette ville (périmètre après non-vol et après quota). */
    nombre: number;
    /** Périmètre de la ville avant quota. */
    disponibles: number;
    sansProprietaire: number;
    dejaAuRepVise: number;
    appartenantAUnAutre: number;
    archivesExclus: number;
  }>;
  sansProprietaire: number;
  dejaAuRepVise: number;
  appartenantAUnAutre: number;
  archivesExclus: number;
  /** Villes demandées absentes de la base. La requête n'est refusée (400) que si TOUTES le sont. */
  villesInconnues: string[];
  /** Destinataire normalisé : null = retour à la file partagée. */
  assignedTo: number | null;
  /** Nom du destinataire, ou null pour la file partagée. */
  assignedToNom: string | null;
  /** Reprendre ou non le portefeuille des collègues. */
  reassign: boolean;
  /** Filtre site effectivement appliqué par le serveur. */
  site: FiltreSite;
  /**
   * Répartition des prospects protégés par la règle de non-vol, par
   * propriétaire. Sert à nommer « chez qui » ils sont, au lieu du vague
   * « un autre commercial » — qui était faux quand le portefeuille était
   * celui du SuperAdmin lui-même.
   */
  parProprietaire: Array<{
    userId: number;
    nom: string | null;
    role: string | null;
    nombre: number;
  }>;
  /** Plafond dur appliqué par le serveur (5 000). */
  plafond: number;
  /** true = l'opération sera refusée en 422. L'interface doit alors bloquer le clic. */
  depassePlafond: boolean;
  /** Message en français à lire avant de confirmer, ou null si tout est conforme. */
  avertissement: string | null;
}

/**
 * Plafond dur d'une affectation en masse, côté serveur.
 *
 * Écrit ici parce que l'interface DOIT bloquer avant l'appel : le serveur
 * répond 422, et un 422 sur cet écran ne se rattrape pas tout seul. La valeur
 * duplique `PLAFOND_AFFECTATION_VILLE` (`server/routes/contacts.ts`) — si elle
 * change là-bas sans changer ici, l'interface proposera un nombre que le
 * serveur refusera, ce qui reste un refus explicite et non une écriture fausse.
 */
export const PLAFOND_AFFECTATION = 5000;

/**
 * Filtre « site internet » de l'affectation.
 *
 * Le serveur s'appuie sur `contacts.site_status` (vocabulaire canonique :
 * `site_fonctionnel` / `pas_de_site`), jamais sur `has_site` qui contient
 * encore des `'non'` hérités d'un ancien vocabulaire.
 */
export type FiltreSite = 'tous' | 'avec' | 'sans';

/** Corps d'application de l'affectation par ville. `confirm: true` est obligatoire. */
export interface BulkAssignCitiesPayload {
  cities: string[];
  /** null = retirer le propriétaire (retour à la file partagée). */
  assignedTo: number | null;
  /** Autorise à prendre les prospects qui appartiennent à un autre rep. */
  reassign: boolean;
  /** Restreint le périmètre aux prospects avec ou sans site. */
  site?: FiltreSite;
  /** Nombre vu à l'aperçu ; le serveur refuse si le nombre réel diffère. */
  expectedCount: number;
  /**
   * Quota : nombre maximum de prospects à attribuer. Absent = tout le
   * périmètre. La sélection est déterministe (villes dans l'ordre demandé, puis
   * `id` croissant), donc deux appels identiques prennent les mêmes lignes.
   */
  limit?: number | null;
  confirm: true;
}

/**
 * Réponse d'application. `PUT /contacts/bulk-assign` sert deux modes depuis la
 * même route, donc la forme dépend de ce qui a été envoyé.
 *
 * Le mode `villes` est celui de l'écran d'affectation : `updated` y est le
 * nombre de lignes RÉELLEMENT écrites, et `changed` le nombre de lignes dont
 * la valeur a changé (les prospects déjà conformes sont écrits mais comptés à
 * part). La version précédente déclarait des champs au hasard (`affected`,
 * `assigned`, `reassigned`, `unassigned`) qu'aucun mode ne renvoie jamais,
 * avec un index `[key: string]: unknown` qui désactivait toute vérification.
 */
export interface BulkAssignResult {
  success: true;
  mode: 'villes';
  /** Taille de l'ensemble d'écriture annoncée par l'aperçu. */
  total: number;
  /** Lignes réellement écrites. */
  updated: number;
  /** Lignes dont la valeur a réellement changé. */
  changed: number;
  assignedTo: number | null;
  assignedToNom: string | null;
  reassign: boolean;
  villes: string[];
  villesInconnues: string[];
  parVille: BulkAssignPreview['parVille'];
  avertissement: string | null;
}

/** Payload d'un JWT, ou null si le jeton est illisible. */
export function parseJwt(token: string): any {
  try {
    // base64url : atob ne le décode pas tel quel, d'où la normalisation.
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(payload));
  } catch {
    return null;
  }
}

/** Expiration d'un jeton en secondes epoch, ou null si inconnue. */
export function tokenExpiresAt(token: string | null = getToken()): number | null {
  if (!token) return null;
  const exp = parseJwt(token)?.exp;
  return typeof exp === 'number' ? exp : null;
}

/** Secondes restantes avant expiration, ou null si le jeton est illisible. */
export function secondsUntilExpiry(token: string | null = getToken()): number | null {
  const exp = tokenExpiresAt(token);
  if (exp === null) return null;
  return exp - Math.floor(Date.now() / 1000);
}

/**
 * Marge de rafraîchissement.
 *
 * On renouvelle 10 minutes avant l'expiration : assez tôt pour qu'un onglet
 * laissé ouvert ne tombe pas en plein formulaire, assez tard pour ne pas
 * solliciter `/auth/refresh` toutes les minutes.
 */
export const REFRESH_SKEW_SECONDS = 600;

let refreshPromise: Promise<string | null> | null = null;

/**
 * Renouvelle le jeton d'accès.
 *
 * - dédoublonné : N requêtes simultanées ne déclenchent qu'un seul POST ;
 * - 401/403 → session purgée et redirection (compte désactivé, session
 *   révoquée, jeton expiré) ;
 * - erreur réseau → on ne purge PAS : l'application reste utilisable hors
 *   ligne avec le jeton courant.
 */
export async function refreshAccessToken(): Promise<string | null> {
  if (refreshPromise) return refreshPromise;

  const token = getToken();
  if (!token) return null;

  refreshPromise = (async () => {
    try {
      const res = await fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data?.token) {
          setSessionToken(data.token);
          return data.token as string;
        }
        return null;
      }
      if (res.status === 401 || res.status === 403) handleUnauthorized();
      return null;
    } catch {
      // Réseau indisponible : le jeton reste valable jusqu'à sa vraie expiration.
      return null;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}

async function refreshTokenIfNeeded(): Promise<void> {
  const remaining = secondsUntilExpiry();
  // Jeton absent ou illisible : rien à rafraîchir, la requête partira sans ou
  // avec l'ancien jeton et le 401 tranchera.
  if (remaining === null) return;
  if (remaining > REFRESH_SKEW_SECONDS) return;
  await refreshAccessToken();
}

interface RequestConfig {
  /**
   * `false` sur les routes où un 401 est une réponse métier et non une fin de
   * session (`POST /auth/login` : mauvais mot de passe). Défaut : true.
   */
  redirectOn401?: boolean;
  /**
   * `true` : un 204 devient `null` au lieu d'un objet vide. La file de travail
   * s'en sert pour distinguer « aucun lead à prendre » d'une réponse métier.
   */
  allowEmpty?: boolean;
}

async function request<T>(path: string, options: RequestInit, config: RequestConfig & { allowEmpty: true }): Promise<T | null>;
async function request<T>(path: string, options?: RequestInit, config?: RequestConfig): Promise<T>;
async function request<T>(
  path: string,
  options: RequestInit = {},
  config: RequestConfig = {},
): Promise<T | null> {
  await refreshTokenIfNeeded();
  const token = getToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  if (res.status === 401 && config.redirectOn401 !== false) {
    handleUnauthorized();
    throw new ApiError(401, 'Session expirée, veuillez vous reconnecter.');
  }

  // 204 n'a pas de corps JSON : `res.json()` échouerait silencieusement et le
  // consommateur croirait à un objet vide. Un `null` explicite est la seule
  // façon de distinguer « rien à prendre » d'un résultat.
  if (res.status === 204) {
    if (config.allowEmpty) return null;
    return {} as T;
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(
      res.status,
      (data as any).error || (res.status === 403 ? 'Accès refusé' : 'Erreur serveur'),
      data && typeof data === 'object' ? (data as Record<string, unknown>) : null,
    );
  }
  return data as T;
}

/** Date du jour au format fichier : opt-outs_2026-10-18.csv */
function fileDate(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Nom de fichier annoncé par Content-Disposition (gère filename* et filename). */
function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      // Encodage invalide : on tente le format simple.
    }
  }
  const simple = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(header);
  const name = (simple?.[1] ?? simple?.[2] ?? '').trim();
  return name || null;
}

/**
 * Télécharge un fichier protégé par le jeton (export CSV).
 * window.open() n'envoie ni en-tête Authorization ni VITE_API_URL : d'où le fetch + blob.
 */
async function downloadProtected(path: string, fallbackName: string): Promise<{ filename: string; size: number }> {
  await refreshTokenIfNeeded();
  const token = getToken();
  const res = await fetch(`${API_BASE}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });

  if (res.status === 401) {
    handleUnauthorized();
    throw new Error('Session expirée, veuillez vous reconnecter.');
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(data?.error || (res.status === 403 ? 'Accès refusé.' : `Erreur serveur (${res.status}).`));
  }
  // Un /api codé en dur côté front renvoie index.html : on le détecte ici.
  const type = res.headers.get('Content-Type') || '';
  if (type.includes('text/html')) {
    throw new Error("Réponse inattendue : l'API n'a pas été atteinte (VITE_API_URL absent ?).");
  }

  const blob = await res.blob();
  if (blob.size === 0) throw new Error('Fichier exporté vide.');

  const filename = filenameFromDisposition(res.headers.get('Content-Disposition')) || fallbackName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Libéré après le clic : sinon le blob fuit en mémoire à chaque export.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { filename, size: blob.size };
}

/**
 * Aperçu de la remise à zéro des portefeuilles des démarcheurs.
 *
 * `horsPerimetre` n'est pas un détail : il rappelle que les portefeuilles tenus
 * par un compte `admin` ne sont PAS vidés. Sans ce rappel, un administrateur
 * pourrait croire avoir tout remis à zéro alors que le plus gros portefeuille
 * — le sien — n'a pas bougé.
 */
export interface PortfolioResetPreview {
  total: number;
  nbDemarcheurs: number;
  parRep: Array<{ userId: number; nom: string; desactive: boolean; nombre: number }>;
  horsPerimetre: {
    total: number;
    parRep: Array<{ userId: number; nom: string; nombre: number }>;
    raison: string;
  };
  definition: string;
}

/* ------------------------------------------------------------------ *
 * File de travail (P1.1) — campagnes, items, quotas, claims
 * ------------------------------------------------------------------ */

export type CampaignStatus = 'draft' | 'active' | 'paused' | 'closed';
export type QueueItemStatus = 'pending' | 'claimed' | 'in_progress' | 'done' | 'skipped';
export type AssignmentStrategy = 'round_robin' | 'scoring' | 'manual';

/** Campagne telle que renvoyée par `GET /api/queue/campaigns/:id`. */
export interface QueueCampaignBase {
  id: number;
  name: string;
  description: string | null;
  status: CampaignStatus;
  startAt: string | null;
  endAt: string | null;
  priority: number;
  scoringConfig: Record<string, unknown>;
  teamId: number | null;
  createdBy: number | null;
  createdAt: string;
  updatedAt: string;
}

/** Campagne enrichie par sa règle de distribution (liste admin). */
export interface QueueCampaign extends QueueCampaignBase {
  strategy: AssignmentStrategy;
  ruleEnabled: boolean;
}

export interface QueueAssignmentRule {
  id: number;
  campaignId: number;
  strategy: AssignmentStrategy;
  config: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface QueueItem {
  id: number;
  campaignId: number;
  contactId: number;
  assignedTo: number | null;
  status: QueueItemStatus;
  priorityScore: number;
  position: number;
  attempts: number;
  dueAt: string | null;
  claimedAt: string | null;
  claimExpiresAt: string | null;
  lastOutcome: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Colonnes de `contacts` utiles aux écrans de file (pas la fiche complète). */
export interface QueueContactSummary {
  id: number;
  businessName: string;
  contactName?: string | null;
  phone?: string | null;
  city?: string | null;
  activity?: string | null;
  source?: string | null;
  googleRating?: number | null;
  googleReviews?: number | null;
  stage?: string | null;
  dnc?: number | boolean | null;
  archivedAt?: string | null;
  mergedInto?: number | null;
}

export interface QueueStats {
  campaignId: number | null;
  total: number;
  pending: number;
  claimed: number;
  inProgress: number;
  done: number;
  skipped: number;
  activeAgents: number;
  activeClaims: number;
  expiredToday: number;
  completedToday: number;
  claimRate: number;
  completionRate: number;
}

export interface QueueCampaignDetail {
  campaign: QueueCampaignBase;
  rule: QueueAssignmentRule | null;
  stats: QueueStats;
}

/** Ligne de `GET /api/queue/campaigns/:id/items`. */
export interface QueueCampaignItem {
  item: QueueItem;
  contact: QueueContactSummary;
}

/**
 * Claim actif de la file. `releasedAt === null` et `expiresAt` dans le futur :
 * la fiche est réservée à l'agent jusqu'à cette échéance.
 */
export interface QueueClaim {
  id: number;
  queueItemId: number;
  userId: number | null;
  claimedAt: string;
  expiresAt: string;
  releasedAt: string | null;
  releaseReason: string | null;
  contactReassigned: boolean;
}

/**
 * Projection agent d'un prospect (P1.5).
 *
 * C'est une LISTE BLANCHE côté serveur : les champs absents (site, source,
 * placeId, données financières) ne sont pas seulement optionnels ici, ils ne
 * sont jamais envoyés. Ne pas élargir ce type côté client sans élargir
 * `server/middleware/fieldPolicy.ts` : le typage ne crée pas la donnée.
 */
export interface AgentCallContact {
  id: number;
  businessName: string;
  phone: string | null;
  email: string | null;
  city: string | null;
  activity: string | null;
  googleRating: number | null;
  googleReviews: number | null;
  stage: string | null;
  language: string | null;
  notes: string | null;
  assignedTo: number | null;
  lastCallAt: string | null;
  nextStepAt: string | null;
  dnc: number | boolean | null;
}

/** 200 de `GET /api/queue/next` (claim atomique). */
export interface QueueNextResult {
  item: QueueItem;
  contact: AgentCallContact;
  campaign: QueueCampaignBase;
  claim: QueueClaim;
}

/** Ligne de `GET /api/queue/mine` : travail déjà réservé par l'agent. */
export interface AgentClaim {
  claim: QueueClaim;
  item: QueueItem;
  contact: AgentCallContact;
  campaign: QueueCampaignBase;
}

/* ------------------------------------------------------------------ *
 * Sessions d'appel (P1.2) — le serveur est seul juge de la durée
 * ------------------------------------------------------------------ */

export const CALL_DISPOSITIONS = [
  'pas_decroche',
  'messagerie',
  'pas_interesse',
  'interesse',
  'rdv_obtenu',
  'refus',
  'a_rappeler',
  'numero_invalide',
] as const;

export type CallDisposition = (typeof CALL_DISPOSITIONS)[number];

export type CallSessionState = 'idle' | 'dialing' | 'in_call' | 'wrap_up' | 'ended';

/** Ligne `call_sessions` telle que renvoyée par l'API. */
export interface CallSessionRow {
  id: number;
  contactId: number;
  userId: number | null;
  queueItemId: number | null;
  campaignId: number | null;
  state: CallSessionState;
  /** ISO : origine du chrono de sonnerie. */
  startedAt: string | null;
  /** ISO : origine du chrono de conversation. */
  connectedAt: string | null;
  endedAt: string | null;
  /** Calculé PAR LE SERVEUR (`ended_at - connected_at`), jamais envoyé par le client. */
  durationSeconds: number | null;
  disposition: CallDisposition | null;
  objection: string | null;
  notes: string | null;
  nextStep: string | null;
  nextStepAt: string | null;
  clientRef: string | null;
  retryScheduledAt: string | null;
  slaBreachedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StartCallSessionInput {
  contactId?: number | null;
  queueItemId?: number | null;
  campaignId?: number | null;
  /** Idempotence : rejouer le même démarrage rend la même session. */
  clientRef?: string | null;
}

export interface StartCallSessionResult {
  session: CallSessionRow;
  contact: { id: number; businessName: string | null };
  replayed: boolean;
}

/**
 * Corps de `POST /api/calls/sessions/:id/end`.
 *
 * `duration` n'existe volontairement pas : le serveur la calcule et toute
 * valeur envoyée serait ignorée. Le type l'interdit plutôt que de laisser un
 * écran croire qu'il peut la fournir.
 */
export interface EndCallSessionInput {
  disposition: CallDisposition;
  objection?: string | null;
  notes?: string | null;
  nextStep?: string | null;
  /** `YYYY-MM-DD` (journée entière) ou ISO avec offset. */
  nextStepAt?: string | null;
}

export interface EndCallSessionResult {
  session: CallSessionRow;
  call: {
    id: number;
    contactId: number | null;
    userId: number | null;
    date: string | null;
    duration: number | null;
    result: string;
    attemptNo: number;
    nextStep: string | null;
    nextStepAt: string | null;
  };
  attemptNo: number;
  retryAt: string | null;
  replayed: boolean;
  queueCompleted: boolean;
}

/* ------------------------------------------------------------------ *
 * Chat interne (P2.1)
 * ------------------------------------------------------------------ */

/** Périmètre d'un canal : général, équipe, administration. */
export type ChatChannelKind = 'general' | 'team' | 'admin';

/** Membre d'un canal — alimente l'autocomplétion `@`. */
export interface ChatMember {
  id: number;
  name: string;
  role: string;
}

/**
 * Canal tel que renvoyé par `GET /api/chat/channels`.
 *
 * `unread` est calculé par le serveur (`chat_reads.last_read_at`), jamais par
 * le client : deux onglets ouverts ne peuvent pas se contredire.
 */
export interface ChatChannel {
  id: number;
  slug: string;
  name: string;
  kind: ChatChannelKind;
  teamId: number | null;
  createdAt: string | null;
  unread: number;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  members: ChatMember[];
}

export interface ChatMessage {
  id: number;
  channelId: number;
  authorId: number | null;
  authorName: string | null;
  body: string;
  mentions: number[];
  createdAt: string;
}

export interface ChatUnreadChannel {
  channelId: number;
  slug: string;
  name: string;
  unread: number;
}

export interface ChatUnreadSummary {
  total: number;
  channels: ChatUnreadChannel[];
}

export interface ChatMessagesPage {
  messages: ChatMessage[];
  hasMore: boolean;
}

/* ------------------------------------------------------------------ *
 * KPI personnels (P1.5)
 * ------------------------------------------------------------------ */

export const KPI_PERIODS = ['today', 'week', 'month'] as const;
export type KpiPeriod = (typeof KPI_PERIODS)[number];

export interface PersonalKpis {
  period: KpiPeriod;
  calls: number;
  connected: number;
  conversations: number;
  rdv: number;
  deals: number;
  conversionRate: number;
  dueFollowUps: number;
  avgDurationSeconds: number;
}

export interface PersonalKpiSummary {
  user: AuthUser;
  presence: { status: string; note: string | null; since: string | null; updatedAt: string | null };
  kpis: Record<KpiPeriod, PersonalKpis>;
}

/* ------------------------------------------------------------------ *
 * Conversion par campagne (P3.1) — admin uniquement
 * ------------------------------------------------------------------ */

export interface AdminCampaignConversion {
  id: number;
  name: string;
  status: string;
  leads: number;
  calls: number;
  connected: number;
  rdv: number;
  deals: number;
  revenue: number;
  /** Taux bornés 0..1, calculés CÔTÉ SERVEUR (jamais recalculés par l'écran). */
  callToRdv: number;
  rdvToDeal: number;
  conversion: number;
  avgDurationSeconds: number;
}

export interface AdminConversionReport {
  period: { from: string; to: string };
  totals: {
    campaigns: number;
    leads: number;
    calls: number;
    connected: number;
    rdv: number;
    deals: number;
    revenue: number;
    callToRdv: number;
    rdvToDeal: number;
  };
  campaigns: AdminCampaignConversion[];
}

/* ------------------------------------------------------------------ *
 * Coaching 1.0 — revues d'appels (P3.3)
 * ------------------------------------------------------------------ */

export type CoachingReviewStatus = 'draft' | 'published';

/** Revue résumée attachée à un appel dans la file admin. */
export interface CoachingCallReviewRef {
  id: number;
  score: number;
  status: CoachingReviewStatus;
}

export interface CoachingCall {
  id: number;
  contactId: number | null;
  contactName: string | null;
  agentId: number | null;
  agentName: string | null;
  result: string;
  duration: number | null;
  /** Note libre de l'appel : réservée à l'admin, `null` côté agent. */
  notes: string | null;
  date: string | null;
  campaignName: string | null;
  review: CoachingCallReviewRef | null;
}

export interface CoachingCallList {
  period: { from: string; to: string };
  calls: CoachingCall[];
}

export interface CoachingReview {
  id: number;
  callId: number;
  agentId: number | null;
  agentName: string | null;
  reviewerId: number | null;
  reviewerName: string | null;
  score: number;
  strengths: string | null;
  improvements: string | null;
  tags: string[];
  status: CoachingReviewStatus;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  call: {
    id: number;
    date: string | null;
    result: string;
    duration: number | null;
    notes: string | null;
    contactId: number | null;
    contactName: string | null;
    campaignName: string | null;
  };
}

export interface CoachingReviewList {
  period: { from: string; to: string };
  reviews: CoachingReview[];
}

export interface CoachingAdminSummary {
  role: 'admin';
  period: { from: string; to: string };
  reviewedCalls: number;
  averageScore: number;
  drafts: number;
  published: number;
  pendingCalls: number;
}

export interface CoachingAgentSummary {
  role: 'agent';
  period: { from: string; to: string };
  publishedCount: number;
  averageScore: number;
  latestScore: number | null;
  latestPublishedAt: string | null;
}

export type CoachingSummary = CoachingAdminSummary | CoachingAgentSummary;

export interface CoachingReviewInput {
  callId: number;
  score: number;
  strengths?: string | null;
  improvements?: string | null;
  tags?: string[];
  publish?: boolean;
}

export interface CoachingReviewUpdateInput {
  score?: number;
  strengths?: string | null;
  improvements?: string | null;
  tags?: string[];
  publish?: boolean;
}

export interface QueueQuota {
  id: number;
  userId: number;
  campaignId: number | null;
  dailyCalls: number | null;
  dailyRdv: number | null;
  maxConcurrent: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface QueueEnqueueResult {
  added: number;
  skipped: number;
  total: number;
  campaignId: number;
}

export interface QueueDistributionResult {
  strategy: AssignmentStrategy;
  assigned: number;
  agents: Array<{ userId: number; name: string; assigned: number; capacity: number | null }>;
  reason?: 'manual' | 'no_agents' | 'no_items';
}

/**
 * Filtres d'ajout en masse. Ils sont volontairement identiques au contrat de
 * `POST /api/queue/campaigns/:id/contacts` : l'aperçu et l'écriture ne peuvent
 * pas diverger sur les champs acceptés.
 */
export interface QueueContactFilters {
  city?: string;
  activity?: string;
  source?: string;
  minRating?: number;
  maxRating?: number;
  search?: string;
  hasSite?: string;
  stage?: string;
  onlyUnassigned?: boolean;
}

export interface QueueContactPreview {
  /** Nombre de prospects éligibles trouvés (plafonné à la fenêtre scannée). */
  total: number;
  /** Nombre de fiches réellement lues pour produire ce total. */
  scanned: number;
  /** false si la base dépasse la fenêtre d'aperçu : le total est un minimum. */
  complete: boolean;
  /** Total non filtré par la source (utile pour expliquer le plafond). */
  eligibleTotal: number;
}

export interface CampaignInput {
  name: string;
  description?: string | null;
  status?: CampaignStatus;
  startAt?: string | null;
  endAt?: string | null;
  priority?: number;
  scoringConfig?: Record<string, unknown> | null;
  teamId?: number | null;
  strategy?: AssignmentStrategy;
}

/**
 * Aperçu de l'ajout en masse.
 *
 * LIMITE CONNUE : `GET /contacts` ne filtre pas encore par `source` (le
 * contrat d'ajout, lui, le fait) et n'exclut pas les fiches fusionnées. On lit
 * donc des pages de 500 fiches et on applique ces deux règles côté client. Le
 * serveur applique déjà ville / activité / note et exclut archivés et opt-out,
 * exactement comme l'ajout. L'aperçu est exact tant que la base tient dans
 * `maxScan` ; au-delà, `complete=false` et l'écran annonce un minimum.
 */
async function previewQueueContacts(
  filters: QueueContactFilters,
  options: { maxScan?: number } = {},
): Promise<QueueContactPreview> {
  const maxScan = Math.max(1, options.maxScan ?? 5_000);
  const base = new URLSearchParams();
  if (filters.city?.trim()) base.set('city', filters.city.trim());
  if (filters.activity?.trim()) base.set('activity', filters.activity.trim());
  if (typeof filters.minRating === 'number' && Number.isFinite(filters.minRating)) {
    base.set('minRating', String(filters.minRating));
  }
  if (filters.search?.trim()) base.set('search', filters.search.trim());
  if (filters.hasSite?.trim()) base.set('hasSite', filters.hasSite.trim());
  if (filters.stage?.trim()) base.set('stage', filters.stage.trim());
  if (filters.onlyUnassigned) base.set('assignedTo', 'unassigned');

  const wantedSource = filters.source?.trim().toLowerCase() ?? '';
  const pageSize = 500;
  let page = 1;
  let scanned = 0;
  let matched = 0;
  let eligibleTotal = 0;

  while (scanned < maxScan) {
    const params = new URLSearchParams(base);
    params.set('limit', String(pageSize));
    params.set('page', String(page));
    const res = await request<{ contacts: Array<QueueContactSummary & { mergedInto?: number | null }>; total: number }>(
      `/contacts?${params.toString()}`,
    );
    const rows = res.contacts ?? [];
    eligibleTotal = Number(res.total ?? 0);
    if (rows.length === 0) break;
    scanned += rows.length;
    for (const row of rows) {
      // Même éligibilité que le service d'ajout : ni fusionné, ni (déjà filtré
      // par le serveur) archivé / opt-out.
      if (row.mergedInto) continue;
      if (wantedSource && (row.source ?? '').toLowerCase() !== wantedSource) continue;
      matched += 1;
    }
    if (scanned >= eligibleTotal) break;
    page += 1;
  }

  return {
    total: matched,
    scanned,
    complete: scanned >= eligibleTotal,
    eligibleTotal,
  };
}

/* ------------------------------------------------------------------ *
 * Scripts 2.0 — bibliothèque admin + poste d'appel
 * ------------------------------------------------------------------ */

export const SCRIPT_KINDS = ['appel', 'relance', 'rdv', 'objection'] as const;
export type ScriptKind = (typeof SCRIPT_KINDS)[number];

export const SCRIPT_KIND_LABELS: Record<ScriptKind, string> = {
  appel: 'Ouverture',
  relance: 'Relance',
  rdv: 'Prise de RDV',
  objection: 'Objection',
};

/**
 * Ligne de `GET /api/scripts`.
 *
 * `active` est un BOOLEAN PostgreSQL (la colonne l'a toujours été) ; `stage` et
 * `objection` sont nullables depuis Scripts 2.0. `stage = null` signifie
 * « tous les stades » et `objection = null` un script qui ne traite aucune
 * objection.
 */
export interface ScriptRow {
  id: number;
  language: string;
  kind: ScriptKind | string;
  title: string;
  body: string;
  position: number;
  active: boolean;
  stage: string | null;
  objection: string | null;
  updatedBy?: number | null;
  updatedAt?: string | null;
  createdAt?: string | null;
}

export interface ScriptListFilters {
  language?: string;
  kind?: string;
  stage?: string;
  objection?: string;
  /**
   * Réservé à l'administrateur : le serveur ignore le paramètre pour un agent
   * (il ne reçoit jamais l'inactif). L'écran admin l'envoie toujours.
   */
  includeInactive?: boolean;
}

export interface ScriptInput {
  language: string;
  kind: ScriptKind | string;
  title: string;
  body: string;
  position?: number;
  active?: boolean;
  stage?: string | null;
  objection?: string | null;
}

function scriptQuery(params: ScriptListFilters): string {
  const q = new URLSearchParams();
  if (params.language) q.set('language', params.language);
  if (params.kind) q.set('kind', params.kind);
  if (params.stage) q.set('stage', params.stage);
  if (params.objection) q.set('objection', params.objection);
  if (params.includeInactive) q.set('includeInactive', '1');
  return q.toString();
}

function fetchScripts(params: ScriptListFilters = {}) {
  const s = scriptQuery(params);
  return request<{ scripts: ScriptRow[] }>(`/scripts${s ? '?' + s : ''}`);
}

// ---------------------------------------------------------------------------
// Import asynchrone (P4.1) — contrat de `src/pages/ImportPage.tsx`
// ---------------------------------------------------------------------------

export type ImportJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface ImportJobError {
  /** Position 1-based dans les données du fichier. */
  line: number;
  businessName: string;
  reason: string;
}

/**
 * Job tel que renvoyé par l'API. `filePath` n'existe volontairement pas :
 * le serveur ne l'expose jamais.
 */
export interface ImportJob {
  id: number;
  userId: number | null;
  filename: string;
  status: ImportJobStatus;
  totalRows: number;
  processedRows: number;
  imported: number;
  skipped: number;
  errorCount: number;
  errorsTruncated: boolean;
  error: string | null;
  attempts: number;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  /** Présent sur `api.import.job(id)` uniquement (100 max). */
  errors?: ImportJobError[];
}

export interface ImportJobList {
  jobs: ImportJob[];
}

export interface ImportJobResponse {
  job: ImportJob;
}

export interface ImportErrorsCsv {
  filename: string;
  size: number;
  /** Vrai quand le serveur a coupé le rapport à 100 erreurs. */
  truncated: boolean;
}

/** État d'un worker tel qu'exposé par le cockpit admin (aucune donnée métier). */
export interface ObservabilityWorkerSummary {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
  lastError: string | null;
  lastResult: Record<string, number | string | boolean | null> | null;
}

/**
 * Réponse de `GET /api/admin/observability`.
 *
 * `queue` et `imports` sont `null` quand la base est indisponible : le cockpit
 * doit rester lisible pendant l'incident qu'il documente. Aucun champ ne porte
 * de DSN, de chemin d'import, de contenu prospect ou de secret.
 */
export interface ObservabilitySnapshot {
  version: string;
  uptime: number;
  timestamp: string;
  node: string;
  pid: number;
  memory: { rssBytes: number };
  db: {
    ok: boolean;
    latencyMs: number | null;
    pool: { total: number; idle: number; waiting: number };
  };
  eventBus: {
    mode: 'memoire' | 'pg';
    channel: string;
    listening: boolean;
    counters: Record<string, number>;
  };
  workers: {
    expiry: ObservabilityWorkerSummary;
    cadence: ObservabilityWorkerSummary;
    import: ObservabilityWorkerSummary;
  };
  queue: {
    pending: number;
    claimed: number;
    inProgress: number;
    done: number;
    activeClaims: number;
    dueFollowUps: number;
  } | null;
  imports: {
    queued: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
  } | null;
  sse: { connections: number };
}

export const api = {
  /** Cockpit admin : santé DB, bus, workers, file, imports et connexions SSE. */
  observability: () => request<ObservabilitySnapshot>('/admin/observability'),

  // ---- Terrain (P5) ----
  /** Charge utile compacte pour l'usage hors-ligne (1 requête groupée). */
  fieldBootstrap: () =>
    request<{
      generatedAt: string;
      items: Array<{ kind: string; contactId: number; businessName: string | null; city: string | null; phone: string | null; priority: number; label: string; ageDays: number | null; link: string }>;
      done: { calls: number; rdv: number };
      scripts: Array<{ id: number; language: string; kind: string; title: string; body: string; position: number; stage?: string | null; objection?: string | null }>;
      meetings: Array<{ id: number; at: string; mode: string; address: string | null; status: string; contactId: number | null; businessName: string | null; city: string | null }>;
    }>('/field/bootstrap'),
  /**
   * Bibliothèque d'argumentaires.
   *
   * `api.scripts(filtres)` reste appelable pour la page Terrain (contrat
   * historique) ; les méthodes nommées servent l'écran admin et le poste.
   */
  scripts: Object.assign(fetchScripts, {
    list: fetchScripts,
    create: (data: ScriptInput) =>
      request<ScriptRow>('/scripts', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: number, data: Partial<ScriptInput>) =>
      request<ScriptRow>(`/scripts/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    remove: (id: number) =>
      request<{ ok: true }>(`/scripts/${id}`, { method: 'DELETE' }),
  }),
  createScript: (data: ScriptInput) =>
    request<ScriptRow>('/scripts', { method: 'POST', body: JSON.stringify(data) }),
  updateScript: (id: number, data: Partial<ScriptInput>) =>
    request<ScriptRow>(`/scripts/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  agenda: (params: { from?: string; to?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.from) q.set('from', params.from);
    if (params.to) q.set('to', params.to);
    const s = q.toString();
    return request<{
      meetings: Array<{ id: number; at: string; mode: string; address: string | null; notes: string | null; status: string; contactId: number | null; businessName: string | null; city: string | null; phone: string | null; latitude: number | null; longitude: number | null }>;
      from: string; to: string;
    }>(`/agenda${s ? '?' + s : ''}`);
  },
  createQuote: (data: { dealId?: number | null; contactId?: number | null; label?: string | null; amount?: number | null; expiresInDays?: number }) =>
    request<{ id: number; token: string; url: string; expiresAt: string; views: number }>('/quotes', {
      method: 'POST', body: JSON.stringify({ expiresInDays: 30, ...data }),
    }),
  quotes: () => request<{ quotes: Array<{ id: number; token: string; label: string; amount: number | null; expiresAt: string; views: number; createdAt: string; businessName: string | null }> }>('/quotes'),
  quoteViews: (id: number) =>
    request<{ views: Array<{ viewedAt: string }> }>(`/quotes/${id}/views`),

  // ---- Campagnes & file de travail (P1.1) ----
  /**
   * File de prospection. Toutes les méthodes admin sont protégées côté serveur
   * par `requireAdmin` : la page `/admin/campaigns` n'est qu'un confort.
   */
  queue: {
    /**
     * Tire et CLAIME atomiquement la prochaine fiche de l'agent.
     *
     * `null` = 204 « rien à prendre » (file vide, distribution manuelle, quota
     * atteint). Ce n'est pas une erreur : le poste d'appel affiche un état vide
     * et propose de réessayer, jamais un écran rouge.
     */
    next: (params: { campaignId?: number; ttlSeconds?: number } = {}) => {
      const q = new URLSearchParams();
      if (typeof params.campaignId === 'number') q.set('campaignId', String(params.campaignId));
      if (typeof params.ttlSeconds === 'number') q.set('ttlSeconds', String(params.ttlSeconds));
      const s = q.toString();
      return request<QueueNextResult>(`/queue/next${s ? '?' + s : ''}`, {}, { allowEmpty: true });
    },
    /** Fiches déjà réservées par l'agent (travail en cours, non expiré). */
    mine: () => request<{ claims: AgentClaim[] }>('/queue/mine'),
    /** Prise en charge explicite d'une fiche réservée / distribuée en manuel. */
    claim: (itemId: number) =>
      request<QueueNextResult>(`/queue/${itemId}/claim`, { method: 'POST' }),
    /** Passer une fiche : elle sort de la campagne (admin seul peut la rouvrir). */
    skip: (itemId: number) =>
      request<{ ok: true; item: QueueItem }>(`/queue/${itemId}/skip`, { method: 'POST' }),
    campaigns: (params: { status?: CampaignStatus; includeClosed?: boolean } = {}) => {
      const q = new URLSearchParams();
      if (params.status) q.set('status', params.status);
      if (params.includeClosed) q.set('includeClosed', 'true');
      const s = q.toString();
      return request<{ campaigns: QueueCampaign[] }>(`/queue/campaigns${s ? '?' + s : ''}`);
    },
    campaign: (id: number) => request<QueueCampaignDetail>(`/queue/campaigns/${id}`),
    createCampaign: (data: CampaignInput) =>
      request<{ campaign: QueueCampaignBase; rule: QueueAssignmentRule }>('/queue/campaigns', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    updateCampaign: (id: number, data: Omit<Partial<CampaignInput>, 'strategy'>) =>
      request<{ campaign: QueueCampaignBase }>(`/queue/campaigns/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),
    deleteCampaign: (id: number) =>
      request<{ ok: true }>(`/queue/campaigns/${id}`, { method: 'DELETE' }),
    /** `pause` | `resume` | `close` — routes dédiées du serveur. */
    setCampaignStatus: (id: number, action: 'pause' | 'resume' | 'close') =>
      request<{ campaign: QueueCampaignBase }>(`/queue/campaigns/${id}/${action}`, { method: 'POST' }),
    setStrategy: (id: number, strategy: AssignmentStrategy, enabled = true) =>
      request<{ rule: QueueAssignmentRule }>(`/queue/campaigns/${id}/rules`, {
        method: 'PUT',
        body: JSON.stringify({ strategy, enabled }),
      }),
    /** Ajout en masse par filtres (ou `contactIds` explicites). */
    enqueue: (
      id: number,
      data: { filters?: QueueContactFilters; contactIds?: number[]; limit?: number },
    ) =>
      request<QueueEnqueueResult>(`/queue/campaigns/${id}/contacts`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    distribute: (id: number, limit?: number) =>
      request<QueueDistributionResult>(`/queue/campaigns/${id}/distribute`, {
        method: 'POST',
        body: JSON.stringify(limit === undefined ? {} : { limit }),
      }),
    reorder: (id: number, itemIds: number[]) =>
      request<{ reordered: number }>(`/queue/campaigns/${id}/reorder`, {
        method: 'POST',
        body: JSON.stringify({ itemIds }),
      }),
    items: (
      id: number,
      params: {
        status?: QueueItemStatus;
        assignedTo?: number | null;
        order?: 'position' | 'score' | 'recent';
        limit?: number;
        offset?: number;
      } = {},
    ) => {
      const q = new URLSearchParams();
      if (params.status) q.set('status', params.status);
      if (params.assignedTo === null) q.set('assignedTo', 'null');
      else if (typeof params.assignedTo === 'number') q.set('assignedTo', String(params.assignedTo));
      if (params.order) q.set('order', params.order);
      if (params.limit !== undefined) q.set('limit', String(params.limit));
      if (params.offset !== undefined) q.set('offset', String(params.offset));
      const s = q.toString();
      return request<{ items: QueueCampaignItem[]; total: number }>(
        `/queue/campaigns/${id}/items${s ? '?' + s : ''}`,
      );
    },
    stats: (campaignId?: number | null) => {
      const q = typeof campaignId === 'number' ? `?campaignId=${campaignId}` : '';
      return request<QueueStats>(`/queue/stats${q}`);
    },
    reassign: (itemId: number, assignedTo: number | null) =>
      request<{ item: QueueItem }>(`/queue/items/${itemId}`, {
        method: 'PATCH',
        body: JSON.stringify({ assignedTo }),
      }),
    /** Libération par un admin : le claim actif est refermé, l'item repart en file. */
    release: (itemId: number) =>
      request<{ ok: true; item: QueueItem }>(`/queue/${itemId}/release`, { method: 'POST' }),
    quotas: () => request<{ quotas: QueueQuota[] }>('/queue/quotas'),
    upsertQuota: (
      userId: number,
      data: {
        campaignId?: number | null;
        dailyCalls?: number | null;
        dailyRdv?: number | null;
        maxConcurrent?: number | null;
      },
    ) =>
      request<{ quota: QueueQuota }>(`/queue/quotas/${userId}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    deleteQuota: (quotaId: number) =>
      request<{ ok: true }>(`/queue/quotas/${quotaId}`, { method: 'DELETE' }),
    previewContacts: previewQueueContacts,
  },

  // ---- Chat interne (P2.1) ----
  /**
   * Canaux accessibles + non-lu + dernier message + membres.
   * Le serveur applique le périmètre : un agent ne reçoit jamais le canal
   * d'une autre équipe, même si l'identifiant est deviné.
   */
  chat: {
    channels: () => request<{ channels: ChatChannel[] }>('/chat/channels'),
    /** Pagination par curseur : `before` = plus petit id déjà affiché. */
    messages: (channelId: number, params: { before?: number; limit?: number } = {}) => {
      const q = new URLSearchParams();
      if (typeof params.before === 'number' && params.before > 0) q.set('before', String(params.before));
      if (typeof params.limit === 'number' && params.limit > 0) q.set('limit', String(params.limit));
      const s = q.toString();
      return request<ChatMessagesPage>(`/chat/channels/${channelId}/messages${s ? `?${s}` : ''}`);
    },
    send: (channelId: number, data: { body: string; mentions?: number[] }) =>
      request<{ message: ChatMessage }>(`/chat/channels/${channelId}/messages`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    markRead: (channelId: number) =>
      request<{ channelId: number; lastReadAt: string; unread: number }>(
        `/chat/channels/${channelId}/read`,
        { method: 'POST' },
      ),
    unread: () => request<ChatUnreadSummary>('/chat/unread'),
  },

  // ---- Sessions d'appel (P1.2) ----
  /**
   * Cycle start → connect → end. Les transitions sont refusées en 409 par le
   * serveur ; l'interface ne fait que refléter l'état renvoyé. Aucune durée
   * n'est envoyée : le serveur la calcule à partir de `connectedAt`/`endedAt`.
   */
  callSessions: {
    start: (data: StartCallSessionInput) =>
      request<StartCallSessionResult>('/calls/sessions/start', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    connect: (id: number) =>
      request<{ session: CallSessionRow; replayed: boolean }>(`/calls/sessions/${id}/connect`, {
        method: 'POST',
      }),
    end: (id: number, data: EndCallSessionInput) =>
      request<EndCallSessionResult>(`/calls/sessions/${id}/end`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    /** Annulation sans compte rendu (fausse manip, mauvais numéro). */
    cancel: (id: number, reason?: string | null) =>
      request<{ session: CallSessionRow; replayed: boolean }>(`/calls/sessions/${id}/cancel`, {
        method: 'POST',
        body: JSON.stringify(reason ? { reason } : {}),
      }),
    get: (id: number) => request<{ session: CallSessionRow }>(`/calls/sessions/${id}`),
    list: (params: { contactId?: number; userId?: number; limit?: number; offset?: number } = {}) => {
      const q = new URLSearchParams();
      if (typeof params.contactId === 'number') q.set('contactId', String(params.contactId));
      if (typeof params.userId === 'number') q.set('userId', String(params.userId));
      if (typeof params.limit === 'number') q.set('limit', String(params.limit));
      if (typeof params.offset === 'number') q.set('offset', String(params.offset));
      const s = q.toString();
      return request<{ sessions: CallSessionRow[] }>(`/calls/sessions${s ? '?' + s : ''}`);
    },
  },

  // ---- KPI personnels (P1.5) ----
  me: {
    /** Une période à la fois — contrat P1.5 `{ period, calls, connected, … }`. */
    kpis: (period: KpiPeriod = 'today') =>
      request<PersonalKpis>(`/me/kpis?period=${period}`),
    /** Les trois périodes en un appel (en-tête du poste d'appel). */
    summary: () => request<PersonalKpiSummary>('/me/summary'),
  },

  // ---- Pilotage & qualité (P4) ----
  dataQuality: () =>
    request<{
      duplicates: {
        total: number;
        byKind: { phone: number; email: number; placeId: number; name: number };
        groups: Array<{ key: string; count: number; ids: number[]; sample: string | null }>;
      };
      missing: { phone: number; email: number; city: number; unassigned: number };
      undeterminedLanguage: number;
      staleNotes: number;
      generatedAt: string;
    }>('/admin/data-quality'),
  mergeContact: (contactId: number, survivorId: number) =>
    request<{ ok: boolean; inherited: string[] }>('/admin/data-quality/merge', {
      method: 'POST', body: JSON.stringify({ contactId, survivorId }),
    }),
  forecast: () =>
    request<{
      totals: { openAmount: number; openDeals: number; scenarios: { low: number; central: number; high: number } };
      byStage: Array<{ stage: string; count: number; amount: number; probability: number; weighted: number }>;
      byRep: Array<{ userId: number; name: string; deals: number; amount: number; weighted: number }>;
      probabilities: Array<{ stage: string; probability: number }>;
    }>('/admin/forecast'),
  setProbabilities: (probabilities: Array<{ stage: string; probability: number }>) =>
    request<any>('/admin/forecast/probabilities', { method: 'PUT', body: JSON.stringify({ probabilities }) }),
  /**
   * Conversion par campagne (P3.1) — admin uniquement.
   *
   * `from`/`to` sont des dates ISO inclusives. Omises, le serveur applique le
   * mois courant ; il valide l'ordre et la durée (≤ 366 jours) et répond 400
   * plutôt que de renvoyer une autre période que celle demandée.
   */
  adminConversionCampaigns: (params: { from?: string; to?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.from) q.set('from', params.from);
    if (params.to) q.set('to', params.to);
    const s = q.toString();
    return request<AdminConversionReport>(`/admin/conversion/campaigns${s ? '?' + s : ''}`);
  },

  /**
   * COACHING 1.0 (P3.3).
   *
   * Le serveur applique l'isolation : `/calls` est admin uniquement, et
   * `/reviews` ne renvoie à un agent que SES revues publiées. L'écran n'est
   * jamais la barrière de sécurité.
   */
  coaching: {
    calls: (params: { from?: string; to?: string; agentId?: number; limit?: number } = {}) => {
      const q = new URLSearchParams();
      if (params.from) q.set('from', params.from);
      if (params.to) q.set('to', params.to);
      if (typeof params.agentId === 'number') q.set('agentId', String(params.agentId));
      if (typeof params.limit === 'number') q.set('limit', String(params.limit));
      const s = q.toString();
      return request<CoachingCallList>(`/coaching/calls${s ? '?' + s : ''}`);
    },
    reviews: (params: {
      from?: string;
      to?: string;
      agentId?: number;
      status?: CoachingReviewStatus;
    } = {}) => {
      const q = new URLSearchParams();
      if (params.from) q.set('from', params.from);
      if (params.to) q.set('to', params.to);
      if (typeof params.agentId === 'number') q.set('agentId', String(params.agentId));
      if (params.status) q.set('status', params.status);
      const s = q.toString();
      return request<CoachingReviewList>(`/coaching/reviews${s ? '?' + s : ''}`);
    },
    summary: (params: { from?: string; to?: string } = {}) => {
      const q = new URLSearchParams();
      if (params.from) q.set('from', params.from);
      if (params.to) q.set('to', params.to);
      const s = q.toString();
      return request<CoachingSummary>(`/coaching/summary${s ? '?' + s : ''}`);
    },
    review: (id: number) => request<CoachingReview>(`/coaching/reviews/${id}`),
    createReview: (data: CoachingReviewInput) =>
      request<CoachingReview>('/coaching/reviews', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    updateReview: (id: number, data: CoachingReviewUpdateInput) =>
      request<CoachingReview>(`/coaching/reviews/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
  },
  targetsBoard: () =>
    request<{
      periodStart: string;
      rows: Array<{
        userId: number; name: string;
        target: { calls: number; rdv: number; deals: number; revenue: number } | null;
        progress: { calls: number; rdv: number; deals: number; revenue: number };
        gapPercent: number | null;
      }>;
    }>('/admin/targets/board'),
  setTarget: (userId: number, periodStart: string, target: { calls: number; rdv: number; deals: number; revenue: number }) =>
    request<any>('/admin/targets', { method: 'POST', body: JSON.stringify({ userId, periodStart, ...target }) }),
  auditLog: (entity?: string) =>
    request<{ audit: Array<{ id: number; entity: string; entityId: number | null; action: string; actorUserId: number | null; actorName: string | null; createdAt: string }> }>(
      `/admin/audit${entity ? `?entity=${encodeURIComponent(entity)}` : ''}`),
  retentionPreview: () =>
    request<{ events: number; audit: number; eventsDays: number; auditDays: number }>('/admin/retention/preview'),
  retentionPurge: (body: { confirm: true; eventsDays?: number; auditDays?: number }) =>
    request<{ eventsDeleted: number; auditDeleted: number }>('/admin/retention/purge', {
      method: 'POST', body: JSON.stringify(body),
    }),
  /**
   * Conformité par prospect (RGPD) — admin uniquement.
   *
   * `exportContact` passe par `downloadProtected` : le fetch porte le jeton
   * Bearer et lit le nom de fichier du `Content-Disposition`, comme les exports
   * CSV existants. `anonymizeContact` exige un `confirm: true` LITTÉRAL côté
   * client : le serveur refuse toute autre valeur, une suppression
   * irréversible ne doit pas partir d'un booléen approximatif.
   */
  compliance: {
    exportContact: (id: number) =>
      downloadProtected(`/admin/compliance/contacts/${id}/export`, `prospect-${id}-rgpd.json`),
    anonymizeContact: (id: number, body: { confirm: true; reason: string }) =>
      request<{
        alreadyAnonymized: boolean;
        contact: {
          id: number;
          businessName: string;
          stage: string | null;
          source: string | null;
          dnc: number | null;
          dncReason: string | null;
          archivedAt: string | null;
          anonymizedAt: string | null;
        };
        counts: Record<string, number>;
      }>(`/admin/compliance/contacts/${id}/anonymize`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
  },
  /** Preuves d'opt-out RGPD (LOPD) — télécharge le CSV, renvoie son nom de fichier. */
  exportOptoutsCsv: () =>
    downloadProtected('/admin/compliance/optouts.csv', `opt-outs_${fileDate()}.csv`),
  /** Journal d'audit complet — télécharge le CSV, renvoie son nom de fichier. */
  exportAuditCsv: () =>
    downloadProtected('/admin/audit.csv', `audit_${fileDate()}.csv`),

  // ---- Boucle de communication (P3) ----
  requests: (status = 'open') =>
    request<{ requests: Array<{ id: number; contactId: number | null; contactName: string | null; reasonCode: string; message: string | null; status: string; answer: string | null; openedAt: string; answeredAt: string | null; requestedByName: string | null }> }>(
      `/requests?status=${status}`),
  openRequest: (data: { contactId?: number | null; reasonCode: string; message?: string | null }) =>
    request<any>('/requests', { method: 'POST', body: JSON.stringify(data) }),
  answerRequest: (id: number, answer: string) =>
    request<any>(`/requests/${id}/answer`, { method: 'POST', body: JSON.stringify({ answer }) }),
  closeRequest: (id: number) => request<any>(`/requests/${id}/close`, { method: 'POST' }),
  briefs: (pending = false) =>
    request<{ briefs: BriefRow[] }>(`/briefs${pending ? '?pending=1' : ''}`),
  /** Compteur de briefs non acquittés (badge / bannière). */
  briefsUnread: () => request<{ count: number }>('/briefs/unread'),
  publishBrief: (data: PublishBriefInput) =>
    request<any>('/briefs', { method: 'POST', body: JSON.stringify(data) }),
  ackBrief: (id: number) => request<any>(`/briefs/${id}/ack`, { method: 'POST' }),
  /** Accusés de lecture d'un brief — admin uniquement. */
  briefReceipts: (id: number) => request<BriefReceipts>(`/briefs/${id}/receipts`),
  notifications: (unreadOnly = false) =>
    request<{ notifications: Array<{ id: number; kind: string; severity: string; title: string; body: string | null; link: string | null; readAt: string | null; createdAt: string }>; unread: number }>(
      `/notifications${unreadOnly ? '?unread=1' : ''}`),
  readNotification: (id: number) => request<any>(`/notifications/${id}/read`, { method: 'POST' }),
  digestPreview: () => request<{ html: string }>('/admin/digest/preview', { method: 'POST' }),
  digestSend: () => request<{ queued: number; dedupeKey: string }>('/admin/digest/send', { method: 'POST' }),
  outbox: () => request<{ outbox: Array<{ id: number; toEmail: string; subject: string; status: string; attempts: number; lastError: string | null; createdAt: string }> }>('/admin/outbox'),

  // ---- Espace du rep (P2) ----
  today: () =>
    request<{
      items: Array<{
        kind: 'rdv' | 'relance' | 'devis' | 'lead';
        contactId: number; businessName: string | null; city: string | null; phone: string | null;
        priority: number; label: string; ageDays: number | null; link: string;
      }>;
      done: { calls: number; rdv: number };
      remaining: number;
      generatedAt: string;
    }>('/me/today'),
  presence: () => request<{ status: string; note: string | null }>('/me/presence'),
  setPresence: (status: 'online' | 'pause' | 'off', note?: string | null) =>
    request<any>('/me/presence', { method: 'POST', body: JSON.stringify({ status, note: note ?? null }) }),
  myMeetings: (from?: string) =>
    request<{ meetings: Array<{ id: number; at: string; mode: string; address: string | null; notes: string | null; status: string; contactId: number | null; businessName: string | null; city: string | null; phone: string | null }> }>(
      `/me/meetings${from ? `?from=${encodeURIComponent(from)}` : ''}`),
  setMeetingStatus: (id: number, status: string) =>
    request<any>(`/me/meetings/${id}`, { method: 'PUT', body: JSON.stringify({ status }) }),
  myTarget: () =>
    request<{
      periodStart: string;
      target: { calls: number; rdv: number; deals: number; revenue: number } | null;
      progress: { calls: number; rdv: number; deals: number; revenue: number };
    }>('/me/target'),
  scheduleMeeting: (contactId: number, data: { at: string; mode?: string; address?: string | null; notes?: string | null }) =>
    request<any>(`/contacts/${contactId}/meetings`, { method: 'POST', body: JSON.stringify(data) }),
  contactMeetings: (contactId: number) =>
    request<{ meetings: Array<{ id: number; at: string; mode: string; address: string | null; notes: string | null; status: string; userId: number | null; userName: string | null }> }>(
      `/contacts/${contactId}/meetings`),
  contactNotes: (contactId: number) =>
    request<{ notes: Array<{ id: number; body: string; tags: string[]; createdAt: string; authorId: number | null; authorName: string | null }> }>(
      `/contacts/${contactId}/notes`),
  addContactNote: (contactId: number, body: string, tags: string[] = []) =>
    request<any>(`/contacts/${contactId}/notes`, { method: 'POST', body: JSON.stringify({ body, tags }) }),

  // ---- Poste de commandement (admin) ----
  teamsLive: () =>
    request<{ members: TeamLiveMember[]; generatedAt: string }>('/teams/live'),
  adminAlerts: (status = 'open') => request<{ alerts: AlertRow[] }>(`/admin/alerts?status=${status}`),
  ackAlert: (id: number) => request<AlertRow>(`/admin/alerts/${id}/ack`, { method: 'POST' }),
  alertRules: () => request<{ rules: Array<{ code: string; label: string; severity: string; enabled: number }> }>('/admin/alerts/rules'),
  toggleAlertRule: (code: string, enabled: boolean) =>
    request<any>(`/admin/alerts/rules/${code}`, { method: 'PUT', body: JSON.stringify({ enabled }) }),
  evaluateAlerts: () =>
    request<{ created: number; byRule: Record<string, number> }>('/admin/alerts/evaluate', { method: 'POST' }),
  /** Jeton court pour le flux SSE (EventSource ne porte pas d'en-têtes). */
  streamToken: () => request<{ token: string; expiresIn: number }>('/auth/stream-token', { method: 'POST' }),
  /** Repli polling / chargement initial du fil. `after` => lecture ascendante (curseur). */
  activity: (params: { after?: number; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.after) q.set('after', String(params.after));
    if (params.limit) q.set('limit', String(params.limit));
    const s = q.toString();
    return request<{ events: LiveEvent[]; cursor: number }>(`/activity${s ? '?' + s : ''}`);
  },
  auth: {
    /**
     * Connexion.
     *
     * `redirectOn401: false` est essentiel : un mauvais mot de passe est un
     * 401 MÉTIER, pas une fin de session. Sans cette option, la page login se
     * rechargeait et l'utilisateur ne voyait jamais « Email ou mot de passe
     * incorrect ».
     */
    login: (email: string, password: string) =>
      request<LoginResult>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      }, { redirectOn401: false }),
    register: (name: string, email: string, password: string, role?: CanonicalRole | string) =>
      request<AuthUser>('/auth/register', {
        method: 'POST',
        body: JSON.stringify({ name, email, password, role }),
      }),
    /** Force un rafraîchissement (timer de session, « rester connecté »). */
    refresh: () => refreshAccessToken(),
    me: () => request<AuthUser>('/auth/me'),
    /**
     * Roster complète, comptes DÉSACTIVÉS COMPRIS — c'est voulu : un rep qui
     * part reste l'auteur de son historique, et l'admin doit pouvoir le voir et
     * le réactiver.
     *
     * Deux usages, donc deux traitements, à choisir explicitement :
     *   - contexte d'HISTORIQUE (filtre par commercial, portefeuille, journal) :
     *     garder la liste entière et distinguer via `repLabel()` ;
     *   - contexte d'AFFECTATION (destinataire d'un prospect) : passer par
     *     `assignableReps()`, sinon on propose un compte qui ne peut rien recevoir.
     */
    users: () => request<TeamUser[]>('/auth/users'),
    /**
     * Création d'un compte.
     *
     * `POST /auth/register` n'accepte pas `teamId` : l'affectation d'équipe
     * passe par `PUT /auth/users/:id`, qui est la seule route à valider
     * l'existence de l'équipe. On enchaîne donc les deux appels ici pour que
     * l'écran n'ait qu'une action à déclencher — et pour qu'on ne puisse pas
     * créer un compte « à moitié affecté » en oubliant le second.
     */
    createUser: async (data: {
      name: string;
      email: string;
      password: string;
      role: CanonicalRole | string;
      teamId?: number | null;
    }) => {
      const created = await request<AuthUser>('/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          name: data.name,
          email: data.email,
          password: data.password,
          role: data.role,
        }),
      });
      if (data.teamId === undefined || data.teamId === null) return created;
      return request<AuthUser>(`/auth/users/${created.id}`, {
        method: 'PUT',
        body: JSON.stringify({ teamId: data.teamId }),
      });
    },
    updateUser: (
      id: number,
      data: { name?: string; email?: string; role?: CanonicalRole | string; password?: string; teamId?: number | null },
    ) =>
      request<AuthUser>(`/auth/users/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    /**
     * DÉSACTIVER un compte — la suppression physique n'existe plus.
     *
     * Le compte reste dans la base : ses appels, notes, rendez-vous et son
     * portefeuille restent rattachés à lui, et la session est coupée
     * immédiatement. L'opération est réversible via `enableUser`.
     */
    disableUser: (id: number) =>
      request<AccountStateResult>(`/auth/users/${id}/disable`, { method: 'POST' }),
    /** RÉACTIVER un compte : son portefeuille historique redevient actif à l'identique. */
    enableUser: (id: number) =>
      request<AccountStateResult>(`/auth/users/${id}/enable`, { method: 'POST' }),
    /**
     * SUPPRIMER DÉFINITIVEMENT un compte.
     *
     * Irréversible. Le serveur refuse si le compte détient encore des prospects
     * actifs, s'il est administrateur, ou si `confirmName` ne correspond pas au
     * nom exact — le nom est demandé pour qu'un clic réflexe ne suffise pas.
     *
     * L'HISTORIQUE SURVIT : les notes restent signées, le journal garde le nom,
     * les appels, rendez-vous et changements d'étape aussi. C'est la condition
     * qui rend cette action acceptable, pas un détail d'implémentation.
     */
    purgeUser: (id: number, confirmName: string) =>
      request<{ success: true; deletedId: number; nom: string; preserved: { notes: number; auditLines: number } }>(
        `/auth/users/${id}/purge`,
        { method: 'POST', body: JSON.stringify({ confirm: true, confirmName }) },
      ),
    /**
     * RÉINITIALISER un mot de passe (admin).
     *
     * Sans `password`, le serveur génère un mot de passe temporaire et le
     * renvoie UNE SEULE FOIS. Dans les deux cas, `token_version` est incrémenté :
     * toutes les sessions du compte tombent immédiatement.
     */
    resetUserPassword: (id: number, password?: string) =>
      request<PasswordResetResult>(`/auth/users/${id}/reset-password`, {
        method: 'POST',
        body: JSON.stringify(password ? { password } : {}),
      }),
    /**
     * RÉVOQUER les sessions (admin), sans changer le mot de passe : le
     * titulaire peut se reconnecter, mais les jetons déjà émis cessent de valoir.
     */
    revokeUserSessions: (id: number) =>
      request<RevokeSessionsResult>(`/auth/users/${id}/revoke-sessions`, { method: 'POST' }),
    updateMe: (data: { name?: string; currentPassword?: string; newPassword?: string }) =>
      request<AuthUser & { token?: string }>('/auth/me', { method: 'PUT', body: JSON.stringify(data) }),

    // ---- Équipes (admin) ----
    teams: () => request<Team[]>('/auth/teams'),
    createTeam: (name: string) =>
      request<Team>('/auth/teams', { method: 'POST', body: JSON.stringify({ name }) }),
    updateTeam: (id: number, name: string) =>
      request<Team>(`/auth/teams/${id}`, { method: 'PUT', body: JSON.stringify({ name }) }),
    deleteTeam: (id: number) =>
      request<{ success: true; deletedId: number }>(`/auth/teams/${id}`, { method: 'DELETE' }),
    addTeamMember: (teamId: number, userId: number, roleInTeam: CanonicalRole = 'agent') =>
      request<TeamMember>(`/auth/teams/${teamId}/members`, {
        method: 'POST',
        body: JSON.stringify({ userId, roleInTeam }),
      }),
    removeTeamMember: (teamId: number, userId: number) =>
      request<{ success: true; teamId: number; userId: number }>(
        `/auth/teams/${teamId}/members/${userId}`,
        { method: 'DELETE' },
      ),
  },

  contacts: {
    list: (params?: Record<string, string>) => {
      const query = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<{ contacts: any[]; total: number }>(`/contacts${query}`);
    },
    activities: () => request<string[]>('/contacts/activities'),
    cities: () => request<string[]>('/contacts/cities'),
    /**
     * Taille du PORTEFEUILLE de l'appelant : le nombre de prospects de son
     * périmètre, sans aucun filtre.
     *
     * Sert à distinguer deux vides qu'il ne faut surtout pas confondre :
     * « je n'ai aucun prospect » (un rep qui n'a encore rien reçu) et « mes
     * filtres ne rendent rien » (un rep qui en a, mais que la vue courante
     * cache). Le second se corrige en retirant un filtre ; le premier non.
     *
     * `limit=1` : on ne veut qu'un nombre, pas les lignes. Le serveur
     * applique déjà la règle de portée — un rep ne reçoit que son
     * portefeuille, l'admin reçoit tout.
     */
    portfolioSize: () => request<{ contacts: any[]; total: number }>('/contacts?limit=1'),
    pipeline: (includeTerminal?: boolean) =>
      request<{ buckets: Record<string, { total: number; cards: any[] }>; total: number }>(
        `/contacts/pipeline${includeTerminal ? '?includeTerminal=1' : ''}`,
      ),
    get: (id: number) => request<any>(`/contacts/${id}`),
    history: (id: number) =>
      request<Array<{ id: number; fromStage: string | null; toStage: string; changedBy: number | null; changedByName: string | null; createdAt: string }>>(`/contacts/${id}/history`),
    create: (data: any) => request<any>('/contacts', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: number, data: any) => request<any>(`/contacts/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    bulkStage: (ids: number[], stage: string) =>
      request<any>('/contacts/bulk-stage', { method: 'PUT', body: JSON.stringify({ ids, stage }) }),
    bulkAssign: (ids: number[], assignedTo: number | null) =>
      request<any>('/contacts/bulk-assign', { method: 'PUT', body: JSON.stringify({ ids, assignedTo }) }),
    /**
     * Aperçu d'une affectation par ville. N'écrit rien : sert à afficher le
     * nombre exact qui sera confirmé, et à révéler `appartenantAUnAutre`.
     *
     * `reassign` fait partie de l'aperçu, et pas seulement de l'écriture :
     * sans lui, cocher la case ne rafraîchirait pas le nombre affiché, qui
     * resterait celui du périmètre protégé.
     */
    bulkAssignCitiesPreview: (params: {
      cities: string[];
      assignedTo: number | null;
      limit?: number | null;
      reassign?: boolean;
      site?: FiltreSite;
    }) =>
      request<BulkAssignPreview>('/contacts/bulk-assign/preview', {
        method: 'POST',
        body: JSON.stringify({
          cities: params.cities,
          assignedTo: params.assignedTo,
          limit: params.limit ?? null,
          reassign: params.reassign === true,
          site: params.site ?? 'tous',
        }),
      }),
    /** Application de l'affectation par ville, après confirmation explicite. */
    bulkAssignCities: (payload: BulkAssignCitiesPayload) =>
      request<BulkAssignResult>('/contacts/bulk-assign', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    bulkArchive: (ids: number[]) =>
      request<any>('/contacts/bulk-archive', { method: 'PUT', body: JSON.stringify({ ids }) }),
    /** Aperçu (lecture seule) de la remise à zéro des portefeuilles des démarcheurs. */
    portfolioResetPreview: () =>
      request<PortfolioResetPreview>('/contacts/portfolio-reset/preview', { method: 'POST' }),
    /** Remise à zéro. `expectedCount` est le `total` de l'aperçu. */
    portfolioReset: (expectedCount: number) =>
      request<{ success: true; total: number; updated: number; changed: number; avertissement: string | null }>(
        '/contacts/portfolio-reset',
        { method: 'PUT', body: JSON.stringify({ confirm: true, expectedCount }) },
      ),    archive: (id: number) =>
      request<any>(`/contacts/${id}/archive`, { method: 'POST' }),
    restore: (id: number) =>
      request<any>(`/contacts/${id}/restore`, { method: 'POST' }),
    exportCsv: (params?: Record<string, string>) => {
      const query = params ? '?' + new URLSearchParams(params).toString() : '';
      const token = getToken();
      return fetch(`${API_BASE}/contacts/export${query}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
    },
  },

  calls: {
    list: (params?: Record<string, string>) => {
      const query = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<{ calls: any[]; total: number }>(`/calls${query}`);
    },
    byContact: (contactId: number) => request<any[]>(`/calls/contact/${contactId}`),
    due: () => request<{ due: number; overdue: number; items: any[] }>('/calls/due'),
    dueCount: () => request<{ total: number; overdue: number }>('/calls/due-count'),
    stats: (params?: Record<string, string>) => {
      const q = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<any>(`/calls/stats${q}`);
    },
    create: (data: any) => request<any>('/calls', { method: 'POST', body: JSON.stringify(data) }),
  },

  deals: {
    list: (params?: Record<string, string>) => {
      const query = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<{ deals: any[]; total: number; page: number; limit: number }>(`/deals${query}`);
    },
    stats: (params?: Record<string, string>) => {
      const q = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<any>(`/deals/stats${q}`);
    },
    create: (data: any) => request<any>('/deals', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: number, data: any) => request<any>(`/deals/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    delete: (id: number) => request<any>(`/deals/${id}`, { method: 'DELETE' }),
  },

  referrals: {
    list: (params?: Record<string, string>) => {
      const query = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<{ referrals: any[]; total: number; page: number; limit: number }>(`/referrals${query}`);
    },
    byContact: (contactId: number) => request<any>(`/referrals/contact/${contactId}`),
    stats: () => request<any>('/referrals/stats'),
    create: (data: any) => request<any>('/referrals', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: number, data: any) => request<any>(`/referrals/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    delete: (id: number) => request<any>(`/referrals/${id}`, { method: 'DELETE' }),
  },

  dashboard: {
    summary: (params?: Record<string, string>) => {
      const q = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<any>(`/dashboard/summary${q}`);
    },
    pipeline: () => request<any>('/dashboard/pipeline'),
    performance: (params?: Record<string, string>) => {
      const q = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<any>(`/dashboard/performance${q}`);
    },
    activity: (params?: Record<string, string>) => {
      const q = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<any>(`/dashboard/activity${q}`);
    },
    objections: (params?: Record<string, string>) => {
      const q = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<any>(`/dashboard/objections${q}`);
    },
    kpis: (params?: Record<string, string>) => {
      const q = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<any>(`/dashboard/kpis${q}`);
    },
    funnel: (params?: Record<string, string>) => {
      const q = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<any>(`/dashboard/funnel${q}`);
    },
    actions: () => request<any>('/dashboard/actions'),
    diagnostics: (params?: Record<string, string>) => {
      const q = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<any>(`/dashboard/diagnostics${q}`);
    },
    sources: (params?: Record<string, string>) => {
      const q = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<any>(`/dashboard/sources${q}`);
    },
  },

  import: {
    excel: (formData: FormData) => {
      const token = getToken();
      return fetch(`${API_BASE}/import/excel`, {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: formData,
      }).then(async (res) => {
        if (res.status === 401) {
          handleUnauthorized();
          throw new Error('Non autorisé');
        }
        if (!res.ok) {
          const data = await res.json().catch(() => ({ error: 'Erreur serveur' }));
          throw new Error(data.error || 'Erreur serveur');
        }
        return res.json();
      });
    },
    importWithProgress: (formData: FormData, onProgress: (percent: number) => void) => {
      return new Promise<any>((resolve, reject) => {
        const token = getToken();
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${API_BASE}/import/excel`);
        if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
        
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) {
            onProgress(Math.round((e.loaded / e.total) * 100));
          }
        };
        
        xhr.onload = () => {
          if (xhr.status === 401) {
            handleUnauthorized();
            reject(new Error('Non autorisé'));
            return;
          }
          try {
            const data = JSON.parse(xhr.responseText);
            if (xhr.status >= 200 && xhr.status < 300) {
              resolve(data);
            } else {
              reject(new Error(data.error || 'Erreur serveur'));
            }
          } catch {
            reject(new Error('Erreur serveur'));
          }
        };
        
        xhr.onerror = () => reject(new Error('Erreur réseau'));
        xhr.send(formData);
      });
    },

    // ---- Import asynchrone avec reprise (P4.1) -------------------------
    /**
     * Crée un job d'import et retourne immédiatement (HTTP 202).
     * `onUploadProgress` ne suit QUE l'envoi du fichier ; la progression du
     * traitement se lit ensuite via `job(id)` (processedRows / totalRows).
     */
    createJob: (
      formData: FormData,
      onUploadProgress?: (percent: number) => void,
    ): Promise<ImportJobResponse> => {
      return new Promise<ImportJobResponse>((resolve, reject) => {
        const token = getToken();
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${API_BASE}/import/jobs`);
        if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable && onUploadProgress) {
            onUploadProgress(Math.round((e.loaded / e.total) * 100));
          }
        };

        xhr.onload = () => {
          if (xhr.status === 401) {
            handleUnauthorized();
            reject(new Error('Non autorisé'));
            return;
          }
          try {
            const data = JSON.parse(xhr.responseText);
            if (xhr.status >= 200 && xhr.status < 300) {
              resolve(data as ImportJobResponse);
            } else {
              reject(new Error(data?.error || 'Erreur serveur'));
            }
          } catch {
            reject(new Error('Erreur serveur'));
          }
        };

        xhr.onerror = () => reject(new Error('Erreur réseau'));
        xhr.send(formData);
      });
    },

    jobs: (limit = 20) => request<ImportJobList>(`/import/jobs?limit=${Math.max(1, Math.min(100, limit))}`),

    job: (id: number) => request<ImportJobResponse>(`/import/jobs/${id}`),

    cancelJob: (id: number) =>
      request<ImportJobResponse>(`/import/jobs/${id}/cancel`, { method: 'POST' }),

    /**
     * Télécharge le rapport d'erreurs (CSV protégé par jeton) et retourne le
     * nom de fichier ainsi que l'indicateur de troncature du serveur.
     */
    jobErrorsCsv: async (id: number): Promise<ImportErrorsCsv> => {
      await refreshTokenIfNeeded();
      const token = getToken();
      const res = await fetch(`${API_BASE}/import/jobs/${id}/errors.csv`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });

      if (res.status === 401) {
        handleUnauthorized();
        throw new Error('Session expirée, veuillez vous reconnecter.');
      }
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error || `Erreur serveur (${res.status}).`);
      }

      const blob = await res.blob();
      const filename =
        filenameFromDisposition(res.headers.get('Content-Disposition')) ||
        `import-${id}-erreurs.csv`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);

      return {
        filename,
        size: blob.size,
        truncated: res.headers.get('X-Import-Errors-Truncated') === 'true',
      };
    },
  },
};
