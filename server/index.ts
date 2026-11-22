// Préflight d'environnement : doit rester le PREMIER import. En ESM, ce module
// est évalué avant le reste du graphe, donc avant la création du pool PG.
import './config/env.js';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import authRoutes from './routes/auth.js';
import passwordResetRoutes from './routes/passwordReset.js';
import contactsRoutes from './routes/contacts.js';
import portfolioRoutes from './routes/portfolio.js';
import onboardingRoutes from './routes/onboarding.js';
import callsRoutes from './routes/calls.js';
import {
  recruitmentAdminRouter,
  recruitmentAgentRouter,
  recruitmentPublicRouter,
} from './routes/recruitment.js';
import dealsRoutes from './routes/deals.js';
import referralsRoutes from './routes/referrals.js';
import dashboardRoutes from './routes/dashboard.js';
import dashboardKpiRoutes from './routes/dashboardKpis.js';
import devSeedRoutes from './routes/devSeed.js';
import importRoutes from './routes/import.js';
import streamRoutes from './routes/stream.js';
import adminRoutes from './routes/admin.js';
import adminDistributionRoutes from './routes/adminDistribution.js';
import meRoutes from './routes/me.js';
import { prospectingSessionsRoutes } from './routes/prospectingSessions.js';
import contactExtrasRoutes from './routes/contactExtras.js';
import loopRoutes from './routes/loop.js';
import demosRoutes from './routes/demos.js';
import qualityRoutes from './routes/quality.js';
import candidateTestsRoutes from './routes/candidateTests.js';
import modulesRoutes from './routes/modules.js';
import productionRoutes from './routes/production.js';
import offersRoutes from './routes/offers.js';
import paymentsRoutes from './routes/payments.js';
import managerRoutes from './routes/manager.js';
import fieldRoutes from './routes/field.js';
import queueRoutes from './routes/queue.js';
import chatRoutes, { adminChatRouter } from './routes/chat.js';
import conversionRoutes from './routes/conversion.js';
import coachingRoutes from './routes/coaching.js';
import complianceRoutes from './routes/compliance.js';
import healthRoutes from './routes/health.js';
import observabilityRoutes from './routes/observability.js';
import metricsRoutes from './routes/metrics.js';
import trainingRoutes, { adminTrainingRoutes } from './routes/training.js';
import {
  adminTrainingV2Routes,
  managerTrainingV2Routes,
  trainingV2Routes,
} from './routes/trainingV2.js';
import { startQueueWorker, stopQueueWorker } from './workers/index.js';
import { drainOutbox, maybeQueueDailyDigest, maybeRemindMeetings } from './utils/digest.js';
import { audit } from './utils/audit.js';
import {
  RECRUITMENT_RETENTION_DAYS,
  purgeRecruitmentRetention,
} from './services/retention.js';
import { initEventBus, stopEventBus } from './utils/events.js';
import { globalLimiter, loginLimiter } from './middleware/rateLimit.js';
import { globalApiAuth } from './middleware/globalAuth.js';
import { hashClientIp, structuredRequestLogger } from './middleware/requestLogger.js';
import { dbReady, pool } from './db/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3001;

/**
 * Construit l'application Express.
 *
 * Exportée (F0.2) pour que les tests d'accès montent l'application RÉELLE avec
 * une base PGlite, sans ouvrir de port. `start()` reste séparé et n'est pas
 * exécuté sous NODE_ENV=test.
 */
export function createApp(): express.Express {
  const app = express();

  // Origines autorisées (CORS et CSP). Calculées avant Helmet : la CSP doit
  // connaître les mêmes origines que le CORS, sinon un front séparé reçoit une
  // politique qui bloque ses propres appels.
  //
  // CORS_ORIGIN accepte plusieurs origines séparées par des virgules. Elles
  // sont normalisées (espaces et slash final retirés) : `https://app.example.com/`
  // ne matcherait jamais l'en-tête `Origin` d'un navigateur, qui n'a pas de
  // slash final. Les entrées vides sont ignorées.
  const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  // Trust exactly ONE reverse proxy (Railway edge). With trust proxy = 1,
  // Express reads the client address from X-Forwarded-For instead of the
  // proxy's address, so each client gets its own 300/15 min quota. Never set
  // this to `true`: a client could forge X-Forwarded-For and rotate its quota.
  app.set('trust proxy', 1);

  // Logs structurés + compteurs HTTP. Monté EN PREMIER (après `trust proxy`)
  // pour que TOUTE requête — y compris les 401/404/500 produits plus bas — soit
  // comptée, reçoive un `X-Request-Id`, et apparaisse dans `/api/health/ops`.
  // Le `userId` est lu au `finish`, donc après l'authentification : aucun ordre
  // de montage particulier n'est requis pour l'obtenir.
  app.use(structuredRequestLogger);

  // Security headers — F0.2 : la CSP était explicitement désactivée. Elle est
  // maintenant active. `dist/` est servi par cette même app : la politique vaut
  // donc aussi pour l'interface, pas seulement pour les réponses JSON.
  //   - script-src 'self' : aucun script inline/eval (build Vite = fichiers) ;
  //   - style-src 'unsafe-inline' : React pose des styles inline (barres de
  //     progression, thèmes) et Tailwind en produit ; sans cette autorisation
  //     l'UI casse silencieusement ;
  //   - connect-src : l'origine de l'API (same-origin) + les origines CORS
  //     autorisées pour les déploiements front séparés (Cloudflare Pages → Railway) ;
  //   - upgrade-insecure-requests est désactivé : il transformerait les appels
  //     http://localhost en https:// en développement local, sans TLS.
  const cspConnect = ["'self'", ...allowedOrigins];
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
        // Notes vocales : le <audio> reçoit un object URL local (blob:) issu
        // d'un fetch authentifié, jamais une URL publique de l'API.
        mediaSrc: ["'self'", 'blob:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: cspConnect,
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: null,
      },
    },
    crossOriginEmbedderPolicy: false,
  }));

// Logging
//
// Volet 2 du correctif jeton-de-flux : le jeton court du SSE transite dans le
// query string (?t=) parce qu'EventSource ne permet pas d'en-tête Authorization.
// morgan('short') journaliserait donc ce jeton en clair à CHAQUE connexion temps
// réel, et la ligne resterait dans l'historique Railway. On masque la valeur des
// paramètres sensibles avant écriture : le log garde sa valeur d'exploitation,
// le secret n'y est plus écrit.
// Suite possible (hors périmètre, touche src/) : passer le jeton en en-tête et
// lire le SSE via fetch + ReadableStream, ce qui supprimerait ?t= de l'URL —
// le jeton ne transiterait plus jamais par un log, même hors morgan.
const SENSITIVE_QUERY_KEYS = new Set([
  't', 'token', 'access_token', 'accesstoken', 'jwt', 'authorization', 'code', 'secret', 'api_key', 'apikey',
]);

function redactSensitiveQuery(url: string): string {
  const qIndex = url.indexOf('?');
  if (qIndex === -1) return url;
  const path = url.slice(0, qIndex);
  const redacted = url
    .slice(qIndex + 1)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq === -1) return pair;
      const rawKey = pair.slice(0, eq);
      const rawValue = pair.slice(eq + 1);
      let key = rawKey;
      let value = rawValue;
      try {
        key = decodeURIComponent(rawKey);
        value = decodeURIComponent(rawValue);
      } catch {
        // clé/valeur illisible : on compare tel quel, sans faire échouer le log
      }
      const sensitive = SENSITIVE_QUERY_KEYS.has(key.trim().toLowerCase())
        // Filet de sécurité : tout paramètre dont la valeur a la forme d'un JWT
        // (trois segments base64url) est masqué, quel que soit son nom.
        || /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(value.trim());
      return sensitive ? `${rawKey}=[REDACTE]` : pair;
    })
    .join('&');
  return `${path}?${redacted}`;
}

morgan.token('url-redacted', (req) => redactSensitiveQuery((req as express.Request).originalUrl || req.url || ''));
// L'IP brute est une donnée personnelle : même en développement, morgan
// n'écrit que l'empreinte SHA-256 tronquée, identique à celle des logs JSON.
morgan.token('remote-addr-hashed', (req) => hashClientIp((req as express.Request).ip) ?? '-');

// En production, la ligne JSON structurée est la SEULE source de logs par
// requête : garder morgan en plus doublerait le volume et rendrait la
// corrélation ambiguë. On ne l'active donc qu'en développement explicite
// (`npm run dev:server`), jamais quand NODE_ENV est absent : Railway ne
// garantit pas cette variable, et un déploiement sans NODE_ENV ne doit pas
// produire deux lignes par requête.
const plainHttpLogs =
  process.env.NODE_ENV === 'development'
  || process.env.npm_lifecycle_event === 'dev:server';
if (plainHttpLogs) {
  app.use(morgan(
    ':remote-addr-hashed - :remote-user [:date[clf]] ":method :url-redacted HTTP/:http-version" :status :res[content-length] - :response-time ms',
  ));
}

// CORS
//
// Le front est hébergé sur Cloudflare Pages et l'API sur Railway : les appels sont donc
// cross-origin, et la politique d'origines ci-dessous reste la seule barrière
// (liste blanche CORS_ORIGIN). Les deux contextes sont couverts :
//   - développement : le proxy Vite (/api -> :3001) sert le front, les requêtes
//     sont same-origin et CORS n'intervient pas ; en accès direct
//     (VITE_API_URL), localhost:5173 est déjà dans la liste.
//   - production : Cloudflare Pages -> Railway, cross-origin, liste blanche d'origines.
// exposedHeaders ne dit rien de ce qu'une origine a le droit de demander : un
// en-tête exposé rend simplement visible au JavaScript un en-tête déjà envoyé.
// Rien n'est élargi ici, aucune protection n'est retirée.
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(null, false);
    }
  },
  credentials: true,
  // Content-Disposition : sans lui, un navigateur en cross-origin masque
  // l'en-tête au JS, et src/lib/api.ts ne peut pas lire le nom de fichier des
  // exports (opt-out, audit, prospects) — il retombe alors sur un nom forgé
  // localement. Ces exports sont des preuves de conformité RGPD : le nom de
  // fichier doit venir du serveur.
  // X-Import-Errors-Truncated : l'UI d'import (P4.1) signale que le rapport
  // d'erreurs CSV a été coupé à 100 lignes, sans relire tout le job.
  // X-Queue-Reason : explique un 204 de `/queue/next` (quota, distribution
  // manuelle, file vide). Sans exposition CORS, le front Cloudflare ne pouvait pas
  // lire l'en-tête depuis l'API Railway et affichait toujours « file vide ».
  // X-Request-Id : identifiant de corrélation posé par les logs structurés,
  // lisible par le front pour le joindre à un signalement d'incident.
  exposedHeaders: [
    'Content-Disposition',
    'X-Import-Errors-Truncated',
    'X-Queue-Reason',
    'Retry-After',
    'X-Request-Id',
  ],
}));

// Rate limiting — quotas, clés et messages sont définis dans
// middleware/rateLimit.ts (UN seul endroit à ajuster) :
//   - globalLimiter : 900 / 15 min par IP + session, sur `/api` HORS login,
//     health, SSE et pré-vols CORS ;
//   - loginLimiter  : 20 / 15 min, clé IP + email en minuscules.
// ORDRE : `express.json()` d'abord (la clé du login contient l'email), puis
// le limiteur de connexion. Le quota global est monté plus bas, APRÈS
// `globalApiAuth`, pour que sa clé porte l'utilisateur authentifié. Le statique
// et le catch-all SPA ne passent pas par le quota global.
app.use(express.json({ limit: '1mb' }));
app.use('/api/auth/login', loginLimiter);

// Health check (routes publiques par construction).
// `/api/health` garde son contrat historique ; `/api/health/live` et
// `/api/health/ready` ajoutent liveness/readiness sans donnée métier.
// Monté AVANT `globalApiAuth` : les sondes de plateforme ne peuvent pas
// dépendre d'un jeton, et une base en échec ne doit pas transformer la
// liveness en 401.
app.use('/api', healthRoutes);

// F0.2 — protection GLOBALE de /api, AVANT tous les routeurs.
// Comportement par défaut : refus 401 sans jeton. Les seules exceptions sont
// listées et justifiées dans middleware/globalAuth.ts (health, login, devis
// public /api/q/:token, SSE /api/stream). Une route ajoutée demain est donc
// protégée sans qu'on ait à y penser — l'oubli devient impossible.
app.use('/api', globalApiAuth);

// Le quota global vient APRÈS l'authentification : sa clé peut ainsi utiliser
// `userId` (stable, non forgeable) plutôt que la seule IP. Sans cela, tous les
// postes d'un même bureau partageaient 300 requêtes / 15 min, et la console
// Formation V2 tombait en 429 sur huit sections à la fois.
app.use('/api', globalLimiter);

// API routes
app.use('/api/public/recruitment', recruitmentPublicRouter);
// Libre-service « mot de passe oublié » : DEUX routes publiques exactes
// (`/password/forgot`, `/password/reset`) déclarées dans
// middleware/globalAuth.ts. Monté avant `authRoutes` pour que ces chemins ne
// traversent aucun middleware du routeur d'authentification. Le routeur MFA
// (`/mfa/*`) reste monté DANS `authRoutes` (router.use(authMfaRoutes)) et ses
// portes « bootstrap » sont gérées par middleware/auth.ts, jamais par la liste
// publique globale.
app.use('/api/auth', passwordResetRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/recruitment', recruitmentAgentRouter);
app.use('/api/admin/recruitment', recruitmentAdminRouter);
app.use('/api/contacts', contactsRoutes);
app.use('/api/portfolio', portfolioRoutes);
app.use('/api/onboarding', onboardingRoutes);
app.use('/api/calls', callsRoutes);
app.use('/api/deals', dealsRoutes);
app.use('/api/referrals', referralsRoutes);
app.use('/api/dashboard', dashboardRoutes);
// Additive reporting routes. Kept on a separate router so the existing
// contracts the mobile PWA depends on stay untouched.
app.use('/api/dashboard', dashboardKpiRoutes);
// Answers 404 for every path unless DEV_SEED_TOKEN is set, which is not the case
// in a normal deployment.
app.use('/api/dev', devSeedRoutes);
app.use('/api/import', importRoutes);
// Flux temps réel : SSE sur /api/stream, repli polling sur /api/activity.
app.use('/api', streamRoutes);
// Contrat de métriques prospects (E0.2) : une seule source pour le
// portefeuille, le pipeline et les exclusions (terminal/DNC/téléphone).
// Monté avant le 404 JSON, comme tous les routeurs /api.
app.use('/api/metrics', metricsRoutes);
// Poste de commandement admin (équipe live, alertes).
app.use('/api', adminRoutes);
// Répartition des prospects par agent et par ville : lecture seule, admin
// uniquement. Le routeur porte lui-même `authMiddleware + requireAdmin`.
app.use('/api/admin', adminDistributionRoutes);
// Cockpit d'observabilité admin (santé DB/bus/workers/file/imports/SSE).
// La route porte elle-même `authMiddleware + requireAdmin` : le montage après
// `globalApiAuth` est une seconde barrière, pas la seule.
app.use('/api', observabilityRoutes);
// Espace du rep : « Ma journée », présence, rendez-vous, objectif.
app.use('/api/me/prospecting-sessions', prospectingSessionsRoutes);
app.use('/api/me', meRoutes);
// Boucle de communication : demandes, briefs, notifications, digest.
app.use('/api', loopRoutes);
// Démonstrations produit (0058) : demande rep → préparation admin → prête.
// La route porte les contrôles d'accès prospect ; le service est le seul
// exécuteur des transitions.
app.use('/api/demos', demosRoutes);
// Pilotage & qualité : console données, prévisionnel, conformité, rétention.
app.use('/api', qualityRoutes);
// V2.3 D16/D17 — tests candidats (admin) : lot de prospects, décision manuelle.
app.use('/api/admin/candidate-tests', candidateTestsRoutes);
// V2.3 D20/D21 — état des modules après-vente/production et commissions.
app.use('/api/admin/modules', modulesRoutes);
// V2.3 D20/P07 — dossiers de production et workflow validé.
app.use('/api/admin/production', productionRoutes);
// P06 — catalogue d'offres (lecture agent, écriture admin).
app.use('/api/offers', offersRoutes);
// P03 — encaissements saisis puis vérifiés manuellement.
app.use('/api/admin/payments', paymentsRoutes);
// D15/P10 — espace manager strictement scopé département + pays.
app.use('/api/manager', managerRoutes);
// Terrain : bootstrap hors-ligne, argumentaires, agenda, devis partageables.
app.use('/api', fieldRoutes);
// Rendez-vous / notes internes / objectifs (P2) — montés sur /api pour les
// chemins /api/contacts/:id/... cohérents avec le reste.
app.use('/api', contactExtrasRoutes);
// File de travail serveur (P1.1) : campagnes, claims atomiques, quotas.
// Les agents tirent leurs fiches via /api/queue/next ; un admin gère les
// campagnes sous /api/queue/campaigns. Aucun état de file côté client.
app.use('/api/queue', queueRoutes);
// Chat interne (P2.1) : canaux, messages, mentions, curseurs de lecture.
app.use('/api/chat', chatRoutes);
// Administration du chat (V2 lot 4) : canaux de travail custom et métadonnées
// des messages directs. Le routeur porte `requireRole('admin')` lui-même ; un
// agent reçoit 403 même en connaissant l'URL.
app.use('/api/admin/chat', adminChatRouter);
// Conversion par campagne (P3.1) : admin uniquement. Les objectifs personnels
// restent sur /api/me/target — aucune donnée financière globale côté agent.
app.use('/api/admin/conversion', conversionRoutes);
// Coaching 1.0 (P3.3) : revues d'appels. `/calls` et les écritures sont
// admin ; un agent ne reçoit que SES revues publiées (filtre appliqué dans le
// service, pas dans le routeur).
app.use('/api/coaching', coachingRoutes);
// Conformité par prospect (RGPD) : export JSON et anonymisation irréversible.
// Admin uniquement, posé par le routeur lui-même. `optouts.csv` reste dans
// qualityRoutes (`/api/admin/compliance/optouts.csv`), non revendiqué ici.
app.use('/api/admin/compliance', complianceRoutes);
// Académie de formation (V2 lot 2) : le parcours de l'agent (catalogue,
// progression, quiz, jeux de rôle) et la console de l'encadrant.
// Le routeur agent est posé sous /api/training ; le routeur admin est posé
// sous /api/admin/training et porte `requireAdmin` LUI-MÊME : un agent qui
// appelle /api/admin/training/overview reçoit 403.
//
// FORMATION V2 (multi-locale) : contrats ADDITIFS. Les routeurs V2 sont
// montés AVANT les routeurs legacy pour que `/api/training/v2/...` ne traverse
// pas d'éventuels middlewares spécifiques ; les routes legacy, elles, restent
// strictement inchangées (l'UI actuelle continue de les utiliser).
app.use('/api/training/v2', trainingV2Routes);
app.use('/api/admin/training/v2', adminTrainingV2Routes);
app.use('/api/training', trainingRoutes);
app.use('/api/admin/training', adminTrainingRoutes);
// Manager (barrières 4 et 5) : approbation nominative + qualification de
// langue. Monté AVANT `/api/manager` pour que `/training/...` ne dépende pas
// des routes existantes. Le scope est vérifié par le service.
app.use('/api/manager/training', managerTrainingV2Routes);

// JSON 404 for unknown API routes — DOIT rester ici, c'est-à-dire APRÈS le
// montage de TOUS les routeurs ci-dessus et AVANT le repli SPA `app.get('*')`.
//
// Pourquoi l'ordre est un invariant de correction, pas un détail de style :
// Express teste les handlers dans l'ordre d'enregistrement et s'arrête au
// premier qui répond. Enregistré dans l'autre sens, ce 404 était du code
// mort pour les GET : le catch-all SPA, plus haut dans la pile, répondait
// `200 text/html` (index.html) à TOUTE route /api inconnue, et le client ne
// pouvait plus distinguer « endpoint absent » d'une réponse valide. Seul un
// POST/PUT/DELETE, que `app.get('*')` ne capte pas, atteignait réellement ce
// bloc — d'où un comportement asymétrique et trompeur exactement sur les GET,
// ceux qu'utilisent le front et les sondes de monitoring.
//
// Les deux bornes qui rendent ce placement correct :
//   - APRÈS les `app.use('/api/...')` : un `app.use('/api', …)` répond pour
//     TOUT ce qui arrive sous /api. Remonté plus haut, il court-circuiterait
//     les routes existantes (`/api/health`, `/api/q/:token`, les SSE, …) et
//     l'API ne répondrait plus du tout.
//   - AVANT `express.static` et le catch-all : `dist/` ne contient aucun
//     dossier `api/` (les assets sont servis sous `/assets/...`), donc aucune
//     ressource statique n'est masquée par ce bloc, et aucune route /api ne
//     peut plus fuir vers index.html.
//
// Le repli SPA reste le DERNIER filet pour tout ce qui n'est pas sous /api :
// une route front inconnue (/pipeline, /contacts, un lien périmé…) rend toujours
// l'application, sinon le navigateur afficherait une page blanche.
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Route introuvable' });
});

// Serve frontend (same-origin mode; when the frontend is hosted separately
// e.g. Cloudflare Pages, dist/ simply isn't present and the API runs standalone)
const distPath = path.join(__dirname, '../dist');
if (fs.existsSync(distPath)) {
  // Long-cache hashed assets, but never index.html / offline.html / manifest.
  app.use(express.static(distPath, {
    index: false,
    maxAge: '1y',
    immutable: true,
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html') || filePath.endsWith('.json')) {
        res.setHeader('Cache-Control', 'no-store');
      }
    },
  }));
  app.get('*', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(distPath, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.json({ status: 'ok', service: 'crm-api' });
  });
}

// Global error handler (must be last)
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Erreur serveur interne' });
});

  return app;
}

/**
 * Application partagée : le serveur la démarre, les tests d'intégration
 * l'importent directement (avec une base PGlite mockée) sans ouvrir de port.
 */
export const app = createApp();
export default app;

// Process guards: exit so the platform restarts from a clean state.
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
  process.exit(1);
});

async function start() {
  await dbReady;
  const server = app.listen(PORT, () => {
    console.log(`🚀 CRM Server running on http://localhost:${PORT}`);
  });

  /**
   * Workers P3 (mono-instance assumée, cf. §7.6 du cahier des charges) :
   * outbox e-mail, rappels de rendez-vous, digest quotidien. Chaque tick est
   * encapsulé : un job qui échoue ne peut pas tomber l'API.
   */
  let lastOutboxDrain = 0;
  let lastSweep = 0;
  let lastRetentionSweep = 0;
  const worker = setInterval(() => {
    const now = Date.now();
    void (async () => {
      if (now - lastOutboxDrain > 5 * 60_000) {
        lastOutboxDrain = now;
        try { await drainOutbox(); } catch (err: any) { console.error('worker outbox:', err?.message ?? err); }
      }
      if (now - lastSweep > 5 * 60_000) {
        lastSweep = now;
        try { await maybeRemindMeetings(); } catch (err: any) { console.error('worker rappels:', err?.message ?? err); }
        try { await maybeQueueDailyDigest(); } catch (err: any) { console.error('worker digest:', err?.message ?? err); }
      }
      // Conservation recrutement : une fois par 24 h, sans attendre une purge
      // manuelle. La promesse faite aux recrues est de 12 mois maximum.
      if (now - lastRetentionSweep > 24 * 3_600_000) {
        lastRetentionSweep = now;
        try {
          const recruitmentDeleted = await purgeRecruitmentRetention();
          if (recruitmentDeleted > 0) {
            await audit({
              entity: 'retention',
              action: 'auto_purge',
              before: { recruitmentDays: RECRUITMENT_RETENTION_DAYS },
              after: { recruitmentDeleted, at: new Date().toISOString() },
            });
          }
        } catch (err: any) {
          console.error('worker retention:', err?.message ?? err);
        }
      }
    })();
  }, 60_000);
  worker.unref?.();

  // Worker de file (P1.1) : expires les claims toutes les 60 s pour qu'une
  // fiche abandonnée (téléphone fermé, agent parti) redevienne disponible.
  // Encapsulé dans le module worker : un échec de balayage est loggé et ne
  // peut pas tomber l'API.
  startQueueWorker({
    logger: (message, detail) => {
      if (detail === undefined) console.log(message);
      else console.error(message, detail);
    },
  });

  const shutdown = async () => {
    console.log('Shutting down...');
    stopQueueWorker();
    server.close(async () => {
      // Le bus événementiel s'arrête AVANT `pool.end()` : son client LISTEN est
      // une connexion pg DÉDIÉE (hors pool applicatif), donc `pool.end()` ne la
      // ferme pas. Fermer dans l'autre ordre laisserait un socket ouvert et le
      // process ne sortirait pas proprement avant le délai de 10 s.
      try {
        await stopEventBus();
      } catch (err: any) {
        console.error('stopEventBus:', err?.message ?? err);
      }
      await pool.end();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  // Bus d'événements inter-instance (P6) : appelé ICI, après `app.listen` et
  // après l'enregistrement de SIGTERM/SIGINT, et NON attendu.
  //   - un `connect()` lent (LISTEN, timeout 10 s) ne retarde ni l'ouverture
  //     du port ni le câblage de l'arrêt : rien n'est `await`é avant l'écoute ;
  //   - l'API sert le temps réel AVANT que le bus soit prêt. Les trous de ce
  //     démarrage-là sont rattrapés par le rejeu `Last-Event-ID` / `?cursor=`
  //     déjà en place dans routes/stream.ts ;
  //   - `initEventBus` ne lève jamais et reste un NO-OP silencieux sans
  //     `EVENT_BUS=pg` : le mode mémoire par défaut est préservé à l'identique.
  // Le try/catch est une ceinture : une rejection ici deviendrait un
  // `unhandledRejection` et le garde-fau du dessus tuerait l'API.
  void (async () => {
    try {
      await initEventBus(pool);
    } catch (err: any) {
      console.error("Bus d'événements non démarré (l'API reste en bus mémoire) :", err?.message ?? err);
    }
  })();
}

// NODE_ENV=test : Vitest importe l'application pour l'exercer avec PGlite.
// Aucun port n'est ouvert et aucun worker de fond ne démarre.
if (process.env.NODE_ENV !== 'test') {
  start().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
