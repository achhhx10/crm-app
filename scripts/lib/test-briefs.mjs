/**
 * Nettoyage ciblé des briefs de test créés par `scripts/verify-loop.mjs`.
 *
 * POURQUOI CE MODULE EXISTE
 *
 * `verify-loop.mjs` publie un brief pour prouver l'acquittement, puis supprime
 * son démarcheur temporaire. Le brief, lui, reste en base : il est ciblé sur un
 * identifiant qui n'existe plus, mais `GET /briefs` le renvoie quand même à
 * l'admin (qui voit tous les briefs) et `Ma journée` l'affiche comme « en
 * attente » à chaque exécution de la gate. La suppression du compte ne peut pas
 * l'emporter : `briefs.created_by` référence l'ADMIN et `target_user_ids` est
 * un tableau d'entiers sans clé étrangère.
 *
 * La reconnaissance est volontairement étroite et repose sur DEUX marqueurs
 * simultanés :
 *   • titre `Semaine pro DE <horodatage>` (chiffres uniquement) ;
 *   • corps exactement `Script allemand en priorité.`.
 * Un brief réel qui ne porte qu'un des deux marqueurs est AMBIGU : le script
 * refuse alors de supprimer quoi que ce soit, au lieu de deviner.
 *
 * Aucune suppression de masse n'est possible : les fonctions de ce module
 * travaillent sur un ensemble d'identifiants validés, puis vérifient l'absence
 * des lignes avant de valider la transaction.
 *
 * Ce module ne lit JAMAIS `.env` : les appels CLI passent par
 * `DATABASE_URL` (variable d'environnement) et refusent tout hôte non local.
 */

/** Corps exact publié par la gate. */
export const TEST_BRIEF_BODY = 'Script allemand en priorité.';

/** Préfixe large, utilisé pour repérer les briefs ambigus. */
export const TEST_BRIEF_TITLE_PREFIX = 'Semaine pro DE ';

/** Forme exacte du titre de la gate : préfixe + horodatage en chiffres.
 *  Au moins 10 chiffres : `Semaine pro DE 2026` est un vrai titre plausible,
 *  pas un horodatage de gate — il doit donc être traité comme ambigu. */
export const TEST_BRIEF_TITLE_RE = /^Semaine pro DE \d{10,17}$/;

const ZERO_COUNTS = Object.freeze({ briefs: 0, acks: 0, notifications: 0 });

/** Vrai si la ligne porte les DEUX marqueurs du brief de test. */
export function estBriefDeTest(row) {
  return Boolean(
    row
    && typeof row.title === 'string'
    && TEST_BRIEF_TITLE_RE.test(row.title)
    && row.body === TEST_BRIEF_BODY,
  );
}

/**
 * Vrai si la ligne porte UN SEUL des deux marqueurs EXACTS.
 *
 * Exemple réel : un admin publie « Semaine pro DE : bilan » avec exactement le
 * corps de la gate. Le corps ressemble, le titre n'est pas un horodatage : on
 * ne supprime pas, on signale et on refuse.
 */
export function estBriefAmbigu(row) {
  if (!row || typeof row.title !== 'string') return false;
  const titreRessemble = TEST_BRIEF_TITLE_RE.test(row.title);
  const corpsRessemble = row.body === TEST_BRIEF_BODY;
  return titreRessemble !== corpsRessemble;
}

/** Identifiants entiers positifs, dédoublonnés et triés. */
function normaliserIds(ids) {
  if (!Array.isArray(ids)) return [];
  const propres = new Set();
  for (const raw of ids) {
    const id = Number(raw);
    if (Number.isInteger(id) && id > 0) propres.add(id);
  }
  return [...propres].sort((a, b) => a - b);
}

/** Liste de placeholders `$1, $2, …` pour un `IN (…)` déjà validé. */
function placeholders(ids, offset = 0) {
  return ids.map((_, index) => `$${offset + index + 1}`).join(', ');
}

/**
 * Extrait l'identifiant de brief d'une notification, sans approximation.
 *
 * Deux formats sont produits par l'application :
 *   - `dedupe_key = brief:<briefId>:<userId>` (source de vérité) ;
 *   - `link = /today?brief=<briefId>` (lien profond).
 *
 * L'ancien lien `/today` ne permet PAS de rattacher la notification à un
 * brief : il est laissé intact plutôt que supprimé au hasard.
 */
export function briefIdDepuisNotification(row) {
  const dedupe = /^brief:(\d+):(\d+)$/.exec(String(row?.dedupe_key ?? ''));
  if (dedupe) return Number(dedupe[1]);
  const lien = /^\/today\?brief=(\d+)$/.exec(String(row?.link ?? ''));
  if (lien) return Number(lien[1]);
  return null;
}

/** Extrait l'identifiant de demande d'un `dedupe_key` de notification. */
function requestIdDepuisNotification(row) {
  const match = /^request\.(?:open|answered):(\d+):(\d+)$/.exec(String(row?.dedupe_key ?? ''));
  return match ? Number(match[1]) : null;
}

function planVide() {
  return {
    exacts: [],
    ambigus: [],
    notifications: [],
    acks: [],
    missingIds: [],
    refus: null,
  };
}

/**
 * Analyse le contenu de la base et renvoie un plan, sans RIEN écrire.
 *
 * @param {{ query: Function }} query Client `pg` ou PGlite.
 * @param {{ onlyIds?: number[] }} [options] Restreint la cible à ces ids
 *   (utilisé par la gate : elle ne supprime que le brief qu'elle vient de créer).
 */
export async function analyserNettoyageBriefs(query, { onlyIds } = {}) {
  const plan = planVide();
  const cible = onlyIds === undefined ? null : normaliserIds(onlyIds);

  if (cible !== null && cible.length === 0) return plan;

  let rows;
  if (cible !== null) {
    const result = await query.query(
      `SELECT id, title, body FROM briefs WHERE id IN (${placeholders(cible)}) ORDER BY id`,
      cible,
    );
    rows = result.rows ?? [];
    const trouves = new Set(rows.map((row) => Number(row.id)));
    plan.missingIds = cible.filter((id) => !trouves.has(id));

    // Un identifiant fourni par la gate doit correspondre à un brief de test.
    // S'il correspond à autre chose, on refuse : c'est un bug d'appel, pas une
    // raison de supprimer une donnée réelle.
    const intrus = rows.filter((row) => !estBriefDeTest(row));
    if (intrus.length > 0) {
      plan.refus = `refus : ${intrus.map((row) => `#${row.id} « ${row.title} »`).join(', ')} ne porte pas les deux marqueurs d'un brief de test`;
      return plan;
    }
    plan.exacts = rows;
  } else {
    // Large filet en SQL (les deux marqueurs), puis classement strict en JS.
    const result = await query.query(
      `SELECT id, title, body FROM briefs
        WHERE title LIKE $1 OR body = $2
        ORDER BY id`,
      [`${TEST_BRIEF_TITLE_PREFIX}%`, TEST_BRIEF_BODY],
    );
    rows = result.rows ?? [];

    for (const row of rows) {
      if (estBriefDeTest(row)) plan.exacts.push(row);
      else if (estBriefAmbigu(row)) plan.ambigus.push(row);
    }

    if (plan.ambigus.length > 0) {
      plan.refus = `refus : ${plan.ambigus.length} brief(s) ambigu(s) portent seulement un des deux marqueurs de test`;
    }
  }

  if (plan.exacts.length === 0) return plan;

  const briefIds = plan.exacts.map((row) => row.id);

  const acks = await query.query(
    `SELECT brief_id, user_id FROM brief_acks
      WHERE brief_id IN (${placeholders(briefIds)})
      ORDER BY brief_id, user_id`,
    briefIds,
  );
  plan.acks = acks.rows ?? [];

  // On ne charge que les notifications susceptibles d'être liées à un brief,
  // puis on filtre sur l'identifiant EXACT en JS. Pas de `LIKE 'brief:1%'`
  // qui attraperait aussi `brief:10:*`.
  const notifications = await query.query(
    `SELECT id, user_id, kind, title, body, link, dedupe_key
       FROM notifications
      WHERE dedupe_key LIKE 'brief:%' OR link LIKE '/today?brief=%'
      ORDER BY id`,
  );
  const cibles = new Set(briefIds.map(Number));
  plan.notifications = (notifications.rows ?? []).filter((row) => {
    const briefId = briefIdDepuisNotification(row);
    return briefId !== null && cibles.has(briefId);
  });

  return plan;
}

/** Supprime le plan validé, puis vérifie l'absence. À appeler dans une transaction. */
async function supprimerPlan(query, plan) {
  const briefIds = plan.exacts.map((row) => row.id);
  const notificationIds = plan.notifications.map((row) => row.id);
  const counts = { ...ZERO_COUNTS };

  if (notificationIds.length > 0) {
    const deleted = await query.query(
      `DELETE FROM notifications WHERE id IN (${placeholders(notificationIds)}) RETURNING id`,
      notificationIds,
    );
    counts.notifications = (deleted.rows ?? []).length;
  }

  if (briefIds.length > 0) {
    const deletedAcks = await query.query(
      `DELETE FROM brief_acks WHERE brief_id IN (${placeholders(briefIds)}) RETURNING brief_id`,
      briefIds,
    );
    counts.acks = (deletedAcks.rows ?? []).length;

    const deletedBriefs = await query.query(
      `DELETE FROM briefs WHERE id IN (${placeholders(briefIds)}) RETURNING id`,
      briefIds,
    );
    counts.briefs = (deletedBriefs.rows ?? []).length;
  }

  // La preuve qui compte : plus aucune ligne ciblée. Une suppression partielle
  // doit annuler la transaction, pas afficher « propre ».
  if (notificationIds.length > 0) {
    const reste = await query.query(
      `SELECT count(*)::int AS n FROM notifications WHERE id IN (${placeholders(notificationIds)})`,
      notificationIds,
    );
    if (Number(reste.rows?.[0]?.n ?? 0) !== 0) {
      throw new Error('intégrité : des notifications ciblées subsistent après suppression');
    }
  }
  if (briefIds.length > 0) {
    const resteBriefs = await query.query(
      `SELECT count(*)::int AS n FROM briefs WHERE id IN (${placeholders(briefIds)})`,
      briefIds,
    );
    const resteAcks = await query.query(
      `SELECT count(*)::int AS n FROM brief_acks WHERE brief_id IN (${placeholders(briefIds)})`,
      briefIds,
    );
    if (Number(resteBriefs.rows?.[0]?.n ?? 0) !== 0 || Number(resteAcks.rows?.[0]?.n ?? 0) !== 0) {
      throw new Error('intégrité : des briefs ou acquittements ciblés subsistent après suppression');
    }
  }

  return counts;
}

/**
 * Analyse puis, si demandé, supprime les briefs de test et leurs dépendances.
 *
 * `execute: false` (défaut) ne fait AUCUNE écriture. `execute: true` encadre
 * l'analyse et les suppressions dans une transaction : un refus (brief ambigu,
 * identifiant non conforme) annule tout et ne laisse rien à moitié nettoyé.
 */
export async function nettoyerBriefsDeTest(query, { execute = false, onlyIds } = {}) {
  if (!execute) {
    const plan = await analyserNettoyageBriefs(query, { onlyIds });
    return { ok: !plan.refus, refused: Boolean(plan.refus), execute: false, plan, counts: { ...ZERO_COUNTS } };
  }

  await query.query('BEGIN');
  try {
    const plan = await analyserNettoyageBriefs(query, { onlyIds });
    if (plan.refus) {
      await query.query('ROLLBACK');
      return { ok: false, refused: true, execute: true, plan, counts: { ...ZERO_COUNTS } };
    }
    const counts = await supprimerPlan(query, plan);
    await query.query('COMMIT');
    return { ok: true, refused: false, execute: true, plan, counts };
  } catch (error) {
    try { await query.query('ROLLBACK'); } catch { /* transaction déjà avortée */ }
    throw error;
  }
}

/** Vrai si l'URL Postgres pointe vers la boucle locale uniquement. */
export function estUrlLocale(urlLike) {
  try {
    const url = new URL(String(urlLike));
    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') return false;

    const hoteLocal = (hote) => {
      const value = String(hote ?? '').toLowerCase().replace(/^\[|\]$/g, '');
      if (value === 'localhost' || value.endsWith('.localhost')) return true;
      if (value === '::1' || value === '0.0.0.0' || value === '::') return true;
      // 127.0.0.0/8 uniquement : `127.0.0.1.evil.com` ne doit PAS passer.
      const boucle = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
      return Boolean(boucle && boucle.slice(1).every((octet) => Number(octet) <= 255));
    };

    if (!hoteLocal(url.hostname)) return false;
    // `?host=...` peut rediriger la connexion ailleurs (pg lit ce paramètre).
    for (const key of ['host', 'hostaddr']) {
      const override = url.searchParams.get(key);
      if (override && !hoteLocal(override)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Ouvre une connexion en LECTURE/ÉCRITURE uniquement si `DATABASE_URL` est
 * locale. Ne lit jamais `.env` : c'est la garde qui empêche de toucher la
 * production Railway par accident.
 */
export async function avecClientLocal(fn) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    return { ok: false, erreur: 'DATABASE_URL absente : définir une base LOCALE (ex. postgresql://postgres:postgres@localhost:5433/crm)' };
  }
  if (!estUrlLocale(url)) {
    let hote = '(illisible)';
    try { hote = new URL(url).host; } catch { /* message générique */ }
    return { ok: false, erreur: `refus : DATABASE_URL non locale (${hote}) — ce script ne touche jamais la production` };
  }

  const { default: pg } = await import('pg');
  const client = new pg.Client({
    connectionString: url,
    // Base locale : pas de TLS par défaut (Docker/Homebrew n'en exposent pas
    // toujours). Un `sslmode=require` explicite reste honoré.
    ssl: /[?&]sslmode=(require|verify-ca|verify-full)/.test(url)
      ? { rejectUnauthorized: false }
      : false,
    connectionTimeoutMillis: 5_000,
  });
  try {
    await client.connect();
    return await fn(client);
  } catch (error) {
    return { ok: false, erreur: error.message };
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Purge le brief créé par une exécution de gate, à partir de son identifiant.
 * Refuse si l'identifiant ne correspond pas aux deux marqueurs de test.
 */
export async function purgerBriefsDeTestParIds(ids) {
  const cibles = normaliserIds(ids);
  if (cibles.length === 0) {
    return { ok: true, counts: { ...ZERO_COUNTS }, detail: 'aucun brief de test créé' };
  }

  const resultat = await avecClientLocal((client) => nettoyerBriefsDeTest(client, { execute: true, onlyIds: cibles }));
  if (!resultat.ok) {
    return {
      ok: false,
      counts: { ...ZERO_COUNTS },
      detail: resultat.erreur || resultat.plan?.refus || 'échec du nettoyage',
      plan: resultat.plan,
    };
  }

  const { briefs, acks, notifications } = resultat.counts;
  return {
    ok: true,
    counts: resultat.counts,
    detail: `${briefs} brief(s), ${acks} acquittement(s), ${notifications} notification(s) supprimé(s)`,
  };
}

/**
 * Supprime les notifications exactes d'une demande de test
 * (`request.open:<id>:*`, `request.answered:<id>:*`).
 *
 * Elles ne sont pas rattachées au brief, mais restent des artefacts de la même
 * exécution : sans cela, la cloche de l'admin garde « Demande de … ». Le filtre
 * porte sur l'identifiant de demande, jamais sur un préfixe approximatif.
 */
export async function purgerNotificationsDeRequeteParIds(ids) {
  const cibles = normaliserIds(ids);
  if (cibles.length === 0) {
    return { ok: true, counts: { notifications: 0 }, detail: 'aucune demande de test' };
  }

  const resultat = await avecClientLocal(async (client) => {
    const rows = await client.query(
      `SELECT id, dedupe_key FROM notifications
        WHERE dedupe_key LIKE 'request.open:%' OR dedupe_key LIKE 'request.answered:%'`,
    );
    const set = new Set(cibles.map(Number));
    const notificationIds = (rows.rows ?? [])
      .filter((row) => {
        const requestId = requestIdDepuisNotification(row);
        return requestId !== null && set.has(requestId);
      })
      .map((row) => Number(row.id));

    if (notificationIds.length === 0) {
      return { ok: true, counts: { notifications: 0 }, detail: '0 notification de demande supprimée' };
    }

    await client.query('BEGIN');
    try {
      const deleted = await client.query(
        `DELETE FROM notifications WHERE id IN (${placeholders(notificationIds)}) RETURNING id`,
        notificationIds,
      );
      const reste = await client.query(
        `SELECT count(*)::int AS n FROM notifications WHERE id IN (${placeholders(notificationIds)})`,
        notificationIds,
      );
      if (Number(reste.rows?.[0]?.n ?? 0) !== 0) {
        throw new Error('intégrité : des notifications de demande subsistent après suppression');
      }
      await client.query('COMMIT');
      return {
        ok: true,
        counts: { notifications: (deleted.rows ?? []).length },
        detail: `${(deleted.rows ?? []).length} notification(s) de demande supprimée(s)`,
      };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* déjà avortée */ }
      throw error;
    }
  });

  if (!resultat.ok) {
    return {
      ok: false,
      counts: { notifications: 0 },
      detail: resultat.erreur || 'échec du nettoyage des notifications de demande',
    };
  }
  return resultat;
}
