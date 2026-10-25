#!/usr/bin/env node
/**
 * Gate « temps réel » (cahier des charges §11, P0) : vérifie que le flux SSE
 * propage les actions commerciales entre deux sessions distinctes — rep ↔ admin
 * — et que la visibilité par prospect est respectée côté serveur.
 *
 * Scénario :
 *   0. auto-test du garde-fou de réponse (0 requête) : un gate qui ne sait pas
 *      échouer ne prouve rien — le validateur doit REJETER un 500, un 200
 *      text/html (fallback SPA) et une coupure réseau ;
 *   1. login admin + rep ; jeton de flux court pour les deux ;
 *   2. /api/stream refuse un jeton de session normal (401) — un jeton complet
 *      ne doit jamais pouvoir ouvrir le flux ;
 *   3. le même jeton de flux, utilisé comme `Authorization: Bearer` sur une
 *      route REST, est refusé (401) — il transite dans les logs d'accès, il ne
 *      doit donc donner aucun accès à l'API ;
 *   4. le rep crée un prospect → l'admin reçoit contact.created en < 10 s ;
 *   5. le rep log un appel → l'admin reçoit call.logged en < 10 s ;
 *   6. le rep change un stage → l'admin reçoit contact.stage_changed en < 10 s ;
 *   7. l'admin crée un prospect qui lui appartient → le rep NE doit RIEN voir ;
 *   8. le repli /api/activity retrouve les mêmes événements, lui aussi filtré, et
 *      le chaînage par curseur est prouvé par un événement NEUF (une liste
 *      « vide » passe aussi bien quand la requête échoue en silence).
 *   Nettoyage : prospects archivés, rep temporaire supprimé si créé pour le test.
 *
 * Usage :
 *   CRM_EMAIL=... CRM_PASSWORD=... API_URL=http://localhost:3001/api node scripts/verify-realtime.mjs
 */
import { purgerComptesDeTest } from './lib/test-users.mjs';

const API = (process.env.API_URL || 'http://localhost:3001/api').replace(/\/$/, '');
const ADMIN = { email: process.env.CRM_EMAIL || 'admin@crm.com', password: process.env.CRM_PASSWORD || 'admin123' };
const REP = { email: process.env.CRM_REP_EMAIL || 'alice@crm.com', password: process.env.CRM_REP_PASSWORD || 'alice123' };
const LATENCY_MS = 10_000;

const results = [];
// `SILENT` : l'auto-test du garde-fou sonde `okAvec` lui-même et ne veut pas
// polluer la sortie du gate par des lignes « sonde » qui ne sont pas des
// assertions du scénario.
let SILENT = false;
const ok = (label, cond, detail = '') => {
  results.push(!!cond);
  if (SILENT) return;
  console.log(`${cond ? '  ✓' : '  ✗'} ${label}${cond ? (detail ? ` — ${detail}` : '') : ` — ${detail || 'échec'}`}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(token, method, path, body) {
  try {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    // La lecture du corps est dans le même `try` : si une route déborde sur un
    // flux SSE (un jeton mal filtré ouvrirait /stream en 200), `res.text()`
    // expirerait et l'erreur doit rester un ÉCHEC EXPLICITE, pas une exception
    // perdue ni un `catch(() => null)` indiscernable d'un refus 401.
    const text = await res.text();
    const contentType = res.headers.get('content-type') || '';
    let json = null;
    try { json = JSON.parse(text); } catch { /* pas du JSON : checkResponse le refuse */ }
    return { status: res.status, json, text, body: text, contentType };
  } catch (err) {
    // Réseau mort, timeout, DNS : ce n'est PAS un flux vide.
    return { status: 0, json: null, text: '', body: '', contentType: '', networkError: err?.message || String(err) };
  }
}

// ============================================================================
// Garde-fou de réponse — une gate ne doit pas pouvoir passer sur une erreur.
// ============================================================================
//
// Régression à ne jamais rejouer : `const adminFeed = (…).json?.events || []`
// puis `adminFeed.some(...)`. Sur un 500 le corps vaut `{error}`, le repli `[]`,
// `.some()` rend false et l'assertion passe — ou pire, un `catch` qui rend `[]`
// transforme une coupure réseau en « aucun événement, tout va bien ». Même
// piège avec un statut 200 : le fallback SPA sert `index.html` (text/html) pour
// une route inconnue, et le seul test de statut ne le distingue pas.
//
// Avant qu'une assertion regarde la donnée, la réponse doit donc être conforme
// sur le STATUT, le CONTENT-TYPE, le PARSING et la FORME. Sinon `api()` rend
// `null` après avoir enregistré l'échec, et `okAvec` compte l'assertion
// dépendante en ÉCHEC — elle n'est jamais sautée en silence.
const JSON_CT = 'application/json';

/** Une réponse d'API exploitable : du JSON, jamais du HTML. */
function isJsonResponse(r) {
  return !!r && !r.networkError && (r.contentType || '').toLowerCase().includes(JSON_CT);
}

/**
 * Contrôle pur : aucun effet sur le compteur du gate (l'auto-test s'en sert).
 * `shape` renvoie une chaîne décrivant le défaut, ou falsy si la forme va.
 */
function checkResponse(r, { status = 200, shape = null } = {}) {
  if (!r) return { ok: false, payload: null, why: 'aucune réponse' };
  if (r.networkError) return { ok: false, payload: null, why: `réseau indisponible (${r.networkError})` };
  const brief = r.body ? ` · ${String(r.body).replace(/\s+/g, ' ').slice(0, 120)}` : '';
  if (r.status !== status) return { ok: false, payload: null, why: `HTTP ${r.status} au lieu de ${status}${brief}` };
  if (!isJsonResponse(r)) {
    return { ok: false, payload: null, why: `content-type « ${r.contentType || 'absent'} » au lieu de ${JSON_CT} — fallback SPA ?${brief}` };
  }
  if (r.json === null || r.json === undefined) return { ok: false, payload: null, why: `corps illisible en JSON${brief}` };
  const bad = shape ? shape(r.json) : null;
  if (bad) return { ok: false, payload: null, why: `forme inattendue : ${bad}` };
  return { ok: true, payload: r.json, why: '' };
}

/**
 * Requête contrôlée : rend la charge utile conforme, ou `null` après avoir
 * enregistré l'échec (l'appel et son motif apparaissent dans la sortie).
 * Aucun mode « brut » ici : le flux SSE et le repli `/activity` sont lus par
 * `openStream`, hors de cette fonction.
 */
async function api(token, method, path, body, spec = {}) {
  const r = await req(token, method, path, body);
  const check = checkResponse(r, spec);
  if (!check.ok) ok(`${method} ${path}`, false, check.why);
  return check.ok ? check.payload : null;
}

/**
 * Assertion dépendante d'une réponse contrôlée. `pre === null` signifie que la
 * réponse n'était pas conforme : l'assertion est alors comptée en échec avec ce
 * motif, jamais évaluée sur une donnée absente, jamais sautée.
 *
 * `compute` ET `detail` sont paresseux : un détail qui déréférence `pre`
 * s'écrit `(x) => ...` et n'est donc jamais calculé sur une réponse absente.
 */
function okAvec(pre, label, compute, detail = '') {
  if (pre === null) { ok(label, false, 'réponse non conforme : assertion non évaluable'); return; }
  ok(label, compute(pre), typeof detail === 'function' ? detail(pre) : detail);
}

/**
 * Auto-test du garde-fou (0 requête réseau).
 *
 * On repasse dans le validateur les réponses exactes qui avaient fait passer le
 * gate avant le correctif — dont le cas historique : une coupure réseau rendue
 * à `[]` par un `.catch`, indiscernable d'un flux réellement muet. Si l'une
 * d'elles est acceptée, le garde-fou est cassé : ce gate s'arrête ici en rouge.
 */
function gardeFouSelfTest() {
  const shapeEvents = (j) => (Array.isArray(j?.events) ? '' : 'events absent ou non tableau');
  const cas = [
    ['un 500 sur le repli /activity', { status: 500, json: { error: 'Erreur serveur' }, body: '{"error":"Erreur serveur"}', contentType: JSON_CT }, { shape: shapeEvents }, false],
    ['un 200 text/html (fallback SPA)', { status: 200, json: null, body: '<!doctype html><html>', contentType: 'text/html; charset=utf-8' }, {}, false],
    ['une coupure réseau rendue vide', { status: 0, json: null, body: '', contentType: '', networkError: 'ECONNREFUSED' }, {}, false],
    ['un 200 JSON sans le champ attendu', { status: 200, json: { error: 'Route introuvable' }, body: '{}', contentType: JSON_CT }, { shape: shapeEvents }, false],
    ['un 200 JSON conforme', { status: 200, json: { events: [] }, body: '{"events":[]}', contentType: JSON_CT }, { shape: shapeEvents }, true],
  ];
  for (const [label, res, spec, attendu] of cas) {
    const accepte = checkResponse(res, spec).ok;
    ok(`garde-fou : ${label} doit être ${attendu ? 'accepté' : 'rejeté'}`, accepte === attendu, `accepté=${accepte}`);
  }

  // Le garde-fou ne vaut que si l'assertion DÉPENDANTE cesse d'être vacante :
  // sur une réponse non conforme, elle doit compter UN échec même quand son
  // prédicat rendrait `true` — jamais être sautée, jamais « vraie par absence
  // de donnée », qui est exactement le symptôme historique de ce gate
  // (`events || []` puis `.some(...)`).
  const sonde = (pre, compute) => {
    const avant = results.length;
    SILENT = true;
    try { okAvec(pre, 'sonde', compute, 'sonde'); } finally { SILENT = false; }
    // On RETIRE la sonde du compteur : elle échoue volontairement, et un
    // échec de sonde qui survivrait ici ferait rougir le gate sur son propre
    // dispositif de sécurité.
    const ajoute = results.slice(avant);
    results.length = avant;
    return ajoute;
  };
  const surNonConforme = sonde(null, () => true);
  const surConforme = sonde({ events: [{ id: 1 }] }, () => true);
  ok('garde-fou : une assertion sur réponse non conforme compte exactement UN échec',
    surNonConforme.length === 1 && surNonConforme[0] === false,
    `résultats : [${surNonConforme.join(', ')}]`);
  ok('garde-fou : une assertion sur réponse conforme reste évaluable',
    surConforme.length === 1 && surConforme[0] === true,
    `résultats : [${surConforme.join(', ')}]`);
}

/** Connexion SSE : lit le flux et notifie chaque événement 'activity'. */
async function openStream(token, onEvent) {
  const ctrl = new AbortController();
  const res = await fetch(`${API}/stream?t=${encodeURIComponent(token)}`, {
    signal: ctrl.signal,
    headers: { Accept: 'text/event-stream' },
  });
  if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) {
    throw new Error(`stream ${res.status} (${res.headers.get('content-type')})`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = chunk.split('\n').find((l) => l.startsWith('data:'));
          if (dataLine) {
            try { onEvent(JSON.parse(dataLine.slice(5).trim())); } catch { /* ignore */ }
          }
        }
      }
    } catch { /* fermeture normale (abort) */ }
  })();
  return { close: () => ctrl.abort() };
}

async function main() {
  gardeFouSelfTest();

  // --- sessions ---
  const adminLogin = await api(null, 'POST', '/auth/login', ADMIN, { shape: (j) => (j?.token ? '' : 'jeton absent') });
  if (adminLogin === null) {
    console.error('  ✗ connexion admin impossible');
    process.exit(1);
  }
  const adminToken = adminLogin.token;
  console.log(`  ↳ admin : ${adminLogin.user?.email} (${adminLogin.user?.role})`);

  // Un 401 sur le login du rep de test n'est PAS un échec du gate : le compte
  // par défaut n'existe pas dans toutes les bases, et la branche de repli
  // ci-dessous est prévue. Le piège inverse reste fermé : un 500, un 403 ou un
  // statut 0 (réseau) ne doivent jamais être lus comme « le compte n'existe
  // pas » — seul le 401 ouvre le repli, tout le reste échoue nommément.
  let tempRepId = null;
  const repTry = await req(null, 'POST', '/auth/login', REP);
  let repLogin = null;
  if (repTry.status === 401) {
    // Le rep de test n'existe pas encore : l'admin en crée un éphémère.
    const created = await api(adminToken, 'POST', '/auth/register', {
      name: 'Vérif Temps Réel',
      email: `verif-rt-${Date.now()}@crm.test`,
      password: 'verif-rt-1234',
      role: 'demarcheur',
    }, { shape: (j) => (j?.id ? '' : 'compte créé sans id') });
    if (created === null) {
      console.error('  ✗ création rep temporaire impossible');
      process.exit(1);
    }
    tempRepId = created.id;
    repLogin = await api(null, 'POST', '/auth/login', { email: created.email, password: 'verif-rt-1234' },
      { shape: (j) => (j?.token ? '' : 'jeton absent') });
    console.log('  ↳ rep temporaire créé pour le test');
  } else {
    const check = checkResponse(repTry, { shape: (j) => (j?.token ? '' : 'jeton absent') });
    if (!check.ok) ok(`POST /auth/login (${REP.email})`, false, check.why);
    repLogin = check.ok ? check.payload : null;
  }
  const repToken = repLogin?.token ?? null;
  if (!repToken) {
    console.error('  ✗ connexion rep impossible');
    process.exit(1);
  }
  console.log(`  ↳ rep : ${repLogin.user?.email} (${repLogin.user?.role})`);

  const stamp = Date.now();
  const repContactName = `Vérif temps réel rep ${stamp}`;
  const adminContactName = `Vérif temps réel admin ${stamp}`;
  const createdIds = [];

  try {
    // --- jetons ---
    const adminSt = await api(adminToken, 'POST', '/auth/stream-token', null, { shape: (j) => (typeof j?.token === 'string' ? '' : 'jeton absent') });
    const repSt = await api(repToken, 'POST', '/auth/stream-token', null, { shape: (j) => (typeof j?.token === 'string' ? '' : 'jeton absent') });
    okAvec(adminSt, 'jeton de flux obtenu (admin)', (t) => t.token.length > 0, (t) => `expiresIn=${t.expiresIn}`);
    okAvec(repSt, 'jeton de flux obtenu (rep)', (t) => t.token.length > 0, (t) => `expiresIn=${t.expiresIn}`);
    // Sans jeton de flux, les tests de portée tourneraient à vide : une
    // requête sans en-tête d'authentification répond 401 elle aussi, et
    // l'assertion passerait pour une mauvaise raison.
    if (!adminSt || !repSt) throw new Error('jeton de flux indisponible : les tests de portée ne sont pas évaluables');

    // Un jeton de session normal ne doit PAS ouvrir le flux. Le `catch(() => null)`
    // d'avant rendait l'indisponibilité réseau indiscernable d'un refus : ici
    // une coupure est un échec explicite, pas un « peut-être 401 ».
    const badStream = await req(null, 'GET', `/stream?t=${encodeURIComponent(adminToken)}`);
    ok('jeton de session refusé sur /stream', badStream.status === 401 && isJsonResponse(badStream),
      `HTTP ${badStream.status} · ${badStream.contentType || 'sans content-type'}${badStream.networkError ? ` (${badStream.networkError})` : ''}`);
    // ... et c'est l'API qui refuse (JSON), pas la page de repli du frontend.
    ok('le refus sur /stream est un refus d’API (JSON)', badStream.status === 401 && isJsonResponse(badStream),
      `${badStream.contentType || 'sans content-type'} · ${(badStream.body || '').slice(0, 60)}`);

    // --- 3. le jeton de flux ne doit donner AUCUN accès à l'API REST --------
    // Il transite dans les URL et les logs d'accès : l'accepter en Bearer lui
    // donnerait un accès complet à l'API pour 10 minutes. Chaque portée garde
    // son vérificateur : `verifyToken` refuse tout jeton portant un `purpose`.
    const surApi = await Promise.all([
      req(adminSt.token, 'GET', '/auth/me'),
      req(adminSt.token, 'GET', '/activity?limit=1'),
      req(adminSt.token, 'GET', '/contacts?limit=1'),
    ]);
    ok('jeton de flux refusé en Bearer sur une route REST (401)',
      surApi.length > 0 && surApi.every((r) => r.status === 401),
      surApi.map((r) => `HTTP ${r.status}`).join(' · '));
    ok('le refus du jeton de flux est un refus d’authentification, pas une page HTML',
      surApi.every((r) => r.status === 401 && isJsonResponse(r)),
      surApi.map((r) => r.contentType || 'sans content-type').join(' · '));

    // Le même jeton, à l'instant même, doit OUVRIR LE FLUX. Sans ce témoin
    // positif, les trois 401 ci-dessus se prouveraient aussi bien avec un jeton
    // périmé, révoqué, ou simplement jamais valide : le gate validerait un jeton
    // cassé encalling ça une isolation correcte. On ouvre donc le flux tout de
    // suite, avec ce jeton exact, et on referme — les flux des tests proprement
    // dits sont ouverts juste après.
    try {
      const temoin = await openStream(adminSt.token, () => {});
      temoin.close();
      ok('le même jeton ouvre toujours /api/stream (401 REST sans casser le flux)', true,
        `jeton ${adminSt.token.slice(0, 6)}… refusé en Bearer, accepté en ?t=`);
    } catch (err) {
      ok('le même jeton ouvre toujours /api/stream (401 REST sans casser le flux)', false, err.message);
    }

    // --- flux ouverts ---
    // Un flux qui ne s'ouvre pas est un ÉCHEC NOMMÉ, pas une exception perdue :
    // sans cela, chaque `waitEvent` suivant tournerait 10 s pour rien avant de
    // tous échouer sur le même symptôme.
    const adminEvents = [];
    const repEvents = [];
    let adminStream = null;
    let repStream = null;
    try {
      adminStream = await openStream(adminSt.token, (e) => adminEvents.push(e));
      repStream = await openStream(repSt.token, (e) => repEvents.push(e));
      ok('deux flux SSE ouverts (admin + rep)', true, `${adminSt.token.slice(0, 6)}… / ${repSt.token.slice(0, 6)}…`);
    } catch (err) {
      ok('deux flux SSE ouverts (admin + rep)', false, err.message);
      throw new Error(`flux SSE indisponible : la propagation n'est pas évaluable — ${err.message}`);
    }
    await sleep(300);

    const waitEvent = async (list, predicate, timeoutMs = LATENCY_MS) => {
      const t0 = Date.now();
      for (;;) {
        const hit = list.find(predicate);
        if (hit) return { hit, ms: Date.now() - t0 };
        if (Date.now() - t0 > timeoutMs) return { hit: null, ms: Date.now() - t0 };
        await sleep(120);
      }
    };

    // --- 4. le rep crée un prospect → visible par l'admin ---
    const created = await api(repToken, 'POST', '/contacts', { businessName: repContactName }, { shape: (j) => (j?.id ? '' : 'prospect créé sans id') });
    okAvec(created, 'rep : création de prospect', (c) => !!c.id, (c) => `id=${c.id}`);
    if (created) createdIds.push(created.id);
    // Sans prospect, les attentes d'événement tourneraient 30 s pour rien.
    if (!created) throw new Error('prospect du rep non créé : le flux ne peut pas être exercé');
    const seenByAdmin = await waitEvent(adminEvents, (e) => e.kind === 'contact.created' && String(e.summary).includes(repContactName));
    ok('admin reçoit contact.created via SSE', !!seenByAdmin.hit,
      seenByAdmin.hit ? `${seenByAdmin.ms} ms — ${seenByAdmin.hit.summary}` : `pas reçu en ${LATENCY_MS} ms`);
    const seenByRep = await waitEvent(repEvents, (e) => e.kind === 'contact.created' && String(e.summary).includes(repContactName));
    ok('rep reçoit sa propre action', !!seenByRep.hit, seenByRep.hit ? `${seenByRep.ms} ms` : 'absent');

    // --- 5. appel enregistré ---
    const call = await api(repToken, 'POST', '/calls', { contactId: created?.id, result: 'pas_decroche', duration: 42 }, { shape: (j) => (j?.id ? '' : 'appel créé sans id') });
    okAvec(call, 'rep : appel enregistré', (c) => !!c.id, (c) => `callId=${c.id}`);
    const seenCall = await waitEvent(adminEvents, (e) => e.kind === 'call.logged' && String(e.summary).includes(repContactName));
    ok('admin reçoit call.logged via SSE', !!seenCall.hit,
      seenCall.hit ? `${seenCall.ms} ms — ${seenCall.hit.summary}` : `pas reçu en ${LATENCY_MS} ms`);

    // --- 6. changement de stage ---
    // Le statut de l'écriture est asserté : sans cela, une PUT refusée ne se
    // verrait que comme un « événement pas reçu en 10 000 ms ».
    const stageUpdate = await req(repToken, 'PUT', `/contacts/${created.id}`, { stage: 'interesse' });
    ok('rep : changement de stage enregistré',
      stageUpdate.status === 200 && isJsonResponse(stageUpdate),
      `HTTP ${stageUpdate.status} · ${stageUpdate.contentType || 'sans content-type'}`);
    const seenStage = await waitEvent(adminEvents, (e) => e.kind === 'contact.stage_changed' && String(e.summary).includes(repContactName));
    ok('admin reçoit contact.stage_changed via SSE', !!seenStage.hit,
      seenStage.hit ? `${seenStage.ms} ms — ${seenStage.hit.summary}` : `pas reçu en ${LATENCY_MS} ms`);

    // --- 7. cloisonnement : un prospect de l'admin ne fuite pas vers le rep ---
    const adminContact = await api(adminToken, 'POST', '/contacts', { businessName: adminContactName }, { shape: (j) => (j?.id ? '' : 'prospect créé sans id') });
    okAvec(adminContact, 'admin : création de prospect', (c) => !!c.id, (c) => `id=${c.id}`);
    if (adminContact) createdIds.push(adminContact.id);
    const leaked = await waitEvent(repEvents, (e) => String(e.summary).includes(adminContactName), 3000);
    ok('cloisonnement : le rep ne voit PAS le prospect de l’admin', !leaked.hit,
      leaked.hit ? `FUITE : ${leaked.hit.summary}` : 'aucun événement reçu');
    const seenByAdminOwn = await waitEvent(adminEvents, (e) => String(e.summary).includes(adminContactName));
    ok('admin voit bien sa propre action', !!seenByAdminOwn.hit, seenByAdminOwn.hit ? `${seenByAdminOwn.ms} ms` : 'absent');

    // --- 8. repli polling ---
    // Contrôle de DISCRIMINATION : le rep DOIT voir ses propres événements et
    // le flux ne doit PAS être vide, sinon « aucune fuite » se prouverait avec
    // un flux muet.
    const feed = await api(repToken, 'GET', '/activity?limit=30', null, {
      shape: (j) => (Array.isArray(j?.events) ? '' : 'events absent ou non tableau'),
    });
    okAvec(feed, 'repli /api/activity (rep) : sa propre action visible',
      (f) => f.events.some((e) => String(e.summary).includes(repContactName)),
      (f) => `${f.events.length} événements visibles`);
    const adminFeed = await api(adminToken, 'GET', '/activity?limit=30', null, {
      shape: (j) => (Array.isArray(j?.events) ? '' : 'events absent ou non tableau'),
    });
    okAvec(adminFeed, 'repli /api/activity (admin) : voit les actions du rep',
      (f) => f.events.some((e) => String(e.summary).includes(repContactName)),
      (f) => `${f.events.length} événements visibles`);
    okAvec(feed, 'repli /api/activity (rep) : cloisonnement appliqué',
      (f) => f.events.length > 0 && !f.events.some((e) => String(e.summary).includes(adminContactName)),
      'aucune fuite dans le repli non plus');
    // --- 8b. chaînage par curseur, PREUVÉ par un événement réellement neuf ----
    //
    // Assertion d'avant : `ok(after, a => a.events.length === 0)`. Elle passe
    // aussi bien quand la requête échoue en silence, quand le filtre casse tout,
    // ou quand il n'y a vraiment rien — donc quand le curseur est IGNORÉ : la
    // route qui ignorerait `after` renverrait tout le flux, et l'assertion
    // « 0 événement » passerait quand même. On vérifie les deux moitiés :
    // 1) tout ce qui revient est STRICTEMENT plus récent que le curseur ;
    // 2) une action neuve du rep DOIT remonter après ce curseur (témoin positif :
    //    c'est lui qui empêche le 1) de passer sur une liste vide).
    const cursor0 = Number(feed?.cursor ?? 0);
    const apresCursor = await api(repToken, 'GET', `/activity?after=${cursor0}&limit=10`, null, {
      shape: (j) => (Array.isArray(j?.events) ? '' : 'events absent ou non tableau'),
    });
    okAvec(apresCursor, 'chaînage par curseur : rien de plus ancien que le curseur',
      (a) => a.events.every((e) => Number(e.id) > cursor0),
      (a) => `${a.events.length} événement(s) strictement après #${cursor0}`
        + `${a.events.length ? ` : ${a.events.map((e) => `#${e.id} ${e.kind}`).join(', ')}` : ''}`);

    const nomCurseur = `${repContactName} curseur ${stamp}`;
    const contactCurseur = await api(repToken, 'POST', '/contacts', { businessName: nomCurseur }, {
      shape: (j) => (j?.id ? '' : 'prospect créé sans id'),
    });
    okAvec(contactCurseur, 'action rep isolée pour éprouver le curseur', (c) => !!c.id, (c) => `id=${c.id}`);
    if (contactCurseur) createdIds.push(contactCurseur.id);

    const apresAction = await api(repToken, 'GET', `/activity?after=${cursor0}&limit=10`, null, {
      shape: (j) => (Array.isArray(j?.events) ? '' : 'events absent ou non tableau'),
    });
    okAvec(apresAction, 'chaînage par curseur : l’événement NEUF remonte bien après le curseur',
      (a) => a.events.some((e) => String(e.summary).includes(nomCurseur)),
      (a) => `${a.events.length} événement(s) après #${cursor0}`
        + `${a.events.some((e) => String(e.summary).includes(nomCurseur)) ? '' : ' — l’action attendue est absente'}`);

    adminStream.close();
    repStream.close();
  } finally {
    // Nettoyage : les prospects de test disparaissent des listes (archivage).
    for (const id of createdIds) {
      await req(adminToken, 'POST', `/contacts/${id}/archive`);
    }
    if (tempRepId) {
      // La purge, elle, doit porter sur le RÉSULTAT : la route a changé de
      // nature, pas de contrat. Elle répond toujours 200 + JSON (un 200
      // text/html du repli SPA ne prouverait rien), mais elle DÉSACTIVE au lieu
      // de supprimer. Le contrat HTTP est donc vérifié séparément de la
      // disparition, qui seule compte ici : mélanger les deux est exactement ce
      // qui laissait la gate verte sur des comptes toujours présents.
      const del = await req(adminToken, 'DELETE', `/auth/users/${tempRepId}`);
      const routeOk = del.status === 200 && isJsonResponse(del) && del.json?.success === true;
      const purge = await purgerComptesDeTest([tempRepId]);
      if (purge.avertissement) console.warn(`  ! ${purge.avertissement}`);
      ok('rep temporaire supprimé', routeOk && purge.ok,
        `HTTP ${del.status} · ${del.contentType || 'sans content-type'} · ${purge.detail}`);
    }
  }
}

main()
  .then(() => {
    const passed = results.filter(Boolean).length;
    console.log(`verify-realtime : ${passed}/${results.length} vert${passed === results.length ? ' — tout est vert.' : ` — ${results.length - passed} échec(s).`}`);
    process.exit(results.every(Boolean) ? 0 : 1);
  })
  .catch((err) => {
    console.error('verify-realtime : crash', err);
    process.exit(1);
  });