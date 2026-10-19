#!/usr/bin/env node
/**
 * Gate « alertes admin » (cahier des charges P1, DoD : alerte `deal_signe`
 * déclenchée de bout en bout).
 *
 * Scénario :
 *   1. admin + rep ; le rep ne doit PAS accéder aux routes admin (403) ;
 *   2. le rep crée un prospect + un devis ; l'admin le passe « signé » ;
 *   3. POST /api/admin/alerts/evaluate → une alerte `deal_signe` s'ouvre ;
 *   4. elle apparaît aussi dans le flux d'activité (alert.triggered) ;
 *   5. ré-évaluation = idempotente (pas de doublon) ;
 *   6. l'admin l'acquitte → elle sort de la liste « open » ;
 *   7. les règles sont listables et activables (toggle round-trip).
 *   Nettoyage : prospect archivé (le deal suit le prospect en cascade à la
 *   suppression ; aucun endpoint DELETE sur deals, le deal de test reste donc
 *   attaché à un prospect archivé = invisible des listes).
 *
 * Usage :
 *   CRM_EMAIL=... CRM_PASSWORD=... API_URL=http://localhost:3001/api node scripts/verify-alerts.mjs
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

async function main() {
  const adminLogin = await req(null, 'POST', '/auth/login', ADMIN);
  if (adminLogin.status !== 200) { console.error('login admin KO'); process.exit(1); }
  const adminToken = adminLogin.json.token;

  let repLogin = await req(null, 'POST', '/auth/login', REP);
  let tempRepId = null;
  if (repLogin.status !== 200) {
    const created = await req(adminToken, 'POST', '/auth/register', {
      name: 'Vérif Alertes',
      email: `verif-al-${Date.now()}@crm.test`,
      password: 'verif-al-1234',
      role: 'demarcheur',
    });
    if (created.status !== 200) { console.error('rep temporaire KO', created.text.slice(0, 120)); process.exit(1); }
    tempRepId = created.json.id;
    repLogin = await req(null, 'POST', '/auth/login', { email: created.json.email, password: 'verif-al-1234' });
  }
  const repToken = repLogin.json?.token;
  ok('sessions admin + rep', !!adminToken && !!repToken);

  // 1. cloisonnement des routes admin
  const forbidden = [
    await req(repToken, 'GET', '/admin/alerts'),
    await req(repToken, 'GET', '/teams/live'),
    await req(repToken, 'POST', '/admin/alerts/evaluate'),
  ];
  ok('le rep ne peut pas atteindre les routes admin', forbidden.every((r) => r.status === 403),
    forbidden.map((r) => r.status).join('/'));

  const stamp = Date.now();
  const contactName = `Vérif alerte deal ${stamp}`;
  let contactId = null;

  try {
    // 2. rep : prospect + devis, admin : signature
    const contact = await req(repToken, 'POST', '/contacts', { businessName: contactName });
    ok('rep : création du prospect de test', contact.status === 200, `id=${contact.json?.id}`);
    contactId = contact.json?.id;

    const deal = await req(repToken, 'POST', '/deals', { contactId, amount: 4321 });
    ok('rep : création du devis', deal.status === 200, `dealId=${deal.json?.id}`);
    const dealId = deal.json?.id;

    const signed = await req(adminToken, 'PUT', `/deals/${dealId}`, { status: 'signe' });
    ok('admin : contrat passé à « signé »', signed.status === 200 && signed.json?.status === 'signe');

    // 3. évaluation → alerte deal_signe
    const eval1 = await req(adminToken, 'POST', '/admin/alerts/evaluate');
    ok('évaluation exécutée', eval1.status === 200 && typeof eval1.json?.created === 'number',
      `créées=${eval1.json?.created} ${JSON.stringify(eval1.json?.byRule || {})}`);

    const list = await req(adminToken, 'GET', '/admin/alerts');
    const alert = (list.json?.alerts || []).find((a) => a.ruleCode === 'deal_signe' && a.contactId === contactId && a.status === 'open');
    ok('alerte deal_signe ouverte pour ce contrat', !!alert, alert ? `#${alert.id} — ${alert.summary}` : 'absente');

    // 4. l'alerte est dans le flux d'activité
    const feed = await req(adminToken, 'GET', '/activity?limit=50');
    const ev = (feed.json?.events || []).find((e) => e.kind === 'alert.triggered' && String(e.summary).includes(contactName));
    ok('alerte visible dans le fil d’activité', !!ev, ev ? `#${ev.id}` : 'absente');

    // 5. idempotence
    await req(adminToken, 'POST', '/admin/alerts/evaluate');
    const list2 = await req(adminToken, 'GET', '/admin/alerts');
    const dup = (list2.json?.alerts || []).filter((a) => a.ruleCode === 'deal_signe' && a.contactId === contactId).length;
    ok('ré-évaluation idempotente (aucun doublon)', dup === 1, `${dup} alerte(s)`);

    // 6. acquittement
    if (alert) {
      const acked = await req(adminToken, 'POST', `/admin/alerts/${alert.id}/ack`);
      ok('acquittement de l’alerte', acked.status === 200 && acked.json?.status === 'acked');
      const open = await req(adminToken, 'GET', '/admin/alerts');
      ok('alerte acquittée absente des ouvertes',
        !(open.json?.alerts || []).some((a) => a.id === alert.id), 'filtrée');
    }

    // 7. règles : liste + toggle round-trip
    const rules = await req(adminToken, 'GET', '/admin/alerts/rules');
    const rulesList = rules.json?.rules || [];
    ok('10 règles livrées', rulesList.length === 10, `${rulesList.length} règles`);
    const dealRule = rulesList.find((r) => r.code === 'deal_signe');
    await req(adminToken, 'PUT', '/admin/alerts/rules/deal_signe', { enabled: false });
    const off = await req(adminToken, 'PUT', '/admin/alerts/rules/deal_signe', { enabled: true });
    ok('règle désactivable puis réactivable', Number(off.json?.enabled) === 1, dealRule ? `${dealRule.label}` : '');

    // teams/live : agrégats présents
    const team = await req(adminToken, 'GET', '/teams/live');
    const members = team.json?.members || [];
    ok('tableau d’équipe servi', team.status === 200 && Array.isArray(members) && members.length > 0,
      `${members.length} commercial(s), généré à ${team.json?.generatedAt?.slice(11, 19)}`);
    ok('agrégats par commercial présents',
      members.every((m) => typeof m.callsToday === 'number' && typeof m.overdue === 'number' && typeof m.status === 'string'));
  } finally {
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
    console.log(`verify-alerts : ${passed}/${results.length} vert${passed === results.length ? ' — tout est vert.' : ` — ${results.length - passed} échec(s).`}`);
    process.exit(results.every(Boolean) ? 0 : 1);
  })
  .catch((err) => {
    console.error('verify-alerts : crash', err);
    process.exit(1);
  });