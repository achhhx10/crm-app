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
import {
  purgeOrphanChatAttachments,
  purgeStaleChatDrafts,
  purgeStaleChatReports,
  type PurgeOrphanChatAttachmentsResult,
  type PurgeStaleChatDraftsResult,
  type PurgeStaleChatReportsResult,
} from '../services/chatMaintenance.js';
import type { CadenceConfig } from '../services/calls.js';

/**
 * Point d'entrée des workers applicatifs.
 *
 * Les jobs historiques (outbox e-mail, rappels de rendez-vous, digest) restent
 * câblés dans `server/index.ts` pour ne pas changer leur cadence ni leur ordre
 * de démarrage. Les balayages applicatifs vivent ici :
 *   - expiration des claims de file (P1.1) ;
 *   - cadence des relances + SLA de rappel (P1.2) ;
 *   - import asynchrone par lots, avec reprise après redémarrage (P4.1) ;
 *   - purge des brouillons inactifs (30 j), des pièces jointes de chat
 *     orphelines (24 h, objet S3 inclus) et des signalements traités (365 j
 *     après décision), toutes les 6 h.
 *
 * `startQueueWorker`/`stopQueueWorker` démarrent et arrêtent TOUS les timers :
 * `server/index.ts` n'a qu'un seul import à gérer et l'arrêt reste symétrique.
 * Les fonctions spécifiques restent exportées pour les tests et la maintenance.
 *
 * La purge du chat reste volontairement HORS de `WorkerRegistryStatus` : elle
 * ne modifie ni `/api/health`, ni l'observabilité, ni la page Santé. Son état
 * est exposé séparément par `chatMaintenanceStatus()` pour les tests.
 */

/** Cadence de la purge : 6 h. */
export const CHAT_MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface ChatMaintenanceOptions {
  intervalMs?: number;
  logger?: (message: string, detail?: unknown) => void;
  /** Exécute un premier balayage dès le démarrage (défaut : true). */
  runImmediately?: boolean;
}

export interface ChatMaintenanceTickResult {
  attachments: PurgeOrphanChatAttachmentsResult;
  drafts: PurgeStaleChatDraftsResult;
  reports: PurgeStaleChatReportsResult;
}

export interface ChatMaintenanceStatus {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
  lastResult: ChatMaintenanceTickResult | null;
  lastError: string | null;
}

let chatTimer: NodeJS.Timeout | null = null;
let chatTicking = false;
let chatIntervalMs = CHAT_MAINTENANCE_INTERVAL_MS;
let chatLastRunAt: Date | null = null;
let chatLastResult: ChatMaintenanceTickResult | null = null;
let chatLastError: string | null = null;

const chatLogger = (message: string, detail?: unknown): void => {
  if (detail === undefined) console.log(message);
  else console.error(message, detail);
};

/**
 * Un tick de purge. Exporté pour les tests et un futur écran de maintenance ;
 * ne lève JAMAIS : les services retournent déjà un résultat vide en cas
 * d'échec. Les trois purges sont indépendantes et séquentielles : une erreur
 * imprévue de l'une ne doit pas empêcher les autres (filet try/catch global).
 */
export async function runChatMaintenance(
  logger: (message: string, detail?: unknown) => void = chatLogger,
): Promise<ChatMaintenanceTickResult | null> {
  if (chatTicking) return null;
  chatTicking = true;
  try {
    const attachments = await purgeOrphanChatAttachments({ logger });
    const drafts = await purgeStaleChatDrafts({ logger });
    const reports = await purgeStaleChatReports({ logger });
    const result: ChatMaintenanceTickResult = { attachments, drafts, reports };
    chatLastRunAt = new Date();
    chatLastResult = result;
    chatLastError = null;
    // Log concis : rien à dire quand aucune ligne n'a été purgée.
    if (attachments.deleted > 0) {
      logger(
        `[chat] purge orphelins : ${attachments.deleted} pièce(s) jointe(s), ${attachments.bytes} octet(s)`,
      );
    }
    // Les objets S3 sont supprimés APRÈS les lignes. Une panne de bucket ne
    // bloque pas la purge, mais doit rester visible pour la réconciliation.
    if (attachments.objectErrors > 0) {
      logger(
        `[chat] purge orphelins : ${attachments.objectErrors} objet(s) S3 non supprimé(s)`,
      );
    }
    if (drafts.deleted > 0) {
      logger(`[chat] purge brouillons : ${drafts.deleted} brouillon(s) inactif(s)`);
    }
    if (reports.deleted > 0) {
      logger(
        `[chat] purge signalements : ${reports.deleted} traité(s) (${reports.resolved} résolu(s), ${reports.dismissed} rejeté(s))`,
      );
    }
    return result;
  } catch (error) {
    // Filet de sécurité : les services ne lèvent pas, mais un tick ne doit
    // jamais tuer le timer ni remonter à l'utilisateur.
    chatLastError = error instanceof Error ? error.message : String(error);
    chatLastRunAt = new Date();
    logger('[chat] tick de maintenance impossible (non bloquant) :', error);
    return null;
  } finally {
    chatTicking = false;
  }
}

/** Démarre la purge périodique. Idempotent : un second appel ne crée rien. */
export function startChatMaintenance(options: ChatMaintenanceOptions = {}): void {
  if (chatTimer) return;
  chatIntervalMs = Math.max(
    60_000,
    Number(options.intervalMs ?? CHAT_MAINTENANCE_INTERVAL_MS),
  );
  const logger = options.logger ?? chatLogger;

  chatTimer = setInterval(() => {
    void runChatMaintenance(logger);
  }, chatIntervalMs);
  // `unref` : la purge ne retient jamais le process en vie à l'arrêt.
  chatTimer.unref?.();

  if (options.runImmediately !== false) {
    void runChatMaintenance(logger);
  }
}

/** Arrête le timer de purge. Sans effet si rien n'a démarré. */
export function stopChatMaintenance(): void {
  if (chatTimer) {
    clearInterval(chatTimer);
    chatTimer = null;
  }
}

export function chatMaintenanceStatus(): ChatMaintenanceStatus {
  return {
    running: chatTimer !== null,
    intervalMs: chatIntervalMs,
    lastRunAt: chatLastRunAt ? chatLastRunAt.toISOString() : null,
    lastResult: chatLastResult,
    lastError: chatLastError,
  };
}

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
  // Purge des brouillons inactifs, pièces jointes orphelines et signalements
  // traités (Lots 3-4c) : cadence propre de 6 h. `intervalMs` n'est PAS
  // réutilisé ici : les sweeps tournent à 60 s et purgeraient bien plus souvent
  // que nécessaire. Un orphelin n'est éligible qu'après 24 h, un brouillon
  // après 30 j et un signalement après 365 j, donc un premier tick au démarrage
  // est sans danger.
  startChatMaintenance({
    logger: options.logger,
    runImmediately: options.runImmediately,
  });
}

/** Arrête tous les timers. Sans effet si rien n'a démarré. */
export function stopQueueWorker(): void {
  stopExpiryWorker();
  stopCadenceWorker();
  stopImportWorker();
  stopChatMaintenance();
}

/** État des trois balayages, pour les logs de démarrage / la maintenance. */
export function queueWorkerStatus(): WorkerRegistryStatus {
  return {
    expiry: expiryWorkerStatus(),
    cadence: cadenceWorkerStatus(),
    import: importWorkerStatus(),
  };
}
