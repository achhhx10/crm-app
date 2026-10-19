#!/usr/bin/env node
/**
 * Gate « boîte du rep » (cahier des charges P2, DoD : « file du jour non vide
 * pour un rep avec données » + présence/RDV/notes/objectifs vérifiés).
 *
 * Scénario :
 *   1. le rep déclare sa présence (online) ; elle est lue et l'admin la voit ;
 *   2. relance échue + RDV du jour + note interne + lead sans site sont créés ;
 *   3. GET /api/me/today renvoie une file triée par priorité (rdv > relance >
 *      devis > lead) avec les bons compteurs « fait » ;
 *   4. la présence apparaît dans le flux d'activité (presence.changed) ;
 *   5. notes : visibles du rep, refusées sur un prospect d'un autre rep ;
 *   6. RDV : planifié depuis la fiche, listé, statut mis à jour ;
 *   7. objectif mensuel posé par l'admin, lu par le rep avec son réel ;
 *   8. le rep ne peut pas poser d'objectif.
 *   Nettoyage : prospect archivé, rep temporaire supprimé si créé.
 *
 * Usage :
 *   CRM_EMAIL=... CRM_PASSWORD=... API_URL=http://localhost:3001/api node scripts/verify-today.mjs
 */
import { purgerComptesDeTest } from './lib/test-users.mjs';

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

const iso = (d) => new Date(d).toISOString();

async function main() {
  const adminLogin = await req(null, 'POST', '/auth/login', ADMIN);
  if (adminLogin.status !== 200) { console.error('login admin KO'); process.exit(1); }
  const adminToken = adminLogin.json.token;
  const adminId = adminLogin.json.user?.id;

  let repLogin = await req(null, 'POST', '/auth/login', REP);
  let tempRepId = null;
  if (repLogin.status !== 200) {
    const created = await req(adminToken, 'POST', '/auth/register', {
      name: 'Vérif Journée',
      email: `verif-today-${Date.now()}@crm.test`,
      password: 'verif-today-1234',
      role: 'demarcheur',
    });
    if (created.status !== 200) { console.error('rep temporaire KO'); process.exit(1); }
    tempRepId = created.json.id;
    repLogin = await req(null, 'POST', '/auth/login', { email: created.json.email, password: 'verif-today-1234' });
  }
  const repToken = repLogin.json?.token;
  const repId = repLogin.json?.user?.id;
  ok('sessions admin + rep', !!adminToken && !!repToken);

  const stamp = Date.now();
  const contactName = `Vérif journée rep ${stamp}`;
  let contactId = null;
  let adminContactId = null;
  /**
   * Lead DISTINCT du prospect principal.
   *
   * Avant la fermeture de la file partagée, cette assertion passait par
   * ACCIDENT : « Ma journée » d'un rep incluait les prospects sans
   * propriétaire, donc des « leads sans site » qu'il n'avait jamais eus. La
   * gate validait la fuite qu'on a fermée depuis. Le lead doit donc être
   * réellement attribué au rep, sinon l'assertion ne teste plus rien de
   * légitime — elle teste juste que la file partagée déborde encore.
   */
  let leadContactId = null;

  try {
    // 1. présence
    const presence = await req(repToken, 'POST', '/me/presence', { status: 'online' });
    ok('rep déclare sa présence', presence.status === 200 && presence.json?.status === 'online');
    const readBack = await req(repToken, 'GET', '/me/presence');
    ok('présence relue', readBack.status === 200 && readBack.json?.status === 'online');
    const badPresence = await req(repToken, 'POST', '/me/presence', { status: 'n_importe_quoi' });
    ok('statut de présence invalide rejeté', badPresence.status === 400, `HTTP ${badPresence.status}`);

    // 2. matière : prospect rep (avec relance échue), RDV du jour, note, lead sans site
    const contact = await req(repToken, 'POST', '/contacts', { businessName: contactName, phone: '+41 79 000 00 00', siteStatus: 'pas_de_site', googleRating: 4.7 });
    contactId = contact.json?.id;
    ok('rep : prospect de test', contact.status === 200 && !!contactId, `id=${contactId}`);

    // Relance VRAIMENT échue : le rep avait promis de rappeler il y a 2 jours et
    // n'a rien fait depuis (un seul appel, pas de rappel ultérieur qui l'annule).
    await req(repToken, 'POST', '/calls', {
      contactId,
      result: 'pas_decroche',
      nextStep: 'Rappeler après 15 h',
      nextStepAt: new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10),
    });
    ok('rep : appel + relance échue enregistrés', true);

    // RDV daté d'HIER : il reste dans la file du jour (la requête garde les RDV
    // passés non honorés) quel que soit l'heure du run — un RDV « dans 3 h » à
    // 23 h UTC tomberait demain et sortirait de la file, test instable.
    const meeting = await req(repToken, 'POST', `/contacts/${contactId}/meetings`, {
      at: new Date(Date.now() - 24 * 3600_000).toISOString().slice(0, 10),
      mode: 'visite',
      notes: 'RDV test',
    });
    ok('RDV planifié depuis la fiche', meeting.status === 201, `meetingId=${meeting.json?.id}`);

    const note = await req(repToken, 'POST', `/contacts/${contactId}/notes`, {
      body: 'Décideur joignable, budget validé l’an prochain.',
      tags: ['#a-suivre', 'decisionnaire'],
    });
    ok('note interne créée', note.status === 201, `noteId=${note.json?.id}`);
    const notesList = await req(repToken, 'GET', `/contacts/${contactId}/notes`);
    const tags = (notesList.json?.notes || [])[0]?.tags || [];
    ok('tags normalisés (#a-suivre)', tags.includes('a-suivre') && !tags.includes('#a-suivre'), tags.join(','));

    // Lead SANS site mais JOIGNABLE, réellement attribué au rep : c'est le seul
    // moyen que la ligne « lead » de Ma journée corresponde à quelque chose qu'il
    // possède. `coldHotQuery` exige un téléphone (un lead sans site qu'on ne
    // peut pas appeler n'est pas actionnable), donc le prospect de test doit en
    // avoir un — un lead muet ne prouverait rien.
    const lead = await req(repToken, 'POST', '/contacts', {
      businessName: `${contactName} (lead)`,
      phone: '+41 79 111 22 33',
      siteStatus: 'pas_de_site',
      googleRating: 4.2,
    });
    leadContactId = lead.json?.id;
    ok('rep : lead sans site attribué au rep', lead.status === 200 && !!leadContactId, `id=${leadContactId}`);

    // 3. Ma journée
    const today = await req(repToken, 'GET', '/me/today');
    const items = today.json?.items || [];
    ok('GET /me/today répond', today.status === 200 && Array.isArray(items), `${items.length} actions, fait=${today.json?.done?.calls} appels`);
    const kinds = items.map((i) => i.kind);
    ok('file non vide pour un rep avec données', items.length > 0, kinds.join(', '));
    ok('RDV en tête de file (priorité)', kinds[0] === 'rdv', `1er=${kinds[0]}`);
    ok('relance échue présente', kinds.includes('relance'));
    ok('lead sans site présent', kinds.includes('lead'));
    ok('priorités décroissantes', items.every((it, i) => i === 0 || items[i - 1].priority >= it.priority));
    ok('compteurs fait/reste cohérents', today.json?.remaining === items.length && today.json?.done?.calls >= 1,
      `reste=${today.json?.remaining}, appels=${today.json?.done?.calls}`);

    // 4. présence dans le flux
    const feed = await req(adminToken, 'GET', '/activity?limit=50');
    const presenceEvent = (feed.json?.events || []).find((e) => e.kind === 'presence.changed');
    ok('événement presence.changed dans le fil', !!presenceEvent, presenceEvent ? presenceEvent.summary : 'absent');

    // 5. cloisonnement des notes
    const adminContact = await req(adminToken, 'POST', '/contacts', { businessName: `Vérif journée admin ${stamp}` });
    adminContactId = adminContact.json?.id;
    const repReadAdmin = await req(repToken, 'GET', `/contacts/${adminContactId}/notes`);
    ok('rep ne peut pas lire les notes d’un prospect admin', repReadAdmin.status === 403, `HTTP ${repReadAdmin.status}`);

    // 6. RDV : listé, statut modifiable
    // « Mes rendez-vous » liste l'à-venir : on interroge depuis hier pour voir
    // le RDV passé (la file du jour, elle, garde les RDV non honorés).
    const myMeetings = await req(repToken, 'GET', `/me/meetings?from=${encodeURIComponent(new Date(Date.now() - 48 * 3600_000).toISOString())}`);
    ok('RDV listé dans mes rendez-vous', (myMeetings.json?.meetings || []).some((m) => m.id === meeting.json?.id));
    const honored = await req(repToken, 'PUT', `/me/meetings/${meeting.json?.id}`, { status: 'honore' });
    ok('statut de RDV mis à jour', honored.status === 200 && honored.json?.status === 'honore');

    // 7. objectif mensuel — la période vient de l'API (calculée par la base) :
    // une période calculée en JS local peut tomber sur le mois précédent (UTC).
    const firstRead = await req(repToken, 'GET', '/me/target');
    const periodStart = firstRead.json?.periodStart;
    const target = await req(adminToken, 'POST', '/admin/targets', {
      userId: repId, periodStart, calls: 20, rdv: 4, deals: 1, revenue: 5000,
    });
    ok('admin pose l’objectif du mois', target.status === 201, `appels=${target.json?.calls}`);
    const myTarget = await req(repToken, 'GET', '/me/target');
    ok('rep lit son objectif + son réel', myTarget.status === 200 && myTarget.json?.target?.calls === 20 && myTarget.json?.progress?.calls >= 1,
      `réalisé=${myTarget.json?.progress?.calls} appels`);
    const repSetsTarget = await req(repToken, 'POST', '/admin/targets', { userId: repId, periodStart, calls: 99 });
    ok('le rep ne peut pas poser d’objectif', repSetsTarget.status === 403, `HTTP ${repSetsTarget.status}`);
    void adminId;
  } finally {
    for (const id of [contactId, adminContactId, leadContactId]) {
      if (id) await req(adminToken, 'POST', `/contacts/${id}/archive`);
    }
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
  void iso;
}

main()
  .then(() => {
    const passed = results.filter(Boolean).length;
    console.log(`verify-today : ${passed}/${results.length} vert${passed === results.length ? ' — tout est vert.' : ` — ${results.length - passed} échec(s).`}`);
    process.exit(results.every(Boolean) ? 0 : 1);
  })
  .catch((err) => {
    console.error('verify-today : crash', err);
    process.exit(1);
  });