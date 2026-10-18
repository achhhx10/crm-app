import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import authRoutes from './routes/auth.js';
import contactsRoutes from './routes/contacts.js';
import callsRoutes from './routes/calls.js';
import dealsRoutes from './routes/deals.js';
import referralsRoutes from './routes/referrals.js';
import dashboardRoutes from './routes/dashboard.js';
import dashboardKpiRoutes from './routes/dashboardKpis.js';
import devSeedRoutes from './routes/devSeed.js';
import importRoutes from './routes/import.js';
import streamRoutes from './routes/stream.js';
import adminRoutes from './routes/admin.js';
import meRoutes from './routes/me.js';
import contactExtrasRoutes from './routes/contactExtras.js';
import loopRoutes from './routes/loop.js';
import qualityRoutes from './routes/quality.js';
import fieldRoutes from './routes/field.js';
import { drainOutbox, maybeQueueDailyDigest, maybeRemindMeetings } from './utils/digest.js';
import { initEventBus, stopEventBus } from './utils/events.js';
import { globalLimiter, loginLimiter } from './middleware/rateLimit.js';
import { dbReady, pool } from './db/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3001;

// Trust the platform reverse proxy (Railway) so req.ip / rate limits are correct.
app.set('trust proxy', 1);

// Security headers
app.use(helmet({
  contentSecurityPolicy: false,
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
app.use(morgan(
  ':remote-addr - :remote-user [:date[clf]] ":method :url-redacted HTTP/:http-version" :status :res[content-length] - :response-time ms',
));

// CORS
//
// Le front est hébergé sur Vercel et l'API sur Railway : les appels sont donc
// cross-origin, et la politique d'origines ci-dessous reste la seule barrière
// (liste blanche CORS_ORIGIN). Les deux contextes sont couverts :
//   - développement : le proxy Vite (/api -> :3001) sert le front, les requêtes
//     sont same-origin et CORS n'intervient pas ; en accès direct
//     (VITE_API_URL), localhost:5173 est déjà dans la liste.
//   - production : Vercel -> Railway, cross-origin, liste blanche d'origines.
// exposedHeaders ne dit rien de ce qu'une origine a le droit de demander : un
// en-tête exposé rend simplement visible au JavaScript un en-tête déjà envoyé.
// Rien n'est élargi ici, aucune protection n'est retirée.
const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5173').split(',').map(s => s.trim());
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
  exposedHeaders: ['Content-Disposition'],
}));

// Rate limiting — quotas, clés et messages sont définis dans
// middleware/rateLimit.ts (UN seul endroit à ajuster). Migration sans changement :
//   - globalLimiter : 300 / 15 min / IP, sur toutes les routes ;
//   - loginLimiter  : 20 / 15 min, clé IP + email en minuscules.
// L'ORDRE D'APPLICATION est inchangé et VOLONTAIRE, il est_NE PAS_ de le
// bouger : les deux limiteurs passent avant `express.json()`, donc après
// `app.set('trust proxy', 1)` — sans lui `req.ip` vaut l'adresse du proxy et
// toutes les clés s'effondrent sur une seule IP. Et `loginLimiter` doit voir
// le CORPS de la requête : sa clé contient l'email, il est donc monté avant
// le parseur JSON (après, `req.body` serait vide et la clé se réduirait à l'IP,
// verrouillant tout un bureau sur 20 tentatives).
app.use(globalLimiter);
app.use('/api/auth/login', loginLimiter);

app.use(express.json({ limit: '1mb' }));

// Health check (before auth middleware)
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', uptime: Math.floor(process.uptime()), version: '1.1.1' });
});

// API routes
app.use('/api/auth', authRoutes);
app.use('/api/contacts', contactsRoutes);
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
// Poste de commandement admin (équipe live, alertes).
app.use('/api', adminRoutes);
// Espace du rep : « Ma journée », présence, rendez-vous, objectif.
app.use('/api/me', meRoutes);
// Boucle de communication : demandes, briefs, notifications, digest.
app.use('/api', loopRoutes);
// Pilotage & qualité : console données, prévisionnel, conformité, rétention.
app.use('/api', qualityRoutes);
// Terrain : bootstrap hors-ligne, argumentaires, agenda, devis partageables.
app.use('/api', fieldRoutes);
// Rendez-vous / notes internes / objectifs (P2) — montés sur /api pour les
// chemins /api/contacts/:id/... cohérents avec le reste.
app.use('/api', contactExtrasRoutes);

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
// e.g. Vercel, dist/ simply isn't present and the API runs standalone)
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
    })();
  }, 60_000);
  worker.unref?.();

  const shutdown = async () => {
    console.log('Shutting down...');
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

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
