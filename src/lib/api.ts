// In production (split hosting) set VITE_API_URL to the Railway API URL,
// e.g. https://crm-api.up.railway.app/api. Defaults to same-origin /api.
export const API_BASE = (import.meta.env.VITE_API_URL as string | undefined) || '/api';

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

function getToken(): string | null {
  return localStorage.getItem('crm_token');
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
  role: string;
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
  role?: string;
}

/**
 * Session courante.
 *
 * Un seul point de lecture pour le rôle : chaque écran tranchait le même
 * `JSON.parse(localStorage.getItem('crm_user') || '{}').role === 'admin'` à sa
 * façon, et deux écrans ne pouvaient pas garantir la même décision. Une
 * entrée corrompue ne doit pas non plus faire tomber l'écran entier en plein
 * rendu — ici, elle se lit comme « pas d'admin ».
 */
export function currentUser(): SessionUser | null {
  try {
    const raw = localStorage.getItem('crm_user');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed as SessionUser : null;
  } catch {
    return null;
  }
}

/** true = administrateur : seul rôle qui voit la file partagée et les filtres de portefeuille. */
export function isAdminUser(): boolean {
  return currentUser()?.role === 'admin';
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

function parseJwt(token: string): any {
  try {
    return JSON.parse(atob(token.split('.')[1]));
  } catch {
    return null;
  }
}

function isTokenExpiringSoon(): boolean {
  const token = getToken();
  if (!token) return true;
  const payload = parseJwt(token);
  if (!payload || !payload.exp) return true;
  const now = Math.floor(Date.now() / 1000);
  return payload.exp - now < 600;
}

let refreshPromise: Promise<void> | null = null;

async function refreshTokenIfNeeded(): Promise<void> {
  if (!isTokenExpiringSoon()) return;
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    try {
      const token = getToken();
      if (!token) return;
      const res = await fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      });
      if (res.ok) {
        const data = await res.json();
        localStorage.setItem('crm_token', data.token);
      }
    } catch {
      // Ignore refresh errors - will be caught by 401 handler
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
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

  if (res.status === 401) {
    localStorage.removeItem('crm_token');
    localStorage.removeItem('crm_user');
    window.location.href = '/login';
    throw new Error('Non autorisé');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(
      res.status,
      (data as any).error || 'Erreur serveur',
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
    localStorage.removeItem('crm_token');
    localStorage.removeItem('crm_user');
    window.location.href = '/login';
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

export const api = {
  // ---- Terrain (P5) ----
  /** Charge utile compacte pour l'usage hors-ligne (1 requête groupée). */
  fieldBootstrap: () =>
    request<{
      generatedAt: string;
      items: Array<{ kind: string; contactId: number; businessName: string | null; city: string | null; phone: string | null; priority: number; label: string; ageDays: number | null; link: string }>;
      done: { calls: number; rdv: number };
      scripts: Array<{ id: number; language: string; kind: string; title: string; body: string; position: number }>;
      meetings: Array<{ id: number; at: string; mode: string; address: string | null; status: string; contactId: number | null; businessName: string | null; city: string | null }>;
    }>('/field/bootstrap'),
  scripts: (params: { language?: string; kind?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.language) q.set('language', params.language);
    if (params.kind) q.set('kind', params.kind);
    const s = q.toString();
    return request<{ scripts: Array<{ id: number; language: string; kind: string; title: string; body: string; position: number }> }>(
      `/scripts${s ? '?' + s : ''}`);
  },
  createScript: (data: { language: string; kind: string; title: string; body: string; position?: number }) =>
    request<any>('/scripts', { method: 'POST', body: JSON.stringify(data) }),
  updateScript: (id: number, data: Partial<{ language: string; kind: string; title: string; body: string; position: number; active: boolean }>) =>
    request<any>(`/scripts/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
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
  briefs: () =>
    request<{ briefs: Array<{ id: number; title: string; body: string | null; createdAt: string; createdByName: string | null; acked: boolean; ackedBy: number }> }>(
      '/briefs'),
  publishBrief: (data: { title: string; body?: string | null; userIds?: number[] | null }) =>
    request<any>('/briefs', { method: 'POST', body: JSON.stringify(data) }),
  ackBrief: (id: number) => request<any>(`/briefs/${id}/ack`, { method: 'POST' }),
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
    request<{
      members: Array<{
        userId: number; name: string; email: string; status: 'actif' | 'inactif' | 'hors ligne';
        lastActivityAt: string | null; callsToday: number; rdvToday: number; dealsOpen: number;
        openAmount: number; dealsSigned: number; revenue: number; overdue: number;
      }>;
      generatedAt: string;
    }>('/teams/live'),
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
    login: (email: string, password: string) =>
      request<{ token: string; user: any }>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      }),
    register: (name: string, email: string, password: string, role?: string) =>
      request<{ token: string; user: any }>('/auth/register', {
        method: 'POST',
        body: JSON.stringify({ name, email, password, role }),
      }),
    me: () => request<any>('/auth/me'),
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
    createUser: (data: { name: string; email: string; password: string; role: string }) =>
      request<any>('/auth/register', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    updateUser: (id: number, data: { name?: string; email?: string; role?: string; password?: string }) =>
      request<any>(`/auth/users/${id}`, {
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
    updateMe: (data: { name?: string; currentPassword?: string; newPassword?: string }) =>
      request<any>('/auth/me', { method: 'PUT', body: JSON.stringify(data) }),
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
          localStorage.removeItem('crm_token');
          localStorage.removeItem('crm_user');
          window.location.href = '/login';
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
            localStorage.removeItem('crm_token');
            localStorage.removeItem('crm_user');
            window.location.href = '/login';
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
  },
};
