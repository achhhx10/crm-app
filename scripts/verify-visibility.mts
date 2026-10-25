/**
 * Vérification EN LECTURE SEULE de la règle de visibilité.
 *
 * Aucun POST/PUT/DELETE : uniquement des GET. Jeton de rep FORGÉ (generateToken)
 * pour ne pas dépendre d'un mot de passe et pour ne rien écrire en base.
 *
 * But : prouver trois choses, séparément.
 *   1. un rep ne voit AUCUN prospect non assigné, sur aucun canal ;
 *   2. un rep voit quand même LES SIENS (sinon la règle est une panne) ;
 *   3. l'admin voit toujours la file partagée (sinon la règle a cassé l'admin).
 */
import { generateToken } from '../server/utils/jwt.js';

const API = (process.env.API_URL || 'http://localhost:3001/api').replace(/\/$/, '');
const ADMIN_EMAIL = process.env.CRM_EMAIL || 'admin@crm.com';
const ADMIN_PASSWORD = process.env.CRM_PASSWORD || 'admin123';

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (!cond) failures++;
  console.log(`${cond ? '  OK  ' : '  KO  '} ${label}${detail ? ` — ${detail}` : ''}`);
};

async function get(token, path) {
  const res = await fetch(`${API}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non JSON */ }
  return { status: res.status, json, text };
}

async function main() {
  const login = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
    signal: AbortSignal.timeout(30_000),
  });
  const session = await login.json();
  if (!session?.token) { console.error('login admin impossible'); process.exit(1); }
  const adminToken = session.token;
  console.log(`admin : id=${session.user?.id} role=${session.user?.role}\n`);

  // Roster pour choisir un rep QUI A UN PORTEFEUILLE (sinon le test ne prouve rien).
  const overview = await get(adminToken, '/admin/reps/overview');
  const roster = overview.json?.reps || overview.json?.commerciaux || [];
  const candidat = roster
    .filter(r => r.role === 'demarcheur' && !r.desactive && (r.portefeuille ?? 0) > 0)
    .sort((a, b) => (b.portefeuille ?? 0) - (a.portefeuille ?? 0))[0];
  if (!candidat) { console.error('aucun rep actif avec portefeuille'); process.exit(1); }
  console.log(`rep retenu : ${candidat.nom} id=${candidat.userId} portefeuille=${candidat.portefeuille}\n`);

  const repToken = generateToken({ userId: candidat.userId, email: candidat.email, role: 'demarcheur' });

  // ---- 1. l'admin voit tout -------------------------------------------------
  const adminAll = await get(adminToken, '/contacts?limit=1');
  const adminQueue = await get(adminToken, '/contacts?limit=1&assignedTo=unassigned');
  ok('admin : liste totale', adminAll.status === 200 && adminAll.json?.total > 30000, `total=${adminAll.json?.total}`);
  ok('admin : file partagee visible', adminQueue.status === 200 && adminQueue.json?.total > 1000, `non assignes=${adminQueue.json?.total}`);

  // ---- 2. le rep voit les siens --------------------------------------------
  const repAll = await get(repToken, '/contacts?limit=1');
  ok('rep : liste accessible', repAll.status === 200, `HTTP ${repAll.status}`);
  ok(
    'rep : total = son portefeuille',
    repAll.json?.total === candidat.portefeuille,
    `api=${repAll.json?.total} attendu=${candidat.portefeuille}`,
  );
  ok('rep : portefeuille non vide (la regle ne vide pas tout)', (repAll.json?.total ?? 0) > 0);

  // ---- 3. le rep ne voit AUCUN non assigne, sur aucun canal ----------------
  const repQueue = await get(repToken, '/contacts?limit=1&assignedTo=unassigned');
  ok('rep : filtre « non assignes » rend 0', repQueue.json?.total === 0, `total=${repQueue.json?.total}`);

  const repQueueNone = await get(repToken, '/contacts?limit=1&assignedTo=none');
  ok('rep : filtre « none » rend 0', repQueueNone.json?.total === 0, `total=${repQueueNone.json?.total}`);

  const repMe = await get(repToken, '/contacts?limit=1&assignedTo=me');
  ok('rep : « me » ne deborde pas sur la file', repMe.json?.total === candidat.portefeuille, `total=${repMe.json?.total}`);

  // ---- 4. l'export CSV est un outil d'admin -------------------------------
  // Le bouton est masqué côté front, mais la preuve est ici : un jeton de rep
  // valide doit être refusé par le serveur, y compris sur ses propres ids.
  const repExport = await get(repToken, '/contacts/export');
  ok('rep : export CSV refusé (403)', repExport.status === 403, `HTTP ${repExport.status}`);
  const contientCsv = /Entreprise,Contact|\uFEFFEntreprise/.test(repExport.text || '');
  ok('rep : le refus ne contient aucune donnée CSV', !contientCsv, `${(repExport.text || '').length} octet(s)`);

  const repIds = (repAll.json?.contacts || []).map((c: any) => c.id).slice(0, 3);
  const repExportIds = await get(repToken, `/contacts/export?ids=${repIds.join(',')}`);
  ok('rep : export d’une sélection de SES ids refusé aussi (403)', repExportIds.status === 403,
    `HTTP ${repExportIds.status} ids=${repIds.join(',')}`);

  const adminExport = await get(adminToken, '/contacts/export?city=Neuch%C3%A2tel');
  const enteteAdmin = (adminExport.text || '').replace(/^\uFEFF/, '').split('\n')[0] || '';
  ok('admin : export CSV accessible', adminExport.status === 200 && enteteAdmin.startsWith('Entreprise,Contact'),
    `HTTP ${adminExport.status} — ${enteteAdmin.slice(0, 40)}`);

  const pipeline = await get(repToken, '/contacts/pipeline?includeTerminal=1');
  const pipelineTotal = pipeline.json?.total;
  ok('rep : pipeline borne a son portefeuille', pipelineTotal === candidat.portefeuille, `pipeline=${pipelineTotal}`);

  const actions = await get(repToken, '/dashboard/actions');
  const feed = Array.isArray(actions.json) ? actions.json : (actions.json?.items || []);
  ok('rep : actions du jour accessibles', actions.status === 200, `HTTP ${actions.status}, ${feed.length} elements`);

  // Chaque element d'action qui porte un contact doit etre un contact DU rep.
  // On le verifie en demandant la fiche : 403 = ce n'etait pas le sien.
  const ids = [...new Set(feed.map(e => e.contactId ?? e.contact?.id).filter(Boolean))].slice(0, 8);
  let etrangers = 0;
  const etrangersDetail = [];
  for (const id of ids) {
    const fiche = await get(repToken, `/contacts/${id}`);
    if (fiche.status !== 200) { etrangers++; etrangersDetail.push(`${id}:${fiche.status}`); }
  }
  ok('rep : toutes les actions portent sur SES prospects', etrangers === 0, etrangersDetail.join(' ') || `${ids.length} fiches controlees`);

  const today = await get(repToken, '/me/today');
  const todayItems = today.json?.items || [];
  const todayIds = [...new Set(todayItems.map(i => i.contactId).filter(Boolean))].slice(0, 8);
  let todayEtrangers = 0;
  const todayDetail = [];
  for (const id of todayIds) {
    const fiche = await get(repToken, `/contacts/${id}`);
    if (fiche.status !== 200) { todayEtrangers++; todayDetail.push(`${id}:${fiche.status}`); }
  }
  ok('rep : « Ma journee » ne contient que SES prospects', todayEtrangers === 0, todayDetail.join(' ') || `${todayIds.length} fiches controlees`);

  const boot = await get(repToken, '/field/bootstrap');
  const bootIds = [...new Set((boot.json?.items || []).map(i => i.contactId ?? i.id).filter(Boolean))].slice(0, 8);
  let bootEtrangers = 0;
  const bootDetail = [];
  for (const id of bootIds) {
    const fiche = await get(repToken, `/contacts/${id}`);
    if (fiche.status !== 200) { bootEtrangers++; bootDetail.push(`${id}:${fiche.status}`); }
  }
  ok('rep : bootstrap terrain ne contient que SES prospects', boot.status === 200 && bootEtrangers === 0, bootDetail.join(' ') || `HTTP ${boot.status}, ${bootIds.length} fiches controlees`);

  // ---- 4. acces direct a un prospect de la file ----------------------------
  // On prend un id reellement non assigne cote admin, puis on le demande en rep.
  const un = await get(adminToken, '/contacts?limit=1&assignedTo=unassigned');
  const unId = un.json?.contacts?.[0]?.id;
  if (unId) {
    const direct = await get(repToken, `/contacts/${unId}`);
    ok('rep : fiche d\'un prospect non assigne refusee', direct.status === 403, `id=${unId} -> HTTP ${direct.status}`);
    const notes = await get(repToken, `/contacts/${unId}/notes`);
    ok('rep : notes d\'un prospect non assigne refusees', notes.status === 403, `HTTP ${notes.status}`);
    const hist = await get(repToken, `/contacts/${unId}/history`);
    ok('rep : historique d\'un prospect non assigne refuse', hist.status === 403, `HTTP ${hist.status}`);
  } else {
    ok('preuve directe : un prospect non assigne existe', false, 'aucun id trouve');
  }

  // ---- 5. controle negatif : l'admin garde l'acces direct ------------------
  if (unId) {
    const adminDirect = await get(adminToken, `/contacts/${unId}`);
    ok('admin : fiche non assignee toujours accessible', adminDirect.status === 200, `HTTP ${adminDirect.status}`);
  }

  console.log(`\n${failures === 0 ? 'TOUT PASSE' : failures + ' ECHEC(S)'}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(e => { console.error(e); process.exit(1); });
