import { runPortfolioRules, type RuleRunResult } from '../services/portfolio.js';

/**
 * WORKER DE PORTEFEUILLE — applique les règles de rétention des lots.
 *
 * Toutes les 60 minutes : R1 (activation), R2 (rythme), R3 (échéance),
 * R4 (absence) et R5 (compte désactivé). Les règles sont idempotentes : une
 * fiche déjà libérée ne l'est pas deux fois, et les notifications portent une
 * clé de déduplication par utilisateur / règle / jour.
 *
 * Aucun envoi d'e-mail ici : le worker écrit dans la boîte de notifications ;
 * le drain de l'outbox et le digest restent aux jobs historiques.
 */

export const PORTFOLIO_WORKER_INTERVAL_MS = 60 * 60_000;

export interface PortfolioWorkerOptions {
  intervalMs?: number;
  logger?: (message: string, detail?: unknown) => void;
  /** Exécute un premier passage dès le démarrage (défaut : false). */
  runImmediately?: boolean;
}

export interface PortfolioWorkerStatus {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
  lastResult: RuleRunResult[] | null;
  lastError: string | null;
}

let timer: NodeJS.Timeout | null = null;
let ticking = false;
let intervalMs = PORTFOLIO_WORKER_INTERVAL_MS;
let lastRunAt: Date | null = null;
let lastResult: RuleRunResult[] | null = null;
let lastError: string | null = null;

const defaultLogger = (message: string, detail?: unknown): void => {
  if (detail === undefined) console.log(message);
  else console.error(message, detail);
};

/** Un tick. Exporté pour les tests et pour un éventuel bouton admin. */
export async function runPortfolioMaintenance(
  logger: (message: string, detail?: unknown) => void = defaultLogger,
): Promise<RuleRunResult[] | null> {
  if (ticking) return null;
  ticking = true;
  try {
    const result = await runPortfolioRules();
    lastRunAt = new Date();
    lastResult = result;
    lastError = null;
    if (result.length > 0) {
      const summary = result
        .map((row) => `${row.rule}:${row.contacts}`)
        .join(', ');
      logger(`[portfolio] règles appliquées (${summary})`);
    }
    return result;
  } catch (error) {
    lastRunAt = new Date();
    lastError = error instanceof Error ? error.message : String(error);
    logger('[portfolio] tick impossible (non bloquant) :', error);
    return null;
  } finally {
    ticking = false;
  }
}

/** Démarre le tick périodique. Idempotent. */
export function startPortfolioWorker(options: PortfolioWorkerOptions = {}): void {
  if (timer) return;
  intervalMs = Math.max(60_000, Number(options.intervalMs ?? PORTFOLIO_WORKER_INTERVAL_MS));
  const logger = options.logger ?? defaultLogger;

  if (options.runImmediately) {
    void runPortfolioMaintenance(logger);
  }

  timer = setInterval(() => {
    void runPortfolioMaintenance(logger);
  }, intervalMs);
  timer.unref?.();
}

export function stopPortfolioWorker(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

export function portfolioWorkerStatus(): PortfolioWorkerStatus {
  return {
    running: timer !== null,
    intervalMs,
    lastRunAt: lastRunAt ? lastRunAt.toISOString() : null,
    lastResult,
    lastError,
  };
}

/** Réinitialise l'état interne (tests uniquement). */
export function resetPortfolioWorkerForTests(): void {
  timer = null;
  ticking = false;
  lastRunAt = null;
  lastResult = null;
  lastError = null;
}
