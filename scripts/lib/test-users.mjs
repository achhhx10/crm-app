/**
 * Suppression RÉELLE des comptes de test créés par les gates.
 *
 * POURQUOI CE MODULE EXISTE
 *
 * Les gates créaient un commercial temporaire puis appelaient
 * `DELETE /api/auth/users/:id`. Depuis que la suppression physique de compte a
 * été remplacée par une DÉSACTIVATION (décision de gouvernance : on ne perd
 * jamais l'historique d'un démarcheur), cette route ne supprime plus rien —
 * elle pose `disabled_at`. Les gates, elles, continuaient d'asserter
 * `status === 200` : l'assertion était verte pendant que le compte restait en
 * base. Résultat mesuré : 40 comptes fantômes, 35 démarcheurs désactivés pour 4
 * comptes réels, une console d'administration illisible.
 *
 * L'assertion testait la RÉPONSE au lieu du RÉSULTAT. Ce module fournit les
 * deux choses qui manquaient : une suppression vraie, et de quoi vérifier
 * l'absence.
 *
 * GARDE-FOU DE CONSTRUCTION
 *
 * `hardDeleteTestUsers` REFUSE tout compte qui n'est pas manifestement un
 * artefact de test : il faut que l'email finisse par `@crm.test` ET que le nom
 * commence par « Vérif ». Un compte réel est donc impossible à supprimer par
 * erreur depuis un gate, même si l'identifiant passé est le mauvais. C'est
 * volontairement plus strict qu'un simple filtre d'appel.
 *
 * Les clés étrangères sont en `SET NULL` sur `audit_log.actor_user_id` et
 * `contact_notes.author_id` : supprimer un compte n'efface donc AUCUNE ligne de
 * journal ni de note. Le journal est append-only et le reste.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RACINE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Un compte est un artefact de test s'il porte les deux marques des gates. */
export function estCompteDeTest(email, nom) {
  return typeof email === 'string'
    && email.endsWith('@crm.test')
    && typeof nom === 'string'
    && /^V[ée]rif/.test(nom);
}

/**
 * `DATABASE_URL` de l'environnement, sinon du `.env` du dépôt.
 *
 * Les gates se lancent sans `--env-file` : sans cette lecture, la purge serait
 * silencieusement indisponible et on retomberait dans l'accumulation.
 */
export function urlBaseDeDonnees() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const contenu = readFileSync(resolve(RACINE, '.env'), 'utf8');
    for (const ligne of contenu.split('\n')) {
      const m = ligne.match(/^\s*DATABASE_URL\s*=\s*(.*)$/);
      if (m) return m[1].trim().replace(/^["']|["']$/g, '');
    }
  } catch { /* pas de .env : on le dira à l'appelant */ }
  return null;
}

async function avecClient(fn) {
  const url = urlBaseDeDonnees();
  if (!url) return { ok: false, erreur: 'DATABASE_URL introuvable (ni environnement, ni .env)' };
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: url, ssl: url.includes('sslmode=disable') ? false : { rejectUnauthorized: false } });
  try {
    await client.connect();
    return { ok: true, valeur: await fn(client) };
  } catch (err) {
    return { ok: false, erreur: err.message };
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Combien de ces comptes existent ENCORE.
 *
 * C'est le pendant de la suppression : sans cette mesure, on ne peut pas
 * asserter l'absence, et une assertion qui ne porte pas sur le résultat ne
 * prouve rien.
 *
 * @returns {Promise<number|null>} `null` si la base est injoignable.
 */
export async function compterComptes(ids) {
  if (!ids || ids.length === 0) return 0;
  const r = await avecClient(async (client) => {
    const res = await client.query('SELECT count(*)::int AS n FROM users WHERE id = ANY($1::int[])', [ids]);
    return res.rows[0].n;
  });
  return r.ok ? r.valeur : null;
}

/**
 * Supprime pour de bon les comptes de test passés en argument.
 *
 * @returns {Promise<{ok: boolean, supprimes: number[], erreur?: string, refuses?: object[]}>}
 */
export async function hardDeleteTestUsers(ids, { journaliser = () => {} } = {}) {
  const uniques = [...new Set((ids || []).filter((x) => Number.isInteger(x)))];
  if (uniques.length === 0) return { ok: true, supprimes: [] };

  const r = await avecClient(async (client) => {
    const cibles = await client.query(
      'SELECT id, name, email, role FROM users WHERE id = ANY($1::int[])',
      [uniques],
    );

    // Le garde-fou : tout ce qui n'est pas un artefact de test est REFUSÉ.
    const refuse = cibles.rows.filter((u) => !estCompteDeTest(u.email, u.name));
    if (refuse.length > 0) {
      throw new Error(
        `refus : ${refuse.map((u) => `${u.id} (${u.name} <${u.email}>)`).join(', ')} ne porte pas les marques d'un compte de test`,
      );
    }

    // Un prospect ACTIF sur un compte de test ne doit pas se retrouver orphelin
    // en silence : le gate doit l'avoir archivé avant. On refuse plutôt que de
    // désassigner à l'aveugle — un gate qui laisse des prospects actifs
    // derrière lui est un bug à voir, pas à masquer.
    const actifs = await client.query(
      'SELECT count(*)::int AS n FROM contacts WHERE archived_at IS NULL AND assigned_to = ANY($1::int[])',
      [uniques],
    );
    if (actifs.rows[0].n > 0) {
      throw new Error(
        `refus : ${actifs.rows[0].n} prospect(s) actif(s) sont encore assignés à ces comptes ; archivez-les d'abord`,
      );
    }

    const avant = await client.query('SELECT count(*)::int AS n FROM audit_log');
    const sup = await client.query(
      'DELETE FROM users WHERE id = ANY($1::int[]) RETURNING id, name',
      [uniques],
    );
    const apres = await client.query('SELECT count(*)::int AS n FROM audit_log');

    // Invariant du projet : le journal ne perd jamais une ligne. Supprimer un
    // compte met `actor_user_id` à NULL (SET NULL) mais ne retire rien.
    if (apres.rows[0].n !== avant.rows[0].n) {
      throw new Error(
        `intégrité : audit_log est passé de ${avant.rows[0].n} à ${apres.rows[0].n} lignes pendant la suppression`,
      );
    }

    for (const u of sup.rows) journaliser(`compte de test supprimé : ${u.id} (${u.name})`);
    return sup.rows.map((u) => u.id);
  });

  return r.ok
    ? { ok: true, supprimes: r.valeur }
    : { ok: false, supprimes: [], erreur: r.erreur };
}

/**
 * Purge + PREUVE D'ABSENCE, en un appel — la seule forme correcte pour un gate.
 *
 * Les gates existants assertaient `del.status === 200`. C'était vrai avant que
 * la route `DELETE` ne devienne une désactivation, et c'est resté vrai après :
 * ils affichaient « supprimé » sur des comptes qui étaient toujours là. Quarante
 * comptes plus tard, la console d'administration était devenue illisible.
 *
 * Ici l'assertion porte sur ce qui compte : plus aucune ligne en base.
 *
 * Si la base est injoignable, la gate NE DOIT PAS échouer pour une raison qui
 * n'est pas la sienne (on peut lancer un gate sans accès Postgres). Elle passe
 * en signalant bruyamment les identifiants laissés en place, pour que
 * `node scripts/clean-test-accounts.mjs --apply` puisse les reprendre.
 *
 * @returns {Promise<{ok: boolean, supprimes: number[], restants: number|null, detail: string, avertissement: string|null}>}
 */
export async function purgerComptesDeTest(ids) {
  const liste = [...new Set((ids || []).filter((x) => Number.isInteger(x)))];
  if (liste.length === 0) {
    return { ok: true, supprimes: [], restants: 0, detail: 'rien à purger', avertissement: null };
  }

  const res = await hardDeleteTestUsers(liste);
  const restants = await compterComptes(liste);

  if (restants === null) {
    return {
      ok: true,
      supprimes: [],
      restants: null,
      detail: `absence non vérifiable (${res.erreur})`,
      avertissement: `compte(s) de test laissé(s) en base : ${liste.join(', ')} — lancer node scripts/clean-test-accounts.mjs --apply`,
    };
  }

  return {
    ok: res.ok && restants === 0,
    supprimes: res.supprimes,
    restants,
    detail: res.ok
      ? `${liste.length} supprimé(s), ${restants} restant(s) en base`
      : `échec de la purge : ${res.erreur}`,
    avertissement: null,
  };
}
