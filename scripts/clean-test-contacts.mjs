#!/usr/bin/env node
/**
 * Purge des prospects de test laissés par les gates.
 *
 * Même maladie que les comptes : les gates « nettoient » en ARCHIVANT, jamais en
 * supprimant. L'archive n'est pas invisible — l'interface a un filtre
 * « archivés » — et elle s'accumule : 355 lignes, dont 353 artefacts.
 *
 * MÉTHODE DE RECONNAISSANCE
 *
 * Les gates nomment leurs prospects avec un horodatage en millisecondes
 * (`Vérif journée rep 1792432643133`). Un vrai prospect ne s'appelle pas comme
 * ça. Deux règles, et deux seulement :
 *   • un horodatage de 13 chiffres dans le nom (349 lignes) ;
 *   • le préfixe `Chronometre directe <n>` (4 lignes, essais de charge).
 * Les 6 archives restantes sont laissées INTACTES, dont deux vraies entreprises
 * (Bäckerei Kobel, Bar L'Oasis Salon de thé) — le script les nomme.
 *
 * DEUX GARDE-FOUS
 *   • Seuls les prospects ARCHIVÉS sont visés. Un prospect actif est refusé.
 *   • `audit_log` n'a aucune clé étrangère vers `contacts` : supprimer un
 *     prospect ne retire AUCUNE ligne de journal. C'est vérifié après coup.
 *
 * La suppression cascade dans les tables qui pointent vers `contacts` (appels,
 * notes, rendez-vous, devis, alertes, activité) — c'est voulu : ces lignes sont
 * les traces des mêmes tests. `referrals.referred_contact_id` passe à NULL.
 *
 * Usage :
 *   node scripts/clean-test-contacts.mjs            # simulation
 *   node scripts/clean-test-contacts.mjs --apply    # supprime
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RACINE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APPLIQUER = process.argv.includes('--apply');
/**
 * Les 8 prospects de test encore ACTIFS ne sont purgés que sur demande
 * explicite. Le script refuse par défaut de toucher un prospect actif — c'est la
 * règle qui protège les 39 262 vrais prospects — mais il les nomme, parce que
 * sans ce drapeau ils resteraient dans la liste active sans que personne ne
 * sache qu'ils y sont.
 */
const INCLURE_ACTIFS = process.argv.includes('--include-active');

function urlBaseDeDonnees() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const contenu = readFileSync(resolve(RACINE, '.env'), 'utf8');
    for (const ligne of contenu.split('\n')) {
      const m = ligne.match(/^\s*DATABASE_URL\s*=\s*(.*)$/);
      if (m) return m[1].trim().replace(/^["']|["']$/g, '');
    }
  } catch { /* pas de .env */ }
  return null;
}

const url = urlBaseDeDonnees();
if (!url) {
  console.error("DATABASE_URL introuvable (ni variable d'environnement, ni .env).");
  process.exit(1);
}

const { default: pg } = await import('pg');
const client = new pg.Client({
  connectionString: url,
  ssl: url.includes('sslmode=disable') ? false : { rejectUnauthorized: false },
});
await client.connect();

/**
 * Les marqueurs d'un prospect de test. Volontairement stricts.
 *
 * L'expression est écrite UNE fois et réutilisée par les trois requêtes
 * (archives visées, actifs visés, archives conservées). Elle était recopiée
 * dans chacune : une divergence aurait suffi à afficher « propre » en laissant
 * des lignes derrière.
 *
 * `Qualité [AB]` avec DIX chiffres : ces lignes portent `1792281328`, pas un
 * horodatage en millisecondes, et échappaient donc à la règle des treize
 * chiffres. Deux résidus actifs auraient survécu à une purge pourtant annoncée
 * complète.
 */
const MARQUEUR_SQL = `(
  business_name ~ '[0-9]{13}'
  OR business_name ~ '^Chronometre directe [0-9]'
  OR business_name ~ '^Qualité [AB] [0-9]{10}$'
)`;

const MARQUEURS = [
  ["horodatage en millisecondes", () => `business_name ~ '[0-9]{13}'`],
  ["essai de charge « Chronometre directe »", () => `business_name ~ '^Chronometre directe [0-9]'`],
  ["« Qualité A/B » à horodatage court", () => `business_name ~ '^Qualité [AB] [0-9]{10}$'`],
];

const cibles = new Map();
for (const [label, condition] of MARQUEURS) {
  const { rows } = await client.query(`
    SELECT id, business_name FROM contacts
    WHERE archived_at IS NOT NULL AND ${condition()}
  `);
  for (const r of rows) cibles.set(r.id, r.business_name);
  console.log(`  ${String(rows.length).padStart(4)} ${label}`);
}

// Les mêmes marqueurs sur les prospects ACTIFS : ce sont les plus gênants,
// puisqu'ils apparaissent dans la liste de travail.
const { rows: actifsVises } = await client.query(`
  SELECT id, business_name FROM contacts
  WHERE archived_at IS NULL AND ${MARQUEUR_SQL}
  ORDER BY id
`);
if (INCLURE_ACTIFS) {
  for (const r of actifsVises) cibles.set(r.id, r.business_name);
  console.log(`  ${String(actifsVises.length).padStart(4)} prospect(s) ACTIF(S) — inclus sur demande explicite`);
} else if (actifsVises.length > 0) {
  console.log(`\n${actifsVises.length} prospect(s) ACTIF(S) portent aussi un marqueur de test (non inclus par défaut) :`);
  for (const r of actifsVises) console.log(`  ${String(r.id).padStart(6)}  ${r.business_name}`);
}

const ids = [...cibles.keys()];

const { rows: restants } = await client.query(`
  SELECT id, business_name FROM contacts
  WHERE archived_at IS NOT NULL AND NOT ${MARQUEUR_SQL}
  ORDER BY id
`);

console.log(`\n${ids.length} prospect(s) de test à purger`
  + ` (dont ${INCLURE_ACTIFS ? actifsVises.length : 0} actif(s)).`);
console.log(`\nArchives CONSERVÉES (${restants.length}) :`);
for (const r of restants) console.log(`  ${String(r.id).padStart(6)}  ${r.business_name}`);

const { rows: actifs } = await client.query('SELECT count(*)::int AS n FROM contacts WHERE archived_at IS NULL');
const actifsAttendus = INCLURE_ACTIFS ? actifs[0].n - actifsVises.length : actifs[0].n;
console.log(`\nProspects actifs : ${actifs[0].n} → ${actifsAttendus} après purge.`
  + ` Aucun autre n'est touché : les marqueurs ne visent que ce qui porte un horodatage.`);

// Notifications de test : les gates publient des briefs dont le titre porte le
// même horodatage, et ils atterrissent dans la boîte de comptes RÉELS — 20 chez
// Aurélie, 20 chez Yacine. Aucune table ne pointe vers `notifications` : les
// retirer ne casse rien.
const notifsCibles = await client.query(`
  SELECT count(*)::int AS n FROM notifications WHERE title ~ '[0-9]{13}'
`);
const notifsGardees = await client.query(`
  SELECT count(*)::int AS n FROM notifications WHERE title !~ '[0-9]{13}'
`);
console.log(`\nNotifications de test : ${notifsCibles.rows[0].n} (conservées : ${notifsGardees.rows[0].n}).`);

// Ce qui partira avec eux, par cascade.
const cascades = [
  ['calls', 'contact_id'], ['contact_notes', 'contact_id'], ['meetings', 'contact_id'],
  ['deals', 'contact_id'], ['alerts', 'contact_id'], ['activity_events', 'contact_id'],
  ['contact_stage_history', 'contact_id'], ['quote_links', 'contact_id'],
  ['admin_requests', 'contact_id'],
];
console.log('\nCe qui part avec eux (cascade) :');
const avant = {};
for (const [table, colonne] of cascades) {
  const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${colonne} = ANY($1::int[])`, [ids]);
  avant[table] = rows[0].n;
  console.log(`  ${String(rows[0].n).padStart(5)} ${table}`);
}
const totalCascade = Object.values(avant).reduce((a, b) => a + b, 0);

if (!APPLIQUER) {
  console.log(`\nSimulation : rien n'a été supprimé. ${ids.length} prospects, ${totalCascade} lignes liées`
    + ` et ${notifsCibles.rows[0].n} notifications partiraient.`);
  console.log('Relancer avec --apply.\n');
  await client.end();
  process.exit(0);
}

// Mesures avant écriture.
const avantJournal = (await client.query('SELECT count(*)::int AS n FROM audit_log')).rows[0].n;
const avantActifs = actifs[0].n;
const avantUsers = (await client.query('SELECT count(*)::int AS n FROM users')).rows[0].n;

const supprimes = await client.query('DELETE FROM contacts WHERE id = ANY($1::int[]) RETURNING id', [ids]);
const notifsSupprimees = await client.query("DELETE FROM notifications WHERE title ~ '[0-9]{13}' RETURNING id");

// Assertions : ce qui doit avoir changé a changé, le reste n'a pas bougé.
const apresJournal = (await client.query('SELECT count(*)::int AS n FROM audit_log')).rows[0].n;
const apresActifs = (await client.query('SELECT count(*)::int AS n FROM contacts WHERE archived_at IS NULL')).rows[0].n;
const apresUsers = (await client.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
const notifsRestantes = (await client.query("SELECT count(*)::int AS n FROM notifications WHERE title ~ '[0-9]{13}'")).rows[0].n;
const restesCascade = {};
for (const [table, colonne] of cascades) {
  const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${colonne} = ANY($1::int[])`, [ids]);
  restesCascade[table] = rows[0].n;
}

const controles = [
  ['prospects purgés', supprimes.rowCount === ids.length, `${supprimes.rowCount} / ${ids.length}`],
  ['aucune ligne liée restante', Object.values(restesCascade).every((n) => n === 0), JSON.stringify(restesCascade)],
  ['prospects ACTIFS au compte attendu', apresActifs === actifsAttendus, `${avantActifs} → ${apresActifs}, attendu ${actifsAttendus}`],
  ['audit_log intact', apresJournal === avantJournal, `${avantJournal} → ${apresJournal}`],
  ['comptes intacts', apresUsers === avantUsers, `${avantUsers} → ${apresUsers}`],
  ['notifications de test purgées', notifsRestantes === 0, `${notifsCibles.rows[0].n} → ${notifsRestantes}`],
  ['notifications réelles intactes',
    (await client.query("SELECT count(*)::int AS n FROM notifications WHERE title !~ '[0-9]{13}'")).rows[0].n === notifsGardees.rows[0].n,
    `${notifsGardees.rows[0].n} conservées`],
];

console.log('');
let ko = 0;
for (const [label, cond, detail] of controles) {
  if (!cond) ko++;
  console.log(`  ${cond ? 'OK ' : 'KO '} ${label} — ${detail}`);
}

console.log(ko === 0
  ? `\nPurge terminée : ${supprimes.rowCount} prospects de test et ${totalCascade} lignes liées retirés.\n`
  : `\n${ko} contrôle(s) en échec.\n`);
await client.end();
process.exit(ko === 0 ? 0 : 1);
