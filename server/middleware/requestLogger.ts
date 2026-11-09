import type { NextFunction, Request, Response } from 'express';
import { createHash, randomUUID } from 'node:crypto';

/**
 * Observabilité HTTP — logs structurés et compteurs 5xx.
 *
 * Objectif : voir une erreur AVANT les agents, sans dépendre d'un service
 * externe (Sentry, Better Stack). Chaque requête produit UNE ligne JSON sur
 * stdout (ou stderr pour les 5xx) ; `/api/health/ops` expose en plus un
 * compteur en mémoire.
 *
 * Contraintes de confidentialité (RGPD) :
 *   - la query string n'est JAMAIS journalisée (elle peut porter `?t=`, un
 *     jeton SSE, ou un jeton de devis) ;
 *   - les segments de chemin qui SONT des secrets (devis public, invitation /
 *     set-password recrutement) sont remplacés par `[REDACTED]` ;
 *   - une adresse e-mail présente dans un chemin est masquée ;
 *   - l'IP n'est jamais en clair : seul un SHA-256 tronqué (`ipHash`) est écrit ;
 *   - aucun corps de requête, aucun en-tête (Authorization incluse) n'est lu.
 *
 * Le compteur est volontairement en mémoire : l'application est déployée en
 * mono-instance (cf. cahier des charges). Un redémarrage remet les compteurs à
 * zéro, ce qui est acceptable pour une fenêtre de 15 minutes.
 */

/** Variable d'environnement de la fenêtre 5xx (en minutes). */
export const OPS_HTTP_5XX_WINDOW_ENV = 'OPS_HTTP_5XX_WINDOW_MIN';

/** Fenêtre par défaut : 15 minutes. */
export const OPS_HTTP_5XX_WINDOW_DEFAULT_MIN = 15;

/** Longueur de l'empreinte d'IP affichée (hex). Jamais l'IP brute. */
export const IP_HASH_LENGTH = 16;

/** Longueur maximale d'un chemin journalisé (anti-flood de logs). */
export const MAX_LOGGED_PATH_LENGTH = 300;

/**
 * Forme exposée sous `checks.http` dans `GET /api/health/ops`.
 * Les compteurs sont cumulés depuis le démarrage du process.
 */
export interface HttpOpsCheck {
  /**
   * `false` dès qu'au moins un 5xx a été émis dans la fenêtre courante.
   * `errors5xx` reste le total depuis le boot : la fenêtre ne réinitialise
   * jamais le compteur, elle ne conditionne que ce booléen.
   */
  ok: boolean;
  totalRequests: number;
  errors5xx: number;
  last5xxAt: string | null;
  last5xxPath: string | null;
}

interface HttpCounters {
  totalRequests: number;
  errors5xx: number;
  last5xxAtMs: number | null;
  last5xxMethod: string | null;
  last5xxPath: string | null;
  last5xxRequestId: string | null;
}

const counters: HttpCounters = {
  totalRequests: 0,
  errors5xx: 0,
  last5xxAtMs: null,
  last5xxMethod: null,
  last5xxPath: null,
  last5xxRequestId: null,
};

/**
 * Lit la fenêtre 5xx. Une valeur absente, non numérique ou <= 0 retombe sur la
 * valeur par défaut : une fenêtre nulle désactiverait silencieusement l'alerte.
 */
export function readOpsHttp5xxWindowMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[OPS_HTTP_5XX_WINDOW_ENV];
  if (typeof raw !== 'string') return OPS_HTTP_5XX_WINDOW_DEFAULT_MIN;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : OPS_HTTP_5XX_WINDOW_DEFAULT_MIN;
}

/**
 * Empreinte d'IP non réversible en pratique pour un log d'exploitation.
 * Tronquée : elle sert à corréler plusieurs requêtes d'un même client, pas à
 * ré-identifier une personne.
 */
export function hashClientIp(ip: string | null | undefined): string | null {
  if (typeof ip !== 'string' || ip.length === 0) return null;
  return createHash('sha256').update(ip, 'utf8').digest('hex').slice(0, IP_HASH_LENGTH);
}

/**
 * Segments de chemin qui sont des secrets :
 *   - `/api/q/:token` : le jeton du devis public EST le secret du lien ;
 *   - `/api/public/recruitment/(invitation|set-password)/:token[/confirm]`.
 * On ne journalise que le préfixe, jamais la valeur.
 */
const SECRET_PATH_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /^(\/api\/q\/)[^/]+/i, replacement: '$1[REDACTED]' },
  {
    pattern:
      /^(\/api\/public\/recruitment\/(?:invitation|set-password)\/)[^/]+/i,
    replacement: '$1[REDACTED]',
  },
];

/** Filet de sécurité : une e-mail dans un chemin ne doit jamais être loggée. */
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/**
 * Prépare un chemin pour le log :
 *   - retire query string et fragment (jetons SSE / devis) ;
 *   - masque les jetons de chemin connus ;
 *   - masque toute e-mail ;
 *   - borne la longueur.
 */
export function sanitizeRequestPath(originalUrl: string | undefined | null): string {
  const raw = (originalUrl ?? '').split('?')[0]?.split('#')[0] ?? '';
  if (raw.length === 0) return '/';

  let path = raw;
  for (const { pattern, replacement } of SECRET_PATH_PATTERNS) {
    path = path.replace(pattern, replacement);
  }
  // `%40` est la forme encodée de `@` : on la normalise AVANT le masquage pour
  // qu'une e-mail dans un segment de chemin ne passe pas au travers.
  path = path.replace(/%40/gi, '@').replace(EMAIL_PATTERN, '[REDACTED_EMAIL]');

  return path.length > MAX_LOGGED_PATH_LENGTH
    ? `${path.slice(0, MAX_LOGGED_PATH_LENGTH)}…`
    : path;
}

/**
 * Enregistre une requête terminée. Exporté pour les tests (fenêtre
 * déterministe via `at`) et pour un éventuel usage hors middleware.
 */
export function recordHttpRequest(record: {
  method: string;
  path: string;
  status: number;
  requestId?: string | null;
  /** Horodatage de fin, en ms epoch. Défaut : maintenant. */
  at?: number;
}): void {
  counters.totalRequests += 1;

  if (record.status >= 500) {
    counters.errors5xx += 1;
    counters.last5xxAtMs = record.at ?? Date.now();
    counters.last5xxMethod = record.method;
    counters.last5xxPath = sanitizeRequestPath(record.path);
    counters.last5xxRequestId = record.requestId ?? null;
  }
}

/** Dernier 5xx observé (contexte d'exploitation, non exposé publiquement). */
export function lastHttp5xxContext(): {
  at: number | null;
  method: string | null;
  path: string | null;
  requestId: string | null;
} {
  return {
    at: counters.last5xxAtMs,
    method: counters.last5xxMethod,
    path: counters.last5xxPath,
    requestId: counters.last5xxRequestId,
  };
}

/**
 * Snapshot pour `/api/health/ops`.
 *
 * `now` et `env` sont injectables pour rendre la fenêtre testable sans fake
 * timers (qui perturberaient supertest).
 */
export function readOpsHttpCheck(
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): HttpOpsCheck {
  const windowMs = readOpsHttp5xxWindowMinutes(env) * 60_000;
  const last5xxAtMs = counters.last5xxAtMs;
  const recent5xx =
    counters.errors5xx > 0
    && last5xxAtMs !== null
    && now - last5xxAtMs <= windowMs;

  return {
    ok: !recent5xx,
    totalRequests: counters.totalRequests,
    errors5xx: counters.errors5xx,
    last5xxAt: last5xxAtMs === null ? null : new Date(last5xxAtMs).toISOString(),
    last5xxPath: counters.last5xxPath,
  };
}

/**
 * Réinitialise les compteurs. Réservé aux tests : en production, un reset
 * masquerait une erreur en cours.
 */
export function resetHttpMetricsForTests(): void {
  counters.totalRequests = 0;
  counters.errors5xx = 0;
  counters.last5xxAtMs = null;
  counters.last5xxMethod = null;
  counters.last5xxPath = null;
  counters.last5xxRequestId = null;
}

interface RequestWithObservability extends Request {
  requestId?: string;
  user?: { userId?: number };
}

/**
 * Middleware de logs structurés + collecte des compteurs.
 *
 * À monter EN PREMIER (après `trust proxy`) pour que chaque requête — y
 * compris les 401/404/500 produits par les middlewares suivants — soit
 * comptée et porte un `X-Request-Id` dans sa réponse.
 *
 * Le `userId` est lu au moment du `finish`, donc APRÈS l'authentification :
 * l'ordre de montage n'a pas d'incidence.
 */
export function structuredRequestLogger(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const requestId = randomUUID();
  const observableReq = req as RequestWithObservability;
  observableReq.requestId = requestId;
  res.locals.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const startedAt = Date.now();
  let written = false;

  const writeLog = (): void => {
    if (written) return;
    written = true;

    const finishedAt = Date.now();
    const status = res.statusCode;
    const path = sanitizeRequestPath(req.originalUrl || req.url);
    const userId = observableReq.user?.userId;

    recordHttpRequest({
      method: req.method,
      path,
      status,
      requestId,
      at: finishedAt,
    });

    const line = {
      timestamp: new Date(finishedAt).toISOString(),
      level: status >= 500 ? 'error' : 'info',
      event: 'http_request',
      requestId,
      method: req.method,
      path,
      status,
      durationMs: Math.max(0, finishedAt - startedAt),
      ...(typeof userId === 'number' ? { userId } : {}),
      ipHash: hashClientIp(req.ip),
    };

    const serialized = JSON.stringify(line);
    if (status >= 500) console.error(serialized);
    else console.log(serialized);
  };

  // `finish` couvre les réponses complètes. Les connexions coupées (`close`)
  // ne produisent pas de statut fiable : elles ne sont pas comptées ici.
  res.on('finish', writeLog);
  next();
}
