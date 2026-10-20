import { Router } from 'express';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { eventBusStatus } from '../utils/events.js';
import { queueWorkerStatus } from '../workers/index.js';

/**
 * Sondes de santé — publiques par construction.
 *
 * Deux niveaux, volontairement séparés :
 *   - `GET /api/health/live`  : le PROCESS répond. Aucune base, aucun worker,
 *     aucun secret. C'est la seule sonde qu'une plateforme doit utiliser pour
 *     décider d'un redémarrage : une base momentanément injoignable ne doit
 *     jamais faire tuer un process sain.
 *   - `GET /api/health/ready` : le service peut rendre le trafic. Vérifie la
 *     base (`SELECT 1`, plafonné à 2 s), l'état du bus et la présence des
 *     workers. La base en échec rend 503 ; un worker arrêté rend `degraded`
 *     mais reste 200.
 *
 * Pourquoi `degraded` n'est pas 503 quand les workers sont arrêtés : les tests
 * d'intégration montent l'application réelle SANS `startServer`, donc sans
 * workers. Un 503 systématique dans ce mode rendrait toute la suite rouge et,
 * surtout, confondrait « API incapable de servir une requête » avec « tâche de
 * fond non démarrée ». Le champ `checks.workers` porte l'information ; la
 * plateforme peut décider de ne pas router vers une instance dégradée si elle
 * le souhaite.
 *
 * Aucune de ces réponses ne contient de DSN, jeton, chemin de fichier, donnée
 * prospect ou pile d'erreur. `db` n'expose qu'un booléen et une latence.
 */

/** Version du service, identique au contrat historique de `/api/health`. */
export const SERVICE_VERSION = '1.1.1';

/** Plafond de la sonde base : au-delà, on considère la base indisponible. */
export const DB_PROBE_TIMEOUT_MS = 2_000;

export interface DatabaseProbe {
  ok: boolean;
  latencyMs: number | null;
}

/**
 * Exécute `SELECT 1` avec un plafond de temps. Ne lève jamais.
 *
 * Le timer est systématiquement annulé : sans cela, chaque sonde laisserait un
 * timer de 2 s derrière elle et retiendrait la boucle d'événements (ou
 * déclencherait un faux `unhandledRejection` après le test).
 */
export async function probeDatabase(timeoutMs = DB_PROBE_TIMEOUT_MS): Promise<DatabaseProbe> {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => db.execute(sql`SELECT 1`)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('database probe timeout')), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return { ok: true, latencyMs: Math.max(0, Date.now() - started) };
  } catch {
    return { ok: false, latencyMs: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const router = Router();

/** Contrat historique conservé à l'identique (uptime en secondes entières). */
router.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    version: SERVICE_VERSION,
  });
});

/** Liveness : ne touche à rien d'autre que `process`. */
router.get('/health/live', (_req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    version: SERVICE_VERSION,
    timestamp: new Date().toISOString(),
  });
});

/**
 * Readiness : DB obligatoire. Le bus PG non écouté et les workers arrêtés sont
 * des dégradations visibles, pas des refus de trafic.
 */
router.get('/health/ready', async (_req, res) => {
  const dbCheck = await probeDatabase();
  const bus = eventBusStatus();
  const workers = queueWorkerStatus();

  // En mode mémoire, `ecoute` est faux par nature : ce n'est pas une panne.
  const eventBusOk = bus.mode === 'memoire' ? true : bus.ecoute;
  const workersRunning = workers.expiry.running && workers.cadence.running && workers.import.running;
  const healthy = dbCheck.ok && eventBusOk && workersRunning;

  res.status(dbCheck.ok ? 200 : 503).json({
    status: healthy ? 'ok' : 'degraded',
    checks: {
      db: { ok: dbCheck.ok, latencyMs: dbCheck.latencyMs },
      eventBus: { ok: eventBusOk, mode: bus.mode, listening: bus.ecoute },
      workers: {
        running: workersRunning,
        expiry: workers.expiry.running,
        cadence: workers.cadence.running,
        import: workers.import.running,
      },
    },
    timestamp: new Date().toISOString(),
  });
});

export default router;
