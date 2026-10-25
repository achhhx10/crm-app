import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../server/db/migrations/runner.js';
import {
  TEST_BRIEF_BODY,
  analyserNettoyageBriefs,
  estBriefAmbigu,
  estBriefDeTest,
  estUrlLocale,
  nettoyerBriefsDeTest,
  purgerBriefsDeTestParIds,
  purgerNotificationsDeRequeteParIds,
} from '../../scripts/lib/test-briefs.mjs';
import { parseOptions, urlDepuisEnvironnement, main } from '../../scripts/cleanup-test-data.mjs';

/**
 * Nettoyage des briefs de test — exercé sur PGlite, sans base distante.
 *
 * Ce que ces tests figent :
 *   - la reconnaissance exige DEUX marqueurs (titre horodaté + corps exact) ;
 *   - un brief ambigu (un seul marqueur) bloque TOUT le nettoyage ;
 *   - un brief réel, ses acquittements et ses notifications restent intacts ;
 *   - les notifications rattachables à un brief de test partent, y compris
 *     l'ancien lien `/today` grâce au `dedupe_key` ;
 *   - une notification `/today` non rattachable n'est jamais supprimée ;
 *   - l'opération est idempotente et vérifie l'absence avant COMMIT ;
 *   - le CLI est en simulation par défaut et n'accepte qu'une base locale.
 */

let pg: PGlite;
let adminId = 0;
let agentId = 0;
let otherId = 0;

async function insertUser(name: string, email: string): Promise<number> {
  const result = await pg.query(
    `INSERT INTO users (name, email, password, role) VALUES ($1, $2, 'x', 'agent') RETURNING id`,
    [name, email],
  );
  return Number(result.rows[0].id);
}

async function insertBrief(title: string, body: string | null, targetIds: number[] = []): Promise<number> {
  const result = await pg.query(
    `INSERT INTO briefs (title, body, target_user_ids, created_by)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [title, body, targetIds, adminId],
  );
  return Number(result.rows[0].id);
}

async function insertAck(briefId: number, userId: number): Promise<void> {
  await pg.query('INSERT INTO brief_acks (brief_id, user_id) VALUES ($1, $2)', [briefId, userId]);
}

async function insertNotification(input: {
  userId: number;
  kind: string;
  title: string;
  link: string | null;
  dedupeKey: string | null;
}): Promise<number> {
  const result = await pg.query(
    `INSERT INTO notifications (user_id, kind, title, link, dedupe_key)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [input.userId, input.kind, input.title, input.link, input.dedupeKey],
  );
  return Number(result.rows[0].id);
}

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const result = await pg.query(`SELECT count(*)::int AS n FROM (${sql}) AS q`, params);
  return Number(result.rows[0].n);
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (text: string, params?: readonly unknown[]) =>
        pg.query(text, params === undefined ? undefined : [...params]) as never,
      exec: (text: string) => pg.exec(text),
    },
    { lock: false },
  );

  adminId = await insertUser('Admin Cleanup', 'admin-cleanup@test.ch');
  agentId = await insertUser('Agent Cleanup', 'agent-cleanup@test.ch');
  otherId = await insertUser('Autre Agent', 'other-cleanup@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('cleanup-test-data — reconnaissance', () => {
  it('exige le titre horodaté ET le corps exact', () => {
    expect(estBriefDeTest({ title: 'Semaine pro DE 1700000000000', body: TEST_BRIEF_BODY })).toBe(true);
    expect(estBriefDeTest({ title: 'Semaine pro DE 2026', body: TEST_BRIEF_BODY })).toBe(false);
    expect(estBriefDeTest({ title: 'Semaine pro DE 1700000000000', body: 'Autre consigne' })).toBe(false);
    expect(estBriefDeTest({ title: 'Brief réel', body: TEST_BRIEF_BODY })).toBe(false);
  });

  it('signale comme ambigu tout brief qui ne porte qu’un marqueur', () => {
    expect(estBriefAmbigu({ title: 'Semaine pro DE 2026', body: TEST_BRIEF_BODY })).toBe(true);
    expect(estBriefAmbigu({ title: 'Semaine pro DE 1700000000000', body: 'Vraie consigne' })).toBe(true);
    expect(estBriefAmbigu({ title: 'Semaine pro DE 1700000000000', body: TEST_BRIEF_BODY })).toBe(false);
    expect(estBriefAmbigu({ title: 'Brief réel', body: 'Vraie consigne' })).toBe(false);
  });
});

describe('cleanup-test-data — suppression ciblée', () => {
  it('simule par défaut, puis supprime uniquement les briefs de test et leurs dépendances', async () => {
    const test1 = await insertBrief('Semaine pro DE 1700000000001', TEST_BRIEF_BODY, [agentId]);
    const test2 = await insertBrief('Semaine pro DE 1700000000002', TEST_BRIEF_BODY, [otherId]);
    const real = await insertBrief('Brief réel — consignes', 'Appeler les clients avant midi.', [agentId]);

    await insertAck(test1, agentId);
    await insertAck(real, agentId);

    const linkedDeepLink = await insertNotification({
      userId: agentId,
      kind: 'brief.published',
      title: 'Brief : test 1',
      link: `/today?brief=${test1}`,
      dedupeKey: `brief:${test1}:${agentId}`,
    });
    // Ancien format de lien : seul le dedupe_key permet de rattacher la notif.
    const linkedLegacyLink = await insertNotification({
      userId: otherId,
      kind: 'brief.published',
      title: 'Brief : test 2',
      link: '/today',
      dedupeKey: `brief:${test2}:${otherId}`,
    });
    const realNotification = await insertNotification({
      userId: agentId,
      kind: 'brief.published',
      title: 'Brief : réel',
      link: `/today?brief=${real}`,
      dedupeKey: `brief:${real}:${agentId}`,
    });
    // `/today` sans dedupe : impossible de savoir de quel brief il s'agit.
    const unlinkable = await insertNotification({
      userId: agentId,
      kind: 'brief.published',
      title: 'Ancien brief',
      link: '/today',
      dedupeKey: null,
    });
    const requestNotification = await insertNotification({
      userId: agentId,
      kind: 'request.answered',
      title: 'Réponse à une demande',
      link: '/today',
      dedupeKey: `request.answered:42:${agentId}`,
    });

    const avant = {
      briefs: await count('SELECT id FROM briefs'),
      acks: await count('SELECT brief_id FROM brief_acks'),
      notifications: await count('SELECT id FROM notifications'),
    };

    const simulation = await nettoyerBriefsDeTest(pg, { execute: false });
    expect(simulation.ok).toBe(true);
    expect(simulation.execute).toBe(false);
    expect(simulation.plan.exacts.map((row: any) => row.id).sort()).toEqual([test1, test2].sort());
    expect(simulation.plan.ambigus).toHaveLength(0);
    expect(simulation.plan.acks).toHaveLength(1);
    expect(simulation.plan.notifications.map((row: any) => row.id).sort())
      .toEqual([linkedDeepLink, linkedLegacyLink].sort());
    expect(simulation.counts).toEqual({ briefs: 0, acks: 0, notifications: 0 });

    // La simulation n'a rien écrit.
    expect(await count('SELECT id FROM briefs')).toBe(avant.briefs);
    expect(await count('SELECT brief_id FROM brief_acks')).toBe(avant.acks);
    expect(await count('SELECT id FROM notifications')).toBe(avant.notifications);

    const execution = await nettoyerBriefsDeTest(pg, { execute: true });
    expect(execution.ok).toBe(true);
    expect(execution.counts).toEqual({ briefs: 2, acks: 1, notifications: 2 });

    // Les deux briefs de test et leurs dépendances ont disparu.
    expect(await count('SELECT id FROM briefs WHERE id IN ($1, $2)', [test1, test2])).toBe(0);
    expect(await count('SELECT brief_id FROM brief_acks WHERE brief_id IN ($1, $2)', [test1, test2])).toBe(0);
    expect(await count('SELECT id FROM notifications WHERE id IN ($1, $2)', [linkedDeepLink, linkedLegacyLink])).toBe(0);

    // Le brief réel, son acquittement et ses notifications sont intacts.
    expect(await count('SELECT id FROM briefs WHERE id = $1', [real])).toBe(1);
    expect(await count('SELECT brief_id FROM brief_acks WHERE brief_id = $1', [real])).toBe(1);
    expect(await count('SELECT id FROM notifications WHERE id = $1', [realNotification])).toBe(1);
    expect(await count('SELECT id FROM notifications WHERE id = $1', [unlinkable])).toBe(1);
    expect(await count('SELECT id FROM notifications WHERE id = $1', [requestNotification])).toBe(1);

    // Idempotence : une seconde exécution ne trouve plus rien.
    const second = await nettoyerBriefsDeTest(pg, { execute: true });
    expect(second.ok).toBe(true);
    expect(second.plan.exacts).toHaveLength(0);
    expect(second.counts).toEqual({ briefs: 0, acks: 0, notifications: 0 });
  });

  it('refuse tout le lot si un brief est ambigu, sans rien supprimer', async () => {
    const ambiguTitre = await insertBrief('Semaine pro DE 2026', TEST_BRIEF_BODY, [agentId]);
    const ambiguCorps = await insertBrief('Semaine pro DE 1800000000000', 'Vraie consigne de semaine', [agentId]);
    const exact = await insertBrief('Semaine pro DE 1700000000003', TEST_BRIEF_BODY, [agentId]);

    const simulation = await analyserNettoyageBriefs(pg);
    expect(simulation.ambigus.map((row: any) => row.id).sort())
      .toEqual([ambiguTitre, ambiguCorps].sort());
    expect(simulation.refus).toMatch(/ambigu/i);

    const resultat = await nettoyerBriefsDeTest(pg, { execute: true });
    expect(resultat.ok).toBe(false);
    expect(resultat.refused).toBe(true);
    expect(resultat.counts).toEqual({ briefs: 0, acks: 0, notifications: 0 });

    // Aucun des trois briefs n'a été touché, y compris le brief exact.
    expect(await count('SELECT id FROM briefs WHERE id IN ($1, $2, $3)', [ambiguTitre, ambiguCorps, exact])).toBe(3);
  });

  it('refuse un identifiant ciblé qui n’est pas un brief de test', async () => {
    const reel = await insertBrief('Brief réel — à conserver', 'Ne pas supprimer.', [agentId]);

    const resultat = await nettoyerBriefsDeTest(pg, { execute: true, onlyIds: [reel] });
    expect(resultat.ok).toBe(false);
    expect(resultat.refused).toBe(true);
    expect(resultat.plan.refus).toMatch(/marqueurs/i);
    expect(await count('SELECT id FROM briefs WHERE id = $1', [reel])).toBe(1);
  });
});

describe('cleanup-test-data — garde-fous CLI', () => {
  it('accepte uniquement une DATABASE_URL locale', () => {
    for (const url of [
      'postgresql://postgres:postgres@localhost:5433/crm',
      'postgres://postgres:postgres@127.0.0.1:5432/crm',
      'postgresql://postgres:postgres@[::1]:5432/crm',
      'postgresql://localhost/crm',
    ]) {
      expect(estUrlLocale(url), url).toBe(true);
    }

    for (const url of [
      'postgresql://user:pass@crm-app-production.up.railway.app:5432/railway',
      'postgresql://user:pass@db.internal:5432/crm',
      'postgresql://localhost/crm?host=prod.example.com',
      'postgresql://user:pass@127.0.0.1.evil.com:5432/crm',
      'mysql://localhost/crm',
      'pas-une-url',
    ]) {
      expect(estUrlLocale(url), url).toBe(false);
    }
  });

  it('est en simulation par défaut et n’accepte pas un argument inconnu', () => {
    expect(parseOptions([])).toMatchObject({ yes: false, execute: false, unknown: [] });
    expect(parseOptions(['--yes'])).toMatchObject({ yes: true, execute: true });
    expect(parseOptions(['--dry-run'])).toMatchObject({ dryRun: true, execute: false });
    expect(parseOptions(['--yes', '--dry-run'])).toMatchObject({ conflict: true, execute: false });
    expect(parseOptions(['--aply']).unknown).toEqual(['--aply']);
  });

  it('ne lit que la variable d’environnement, jamais .env', () => {
    expect(urlDepuisEnvironnement({})).toBeNull();
    expect(urlDepuisEnvironnement({ DATABASE_URL: 'postgresql://localhost/crm' }))
      .toBe('postgresql://localhost/crm');
  });

  it('les purges de verify-loop refusent une base distante, sans ouvrir de connexion', async () => {
    // `scripts/verify-loop.mjs` appelle ces deux fonctions dans son `finally` :
    // elles NE DOIVENT JAMAIS toucher une base non locale. Le refus est
    // decidé AVANT toute connexion — aucun socket n'est ouvert.
    const original = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = 'postgresql://user:pass@crm-app-production.up.railway.app:5432/railway';

      const briefs = await purgerBriefsDeTestParIds([1]);
      expect(briefs.ok).toBe(false);
      expect(briefs.detail).toMatch(/non locale/i);
      expect(briefs.counts).toEqual({ briefs: 0, acks: 0, notifications: 0 });

      const notifications = await purgerNotificationsDeRequeteParIds([42]);
      expect(notifications.ok).toBe(false);
      expect(notifications.detail).toMatch(/non locale/i);
      expect(notifications.counts).toEqual({ notifications: 0 });

      // Sans DATABASE_URL non plus : la purge refuse au lieu de deviner.
      delete process.env.DATABASE_URL;
      const absent = await purgerBriefsDeTestParIds([1]);
      expect(absent.ok).toBe(false);
      expect(absent.detail).toMatch(/DATABASE_URL absente/i);
    } finally {
      if (original === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = original;
    }
  });

  it('ne fait rien quand le run n’a créé aucun artefact (aucun identifiant)', async () => {
    // Cas nominal de `verify-loop.mjs` : le brief n'a pas pu être créé, donc
    // il n'y a rien à purger. La fonction ne doit NI se connecter NI échouer.
    const original = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const briefs = await purgerBriefsDeTestParIds([]);
      expect(briefs.ok).toBe(true);
      expect(briefs.counts).toEqual({ briefs: 0, acks: 0, notifications: 0 });

      const notifications = await purgerNotificationsDeRequeteParIds([]);
      expect(notifications.ok).toBe(true);
      expect(notifications.counts).toEqual({ notifications: 0 });
    } finally {
      if (original !== undefined) process.env.DATABASE_URL = original;
    }
  });

  it('refuse avant toute connexion : URL absente, URL distante, argument inconnu', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await main([], {})).toBe(1);
      expect(await main([], {
        DATABASE_URL: 'postgresql://user:pass@crm-app-production.up.railway.app:5432/railway',
      })).toBe(2);
      expect(await main(['--aply'], { DATABASE_URL: 'postgresql://localhost/crm' })).toBe(2);
      expect(await main(['--yes', '--dry-run'], {
        DATABASE_URL: 'postgresql://localhost/crm',
      })).toBe(2);
      expect(await main(['--help'], {})).toBe(0);
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
