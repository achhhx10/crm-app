import { Router } from 'express';
import { sql } from 'drizzle-orm';
import { db, pool } from '../db/index.js';
import { authMiddleware, requireAdmin, type AuthRequest } from '../middleware/auth.js';
import { eventBusStatus } from '../utils/events.js';
import { queueWorkerStatus } from '../workers/index.js';
import { getSseConnectionCount } from '../utils/sseMetrics.js';
import { probeDatabase, SERVICE_VERSION } from './health.js';

/**
 * COCKPIT D'OBSERVABILITÉ ADMIN — `GET /api/admin/observability`.
 *
 * Une seule lecture, uniquement des agrégats. Aucune donnée prospect, aucun
 * chemin de fichier d'import, aucun DSN, aucun jeton, aucune pile d'erreur.
 *
 * Coût : 1 sonde `SELECT 1`, 3 agrégats SQL (file, claims + relances, imports)
 * et des lectures en mémoire. Jamais une requête par campagne, par worker ou
 * par job : le cockpit doit rester utilisable quand la base est déjà lente.
 *
 * Si la base tombe, l'endpoint répond quand même : `db.ok = false`, les
 * compteurs SQL valent `null` et le reste (workers, SSE, mémoire) reste
 * lisible. Un cockpit qui renvoie 500 pendant l'incident qu'il doit expliquer
 * ne sert à rien.
 */

export interface ObservabilityWorkerSummary {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
  lastError: string | null;
  lastResult: Record<string, number | string | boolean | null> | null;
}

export interface ObservabilitySnapshot {
  version: string;
  uptime: number;
  timestamp: string;
  node: string;
  pid: number;
  memory: { rssBytes: number };
  db: {
    ok: boolean;
    latencyMs: number | null;
    pool: { total: number; idle: number; waiting: number };
  };
  eventBus: {
    mode: 'memoire' | 'pg';
    channel: string;
    listening: boolean;
    counters: Record<string, number>;
  };
  workers: {
    expiry: ObservabilityWorkerSummary;
    cadence: ObservabilityWorkerSummary;
    import: ObservabilityWorkerSummary;
  };
  queue: {
    pending: number;
    claimed: number;
    inProgress: number;
    done: number;
    activeClaims: number;
    dueFollowUps: number;
  } | null;
  imports: {
    queued: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
  } | null;
  sse: { connections: number };
}

/**
 * Nettoie un message d'erreur de worker avant exposition.
 *
 * Les workers stockent `error.message` brut : une erreur pg peut citer l'hôte
 * ou la base, une erreur d'import peut citer un chemin absolu. Le cockpit n'a
 * besoin que de la NATURE de l'échec, jamais de la chaîne complète. Les motifs
 * sensibles sont remplacés puis le message est borné.
 */
export function sanitizeOperationalError(message: string | null | undefined): string | null {
  if (!message) return null;
  const safe = String(message)
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[DSN masqué]')
    .replace(/\b(?:DATABASE_URL|LOAD_TOKEN|JWT_SECRET|password)\s*=\s*\S+/gi, '$1=[masqué]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [masqué]')
    .replace(/(?:\/Users|\/home|\/private|\/var|\/tmp|\/app)\/[^\s:'"]+/g, '[chemin masqué]')
    .replace(/[A-Za-z]:\\[^\s:'"]+/g, '[chemin masqué]')
    .slice(0, 300);
  return safe;
}

/** Agrégat SQL borné ; retourne `null` plutôt que de faire tomber la route. */
async function executeRows<T>(query: ReturnType<typeof sql>): Promise<T[] | null> {
  try {
    const result = (await db.execute(query)) as unknown as { rows?: T[] };
    return result?.rows ?? [];
  } catch {
    return null;
  }
}

/** Résumé des workers : assez pour diagnostiquer, rien de métier. */
function summarizeWorker(status: {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
  lastResult: unknown;
  lastError: string | null;
}, summarizeResult: (result: any) => Record<string, number | string | boolean | null> | null): ObservabilityWorkerSummary {
  return {
    running: status.running,
    intervalMs: status.intervalMs,
    lastRunAt: status.lastRunAt,
    lastError: sanitizeOperationalError(status.lastError),
    lastResult: status.lastResult ? summarizeResult(status.lastResult) : null,
  };
}

async function readQueueCounts(): Promise<ObservabilitySnapshot['queue']> {
  const counts = await executeRows<{
    pending: number;
    claimed: number;
    in_progress: number;
    done: number;
  }>(sql`
    SELECT
      COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
      COUNT(*) FILTER (WHERE status = 'claimed')::int AS claimed,
      COUNT(*) FILTER (WHERE status = 'in_progress')::int AS in_progress,
      COUNT(*) FILTER (WHERE status = 'done')::int AS done
    FROM queue_items
  `);
  if (!counts) return null;

  const claims = await executeRows<{ active_claims: number; due_follow_ups: number }>(sql`
    WITH latest_call AS (
      SELECT DISTINCT ON (c.contact_id) c.contact_id, c.next_step_at
        FROM calls c
       WHERE c.contact_id IS NOT NULL
         AND c.next_step_at IS NOT NULL
         AND c.next_step_at <= NOW()
       ORDER BY c.contact_id, c.date DESC
    )
    SELECT
      (SELECT COUNT(*)::int FROM queue_claims WHERE released_at IS NULL) AS active_claims,
      (SELECT COUNT(*)::int
         FROM latest_call l
         JOIN contacts ct ON ct.id = l.contact_id
        WHERE ct.archived_at IS NULL) AS due_follow_ups
  `);
  if (!claims) return null;

  const row = counts[0] ?? ({} as (typeof counts)[number]);
  const claimRow = claims[0] ?? ({} as (typeof claims)[number]);
  return {
    pending: Number(row.pending ?? 0),
    claimed: Number(row.claimed ?? 0),
    inProgress: Number(row.in_progress ?? 0),
    done: Number(row.done ?? 0),
    activeClaims: Number(claimRow.active_claims ?? 0),
    dueFollowUps: Number(claimRow.due_follow_ups ?? 0),
  };
}

async function readImportCounts(): Promise<ObservabilitySnapshot['imports']> {
  const rows = await executeRows<{
    queued: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
  }>(sql`
    SELECT
      COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
      COUNT(*) FILTER (WHERE status = 'running')::int AS running,
      COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
      COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
      COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled
    FROM import_jobs
  `);
  if (!rows) return null;
  const row = rows[0] ?? ({} as (typeof rows)[number]);
  return {
    queued: Number(row.queued ?? 0),
    running: Number(row.running ?? 0),
    completed: Number(row.completed ?? 0),
    failed: Number(row.failed ?? 0),
    cancelled: Number(row.cancelled ?? 0),
  };
}

export function createObservabilityRouter(): Router {
  const router = Router();

  router.get('/admin/observability', authMiddleware, requireAdmin, async (_req: AuthRequest, res) => {
    const [dbCheck, queue, imports] = await Promise.all([
      probeDatabase(),
      readQueueCounts(),
      readImportCounts(),
    ]);
    const bus = eventBusStatus();
    const workers = queueWorkerStatus();
    const memory = process.memoryUsage();

    const payload: ObservabilitySnapshot = {
      version: SERVICE_VERSION,
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      node: process.version,
      pid: process.pid,
      memory: { rssBytes: memory.rss },
      db: {
        ok: dbCheck.ok,
        latencyMs: dbCheck.latencyMs,
        pool: {
          total: Number(pool.totalCount ?? 0),
          idle: Number(pool.idleCount ?? 0),
          waiting: Number(pool.waitingCount ?? 0),
        },
      },
      eventBus: {
        mode: bus.mode,
        channel: bus.canal,
        listening: bus.ecoute,
        counters: { ...bus.compteurs },
      },
      workers: {
        expiry: summarizeWorker(workers.expiry, (result) => ({
          expiredClaims: Number(result.expiredClaims ?? 0),
          releasedItems: Number(result.releasedItems ?? 0),
        })),
        cadence: summarizeWorker(workers.cadence, (result) => ({
          requeued: Number(result.requeued ?? 0),
          slaBreaches: Number(result.slaBreaches ?? 0),
          withinWindow: Boolean(result.withinWindow),
        })),
        import: summarizeWorker(workers.import, (result) => ({
          recoveredRequeued: Number(result.recovered?.requeued ?? 0),
          recoveredFailed: Number(result.recovered?.failed ?? 0),
          jobId: result.jobId === null || result.jobId === undefined ? null : Number(result.jobId),
          status: result.status ?? null,
        })),
      },
      queue,
      imports,
      sse: { connections: getSseConnectionCount() },
    };

    // Le cockpit est une lecture d'exploitation : jamais de cache intermédiaire.
    res.setHeader('Cache-Control', 'no-store');
    res.json(payload);
  });

  return router;
}

export default createObservabilityRouter();
