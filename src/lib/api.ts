import { canAccessAdmin, normalizeRole, type CanonicalRole } from './permissions';
import type { ContactStage } from './contactMachine';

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

/**
 * Stockage ÉPHÉMÈRE (sessionStorage) : destination de retour et motif du refus
 * de session. Il ne doit pas survivre à la fermeture de l'onglet — une
 * destination mémorisée il y a trois jours n'a plus de sens — et il ne doit
 * donc jamais être écrit dans `localStorage`, qui est partagé par tous les
 * onglets et persiste.
 */
function ephemeralStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? (window.sessionStorage ?? null) : null;
  } catch {
    // Safari en navigation privée peut lever à la simple lecture.
    return null;
  }
}

function ephemeralGet(key: string): string | null {
  try {
    return ephemeralStorage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function ephemeralRemove(key: string): void {
  try {
    ephemeralStorage()?.removeItem(key);
  } catch {
    /* stockage indisponible : rien à purger */
  }
}

/* ------------------------------------------------------------------ *
 * 401 — destination de retour et motif du refus
 * ------------------------------------------------------------------ */

/**
 * Route demandée avant l'expiration de la session (`/contacts?stage=rdv`).
 *
 * Elle est écrite AVANT la purge et relue par `LoginPage`, qui y retourne après
 * connexion. Sans elle, un 401 sur un lien profond renvoyait l'utilisateur sur
 * l'accueil : la page qu'il était en train de lire était perdue.
 */
export const RETURN_TO_KEY = 'crm_return_to';

/**
 * Motif du dernier refus de session (`expired`, `account_missing`,
 * `account_disabled`, `session_revoked`).
 *
 * Il permet à l'écran de connexion de dire POURQUOI la session s'est arrêtée au
 * lieu du « Session expirée » générique qui masquait un compte désactivé.
 */
export const SESSION_NOTICE_KEY = 'crm_session_notice';

/** Raisons pour lesquelles une session peut être refusée par le serveur. */
export type SessionEndReason = 'expired' | 'account_missing' | 'account_disabled' | 'session_revoked';

/** Message affichable pour chaque motif — écrit une seule fois. */
export function sessionEndMessage(reason: SessionEndReason): string {
  switch (reason) {
    case 'account_missing':
      return "Votre session n'est plus valide : ce compte n'existe plus. Contactez votre administrateur.";
    case 'account_disabled':
      return 'Votre compte a été désactivé. Contactez votre administrateur.';
    case 'session_revoked':
      return 'Votre session a été révoquée. Reconnectez-vous.';
    default:
      return 'Votre session a expiré. Reconnectez-vous pour continuer.';
  }
}

/**
 * Classe un refus 401 à partir du message/`code` renvoyé par le serveur.
 *
 * Les trois refus explicites du serveur sont connus :
 *   • `Compte désactivé. Contactez votre administrateur.` (routes/auth + middleware) ;
 *   • `Session révoquée. Reconnectez-vous.` (token_version incrémenté) ;
 *   • `Utilisateur non trouvé` (compte purgé).
 * Tout le reste (`Token invalide`, `Token manquant`, jeton expiré) est une
 * simple fin de session. La détection est tolérante à la casse et accepte
 * aussi un `code` machine, pour ne pas dépendre d'une traduction.
 *
 * ATTENTION : ce classement ne s'applique QU'À un refus de JETON (session déjà
 * délivrée). `POST /auth/login` garde son 401 indifférencié : un formulaire qui
 * répondrait « ce compte n'existe pas » serait un oracle d'existence avant
 * authentification.
 */
export function classifySessionRefusal(raw: unknown): SessionEndReason {
  // Accepte le message brut ET un corps `{ error }` / `{ code }` : les deux
  // formes circulent dans `api.ts` (réponse HTTP, refresh, XHR).
  const candidate =
    raw && typeof raw === 'object'
      ? ((raw as Record<string, unknown>).code ?? (raw as Record<string, unknown>).error)
      : raw;
  const lower = typeof candidate === 'string' ? candidate.toLowerCase() : '';
  if (lower.includes('disabled') || lower.includes('désactiv') || lower.includes('desactiv')) {
    return 'account_disabled';
  }
  if (lower.includes('revoked') || lower.includes('révoqu') || lower.includes('revoqu')) {
    return 'session_revoked';
  }
  if (
    lower.includes('not found') ||
    lower.includes('missing') ||
    lower.includes('non trouvé') ||
    lower.includes('non trouve')
  ) {
    return 'account_missing';
  }
  return 'expired';
}

/** Motif enregistré lors du dernier refus, ou null. */
export function sessionEndNotice(): SessionEndReason | null {
  const raw = ephemeralGet(SESSION_NOTICE_KEY);
  return raw === 'expired' || raw === 'account_missing' || raw === 'account_disabled' || raw === 'session_revoked'
    ? raw
    : null;
}

/** Lit le motif SANS l'effacer (l'écran peut être re-rendu). */
export function peekSessionNotice(): { reason: SessionEndReason; message: string } | null {
  const reason = sessionEndNotice();
  return reason ? { reason, message: sessionEndMessage(reason) } : null;
}

/** Lit puis efface le motif — à appeler quand l'écran de connexion l'a affiché. */
export function consumeSessionNotice(): { reason: SessionEndReason; message: string } | null {
  const notice = peekSessionNotice();
  ephemeralRemove(SESSION_NOTICE_KEY);
  return notice;
}

/** Destination de retour mémorisée, sans la consommer. */
export function peekReturnTo(): string | null {
  const value = ephemeralGet(RETURN_TO_KEY);
  // Garde-fous : une valeur vide, une redirection vers /login boucleraient, et
  // `//hote` est une URL protocol-relative — jamais une route interne.
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/login')) return null;
  return value;
}

/** Lit puis efface la destination de retour. */
export function consumeReturnTo(): string | null {
  const value = peekReturnTo();
  ephemeralRemove(RETURN_TO_KEY);
  return value;
}

/**
 * Mémorise la route courante (chemin + query + hash) avant une redirection
 * imposée par un 401. On ignore `/login` : y revenir après connexion n'aurait
 * aucun sens et créerait une boucle.
 */
function rememberReturnTo(): void {
  try {
    if (typeof window === 'undefined') return;
    const location = window.location;
    if (!location || typeof location.pathname !== 'string') return;
    const target = `${location.pathname}${location.search ?? ''}${location.hash ?? ''}`;
    if (target.startsWith('/login')) return;
    ephemeralStorage()?.setItem(RETURN_TO_KEY, target);
  } catch {
    /* stockage indisponible : on se contentera de l'accueil du rôle */
  }
}

function rememberSessionNotice(reason: SessionEndReason): void {
  try {
    // Un « expiré » générique ne doit pas écraser un motif précis déjà mémorisé
    // (le 401 du refresh arrive avant celui de la requête qui l'a déclenché).
    if (reason === 'expired' && sessionEndNotice()) return;
    ephemeralStorage()?.setItem(SESSION_NOTICE_KEY, reason);
  } catch {
    /* stockage indisponible : message générique */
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
  /**
   * Code machine stable (`rate_limited`, `training_required`,
   * `account_disabled`…) : c'est lui, pas le message français, qu'un écran
   * doit tester. Toujours renseigné — `http_500` en dernier recours.
   */
  readonly code: string;
  readonly payload: Record<string, unknown> | null;
  /** Secondes avant de réessayer (en-tête `Retry-After`), ou null. */
  readonly retryAfter: number | null;

  constructor(
    status: number,
    message: string,
    payload: Record<string, unknown> | null = null,
    retryAfter: number | null = null,
    code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
    this.retryAfter = retryAfter;
    this.code = code ?? deriveErrorCode(payload, status);
  }
}

/**
 * Un code n'est un identifiant que s'il y ressemble : `training_required` oui,
 * « Accès refusé » non (c'est un message, il ne doit pas devenir un code).
 * Pour `error` (souvent un message côté serveur), on exige au moins un
 * séparateur : `import_failed` est un code, `boom` reste une phrase.
 */
const MACHINE_CODE = /^[a-z][a-z0-9_.-]{1,63}$/i;
const SERVER_ERROR_CODE = /^[a-z][a-z0-9]*(?:[_.-][a-z0-9]+)+$/i;

function deriveErrorCode(payload: Record<string, unknown> | null, status: number): string {
  const explicit = payload?.code;
  if (typeof explicit === 'string' && MACHINE_CODE.test(explicit.trim())) return explicit.trim();
  const serverError = payload?.error;
  if (typeof serverError === 'string' && SERVER_ERROR_CODE.test(serverError.trim())) {
    return serverError.trim();
  }
  return `http_${status}`;
}

/**
 * `Retry-After` peut être un nombre de secondes ou une date HTTP. On normalise
 * en secondes ; une valeur illisible ne doit pas masquer l'erreur d'origine.
 */
function parseRetryAfter(raw: string | null): number | null {
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const date = Date.parse(raw);
  if (Number.isNaN(date)) return null;
  return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

/* ------------------------------------------------------------------ *
 * Délai d'attente réseau — un serveur muet n'est pas une panne métier
 * ------------------------------------------------------------------ */

/**
 * Délai maximal d'une requête HTTP.
 *
 * Sans borne, un serveur qui accepte la connexion mais ne répond jamais laisse
 * l'écran en chargement INDÉFINIMENT (et, pour un polling, empile les requêtes
 * en attente). 15 s est plus long que le pire appel métier mesuré (~1 s) et
 * assez court pour qu'un poste ne reste pas bloqué.
 *
 * Objet mutable et non constante : les tests doivent pouvoir raccourcir le
 * délai sans attendre quinze secondes.
 */
export const REQUEST_TIMEOUT = { ms: 15_000 };

/**
 * Échec par DÉLAI DÉPASSÉ.
 *
 * Volontairement distinct d'une annulation (`AbortError`) : une annulation est
 * une décision de l'appelant (changement de page, requête remplacée) et ne doit
 * RIEN afficher ; un délai dépassé est un incident réseau qui doit être dit.
 * Étendre `Error` garde les consommateurs existants (`err.message`) intacts, et
 * `code` permet une détection sans `instanceof` (utile aux bundles multiples).
 */
export class ApiTimeoutError extends Error {
  readonly code = 'timeout' as const;
  readonly timeoutMs: number;

  constructor(timeoutMs: number = REQUEST_TIMEOUT.ms) {
    super(`Le serveur ne répond pas (délai de ${Math.round(timeoutMs / 1000)} s dépassé).`);
    this.name = 'ApiTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Serveur injoignable (DNS, WiFi coupé, proxy absent).
 *
 * Étend `TypeError` parce que c'est ce que `fetch` rejette dans ce cas : les
 * écrans qui testaient déjà `err instanceof TypeError` continuent de
 * fonctionner, mais le message n'est plus le « Failed to fetch » anglais du
 * navigateur — il est en français et actionnable.
 */
export class ApiNetworkError extends TypeError {
  readonly code = 'network' as const;

  constructor(message = 'Impossible de joindre le serveur. Vérifiez votre connexion puis réessayez.') {
    super(message);
    this.name = 'ApiNetworkError';
  }
}

export function isTimeoutError(error: unknown): error is ApiTimeoutError {
  return error instanceof ApiTimeoutError || (!!error && (error as { code?: string }).code === 'timeout');
}

export function isNetworkError(error: unknown): error is ApiNetworkError {
  return error instanceof ApiNetworkError || (!!error && (error as { code?: string }).code === 'network');
}

/** Vrai pour une annulation demandée par l'appelant (jamais un délai dépassé). */
export function isAbortError(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError';
}

/**
 * Message affichable pour n'importe quelle erreur d'appel.
 *
 * Un seul endroit décide du vocabulaire : « Failed to fetch », « NetworkError »
 * ou « The operation was aborted » ne doivent jamais atteindre l'écran.
 */
export function userFacingErrorMessage(error: unknown, fallback = 'Une erreur est survenue. Réessayez.'): string {
  if (isTimeoutError(error)) {
    return 'Le serveur met trop de temps à répondre. Vérifiez votre connexion puis réessayez.';
  }
  if (isNetworkError(error)) {
    return 'Impossible de joindre le serveur. Vérifiez votre connexion puis réessayez.';
  }
  if (error instanceof ApiError) {
    if (error.status === 429) {
      return error.retryAfter
        ? `Trop de requêtes — réessai dans ${retryAfterLabel(error.retryAfter)}.`
        : 'Trop de requêtes. Réessayez dans quelques instants.';
    }
    return error.message || fallback;
  }
  if (error instanceof Error) {
    // Filet : un message anglais de navigateur ne doit pas fuiter.
    if (/failed to fetch|networkerror|load failed/i.test(error.message)) {
      return 'Impossible de joindre le serveur. Vérifiez votre connexion puis réessayez.';
    }
    return error.message || fallback;
  }
  return fallback;
}

/** « 8 s » / « 2 min » — jamais « 0 minute » pour huit secondes. */
export function retryAfterLabel(seconds: number): string {
  const value = Math.max(0, Math.ceil(seconds));
  if (value < 60) return `${value} s`;
  return `${Math.ceil(value / 60)} min`;
}

/* ------------------------------------------------------------------ *
 * 429 — fenêtre globale de quota, partagée par TOUS les pollings
 * ------------------------------------------------------------------ */

/**
 * Événement émis à l'ouverture d'une fenêtre de quota (détail : `{ until,
 * retryAfterSeconds }`). Le bandeau de `Layout` l'écoute pour afficher le
 * compte à rebours sans interroger le serveur.
 */
export const RATE_LIMITED_EVENT = 'crm:rate-limited';

/** Fenêtre par défaut quand le serveur n'envoie pas `Retry-After`. */
export const DEFAULT_RATE_LIMIT_SECONDS = 30;

/**
 * Plafond de sécurité : un `Retry-After` aberrant (date lointaine) ne doit pas
 * geler l'interface pour une heure.
 */
export const MAX_RATE_LIMIT_SECONDS = 600;

export interface RateLimitState {
  /** Horodatage (ms epoch) de fin de fenêtre. */
  until: number;
  /** Durée annoncée par le serveur, en secondes. */
  retryAfterSeconds: number;
}

let rateLimitedUntilMs = 0;
let rateLimitedSeconds = 0;

/**
 * Ouvre (ou prolonge) la fenêtre de quota.
 *
 * Le 429 est GLOBAL : les pollings (cloche, briefs, chat, flux, supervision,
 * santé, « ma journée ») partagent la même adresse IP, donc continuer à tirer
 * ne fait qu'entretenir le refus. La fenêtre les met tous en pause en même
 * temps, sans boucle de retry.
 */
export function openRateLimitWindow(retryAfterSeconds: number): RateLimitState {
  const seconds = Math.min(
    MAX_RATE_LIMIT_SECONDS,
    Math.max(1, Math.ceil(Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : DEFAULT_RATE_LIMIT_SECONDS)),
  );
  const until = Date.now() + seconds * 1000;
  // Une fenêtre plus courte ne doit pas raccourcir une fenêtre déjà ouverte.
  if (until > rateLimitedUntilMs) {
    rateLimitedUntilMs = until;
    rateLimitedSeconds = seconds;
  }

  const state: RateLimitState = { until: rateLimitedUntilMs, retryAfterSeconds: rateLimitedSeconds };
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(RATE_LIMITED_EVENT, { detail: state }));
  }
  return state;
}

/** Secondes restantes dans la fenêtre de quota (0 si aucune). */
export function rateLimitRemainingSeconds(now: number = Date.now()): number {
  if (rateLimitedUntilMs <= now) return 0;
  return Math.ceil((rateLimitedUntilMs - now) / 1000);
}

/** État courant de la fenêtre, ou null si le quota est disponible. */
export function rateLimitState(now: number = Date.now()): RateLimitState | null {
  const remaining = rateLimitRemainingSeconds(now);
  return remaining > 0 ? { until: rateLimitedUntilMs, retryAfterSeconds: remaining } : null;
}

/** Vrai tant que la fenêtre de quota est active : les pollings doivent s'abstenir. */
export function isRateLimited(now: number = Date.now()): boolean {
  return rateLimitRemainingSeconds(now) > 0;
}

/** Ferme la fenêtre immédiatement (tests, ou réessai manuel confirmé). */
export function clearRateLimitWindow(): void {
  rateLimitedUntilMs = 0;
  rateLimitedSeconds = 0;
}

/* ------------------------------------------------------------------ *
 * Refus « formation requise » — le garde-fou du phoning
 * ------------------------------------------------------------------ */

/**
 * Une étape de parcours à faire, telle que le serveur la décrit.
 *
 * Le `code` est une CHAINE et non une union stricte : le refus du garde-fou
 * et l'API de formation n'ont pas besoin de partager le même vocabulaire, et
 * l'écran doit pouvoir afficher une étape qu'il ne connaît pas encore plutôt
 * que de la masquer.
 */
export interface TrainingRequirement {
  code: string;
  label: string;
}

/**
 * Le serveur refuse-t-il l'appel parce que la certification N1 manque ?
 *
 * Le garde-fou du phoning répond `403` avec un corps
 * `{ error: 'training_required', missing: … }`. C'est une information MÉTIER,
 * pas une panne : l'interface doit afficher un état lisible (« formation
 * requise »), jamais une erreur rouge qui fait croire à un bug.
 *
 * La détection est volontairement tolérante : elle reconnaît le refus par son
 * `error` OU par son `code`, pour rester juste si le vocabulaire du serveur
 * change d'une version à l'autre.
 */
export function isTrainingRequiredError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status !== 403) return false;
  const payload = error.payload;
  if (!payload) return false;
  return payload.error === 'training_required' || payload.code === 'training_required';
}

/**
 * Ce qui manque, lisible par l'interface.
 *
 * Le serveur peut décrire l'écart de plusieurs façons : une liste d'étapes
 * (`{ code, label }`), un objet groupé par nature
 * (`{ modules: [...], quizzes: [...], roleplays: 2 }`), ou les deux. On les
 * ramène toutes à une liste de `{ code, label }` : l'écran affiche alors une
 * liste, quel que soit le format reçu. Un format inconnu ne fait pas échouer
 * l'appel : la liste simplement reste vide, et l'agent est renvoyé vers
 * l'académie.
 */
export function trainingRequiredMissing(error: unknown): TrainingRequirement[] {
  if (!isTrainingRequiredError(error)) return [];
  const payload = (error as ApiError).payload ?? {};
  // Le garde-fou peut livrer une liste d'étapes explicite (`details`) : elle
  // est plus parlante que la forme groupée, on la préfère.
  const detailed = normalizeTrainingRequirements(payload.details);
  if (detailed.length > 0) return detailed;
  return normalizeTrainingRequirements(payload.missing);
}

/** Ramène une description d'écart quelconque à une liste d'étapes lisibles. */
function normalizeTrainingRequirements(raw: unknown, groupCode?: string): TrainingRequirement[] {
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => normalizeTrainingRequirements(item, groupCode));
  }
  if (typeof raw === 'string') {
    return raw.trim() ? [{ code: groupCode ?? 'training_required', label: raw.trim() }] : [];
  }
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    // Forme « une étape » : `{ code, label }`.
    if (typeof record.label === 'string') {
      return [
        {
          code: typeof record.code === 'string' ? record.code : (groupCode ?? 'training_required'),
          label: record.label,
        },
      ];
    }
    // Forme « groupée » : `{ modules: [...], quizzes: [...], roleplays: 2 }`.
    const out: TrainingRequirement[] = [];
    for (const [key, value] of Object.entries(record)) {
      if (Array.isArray(value)) {
        out.push(...normalizeTrainingRequirements(value, key));
      } else if (typeof value === 'string' && value.trim()) {
        out.push({ code: key, label: value.trim() });
      } else if (typeof value === 'number') {
        out.push({ code: key, label: `${value}` });
      }
    }
    return out;
  }
  return [];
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

/** Contact minimal exposé dans la vue agent en lecture seule. */
export interface AdminAgentContactSummary {
  id: number;
  businessName: string;
  city: string | null;
  phone: string | null;
  email: string | null;
}

/** Ligne de file/claim de la vue agent en lecture seule. */
export interface AdminAgentQueueRow {
  claimId?: number;
  queueItemId: number;
  status: string;
  claimedAt?: string | null;
  expiresAt?: string | null;
  attempts?: number;
  dueAt?: string | null;
  campaign: { id: number; name: string };
  contact: AdminAgentContactSummary;
}

/** Appel récent de la vue agent en lecture seule. */
export interface AdminAgentRecentCall {
  id: number;
  date: string | null;
  result: string;
  duration: number | null;
  direction: string;
  attemptNo: number;
  nextStep: string | null;
  nextStepAt: string | null;
  contactId: number | null;
  contactName: string | null;
  campaignId: number | null;
  campaignName: string | null;
}

/**
 * État N1 d'un agent tel que la console de formation le calcule.
 *
 * C'est la VRAIE formation (parcours N1 : modules, quiz, jeux de rôle,
 * certification), pas la synthèse des revues d'appels. Les deux cohabitent
 * dans la vue agent : l'une dit ce que le rep a APPRIS, l'autre ce que la
 * formation lui a fait VALIDER.
 */
export interface AdminAgentN1Status {
  /** Accès au phoning accordé (certification active, non révoquée). */
  certified: boolean;
  /** Le parcours seul suffit (règles réunies). */
  eligible: boolean;
  level: string;
  contentVersion: string;
  /** Dernière certification N1, toutes sources confondues. */
  certification: TrainingCertification | null;
  modules: {
    total: number;
    completed: number;
    quizzesPassed: number;
    quizzesTotal: number;
  };
  roleplays: {
    published: number;
    required: number;
  };
  /** Ce qui manque exactement, dans l'ordre d'action. Vide si certifié. */
  missing: TrainingMissingItem[];
  /** Phrase unique : la raison du blocage. `null` si certifié. */
  blockReason: string | null;
}

/**
 * Réponse de `GET /admin/agents/:id/workspace`.
 *
 * `readOnly: true` est un invariant du contrat, pas un simple libellé : le
 * serveur ne propose AUCUNE commande de mutation sur cette ressource.
 */
export interface AdminAgentWorkspace {
  readOnly: true;
  generatedAt: string;
  agent: {
    id: number;
    name: string;
    email: string;
    role: CanonicalRole;
    teamId: number | null;
    teamName: string | null;
    disabled: boolean;
    disabledAt: string | null;
    createdAt: string | null;
    presence: {
      status: string;
      note: string | null;
      since: string | null;
      updatedAt: string | null;
    };
  };
  kpis: {
    today: PersonalKpis;
    week: PersonalKpis;
    month: PersonalKpis;
  };
  currentCall: {
    id: number;
    state: string;
    contactId: number;
    contactName: string | null;
    campaignId: number | null;
    campaignName: string | null;
    startedAt: string | null;
    connectedAt: string | null;
  } | null;
  queue: {
    activeClaims: AdminAgentQueueRow[];
    assignedItems: AdminAgentQueueRow[];
    counts: { activeClaims: number; assignedItems: number };
  };
  recentCalls: AdminAgentRecentCall[];
  /**
   * Revue d'appels publiée (coaching). Historique de la supervision E0.3 :
   * on ne l'attrape pas, on ne l'invente pas.
   */
  training: {
    source: 'coaching';
    available: boolean;
    totalReviews: number;
    publishedReviews: number;
    averageScore: number | null;
    latestScore: number | null;
    latestPublishedAt: string | null;
    latestStrengths: string | null;
    latestImprovements: string | null;
  };
  /**
   * VRAIE formation N1 : c'est elle qui autorise (ou non) le phoning.
   *
   * Elle est lue par le MÊME service que le gate (`getTrainingStatus`), donc
   * la vue admin ne peut pas diverger de ce que l'agent vit réellement.
   */
  n1: AdminAgentN1Status;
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
  /** Toujours canonique : `admin`, `agent` ou `manager` (F0.2/P10). */
  role: CanonicalRole;
  /** Équipe principale (`users.team_id`), null si non affecté. */
  teamId?: number | null;
  /** Département (P10). */
  departmentId?: number | null;
  /** Pays du compte (P01). */
  country?: string | null;
  /** ISO string, ou null si le compte est actif. */
  disabledAt: string | null;
  /**
   * Droit de conclure un deal. Flag administratif ; la capacité `close_deal`
   * de la certification reste une condition séparée.
   */
  canClose?: boolean;
  /**
   * Nombre de prospects ACTIFS détenus. Sert à annoncer un refus de suppression
   * AVANT le clic : le serveur refuse un compte qui détient encore des
   * prospects actifs, et découvrir ce refus après avoir tapé le nom serait une
   * perte de temps déguisée en garde-fou.
   */
  prospectsActifs?: number;
  /**
   * Dernière présence connue (`rep_presence.updated_at`), ISO 8601.
   * `null`/absent = jamais vu. Sert au tri « dernier accès » ; le schéma users
   * n'a pas d'horodatage de connexion, on n'invente donc pas de valeur.
   */
  lastAccessAt?: string | null;
}

/* ------------------------------------------------------------------ *
 * Roster admin : recherche, filtres, pagination, tri
 * ------------------------------------------------------------------ */

/** Colonnes de tri acceptées par `GET /auth/users` (contrat paginé). */
export type UsersSortField = 'name' | 'role' | 'lastAccess';

/**
 * Paramètres du contrat paginé de `GET /auth/users`.
 *
 * Tous facultatifs : les pages qui appellent `api.auth.users()` sans argument
 * continuent de recevoir le TABLEAU complet historique. Dès qu'un objet est
 * fourni, l'API renvoie une enveloppe `UsersResult` (page + total).
 */
export interface UsersQuery {
  /** Recherche littérale sur le nom OU l'email, insensible à la casse. */
  q?: string;
  role?: CanonicalRole | string;
  status?: 'active' | 'disabled';
  departmentId?: number | string;
  country?: string;
  page?: number;
  /** 1 à 100 côté serveur ; l'écran propose 25 / 50 / 100. */
  limit?: number;
  sort?: UsersSortField;
  dir?: 'asc' | 'desc';
}

/** Enveloppe paginée de `GET /auth/users?...`. */
export interface UsersResult {
  users: TeamUser[];
  /** Nombre total de comptes correspondant aux filtres, toutes pages. */
  total: number;
  /** Total actifs / désactivés correspondant aux filtres (en-tête honnête). */
  activeTotal: number;
  disabledTotal: number;
  page: number;
  limit: number;
  totalPages: number;
}

/**
 * Construit la query string du contrat paginé.
 *
 * `page` et `limit` sont TOUJOURS émis : c'est ce qui distingue, côté serveur,
 * le contrat paginé du tableau historique. Sans cela, `users({})` enverrait
 * `/auth/users` nu et recevrait un tableau au lieu de l'enveloppe attendue.
 */
export function buildUsersQuery(params: UsersQuery = {}): string {
  const query = new URLSearchParams();
  const rawPage = Number(params.page);
  const rawLimit = Number(params.limit);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.trunc(rawPage) : 1;
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.trunc(rawLimit) : 25;
  query.set('page', String(page));
  query.set('limit', String(limit));

  const q = params.q?.trim();
  if (q) query.set('q', q);
  if (params.role) query.set('role', String(params.role));
  if (params.status) query.set('status', params.status);
  if (params.departmentId !== undefined && params.departmentId !== null && String(params.departmentId) !== '') {
    query.set('departmentId', String(params.departmentId));
  }
  const country = params.country?.trim();
  if (country) query.set('country', country);
  if (params.sort) query.set('sort', params.sort);
  if (params.dir) query.set('dir', params.dir);

  return query.toString();
}

/**
 * Surcharge volontaire : sans argument → tableau (compatibilité) ; avec
 * paramètres → enveloppe paginée. Les pages existantes appellent donc la
 * première forme et ne voient aucun changement.
 */
export interface AuthUsersCall {
  (): Promise<TeamUser[]>;
  (params: UsersQuery): Promise<UsersResult>;
}

/* ------------------------------------------------------------------ *
 * CACHE DES RÉFÉRENTIELS — 30 s, mémoire, jamais partagé entre sessions
 * ------------------------------------------------------------------ */

/**
 * Durée de vie du cache des référentiels.
 *
 * Objet mutable et non constante : les tests doivent pouvoir raccourcir le TTL
 * sans attendre trente secondes (même convention que `REQUEST_TIMEOUT`).
 */
export const REFERENCE_CACHE_TTL = { ms: 30_000 };

/** Référentiels mis en cache. Volontairement une liste fermée : ajouter une
 *  entrée est une décision, pas un effet de bord d'un appel `request()`. */
export type ApiCacheKey =
  | 'auth.users'
  | 'auth.teams'
  | 'contacts.cities'
  | 'contacts.activities'
  | 'offers.list';

interface CacheEntry {
  key: ApiCacheKey;
  value: unknown;
  expiresAt: number;
}

interface InflightEntry {
  key: ApiCacheKey;
  promise: Promise<unknown>;
}

const referenceCache = new Map<string, CacheEntry>();
const referenceInflight = new Map<string, InflightEntry>();
/** Incrémentée à chaque invalidation : une réponse en vol ne doit pas
 *  repeupler le cache avec la valeur d'AVANT la mutation. */
const referenceGeneration = new Map<ApiCacheKey, number>();

/**
 * Époque de session, incrémentée à la connexion et à la purge.
 *
 * Sans elle, un cache de 30 s pourrait servir la liste des utilisateurs d'un
 * administrateur à l'agent qui se connecte juste après sur le même poste : la
 * clé inclut donc l'identité, et l'époque garantit qu'une reconnexion du même
 * compte repart d'un cache vide (le rôle a pu changer).
 */
let sessionEpoch = 0;

/** Repart d'un cache vide : nouvelle connexion, déconnexion, 401. */
function beginSessionEpoch(): void {
  sessionEpoch += 1;
  invalidateApiCache();
}

/** Identité minimale : jamais de donnée d'un autre compte, même même rôle. */
function sessionCacheIdentity(): string {
  const user = currentUser();
  return user ? `${user.id}:${user.role}` : 'anonymous';
}

function referenceCacheKey(key: ApiCacheKey): string {
  return `${sessionEpoch}|${sessionCacheIdentity()}|${key}`;
}

/**
 * Invalide un ou plusieurs référentiels (`api.invalidate()`), ou tout.
 *
 * Les écrans qui viennent de muter (création d'utilisateur, d'équipe, d'offre)
 * l'appellent pour que le prochain affichage ne serve pas la liste d'avant.
 * Les mutations connues de `api.ts` le font déjà : l'appel explicite couvre les
 * parcours qui passent par une autre route.
 */
export function invalidateApiCache(keys?: ApiCacheKey | ApiCacheKey[]): void {
  const list = keys === undefined ? null : Array.isArray(keys) ? keys : [keys];
  const targets = new Set<ApiCacheKey>();

  if (list) {
    for (const key of list) targets.add(key);
    for (const [scoped, entry] of [...referenceCache.entries()]) {
      if (list.includes(entry.key)) referenceCache.delete(scoped);
    }
    for (const [scoped, entry] of [...referenceInflight.entries()]) {
      if (list.includes(entry.key)) referenceInflight.delete(scoped);
    }
  } else {
    for (const entry of referenceCache.values()) targets.add(entry.key);
    for (const entry of referenceInflight.values()) targets.add(entry.key);
    referenceCache.clear();
    referenceInflight.clear();
  }

  // Toute réponse encore en vol pour ces clés est désormais périmée.
  for (const key of targets) {
    referenceGeneration.set(key, (referenceGeneration.get(key) ?? 0) + 1);
  }
}

function referenceGenerationOf(key: ApiCacheKey): number {
  return referenceGeneration.get(key) ?? 0;
}

/**
 * Lecture cachée avec déduplication : deux écrans qui montent en même temps
 * (liste + sélecteur) ne déclenchent qu'UNE requête, et le TTL de 30 s évite
 * de recharger les villes/activités à chaque frappe.
 *
 * Une erreur n'est JAMAIS mise en cache : le prochain appel doit pouvoir
 * réessayer immédiatement.
 */
function cachedReference<T>(key: ApiCacheKey, loader: () => Promise<T>): Promise<T> {
  const scoped = referenceCacheKey(key);
  const hit = referenceCache.get(scoped);
  if (hit) {
    if (hit.expiresAt > Date.now()) return Promise.resolve(hit.value as T);
    referenceCache.delete(scoped);
  }

  const pending = referenceInflight.get(scoped);
  if (pending) return pending.promise as Promise<T>;

  const generation = referenceGenerationOf(key);
  const entry: InflightEntry = { key, promise: Promise.resolve() };
  const promise = loader().then(
    (value) => {
      if (referenceInflight.get(scoped) === entry) referenceInflight.delete(scoped);
      // Mutation survenue pendant le vol : la réponse est périmée, on ne la
      // met pas en cache (le prochain appel relira).
      if (referenceGenerationOf(key) === generation) {
        referenceCache.set(scoped, {
          key,
          value,
          expiresAt: Date.now() + REFERENCE_CACHE_TTL.ms,
        });
      }
      return value;
    },
    (error: unknown) => {
      if (referenceInflight.get(scoped) === entry) referenceInflight.delete(scoped);
      throw error;
    },
  );

  entry.promise = promise;
  referenceInflight.set(scoped, entry);
  return promise;
}

function fetchUsers(): Promise<TeamUser[]>;
function fetchUsers(params: UsersQuery): Promise<UsersResult>;
function fetchUsers(params?: UsersQuery): Promise<TeamUser[] | UsersResult> {
  // Seul le RÉFÉRENTIEL (liste complète, sans filtre) est caché : une
  // recherche paginée doit refléter immédiatement ce que l'admin vient de
  // modifier.
  if (!params) return cachedReference('auth.users', () => request<TeamUser[]>('/auth/users'));
  return request<UsersResult>(`/auth/users?${buildUsersQuery(params)}`);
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
/** Département (P10), distinct des équipes. */
export interface Department {
  id: number;
  name: string;
  createdAt?: string;
  updatedAt?: string;
}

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

/** Priorité d'un brief — même vocabulaire que le serveur. */
export type BriefPriority = 'normal' | 'important' | 'urgent';

/** Rubriques effectives d'un brief (replis déjà appliqués par le serveur). */
export interface BriefSectionValues {
  objective: string;
  action: string | null;
  timing: string | null;
  audience: string;
  expected: string;
  /** Note complémentaire résiduelle — affichée à part, jamais comme un corps. */
  note: string | null;
}

/**
 * Entrée de publication : toutes les rubriques sont optionnelles et peuvent
 * être NULL (une rubrique vide n'est pas une erreur tant qu'une autre est
 * renseignée). L'effectif (`BriefSectionValues`) n'a que des replis appliqués.
 */
export interface BriefSectionsInput {
  objective?: string | null;
  action?: string | null;
  timing?: string | null;
  audience?: string | null;
  expected?: string | null;
  note?: string | null;
}

/** Ligne renvoyée par `GET /briefs` (forme historique + Briefs 2.0). */
export interface BriefRow {
  id: number;
  title: string;
  /** Corps lisible — conservé pour compatibilité, jamais rendu sous les rubriques. */
  body: string | null;
  /** Rubriques effectives : renseignées même pour un brief historique. */
  sections?: BriefSectionValues | null;
  priority?: BriefPriority;
  expiresAt?: string | null;
  /** Vrai si expiré : visible dans l'historique, hors « à lire ». */
  expired?: boolean;
  /** Destinataires publiés (null/absent = brief historique « toute l'équipe »). */
  targetUserIds?: number[] | null;
  createdAt: string;
  createdByName: string | null;
  /** Dénominateur des accusés de lecture. */
  targetCount: number;
  /** L'utilisateur courant a-t-il acquitté ce brief ? */
  acked: boolean;
  /**
   * Admin : nombre total d'acquittements.
   * Agent : 0/1 pour son propre acquittement (jamais le compteur d'équipe).
   */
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
  brief: {
    id: number;
    title: string;
    targetCount: number;
    sections: BriefSectionValues;
    priority: BriefPriority;
    expiresAt: string | null;
    expired: boolean;
  };
  targets: BriefReceiptTarget[];
  acked: number;
  pending: number;
}

/** Corps de `POST /briefs` — `teamIds` cible les membres actifs des équipes. */
export interface PublishBriefInput {
  title: string;
  /** Texte libre historique, utilisé seulement si `sections` est absent. */
  body?: string | null;
  /** Rubriques structurées : au moins une des cinq doit être remplie. */
  sections?: BriefSectionsInput | null;
  priority?: BriefPriority;
  /** ISO 8601 ; null = pas d'expiration. */
  expiresAt?: string | null;
  userIds?: number[] | null;
  teamIds?: number[] | null;
}

/* ------------------------------------------------------------------ *
 * Demandes de démo — contrat `POST /demos` (admin notifié en direct)
 * ------------------------------------------------------------------ */

/**
 * Cycle de vie d'une demande de démo.
 *
 * `requested` → `preparing` → `ready` → `done`, avec `cancelled` en sortie
 * possible tant que la démo n'est pas terminée. Le serveur est seul juge :
 * l'écran n'invente jamais un statut local, il affiche la ligne renvoyée.
 */
export type DemoRequestStatus = 'requested' | 'preparing' | 'ready' | 'done' | 'cancelled';

/** Événements acceptés par `POST /demos/:id/transitions`. */
export type DemoTransitionEvent = 'start' | 'ready' | 'done' | 'cancel';

/** Ligne renvoyée par les routes `/demos` (contrat partagé avec l'admin). */
export interface DemoRequest {
  id: number;
  contactId: number;
  contactName?: string | null;
  requestedBy: number | null;
  requestedByName?: string | null;
  callSessionId?: number | null;
  note: string | null;
  status: DemoRequestStatus;
  createdAt: string;
  updatedAt: string;
  startedAt?: string | null;
  readyAt?: string | null;
  doneAt?: string | null;
  cancelledAt?: string | null;
  handledBy?: number | null;
  handledByName?: string | null;
}

/**
 * Contexte joint à un signalement de problème (bug).
 *
 * Il est construit dans le navigateur (page, rôle, version, agent) et envoyé
 * tel quel dans `POST /requests` : l'admin doit pouvoir reproduire sans
 * redemander « tu étais où ? ».
 */
export interface ReportContext {
  page?: string | null;
  role?: string | null;
  appVersion?: string | null;
  contactId?: number | null;
  callSessionId?: number | null;
  userAgent?: string | null;
}

/** Contexte relu par l'admin sur une demande (`GET /requests`). */
export type AdminRequestContext = ReportContext;

/** Demande rep → admin telle que listée pour l'admin. */
export interface AdminRequestRow {
  id: number;
  contactId: number | null;
  contactName: string | null;
  reasonCode: string;
  message: string | null;
  status: string;
  answer: string | null;
  openedAt: string;
  answeredAt: string | null;
  requestedByName: string | null;
  /** Présent pour les signalements (`reasonCode: 'bug_report'`). */
  context?: AdminRequestContext | null;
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
 * Rôles acceptés comme CIBLE d'une attribution de prospects.
 *
 * Miroir exact de `ATTRIBUTION_TARGET_ROLES` côté serveur (MP-1) : un agent
 * actif ou un manager actif. Un admin n'est pas une cible commerciale, même
 * s'il peut détenir des fiches historiques.
 */
export function isAttributionTarget(rep: {
  role?: string | null;
  disabledAt?: string | null;
} | null | undefined): boolean {
  return !!rep && !rep.disabledAt && (rep.role === 'agent' || rep.role === 'manager');
}

/** Destinataires proposés par les sélecteurs d'attribution (agents + managers). */
export function attributionTargets<T extends { role?: string | null; disabledAt?: string | null }>(
  reps: T[],
): T[] {
  return reps.filter(isAttributionTarget);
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
  /** Département (manager/agent, P10). */
  departmentId?: number | null;
  /** Pays du compte (P01). */
  country?: string | null;
  /**
   * Niveau de notification chat global (Lot 4b, migration 0041).
   * Optionnel pour les sessions écrites avant l'ajout du champ ; lire avec
   * repli `all` (`chatNotifyDefault !== 'none'` etc.).
   */
  chatNotifyDefault?: ChatNotifyLevel;
}

/** Utilisateur renvoyé par `/auth/login`, `/auth/me` et `/auth/users`. */
export interface AuthUser extends SessionUser {
  id: number;
  name: string;
  email: string;
  role: CanonicalRole;
  teamId: number | null;
  departmentId?: number | null;
  country?: string | null;
}

/** Méthode de second facteur acceptée par `POST /auth/mfa/verify`. */
export type MfaMethod = 'totp' | 'recovery';

/**
 * Réponse de `POST /auth/login` quand un second facteur est requis.
 *
 * AUCUN jeton de session n'est délivré tant que le code n'est pas validé : le
 * `mfaToken` est un ticket court (5 minutes), à usage unique, qui ne donne
 * accès qu'aux routes `/auth/mfa/*`. `enrollmentRequired` distingue le simple
 * challenge (MFA déjà active) de l'enrôlement imposé aux administrateurs.
 */
export interface MfaLoginChallenge {
  mfaRequired: true;
  enrollmentRequired: boolean;
  mfaToken: string;
  methods: MfaMethod[];
  expiresIn: number;
}

/** Réponse de `POST /auth/login` : session complète OU challenge MFA. */
export type LoginResult =
  | { token: string; user: AuthUser }
  | MfaLoginChallenge;

/**
 * Garde de type : `true` quand le login s'est arrêté au second facteur.
 *
 * Le test porte sur `mfaRequired` et la présence du ticket, pas sur l'absence
 * de `token` : un proxy ou une vieille version du serveur pourrait renvoyer
 * les deux champs, et il ne faut jamais écrire une session à moitié valide.
 */
export function isMfaChallenge(result: LoginResult): result is MfaLoginChallenge {
  return (
    !!result
    && (result as MfaLoginChallenge).mfaRequired === true
    && typeof (result as MfaLoginChallenge).mfaToken === 'string'
    && (result as MfaLoginChallenge).mfaToken.length > 0
  );
}

/** État MFA du compte connecté (`GET /auth/mfa/status`). */
export interface MfaStatus {
  enabled: boolean;
  /** Vrai quand la politique serveur impose le MFA à ce compte (admin). */
  enforced: boolean;
  locked: boolean;
  /** Date ISO du déverrouillage, ou null. */
  lockedUntil: string | null;
  enabledAt: string | null;
  recoveryCodesRemaining: number;
  pendingEnrollment: boolean;
}

/** Réponse de `POST /auth/mfa/enroll/start`. */
export interface MfaEnrollmentStart {
  secret: string;
  otpauthUri: string;
  /** Image PNG encodée en data URL, à afficher telle quelle. */
  qrDataUrl: string;
  expiresIn: number;
}

/** Réponse de `POST /auth/mfa/verify`. */
export interface MfaVerifyResult {
  token: string;
  user: AuthUser;
  recoveryCodesRemaining: number;
}

/**
 * Réponse de `POST /auth/mfa/enroll/confirm`.
 *
 * `recoveryCodes` n'est renvoyé qu'UNE fois : il n'existe aucun endpoint pour
 * les relire. L'écran doit les montrer immédiatement et permettre de les
 * copier avant de continuer.
 */
export interface MfaEnrollmentResult {
  success: true;
  enabled: true;
  enabledAt: string;
  recoveryCodes: string[];
  token: string;
  user: AuthUser;
}

/** Réponse de `POST /auth/mfa/recovery-codes/regenerate`. */
export interface MfaRecoveryCodesResult {
  success: true;
  recoveryCodes: string[];
}

/** Réponse de `POST /auth/users/:id/mfa/reset` (admin). */
export interface AdminMfaResetResult {
  success: true;
  userId: number;
  mfaDisabled: true;
  wasEnabled: boolean;
  sessionsRevoked: true;
}

/** Réponse de `POST /auth/password/forgot` (toujours générique). */
export interface ForgotPasswordResult {
  message: string;
}

/** Réponse de `POST /auth/password/reset`. */
export interface PasswordResetSubmitResult {
  success: true;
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
  // Nouvelle session : aucun référentiel de la précédente ne doit survivre,
  // même si c'est le même compte (son rôle ou son équipe a pu changer).
  beginSessionEpoch();
  // Connexion RÉUSSIE : la destination mémorisée et le motif du dernier refus
  // ont rempli leur rôle. Les laisser ferait réapparaître « session expirée »
  // au prochain écran de connexion d'une session pourtant neuve.
  ephemeralRemove(RETURN_TO_KEY);
  ephemeralRemove(SESSION_NOTICE_KEY);
}

/** Met à jour l'utilisateur stocké (après /me, une édition de profil…). */
export function updateSessionUser(user: SessionUser): void {
  const before = sessionCacheIdentity();
  storage()?.setItem(SESSION_USER_KEY, JSON.stringify(asSessionUser(user)));
  // Un changement d'identité ou de rôle en cours de route (impersonation,
  // rétrogradation) doit vider les référentiels : ils sont lus avec le rôle.
  if (sessionCacheIdentity() !== before) invalidateApiCache();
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
  // Déconnexion : les villes, équipes et utilisateurs en cache ne doivent
  // jamais être resservis au compte suivant sur le même poste.
  beginSessionEpoch();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SESSION_CLEARED_EVENT));
  }
}

/**
 * 401 : mémoriser, purger, laisser le ROUTEUR sortir.
 *
 * L'ancienne version faisait `window.location.assign('/login')` : rechargement
 * complet (état React, brouillons et destination perdus), puis rebond
 * `/login → /` parce que le contexte d'authentification gardait encore
 * l'utilisateur en mémoire. Ici :
 *   1. la route courante (query comprise) est mémorisée dans `crm_return_to` ;
 *   2. le motif du refus est mémorisé (`compte désactivé`, `session révoquée`,
 *      `compte disparu`), pour que l'écran de connexion dise la vérité ;
 *   3. `purgeSession()` émet `crm:session-cleared` : `AuthProvider` repasse en
 *      anonyme et `PrivateRoute` redirige via `<Navigate>`, sans rechargement.
 *
 * Appelé pour toutes les routes protégées, jamais pour `POST /auth/login`
 * (`redirectOn401: false`) : un mauvais mot de passe doit rester sur place.
 */
function handleUnauthorized(reason: SessionEndReason = 'expired'): void {
  rememberReturnTo();
  rememberSessionNotice(reason);
  purgeSession();
}

/** Message/`code` d'un corps d'erreur, pour classer un refus de session. */
function refusalText(data: unknown): unknown {
  if (!data || typeof data !== 'object') return undefined;
  const record = data as Record<string, unknown>;
  return record.code ?? record.error;
}

/** Corps JSON exploitable, jamais `null` (les écrans lisent `payload.error`). */
function asPayload(data: unknown): Record<string, unknown> | null {
  return data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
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

/**
 * Filtre de propriétaire ACTUEL d'une affectation par filtres.
 *
 * `null`/`'unassigned'`/`'none'` désignent la file partagée ; un nombre désigne
 * un portefeuille précis ; `'all'` n'ajoute aucun prédicat de propriétaire (la
 * protection « autre propriétaire » reste active côté serveur).
 */
export type AttributionOwnerFilter = number | 'all' | 'unassigned' | 'none' | null;

/**
 * Filtres acceptés par `POST /contacts/bulk-assign/filter/preview` et
 * `PUT /contacts/bulk-assign/filter`.
 *
 * Vocabulaire FERMÉ côté serveur : une clé inconnue est refusée (400), elle
 * n'est jamais ignorée en silence. Les alias historiques (`search`, `reach`,
 * `site`) sont volontairement omis : l'écran utilise les noms canoniques.
 */
export interface AttributionFilters {
  assignedTo?: AttributionOwnerFilter;
  /** Une ville ou une liste de villes (max. 200). `'__empty__'` = ville vide. */
  city?: string | string[];
  activity?: string;
  /** Vocabulaire de la colonne (`site_fonctionnel`, `pas_de_site`). */
  siteStatus?: string;
  /** Alias fermé `tous` / `avec` / `sans`, plus simple pour l'écran. */
  site?: FiltreSite;
  hasPhone?: boolean;
  q?: string;
}

/** Corps de l'aperçu d'une affectation par filtres (lecture seule). */
export interface BulkAssignFilterPreviewPayload {
  filters: AttributionFilters;
  /** `null` = retirer le propriétaire (retour au pool partagé). */
  assignedTo: number | null;
  /** Autorise explicitement la reprise des fiches déjà travaillées. */
  reassignWorked?: boolean;
  /** Échéance du lot en jours (1 à 180). Ignorée lors d'un retrait. */
  dueInDays?: number;
  /** Motif libre. Obligatoire pour un retrait, facultatif pour une attribution. */
  note?: string;
}

/**
 * Réponse de l'aperçu. `assignable` est le nombre exact à renvoyer dans
 * `expectedCount` lors de l'application.
 *
 * `matched = assignable + protected.archived + protected.worked +
 * protected.otherOwner` : les trois catégories protégées forment une partition
 * exacte du périmètre filtré.
 */
export interface BulkAssignFilterPreview {
  matched: number;
  assignable: number;
  protected: {
    worked: number;
    archived: number;
    otherOwner: number;
  };
  target: { id: number; name: string | null } | null;
  /** Plafond dur du serveur (5 000). */
  cap: number;
  /** true = l'application sera refusée en 422 ; l'écran doit bloquer le clic. */
  overCap: boolean;
  /** Périmètre normalisé, tel qu'il sera journalisé dans le lot. */
  filters: Record<string, unknown>;
  reassignWorked: boolean;
}

/** Corps d'application d'une affectation par filtres. */
export interface BulkAssignFilterPayload extends BulkAssignFilterPreviewPayload {
  /** Nombre `assignable` annoncé par l'aperçu ; le serveur refuse toute divergence. */
  expectedCount: number;
  confirm: true;
  /** Motif d'audit (200 caractères max), `bulk_assign` par défaut. */
  reason?: string;
}

/** Réponse de `PUT /contacts/bulk-assign/filter`. */
export interface BulkAssignFilterResult {
  /** Identifiant du lot, utilisé pour l'annulation. */
  batchId: string;
  matched: number;
  updated: number;
  changed: number;
  /** `batch` = lot daté ; `withdrawal` = retrait motivé. */
  kind: 'batch' | 'withdrawal';
  /** Échéance ISO du lot, `null` pour un retrait. */
  dueAt: string | null;
  dueInDays: number | null;
  note: string | null;
}

/** Réponse de `POST /contacts/bulk-assign/:batchId/undo`. */
export interface BulkAssignUndoResult {
  batchId: string;
  restored: number;
  skipped: number;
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

  // Un 429 pendant le refresh ne doit pas empiler les tentatives : la fenêtre
  // de quota est déjà ouverte, on s'abstient jusqu'à sa fin.
  if (isRateLimited()) return null;

  refreshPromise = (async () => {
    try {
      const res = await fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT.ms),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data?.token) {
          setSessionToken(data.token);
          return data.token as string;
        }
        return null;
      }
      if (res.status === 429) {
        // Quota ciblé du refresh : ne pas geler toute l'application. Le
        // prochain tick de session réessaiera à l'expiration du jeton.
        return null;
      }
      if (res.status === 401 || res.status === 403) {
        // Le corps dit POURQUOI : compte désactivé, session révoquée, compte
        // disparu. On le classe pour que l'écran de connexion l'affiche.
        const data = await res.json().catch(() => null);
        handleUnauthorized(
          res.status === 403 ? 'account_disabled' : classifySessionRefusal(refusalText(data)),
        );
      }
      return null;
    } catch {
      // Réseau indisponible ou délai dépassé : le jeton reste valable jusqu'à
      // sa vraie expiration, l'application reste utilisable hors ligne.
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
  /**
   * Observe les en-têtes AVANT de convertir un 204 en `null`.
   *
   * `/queue/next` transporte son motif dans `X-Queue-Reason` (un 204 n'a pas
   * de corps). Sans ce hook, `request()` jetait les en-têtes et le poste
   * d'appel ne pouvait pas distinguer quota, distribution manuelle et file vide.
   */
  onResponseHeaders?: (headers: Headers) => void;
}

/**
 * Combine le signal de l'appelant et le délai serveur.
 *
 * `AbortSignal.any` n'existe pas partout (Safari ancien) : le repli manuel
 * garde exactement la même sémantique — le premier signal qui s'abandonne
 * abandonne la requête.
 */
function combineSignals(timeoutSignal: AbortSignal, callerSignal?: AbortSignal | null): AbortSignal {
  if (!callerSignal) return timeoutSignal;
  const anySignal = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anySignal === 'function') {
    return anySignal.call(AbortSignal, [callerSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  const forward = (source: AbortSignal) => {
    if (source.aborted) {
      controller.abort(source.reason);
      return;
    }
    source.addEventListener('abort', () => controller.abort(source.reason), { once: true });
  };
  forward(callerSignal);
  forward(timeoutSignal);
  return controller.signal;
}

/* ------------------------------------------------------------------ *
 * Fabrique UNIQUE des erreurs de transport
 *
 * Les six transports (fetch JSON, blob protégé, export CSV d'import, XHR
 * d'upload) construisent leurs erreurs ici : même statut, même code, même
 * `Retry-After`. C'est ce qui supprime les variantes « status === 401 »
 * recopiées dans chaque fonction.
 * ------------------------------------------------------------------ */

/** 429 reçu du serveur : ouvre la fenêtre globale UNIQUEMENT si le serveur la déclare globale. */
function rateLimitedApiError(
  retryAfterHeader: string | null,
  payload: Record<string, unknown> | null = null,
): ApiError {
  const retryAfter = parseRetryAfter(retryAfterHeader) ?? DEFAULT_RATE_LIMIT_SECONDS;
  // `route` = quota ciblé (login, refresh, purge…). Ne pas geler l'app : les
  // autres écrans n'ont rien fait de mal. `global` (ou absence de scope, pour
  // compatibilité avec un serveur plus ancien) = budget toutes-routes épuisé.
  const scope = payload?.scope === 'route' ? 'route' : 'global';
  const state = scope === 'global'
    ? openRateLimitWindow(retryAfter)
    : { until: Date.now() + retryAfter * 1000, retryAfterSeconds: Math.max(1, Math.ceil(retryAfter)) };
  return new ApiError(
    429,
    `Trop de requêtes — réessai dans ${retryAfterLabel(state.retryAfterSeconds)}.`,
    payload,
    state.retryAfterSeconds,
    'rate_limited',
  );
}

/** Fenêtre de quota déjà ouverte localement : échouer sans ouvrir le réseau. */
function localRateLimitApiError(seconds: number): ApiError {
  return new ApiError(
    429,
    `Trop de requêtes — réessai dans ${retryAfterLabel(seconds)}.`,
    { error: 'rate_limited', retryAfter: seconds },
    seconds,
    'rate_limited',
  );
}

/**
 * 401 — LE SEUL endroit qui purge la session, mémorise le motif et construit
 * l'erreur. `POST /auth/login` n'y passe jamais (`redirectOn401: false`).
 */
function unauthorizedApiError(body: unknown): ApiError {
  const reason = classifySessionRefusal(refusalText(body));
  handleUnauthorized(reason);
  return new ApiError(401, sessionEndMessage(reason), asPayload(body), null, reason);
}

/** Erreur HTTP générique : `status` et `code` toujours renseignés. */
function httpApiError(
  status: number,
  body: unknown,
  retryAfterHeader: string | null = null,
  fallbackMessage: string = status === 403 ? 'Accès refusé' : 'Erreur serveur',
): ApiError {
  const payload = asPayload(body);
  const serverMessage = typeof payload?.error === 'string' ? payload.error : '';
  return new ApiError(
    status,
    serverMessage || fallbackMessage,
    payload,
    parseRetryAfter(retryAfterHeader),
  );
}

async function request<T>(path: string, options: RequestInit, config: RequestConfig & { allowEmpty: true }): Promise<T | null>;
async function request<T>(path: string, options?: RequestInit, config?: RequestConfig): Promise<T>;
async function request<T>(
  path: string,
  options: RequestInit = {},
  config: RequestConfig = {},
): Promise<T | null> {
  // FENÊTRE DE QUOTA : ne pas tirer tant qu'elle court. C'est ici que TOUS les
  // pollings (cloche, briefs, chat, flux, supervision, santé, ma journée)
  // s'arrêtent d'un coup — y compris ceux qu'on ne peut pas modifier un par un.
  // Échouer localement, sans réseau, est la seule façon de ne pas entretenir
  // le 429 : un retry immédiat le prolongerait indéfiniment.
  const limitedFor = rateLimitRemainingSeconds();
  if (limitedFor > 0) {
    throw localRateLimitApiError(limitedFor);
  }

  await refreshTokenIfNeeded();
  const token = getToken();
  // Multipart : le navigateur DOIT poser lui-même le `boundary`. Sans ce
  // garde-fou, `Content-Type: application/json` rendait tout envoi de fichier
  // illisible côté serveur.
  const isMultipart =
    typeof FormData !== 'undefined' && options.body instanceof FormData;
  const headers: Record<string, string> = {
    ...(isMultipart ? {} : { 'Content-Type': 'application/json' }),
    ...((options.headers as Record<string, string>) || {}),
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  // Délai propre à CETTE requête : un appelant peut déjà fournir son signal
  // (annulation volontaire) ; les deux sont alors combinés et restent
  // distinguables après coup (`timeoutSignal.aborted`).
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT.ms);
  const signal = combineSignals(timeoutSignal, options.signal ?? null);

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers,
      signal,
    });
  } catch (error) {
    // Annulation de l'appelant : on ne maquille PAS en panne réseau, l'écran
    // n'a rien à dire (changement de page, requête remplacée).
    if (timeoutSignal.aborted) throw new ApiTimeoutError(REQUEST_TIMEOUT.ms);
    if (isAbortError(error)) throw error;
    throw new ApiNetworkError();
  }

  // Les en-têtes doivent être lus AVANT la branche 204 ci-dessous : c'est le
  // seul endroit où le motif de la file (`X-Queue-Reason`) est encore visible.
  config.onResponseHeaders?.(res.headers);

  // 204 n'a pas de corps JSON : `res.json()` échouerait silencieusement et le
  // consommateur croirait à un objet vide. Un `null` explicite est la seule
  // façon de distinguer « rien à prendre » d'un résultat.
  if (res.status === 204) {
    if (config.allowEmpty) return null;
    return {} as T;
  }

  // Le corps est lu AVANT le branchement 401 : c'est lui qui porte le motif du
  // refus (« compte désactivé », « session révoquée »…).
  const data = await res.json().catch(() => ({}));

  if (res.status === 401 && config.redirectOn401 !== false) {
    throw unauthorizedApiError(data);
  }

  if (res.status === 429) {
    // Le serveur dit QUAND réessayer : on ouvre la fenêtre globale à partir de
    // cet en-tête (ou d'un défaut court s'il manque). Aucun retry automatique
    // n'est programmé ici : ce serait le meilleur moyen de rester bloqué.
    throw rateLimitedApiError(res.headers.get('Retry-After'), asPayload(data));
  }

  if (!res.ok) {
    throw httpApiError(res.status, data, res.headers.get('Retry-After'));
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
  const limitedFor = rateLimitRemainingSeconds();
  if (limitedFor > 0) {
    throw localRateLimitApiError(limitedFor);
  }

  await refreshTokenIfNeeded();
  const token = getToken();
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(REQUEST_TIMEOUT.ms),
    });
  } catch (error) {
    if (isAbortError(error)) throw new ApiTimeoutError(REQUEST_TIMEOUT.ms);
    throw new ApiNetworkError();
  }

  if (res.status === 429) {
    const body = await res.json().catch(() => null);
    throw rateLimitedApiError(res.headers.get('Retry-After'), asPayload(body));
  }

  if (res.status === 401) {
    const body = await res.json().catch(() => null);
    throw unauthorizedApiError(body);
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw httpApiError(
      res.status,
      data,
      res.headers.get('Retry-After'),
      res.status === 403 ? 'Accès refusé.' : `Erreur serveur (${res.status}).`,
    );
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

/**
 * Contrat de métriques prospects (GET /api/metrics/contacts).
 *
 * Miroir exact de `server/services/metrics.ts`. Les écrans ne doivent JAMAIS
 * recalculer un total à partir de cartes plafonnées : ils lisent `totals`.
 */
export interface ContactMetrics {
  generatedAt: string;
  scope: { kind: 'admin' | 'agent'; userId: number | null };
  definitions: Record<string, string>;
  totals: {
    all: number;
    active: number;
    portfolio: number;
    pipeline: number;
    terminal: number;
    hiddenTerminal: number;
    dnc: number;
    missingPhone: number;
    archived: number;
    merged: number;
  };
  byStage: Record<string, { all: number; active: number; portfolio: number; pipeline: number }>;
  exclusions: {
    open: { terminal: number; dnc: number; missingPhone: number };
    archived: number;
    merged: number;
    activeMinusPipeline: number;
    total: number;
  };
}

/* ------------------------------------------------------------------ *
 * Espace prospect (Lot 3) — préférences de vue, vues enregistrées, dossier
 * ------------------------------------------------------------------ */

/**
 * Vue enregistrée côté serveur pour l'utilisateur connecté.
 *
 * `filters` reprend les query params de `GET /api/contacts` (`stage`, `city`,
 * `dueToday`, `called`…). Aucune vue n'est partagée entre deux comptes.
 */
export interface ContactSavedView {
  id: number;
  userId: number;
  name: string;
  filters: Record<string, string>;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Appel récent renvoyé par le dossier prospect. */
export interface ContactDossierCall {
  id: number;
  date: string | number | null;
  result: string | null;
  duration: number | null;
  notes: string | null;
  nextStep: string | null;
  nextStepAt: string | number | null;
  userName: string | null;
}

/** Note interne partagée du dossier. */
export interface ContactDossierNote {
  id: number;
  body: string;
  tags: string[] | null;
  createdAt: string | number | null;
  authorName: string | null;
}

/** Revue de coaching publiée sur un appel de ce prospect. */
export interface ContactDossierReview {
  id: number;
  callId: number;
  score: number;
  strengths: string | null;
  improvements: string | null;
  tags: string[] | null;
  publishedAt: string | number | null;
  createdAt: string | number | null;
}

/**
 * Charge utile unique du panneau latéral « Vue prospect ».
 *
 * Le serveur applique la politique de champs P1.5 : pour un agent, `contact`
 * ne contient que la liste blanche (pas de site, source, contactName…), et les
 * appels/revues sont ceux de l'agent. L'admin reçoit la fiche complète.
 */
export interface ContactChannel {
  id: number;
  contactId: number;
  kind: 'phone' | 'email';
  value: string;
  label: string | null;
  createdBy: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface ContactDossier {
  contact: import('../types').Contact;
  hidden: boolean;
  hiddenAt: string | number | null;
  campaign: { id: number; name: string; status: string } | null;
  calls: ContactDossierCall[];
  notes: ContactDossierNote[];
  /** Briefs récents adressés au lecteur (ou tous pour un admin). */
  briefs: Array<{ id: number; title: string; body: string | null; createdAt: string | number | null }>;
  coaching: {
    reviews: ContactDossierReview[];
    objections: Array<{ objection: string; occurrences: number }>;
  };
}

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
  contactName: string | null;
  phone: string | null;
  email: string | null;
  city: string | null;
  activity: string | null;
  googleRating: number | null;
  googleReviews: number | null;
  hasSite: string | null;
  siteUrl: string | null;
  siteStatus: string | null;
  stage: string | null;
  language: string | null;
  notes: string | null;
  assignedTo: number | null;
  lastCallAt: string | null;
  nextStepAt: string | null;
  dnc: number | boolean | null;
}

export interface LeadReasoning {
  primary: string;
  details: string[];
  timeBucket: 'morning' | 'afternoon' | 'evening';
  languageMatch: boolean | null;
  source: 'queue' | 'portfolio';
}

/** 200 de `GET /api/queue/next` (claim atomique). */
export interface QueueNextResult {
  /**
   * ADDITIF — origine de la fiche :
   *   • `queue` : item de campagne réel (claim en base) ;
   *   • `portfolio` : prospect assigné à l'agent mais absent de toute
   *     campagne exploitable. `item.id`, `campaign.id` et `claim.id` valent 0.
   */
  source?: 'queue' | 'portfolio';
  item: QueueItem;
  contact: AgentCallContact;
  campaign: QueueCampaignBase;
  claim: QueueClaim;
  /** Explication serveur de la priorité (additif). */
  reasoning?: LeadReasoning;
}

/**
 * Motifs d'un 204 de `GET /api/queue/next`, lus dans `X-Queue-Reason`.
 *
 * `disabled` est en pratique renvoyé en 403 par la route, mais on le garde ici
 * pour que l'UI n'affiche jamais un motif brut inconnu si le contrat évolue.
 */
export type QueueReason =
  | 'no_items'
  | 'manual'
  | 'paused'
  | 'quota_concurrent'
  | 'quota_daily_calls'
  | 'quota_daily_rdv'
  | 'disabled'
  /** Course perdue entre deux agents : la fiche vient d'être prise. */
  | 'not_available';

export interface QueueNextOutcome {
  /** `null` = 204, aucun lead disponible pour ce périmètre. */
  result: QueueNextResult | null;
  reason: QueueReason | null;
}

/** Ligne de `GET /api/queue/mine` : travail déjà réservé par l'agent. */
export interface AgentClaim {
  claim: QueueClaim;
  item: QueueItem;
  contact: AgentCallContact;
  campaign: QueueCampaignBase;
  reasoning?: LeadReasoning;
}

/* ------------------------------------------------------------------ *
 * Aperçu de la file en lecture seule (gate de formation)
 * ------------------------------------------------------------------ */

/**
 * Ce qui manque, décomposé selon les trois conditions de la N1.
 *
 * Le corps du 403 `training_required` voyage déjà dans `ApiError.payload` :
 * ces types décrivent ce que le poste d'appel doit AFFICHER, pas ce qu'il
 * invente.
 */
export interface TrainingGateMissing {
  /** Clés des modules requis non terminés. */
  modules: string[];
  /** Clés des modules dont le quiz n'est pas réussi. */
  quizzes: string[];
  /** Nombre de jeux de rôle publiés encore manquants. */
  roleplays: number;
}

/** Un motif de blocage, code par code. */
export interface TrainingGateDetail {
  code: string;
  label: string;
  moduleKey?: string;
  count?: number;
}

/** Corps du 403 `training_required`. */
export interface TrainingGatePayload {
  error: string;
  level: string;
  missing: TrainingGateMissing;
  resumeUrl: string;
  blockReason?: string | null;
  details?: TrainingGateDetail[];
}

/** Une fiche de l'aperçu — SANS claim, SANS réservation. */
export interface QueuePreviewLead {
  item: {
    id: number;
    campaignId: number;
    contactId: number;
    attempts: number;
    lastOutcome: string | null;
  };
  contact: {
    id: number;
    businessName: string | null;
    city: string | null;
    phone: string | null;
    activity: string | null;
  };
  campaign: { id: number; name: string };
}

/**
 * Réponse de `GET /api/queue/preview`.
 *
 * L'aperçu ne réserve RIEN : il montre ce qui attend l'agent (file ET
 * portefeuille) sans créer le moindre claim.
 */
export interface QueuePreview {
  readOnly: boolean;
  certified: boolean;
  level: string;
  missing: TrainingGateMissing;
  resumeUrl: string;
  blockReason: string | null;
  details: TrainingGateDetail[];
  counts: { queue: number; portfolio: number };
  queue: QueuePreviewLead[];
  portfolio: Array<{
    id: number;
    businessName: string | null;
    city: string | null;
    phone: string | null;
    activity: string | null;
  }>;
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

export type CallSessionState = 'dialing' | 'in_call' | 'ended';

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
  /** Échéance serveur de la session active (0056). */
  expiresAt: string | null;
  /** `completed` | `cancelled` | `expired`. */
  endedReason: string | null;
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

/* ------------------------------------------------------------------ *
 * SESSION DE PROSPECTION (Lot 2)
 * ------------------------------------------------------------------ */

export type ProspectingSessionStatus = 'active' | 'paused' | 'ended';
export type ProspectingQueueSource = 'queue' | 'portfolio' | 'mixed';

export interface ProspectingSkippedContact {
  contactId: number;
  reason: 'dnc' | 'missing_phone';
  skippedAt: string;
}

export interface ProspectingSessionRow {
  id: number;
  userId: number;
  status: ProspectingSessionStatus;
  objectiveCalls: number;
  objectiveRdv: number;
  queueSource: ProspectingQueueSource;
  campaignId: number | null;
  language: string | null;
  startedAt: string;
  pausedAt: string | null;
  pausedSeconds: number;
  skippedContacts: ProspectingSkippedContact[];
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProspectingSessionStats {
  calls: number;
  connected: number;
  rdv: number;
  followUps: number;
  connectedRate: number;
  durationSeconds: number;
  remainingClaims: number;
}

export interface ProspectingSessionCurrent {
  session: ProspectingSessionRow | null;
  stats: ProspectingSessionStats | null;
  /** Axes de coaching live dérivés des dispositions (additif). */
  coaching?: string[];
  /** Derniers objectifs terminés, pour préremplir la carte de démarrage. */
  lastObjectives?: { objectiveCalls: number; objectiveRdv: number } | null;
}

export interface ProspectingSessionStartInput {
  objectiveCalls?: number;
  objectiveRdv?: number;
  queueSource?: ProspectingQueueSource;
  campaignId?: number | null;
  language?: string | null;
}

export interface ProspectingSessionDebrief {
  session: ProspectingSessionRow;
  stats: ProspectingSessionStats;
  coaching: string[];
}

export interface ProspectingSessionHistory {
  sessions: ProspectingSessionDebrief[];
}


export interface StartCallSessionResult {
  session: CallSessionRow;
  contact: { id: number; businessName: string | null };
  replayed: boolean;
}

/**
 * DÉCISION DE PROCHAINE ACTION (V2 E2.4).
 *
 * Un appel ne se termine JAMAIS « sans suite » : l'agent choisit EXPLICITEMENT
 * l'une des trois issues. « Pas de relance » est une échappatoire, jamais un
 * défaut : elle se déclare et elle se justifie.
 *
 *   • `date`  : relancer à une date choisie — la date est conservée sur
 *                l'appel et la relance apparaît dans « À relancer » ;
 *   • `later` : relancer plus tard, sans date — le serveur programme la
 *                relance selon la cadence ;
 *   • `none`  : pas de relance — la justification est conservée sur l'appel.
 */
export type CallNextStepMode = 'date' | 'later' | 'none';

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
  /** OBLIGATOIRE : la suite que l'agent s'engage à mener. */
  nextStepMode?: CallNextStepMode | null;
  /** Justification obligatoire quand `nextStepMode === 'none'`. */
  nextStepReason?: string | null;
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
  /** Le compte rendu a été écrit (même si la fiche a été reprise ailleurs). */
  callRecorded: boolean;
  /** Complétion tardive d'un claim expiré détenu par cette session. */
  lateCompletion?: boolean;
}

/* ------------------------------------------------------------------ *
 * Chat interne (P2.1)
 * ------------------------------------------------------------------ */

/** Périmètre d'un canal : général, équipe, administration, custom, direct. */
export type ChatChannelKind = 'general' | 'team' | 'admin' | 'custom' | 'direct';

/** Membre d'un canal — alimente l'autocomplétion `@`. */
export interface ChatMember {
  id: number;
  name: string;
  role: string;
}

/** Niveau de notification personnel d'un canal (migration 0039). */
export type ChatNotifyLevel = 'all' | 'mentions' | 'none';

/**
 * Préférences PERSONNELLES d'un utilisateur sur un canal (migrations 0037/0039).
 *
 * Elles ne sont jamais partagées : le serveur ne joint que la ligne de
 * l'appelant. `true` (épinglé / en sourdine / masqué) est daté, ce qui permet
 * l'ordre « épinglés d'abord » et une future expiration.
 *
 * `notifyLevel` est TOUJOURS renvoyé par le serveur. Il reste optionnel dans ce
 * type client pour deux raisons : compatibilité avec les réponses d'un serveur
 * antérieur à 0039 et avec le helper optimiste de `useChat`. Utiliser
 * `channelNotifyLevel()` pour appliquer le repli legacy `muted` → `none`.
 *
 * Depuis le Lot 4b (migration 0041), cette valeur est le niveau EFFECTIF :
 * choix explicite du canal s'il existe, sinon `users.chat_notify_default`.
 */
export interface ChatChannelPrefs {
  pinned: boolean;
  muted: boolean;
  archived: boolean;
  notifyLevel?: ChatNotifyLevel;
  pinnedAt: string | null;
  mutedAt: string | null;
  archivedAt: string | null;
}

/**
 * Patch accepté par `PATCH /api/chat/channels/:id/prefs` (au moins une clé).
 *
 * `notifyLevel` et l'alias legacy `muted` sont mutuellement exclusifs : envoyer
 * les deux est refusé en 400 `invalid_prefs`.
 */
export interface ChatChannelPrefsPatch {
  pinned?: boolean;
  muted?: boolean;
  archived?: boolean;
  notifyLevel?: ChatNotifyLevel;
}

/** Réponse de `PATCH /api/chat/channels/:id/prefs`. */
export interface ChatChannelPrefsResult {
  prefs: ChatChannelPrefs;
}

/* ------------------------------------------------------------------ *
 * Signalements de messages (Lot 4b)
 * ------------------------------------------------------------------ */

/** Motif fermé d'un signalement. */
export type ChatReportReason = 'spam' | 'harassment' | 'offensive' | 'other';

/** Statut de modération d'un signalement. */
export type ChatReportStatus = 'pending' | 'resolved' | 'dismissed';

/** Filtre de la file admin — `all` retire le filtre de statut. */
export type ChatReportStatusFilter = ChatReportStatus | 'all';

/** Signalement tel que renvoyé par `POST /api/chat/messages/:id/report`. */
export interface ChatReportCreated {
  id: number;
  messageId: number;
  status: 'pending';
  createdAt: string;
}

/** Canal minimal d'un signalement — jamais son contenu. */
export interface ChatReportChannel {
  id: number;
  slug: string;
  name: string;
  kind: ChatChannelKind;
  isArchived: boolean;
}

/** Signalant ; `null` si le compte a été purgé (FK SET NULL). */
export interface ChatReportReporter {
  id: number;
  name: string;
}

/**
 * Ligne de la file de modération.
 *
 * CONFIDENTIALITÉ : `messagePreview` est TOUJOURS `null` pour un canal
 * `direct`, y compris pour un admin non participant. Le serveur ne sélectionne
 * même pas le corps du DM ; `messageDeleted` suffit à l'interface pour afficher
 * « Message supprimé ».
 */
export interface ChatReport {
  id: number;
  messageId: number;
  channel: ChatReportChannel;
  reporter: ChatReportReporter | null;
  reason: ChatReportReason;
  note: string | null;
  status: ChatReportStatus;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: number | null;
  resolutionNote: string | null;
  messageDeleted: boolean;
  messageAuthorName: string | null;
  messagePreview: string | null;
}

/** Compteurs indépendants de l'onglet courant. */
export interface ChatReportCounts {
  pending: number;
  resolved: number;
  dismissed: number;
}

/** Réponse de `GET /api/admin/chat/reports`. */
export interface ChatReportsPage {
  reports: ChatReport[];
  counts: ChatReportCounts;
  hasMore: boolean;
  /** Curseur opaque `created_at|id` de la dernière ligne, ou `null`. */
  nextCursor: string | null;
}

/** Décision de modération (resolve / dismiss / tombstone). */
export interface ChatReportDecision {
  id: number;
  messageId: number;
  status: 'resolved' | 'dismissed';
  resolvedAt: string;
  resolvedBy: number;
  resolutionNote: string | null;
}

/** Réponse de `POST /api/admin/chat/reports/:id/tombstone`. */
export interface ChatReportTombstoneResult {
  report: ChatReportDecision;
  message: {
    id: number;
    channelId: number;
    deletedAt: string;
    deletedBy: number;
  };
}

/**
 * Canal tel que renvoyé par `GET /api/chat/channels`.
 *
 * `unread` est calculé par le serveur (`chat_reads.last_read_at`), jamais par
 * le client : deux onglets ouverts ne peuvent pas se contredire.
 *
 * `prefs` regroupe les réglages de l'UTILISATEUR COURANT. Les canaux masqués
 * (`prefs.archived`) ou globalement archivés sont absents de la liste par
 * défaut ; `channels({ includeArchived: true })` les renvoie pour la vue
 * « Archivés ».
 */
export interface ChatChannel {
  id: number;
  slug: string;
  name: string;
  kind: ChatChannelKind;
  teamId: number | null;
  /** Auteur de la création (admin pour un custom, initiateur pour un direct). */
  createdBy: number | null;
  /** Masqué de la liste ; l'historique reste lisible, l'écriture est refusée. */
  isArchived: boolean;
  /** Paire ordonnée d'un direct (`min:max`), NULL pour les autres canaux. */
  directKey: string | null;
  createdAt: string | null;
  unread: number;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  members: ChatMember[];
  /** Réglages personnels de l'appelant sur ce canal. */
  prefs: ChatChannelPrefs;
}

/** Référence minimale renvoyée par les créations/modifications. */
export interface ChatChannelRef {
  id: number;
  slug: string;
  name: string;
  kind: ChatChannelKind;
  isArchived: boolean;
}

/** Personne joignable en message direct — jamais email ni mot de passe. */
export interface ChatPerson {
  id: number;
  name: string;
  role: string;
}

/**
 * Métadonnées admin d'un fil direct. Contrat de confidentialité : aucun corps
 * de message, aucun aperçu — uniquement participants, volume et activité.
 */
export interface ChatAdminDirectMetadata {
  channelId: number;
  slug: string;
  createdAt: string;
  isArchived: boolean;
  participants: ChatMember[];
  messageCount: number;
  lastMessageAt: string | null;
}

export type ChatReactionCode =
  | 'thumbs_up'
  | 'heart'
  | 'laugh'
  | 'tada'
  | 'eyes'
  | 'check';

export interface ChatReaction {
  reaction: ChatReactionCode;
  count: number;
  /** L'utilisateur courant a-t-il posé cette réaction ? */
  reactedByMe: boolean;
}

/** Réponse de `POST /api/chat/messages/:id/reactions`. */
export interface ChatReactionToggleResult {
  messageId: number;
  reaction: ChatReactionCode;
  /** `true` = ajoutée, `false` = retirée. */
  added: boolean;
  reactions: ChatReaction[];
}

/** Métadonnées d'une pièce jointe — les octets ne transitent jamais en JSON. */
export interface ChatAttachment {
  id: number;
  filename: string;
  mime: ChatAttachmentMime;
  size: number;
  /**
   * Type métier décidé par le serveur (Lot 4d) : une archive ZIP contenant un
   * DOCX est servie en `application/zip` mais reste un « fichier ». Optionnel
   * pour rester compatible avec les réponses antérieures et les fixtures : le
   * client retombe alors sur le MIME.
   */
  kind?: ChatAttachmentKind;
}

/**
 * Brouillon serveur du composeur. `updatedAt` permet au client d'ignorer une
 * réponse plus ancienne qu'un enregistrement local dans le même contexte.
 * Aucun identifiant de canal ou d'utilisateur n'est nécessaire côté client.
 */
export interface ChatDraft {
  body: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: number;
  channelId: number;
  authorId: number | null;
  authorName: string | null;
  body: string;
  mentions: number[];
  createdAt: string;
  /** Dernière modification par l'auteur, null si jamais modifié. */
  editedAt: string | null;
  /** Tombstone : corps vide, message affiché comme supprimé. */
  deletedAt: string | null;
  /** Auteur de la suppression (auteur ou admin modérateur). */
  deletedBy: number | null;
  /** Message racine du fil, null pour un message racine. */
  parentMessageId: number | null;
  /** Nombre de réponses du fil ; toujours 0 sur une réponse. */
  replyCount: number;
  /** Date de la dernière réponse du fil ; null si aucune réponse. */
  lastReplyAt: string | null;
  /**
   * Réponses non lues du fil pour l'appelant (Lot 4a). Toujours 0 sur une
   * réponse ; le serveur l'agrège pour la page de racines en une requête.
   */
  threadUnread: number;
  /** Agrégat des réactions ; vide pour un message supprimé. */
  reactions: ChatReaction[];
  /** Métadonnées des images ou notes vocales ; vide pour un message supprimé. */
  attachments: ChatAttachment[];
  /**
   * Provenance d'un TRANSFERT (Lot 4c). Absent/null = message saisi dans ce
   * canal. Les pièces jointes de la source ne sont jamais copiées.
   * Optionnels pour rester compatibles avec les réponses d'un serveur antérieur
   * et les fixtures de test ; le serveur actuel envoie toujours la valeur.
   */
  forwardedFromMessageId?: number | null;
  forwardedFromAuthorId?: number | null;
  forwardedFromAuthorName?: string | null;
  /**
   * L'appelant a-t-il un signet personnel sur ce message (Lot 4a) ?
   * Optionnel pour rester compatible avec les réponses d'un serveur antérieur
   * et les fixtures de test ; `true` est la seule valeur affirmative.
   */
  bookmarked?: boolean;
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

/**
 * Signet personnel tel que renvoyé par `GET /api/chat/bookmarks`.
 *
 * `body` est TOUJOURS null pour un tombstone ; `deleted` porte le marqueur.
 * `rootMessageId` évite au client de reconstruire la règle racine/réponse :
 * cliquer un signet ouvre le fil de cette racine (`GET /messages/:id/replies`),
 * même si la racine n'est plus dans la page de messages chargée.
 */
export interface ChatBookmark {
  messageId: number;
  rootMessageId: number;
  channel: ChatChannelRef;
  authorId: number | null;
  authorName: string | null;
  body: string | null;
  createdAt: string;
  editedAt: string | null;
  deleted: boolean;
  parentMessageId: number | null;
  bookmarkedAt: string;
}

export interface ChatBookmarksPage {
  bookmarks: ChatBookmark[];
  hasMore: boolean;
  /** Curseur composite de la dernière ligne renvoyée. */
  nextBefore: string | null;
  nextBeforeId: number | null;
}

/** Épingle de canal — le message est toujours une racine non supprimée. */
export interface ChatPin {
  messageId: number;
  channelId: number;
  pinnedAt: string;
  pinnedBy: number | null;
  pinnedByName: string | null;
  authorId: number | null;
  authorName: string | null;
  body: string;
  createdAt: string;
  editedAt: string | null;
  parentMessageId: number | null;
}

export interface ChatPinsResult {
  pins: ChatPin[];
  limit: number;
}

/** Réponse de `POST`/`DELETE /api/chat/channels/:id/pins/:messageId`. */
export interface ChatPinToggleResult {
  channelId: number;
  messageId: number;
  pinned: boolean;
  count: number;
}

/**
 * Résultat de `GET /api/chat/search`. Le serveur n'a déjà renvoyé que des
 * canaux accessibles : l'écran n'a aucun filtre d'autorisation à refaire.
 */
export interface ChatSearchResult {
  id: number;
  channelId: number;
  channelSlug: string;
  channelName: string;
  channelKind: ChatChannelKind;
  authorId: number | null;
  authorName: string | null;
  body: string;
  createdAt: string;
  parentMessageId: number | null;
  /** Une réponse de fil ; `rootMessageId` porte alors la racine. */
  isReply: boolean;
  /** Id de la racine : la réponse elle-même pour un message racine. */
  rootMessageId: number;
}

export interface ChatSearchPage {
  results: ChatSearchResult[];
  hasMore: boolean;
}

/**
 * Accusés de lecture (Lot 3).
 *
 * - Direct : le curseur de L'AUTRE participant, jamais une liste.
 * - Groupe : un agrégat (`readCount` / `totalMembers`) et le curseur le plus
 *   récent, jamais les curseurs individuels. L'appelant est exclu des deux
 *   compteurs : « Lu par 2/3 » compte les autres membres du canal.
 */
export interface ChatDirectPeerReceipt {
  userId: number;
  lastReadAt: string | null;
  hasRead: boolean;
}

export interface ChatDirectReceipts {
  mode: 'direct';
  channelId: number;
  messageId: number;
  lastMessageAt: string;
  peer: ChatDirectPeerReceipt;
}

export interface ChatGroupReceipts {
  mode: 'group';
  channelId: number;
  messageId: number;
  readCount: number;
  totalMembers: number;
  lastMessageId: number;
  lastMessageAt: string;
  lastReadAt: string | null;
}

export type ChatMessageReceipts = ChatDirectReceipts | ChatGroupReceipts;

/** Réponse de `GET /api/chat/messages/:id/replies`. */
export interface ChatMessageRepliesPage {
  /** Le message racine, même s'il a été supprimé entre-temps (tombstone). */
  root: ChatMessage;
  /** Réponses actives ou tombstonées, ordre chronologique croissant. */
  replies: ChatMessage[];
  /** `true` s'il reste des réponses plus anciennes à charger. */
  hasMore: boolean;
}

/**
 * Réponse de `POST /api/chat/channels/:id/leave`.
 *
 * - `custom` : la membership est supprimée (`left: true`) ; si l'appelant
 *   était le dernier membre, le canal est archivé (`channelArchived: true`) ;
 * - `direct` : le fil est seulement masqué pour l'appelant (`hidden: true`) ;
 *   il réapparaît à la prochaine activité ou via `POST /api/chat/direct`
 *   (`resurfacePolicy: 'new_message_or_reopen'`) ;
 * - `general` / `team` / `admin` : refusé (400 `CHANNEL_NOT_LEAVABLE`).
 */
export interface LeaveChannelResult {
  channelId: number;
  kind: ChatChannelKind;
  left: boolean;
  hidden?: boolean;
  resurfacePolicy?: 'new_message_or_reopen';
  channelArchived?: boolean;
}

/** Réponse de `DELETE /api/chat/channels/:id/leave-request`. */
export interface ChatCancelLeaveRequestResult {
  channelId: number;
  cancelled: boolean;
}

/**
 * Réponse de `POST /api/chat/channels/:id/unread`.
 *
 * Le curseur recule juste avant le dernier message : `unread` vaut donc au
 * moins 1. Aucun compteur n'est stocké, il reste cohérent avec `listChannels`.
 */
export interface ChatMarkUnreadResult {
  channelId: number;
  lastReadAt: string;
  unread: number;
}

/**
 * Résultat de `POST /api/chat/messages/:rootId/read` (Lot 4a).
 * Le serveur calcule lui-même le dernier id de réponse ; le client ne peut
 * donc pas avancer le curseur au-delà de ce qu'il a réellement reçu.
 */
export interface ChatThreadReadResult {
  rootMessageId: number;
  lastReadMessageId: number;
  threadUnread: number;
}

/**
 * Bornes de l'upload chat (miroir du contrat serveur Lot 4d).
 *
 * Trois types métier, deux plafonds : images et notes vocales restent à 2 Mio,
 * les documents (PDF/ZIP, dont docx/xlsx qui sont des archives ZIP) montent à
 * 10 Mio. Le serveur reste seul juge : il re-sniffe les octets et applique le
 * quota glissant de 50 Mio / 24 h.
 */
export const CHAT_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const CHAT_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** Ancien nom du plafond image/audio, conservé pour les appelants existants. */
export const CHAT_ATTACHMENT_MAX_BYTES = CHAT_IMAGE_MAX_BYTES;
/** Plafond dur de l'upload : aucun type ne dépasse la borne documentaire. */
export const CHAT_ATTACHMENT_UPLOAD_MAX_BYTES = CHAT_FILE_MAX_BYTES;
/** Nombre maximal de pièces jointes par message. */
export const CHAT_ATTACHMENT_MAX = 3;
/** Formats images (Lot 2) — le serveur revalide par signature binaire. */
export const CHAT_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
/** Notes vocales (Lot 4c) — conteneurs produits par MediaRecorder. */
export const CHAT_AUDIO_MIME_TYPES = ['audio/webm', 'audio/mp4', 'audio/ogg'] as const;
/**
 * Documents (Lot 4d). DOCX et XLSX sont des archives ZIP : le serveur les
 * reconnaît par leur signature `PK` et les stocke sous `application/zip` en
 * conservant le nom d'origine. Ces deux MIME restent donc acceptés côté
 * sélecteur de fichiers, même s'ils ne sont jamais renvoyés par l'API.
 */
export const CHAT_FILE_MIME_TYPES = ['application/pdf', 'application/zip'] as const;
export const CHAT_FILE_EXTRA_MIME_TYPES = [
  'application/x-zip-compressed',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
] as const;
/** Contrat complet accepté par l'upload (images + audio + documents). */
export const CHAT_ATTACHMENT_MIME_TYPES = [
  ...CHAT_IMAGE_MIME_TYPES,
  ...CHAT_AUDIO_MIME_TYPES,
  ...CHAT_FILE_MIME_TYPES,
] as const;
export const CHAT_ATTACHMENT_KINDS = ['image', 'audio', 'file'] as const;
export type ChatImageMime = (typeof CHAT_IMAGE_MIME_TYPES)[number];
export type ChatAudioMime = (typeof CHAT_AUDIO_MIME_TYPES)[number];
export type ChatFileMime = (typeof CHAT_FILE_MIME_TYPES)[number];
export type ChatAttachmentMime = ChatImageMime | ChatAudioMime | ChatFileMime;
export type ChatAttachmentKind = (typeof CHAT_ATTACHMENT_KINDS)[number];

/**
 * Délai de téléchargement des documents.
 *
 * 15 s suffit pour les en-têtes d'un objet S3, mais un PDF/ZIP de 10 Mio sur
 * une connexion mobile lente peut légitimement dépasser : le client laisse
 * alors plus de temps avant d'abandonner. Les images/audio gardent
 * `REQUEST_TIMEOUT` (2 Mio, aperçu immédiat).
 */
export const CHAT_FILE_DOWNLOAD_TIMEOUT = { ms: 60_000 };

/** Type d'aperçu d'une pièce jointe, déduit du MIME (pur, SSR-safe). */
export function chatAttachmentKindForMime(
  mime: string | null | undefined,
): ChatAttachmentKind {
  const normalized = (mime ?? '').toLowerCase();
  if (normalized.startsWith('image/')) return 'image';
  if (normalized.startsWith('audio/')) return 'audio';
  return 'file';
}

/**
 * Envoie UNE pièce jointe (multipart, champ `file`) avec progression.
 *
 * Images 2 Mio, audio 2 Mio, PDF/ZIP 10 Mio : la validation locale du
 * composeur donne un retour immédiat, mais le serveur reste seul juge du type
 * réel (sniffing binaire), de la taille et du quota. Le `Content-Type` déclaré
 * n'est jamais une preuve.
 */
export async function uploadChatAttachment(
  channelId: number,
  file: File,
  onProgress?: (percent: number) => void,
): Promise<ChatAttachment> {
  const formData = new FormData();
  // Troisième argument : le navigateur conserve le nom d'origine dans le
  // multipart ; le serveur le nettoie de toute façon avant stockage.
  formData.append('file', file, file.name);
  const result = await uploadWithProgress<{ attachment: ChatAttachment }>(
    `/chat/channels/${channelId}/attachments`,
    formData,
    { onProgress, fallbackMessage: "Envoi de la pièce jointe impossible" },
  );
  return result.attachment;
}

/**
 * Récupère les octets d'une pièce jointe AVEC le jeton (fetch + Blob).
 *
 * Un `<img src="/api/chat/attachments/…">` ne porte pas l'en-tête
 * Authorization et casserait derrière Cloudflare Pages → Railway. L'appelant crée ensuite
 * un object URL et le révoque au démontage.
 *
 * `kind` allonge le délai pour les documents : un PDF de 10 Mio n'a pas le
 * même profil qu'un aperçu d'image de 2 Mio. Pour un fichier, l'appelant ne
 * déclenche ce fetch qu'au clic (jamais au montage).
 */
export async function chatAttachmentBlob(
  attachmentId: number,
  kind: ChatAttachmentKind = 'image',
): Promise<Blob> {
  const limitedFor = rateLimitRemainingSeconds();
  if (limitedFor > 0) throw localRateLimitApiError(limitedFor);

  await refreshTokenIfNeeded();
  const token = getToken();
  const timeout = kind === 'file' ? CHAT_FILE_DOWNLOAD_TIMEOUT.ms : REQUEST_TIMEOUT.ms;

  let res: Response;
  try {
    res = await fetch(`${API_BASE}/chat/attachments/${attachmentId}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    if (isAbortError(error)) throw new ApiTimeoutError(timeout);
    throw new ApiNetworkError();
  }

  if (res.status === 429) {
    const body = await res.json().catch(() => null);
    throw rateLimitedApiError(res.headers.get('Retry-After'), asPayload(body));
  }
  if (res.status === 401) {
    const body = await res.json().catch(() => null);
    throw unauthorizedApiError(body);
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw httpApiError(
      res.status,
      data,
      res.headers.get('Retry-After'),
      res.status === 404 ? 'Pièce jointe introuvable.' : 'Téléchargement impossible.',
    );
  }

  // Une page HTML signifie que l'API n'a pas été atteinte (mauvais VITE_API_URL).
  const type = res.headers.get('Content-Type') || '';
  if (type.includes('text/html')) {
    throw new Error("Réponse inattendue : l'API n'a pas été atteinte (VITE_API_URL absent ?).");
  }
  return res.blob();
}

/**
 * Traduit les refus du stockage de pièces jointes en messages actionnables.
 *
 * Les codes sont stables (S2) ; le texte serveur peut évoluer sans casser
 * l'écran. Utilisé par le composeur (échec d'upload) et l'aperçu (échec de
 * téléchargement), y compris quand `uploadAttachment` renvoie `null`.
 */
export function chatAttachmentErrorMessage(
  err: unknown,
  fallback = 'Pièce jointe indisponible. Réessayez.',
): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'attachment_quota_exceeded': {
        const retry = err.retryAfter ? ` Réessayez dans ${err.retryAfter} s.` : '';
        return `Quota de pièces jointes atteint (50 Mio sur 24 h).${retry}`;
      }
      case 'attachment_storage_unavailable':
        return 'Le stockage des pièces jointes est momentanément indisponible. Réessayez dans un instant.';
      case 'attachment_not_found':
        return 'Cette pièce jointe n’existe plus.';
      case 'attachment_forbidden':
        return 'Cette pièce jointe appartient à un autre utilisateur.';
      case 'attachment_too_large':
        return 'Pièce jointe trop volumineuse : 10 Mio maximum.';
      case 'unsupported_attachment_type':
        return 'Format non supporté : PDF, ZIP, DOCX ou XLSX uniquement pour un document.';
      default:
        return err.message || fallback;
    }
  }
  return err instanceof Error && err.message ? err.message : fallback;
}

/**
 * Télécharge une pièce jointe « fichier » au clic.
 *
 * Aucun octet n'est chargé avant l'appel : un PDF de 10 Mio ne doit pas être
 * aspiré au montage de la conversation. L'anchor est créé à la volée (pas de
 * `href` public, donc pas de fuite de jeton) et l'object URL est révoqué après
 * le démarrage du téléchargement.
 */
export async function downloadChatAttachment(
  attachment: Pick<ChatAttachment, 'id' | 'filename'> &
    Partial<Pick<ChatAttachment, 'mime' | 'kind'>>,
): Promise<void> {
  const kind = attachment.kind ?? chatAttachmentKindForMime(attachment.mime);
  const blob = await chatAttachmentBlob(attachment.id, kind);
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = attachment.filename || 'piece-jointe';
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // Le clic est asynchrone côté navigateur : révoquer immédiatement peut
    // annuler le téléchargement sur certains moteurs.
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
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

/**
 * Performance par agent (`GET /api/dashboard/agent-performance`, admin only).
 *
 * Ce sont les KPI PERSONNELS de chaque commercial, calculés par le serveur
 * (`getPersonalKpiSummary`) et servis depuis un cache de 60 s. L'écran ne
 * recalcule rien : il affiche `kpis` tel quel.
 */
export interface DashboardAgentPerformanceRow {
  userId: number;
  name: string;
  disabled: boolean;
  workspacePath: string;
  kpis: Record<KpiPeriod, PersonalKpis>;
}

export interface DashboardAgentPerformance {
  range: { fromISO: string; toISO: string; label: string; days: number };
  agents: DashboardAgentPerformanceRow[];
  /** Horodatage du calcul servi (peut précéder la requête de moins de 60 s). */
  generatedAt: string;
  cacheTtlSeconds: number;
}

/* ------------------------------------------------------------------ *
 * Relances — définition UNIQUE côté serveur (Vague 2)
 * ------------------------------------------------------------------ */

/**
 * Une relance due, telle que renvoyée par `GET /api/calls/due`.
 *
 * `id` et `callId` sont l'appel porteur (contrat historique) ; `lastCallAt` est
 * la date de ce dernier appel et `stage` l'étape du prospect. Le nombre total
 * de relances n'est jamais `items.length` : la liste peut être plafonnée.
 */
export interface FollowUpSummaryItem {
  id: number;
  callId: number;
  contactId: number;
  lastCallAt: string | number | Date | null;
  callDate: string | number | Date | null;
  nextStep: string | null;
  nextStepAt: string | number | Date;
  businessName: string | null;
  city: string | null;
  phone: string | null;
  stage: string | null;
  overdue: boolean;
  dueToday: boolean;
}

/** Réponse de `GET /api/calls/due` — compteurs + liste ordonnée. */
export interface FollowUpSummary {
  definition: string;
  total: number;
  overdue: number;
  today: number;
  /** Compat : même valeur que `total`. */
  due: number;
  items: FollowUpSummaryItem[];
}

/** Événement fenêtre : une relance a été reportée/traitée, le badge se met à jour. */
export const FOLLOWUPS_CHANGED_EVENT = 'crm:followups-changed';

/* ------------------------------------------------------------------ *
 * Mon suivi (V2) — historique personnel, tendance, axes de coaching
 * ------------------------------------------------------------------ */

/** Fenêtres proposées par l'écran « Mon suivi ». */
export const TRACKING_DAYS = [7, 14, 30] as const;
export type TrackingDays = (typeof TRACKING_DAYS)[number];

/** Un jour de la série — présent même sans activité (`calls: 0`). */
export interface TrackingDayPoint {
  /** Date locale Zurich `YYYY-MM-DD`. */
  date: string;
  calls: number;
  /** Appels décrochés (même définition que `connected` des KPI). */
  reached: number;
  conversations: number;
  rdv: number;
  deals: number;
  talkTimeSeconds: number;
}

/** Comparaison serveur avec la fenêtre précédente de même longueur. */
export interface TrackingMetricComparison {
  previous: number;
  /** `current - previous` (pour un taux, en points). */
  change: number;
  /** Taux relatif, `null` quand la période précédente est à zéro. */
  delta: number | null;
  direction: 'up' | 'down' | 'flat';
}

export interface TrackingNextAction {
  id: number;
  contactId: number;
  callDate: string | number | Date | null;
  nextStep: string | null;
  nextStepAt: string | number | Date;
  businessName: string | null;
  city: string | null;
  phone: string | null;
  overdue: boolean;
}

export interface TrackingCoachingAxis {
  kind: 'tag' | 'improvement';
  label: string;
  occurrences: number;
}

/** Réponse de `GET /api/me/tracking?days=7|14|30`. */
export interface PersonalTracking {
  days: TrackingDays;
  period: { from: string; to: string; days: number };
  previousPeriod: { from: string; to: string };
  series: TrackingDayPoint[];
  totals: {
    calls: number;
    reached: number;
    conversations: number;
    rdv: number;
    deals: number;
    talkTimeSeconds: number;
    /** Même formule que `PersonalKpis.conversionRate` (rdv / appels, 0..1). */
    conversionRate: number;
  };
  comparison: {
    calls: TrackingMetricComparison;
    reached: TrackingMetricComparison;
    rdv: TrackingMetricComparison;
    deals: TrackingMetricComparison;
    conversionRate: TrackingMetricComparison;
    talkTimeSeconds: TrackingMetricComparison;
  };
  nextActions: { count: number; items: TrackingNextAction[] };
  coaching: { publishedReviews: number; axes: TrackingCoachingAxis[] };
}

/* ------------------------------------------------------------------ *
 * Carte de brief (E1.1) — projection structurée des briefs
 * ------------------------------------------------------------------ */

/**
 * Un brief lu comme une CARTE, pas comme un texte libre.
 *
 * La projection est faite par le serveur (`GET /api/me/briefs`) : le front ne
 * réécrit pas les rubriques, il les affiche. Les replis y sont déjà
 * appliqués (objectif = titre, action attendue = confirmation de lecture).
 *
 * `audience` ne contient jamais le nom d'un pair : c'est « Vous » ou
 * « L'équipe », jamais « Alice, Bob et 3 autres ».
 */
export interface AgentBriefCard {
  id: number;
  title: string;
  /** Objectif de la journée. */
  objective: string;
  /** Consigne : quoi faire. */
  action: string | null;
  /** Échéance : quand. */
  timing: string | null;
  /** Destinataire : qui est concerné. */
  audience: string;
  /** Action attendue de l'agent. */
  expected: string;
  /** Note complémentaire résiduelle, rendue À PART des cinq rubriques. */
  note: string | null;
  /** Rubriques effectives, dans l'ordre d'affichage. */
  sections: BriefSectionValues;
  priority: BriefPriority;
  expiresAt: string | null;
  /** Vrai si expiré : l'historique reste lisible et acquittable. */
  expired: boolean;
  /** Texte d'origine, conservé pour compatibilité — jamais rendu sous les rubriques. */
  body: string | null;
  publishedAt: string | null;
  publishedBy: string | null;
  /** Accusé de lecture DU LECTEUR. */
  acked: boolean;
  ackedAt: string | null;
  /** Lien profond vers le brief. */
  link: string;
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

/** Une ville et son nombre de prospects pour un agent. */
export interface DistributionCityCount {
  city: string;
  count: number;
}

/**
 * Portefeuille agrégé d'un agent actif.
 *
 * L'API ne renvoie aucune coordonnée de prospect : seulement le nom et
 * l'e-mail professionnels de l'agent, et des compteurs par ville.
 */
export interface DistributionAgent {
  id: number;
  name: string;
  email: string;
  /** Prospects actifs assignés, ville renseignée ou non. */
  totalProspects: number;
  /** Villes distinctes comportant au moins un prospect. */
  cityCount: number;
  /** Cinq villes les plus fournies, pour le tableau compact. */
  topCities: DistributionCityCount[];
  /** Liste complète des villes, du plus grand volume au plus petit. */
  cities: DistributionCityCount[];
  /** Dernier appel enregistré par l'agent, ou `null` s'il n'a jamais appelé. */
  lastCallAt: string | null;
}

/** Totaux globaux affichés en tête de `/admin/repartition`. */
export interface DistributionTotals {
  unassigned: number;
  assigned: number;
  activeAgents: number;
  /** Somme des portefeuilles des agents actifs affichés. */
  activeAgentProspects: number;
  /** Reliquat détenu par des comptes hors tableau (désactivés, admin, autres rôles). */
  inactiveOwnerProspects: number;
  inactiveOwnerAccounts: number;
}

/** Réponse de `GET /api/admin/distribution` (lecture seule, admin). */
export interface DistributionSnapshot {
  generatedAt: string;
  totals: DistributionTotals;
  agents: DistributionAgent[];
}

/**
 * Un lot d'attribution, tel que l'historique le restitue.
 *
 * `kind` distingue un lot daté (`batch`), un retrait motivé (`withdrawal`) et
 * un mouvement historique sans échéance (`assignment`). `closedReason` dit
 * pourquoi le lot s'est fermé (échéance, retour de reliquat, départ…).
 */
export interface AssignmentBatchHistoryItem {
  id: string;
  kind: 'batch' | 'withdrawal' | 'assignment';
  note: string | null;
  matched: number;
  changed: number;
  createdAt: string;
  dueAt: string | null;
  closedAt: string | null;
  closedReason: string | null;
  undoneAt: string | null;
  target: { id: number; name: string; email: string } | null;
  createdBy: { id: number; name: string } | null;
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

/* ------------------------------------------------------------------ *
 * Académie de formation (V2 lot 2) — certification N1
 * ------------------------------------------------------------------ */

/**
 * Statut d'un élément de parcours : une leçon, un module.
 *
 * `completed` est TERMINAL : une leçon terminée ne peut pas revenir en cours.
 */
export type TrainingProgressStatus = 'not_started' | 'in_progress' | 'completed';

/** Cycle de vie d'un jeu de rôle : brouillon → envoyé → publié. */
export type TrainingRoleplayStatus = 'draft' | 'submitted' | 'published';

/**
 * Origine d'une certification.
 *
 * - `legacy`         : reprise d'un agent déjà en activité (migration 0013) ;
 * - `assessment`     : parcours validé (quiz + jeux de rôle) ;
 * - `admin_override` : dérogation d'un administrateur.
 */
export type TrainingCertificationSource = 'legacy' | 'assessment' | 'admin_override';

/** Cycle de vie d'une certification. */
export type TrainingCertificationStatus = 'active' | 'revoked' | 'expired';

/**
 * CE QUI MANQUE pour obtenir la N1.
 *
 * Le discriminant est stable : l'interface peut afficher une icône par code
 * sans lire le libellé. `moduleKey` désigne le module concerné, `count` le
 * nombre de jeux de rôle encore à publier.
 */
export type TrainingMissingCode =
  | 'catalogue_unavailable'
  | 'module_not_completed'
  | 'quiz_not_passed'
  | 'roleplays_missing'
  | 'certification_revoked'
  | 'certification_expired'
  | 'certification_partial'
  | 'can_close_required';

/** Capacités certifiables (miroir de `server/services/training.ts`). */
export const CERTIFICATION_CAPABILITIES = [
  'call',
  'book_meeting',
  'close_deal',
  'view_amounts',
] as const;

export type CertificationCapability = (typeof CERTIFICATION_CAPABILITIES)[number];

export const CERTIFICATION_CAPABILITY_LABELS: Record<CertificationCapability, string> = {
  call: 'Appeler',
  book_meeting: 'Poser un rendez-vous',
  close_deal: 'Conclure un deal',
  view_amounts: 'Voir les montants',
};

export interface TrainingMissingItem {
  code: TrainingMissingCode;
  /** Phrase lisible, en français. */
  label: string;
  moduleKey?: string;
  count?: number;
}

/** La preuve opposable : qui, quel niveau, sur quel contenu, et pourquoi révoquée. */
export interface TrainingCertification {
  id: number;
  level: string;
  source: TrainingCertificationSource;
  status: TrainingCertificationStatus;
  score: number | null;
  issuedAt: string | null;
  /** `null` = pas d'expiration. */
  expiresAt: string | null;
  grantedBy: number | null;
  revokedAt: string | null;
  revokeReason: string | null;
  /** Version du contenu sur laquelle la personne a été évaluée. */
  contentVersion: string | null;
  /** Capacités couvertes ; une liste vide ne couvre rien. */
  capabilities: CertificationCapability[];
  /** Toutes les capacités sont couvertes (N1 historique). */
  isComplete: boolean;
}

/**
 * État de formation d'un agent — la réponse à « peut-il phoner ? ».
 *
 * `certified` est l'UNIQUE booléen d'accès : il est faux si la dernière
 * certification est révoquée ou expirée, même si le parcours est complet.
 */
export interface TrainingStatus {
  userId: number;
  certified: boolean;
  /** Le parcours seul accorde la N1 (sans compter une certification existante). */
  eligible: boolean;
  capabilities: CertificationCapability[];
  canCall: boolean;
  canBookMeeting: boolean;
  canCloseDeal: boolean;
  canViewAmounts: boolean;
  fullyCertified: boolean;
  level: string;
  contentVersion: string;
  certification: TrainingCertification | null;
  modules: {
    total: number;
    completed: number;
    quizzesPassed: number;
    quizzesTotal: number;
  };
  roleplays: {
    published: number;
    required: number;
  };
  /** Vide si l'agent est certifié. */
  missing: TrainingMissingItem[];
  /** Phrase unique pour le bandeau du poste d'appel. `null` si certifié. */
  blockReason: string | null;
}

/** Progression d'un module, vue agent. */
export interface TrainingModuleProgress {
  moduleId: number;
  moduleKey: string;
  title: string;
  isRequired: boolean;
  percent: number;
  status: TrainingProgressStatus;
  lessonsCompleted: number;
  lessonsTotal: number;
  completedAt: string | null;
  updatedAt: string | null;
}

/** Leçon d'un module (le corps n'est présent que sur le détail d'un module). */
export interface TrainingLesson {
  id: number;
  key: string;
  title: string;
  kind: string;
  durationMinutes: number;
  orderIndex: number;
  body?: string;
  progress?: {
    status: TrainingProgressStatus;
    completedAt: string | null;
    lastSeenAt: string | null;
  };
}

/**
 * Question exposée AVANT une tentative.
 *
 * NI `correctIndex` NI `explanation` : ce sont la réponse et le débriefing. Ils
 * n'arrivent qu'avec le retour de la tentative.
 */
export interface TrainingQuizQuestion {
  id: number;
  key: string;
  prompt: string;
  options: string[];
  orderIndex: number;
}

/** Résumé d'un quiz (sans les questions). */
export interface TrainingQuizSummary {
  id: number;
  key: string;
  title: string;
  passingScore: number;
  maxAttempts: number;
  questionCount: number;
}

/** Quiz complet, questions comprises (toujours sans la bonne réponse). */
export interface TrainingQuizDetail extends TrainingQuizSummary {
  questions: TrainingQuizQuestion[];
}

/** Résultat d'un quiz pour un agent. */
export interface TrainingQuizResult {
  quizId: number;
  quizKey: string;
  moduleKey: string;
  title: string;
  passingScore: number;
  maxAttempts: number;
  attempts: number;
  /** `null` = illimité (`maxAttempts = 0`). */
  attemptsRemaining: number | null;
  bestScore: number | null;
  passed: boolean;
  lastAttemptAt: string | null;
}

/** Module du catalogue, avec sa progression et son résultat de quiz. */
export interface TrainingCatalogModule {
  id: number;
  key: string;
  title: string;
  objective: string;
  description: string | null;
  durationMinutes: number;
  orderIndex: number;
  isRequired: boolean;
  /** Version du contenu sur laquelle ce module est publié (`fr-v1`). */
  contentVersion: string;
  lessons: TrainingLesson[];
  quiz: TrainingQuizSummary | null;
  progress: TrainingModuleProgress;
  quizResult: TrainingQuizResult | null;
}

/** `GET /api/training/catalog` — le parcours de l'agent. */
export interface TrainingCatalog {
  contentVersion: string;
  level: string;
  generatedAt: string;
  modules: TrainingCatalogModule[];
  status: TrainingStatus;
}

/** `GET /api/training/modules/:key` — le détail d'un module. */
export interface TrainingModuleDetail {
  module: Omit<TrainingCatalogModule, 'lessons' | 'quiz' | 'progress' | 'quizResult'>;
  lessons: TrainingLesson[];
  quiz: TrainingQuizDetail | null;
  progress: TrainingModuleProgress;
  quizResult: TrainingQuizResult | null;
  roleplays: TrainingRoleplay[];
  status: TrainingStatus;
}

/** Jeu de rôle (mise en situation + relecture). */
export interface TrainingRoleplay {
  id: number;
  moduleId: number;
  moduleKey: string | null;
  moduleTitle: string | null;
  scenario: string;
  script: string | null;
  status: TrainingRoleplayStatus;
  score: number | null;
  feedback: string | null;
  reviewerUserId: number | null;
  createdAt: string;
  reviewedAt: string | null;
  /**
   * Auteur du jeu de rôle — renseigné par la FILE ADMIN
   * (`GET /api/admin/training/roleplays`). Relire une mise en situation sans
   * savoir de qui elle vient n'a aucun sens : le retour s'adresse à une
   * personne, pas à un identifiant.
   */
  agent?: { userId: number; name: string; email: string } | null;
}

/** Scénario officiel de mise en situation (`GET /api/training/roleplays/overview`). */
export interface TrainingRoleplayScenario {
  key: string;
  moduleKey: string;
  title: string;
  context: string;
  prospectRole: string;
  objective: string;
  evaluationCriteria: string[];
  sampleAnswer: string;
}

/** État d'une carte de suivi : à faire, brouillon, soumis, publié ou refusé. */
export type TrainingRoleplayScenarioState =
  | 'todo'
  | 'draft'
  | 'submitted'
  | 'published'
  | 'rejected';

export interface TrainingRoleplayScenarioCard extends TrainingRoleplayScenario {
  state: TrainingRoleplayScenarioState;
  roleplay: TrainingRoleplay | null;
}

/** `GET /api/training/roleplays/overview` — les trois cartes de l'agent. */
export interface TrainingRoleplayOverview {
  required: number;
  published: number;
  submitted: number;
  remaining: number;
  scenarios: TrainingRoleplayScenarioCard[];
  roleplays: TrainingRoleplay[];
}

/** `POST /api/admin/training/roleplays/bulk-review` — sélection 1..50. */
export interface TrainingRoleplayBulkReviewInput {
  action: 'publish' | 'send_back';
  ids: number[];
  score?: number | null;
  feedback?: string | null;
}

export interface TrainingRoleplayBulkReviewResult {
  action: 'publish' | 'send_back';
  reviewed: TrainingRoleplay[];
}

/**
 * Débriefing d'une tentative — livré APRÈS l'enregistrement.
 *
 * C'est le SEUL moment où la bonne réponse et l'explication sortent : avant,
 * le client ne connaît que l'énoncé et les propositions.
 */
export interface TrainingAttemptResult {
  id: number;
  score: number;
  passed: boolean;
  createdAt: string;
  attemptsUsed: number;
  /** `null` = illimité. */
  attemptsRemaining: number | null;
  results: Array<{
    questionKey: string;
    prompt: string;
    options: string[];
    selectedIndex: number;
    correctIndex: number;
    correct: boolean;
    explanation: string;
  }>;
}

/** `GET /api/training/me` — tout mon parcours en un appel. */
export interface TrainingMyTraining {
  certifications: TrainingCertification[];
  status: TrainingStatus;
  modules: TrainingModuleProgress[];
  quizzes: TrainingQuizResult[];
  roleplays: TrainingRoleplay[];
}

/** Réponse de `POST /api/training/lessons/:id/progress`. */
export interface TrainingLessonProgressResult {
  lesson: {
    id: number;
    status: TrainingProgressStatus;
    completedAt: string | null;
    lastSeenAt: string | null;
  };
  module: TrainingModuleProgress;
  status: TrainingStatus;
}

/* ---- Formation V2 (multi-locale) ---- */

/**
 * Programme éditorial V2. `status` vaut `draft | review | published | archived`.
 * Côté agent, seuls les programmes `published` sont renvoyés.
 */
export interface TrainingV2Program {
  id: number;
  key: string;
  title: string;
  version: string;
  locale: string;
  market: string | null;
  status: string;
}

export interface TrainingV2QuizSummary {
  id: number;
  key: string;
  title: string;
  passingScore: number;
  maxAttempts: number;
  drawCount: number;
  attempts: number;
  attemptsRemaining: number | null;
  bestScore: number | null;
  passed: boolean;
  lastAttemptAt: string | null;
}

export interface TrainingV2CatalogModule {
  id: number;
  key: string;
  title: string;
  objective: string;
  description: string | null;
  durationMinutes: number;
  orderIndex: number;
  isRequired: boolean;
  contentVersion: string;
  lessonsTotal: number;
  lessonsCompleted: number;
  percent: number;
  status: string;
  quiz: TrainingV2QuizSummary | null;
  openAnswersCount: number;
  decisionCasesCount: number;
  simulationsCount: number;
}

export interface TrainingV2Catalog {
  locale: string;
  program: TrainingV2Program | null;
  modules: TrainingV2CatalogModule[];
  generatedAt: string;
}

export interface TrainingV2Lesson {
  id: number;
  key: string;
  title: string;
  body: string;
  kind: string;
  orderIndex: number;
  durationMinutes: number;
  status: string;
  completedAt: string | null;
  lastSeenAt: string | null;
}

export interface TrainingV2Question {
  id: number;
  key: string;
  prompt: string;
  options: string[];
  orderIndex: number;
}

export interface TrainingV2OpenAnswer {
  id: number;
  key: string;
  prompt: string;
  maxScore: number;
  orderIndex: number;
}

export interface TrainingV2DecisionCase {
  id: number;
  key: string;
  context: string;
  options: string[];
  orderIndex: number;
}

export interface TrainingV2Simulation {
  id: number;
  key: string;
  title: string;
  scenario: string;
  maxScore: number;
  orderIndex: number;
}

export interface TrainingV2Exam {
  id: number;
  key: string;
  variant: string;
  title: string;
  passingScore: number;
  composition: {
    counts: { mcq: number; open: number; decision: number; simulation: number };
    estimatedMinutes: number | null;
    parts: Array<{ name: string; timeMinutes: number }>;
    criticalComplianceMustPass: boolean;
  };
  passed: boolean;
  bestScore: number | null;
  attempts: number;
}

export interface TrainingV2ModuleDetail {
  locale: string;
  program: TrainingV2Program;
  module: Omit<TrainingV2CatalogModule, 'quiz' | 'openAnswersCount' | 'decisionCasesCount' | 'simulationsCount'>;
  lessons: TrainingV2Lesson[];
  quiz: {
    id: number;
    key: string;
    title: string;
    passingScore: number;
    maxAttempts: number;
    drawCount: number;
    durationMinutes: number;
    questions: TrainingV2Question[];
    attempts: number;
    attemptsRemaining: number | null;
    bestScore: number | null;
    passed: boolean;
  } | null;
  openAnswers: TrainingV2OpenAnswer[];
  decisionCases: TrainingV2DecisionCase[];
  simulations: TrainingV2Simulation[];
  exams: TrainingV2Exam[];
  generatedAt: string;
}

/** Débriefing d'un quiz — livré APRÈS la soumission (corrigé recopié champ par champ). */
export interface TrainingV2QuizAttempt {
  id: number;
  quizId: number;
  score: number;
  passed: boolean;
  passingScore: number;
  createdAt: string;
  drawnCount: number;
  attemptsUsed: number;
  attemptsRemaining: number | null;
  results: Array<{
    questionKey: string;
    prompt: string;
    options: string[];
    selectedIndex: number;
    correctIndex: number;
    correct: boolean;
    explanation: string;
  }>;
}

/**
 * Tentative de quiz ouverte par `POST /quizzes/:id/start`.
 * `questions` contient EXACTEMENT le tirage noté — aucun corrigé.
 */
export interface TrainingV2QuizStart {
  attemptId: number;
  quizId: number;
  quizKey: string;
  title: string;
  passingScore: number;
  drawnCount: number;
  startedAt: string;
  expiresAt: string;
  resumed: boolean;
  attemptsUsed: number;
  attemptsRemaining: number | null;
  questions: TrainingV2Question[];
}

/** Réponse ouverte ou simulation : aucune note avant relecture humaine. */
export interface TrainingV2PendingAttempt {
  id: number;
  assessmentType: 'open' | 'simulation';
  assessmentId: number;
  status: 'pending_review';
  score: null;
  passingScore: null;
  submittedAt: string;
  maxScore: number;
}

export interface TrainingV2DecisionAttempt {
  id: number;
  caseId: number;
  score: number;
  passed: boolean;
  correct: boolean;
  selectedIndex: number;
  correctIndex: number;
  explanation: string;
  createdAt: string;
}

export interface TrainingV2ExamAttemptInput {
  mcq?: Array<{ questionKey: string; selectedIndex: number }>;
  decisions?: Array<{ questionKey: string; selectedIndex: number; justification?: string }>;
  openAnswers?: Array<{ key: string; text: string }>;
  simulations?: Array<{ key: string; trace: string }>;
}

export interface TrainingV2ExamAttempt {
  id: number;
  variantId: number;
  variant: string;
  score: number;
  passingScore: number;
  passed: boolean;
  pendingReview: boolean;
  createdAt: string;
  sections: {
    mcq: { total: number; correct: number };
    decisions: { total: number; correct: number };
    openAnswers: { total: number; pending: number; attemptIds: number[] };
    simulations: { total: number; pending: number; attemptIds: number[] };
  };
  results: Array<{
    questionKey: string;
    selectedIndex: number;
    correctIndex: number;
    correct: boolean;
    pendingReview: boolean;
  }>;
}

/** Composition publiée d'un examen : ids et énoncés, jamais un corrigé. */
export interface TrainingV2ExamComposition {
  counts: { mcq: number; open: number; decision: number; simulation: number };
  estimatedMinutes: number | null;
  parts: Array<{ name: string; timeMinutes: number }>;
  criticalComplianceMustPass: boolean;
  questions: TrainingV2Question[];
  openAnswers: TrainingV2OpenAnswer[];
  decisions: TrainingV2DecisionCase[];
  simulations: TrainingV2Simulation[];
}

/** `GET /training/v2/exams/:variantId` — composition + tentatives. */
export interface TrainingV2ExamDetail extends TrainingV2ExamComposition {
  id: number;
  key: string;
  variant: string;
  title: string;
  passingScore: number;
  passed: boolean;
  bestScore: number | null;
  attempts: number;
  composition: TrainingV2ExamComposition;
  generatedAt: string;
}

/** `POST /training/v2/exams/:variantId/start` — tentative figée. */
export interface TrainingV2ExamStart {
  attemptId: number;
  variantId: number;
  key: string;
  variant: string;
  title: string;
  passingScore: number;
  startedAt: string;
  expiresAt: string;
  resumed: boolean;
  composition: TrainingV2ExamComposition;
}

export interface TrainingV2Certification {
  id: number;
  level: string;
  source: string;
  status: string;
  score: number | null;
  issuedAt: string | null;
  expiresAt: string | null;
  contentVersion: string | null;
}

export interface TrainingV2MissingItem {
  type: 'program' | 'module' | 'quiz' | 'exam' | 'review';
  code: string;
  label: string;
  count?: number;
}

export interface TrainingV2Me {
  locale: string;
  program: TrainingV2Program | null;
  modules: Array<{
    id: number;
    key: string;
    title: string;
    percent: number;
    status: string;
    lessonsCompleted: number;
    lessonsTotal: number;
  }>;
  attempts: Array<{
    id: number;
    assessmentType: string;
    quizId: number | null;
    assessmentId: number | null;
    variant: string | null;
    status: 'graded' | 'pending_review';
    score: number | null;
    passed: boolean;
    correctCount: number | null;
    totalCount: number | null;
    feedback: string | null;
    createdAt: string;
    reviewedAt: string | null;
  }>;
  certifications: TrainingV2Certification[];
  certification: TrainingV2Certification | null;
  certified: boolean;
  pendingReviews: number;
  missing: TrainingV2MissingItem[];
  generatedAt: string;
}

/* ---- Formation V2 — admin ---- */

export interface TrainingV2AdminProgram {
  id: number;
  key: string;
  title: string;
  version: string;
  locale: string;
  market: string | null;
  status: string;
  updatedAt: string | null;
  modules: number;
  lessons: number;
  quizzes: number;
  questions: number;
  openAnswers: number;
  decisionCases: number;
  simulations: number;
  exams: number;
  reviewsPending: number;
  reviewsApproved: number;
  reviewsRejected: number;
  marketStatus: string | null;
  publishedAt: string | null;
}

export interface TrainingV2AdminLesson {
  id: number;
  key: string;
  title: string;
  kind: string;
  orderIndex: number;
  durationMinutes: number;
  isPublished: boolean;
}

export interface TrainingV2AdminModule {
  id: number;
  key: string;
  title: string;
  objective: string;
  description: string | null;
  orderIndex: number;
  durationMinutes: number;
  isRequired: boolean;
  isPublished: boolean;
  isArchived: boolean;
  contentVersion: string;
  lessonsTotal: number;
  lessonsPublished: number;
  lessons: TrainingV2AdminLesson[];
  quiz: {
    id: number;
    key: string;
    title: string;
    passingScore: number;
    maxAttempts: number;
    drawCount: number;
    durationMinutes: number;
    isPublished: boolean;
    questions: number;
  } | null;
  openAnswers: number;
  decisionCases: number;
  simulations: number;
}

/** `GET /admin/training/v2/programs/:id` — structure, ordre, statuts, volumes. */
export interface TrainingV2AdminProgramDetail {
  program: TrainingV2Program & {
    updatedAt: string | null;
    publishedAt: string | null;
  };
  volumes: {
    modules: number;
    lessons: number;
    lessonsPublished: number;
    quizzes: number;
    questions: number;
    openAnswers: number;
    decisionCases: number;
    simulations: number;
    exams: number;
  };
  modules: TrainingV2AdminModule[];
  generatedAt: string;
}

/** `GET /admin/training/v2/publications` — une publication avec son auteur. */
export interface TrainingV2AdminPublication {
  publicationId: number;
  programId: number;
  programKey: string;
  programTitle: string;
  locale: string;
  version: string;
  marketStatus: Record<string, string>;
  author: { id: number; name: string } | null;
  authorName: string | null;
  publishedBy: number | null;
  publishedAt: string | null;
  notes: string | null;
}

/** `GET /admin/training/v2/attempts/pending` — production à noter. */
export interface TrainingV2PendingManualAttempt {
  id: number;
  assessmentType: 'open' | 'simulation';
  assessmentId: number | null;
  agent: { id: number; name: string; email: string };
  program: { id: number; title: string; locale: string } | null;
  module: { id: number; key: string; title: string } | null;
  item: { key: string; title: string; maxScore: number };
  submittedAt: string;
}

export interface TrainingV2ReviewItem {
  id: number;
  programId: number;
  programLocale: string;
  itemType: string;
  itemRef: string;
  status: string;
  decisionNotes: string | null;
  reviewerId: number | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface TrainingV2GradeResult {
  id: number;
  assessmentType: string;
  assessmentId: number | null;
  reviewerId: number;
  reviewedAt: string | null;
  points: number;
  maxScore: number;
  score: number;
  passed: boolean;
  feedback: string | null;
  rubric: Record<string, number>;
}

export interface TrainingV2PublicationResult {
  publication: {
    id: number;
    programId: number;
    locale: string;
    version: string;
    marketStatus: Record<string, string>;
    publishedBy: number | null;
    publishedAt: string | null;
  };
  archivedProgramId: number | null;
  revokedCertifications: number;
  publishedContent: {
    quizzes: number;
    openAnswers: number;
    decisionCases: number;
    simulations: number;
    examVariants: number;
  };
}

export interface TrainingV2MarketApproval {
  id: number;
  market: string;
  locale: string;
  status: string;
  approvedBy: number | null;
  approvedAt: string | null;
  evidence: string | null;
  notes: string | null;
}

/** `GET /admin/training/v2/markets` — approbation + auteur. */
export interface TrainingV2AdminMarketApproval extends TrainingV2MarketApproval {
  author: { id: number; name: string } | null;
}

export interface TrainingV2Stats {
  programs: Record<string, number>;
  volumes: {
    modules: number;
    lessons: number;
    quizzes: number;
    questions: number;
    openAnswers: number;
    decisionCases: number;
    simulations: number;
    examVariants: number;
    scoringKeys: number;
  };
  attempts: Array<{
    assessmentType: string;
    total: number;
    passed: number;
    pendingReview: number;
  }>;
  certifications: { active: number; revoked: number };
  reviews: Record<string, number>;
  publications: number;
  marketApprovals: Record<string, number>;
  completionByModule: Array<{
    moduleId: number;
    programId: number;
    locale: string;
    key: string;
    title: string;
    learners: number;
    completed: number;
    completionRate: number;
  }>;
}

export interface TrainingV2AdminConsole {
  programs: TrainingV2AdminProgram[] | null;
  reviewAll: TrainingV2ReviewItem[] | null;
  review: TrainingV2ReviewItem[] | null;
  stats: TrainingV2Stats | null;
  overview: TrainingAdminOverview | null;
  publications: TrainingV2AdminPublication[] | null;
  markets: TrainingV2AdminMarketApproval[] | null;
  pendingAttempts: TrainingV2PendingManualAttempt[] | null;
  errors: Partial<Record<
    'programs' | 'reviewAll' | 'review' | 'stats' | 'overview'
    | 'publications' | 'markets' | 'pendingAttempts',
    string
  >>;
  reviewStatus: 'pending' | 'approved' | 'rejected';
  generatedAt: string;
}

/* ---- Formation V2 — manager ---- */

export interface TrainingV2ManagerAgent {
  id: number;
  name: string;
  email: string;
  country: string;
  departmentId: number | null;
  locale: string;
  program: TrainingV2Program | null;
  certified: boolean;
  certification: TrainingV2Certification | null;
  approved: boolean;
  approvedAt: string | null;
  languages: Array<{ locale: string; status: string; qualifiedAt: string | null }>;
  modulesCompleted: number;
  modulesTotal: number;
  percent: number;
}

export interface TrainingV2ManagerAgents {
  scope: {
    departmentId: number | null;
    departmentName: string | null;
    country: string;
    agentCount: number;
  };
  agents: TrainingV2ManagerAgent[];
}

/* ---- Console admin ---- */

/** Ligne agent du tableau de bord de formation. */
export interface TrainingAdminAgentRow {
  userId: number;
  name: string;
  email: string;
  disabled: boolean;
  certified: boolean;
  capabilities: CertificationCapability[];
  canCall: boolean;
  canCloseDeal: boolean;
  fullyCertified: boolean;
  certification: TrainingCertification | null;
  modulesCompleted: number;
  modulesRequired: number;
  quizzesPassed: number;
  quizzesTotal: number;
  quizzes: Array<{
    moduleKey: string;
    quizKey: string;
    title: string;
    attempts: number;
    bestScore: number | null;
    passed: boolean;
    passingScore: number;
  }>;
  roleplays: {
    total: number;
    published: number;
    pending: number;
  };
  /** Ce qui manque exactement (vide si l'agent est certifié). */
  missing: TrainingMissingItem[];
  blockReason: string | null;
  lastActivityAt: string | null;
}

/** `GET /api/admin/training/overview` — l'état de formation de tous les agents. */
export interface TrainingAdminOverview {
  generatedAt: string;
  contentVersion: string;
  level: string;
  global: {
    agents: number;
    certified: number;
    blocked: number;
    /** Part des agents certifiés (0-1). */
    completionRate: number;
    /** Part des agents ayant terminé TOUS les modules requis (0-1). */
    modulesCompletionRate: number;
    averageModulesCompleted: number;
    pendingRoleplays: number;
    revokedCertifications: number;
  };
  agents: TrainingAdminAgentRow[];
  /** Agents bloqués, avec le motif exact. */
  blockingList: Array<{
    userId: number;
    name: string;
    email: string;
    missing: TrainingMissingItem[];
    blockReason: string;
  }>;
  /** Certifications révoquées (historique). */
  revoked: Array<{
    certificationId: number;
    userId: number;
    name: string;
    email: string;
    level: string;
    source: TrainingCertificationSource;
    revokedAt: string | null;
    revokeReason: string | null;
  }>;
}

/** Réponse de `POST /api/admin/training/certifications`. */
export interface TrainingCertificationMutation {
  action: 'grant' | 'revoke';
  certification: TrainingCertification;
  /**
   * Le droit d'appeler APRÈS l'action, calculé par le serveur.
   *
   * Une dérogation complète l'ouvre immédiatement ; une révocation le ferme
   * immédiatement. L'écran n'a pas à le déduire de la certification.
   */
  canCall: boolean;
}

/* ---- Qualification N1 : le vocabulaire partagé des écrans ---- */

/**
 * Les SIX situations que la certification N1 peut présenter.
 *
 * Un seul vocabulaire pour la console de formation, la vue agent en lecture
 * seule et le pilotage : si l'un dit « certifié historique » et l'autre
 * « certifié », l'admin ne sait plus si c'est la même chose.
 */
export type N1StatusKind =
  /** Certifiée par un parcours validé (source `assessment`). */
  | 'certified'
  /** Certifiée par l'historique (source `legacy`, reprise d'un agent en activité). */
  | 'legacy'
  /** Certifiée par dérogation explicite d'un administrateur. */
  | 'override'
  /** Parcours validé, certification pas encore délivrée. */
  | 'eligible'
  /** Révoquée : le veto s'applique, l'agent reste bloqué. */
  | 'revoked'
  /** Expirée. */
  | 'expired'
  /** Active mais incomplète : seules certaines capacités sont ouvertes. */
  | 'partial'
  /** Non certifiée : il manque des étapes. */
  | 'missing';

/**
 * LA CERTIFICATION EST ELLE, ET D'OUÙ VIENT-ELLE ?
 *
 * La réponse ne se déduit pas du seul booléen `certified` : il faut le
 * STATUT de la certification (révoquée ? expirée ?) et sa SOURCE (parcours
 * validé, historique, dérogation). C'est cette triple qui distingue
 * « certifiable », « certifié historique » et « révoqué ».
 */
export function n1StatusKind(status: {
  certified: boolean;
  eligible: boolean;
  certification: TrainingCertification | null;
}): N1StatusKind {
  const certification = status.certification;
  if (status.certified) {
    if (!certification) return 'eligible';
    if (certification.source === 'legacy') return 'legacy';
    if (certification.source === 'admin_override') return 'override';
    return 'certified';
  }
  if (certification?.status === 'revoked') return 'revoked';
  if (certification?.status === 'expired') return 'expired';
  // Une certification active mais non complète est un état à part : elle
  // ouvre certaines capacités (par ex. `call`) sans valider la N1 entière.
  if (certification?.status === 'active' && certification.isComplete === false) return 'partial';
  if (status.eligible) return 'eligible';
  return 'missing';
}

/** Le libellé français d'une situation N1 — écrit UNE fois. */
export function n1StatusLabel(kind: N1StatusKind): string {
  switch (kind) {
    case 'certified':
      return 'Certifié par formation';
    case 'legacy':
      return 'Certifié historique';
    case 'override':
      return 'Certifié par dérogation';
    case 'eligible':
      return 'Parcours validé — certification à délivrer';
    case 'revoked':
      return 'Révoqué';
    case 'expired':
      return 'Expiré';
    case 'partial':
      return 'Certification partielle';
    case 'missing':
      return 'Non certifié';
  }
}

/* ---- D14 : villes, alias et couverture ---- */

export interface CityAlias {
  aliasKey: string;
  alias: string;
  canonical: string;
  createdBy: number | null;
  createdAt: string;
}

export interface CityCoverageRow {
  city: string;
  prospects: number;
}

/**
 * Indicateur NON BLOQUANT : villes actives sans agent actif propriétaire
 * d'au moins un prospect. Il ne déclenche aucune affectation.
 */
export interface CityCoverage {
  scannedCities: number;
  withoutActiveAgent: number;
  sample: CityCoverageRow[];
  note: string;
}

/* ---- D16/D17 : tests candidats ---- */

export type CandidateTestStatus = 'active' | 'accepted' | 'rejected';

export interface CandidateTest {
  id: number;
  candidateUserId: number;
  candidateName: string;
  candidateEmail: string;
  candidateDisabledAt: string | null;
  campaignId: number;
  campaignName: string;
  campaignStatus: string;
  status: CandidateTestStatus;
  targetProspects: number;
  prospectsTotal: number;
  worked: number;
  remaining: number;
  cooldownActive: number;
  createdAt: string;
  createdBy: number | null;
  createdByName: string | null;
  decidedAt: string | null;
  decidedBy: number | null;
  decidedByName: string | null;
  decisionNote: string | null;
}

export interface CandidateTestDecisionResult {
  test: CandidateTest;
  candidateDisabled: boolean;
  unworkedReturned: number;
  workedCooled: number;
}

/* ---- D20/D21 : modules après-vente/production et commissions ---- */

export type ModuleStatus = 'unconfigured' | 'draft' | 'active' | 'disabled';

export interface PendingDecision {
  id: string;
  label: string;
  impact: string;
}

export interface ModuleReadiness {
  key: 'after_sales' | 'commissions';
  label: string;
  status: ModuleStatus;
  configured: boolean;
  confirmedRule: string;
  pending: PendingDecision[];
}

export interface ModuleReadinessPayload {
  generatedAt: string;
  note: string;
  reporting: { currency: 'EUR'; taxBasis: 'HT' };
  modules: {
    afterSales: ModuleReadiness;
    commissions: ModuleReadiness;
  };
}

/* ---- D20/P07 : production / après-vente ---- */

export type ProductionStatus = 'a_faire' | 'en_cours' | 'livre' | 'maintenance';

export interface ProductionCaseSummary {
  id: number;
  dealId: number | null;
  contactId: number | null;
  dealLabel: string;
  dealAmount: number | null;
  siteType: string | null;
  status: ProductionStatus;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  statusChangedAt: string;
  createdByName: string | null;
  statusChangedByName: string | null;
  contactName: string | null;
  dealStatus: string | null;
  /** Responsable de l'affaire ; null si non affecté. */
  assignedToName: string | null;
}

export interface ProductionTransition {
  id: number;
  fromStatus: ProductionStatus | null;
  toStatus: ProductionStatus;
  actorId: number | null;
  actorName: string | null;
  note: string | null;
  createdAt: string;
}

export interface ProductionCaseDetail extends ProductionCaseSummary {
  transitions: ProductionTransition[];
}

export interface EligibleProductionDeal {
  id: number;
  contactId: number | null;
  businessName: string;
  amount: number | null;
  siteType: string | null;
  signedAt: string | null;
}

/* ---- P06 : catalogue d'offres et lignes de devis ---- */

export interface Offer {
  id: number;
  name: string;
  description: string | null;
  unitPrice: number;
  currency: 'EUR' | string;
  active: boolean;
  createdBy: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface DealLineItem {
  id: number;
  dealId: number;
  offerId: number | null;
  label: string;
  description: string | null;
  quantity: number;
  unitPrice: number;
  position: number;
  createdAt: string;
  updatedAt: string;
}

/* ------------------------------------------------------------------ *
 * Machine à états des ventes — contrat de `POST /deals/:id/transitions`
 * ------------------------------------------------------------------ */

/**
 * États d'une vente. `signe` et `perdu` sont TERMINAUX : le serveur refuse
 * toute réouverture (409), donc l'UI ne doit jamais proposer d'y revenir.
 */
export type DealState = 'en_cours' | 'signe' | 'perdu';

/** Événements acceptés par la machine (`sign` → signée, `lose` → perdue). */
export type DealEvent = 'sign' | 'lose';

export type DealTransitionErrorCode =
  | 'not_found'
  | 'stale_state'
  | 'invalid_transition'
  | 'close_deal_required'
  | 'idempotency_conflict';

/** Corps envoyé à `POST /api/deals/:id/transitions`. */
export interface DealTransitionInput {
  event: DealEvent;
  /**
   * État que le client croit courant. OBLIGATOIRE : c'est le contrôle de
   * concurrence qui protège deux onglets ouverts sur la même vente.
   */
  expectedFrom: DealState;
  /** Motif libre, facultatif (journalisé avec la transition). */
  reason?: string | null;
  /** Clé anti-double-clic ; un rejeu de la même clé ne rejoue pas les effets. */
  idempotencyKey?: string | null;
}

/** Affaire renvoyée par la route de transition (colonnes publiques). */
export interface DealTransitionDeal {
  id: number;
  contactId: number | null;
  amount: number | null;
  siteType: string | null;
  status: DealState;
  assignedTo: number | null;
  createdAt?: string | number | Date | null;
  signedAt?: string | number | Date | null;
}

/** Ligne append-only écrite dans `deal_transitions`. */
export interface DealTransitionRecord {
  id: number;
  dealId: number;
  fromStatus: DealState;
  toStatus: DealState;
  event: DealEvent;
  actorId: number | null;
  reason: string | null;
  idempotencyKey: string | null;
  createdAt: string;
}

/** Réponse 200 de `POST /api/deals/:id/transitions`. */
export interface DealTransitionResult {
  deal: DealTransitionDeal;
  transition: DealTransitionRecord;
  /** `true` = clé d'idempotence déjà consommée, aucun effet rejoué. */
  replayed: boolean;
  current: DealState;
  allowedEvents: DealEvent[];
}

/**
 * Corps d'erreur de la route de transition.
 *
 * - 403 `close_deal_required` : droit de conclure manquant (`can_close` +
 *   capacité `close_deal`) ;
 * - 409 `stale_state` : `expectedFrom` ne correspond plus à l'état serveur ;
 * - 409 `invalid_transition` : événement impossible depuis l'état courant ;
 * - 409 `idempotency_conflict` : clé déjà utilisée pour une autre intention.
 *
 * `current` et `allowedEvents` sont fournis pour que l'UI se resynchronise
 * sans deviner ni refaire un appel avant d'afficher le bon message.
 */
export interface DealTransitionErrorPayload {
  code: DealTransitionErrorCode;
  current: DealState | null;
  allowedEvents: DealEvent[];
  error?: string;
  /** Détail du 403 : les barrières qui manquent pour le droit de conclure. */
  barriers?: Array<{ key: string; ok: boolean; reason: string | null; label: string }>;
  blockReason?: string;
}

const DEAL_STATES: readonly DealState[] = ['en_cours', 'signe', 'perdu'];
const DEAL_EVENTS: readonly DealEvent[] = ['sign', 'lose'];
const DEAL_TRANSITION_ERROR_CODES: readonly DealTransitionErrorCode[] = [
  'not_found',
  'stale_state',
  'invalid_transition',
  'close_deal_required',
  'idempotency_conflict',
];

export function isDealState(value: unknown): value is DealState {
  return typeof value === 'string' && (DEAL_STATES as readonly string[]).includes(value);
}

export function isDealEvent(value: unknown): value is DealEvent {
  return typeof value === 'string' && (DEAL_EVENTS as readonly string[]).includes(value);
}

/**
 * Extrait le contrat machine d'une `ApiError`, ou `null` si l'erreur ne vient
 * pas de la route de transition (panne réseau, 500, autre 409 métier).
 */
export function readDealTransitionError(error: unknown): DealTransitionErrorPayload | null {
  if (!(error instanceof ApiError) || !error.payload) return null;
  const code = error.payload.code;
  if (typeof code !== 'string' || !(DEAL_TRANSITION_ERROR_CODES as readonly string[]).includes(code)) {
    return null;
  }
  const rawEvents = error.payload.allowedEvents;
  return {
    code: code as DealTransitionErrorCode,
    current: isDealState(error.payload.current) ? error.payload.current : null,
    allowedEvents: Array.isArray(rawEvents) ? rawEvents.filter(isDealEvent) : [],
    error: typeof error.payload.error === 'string' ? error.payload.error : undefined,
    blockReason: typeof error.payload.blockReason === 'string' ? error.payload.blockReason : undefined,
  };
}

/* ---- P03 : encaissements vérifiés ---- */

export type PaymentStatus = 'pending' | 'verified' | 'rejected';

export interface PayableDeal {
  id: number;
  contactId: number | null;
  businessName: string;
  amount: number | null;
  signedAt: string | null;
}

export interface PaymentView {
  id: number;
  dealId: number | null;
  contactId: number | null;
  contactName: string | null;
  amount: number;
  currency: string;
  method: string;
  reference: string | null;
  receivedAt: string;
  status: PaymentStatus;
  /** Motif obligatoire d'un rejet ; null pour les rejets historiques. */
  rejectionReason: string | null;
  verifiedAt: string | null;
  verifiedBy: number | null;
  verifiedByName: string | null;
  notes: string | null;
  createdBy: number | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentTotals {
  verifiedAmount: number;
  pendingAmount: number;
  rejectedAmount: number;
  verifiedCount: number;
  pendingCount: number;
  rejectedCount: number;
}

export interface PaymentPeriod {
  from: string | null;
  to: string | null;
}

export interface PaymentBalanceLine {
  dealId: number;
  contactId: number | null;
  contactName: string | null;
  dealStatus: string | null;
  signedAt: string | null;
  signedAmount: number | null;
  verifiedAmount: number;
  balance: number | null;
  overpaid: number;
  paymentCount: number;
}

export interface PaymentBalances {
  asOf: string;
  deals: PaymentBalanceLine[];
  totals: {
    signedAmount: number;
    /** Total vérifié, y compris les encaissements orphelins. */
    verifiedAmount: number;
    /** Vérifié rattaché à une affaire (hors encaissements orphelins). */
    attributedVerifiedAmount: number;
    balance: number;
    remaining: number;
    overpaid: number;
    dealCount: number;
  };
  unattributed: { verifiedAmount: number; paymentCount: number };
}

/* ---- D15/P10 : espace manager scopé ---- */

export interface ManagerAgentView {
  id: number;
  name: string;
  email: string;
  departmentId: number | null;
  departmentName: string | null;
  country: string;
  teamId: number | null;
  certified: boolean;
  fullyCertified: boolean;
  canCall: boolean;
  missing: TrainingMissingItem[];
}

export interface ManagerOverview {
  /** `country: null` = manager « tous les pays » (périmètre borné par le département). */
  scope: { departmentId: number | null; departmentName: string | null; country: string | null; agentCount: number };
  agents: ManagerAgentView[];
  activeSessions: Array<{
    id: number;
    agentId: number;
    agentName: string;
    status: 'active' | 'paused';
    startedAt: string;
    objectiveCalls: number;
    objectiveRdv: number;
    calls: number;
    rdv: number;
  }>;
  counts: { contacts: number; calls7d: number; signedDeals30d: number; certified: number; partial: number; blocked: number };
}

export interface ManagerContactView {
  id: number;
  businessName: string;
  phone: string | null;
  city: string | null;
  country: string;
  stage: string | null;
  assignedTo: number | null;
  agentName: string | null;
}

export interface ManagerCallView {
  id: number;
  contactId: number | null;
  contactName: string | null;
  agentId: number | null;
  agentName: string | null;
  result: string;
  duration: number | null;
  notes: string | null;
  date: string;
  reviewId: number | null;
  reviewStatus: string | null;
}

/* ------------------------------------------------------------------ *
 * XHR — SEULE exception au transport fetch : la progression d'envoi
 * ------------------------------------------------------------------ */

interface UploadOptions {
  onProgress?: (percent: number) => void;
  /** Message de repli si le serveur n'en fournit aucun. */
  fallbackMessage?: string;
}

/**
 * Envoi multipart avec progression, enveloppe UNIQUE.
 *
 * `fetch` n'expose pas l'avancement d'un upload de fichier : les deux écrans
 * d'import gardent donc un XHR. Tout le reste est normalisé comme `request()` :
 * fenêtre de quota, refresh du jeton, délai, 401 (un seul helper de purge),
 * 429 (fenêtre globale + `Retry-After`) et panne réseau typée. Aucun appelant
 * n'a plus à tester `status === 401` lui-même.
 */
async function uploadWithProgress<T>(
  path: string,
  formData: FormData,
  options: UploadOptions = {},
): Promise<T> {
  const limitedFor = rateLimitRemainingSeconds();
  if (limitedFor > 0) throw localRateLimitApiError(limitedFor);

  await refreshTokenIfNeeded();
  const token = getToken();

  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_BASE}${path}`);
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    if (options.onProgress) {
      const report = options.onProgress;
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          report(Math.round((event.loaded / event.total) * 100));
        }
      };
    }

    xhr.onload = () => {
      let body: unknown = null;
      let parsed = true;
      if (xhr.responseText) {
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          parsed = false;
        }
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        if (!parsed) {
          reject(
            new ApiError(
              xhr.status,
              'Réponse illisible du serveur.',
              null,
              null,
              'invalid_response',
            ),
          );
          return;
        }
        resolve(body as T);
        return;
      }

      if (xhr.status === 401) {
        reject(unauthorizedApiError(parsed ? body : null));
        return;
      }
      if (xhr.status === 429) {
        reject(
          rateLimitedApiError(
            xhr.getResponseHeader('Retry-After'),
            asPayload(parsed ? body : null),
          ),
        );
        return;
      }
      reject(
        httpApiError(
          xhr.status,
          parsed ? body : null,
          xhr.getResponseHeader('Retry-After'),
          options.fallbackMessage,
        ),
      );
    };

    xhr.onerror = () => reject(new ApiNetworkError());
    xhr.ontimeout = () => reject(new ApiTimeoutError());
    xhr.send(formData);
  });
}


/* ------------------------------------------------------------------ *
 * Recrutement — invitations N1, demandes publiques, décision admin
 * ------------------------------------------------------------------ */

export type RecruitmentStatus =
  | 'invited'
  | 'email_confirmed'
  | 'pending_admin'
  | 'approved'
  | 'account_created'
  | 'rejected'
  | 'expired';

export interface RecruitmentAgentOverview {
  invitations: RecruitmentCandidateView[];
  quota: { limit: number; usedToday: number };
}

export interface RecruitmentCandidateView {
  id: number;
  email: string;
  name: string | null;
  phone: string | null;
  city: string | null;
  source: 'agent' | 'public';
  status: RecruitmentStatus;
  invitedBy: number | null;
  invitedByName: string | null;
  createdAt: string;
  confirmedAt: string | null;
  decidedAt: string | null;
  adminNote: string | null;
}

export interface RecruitmentInvitationInfo {
  emailMasked: string;
  status: RecruitmentStatus;
  name: string | null;
  phone: string | null;
  city: string | null;
}

export interface RecruitmentSetPasswordInfo {
  emailMasked: string;
  name: string | null;
}

export interface AccessRequestInput {
  name: string;
  email: string;
  phone: string;
  city: string;
  message?: string;
  consent: boolean;
}

/* ------------------------------------------------------------------ *
 * Machine à états des prospects — contrat de POST /contacts/:id/transitions
 * ------------------------------------------------------------------ */

/** Corps envoyé à `POST /api/contacts/:id/transitions`. */
export interface ContactStageTransitionInput {
  to: ContactStage;
  /** État que le client croit courant ; protège deux onglets ouverts. */
  expectedFrom?: ContactStage | null;
  reason?: string | null;
  /** Clé anti-double-clic ; un rejeu de la même clé ne rejoue pas les effets. */
  idempotencyKey?: string | null;
}

/** Ligne append-only écrite dans `contact_stage_history`. */
export interface ContactStageTransitionRecord {
  id: number;
  contactId: number | null;
  fromStage: string | null;
  toStage: string;
  changedBy: number | null;
  changedByName: string | null;
  reason: string | null;
  system: boolean;
  idempotencyKey: string | null;
  createdAt: string | number | Date | null;
}

/** Réponse 200 de `POST /api/contacts/:id/transitions`. */
export interface ContactStageTransitionResult {
  contact: any;
  transition: ContactStageTransitionRecord | null;
  /** `true` = clé déjà consommée ou déjà dans l'état cible, aucun effet rejoué. */
  replayed: boolean;
  changed: boolean;
  previousStage: string | null;
  current: ContactStage;
  allowedTo: ContactStage[];
}

/**
 * Corps d'erreur stable de la machine prospect.
 *
 * - 403 `system_only` : étape finale demandée hors machine de vente ;
 * - 409 `stale_state` : `expectedFrom` ne correspond plus ;
 * - 409 `invalid_transition` : transition impossible (dont terminal) ;
 * - 409 `contact_merged` / `contact_anonymized` : fiche hors pipeline ;
 * - 409 `idempotency_conflict` : clé déjà liée à une autre intention.
 */
export interface ContactStageTransitionErrorPayload {
  code:
    | 'not_found'
    | 'stale_state'
    | 'invalid_transition'
    | 'invalid_target'
    | 'system_only'
    | 'contact_merged'
    | 'contact_anonymized'
    | 'idempotency_conflict';
  current: string | null;
  allowedTo: ContactStage[];
  error?: string;
}

export const api = {
  /**
   * FENÊTRE DE QUOTA (429) — les pollings doivent s'abstenir.
   *
   * `request()` refuse déjà toute requête pendant la fenêtre ; ces deux
   * accesseurs permettent à un timer de ne même pas se réveiller, et au
   * bandeau de `Layout` d'afficher le compte à rebours.
   */
  isRateLimited: (now: number = Date.now()) => isRateLimited(now),
  rateLimitRemainingSeconds: (now: number = Date.now()) => rateLimitRemainingSeconds(now),
  rateLimitState: (now: number = Date.now()) => rateLimitState(now),

  /**
   * Invalide le cache mémoire des référentiels.
   *
   * Sans argument : tout. Avec une ou plusieurs clés : seulement celles-là
   * (`api.invalidate('offers.list')`). À appeler après une mutation faite par
   * une route que `api.ts` ne connaît pas (import, action serveur) pour que le
   * prochain écran ne lise pas la version d'avant — au plus 30 s de retard
   * sinon.
   */
  invalidate: (keys?: ApiCacheKey | ApiCacheKey[]) => invalidateApiCache(keys),

  /**
   * Contrat de métriques unique (E0.2). Point d'entrée à utiliser dès qu'un
   * écran affiche « le nombre de prospects » : Prospects, Pipeline et le
   * dashboard lisent la même population, jamais une soustraction côté client.
   */
  metrics: {
    contacts: () => request<ContactMetrics>('/metrics/contacts'),
  },

  /** Cockpit admin : santé DB, bus, workers, file, imports et connexions SSE. */
  observability: () => request<ObservabilitySnapshot>('/admin/observability'),

  /**
   * Répartition des prospects par agent et par ville (`/admin/repartition`).
   *
   * Lecture seule : aucune méthode d'écriture ici. L'écran ne déplace jamais
   * un prospect — l'attribution de masse garde son propre assistant.
   */
  distribution: {
    get: () => request<DistributionSnapshot>('/admin/distribution'),
  },

  /**
   * Académie de formation (V2 lot 2) — certification N1.
   *
   * Toutes les méthodes de ce bloc parlent du parcours de l'AGENT CONNECTÉ :
   * l'API ne prend aucun identifiant d'agent en paramètre, donc le client ne
   * peut pas demander la progression d'un pair. Le quiz ne renvoie la bonne
   * réponse qu'APRÈS la tentative (`attempt`), jamais dans `module`.
   */
  training: {
    /** Le parcours publié + ma progression + mon état de certification. */
    catalog: () => request<TrainingCatalog>('/training/catalog'),
    /**
     * Détail d'un module. Le quiz est renvoyé SANS `correctIndex` ni
     * `explanation` : la réponse ne sort qu'avec `attempt`.
     */
    module: (key: string) => request<TrainingModuleDetail>(`/training/modules/${encodeURIComponent(key)}`),
    /** Marquer une leçon : `seen` (ouvert) ou `completed` (terminé). */
    markLesson: (lessonId: number, status: 'seen' | 'completed' = 'seen') =>
      request<TrainingLessonProgressResult>(`/training/lessons/${lessonId}/progress`, {
        method: 'POST',
        body: JSON.stringify({ status }),
      }),
    /**
     * Passer le quiz. Le serveur NOTE : le client n'envoie que ses choix.
     * La réponse contient le débriefing (bonne réponse + explication).
     */
    attemptQuiz: (
      quizId: number,
      answers: Array<{ questionKey: string; selectedIndex: number }>,
    ) =>
      request<TrainingAttemptResult>(`/training/quizzes/${quizId}/attempt`, {
        method: 'POST',
        body: JSON.stringify({ answers }),
      }),
    /**
     * Créer un jeu de rôle. `status: 'submitted'` l'envoie à l'encadrant ;
     * par défaut il naît en brouillon.
     *
     * Avec `scenarioKey`, le serveur retrouve le module et l'énoncé du
     * scénario officiel : `response` porte la réponse écrite de l'agent.
     */
    createRoleplay: (input: {
      scenarioKey?: string;
      moduleKey?: string;
      moduleId?: number;
      scenario?: string;
      response?: string | null;
      script?: string | null;
      status?: 'draft' | 'submitted';
    }) =>
      request<TrainingRoleplay>('/training/roleplays', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    /** Les trois scénarios officiels + l'état de mes réponses. */
    roleplayOverview: () =>
      request<TrainingRoleplayOverview>('/training/roleplays/overview'),
    /** Tout mon parcours en un appel : certifications, modules, quiz, jeux de rôle. */
    me: () => request<TrainingMyTraining>('/training/me'),
  },

  /**
   * FORMATION V2 — catalogue multi-locale (`/api/training/v2`).
   *
   * Contrat ADDITIF : les méthodes `training.*` ci-dessus restent le contrat
   * legacy de l'UI actuelle. Ici, l'agent ne voit QUE le programme publié de
   * sa locale, les QCM sont tirés par le serveur (5 parmi 10 par défaut), et
   * une réponse ouverte/simulation n'a jamais de note avant relecture.
   *
   * L'identité vient du jeton : aucune méthode n'accepte d'identifiant agent.
   */
  trainingV2: {
    catalog: (locale?: string) => {
      const q = locale ? `?locale=${encodeURIComponent(locale)}` : '';
      return request<TrainingV2Catalog>(`/training/v2/catalog${q}`);
    },
    module: (key: string, locale?: string) => {
      const q = locale ? `?locale=${encodeURIComponent(locale)}` : '';
      return request<TrainingV2ModuleDetail>(`/training/v2/modules/${encodeURIComponent(key)}${q}`);
    },
    markLesson: (lessonId: number, status: 'seen' | 'completed' = 'seen', locale?: string) => {
      const q = locale ? `?locale=${encodeURIComponent(locale)}` : '';
      return request<{
        lesson: { id: number; key: string; status: string; completedAt: string | null; lastSeenAt: string | null };
        module: {
          id: number;
          key: string;
          percent: number;
          status: string;
          lessonsCompleted: number;
          lessonsTotal: number;
          completedAt: string | null;
          updatedAt: string | null;
        };
      }>(`/training/v2/lessons/${lessonId}/progress${q}`, {
        method: 'POST',
        body: JSON.stringify({ status }),
      });
    },
    /** Le serveur tire `drawCount` questions et note : le client n'envoie que ses choix. */
    attemptQuiz: (quizId: number, answers: Array<{ questionKey: string; selectedIndex: number }>) =>
      request<TrainingV2QuizAttempt>(`/training/v2/quizzes/${quizId}/attempt`, {
        method: 'POST',
        body: JSON.stringify({ answers }),
      }),
    /** Ouvre (ou reprend) une tentative : renvoie EXACTEMENT les questions tirées. */
    startQuiz: (quizId: number) =>
      request<TrainingV2QuizStart>(`/training/v2/quizzes/${quizId}/start`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    /** Soumet la tentative ouverte par `start` ; la note est calculée côté serveur. */
    submitQuizAttempt: (
      attemptId: number,
      answers: Array<{ questionKey: string; selectedIndex: number }>,
    ) =>
      request<TrainingV2QuizAttempt>(`/training/v2/attempts/${attemptId}/submit`, {
        method: 'POST',
        body: JSON.stringify({ answers }),
      }),
    /** Statut `pending_review` : aucun score avant la notation admin. */
    attemptOpenAnswer: (openAnswerId: number, text: string) =>
      request<TrainingV2PendingAttempt>(`/training/v2/open-answers/${openAnswerId}/attempt`, {
        method: 'POST',
        body: JSON.stringify({ text }),
      }),
    attemptDecision: (caseId: number, selectedIndex: number, justification: string) =>
      request<TrainingV2DecisionAttempt>(`/training/v2/decision-cases/${caseId}/attempt`, {
        method: 'POST',
        body: JSON.stringify({ selectedIndex, justification }),
      }),
    /** Statut `pending_review` : la rubrique n'est jamais exposée. */
    attemptSimulation: (simulationId: number, trace: string) =>
      request<TrainingV2PendingAttempt>(`/training/v2/simulations/${simulationId}/attempt`, {
        method: 'POST',
        body: JSON.stringify({ trace }),
      }),
    /** FINAL-A / FINAL-B complet. Les parties ouvertes/simulations restent en revue. */
    attemptExam: (variantId: number, input: TrainingV2ExamAttemptInput) =>
      request<TrainingV2ExamAttempt>(`/training/v2/exams/${variantId}/attempt`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    /** Composition complète avec ids et énoncés, SANS corrigé. */
    exam: (variantId: number) =>
      request<TrainingV2ExamDetail>(`/training/v2/exams/${variantId}`),
    /** Ouvre (ou reprend) l'épreuve. Aucun corrigé ne sort du serveur. */
    startExam: (variantId: number) =>
      request<TrainingV2ExamStart>(`/training/v2/exams/${variantId}/start`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    /** Soumet l'épreuve ouverte par `start`. */
    submitExamAttempt: (attemptId: number, input: TrainingV2ExamAttemptInput) =>
      request<TrainingV2ExamAttempt>(`/training/v2/exam-attempts/${attemptId}/submit`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    me: (locale?: string) => {
      const q = locale ? `?locale=${encodeURIComponent(locale)}` : '';
      return request<TrainingV2Me>(`/training/v2/me${q}`);
    },
  },

  /**
   * FORMATION V2 — console admin (`/api/admin/training/v2`, `requireAdmin`).
   * Toute décision est auditée côté serveur.
   */
  adminTrainingV2: {
    /**
     * Console complète en UN appel : la page faisait huit requêtes parallèles
     * et tombait en 429 avec huit cartes identiques. Les sections en échec
     * reviennent `null` avec un message dans `errors`, sans casser le reste.
     */
    console: (reviewStatus: 'pending' | 'approved' | 'rejected' = 'pending') =>
      request<TrainingV2AdminConsole>(
        `/admin/training/v2/console?reviewStatus=${encodeURIComponent(reviewStatus)}`,
      ),
    programs: () => request<{ programs: TrainingV2AdminProgram[] }>('/admin/training/v2/programs'),
    programDetail: (programId: number) =>
      request<TrainingV2AdminProgramDetail>(`/admin/training/v2/programs/${programId}`),
    publications: () =>
      request<{ items: TrainingV2AdminPublication[] }>('/admin/training/v2/publications'),
    pendingAttempts: (type?: 'open' | 'simulation') => {
      const q = type ? `?type=${encodeURIComponent(type)}` : '';
      return request<{ items: TrainingV2PendingManualAttempt[] }>(
        `/admin/training/v2/attempts/pending${q}`,
      );
    },
    markets: () =>
      request<{ items: TrainingV2AdminMarketApproval[] }>('/admin/training/v2/markets'),
    review: (status?: 'pending' | 'approved' | 'rejected') => {
      const q = status ? `?status=${encodeURIComponent(status)}` : '';
      return request<{ items: TrainingV2ReviewItem[] }>(`/admin/training/v2/review${q}`);
    },
    decideReview: (reviewId: number, decision: 'approve' | 'reject', notes?: string) =>
      request<TrainingV2ReviewItem>(`/admin/training/v2/review/${reviewId}/decision`, {
        method: 'POST',
        body: JSON.stringify({ decision, notes }),
      }),
    /** Note une réponse ouverte ou une simulation. `points` est sur le barème de l'item. */
    gradeAttempt: (attemptId: number, input: { points: number; feedback?: string; rubric?: Record<string, number> }) =>
      request<TrainingV2GradeResult>(`/admin/training/v2/attempts/${attemptId}/grade`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    /** Impact AVANT confirmation : agents de la locale qui perdront leur N1. */
    publicationImpact: (programId: number) =>
      request<{ locale: string; agentsAffected: number }>(
        `/admin/training/v2/publications/impact?programId=${programId}`,
      ),
    /** `confirm: true` est OBLIGATOIRE — sans lui, le serveur refuse (400). */
    publish: (programId: number, reason: string) =>
      request<TrainingV2PublicationResult>('/admin/training/v2/publications', {
        method: 'POST',
        body: JSON.stringify({ programId, confirm: true, reason }),
      }),
    unpublish: (publicationId: number, reason?: string) =>
      request<{ programId: number; status: string }>(`/admin/training/v2/publications/${publicationId}/unpublish`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }),
    approveMarket: (
      market: 'CH' | 'FR' | 'DE',
      input: { locale: string; status: 'needs_review' | 'approved' | 'rejected'; evidence?: string; notes?: string },
    ) =>
      request<TrainingV2MarketApproval>(`/admin/training/v2/markets/${market}/approval`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    stats: () => request<TrainingV2Stats>('/admin/training/v2/stats'),
  },

  /**
   * FORMATION V2 — barrières manager (`/api/manager/training`).
   * Le serveur filtre sur le périmètre département + pays ; un agent hors
   * périmètre reçoit 403 même si son identifiant est valide.
   */
  managerTraining: {
    agents: () => request<TrainingV2ManagerAgents>('/manager/training/agents'),
    approveAgent: (agentId: number, programId: number, notes?: string) =>
      request<{ userId: number; programId: number; approvedAt: string | null; notes: string | null }>(
        `/manager/training/agents/${agentId}/approval`,
        { method: 'POST', body: JSON.stringify({ programId, notes }) },
      ),
    qualifyLanguage: (agentId: number, locale: string, status: 'pending' | 'qualified' | 'revoked') =>
      request<{ userId: number; locale: string; status: string; qualifiedAt: string | null }>(
        `/manager/training/agents/${agentId}/language`,
        { method: 'POST', body: JSON.stringify({ locale, status }) },
      ),
  },

  /**
   * P03 — encaissements saisis puis vérifiés manuellement (admin).
   * Aucune commission n'est calculée.
   */
  payments: {
    list: (params: { from?: string; to?: string } = {}) => {
      const q = new URLSearchParams();
      if (params.from) q.set('from', params.from);
      if (params.to) q.set('to', params.to);
      const suffix = q.toString() ? `?${q.toString()}` : '';
      return request<{ payments: PaymentView[]; totals: PaymentTotals; period: PaymentPeriod }>(
        `/admin/payments${suffix}`,
      );
    },
    deals: () => request<{ deals: PayableDeal[] }>('/admin/payments/deals'),
    balances: () => request<{ balances: PaymentBalances }>('/admin/payments/balances'),
    create: (data: {
      dealId: number;
      amount: number;
      method?: string;
      reference?: string;
      receivedAt?: string;
      notes?: string;
    }) =>
      request<{ payment: PaymentView }>('/admin/payments', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    verify: (id: number) =>
      request<{ payment: PaymentView }>(`/admin/payments/${id}/verify`, { method: 'POST' }),
    reject: (id: number, reason: string) =>
      request<{ payment: PaymentView }>(`/admin/payments/${id}/reject`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }),
    reverse: (id: number, reason: string) =>
      request<{ payment: PaymentView }>(`/admin/payments/${id}/reverse`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }),
  },

  /** D15/P10 — espace manager strictement scopé. */
  manager: {
    overview: () => request<ManagerOverview>('/manager/overview'),
    contacts: (params: { search?: string; agentId?: number; limit?: number } = {}) => {
      const q = new URLSearchParams();
      if (params.search) q.set('search', params.search);
      if (params.agentId) q.set('agentId', String(params.agentId));
      if (params.limit) q.set('limit', String(params.limit));
      const s = q.toString();
      return request<{ contacts: ManagerContactView[] }>(`/manager/contacts${s ? '?' + s : ''}`);
    },
    assignContact: (contactId: number, toUserId: number | null) =>
      request<{ contactId: number; fromUserId: number | null; toUserId: number | null; changed: boolean }>(
        `/manager/contacts/${contactId}/assign`,
        { method: 'POST', body: JSON.stringify({ toUserId }) },
      ),
    calls: (params: { agentId?: number; limit?: number } = {}) => {
      const q = new URLSearchParams();
      if (params.agentId) q.set('agentId', String(params.agentId));
      if (params.limit) q.set('limit', String(params.limit));
      const s = q.toString();
      return request<{ calls: ManagerCallView[] }>(`/manager/calls${s ? '?' + s : ''}`);
    },
    review: (data: {
      callId: number;
      score: number;
      strengths?: string | null;
      improvements?: string | null;
      tags?: string[];
      publish?: boolean;
    }) =>
      request<{ review: any }>('/manager/reviews', { method: 'POST', body: JSON.stringify(data) }),
    updateReview: (id: number, data: {
      score?: number;
      strengths?: string | null;
      improvements?: string | null;
      tags?: string[];
      publish?: boolean;
    }) =>
      request<{ review: any }>(`/manager/reviews/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    certify: (agentId: number, data: {
      action: 'grant' | 'revoke';
      capabilities?: string[];
      reason?: string;
    }) =>
      request<{ action: 'grant' | 'revoke'; certification: any }>(
        `/manager/agents/${agentId}/certification`,
        { method: 'POST', body: JSON.stringify(data) },
      ),
  },

  /**
   * D20/P07 — production / après-vente (admin).
   *
   * Workflow linéaire et validé : à faire → en cours → livré → maintenance.
   */
  production: {
    cases: () => request<{ cases: ProductionCaseSummary[] }>('/admin/production/cases'),
    eligibleDeals: () =>
      request<{ deals: EligibleProductionDeal[] }>('/admin/production/eligible-deals'),
    detail: (id: number) =>
      request<{ case: ProductionCaseDetail }>(`/admin/production/cases/${id}`),
    create: (data: { dealId: number; note?: string }) =>
      request<{ case: ProductionCaseDetail }>('/admin/production/cases', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    transition: (id: number, data: { toStatus: ProductionStatus; note?: string }) =>
      request<{ case: ProductionCaseDetail }>(`/admin/production/cases/${id}/transition`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
  },

  /**
   * D20/D21 — état des modules après-vente/production et commissions.
   * Lecture seule : aucune règle métier n'est calculée tant que les
   * décisions PENDING ne sont pas tranchées.
   */
  moduleReadiness: () => request<ModuleReadinessPayload>('/admin/modules/readiness'),

  /**
   * TESTS CANDIDATS (D16/D17) — admin uniquement.
   *
   * Le candidat travaille via les routes de file normales. L'admin crée le
   * lot, suit la progression et décide manuellement.
   */
  candidateTests: {
    list: () => request<{ tests: CandidateTest[] }>('/admin/candidate-tests'),
    create: (data: { candidateUserId: number; targetProspects?: number }) =>
      request<{ test: CandidateTest; requested: number }>('/admin/candidate-tests', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    decide: (
      testId: number,
      data: { decision: 'accepted' | 'rejected'; note?: string },
    ) =>
      request<CandidateTestDecisionResult>(`/admin/candidate-tests/${testId}/decision`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    releaseCooldowns: (testId: number) =>
      request<{ released: number; test: CandidateTest }>(
        `/admin/candidate-tests/${testId}/release-cooldowns`,
        { method: 'POST' },
      ),
  },

  /**
   * Console de l'encadrant (admin uniquement).
   *
   * Le serveur applique `requireAdmin` : un agent reçoit 403 sur toutes ces
   * routes. Les effets (relecture, accord, révocation) sont AUDITÉS.
   */
  adminTraining: {
    /** État de formation de tous les agents + liste de blocage motivée. */
    overview: () => request<TrainingAdminOverview>('/admin/training/overview'),
    /** File de relecture des jeux de rôle (`?status=submitted`). */
    roleplays: (params: { status?: TrainingRoleplayStatus; limit?: number } = {}) => {
      const q = new URLSearchParams();
      if (params.status) q.set('status', params.status);
      if (typeof params.limit === 'number') q.set('limit', String(params.limit));
      const s = q.toString();
      return request<{ roleplays: TrainingRoleplay[] }>(`/admin/training/roleplays${s ? '?' + s : ''}`);
    },
    /**
     * Relire un jeu de rôle : `publish` (note + retour) le rend PUBLIC (c'est
     * ce statut qui compte pour la N1), `send_back` le renvoie à l'agent.
     */
    reviewRoleplay: (
      roleplayId: number,
      input: {
        action: 'publish' | 'send_back';
        score?: number | null;
        feedback?: string | null;
        status?: 'draft' | 'submitted';
      },
    ) =>
      request<TrainingRoleplay>(`/admin/training/roleplays/${roleplayId}/review`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    /**
     * Relire une SÉLECTION (1 à 50), en une transaction. Toutes les lignes
     * doivent être `submitted` ; sinon le serveur refuse le lot entier (409).
     * Chaque ligne est auditée séparément.
     */
    bulkReviewRoleplays: (input: TrainingRoleplayBulkReviewInput) =>
      request<TrainingRoleplayBulkReviewResult>('/admin/training/roleplays/bulk-review', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    /**
     * Accorder ou révoquer une N1.
     *
     * `source: 'assessment'` est refusé (409) si le parcours n'est pas validé ;
     * `source: 'admin_override'` est une dérogation : elle exige un MOTIF
     * (5 caractères minimum) et fonctionne pour tout compte agent actif, même
     * non éligible. La révocation exige également un motif et pose
     * `revokedAt`.
     *
     * La réponse porte `canCall`, l'état du droit d'appeler APRÈS l'action :
     * l'admin voit l'effet réel sans recharger une seconde fois.
     */
    grantCertification: (input: {
      userId: number;
      level?: 'N1';
      source?: 'assessment' | 'admin_override';
      score?: number | null;
      /** Obligatoire pour `admin_override` (5 caractères minimum). */
      reason?: string;
      /** Absent = certification complète ; une liste vide est refusée. */
      capabilities?: CertificationCapability[];
    }) =>
      request<TrainingCertificationMutation>('/admin/training/certifications', {
        method: 'POST',
        body: JSON.stringify({ action: 'grant', ...input }),
      }),
    revokeCertification: (input: { userId: number; reason: string }) =>
      request<TrainingCertificationMutation>('/admin/training/certifications', {
        method: 'POST',
        body: JSON.stringify({ action: 'revoke', ...input }),
      }),
  },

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
    next: (params: { campaignId?: number; ttlSeconds?: number; contactId?: number } = {}) => {
      const q = new URLSearchParams();
      if (typeof params.campaignId === 'number') q.set('campaignId', String(params.campaignId));
      if (typeof params.ttlSeconds === 'number') q.set('ttlSeconds', String(params.ttlSeconds));
      if (typeof params.contactId === 'number') q.set('contactId', String(params.contactId));
      const s = q.toString();
      return request<QueueNextResult>(`/queue/next${s ? '?' + s : ''}`, {}, { allowEmpty: true });
    },
    /**
     * Variante qui conserve le MOTIF du 204 (`X-Queue-Reason`).
     *
     * `next()` reste le contrat historique (`null` = rien à prendre) ; le poste
     * d'appel utilise celle-ci pour afficher « quota atteint » ou « distribution
     * manuelle » au lieu d'un « file vide » trompeur.
     */
    nextDetailed: async (
      params: {
        campaignId?: number;
        ttlSeconds?: number;
        contactId?: number;
        /** Fiches déjà écartées dans la session (auto-skip). */
        excludeContactIds?: number[];
      } = {},
    ): Promise<QueueNextOutcome> => {
      const meta: { reason: QueueReason | null } = { reason: null };
      const q = new URLSearchParams();
      if (typeof params.campaignId === 'number') q.set('campaignId', String(params.campaignId));
      if (typeof params.ttlSeconds === 'number') q.set('ttlSeconds', String(params.ttlSeconds));
      if (typeof params.contactId === 'number') q.set('contactId', String(params.contactId));
      if (params.excludeContactIds?.length) q.set('exclude', params.excludeContactIds.join(','));
      const s = q.toString();
      const result = await request<QueueNextResult>(`/queue/next${s ? '?' + s : ''}`, {}, {
        allowEmpty: true,
        onResponseHeaders: (headers) => {
          const raw = headers.get('X-Queue-Reason');
          if (raw) meta.reason = raw as QueueReason;
        },
      });
      return { result, reason: meta.reason };
    },
    /** Fiches déjà réservées par l'agent (travail en cours, non expiré). */
    mine: () => request<{ claims: AgentClaim[] }>('/queue/mine'),
    /**
     * APERÇU EN LECTURE SEULE de la file.
     *
     * Un agent en formation doit VOIR ce qui l'attend sans le prendre :
     * l'endpoint ne crée aucun claim, ne réserve aucune fiche et n'écrit
     * rien. Il accompagne le refus 403 `training_required` du gate — d'où sa
     * présence dans le CLIENT D'API : le poste d'appel ne doit plus appeler
     * `/queue/preview` en dehors du contrat partagé.
     */
    preview: (params: { limit?: number } = {}) => {
      const q = new URLSearchParams();
      if (typeof params.limit === 'number') q.set('limit', String(params.limit));
      const s = q.toString();
      return request<QueuePreview>(`/queue/preview${s ? '?' + s : ''}`);
    },
    /** Prise en charge explicite d'une fiche réservée / distribuée en manuel. */
    claim: (itemId: number) =>
      request<QueueNextResult>(`/queue/${itemId}/claim`, { method: 'POST' }),
    /** Passer une fiche : elle sort de la campagne (admin seul peut la rouvrir). */
    skip: (itemId: number) =>
      request<{ ok: true; item: QueueItem }>(`/queue/${itemId}/skip`, { method: 'POST' }),
    undoSkip: (itemId: number) =>
      request<{ ok: true; item: QueueItem }>(`/queue/${itemId}/undo-skip`, { method: 'POST' }),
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
    /**
     * Canaux accessibles + non-lu + dernier message + membres + préférences.
     * `includeArchived` ouvre la vue « Archivés » (canaux masqués pour
     * l'appelant ou globalement archivés) ; sinon ils sont exclus.
     */
    channels: (params: { includeArchived?: boolean } = {}) => {
      const q = new URLSearchParams();
      if (typeof params.includeArchived === 'boolean') {
        q.set('includeArchived', params.includeArchived ? 'true' : 'false');
      }
      const s = q.toString();
      return request<{ channels: ChatChannel[] }>(`/chat/channels${s ? `?${s}` : ''}`);
    },
    /**
     * Recherche dans les messages des canaux accessibles. `before` pagine vers
     * les résultats plus anciens (id décroissant) ; `channelId`, `authorId`,
     * `from` et `to` (AAAA-MM-JJ, bornes incluses) restreignent la recherche.
     * Le serveur applique le périmètre et échappe les jokers LIKE.
     */
    search: (params: { q: string; before?: number; limit?: number; channelId?: number; authorId?: number; from?: string; to?: string }) => {
      const q = new URLSearchParams();
      q.set('q', params.q);
      if (typeof params.before === 'number' && params.before > 0) q.set('before', String(params.before));
      if (typeof params.limit === 'number' && params.limit > 0) q.set('limit', String(params.limit));
      if (typeof params.channelId === 'number' && params.channelId > 0) {
        q.set('channelId', String(params.channelId));
      }
      if (typeof params.authorId === 'number' && params.authorId > 0) {
        q.set('authorId', String(params.authorId));
      }
      if (params.from) q.set('from', params.from);
      if (params.to) q.set('to', params.to);
      return request<ChatSearchPage>(`/chat/search?${q.toString()}`);
    },
    /**
     * Personnes actives avec qui ouvrir un message direct. Le serveur exclut
     * l'appelant et ne renvoie que id, nom et rôle (jamais email/mot de passe).
     */
    people: () => request<{ people: ChatPerson[] }>('/chat/people'),
    /**
     * Ouvre ou retrouve le fil 1:1. Idempotent dans les deux sens : A→B et
     * B→A renvoient le même canal. Un admin non participant n'y a pas accès.
     */
    direct: (userId: number) =>
      request<{ channel: ChatChannelRef }>('/chat/direct', {
        method: 'POST',
        body: JSON.stringify({ userId }),
      }),
    /** Pagination par curseur : `before` = plus petit id déjà affiché. */
    messages: (channelId: number, params: { before?: number; limit?: number } = {}) => {
      const q = new URLSearchParams();
      if (typeof params.before === 'number' && params.before > 0) q.set('before', String(params.before));
      if (typeof params.limit === 'number' && params.limit > 0) q.set('limit', String(params.limit));
      const s = q.toString();
      return request<ChatMessagesPage>(`/chat/channels/${channelId}/messages${s ? `?${s}` : ''}`);
    },
    send: (
      channelId: number,
      data: { body: string; mentions?: number[]; parentMessageId?: number; attachmentIds?: number[] },
    ) =>
      request<{ message: ChatMessage }>(`/chat/channels/${channelId}/messages`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    /**
     * Signal de frappe éphémère (204, aucun corps). `parentMessageId` cible le
     * composeur d'un fil ; absent = composeur du canal. Le hook applique le
     * throttle de 2,5 s, le serveur garde son propre quota anti-rafale.
     */
    sendTyping: (channelId: number, parentMessageId?: number | null) =>
      request<null>(
        `/chat/channels/${channelId}/typing`,
        {
          method: 'POST',
          body: JSON.stringify(
            typeof parentMessageId === 'number' && parentMessageId > 0
              ? { parentMessageId }
              : {},
          ),
        },
        { allowEmpty: true },
      ),
    /**
     * Accusés de lecture d'un message. Le serveur applique le périmètre puis
     * renvoie un pair (direct) ou un agrégat (groupe), jamais tous les curseurs.
     */
    receipts: (channelId: number, messageId: number) =>
      request<ChatMessageReceipts>(
        `/chat/channels/${channelId}/receipts?messageId=${encodeURIComponent(String(messageId))}`,
      ),
    /**
     * Brouillon du canal (`parentMessageId` absent) ou du fil. Le serveur
     * renvoie toujours la ligne de l'appelant, jamais celle d'un collègue.
     */
    getDraft: (channelId: number, parentMessageId?: number | null) => {
      const q = new URLSearchParams();
      if (typeof parentMessageId === 'number' && parentMessageId > 0) {
        q.set('parentMessageId', String(parentMessageId));
      }
      const s = q.toString();
      return request<{ draft: ChatDraft | null }>(
        `/chat/channels/${channelId}/draft${s ? `?${s}` : ''}`,
      );
    },
    /**
     * Upsert du brouillon. Un corps vide SUPPRIME la ligne côté serveur et
     * renvoie `{ draft: null }` : le client n'a pas de second contrat à gérer.
     */
    putDraft: (channelId: number, body: string, parentMessageId?: number | null) =>
      request<{ draft: ChatDraft | null }>(`/chat/channels/${channelId}/draft`, {
        method: 'PUT',
        body: JSON.stringify({
          body,
          ...(typeof parentMessageId === 'number' && parentMessageId > 0
            ? { parentMessageId }
            : {}),
        }),
      }),
    /** Suppression explicite (après un envoi réussi, notamment). */
    deleteDraft: (channelId: number, parentMessageId?: number | null) => {
      const q = new URLSearchParams();
      if (typeof parentMessageId === 'number' && parentMessageId > 0) {
        q.set('parentMessageId', String(parentMessageId));
      }
      const s = q.toString();
      return request<{ deleted: true }>(
        `/chat/channels/${channelId}/draft${s ? `?${s}` : ''}`,
        { method: 'DELETE' },
      );
    },
    /** Upload multipart d'une pièce jointe (images/audio 2 Mio, PDF/ZIP 10 Mio). */
    uploadAttachment: (channelId: number, file: File, onProgress?: (percent: number) => void) =>
      uploadChatAttachment(channelId, file, onProgress),
    /** Octets authentifiés d'une pièce jointe, pour un object URL local. */
    attachmentBlob: (attachmentId: number, kind?: ChatAttachmentKind) =>
      chatAttachmentBlob(attachmentId, kind),
    /**
     * Réponses d'un fil. `before` = id de la plus ancienne réponse déjà
     * affichée ; sans curseur, le serveur renvoie la queue du fil.
     */
    replies: (messageId: number, params: { before?: number; limit?: number } = {}) => {
      const q = new URLSearchParams();
      if (typeof params.before === 'number' && params.before > 0) q.set('before', String(params.before));
      if (typeof params.limit === 'number' && params.limit > 0) q.set('limit', String(params.limit));
      const s = q.toString();
      return request<ChatMessageRepliesPage>(`/chat/messages/${messageId}/replies${s ? `?${s}` : ''}`);
    },
    /**
     * Marque le fil comme lu (Lot 4a). Aucun id de réponse n'est envoyé : le
     * serveur calcule `MAX(reply.id)` et ne fait jamais reculer le curseur.
     */
    markThreadRead: (rootId: number) =>
      request<ChatThreadReadResult>(`/chat/messages/${rootId}/read`, { method: 'POST' }),
    /** Modification par l'auteur uniquement, tant que le message est actif. */
    editMessage: (messageId: number, body: string) =>
      request<{ message: ChatMessage }>(`/chat/messages/${messageId}`, {
        method: 'PATCH',
        body: JSON.stringify({ body }),
      }),
    /**
     * Suppression logique (tombstone). L'auteur ou un admin ; la ligne reste
     * dans le fil, le corps n'est plus renvoyé.
     */
    deleteMessage: (messageId: number) =>
      request<{ message: ChatMessage }>(`/chat/messages/${messageId}`, {
        method: 'DELETE',
      }),
    /**
     * Signale un message à la modération (10 / 15 min / utilisateur).
     *
     * Le corps du message n'est jamais envoyé : seul le motif fermé et une note
     * libre optionnelle (500 caractères) sont transmis.
     */
    reportMessage: (
      messageId: number,
      data: { reason: ChatReportReason; note?: string | null },
    ) =>
      request<{ report: ChatReportCreated }>(`/chat/messages/${messageId}/report`, {
        method: 'POST',
        body: JSON.stringify({
          reason: data.reason,
          ...(data.note ? { note: data.note } : {}),
        }),
      }),
    /**
     * Transfère le CORPS d'un message vers 1 à 5 canaux (Lot 4c).
     *
     * Aucune pièce jointe n'est copiée, aucune mention n'est reprise, aucune
     * notification n'est créée. Le serveur valide l'accès au canal source puis
     * à TOUS les canaux cibles avant d'écrire ; la réponse contient une copie
     * par canal, dans l'ordre demandé.
     */
    forwardMessage: (messageId: number, channelIds: number[]) =>
      request<{ messages: ChatMessage[] }>(`/chat/messages/${messageId}/forward`, {
        method: 'POST',
        body: JSON.stringify({ channelIds }),
      }),
    /**
     * Ajoute OU retire le signet personnel (toggle idempotent). Aucune
     * notification, aucun compteur public : la réponse ne porte que l'état de
     * l'appelant.
     */
    toggleBookmark: (messageId: number) =>
      request<{ messageId: number; bookmarked: boolean }>(
        `/chat/messages/${messageId}/bookmark`,
        { method: 'POST' },
      ),
    /**
     * Signets paginés (keyset `before` + `beforeId`). Le serveur filtre déjà
     * par les canaux accessibles et renvoie les tombstones sans corps.
     */
    /** Signets paginés (keyset `before` + `beforeId`), contrat Lot 4a. */
    listBookmarks: (params: { before?: string | null; beforeId?: number; limit?: number } = {}) => {
      const q = new URLSearchParams();
      if (params.before) q.set('before', params.before);
      if (typeof params.beforeId === 'number' && params.beforeId > 0) {
        q.set('beforeId', String(params.beforeId));
      }
      if (typeof params.limit === 'number' && params.limit > 0) q.set('limit', String(params.limit));
      const s = q.toString();
      return request<ChatBookmarksPage>(`/chat/bookmarks${s ? `?${s}` : ''}`);
    },
    /** Épingles d'un canal, plus récentes d'abord. */
    pins: (channelId: number) => request<ChatPinsResult>(`/chat/channels/${channelId}/pins`),
    /** Épingle un message racine (tout membre du canal). */
    pin: (channelId: number, messageId: number) =>
      request<ChatPinToggleResult>(`/chat/channels/${channelId}/pins/${messageId}`, {
        method: 'POST',
      }),
    /** Retire une épingle ; idempotent si elle n'existe déjà plus. */
    unpin: (channelId: number, messageId: number) =>
      request<ChatPinToggleResult>(`/chat/channels/${channelId}/pins/${messageId}`, {
        method: 'DELETE',
      }),
    /**
     * Ajoute OU retire la réaction de l'appelant (toggle idempotent). Le code
     * stable est validé côté serveur ; la réponse porte l'agrégat complet.
     */
    toggleReaction: (messageId: number, reaction: ChatReactionCode) =>
      request<ChatReactionToggleResult>(`/chat/messages/${messageId}/reactions`, {
        method: 'POST',
        body: JSON.stringify({ reaction }),
      }),
    markRead: (channelId: number) =>
      request<{ channelId: number; lastReadAt: string; unread: number }>(
        `/chat/channels/${channelId}/read`,
        { method: 'POST' },
      ),
    /** Marque le canal comme non lu (recule le curseur juste avant le dernier message). */
    markChannelUnread: (channelId: number) =>
      request<ChatMarkUnreadResult>(`/chat/channels/${channelId}/unread`, { method: 'POST' }),
    /** Épingle / met en sourdine / masque le canal pour l'appelant uniquement. */
    setChannelPrefs: (channelId: number, patch: ChatChannelPrefsPatch) =>
      request<ChatChannelPrefsResult>(`/chat/channels/${channelId}/prefs`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    /**
     * Quitte un canal. `custom` supprime la membership, `direct` masque le fil
     * (jamais de suppression de membership), les canaux obligatoires renvoient
     * 400 `CHANNEL_NOT_LEAVABLE`.
     */
    leaveChannel: (channelId: number) =>
      request<LeaveChannelResult>(`/chat/channels/${channelId}/leave`, { method: 'POST' }),
    /** Annule sa propre demande de retrait legacy encore `pending` (404 sinon). */
    cancelLeaveRequest: (channelId: number) =>
      request<ChatCancelLeaveRequestResult>(`/chat/channels/${channelId}/leave-request`, {
        method: 'DELETE',
      }),
    unread: () => request<ChatUnreadSummary>('/chat/unread'),
    requestLeave: (channelId: number) =>
      request<{ request: { id: number; channelId: number; status: string } }>(
        `/chat/channels/${channelId}/leave-request`,
        { method: 'POST' },
      ),
    /** Administration des canaux de travail — réservée aux admins (403 sinon). */
    admin: {
      createChannel: (data: { name: string; memberIds: number[] }) =>
        request<{ channel: ChatChannelRef }>('/admin/chat/channels', {
          method: 'POST',
          body: JSON.stringify(data),
        }),
      updateChannel: (channelId: number, data: { name?: string; archived?: boolean }) =>
        request<{ channel: ChatChannelRef }>(`/admin/chat/channels/${channelId}`, {
          method: 'PATCH',
          body: JSON.stringify(data),
        }),
      /** Canaux custom archivés : seule porte de restauration. */
      archivedChannels: () =>
        request<{ channels: ChatChannelRef[] }>('/admin/chat/channels/archived'),
      setChannelMembers: (channelId: number, memberIds: number[]) =>
        request<{ members: ChatMember[] }>(`/admin/chat/channels/${channelId}/members`, {
          method: 'PUT',
          body: JSON.stringify({ memberIds }),
        }),
      leaveRequests: () =>
        request<{ requests: Array<{ id: number; channelId: number; channelName: string; userId: number; userName: string; createdAt: string }> }>(
          '/admin/chat/leave-requests',
        ),
      decideLeaveRequest: (id: number, approve: boolean) =>
        request<{ id: number; status: 'approved' | 'rejected' }>(
          `/admin/chat/leave-requests/${id}/${approve ? 'approve' : 'reject'}`,
          { method: 'POST' },
        ),
      /** Métadonnées uniquement : participants, volume, dernière activité. */
      directs: () => request<{ directs: ChatAdminDirectMetadata[] }>('/admin/chat/directs'),
      /**
       * File de signalements paginée (keyset `cursor`). `status` vaut
       * `pending` par défaut ; `all` retire le filtre. `counts` est global.
       */
      reports: (params: {
        status?: ChatReportStatusFilter;
        cursor?: string | null;
        limit?: number;
      } = {}) => {
        const q = new URLSearchParams();
        if (params.status) q.set('status', params.status);
        if (params.cursor) q.set('cursor', params.cursor);
        if (typeof params.limit === 'number' && params.limit > 0) {
          q.set('limit', String(params.limit));
        }
        const s = q.toString();
        return request<ChatReportsPage>(`/admin/chat/reports${s ? `?${s}` : ''}`);
      },
      /** Clôt un signalement sans toucher au message. */
      resolveReport: (id: number, resolutionNote?: string | null) =>
        request<{ report: ChatReportDecision }>(`/admin/chat/reports/${id}/resolve`, {
          method: 'POST',
          body: JSON.stringify(resolutionNote ? { resolutionNote } : {}),
        }),
      /** Rejette un signalement sans toucher au message. */
      dismissReport: (id: number, resolutionNote?: string | null) =>
        request<{ report: ChatReportDecision }>(`/admin/chat/reports/${id}/dismiss`, {
          method: 'POST',
          body: JSON.stringify(resolutionNote ? { resolutionNote } : {}),
        }),
      /**
       * Supprime (tombstone) le message signalé et clôt le signalement.
       * DM-safe : un admin non participant peut modérer un fil direct signalé.
       */
      tombstoneReport: (id: number, resolutionNote?: string | null) =>
        request<ChatReportTombstoneResult>(`/admin/chat/reports/${id}/tombstone`, {
          method: 'POST',
          body: JSON.stringify(resolutionNote ? { resolutionNote } : {}),
        }),
    },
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
    /**
     * Mon suivi — historique strictement personnel sur 7, 14 ou 30 jours.
     *
     * Le serveur refuse tout `userId`/`agentId` : l'écran ne propose donc que
     * la fenêtre, jamais un sélecteur de personne.
     */
    tracking: (days: TrackingDays = 14) =>
      request<PersonalTracking>(`/me/tracking?days=${days}`),
    /**
     * Les briefs DU LECTEUR, en cartes lisibles (E1.1).
     *
     * Portée strictement personnelle : ni le nombre de destinataires, ni le
     * nombre de colleagues qui ont lu — ce sont des chiffres d'équipe.
     */
    briefs: () => request<{ briefs: AgentBriefCard[]; pending: number; generatedAt: string }>('/me/briefs'),
    /**
     * Préférences personnelles transverses (Lot 4b).
     *
     * `chatNotifyDefault` sert de repli aux canaux sans choix explicite. Le
     * serveur ne réécrit aucune préférence de canal personnalisée.
     */
    updatePreferences: (data: { chatNotifyDefault: ChatNotifyLevel }) =>
      request<{ id: number; chatNotifyDefault: ChatNotifyLevel }>('/me/preferences', {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
  },

  /**
   * SESSION DE PROSPECTION — persistance serveur, reprise F5 et débrief.
   * Toutes les routes sont personnelles : aucun `userId` n'est accepté.
   */
  prospectingSessions: {
    current: () => request<ProspectingSessionCurrent>('/me/prospecting-sessions/current'),
    start: (data: ProspectingSessionStartInput = {}) =>
      request<ProspectingSessionCurrent & { replayed: boolean }>('/me/prospecting-sessions/start', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    pause: (id: number) =>
      request<ProspectingSessionCurrent & { replayed: boolean }>(
        `/me/prospecting-sessions/${id}/pause`,
        { method: 'POST' },
      ),
    resume: (id: number) =>
      request<ProspectingSessionCurrent & { replayed: boolean }>(
        `/me/prospecting-sessions/${id}/resume`,
        { method: 'POST' },
      ),
    updateObjectives: (id: number, data: { objectiveCalls: number; objectiveRdv: number }) =>
      request<ProspectingSessionCurrent>(
        `/me/prospecting-sessions/${id}/objectives`,
        { method: 'PATCH', body: JSON.stringify(data) },
      ),
    skip: (id: number, data: { contactId: number; reason: 'dnc' | 'missing_phone' }) =>
      request<ProspectingSessionCurrent>(
        `/me/prospecting-sessions/${id}/skip`,
        { method: 'POST', body: JSON.stringify(data) },
      ),
    history: (limit = 20) =>
      request<ProspectingSessionHistory>(`/me/prospecting-sessions/history?limit=${limit}`),
    end: (id: number) =>
      request<ProspectingSessionDebrief & { replayed: boolean }>(
        `/me/prospecting-sessions/${id}/end`,
        { method: 'POST' },
      ),
    debrief: (id: number) =>
      request<ProspectingSessionDebrief>(`/me/prospecting-sessions/${id}/debrief`),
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
      /** D14 — indicateur informatif, jamais bloquant. */
      cityCoverage: CityCoverage;
      generatedAt: string;
    }>('/admin/data-quality'),
  cityAliases: () => request<{ aliases: CityAlias[] }>('/admin/city-aliases'),
  createCityAlias: (data: { alias: string; canonical: string }) =>
    request<{ alias: CityAlias; updatedContacts: number }>('/admin/city-aliases', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  deleteCityAlias: (aliasKey: string) =>
    request<{ deleted: boolean; aliasKey: string }>(
      `/admin/city-aliases/${encodeURIComponent(aliasKey)}`,
      { method: 'DELETE' },
    ),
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
    request<{
      events: number;
      audit: number;
      recruitment: number;
      eventsDays: number;
      auditDays: number;
      recruitmentDays: number;
    }>('/admin/retention/preview'),
  retentionPurge: (body: {
    confirm: true;
    eventsDays?: number;
    auditDays?: number;
    recruitmentDays?: number;
  }) =>
    request<{
      eventsDeleted: number;
      auditDeleted: number;
      recruitmentDeleted: number;
    }>('/admin/retention/purge', {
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
    request<{ requests: AdminRequestRow[] }>(`/requests?status=${status}`),
  /**
   * Ouvre une demande (ou un signalement de problème).
   *
   * `context` accompagne les bugs signalés depuis n'importe quel écran :
   * page, rôle, version, prospect et session d'appel. Le serveur peut
   * l'ignorer pour les motifs historiques ; l'envoi reste inoffensif.
   */
  openRequest: (data: {
    contactId?: number | null;
    reasonCode: string;
    message?: string | null;
    context?: ReportContext | null;
  }) =>
    request<any>('/requests', { method: 'POST', body: JSON.stringify(data) }),
  answerRequest: (id: number, answer: string) =>
    request<any>(`/requests/${id}/answer`, { method: 'POST', body: JSON.stringify({ answer }) }),
  closeRequest: (id: number) => request<any>(`/requests/${id}/close`, { method: 'POST' }),
  /**
   * Demandes de démo — préparation d'un site par l'admin pendant que l'agent
   * reste au téléphone.
   *
   * `create` est idempotent côté serveur (`replayed: true` quand une demande
   * active existait déjà) : rappuyer sur le bouton ne crée pas de doublon.
   * `transition` porte un `expectedFrom` optionnel pour que deux admins qui
   * cliquent en même temps ne se écrasent pas.
   */
  demos: {
    create: (data: { contactId: number; note?: string | null; callSessionId?: number | null }) =>
      request<{ request: DemoRequest; replayed: boolean }>('/demos', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    /** Admin uniquement : demandes non terminées, les plus récentes d'abord. */
    active: (limit = 50) =>
      request<{ requests: DemoRequest[] }>(`/demos?status=active&limit=${limit}`),
    /** Demande active (ou dernière) d'un prospect, pour l'agent. */
    forContact: (contactId: number) =>
      request<{ request: DemoRequest | null }>(`/demos/contact/${contactId}`),
    transition: (id: number, event: DemoTransitionEvent, expectedFrom?: DemoRequestStatus) =>
      request<{ request: DemoRequest }>(`/demos/${id}/transitions`, {
        method: 'POST',
        body: JSON.stringify(expectedFrom ? { event, expectedFrom } : { event }),
      }),
  },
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
      /** Compteurs de relances — même définition que le KPI et `/calls/due`. */
      followUps: { definition: string; total: number; overdue: number; today: number };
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
  /**
   * Vue agent en LECTURE SEULE (`/admin/agents/:id`).
   *
   * Route admin stricte : un agent reçoit 403. Chaque appel est audité côté
   * serveur ; aucune méthode de mutation n'est exposée ici.
   */
  adminAgentWorkspace: (id: number) =>
    request<AdminAgentWorkspace>(`/admin/agents/${id}/workspace`),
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
    /**
     * Second facteur du login.
     *
     * Le ticket MFA vaut authentification : un 401 ici veut dire « code
     * invalide », jamais « session expirée ». `redirectOn401: false` empêche
     * la purge de la session (il n'y en a pas encore) et le message générique.
     */
    mfaVerify: (data: { mfaToken: string; code: string; method?: MfaMethod }) =>
      request<MfaVerifyResult>('/auth/mfa/verify', {
        method: 'POST',
        body: JSON.stringify(data),
      }, { redirectOn401: false }),
    /** État MFA du compte connecté (bootstrap : session sans preuve acceptée). */
    mfaStatus: () => request<MfaStatus>('/auth/mfa/status'),
    /**
     * Démarre un enrôlement TOTP.
     *
     * `mfaToken` est le ticket `mfa_enroll` du login imposé ; sans lui, la
     * session complète du compte connecté sert de preuve (écran Paramètres).
     */
    mfaEnrollStart: (mfaToken?: string) =>
      request<MfaEnrollmentStart>('/auth/mfa/enroll/start', {
        method: 'POST',
        body: JSON.stringify(mfaToken ? { mfaToken } : {}),
      }),
    /**
     * Confirme l'enrôlement avec un premier code TOTP. Le serveur renvoie une
     * session complète (`amr: ["totp"]`) et les 10 codes de récupération.
     */
    mfaEnrollConfirm: (code: string, mfaToken?: string) =>
      request<MfaEnrollmentResult>('/auth/mfa/enroll/confirm', {
        method: 'POST',
        body: JSON.stringify(mfaToken ? { mfaToken, code } : { code }),
      }),
    /** Désactive la MFA : mot de passe ET code TOTP valides exigés. */
    mfaDisable: (data: { password: string; code: string }) =>
      request<{ success: true; enabled: false }>('/auth/mfa/disable', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    /** Remplace les 10 codes de récupération (les anciens cessent de valoir). */
    mfaRegenerateRecoveryCodes: () =>
      request<MfaRecoveryCodesResult>('/auth/mfa/recovery-codes/regenerate', {
        method: 'POST',
      }),
    /** Admin : supprime secret + codes d'un compte et révoque ses sessions. */
    resetUserMfa: (id: number) =>
      request<AdminMfaResetResult>(`/auth/users/${id}/mfa/reset`, {
        method: 'POST',
        body: JSON.stringify({ confirm: true }),
      }),
    /**
     * Demande un lien de réinitialisation.
     *
     * La réponse est toujours générique (202) : elle ne dit jamais si l'email
     * existe. Un 400 ne concerne donc que la forme de l'adresse.
     */
    forgotPassword: (email: string) =>
      request<ForgotPasswordResult>('/auth/password/forgot', {
        method: 'POST',
        body: JSON.stringify({ email }),
      }, { redirectOn401: false }),
    /**
     * Consomme un lien de réinitialisation. 400 = jeton invalide/expiré ou
     * mot de passe trop court ; aucun jeton de session n'est créé.
     */
    resetPassword: (token: string, password: string) =>
      request<PasswordResetSubmitResult>('/auth/password/reset', {
        method: 'POST',
        body: JSON.stringify({ token, password }),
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
     * Roster admin — DEUX contrats, une seule fonction.
     *
     *   - `api.auth.users()` : TABLEAU complet historique, comptes désactivés
     *     compris. Utilisé par les sélecteurs des autres pages (affectation,
     *     filtres d'historique) : ce comportement ne change pas.
     *   - `api.auth.users({ q, role, status, departmentId, country, page,
     *     limit, sort, dir })` : enveloppe paginée `UsersResult` avec `total`,
     *     `activeTotal`, `disabledTotal` et `totalPages`.
     *
     * Dans les deux cas, un rep parti reste l'auteur de son historique : on
     * garde les désactivés et on les distingue. Le filtrage des destinataires
     * d'une affectation reste le rôle de `assignableReps()`.
     */
    users: fetchUsers as AuthUsersCall,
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
      departmentId?: number | null;
      country?: string | null;
    }) => {
      const created = await request<AuthUser>('/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          name: data.name,
          email: data.email,
          password: data.password,
          role: data.role,
          departmentId: data.departmentId ?? null,
          country: data.country ?? undefined,
        }),
      });
      if (data.teamId === undefined || data.teamId === null) {
        invalidateApiCache('auth.users');
        return created;
      }
      const updated = await request<AuthUser>(`/auth/users/${created.id}`, {
        method: 'PUT',
        body: JSON.stringify({ teamId: data.teamId }),
      });
      invalidateApiCache(['auth.users', 'auth.teams']);
      return updated;
    },
    updateUser: async (
      id: number,
      data: {
        name?: string; email?: string; role?: CanonicalRole | string; password?: string;
        teamId?: number | null; canClose?: boolean; departmentId?: number | null; country?: string | null;
      },
    ) => {
      const updated = await request<AuthUser>(`/auth/users/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      });
      invalidateApiCache(['auth.users', 'auth.teams']);
      return updated;
    },
    /**
     * DÉSACTIVER un compte — la suppression physique n'existe plus.
     *
     * Le compte reste dans la base : ses appels, notes, rendez-vous et son
     * portefeuille restent rattachés à lui, et la session est coupée
     * immédiatement. L'opération est réversible via `enableUser`.
     */
    disableUser: async (id: number) => {
      const result = await request<AccountStateResult>(`/auth/users/${id}/disable`, { method: 'POST' });
      invalidateApiCache('auth.users');
      return result;
    },
    /** RÉACTIVER un compte : son portefeuille historique redevient actif à l'identique. */
    enableUser: async (id: number) => {
      const result = await request<AccountStateResult>(`/auth/users/${id}/enable`, { method: 'POST' });
      invalidateApiCache('auth.users');
      return result;
    },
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
    /**
     * ANONYMISER un compte (admin) : la personne disparaît, son travail reste.
     *
     * Le compte devient « Compte supprimé #<id> » : nom, e-mail et mot de passe
     * effacés, sessions révoquées, compte désactivé. Les notes, appels,
     * rendez-vous et l'historique restent rattachés à ce pseudonyme.
     */
    anonymizeUser: async (id: number, confirmName: string) => {
      const result = await request<{
        ok: true;
        userId: number;
        pseudonym: string;
        anonymized: { notes: number; calls: number; meetings: number; stageHistory: number; audit: number };
      }>(`/auth/users/${id}/anonymize`, {
        method: 'POST',
        body: JSON.stringify({ confirm: true, confirmName }),
      });
      invalidateApiCache(['auth.users', 'auth.teams']);
      return result;
    },
    purgeUser: async (id: number, confirmName: string) => {
      const result = await request<{ success: true; deletedId: number; nom: string; preserved: { notes: number; auditLines: number } }>(
        `/auth/users/${id}/purge`,
        { method: 'POST', body: JSON.stringify({ confirm: true, confirmName }) },
      );
      invalidateApiCache(['auth.users', 'auth.teams']);
      return result;
    },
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
    // Référentiel partagé par les sélecteurs : 30 s de cache + déduplication.
    teams: () => cachedReference('auth.teams', () => request<Team[]>('/auth/teams')),
    departments: () => request<Department[]>('/auth/departments'),
    createDepartment: (name: string) =>
      request<Department>('/auth/departments', { method: 'POST', body: JSON.stringify({ name }) }),
    updateDepartment: (id: number, name: string) =>
      request<Department>(`/auth/departments/${id}`, { method: 'PUT', body: JSON.stringify({ name }) }),
    deleteDepartment: (id: number) =>
      request<{ deleted: boolean; id: number }>(`/auth/departments/${id}`, { method: 'DELETE' }),
    createTeam: async (name: string) => {
      const team = await request<Team>('/auth/teams', { method: 'POST', body: JSON.stringify({ name }) });
      invalidateApiCache(['auth.teams', 'auth.users']);
      return team;
    },
    updateTeam: async (id: number, name: string) => {
      const team = await request<Team>(`/auth/teams/${id}`, { method: 'PUT', body: JSON.stringify({ name }) });
      invalidateApiCache(['auth.teams', 'auth.users']);
      return team;
    },
    deleteTeam: async (id: number) => {
      const result = await request<{ success: true; deletedId: number }>(`/auth/teams/${id}`, { method: 'DELETE' });
      invalidateApiCache(['auth.teams', 'auth.users']);
      return result;
    },
    addTeamMember: async (teamId: number, userId: number, roleInTeam: CanonicalRole = 'agent') => {
      const member = await request<TeamMember>(`/auth/teams/${teamId}/members`, {
        method: 'POST',
        body: JSON.stringify({ userId, roleInTeam }),
      });
      invalidateApiCache(['auth.teams', 'auth.users']);
      return member;
    },
    removeTeamMember: async (teamId: number, userId: number) => {
      const result = await request<{ success: true; teamId: number; userId: number }>(
        `/auth/teams/${teamId}/members/${userId}`,
        { method: 'DELETE' },
      );
      invalidateApiCache(['auth.teams', 'auth.users']);
      return result;
    },
  },

  contacts: {
    list: (params?: Record<string, string>) => {
      const query = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<{ contacts: any[]; total: number }>(`/contacts${query}`);
    },
    activities: () => cachedReference('contacts.activities', () => request<string[]>('/contacts/activities')),
    cities: () => cachedReference('contacts.cities', () => request<string[]>('/contacts/cities')),
    pipeline: (includeTerminal?: boolean) =>
      request<{
        buckets: Record<string, { total: number; cards: any[] }>;
        total: number;
        includeTerminal: boolean;
        cardLimit: number;
        /** Contrat unique : totaux complets, jamais dérivés des cartes. */
        metrics: ContactMetrics;
        exclusions: ContactMetrics['exclusions'];
      }>(
        `/contacts/pipeline${includeTerminal ? '?includeTerminal=1' : ''}`,
      ),
    get: (id: number) => request<any>(`/contacts/${id}`),
    /**
     * Dossier complet du panneau latéral : identité, appels, notes, campagne
     * et coaching en UN appel. La route applique la politique de champs P1.5.
     */
    dossier: (id: number) => request<ContactDossier>(`/contacts/${id}/dossier`),
    /**
     * Masquer / réafficher un prospect POUR MOI.
     *
     * Ce sont des préférences de vue côté serveur, pas des modifications de la
     * fiche : aucun KPI, pipeline ou métrique ne bouge. Les prospects masqués
     * sont exclus de la liste par défaut et restent visibles pour l'admin.
     */
    hide: (id: number) =>
      request<{ contactId: number; hidden: true; hiddenAt: string }>(`/contacts/${id}/hide`, { method: 'POST' }),
    unhide: (id: number) =>
      request<{ contactId: number; hidden: false; changed: boolean }>(`/contacts/${id}/unhide`, { method: 'POST' }),
    /** Les prospects que J'AI masqués (les préférences d'un pair sont invisibles). */
    hidden: () =>
      request<{ contactIds: number[]; hidden: Array<{ contactId: number; hiddenAt: string }>; total: number }>(
        '/contacts/preferences/hidden',
      ),
    /** Vues de l'écran Prospects, stockées par utilisateur côté serveur. */
    savedViews: () => request<{ views: ContactSavedView[] }>('/contacts/saved-views'),
    createSavedView: (data: { name: string; filters: Record<string, string>; isDefault?: boolean }) =>
      request<ContactSavedView>('/contacts/saved-views', { method: 'POST', body: JSON.stringify(data) }),
    updateSavedView: (
      id: number,
      data: { name?: string; filters?: Record<string, string>; isDefault?: boolean },
    ) => request<ContactSavedView>(`/contacts/saved-views/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    deleteSavedView: (id: number) =>
      request<{ success: true; id: number }>(`/contacts/saved-views/${id}`, { method: 'DELETE' }),
    history: (id: number) =>
      request<Array<{ id: number; fromStage: string | null; toStage: string; changedBy: number | null; changedByName: string | null; createdAt: string }>>(`/contacts/${id}/history`),
    create: (data: any) => request<any>('/contacts', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: number, data: any) => request<any>(`/contacts/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    /**
     * Transition d'étape par la machine serveur. À préférer à `update({stage})`
     * quand l'appelant connaît l'étape qu'il croit courante : `expectedFrom`
     * transforme un écran périmé en 409 `stale_state` au lieu d'écraser
     * silencieusement le travail d'un pair.
     */
    transition: (id: number, data: ContactStageTransitionInput) =>
      request<ContactStageTransitionResult>(`/contacts/${id}/transitions`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    channels: (id: number) =>
      request<{ channels: ContactChannel[] }>(`/contacts/${id}/channels`),
    addChannel: (id: number, data: { kind: 'phone' | 'email'; value: string; label?: string | null }) =>
      request<{ channel: ContactChannel; channels: ContactChannel[] }>(
        `/contacts/${id}/channels`,
        { method: 'POST', body: JSON.stringify(data) },
      ),
    promoteChannel: (id: number, channelId: number) =>
      request<{ kind: 'phone' | 'email'; primary: string; channels: ContactChannel[] }>(
        `/contacts/${id}/channels/${channelId}/promote`,
        { method: 'POST' },
      ),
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
    /**
     * Aperçu d'une affectation par FILTRES — lecture seule.
     *
     * Aucune écriture, aucun verrou : la réponse décrit exactement ce que
     * l'application ferait. `assignable` est la valeur à confirmer.
     */
    bulkAssignFilterPreview: (payload: BulkAssignFilterPreviewPayload) =>
      request<BulkAssignFilterPreview>('/contacts/bulk-assign/filter/preview', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    /**
     * Application confirmée d'une affectation par filtres.
     *
     * Le serveur recalcule le périmètre dans la transaction : un 409 signifie
     * que la base a bougé depuis l'aperçu et qu'il faut relancer celui-ci.
     */
    bulkAssignFilter: (payload: BulkAssignFilterPayload) =>
      request<BulkAssignFilterResult>('/contacts/bulk-assign/filter', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    /**
     * Annulation EXACTE d'un lot, dans les 5 minutes qui suivent son
     * application. Passé ce délai le serveur répond 410 ; un 409 signale soit
     * un lot déjà annulé, soit une fiche qui a changé de propriétaire.
     */
    bulkAssignBatchUndo: (batchId: string) =>
      request<BulkAssignUndoResult>(
        `/contacts/bulk-assign/${encodeURIComponent(batchId)}/undo`,
        { method: 'POST' },
      ),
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
      ),
    archive: (id: number) =>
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
    due: () => request<FollowUpSummary>('/calls/due'),
    dueCount: () => request<{ total: number; overdue: number; today: number; definition: string }>('/calls/due-count'),
    /** Reporte une relance de `days` jours (1 = demain, 3 = +3 j). */
    postpone: (id: number, days: number) =>
      request<{ id: number; nextStepAt: string; days: number }>(
        `/calls/follow-ups/${id}/postpone`,
        { method: 'POST', body: JSON.stringify({ days }) },
      ),
    stats: (params?: Record<string, string>) => {
      const q = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<any>(`/calls/stats${q}`);
    },
    create: (data: any) => {
      // Compatibilité des appels historiques (Terrain hors-ligne, ancien
      // poste) : le dialogue partagé envoie déjà un mode explicite. Ici, on
      // n'invente une suite que si l'appel est connecté et qu'aucune décision
      // n'a été transmise.
      const connected = ['interesse', 'pas_interesse', 'refus', 'a_rappeler', 'rdv_obtenu', 'decroche'];
      const payload = { ...data };
      if (connected.includes(payload.result) && !payload.nextStepMode) {
        payload.nextStepMode = payload.nextStepAt ? 'date' : payload.nextStep ? 'later' : 'none';
        if (payload.nextStepMode === 'none' && !payload.nextStepReason) {
          payload.nextStepReason = 'Saisie historique sans relance';
        }
      }
      return request<any>('/calls', { method: 'POST', body: JSON.stringify(payload) });
    },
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
    /**
     * SEULE voie de changement d'état d'une vente.
     *
     * `expectedFrom` est obligatoire : un écran qui n'a pas relu l'affaire ne
     * doit pas envoyer de transition à l'aveugle. Les refus 403/409 renvoient
     * `current` et `allowedEvents` (voir `readDealTransitionError`).
     */
    transition: (id: number, input: DealTransitionInput) =>
      request<DealTransitionResult>(`/deals/${id}/transitions`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    delete: (id: number) => request<any>(`/deals/${id}`, { method: 'DELETE' }),
    lines: (id: number) =>
      request<{ lines: DealLineItem[]; amount: number | null }>(`/deals/${id}/lines`),
    addLine: (id: number, data: {
      offerId?: number | null;
      label?: string;
      description?: string | null;
      quantity?: number;
      unitPrice?: number;
    }) =>
      request<{ lines: DealLineItem[]; amount: number | null; line: DealLineItem }>(`/deals/${id}/lines`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    updateLine: (id: number, lineId: number, data: {
      label?: string;
      description?: string | null;
      quantity?: number;
      unitPrice?: number;
    }) =>
      request<{ lines: DealLineItem[]; amount: number | null; line: DealLineItem }>(`/deals/${id}/lines/${lineId}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    deleteLine: (id: number, lineId: number) =>
      request<{ lines: DealLineItem[]; amount: number | null }>(`/deals/${id}/lines/${lineId}`, {
        method: 'DELETE',
      }),
  },

  offers: {
    /**
     * Catalogue d'offres — référentiel lu par les dialogues de vente.
     *
     * Les deux variantes (`includeInactive`) ont leur propre entrée : elles ne
     * renvoient pas la même chose et ne doivent jamais se contaminer.
     */
    list: (includeInactive = false) =>
      includeInactive
        ? cachedReference('offers.list', () =>
            request<{ offers: Offer[] }>('/offers?includeInactive=1'),
          )
        : cachedReference('offers.list', () => request<{ offers: Offer[] }>('/offers')),
    create: async (data: {
      name: string;
      description?: string | null;
      unitPrice: number;
      active?: boolean;
    }) => {
      const result = await request<{ offer: Offer }>('/offers', { method: 'POST', body: JSON.stringify(data) });
      invalidateApiCache('offers.list');
      return result;
    },
    update: async (id: number, data: {
      name?: string;
      description?: string | null;
      unitPrice?: number;
      active?: boolean;
    }) => {
      const result = await request<{ offer: Offer }>(`/offers/${id}`, { method: 'PUT', body: JSON.stringify(data) });
      invalidateApiCache('offers.list');
      return result;
    },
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
    /**
     * Résumé du pilotage. Il ne contient PLUS la performance par agent par
     * défaut (Vague 4) : la table a son endpoint dédié, `agentPerformance`.
     * `includeAgents=1` reste disponible pour les anciens consommateurs.
     */
    summary: (params?: Record<string, string>) => {
      const q = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<any>(`/dashboard/summary${q}`);
    },
    /** Performance par agent — admin only, cache serveur 60 s. */
    agentPerformance: (params?: Record<string, string>) => {
      const q = params ? '?' + new URLSearchParams(params).toString() : '';
      return request<DashboardAgentPerformance>(`/dashboard/agent-performance${q}`);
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
    /**
     * Import XLSX/CSV synchrone, SANS progression d'envoi.
     *
     * Passe par le transport commun (`request`) : multipart, jeton, refresh,
     * délai 15 s, 429 et 401 sont donc traités exactement comme partout
     * ailleurs. Aucun XHR n'est justifié ici — le second écran d'import, lui,
     * garde le sien pour la barre de progression.
     */
    excel: (formData: FormData) =>
      request<any>('/import/excel', { method: 'POST', body: formData }),
    importWithProgress: (formData: FormData, onProgress: (percent: number) => void) =>
      uploadWithProgress<any>('/import/excel', formData, { onProgress }),

    // ---- Import asynchrone avec reprise (P4.1) -------------------------
    /**
     * Crée un job d'import et retourne immédiatement (HTTP 202).
     * `onUploadProgress` ne suit QUE l'envoi du fichier ; la progression du
     * traitement se lit ensuite via `job(id)` (processedRows / totalRows).
     */
    createJob: (
      formData: FormData,
      onUploadProgress?: (percent: number) => void,
    ): Promise<ImportJobResponse> =>
      uploadWithProgress<ImportJobResponse>('/import/jobs', formData, {
        onProgress: onUploadProgress,
      }),

    jobs: (limit = 20) => request<ImportJobList>(`/import/jobs?limit=${Math.max(1, Math.min(100, limit))}`),

    job: (id: number) => request<ImportJobResponse>(`/import/jobs/${id}`),

    cancelJob: (id: number) =>
      request<ImportJobResponse>(`/import/jobs/${id}/cancel`, { method: 'POST' }),

    /**
     * Télécharge le rapport d'erreurs (CSV protégé par jeton) et retourne le
     * nom de fichier ainsi que l'indicateur de troncature du serveur.
     */
    jobErrorsCsv: async (id: number): Promise<ImportErrorsCsv> => {
      const limitedFor = rateLimitRemainingSeconds();
      if (limitedFor > 0) {
        throw localRateLimitApiError(limitedFor);
      }

      await refreshTokenIfNeeded();
      const token = getToken();
      let res: Response;
      try {
        res = await fetch(`${API_BASE}/import/jobs/${id}/errors.csv`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(REQUEST_TIMEOUT.ms),
        });
      } catch (error) {
        if (isAbortError(error)) throw new ApiTimeoutError(REQUEST_TIMEOUT.ms);
        throw new ApiNetworkError();
      }

      if (res.status === 429) {
        const body = await res.json().catch(() => null);
        throw rateLimitedApiError(res.headers.get('Retry-After'), asPayload(body));
      }

      if (res.status === 401) {
        const body = await res.json().catch(() => null);
        throw unauthorizedApiError(body);
      }
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw httpApiError(
          res.status,
          data,
          res.headers.get('Retry-After'),
          `Erreur serveur (${res.status}).`,
        );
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

  /**
   * RECRUTEMENT — parcours agent N1 → recrue → admin.
   *
   * Les routes publiques sont appelées hors session : `redirectOn401` est
   * désactivé pour qu'un lien expiré affiche son propre écran au lieu de
   * renvoyer vers /login. Les routes agent/admin restent protégées par le
   * jeton Bearer habituel.
   */
  recruitment: {
    requestAccess: (input: AccessRequestInput) =>
      request<{ ok: true }>('/public/recruitment/request-access', {
        method: 'POST',
        body: JSON.stringify(input),
      }, { redirectOn401: false }),

    invitation: (token: string) =>
      request<RecruitmentInvitationInfo>(
        `/public/recruitment/invitation/${encodeURIComponent(token)}`,
        undefined,
        { redirectOn401: false },
      ),

    confirmInvitation: (
      token: string,
      input: { name: string; phone: string; city: string; consent: boolean },
    ) =>
      request<{ ok: true; status: RecruitmentStatus }>(
        `/public/recruitment/invitation/${encodeURIComponent(token)}/confirm`,
        { method: 'POST', body: JSON.stringify(input) },
        { redirectOn401: false },
      ),

    setPasswordInfo: (token: string) =>
      request<RecruitmentSetPasswordInfo>(
        `/public/recruitment/set-password/${encodeURIComponent(token)}`,
        undefined,
        { redirectOn401: false },
      ),

    setPassword: (token: string, password: string) =>
      request<{ userId: number; email: string }>(
        `/public/recruitment/set-password/${encodeURIComponent(token)}`,
        { method: 'POST', body: JSON.stringify({ password }) },
        { redirectOn401: false },
      ),

    mine: () => request<RecruitmentAgentOverview>('/recruitment/mine'),

    invite: (email: string) =>
      request<{
        candidate: { id: number; email: string; status: RecruitmentStatus; createdAt: string };
        emailQueued: boolean;
        replayed: boolean;
      }>('/recruitment/invite', {
        method: 'POST',
        body: JSON.stringify({ email }),
      }),

    cancel: (id: number) =>
      request<{ ok: true }>(`/recruitment/${id}/cancel`, { method: 'POST' }),

    adminList: (status?: RecruitmentStatus | 'all') => {
      const q = status && status !== 'all' ? `?status=${encodeURIComponent(status)}` : '';
      return request<{ candidates: RecruitmentCandidateView[] }>(`/admin/recruitment${q}`);
    },

    approve: (id: number, note?: string | null) =>
      request<{
        candidate: {
          id: number;
          email: string;
          name: string | null;
          phone: string | null;
          city: string | null;
          status: RecruitmentStatus;
          adminNote: string | null;
          decidedAt: string | null;
        };
        setPasswordLink: string | null;
        emailQueued: boolean;
      }>(`/admin/recruitment/${id}/approve`, {
        method: 'POST',
        body: JSON.stringify({ note: note ?? null }),
      }),

    reject: (id: number, note?: string | null) =>
      request<{
        candidate: {
          id: number;
          email: string;
          name: string | null;
          phone: string | null;
          city: string | null;
          status: RecruitmentStatus;
          adminNote: string | null;
          decidedAt: string | null;
        };
        setPasswordLink: null;
        emailQueued: boolean;
      }>(`/admin/recruitment/${id}/reject`, {
        method: 'POST',
        body: JSON.stringify({ note: note ?? null }),
      }),

    link: (id: number) =>
      request<{ link: string; purpose: 'confirm_email' | 'set_password' }>(
        `/admin/recruitment/${id}/link`,
        { method: 'POST' },
      ),
  },

  /**
   * PORTEFEUILLES — lots à échéance, couverture, congés.
   *
   * Lecture seule côté agent (`me`), pilotage côté manager/admin (`overview`,
   * `createBatch`), décisions de congé côté encadrement.
   */
  portfolio: {
    me: () => request<PortfolioSummaryView & { rules: PortfolioRules }>('/portfolio/me'),

    overview: () =>
      request<{ agents: Array<PortfolioSummaryView & { name: string; email: string; role: string }>; rules: PortfolioRules }>(
        '/portfolio/overview',
      ),

    createBatch: (input: {
      targetUserId: number;
      contactIds?: number[];
      filters?: Record<string, unknown>;
      dueInDays?: number;
      note?: string;
      limit?: number;
    }) =>
      request<{ batchId: string; matched: number; changed: number; dueAt: string }>('/portfolio/batches', {
        method: 'POST',
        body: JSON.stringify(input),
      }),

    /** Historique des lots (admin) : attributions, retraits, retours de règle. */
    history: (limit = 50) =>
      request<{ batches: AssignmentBatchHistoryItem[] }>(`/portfolio/batches?limit=${limit}`),

    agents: () =>
      request<{ agents: Array<{ id: number; name: string; email: string; role: string }> }>(
        '/portfolio/agents',
      ),

    leaves: {
      list: () => request<{ leaves: LeaveRequestView[] }>('/portfolio/leaves'),
      create: (input: { startDate: string; endDate: string; reason?: string }) =>
        request<{ id: number }>('/portfolio/leaves', {
          method: 'POST',
          body: JSON.stringify(input),
        }),
      decide: (id: number, decision: 'approved' | 'refused', note?: string) =>
        request<{ extendedBatches: number }>(`/portfolio/leaves/${id}/decision`, {
          method: 'PATCH',
          body: JSON.stringify({ decision, note }),
        }),
      cancel: (id: number) =>
        request<{ ok: boolean }>(`/portfolio/leaves/${id}/cancel`, { method: 'POST' }),
    },

    stats: () =>
      request<{
        threshold: number | null;
        minCalls: number;
        median: number;
        quartile: number;
        agents: Array<{ userId: number; name: string; calls: number; answered: number; rdv: number; rate: number }>;
      }>('/portfolio/stats'),
  },
  onboarding: {
    me: () => request<OnboardingStateView>('/onboarding/me'),

    complete: (key: string, source: 'auto_client' | 'auto_server' = 'auto_client') =>
      request<OnboardingStateView>(`/onboarding/steps/${key}`, {
        method: 'POST',
        body: JSON.stringify({ source }),
      }),

    finish: () => request<OnboardingStateView>('/onboarding/finish', { method: 'POST' }),

    demoLeads: () => request<{ leads: OnboardingDemoLeadView[] }>('/onboarding/demo'),

    demoReport: (input: { leadId: string; disposition: string; note?: string; nextStepAt?: string }) =>
      request<OnboardingStateView>('/onboarding/demo/report', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    pause: () => request<OnboardingStateView>('/onboarding/pause', { method: 'POST' }),
    resume: () => request<OnboardingStateView>('/onboarding/resume', { method: 'POST' }),

    /** Rejouer SA prise en main depuis le début (Réglages). */
    restart: () => request<OnboardingStateView>('/onboarding/restart', { method: 'POST' }),

    quiz: (answers: number[]) =>
      request<{ score: number; total: number; passed: boolean; state: OnboardingStateView }>(
        '/onboarding/rules/quiz',
        { method: 'POST', body: JSON.stringify({ answers }) },
      ),

    overview: () => request<{ users: OnboardingOverviewRowView[] }>('/onboarding/overview'),

    reset: (userId: number) =>
      request<OnboardingStateView>('/onboarding/reset', {
        method: 'POST',
        body: JSON.stringify({ userId }),
      }),
  },
};

export interface PortfolioRules {
  activationDays: number;
  activationWindowDays: number;
  activationMinCalls: number;
  weeklyMinCalls: number;
  weeklyTargetCalls: number;
  batchDays: number;
  coverageTarget: number;
  silenceBusinessDays: number;
  absenceDays: number;
}

export interface PortfolioBatchView {
  id: string;
  dueAt: string | null;
  createdAt: string;
  closedAt: string | null;
  closedReason: string | null;
  total: number;
  worked: number;
  coverage: number;
}

export interface PortfolioSummaryView {
  userId: number;
  activeContacts: number;
  weeklyCalls: number;
  weeklyMinCalls: number;
  weeklyTargetCalls: number;
  onLeave: boolean;
  leave: { id: number; startDate: string; endDate: string } | null;
  lastActivityAt: string | null;
  batches: PortfolioBatchView[];
  risk: 'ok' | 'warning' | 'critical';
}

export interface LeaveRequestView {
  id: number;
  userId: number;
  userName?: string;
  startDate: string;
  endDate: string;
  reason: string | null;
  status: 'pending' | 'approved' | 'refused' | 'cancelled';
  createdAt: string;
  decidedAt: string | null;
}

export type OnboardingStepKey =
  | 'welcome'
  | 'workspace'
  | 'today'
  | 'phoning'
  | 'phoning-report'
  | 'contacts'
  | 'contacts-table'
  | 'prospect-drawer'
  | 'prospect-tabs'
  | 'portfolio-rules'
  | 'followups'
  | 'deals'
  | 'chat';

export interface OnboardingStateView {
  userId: number;
  status: 'active' | 'paused' | 'completed';
  currentStep: OnboardingStepKey;
  startedAt: string | null;
  completedAt: string | null;
  steps: Array<{
    key: OnboardingStepKey;
    blocking: boolean;
    status: 'pending' | 'active' | 'completed';
    completedAt: string | null;
    source: string | null;
  }>;
  progress: { completed: number; total: number; percent: number };
  coreComplete: boolean;
}

export interface OnboardingOverviewRowView {
  userId: number;
  name: string;
  email: string;
  role: string;
  status: 'not_started' | 'active' | 'paused' | 'completed';
  currentStep: string;
  completed: number;
  total: number;
  percent: number;
  coreComplete: boolean;
  lastActivityAt: string | null;
}

export interface OnboardingDemoLeadView {
  id: string;
  businessName: string;
  contactName: string;
  phone: string;
  city: string;
  stage: string;
  source: string;
}
