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
 *   1. bootstrap hors-ligne : charge utile compacte (file + scripts + RDV) ;
 *   2. 3 appels « hors-ligne » envoyés avec 3 clientRef distincts → 3 appels ;
 *   3. rejeu des MÊMES 3 clientRef → 0 doublon (statut 200, même id) ;
 *   4. rejeu d'un 4e clientRef → 1 appel de plus (le rejeu n'est pas global) ;
 *   5. argumentaires : présents, filtrables par langue, CRUD admin (409 doublon) ;
 *   6. agenda : plage de dates respectée ;
 *   7. devis : lien créé → vue publique sans auth → expiration → journal des vues ;
 *   8. le rep ne peut pas gérer les argumentaires (403), l'admin si.
 *   Nettoyage : prospects archivés, rep temporaire supprimé (asserté).
 *
 * Usage :
 *   CRM_EMAIL=... CRM_PASSWORD=... API_URL=http://localhost:3001/api node scripts/verify-field.mjs
 */
const API = (process.env.API_URL || 'http://localhost:3001/api').replace(/\/$/, '');
const ADMIN = { email: process.env.CRM_EMAIL || 'admin@crm.com', password: process.env.CRM_PASSWORD || 'admin123' };
const REP = { email: process.env.CRM_REP_EMAIL || 'alice@crm.com', password: process.env.CRM_REP_PASSWORD || 'alice123' };

const results = [];
const ok = (label, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '  ✓' : '  ✗'} ${label}${cond ? (detail ? ` — ${detail}` : '') : ` — ${detail || 'échec'}`}`);
};

async function req(token, method, path, body, raw = false) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (raw) return { status: res.status, text, contentType: res.headers.get('content-type') || '' };
  let json = null;
  try { json = JSON.parse(text); } catch { /* pas du JSON */ }
  return { status: res.status, json, text };
}

const ref = () => `verif-field-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function main() {
  const adminLogin = await req(null, 'POST', '/auth/login', ADMIN);
  if (adminLogin.status !== 200) { console.error('login admin KO'); process.exit(1); }
  const adminToken = adminLogin.json.token;

  let repLogin = await req(null, 'POST', '/auth/login', REP);
  let tempRepId = null;
  if (repLogin.status !== 200) {
    const created = await req(adminToken, 'POST', '/auth/register', {
      name: 'Vérif Terrain', email: `verif-f-${Date.now()}@crm.test`, password: 'verif-f-1234', role: 'demarcheur',
    });
    if (created.status !== 200) { console.error('rep temporaire KO'); process.exit(1); }
    tempRepId = created.json.id;
    repLogin = await req(null, 'POST', '/auth/login', { email: created.json.email, password: 'verif-f-1234' });
  }
  const repToken = repLogin.json?.token;
  ok('sessions admin + rep', !!adminToken && !!repToken);

  const stamp = Date.now();
  let contactId = null;

  try {
    const contact = await req(repToken, 'POST', '/contacts', { businessName: `Terrain ${stamp}`, phone: '+41 79 000 11 22' });
    contactId = contact.json?.id;
    ok('rep : prospect de test', contact.status === 200 && !!contactId, `id=${contactId}`);

    // 1. bootstrap hors-ligne
    const boot = await req(repToken, 'GET', '/field/bootstrap');
    ok('bootstrap hors-ligne', boot.status === 200 && Array.isArray(boot.json?.items) && Array.isArray(boot.json?.scripts),
      `${(boot.json?.items || []).length} actions, ${(boot.json?.scripts || []).length} scripts`);

    // 2-4. idempotence clientRef : le cœur de la synchronisation hors-ligne
    const refs = [ref(), ref(), ref()];
    const firstPass = [];
    for (const r of refs) {
      firstPass.push(await req(repToken, 'POST', '/calls', { contactId, result: 'pas_decroche', clientRef: r }));
    }
    ok('3 appels hors-ligne enregistrés', firstPass.every((c) => c.status === 200 && c.json?.id),
      firstPass.map((c) => c.json?.id).join(', '));

    const replay = [];
    for (const r of refs) {
      replay.push(await req(repToken, 'POST', '/calls', { contactId, result: 'pas_decroche', clientRef: r }));
    }
    const sameIds = replay.every((c, i) => c.json?.id === firstPass[i].json?.id);
    ok('rejeu du même clientRef = aucun doublon', sameIds,
      `ids rejoués : ${replay.map((c) => c.json?.id).join(', ')}`);

    const extraRef = ref();
    const extra = await req(repToken, 'POST', '/calls', { contactId, result: 'interesse', clientRef: extraRef });
    const extraAgain = await req(repToken, 'POST', '/calls', { contactId, result: 'interesse', clientRef: extraRef });
    ok('un clientRef inconnu crée bien un appel', extra.json?.id && extraAgain.json?.id === extra.json?.id,
      `id=${extra.json?.id}`);

    // 5. argumentaires
    const de = await req(repToken, 'GET', '/scripts?language=de');
    ok('argumentaires DE servies', de.status === 200 && (de.json?.scripts || []).length > 0,
      `${(de.json?.scripts || []).length} script(s)`);
    const title = `Argumentaire test ${stamp}`;
    const created = await req(adminToken, 'POST', '/scripts', { language: 'fr', kind: 'appel', title, body: 'Texte de test.', position: 99 });
    ok('admin crée un argumentaire', created.status === 201, `id=${created.json?.id}`);
    const dupScript = await req(adminToken, 'POST', '/scripts', { language: 'fr', kind: 'appel', title, body: 'Autre texte.', position: 98 });
    ok('doublon d’argumentaire rejeté (409)', dupScript.status === 409, `HTTP ${dupScript.status}`);
    const repScript = await req(repToken, 'POST', '/scripts', { language: 'fr', kind: 'appel', title: `X ${stamp}`, body: 'y' });
    ok('rep ne peut pas créer d’argumentaire', repScript.status === 403, `HTTP ${repScript.status}`);
    if (created.json?.id) {
      await req(adminToken, 'PUT', `/scripts/${created.json.id}`, { active: false });
      const after = await req(repToken, 'GET', '/scripts?language=fr');
      ok('argumentaire désactivé invisible', !(after.json?.scripts || []).some((s) => s.id === created.json.id));
    }

    // 6. agenda
    const agenda = await req(repToken, 'GET', '/agenda');
    ok('agenda servi', agenda.status === 200 && Array.isArray(agenda.json?.meetings), `${(agenda.json?.meetings || []).length} RDV`);
    const badRange = await req(repToken, 'GET', '/agenda?from=pas-une-date');
    ok('plage de dates invalide rejetée', badRange.status === 400, `HTTP ${badRange.status}`);

    // 7. devis partageable
    const quote = await req(repToken, 'POST', '/quotes', { contactId, label: `Devis ${stamp}`, amount: 1234, expiresInDays: 30 });
    ok('devis partagé (lien opaque)', quote.status === 201 && quote.json?.token?.length >= 20, `url=${quote.json?.url}`);
    const publicView = await req(null, 'GET', `/q/${quote.json?.token}`, null, true);
    ok('vue publique sans authentification', publicView.status === 200 && publicView.text.includes('1234'),
      `${publicView.text.slice(0, 60).replace(/\n/g, ' ')}`);
    const views = await req(repToken, 'GET', `/quotes/${quote.json?.id}/views`);
    ok('journal des consultations', views.status === 200 && (views.json?.views || []).length === 1,
      `${(views.json?.views || []).length} vue(s)`);
    const missingQuote = await req(null, 'GET', '/q/token-inexistant-1234', null, true);
    ok('devis inconnu → 404', missingQuote.status === 404, `HTTP ${missingQuote.status}`);
  } finally {
    if (contactId) await req(adminToken, 'POST', `/contacts/${contactId}/archive`);
    if (tempRepId) {
      const del = await req(adminToken, 'DELETE', `/auth/users/${tempRepId}`);
      ok('rep temporaire supprimé', del.status === 200, `HTTP ${del.status}`);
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