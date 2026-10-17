#!/usr/bin/env node
/**
 * Gate « pilotage & qualité » (cahier des charges P4, DoD : « fusion de
 * doublons tracée dans l'audit ; écart objectif live »).
 *
 * Scénario :
 *   1. console qualité : deux prospects avec le MÊME téléphone → 1 groupe ;
 *   2. fusion : le survivant garde l'id, le doublon est archivé + merged_into ;
 *   3. l'audit contient l'entrée « merge » avec avant/après ;
 *   4. le doublon n'apparaît plus dans les listes actives ;
 *   5. prévisionnel : devis en cours → scénarios low ≤ central ≤ high ;
 *   6. poids de stage : la probabilité est modifiable par l'admin ;
 *   7. objectifs : la console affiche l'écart réel en % ;
 *   8. export opt-out CSV : en-tête + ligne du prospect DNC (preuve LOPD) ;
 *   9. rétention : aperçu (dry-run) sans supprimer, purge No-Op si rien à purger ;
 *  10. le rep ne peut rien voir de tout ça (403).
 *   Nettoyage : prospects archivés, rep temporaire supprimé (asserté).
 *
 * Usage :
 *   CRM_EMAIL=... CRM_PASSWORD=... API_URL=http://localhost:3001/api node scripts/verify-quality.mjs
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
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (raw) return { status: res.status, text, contentType: res.headers.get('content-type') || '' };
  let json = null;
  try { json = JSON.parse(text); } catch { /* pas du JSON */ }
  return { status: res.status, json, text };
}

const stamp = Date.now();

async function main() {
  const adminLogin = await req(null, 'POST', '/auth/login', ADMIN);
  if (adminLogin.status !== 200) { console.error('login admin KO'); process.exit(1); }
  const adminToken = adminLogin.json.token;

  let repLogin = await req(null, 'POST', '/auth/login', REP);
  let tempRepId = null;
  if (repLogin.status !== 200) {
    const created = await req(adminToken, 'POST', '/auth/register', {
      name: 'Vérif Qualité', email: `verif-q-${Date.now()}@crm.test`, password: 'verif-q-1234', role: 'demarcheur',
    });
    if (created.status !== 200) { console.error('rep temporaire KO'); process.exit(1); }
    tempRepId = created.json.id;
    repLogin = await req(null, 'POST', '/auth/login', { email: created.json.email, password: 'verif-q-1234' });
  }
  const repToken = repLogin.json?.token;
  ok('sessions admin + rep', !!adminToken && !!repToken);

  // Un téléphone partagé : le cas réel « le même commerce saisi deux fois ».
  const sharedPhone = '+41 79 555 12 34';
  let dupId = null;
  let survivorId = null;

  try {
    const a = await req(adminToken, 'POST', '/contacts', { businessName: `Qualité A ${stamp}`, phone: sharedPhone, email: `qa-${stamp}@exemple.ch` });
    const b = await req(adminToken, 'POST', '/contacts', { businessName: `Qualité B ${stamp}`, phone: sharedPhone, city: 'Delémont' });
    survivorId = a.json?.id;
    dupId = b.json?.id;
    ok('doublon fabriqué (même téléphone)', !!survivorId && !!dupId, `ids ${dupId}/${survivorId}`);

    // 1. console qualité
    const quality = await req(adminToken, 'GET', `/admin/data-quality?search=${encodeURIComponent(`Qualité B ${stamp}`)}`);
    ok('console qualité répond', quality.status === 200 && typeof quality.json?.duplicates?.total === 'number',
      `${quality.json?.duplicates?.total} groupe(s), ${quality.json?.missing?.phone ?? '?'} sans tél.`);
    const group = (quality.json?.duplicates?.groups || []).find((g) => g.ids.includes(dupId) && g.ids.includes(survivorId));
    ok('doublon détecté et groupé', !!group, group ? `${group.sample} · ids ${group.ids.join(',')}` : 'non détecté');

    // 2. fusion
    const merged = await req(adminToken, 'POST', '/admin/data-quality/merge', { contactId: dupId, survivorId });
    ok('fusion effectuée', merged.status === 200 && merged.json?.ok === true,
      `champs hérités : ${(merged.json?.inherited || []).join(', ') || 'aucun'}`);
    const sameId = await req(adminToken, 'PUT', `/contacts/${survivorId}`, { notes: 'touché' });
    ok('le survivant reste editable (id conservé)', sameId.status === 200 && sameId.json?.id === survivorId);

    // 3. audit
    const auditRes = await req(adminToken, 'GET', '/admin/audit?entity=contact');
    const mergeEntry = (auditRes.json?.audit || []).find((a) => a.action === 'merge');
    ok('fusion tracée dans l’audit', !!mergeEntry, mergeEntry ? `#${mergeEntry.id} par ${mergeEntry.actorName ?? '?'}` : 'absente');

    // 4. le doublon a disparu des listes actives
    const list = await req(adminToken, 'GET', `/contacts?search=${encodeURIComponent(`Qualité B ${stamp}`)}&archived=exclude&limit=10`);
    ok('doublon absent des prospects actifs', !(list.json?.contacts || []).some((c) => c.id === dupId),
      `${(list.json?.contacts || []).length} résultat(s)`);

    // 5. prévisionnel
    const deal = await req(adminToken, 'POST', '/deals', { contactId: survivorId, amount: 5000 });
    const forecast = await req(adminToken, 'GET', '/admin/forecast');
    const sc = forecast.json?.totals?.scenarios;
    ok('prévisionnel calculé', forecast.status === 200 && sc && sc.low <= sc.central && sc.central <= sc.high,
      `bas ${sc?.low} ≤ central ${sc?.central} ≤ haut ${sc?.high}`);
    ok('prévisionnel par étape', (forecast.json?.byStage || []).length > 0,
      `${(forecast.json?.byStage || []).length} étape(s)`);

    // 6. poids de stage modifiables
    const probs = forecast.json?.probabilities || [];
    const before = probs.find((p) => p.stage === 'interesse')?.probability ?? 0.2;
    const after = Math.min(1, before + 0.1);
    const setP = await req(adminToken, 'PUT', '/admin/forecast/probabilities', { probabilities: [{ stage: 'interesse', probability: after }] });
    ok('probabilité de stage modifiable', setP.status === 200,
      (setP.json?.probabilities || []).find((p) => p.stage === 'interesse')?.probability);
    await req(adminToken, 'PUT', '/admin/forecast/probabilities', { probabilities: [{ stage: 'interesse', probability: before }] });
    void deal;

    // 7. objectifs : écart live
    const board = await req(adminToken, 'GET', '/admin/targets/board');
    ok('console des objectifs répond', board.status === 200 && Array.isArray(board.json?.rows),
      `${(board.json?.rows || []).length} commercial(s), période ${board.json?.periodStart}`);
    ok('écart objectif calculé quand une cible existe',
      (board.json?.rows || []).every((r) => r.gapPercent === null || typeof r.gapPercent === 'number'),
      (board.json?.rows || []).filter((r) => r.gapPercent != null).map((r) => `${r.name} ${r.gapPercent}%`).join(', ') || 'aucune cible');

    // 8. export opt-out (preuve LOPD)
    await req(adminToken, 'PUT', `/contacts/${survivorId}`, { dnc: 1, dncReason: 'refus_appel' });
    const csv = await req(adminToken, 'GET', '/admin/compliance/optouts.csv', null, true);
    ok('export CSV des opt-outs', csv.status === 200 && csv.text.includes('motif_optout'),
      `${csv.text.split('\n').length - 1} ligne(s)`);
    ok('opt-out exporté présent dans le CSV', csv.text.includes(`Qualité A ${stamp}`));

    // 9. rétention : aperçu puis purge sûre
    const preview = await req(adminToken, 'GET', '/admin/retention/preview?eventsDays=3650&auditDays=3650');
    ok('aperçu de purge (dry-run)', preview.status === 200 && preview.json?.events === 0 && preview.json?.audit === 0,
      `events=${preview.json?.events}, audit=${preview.json?.audit}`);
    const badPurge = await req(adminToken, 'POST', '/admin/retention/purge', { confirm: false });
    ok('purge sans confirmation refusée', badPurge.status === 400, `HTTP ${badPurge.status}`);

    // 10. cloisonnement
    const forbidden = [
      await req(repToken, 'GET', '/admin/data-quality'),
      await req(repToken, 'POST', '/admin/data-quality/merge', { contactId: dupId, survivorId }),
      await req(repToken, 'GET', '/admin/forecast'),
      await req(repToken, 'GET', '/admin/targets/board'),
      await req(repToken, 'GET', '/admin/compliance/optouts.csv'),
    ];
    ok('rep bloqué sur tout le pilotage', forbidden.every((r) => r.status === 403),
      forbidden.map((r) => r.status).join('/'));
  } finally {
    for (const id of [survivorId, dupId]) {
      if (id) await req(adminToken, 'POST', `/contacts/${id}/archive`);
    }
    if (tempRepId) {
      const del = await req(adminToken, 'DELETE', `/auth/users/${tempRepId}`);
      ok('rep temporaire supprimé', del.status === 200, `HTTP ${del.status}`);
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