import { expireStaleClaims, type ExpiryResult } from '../services/queue.js';
import { releaseExpiredCooldowns } from '../services/candidateTests.js';
import { expireStaleCertifications } from '../services/training.js';

/**
 * WORKER DE LA FILE (P1.1)
 *
 * Toutes les 60 s : libère les claims expirés et remet les fiches en `pending`.
 * Sans ce balayage, un agent qui ferme son téléphone en pleine prise en charge
 * bloquerait définitivement la fiche : personne ne pourrait la reprendre, et le
 * contact resterait attribué à quelqu'un qui ne travaille plus.
 *
 * Le même tick matérialise les certifications de formation échues
 * (`training_certifications.status = 'expired'`). Le gate refusait déjà une
 * ligne active dont `expires_at` est passé, mais le statut restait `active` :
 * la console mentait et l'index unique partiel bloquait un renouvellement. Le
 * balayage est idempotent et audité.
 *
 * MONO-INSTANCE ASSUMÉE (comme les workers P3 de server/index.ts). Le traitement
 * est idempotent (`released_at IS NULL AND expires_at <= NOW()`), donc deux
 * instances ne produiraient pas de double libération : la seconde ne verrait
 * plus aucune ligne à expirer. On n'ajoute pas de verrou distribué pour un job
 * dont le pire cas est une transaction vide.
 */

export const QUEUE_WORKER_INTERVAL_MS = 60_000;

export interface QueueWorkerOptions {
  intervalMs?: number;
  logger?: (message: string, detail?: unknown) => void;
  /** Exécute un premier balayage dès le démarrage (défaut : true). */
  runImmediately?: boolean;
}

export interface QueueWorkerStatus {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
  lastResult: ExpiryResult | null;
  lastError: string | null;
}

let timer: NodeJS.Timeout | null = null;
let ticking = false;
let intervalMs = QUEUE_WORKER_INTERVAL_MS;
let lastRunAt: Date | null = null;
let lastResult: ExpiryResult | null = null;
let lastError: string | null = null;

const defaultLogger = (message: string, detail?: unknown): void => {
  if (detail === undefined) console.log(message);
  else console.log(message, detail);
};

/**
 * Un tick. Exporté pour que les tests (et un futur endpoint admin de
 * maintenance) puissent l'appeler sans attendre 60 s. Ne lève jamais : un
 * balayage en échec ne doit pas tuer le process ni arrêter le timer.
 */
export async function runQueueMaintenance(
  logger: (message: string, detail?: unknown) => void = defaultLogger,
): Promise<ExpiryResult | null> {
  if (ticking) return null; // un tick lent ne doit pas s'empiler
  ticking = true;
  try {
    const result = await expireStaleClaims();
    // P12 — les cooldowns candidats échus (30 jours) retournent au pool. Le
    // compteur est loggé mais n'élargit pas le contrat `ExpiryResult`.
    const releasedCooldowns = await releaseExpiredCooldowns();
    // Cycle de vie formation : les certifications actives échues passent à
    // `expired` (idempotent, audité). Hors `ExpiryResult` pour ne pas changer
    // la forme du statut worker exposé à l'observabilité.
    const expiredCertifications = await expireStaleCertifications();
    lastRunAt = new Date();
    lastResult = result;
    lastError = null;
    if (result.expiredClaims > 0) {
      logger(
        `[queue] ${result.expiredClaims} claim(s) expiré(s), ${result.releasedItems} fiche(s) remise(s) en file`,
      );
    }
    if (result.expiredSessions > 0) {
      logger(`[queue] ${result.expiredSessions} session(s) d’appel expirée(s), fiche(s) rendue(s)`);
    }
    if (releasedCooldowns > 0) {
      logger(`[queue] ${releasedCooldowns} cooldown(s) candidat expiré(s), prospect(s) rendu(s) au pool`);
    }
    if (expiredCertifications.expired > 0) {
      logger(
        `[queue] ${expiredCertifications.expired} certification(s) de formation expirée(s)`,
      );
    }
    return result;
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    logger('[queue] balayage des claims expirés impossible (non bloquant):', error);
    return null;
  } finally {
    ticking = false;
  }
}

/** Démarre le balayage périodique. Idempotent : un second appel ne crée rien. */
export function startQueueWorker(options: QueueWorkerOptions = {}): void {
  if (timer) return;
  intervalMs = Math.max(1_000, Number(options.intervalMs ?? QUEUE_WORKER_INTERVAL_MS));
  const logger = options.logger ?? defaultLogger;

  timer = setInterval(() => {
    void runQueueMaintenance(logger);
  }, intervalMs);
  // `unref` : le worker ne retient jamais le process en vie à l'arrêt.
  timer.unref?.();

  if (options.runImmediately !== false) {
    void runQueueMaintenance(logger);
  }
}

/** Arrête le timer. À appeler avant `pool.end()` au shutdown. */
export function stopQueueWorker(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

export function queueWorkerStatus(): QueueWorkerStatus {
  return {
    running: timer !== null,
    intervalMs,
    lastRunAt: lastRunAt ? lastRunAt.toISOString() : null,
    lastResult,
    lastError,
  };
}
