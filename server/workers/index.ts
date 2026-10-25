import {
  QUEUE_WORKER_INTERVAL_MS,
  queueWorkerStatus as expiryWorkerStatus,
  runQueueMaintenance,
  startQueueWorker as startExpiryWorker,
  stopQueueWorker as stopExpiryWorker,
  type QueueWorkerStatus,
} from './queue.js';
import {
  CADENCE_WORKER_INTERVAL_MS,
  cadenceWorkerStatus,
  runCadenceMaintenance,
  startCadenceWorker,
  stopCadenceWorker,
  type CadenceWorkerStatus,
} from './cadence.js';
import {
  IMPORT_WORKER_INTERVAL_MS,
  importWorkerStatus,
  runImportMaintenance,
  startImportWorker,
  stopImportWorker,
  type ImportWorkerStatus,
} from './import.js';
import type { CadenceConfig } from '../services/calls.js';

/**
 * Point d'entrée des workers applicatifs.
 *
 * Les jobs historiques (outbox e-mail, rappels de rendez-vous, digest) restent
 * câblés dans `server/index.ts` pour ne pas changer leur cadence ni leur ordre
 * de démarrage. Les trois balayages de la prospection vivent ici :
 *   - expiration des claims de file (P1.1) ;
 *   - cadence des relances + SLA de rappel (P1.2) ;
 *   - import asynchrone par lots, avec reprise après redémarrage (P4.1).
 *
 * `startQueueWorker`/`stopQueueWorker` démarrent et arrêtent LES TROIS timers :
 * `server/index.ts` n'a qu'un seul import à gérer et l'arrêt reste symétrique.
 * Les fonctions spécifiques restent exportées pour les tests et la maintenance.
 */

export { QUEUE_WORKER_INTERVAL_MS, runQueueMaintenance } from './queue.js';
export {
  CADENCE_WORKER_INTERVAL_MS,
  cadenceWorkerStatus,
  runCadenceMaintenance,
  startCadenceWorker,
  stopCadenceWorker,
} from './cadence.js';
export {
  IMPORT_WORKER_INTERVAL_MS,
  importWorkerStatus,
  runImportMaintenance,
  startImportWorker,
  stopImportWorker,
} from './import.js';
export type { QueueWorkerOptions, QueueWorkerStatus } from './queue.js';
export type { CadenceWorkerOptions, CadenceWorkerStatus } from './cadence.js';
export type {
  ImportWorkerOptions,
  ImportWorkerStatus,
  ImportWorkerTickResult,
} from './import.js';

export interface WorkerRegistryOptions {
  intervalMs?: number;
  logger?: (message: string, detail?: unknown) => void;
  /** Exécute un premier balayage dès le démarrage (défaut : true). */
  runImmediately?: boolean;
  /** Surcharge de la cadence (tests, futur écran admin). */
  cadenceConfig?: Partial<CadenceConfig>;
}

export interface WorkerRegistryStatus {
  expiry: QueueWorkerStatus;
  cadence: CadenceWorkerStatus;
  import: ImportWorkerStatus;
}

/** Démarre l'expiration des claims (P1.1), la cadence (P1.2) et l'import (P4.1). Idempotent. */
export function startQueueWorker(options: WorkerRegistryOptions = {}): void {
  startExpiryWorker({
    intervalMs: options.intervalMs,
    logger: options.logger,
    runImmediately: options.runImmediately,
  });
  startCadenceWorker({
    intervalMs: options.intervalMs,
    logger: options.logger,
    runImmediately: options.runImmediately,
    config: options.cadenceConfig,
  });
  // Cadence propre (2 s par défaut) : un import doit progresser plus vite que
  // les balayages de file. `intervalMs` n'est PAS réutilisé ici : il est
  // calibré pour les sweeps (60 s) et figerait la file d'imports.
  startImportWorker({
    logger: options.logger,
    runImmediately: options.runImmediately,
  });
}

/** Arrête les trois timers. Sans effet si rien n'a démarré. */
export function stopQueueWorker(): void {
  stopExpiryWorker();
  stopCadenceWorker();
  stopImportWorker();
}

/** État des trois balayages, pour les logs de démarrage / la maintenance. */
export function queueWorkerStatus(): WorkerRegistryStatus {
  return {
    expiry: expiryWorkerStatus(),
    cadence: cadenceWorkerStatus(),
    import: importWorkerStatus(),
  };
}
