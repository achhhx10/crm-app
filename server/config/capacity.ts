/**
 * Dimensionnement de capacité — pool PostgreSQL et bus d'événements SSE.
 *
 * Ces constantes sont pures (aucun import, aucun effet de bord) pour rester
 * testables sans DATABASE_URL : la suite Vitest ne doit jamais ouvrir de
 * connexion PostgreSQL (voir tests/setup/env.ts).
 *
 * CIBLE. Pilote 1–3 agents, puis 10 agents sur UNE instance Railway (pas de
 * sticky sessions : le temps réel est volontairement mono-réplique).
 *
 * POOL. 10 agents × 2 onglets × quelques requêtes concurrentes (liste, polling
 * de repli, workers) restent largement sous 20 connexions. Les flux SSE ne
 * consomment PAS de connexion durable : le rejeu initial est une requête
 * bornée qui rend sa connexion immédiatement. Les 20 slots laissent en plus de
 * la marge aux workers et aux rafales de polling. On reste sous la limite
 * PostgreSQL par défaut (100) sans PgBouncer, inutile à cette échelle.
 *
 * SSE. Chaque connexion ouverte abonne TROIS listeners au même EventEmitter
 * (`activity`, `notification`, `ephemeral`). Sans mutualisation cliente :
 * 10 agents × 2 onglets × 2 EventSource × 3 = 120 listeners. Après
 * mutualisation (un seul EventSource par onglet) : 60. La limite de 256 est
 * volontairement ~2× le pire cas historique pour absorber les reconnexions
 * qui se chevauchent (ancienne et nouvelle connexion encore abonnées), le
 * cockpit admin et les tests. `setMaxListeners` n'est qu'un garde-fou de
 * diagnostic Node : il ne doit jamais être atteint en exploitation normale.
 */

/** Taille du pool applicatif (hors pool de migration, qui reste à 1). */
export const PG_POOL_MAX = 20;

/**
 * Attente maximale d'une connexion libre dans le pool. Sans ce délai, une
 * saturation laisse les requêtes HTTP pendues indéfiniment au lieu de rendre
 * un 503 rapide.
 */
export const PG_CONNECTION_TIMEOUT_MS = 5_000;

/** Une connexion inactive est rendue au serveur après 30 s. */
export const PG_IDLE_TIMEOUT_MS = 30_000;

/**
 * Plafond d'exécution d'une requête applicative (GUC PostgreSQL
 * `statement_timeout`, transmis à l'ouverture de chaque connexion par `pg`).
 * 15 s couvre les agrégats de tableau de bord sous charge tout en empêchant
 * une requête folle de monopoliser un slot du pool.
 */
export const PG_STATEMENT_TIMEOUT_MS = 15_000;

/** Taille de la cible de capacité (agents simultanés). */
export const SSE_AGENTS_TARGET = 10;

/** Onglets ouverts en parallèle par agent (cloche + fil + chat). */
export const SSE_TABS_PER_AGENT = 2;

/**
 * Listeners attachés au bus pour UNE connexion SSE :
 * `onActivityEvent`, `onNotification`, `onEphemeral`.
 */
export const SSE_LISTENERS_PER_CONNECTION = 3;

/**
 * Plafond du bus d'événements. Couvre 120 listeners (ancien modèle à deux
 * EventSource par onglet) avec une marge de sécurité ×2, et n'émet donc aucun
 * MaxListenersExceededWarning à 10 agents.
 */
export const SSE_BUS_MAX_LISTENERS = 256;

/**
 * Options effectivement passées à `new Pool()` par server/db/index.ts.
 * Exportées telles quelles pour qu'un test unitaire vérifie le dimensionnement
 * réel sans ouvrir de connexion PostgreSQL.
 */
export interface PgPoolOptions {
  connectionString: string;
  max: number;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
  statement_timeout: number;
  application_name: string;
}

export function pgPoolOptions(connectionString: string): PgPoolOptions {
  return {
    connectionString,
    max: PG_POOL_MAX,
    connectionTimeoutMillis: PG_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: PG_IDLE_TIMEOUT_MS,
    statement_timeout: PG_STATEMENT_TIMEOUT_MS,
    application_name: 'crm-app',
  };
}
