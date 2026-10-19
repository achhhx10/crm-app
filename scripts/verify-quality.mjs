#!/usr/bin/env node
/**
 * Gate « pilotage & qualité » (cahier des charges P4, DoD : « fusion de
 * doublons tracée dans l'audit ; écart objectif live »).
 *
 * Scénario :
 *   0. auto-test du garde-fou de réponse (0 requête) : un gate qui ne sait pas
 *      échouer ne prouve rien — le validateur doit REJETER un 500, un 200
 *      text/html (fallback SPA) et une coupure réseau ;
 *   1. console qualité : deux prospects avec le MÊME téléphone → 1 groupe ;
 *   2. fusion : le survivant garde l'id, le doublon est archivé + merged_into ;
 *   3. l'audit contient l'entrée « merge » avec avant/après ;
 *   4. le doublon n'apparaît plus dans les listes actives — assertion faite
 *      sur une liste RÉELLEMENT lue (avant : `|| []` faisait passer un 500) et
 *      contre-éprouvée par un témoin (le survivant doit être présent) ;
 *   5. prévisionnel : devis en cours → scénarios low ≤ central ≤ high ;
 *   6. poids de stage : la probabilité est modifiable par l'admin ;
 *   7. objectifs : la console affiche l'écart réel en % ;
 *   8. cloisonnement des chiffres : un rep ne voit QUE ses propres devis dans
 *      /api/dashboard/diagnostics (avant : le portefeuille entier) ;
 *   8b. même fuite, seconde porte : /api/dashboard/sources (grille d'origine)
 *      était scopée sur la période seule — le CA signé de tous les collègues
 *      y apparaissait à côté des prospects du rep ;
 *   8c. attribution : un rep ne peut ni créer un devis sur le contact d'un
 *      collègue (403) ni y déplacer le sien (PUT /api/deals/:id) — les deux
 *      réécrivaient le prévisionnel de la direction sur une fiche d'autrui ;
 *   8d. recherche par téléphone : ≥ 4 chiffres doit répondre 200 ET rendre des
 *      résultats (le motif LIKE mal généré faisait un 500 sur TOUTE recherche
 *      numérique — c'est le bug qui a motivé ce gate) ;
 *   9. export opt-out CSV : en-tête + ligne du prospect DNC (preuve LOPD),
 *      content-type `text/csv` exigé (un 200 text/html n'est pas un export) ;
 *  10. rétention : aperçu (dry-run) sans supprimer, purge refusée sans confirmation ;
 *  11. le rep ne peut rien voir de tout ça (403), et chaque refus est bien du
 *      JSON émis par l'API — pas la page de repli du SPA en 200.
 *  12. villes : /api/contacts/cities répond en moins de 2 s (la déduplication
 *      SQL a remplacé un Array#indexOf quadratique qui gelait l'event loop).
 *   Nettoyage : prospects archivés, reps temporaires supprimés (asserté).
 *
 * Usage :
 *   CRM_EMAIL=... CRM_PASSWORD=... API_URL=http://localhost:3001/api node scripts/verify-quality.mjs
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
      signal: AbortSignal.timeout(30_000),
    });
    // La lecture du corps est dans le même `try` : un corps qui ne se termine
    // pas doit rester un ÉCHEC EXPLICITE, pas une exception perdue que rien ne
    // rattacherait à une assertion.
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
// Régression à ne jamais rejouer : `!(list.json?.contacts || []).some(...)`
// quand l'API répond 500. Le corps vaut `{error}`, l'accès `undefined`, le
// repli `[]`, `.some()` renvoie `false` et l'assertion passe — le gate
// annonçait « doublon absent des prospects actifs » alors que la recherche par
// téléphone renvoyait 500 en production. Même piège avec un statut 200 : le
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

/**
 * Auto-test du garde-fou (0 requête réseau).
 *
 * On repasse dans le validateur les réponses exactes qui avaient fait passer le
 * gate avant le correctif — dont le cas historique de ce gate (un 500 sur une
 * liste de prospects). Si l'une d'elles est acceptée, le garde-fou est cassé :
 * ce gate s'arrête ici en rouge au lieu de valider le reste au vert.
 */
function gardeFouSelfTest() {
  const shapeContacts = (j) => (Array.isArray(j?.contacts) ? '' : 'contacts absent ou non tableau');
  const cas = [
    ['un 500 sur la liste des prospects', { status: 500, json: { error: 'Erreur serveur' }, body: '{"error":"Erreur serveur"}', contentType: JSON_CT }, { shape: shapeContacts }, false],
    ['un 200 text/html (fallback SPA)', { status: 200, json: null, body: '<!doctype html><html>', contentType: 'text/html; charset=utf-8' }, {}, false],
    ['une coupure réseau', { status: 0, json: null, body: '', contentType: '', networkError: 'ECONNREFUSED' }, {}, false],
    ['un 200 JSON sans le champ attendu', { status: 200, json: { error: 'Route introuvable' }, body: '{}', contentType: JSON_CT }, { shape: shapeContacts }, false],
    ['un 200 JSON conforme', { status: 200, json: { contacts: [] }, body: '{"contacts":[]}', contentType: JSON_CT }, { shape: shapeContacts }, true],
  ];
  for (const [label, res, spec, attendu] of cas) {
    const accepte = checkResponse(res, spec).ok;
    ok(`garde-fou : ${label} doit être ${attendu ? 'accepté' : 'rejeté'}`, accepte === attendu, `accepté=${accepte}`);
  }

  // Le garde-fou ne vaut que si l'assertion DÉPENDANTE cesse d'être vacante.
  // On sonde `okAvec` lui-même, avec un prédicat qui rendrait `true` : sur une
  // réponse non conforme, l'assertion doit quand même compter UN échec — jamais
  // être sautée, jamais être « vraie par absence de donnée ». En face, sur une
  // réponse conforme, elle doit rester évaluable (sinon la sonde compterait des
  // échecs partout et ne prouverait plus rien).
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

const stamp = Date.now();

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
    // n'existe pas dans toutes les bases (les gates antérieurs ont purgé les
    // comptes qu'ils créaient), et la branche de repli ci-dessous est prévue.
    // Le compter en rouge ferait échouer le gate sur un état normal.
    //
    // Le piège inverse, en revanche, reste fermé : un 500, un 403, ou un statut
    // 0 (coupure réseau) ne doivent PAS être lus comme « le compte n'existe
    // pas » — au premier coup, un 500 sur `/auth/login` signifiait « API en
    // panne », pas « absent ». Ici, seul le 401 ouvre le repli ; tout le reste
    // passe par `checkResponse` et compte un échec nommé.
    let repLogin = null;
    const repTry = await req(null, 'POST', '/auth/login', REP);
    if (repTry.status === 401) {
      const created = await api(adminToken, 'POST', '/auth/register', {
        name: 'Vérif Qualité', email: `verif-q-${Date.now()}@crm.test`, password: 'verif-q-1234', role: 'demarcheur',
      }, { shape: (j) => (j?.id ? '' : 'compte créé sans id') });
      if (created === null) throw new Error('rep temporaire impossible à créer');
      tempRepIds.push(created.id);
      repLogin = await api(null, 'POST', '/auth/login', { email: created.email, password: 'verif-q-1234' },
        { shape: (j) => (j?.token ? '' : 'jeton absent') });
    } else {
      const check = checkResponse(repTry, { shape: (j) => (j?.token ? '' : 'jeton absent') });
      if (!check.ok) ok(`POST /auth/login (${REP.email})`, false, check.why);
      repLogin = check.ok ? check.payload : null;
    }
    repToken = repLogin?.token ?? null;

    // --- rep n°2 : le « collègue » sans portefeuille, témoin du cloisonnement
    // des chiffres. Toujours éphémère : aucun compte de test ne doit survivre.
    const rep2Email = `verif-q-collegue-${Date.now()}@crm.test`;
    const rep2Created = await api(adminToken, 'POST', '/auth/register', {
      name: 'Vérif Qualité collègue', email: rep2Email, password: 'verif-q-collegue-1234', role: 'demarcheur',
    }, { shape: (j) => (j?.id ? '' : 'compte créé sans id') });
    if (rep2Created === null) throw new Error('deuxième commercial impossible à créer');
    tempRepIds.push(rep2Created.id);
    rep2Token = (await api(null, 'POST', '/auth/login', { email: rep2Email, password: 'verif-q-collegue-1234' },
      { shape: (j) => (j?.token ? '' : 'jeton absent') }))?.token ?? null;

    ok('sessions admin + rep + collègue', !!adminToken && !!repToken && !!rep2Token);
    if (!repToken || !rep2Token) throw new Error('session commerciale indisponible : scénarios sans valeur');

    // Un téléphone partagé : le cas réel « le même commerce saisi deux fois ».
    const sharedPhone = '+41 79 555 12 34';
    const a = await api(adminToken, 'POST', '/contacts', { businessName: `Qualité A ${stamp}`, phone: sharedPhone, email: `qa-${stamp}@exemple.ch` }, { shape: (j) => (j?.id ? '' : 'prospect créé sans id') });
    const b = await api(adminToken, 'POST', '/contacts', { businessName: `Qualité B ${stamp}`, phone: sharedPhone, city: 'Delémont' }, { shape: (j) => (j?.id ? '' : 'prospect créé sans id') });
    const survivorId = a?.id ?? null;
    const dupId = b?.id ?? null;
    if (survivorId) contactIds.push(survivorId);
    if (dupId) contactIds.push(dupId);
    ok('doublon fabriqué (même téléphone)', !!survivorId && !!dupId, `ids ${dupId}/${survivorId}`);

    // 1. console qualité
    const quality = await api(adminToken, 'GET', `/admin/data-quality?search=${encodeURIComponent(`Qualité B ${stamp}`)}`, null, {
      shape: (j) => (typeof j?.duplicates?.total === 'number' && Array.isArray(j?.duplicates?.groups) ? '' : 'doublets.total / groups manquants ou mal formés'),
    });
    okAvec(quality, 'console qualité répond', (q) => q.duplicates.total >= 0,
      (q) => `${q.duplicates.total} groupe(s), ${q.missing?.phone ?? '?'} sans tél.`);
    okAvec(quality, 'doublon détecté et groupé',
      (q) => q.duplicates.groups.some((g) => g.ids.includes(dupId) && g.ids.includes(survivorId)),
      (q) => q.duplicates.groups.filter((g) => g.ids.includes(dupId)).map((g) => `${g.sample} · ids ${g.ids.join(',')}`).join(' | ') || 'non détecté');

    // 2. fusion
    const merged = await api(adminToken, 'POST', '/admin/data-quality/merge', { contactId: dupId, survivorId }, {
      shape: (j) => (j?.ok === true ? '' : 'fusion non confirmée'),
    });
    okAvec(merged, 'fusion effectuée', (m) => m.ok === true,
      (m) => `champs hérités : ${(m.inherited || []).join(', ') || 'aucun'}`);
    const sameId = await api(adminToken, 'PUT', `/contacts/${survivorId}`, { notes: 'touché' }, { shape: (j) => (j?.id ? '' : 'id absent') });
    okAvec(sameId, 'le survivant reste editable (id conservé)', (s) => s.id === survivorId, (s) => `id=${s.id}`);

    // 3. audit
    const auditRes = await api(adminToken, 'GET', '/admin/audit?entity=contact', null, {
      shape: (j) => (Array.isArray(j?.audit) ? '' : 'audit absent ou non tableau'),
    });
    okAvec(auditRes, 'journal d’audit lisible', (x) => x.audit.length >= 0, (x) => `${x.audit.length} entrée(s)`);
    const mergeEntry = auditRes?.audit?.find((e) => e.action === 'merge') ?? null;
    ok('fusion tracée dans l’audit', !!mergeEntry, mergeEntry ? `#${mergeEntry.id} par ${mergeEntry.actorName ?? '?'}` : 'absente');

    // 4. le doublon a disparu des listes actives
    //    AVANT : `!(list.json?.contacts || []).some(...)` — un 500 valait `[]`,
    //    `.some()` rendait false et l'assertion passait au vert.
    //
    //    La recherche porte sur le TÉLÉPHONE PARTAGÉ, pas sur le nom du doublon.
    //    Les deux fiches portaient `+41 79 555 12 34` : après fusion, la seule
    //    qui doit sortir de la liste active est la survivante. Chercher par le
    //    nom du doublon rendait le contre-témoin (« le survivant est là »)
    //    INCAPABLE de jamais passer : ce nom n'appartient qu'à la fiche
    //    archivée. Une assertion qui ne peut pas être vraie n'est pas une
    //    preuve, c'est un bruit rouge permanent — on cherche donc un terme qui
    //    ramène les DEUX fiches avant fusion, et une seule après.
    const list = await api(adminToken, 'GET', `/contacts?search=${encodeURIComponent('5551234')}&archived=exclude&limit=50`, null, {
      shape: (j) => (Array.isArray(j?.contacts) ? '' : 'contacts absent ou non tableau'),
    });
    okAvec(list, 'liste des prospects actifs réellement lue', (l) => l.contacts.length > 0,
      (l) => `${l.contacts.length} résultat(s) pour le téléphone partagé`);
    okAvec(list, 'doublon absent des prospects actifs',
      (l) => !l.contacts.some((c) => c.id === dupId),
      (l) => `doublon #${dupId} absent de ${l.contacts.length} résultat(s)`);
    // Contre-témoin : le survivant, lui, DOIT être là. Sans lui, « absent »
    // se prouverait aussi bien avec une liste vide — c'est exactement le trou
    // que la garde-fou de forme ci-dessus ferme.
    okAvec(list, 'le survivant est bien présent (liste non faussée)',
      (l) => l.contacts.some((c) => c.id === survivorId),
      (l) => (l.contacts.some((c) => c.id === survivorId)
        ? `survivant #${survivorId} dans la liste`
        : `ids rendus : ${l.contacts.map((c) => c.id).join(', ') || 'aucun'}`));

    // 5. prévisionnel
    const deal = await api(adminToken, 'POST', '/deals', { contactId: survivorId, amount: 5000 }, { shape: (j) => (j?.id ? '' : 'deal créé sans id') });
    okAvec(deal, 'deal de test créé', (d) => !!d.id, (d) => `id=${d.id}`);
    const forecast = await api(adminToken, 'GET', '/admin/forecast', null, {
      shape: (j) => {
        const sc = j?.totals?.scenarios;
        if (!sc || typeof sc.low !== 'number' || typeof sc.central !== 'number' || typeof sc.high !== 'number') {
          return 'scenarios low/central/high absents ou non numériques';
        }
        return Array.isArray(j.byStage) && Array.isArray(j.probabilities) ? '' : 'byStage/probabilities absents ou mal formés';
      },
    });
    okAvec(forecast, 'prévisionnel calculé', (f) => f.totals.scenarios.low <= f.totals.scenarios.central
      && f.totals.scenarios.central <= f.totals.scenarios.high,
      (f) => `bas ${f.totals.scenarios.low} ≤ central ${f.totals.scenarios.central} ≤ haut ${f.totals.scenarios.high}`);
    okAvec(forecast, 'prévisionnel par étape', (f) => f.byStage.length > 0, (f) => `${f.byStage.length} étape(s)`);

    // 6. poids de stage modifiables
    //
    // Si la lecture du prévisionnel a échoué, ce bloc est SAUTÉ, pas deviné :
    // `before` retomberait sur une valeur par défaut et la restauration
    // écrirait cette valeur en base, perte de configuration sur un gate déjà
    // rouge. Le saut estbruité : deux assertions le disent explicitement.
    const probs = Array.isArray(forecast?.probabilities) ? forecast.probabilities : [];
    const before = probs.find((p) => p.stage === 'interesse')?.probability ?? null;
    const after = before === null ? null : Math.min(1, before + 0.1);
    if (before === null) {
      ok('poids de stage : scénario non évaluable (prévisionnel illisible)', false,
        'la probabilité « interesse » n’a pas pu être lue : aucune écriture n’a été tentée');
    }
    const setP = after === null ? null : await api(adminToken, 'PUT', '/admin/forecast/probabilities', { probabilities: [{ stage: 'interesse', probability: after }] }, {
      shape: (j) => (Array.isArray(j?.probabilities) ? '' : 'probabilities absent ou non tableau'),
    });
    // REAL en base : la valeur relue peut différer du double calculé en JS de
    // quelques ulp, on compare avec une tolérance et non une égalité stricte.
    okAvec(setP, 'probabilité de stage modifiable',
      (p) => {
        const ligne = p.probabilities.find((x) => x.stage === 'interesse');
        return !!ligne && Math.abs(ligne.probability - after) < 0.001;
      },
      (p) => `interesse ${probs.find((x) => x.stage === 'interesse')?.probability} → ${p.probabilities.find((x) => x.stage === 'interesse')?.probability}`);
    // Restauration de la valeur d'origine : elle est elle-même CONTRÔLÉE. Un
    // gate qui laisse une probabilité de stage modifiée en production « parce
    // que la requête n'a pas été regardée » est un gate qui casse les gates
    // suivants — ici le prévisionnel des autres scénarios.
    const restaure = before === null ? null : await api(adminToken, 'PUT', '/admin/forecast/probabilities', { probabilities: [{ stage: 'interesse', probability: before }] }, {
      shape: (j) => (Array.isArray(j?.probabilities) ? '' : 'probabilities absent ou non tableau'),
    });
    okAvec(restaure, 'probabilité de stage restaurée (le gate ne laisse pas de trace)',
      (p) => {
        const l = p.probabilities.find((x) => x.stage === 'interesse');
        return !!l && Math.abs(l.probability - before) < 0.001;
      },
      (p) => `interesse → ${p.probabilities.find((x) => x.stage === 'interesse')?.probability} (attendu ${before})`);

    // 7. objectifs : écart live
    const board = await api(adminToken, 'GET', '/admin/targets/board', null, {
      shape: (j) => (Array.isArray(j?.rows) ? '' : 'rows absent ou non tableau'),
    });
    okAvec(board, 'console des objectifs répond', (bd) => Array.isArray(bd.rows),
      (bd) => `${bd.rows.length} commercial(s), période ${bd.periodStart}`);
    // `.every()` sur un tableau vide rend `true` : l'assertion n'a de valeur
    // que si les lignes ont été réellement lues (garde-fou de forme ci-dessus).
    okAvec(board, 'écart objectif calculé quand une cible existe',
      (bd) => bd.rows.length > 0 && bd.rows.every((r) => r.gapPercent === null || typeof r.gapPercent === 'number'),
      (bd) => bd.rows.filter((r) => r.gapPercent != null).map((r) => `${r.name} ${r.gapPercent}%`).join(', ') || 'aucune cible');

    // 8. cloisonnement des chiffres : /dashboard/diagnostics est lu en SQL brut,
    //    le filtre de propriété ne s'y applique donc pas tout seul. Un rep ne
    //    doit voir que SES devis ouverts, pas le portefeuille de la boîte.
    const diagShape = (j) => (typeof j?.openQuotes?.count === 'number' && typeof j?.cycle?.signedCount === 'number'
      ? '' : 'openQuotes.count / cycle.signedCount absents ou non numériques');
    const contactRep = await api(repToken, 'POST', '/contacts', { businessName: `Qualité chiffres ${stamp}` }, { shape: (j) => (j?.id ? '' : 'prospect créé sans id') });
    if (contactRep) contactIds.push(contactRep.id);
    const dealRep = await api(repToken, 'POST', '/deals', { contactId: contactRep?.id, amount: 4200 }, { shape: (j) => (j?.id ? '' : 'deal créé sans id') });
    okAvec(dealRep, 'le rep possède un devis ouvert à lui', (d) => !!d.id, (d) => `deal #${d.id}`);

    // Prospect du collègue : il porte les cibles des tests d'attribution (8c) et
    // la ligne de la grille d'origine (8b). Il est créé par le collègue, donc
    // `assigned_to = rep2` : c'est ce qui rend un 403 attendu sur toute
    // écriture du rep n°1.
    const contactCollegue = await api(rep2Token, 'POST', '/contacts', { businessName: `Qualité chiffres collègue ${stamp}` }, { shape: (j) => (j?.id ? '' : 'prospect créé sans id') });
    if (contactCollegue) contactIds.push(contactCollegue.id);
    okAvec(contactCollegue, 'collègue : son propre prospect (cible des tests d’attribution)',
      (c) => !!c.id, (c) => `id=${c.id}`);
    if (!contactCollegue) throw new Error('prospect du collègue non créé : les tests d’attribution ne sont pas évaluables');

    const diagRep = await api(repToken, 'GET', '/dashboard/diagnostics', null, { shape: diagShape });
    const diagCollegue = await api(rep2Token, 'GET', '/dashboard/diagnostics', null, { shape: diagShape });
    const diagAdmin = await api(adminToken, 'GET', '/dashboard/diagnostics', null, { shape: diagShape });
    okAvec(diagRep, 'le rep voit son propre devis dans son diagnostic',
      (d) => d.openQuotes.count >= 1, (d) => `${d.openQuotes.count} devis ouvert(s) (attendu ≥ 1)`);
    okAvec(diagCollegue, 'un rep sans portefeuille ne voit aucun deal d’un collègue',
      (d) => d.openQuotes.count === 0 && d.cycle.signedCount === 0,
      (d) => `${d.openQuotes.count} ouvert(s), ${d.cycle.signedCount} signé(s) — attendu 0/0`);
    // La comparaison croisée lit les TROIS réponses à la fois : elle doit donc
    // tolérer qu'une réponse contrôlée vienne de `null` (échec déjà enregistré
    // par `api`). Sans ce garde, un `diagAdmin` illisible transformerait le gate
    // en crash opaque au lieu de nommer le propriétaire cassé.
    const compte = (d) => (d && typeof d.openQuotes.count === 'number' ? d.openQuotes.count : null);
    okAvec(diagCollegue, 'le rep ne voit pas les chiffres du collègue',
      (d) => {
        const a = compte(diagAdmin);
        const r = compte(diagRep);
        return a !== null && r !== null && a > d.openQuotes.count && r > d.openQuotes.count;
      },
      (d) => `rep ${compte(diagRep)} · collègue ${d.openQuotes.count} · admin ${compte(diagAdmin)}`);

    // --- 8b. LA MÊME FUITE, SECONDE PORTE : /api/dashboard/sources ---------
    //
    // /diagnostics a été corrigé, mais l'agrégat voisin fut oublié : ici les
    // `prospects`/`qualified` sont scopés par `ownedContacts` alors que
    // `quotes`/`quotesAmount`/`signed`/`signedAmount` ne l'étaient que par la
    // PÉRIODE. Un commercial lisait donc « 1 prospect » (le sien) à côté du
    // chiffre d'affaires signé du portefeuille entier, regroupé par origine.
    //
    // Les deux prospects portent EXPLICITEMENT la même origine. C'est
    // indispensable : `rows` est construit à partir des contacts scopingés, donc
    // une origine propre au collègue n'apparaîtrait pas du tout dans SA
    // grille — et « le collègue ne voit rien » se prouverait avec une liste
    // vide, c'est-à-dire pour la mauvaise raison. Même origine = la ligne
    // existe pour les deux, et le compteur de devis du collègue est alors la
    // seule chose qui puisse distinguer la fuite de son absence.
    const SOURCE_PARTAGEE = `verif-q-partage-${stamp}`;
    // Les deux renommages sont CONTRÔLÉS : sans assertion, un PUT refusé
    // laisserait les prospects sur `google_maps` et les lignes ci-dessous
    // seraient simplement absentes — donc « zéro devis vu », pour la mauvaise
    // raison.
    const srcRepProp = await api(repToken, 'PUT', `/contacts/${contactRep.id}`, { source: SOURCE_PARTAGEE }, {
      shape: (j) => (j?.id === contactRep.id ? '' : 'autre fiche renvoyée'),
    });
    const srcColProp = await api(rep2Token, 'PUT', `/contacts/${contactCollegue.id}`, { source: SOURCE_PARTAGEE }, {
      shape: (j) => (j?.id === contactCollegue.id ? '' : 'autre fiche renvoyée'),
    });
    okAvec(srcRepProp, 'origine du prospect du rep posée',
      (c) => c.source === SOURCE_PARTAGEE, (c) => `source=${c.source}`);
    okAvec(srcColProp, 'origine du prospect du collègue posée (la MÊME)',
      (c) => c.source === SOURCE_PARTAGEE, (c) => `source=${c.source}`);

    const srcShape = (j) => (Array.isArray(j?.rows) ? '' : 'rows absent ou non tableau');
    const srcRep = await api(repToken, 'GET', '/dashboard/sources', null, { shape: srcShape });
    const srcCollegue = await api(rep2Token, 'GET', '/dashboard/sources', null, { shape: srcShape });
    const srcAdmin = await api(adminToken, 'GET', '/dashboard/sources', null, { shape: srcShape });
    const ligne = (s, src) => (s && Array.isArray(s.rows) ? s.rows.find((r) => r.source === src) ?? null : null);
    const devisDe = (s, src) => (ligne(s, src) ? Number(ligne(s, src).quotes) : null);
    const caDe = (s, src) => (ligne(s, src) ? Number(ligne(s, src).quotesAmount ?? 0) : null);

    // Témoins : les deux lignes doivent EXISTER, sinon les assertions
    // suivantes ne prouveraient rien (une origine absente vaut 0).
    okAvec(srcRep, 'origines : le rep voit sa ligne (témoin)',
      (s) => !!ligne(s, SOURCE_PARTAGEE) && Number(ligne(s, SOURCE_PARTAGEE).prospects) >= 1,
      (s) => `« ${SOURCE_PARTAGEE} » : ${ligne(s, SOURCE_PARTAGEE)?.prospects ?? '?'} prospect(s)`);
    okAvec(srcCollegue, 'origines : le collègue voit SA ligne (témoin)',
      (s) => !!ligne(s, SOURCE_PARTAGEE) && Number(ligne(s, SOURCE_PARTAGEE).prospects) >= 1,
      (s) => `« ${SOURCE_PARTAGEE} » : ${ligne(s, SOURCE_PARTAGEE)?.prospects ?? '?'} prospect(s), ${ligne(s, SOURCE_PARTAGEE)?.quotes ?? '?'} devis`);
    okAvec(srcRep, 'origines : le rep voit SON devis sur sa ligne',
      (s) => Number(ligne(s, SOURCE_PARTAGEE)?.quotes ?? 0) >= 1,
      (s) => `${ligne(s, SOURCE_PARTAGEE)?.quotes ?? '?'} devis, ${ligne(s, SOURCE_PARTAGEE)?.quotesAmount ?? '?'} CHF`);
    // L'assertion de non-régression : avant le correctif, le collègue lisait 1
    // devis et 4200 CHF sur la ligne qu'il voit — alors que son propre prospect
    // porte 0 devis. Elle porte sur la ligne RÉELLEMENT lue par le collègue,
    // pas sur une ligne cherchée ailleurs.
    okAvec(srcCollegue, 'origines : le collègue ne voit AUCUN devis du rep (fuite CA)',
      (s) => Number(ligne(s, SOURCE_PARTAGEE)?.quotes ?? 0) === 0
        && Number(ligne(s, SOURCE_PARTAGEE)?.quotesAmount ?? 0) === 0
        && Number(ligne(s, SOURCE_PARTAGEE)?.signed ?? 0) === 0
        && Number(ligne(s, SOURCE_PARTAGEE)?.signedAmount ?? 0) === 0,
      (s) => `« ${SOURCE_PARTAGEE} » : ${ligne(s, SOURCE_PARTAGEE)?.quotes ?? '?'} devis, ${ligne(s, SOURCE_PARTAGEE)?.quotesAmount ?? '?'} CHF, ${ligne(s, SOURCE_PARTAGEE)?.signed ?? '?'} signé(s) — attendu 0`);
    okAvec(srcCollegue, 'origines : le collègue ne voit aucun devis, quelle que soit l’origine',
      (s) => s.rows.every((r) => Number(r.quotes ?? 0) === 0 && Number(r.signed ?? 0) === 0),
      (s) => `${s.rows.length} ligne(s) : ${s.rows.map((r) => `${r.source}=${r.quotes}`).join(', ')}`);
    okAvec(srcAdmin, 'origines : l’admin garde la vue consolidée (1=1)',
      (s) => devisDe(s, SOURCE_PARTAGEE) !== null && devisDe(srcRep, SOURCE_PARTAGEE) !== null
        && devisDe(s, SOURCE_PARTAGEE) >= devisDe(srcRep, SOURCE_PARTAGEE),
      (s) => `admin ${devisDe(s, SOURCE_PARTAGEE)} devis / ${caDe(s, SOURCE_PARTAGEE)} CHF · rep ${devisDe(srcRep, SOURCE_PARTAGEE)} devis / ${caDe(srcRep, SOURCE_PARTAGEE)} CHF`);

    // --- 8c. attribution des devis -----------------------------------------
    //
    // `deals.ts` ne contrôlait que `deals.assigned_to` : la PROPRIÉTÉ DU
    // PROSPECT sous-jacent n'était jamais testée. Deux portes d'entrée, deux
    // faux chiffres pour la direction (`quality.ts` regroupe les devis par
    // `assigned_to` et y pondère le stage du prospect) :
    //   - POST /deals sur le contact d'un collègue : la vente partait au
    //     créditeur d'un prospect qui n'est pas le sien ;
    //   - PUT /deals/:id avec un `contactId` neuf : le deal pouvait être
    //     déplacé vers la fiche d'autrui, `contactId` faisant partie des
    //     champs mis à jour sans jamais être regardé.
    const dealSurContactCollegue = await req(repToken, 'POST', '/deals', { contactId: contactCollegue.id, amount: 4200 });
    ok('rep ne peut pas créer de devis sur le contact d’un collègue (403)',
      dealSurContactCollegue.status === 403 && isJsonResponse(dealSurContactCollegue),
      `HTTP ${dealSurContactCollegue.status} · ${dealSurContactCollegue.contentType || 'sans content-type'} · ${(dealSurContactCollegue.body || '').slice(0, 60)}`);

    const deplacement = await req(repToken, 'PUT', `/deals/${dealRep?.id}`, { contactId: contactCollegue.id });
    ok('rep ne peut pas déplacer son deal vers le contact d’un collègue (403)',
      deplacement.status === 403 && isJsonResponse(deplacement),
      `HTTP ${deplacement.status} · ${deplacement.contentType || 'sans content-type'} · ${(deplacement.body || '').slice(0, 60)}`);

    // Contrôle d'EFFET DE BORD : un 403 qui aurait laissé passer l'écriture ne
    // serait qu'un habillage. On relit le parc en admin (seul rôle qui voit les
    // deux) et on exige que la fiche du collègue ne porte AUCUN deal, et que le
    // deal du rep soit resté sur SON contact.
    const dealsCollegue = await api(adminToken, 'GET', `/deals?contactId=${contactCollegue.id}&limit=100`, null, {
      shape: (j) => (Array.isArray(j?.deals) ? '' : 'deals absent ou non tableau'),
    });
    okAvec(dealsCollegue, 'aucun deal n’a été écrit sur le contact du collègue',
      (j) => j.deals.length === 0,
      (j) => `${j.deals.length} deal(s) sur le contact #${contactCollegue.id} — attendu 0`);
    const dealsRep = await api(adminToken, 'GET', `/deals?contactId=${contactRep.id}&limit=100`, null, {
      shape: (j) => (Array.isArray(j?.deals) ? '' : 'deals absent ou non tableau'),
    });
    okAvec(dealsRep, 'le deal du rep est resté sur SON contact (pas de déplacement)',
      (j) => dealRep?.id != null && j.deals.some((d) => d.id === dealRep.id),
      (j) => `${j.deals.length} deal(s) sur le contact #${contactRep.id}, dont le deal #${dealRep?.id ?? '?'}`);

    // --- 8d. recherche par téléphone : ≥ 4 chiffres --------------------------
    //
    // Le bug qui a motivé ce gate : le motif LIKE du téléphone était construit
    // avec un littéral `'%'` laissé en dehors du paramètre lié, donc PostgreSQL
    // levait 42601 et la route renvoyait 500 sur TOUTE recherche contenant au
    // moins 4 chiffres — c'est-à-dire toutes les recherches terrain. Avant, le
    // gate ne le voyait pas : `list.json?.contacts || []` transformait le 500 en
    // liste vide, et l'assertion « aucun doublon dans la liste » passait au
    // vert. Ici la réponse passe par `api()` : un 500 est un ÉCHEC, pas un
    // tableau vide.
    //
    // Deux longueurs sont exercées : 4 chiffres — le seuil exact qui déclenche
    // la branche — et 7 chiffres, qui empruntent aussi la branche
    // `right(digitsPhone, n)`. Le téléphone du survivant est `+41 79 555 12 34`.
    for (const [label, terme] of [['4 chiffres', '5551'], ['7 chiffres', '5551234']]) {
      const recherche = await api(adminToken, 'GET', `/contacts?search=${encodeURIComponent(terme)}&limit=50`, null, {
        shape: (j) => (Array.isArray(j?.contacts) ? '' : 'contacts absent ou non tableau'),
      });
      okAvec(recherche, `recherche par téléphone (${label} : « ${terme} ») : 200 et résultats non vides`,
        (j) => j.contacts.length > 0,
        (j) => `${j.contacts.length} résultat(s)`);
      okAvec(recherche, `recherche par téléphone (${label}) : le prospect attendu est retrouvé`,
        (j) => j.contacts.some((c) => c.id === survivorId),
        (j) => (j.contacts.some((c) => c.id === survivorId)
          ? `prospect #${survivorId} trouvé`
          : `ids rendus : ${j.contacts.map((c) => c.id).join(', ') || 'aucun'}`));
    }

    // 9. export opt-out (preuve LOPD)
    // L'écriture est CONTRÔLÉE et non « à la volée » : sans cela, un PUT refusé
    // ou en 500 rendrait le prospect non-DNC, et l'assertion CSV échouerait
    // pour une cause invisible (elle rapportait « absent de la sortie »).
    const dnc = await api(adminToken, 'PUT', `/contacts/${survivorId}`, { dnc: 1, dncReason: 'refus_appel' }, {
      shape: (j) => (j?.id === survivorId ? '' : 'l’écriture a renvoyé une autre fiche'),
    });
    okAvec(dnc, 'prospect marqué DNC (précondition de l’export)', (c) => Number(c.dnc) === 1 && c.dncReason === 'refus_appel',
      (c) => `dnc=${c.dnc} · motif=${c.dncReason}`);
    const csv = await req(adminToken, 'GET', '/admin/compliance/optouts.csv', null, true);
    // Le CSV est du text/csv : exiger du JSON ici serait faux, mais exiger UN
    // type déclaré reste obligatoire — un fallback SPA servirait du HTML en 200.
    const csvOk = csv.status === 200 && (csv.contentType || '').toLowerCase().includes('text/csv');
    ok('export CSV des opt-outs', csvOk && csv.text.includes('motif_optout'),
      `HTTP ${csv.status} · ${csv.contentType || 'sans content-type'} · ${csv.text.split('\n').length - 1} ligne(s)`);
    // Même garde sur la seconde ligne : sans `csvOk`, « le prospect est dans le
    // CSV » se prouverait aussi bien avec un 200 text/html qui n'est pas du CSV.
    ok('opt-out exporté présent dans le CSV', csvOk && csv.text.includes(`Qualité A ${stamp}`),
      `${csv.text.split('\n').find((l) => l.includes(`Qualité A ${stamp}`))?.slice(0, 80) || 'absent de la sortie'}`);

    // 10. rétention : aperçu puis purge sûre
    const preview = await api(adminToken, 'GET', '/admin/retention/preview?eventsDays=3650&auditDays=3650', null, {
      shape: (j) => (typeof j?.events === 'number' && typeof j?.audit === 'number' ? '' : 'events/audit absents ou non numériques'),
    });
    okAvec(preview, 'aperçu de purge (dry-run)', (p) => p.events === 0 && p.audit === 0,
      (p) => `events=${p.events}, audit=${p.audit}`);
    const badPurge = await req(adminToken, 'POST', '/admin/retention/purge', { confirm: false });
    ok('purge sans confirmation refusée', badPurge.status === 400 && isJsonResponse(badPurge),
      `HTTP ${badPurge.status} · ${badPurge.contentType || 'sans content-type'}`);

    // 11. cloisonnement des routes de pilotage
    const forbidden = await Promise.all([
      req(repToken, 'GET', '/admin/data-quality'),
      req(repToken, 'POST', '/admin/data-quality/merge', { contactId: dupId, survivorId }),
      req(repToken, 'GET', '/admin/forecast'),
      req(repToken, 'GET', '/admin/targets/board'),
      req(repToken, 'GET', '/admin/compliance/optouts.csv', null, true),
    ]);
    ok('rep bloqué sur tout le pilotage', forbidden.length > 0 && forbidden.every((r) => r.status === 403),
      forbidden.map((r) => r.status).join('/'));
    // Un 403 « text/html » n'est pas un refus d'API : c'est la page de repli
    // servie par le frontend. On exige la preuve que c'est l'API qui a parlé.
    ok('les refus du rep sont des refus d’API (JSON), pas une page HTML',
      forbidden.every((r) => r.status === 403 && isJsonResponse(r)),
      forbidden.map((r) => r.contentType || 'sans content-type').join(' · '));

    // 12. villes : la déduplication doit rester côté SQL
    //
    // Avant, la route ramenait TOUTES les lignes de la table pour produire
    // quelques centaines de villes distinctes, puis dédupliquait en JavaScript
    // avec `Array#indexOf` : complexité carrée, event loop bloqué pendant des
    // dizaines de secondes, et le filtre du formulaire ville partait en timeout
    // une fois sur deux.
    //
    // Le seuil est asserted côté MESURE, pas côté promesse : la requête est
    // chronométrée, et le content-type est exigé comme partout ailleurs — un
    // 200 text/html servi vite ne serait pas la liste des villes.
    const t0 = Date.now();
    const villes = await req(adminToken, 'GET', '/contacts/cities');
    const ms = Date.now() - t0;
    const villesOk = checkResponse(villes, { shape: (j) => (Array.isArray(j) ? '' : 'la réponse n’est pas un tableau de villes') });
    if (!villesOk.ok) ok('GET /contacts/cities', false, villesOk.why);
    ok('liste des villes servie en moins de 2 s', villesOk.ok && ms < 2000,
      `${ms} ms · HTTP ${villes.status} · ${villes.contentType || 'sans content-type'}${villesOk.ok ? ` · ${villesOk.payload.length} ville(s)` : ''}`);
    // Témoin de discrimination : la liste a été réellement relue ET n'est pas
    // vide. Sans lui, « 0 ville » passerait pour une ville lente.
    okAvec(villesOk.ok ? villesOk.payload : null, 'liste des villes non vide (preuve relue)',
      (v) => v.length > 0 && v.every((x) => typeof x === 'string'),
      (v) => `${v.length} ville(s), toutes des chaînes`);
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
    console.log(`verify-quality : ${passed}/${results.length} vert${passed === results.length ? ' — tout est vert.' : ` — ${results.length - passed} échec(s).`}`);
    process.exit(results.every(Boolean) ? 0 : 1);
  })
  .catch((err) => {
    console.error('verify-quality : crash', err);
    process.exit(1);
  });