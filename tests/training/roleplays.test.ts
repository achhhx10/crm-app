import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import {
  TRAINING_MODULES,
  TRAINING_ROLEPLAY_SCENARIOS,
  applyTrainingContent,
} from '../../server/services/trainingContent.js';

/**
 * PARCOURS COMPLET DES JEUX DE RÔLE — les trois scénarios officiels.
 *
 * Ce que ces tests verrouillent :
 *   - les 3 scénarios sont exposés à l'agent avec leur énoncé complet ;
 *   - l'agent peut soumettre une réponse par scénario (`submitted`) et voit
 *     exactement ce qui reste (`todo` / `submitted` / `published` / `rejected`) ;
 *   - l'admin publie ou rejette une SÉLECTION en une transaction, avec un
 *     audit PAR LIGNE et une borne de 50 ;
 *   - après 3 publications, `canCall` passe à vrai ; une révocation de
 *     jeu de rôle le repasse à faux quand aucune certification n'existe ;
 *   - un agent ne voit jamais les réponses d'un pair et ne peut pas appeler
 *     les routes admin.
 */
const state = vi.hoisted(() => ({ db: undefined as any }));

vi.mock('../../server/db/index.js', () => {
  const lazyDb: any = new Proxy(
    {},
    {
      get(_target, prop) {
        const real = state.db;
        if (!real) throw new Error('test database not initialised');
        const value = (real as any)[prop];
        return typeof value === 'function' ? value.bind(real) : value;
      },
    },
  );
  return {
    db: lazyDb,
    dbReady: Promise.resolve(),
    pool: { end: vi.fn(), on: vi.fn(), query: vi.fn(), connect: vi.fn() },
    default: lazyDb,
  };
});

const PASSWORD = 'training-roleplays-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let fullAgentToken = '';
let rejectAgentToken = '';
let atomicAgentToken = '';
let noCertAgentToken = '';
let peerAgentToken = '';

let adminId = 0;
let fullAgentId = 0;
let rejectAgentId = 0;
let atomicAgentId = 0;
let noCertAgentId = 0;
let peerAgentId = 0;

const auth = (req: request.Test, token: string) => req.set('Authorization', `Bearer ${token}`);

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token as string;
}

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function moduleRows(): Promise<Array<{ id: number; key: string }>> {
  const res = await db.execute(sql`SELECT id, key FROM training_modules ORDER BY order_index, id`);
  return (res.rows ?? []) as Array<{ id: number; key: string }>;
}

async function lessonRows(moduleId: number): Promise<Array<{ id: number; key: string }>> {
  const res = await db.execute(
    sql`SELECT id, key FROM training_lessons WHERE module_id = ${moduleId} ORDER BY order_index, id`,
  );
  return (res.rows ?? []) as Array<{ id: number; key: string }>;
}

async function quizRow(moduleId: number): Promise<{ id: number } | null> {
  const res = await db.execute(
    sql`SELECT id FROM training_quizzes WHERE module_id = ${moduleId} LIMIT 1`,
  );
  return (res.rows?.[0] as { id: number }) ?? null;
}

/** Remplit modules + quiz d'un agent pour que seul le jeu de rôle manque. */
async function seedFullPath(userId: number): Promise<void> {
  const modules = await moduleRows();
  for (const module of modules) {
    const lessons = await lessonRows(module.id);
    for (const lesson of lessons) {
      await db.execute(sql`
        INSERT INTO training_lesson_progress (user_id, lesson_id, status, completed_at, last_seen_at)
        VALUES (${userId}, ${lesson.id}, 'completed', NOW(), NOW())
        ON CONFLICT (user_id, lesson_id) DO NOTHING
      `);
    }
    await db.execute(sql`
      INSERT INTO training_module_progress (user_id, module_id, percent, status, completed_at, updated_at)
      VALUES (${userId}, ${module.id}, 100, 'completed', NOW(), NOW())
      ON CONFLICT (user_id, module_id) DO NOTHING
    `);
    const quiz = await quizRow(module.id);
    if (!quiz) continue;
    await db.execute(sql`
      INSERT INTO training_attempts (user_id, quiz_id, score, passed, answers)
      VALUES (${userId}, ${quiz.id}, 100, TRUE, '[]'::jsonb)
    `);
  }
}

async function auditCount(action: string, entityIds?: number[]): Promise<number> {
  const res = entityIds
    ? await db.execute(sql`
        SELECT COUNT(*)::int AS count FROM audit_log
         WHERE action = ${action}
           AND entity = 'training_roleplay'
           AND entity_id IN (${sql.join(entityIds, sql`, `)})
      `)
    : await db.execute(sql`
        SELECT COUNT(*)::int AS count FROM audit_log
         WHERE action = ${action} AND entity = 'training_roleplay'
      `);
  return Number(res.rows?.[0]?.count ?? 0);
}

/** Soumet un scénario officiel et renvoie la ligne créée. */
async function submitScenario(
  token: string,
  scenarioKey: string,
  response: string,
): Promise<{ id: number; moduleKey: string; status: string; script: string }> {
  const res = await auth(request(app).post('/api/training/roleplays'), token).send({
    scenarioKey,
    response,
    status: 'submitted',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (sqlText: string, params?: readonly unknown[]) =>
        pg.query(sqlText, params === undefined ? undefined : [...params]) as never,
      exec: (sqlText: string) => pg.exec(sqlText),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  state.db = db;
  await applyTrainingContent(db);

  adminId = await insertUser('Admin Roleplays', 'admin-roleplays@test.ch', 'admin');
  fullAgentId = await insertUser('Agent Complet', 'full-roleplays@test.ch', 'agent');
  rejectAgentId = await insertUser('Agent Rejet', 'reject-roleplays@test.ch', 'agent');
  atomicAgentId = await insertUser('Agent Atomique', 'atomic-roleplays@test.ch', 'agent');
  noCertAgentId = await insertUser('Agent Sans Certificat', 'nocert-roleplays@test.ch', 'agent');
  peerAgentId = await insertUser('Agent Pair', 'peer-roleplays@test.ch', 'agent');

  // Deux agents ont un parcours complet : seules les mises en situation manquent.
  await seedFullPath(fullAgentId);
  await seedFullPath(noCertAgentId);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-roleplays@test.ch');
  fullAgentToken = await login('full-roleplays@test.ch');
  rejectAgentToken = await login('reject-roleplays@test.ch');
  atomicAgentToken = await login('atomic-roleplays@test.ch');
  noCertAgentToken = await login('nocert-roleplays@test.ch');
  peerAgentToken = await login('peer-roleplays@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('Roleplays — scénarios officiels et soumission', () => {
  it('expose les trois scénarios complets, avec un suivi « à faire »', async () => {
    const res = await auth(request(app).get('/api/training/roleplays/overview'), peerAgentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(res.body.required).toBe(3);
    expect(res.body.published).toBe(0);
    expect(res.body.remaining).toBe(3);
    expect(res.body.scenarios).toHaveLength(3);
    expect(res.body.scenarios.map((scenario: any) => scenario.key)).toEqual(
      TRAINING_ROLEPLAY_SCENARIOS.map((scenario) => scenario.key),
    );

    for (const scenario of res.body.scenarios) {
      expect(scenario.state).toBe('todo');
      expect(scenario.roleplay).toBeNull();
      expect(scenario.title).toBeTruthy();
      expect(scenario.context).toBeTruthy();
      expect(scenario.prospectRole).toBeTruthy();
      expect(scenario.objective).toBeTruthy();
      expect(scenario.evaluationCriteria).toHaveLength(3);
      expect(scenario.sampleAnswer).toBeTruthy();
    }
  });

  it('soumet une réponse par scénario officiel (statut submitted)', async () => {
    const created: Array<{ id: number; moduleKey: string; status: string; script: string }> = [];
    for (const [index, scenario] of TRAINING_ROLEPLAY_SCENARIOS.entries()) {
      const response = `Réponse ${index + 1} : je m’identifie, je cite une preuve vérifiée et je laisse parler le prospect.`;
      const row = await submitScenario(fullAgentToken, scenario.key, response);
      expect(row.status).toBe('submitted');
      expect(row.moduleKey).toBe(scenario.moduleKey);
      expect(row.script).toBe(response);
      created.push(row);
    }

    const overview = await auth(
      request(app).get('/api/training/roleplays/overview'),
      fullAgentToken,
    );
    expect(overview.status, JSON.stringify(overview.body)).toBe(200);
    expect(overview.body.published).toBe(0);
    expect(overview.body.submitted).toBe(3);
    expect(overview.body.scenarios.every((scenario: any) => scenario.state === 'submitted')).toBe(
      true,
    );

    // Isolation : le pair ne voit AUCUNE de ces soumissions.
    const peer = await auth(request(app).get('/api/training/roleplays/overview'), peerAgentToken);
    expect(peer.body.submitted).toBe(0);
    expect(peer.body.roleplays).toHaveLength(0);
    expect(peer.body.scenarios.every((scenario: any) => scenario.state === 'todo')).toBe(true);

    // Le scénario est reconstruit par le SERVEUR : l'énoncé stocké porte le
    // contexte éditorial, pas seulement la réponse de l'agent.
    const adminQueue = await auth(
      request(app).get('/api/admin/training/roleplays?status=submitted'),
      adminToken,
    );
    const row = adminQueue.body.roleplays.find((item: any) => item.id === created[0].id);
    expect(row).toBeDefined();
    expect(row.scenario).toContain('CONTEXTE');
    expect(row.agent.userId).toBe(fullAgentId);
  });

  it('refuse une clé de scénario inconnue (404)', async () => {
    const res = await auth(request(app).post('/api/training/roleplays'), peerAgentToken).send({
      scenarioKey: 'scenario-inexistant',
      response: 'Bonjour…',
      status: 'submitted',
    });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('scenario_not_found');
  });
});

describe('Roleplays — publication en lot', () => {
  it('publie la sélection, audite chaque ligne et ouvre canCall', async () => {
    const queue = await auth(
      request(app).get('/api/admin/training/roleplays?status=submitted'),
      adminToken,
    );
    const ids = queue.body.roleplays
      .filter((row: any) => row.agent?.userId === fullAgentId)
      .map((row: any) => row.id);
    expect(ids).toHaveLength(3);

    const res = await auth(
      request(app).post('/api/admin/training/roleplays/bulk-review'),
      adminToken,
    ).send({ action: 'publish', ids, score: 88, feedback: 'Relu en lot' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.action).toBe('publish');
    expect(res.body.reviewed).toHaveLength(3);
    expect(res.body.reviewed.every((row: any) => row.status === 'published')).toBe(true);
    expect(res.body.reviewed.every((row: any) => row.score === 88)).toBe(true);
    expect(res.body.reviewed.every((row: any) => row.reviewerUserId === adminId)).toBe(true);

    const overview = await auth(
      request(app).get('/api/training/roleplays/overview'),
      fullAgentToken,
    );
    expect(overview.body.published).toBe(3);
    expect(overview.body.remaining).toBe(0);
    expect(overview.body.scenarios.every((scenario: any) => scenario.state === 'published')).toBe(
      true,
    );

    // Le gate legacy lit le nombre de jeux de rôle PUBLIÉS : canCall passe à vrai.
    const me = await auth(request(app).get('/api/training/me'), fullAgentToken);
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect(me.body.status.roleplays.published).toBe(3);
    expect(me.body.status.canCall).toBe(true);

    // Audit PAR LIGNE : trois décisions distinctes.
    expect(await auditCount('review_publish', ids)).toBe(3);
  });
});

describe('Roleplays — rejet en lot', () => {
  it('exige un motif et renvoie les lignes en brouillon avec retour', async () => {
    const first = await submitScenario(
      rejectAgentToken,
      TRAINING_ROLEPLAY_SCENARIOS[0].key,
      'Première réponse à rejeter',
    );
    const second = await submitScenario(
      rejectAgentToken,
      TRAINING_ROLEPLAY_SCENARIOS[1].key,
      'Deuxième réponse à rejeter',
    );
    const ids = [first.id, second.id];

    const noFeedback = await auth(
      request(app).post('/api/admin/training/roleplays/bulk-review'),
      adminToken,
    ).send({ action: 'send_back', ids });
    expect(noFeedback.status).toBe(400);
    expect(noFeedback.body.code).toBe('feedback_required');

    const res = await auth(
      request(app).post('/api/admin/training/roleplays/bulk-review'),
      adminToken,
    ).send({ action: 'send_back', ids, feedback: 'Reformulez l’accroche et la preuve.' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.reviewed.every((row: any) => row.status === 'draft')).toBe(true);
    expect(res.body.reviewed.every((row: any) => row.feedback === 'Reformulez l’accroche et la preuve.')).toBe(
      true,
    );

    const overview = await auth(
      request(app).get('/api/training/roleplays/overview'),
      rejectAgentToken,
    );
    expect(overview.body.submitted).toBe(0);
    expect(
      overview.body.scenarios
        .filter((scenario: any) => scenario.state === 'rejected')
        .map((scenario: any) => scenario.key),
    ).toEqual([TRAINING_ROLEPLAY_SCENARIOS[0].key, TRAINING_ROLEPLAY_SCENARIOS[1].key]);
    expect(await auditCount('review_send_back', ids)).toBe(2);
  });

  it('est atomique : un seul statut non soumis annule tout le lot', async () => {
    const first = await submitScenario(
      atomicAgentToken,
      TRAINING_ROLEPLAY_SCENARIOS[0].key,
      'Réponse déjà publiée',
    );
    const second = await submitScenario(
      atomicAgentToken,
      TRAINING_ROLEPLAY_SCENARIOS[1].key,
      'Réponse encore soumise',
    );

    const published = await auth(
      request(app).post(`/api/admin/training/roleplays/${first.id}/review`),
      adminToken,
    ).send({ action: 'publish', score: 90, feedback: 'Bien' });
    expect(published.status, JSON.stringify(published.body)).toBe(200);

    const bulk = await auth(
      request(app).post('/api/admin/training/roleplays/bulk-review'),
      adminToken,
    ).send({ action: 'publish', ids: [first.id, second.id], score: 80 });
    expect(bulk.status).toBe(409);
    expect(bulk.body.code).toBe('roleplay_not_submitted');

    // La ligne encore soumise n'a PAS bougé.
    const me = await auth(request(app).get('/api/training/me'), atomicAgentToken);
    const rows = me.body.roleplays.filter((row: any) => row.id === first.id || row.id === second.id);
    expect(rows.find((row: any) => row.id === first.id).status).toBe('published');
    expect(rows.find((row: any) => row.id === second.id).status).toBe('submitted');
  });
});

describe('Roleplays — révocation et gate sans certification', () => {
  it('repasse canCall à faux après révocation d’un roleplay si aucune certification', async () => {
    const modules = await moduleRows();
    const ids: number[] = [];
    for (const scenario of TRAINING_ROLEPLAY_SCENARIOS) {
      const module = modules.find((row) => row.key === scenario.moduleKey);
      expect(module).toBeDefined();
      const res = await db.execute(sql`
        INSERT INTO training_roleplays (user_id, module_id, scenario, script, status, score, feedback, reviewed_at)
        VALUES (${noCertAgentId}, ${module!.id}, ${scenario.scenarioText}, 'Réponse publiée', 'published', 95, 'Validé', NOW())
        RETURNING id
      `);
      ids.push(Number(res.rows?.[0]?.id));
    }

    // Le parcours est complet, les 3 roleplays sont publiés, mais AUCUNE
    // certification n'a été accordée ni auto-délivrée (écriture directe).
    const before = await auth(request(app).get('/api/training/me'), noCertAgentToken);
    expect(before.body.certifications).toHaveLength(0);
    expect(before.body.status.certification).toBeNull();
    expect(before.body.status.canCall).toBe(true);

    // L'admin révoque une mise en situation publiée : elle ressort du compte.
    const revoked = await auth(
      request(app).post(`/api/admin/training/roleplays/${ids[0]}/review`),
      adminToken,
    ).send({ action: 'send_back', feedback: 'À reprendre', status: 'draft' });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    expect(revoked.body.status).toBe('draft');

    const after = await auth(request(app).get('/api/training/me'), noCertAgentToken);
    expect(after.body.status.roleplays.published).toBe(2);
    expect(after.body.status.canCall).toBe(false);
    expect(after.body.status.missing.map((item: any) => item.code)).toContain('roleplays_missing');
    // La révocation d'un roleplay ne crée pas de certification par surprise.
    expect(after.body.certifications).toHaveLength(0);
  });
});

describe('Roleplays — bornes et droits', () => {
  it('refuse un lot de plus de 50 identifiants (400)', async () => {
    const ids = Array.from({ length: 51 }, (_, index) => index + 1);
    const res = await auth(
      request(app).post('/api/admin/training/roleplays/bulk-review'),
      adminToken,
    ).send({ action: 'publish', ids, score: 80 });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_payload');
  });

  it('réserve la relecture en lot aux administrateurs (403)', async () => {
    const res = await auth(
      request(app).post('/api/admin/training/roleplays/bulk-review'),
      peerAgentToken,
    ).send({ action: 'publish', ids: [1], score: 80 });
    expect(res.status).toBe(403);
  });

  it('refuse un lot vide (400) et une note hors bornes (400)', async () => {
    const empty = await auth(
      request(app).post('/api/admin/training/roleplays/bulk-review'),
      adminToken,
    ).send({ action: 'publish', ids: [], score: 80 });
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe('invalid_payload');

    const badScore = await auth(
      request(app).post('/api/admin/training/roleplays/bulk-review'),
      adminToken,
    ).send({ action: 'publish', ids: [1], score: 101 });
    expect(badScore.status).toBe(400);
    expect(badScore.body.code).toBe('invalid_payload');
  });
});
