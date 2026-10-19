#!/usr/bin/env node
/**
 * Gate « terrain » (cahier des charges §10, P5, DoD : « mode avion : 3 appels
 * enregistrés puis synchronisés »).
 *
 * Le hors-ligne côté navigateur n'est pas testable sans Chrome (cassé sur cette
 * machine) : on teste donc le CONTRAT qui rend le hors-ligne sûr — l'idempotence
 * serveur via clientRef, qui est la seule garantie qu'un rejeu ne double pas.
 *
 * Scénario :
 *   0. auto-test du garde-fou de réponse (0 requête) : un gate qui ne sait pas
 *      échouer ne prouve rien — on vérifie que le validateur REJETTE bien un
 *      500, un 200 text/html (fallback SPA) et une coupure réseau ;
 *   1. bootstrap hors-ligne : charge utile compacte (file + scripts + RDV) ;
 *   2. 3 appels « hors-ligne » envoyés avec 3 clientRef distincts → 3 appels ;
 *   3. rejeu des MÊMES 3 clientRef → 0 doublon (statut 200, même id) ;
 *   4. rejeu d'un 4e clientRef → 1 appel de plus (le rejeu n'est pas global) ;
 *   4b. rejeu CONCURRENT (le vrai risque : la file rejouée deux fois dans le
 *       même tick) → une seule ligne pour le clientRef, N réponses 200
 *       identiques, mesuré en comptant les appels réellement écrits ;
 *   5. argumentaires : présents, filtrables par langue, CRUD admin (409 doublon) ;
 *   6. agenda : plage de dates respectée ;
 *   7. devis : lien créé → vue publique (JSON, pas la page du SPA) sans auth →
 *      journal des vues → 404 ;
 *   8. argumentaire désactivé invisible DANS LA LISTE RÉELLEMENT LUE (une liste
 *      vide parce que la requête a échoué ne vaut pas preuve) ;
 *   9. sécurité — un rep ne voit que SES devis, la liste d'un rep ne contient
 *      aucun champ `token`, il ne peut pas créer de devis sur le contact d'un
 *      collègue (403, sans effet de bord), ni lire le journal des consultations
 *      d'un devis de collègue (403) ; il ne peut plus écrire sur un prospect
 *      archivé (409) — et la note refusée est relue pour prouver qu'elle n'a
 *      pas été écrite ;
 *   9b. gel d'archive, PAS seulement pour la note : appel, recommandation et
 *      deal doivent eux aussi être refusés en 409 sur une fiche gelée, chacun
 *      relu pour prouver l'absence d'effet de bord, avec un témoin positif sur
 *      une fiche ACTIVE (sinon « 409 partout » ferait passer le gate) ;
 *  10. le rep ne peut pas gérer les argumentaires (403), l'admin si.
 *   Nettoyage : prospects archivés, reps temporaires supprimés (asserté).
 *
 * Usage :
 *   CRM_EMAIL=... CRM_PASSWORD=... API_URL=http://localhost:3001/api node scripts/verify-field.mjs
 */
import { purgerComptesDeTest } from './lib/test-users.mjs';

const API = (process.env.API_URL || 'http://localhost:3001/api').replace(/\/$/, '');
const ADMIN = { email: process.env.CRM_EMAIL || 'admin@crm.com', password: process.env.CRM_PASSWORD || 'admin123' };
const REP = { email: process.env.CRM_REP_EMAIL || 'alice@crm.com', password: process.env.CRM_REP_PASSWORD || 'alice123' };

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

async function req(token, method, path, body, raw = false) {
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
    // La lecture du corps est dans le même `try` : un corps qui ne se termine
    // pas (route qui déborde sur un flux) doit rester un ÉCHEC EXPLICITE, pas
    // une exception perdue que rien ne rattacherait à une assertion.
    const text = await res.text();
    const contentType = res.headers.get('content-type') || '';
    let json = null;
    try { json = JSON.parse(text); } catch { /* pas du JSON : checkResponse le refuse */ }
    if (raw) return { status: res.status, text, body: text, json, contentType };
    return { status: res.status, json, text, body: text, contentType };
  } catch (err) {
    // Réseau mort, timeout, DNS : ce n'est PAS une liste vide. Sans ce cas,
    // l'appelant ne verrait qu'un `undefined` et se replierait sur `[]`.
    return { status: 0, json: null, text: '', body: '', contentType: '', networkError: err?.message || String(err) };
  }
}

// ============================================================================
// Garde-fou de réponse — une gate ne doit pas pouvoir passer sur une erreur.
// ============================================================================
//
// Régression à ne jamais rejouer : `(list.json?.scripts || []).some(...)` quand
// l'API répond 500. Le corps vaut `{error}`, l'accès `undefined`, le repli `[]`,
// `.some()` renvoie `false` et l'assertion passe — le gate annonçait une liste
// propre alors que la requête avait échoué. Même piège avec un statut 200 : le
// fallback SPA sert `index.html` (text/html) pour une route inconnue, et le
// seul test de statut ne le distingue pas d'une vraie réponse JSON.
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
 */
async function api(token, method, path, body, spec = {}) {
  const r = await req(token, method, path, body, spec.raw);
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

const ref = () => `verif-field-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Nombre d'appels RÉELLEMENT enregistrés sur un prospect, lu dans la base via
 * l'API. C'est la vérité terrain : sans ce décompte, « même id dans les
 * réponses » ne prouverait pas qu'une seule ligne a été écrite.
 */
async function countCalls(token, contactId) {
  const rows = await api(token, 'GET', `/calls/contact/${contactId}`, null, {
    shape: (j) => (Array.isArray(j) ? '' : 'la liste d’appels n’est pas un tableau'),
  });
  return rows === null ? null : rows.length;
}

/**
 * Auto-test du garde-fou (0 requête réseau).
 *
 * On repasse dans le validateur les réponses exactes qui avaient fait passer le
 * gate avant le correctif. Si l'une d'elles est acceptée, le garde-fou est
 * cassé : ce gate s'arrête ici en rouge au lieu de valider le reste au vert.
 */
function gardeFouSelfTest() {
  const shapeContacts = (j) => (Array.isArray(j?.contacts) ? '' : 'contacts absent ou non tableau');
  const cas = [
    ['un 500 {error}', { status: 500, json: { error: 'Erreur serveur' }, body: '{"error":"Erreur serveur"}', contentType: JSON_CT }, {}, false],
    ['un 200 text/html (fallback SPA)', { status: 200, json: null, body: '<!doctype html><html>', contentType: 'text/html; charset=utf-8' }, {}, false],
    ['une coupure réseau', { status: 0, json: null, body: '', contentType: '', networkError: 'ECONNREFUSED' }, {}, false],
    ['un 200 JSON sans le champ attendu', { status: 200, json: { error: 'Route introuvable' }, body: '{}', contentType: JSON_CT }, { shape: shapeContacts }, false],
    ['un 200 JSON conforme', { status: 200, json: { contacts: [] }, body: '{"contacts":[]}', contentType: JSON_CT }, { shape: shapeContacts }, true],
  ];
  for (const [label, res, spec, attendu] of cas) {
    const accepte = checkResponse(res, spec).ok;
    ok(`garde-fou : ${label} doit être ${attendu ? 'accepté' : 'rejeté'}`, accepte === attendu, `accepté=${accepte}`);
  }

  // Le garde-fou ne vaut que si l'assertion DÉPENDANTE cesse d'être vacante :
  // sur une réponse non conforme, elle doit compter UN échec même quand son
  // prédicat rendrait `true` — jamais être sautée, jamais « vraie par absence
  // de donnée ». En face, sur une réponse conforme, elle doit rester
  // évaluable, sinon la sonde compterait des échecs partout.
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
  const surConforme = sonde({ contacts: [{ id: 1 }] }, () => true);
  ok('garde-fou : une assertion sur réponse non conforme compte exactement UN échec',
    surNonConforme.length === 1 && surNonConforme[0] === false,
    `résultats : [${surNonConforme.join(', ')}]`);
  ok('garde-fou : une assertion sur réponse conforme reste évaluable',
    surConforme.length === 1 && surConforme[0] === true,
    `résultats : [${surConforme.join(', ')}]`);
}

async function main() {
  gardeFouSelfTest();

  const adminLogin = await api(null, 'POST', '/auth/login', ADMIN, { shape: (j) => (j?.token ? '' : 'jeton absent') });
  if (adminLogin === null) { console.error('login admin KO : gate interrompu'); process.exit(1); }
  const adminToken = adminLogin.token;

  // Reps temporaires + prospects à nettoyer, quoi qu'il arrive.
  const tempRepIds = [];
  const contactIds = [];
  let repToken = null;
  let rep2Token = null;

  try {
    // --- rep n°1 : le compte de test habituel, sinon un rep éphémère --------
    //
    // Un 401 sur CE login n'est pas un échec du gate : le compte par défaut
    // n'existe pas dans toutes les bases et la branche de repli est prévue.
    // Le piège inverse reste fermé : un 500, un 403 ou un statut 0 (réseau)
    // ne doivent PAS être lus comme « le compte n'existe pas » — seul le 401
    // ouvre le repli, tout le reste passe par `checkResponse` et échoue.
    let repLogin = null;
    const repTry = await req(null, 'POST', '/auth/login', REP);
    if (repTry.status === 401) {
      const created = await api(adminToken, 'POST', '/auth/register', {
        name: 'Vérif Terrain', email: `verif-f-${Date.now()}@crm.test`, password: 'verif-f-1234', role: 'demarcheur',
      }, { shape: (j) => (j?.id ? '' : 'compte créé sans id') });
      if (created === null) throw new Error('rep temporaire impossible à créer');
      tempRepIds.push(created.id);
      repLogin = await api(null, 'POST', '/auth/login', { email: created.email, password: 'verif-f-1234' },
        { shape: (j) => (j?.token ? '' : 'jeton absent') });
    } else {
      const check = checkResponse(repTry, { shape: (j) => (j?.token ? '' : 'jeton absent') });
      if (!check.ok) ok(`POST /auth/login (${REP.email})`, false, check.why);
      repLogin = check.ok ? check.payload : null;
    }
    repToken = repLogin?.token ?? null;

    // --- rep n°2 : le « collègue » des tests de cloisonnement ---------------
    // Toujours éphémère : aucun compte de test ne doit survivre au gate.
    const rep2Email = `verif-f-collegue-${Date.now()}@crm.test`;
    const rep2Created = await api(adminToken, 'POST', '/auth/register', {
      name: 'Vérif Terrain collègue', email: rep2Email, password: 'verif-f-collegue-1234', role: 'demarcheur',
    }, { shape: (j) => (j?.id ? '' : 'compte créé sans id') });
    if (rep2Created === null) throw new Error('deuxième commercial impossible à créer');
    tempRepIds.push(rep2Created.id);
    rep2Token = (await api(null, 'POST', '/auth/login', { email: rep2Email, password: 'verif-f-collegue-1234' },
      { shape: (j) => (j?.token ? '' : 'jeton absent') }))?.token ?? null;

    ok('sessions admin + rep + collègue', !!adminToken && !!repToken && !!rep2Token);
    if (!repToken || !rep2Token) throw new Error('session commerciale indisponible : scénarios sans valeur');

    const stamp = Date.now();

    // --- prospects de test -------------------------------------------------
    const contact = await api(repToken, 'POST', '/contacts', { businessName: `Terrain ${stamp}`, phone: '+41 79 000 11 22' }, { shape: (j) => (j?.id ? '' : 'prospect créé sans id') });
    if (contact) contactIds.push(contact.id);
    okAvec(contact, 'rep : prospect de test', (c) => !!c.id, (c) => `id=${c.id}`);
    // Prospect du collègue : il portera le devis que le rep n°1 ne doit pas voir.
    const rep2Contact = await api(rep2Token, 'POST', '/contacts', { businessName: `Terrain collègue ${stamp}` }, { shape: (j) => (j?.id ? '' : 'prospect créé sans id') });
    if (rep2Contact) contactIds.push(rep2Contact.id);
    okAvec(rep2Contact, 'collègue : son propre prospect', (c) => !!c.id, (c) => `id=${c.id}`);
    // Sans prospects, les scénarios suivants n'auraient aucun sens : on arrête
    // proprement (le `finally` purge quand même) plutôt que de laisser une
    // exception brute masquer la cause réelle de l'échec.
    if (!contact || !rep2Contact) throw new Error('prospects de test non créés : scénarios sans valeur');

    // 1. bootstrap hors-ligne
    const boot = await api(repToken, 'GET', '/field/bootstrap', null, {
      shape: (j) => (Array.isArray(j?.items) && Array.isArray(j?.scripts) ? '' : 'items/scripts manquants ou mal formés'),
    });
    okAvec(boot, 'bootstrap hors-ligne', (b) => Array.isArray(b.items) && Array.isArray(b.scripts),
      (b) => `${b.items.length} actions, ${b.scripts.length} scripts`);

    // 2-4. idempotence clientRef : le cœur de la synchronisation hors-ligne
    const refs = [ref(), ref(), ref()];
    const firstPass = [];
    for (const r of refs) {
      firstPass.push(await req(repToken, 'POST', '/calls', { contactId: contact.id, result: 'pas_decroche', clientRef: r }));
    }
    // Un `200` sans contrôle du content-type n'est PAS une preuve : le fallback
    // SPA sert `index.html` en 200 sur toute route qu'il ne connaît pas. Chaque
    // assertion positive de ce bloc exige donc du JSON PARSÉ, en plus du statut.
    const firstOk = firstPass.map((c) => isJsonResponse(c) && c.status === 200 && typeof c.json?.id === 'number');
    ok('3 appels hors-ligne enregistrés', firstOk.every(Boolean),
      firstPass.map((c) => (c.json?.id ?? `HTTP ${c.status} ${c.contentType || 'sans content-type'}`)).join(', '));

    const replay = [];
    for (const r of refs) {
      replay.push(await req(repToken, 'POST', '/calls', { contactId: contact.id, result: 'pas_decroche', clientRef: r }));
    }
    const sameIds = firstOk.every(Boolean)
      && replay.every((c, i) => isJsonResponse(c) && c.status === 200 && c.json?.id === firstPass[i].json?.id);
    ok('rejeu séquentiel du même clientRef = aucun doublon', sameIds,
      `ids rejoués : ${replay.map((c) => c.json?.id ?? `HTTP ${c.status}`).join(', ')}`);

    const extraRef = ref();
    const extra = await req(repToken, 'POST', '/calls', { contactId: contact.id, result: 'interesse', clientRef: extraRef });
    const extraAgain = await req(repToken, 'POST', '/calls', { contactId: contact.id, result: 'interesse', clientRef: extraRef });
    ok('un clientRef inconnu crée bien un appel',
      isJsonResponse(extra) && extra.status === 200 && typeof extra.json?.id === 'number'
        && isJsonResponse(extraAgain) && extraAgain.status === 200 && extraAgain.json?.id === extra.json?.id,
      `id=${extra.json?.id ?? `HTTP ${extra.status}/${extraAgain.status}`}`);

    // --- 4b. rejeu CONCURRENT : la course que le rejeu séquentiel n'exerce pas ---
    //
    // Le rejeu séquentiel attend la réponse du premier appel : l'insertion est
    // terminée quand le second arrive, un « SELECT puis INSERT » suffit. En
    // hors-ligne, la même entrée est REJOUÉE plusieurs fois dans le même tick
    // (deux onglets ouverts, la synchro automatique + un envoi manuel) : les
    // requêtes partent ensemble, toutes les unes passent le SELECT avant le
    // moindre INSERT. Sans arbitrage atomique, le perdant viole l'index unique
    // `client_ref`, tombe dans le catch et répond 500 — et la file le
    // reprogramme à l'infini.
    //
    // On mesure le nombre RÉEL de lignes (pas les ids renvoyés) : c'est la
    // seule façon de prouver qu'une seule ligne a été écrite par clientRef.
    const CONCURRENCY = 5;
    const ROUNDS = 3;
    for (let round = 1; round <= ROUNDS; round += 1) {
      const avant = await countCalls(repToken, contact.id);
      // UN SEUL clientRef répliqué N fois : c'est le rejeu, pas N premiers
      // envois. Les promesses sont créées puis attendues ensemble — aucune
      // requête n'est attendue avant que les autres soient parties.
      const clientRef = ref();
      const refsDuTour = Array.from({ length: CONCURRENCY }, () => clientRef);
      const distincts = new Set(refsDuTour).size;
      const reponses = await Promise.all(
        refsDuTour.map((r) => req(repToken, 'POST', '/calls', { contactId: contact.id, result: 'pas_decroche', clientRef: r })),
      );
      const apres = await countCalls(repToken, contact.id);

      const statuts = reponses.map((c) => c.status);
      ok(`tour ${round} : ${CONCURRENCY} rejeux concurrents du même clientRef, tous en 200`,
        statuts.every((s) => s === 200), statuts.join('/'));

      const ids = reponses.map((c) => c.json?.id);
      ok(`tour ${round} : un seul appel servi pour tous les rejeux`,
        reponses.every((c) => isJsonResponse(c)) && new Set(ids).size === 1 && ids.every((i) => typeof i === 'number'),
        `ids : ${ids.join(', ') || 'aucun'} · types : ${reponses.map((c) => c.contentType || 'aucun').join(' · ')}`);

      const delta = avant !== null && apres !== null ? apres - avant : null;
      ok(`tour ${round} : une seule ligne écrite par clientRef`, delta === distincts,
        `delta réel = ${delta === null ? '?' : delta}, attendu ${distincts} (avant=${avant}, après=${apres})`);
    }

    // 5. argumentaires
    const de = await api(repToken, 'GET', '/scripts?language=de', null, {
      shape: (j) => (Array.isArray(j?.scripts) ? '' : 'scripts absent ou non tableau'),
    });
    okAvec(de, 'argumentaires DE servies', (j) => j.scripts.length > 0, (j) => `${j.scripts.length} script(s)`);
    const title = `Argumentaire test ${stamp}`;
    const created = await api(adminToken, 'POST', '/scripts', { language: 'fr', kind: 'appel', title, body: 'Texte de test.', position: 99 }, { status: 201, shape: (j) => (j?.id ? '' : 'script créé sans id') });
    okAvec(created, 'admin crée un argumentaire', (s) => !!s.id, (s) => `id=${s.id}`);
    const dupScript = await req(adminToken, 'POST', '/scripts', { language: 'fr', kind: 'appel', title, body: 'Autre texte.', position: 98 });
    ok('doublon d’argumentaire rejeté (409)', dupScript.status === 409, `HTTP ${dupScript.status}`);
    const repScript = await req(repToken, 'POST', '/scripts', { language: 'fr', kind: 'appel', title: `X ${stamp}`, body: 'y' });
    ok('rep ne peut pas créer d’argumentaire', repScript.status === 403, `HTTP ${repScript.status}`);
    if (created) {
      await api(adminToken, 'PUT', `/scripts/${created.id}`, { active: false });
      // Liste réellement lue ET contrôlée : avant le correctif, un 500 donnait
      // `{error}` puis `|| []`, et `.some()` rendait false → « invisible » vert.
      const after = await api(repToken, 'GET', '/scripts?language=fr', null, {
        shape: (j) => (Array.isArray(j?.scripts) ? '' : 'scripts absent ou non tableau'),
      });
      okAvec(after, 'argumentaire désactivé invisible',
        (j) => j.scripts.length > 0 && !j.scripts.some((s) => s.id === created.id),
        (j) => `${j.scripts.length} script(s) réellement lus, aucun ne porte l’id ${created.id}`);
    }

    // 6. agenda
    const agenda = await api(repToken, 'GET', '/agenda', null, {
      shape: (j) => (Array.isArray(j?.meetings) ? '' : 'meetings absent ou non tableau'),
    });
    okAvec(agenda, 'agenda servi', (a) => Array.isArray(a.meetings), (a) => `${a.meetings.length} RDV`);
    const badRange = await req(repToken, 'GET', '/agenda?from=pas-une-date');
    ok('plage de dates invalide rejetée', badRange.status === 400, `HTTP ${badRange.status}`);

    // 7. devis partageable
    const quote = await api(repToken, 'POST', '/quotes', { contactId: contact.id, label: `Devis ${stamp}`, amount: 1234, expiresInDays: 30 }, {
      status: 201,
      shape: (j) => (typeof j?.token === 'string' && j.token.length >= 20 ? '' : 'jeton opaque absent ou trop court'),
    });
    okAvec(quote, 'devis partagé (lien opaque)', (q) => !!q.token, (q) => `url=${q.url}`);
    const publicView = await req(null, 'GET', `/q/${quote?.token}`, null, true);
    // La vue publique rend du JSON : exiger le content-type écarte le 200
    // text/html du fallback SPA, qui passerait le test de statut ET contiendrait
    // le nom du devis sans être le devis.
    ok('vue publique sans authentification',
      publicView.status === 200 && isJsonResponse(publicView) && publicView.text.includes('1234'),
      `HTTP ${publicView.status} · ${publicView.contentType || 'sans content-type'} · ${publicView.text.slice(0, 60).replace(/\n/g, ' ')}`);
    const views = await api(repToken, 'GET', `/quotes/${quote?.id}/views`, null, {
      shape: (j) => (Array.isArray(j?.views) ? '' : 'views absent ou non tableau'),
    });
    okAvec(views, 'journal des consultations', (j) => j.views.length === 1, (j) => `${j.views.length} vue(s)`);
    const missingQuote = await req(null, 'GET', '/q/token-inexistant-1234', null, true);
    ok('devis inconnu → 404', missingQuote.status === 404, `HTTP ${missingQuote.status}`);

    // --- 9. cloisonnement des devis + secret du lien public -------------------
    //
    // Le collègue crée SON devis d'abord : sans ligne dans SA liste, l'assertion
    // « aucun champ token » vérifierait un tableau vide et passerait toujours.
    const quote2 = await api(rep2Token, 'POST', '/quotes', { contactId: rep2Contact.id, label: `Devis collègue ${stamp}`, amount: 4321, expiresInDays: 30 }, {
      status: 201,
      shape: (j) => (j?.id ? '' : 'devis créé sans id'),
    });
    okAvec(quote2, 'collègue : devis créé sur son propre prospect', (q) => !!q.id, (q) => `id=${q.id}`);

    const listeRep2 = await api(rep2Token, 'GET', '/quotes', null, {
      shape: (j) => (Array.isArray(j?.quotes) ? '' : 'quotes absent ou non tableau'),
    });
    okAvec(listeRep2, 'la liste du rep est réellement lue (preuve examinée)', (j) => j.quotes.length > 0,
      (j) => `${j.quotes.length} devis listés`);
    // Les identifiants sont repris en `null` si leur création a échoué (le gate
    // l'a déjà signalé) : sans cette garde, une comparaison avec `undefined` ne
    // rencontrerait jamais de ligne — l'assertion passerait au vert sans rien
    // avoir réellement comparé.
    const quoteId = quote?.id ?? null;
    const quote2Id = quote2?.id ?? null;
    okAvec(listeRep2, 'un rep ne voit que ses propres devis',
      (j) => quoteId !== null && quote2Id !== null
        && j.quotes.some((q) => q.id === quote2Id) && !j.quotes.some((q) => q.id === quoteId),
      (j) => `devis #${quoteId} absent, devis #${quote2Id} présent — ${j.quotes.length} ligne(s) inspectée(s)`);
    okAvec(listeRep2, 'aucun jeton de lien public dans la liste d’un rep',
      (j) => j.quotes.every((q) => !('token' in q)),
      (j) => `${j.quotes.filter((q) => 'token' in q).length} ligne(s) exposent un token`);

    // Un rep ne peut pas forger un lien public sur le prospect d'un collègue.
    const forge = await req(rep2Token, 'POST', '/quotes', { contactId: contact.id, label: `Devis forgé ${stamp}`, amount: 999999 });
    ok('rep ne peut pas créer de devis sur le contact d’un collègue', forge.status === 403 && isJsonResponse(forge),
      `HTTP ${forge.status} · ${forge.contentType || 'sans content-type'}${forge.json?.error ? ` · ${forge.json.error}` : ''}`);
    // ... et le refus vient bien de l'API (un 403 text/html serait la page de
    // repli du frontend servie sur une route inexistante pour ce rôle).
    ok('le refus de devis forgé est un refus d’API (JSON)', forge.status === 403 && isJsonResponse(forge),
      `${forge.contentType || 'sans content-type'} · ${(forge.body || '').slice(0, 60)}`);

    // Même famille de fuite, autre porte : le JOURNAL des consultations. Avant
    // le cloisonnement, un rep pouvait lire les vues des devis d'un collègue
    // (qui a ouvert le lien, quand) — le 403 doit ici aussi être effectif.
    const journalCollegue = quote2Id !== null ? await req(repToken, 'GET', `/quotes/${quote2Id}/views`) : null;
    ok('rep ne peut pas lire le journal des consultations d’un devis de collègue',
      !!journalCollegue && journalCollegue.status === 403 && isJsonResponse(journalCollegue),
      `HTTP ${journalCollegue?.status ?? '?'} · ${journalCollegue?.contentType || 'sans content-type'}${journalCollegue?.json?.error ? ` · ${journalCollegue.json.error}` : ''}`);

    // Contrôle d'effet de bord : le 403 doit avoir empêché l'insertion, pas
    // seulement masqué la réponse. Vue admin = le parc complet.
    const parc = await api(adminToken, 'GET', '/quotes', null, {
      shape: (j) => (Array.isArray(j?.quotes) ? '' : 'quotes absent ou non tableau'),
    });
    okAvec(parc, 'le devis forgé n’a pas été écrit',
      (j) => j.quotes.length > 0 && !j.quotes.some((q) => q.label === `Devis forgé ${stamp}`),
      (j) => `parc admin : ${j.quotes.length} devis, aucun « Devis forgé »`);
    okAvec(parc, 'l’admin voit bien les devis des deux reps',
      (j) => quoteId !== null && quote2Id !== null
        && j.quotes.some((q) => q.id === quote2Id) && j.quotes.some((q) => q.id === quoteId),
      (j) => `parc admin : ${j.quotes.length} devis`);

    // --- gel d'archive : plus d'écriture sur une fiche archivée (409) --------
    const aArchiver = await api(repToken, 'POST', '/contacts', { businessName: `Terrain archivé ${stamp}` }, { shape: (j) => (j?.id ? '' : 'prospect créé sans id') });
    if (aArchiver) contactIds.push(aArchiver.id);
    const archive = aArchiver ? await req(adminToken, 'POST', `/contacts/${aArchiver.id}/archive`) : null;
    // 200 SANS content-type ne prouverait rien : le repli du SPA répond 200 en
    // text/html. Le contenu de la réponse est exigé comme partout ailleurs.
    okAvec(aArchiver, 'prospect archivé par l’admin',
      () => !!archive && archive.status === 200 && isJsonResponse(archive),
      `HTTP ${archive?.status} · ${archive?.contentType || 'sans content-type'}`);
    const noteInterdite = `NE DOIT JAMAIS PASSER ${stamp}`;
    const note = aArchiver ? await req(repToken, 'POST', `/contacts/${aArchiver.id}/notes`, { body: noteInterdite }) : null;
    ok('écriture refusée sur un prospect archivé (409)',
      !!note && note.status === 409 && isJsonResponse(note),
      `HTTP ${note?.status} · ${note?.contentType || 'sans content-type'}${note?.json?.error ? ` · ${note.json.error}` : ''}`);
    ok('le refus d’archive est un refus d’API (JSON)', !!note && note.status === 409 && isJsonResponse(note),
      `${note?.contentType || 'sans content-type'} · ${(note?.body || '').slice(0, 60)}`);
    // Contrôle d'effet de bord, comme pour le devis forgé : un 409 qui aurait
    // laissé passer l'insertion ne serait qu'un habillage. On relit les notes
    // du prospect en admin (lecture autorisée même archivé) et on exige que la
    // note interdite soit ABSENTE.
    const notesLues = aArchiver
      ? await api(adminToken, 'GET', `/contacts/${aArchiver.id}/notes`, null, {
        shape: (j) => (Array.isArray(j?.notes) ? '' : 'notes absent ou non tableau'),
      })
      : null;
    okAvec(notesLues, 'la note refusée n’a pas été écrite sur le prospect archivé',
      (j) => !j.notes.some((n) => n.body === noteInterdite),
      (j) => `${j.notes.length} note(s) relue(s), aucune « ${noteInterdite} »`);

    // --- 9b. gel d'archive : les TROIS autres écritures, pas seulement la note -
    //
    // Une note refusée en 409 ne prouve que le cas de la note. Or la règle
    // (« archivé = gelé ») est réimplémentée par route (`calls.ts`,
    // `referrals.ts`, `deals.ts`), et chacune avait son propre test qui ne
    // regardait QUE `assigned_to` : `archived_at` était lu par la requête et
    // jamais par le code. Un appel, une recommandation ou un deal s'écrivaient
    // donc encore sur une fiche gelée, en 200 — et le prospect réapparaissait
    // dans l'historique et les compteurs alors qu'il était supposé disparu.
    //
    // Chaque refus est relu pour prouver qu'il n'a rien laissé derrière lui :
    // un 409 « habillé » d'un INSERT réussi est le pire des deux mondes.
    if (aArchiver) {
      // (a) APPEL — route `calls.ts`, gate d'entrée sur `archived_at`. Le
      // `clientRef` est unique et inutilisé : si l'écriture passait, elle
      // créerait une ligne RÉELLEMENT nouvelle, que le décompte verrait.
      const appelsAvant = await countCalls(adminToken, aArchiver.id);
      const appelGele = await req(repToken, 'POST', '/calls', { contactId: aArchiver.id, result: 'pas_decroche', clientRef: ref() });
      const appelsApres = await countCalls(adminToken, aArchiver.id);
      ok('appel refusé sur un prospect archivé (409)',
        appelGele.status === 409 && isJsonResponse(appelGele),
        `HTTP ${appelGele.status} · ${appelGele.contentType || 'sans content-type'} · ${(appelGele.body || '').slice(0, 60)}`);
      okAvec(appelsAvant !== null ? appelsApres : null, 'l’appel refusé n’a pas été écrit',
        (apres) => appelsAvant !== null && apres === appelsAvant,
        (apres) => `${appelsAvant ?? '?'} appel(s) avant, ${apres} après — attendu inchangé`);

      // (b) RECOMMANDATION — route `referrals.ts`, même trou.
      const recoGele = await req(repToken, 'POST', '/referrals', { sourceContactId: aArchiver.id, referredName: `Interdite ${stamp}` });
      ok('recommandation refusée sur un prospect archivé (409)',
        recoGele.status === 409 && isJsonResponse(recoGele),
        `HTTP ${recoGele.status} · ${recoGele.contentType || 'sans content-type'} · ${(recoGele.body || '').slice(0, 60)}`);
      // Relecture admin : l'archivage ne ferme PAS la lecture, donc cette liste
      // est censée être lisible — et vide de notre recommandation.
      const recosLues = await api(adminToken, 'GET', `/referrals/contact/${aArchiver.id}`, null, {
        shape: (j) => (Array.isArray(j?.referrals) ? '' : 'referrals absent ou non tableau'),
      });
      okAvec(recosLues, 'la recommandation refusée n’a pas été écrite',
        (j) => !j.referrals.some((r) => r.referredName === `Interdite ${stamp}`),
        (j) => `${j.referrals.length} recommandation(s) relue(s), aucune « Interdite ${stamp} »`);

      // (c) DEAL — route `deals.ts`. Cas distinct : le deal a ici son propre
      // prospect de référence, donc c'est bien le GEL qui doit répondre.
      const dealGele = await req(repToken, 'POST', '/deals', { contactId: aArchiver.id, amount: 3141 });
      ok('deal refusé sur un prospect archivé (409)',
        dealGele.status === 409 && isJsonResponse(dealGele),
        `HTTP ${dealGele.status} · ${dealGele.contentType || 'sans content-type'} · ${(dealGele.body || '').slice(0, 60)}`);
      const dealsGeles = await api(adminToken, 'GET', `/deals?contactId=${aArchiver.id}&limit=100`, null, {
        shape: (j) => (Array.isArray(j?.deals) ? '' : 'deals absent ou non tableau'),
      });
      okAvec(dealsGeles, 'le deal refusé n’a pas été écrit',
        (j) => j.deals.length === 0,
        (j) => `${j.deals.length} deal(s) sur le contact archivé — attendu 0`);

      // Témoin de non-vacance : le gel doit distinguer ARCHIVÉ de simplement
      // « pas encore gelé ». Le même appel sur un prospect actif du même rep
      // doit être accepté — sinon « 409 partout » ferait passer ce gate.
      const temoinActif = await req(repToken, 'POST', '/calls', { contactId: contact.id, result: 'pas_decroche', clientRef: ref() });
      ok('témoin : le même appel est accepté sur un prospect actif',
        temoinActif.status === 200 && isJsonResponse(temoinActif) && !!temoinActif.json?.id,
        `HTTP ${temoinActif.status}${temoinActif.json?.id ? ` · appel #${temoinActif.json.id}` : ''}`);
    }
  } finally {
    for (const id of contactIds) {
      await req(adminToken, 'POST', `/contacts/${id}/archive`);
    }
    for (const id of tempRepIds) {
      // La purge doit RÉUSSIR : un DELETE qui échoue en silence empile des
      // comptes de test qui faussent les gates suivants.
      const del = await req(adminToken, 'DELETE', `/auth/users/${id}`);
      // Le contrat HTTP de la route est vérifié séparément de la disparition —
      // les mélanger était le défaut : la route répondait 200 en DÉSACTIVANT,
      // donc l'assertion était verte pendant que le compte restait en base.
      const routeOk = del.status === 200 && isJsonResponse(del) && del.json?.success === true;
      const purge = await purgerComptesDeTest([id]);
      if (purge.avertissement) console.warn(`  ! ${purge.avertissement}`);
      ok(`compte commercial de test supprimé (${id})`,
        routeOk && purge.ok,
        `HTTP ${del.status} · ${del.contentType || 'sans content-type'} · ${purge.detail}`);
    }
  }
}

main()
  .then(() => {
    const passed = results.filter(Boolean).length;
    console.log(`verify-field : ${passed}/${results.length} vert${passed === results.length ? ' — tout est vert.' : ` — ${results.length - passed} échec(s).`}`);
    process.exit(results.every(Boolean) ? 0 : 1);
  })
  .catch((err) => {
    console.error('verify-field : crash', err);
    process.exit(1);
  });