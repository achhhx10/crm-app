import { Router } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { loadMigrations } from '../db/migrations/runner.js';
import { eventBusStatus } from '../utils/events.js';
import { chatMaintenanceStatus, queueWorkerStatus } from '../workers/index.js';
import { healthProbeLimiter } from '../middleware/rateLimit.js';
import { readOpsHttpCheck, type HttpOpsCheck } from '../middleware/requestLogger.js';

/**
 * Sondes de santé — publiques par construction.
 *
 * Trois niveaux, volontairement séparés :
 *   - `GET /api/health`       : contrat historique, désormais DB-aware. Vérifie
 *     la base (`SELECT 1`, plafonné à 2 s) et rend 503 si elle est injoignable.
 *     C'est la sonde utilisée par Railway (`railway.json`) : un déploiement ne
 *     doit pas être déclaré sain si l'API ne peut pas lire la base.
 *   - `GET /api/health/live`  : le PROCESS répond. Aucune base, aucun worker,
 *     aucun secret. C'est la seule sonde qu'une plateforme doit utiliser pour
 *     décider d'un redémarrage : une base momentanément injoignable ne doit
 *     jamais faire tuer un process sain.
 *   - `GET /api/health/ready` : le service peut rendre le trafic. Vérifie la
 *     base (`SELECT 1`, plafonné à 2 s), l'état du bus et la présence des
 *     workers. La base en échec rend 503 ; un worker arrêté rend `degraded`
 *     mais reste 200.
 *   - `GET /api/health/ops` : diagnostic d'exploitation complet, protégé par
 *     `OPS_HEALTH_TOKEN` (en-tête `Authorization: Bearer` ou `X-Ops-Token`).
 *     La route répond 404 tant que le jeton n'est pas configuré : un
 *     déploiement sans secret ne publie pas accidentellement son état interne.
 *     Avec `?strict=1` (ou `?strict=true`), tout statut différent de `ok`
 *     (`degraded` inclus) rend 503 : les plans Better Stack qui ne surveillent
 *     que le code HTTP peuvent ainsi alerter sur une dégradation.
 *     Voir `docs/observability.md` pour le contrat et le monitorage.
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

// Une sonde ne doit jamais être servie depuis un cache intermédiaire (CDN,
// proxy d'entreprise) : le cache masquerait une base tombée entre deux probes.
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

/**
 * Contrat historique conservé (status/uptime/version, uptime en secondes
 * entières), enrichi du seul résultat DB. Ajouter `checks.db` ne casse aucun
 * client existant ; le passer à 503 quand la base est muette est le changement
 * attendu par les plateformes. Aucun DSN, message d'erreur ou chemin n'est
 * renvoyé : `probeDatabase` ne produit qu'un booléen et une latence.
 */
router.get('/health', healthProbeLimiter, async (_req, res) => {
  const dbCheck = await probeDatabase();
  res.status(dbCheck.ok ? 200 : 503).json({
    status: dbCheck.ok ? 'ok' : 'degraded',
    uptime: Math.floor(process.uptime()),
    version: SERVICE_VERSION,
    checks: { db: dbCheck },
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
router.get('/health/ready', healthProbeLimiter, async (_req, res) => {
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

// ---------------------------------------------------------------------------
// Ops health — protégé par jeton
// ---------------------------------------------------------------------------

/**
 * Nombre d'heures au-delà duquel la dernière sauvegarde `database` réussie est
 * considérée comme périmée. 26 h = une sauvegarde quotidienne + 2 h de marge.
 */
export const OPS_BACKUP_STALE_HOURS = 26;

/**
 * Porte de configuration de la sauvegarde hors site. Le runner
 * (`scripts/backup-offsite.mjs`) utilise `BACKUP_S3_*` +
 * `BACKUP_ENCRYPTION_KEY` ; la sonde S3 optionnelle utilise
 * `OPS_BACKUP_S3_*`. Les deux nommages sont acceptés pour l'endpoint et le
 * bucket, mais la clé de chiffrement reste obligatoire : une archive sans clé
 * n'est pas une sauvegarde exploitable.
 */
export function isOpsBackupConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const endpoint =
    nonEmptyEnv(env, 'BACKUP_S3_ENDPOINT') ?? nonEmptyEnv(env, 'OPS_BACKUP_S3_ENDPOINT');
  const bucket =
    nonEmptyEnv(env, 'BACKUP_S3_BUCKET') ?? nonEmptyEnv(env, 'OPS_BACKUP_S3_BUCKET');
  const encryptionKey = nonEmptyEnv(env, 'BACKUP_ENCRYPTION_KEY');
  return endpoint !== undefined && bucket !== undefined && encryptionKey !== undefined;
}

/** Au-delà, une ligne `pending` de l'outbox est un signal de dégradation. */
export const OPS_OUTBOX_STALE_SECONDS = 15 * 60;

/** Plafond de la sonde S3 optionnelle : elle ne doit jamais retarder la route. */
export const OPS_S3_TIMEOUT_MS = 2_000;

/** Variable d'environnement qui porte le secret de la route d'exploitation. */
export const OPS_HEALTH_TOKEN_ENV = 'OPS_HEALTH_TOKEN';

function nonEmptyEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Jeton attendu, lu à CHAQUE requête (et non à l'import) : les tests et une
 * rotation de secret n'ont pas besoin de redémarrer le process. Un jeton vide
 * ou blanc est traité comme absent.
 */
export function readOpsHealthToken(env: NodeJS.ProcessEnv = process.env): string | null {
  return nonEmptyEnv(env, OPS_HEALTH_TOKEN_ENV) ?? null;
}

/**
 * Comparaison à temps constant. Les deux valeurs sont d'abord hachées en
 * SHA-256 : la longueur du jeton fourni ne fuit donc pas, et
 * `timingSafeEqual` reçoit toujours deux buffers de 32 octets.
 */
export function constantTimeTokenEquals(provided: string, expected: string): boolean {
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Interprète le paramètre `?strict=`. Seules les valeurs `1` et `true`
 * (casse et espaces ignorés) activent le mode strict ; toute autre valeur
 * (`0`, `false`, chaîne vide, absence) conserve le comportement historique.
 * Un paramètre répété est strict dès qu'au moins une valeur l'active : en cas
 * d'ambiguïté, on préfère alerter plutôt que masquer une dégradation.
 */
export function readOpsStrictFlag(value: unknown): boolean {
  const values = Array.isArray(value) ? value : [value];
  return values.some((candidate) => {
    if (typeof candidate !== 'string') return false;
    const normalized = candidate.trim().toLowerCase();
    return normalized === '1' || normalized === 'true';
  });
}

function firstHeader(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0]?.trim() || null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Extrait le jeton d'un `Authorization: Bearer …` (casse du préfixe ignorée). */
function bearerToken(value: string | string[] | undefined): string | null {
  const raw = firstHeader(value);
  if (!raw) return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw);
  return match?.[1]?.trim() || null;
}

/** Convertit un résultat `db.execute` hétérogène (pg / PGlite) en lignes. */
function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] } | null)?.rows ?? [];
}

export interface OpsMigrationsCheck {
  ok: boolean;
  applied: number;
  expected: number;
  pending: number;
  unknown: number;
}

/**
 * Compare les fichiers `.sql` présents sur le disque aux versions appliquées
 * dans `schema_migrations`. Ne renvoie jamais de nom de fichier : un compteur
 * suffit au diagnostic et évite de publier la structure du dépôt.
 */
async function readOpsMigrationsCheck(): Promise<OpsMigrationsCheck | null> {
  try {
    const migrations = await loadMigrations();
    const result = await db.execute(sql`SELECT version FROM schema_migrations`);
    const appliedVersions = new Set(
      rowsOf<{ version: string }>(result)
        .map((row) => String(row.version ?? ''))
        .filter((version) => version.length > 0),
    );
    const expectedVersions = migrations.map((migration) => migration.version);
    const expectedSet = new Set(expectedVersions);
    const pending = expectedVersions.filter((version) => !appliedVersions.has(version)).length;
    const unknown = [...appliedVersions].filter((version) => !expectedSet.has(version)).length;

    return {
      ok: pending === 0 && unknown === 0,
      applied: appliedVersions.size,
      expected: expectedVersions.length,
      pending,
      unknown,
    };
  } catch {
    // Table absente, base muette ou dossier de migrations illisible : le
    // diagnostic est « inconnu », jamais une exception non gérée.
    return null;
  }
}

/** Transport e-mail effectif, dans l'ordre de priorité du worker outbox. */
export type OpsEmailTransport = 'brevo' | 'smtp' | null;

/**
 * Transport e-mail retenu, avec la MÊME priorité que `drainOutbox`
 * (`server/utils/digest.ts`) : `BREVO_API_KEY` → API HTTP Brevo, sinon
 * `SMTP_HOST` → SMTP. Un transport inconnu vaut `null`.
 *
 * Seul le NOM du transport est exposé : ni la clé API, ni l'hôte SMTP, ni le
 * mot de passe ne sont renvoyés.
 */
export function readOpsEmailTransport(
  env: NodeJS.ProcessEnv = process.env,
): OpsEmailTransport {
  if (nonEmptyEnv(env, 'BREVO_API_KEY') !== undefined) return 'brevo';
  if (nonEmptyEnv(env, 'SMTP_HOST') !== undefined) return 'smtp';
  return null;
}

export interface OpsOutboxCheck {
  ok: boolean;
  pending: number;
  failed: number;
  oldestPendingSeconds: number;
  /** Vrai dès qu'un transport e-mail est configuré (Brevo HTTP ou SMTP). */
  smtpConfigured: boolean;
  /** `brevo`, `smtp` ou `null` — jamais un secret. */
  emailTransport: OpsEmailTransport;
}

/**
 * Agrégat unique sur `email_outbox`.
 *
 * `smtpConfigured` et `emailTransport` sont des indicateurs : la valeur de
 * `BREVO_API_KEY` / `SMTP_HOST` (et a fortiori un mot de passe) n'est jamais
 * renvoyée. Sans transport, des lignes en attente sont normales mais rendent la
 * route `degraded` : personne ne les enverra.
 */
async function readOpsOutboxCheck(): Promise<OpsOutboxCheck | null> {
  try {
    const result = await db.execute(sql`
      SELECT
        COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
        COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
        EXTRACT(EPOCH FROM (
          NOW() - MIN(created_at) FILTER (WHERE status = 'pending')
        ))::int AS oldest_pending_seconds
      FROM email_outbox
    `);
    const row = rowsOf<{
      pending: number | string | null;
      failed: number | string | null;
      oldest_pending_seconds: number | string | null;
    }>(result)[0];
    const pending = Math.max(0, Number(row?.pending ?? 0));
    const failed = Math.max(0, Number(row?.failed ?? 0));
    const oldestPendingSeconds = Math.max(
      0,
      Number(row?.oldest_pending_seconds ?? 0) || 0,
    );
    // `smtpConfigured` est conservé pour les clients existants, mais couvre
    // désormais les deux transports : Brevo HTTP API ou SMTP.
    const emailTransport = readOpsEmailTransport(process.env);
    const smtpConfigured = emailTransport !== null;

    return {
      // Une ligne en échec est toujours une dégradation. Une ligne en attente
      // ne l'est que si un transport est configuré (sinon elle ne partira
      // jamais) et qu'elle attend depuis plus de 15 minutes.
      ok:
        failed === 0
        && (pending === 0
          || (smtpConfigured && oldestPendingSeconds <= OPS_OUTBOX_STALE_SECONDS)),
      pending,
      failed,
      oldestPendingSeconds,
      smtpConfigured,
      emailTransport,
    };
  } catch {
    return null;
  }
}

export type OpsBackupReason = 'backup_not_configured' | 'backup_missing' | 'backup_stale';

export interface OpsBackupCheck {
  configured: boolean;
  ok: boolean;
  reason: OpsBackupReason | null;
  lastSuccessAt: string | null;
  ageHours: number | null;
  staleAfterHours: number;
}

function toIsoString(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value !== 'string' || value.length === 0) return null;
  const parsed = Date.parse(value.includes('T') ? value : value.replace(' ', 'T'));
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/**
 * Dernière sauvegarde `database` réussie. L'âge est calculé par PostgreSQL
 * (`NOW() - COALESCE(finished_at, started_at)`) : il ne dépend ni du fuseau ni
 * de l'horloge du process.
 *
 * La configuration est évaluée AVANT la base : sans stockage hors site
 * configuré, l'absence de ligne est un état attendu (`degraded`), pas une
 * panne critique. Dès que la sauvegarde est configurée, une ligne absente ou
 * de plus de 26 h redevient critique : on saurait sauvegarder, mais on ne le
 * fait pas.
 */
async function readOpsBackupCheck(
  env: NodeJS.ProcessEnv = process.env,
): Promise<OpsBackupCheck | null> {
  if (!isOpsBackupConfigured(env)) {
    return {
      configured: false,
      ok: false,
      reason: 'backup_not_configured',
      lastSuccessAt: null,
      ageHours: null,
      staleAfterHours: OPS_BACKUP_STALE_HOURS,
    };
  }

  try {
    const result = await db.execute(sql`
      SELECT
        COALESCE(finished_at, started_at) AS last_success_at,
        EXTRACT(EPOCH FROM (
          NOW() - COALESCE(finished_at, started_at)
        ))::int AS age_seconds
      FROM ops_backup_runs
      WHERE kind = 'database' AND status = 'success'
      ORDER BY started_at DESC
      LIMIT 1
    `);
    const row = rowsOf<{
      last_success_at: unknown;
      age_seconds: number | string | null;
    }>(result)[0];

    if (!row) {
      return {
        configured: true,
        ok: false,
        reason: 'backup_missing',
        lastSuccessAt: null,
        ageHours: null,
        staleAfterHours: OPS_BACKUP_STALE_HOURS,
      };
    }

    const ageSeconds = Math.max(0, Number(row.age_seconds ?? 0) || 0);
    const ageHours = Math.round((ageSeconds / 3_600) * 10) / 10;
    const ok = ageHours <= OPS_BACKUP_STALE_HOURS;
    return {
      configured: true,
      ok,
      reason: ok ? null : 'backup_stale',
      lastSuccessAt: toIsoString(row.last_success_at),
      ageHours,
      staleAfterHours: OPS_BACKUP_STALE_HOURS,
    };
  } catch {
    return null;
  }
}

export interface OpsWorkerCheck {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
}

export interface OpsWorkersCheck {
  ok: boolean;
  expiry: OpsWorkerCheck;
  cadence: OpsWorkerCheck;
  import: OpsWorkerCheck;
  chatMaintenance: OpsWorkerCheck;
}

function summarizeOpsWorker(status: {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
}): OpsWorkerCheck {
  // Aucun `lastError` dans la réponse : un message pg peut citer l'hôte ou la
  // base. Le booléen `running` et l'horodatage suffisent au diagnostic.
  return {
    running: Boolean(status.running),
    intervalMs: Number(status.intervalMs ?? 0),
    lastRunAt: status.lastRunAt ?? null,
  };
}

function readOpsWorkersCheck(): OpsWorkersCheck {
  const workers = queueWorkerStatus();
  const chat = chatMaintenanceStatus();
  const summary = {
    expiry: summarizeOpsWorker(workers.expiry),
    cadence: summarizeOpsWorker(workers.cadence),
    import: summarizeOpsWorker(workers.import),
    chatMaintenance: summarizeOpsWorker(chat),
  };
  return {
    ok:
      summary.expiry.running
      && summary.cadence.running
      && summary.import.running
      && summary.chatMaintenance.running,
    ...summary,
  };
}

export interface OpsBackupS3Config {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  forcePathStyle: boolean;
  probeKey: string;
}

export interface OpsBackupS3Result {
  configured: boolean;
  config: OpsBackupS3Config | null;
}

/**
 * Configuration S3 OPTIONNELLE de la sonde de sauvegarde. Elle est distincte
 * des `CHAT_S3_*` : le bucket de sauvegarde n'est pas celui des pièces jointes.
 * Aucune variable n'est obligatoire ; dès qu'une seule est posée, la sonde
 * devient active et une configuration incomplète est signalée `degraded`.
 */
export function readOpsBackupS3Config(env: NodeJS.ProcessEnv = process.env): OpsBackupS3Result {
  const names = [
    'OPS_BACKUP_S3_ENDPOINT',
    'OPS_BACKUP_S3_BUCKET',
    'OPS_BACKUP_S3_ACCESS_KEY_ID',
    'OPS_BACKUP_S3_SECRET_ACCESS_KEY',
    'OPS_BACKUP_S3_SESSION_TOKEN',
    'OPS_BACKUP_S3_REGION',
    'OPS_BACKUP_S3_FORCE_PATH_STYLE',
    'OPS_BACKUP_S3_PROBE_KEY',
  ] as const;
  const configured = names.some((name) => nonEmptyEnv(env, name) !== undefined);
  if (!configured) return { configured: false, config: null };

  const endpoint = nonEmptyEnv(env, 'OPS_BACKUP_S3_ENDPOINT');
  const bucket = nonEmptyEnv(env, 'OPS_BACKUP_S3_BUCKET');
  const accessKeyId = nonEmptyEnv(env, 'OPS_BACKUP_S3_ACCESS_KEY_ID');
  const secretAccessKey = nonEmptyEnv(env, 'OPS_BACKUP_S3_SECRET_ACCESS_KEY');
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    return { configured: true, config: null };
  }

  return {
    configured: true,
    config: {
      endpoint,
      bucket,
      region: nonEmptyEnv(env, 'OPS_BACKUP_S3_REGION') ?? 'auto',
      accessKeyId,
      secretAccessKey,
      sessionToken: nonEmptyEnv(env, 'OPS_BACKUP_S3_SESSION_TOKEN'),
      forcePathStyle:
        (nonEmptyEnv(env, 'OPS_BACKUP_S3_FORCE_PATH_STYLE') ?? 'true').toLowerCase()
        !== 'false',
      probeKey: nonEmptyEnv(env, 'OPS_BACKUP_S3_PROBE_KEY') ?? '',
    },
  };
}

function buildOpsS3ProbeUrl(config: OpsBackupS3Config): string {
  const url = new URL(config.endpoint);
  const keyPath = config.probeKey
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const base = url.pathname.replace(/\/+$/g, '');
  if (config.forcePathStyle) {
    url.pathname = `${base}/${encodeURIComponent(config.bucket)}${keyPath ? `/${keyPath}` : ''}`;
  } else {
    url.hostname = `${config.bucket}.${url.hostname}`;
    url.pathname = `${base}${keyPath ? `/${keyPath}` : ''}`;
  }
  return url.toString();
}

export interface OpsS3Check {
  configured: boolean;
  ok: boolean | null;
  status: number | null;
  latencyMs: number | null;
}

/**
 * HEAD S3 optionnel. Aucun endpoint, bucket ni identifiant n'est renvoyé :
 * seuls le booléen, le code HTTP et la latence sont exposés. Une panne S3 est
 * une dégradation, pas une indisponibilité de l'API.
 */
export async function probeOpsBackupS3(
  result: OpsBackupS3Result = readOpsBackupS3Config(),
  timeoutMs = OPS_S3_TIMEOUT_MS,
): Promise<OpsS3Check> {
  if (!result.configured) {
    return { configured: false, ok: null, status: null, latencyMs: null };
  }
  if (!result.config) {
    return { configured: true, ok: false, status: null, latencyMs: null };
  }

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const { AwsClient } = await import('aws4fetch');
    const client = new AwsClient({
      accessKeyId: result.config.accessKeyId,
      secretAccessKey: result.config.secretAccessKey,
      sessionToken: result.config.sessionToken,
      service: 's3',
      region: result.config.region,
    });
    const response = await client.fetch(buildOpsS3ProbeUrl(result.config), {
      method: 'HEAD',
      signal: controller.signal,
    });
    return {
      configured: true,
      ok: response.ok,
      status: response.status,
      latencyMs: Math.max(0, Date.now() - started),
    };
  } catch {
    return {
      configured: true,
      ok: false,
      status: null,
      latencyMs: Math.max(0, Date.now() - started),
    };
  } finally {
    clearTimeout(timer);
  }
}

export type OpsHealthStatus = 'ok' | 'degraded' | 'critical';

export interface OpsHealthSnapshot {
  status: OpsHealthStatus;
  version: string;
  uptime: number;
  timestamp: string;
  checks: {
    db: DatabaseProbe;
    migrations: OpsMigrationsCheck | null;
    workers: OpsWorkersCheck;
    outbox: OpsOutboxCheck | null;
    backup: OpsBackupCheck | null;
    s3: OpsS3Check;
    /**
     * Compteurs HTTP en mémoire depuis le boot (mono-instance). `http.ok` est
     * faux dès qu'un 5xx a été émis dans la fenêtre d'observation : c'est le
     * signal « voir les erreurs avant les agents », indépendant de Sentry.
     * Ce check ne modifie pas le statut global de la route (additif).
     */
    http: HttpOpsCheck;
  };
}

/**
 * `GET /api/health/ops` — diagnostic protégé.
 *
 * Authentification :
 *   - `OPS_HEALTH_TOKEN` absent ou blanc → **404** (la route n'existe pas) ;
 *   - jeton absent/faux → **401** ;
 *   - `Authorization: Bearer <jeton>` ou `X-Ops-Token: <jeton>` acceptés,
 *     comparaison à temps constant.
 *
 * Sémantique :
 *   - **503 critique** : base injoignable, migrations en attente/inconnues,
 *     sauvegarde hors site configurée mais aucune sauvegarde `database`
 *     réussie ou dernière sauvegarde > 26 h ;
 *   - **200 dégradé** : sauvegarde hors site non configurée
 *     (`reason: backup_not_configured`), workers arrêtés, outbox en
 *     échec/ancienne sans transport e-mail (Brevo ou SMTP), sonde S3
 *     configurée mais en échec ;
 *   - **200 ok** : tout le reste.
 *
 * Mode strict : `?strict=1` ou `?strict=true` force **503** dès que le statut
 * n'est pas `ok` (donc `degraded` comme `critical`), avec exactement le même
 * corps JSON. Sans ce paramètre, la sémantique historique est conservée
 * (`degraded` = 200). Ce mode existe parce que le plan gratuit de Better Stack
 * ne vérifie que le code HTTP, pas le corps : `?strict=1` permet d'alerter sur
 * une dégradation sans changer le contrat par défaut.
 *
 * Aucun DSN, jeton, nom de bucket, endpoint, chemin, corps d'e-mail, erreur de
 * worker ou donnée prospect n'est renvoyé.
 */
router.get('/health/ops', healthProbeLimiter, async (req, res) => {
  const expectedToken = readOpsHealthToken();
  if (!expectedToken) {
    // Ne pas révéler l'existence de la route quand le secret n'est pas posé.
    res.status(404).json({ error: 'not_found' });
    return;
  }

  const providedToken =
    bearerToken(req.headers.authorization)
    ?? firstHeader(req.headers['x-ops-token']);

  if (!providedToken || !constantTimeTokenEquals(providedToken, expectedToken)) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    res.status(401).json({ error: 'unauthorized' });
    return;
  }

  const dbCheck = await probeDatabase();

  // Une base muette rend les requêtes d'agrégat inutiles : on les saute pour
  // ne pas multiplier les timeouts pendant l'incident.
  const [migrations, outbox, backup, s3] = await Promise.all([
    dbCheck.ok ? readOpsMigrationsCheck() : Promise.resolve(null),
    dbCheck.ok ? readOpsOutboxCheck() : Promise.resolve(null),
    dbCheck.ok ? readOpsBackupCheck() : Promise.resolve(null),
    probeOpsBackupS3(),
  ]);
  const workers = readOpsWorkersCheck();

  // Une sauvegarde non configurée rend `backup.ok=false` pour rester visible,
  // mais ne doit jamais faire passer la route en 503 : c'est un manque de
  // configuration, pas une API incapable de servir. Dès qu'elle est configurée,
  // l'absence de succès frais redevient critique.
  const backupCritical = backup === null || (backup.configured && !backup.ok);
  const backupDegraded = backup !== null && !backup.configured;
  const critical = !dbCheck.ok || !migrations?.ok || backupCritical;
  const degraded =
    backupDegraded || !workers.ok || !outbox?.ok || (s3.configured && s3.ok !== true);
  const status: OpsHealthStatus = critical ? 'critical' : degraded ? 'degraded' : 'ok';
  // En mode strict, seule la santé complète mérite un 200 : c'est le contrat
  // que peut surveiller un plan Better Stack limité au code HTTP. Sans
  // `strict`, `degraded` reste 200 pour ne pas confondre tâche de fond arrêtée
  // et API incapable de servir (tests d'intégration, workers non démarrés).
  const strict = readOpsStrictFlag(req.query.strict);

  const payload: OpsHealthSnapshot = {
    status,
    version: SERVICE_VERSION,
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    checks: {
      db: dbCheck,
      migrations,
      workers,
      outbox,
      backup,
      s3,
      http: readOpsHttpCheck(),
    },
  };

  res.status(critical || (strict && status !== 'ok') ? 503 : 200).json(payload);
});

export default router;
