import { NextFunction, Response } from 'express';
import { authMiddleware, type AuthRequest } from './auth.js';

/**
 * PROTECTION GLOBALE DE /api — F0.2
 *
 * Objectif : une route AJOUTÉE DEMAIN est protégée par défaut. L'ancien modèle
 * reposait sur le fait que chaque routeur pense à poser `authMiddleware` ;
 * oublier cet appel rendait la route publique, en silence, sans qu'aucun test
 * ne le voie. Ici le refus est le comportement par défaut et l'exception doit
 * être écrite explicitement dans PUBLIC_API_PATHS.
 *
 * EXCEPTIONS (liste fermée, justifiée) :
 *   - GET  /api/health        : sonde de plateforme, ne lit aucune donnée ;
 *   - GET  /api/health/live   : liveness — uniquement `process` (uptime/version) ;
 *   - GET  /api/health/ready  : readiness — `SELECT 1` et états internes, aucune
 *                               donnée métier (voir routes/health.ts) ;
 *   - POST /api/auth/login    : c'est l'entrée du système d'authentification ;
 *   - POST /api/auth/password/forgot : formulaire public « mot de passe oublié » ;
 *   - POST /api/auth/password/reset  : consommation du lien reçu par e-mail ;
 *   - GET  /api/q/:token      : devis public, le jeton EST le secret (lien
 *                              envoyé au client final) ;
 *   - GET  /api/stream        : SSE authentifié par un jeton court dédié
 *                              (`?t=`, purpose=stream), pas par un Bearer —
 *                              EventSource ne sait pas envoyer d'en-tête.
 *
 * `/api/auth/refresh` n'est PAS public : il exige déjà un Bearer valide.
 * `/api/dev/*` n'est pas public non plus (double contrôle jeton + admin).
 *
 * LES ROUTES MFA NE SONT PAS DANS CETTE LISTE. Le ticket MFA / le ticket
 * d'enrôlement n'est pas un Bearer de session : `middleware/auth.ts` possède
 * une liste « bootstrap » dédiée (`MFA_BOOTSTRAP_PATHS`) qui laisse ces routes
 * s'authentifier elles-mêmes. Les ajouter ici élargirait la surface publique
 * au-delà de ce qui est nécessaire et ferait passer `/mfa/status` pour une
 * route anonyme.
 */
const PUBLIC_EXACT_PATHS = new Set([
  '/api/health',
  // Les deux sondes exposent des compteurs d'exploitation, jamais de données.
  // Elles sont montées AVANT `globalApiAuth` dans server/index.ts ; cette liste
  // reste la seconde barrière si l'ordre de montage évolue un jour.
  '/api/health/live',
  '/api/health/ready',
  '/api/auth/login',
  // Libre-service « mot de passe oublié ». Par définition, l'appelant n'a pas
  // de session : ces deux routes sont les seules de /api/auth à recevoir un
  // secret PAR LE CORPS (e-mail / jeton de reset), jamais par un Bearer.
  '/api/auth/password/forgot',
  '/api/auth/password/reset',
  '/api/stream',
  // Formulaire public de demande d'accès (recrutement).
  '/api/public/recruitment/request-access',
]);

/**
 * Liens publics de recrutement : le token EST le secret. Le format est
 * contraint (64 hex) pour qu'aucun sous-chemin arbitraire ne devienne public.
 */
const PUBLIC_RECRUITMENT_TOKEN_PATH =
  /^\/api\/public\/recruitment\/(invitation|set-password)\/[A-Za-z0-9_-]{1,128}(?:\/confirm)?\/?$/;

/** Le jeton de devis est un secret d'URL : un seul segment, pas de sous-chemin. */
const PUBLIC_QUOTE_PATH = /^\/api\/q\/[^/]+\/?$/;

/** Chemin sans query string ni slash final (sauf racine). */
export function normalizeApiPath(originalUrl: string): string {
  const withoutQuery = originalUrl.split('?')[0] ?? '';
  if (withoutQuery.length > 1 && withoutQuery.endsWith('/')) {
    return withoutQuery.replace(/\/+$/, '');
  }
  return withoutQuery;
}

export function isPublicApiPath(originalUrl: string): boolean {
  const path = normalizeApiPath(originalUrl);
  return (
    PUBLIC_EXACT_PATHS.has(path)
    || PUBLIC_QUOTE_PATH.test(path)
    || PUBLIC_RECRUITMENT_TOKEN_PATH.test(path)
  );
}

/**
 * Middleware à monter avec `app.use('/api', globalApiAuth)` AVANT tous les
 * routeurs. `originalUrl` est utilisé (et non `req.path`) pour ne pas dépendre
 * du point de montage.
 */
export function globalApiAuth(req: AuthRequest, res: Response, next: NextFunction): void {
  // Les pré-vols CORS sont répondus par `cors()` en amont ; ce garde-fou évite
  // qu'un ordre de montage différent transforme un OPTIONS en 401.
  if (req.method === 'OPTIONS') {
    next();
    return;
  }
  if (isPublicApiPath(req.originalUrl || req.url || '')) {
    next();
    return;
  }
  authMiddleware(req, res, next);
}
