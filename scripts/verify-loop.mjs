#!/usr/bin/env node
/**
 * Gate « boucle de communication » (cahier des charges P3, DoD : scénario
 * complet demande → réponse → notification → clôture, scripté).
 *
 * Scénario :
 *   1. le rep ouvre une demande depuis la fiche d'un prospect ;
 *   2. elle apparaît dans la file admin ET notifie l'admin (SSE vérifié) ;
 *   3. l'admin répond → notification temps réel chez le rep (SSE vérifié) ;
 *   4. le rep marque la notification lue ; sa demande passe « answered » ;
 *   5. l'admin clôture la demande ;
 *   6. brief : l'admin publie, le rep le voit, acquitte → plus de brief en attente ;
 *   7. digest : aperçu HTML non vide, envoi mis en outbox (idempotent par jour) ;
 *   8. le rep ne peut ni répondre, ni clôturer, ni publier de brief, ni envoyer
 *      le digest (403 partout).
 *   Nettoyage : brief de test + acquittements + notifications liées supprimés
 *   par identifiant (titre et corps vérifiés), notifications de la demande
 *   supprimées, prospect archivé, rep temporaire supprimé (asserté). Le
 *   nettoyage est dans un `finally` : il tourne même si une assertion échoue.
 *
 * La suppression du brief passe par Postgres, pas par l'API (il n'existe pas de
 * route de suppression). `DATABASE_URL` doit donc pointer vers la base LOCALE du
 * serveur vérifié ; le script ne lit jamais `.env` et refuse tout hôte non local
 * (voir scripts/lib/test-briefs.mjs). Sans base locale, la gate échoue
 * explicitement au lieu de laisser le brief revenir dans « Ma journée ».
 *
 * Usage :
 *   DATABASE_URL=postgresql://postgres:postgres@localhost:5433/crm \
 *     CRM_EMAIL=... CRM_PASSWORD=... API_URL=http://localhost:3001/api \
 *     node scripts/verify-loop.mjs
 */
import { purgerComptesDeTest } from './lib/test-users.mjs';
import { purgerBriefsDeTestParIds, purgerNotificationsDeRequeteParIds } from './lib/test-briefs.mjs';

const API = (process.env.API_URL || 'http://localhost:3001/api').replace(/\/$/, '');
const ADMIN = { email: process.env.CRM_EMAIL || 'admin@crm.com', password: process.env.CRM_PASSWORD || 'admin123' };
const REP = { email: process.env.CRM_REP_EMAIL || 'alice@crm.com', password: process.env.CRM_REP_PASSWORD || 'alice123' };

const results = [];
const ok = (label, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '  ✓' : '  ✗'} ${label}${cond ? (detail ? ` — ${detail}` : '') : ` — ${detail || 'échec'}`}`);
};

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
  return { status: res.status, json, text };
}

async function openStream(token, onEvent, onNotification) {
  const ctrl = new AbortController();
  const res = await fetch(`${API}/stream?t=${encodeURIComponent(token)}`, {
    signal: ctrl.signal,
    headers: { Accept: 'text/event-stream' },
  });
  if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) {
    throw new Error(`stream ${res.status}`);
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
          const eventLine = chunk.split('\n').find((l) => l.startsWith('event:'));
          if (dataLine) {
            const kind = eventLine ? eventLine.slice(6).trim() : 'activity';
            try {
              const parsed = JSON.parse(dataLine.slice(5).trim());
              if (kind === 'notification') onNotification?.(parsed);
              else onEvent?.(parsed);
            } catch { /* ignore */ }
          }
        }
      }
    } catch { /* fermeture normale */ }
  })();
  return { close: () => ctrl.abort() };
}

const waitFor = async (list, predicate, timeoutMs = 10_000) => {
  const t0 = Date.now();
  for (;;) {
    const hit = list.find(predicate);
    if (hit) return { hit, ms: Date.now() - t0 };
    if (Date.now() - t0 > timeoutMs) return { hit: null, ms: Date.now() - t0 };
    await new Promise((r) => setTimeout(r, 120));
  }
};

async function main() {
  const adminLogin = await req(null, 'POST', '/auth/login', ADMIN);
  if (adminLogin.status !== 200) { console.error('login admin KO'); process.exit(1); }
  const adminToken = adminLogin.json.token;

  let repLogin = await req(null, 'POST', '/auth/login', REP);
  let tempRepId = null;
  if (repLogin.status !== 200) {
    const created = await req(adminToken, 'POST', '/auth/register', {
      name: 'Vérif Boucle', email: `verif-loop-${Date.now()}@crm.test`, password: 'verif-loop-1234', role: 'demarcheur',
    });
    if (created.status !== 200) { console.error('rep temporaire KO'); process.exit(1); }
    tempRepId = created.json.id;
    repLogin = await req(null, 'POST', '/auth/login', { email: created.json.email, password: 'verif-loop-1234' });
  }
  const repToken = repLogin.json?.token;
  const repId = repLogin.json?.user?.id;
  ok('sessions admin + rep', !!adminToken && !!repToken);

  const stamp = Date.now();
  const contactName = `Vérif boucle ${stamp}`;
  let contactId = null;
  // Artefacts identifiables créés par CE run. Le nettoyage du finally ne cible
  // que ces identifiants : jamais « tous les briefs de test », jamais un brief
  // réel qui ressemblerait au motif.
  let requestId = null;
  let briefId = null;
  let briefCreated = false;

  try {
    // flux ouverts AVANT l'action : on prouve la latence
    const adminNotifs = [];
    const repNotifs = [];
    const adminSt = await req(adminToken, 'POST', '/auth/stream-token');
    const repSt = await req(repToken, 'POST', '/auth/stream-token');
    const adminStream = await openStream(adminSt.json.token, () => {}, (n) => adminNotifs.push(n));
    const repStream = await openStream(repSt.json.token, () => {}, (n) => repNotifs.push(n));
    await new Promise((r) => setTimeout(r, 300));

    const contact = await req(repToken, 'POST', '/contacts', { businessName: contactName });
    contactId = contact.json?.id;
    ok('rep : prospect de test', contact.status === 200 && !!contactId, `id=${contactId}`);

    // 1. le rep ouvre une demande
    const opened = await req(repToken, 'POST', '/requests', {
      contactId, reasonCode: 'recherche_technique', message: 'Quel hébergeur性价比 ? Besoin d’un avis.',
    });
    ok('rep ouvre une demande', opened.status === 201, `requestId=${opened.json?.id}`);
    requestId = opened.json?.id ?? null;

    // 2. file admin + notification admin en temps réel
    const adminQueue = await req(adminToken, 'GET', '/requests?status=open');
    ok('demande visible dans la file admin', (adminQueue.json?.requests || []).some((r) => r.id === requestId));
    const notifForAdmin = await waitFor(adminNotifs, (n) => n.kind === 'request.opened' && String(n.title).includes('Demande de'));
    ok('admin notifié en temps réel (SSE)', !!notifForAdmin.hit, notifForAdmin.hit ? `${notifForAdmin.ms} ms` : 'pas reçu');

    // 3. l'admin répond → notification chez le rep
    const answered = await req(adminToken, 'POST', `/requests/${requestId}/answer`, { answer: 'Site vitrine, 2 900 CHF, livraison 3 semaines.' });
    ok('admin répond à la demande', answered.status === 200 && answered.json?.status === 'answered');
    const notifForRep = await waitFor(repNotifs, (n) => n.kind === 'request.answered');
    ok('rep notifié de la réponse (SSE)', !!notifForRep.hit, notifForRep.hit ? `${notifForRep.ms} ms — ${notifForRep.hit.title}` : 'pas reçu');

    // 4. côté rep : notif lue + demande answered
    const repNotifsList = await req(repToken, 'GET', '/notifications');
    const unread = repNotifsList.json?.notifications?.find((n) => n.kind === 'request.answered' && !n.readAt);
    ok('notification présente chez le rep (non lue)', !!unread, `${repNotifsList.json?.unread} non lue(s)`);
    if (unread) {
      const read = await req(repToken, 'POST', `/notifications/${unread.id}/read`);
      ok('notification marquée lue', read.status === 200 && read.json?.id === unread.id);
    }
    const myRequests = await req(repToken, 'GET', '/requests?status=all');
    ok('rep voit la réponse dans ses demandes',
      (myRequests.json?.requests || []).some((r) => r.id === requestId && r.status === 'answered' && String(r.answer).includes('vitrine')));

    // 5. clôture par l'admin
    const closed = await req(adminToken, 'POST', `/requests/${requestId}/close`);
    ok('admin clôture la demande', closed.status === 200 && closed.json?.status === 'closed');

    // 6. brief → rep acquitte
    //
    // Ciblage nominatif : le brief de test ne doit pas notifier les vrais
    // agents. Le rep (réel ou temporaire) est le seul destinataire, ce qui
    // réduit la surface du nettoyage aux notifications de CE brief.
    const brief = await req(adminToken, 'POST', '/briefs', {
      title: `Semaine pro DE ${stamp}`,
      body: 'Script allemand en priorité.',
      ...(repId ? { userIds: [repId] } : {}),
    });
    briefId = brief.json?.id ?? null;
    briefCreated = brief.status === 201;
    ok('admin publie un brief', briefCreated && Number.isInteger(briefId), `briefId=${briefId}`);
    const briefsForRep = await req(repToken, 'GET', '/briefs');
    const pending = (briefsForRep.json?.briefs || []).find((b) => b.id === briefId);
    ok('rep voit le brief (non acquitté)', !!pending && !pending.acked);
    const ack = await req(repToken, 'POST', `/briefs/${briefId}/ack`);
    ok('rep acquitte le brief', ack.status === 200 && ack.json?.acked === true);
    const afterAck = await req(repToken, 'GET', '/briefs');
    ok('brief acquitté = plus en attente',
      (afterAck.json?.briefs || []).find((b) => b.id === briefId)?.acked === true);

    // 7. digest : aperçu + envoi (outbox, idempotent par jour)
    const preview = await req(adminToken, 'POST', '/admin/digest/preview');
    ok('aperçu du digest (HTML)', preview.status === 200 && String(preview.json?.html || '').includes('Compte rendu commercial'),
      `${String(preview.json?.html || '').length} caractères`);
    const send1 = await req(adminToken, 'POST', '/admin/digest/send');
    const send2 = await req(adminToken, 'POST', '/admin/digest/send');
    ok('digest mis en outbox (ou déjà envoyé aujourd’hui)',
      send1.status === 200 && typeof send1.json?.queued === 'number', `queued=${send1.json?.queued}`);
    ok('envoi idempotent (dédupliqué par jour)', send2.json?.queued === 0, `2e envoi=${send2.json?.queued}`);
    const outbox = await req(adminToken, 'GET', '/admin/outbox');
    const todayKey = `digest:${new Date().toISOString().slice(0, 10)}`;
    ok('outbox contient le digest du jour',
      outbox.status === 200 && (outbox.json?.outbox || []).some((o) => String(o.dedupeKey).startsWith(todayKey)),
      `${(outbox.json?.outbox || []).length} message(s)`);

    // 8. le rep ne peut rien faire côté admin
    const forbidden = [
      await req(repToken, 'POST', `/requests/${requestId}/answer`, { answer: 'non' }),
      await req(repToken, 'POST', `/requests/${requestId}/close`),
      await req(repToken, 'POST', '/briefs', { title: 'x' }),
      await req(repToken, 'POST', '/admin/digest/send'),
      await req(repToken, 'GET', '/admin/outbox'),
    ];
    ok('rep bloqué sur toutes les actions admin', forbidden.every((r) => r.status === 403),
      forbidden.map((r) => r.status).join('/'));

    adminStream.close();
    repStream.close();
  } finally {
    // Artefacts d'abord : le brief et ses notifications sont supprimés par
    // identifiant exact, avec vérification titre + corps. Ce bloc tourne même
    // si une assertion du scénario a échoué ou si une requête a levé.
    try {
      const purgeBrief = briefCreated && !briefId
        ? {
          ok: false,
          detail: 'brief annoncé créé sans identifiant retourné — lancer node scripts/cleanup-test-data.mjs --yes',
        }
        : await purgerBriefsDeTestParIds(briefId ? [briefId] : []);
      if (!purgeBrief.ok) console.warn(`  ! ${purgeBrief.detail}`);
      ok('brief de test supprimé (brief + acquittements + notifications)', purgeBrief.ok, purgeBrief.detail);

      const purgeDemande = await purgerNotificationsDeRequeteParIds(requestId ? [requestId] : []);
      if (!purgeDemande.ok) console.warn(`  ! ${purgeDemande.detail}`);
      ok('notifications de la demande de test supprimées', purgeDemande.ok, purgeDemande.detail);
    } catch (error) {
      console.warn(`  ! nettoyage des artefacts de test : ${error.message}`);
      ok('artefacts de test nettoyés', false, error.message);
    }

    if (contactId) await req(adminToken, 'POST', `/contacts/${contactId}/archive`);
    if (tempRepId) {
      // La route DELETE ne SUPPRIME plus : elle DÉSACTIVE (décision de
      // gouvernance — on ne perd jamais l'historique d'un démarcheur). Asserter
      // `status === 200` revenait donc à valider une désactivation en croyant
      // valider une suppression : c'est ainsi que 40 comptes de test se sont
      // empilés sans qu'aucune gate ne rougisse. L'assertion porte désormais sur
      // l'ABSENCE en base — la seule preuve qui vaille.
      const del = await req(adminToken, 'DELETE', `/auth/users/${tempRepId}`);
      const purge = await purgerComptesDeTest([tempRepId]);
      if (purge.avertissement) console.warn(`  ! ${purge.avertissement}`);
      ok('rep temporaire supprimé', purge.ok, `HTTP ${del.status} · ${purge.detail}`);
    }
  }
}

main()
  .then(() => {
    const passed = results.filter(Boolean).length;
    console.log(`verify-loop : ${passed}/${results.length} vert${passed === results.length ? ' — tout est vert.' : ` — ${results.length - passed} échec(s).`}`);
    process.exit(results.every(Boolean) ? 0 : 1);
  })
  .catch((err) => {
    console.error('verify-loop : crash', err);
    process.exit(1);
  });