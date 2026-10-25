#!/usr/bin/env node
/**
 * Timeline de stages (contact_stage_history).
 *
 * Utilise le seed de démonstration (source démo) pour tester sans toucher
 * les vrais prospects : seed -> mouvements de stage -> assertions duplicate -> purge.
 * Requiert un serveur lancé avec DEV_SEED_TOKEN (passé en x-dev-token).
 *
 * Usage:
 *   DEV_SEED_TOKEN=x CRM_EMAIL=... CRM_PASSWORD=... API_URL=http://localhost:3001/api node scripts/verify-history.mjs
 */
const API = (process.env.API_URL || 'http://localhost:3001/api').replace(/\/$/, '');
const SEED_TOKEN = process.env.DEV_SEED_TOKEN || process.env.DEV_TOKEN || 'dev-token';
const EMAIL = process.env.CRM_EMAIL || 'admin@crm.com';
const PASSWORD = process.env.CRM_PASSWORD || 'admin123';

let token = '';
async function req(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: token ? `Bearer ${token}` : '',
      'Content-Type': 'application/json',
      'x-dev-token': SEED_TOKEN,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* texte brut */ }
  return { status: res.status, json, text };
}

const results = [];
async function ok(label, condition, detail = '') {
  results.push(condition);
  console.log(`${condition ? '  ✓' : '  ✗'} ${label}${condition ? (detail ? ` — ${detail}` : '') : ` — ${detail || 'échec'}`}`);
}

async function main() {
  const login = await req('POST', '/auth/login', { email: EMAIL, password: PASSWORD });
  if (login.status !== 200) {
    console.error(`login impossible: ${login.status} ${login.text}`);
    process.exit(1);
  }
  token = login.json?.token || login.json?.data?.token;
  if (!token) {
    console.error('token introuvable dans la réponse de login');
    process.exit(1);
  }
  console.log(`  ↳ connexion OK (${EMAIL}) elevé=${login.json?.user?.role || login.json?.data?.user?.role}`);

  // 0) Purge + seed d'un jeu de prospects de démonstration
  const firstUndo = await req('POST', '/dev/seed-demo/undo');
  if (firstUndo.status !== 200) {
    console.error(`  ✗ purge initiale impossible : ${firstUndo.status} ${firstUndo.text?.slice(0, 200)}`);
    process.exit(1);
  }
  const seed = await req('POST', '/dev/seed-demo');
  if (seed.status !== 200 && seed.status !== 201) {
    // 409 = des données de démo subsistent et la purge a échoué : état incohérent.
    console.error(`  ✗ seed démo impossible : ${seed.status} ${seed.text?.slice(0, 200)}`);
    process.exit(1);
  }
  ok('seed démo prêt', true, `status=${seed.status}`);

  // 1) Trouver un prospect de démo (Café du Marché, stage initial interesse)
  const search = await req('GET', `/contacts?search=${encodeURIComponent('Café du Marché')}`);
  const contacts = search.json?.contacts || [];
  const cafe = contacts.find((c) => c.businessName === 'Café du Marché');
  ok('contact démo trouvé', !!cafe, cafe ? `id=${cafe.id} stage=${cafe.stage}` : 'absent');
  if (!cafe) process.exit(1);

  // 2) Mouvement single : PUT stage -> 1 ligne (interesse -> proposition_envoyee)
  const put1 = await req('PUT', `/contacts/${cafe.id}`, { stage: 'proposition_envoyee' });
  ok('PUT stage accepté', put1.status === 200 && put1.json?.stage === 'proposition_envoyee', `status=${put1.status}`);
  const h1 = await req('GET', `/contacts/${cafe.id}/history`);
  const rows1 = h1.json || [];
  ok('1 mouvement enregistré', rows1.length === 1, `lignes=${rows1.length}`);
  ok('from/to corrects', rows1[0]?.fromStage === 'interesse' && rows1[0]?.toStage === 'proposition_envoyee',
    `${rows1[0]?.fromStage} -> ${rows1[0]?.toStage}`);
  ok('opérateur tracé', !!rows1[0]?.changedByName, `par=${rows1[0]?.changedByName}`);

  // 3) Stage identique re-envoyé -> PAS de nouvelle ligne (aucun mouvement)
  await req('PUT', `/contacts/${cafe.id}`, { stage: 'proposition_envoyee' });
  const h2 = await req('GET', `/contacts/${cafe.id}/history`);
  ok('doublon ignoré', (h2.json || []).length === 1, `lignes=${(h2.json || []).length} (attendu 1)`);

  // 4) Bulk stage sur 2 contacts -> 1 ligne par contact modifié
  const search2 = await req('GET', `/contacts?search=${encodeURIComponent('Garage Zenetti')}`);
  const zene = (search2.json?.contacts || []).find((c) => c.businessName === 'Garage Zenetti');
  if (!zene) {
    ok('second contact démo trouvé', false, 'absent');
  } else {
    const bulk = await req('PUT', '/contacts/bulk-stage', { ids: [cafe.id, zene.id], stage: 'identifie' });
    ok('bulk-stage accepté', bulk.status === 200 && bulk.json?.updated === 2, `updated=${bulk.json?.updated}`);
    const hz = await req('GET', `/contacts/${zene.id}/history`);
    const rowsZ = hz.json || [];
    ok('bulk : mouvement garage', rowsZ.length === 1 && rowsZ[0]?.fromStage === 'contacte' && rowsZ[0]?.toStage === 'identifie',
      `${rowsZ[0]?.fromStage} -> ${rowsZ[0]?.toStage}`);
    const hc = await req('GET', `/contacts/${cafe.id}/history`);
    ok('bulk : mouvement café (2e ligne)', (hc.json || []).length === 2, `lignes=${(hc.json || []).length}`);
    ok('ordre décroissant', hc.json?.[0]?.fromStage === 'proposition_envoyee', `dernier=${hc.json?.[0]?.fromStage}`);
  }

  // 5) Purge démo -> les lignes disparaissent en cascade avec le contact
  const undo = await req('POST', '/dev/seed-demo/undo');
  ok('purge démo', undo.status === 200, `removed=${undo.json?.removed}`);
}

main().then(() => {
  const passed = results.filter(Boolean).length;
  console.log(`verify-history : ${passed}/${results.length} vert${passed === results.length ? ' — tout est vert.' : ` — ${results.length - passed} échec(s).`}`);
  process.exit(results.every(Boolean) ? 0 : 1);
}).catch((err) => {
  console.error('verify-history : crash', err);
  process.exit(1);
});
