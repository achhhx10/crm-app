import { runCadenceScan, type CadenceConfig, type CadenceScanResult } from '../services/calls.js';

/**
 * WORKER DE CADENCE (P1.2)
 *
 * Toutes les 60 s :
 *   - remet en file les relances dont la suite est due (dans la fenêtre
 *     d'appel, sous le plafond de tentatives et après l'espacement minimal) ;
 *   - signale UNE fois les promesses de rappel dont l'échéance est dépassée.
 *
 * Le balayage SLA tourne même hors fenêtre : une alerte n'a pas d'heure.
 * Le tick est idempotent (`retry_scheduled_at`, `sla_breached_at`), donc deux
 * instances peuvent le jouer sans produire de double relance ni de double
 * notification. Aucune erreur ne tue le timer : le tick suivant reprend.
 */

export const CADENCE_WORKER_INTERVAL_MS = 60_000;

export interface CadenceWorkerOptions {
  intervalMs?: number;
  logger?: (message: string, detail?: unknown) => void;
  /** Exécute un premier balayage dès le démarrage (défaut : true). */
  runImmediately?: boolean;
  /** Surcharge de configuration (tests, futur écran admin). */
  config?: Partial<CadenceConfig>;
}

export interface CadenceWorkerStatus {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
  lastResult: CadenceScanResult | null;
  lastError: string | null;
}

let timer: NodeJS.Timeout | null = null;
let ticking = false;
let intervalMs = CADENCE_WORKER_INTERVAL_MS;
let lastRunAt: Date | null = null;
let lastResult: CadenceScanResult | null = null;
let lastError: string | null = null;
let config: Partial<CadenceConfig> = {};

const defaultLogger = (message: string, detail?: unknown): void => {
  if (detail === undefined) console.log(message);
  else console.log(message, detail);
};

/**
 * Un tick. Exporté pour les tests et pour un éventuel endpoint de maintenance.
 * Ne lève jamais.
 */
export async function runCadenceMaintenance(
  logger: (message: string, detail?: unknown) => void = defaultLogger,
  overrides: { now?: Date; config?: Partial<CadenceConfig> } = {},
): Promise<CadenceScanResult | null> {
  if (ticking) return null; // un balayage lent ne s'empile pas
  ticking = true;
  try {
    const result = await runCadenceScan({ now: overrides.now, config: overrides.config ?? config });
    lastRunAt = new Date();
    lastResult = result;
    lastError = null;
    if (result.requeued > 0) {
      logger(`[cadence] ${result.requeued} relance(s) remise(s) en file`);
    }
    if (result.slaBreaches > 0) {
      logger(`[cadence] ${result.slaBreaches} promesse(s) de rappel en retard signalée(s)`);
    }
    return result;
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    logger('[cadence] balayage impossible (non bloquant):', error);
    return null;
  } finally {
    ticking = false;
  }
}

/** Démarre le balayage périodique. Idempotent. */
export function startCadenceWorker(options: CadenceWorkerOptions = {}): void {
  if (timer) return;
  intervalMs = Math.max(1_000, Number(options.intervalMs ?? CADENCE_WORKER_INTERVAL_MS));
  config = options.config ?? {};
  const logger = options.logger ?? defaultLogger;

  timer = setInterval(() => {
    void runCadenceMaintenance(logger);
  }, intervalMs);
  // `unref` : le worker ne retient jamais le process en vie à l'arrêt.
  timer.unref?.();

  if (options.runImmediately !== false) {
    void runCadenceMaintenance(logger);
  }
}

/** Arrête le timer. À appeler avant `pool.end()` au shutdown. */
export function stopCadenceWorker(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

export function cadenceWorkerStatus(): CadenceWorkerStatus {
  return {
    running: timer !== null,
    intervalMs,
    lastRunAt: lastRunAt ? lastRunAt.toISOString() : null,
    lastResult,
    lastError,
  };
}
