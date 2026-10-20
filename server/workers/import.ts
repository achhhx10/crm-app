import {
  claimNextImportJob,
  processImportJob,
  recoverStaleImportJobs,
  type RecoveredImportJobs,
} from '../services/importJobs.js';
import type { ImportJobStatus } from '../db/schema.js';

/**
 * WORKER D'IMPORT (P4.1)
 *
 * Toutes les 2 s : reprend les jobs interrompus au démarrage, puis réclame AU
 * PLUS UN job en attente et le traite jusqu'au bout (lots de 250 lignes).
 *
 * MONO-INSTANCE ASSUMÉE comme les autres workers du projet, mais le claim
 * utilise `FOR UPDATE SKIP LOCKED` : si une seconde instance tournait, elle ne
 * prendrait jamais le même job. Le pire cas d'un double tick est donc un tick
 * vide, pas un double import (les insertions sont de toute façon idempotentes
 * par les index d'unicité).
 *
 * Le tick ne lève JAMAIS : une erreur de base ou de fichier est enregistrée
 * dans `lastError` et loggée ; elle ne doit pas tuer le process ni arrêter le
 * timer. `unref()` permet au process de sortir sans arrêter le worker à la main.
 */

export const IMPORT_WORKER_INTERVAL_MS = 2_000;

export interface ImportWorkerOptions {
  intervalMs?: number;
  logger?: (message: string, detail?: unknown) => void;
  /** Exécute un premier tick dès le démarrage (défaut : true). */
  runImmediately?: boolean;
}

export interface ImportWorkerTickResult {
  recovered: RecoveredImportJobs;
  jobId: number | null;
  status: ImportJobStatus | null;
}

export interface ImportWorkerStatus {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
  lastResult: ImportWorkerTickResult | null;
  lastError: string | null;
}

let timer: NodeJS.Timeout | null = null;
let ticking = false;
let intervalMs = IMPORT_WORKER_INTERVAL_MS;
let lastRunAt: Date | null = null;
let lastResult: ImportWorkerTickResult | null = null;
let lastError: string | null = null;
/** La reprise ne s'exécute qu'une fois par démarrage de worker. */
let recoveryDone = false;

const defaultLogger = (message: string, detail?: unknown): void => {
  if (detail === undefined) console.log(message);
  else console.log(message, detail);
};

/**
 * Un tick : reprise (une seule fois) + traitement d'AU PLUS un job.
 *
 * Exporté pour les tests et un futur écran de maintenance ; ne lève jamais.
 */
export async function runImportMaintenance(
  logger: (message: string, detail?: unknown) => void = defaultLogger,
): Promise<ImportWorkerTickResult | null> {
  if (ticking) return null; // un tick lent ne s'empile pas
  ticking = true;
  try {
    let recovered: RecoveredImportJobs = { requeued: 0, failed: 0 };
    if (!recoveryDone) {
      recovered = await recoverStaleImportJobs();
      recoveryDone = true;
      if (recovered.requeued > 0 || recovered.failed > 0) {
        logger(
          `[import] reprise : ${recovered.requeued} job(s) remis en file, ${recovered.failed} en échec`,
        );
      }
    }

    const job = await claimNextImportJob();
    let status: ImportJobStatus | null = null;
    let jobId: number | null = null;

    if (job) {
      jobId = job.id;
      const finished = await processImportJob(job);
      status = finished.status as ImportJobStatus;
      if (status === 'failed') {
        logger(`[import] job ${job.id} en échec : ${finished.error ?? 'raison inconnue'}`);
      } else if (status === 'completed') {
        logger(
          `[import] job ${job.id} terminé : ${finished.imported} importés, ${finished.skipped} ignorés`,
        );
      } else if (status === 'cancelled') {
        logger(`[import] job ${job.id} annulé`);
      }
    }

    lastRunAt = new Date();
    lastResult = { recovered, jobId, status };
    lastError = null;
    return lastResult;
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    lastRunAt = new Date();
    logger("[import] tick impossible (non bloquant) :", error);
    return null;
  } finally {
    ticking = false;
  }
}

/** Démarre le polling. Idempotent : un second appel ne crée aucun timer. */
export function startImportWorker(options: ImportWorkerOptions = {}): void {
  if (timer) return;
  intervalMs = Math.max(100, Number(options.intervalMs ?? IMPORT_WORKER_INTERVAL_MS));
  const logger = options.logger ?? defaultLogger;

  timer = setInterval(() => {
    void runImportMaintenance(logger);
  }, intervalMs);
  timer.unref?.();

  if (options.runImmediately !== false) {
    void runImportMaintenance(logger);
  }
}

/**
 * Arrête le polling. Le prochain `startImportWorker` refera une reprise :
 * après un arrêt volontaire, l'état des jobs doit être réévalué.
 */
export function stopImportWorker(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  recoveryDone = false;
}

export function importWorkerStatus(): ImportWorkerStatus {
  return {
    running: timer !== null,
    intervalMs,
    lastRunAt: lastRunAt ? lastRunAt.toISOString() : null,
    lastResult,
    lastError,
  };
}
