import { spawn, type ChildProcess } from 'node:child_process';
import { sql } from 'drizzle-orm';

/**
 * PLANIFICATEUR DE SAUVEGARDE HORS SITE
 *
 * Les sauvegardes étaient jusqu'ici déclenchées à la main. Ce worker installe
 * un tick horaire dans l'API et lance `scripts/backup-offsite.mjs` quand la
 * dernière sauvegarde `database` réussie de `ops_backup_runs` a plus de 24 h
 * (ou n'existe pas).
 *
 * Trois garde-fous empêchent les doubles exécutions :
 *   - `ticking` : un tick lent ne s'empile pas dans le même process ;
 *   - `activeChild` : un enfant encore en cours n'est jamais relancé ;
 *   - la table `ops_backup_runs` : une ligne `running` démarrée il y a moins de
 *     2 h bloque le déclenchement, y compris depuis une autre instance.
 *
 * Le worker est inactif si la configuration hors site est incomplète
 * (`BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_ENCRYPTION_KEY`), si
 * `NODE_ENV=test` ou si `BACKUP_SCHEDULE_ENABLED=false`. Il ne modifie ni
 * `WorkerRegistryStatus` ni les réponses `/api/health`.
 *
 * Le script enfant hérite de `process.env` et du répertoire courant. Ses
 * sorties ne sont PAS recopiées : seuls le code de sortie et la dernière ligne
 * de `stderr` (expurgée) sont journalisés. Aucun secret ne doit atterrir dans
 * les logs de l'API.
 */

/** Cadence du tick : une heure. */
export const BACKUP_WORKER_INTERVAL_MS = 60 * 60 * 1000;

/** Âge au-delà duquel une sauvegarde réussie est considérée comme périmée. */
export const BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Au-delà, une ligne `running` est considérée comme abandonnée (crash). */
export const BACKUP_RUNNING_TTL_MS = 2 * 60 * 60 * 1000;

/** Script exécuté par l'API, relativement au répertoire courant du serveur. */
export const BACKUP_SCRIPT = 'scripts/backup-offsite.mjs';

export type BackupSkipReason = 'disabled' | 'fresh' | 'running' | 'in_flight';

export interface BackupWorkerTickResult {
  action: 'started' | 'skipped';
  reason: BackupSkipReason | null;
  lastSuccessAt: string | null;
  lastRunningAt: string | null;
}

export interface BackupWorkerOptions {
  intervalMs?: number;
  logger?: (message: string, detail?: unknown) => void;
  /** Exécute un premier tick dès le démarrage (défaut : true). */
  runImmediately?: boolean;
}

export interface BackupWorkerStatus {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
  lastResult: BackupWorkerTickResult | null;
  lastError: string | null;
}

let timer: NodeJS.Timeout | null = null;
let ticking = false;
let activeChild: ChildProcess | null = null;
let intervalMs = BACKUP_WORKER_INTERVAL_MS;
let lastRunAt: Date | null = null;
let lastResult: BackupWorkerTickResult | null = null;
let lastError: string | null = null;

const defaultLogger = (message: string, detail?: unknown): void => {
  if (detail === undefined) console.log(message);
  else console.error(message, detail);
};

function nonEmpty(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Porte d'activation du planificateur. Volontairement plus stricte que la
 * sonde `/api/health/ops` : seuls les noms `BACKUP_S3_*` du runner sont
 * acceptés, et `NODE_ENV=test` désactive tout déclenchement.
 */
export function isBackupScheduleEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'test') return false;
  if ((env.BACKUP_SCHEDULE_ENABLED ?? '').trim().toLowerCase() === 'false') return false;
  return (
    nonEmpty(env.BACKUP_S3_ENDPOINT) &&
    nonEmpty(env.BACKUP_S3_BUCKET) &&
    nonEmpty(env.BACKUP_ENCRYPTION_KEY)
  );
}

function toEpoch(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  return Number.isFinite(time) ? time : null;
}

/**
 * Décision pure, testée sans base ni horloge réelle.
 *
 * Ordre : désactivation → sauvegarde en cours (< 2 h) → âge de la dernière
 * réussite. Une ligne `running` périmée (plus de 2 h) ne bloque plus : elle
 * vient probablement d'un process tué avant d'écrire son statut final.
 */
export function shouldRunScheduledBackup(
  lastSuccessAt: Date | string | null | undefined,
  lastRunningAt: Date | string | null | undefined,
  now: Date,
  enabled: boolean,
): boolean {
  if (!enabled) return false;

  const nowMs = now.getTime();
  const successMs = toEpoch(lastSuccessAt);
  const runningMs = toEpoch(lastRunningAt);

  if (runningMs !== null && nowMs - runningMs < BACKUP_RUNNING_TTL_MS) {
    return false;
  }

  if (successMs === null) return true;
  return nowMs - successMs > BACKUP_MAX_AGE_MS;
}

const SECRET_ASSIGNMENT =
  /\b(BACKUP_ENCRYPTION_KEY(?:_ID)?|BACKUP_S3_ACCESS_KEY_ID|BACKUP_S3_SECRET_ACCESS_KEY|BACKUP_S3_SESSION_TOKEN|BACKUP_HEARTBEAT_URL|DATABASE_URL|password|secret|token|authorization)\b\s*[=:]\s*\S+/gi;
const LONG_SECRET = /\b[A-Za-z0-9+/_-]{40,}={0,2}\b/g;

/**
 * Réduit une sortie enfant à UNE ligne expurgée. Le script de sauvegarde
 * masque déjà ses propres secrets, mais l'API ne doit pas dépendre de cette
 * discipline : toute affectation sensible et tout jeton long sont retirés ici.
 */
export function sanitizeBackupLogLine(value: unknown): string {
  let text = value instanceof Error ? value.message : String(value ?? '');
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  text = lines.length > 0 ? lines[lines.length - 1] : '';
  text = text.replace(SECRET_ASSIGNMENT, '$1=[redacted]');
  text = text.replace(/(postgres(?:ql)?:\/\/)[^@\s]+@/gi, '$1[redacted]@');
  text = text.replace(LONG_SECRET, '[redacted]');
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] } | null)?.rows ?? [];
}

interface BackupRunAges {
  lastSuccessAt: Date | null;
  lastRunningAt: Date | null;
}

function ageToDate(raw: unknown, now: Date): Date | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds)) return null;
  return new Date(now.getTime() - seconds * 1000);
}

/**
 * Lit les âges dans PostgreSQL plutôt que de comparer des dates locales :
 * l'âge ne dépend alors ni du fuseau de la base ni de l'horloge du process.
 */
async function readBackupRunAges(now: Date): Promise<BackupRunAges> {
  const { db } = await import('../db/index.js');
  const result = await db.execute(sql`
    SELECT
      EXTRACT(EPOCH FROM (
        NOW() - (
          SELECT COALESCE(finished_at, started_at)
          FROM ops_backup_runs
          WHERE kind = 'database' AND status = 'success'
          ORDER BY started_at DESC
          LIMIT 1
        )
      )) AS success_age_seconds,
      EXTRACT(EPOCH FROM (
        NOW() - (
          SELECT started_at
          FROM ops_backup_runs
          WHERE kind = 'database' AND status = 'running'
          ORDER BY started_at DESC
          LIMIT 1
        )
      )) AS running_age_seconds
  `);
  const row = rowsOf<{
    success_age_seconds: unknown;
    running_age_seconds: unknown;
  }>(result)[0];
  return {
    lastSuccessAt: ageToDate(row?.success_age_seconds, now),
    lastRunningAt: ageToDate(row?.running_age_seconds, now),
  };
}

/**
 * Lance le script hors site. `detached` + `unref` : un redémarrage de l'API
 * n'interrompt pas une sauvegarde en cours. On ne garde que les 8 derniers Ko
 * de `stderr` ; `stdout` est ignoré.
 */
function spawnBackupProcess(logger: (message: string, detail?: unknown) => void): void {
  const child = spawn(process.execPath, [BACKUP_SCRIPT], {
    cwd: process.cwd(),
    env: process.env,
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  activeChild = child;

  let stderrTail = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderrTail += chunk;
    if (stderrTail.length > 8_192) stderrTail = stderrTail.slice(-8_192);
  });

  child.once('error', (error) => {
    if (activeChild === child) activeChild = null;
    lastError = sanitizeBackupLogLine(error);
    logger(`[backup] lancement impossible : ${lastError}`);
  });

  child.once('exit', (code, signal) => {
    if (activeChild === child) activeChild = null;
    lastRunAt = new Date();
    if (code === 0) {
      lastError = null;
      logger('[backup] sauvegarde hors site terminée (code 0)');
      return;
    }
    const detail = sanitizeBackupLogLine(stderrTail);
    const codeLabel = code === null ? (signal ?? 'inconnu') : String(code);
    lastError = detail.length > 0 ? detail : `code ${codeLabel}`;
    logger(
      `[backup] sauvegarde hors site en échec (code ${codeLabel})${detail ? ` : ${detail}` : ''}`,
    );
  });

  child.unref();
}

function buildSkipResult(
  reason: BackupSkipReason,
  ages: BackupRunAges | null,
): BackupWorkerTickResult {
  return {
    action: 'skipped',
    reason,
    lastSuccessAt: ages?.lastSuccessAt ? ages.lastSuccessAt.toISOString() : null,
    lastRunningAt: ages?.lastRunningAt ? ages.lastRunningAt.toISOString() : null,
  };
}

/**
 * Un tick. Exporté pour les tests et un éventuel écran de maintenance ;
 * ne lève jamais : une base indisponible est loggée et le tick suivant reprend.
 */
export async function runBackupMaintenance(
  logger: (message: string, detail?: unknown) => void = defaultLogger,
  options: { env?: NodeJS.ProcessEnv; now?: Date } = {},
): Promise<BackupWorkerTickResult | null> {
  if (ticking) return null;
  ticking = true;
  try {
    const env = options.env ?? process.env;
    const now = options.now ?? new Date();

    if (!isBackupScheduleEnabled(env)) {
      const result = buildSkipResult('disabled', null);
      lastRunAt = now;
      lastResult = result;
      lastError = null;
      return result;
    }

    if (activeChild) {
      const result = buildSkipResult('in_flight', null);
      lastRunAt = now;
      lastResult = result;
      return result;
    }

    const ages = await readBackupRunAges(now);
    if (!shouldRunScheduledBackup(ages.lastSuccessAt, ages.lastRunningAt, now, true)) {
      const running =
        ages.lastRunningAt !== null &&
        now.getTime() - ages.lastRunningAt.getTime() < BACKUP_RUNNING_TTL_MS;
      const result = buildSkipResult(running ? 'running' : 'fresh', ages);
      lastRunAt = now;
      lastResult = result;
      lastError = null;
      return result;
    }

    spawnBackupProcess(logger);
    const result: BackupWorkerTickResult = {
      action: 'started',
      reason: null,
      lastSuccessAt: ages.lastSuccessAt ? ages.lastSuccessAt.toISOString() : null,
      lastRunningAt: ages.lastRunningAt ? ages.lastRunningAt.toISOString() : null,
    };
    lastRunAt = now;
    lastResult = result;
    lastError = null;
    logger('[backup] sauvegarde hors site démarrée');
    return result;
  } catch (error) {
    lastRunAt = options.now ?? new Date();
    lastResult = null;
    lastError = sanitizeBackupLogLine(error);
    logger('[backup] planification impossible (non bloquant) :', lastError);
    return null;
  } finally {
    ticking = false;
  }
}

/** Démarre le tick horaire. Idempotent : un second appel ne crée rien. */
export function startBackupWorker(options: BackupWorkerOptions = {}): void {
  if (timer) return;
  intervalMs = Math.max(60_000, Number(options.intervalMs ?? BACKUP_WORKER_INTERVAL_MS));
  const logger = options.logger ?? defaultLogger;

  if (!isBackupScheduleEnabled()) {
    logger(
      '[backup] planificateur inactif : configuration hors site incomplète, NODE_ENV=test ou BACKUP_SCHEDULE_ENABLED=false',
    );
  }

  timer = setInterval(() => {
    void runBackupMaintenance(logger);
  }, intervalMs);
  // `unref` : le planificateur ne retient jamais le process en vie à l'arrêt.
  timer.unref?.();

  if (options.runImmediately !== false) {
    void runBackupMaintenance(logger);
  }
}

/** Arrête le timer. L'enfant éventuellement en cours n'est pas tué. */
export function stopBackupWorker(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

export function backupWorkerStatus(): BackupWorkerStatus {
  return {
    running: timer !== null,
    intervalMs,
    lastRunAt: lastRunAt ? lastRunAt.toISOString() : null,
    lastResult,
    lastError,
  };
}
