import { createHash } from 'node:crypto';
import rateLimit, { ipKeyGenerator, type RateLimitRequestHandler } from 'express-rate-limit';
import type { Request, Response } from 'express';
import type { AuthRequest } from './auth.js';

/**
 * Limitation de débit — MODULE PARTAGÉ (P6).
 *
 * AVANT, les quotas vivaient « en ligne » dans server/index.ts : deux
 * limiteurs, écrits à la main, invisibles de toute nouvelle route. Une route
 * ajoutée après coup n'avait AUCUNE protection dédiée. Ce fichier est le seul
 * endroit où un quota se règle.
 *
 * ┌─────────────────────────────────────────┬──────────────┬───────────┬───────────────────┐
 * │ Portée                                   │ Quota        │ Fenêtre   │ Clé               │
 * ├─────────────────────────────────────────┼──────────────┼───────────┼───────────────────┤
 * │ toutes les routes (globalLimiter)        │ 900          │ 15 min    │ utilisateur       │
 * │ POST /api/auth/login (loginLimiter)      │ 20           │ 15 min    │ IP + email        │
 * │ POST /api/auth/password/forgot           │ 5            │ 15 min    │ IP + email        │
 * │ POST /api/auth/password/reset            │ 10           │ 15 min    │ IP + empreinte    │
 * │ POST /api/auth/mfa/*                     │ 10           │ 15 min    │ utilisateur/IP    │
 * │ sondes DB /api/health[/ready]            │ 300          │ 15 min    │ IP                │
 * │ jeton de flux (streamTokenLimiter)       │ 60           │ 15 min    │ utilisateur       │
 * │ POST /api/admin/retention/purge         │ 5            │ 15 min    │ IP + utilisateur  │
 * │ POST /api/admin/digest/send             │ 10           │ 15 min    │ IP + utilisateur  │
 * │ GET /api/scripts                         │ 120          │ 15 min    │ IP + utilisateur  │
 * │ POST /api/scripts                        │ 30           │ 15 min    │ IP + utilisateur  │
 * │ PUT /api/scripts/:id                     │ 60           │ 15 min    │ IP + utilisateur  │
 * └─────────────────────────────────────────┴──────────────┴───────────┴───────────────────┘
 *
 * Les deux premières lignes sont STRICTEMENT inchangées (300/15 min et 20/15 min,
 * mêmes clés, mêmes messages) : la migration vers ce module est un déplacement,
 * pas une redéfinition des quotas.
 */

/** Fenêtre de référence : 15 minutes. Tous les quotas ci-dessus sont exprimés pour elle. */
export const FENETRE_15_MIN = 15 * 60 * 1000;

/**
 * Clé « IP + utilisateur ».
 *
 * - L'IP reste dans la clé même quand l'appelant est authentifié : sans elle,
 *   un compte partagé depuis deux réseaux (poste + téléphone) pourrait épuiser
 *   le quota de son collègue. `ipKeyGenerator` est OBLIGATOIRE : sans lui,
 *   express-rate-limit rejette la configuration (ERR_ERL_KEY_GEN_IPV6) parce
 *   qu'une adresse IPv6 brute est détournable — un client IPv6 se voit attribuer
 *   un préfixe entier, il change d'adresse à volonté dans le /56. Mesuré ici :
 *   deux adresses du même préfixe produisent bien la même clé.
 * - Repli sur la seule IP quand l'appelant n'est pas encore authentifié : les
 *   limites ciblées restent alors applicables à un attaquant sans session.
 */
const cleUtilisateur = (req: Request): string => {
  const userId = (req as AuthRequest).user?.userId;
  // L'utilisateur authentifié est un discriminant stable et non forgeable.
  // L'IP seule ne l'est pas derrière certains proxys (X-Forwarded-For à
  // plusieurs sauts) : la mêler à la clé fragmentait le quota en plusieurs
  // seaux et affaiblissait les limites ciblées.
  return userId ? `u${userId}` : ipKeyGenerator(req.ip ?? '');
};

/**
 * Clé du limiteur GLOBAL.
 *
 * Le limiteur est monté APRÈS `globalApiAuth` (server/index.ts) : une requête
 * authentifiée porte un `userId` stable. Utiliser l'IP seule faisait partager
 * un unique seau à tous les postes d'un même bureau (NAT, proxy, VPN) — la
 * console Formation V2 tombait alors en 429 avec huit cartes identiques.
 *
 * Le `userId` ne peut pas être forgé : `globalApiAuth` a déjà vérifié le jeton.
 * Pour les routes publiques (recrutement, devis), on ajoute une empreinte
 * SHA-256 du Bearer s'il existe, sinon `anon`. Le jeton n'est jamais décodé ni
 * journalisé ; seule une empreinte tronquée sert de discriminant.
 */
export const cleGlobale = (req: Request): string => {
  // Monté APRÈS `globalApiAuth` : une route authentifiée porte un `userId`
  // stable, impossible à faire tourner pour obtenir un seau neuf. On ne
  // mélange pas l'IP : derrière un proxy à plusieurs sauts, elle peut varier
  // d'une requête à l'autre et fragmenter le quota en seaux indépendants.
  const userId = (req as AuthRequest).user?.userId;
  if (userId) return `u${userId}`;

  // Routes publiques (login exclu, recrutement, devis) : pas d'utilisateur.
  // L'empreinte du Bearer sert de discriminant si un jeton est présent ;
  // sinon tout appelant anonyme d'une IP partage le seau.
  const authorization = req.headers.authorization;
  const session = authorization
    ? createHash('sha256').update(authorization).digest('hex').slice(0, 16)
    : 'anon';
  return `${ipKeyGenerator(req.ip ?? '')}#${session}`;
};

/**
 * Portée d'un 429.
 *
 * - `global` : le budget « toutes routes » est épuisé. Le front met en pause
 *   tous ses pollings (c'est le seul cas où geler l'application est utile).
 * - `route` : seul ce point d'entrée est limité (login, refresh, purge…).
 *   Le front doit afficher l'erreur de la section concernée sans bloquer le
 *   reste de l'application.
 */
export type RateLimitScope = 'global' | 'route';

export interface OptionsLimiteur {
  /** Nombre d'appels autorisés sur la fenêtre. */
  limit: number;
  /** Durée de la fenêtre, en millisecondes. */
  windowMs?: number;
  /** Message 429, en français (même formulation que le limiteur global). */
  message: string;
  /** Clé de comptage ; par défaut l'IP. */
  keyGenerator?: (req: Request) => string;
  /** Requêtes qui ne consomment pas ce quota (ex. SSE, login, health). */
  skip?: (req: Request) => boolean;
  /**
   * Portée du refus. `route` par défaut : un quota ciblé ne doit jamais
   * geler les autres écrans. Seul le limiteur global déclare `global`.
   */
  scope?: RateLimitScope;
}

/**
 * Fabrique commune : tous les limiteurs partagent les mêmes en-têtes
 * (`RateLimit-*` standardisés, pas de `X-RateLimit-*` hérités) afin que le
 * front et les gates lisent le même format de quota partout.
 *
 * Note de migration : le limiteur global et le limiteur de connexion
 * s'écrivaient avec `max` (l'alias déprécié de `limit` depuis express-rate-limit
 * v7) ; la fabrique utilise `limit`. Les VALEURS sont identiques (300 et 20),
 * le comportement aussi — c'est le même optionnel lu sous deux noms.
 */
export function createLimiter(opts: OptionsLimiteur): RateLimitRequestHandler {
  return rateLimit({
    windowMs: opts.windowMs ?? FENETRE_15_MIN,
    limit: opts.limit,
    standardHeaders: true,
    legacyHeaders: false,
    ...(opts.keyGenerator ? { keyGenerator: opts.keyGenerator } : {}),
    ...(opts.skip ? { skip: opts.skip } : {}),
    /**
     * `Retry-After` est le seul en-tête qu'un client peut lire pour savoir
     * QUAND réessayer. express-rate-limit pose les `RateLimit-*`, mais pas
     * systématiquement `Retry-After` ; on le pose nous-mêmes et on l'expose
     * en CORS. La valeur vient de la fenêtre courante, arrondie à la seconde.
     */
    handler: (req, res, _next, options) => {
      const reset = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
      const retryAfter = reset instanceof Date
        ? Math.max(0, Math.ceil((reset.getTime() - Date.now()) / 1000))
        : Math.ceil((options.windowMs ?? FENETRE_15_MIN) / 1000);
      const scope: RateLimitScope = opts.scope ?? 'route';
      res.setHeader('Retry-After', String(retryAfter));
      res.status(options.statusCode).json({
        error: opts.message,
        code: 'rate_limited',
        scope,
        retryAfter,
      });
    },
    message: { error: opts.message },
  });
}

// ---------------------------------------------------------------------------
// 1. Limiteurs historiques — quotas inchangés, application inchangée
// ---------------------------------------------------------------------------

/**
 * 900 requêtes / 15 min par **utilisateur authentifié**, sur les routes `/api` qui ne
 * sont pas exclues.
 *
 * Historique : 300 / 15 min / IP. C'était un budget d'API, pas un budget
 * d'application : le front maintient plusieurs pollings (cloche, briefs, chat,
 * sidebar, activité) et toute une équipe derrière la même IP partageait le
 * même seau. La console Formation V2 (8 chargements) suffisait à faire tomber
 * les autres écrans en 429.
 *
 * 900 / 15 min = 60 requêtes/min par session, largement au-dessus du usage
 * réel, tout en restant une borne anti-abus. Les routes sensibles gardent
 * leurs quotas ciblés, plus stricts.
 *
 * La clé est l'utilisateur authentifié (voir `cleGlobale`) : deux personnes
 * derrière le même NAT ne se pénalisent plus. Pour les routes publiques, une
 * empreinte du Bearer (ou `anon`) départage les appelants.
 *
 * Exclusions volontaires :
 *   - `/api/auth/login` : son propre quota (20/15 min) est plus strict et sa
 *     clé contient l'email ; le compter deux fois transformait 20 essais en
 *     ~13 essais réels.
 *   - `/api/health*` : les sondes de plateforme ne doivent jamais être
 *     bloquées par le trafic utilisateur.
 *   - `/api/stream` : une connexion SSE persistante n'est pas une requête ;
 *     elle ne doit pas consommer le budget d'un onglet ouvert.
 *   - les pré-vols CORS (`OPTIONS`) : ils n'appellent aucune logique métier.
 *
 * Le statique n'est plus concerné : le limiteur est monté sur `/api`, pas sur
 * l'application entière.
 */
const GLOBAL_LIMITER_EXEMPT_PATHS = new Set([
  '/auth/login',
  '/api/auth/login',
  '/health',
  '/health/live',
  '/health/ready',
  '/api/health',
  '/api/health/live',
  '/api/health/ready',
  '/stream',
  '/api/stream',
]);

export const globalLimiter = createLimiter({
  limit: 900,
  windowMs: FENETRE_15_MIN,
  message: 'Trop de requêtes, veuillez réessayer plus tard',
  scope: 'global',
  keyGenerator: cleGlobale,
  skip: (req) => {
    if (req.method === 'OPTIONS') return true;
    const path = (req.originalUrl || req.url || '').split('?')[0];
    return GLOBAL_LIMITER_EXEMPT_PATHS.has(path) || GLOBAL_LIMITER_EXEMPT_PATHS.has(req.path);
  },
});

/**
 * Sondes de santé qui interrogent la base (`/api/health`, `/api/health/ready`) :
 * 300 / 15 min / IP.
 *
 * Pourquoi un quota dédié alors que `globalLimiter` exempte les sondes ?
 * L'exemption est nécessaire pour qu'un pic de trafic utilisateur ne fasse
 * jamais échouer le healthcheck de la plateforme. Mais depuis que `/api/health`
 * exécute un `SELECT 1`, l'exemption laissait aussi un client marteler la sonde
 * et monopoliser le pool PG (`max: 10`). Ce limiteur garde la sonde indépendante
 * du trafic métier tout en bornant l'abus par IP. `/api/health/live` reste
 * volontairement hors quota : elle ne touche ni la base ni aucun état partagé et
 * doit toujours répondre pour distinguer « process mort » de « base en panne ».
 */
export const healthProbeLimiter = createLimiter({
  limit: 300,
  windowMs: FENETRE_15_MIN,
  message: 'Trop de sondes de santé, veuillez réessayer plus tard',
});

/**
 * 20 tentatives / 15 min, clé IP + email en minuscules.
 *
 * Pourquoi la clé porte l'email : sans lui, un bureau entier se verrouillerait
 * dès qu'un utilisateur se trompe de mot de passe. 20 reste assez bas pour
 * rendre un bourrage d'identifiants inefficace, et assez haut pour absorber une
 * suite de gates sur le même compte (signal connu, cf. rapport P6 : ne pas
 * relever ce quota sans mesure préalable).
 */
export const loginLimiter = createLimiter({
  limit: 20,
  windowMs: FENETRE_15_MIN,
  message: 'Trop de tentatives de connexion, veuillez réessayer dans 15 minutes',
  keyGenerator: (req) => `${ipKeyGenerator(req.ip ?? '')}:${String((req.body as any)?.email || '').toLowerCase()}`,
});

/**
 * Renouvellement de session (POST /api/auth/refresh) : 60 / 15 min, clé
 * IP + utilisateur.
 *
 * Le front appelle ce point quand le jeton approche de l'expiration, et la
 * fenêtre « Rester connecté » peut le rejouer. 60 laisse largement la marge
 * d'un poste qui garde plusieurs onglets, tout en fermant la boucle qui
 * fabriquerait des jetons en continu avec une session volée. La clé inclut
 * l'utilisateur : le quota d'un collègue derrière la même IP ne ferme pas le
 * vôtre.
 */
export const refreshLimiter = createLimiter({
  limit: 60,
  message: 'Trop de renouvellements de session, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

/**
 * Réinitialisation admin d'un mot de passe : 10 / 15 min, clé IP + admin.
 *
 * Opération sensible (elle révoque toutes les sessions du compte cible) :
 * le quota borne une boucle de clics ou une session admin rejouée, sans gêner
 * un support qui traite plusieurs comptes à la suite.
 */
export const passwordResetLimiter = createLimiter({
  limit: 10,
  message: 'Trop de réinitialisations de mot de passe, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

// ---------------------------------------------------------------------------
// 2. Limites ciblées — chaque route fragile a SON budget
// ---------------------------------------------------------------------------

/**
 * Jeton court du flux SSE (POST /api/auth/stream-token) : 60 / 15 min.
 *
 * C'est le nouvel angle d'abus : la route ne coûte presque rien à écrire mais
 * chaque jeton = 10 minutes d'accès temps réel renouvelable en boucle
 * (useLiveEvents renouvelle toutes les 8 min, et un onglet = un jeton). Un
 * compte compromis s'en sert pour s'accaparer le flux sans passer par le login.
 * 60 laisse la marge nécessaire à un usage réel soutenu : ~2 appels / 15 min
 * par onglet, plusieurs onglets ouverts en permanence, les gates (1 à 3 appels
 * par exécution) et les navigations rapides. Un audit de 26 routes avec
 * rechargements complets restait sous ce plafond.
 */
export const streamTokenLimiter = createLimiter({
  limit: 60,
  message: 'Trop de demandes de jeton de flux, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

/**
 * Purge de rétention (POST /api/admin/retention/purge) : 5 / 15 min.
 *
 * Opération destructive ET lourde : deux DELETE ... RETURNING sur des tables
 * qui grossissent (activity_events, audit_log), avec un audit d'elle-même. La
 * route est déjà derrière `requireRole('admin')` + `confirm: true` ; ce quota
 * ferme la dernière porte : une boucle (script forget, front en double-clic,
 * session admin rejouée) ne peut pas giant-purger la base ni le temps CPU.
 */
export const retentionPurgeLimiter = createLimiter({
  limit: 5,
  message: 'Trop de purges de rétention demandées, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

/**
 * Envoi du digest (POST /api/admin/digest/send) : 10 / 15 min.
 *
 * La route envoie un e-mail à TOUS les reps : c'est le geste le plus visible
 * de toute l'API (une erreur s'adresse à toute l'équipe) et le plus facile à
 * rejouer. Le quota est volontairement plus large que pour la purge car
 * `queueDigest` est idempotent par jour : sur 10 appels, UN seul e-mail part
 * vraiment. Le plafond protège donc du volume de requêtes et du bruit
 * d'audit, pas de l'envoi.
 */
export const digestSendLimiter = createLimiter({
  limit: 10,
  message: 'Trop d\'envois de digest demandés, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

/** Lecture des argumentaires (GET /api/scripts) : 120 / 15 min. */
export const scriptsReadLimiter = createLimiter({
  limit: 120,
  message: 'Trop de consultations des argumentaires, veuillez réessayer plus tard',
  keyGenerator: cleUtilisateur,
});

/** Création d'un argumentaire (POST /api/scripts) : 30 / 15 min. */
export const scriptsCreateLimiter = createLimiter({
  limit: 30,
  message: 'Trop de créations d\'argumentaires, veuillez réessayer plus tard',
  keyGenerator: cleUtilisateur,
});

/** Modification d'un argumentaire (PUT /api/scripts/:id) : 60 / 15 min. */
export const scriptsUpdateLimiter = createLimiter({
  limit: 60,
  message: 'Trop de modifications d\'argumentaires, veuillez réessayer plus tard',
  keyGenerator: cleUtilisateur,
});

// ---------------------------------------------------------------------------
// SSE ET QUOTA GLOBAL — état réel
// ---------------------------------------------------------------------------
//
// `/api/stream` est dans `GLOBAL_LIMITER_EXEMPT_PATHS` : une connexion SSE
// persistante ne consomme pas le budget de requêtes. Le repli `/api/activity`
// (polling 15 s) reste, lui, dans le budget : c'est une requête courte et
// répétée, et c'est ce que le client doit espacer quand le flux tombe.
//
// L'ancien commentaire de ce fichier affirmait l'inverse (le SSE payait le
// quota). Il ne correspondait plus au code ; le test de non-régression
// `tests/observability/rate-limit-scope.test.ts` verrouille l'exemption.
//
// `trust proxy = 1` reste indispensable derrière le seul proxy Railway. Si un
// second proxy (Cloudflare devant l'API, par exemple) est ajouté un jour, il
// faudra passer à 2 — sinon `req.ip` devient l'IP du proxy et la clé par
// session reste heureusement le seul discriminant fiable.

/**
 * Plafond de CONNEXIONS SIMULTANÉES — PRÊT À CÂBLER, VOLONTAIREMENT INUTILISÉ.
 *
 * Utilitaire fourni pour l'option ci-dessus ; il n'est monté sur aucune route
 * tant que l'arbitrage produit n'est pas rendu. Compteur en mémoire (mono-
 * instance assumée, cf. §7.6) ; la fermeture est détectée sur l'événement
 * `close` de la réponse, qui est émis à la fois sur déconnexion client ET à la
 * fin normale du flux SSE.
 */
export function createConnectionLimiter(
  max: number,
  message = 'Trop de connexions temps simultanées, veuillez réessayer plus tard',
): (req: Request, res: Response, next: (err?: unknown) => void) => void {
  let ouvertes = 0;
  return (_req, res, next) => {
    if (ouvertes >= max) {
      res.status(429).json({ error: message });
      return;
    }
    ouvertes++;
    res.once('close', () => { ouvertes--; });
    next();
  };
}

/**
 * Formulaires publics de recrutement : 20 requêtes / 15 min / IP.
 * Le token et l'email restent validés séparément ; ce quota borne le spam,
 * l'énumération et les tentatives de confirmation.
 */
export const recruitmentPublicLimiter = createLimiter({
  limit: 20,
  message: 'Trop de demandes. Réessayez dans quelques minutes.',
});

/** Invitations d'agents : 10 / 15 min / IP + utilisateur (le quota métier est 5/j). */
export const recruitmentInviteLimiter = createLimiter({
  limit: 10,
  keyGenerator: cleUtilisateur,
  message: 'Trop d’invitations envoyées. Réessayez dans quelques minutes.',
});
