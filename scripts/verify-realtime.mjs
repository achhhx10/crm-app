#!/usr/bin/env node
/**
 * Gate « temps réel » (cahier des charges §11, P0) : vérifie que le flux SSE
 * propage les actions commerciales entre deux sessions distinctes — rep ↔ admin
 * — et que la visibilité par prospect est respectée côté serveur.
 *
 * Scénario :
 *   1. login admin + rep ; jeton de flux court pour les deux ;
 *   2. /api/stream refuse un jeton de session normal (401) — un jeton complet
 *      ne doit jamais pouvoir ouvrir le flux ;
 *   3. le rep crée un prospect → l'admin reçoit contact.created en < 10 s ;
 *   4. le rep log un appel → l'admin reçoit call.logged en < 10 s ;
 *   5. le rep change un stage → l'admin reçoit contact.stage_changed en < 10 s ;
 *   6. l'admin crée un prospect qui lui appartient → le rep NE doit RIEN voir ;
 *   7. le repli /api/activity retrouve les mêmes événements.
 *   Nettoyage : prospects archivés, rep temporaire supprimé si créé pour le test.
 *
 * Usage :
 *   CRM_EMAIL=... CRM_PASSWORD=... API_URL=http://localhost:3001/api node scripts/verify-realtime.mjs
 */
const API = (process.env.API_URL || 'http://localhost:3001/api').replace(/\/$/, '');
const ADMIN = { email: process.env.CRM_EMAIL || 'admin@crm.com', password: process.env.CRM_PASSWORD || 'admin123' };
const REP = { email: process.env.CRM_REP_EMAIL || 'alice@crm.com', password: process.env.CRM_REP_PASSWORD || 'alice123' };
const LATENCY_MS = 10_000;

const results = [];
const ok = (label, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '  ✓' : '  ✗'} ${label}${cond ? (detail ? ` — ${detail}` : '') : ` — ${detail || 'échec'}`}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(token, method, path, body) {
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
  let json = null;
  try { json = JSON.parse(text); } catch { /* pas du JSON */ }
  return { status: res.status, json, text, contentType: res.headers.get('content-type') || '' };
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
  // --- sessions ---
  const adminLogin = await req(null, 'POST', '/auth/login', ADMIN);
  if (adminLogin.status !== 200) {
    console.error(`  ✗ connexion admin impossible : ${adminLogin.status}`);
    process.exit(1);
  }
  const adminToken = adminLogin.json.token;
  console.log(`  ↳ admin : ${adminLogin.json.user?.email} (${adminLogin.json.user?.role})`);

  let repLogin = await req(null, 'POST', '/auth/login', REP);
  let tempRepId = null;
  if (repLogin.status !== 200) {
    // Le rep de test n'existe pas encore : l'admin en crée un éphémère.
    const created = await req(adminToken, 'POST', '/auth/register', {
      name: 'Vérif Temps Réel',
      email: `verif-rt-${Date.now()}@crm.test`,
      password: 'verif-rt-1234',
      role: 'demarcheur',
    });
    if (created.status !== 200) {
      console.error(`  ✗ création rep temporaire impossible : ${created.status} ${created.text.slice(0, 120)}`);
      process.exit(1);
    }
    tempRepId = created.json.id;
    repLogin = await req(null, 'POST', '/auth/login', {
      email: created.json.email,
      password: 'verif-rt-1234',
    });
    console.log('  ↳ rep temporaire créé pour le test');
  }
  if (repLogin.status !== 200) {
    console.error(`  ✗ connexion rep impossible : ${repLogin.status}`);
    process.exit(1);
  }
  const repToken = repLogin.json.token;
  console.log(`  ↳ rep : ${repLogin.json.user?.email} (${repLogin.json.user?.role})`);

  const stamp = Date.now();
  const repContactName = `Vérif temps réel rep ${stamp}`;
  const adminContactName = `Vérif temps réel admin ${stamp}`;
  const createdIds = [];

  try {
    // --- jetons ---
    const adminSt = await req(adminToken, 'POST', '/auth/stream-token');
    const repSt = await req(repToken, 'POST', '/auth/stream-token');
    ok('jeton de flux obtenu (admin + rep)',
      adminSt.status === 200 && !!adminSt.json?.token && repSt.status === 200 && !!repSt.json?.token,
      `expiresIn=${adminSt.json?.expiresIn}`);

    // Un jeton de session normal ne doit PAS ouvrir le flux.
    const bad = await fetch(`${API}/stream?t=${encodeURIComponent(adminToken)}`).catch(() => null);
    ok('jeton de session refusé sur /stream', bad && bad.status === 401, `HTTP ${bad?.status}`);

    // --- flux ouverts ---
    const adminEvents = [];
    const repEvents = [];
    const adminStream = await openStream(adminSt.json.token, (e) => adminEvents.push(e));
    const repStream = await openStream(repSt.json.token, (e) => repEvents.push(e));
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

    // --- 1. le rep crée un prospect → visible par l'admin ---
    const created = await req(repToken, 'POST', '/contacts', { businessName: repContactName });
    ok('rep : création de prospect', created.status === 200, `id=${created.json?.id}`);
    if (created.json?.id) createdIds.push(created.json.id);
    const seenByAdmin = await waitEvent(adminEvents, (e) => e.kind === 'contact.created' && String(e.summary).includes(repContactName));
    ok('admin reçoit contact.created via SSE', !!seenByAdmin.hit,
      seenByAdmin.hit ? `${seenByAdmin.ms} ms — ${seenByAdmin.hit.summary}` : `pas reçu en ${LATENCY_MS} ms`);
    const seenByRep = await waitEvent(repEvents, (e) => e.kind === 'contact.created' && String(e.summary).includes(repContactName));
    ok('rep reçoit sa propre action', !!seenByRep.hit, seenByRep.hit ? `${seenByRep.ms} ms` : 'absent');

    // --- 2. appel enregistré ---
    const call = await req(repToken, 'POST', '/calls', { contactId: created.json.id, result: 'pas_decroche', duration: 42 });
    ok('rep : appel enregistré', call.status === 200, `callId=${call.json?.id}`);
    const seenCall = await waitEvent(adminEvents, (e) => e.kind === 'call.logged' && String(e.summary).includes(repContactName));
    ok('admin reçoit call.logged via SSE', !!seenCall.hit,
      seenCall.hit ? `${seenCall.ms} ms — ${seenCall.hit.summary}` : `pas reçu en ${LATENCY_MS} ms`);

    // --- 3. changement de stage ---
    await req(repToken, 'PUT', `/contacts/${created.json.id}`, { stage: 'interesse' });
    const seenStage = await waitEvent(adminEvents, (e) => e.kind === 'contact.stage_changed' && String(e.summary).includes(repContactName));
    ok('admin reçoit contact.stage_changed via SSE', !!seenStage.hit,
      seenStage.hit ? `${seenStage.ms} ms — ${seenStage.hit.summary}` : `pas reçu en ${LATENCY_MS} ms`);

    // --- 4. cloisonnement : un prospect de l'admin ne fuite pas vers le rep ---
    const adminContact = await req(adminToken, 'POST', '/contacts', { businessName: adminContactName });
    ok('admin : création de prospect', adminContact.status === 200, `id=${adminContact.json?.id}`);
    if (adminContact.json?.id) createdIds.push(adminContact.json.id);
    const leaked = await waitEvent(repEvents, (e) => String(e.summary).includes(adminContactName), 3000);
    ok('cloisonnement : le rep ne voit PAS le prospect de l’admin', !leaked.hit,
      leaked.hit ? `FUITE : ${leaked.hit.summary}` : 'aucun événement reçu');
    const seenByAdminOwn = await waitEvent(adminEvents, (e) => String(e.summary).includes(adminContactName));
    ok('admin voit bien sa propre action', !!seenByAdminOwn.hit, seenByAdminOwn.hit ? `${seenByAdminOwn.ms} ms` : 'absent');

    // --- 5. repli polling ---
    const feed = await req(repToken, 'GET', '/activity?limit=30');
    const repFeed = feed.json?.events || [];
    ok('repli /api/activity (rep)', feed.status === 200 && repFeed.some((e) => String(e.summary).includes(repContactName)),
      `${repFeed.length} événements visibles`);
    const adminFeed = (await req(adminToken, 'GET', '/activity?limit=30')).json?.events || [];
    ok('repli /api/activity (admin) : voit les actions du rep',
      adminFeed.some((e) => String(e.summary).includes(repContactName)),
      `${adminFeed.length} événements visibles`);
    ok('repli /api/activity (rep) : cloisonnement appliqué',
      !repFeed.some((e) => String(e.summary).includes(adminContactName)),
      'aucune fuite dans le repli non plus');
    const cursor = feed.json?.cursor || 0;
    const after = await req(repToken, 'GET', `/activity?after=${cursor}&limit=10`);
    ok('chaînage par curseur (after=cursor)', after.status === 200 && (after.json?.events || []).length === 0,
      `cursor=${cursor}, ${(after.json?.events || []).length} événements nouveaux`);

    adminStream.close();
    repStream.close();
  } finally {
    // Nettoyage : les prospects de test disparaissent des listes (archivage).
    for (const id of createdIds) {
      await req(adminToken, 'POST', `/contacts/${id}/archive`);
    }
    if (tempRepId) {
      const del = await req(adminToken, 'DELETE', `/auth/users/${tempRepId}`);
      // La purge doit RÉUSSIR : une FK sans ON DELETE faisait échouer le
      // DELETE en silence et empilait les comptes de test.
      ok('rep temporaire supprimé', del.status === 200, `HTTP ${del.status}`);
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