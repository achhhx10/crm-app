#!/usr/bin/env node
/**
 * Purge ciblée des briefs de test laissés par `scripts/verify-loop.mjs`.
 *
 * SYMPTÔME
 *
 * La gate publie « Semaine pro DE <horodatage> » / « Script allemand en
 * priorité. », vérifie l'acquittement, puis supprime son démarcheur temporaire.
 * Le brief reste : `briefs.created_by` pointe vers l'admin et
 * `target_user_ids` est un tableau sans clé étrangère. L'admin voit tous les
 * briefs, donc le titre réapparaît dans « Ma journée » à chaque exécution.
 *
 * GARDE-FOUS
 *   • Simulation par défaut : sans `--yes`, aucune ligne n'est écrite.
 *   • Deux marqueurs EXACTS : titre `Semaine pro DE <chiffres>` ET corps
 *     `Script allemand en priorité.`. Un brief qui n'en porte qu'un est ambigu :
 *     le script REFUSE et n'écrit rien.
 *   • Aucune suppression de masse : les ids sont sélectionnés, verrouillés dans
 *     une transaction, puis l'absence est vérifiée avant COMMIT.
 *   • `DATABASE_URL` est lue dans l'ENVIRONNEMENT uniquement (jamais `.env`) et
 *     doit pointer vers un hôte local (localhost / 127.* / ::1). La production
 *     Railway est donc refusée même si elle est présente dans `.env`.
 *
 * Usage :
 *   node scripts/cleanup-test-data.mjs          # simulation + comptes
 *   node scripts/cleanup-test-data.mjs --yes    # supprime réellement
 *
 *   DATABASE_URL=postgresql://postgres:postgres@localhost:5433/crm \
 *     node scripts/cleanup-test-data.mjs --yes
 *
 * Sortie : 0 succès/simulation, 1 erreur de connexion, 2 refus de garde.
 */
import { pathToFileURL } from 'node:url';
import {
  avecClientLocal,
  estUrlLocale,
  nettoyerBriefsDeTest,
} from './lib/test-briefs.mjs';

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_REFUSED = 2;

const HELP = `Purge ciblée des briefs de test (« Semaine pro DE <horodatage> »).

Usage : node scripts/cleanup-test-data.mjs [options]

  --yes         Exécute les suppressions (défaut : simulation)
  --dry-run     Force la simulation (défaut)
  -h, --help    Affiche cette aide

Base : DATABASE_URL de l'environnement UNIQUEMENT, hôte local obligatoire.
       Exemple : postgresql://postgres:postgres@localhost:5433/crm
`;

/**
 * Options du CLI. Tout argument inconnu est une erreur : un script destructif
 * ne doit pas interpréter à la légère un `--aply` mal orthographié.
 */
export function parseOptions(argv = process.argv.slice(2)) {
  let yes = false;
  let dryRun = false;
  let help = false;
  const unknown = [];

  for (const arg of argv) {
    if (arg === '--yes' || arg === '-y') yes = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else unknown.push(arg);
  }

  return {
    yes,
    dryRun,
    help,
    unknown,
    execute: yes && !dryRun,
    conflict: yes && dryRun,
  };
}

/** Lit uniquement la variable d'environnement — jamais le fichier `.env`. */
export function urlDepuisEnvironnement(env = process.env) {
  return env.DATABASE_URL || null;
}

function resumePlan(plan) {
  const lignes = [
    `Briefs de test ciblés       : ${plan.exacts.length}`,
    `Acquittements liés          : ${plan.acks.length}`,
    `Notifications liées         : ${plan.notifications.length}`,
  ];
  if (plan.missingIds.length > 0) {
    lignes.push(`Briefs déjà absents         : ${plan.missingIds.length} (${plan.missingIds.join(', ')})`);
  }
  return lignes.join('\n');
}

function lister(rows, label) {
  if (rows.length === 0) return;
  console.log(`\n${label} :`);
  for (const row of rows) {
    const body = row.body === null || row.body === undefined ? '(sans corps)' : JSON.stringify(row.body);
    console.log(`  #${row.id}  ${JSON.stringify(row.title)}  ${body}`);
  }
}

/** Point d'entrée, retourne un code de sortie sans quitter le processus. */
export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseOptions(argv);

  if (options.help) {
    console.log(HELP);
    return EXIT_OK;
  }
  if (options.unknown.length > 0) {
    console.error(`Arguments inconnus : ${options.unknown.join(' ')}\n`);
    console.error(HELP);
    return EXIT_REFUSED;
  }
  if (options.conflict) {
    console.error('REFUS : --yes et --dry-run sont contradictoires.\n');
    console.error(HELP);
    return EXIT_REFUSED;
  }

  const url = urlDepuisEnvironnement(env);
  if (!url) {
    console.error('DATABASE_URL absente. Ce script ne lit PAS .env : fournissez une base LOCALE.');
    console.error('Exemple : DATABASE_URL=postgresql://postgres:postgres@localhost:5433/crm node scripts/cleanup-test-data.mjs');
    return EXIT_FAILURE;
  }
  if (!estUrlLocale(url)) {
    let hote = '(illisible)';
    try { hote = new URL(url).host; } catch { /* message générique */ }
    console.error(`REFUS : DATABASE_URL non locale (${hote}).`);
    console.error('Ce script ne touche jamais la production ; utilisez localhost, 127.0.0.1 ou [::1].');
    return EXIT_REFUSED;
  }

  let hoteAffiche = '(local)';
  try { hoteAffiche = new URL(url).host; } catch { /* garde déjà passée */ }
  console.log(`Base locale : ${hoteAffiche}${options.execute ? ' — mode EXÉCUTION' : ' — simulation (aucune écriture)'}`);

  const resultat = await avecClientLocal((client) => (
    nettoyerBriefsDeTest(client, { execute: options.execute })
  ));

  if (resultat.erreur) {
    console.error(`ERREUR : ${resultat.erreur}`);
    return EXIT_FAILURE;
  }

  const plan = resultat.plan;
  console.log(`\n${resumePlan(plan)}`);
  lister(plan.exacts, 'Briefs inoffensifs reconnus');
  lister(plan.ambigus, 'Briefs AMBIGUS (un seul marqueur)');

  if (resultat.refused || plan.refus) {
    console.error(`\n${plan.refus || 'REFUS : nettoyage annulé.'}`);
    console.error('Aucune ligne n\'a été supprimée. Résolvez les cas ambigus à la main.');
    return EXIT_REFUSED;
  }

  if (plan.exacts.length === 0) {
    console.log('\nAucun brief de test à supprimer (déjà propre).');
    return EXIT_OK;
  }

  if (!options.execute) {
    console.log('\nSimulation : rien n\'a été supprimé. Relancer avec --yes pour exécuter.');
    return EXIT_OK;
  }

  const { briefs, acks, notifications } = resultat.counts;
  console.log(`\nSupprimés : ${briefs} brief(s), ${acks} acquittement(s), ${notifications} notification(s).`);
  console.log('Contrôle d\'absence : vert (transaction validée).');
  return EXIT_OK;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  process.exit(await main());
}
