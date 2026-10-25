#!/usr/bin/env node
/**
 * Gate « charge temps réel » : prouve que le serveur tient un poste de
 * commandement + plusieurs commerciaux en terrain, tous connectés en même temps
 * sur le flux SSE. Aucun test de charge n'existait : verify-realtime.mjs prouve
 * que l'événement ARRIVE, pas qu'il arrive à 200 clients d'un coup.
 *
 * Ce que le script mesure :
 *   1. l'ouverture de N clients SSE SIMULTANÉS sur GET /api/stream (un seul
 *      jeton court réutilisé — voir « budget », plus bas) ;
 *   2. le temps de connexion du N-ième client (montée complète du mur) ;
 *   3. la latence « action commerciale → événement reçu par chaque client »,
 *      en p50 / p95 / max, sur CHARGE_ROUNDS événements réels ;
 *   4. la mémoire du processus serveur, si elle est mesurable sans surcoût
 *      (CHARGE_SERVER_PID, ou détection auto sur une cible locale).
 *
 * Puis il applique des SEUILS EXPLICITES et sort en code non nul si l'un est
 * dépassé : 0 = vert, 1 = seuil de charge dépassé, 2 = exécution INVALIDE
 * (serveur injoignable, rate-limiter, budget insuffisant) — dans ce dernier cas
 * les chiffres ne mesurent rien et le script le dit au lieu d'annoncer un
 * échec de performance.
 *
 * ---------------------------------------------------------------------------
 * ⚠️ BUDGET DU RATE-LIMITER — à lire avant de lancer
 * ---------------------------------------------------------------------------
 * Le limiteur global du serveur est de 300 requêtes / 15 min / IP et il
 * s'applique à TOUTES les routes, `/api/stream` comprise. Chaque connexion SSE
 * est une requête : 200 clients = 200 d'un coup, soit les deux tiers du budget
 * de l'IP. Conséquences intégrées au script :
 *
 *   a) UN SEUL jeton de flux est Rafraîchi puis RÉUTILISÉ pour les N clients.
 *      Rafraîchir 200 fois le jeton coûterait 200 requêtes de plus : le test
 *      s'auto-limiterait et échouerait pour une raison étrangère à ce qu'il
 *      mesure. (Un test de charge qui échoue parce qu'il s'est auto-limité ne
 *      vaut rien — d'où le contrôle de budget avant la montée.)
 *   b) Le budget nécessaire est lu dans l'en-tête `ratelimit-remaining` AVANT
 *      la montée. S'il est insuffisant, le script s'arrête en explicitant le
 *      motif au lieu de se faire couper en plein.
 *   c) Tout 429 rencontré pendant la montée est compté et REMONTÉ : le verdict
 *      devient « exécution invalide », jamais « le serveur est trop lent ».
 *   d) À lancer SEUL, jamais en parallèle d'un autre gate ni d'un smoke : tout
 *      ce qui partage l'IP consomme le même budget de 300.
 *   e) Les 200 connexions restent ouvertes pendant la mesure : le budget ne se
 *      recharge pas à la fermeture. Après une exécution complète, attendre le
 *      renouvellement de la fenêtre (15 min) ou faire tourner depuis une autre
 *      IP avant de relancer un autre gate.
 *
 * ---------------------------------------------------------------------------
 * Usage
 * ---------------------------------------------------------------------------
 *   # Fumée en développement (10 clients) — mode réduit
 *   CRM_EMAIL=... CRM_PASSWORD=... CHARGE_CLIENTS=10 \
 *     API_URL=http://localhost:3007/api node scripts/verify-load.mjs
 *
 *   # Exécution complète (200 clients) — seule, sur un serveur qui vient de
 *   # démarrer (fenêtre de rate-limit fraîche)
 *   CRM_EMAIL=... CRM_PASSWORD=... node scripts/verify-load.mjs
 *
 *   # Ciber explicitement la production (déconseillé hors fenêtre prévue) :
 *   # il faut poser API_URL sur l'URL publique ET lever le verrou anti-
 *   # accident avec CHARGE_ALLOW_REMOTE=1. L'IP de la machine consommera alors
 *   # le budget de 300/15 min DE L'IP DE SORTIE DU POSTE, pas celui d'un
 *   # utilisateur : vérifier au préalable que rien d'autre ne partage cette IP.
 *   # La mémoire serveur n'est pas mesurable à distance (ni `ps` ni /proc sur la
 *   # machine cible) : cette ligne sera « non mesurée », jamais un échec.
 *   API_URL=https://crm.example.com/api CHARGE_ALLOW_REMOTE=1 \
 *     CHARGE_CLIENTS=200 node scripts/verify-load.mjs
 *
 * Variables d'environnement :
 *   API_URL                  base de l'API, défaut http://localhost:3001/api
 *   CRM_EMAIL/CRM_PASSWORD   compte utilisé pour la session et le jeton de flux
 *   CHARGE_CLIENTS           clients SSE simultanés (défaut 200)
 *   CHARGE_RAMP              connexions ouvertes en parallèle (défaut 25)
 *   CHARGE_ROUNDS            événements mesurés (défaut 3)
 *   CHARGE_MAX_CONNEXION_MS  seuil « N-ième client connecté » (défaut 10 000)
 *   CHARGE_MAX_P95_MS        seuil de latence p95 (défaut 1 000)
 *   CHARGE_MAX_LATENCE_MS    seuil de latence max (défaut 3 000)
 *   CHARGE_MAX_RSS_MO        seuil de delta mémoire serveur (défaut 256)
 *   CHARGE_SERVER_PID        PID à mesurer (sinon auto-détecté en local)
 *   CHARGE_ALLOW_REMOTE      1 pour autoriser une cible non locale
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';

const API = (process.env.API_URL || 'http://localhost:3001/api').replace(/\/$/, '');
const ADMIN = { email: process.env.CRM_EMAIL || 'admin@crm.com', password: process.env.CRM_PASSWORD || 'admin123' };

const CLIENTS = Math.max(1, Number(process.env.CHARGE_CLIENTS || 200));
const RAMPE = Math.max(1, Number(process.env.CHARGE_RAMP || 25));
const RONDES = Math.max(1, Number(process.env.CHARGE_ROUNDS || 3));
const SEUIL_CONNEXION_MS = Number(process.env.CHARGE_MAX_CONNEXION_MS || 10_000);
const SEUIL_P95_MS = Number(process.env.CHARGE_MAX_P95_MS || 1_000);
const SEUIL_MAX_MS = Number(process.env.CHARGE_MAX_LATENCE_MS || 3_000);
const SEUIL_RSS_MO = Number(process.env.CHARGE_MAX_RSS_MO || 256);
const AUTORISE_DISTANT = process.env.CHARGE_ALLOW_REMOTE === '1';

// Le temps d'attente d'une réception est toujours supérieur au seuil max :
// sinon le gate pourrait « rater » un événement simplement parce qu'il a rendu
// la main trop tôt.
const ATTENTE_MS = Math.max(SEUIL_MAX_MS * 2, 5_000);

// Délai de grâce AVANT de photographier l'état « pret » des clients.
//
// `ouvrirClient` marque `ouvert = true` dès la réception des EN-TÊTES, puis
// lance la lecture du corps en « fire-and-forget » : c'est cette boucle, plus
// tard, qui ingère l'événement « ready » et pose `pret`. Photographier `pret`
// dans le même tick que la fin de la montée est donc une course : en local le
// corps arrive dans la même tick et ça passe ; sur une cible distante (~500 ms
// d'aller-retour) le dernier client connecté n'a pas encore ingéré son `ready`
// et le gate tombe à N-1 alors que tout est Healthy — un échec de harnais, pas
// de serveur (200 sockets ouvertes, 0 erreur, réceptions complètes ensuite).
//
// DURÉE — 750 ms. Elle doit couvrir le trajet du premier chunk de corps, soit
// un aller-retour réseau, PLUS la marge de gigue sous 200 sockets simultanées.
// Un aller-retour mesuré en production vaut ~500 ms : 750 ms = 1,5 aller-retour,
// assez pour absorber la gigue sans devenir un timeout en soi. On s'arrête
// volontairement sous le seuil p95 du test (1 000 ms) : si un `ready` met plus
// de 750 ms à arriver, il faut le voir, pas le masquer. Coût : 12 % du budget
// d'attente d'une ronde (ATTENTE_MS = 6 000 ms), aucune requête consommée, et
// AUCUN effet sur la mesure de montée — `M.montee` est calculé AVANT cet
// attente, donc le « temps de connexion du N-ième client » reste exact.
const DELAI_PRET_MS = 750;

const results = [];
const ok = (label, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '  ✓' : '  ✗'} ${label}${cond ? (detail ? ` — ${detail}` : '') : ` — ${detail || 'échec'}`}`);
};
const note = (label, detail = '') => console.log(`    ${label}${detail ? ` — ${detail}` : ''}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ms = (v) => (v === null || v === undefined || Number.isNaN(v) ? '—' : `${Math.round(v)} ms`);
/** `v` est en Mo. */
const mo = (v) => (v === null || v === undefined || Number.isNaN(v) ? '—' : `${v.toFixed(1)} Mo`);

/** Codes de sortie : 2 = exécution invalide (rien n'a été mesuré de valable). */
const SORTIE = { VERT: 0, SEUIL: 1, INVALIDE: 2 };
let codeSortie = SORTIE.SEUIL;
const invalide = (motif) => { codeSortie = SORTIE.INVALIDE; return new Error(motif); };

// Mesures published by main() for the final summary.
const M = { montee: null, p50: null, p95: null, max: null, f95: null, fmax: null, ventil: {}, recus: 0, attendus: 0, ouverts: 0, requetes: 0, plafond: null, reste: null, rss: null };
let sessionToken = null;
const idsCrees = [];

// ---------------------------------------------------------------------------
// Garde-fou de réponse (même famille que verify-realtime.mjs)
// ---------------------------------------------------------------------------
// Une gate ne doit pas pouvoir passer sur une erreur : réseau mort, 500, ou
// 200 text/html (fallback SPA). Ici le piège serait pire qu'ailleurs — un
// `catch(() => null)` sur la connexion SSE transformerait un serveur éteint en
// « 200 clients connectés et latence 0 ms ».
const JSON_CT = 'application/json';

async function req(token, method, path, body, timeoutMs = 20_000) {
  try {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* pas du JSON */ }
    const rl = (nom) => {
      // express-rate-limit v8 + standardHeaders → `ratelimit-*`.
      const v = res.headers.get(`ratelimit-${nom}`) ?? res.headers.get(`x-ratelimit-${nom}`);
      const n = v === null ? null : Number(v);
      return Number.isFinite(n) ? n : null;
    };
    return {
      status: res.status, json, text, contentType: res.headers.get('content-type') || '',
      limite: rl('limit'), restant: rl('remaining'), reset: rl('reset'),
      networkError: null,
    };
  } catch (err) {
    return { status: 0, json: null, text: '', contentType: '', limite: null, restant: null, reset: null, networkError: err?.message || String(err) };
  }
}

function checkResponse(r, { status = 200, shape = null } = {}) {
  if (!r) return { ok: false, payload: null, why: 'aucune réponse' };
  if (r.networkError) return { ok: false, payload: null, why: `réseau indisponible (${r.networkError})` };
  if (r.status !== status) return { ok: false, payload: null, why: `HTTP ${r.status} au lieu de ${status} · ${String(r.text).replace(/\s+/g, ' ').slice(0, 100)}` };
  if (!(r.contentType || '').toLowerCase().includes(JSON_CT)) return { ok: false, payload: null, why: `content-type « ${r.contentType || 'absent'} » au lieu de ${JSON_CT}` };
  if (r.json === null || r.json === undefined) return { ok: false, payload: null, why: 'corps illisible en JSON' };
  const bad = shape ? shape(r.json) : null;
  if (bad) return { ok: false, payload: null, why: `forme inattendue : ${bad}` };
  return { ok: true, payload: r.json, why: '' };
}

/** Auto-test du garde-fou : 0 requête réseau, mais il prouve qu'il morde. */
function gardeFouSelfTest() {
  const shape = (j) => (Array.isArray(j?.events) ? '' : 'events absent ou non tableau');
  const cas = [
    ['un 500', { status: 500, json: { error: 'Erreur serveur' }, text: '{}', contentType: JSON_CT }, { shape }, false],
    ['un 200 text/html (fallback SPA)', { status: 200, json: null, text: '<!doctype html>', contentType: 'text/html' }, {}, false],
    ['une coupure réseau', { status: 0, json: null, text: '', contentType: '', networkError: 'ECONNREFUSED' }, {}, false],
    ['un JSON conforme', { status: 200, json: { events: [] }, text: '{}', contentType: JSON_CT }, { shape }, true],
  ];
  for (const [label, res, spec, attendu] of cas) {
    const accepte = checkResponse(res, spec).ok;
    ok(`garde-fou : « ${label} » doit être ${attendu ? 'accepté' : 'rejeté'}`, accepte === attendu, `accepté=${accepte}`);
  }
}

// ---------------------------------------------------------------------------
// Flux SSE
// ---------------------------------------------------------------------------
const controllers = new Set();

/** Ferme tous les flux ouverts. Appelé en sortie, même sur exception. */
function fermerTous() {
  for (const ctrl of controllers) { try { ctrl.abort(); } catch { /* déjà fermé */ } }
  controllers.clear();
}

/**
 * Ouvre un client SSE et le lit en continu.
 * `onEvent(index, nomEvenement, charge)` est appelé pour chaque `data:`.
 * Résout dès que l'en-tête `text/event-stream` est arrivé (donc : connexion
 * établie et flux amorcé), rejette sinon.
 *
 * IMPORTANT — l'objet `client` est fourni par l'appelant et MUTÉ sur place,
 * jamais remplacé. La boucle de lecture démarre DÈS l'arrivée des en-têtes,
 * donc bien avant la résolution de cette promesse : si l'appelant échangeait
 * l'objet pendant ce temps, le premier événement reçu irait dans une Map
 * abandonnée et le client serait compté « n'a rien vu » — un échec de gate
 * qui n'aurait rien à voir avec le serveur.
 */
function ouvrirClient(client, token, onEvent) {
  const ctrl = new AbortController();
  controllers.add(ctrl);
  client.ctrl = ctrl;

  const t0 = performance.now();
  return fetch(`${API}/stream?t=${encodeURIComponent(token)}`, {
    signal: ctrl.signal,
    headers: { Accept: 'text/event-stream' },
  }).then((res) => {
    client.statut = res.status;
    if (!res.ok || !(res.headers.get('content-type') || '').includes('text/event-stream')) {
      // 429 = auto-limitation. Elle doit rester VISIBLE : c'est un motif
      // d'exécution invalide, pas une mesure de lenteur du serveur.
      controllers.delete(ctrl);
      return res.text().then((corps) => {
        throw new Error(res.status === 429
          ? `client #${client.index} refusé par le rate-limiter (HTTP 429) · ${corps.slice(0, 80)}`
          : `client #${client.index} : HTTP ${res.status} (${res.headers.get('content-type') || 'sans content-type'}) · ${corps.slice(0, 80)}`);
      });
    }
    client.ouvert = true;
    client.dureeMs = performance.now() - t0;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          let i;
          while ((i = buf.indexOf('\n\n')) !== -1) {
            const bloc = buf.slice(0, i);
            buf = buf.slice(i + 2);
            let nom = 'message';
            const data = [];
            for (const ligne of bloc.split('\n')) {
              if (ligne.startsWith(':')) continue;           // commentaire / ping
              else if (ligne.startsWith('event:')) nom = ligne.slice(6).trim();
              else if (ligne.startsWith('data:')) data.push(ligne.slice(5).replace(/^ /, ''));
            }
            if (!data.length) continue;
            let charge = null;
            try { charge = JSON.parse(data.join('\n')); } catch { /* ligne non JSON : ignorée */ }
            onEvent(client.index, nom, charge);
          }
        }
      } catch (err) {
        // Un abort est la fermeture normale (fin de test). Tout AUTRE motif —
        // un ReferenceError dans la boucle, un socket coupé — doit rester
        // VISIBLE : un `catch {}` muet faisait passer « le serveur n'a rien
        // envoyé » pour une boucle de lecture morte, et le gate échouait pour
        // une raison qui n'était pas celle qu'il mesure.
        if (err?.name !== 'AbortError') client.erreurLecture = err?.message || String(err);
      }
    })();

    return client;
  }).catch((err) => {
    controllers.delete(ctrl);
    if (err?.name === 'AbortError') throw err;
    client.erreur = err?.message || String(err);
    throw client.erreur;
  });
}

// ---------------------------------------------------------------------------
// Mémoire du processus serveur (aucune dépendance : /proc ou ps)
// ---------------------------------------------------------------------------
function execAsync(bin, args) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 5_000 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

const estLocal = (host) => ['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'].includes(host);

/** PID(s) du serveur qui tiennent le port d'écoute. null si non mesurable. */
async function pidsServeur() {
  if (process.env.CHARGE_SERVER_PID) {
    const p = Number(process.env.CHARGE_SERVER_PID);
    return Number.isInteger(p) && p > 0 ? [p] : null;
  }
  let url;
  try { url = new URL(API); } catch { return null; }
  if (!estLocal(url.hostname)) return null;           // on ne psort pas une prod
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const out = await execAsync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
  if (!out) return null;
  const pids = [...new Set(out.split('\n').map((l) => Number(l.trim())).filter((n) => Number.isInteger(n) && n > 0))];
  return pids.length ? pids : null;
}

/** RSS en Mo, ou null si la mesure n'est pas possible. */
async function rssMo(pids) {
  let total = 0;
  let mesure = false;
  for (const pid of pids) {
    // Linux : /proc (aucun processus enfant à lancer).
    try {
      const statut = await readFile(`/proc/${pid}/status`, 'utf8');
      const ligne = statut.split('\n').find((l) => l.startsWith('VmRSS:'));
      if (ligne) { total += Number(ligne.split(/\s+/)[1]) / 1024; mesure = true; continue; }
    } catch { /* pas de /proc : macOS */ }
    // macOS : ps -o rss= -p PID (Ko).
    const out = await execAsync('ps', ['-o', 'rss=', '-p', String(pid)]);
    const ko = out ? Number(out.trim()) : NaN;
    if (Number.isFinite(ko) && ko > 0) { total += ko / 1024; mesure = true; }
  }
  return mesure ? total : null;
}

// ---------------------------------------------------------------------------
// Statistiques
// ---------------------------------------------------------------------------
function centile(valeurs, p) {
  if (!valeurs.length) return null;
  const tri = [...valeurs].sort((a, b) => a - b);
  const rang = Math.ceil((p / 100) * tri.length) - 1;
  return tri[Math.min(Math.max(rang, 0), tri.length - 1)];
}

async function main() {
  // --- cible ---
  const cible = new URL(API);
  if (!estLocal(cible.hostname) && !AUTORISE_DISTANT) {
    throw invalide(`cible non locale « ${cible.hostname} » : ce test ouvre ${CLIENTS} flux d'un coup et consomme le budget de rate-limit de l'IP. Réflexe : viser localhost (défaut). Pour la poser malgré tout, ajouter CHARGE_ALLOW_REMOTE=1.`);
  }
  console.log(`  ↳ cible : ${API}${!estLocal(cible.hostname) ? '  ⚠️  HORS LOCAL (CHARGE_ALLOW_REMOTE=1)' : ''}`);
  console.log(`  ↳ charge : ${CLIENTS} clients SSE simultanés, montée par ${RAMPE}, ${RONDES} événement(s) mesuré(s)`);
  console.log(`  ↳ seuils : connexion ${CLIENTS}e ≤ ${SEUIL_CONNEXION_MS} ms · p95 ≤ ${SEUIL_P95_MS} ms · max ≤ ${SEUIL_MAX_MS} ms · ΔRSS ≤ ${SEUIL_RSS_MO} Mo`);

  // Budget nécessaire annoncé AVANT la première requête : health(1) +
  // login(1) + stream-token(1) + N connexions + create+archive par ronde.
  const requis = CLIENTS + 3 + RONDES * 2;
  M.requetes = requis;
  console.log(`  ↳ budget rate-limiter nécessaire : ~${requis} requêtes (plafond 300/15 min/IP) — LANCER SEUL`);

  gardeFouSelfTest();

  // --- prérequis : serveur vivant ---
  // `/api/health` est la seule route qui donne un budget de rate-limit FIABLE :
  // elle ne passe que par le limiteur global. La réponse de `/auth/login` est,
  // elle, réécrite par le limiteur de connexion (20/15 min, clé IP+email) —
  // lire `ratelimit-remaining` dessus donnerait le mauvais budget.
  const health = await req(null, 'GET', '/health', null, 8_000);
  const checkHealth = checkResponse(health, { shape: (j) => (j?.status === 'ok' ? '' : 'status ≠ ok') });
  ok('serveur joignable (/api/health)', checkHealth.ok, checkHealth.ok ? `uptime ${checkHealth.payload.uptime}s · v${checkHealth.payload.version}` : checkHealth.why);
  if (!checkHealth.ok) throw invalide('serveur injoignable ou non conforme : aucune mesure de charge n’est possible');

  M.plafond = health.limite;
  M.reste = health.restant;
  note('rate-limiter', health.limite ? `${health.restant}/${health.limite} requêtes restantes sur la fenêtre (renouvellement dans ${health.reset ?? '?'} s)` : 'en-têtes de quota illisibles (contrôle de budget sauté)');

  // --- session + UN SEUL jeton de flux, réutilisé par tous les clients ---
  const login = await req(null, 'POST', '/auth/login', ADMIN);
  const checkLogin = checkResponse(login, { shape: (j) => (j?.token ? '' : 'jeton absent') });
  ok('connexion admin', checkLogin.ok, checkLogin.ok ? `${checkLogin.payload.user?.email} (${checkLogin.payload.user?.role})` : checkLogin.why);
  if (!checkLogin.ok) throw invalide('connexion impossible : le test ne peut rien mesurer');
  sessionToken = checkLogin.payload.token;

  const st = await req(sessionToken, 'POST', '/auth/stream-token');
  const checkSt = checkResponse(st, { shape: (j) => (typeof j?.token === 'string' ? '' : 'jeton absent') });
  ok('jeton de flux obtenu (UN seul, réutilisé par tous les clients)', checkSt.ok,
    checkSt.ok ? `expiresIn=${checkSt.payload.expiresIn}s — un jeton par client coûterait ${CLIENTS} requêtes de plus` : checkSt.why);
  if (!checkSt.ok) throw invalide('jeton de flux indisponible : /api/stream n’est pas exerçable');
  const streamToken = checkSt.payload.token;

  // --- contrôle de budget AVANT la montée ---
  // Un test de charge qui échoue parce qu'il s'est auto-limité ne prouve rien :
  // mieux vaut refuser de tourner que de produire un verdict faux.
  if (M.reste !== null && M.plafond !== null) {
    const assez = M.reste >= requis;
    ok(`budget de rate-limiter suffisant (${M.reste} restants, ~${requis} nécessaires)`, assez,
      assez ? `marge ${M.reste - requis} requête(s)` : `INSUFFISANT d'environ ${requis - M.reste} — attends l’expiration de la fenêtre ou réduis CHARGE_CLIENTS`);
    if (!assez) throw invalide('budget de rate-limiter insuffisant : exécution volontairement interrompue (un 429 ici ne mesurerait aucune performance)');
  }

  // --- mémoire serveur : référence avant la montée ---
  const pids = await pidsServeur();
  const rssAvant = pids ? await rssMo(pids) : null;

  // --- montée des N clients SSE ---
  const clients = [];
  const refus429 = [];
  const erreurs = [];
  const recus = (index, nom, charge) => {
    const c = clients[index];
    if (!c) return;
    if (nom === 'ready') c.pret = true;
    if (nom === 'activity' && charge && typeof charge.summary === 'string') c.recus.set(charge.summary, performance.now());
  };

  console.log(`  ↳ montée : ${CLIENTS} flux ouverts sur GET /api/stream…`);
  const tRamp = performance.now();
  let suivant = 0;
  const ouvreur = async () => {
    for (;;) {
      const i = suivant++;
      if (i >= CLIENTS) return;
      // L'objet est créé ICI et muté par ouvrirClient : la référence vue par
      // la boucle de lecture est donc stable dès la première milliseconde.
      const c = { index: i, ctrl: null, ouvert: false, pret: false, statut: 0, erreur: null, dureeMs: 0, recus: new Map() };
      clients[i] = c;
      try {
        await ouvrirClient(c, streamToken, recus);
      } catch (err) {
        const msg = String(err);
        if (msg.includes('429')) refus429.push(msg);
        else erreurs.push(msg);
        c.erreur = msg;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(RAMPE, CLIENTS) }, ouvreur));
  M.montee = performance.now() - tRamp;

  // Délai de grâce (voir DELAI_PRET_MS) : laisse les boucles de lecture ingérer
  // l'événement « ready » du dernier client avant de compter. Placé ici, après
  // M.montee, pour ne pas gonfler la mesure de montée.
  await sleep(DELAI_PRET_MS);

  const ouverts = clients.filter((c) => c.ouvert);
  const prets = ouverts.filter((c) => c.pret);
  const durees = ouverts.map((c) => c.dureeMs).sort((a, b) => a - b);
  M.ouverts = ouverts.length;

  console.log('');
  ok(`${CLIENTS} clients SSE connectés`, ouverts.length === CLIENTS,
    `${ouverts.length}/${CLIENTS} ouverts · ${erreurs.length} erreur(s)${refus429.length ? ` · ${refus429.length} refusé(s) en 429` : ''}`);
  ok(`temps de connexion du ${CLIENTS}e client ≤ ${SEUIL_CONNEXION_MS} ms`, M.montee <= SEUIL_CONNEXION_MS,
    `${ms(M.montee)} (montée complète ; connexion unitaire p50 ${ms(centile(durees, 50))} / max ${ms(durees[durees.length - 1])})`);
  ok('flux amorcés par le serveur (événement « ready » reçu)', ouverts.length > 0 && prets.length === ouverts.length,
    `${prets.length}/${ouverts.length} — un socket ouvert sans « ready » ne prouve pas que le flux fonctionne`);
  if (erreurs.length) note('première erreur', erreurs[0]);
  if (refus429.length) note('premier refus 429', refus429[0]);
  const lusEnPanique = clients.filter((c) => c.erreurLecture);
  if (lusEnPanique.length) {
    ok('aucune boucle de lecture SSE en erreur', false,
      `${lusEnPanique.length} client(s) — client #${lusEnPanique[0].index} : ${lusEnPanique[0].erreurLecture}`);
  }

  if (refus429.length) {
    console.log('');
    console.log('  ⚠️  RATE-LIMITER : la montée a été coupée par le limiteur de l\'IP.');
    console.log('      Les chiffres ci-dessous mesureraient un test AUTO-LIMITÉ, pas la capacité');
    console.log('      du serveur. Verdict : INVALIDE, à rejouer seul sur une fenêtre fraîche.');
    throw invalide('exécution auto-limitée (HTTP 429) : aucune conclusion de performance possible');
  }
  if (ouverts.length < CLIENTS) {
    throw invalide(`${CLIENTS - ouverts.length} client(s) n'ont pas pu se connecter : la charge réelle n'a pas été atteinte`);
  }

  await sleep(250); // laisse la boucle d'événements se stabiliser avant de mesurer

  // --- mesure de latence sur des événements réels ---
  const echantillons = [];
  const fanouts = [];
  const parRonde = [];
  const stamp = Date.now();

  for (let r = 1; r <= RONDES; r++) {
    const marqueur = `Charge ${CLIENTS} clients ${stamp} r${r}`;
    const resume = `Prospect ajouté : « ${marqueur} »`;
    const t0 = performance.now();
    const create = await req(sessionToken, 'POST', '/contacts', { businessName: marqueur });
    const tRep = performance.now();
    const checkCreate = checkResponse(create, { shape: (j) => (j?.id ? '' : 'prospect créé sans id') });
    if (!checkCreate.ok) {
      // Un 429 ici encore = auto-limitation ; toute autre erreur = le flux n'est
      // pas exerçable. Dans les deux cas on ne publie aucune latence inventée.
      throw invalide(`création du prospect de la ronde ${r} impossible : ${checkCreate.why}`);
    }
    idsCrees.push(checkCreate.payload.id);

    // Attente que TOUS les clients aient reçu l'événement.
    const deadline = performance.now() + ATTENTE_MS;
    for (;;) {
      if (ouverts.every((c) => c.recus.has(resume))) break;
      if (performance.now() > deadline) break;
      await sleep(60);
    }

    const lot = ouverts.map((c) => c.recus.get(resume) - t0).filter((v) => Number.isFinite(v));
    // Fan-out : l'événement est DIFFUSÉ avant que la réponse REST ne parte,
    // donc `réception − réponse REST` est un PLANCHER de la latence
    // émission → réception (une valeur ≤ 0 signifie simplement que le client
    // SSE a vu l'événement avant que le script n'ait lu la réponse HTTP).
    const lotFanout = ouverts.map((c) => c.recus.get(resume) - tRep).filter((v) => Number.isFinite(v));
    echantillons.push(...lot);
    fanouts.push(...lotFanout);
    parRonde.push({
      ronde: r, recus: lot.length, manquants: ouverts.length - lot.length,
      p50: centile(lot, 50), p95: centile(lot, 95), max: lot.length ? Math.max(...lot) : null,
      f50: centile(lotFanout, 50), f95: centile(lotFanout, 95),
      fmax: lotFanout.length ? Math.max(...lotFanout) : null,
      ecrit: tRep - t0,
    });
  }

  M.recus = echantillons.length;
  M.attendus = ouverts.length * RONDES;
  M.p50 = centile(echantillons, 50);
  M.p95 = centile(echantillons, 95);
  M.max = echantillons.length ? Math.max(...echantillons) : null;
  M.f95 = centile(fanouts, 95);
  M.fmax = fanouts.length ? Math.max(...fanouts) : null;
  M.ventil = {
    p50: centile(echantillons, 50), p90: centile(echantillons, 90), p95: centile(echantillons, 95),
    p99: centile(echantillons, 99), min: echantillons.length ? Math.min(...echantillons) : null,
  };

  console.log('');
  ok(`l'événement atteint les ${CLIENTS} clients à chaque ronde (${RONDES} × ${CLIENTS} = ${M.attendus} réceptions)`,
    M.recus === M.attendus, `${M.recus}/${M.attendus} réceptions · ${parRonde.map((x) => `r${x.ronde} ${x.recus}/${ouverts.length}`).join(' · ')}`);
  ok(`latence p95 action → écran ≤ ${SEUIL_P95_MS} ms`, M.p95 !== null && M.p95 <= SEUIL_P95_MS,
    `p50 ${ms(M.p50)} · p95 ${ms(M.p95)} · max ${ms(M.max)} (${echantillons.length} échantillons)`);
  ok(`latence max action → écran ≤ ${SEUIL_MAX_MS} ms`, M.max !== null && M.max <= SEUIL_MAX_MS,
    `le plus lent des ${M.attendus} clients a vu l'événement en ${ms(M.max)}`);

  for (const x of parRonde) {
    note(`ronde ${x.ronde}`, `écriture REST ${ms(x.ecrit)} · action→écran p50 ${ms(x.p50)} p95 ${ms(x.p95)} max ${ms(x.max)} · fan-out SSE p50 ${ms(x.f50)} p95 ${ms(x.f95)} max ${ms(x.fmax)}${x.manquants ? ` · ${x.manquants} client(s) sans événement` : ''}`);
  }
  note('ventilation action→écran', `min ${ms(M.ventil.min)} · p50 ${ms(M.ventil.p50)} · p90 ${ms(M.ventil.p90)} · p95 ${ms(M.ventil.p95)} · p99 ${ms(M.ventil.p99)}`);
  note('fan-out SSE (plancher émission→réception)', `p95 ${ms(M.f95)} · max ${ms(M.fmax)} — négatif = l’événement est arrivé avant la réponse REST lue par le script`);

  // --- mémoire serveur : après la montée ---
  const rssApres = pids ? await rssMo(pids) : null;
  const delta = (rssAvant !== null && rssApres !== null) ? rssApres - rssAvant : null;
  M.rss = delta;
  console.log('');
  if (delta !== null) {
    ok(`mémoire serveur : ΔRSS ≤ ${SEUIL_RSS_MO} Mo pour ${CLIENTS} flux`, delta <= SEUIL_RSS_MO,
      `pid ${pids.join(', ')} · ${mo(rssAvant)} → ${mo(rssApres)} (Δ ${mo(delta)})`);
  } else {
    // Jamais d'échec sur une métrique non mesurée : on le dit, on n'invente pas.
    note('mémoire serveur', `non mesurée (${pids ? `pid ${pids.join(', ')} sans lecture de RSS possible` : 'cible distante ou détection du pid impossible'}) — pour la mesurer : CHARGE_SERVER_PID=<pid>`);
  }
  // process.memoryUsage().rss est en OCTETS (les `ps`/`/proc` sont en Ko) :
  // confondre les deux afficherait « 63 764 Mo » pour 62 Mo.
  note('mémoire du script de charge', mo(process.memoryUsage().rss / 1024 / 1024));
}

// --- exécution ---
// Nettoyage garanti : sans ça, les N sockets SSE restent ouverts et le process
// ne se termine jamais (le gate bloquerait une chaîne entière).
async function nettoyer() {
  for (const id of idsCrees) {
    if (sessionToken) await req(sessionToken, 'POST', `/contacts/${id}/archive`, null, 10_000);
  }
  fermerTous();
  await sleep(150); // laisse les sockets se fermer proprement
}

process.on('SIGINT', async () => { await nettoyer(); process.exit(130); });

main()
  .then(async () => {
    const passed = results.filter(Boolean).length;
    const tous = results.every(Boolean);
    await nettoyer();
    console.log('');
    console.log('  Résumé de la charge temps réel');
    console.log(`    cible                  : ${API}`);
    console.log(`    clients SSE simultanés : ${M.ouverts} (un seul jeton de flux réutilisé)`);
    console.log(`    connexion du ${CLIENTS}e   : ${ms(M.montee)} · seuil ${SEUIL_CONNEXION_MS} ms`);
    console.log(`    latence action → écran : p50 ${ms(M.p50)} · p95 ${ms(M.p95)} · max ${ms(M.max)} · seuils ${SEUIL_P95_MS} / ${SEUIL_MAX_MS} ms`);
    console.log(`    fan-out SSE            : p95 ${ms(M.f95)} · max ${ms(M.fmax)} (plancher émission→réception)`);
    console.log(`    réceptions             : ${M.recus}/${M.attendus}`);
    console.log(`    requêtes consommées    : ~${M.requetes}${M.plafond ? `/${M.plafond} du budget de rate-limit de l'IP` : ' du budget de rate-limit de l’IP'}`);
    console.log('');
    console.log(`verify-load : ${passed}/${results.length} vert${tous ? ' — le serveur tient la charge.' : ` — ${results.length - passed} échec(s).`}`);
    if (tous) {
      console.log('  Rappel : ce test consomme la quasi-totalité du budget 300/15 min de l\'IP —');
      console.log('          ne pas le lancer en parallèle d’un autre gate, et attendre la');
      console.log('          fenêtre suivante avant d’enchaîner sur un autre test.');
    }
    // `invalide()` lève toujours : le code 2 ne peut donc pas passer par ici.
    process.exit(tous ? SORTIE.VERT : SORTIE.SEUIL);
  })
  .catch(async (err) => {
    console.error(`verify-load : ${codeSortie === SORTIE.INVALIDE ? 'exécution invalide' : 'crash'} — ${err?.message || err}`);
    await nettoyer();
    process.exit(codeSortie);
  });