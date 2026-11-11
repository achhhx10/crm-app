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
  applyTrainingContent,
} from '../../server/services/trainingContent.js';

/**
 * API FORMATION (V2 lot 2) — l'application Express RÉELLE avec PGlite.
 *
 * Ce que ces tests verrouillent :
 *   - le catalogue est rattaché à l'agent CONNECTÉ : un agent ne voit ni la
 *     progression ni les certifications d'un pair ;
 *   - le quiz ne RÉVÈLE PAS la bonne réponse avant la tentative (ni
 *     `correctIndex`, ni l'explication, dans le corps de la réponse) ;
 *   - la note est calculée par le serveur et le nombre de tentatives est
 *     borné par la ligne du quiz ;
 *   - le jeu de rôle suit draft → submitted → published, et seule la
 *     relecture admin décide du statut final ;
 *   - la N1 n'est accordée que si les TROIS conditions sont réunies (modules
 *     requis terminés, quiz réussis, 3 jeux de rôle publiés) ;
 *   - une certification LEGACY vaut seule ;
 *   - une RÉVOCATION bloque à nouveau, même avec un parcours complet ;
 *   - les routes admin refusent un agent (403) et écrivent une ligne d'AUDIT.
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

const PASSWORD = 'training-api-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentToken = '';
let otherAgentToken = '';
let legacyAgentToken = '';
let certAgentToken = '';

let adminId = 0;
let agentId = 0;
let otherAgentId = 0;
let legacyAgentId = 0;
/** Agent dédié au parcours « N1 complète » : il ne sert qu'aux tests de certification. */
let certAgentId = 0;

/** Module de référence (M1) : son quiz et ses leçons. */
const M1 = TRAINING_MODULES[0];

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

/** Lignes du catalogue de formation, lues depuis la base (après application). */
async function moduleRows(): Promise<Array<{ id: number; key: string }>> {
  const res = await db.execute(
    sql`SELECT id, key FROM training_modules ORDER BY order_index, id`,
  );
  return (res.rows ?? []) as Array<{ id: number; key: string }>;
}

async function lessonRows(moduleId: number): Promise<Array<{ id: number; key: string }>> {
  const res = await db.execute(
    sql`SELECT id, key FROM training_lessons WHERE module_id = ${moduleId} ORDER BY order_index, id`,
  );
  return (res.rows ?? []) as Array<{ id: number; key: string }>;
}

async function quizRow(moduleId: number): Promise<{ id: number; key: string } | null> {
  const res = await db.execute(
    sql`SELECT id, key FROM training_quizzes WHERE module_id = ${moduleId} LIMIT 1`,
  );
  return (res.rows?.[0] as { id: number; key: string }) ?? null;
}

/** Nombre de lignes d'audit portant une action donnée. */
async function auditCount(action: string): Promise<number> {
  const res = await db.execute(
    sql`SELECT COUNT(*)::int AS count FROM audit_log WHERE action = ${action}`,
  );
  return Number(res.rows?.[0]?.count ?? 0);
}

/**
 * Remplit le parcours d'un agent DIRECTEMENT en base.
 *
 * Le contenu du parcours (48 leçons, 7 quiz) est trop long pour être parcouru
 * par HTTP dans une suite : on écrit les lignes de progression et de tentative
 * une fois, puis on teste le COMPORTEMENT de l'API par-dessus. Les scénarios
 * qui doivent passer par l'API (le quiz, la relecture, l'auto-délivrance)
 * passent bien par HTTP.
 */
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

  // Le catalogue est publié comme au démarrage de l'application.
  await applyTrainingContent(db);

  // Les comptes sont créés APRÈS la migration 0013 : ils n'ont donc AUCUNE
  // certification legacy (c'est exactement le cas que le backfill exclut).
  adminId = await insertUser('Admin Formation', 'admin-training@test.ch', 'admin');
  agentId = await insertUser('Agent Formation', 'agent-training@test.ch', 'agent');
  otherAgentId = await insertUser('Autre Agent', 'other-training@test.ch', 'agent');
  legacyAgentId = await insertUser('Agent Legacy', 'legacy-training@test.ch', 'agent');
  certAgentId = await insertUser('Agent Certifie', 'cert-training@test.ch', 'agent');

  // Certification LEGACY : source 'legacy', statut 'active', sans expiration.
  // Elle vaut SEULE, même si le parcours n'est pas fait.
  await db.execute(sql`
    INSERT INTO training_certifications
      (user_id, level, source, status, score, issued_at, expires_at, granted_by, content_version)
    VALUES (${legacyAgentId}, 'N1', 'legacy', 'active', NULL, NOW(), NULL, NULL, 'legacy-n1-v1')
  `);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-training@test.ch');
  agentToken = await login('agent-training@test.ch');
  otherAgentToken = await login('other-training@test.ch');
  legacyAgentToken = await login('legacy-training@test.ch');
  certAgentToken = await login('cert-training@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

/* ======================================================================== *
 * CATALOGUE ET ISOLEMENT
 * ======================================================================== */

describe('Formation — catalogue de l’agent', () => {
  it('renvoie les 7 modules publiés avec la progression de l’agent connecté', async () => {
    const res = await auth(request(app).get('/api/training/catalog'), agentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(res.body.modules).toHaveLength(TRAINING_MODULES.length);
    expect(res.body.contentVersion).toBe('fr-v1');
    expect(res.body.level).toBe('N1');
    expect(res.body.modules.map((m: any) => m.key)).toEqual(TRAINING_MODULES.map((m) => m.key));

    // Chaque module porte sa progression, qui est celle de l'agent connecté.
    const first = res.body.modules[0];
    expect(first.progress).toMatchObject({
      moduleKey: M1.key,
      status: 'not_started',
      lessonsCompleted: 0,
      lessonsTotal: M1.lessons.length,
    });

    // Le statut de certification est présent et cohérent.
    expect(res.body.status).toMatchObject({ userId: agentId, certified: false });
    expect(res.body.status.certification).toBeNull();
  });

  it('refuse l’accès sans jeton', async () => {
    const res = await request(app).get('/api/training/catalog');
    expect(res.status).toBe(401);
  });

  it('ne montre JAMAIS la progression d’un autre agent', async () => {
    // L'agent termine la première leçon de M1.
    const modules = await moduleRows();
    const m1 = modules.find((m) => m.key === M1.key)!;
    const lessons = await lessonRows(m1.id);
    const marked = await auth(
      request(app).post(`/api/training/lessons/${lessons[0].id}/progress`),
      agentToken,
    ).send({ status: 'completed' });
    expect(marked.status, JSON.stringify(marked.body)).toBe(200);
    expect(marked.body.lesson.status).toBe('completed');

    // Le pair ne voit RIEN de cette progression.
    const other = await auth(request(app).get('/api/training/catalog'), otherAgentToken);
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    const otherM1 = other.body.modules.find((m: any) => m.key === M1.key);
    expect(otherM1.progress.lessonsCompleted).toBe(0);
    expect(otherM1.progress.status).toBe('not_started');
    expect(otherM1.progress.percent).toBe(0);

    // Et `/me` ne fuit rien non plus.
    const otherMe = await auth(request(app).get('/api/training/me'), otherAgentToken);
    expect(otherMe.status, JSON.stringify(otherMe.body)).toBe(200);
    const otherLesson = otherMe.body.modules.find((m: any) => m.moduleKey === M1.key);
    expect(otherLesson.lessonsCompleted).toBe(0);
  });

  it('ignore un userId fourni dans le corps ou la query (l’identité vient du jeton)', async () => {
    // Dans le CORPS : le schéma est strict, un `userId` inconnu est REFUSÉ.
    // La route n'a donc même pas de champ où l.injecter un identifiant.
    const withBody = await auth(
      request(app).post(`/api/training/lessons/1/progress`),
      agentToken,
    ).send({ status: 'completed', userId: otherAgentId });
    expect(withBody.status).toBe(400);
    expect(withBody.body.code).toBe('invalid_payload');

    // Dans la QUERY : le paramètre est IGNORÉ — l'agent connecté reste l'acteur.
    const withQuery = await auth(
      request(app).post(`/api/training/lessons/1/progress?userId=${otherAgentId}`),
      agentToken,
    ).send({ status: 'completed' });
    expect(withQuery.status, JSON.stringify(withQuery.body)).toBe(200);
    expect(withQuery.body.status.userId).toBe(agentId);

    const otherMe = await auth(request(app).get('/api/training/me'), otherAgentToken);
    const otherLesson = otherMe.body.modules.find((m: any) => m.moduleKey === M1.key);
    expect(otherLesson.lessonsCompleted).toBe(0);
  });
});

/* ======================================================================== *
 * QUIZ — LA RÉPONSE NE SORT JAMAIS AVANT LA TENTATIVE
 * ======================================================================== */

describe('Formation — quiz', () => {
  it('n’expose ni la bonne réponse ni l’explication avant une tentative', async () => {
    const res = await auth(request(app).get(`/api/training/modules/${M1.key}`), agentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(res.body.quiz).not.toBeNull();
    expect(res.body.quiz.questions).toHaveLength(M1.quiz.questions.length);

    for (const question of res.body.quiz.questions) {
      expect(question.correctIndex).toBeUndefined();
      expect(question.explanation).toBeUndefined();
      expect(Object.keys(question).sort()).toEqual(['id', 'key', 'options', 'orderIndex', 'prompt']);
    }

    // Vérification au niveau du CORPS BRUT : aucune explication du contenu ne
    // doit apparaître dans la réponse, même sous une autre forme.
    const raw = JSON.stringify(res.body);
    for (const question of M1.quiz.questions) {
      expect(raw).not.toContain(question.explanation);
    }
  });

  it('note la tentative côté serveur et ne renvoie le débriefing qu’après', async () => {
    const modules = await moduleRows();
    const m1 = modules.find((m) => m.key === M1.key)!;
    const quiz = await quizRow(m1.id);

    // Toutes les réponses fausses : la note est 0.
    const wrong = await auth(
      request(app).post(`/api/training/quizzes/${quiz!.id}/attempt`),
      agentToken,
    ).send({
      answers: M1.quiz.questions.map((q) => ({ questionKey: q.key, selectedIndex: -1 })),
    });
    expect(wrong.status, JSON.stringify(wrong.body)).toBe(200);
    expect(wrong.body.score).toBe(0);
    expect(wrong.body.passed).toBe(false);
    expect(wrong.body.attemptsUsed).toBe(1);
    // LE DÉBRIEFING EST LIVRÉ — c'est la preuve que la tentative a été notée.
    expect(wrong.body.results).toHaveLength(M1.quiz.questions.length);
    expect(wrong.body.results[0]).toMatchObject({
      questionKey: M1.quiz.questions[0].key,
      correctIndex: M1.quiz.questions[0].correctIndex,
      correct: false,
    });
    expect(wrong.body.results[0].explanation).toBe(M1.quiz.questions[0].explanation);

    // Toutes les bonnes réponses : la note est 100.
    const right = await auth(
      request(app).post(`/api/training/quizzes/${quiz!.id}/attempt`),
      agentToken,
    ).send({
      answers: M1.quiz.questions.map((q) => ({ questionKey: q.key, selectedIndex: q.correctIndex })),
    });
    expect(right.status, JSON.stringify(right.body)).toBe(200);
    expect(right.body.score).toBe(100);
    expect(right.body.passed).toBe(true);
    expect(right.body.attemptsUsed).toBe(2);
    expect(right.body.results.every((r: any) => r.correct)).toBe(true);

    // La tentative est CONSERVÉE et lisible par l'agent.
    const me = await auth(request(app).get('/api/training/me'), agentToken);
    const result = me.body.quizzes.find((q: any) => q.quizId === quiz!.id);
    expect(result.attempts).toBe(2);
    expect(result.passed).toBe(true);
    expect(result.bestScore).toBe(100);
  });

  it('accepte aussi la forme « table » des réponses (clé → option)', async () => {
    const modules = await moduleRows();
    const m7 = modules.find((m) => m.key === TRAINING_MODULES[6].key)!;
    const quiz = await quizRow(m7.id);
    const answers: Record<string, number> = {};
    for (const question of TRAINING_MODULES[6].quiz.questions) {
      answers[question.key] = question.correctIndex;
    }

    const res = await auth(
      request(app).post(`/api/training/quizzes/${quiz!.id}/attempt`),
      agentToken,
    ).send({ answers });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.score).toBe(100);
    expect(res.body.passed).toBe(true);
    expect(res.body.results.every((r: any) => r.correct)).toBe(true);
  });

  it('borne le nombre de tentatives par la ligne du quiz (409 au-delà)', async () => {
    const modules = await moduleRows();
    const m2 = modules.find((m) => m.key === TRAINING_MODULES[1].key)!;
    const quiz = await quizRow(m2.id);
    const maxAttempts = M1.quiz.maxAttempts; // 3 pour tous les quiz du parcours

    for (let i = 0; i < maxAttempts; i += 1) {
      const res = await auth(
        request(app).post(`/api/training/quizzes/${quiz!.id}/attempt`),
        agentToken,
      ).send({ answers: [] });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.attemptsUsed).toBe(i + 1);
    }

    const over = await auth(
      request(app).post(`/api/training/quizzes/${quiz!.id}/attempt`),
      agentToken,
    ).send({ answers: [] });
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('max_attempts_reached');
    expect(over.body.details).toMatchObject({ attemptsUsed: maxAttempts, maxAttempts });
  });

  it('refuse un quiz inexistant (404) et une charge utile invalide (400)', async () => {
    const missing = await auth(request(app).post('/api/training/quizzes/999999/attempt'), agentToken)
      .send({ answers: [] });
    expect(missing.status).toBe(404);

    const modules = await moduleRows();
    const m2 = modules.find((m) => m.key === TRAINING_MODULES[1].key)!;
    const quiz = await quizRow(m2.id);
    const invalid = await auth(
      request(app).post(`/api/training/quizzes/${quiz!.id}/attempt`),
      agentToken,
    ).send({ answers: [{ questionKey: '', selectedIndex: 'x' }] });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_payload');
  });
});

/* ======================================================================== *
 * JEUX DE RÔLE
 * ======================================================================== */

describe('Formation — jeux de rôle', () => {
  it('suit le cycle draft → submitted → published et seule la relecture décide', async () => {
    const modules = await moduleRows();
    const m3 = modules.find((m) => m.key === TRAINING_MODULES[2].key)!;

    const draft = await auth(request(app).post('/api/training/roleplays'), agentToken).send({
      moduleKey: m3.key,
      scenario: 'Client injoignable, vous relancez',
      script: 'Bonjour, je me permets de revenir vers vous…',
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    expect(draft.body.status).toBe('draft');
    expect(draft.body.moduleKey).toBe(m3.key);

    const submitted = await auth(request(app).post('/api/training/roleplays'), agentToken).send({
      moduleKey: m3.key,
      scenario: 'Objection « c’est une arnaque »',
      script: 'Je comprends votre réaction…',
      status: 'submitted',
    });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    expect(submitted.body.status).toBe('submitted');

    // Un agent ne relit pas son propre jeu de rôle.
    const forbidden = await auth(
      request(app).post(`/api/admin/training/roleplays/${submitted.body.id}/review`),
      agentToken,
    ).send({ action: 'publish', score: 90 });
    expect(forbidden.status).toBe(403);

    // L'admin renvoie : le jeu de rôle revient à l'agent avec un retour.
    const sentBack = await auth(
      request(app).post(`/api/admin/training/roleplays/${submitted.body.id}/review`),
      adminToken,
    ).send({ action: 'send_back', feedback: 'Reprenez la reformulation du prix', status: 'draft' });
    expect(sentBack.status, JSON.stringify(sentBack.body)).toBe(200);
    expect(sentBack.body.status).toBe('draft');
    expect(sentBack.body.feedback).toBe('Reprenez la reformulation du prix');
    expect(sentBack.body.reviewerUserId).toBe(adminId);

    // Un jeu renvoyé est un brouillon : il ne se publie plus directement. La
    // relecture doit repartir d'une nouvelle soumission de l'agent.
    const stalePublish = await auth(
      request(app).post(`/api/admin/training/roleplays/${submitted.body.id}/review`),
      adminToken,
    ).send({ action: 'publish', score: 87, feedback: 'Bonne accroche' });
    expect(stalePublish.status).toBe(409);
    expect(stalePublish.body.code).toBe('invalid_roleplay_state');

    // L'agent resoumet une mise en situation ; l'admin peut alors la publier.
    const resubmitted = await auth(request(app).post('/api/training/roleplays'), agentToken).send({
      moduleKey: m3.key,
      scenario: 'Objection « c’est une arnaque » — version retravaillée',
      script: 'Je comprends votre réaction, prenons le temps…',
      status: 'submitted',
    });
    expect(resubmitted.status, JSON.stringify(resubmitted.body)).toBe(201);

    // L'admin publie : le statut devient `published`, avec la note.
    const published = await auth(
      request(app).post(`/api/admin/training/roleplays/${resubmitted.body.id}/review`),
      adminToken,
    ).send({ action: 'publish', score: 87, feedback: 'Bonne accroche' });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');
    expect(published.body.score).toBe(87);
    expect(published.body.reviewedAt).not.toBeNull();

    // L'agent voit son jeu de rôle publié, et le compteur de roleplays publiés
    // monte dans son état de formation.
    const me = await auth(request(app).get('/api/training/me'), agentToken);
    const mine = me.body.roleplays.find((r: any) => r.id === resubmitted.body.id);
    expect(mine.status).toBe('published');
    expect(mine.score).toBe(87);
    expect(me.body.status.roleplays.published).toBe(1);
    expect(me.body.status.roleplays.required).toBe(3);
  });

  it('exige une note pour publier et un retour pour renvoyer', async () => {
    const modules = await moduleRows();
    const m3 = modules.find((m) => m.key === TRAINING_MODULES[2].key)!;
    const created = await auth(request(app).post('/api/training/roleplays'), agentToken).send({
      moduleKey: m3.key,
      scenario: 'Silence du prospect',
      status: 'submitted',
    });

    const noScore = await auth(
      request(app).post(`/api/admin/training/roleplays/${created.body.id}/review`),
      adminToken,
    ).send({ action: 'publish' });
    expect(noScore.status).toBe(400);
    expect(noScore.body.code).toBe('score_required');

    const noFeedback = await auth(
      request(app).post(`/api/admin/training/roleplays/${created.body.id}/review`),
      adminToken,
    ).send({ action: 'send_back' });
    expect(noFeedback.status).toBe(400);
    expect(noFeedback.body.code).toBe('feedback_required');
  });

  it('refuse un module inconnu (404) et refuse de créer sans module (400)', async () => {
    const unknown = await auth(request(app).post('/api/training/roleplays'), agentToken).send({
      moduleKey: 'm-inexistant',
      scenario: 'scénario quelconque',
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('module_not_found');

    const withoutModule = await auth(request(app).post('/api/training/roleplays'), agentToken).send({
      scenario: 'scénario quelconque',
    });
    expect(withoutModule.status).toBe(400);
    expect(withoutModule.body.code).toBe('module_required');
  });
});

/* ======================================================================== *
 * CERTIFICATION N1 — LES TROIS CONDITIONS
 * ======================================================================== */

describe('Formation — certification N1', () => {
  it('n’accorde rien tant que les trois conditions ne sont pas réunies', async () => {
    // Parcours complet, mais AUCUN jeu de rôle publié.
    await seedFullPath(certAgentId);

    const status = await auth(request(app).get('/api/training/me'), certAgentToken);
    expect(status.status, JSON.stringify(status.body)).toBe(200);
    expect(status.body.status.modules.completed).toBe(TRAINING_MODULES.length);
    expect(status.body.status.modules.quizzesPassed).toBe(TRAINING_MODULES.length);
    expect(status.body.status.roleplays.published).toBe(0);
    expect(status.body.status.eligible).toBe(false);
    expect(status.body.status.certified).toBe(false);
    expect(status.body.status.missing.map((m: any) => m.code)).toContain('roleplays_missing');
    expect(status.body.certifications).toHaveLength(0);
  });

  it('accorde la N1 quand les 3 jeux de rôle sont publiés (auto-délivrance assessment)', async () => {
    // L'agent crée trois jeux de rôle et les envoie à l'encadrant.
    const modules = await moduleRows();
    const roleplayIds: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const module = modules[i];
      const created = await auth(request(app).post('/api/training/roleplays'), certAgentToken).send({
        moduleKey: module.key,
        scenario: `Mise en situation ${i + 1}`,
        script: 'Bonjour, je vous appelle…',
        status: 'submitted',
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      roleplayIds.push(created.body.id);
    }

    // Deux publiés : il manque encore un jeu de rôle.
    for (const id of roleplayIds.slice(0, 2)) {
      const res = await auth(
        request(app).post(`/api/admin/training/roleplays/${id}/review`),
        adminToken,
      ).send({ action: 'publish', score: 80, feedback: 'ok' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    const stillBlocked = await auth(request(app).get('/api/training/me'), certAgentToken);
    expect(stillBlocked.body.status.certified).toBe(false);
    expect(stillBlocked.body.status.missing.map((m: any) => m.code)).toContain('roleplays_missing');
    expect(stillBlocked.body.certifications).toHaveLength(0);

    // Le troisième publié : la N1 est auto-délivrée.
    const last = await auth(
      request(app).post(`/api/admin/training/roleplays/${roleplayIds[2]}/review`),
      adminToken,
    ).send({ action: 'publish', score: 92, feedback: 'Très bien' });
    expect(last.status, JSON.stringify(last.body)).toBe(200);

    const certified = await auth(request(app).get('/api/training/me'), certAgentToken);
    expect(certified.body.status.certified).toBe(true);
    expect(certified.body.status.eligible).toBe(true);
    expect(certified.body.status.missing).toEqual([]);
    expect(certified.body.status.blockReason).toBeNull();
    expect(certified.body.certifications).toHaveLength(1);
    expect(certified.body.certifications[0]).toMatchObject({
      level: 'N1',
      source: 'assessment',
      status: 'active',
      contentVersion: 'fr-v1',
    });
  });

  it('une certification LEGACY vaut seule, sans parcours', async () => {
    const res = await auth(request(app).get('/api/training/me'), legacyAgentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status.certified).toBe(true);
    expect(res.body.status.modules.completed).toBe(0);
    expect(res.body.status.missing).toEqual([]);
    expect(res.body.status.blockReason).toBeNull();
    expect(res.body.certifications[0]).toMatchObject({
      level: 'N1',
      source: 'legacy',
      status: 'active',
      expiresAt: null,
    });
  });

  it('une révocation rebloque l’agent, même avec un parcours complet', async () => {
    // L'agent certifié est révoqué : le motif est obligatoire.
    const noReason = await auth(request(app).post('/api/admin/training/certifications'), adminToken)
      .send({ action: 'revoke', userId: certAgentId });
    expect(noReason.status).toBe(400);

    const revoked = await auth(request(app).post('/api/admin/training/certifications'), adminToken)
      .send({ action: 'revoke', userId: certAgentId, reason: 'Recyclage du compte' });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    expect(revoked.body.action).toBe('revoke');
    expect(revoked.body.certification).toMatchObject({
      status: 'revoked',
      revokeReason: 'Recyclage du compte',
    });
    expect(revoked.body.certification.revokedAt).not.toBeNull();

    const blocked = await auth(request(app).get('/api/training/me'), certAgentToken);
    expect(blocked.body.status.certified).toBe(false);
    expect(blocked.body.status.missing.map((m: any) => m.code)).toContain('certification_revoked');
    expect(blocked.body.status.blockReason).toContain('révoquée');
  });
});

/* ======================================================================== *
 * CONSOLE ADMIN
 * ======================================================================== */

describe('Formation — console admin', () => {
  it('refuse un agent sur toutes les routes admin (403)', async () => {
    const overview = await auth(request(app).get('/api/admin/training/overview'), agentToken);
    expect(overview.status).toBe(403);

    const roleplays = await auth(request(app).get('/api/admin/training/roleplays'), agentToken);
    expect(roleplays.status).toBe(403);

    const review = await auth(
      request(app).post('/api/admin/training/roleplays/1/review'),
      agentToken,
    ).send({ action: 'publish', score: 50 });
    expect(review.status).toBe(403);

    const certification = await auth(
      request(app).post('/api/admin/training/certifications'),
      agentToken,
    ).send({ action: 'grant', userId: otherAgentId, source: 'admin_override' });
    expect(certification.status).toBe(403);
  });

  it('donne par agent ce qui est fait, et pour les bloqués, ce qui manque', async () => {
    const res = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    // 4 agents (l'admin n'est pas dans le tableau de bord des agents).
    expect(res.body.agents).toHaveLength(4);
    expect(res.body.global.agents).toBe(res.body.agents.length);
    expect(res.body.global.blocked).toBe(
      res.body.agents.filter((a: any) => !a.certified).length,
    );

    // L'agent au parcours complet : modules, notes de quiz, jeux de rôle.
    const certRow = res.body.agents.find((a: any) => a.userId === certAgentId);
    expect(certRow).toBeDefined();
    expect(certRow.modulesRequired).toBe(TRAINING_MODULES.length);
    expect(certRow.modulesCompleted).toBe(TRAINING_MODULES.length);
    expect(certRow.quizzesPassed).toBe(TRAINING_MODULES.length);
    expect(certRow.quizzes).toHaveLength(TRAINING_MODULES.length);
    expect(certRow.quizzes.every((q: any) => q.passed)).toBe(true);
    expect(certRow.roleplays.published).toBe(3);
    expect(certRow.lastActivityAt).not.toBeNull();
    // La certification révoquée est signalée.
    expect(certRow.certification).toMatchObject({ status: 'revoked' });

    // L'agent sans rien : la liste de blocage dit EXACTEMENT ce qui manque.
    const otherRow = res.body.agents.find((a: any) => a.userId === otherAgentId);
    expect(otherRow.certified).toBe(false);
    expect(otherRow.missing.length).toBeGreaterThan(0);
    expect(otherRow.missing.map((m: any) => m.code)).toContain('module_not_completed');
    expect(otherRow.missing.map((m: any) => m.code)).toContain('quiz_not_passed');
    expect(otherRow.missing.map((m: any) => m.code)).toContain('roleplays_missing');
    expect(otherRow.blockReason).toBeTruthy();

    const blocked = res.body.blockingList.find((b: any) => b.userId === otherAgentId);
    expect(blocked).toBeDefined();
    expect(blocked.blockReason).toBeTruthy();
    expect(blocked.missing.length).toBeGreaterThan(0);

    // L'agent legacy est certifié : il n'apparaît pas dans la liste de blocage.
    expect(res.body.blockingList.find((b: any) => b.userId === legacyAgentId)).toBeUndefined();

    // Les certifications révoquées sont listées.
    expect(res.body.revoked.some((r: any) => r.userId === certAgentId)).toBe(true);
    expect(res.body.global.revokedCertifications).toBeGreaterThanOrEqual(1);
  });

  it('refuse une certification « assessment » quand le parcours n’est pas validé', async () => {
    const refused = await auth(request(app).post('/api/admin/training/certifications'), adminToken)
      .send({ action: 'grant', userId: otherAgentId, source: 'assessment' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('rules_not_met');
    expect(Array.isArray(refused.body.details.missing)).toBe(true);
    expect(refused.body.details.missing.length).toBeGreaterThan(0);
  });

  it('accorde une dérogation admin et l’enregistre', async () => {
    const granted = await auth(request(app).post('/api/admin/training/certifications'), adminToken)
      .send({
        action: 'grant',
        userId: otherAgentId,
        source: 'admin_override',
        score: 100,
        reason: 'Dérogation de test — reprise du pilote',
      });
    expect(granted.status, JSON.stringify(granted.body)).toBe(201);
    expect(granted.body.certification).toMatchObject({
      level: 'N1',
      source: 'admin_override',
      status: 'active',
      contentVersion: 'fr-v1',
      grantedBy: adminId,
    });

    const me = await auth(request(app).get('/api/training/me'), otherAgentToken);
    expect(me.body.status.certified).toBe(true);
    expect(me.body.status.certification.source).toBe('admin_override');
  });

  it('écrit une ligne d’audit pour chaque action admin', async () => {
    // La relecture, l'accord et la révocation leaves trois traces.
    const reviews = await auditCount('review_publish');
    const grants = await auditCount('grant');
    const revokes = await auditCount('revoke');
    expect(reviews).toBeGreaterThanOrEqual(3);
    expect(grants).toBeGreaterThanOrEqual(1);
    expect(revokes).toBeGreaterThanOrEqual(1);

    // L'auto-délivrance est tracée elle aussi (acteur « système »).
    expect(await auditCount('auto_issue_assessment')).toBeGreaterThanOrEqual(1);

    const rows = await db.execute(sql`
      SELECT entity, action, actor_user_id FROM audit_log
       WHERE entity = 'training_certification' AND action = 'revoke'
       ORDER BY id DESC LIMIT 1
    `);
    const row = rows.rows?.[0] as any;
    expect(row.entity).toBe('training_certification');
    expect(row.actor_user_id).toBe(adminId);
  });
});

/* ======================================================================== *
 * V2.3 — CERTIFICATION PARTIELLE ET DROIT DE CONCLURE
 * ======================================================================== */

describe('Formation — certification partielle et droit de conclure', () => {
  it('ouvre le phoning avec la seule capacité call, sans certifier la N1', async () => {
    const granted = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({
      action: 'grant',
      userId: agentId,
      source: 'admin_override',
      capabilities: ['call'],
      reason: 'Capacité call vérifiée en entretien',
    });
    expect(granted.status, JSON.stringify(granted.body)).toBe(201);
    expect(granted.body.certification).toMatchObject({
      source: 'admin_override',
      status: 'active',
      capabilities: ['call'],
      isComplete: false,
    });

    const me = await auth(request(app).get('/api/training/me'), agentToken);
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect(me.body.status).toMatchObject({
      certified: false,
      fullyCertified: false,
      canCall: true,
      canBookMeeting: false,
      canCloseDeal: false,
      canViewAmounts: false,
      capabilities: ['call'],
    });
    expect(me.body.status.missing.map((m: any) => m.code)).toContain('certification_partial');

    // Le gate de phoning lit `canCall`, pas le booléen `certified`.
    const queue = await auth(request(app).get('/api/queue/next'), agentToken);
    expect(queue.status, JSON.stringify(queue.body)).not.toBe(403);
  });

  it('exige can_close ET la capacité close_deal pour signer un deal', async () => {
    // Une seule certification active par utilisateur : on retire d'abord la
    // certification partielle `call`, puis on accorde l'ensemble élargi.
    const revoked = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({ action: 'revoke', userId: agentId, reason: 'Élargissement des capacités' });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);

    const grantCallAndClose = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({
      action: 'grant',
      userId: agentId,
      source: 'admin_override',
      capabilities: ['call', 'close_deal'],
      reason: 'Capacités call et close_deal vérifiées',
    });
    expect(grantCallAndClose.status, JSON.stringify(grantCallAndClose.body)).toBe(201);

    // Capacité close_deal, mais flag can_close absent : refus.
    const beforeFlag = await auth(request(app).get('/api/training/me'), agentToken);
    expect(beforeFlag.body.status.canCloseDeal).toBe(false);

    const [contact] = await db
      .insert(schema.contacts)
      .values({ businessName: 'Prospect Closing', assignedTo: agentId })
      .returning();
    const [deal] = await db
      .insert(schema.deals)
      .values({ contactId: contact.id, amount: 1200, status: 'en_cours', assignedTo: agentId })
      .returning();

    const refusedNoFlag = await auth(
      request(app).put(`/api/deals/${deal.id}`),
      agentToken,
    ).send({ status: 'signe' });
    expect(refusedNoFlag.status).toBe(403);
    expect(refusedNoFlag.body.code).toBe('close_deal_required');

    // L'admin accorde le flag : la signature devient possible.
    const flagged = await auth(
      request(app).put(`/api/auth/users/${agentId}`),
      adminToken,
    ).send({ canClose: true });
    expect(flagged.status, JSON.stringify(flagged.body)).toBe(200);
    expect(flagged.body.canClose).toBe(true);

    const afterFlag = await auth(request(app).get('/api/training/me'), agentToken);
    expect(afterFlag.body.status.canCloseDeal).toBe(true);
    expect(afterFlag.body.status.fullyCertified).toBe(false);

    const signed = await auth(
      request(app).put(`/api/deals/${deal.id}`),
      agentToken,
    ).send({ status: 'signe' });
    expect(signed.status, JSON.stringify(signed.body)).toBe(200);
    expect(signed.body.status).toBe('signe');
    expect(signed.body.signedAt).toBeTruthy();

    // Retirer le flag referme immédiatement la porte.
    const unflagged = await auth(
      request(app).put(`/api/auth/users/${agentId}`),
      adminToken,
    ).send({ canClose: false });
    expect(unflagged.status, JSON.stringify(unflagged.body)).toBe(200);

    const [contact2] = await db
      .insert(schema.contacts)
      .values({ businessName: 'Prospect Closing 2', assignedTo: agentId })
      .returning();
    const [deal2] = await db
      .insert(schema.deals)
      .values({ contactId: contact2.id, amount: 900, status: 'en_cours', assignedTo: agentId })
      .returning();
    const refusedAgain = await auth(
      request(app).put(`/api/deals/${deal2.id}`),
      agentToken,
    ).send({ status: 'signe' });
    expect(refusedAgain.status).toBe(403);
    expect(refusedAgain.body.code).toBe('close_deal_required');

    // L'admin est exempté du gate métier (il garde la main pour corriger).
    const adminSigned = await auth(
      request(app).put(`/api/deals/${deal2.id}`),
      adminToken,
    ).send({ status: 'signe' });
    expect(adminSigned.status, JSON.stringify(adminSigned.body)).toBe(200);
    expect(adminSigned.body.status).toBe('signe');
  });

  it('refuse une liste de capacités vide et les capacités inconnues', async () => {
    const empty = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({
      action: 'grant',
      userId: agentId,
      source: 'admin_override',
      capabilities: [],
      reason: 'Validation du refus de capacités vides',
    });
    expect(empty.status).toBe(400);

    const unknown = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({
      action: 'grant',
      userId: agentId,
      source: 'admin_override',
      capabilities: ['teleport'],
      reason: 'Validation du refus d’une capacité inconnue',
    });
    expect(unknown.status).toBe(400);
  });
});
