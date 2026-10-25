#!/usr/bin/env node
/**
 * Purge des comptes de test laissés par les gates.
 *
 * Les gates créaient un commercial temporaire, l'appelaient « Vérif … » avec un
 * email en `@crm.test`, puis demandaient sa suppression par l'API. Cette route
 * ne supprime plus (elle désactive, décision de gouvernance) : les comptes se
 * sont accumulés. Ce script les supprime pour de bon — et refuse tout ce qui
 * n'est pas un artefact de test.
 *
 * SÉCURITÉ
 *   • Simulation par défaut : sans `--apply`, rien n'est écrit.
 *   • Refuse les comptes au rôle `admin`.
 *   • Refuse si un prospect actif (non archivé) est encore assigné.
 *   • Assertion finale : `audit_log` n'a pas perdu une ligne.
 *
 * Usage :
 *   node scripts/clean-test-accounts.mjs            # montre ce qui partirait
 *   node scripts/clean-test-accounts.mjs --apply    # supprime
 */
import { hardDeleteTestUsers, compterComptes, estCompteDeTest, purgerComptesDeTest, urlBaseDeDonnees } from './lib/test-users.mjs';

const APPLIQUER = process.argv.includes('--apply');
const AUTOTEST = process.argv.includes('--self-test');

const url = urlBaseDeDonnees();
if (!url) {
  console.error('DATABASE_URL introuvable (ni variable d\'environnement, ni .env).');
  process.exit(1);
}

/**
 * ÉPREUVE DU GARDE-FOU.
 *
 * Une garde qu'on n'a jamais vue refuser ne prouve rien (c'est la leçon des 40
 * comptes : l'assertion ne pouvait pas échouer). On vérifie donc ici, sur des
 * cas limites, que la reconnaissance d'un compte de test REFUSE bien ce qui n'en
 * est pas un — et qu'une tentative sur un compte réel échoue en le laissant
 * intact.
 */
if (AUTOTEST) {
  let ko = 0;
  const cas = (label, cond, detail = '') => {
    if (!cond) ko++;
    console.log(`  ${cond ? 'OK ' : 'KO '} ${label}${detail ? ` — ${detail}` : ''}`);
  };

  console.log('Reconnaissance d\'un compte de test :');
  cas('email @crm.test + nom Vérif → test', estCompteDeTest('a@crm.test', 'Vérif Journée') === true);
  cas('nom « Verif » sans accent → test', estCompteDeTest('a@crm.test', 'Verif Terrain') === true);
  cas('un seul marqueur (email) → PAS test', estCompteDeTest('a@crm.test', 'Robert Martin') === false);
  cas('un seul marqueur (nom) → PAS test', estCompteDeTest('r.martin@crm.com', 'Vérif Robert') === false);
  cas('compte réel admin → PAS test', estCompteDeTest('admin@crm.com', 'SuperAdmin') === false);
  cas('compte réel démarcheur → PAS test', estCompteDeTest('a.blindaeur@crm.com', 'Aurélie Blindaeur') === false);
  cas('nom absent → PAS test', estCompteDeTest('a@crm.test', null) === false);

  console.log('\nTentative de suppression d\'un compte RÉEL (doit refuser) :');
  const { default: pgT } = await import('pg');
  const cT = new pgT.Client({ connectionString: url, ssl: url.includes('sslmode=disable') ? false : { rejectUnauthorized: false } });
  await cT.connect();
  const reel = (await cT.query(`SELECT id, name FROM users WHERE email NOT LIKE '%@crm.test' ORDER BY id LIMIT 1`)).rows[0];
  const avantReel = (await cT.query('SELECT count(*)::int AS n FROM users')).rows[0].n;

  const refus = await purgerComptesDeTest([reel.id]);
  cas('la purge refuse un compte réel', refus.ok === false, refus.detail);
  const apresReel = (await cT.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
  cas('le compte réel est intact', apresReel === avantReel, `${avantReel} → ${apresReel}`);
  cas('le compte réel existe toujours', (await compterComptes([reel.id])) === 1, `${reel.name} (${reel.id})`);
  await cT.end();

  console.log(`\n${ko === 0 ? 'Garde-fou éprouvé.' : ko + ' échec(s).'}\n`);
  process.exit(ko === 0 ? 0 : 1);
}

const { default: pg } = await import('pg');
const client = new pg.Client({
  connectionString: url,
  ssl: url.includes('sslmode=disable') ? false : { rejectUnauthorized: false },
});
await client.connect();

const { rows: candidats } = await client.query(`
  SELECT u.id, u.name, u.email, u.role, u.disabled_at IS NOT NULL AS desactive,
         (SELECT count(*)::int FROM contacts c WHERE c.assigned_to = u.id AND c.archived_at IS NULL) AS actifs,
         (SELECT count(*)::int FROM contact_notes n WHERE n.author_id = u.id) AS notes,
         (SELECT count(*)::int FROM audit_log a WHERE a.actor_user_id = u.id) AS journal
  FROM users u
  WHERE u.email LIKE '%@crm.test' AND u.name ~ '^V[ée]rif'
  ORDER BY u.id
`);

const { rows: restants } = await client.query(`
  SELECT id, name, email, role, disabled_at IS NOT NULL AS desactive
  FROM users
  WHERE NOT (email LIKE '%@crm.test' AND name ~ '^V[ée]rif')
  ORDER BY id
`);

console.log(`\n${candidats.length} compte(s) de test en base :`);
for (const u of candidats) {
  const traces = [];
  if (u.actifs > 0) traces.push(`${u.actifs} prospect(s) ACTIF(S)`);
  if (u.notes > 0) traces.push(`${u.notes} note(s)`);
  if (u.journal > 0) traces.push(`${u.journal} ligne(s) de journal`);
  console.log(
    `  ${String(u.id).padStart(4)}  ${u.name.padEnd(22)} ${String(u.email).padEnd(42)}`
    + `${u.desactive ? 'désactivé' : 'actif     '}${traces.length ? '  → ' + traces.join(', ') : ''}`,
  );
}

const admins = candidats.filter((u) => u.role === 'admin');
if (admins.length > 0) {
  console.error(`\nREFUS : ${admins.length} compte(s) de test portent le rôle admin : ${admins.map((u) => u.id).join(', ')}`);
  await client.end();
  process.exit(1);
}

const bloques = candidats.filter((u) => u.actifs > 0);
console.log(`\nComptes qui resteront (${restants.length}) :`);
for (const u of restants) {
  console.log(`  ${String(u.id).padStart(4)}  ${u.name.padEnd(22)} ${String(u.email).padEnd(42)} ${u.role}${u.desactive ? ' (désactivé)' : ''}`);
}

if (bloques.length > 0) {
  console.log(`\n${bloques.length} compte(s) avec des prospects encore ACTIFS : ils sont laissés en place.`);
  console.log('  (ces prospects doivent être archivés d\'abord — la suppression refuserait de toute façon)');
}

const purgeables = candidats.filter((u) => u.actifs === 0);
console.log(`\n${purgeables.length} compte(s) purgeable(s).`);

if (!APPLIQUER) {
  console.log('\nSimulation : rien n\'a été supprimé. Relancer avec --apply.\n');
  await client.end();
  process.exit(0);
}

const avant = (await client.query('SELECT count(*)::int AS n FROM audit_log')).rows[0].n;
const avantUsers = (await client.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
const avantNotes = (await client.query('SELECT count(*)::int AS n FROM contact_notes')).rows[0].n;
const avantAppels = (await client.query('SELECT count(*)::int AS n FROM calls')).rows[0].n;

const res = await hardDeleteTestUsers(purgeables.map((u) => u.id), { journaliser: (m) => console.log('  ' + m) });
if (!res.ok) {
  console.error(`\nECHEC : ${res.erreur}`);
  await client.end();
  process.exit(1);
}

// Assertions : ce qui doit avoir changé a changé, ce qui ne doit pas avoir
// bougé n'a pas bougé.
const apres = (await client.query('SELECT count(*)::int AS n FROM audit_log')).rows[0].n;
const apresUsers = (await client.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
const apresNotes = (await client.query('SELECT count(*)::int AS n FROM contact_notes')).rows[0].n;
const apresAppels = (await client.query('SELECT count(*)::int AS n FROM calls')).rows[0].n;
const restantsTest = (await client.query(`
  SELECT count(*)::int AS n FROM users WHERE email LIKE '%@crm.test' AND name ~ '^V[ée]rif'
`)).rows[0].n;
const orphelins = (await client.query(`
  SELECT count(*)::int AS n FROM contacts WHERE archived_at IS NULL
    AND assigned_to IS NOT NULL AND assigned_to NOT IN (SELECT id FROM users)
`)).rows[0].n;

const controles = [
  ['comptes supprimés', apresUsers === avantUsers - res.supprimes.length, `${avantUsers} → ${apresUsers} (−${res.supprimes.length})`],
  ['plus aucun compte de test', restantsTest === 0, `${restantsTest} restant(s)`],
  ['audit_log intact', apres === avant, `${avant} → ${apres}`],
  ['notes intactes', apresNotes === avantNotes, `${avantNotes} → ${apresNotes}`],
  ['appels intacts', apresAppels === avantAppels, `${avantAppels} → ${apresAppels}`],
  ['aucun prospect orphelin', orphelins === 0, `${orphelins}`],
];

console.log('');
let ko = 0;
for (const [label, cond, detail] of controles) {
  if (!cond) ko++;
  console.log(`  ${cond ? 'OK ' : 'KO '} ${label} — ${detail}`);
}

const final = await client.query(`SELECT count(*)::int AS n FROM users`);
console.log(`\nComptes en base : ${final.rows[0].n}.`);
console.log(ko === 0 ? 'Purge terminée, contrôles verts.\n' : `${ko} contrôle(s) en échec.\n`);
await client.end();
process.exit(ko === 0 ? 0 : 1);
