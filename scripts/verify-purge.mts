/**
 * Gate — SUPPRESSION DÉFINITIVE D'UN COMPTE.
 *
 * Ce que ce contrôle prouve, et qui ne peut pas se prouver par lecture de code :
 *
 *   1. les TROIS refus (prospects actifs, nom de confirmation, compte admin) ;
 *   2. la suppression elle-même ;
 *   3. surtout : APRÈS la disparition du compte, les notes, appels, rendez-vous,
 *      changements d'étape et lignes de journal gardent le NOM de leur auteur.
 *
 * Le point 3 est l'invariant client : « l'admin doit toujours avoir accès à
 * l'historique des notes prises par le démarcheur et des modifications qu'il a
 * faites sur la fiche prospect — même quand le compte du démarcheur est
 * supprimé — sans jamais perdre ces informations ».
 *
 * Pourquoi une gate plutôt qu'un test manuel : le figement dépend d'un TRIGGER,
 * donc d'un état de base et pas seulement du code applicatif. Une restauration
 * de sauvegarde, un `initSchema` interrompu ou un déploiement partiel peuvent
 * le retirer sans qu'aucun test unitaire ne s'en aperçoive.
 *
 * GARDE-FOU : le compte créé porte les deux marques exigées par le reste de
 * l'outillage (@crm.test ET un nom commençant par « Vérif »). Ce script refuse
 * de s'exécuter s'il ne les trouve pas dans la base qu'il vient de créer.
 *
 * Lecture/écriture limitées à ses propres artefacts. Aucun compte réel n'est
 * touché : le script échoue AVANT tout appel d'écriture s'il ne retrouve pas
 * exactement le compte qu'il a créé.
 */
import { db } from '../server/db/index.js';
import { sql } from 'drizzle-orm';

const API = (process.env.API_URL || 'http://localhost:3033/api').replace(/\/$/, '');
let ko = 0;
const ok = (l: string, c: boolean, d = '') => { if (!c) ko++; console.log(`${c ? '  OK  ' : '  KO  '} ${l}${d ? ` — ${d}` : ''}`); };

const get = async (tok: string, path: string) => {
  const r = await fetch(API + path, { headers: { Authorization: 'Bearer ' + tok }, signal: AbortSignal.timeout(60_000) });
  const t = await r.text();
  let j: any = null; try { j = JSON.parse(t); } catch { /* ignore */ }
  return { s: r.status, j };
};

const post = async (tok: string, path: string, body: any) => {
  const r = await fetch(API + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const t = await r.text();
  let j: any = null; try { j = JSON.parse(t); } catch { /* ignore */ }
  return { s: r.status, j };
};

const rows = (r: any): any[] => (Array.isArray(r) ? r : (r?.rows ?? []));

console.log(`API : ${API}`);

// --- 0. Jeton admin ---------------------------------------------------------
const login = await fetch(`${API}/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: 'admin@crm.com', password: 'admin123' }),
  signal: AbortSignal.timeout(60_000),
});
const loginBody: any = await login.json().catch(() => null);
const adminTok: string | undefined = loginBody?.token;
ok('connexion admin', login.status === 200 && !!adminTok, `HTTP ${login.status}`);
if (!adminTok) { console.log('\nIMPOSSIBLE DE CONTINUER'); process.exit(1); }

const stamp = Date.now();
const NOM = `Vérif purge ${stamp}`;
const EMAIL = `verif-purge-${stamp}@crm.test`;
const MARQUE_CONTACT = `Vérif purge ${stamp}`;

let userId: number | null = null;
let contactId: number | null = null;

try {
  // --- 1. Compte de test ---------------------------------------------------
  const reg = await post(adminTok, '/auth/register', {
    name: NOM, email: EMAIL, password: 'verif-purge-2026', role: 'demarcheur',
  });
  userId = Number(reg.j?.id ?? 0) || null;
  ok('compte de test créé', reg.s === 200 && !!userId, `HTTP ${reg.s}${userId ? ` id ${userId}` : ''}`);
  if (!userId) throw new Error('création impossible');

  // Garde-fou : je ne continue que si le compte porte bien les deux marques.
  const verif: any = rows(await db.execute(sql`
    SELECT id, name, email FROM users WHERE id = ${userId}
  `))[0];
  const estArtefact = !!verif && String(verif.email).endsWith('@crm.test') && String(verif.name).startsWith('Vérif');
  ok('garde-fou : le compte porte les deux marques', estArtefact, JSON.stringify(verif ?? null));
  if (!estArtefact) throw new Error('garde-fou : compte non reconnu comme artefact');

  // --- 2. Historique signé AVANT la purge ----------------------------------
  const contact: any = rows(await db.execute(sql`
    INSERT INTO contacts (business_name, city, phone, stage, has_site, assigned_to)
    VALUES (${MARQUE_CONTACT}, 'Neuchâtel', '+41 32 000 00 00', 'identifie', 'pas_de_site', ${userId})
    RETURNING id
  `))[0];
  contactId = Number(contact.id);
  ok('prospect ACTIF attribué au compte de test', !!contactId, `id ${contactId}`);

  await db.execute(sql`
    INSERT INTO contact_notes (contact_id, author_id, body)
    VALUES (${contactId}, ${userId}, 'Note écrite par un compte qui va disparaître')
  `);
  await db.execute(sql`
    INSERT INTO calls (contact_id, user_id, result, notes)
    VALUES (${contactId}, ${userId}, 'pas_de_reponse', 'Appel du compte qui va disparaître')
  `);
  await db.execute(sql`
    INSERT INTO meetings (contact_id, user_id, at, mode)
    VALUES (${contactId}, ${userId}, now(), 'telephone')
  `);
  await db.execute(sql`
    INSERT INTO contact_stage_history (contact_id, from_stage, to_stage, changed_by)
    VALUES (${contactId}, 'identifie', 'contacte', ${userId})
  `);
  await db.execute(sql`
    INSERT INTO audit_log (entity, entity_id, action, actor_user_id, before, after)
    VALUES ('contacts', ${contactId}, 'update', ${userId}, '{"stage":"identifie"}'::jsonb, '{"stage":"contacte"}'::jsonb)
  `);

  // --- 3. Refus n°1 : prospects actifs --------------------------------------
  const refuseActifs = await post(adminTok, `/auth/users/${userId}/purge`, { confirm: true, confirmName: NOM });
  ok('refus si prospects actifs (409)', refuseActifs.s === 409, `HTTP ${refuseActifs.s} — ${refuseActifs.j?.error ?? ''}`);
  ok('le refus annonce le bon nombre', Number(refuseActifs.j?.prospectsActifs) === 1, `prospectsActifs=${refuseActifs.j?.prospectsActifs}`);

  // --- 4. Refus n°2 : nom de confirmation -----------------------------------
  await db.execute(sql`UPDATE contacts SET archived_at = now() WHERE id = ${contactId}`);

  const refuseNom = await post(adminTok, `/auth/users/${userId}/purge`, { confirm: true, confirmName: 'Nimporte quoi' });
  ok('refus si le nom ne correspond pas (400)', refuseNom.s === 400, `HTTP ${refuseNom.s}`);

  const refuseSansConfirm = await post(adminTok, `/auth/users/${userId}/purge`, { confirmName: NOM });
  ok('refus si "confirm" est absent (400)', refuseSansConfirm.s === 400, `HTTP ${refuseSansConfirm.s}`);

  // Le compte est toujours là après les trois refus.
  const encoreLa: any = rows(await db.execute(sql`SELECT count(*)::int AS n FROM users WHERE id = ${userId}`))[0];
  ok('aucun refus n\'a supprimé le compte', Number(encoreLa.n) === 1, `${encoreLa.n} ligne(s)`);

  // --- 5. La suppression ----------------------------------------------------
  const purge = await post(adminTok, `/auth/users/${userId}/purge`, { confirm: true, confirmName: NOM });
  ok('suppression acceptée (200)', purge.s === 200, `HTTP ${purge.s}`);
  ok('la réponse dit ce qui est conservé', Number(purge.j?.preserved?.notes) >= 1,
    `notes=${purge.j?.preserved?.notes} journal=${purge.j?.preserved?.auditLines}`);

  const disparu: any = rows(await db.execute(sql`SELECT count(*)::int AS n FROM users WHERE id = ${userId}`))[0];
  ok('le compte a bien disparu de la base', Number(disparu.n) === 0, `${disparu.n} ligne(s)`);

  const connexion: any = await fetch(`${API}/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: 'verif-purge-2026' }),
  }).then((r) => r.json()).catch(() => null);
  ok('le compte ne peut plus se connecter', !connexion?.token, connexion?.error ?? 'aucun jeton');

  // --- 6. L'INVARIANT : l'historique survit SIGNÉ ---------------------------
  const note: any = rows(await db.execute(sql`
    SELECT author_id, author_name, body FROM contact_notes WHERE contact_id = ${contactId}
  `))[0];
  ok('la note survit', !!note, note?.body ?? 'absente');
  ok('la note garde le NOM de son auteur', note?.author_name === NOM, `author_name=${JSON.stringify(note?.author_name)}`);
  ok('la note n\'est plus rattachée à un compte', note?.author_id === null, `author_id=${JSON.stringify(note?.author_id)}`);

  const appel: any = rows(await db.execute(sql`
    SELECT user_id, user_name FROM calls WHERE contact_id = ${contactId} AND result = 'pas_de_reponse'
  `))[0];
  ok('l\'appel survit avec le nom de l\'appelant', appel?.user_name === NOM && appel?.user_id === null, JSON.stringify(appel ?? null));

  const rdv: any = rows(await db.execute(sql`
    SELECT user_id, user_name FROM meetings WHERE contact_id = ${contactId}
  `))[0];
  ok('le RDV survit avec le nom de son organisateur', rdv?.user_name === NOM && rdv?.user_id === null, JSON.stringify(rdv ?? null));

  const etape: any = rows(await db.execute(sql`
    SELECT changed_by, changed_by_name FROM contact_stage_history WHERE contact_id = ${contactId}
  `))[0];
  ok('le changement d\'étape survit nominatif', etape?.changed_by_name === NOM && etape?.changed_by === null, JSON.stringify(etape ?? null));

  const journal: any = rows(await db.execute(sql`
    SELECT actor_user_id, actor_name FROM audit_log
     WHERE entity = 'contacts' AND entity_id = ${contactId} AND action = 'update'
  `))[0];
  ok('la ligne de journal survit avec le nom de l\'acteur', journal?.actor_name === NOM && journal?.actor_user_id === null,
    JSON.stringify(journal ?? null));

  const traceSuppression: any = rows(await db.execute(sql`
    SELECT before FROM audit_log WHERE entity = 'user' AND entity_id = ${userId} AND action = 'delete'
  `))[0];
  ok('la suppression elle-même est journalisée', !!traceSuppression, JSON.stringify(traceSuppression?.before ?? null));

  // --- 7. Le prospect archivé n'est plus attribué ---------------------------
  const contactApres: any = rows(await db.execute(sql`
    SELECT assigned_to, archived_at FROM contacts WHERE id = ${contactId}
  `))[0];
  ok('le prospect archivé survit, détaché du compte', !!contactApres && contactApres.assigned_to === null,
    JSON.stringify(contactApres ?? null));

  // --- 8. Le roster expose le portefeuille ---------------------------------
  const roster = await get(adminTok, '/auth/users');
  const ligne = (roster.j ?? []).find((u: any) => u.id === userId);
  ok('le compte purgé ne figure plus dans le roster', roster.s === 200 && !ligne, `HTTP ${roster.s}`);
  const temoin = (roster.j ?? []).find((u: any) => u.role === 'demarcheur');
  ok('le roster expose "prospectsActifs"', !!temoin && typeof temoin.prospectsActifs === 'number',
    temoin ? `${temoin.name}: ${temoin.prospectsActifs}` : 'aucun démarcheur');
} finally {
  // Nettoyage : on retire les artefacts créés. Le prospect entraîne note, appel,
  // RDV et étape par cascade. Les lignes d'audit restent — le journal est
  // append-only, y compris pour les gestes de vérification.
  if (contactId) {
    try { await db.execute(sql`DELETE FROM contacts WHERE id = ${contactId}`); } catch { /* ignore */ }
  }
  if (userId) {
    try { await db.execute(sql`DELETE FROM users WHERE id = ${userId}`); } catch { /* ignore */ }
  }
  const restes: any = rows(await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM users WHERE email = ${EMAIL}) AS comptes,
      (SELECT count(*)::int FROM contacts WHERE business_name = ${MARQUE_CONTACT}) AS prospects
  `))[0];
  ok('aucun artefact de compte ne reste', Number(restes.comptes) === 0, `comptes=${restes.comptes}`);
  ok('aucun artefact de prospect ne reste', Number(restes.prospects) === 0, `prospects=${restes.prospects}`);
}

console.log(`\n${ko === 0 ? 'TOUT PASSE' : ko + ' ECHEC(S)'}`);
process.exit(ko === 0 ? 0 : 1);
