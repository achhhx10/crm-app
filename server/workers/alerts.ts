import { evaluateAlerts, type EvaluateResult } from '../utils/alerts.js';

/**
 * WORKER D'ALERTES (P0-2)
 *
 * L'évaluation des règles d'alertes n'était déclenchée QUE par
 * `POST /api/admin/alerts/evaluate` : sans clic administrateur, une alerte
 * « devis sans réponse » ou « RDV passé sans relance » ne partait jamais.
 *
 * Toutes les 5 minutes, un tick évalue les règles ACTIVÉES. `evaluateAlerts()`
 * est déjà idempotent (dedupe_key par objet/jour + ON CONFLICT), donc un tick
 * répété ne crée pas de doublon ; la protection `ticking` empêche seulement
 * deux évaluations lentes de s'empiler.
 *
 * Le tick ne lève JAMAIS : une erreur SQL est capturée et journalisée. Le
 * timer ne doit pas mourir à cause d'une règle cassée, et une panne d'alerte
 * ne doit jamais faire tomber l'API.
 *
 * Ce worker n'ajoute AUCUN champ à `WorkerRegistryStatus` : la forme de
 * `/api/health` reste stable. Son état est lisible via `alertWorkerStatus()`
 * (tests, diagnostic) et les logs d'exploitation.
 */

/** Cadence de l'évaluation automatique : 5 min. */
export const ALERT_WORKER_INTERVAL_MS = 5 * 60_000;

export interface AlertWorkerOptions {
  intervalMs?: number;
  logger?: (message: string, detail?: unknown) => void;
  /** Exécute une première évaluation dès le démarrage (défaut : true). */
  runImmediately?: boolean;
}

export interface AlertWorkerStatus {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
  lastResult: EvaluateResult | null;
  lastError: string | null;
}

let timer: NodeJS.Timeout | null = null;
let ticking = false;
let intervalMs = ALERT_WORKER_INTERVAL_MS;
let lastRunAt: Date | null = null;
let lastResult: EvaluateResult | null = null;
let lastError: string | null = null;

const defaultLogger = (message: string, detail?: unknown): void => {
  if (detail === undefined) console.log(message);
  else console.error(message, detail);
};

/**
 * Un tick d'évaluation. Exporté pour les tests et un éventuel bouton admin.
 * Ne lève jamais et ignore un second appel concurrent.
 */
export async function runAlertMaintenance(
  logger: (message: string, detail?: unknown) => void = defaultLogger,
): Promise<EvaluateResult | null> {
  if (ticking) return null;
  ticking = true;
  try {
    const result = await evaluateAlerts();
    lastRunAt = new Date();
    lastResult = result;
    lastError = null;
    if (result.created > 0) {
      const rules = Object.entries(result.byRule)
        .filter(([, count]) => count > 0)
        .map(([code, count]) => `${code}:${count}`)
        .join(', ');
      logger(`[alerts] ${result.created} alerte(s) créée(s)${rules ? ` (${rules})` : ''}`);
    }
    return result;
  } catch (error) {
    lastRunAt = new Date();
    lastError = error instanceof Error ? error.message : String(error);
    logger('[alerts] évaluation impossible (non bloquant) :', error);
    return null;
  } finally {
    ticking = false;
  }
}

/** Démarre l'évaluation périodique. Idempotent : un second appel ne crée rien. */
export function startAlertWorker(options: AlertWorkerOptions = {}): void {
  if (timer) return;
  intervalMs = Math.max(60_000, Number(options.intervalMs ?? ALERT_WORKER_INTERVAL_MS));
  const logger = options.logger ?? defaultLogger;

  timer = setInterval(() => {
    void runAlertMaintenance(logger);
  }, intervalMs);
  // `unref` : le worker ne retient jamais le process en vie à l'arrêt.
  timer.unref?.();

  if (options.runImmediately !== false) {
    void runAlertMaintenance(logger);
  }
}

/** Arrête le timer. Sans effet si rien n'a démarré. */
export function stopAlertWorker(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

export function alertWorkerStatus(): AlertWorkerStatus {
  return {
    running: timer !== null,
    intervalMs,
    lastRunAt: lastRunAt ? lastRunAt.toISOString() : null,
    lastResult,
    lastError,
  };
}
