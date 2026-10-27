#!/usr/bin/env node
/**
 * Pre-deployment smoke test.
 *
 * Unauthenticated `curl` checks are blind to SQL errors: authMiddleware rejects
 * before any query runs, so a broken query still answers 401. This authenticates
 * and exercises the read routes for real, which is the only way to catch a 500
 * before it reaches the team.
 *
 * Usage:
 *   CRM_EMAIL=... CRM_PASSWORD=... node scripts/smoke.mjs
 *   CRM_TOKEN=... node scripts/smoke.mjs
 *   API_URL=https://... node scripts/smoke.mjs
 *
 * Exits 1 on the first 5xx or network failure.
 */
const API = (process.env.API_URL || 'https://crm-app-production-9a59.up.railway.app/api').replace(/\/$/, '');

let token = process.env.CRM_TOKEN || '';

async function check(label, path, { expect = [200], shape, method = 'GET', body: payload, allowHtml = false } = {}) {
  const url = `${API}${path}`;
  let status = 0;
  let body = '';
  let contentType = '';
  try {
    const res = await fetch(url, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    status = res.status;
    contentType = res.headers.get('content-type') || '';
    body = await res.text();
  } catch (err) {
    console.error(`  ✗ ${label}\n      ${path}\n      réseau: ${err.message}`);
    return false;
  }

  if (status >= 500) {
    console.error(`  ✗ ${label}\n      ${path}\n      HTTP ${status} — ${body.slice(0, 300)}`);
    return false;
  }

  // Both Railway and Vercel answer unknown API paths with the SPA index.html
  // and HTTP 200. A status-only check happily calls that a success, so reject
  // any HTML payload before looking at the expected status.
  // allowHtml : page PUBLIQUE servie en HTML à dessein (devis client). Sans
  // ce drapeau, la garde anti-fallback SPA reste maximale partout ailleurs.
  if (contentType.includes('text/html') && !allowHtml) {
    console.error(
      `  ✗ ${label}\n      ${path}\n      HTTP ${status} mais réponse HTML (fallback SPA) — la route n'existe pas`,
    );
    return false;
  }
  if (!expect.includes(status)) {
    console.error(`  ✗ ${label}\n      ${path}\n      HTTP ${status} (attendu ${expect.join('/')})`);
    return false;
  }
  // Shape assertions catch the other half of the outage class: a 200 whose body
  // no longer matches what a client reads. The mobile dashboard broke exactly
  // that way when /dashboard/activity started answering an envelope.
  if (shape) {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      console.error(`  ✗ ${label}\n      ${path}\n      corps non JSON`);
      return false;
    }
    for (const probe of shape) {
      let value = parsed;
      for (const key of probe.path.split('.')) value = value?.[key];
      const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
      if (kind !== probe.type) {
        console.error(
          `  ✗ ${label}\n      ${path}\n      ${probe.path} devrait être ${probe.type}, reçu ${kind}`,
        );
        return false;
      }
    }
  }
  console.log(`  ✓ ${label} [${status}]`);
  return true;
}

async function login() {
  const { CRM_EMAIL, CRM_PASSWORD } = process.env;
  if (!CRM_EMAIL || !CRM_PASSWORD) {
    console.error("Fournis CRM_EMAIL et CRM_PASSWORD (ou CRM_TOKEN).");
    process.exit(2);
  }
  const res = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: CRM_EMAIL, password: CRM_PASSWORD }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    console.error(`  ✗ connexion: HTTP ${res.status} — ${(await res.text()).slice(0, 200)}`);
    process.exit(2);
  }
  const data = await res.json();
  token = data.token;
  console.log(`  ✓ connexion (${data.user?.email}, rôle ${data.user?.role})`);
}

const CHECKS = [
  ['santé', '/health'],
  // La liste de prospects porte l'enrichissement d'historique d'appel : c'est
  // la route qui est tombée en 500 quand la requête ANY() était cassée.
  ['prospects (défaut)', '/contacts?limit=5', {
    shape: [
      { path: 'contacts', type: 'array' },
      { path: 'total', type: 'number' },
    ],
  }],
  ['prospects (jamais appelés)', '/contacts?called=never&limit=5'],
  ['prospects (déjà appelés)', '/contacts?called=only&limit=5'],
  ['prospects (file phoning)', '/contacts?excludeCalled=true&limit=5&sortBy=opportunity&sortDir=desc'],
  ['prospects (tri dernier appel)', '/contacts?limit=5&sortBy=lastCall&sortDir=desc'],
  ['prospects (recherche)', '/contacts?search=a&limit=5'],
  // Filtre volontairement vide : l'export complet est refusé au-delà de
  // 10 000 lignes (422 métier). Le smoke vérifie la route et les en-têtes CSV
  // sans dépendre du volume de la production.
  ['prospects (export)', '/contacts/export?dnc=exclude&search=__smoke_aucun_resultat__'],
  ['prospects (hors archives)', '/contacts?archived=exclude&limit=5', {
    shape: [{ path: 'contacts', type: 'array' }],
  }],
  ['prospects (archives)', '/contacts?archived=only&limit=5', {
    shape: [{ path: 'contacts', type: 'array' }],
  }],
  // Archive remplace la suppression : aucune route DELETE ne doit exister.
  // These two must actually send DELETE. They previously issued a GET and so
  // proved nothing about the removed destructive routes.
  ['prospects (suppression desactivee)', '/contacts/1', { method: 'DELETE', expect: [404, 405] }],
  ['prospects (suppression groupee desactivee)', '/contacts/bulk', { method: 'DELETE', expect: [404, 405] }],
  ['prospects (identifiant invalide)', '/contacts/bulk', { expect: [404] }],
  // A PUT to /contacts/bulk-archive used to be captured by the PUT /:id pattern,
  // fail parseId() and answer 404: the UI's bulk archive button silently did
  // nothing. An empty ids array answers 400 without touching any data, which
  // proves the route is reachable.
  ['prospects (archivage groupe joignable)', '/contacts/bulk-archive', {
    method: 'PUT',
    expect: [400],
    shape: [{ path: 'error', type: 'string' }],
  }],
  ['prospects (listes)', '/contacts/activities'],
  ['villes', '/contacts/cities'],
  // Buckets serveur du board pipeline : counts + échantillon de cartes par stage.
  ['pipeline (buckets)', '/contacts/pipeline', {
    shape: [
      { path: 'buckets', type: 'object' },
      { path: 'total', type: 'number' },
      { path: 'buckets.identifie.total', type: 'number' },
      { path: 'buckets.identifie.cards', type: 'array' },
    ],
  }],
  ['pipeline (buckets terminaux)', '/contacts/pipeline?includeTerminal=1', {
    shape: [
      { path: 'buckets.signe', type: 'object' },
      { path: 'buckets.perdu', type: 'object' },
    ],
  }],
  // Historique de stages : 404 pour un id inexistant prouve la route lisible
  // (une réponse HTML du fallback SPA serait rejetée par la vérification ci-dessus).
  ['historique de stages (id inexistant)', '/contacts/999999999/history', { expect: [404] }],
  // Temps réel : jeton court pour le SSE + repli polling (le flux lui-même est
  // vérifié par scripts/verify-realtime.mjs : il ne tient pas dans un GET simple).
  ['jeton de flux (SSE)', '/auth/stream-token', {
    method: 'POST',
    shape: [{ path: 'token', type: 'string' }, { path: 'expiresIn', type: 'number' }],
  }],
  ['activité (fil)', '/activity?limit=5', {
    shape: [{ path: 'events', type: 'array' }, { path: 'cursor', type: 'number' }],
  }],
  // Poste de commandement (P1) : équipe live, alertes, règles.
  ['équipe (direct)', '/teams/live', {
    shape: [{ path: 'members', type: 'array' }, { path: 'generatedAt', type: 'string' }],
  }],
  ['alertes (liste)', '/admin/alerts', { shape: [{ path: 'alerts', type: 'array' }] }],
  ['alertes (règles)', '/admin/alerts/rules', { shape: [{ path: 'rules', type: 'array' }] }],
  ['alertes (règle inconnue = 404)', '/admin/alerts/rules/regle_inexistante', { method: 'PUT', expect: [404], body: { enabled: false } }],
  // P2 : espace du rep (présence, journée, rendez-vous, notes, objectifs).
  ['présence (lecture)', '/me/presence', { shape: [{ path: 'status', type: 'string' }] }],
  ['ma journée', '/me/today', {
    shape: [{ path: 'items', type: 'array' }, { path: 'done', type: 'object' }, { path: 'remaining', type: 'number' }],
  }],
  ['mes rendez-vous', '/me/meetings', { shape: [{ path: 'meetings', type: 'array' }] }],
  ['objectif du mois', '/me/target', { shape: [{ path: 'progress', type: 'object' }] }],
  ['notes (prospect inexistant = 404)', '/contacts/999999999/notes', { expect: [404] }],
  ['rendez-vous (prospect inexistant = 404)', '/contacts/999999999/meetings', { method: 'POST', expect: [404], body: { at: '2030-01-01' } }],
  ['objectifs (liste admin)', '/admin/targets', { shape: [{ path: 'targets', type: 'array' }] }],
  // P5 : terrain (bootstrap hors-ligne, argumentaires, agenda, devis).
  ['bootstrap hors-ligne', '/field/bootstrap', {
    shape: [{ path: 'items', type: 'array' }, { path: 'scripts', type: 'array' }, { path: 'generatedAt', type: 'string' }],
  }],
  ['argumentaires', '/scripts', { shape: [{ path: 'scripts', type: 'array' }] }],
  ['agenda', '/agenda', { shape: [{ path: 'meetings', type: 'array' }] }],
  ['devis (liste)', '/quotes', { shape: [{ path: 'quotes', type: 'array' }] }],
  ['devis (inconnu = 404)', '/q/token-inexistant-1234', { expect: [404], allowHtml: true }],
  ['devis (token aléatoire = 404)', '/q/aaaaaaaaaaaaaaa', { expect: [404], allowHtml: true }],
  ['argumentaire (validation)', '/scripts', {
    method: 'POST', expect: [400], body: { language: 'f', kind: 'inconnu', title: '', body: '' },
  }],
  // P3 : boucle de communication (demandes, briefs, notifications, digest).
  ['notifications (lecture)', '/notifications', { shape: [{ path: 'notifications', type: 'array' }, { path: 'unread', type: 'number' }] }],
  ['demandes (rep/admin)', '/requests', { shape: [{ path: 'requests', type: 'array' }] }],
  ['briefs', '/briefs', { shape: [{ path: 'briefs', type: 'array' }] }],
  // P4 : pilotage & qualité (formes + garde-fous).
  ['qualité des données', '/admin/data-quality', {
    shape: [{ path: 'duplicates', type: 'object' }, { path: 'missing', type: 'object' }, { path: 'generatedAt', type: 'string' }],
  }],
  ['prévisionnel', '/admin/forecast', {
    shape: [{ path: 'totals', type: 'object' }, { path: 'probabilities', type: 'array' }],
  }],
  ['console des objectifs', '/admin/targets/board', { shape: [{ path: 'rows', type: 'array' }] }],
  ['journal d’audit', '/admin/audit', { shape: [{ path: 'audit', type: 'array' }] }],
  ['rétention (aperçu)', '/admin/retention/preview', { shape: [{ path: 'events', type: 'number' }] }],
  ['export opt-outs (CSV)', '/admin/compliance/optouts.csv', { expect: [200] }],
  ['purge sans confirmation refusée', '/admin/retention/purge', { method: 'POST', expect: [400], body: { confirm: false } }],
  ['digest (aperçu admin)', '/admin/digest/preview', { method: 'POST', shape: [{ path: 'html', type: 'string' }] }],
  ['outbox (lecture admin)', '/admin/outbox', { shape: [{ path: 'outbox', type: 'array' }] }],
  ['demande (réponse admin)', '/requests/999999/answer', { method: 'POST', expect: [404], body: { answer: 'test' } }],
  ['notification (lecture id inexistant)', '/notifications/999999/read', { method: 'POST', expect: [404] }],
  ['appels', '/calls?limit=5', { shape: [{ path: 'calls', type: 'array' }] }],
  ['appels (par contact)', '/calls/contact/1', { shape: [] }],
  ['appels (statistiques)', '/calls/stats'],
  ['appels (relances dues)', '/calls/due'],
  ['appels (compteur relances)', '/calls/due-count'],
  ['tableau de bord (résumé)', '/dashboard/summary', {
    shape: [
      { path: 'range.label', type: 'string' },
      { path: 'calls.total', type: 'number' },
      { path: 'calls.connectionRate', type: 'number' },
      { path: 'deals.revenue', type: 'number' },
      { path: 'contacts.total', type: 'number' },
    ],
  }],
  ['tableau de bord (période)', '/dashboard/summary?from=2026-01-01&to=2026-12-31'],
  ['tableau de bord (pipeline)', '/dashboard/pipeline', {
    shape: [{ path: 'funnel', type: 'array' }, { path: 'pipeline', type: 'object' }],
  }],
  ['tableau de bord (performance)', '/dashboard/performance', {
    shape: [{ path: 'performance', type: 'array' }],
  }],
  // Envelope: the mobile client calls activity.slice(0, 8) on this.
  ['tableau de bord (activité)', '/dashboard/activity', {
    shape: [{ path: 'activity', type: 'array' }],
  }],
  ['tableau de bord (objections)', '/dashboard/objections'],
  // Level 1 — vital metrics.
  ['kpi vitaux', '/dashboard/kpis', {
    shape: [
      { path: 'range.label', type: 'string' },
      { path: 'previousRange.label', type: 'string' },
      { path: 'revenueSigned', type: 'number' },
      { path: 'openQuotes.count', type: 'number' },
      { path: 'openQuotes.amount', type: 'number' },
    ],
  }],
  // Level 2 — funnel.
  ['entonnoir', '/dashboard/funnel', {
    shape: [{ path: 'steps', type: 'array' }],
  }],
  // Level 3 — per-origin tactical table.
  ['origines', '/dashboard/sources', {
    shape: [{ path: 'rows', type: 'array' }],
  }],
  ['actions du jour', '/dashboard/actions', {
    shape: [
      { path: 'total', type: 'number' },
      { path: 'counts', type: 'object' },
      { path: 'items', type: 'array' },
    ],
  }],
  ['diagnostics', '/dashboard/diagnostics', {
    shape: [
      { path: 'cycle.signedCount', type: 'number' },
      { path: 'openQuotes.count', type: 'number' },
      { path: 'limits', type: 'array' },
    ],
  }],
  ['deals', '/deals?limit=5'],
  ['deals (statistiques)', '/deals/stats'],
  ['recommandations', '/referrals?limit=5'],
  ['recommandations (statistiques)', '/referrals/stats'],
  // 403 acceptable : un commercial n'est pas admin.
  ['utilisateurs', '/auth/users', { expect: [200, 403] }],
  // Profil = la route /auth/me est la base de la page "Mon compte".
  ['compte (profil)', '/auth/me', {
    shape: [
      { path: 'id', type: 'number' },
      { path: 'email', type: 'string' },
      { path: 'name', type: 'string' },
    ],
  }],
  ['compte (maj vide refusee)', '/auth/me', { method: 'PUT', expect: [400] }],
  // Must answer 404: the seeding routes are only mounted when DEV_SEED_TOKEN is
  // set. If this ever fails, someone enabled demo seeding on production.
  ['seed désactivé', '/dev/seed-demo', { expect: [404] }],
  ['seed undo désactivé', '/dev/seed-demo/undo', { expect: [404] }],
];

async function main() {
  console.log(`Fumée sur ${API}`);
  if (!token) await login();

  let failed = 0;
  for (const [label, path, opts] of CHECKS) {
    if (!(await check(label, path, opts))) failed += 1;
  }

  // Roundtrip fonctionnel du profil : renommer avec le même nom doit passer (200),
  // et un changement de mot de passe avec le mauvais mot de passe actuel doit être refusé.
  try {
    const meRes = await fetch(`${API}/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (meRes.ok) {
      const me = await meRes.json();
      const noop = await fetch(`${API}/auth/me`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: me.name }),
        signal: AbortSignal.timeout(20_000),
      });
      const okNoop = noop.ok && !(noop.headers.get('content-type') || '').includes('text/html');
      console.log(`  ${okNoop ? '✓' : '✗'} compte (renommage no-op) [${noop.status}]`);
      if (!okNoop) failed += 1;

      const badPwd = await fetch(`${API}/auth/me`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'definitely-wrong-password', newPassword: 'not-for-real-123' }),
        signal: AbortSignal.timeout(20_000),
      });
      const okBadPwd = badPwd.status === 400;
      console.log(`  ${okBadPwd ? '✓' : '✗'} compte (mot de passe actuel requis) [${badPwd.status}]`);
      if (!okBadPwd) failed += 1;
    }
  } catch (err) {
    console.error(`  ✗ compte (roundtrip) : ${err.message}`);
    failed += 1;
  }

  // Roundtrip histoire de stages : /contacts/:id/history doit répondre un tableau
  // (200) pour le premier prospect listé, sans déclencher d'écriture.
  try {
    const listRes = await fetch(`${API}/contacts?limit=1`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (listRes.ok) {
      const list = await listRes.json();
      const first = (list?.contacts || [])[0];
      if (first?.id) {
        const histRes = await fetch(`${API}/contacts/${first.id}/history`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(20_000),
        });
        const histArray = Array.isArray(await histRes.json().catch(() => null));
        const okHist = histRes.status === 200 && histArray;
        console.log(`  ${okHist ? '✓' : '✗'} contacts (historique de stage) [${histRes.status}]`);
        if (!okHist) failed += 1;
      } else {
        console.log('  - contacts (historique de stage) ignoré : aucun prospect');
      }
    }
  } catch (err) {
    console.error(`  ✗ contacts (historique de stage) : ${err.message}`);
    failed += 1;
  }

  console.log(failed === 0 ? '\nTout est vert.' : `\n${failed} contrôle(s) en échec.`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
