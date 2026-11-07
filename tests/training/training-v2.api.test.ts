import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sql } from 'drizzle-orm';
import { PublicationDialog } from '../../src/components/admin/TrainingReviewConsole';
import { publicationBlockers } from '../../src/components/admin/trainingReview';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * API FORMATION V2 — l'application Express RÉELLE, sur PGlite.
 *
 * Ce que cette suite verrouille (exigences C4) :
 *   1. un programme `draft` est invisible pour l'agent (catalogue vide + 404) ;
 *   2. un quiz tire `draw_count` questions dans la banque (5 parmi 10) ;
 *   3. AUCUNE réponse agent ne contient les champs du corrigé
 *      (`correct_index`, `rubric`, `expected_points`, `scoring_strategy`,
 *      `answer_key`, `rationale`) — test par sérialisation récursive ;
 *   4. la note est calculée côté serveur (choix corrects → 100) ;
 *   5. une réponse ouverte / simulation reste `pending_review` SANS score
 *      jusqu'à `grade` ;
 *   6. une publication sans `confirm: true` est refusée ;
 *   7. publier archive l'ancien programme et révoque les N1 actives avec
 *      `revoke_reason = 'program_replaced'` ;
 *   8. le manager ne voit et n'écrit QUE dans son périmètre.
 *
 * Le contenu est volontairement petit mais il porte les mêmes formes que le
 * pack : corrigés en `training_scoring_keys`, `correct_index`/`rationale`
 * neutralisés dans les tables publiques, rubriques uniquement côté serveur.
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

const PASSWORD = 'training-v2-password';

/** Valeurs secrètes plantées dans les corrigés : elles ne doivent JAMAIS sortir. */
const QUIZ_SECRET = 'TOPSECRET-QUIZ-CORRECTION';
const DECISION_SECRET = 'TOPSECRET-DECISION-CORRECTION';
const OPEN_SECRET = 'TOPSECRET-OPEN-RUBRIC';
const SIMULATION_SECRET = 'TOPSECRET-SIMULATION-RUBRIC';
const FINAL_SECRET = 'TOPSECRET-FINAL-ANSWER-KEY';

/** Noms de champs qui n'appartiennent qu'à `training_scoring_keys`. */
const FORBIDDEN_FIELDS = [
  'correct_index',
  'rubric',
  'expected_points',
  'scoring_strategy',
  'answer_key',
  'rationale',
];

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentToken = '';
let peerToken = '';
let frAgentToken = '';
let outOfScopeToken = '';
let managerToken = '';
let startAgentToken = '';
let examAgentToken = '';

let agentId = 0;
let peerId = 0;
let frAgentId = 0;
let deAgentId = 0;
let outOfScopeId = 0;
let startAgentId = 0;
let examAgentId = 0;

let draftProgramId = 0;
let oldProgramId = 0;
let peerProgramId = 0;
let peerModuleId = 0;
let peerLessonId = 0;
let moduleId = 0;
let lessonOneId = 0;
let lessonTwoId = 0;
let quizId = 0;
let openAnswerId = 0;
let decisionCaseId = 0;
let simulationId = 0;
let examVariantId = 0;

const auth = (req: request.Test, token: string) => req.set('Authorization', `Bearer ${token}`);

async function rows<T = Record<string, unknown>>(statement: ReturnType<typeof sql>): Promise<T[]> {
  const result = (await db.execute(statement)) as { rows?: unknown } | null;
  return Array.isArray(result?.rows) ? (result!.rows as T[]) : [];
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token as string;
}

async function insertUser(input: {
  name: string;
  email: string;
  role: string;
  country: string;
  departmentId?: number | null;
}): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({
      name: input.name,
      email: input.email,
      password: await hashPassword(PASSWORD),
      role: input.role,
      country: input.country,
      departmentId: input.departmentId ?? null,
    })
    .returning();
  return row.id as number;
}

/* ------------------------------------------------------------------ *
 * Asserts de non-fuite
 * ------------------------------------------------------------------ */

/** Échoue si un nom de champ du corrigé apparaît, à n'importe quelle profondeur. */
function assertNoScoringFields(body: unknown): void {
  const seen: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (FORBIDDEN_FIELDS.includes(key)) seen.push(key);
        walk(child);
      }
    }
  };
  walk(body);
  expect(seen, `champs de corrigé exposés : ${seen.join(', ')}`).toEqual([]);

  // Deuxième barrière : les noms snake_case ne doivent pas non plus apparaître
  // dans une chaîne (clé JSON imbriquée, texte d'erreur, etc.).
  const serialized = JSON.stringify(body ?? null).toLowerCase();
  for (const field of FORBIDDEN_FIELDS) {
    expect(serialized, `« ${field} » présent dans la réponse sérialisée`).not.toContain(field);
  }
}

function assertNoSecrets(body: unknown, secrets: string[] = [
  QUIZ_SECRET,
  DECISION_SECRET,
  OPEN_SECRET,
  SIMULATION_SECRET,
  FINAL_SECRET,
]): void {
  const serialized = JSON.stringify(body ?? null);
  for (const secret of secrets) {
    expect(serialized, `secret de corrigé exposé : ${secret}`).not.toContain(secret);
  }
}

/* ------------------------------------------------------------------ *
 * Seed
 * ------------------------------------------------------------------ */

async function seedDraftProgram(): Promise<void> {
  // Ancien programme publié de la même locale : il doit être archivé à la
  // publication du nouveau (et il rend le test « draft invisible » réaliste).
  const [oldProgram] = await rows<{ id: number }>(sql`
    INSERT INTO training_programs (key, title, version, locale, market, status)
    VALUES ('legacy-ch', 'Ancien programme CH', 'v0', 'fr-CH', 'CH', 'published')
    RETURNING id
  `);
  oldProgramId = oldProgram.id;

  const [program] = await rows<{ id: number }>(sql`
    INSERT INTO training_programs (key, title, version, locale, market, status)
    VALUES ('test-v2', 'Programme V2 de test', '1.0.0', 'fr-CH', 'CH', 'draft')
    RETURNING id
  `);
  draftProgramId = program.id;

  // Programme voisin (même locale, toujours draft) : sa publication ne doit
  // jamais être affectée par celle de `test-v2`. Comme l'import réel, ses
  // modules et leçons naissent non publiés.
  const [peerProgram] = await rows<{ id: number }>(sql`
    INSERT INTO training_programs (key, title, version, locale, market, status)
    VALUES ('peer-v2', 'Programme voisin', '0.9.0', 'fr-CH', 'CH', 'draft')
    RETURNING id
  `);
  peerProgramId = peerProgram.id;
  const [peerModule] = await rows<{ id: number }>(sql`
    INSERT INTO training_modules
      (program_id, key, title, objective, description, order_index, duration_minutes,
       language, locale, content_version, competencies, is_required, is_published, is_archived)
    VALUES (${peerProgramId}, 'PEER-M1', 'Module voisin', 'Objectif voisin', 'Description voisine',
            1, 15, 'fr', 'fr-CH', '0.9.0', '[]'::jsonb, TRUE, FALSE, FALSE)
    RETURNING id
  `);
  peerModuleId = peerModule.id;
  const [peerLesson] = await rows<{ id: number }>(sql`
    INSERT INTO training_lessons (module_id, program_id, key, title, body, kind, order_index, is_published)
    VALUES (${peerModuleId}, ${peerProgramId}, 'PEER-M1-L01', 'Leçon voisine', 'Corps voisin',
            'lesson', 1, FALSE)
    RETURNING id
  `);
  peerLessonId = peerLesson.id;

  // Le contenu `test-v2` reproduit l'import réel : tout naît non publié. Seule
  // la publication doit rendre les modules/leçons visibles.
  const [module] = await rows<{ id: number }>(sql`
    INSERT INTO training_modules
      (program_id, key, title, objective, description, order_index, duration_minutes,
       language, locale, content_version, competencies, is_required, is_published, is_archived)
    VALUES (${draftProgramId}, 'M1', 'Module 1', 'Objectif 1', 'Description 1', 1, 30,
            'fr', 'fr-CH', '1.0.0', '[]'::jsonb, TRUE, FALSE, FALSE)
    RETURNING id
  `);
  moduleId = module.id;

  const [lessonOne] = await rows<{ id: number }>(sql`
    INSERT INTO training_lessons (module_id, program_id, key, title, body, kind, order_index, is_published)
    VALUES (${moduleId}, ${draftProgramId}, 'M1-L01', 'Leçon 1', 'Corps 1', 'lesson', 1, FALSE)
    RETURNING id
  `);
  lessonOneId = lessonOne.id;
  const [lessonTwo] = await rows<{ id: number }>(sql`
    INSERT INTO training_lessons (module_id, program_id, key, title, body, kind, order_index, is_published)
    VALUES (${moduleId}, ${draftProgramId}, 'M1-L02', 'Leçon 2', 'Corps 2', 'lesson', 2, FALSE)
    RETURNING id
  `);
  lessonTwoId = lessonTwo.id;

  // Quiz : 10 questions, tirage 5, seuil 80, 3 tentatives.
  const [quiz] = await rows<{ id: number }>(sql`
    INSERT INTO training_quizzes
      (module_id, program_id, key, title, kind, passing_score, max_attempts, draw_count, is_published)
    VALUES (${moduleId}, ${draftProgramId}, 'M1-QUIZ', 'Quiz M1', 'module', 80, 3, 5, FALSE)
    RETURNING id
  `);
  quizId = quiz.id;

  const scoringAnswers: Record<string, unknown> = {};
  for (let index = 1; index <= 10; index += 1) {
    const key = `Q${index}`;
    await db.execute(sql`
      INSERT INTO training_questions
        (quiz_id, program_id, key, prompt, options, correct_index, explanation, order_index)
      VALUES (${quizId}, ${draftProgramId}, ${key}, ${`Question ${index}`},
              ${JSON.stringify(['Option A', 'Option B', 'Option C', 'Option D'])}::jsonb,
              0, '', ${index})
    `);
    scoringAnswers[key] = {
      question_id: key,
      correct_index: 2,
      rationale: QUIZ_SECRET,
      max_points: 1,
    };
  }
  await db.execute(sql`
    INSERT INTO training_scoring_keys (assessment_type, assessment_id, payload)
    VALUES ('quiz', ${quizId}, ${JSON.stringify({
      answers: scoringAnswers,
      draw_count: 5,
    })}::jsonb)
  `);

  const [open] = await rows<{ id: number }>(sql`
    INSERT INTO training_open_answers (module_id, key, prompt, max_score, order_index, is_published)
    VALUES (${moduleId}, 'OPEN-1', 'Expliquez la règle', 10, 1, FALSE)
    RETURNING id
  `);
  openAnswerId = open.id;
  await db.execute(sql`
    INSERT INTO training_scoring_keys (assessment_type, assessment_id, payload)
    VALUES ('open', ${openAnswerId}, ${JSON.stringify({
      question_id: 'OPEN-1',
      rubric: { criteria: [{ name: 'rule', points: 4 }] },
      rationale: OPEN_SECRET,
      expected_points: 10,
      max_points: 10,
    })}::jsonb)
  `);

  const [decision] = await rows<{ id: number }>(sql`
    INSERT INTO training_decision_cases
      (module_id, key, context, options, correct_index, rationale, order_index, is_published)
    VALUES (${moduleId}, 'CASE-1', 'Un prospect dit stop.', 
            ${JSON.stringify(['Rappeler', 'Ne plus appeler', 'Vendre'])}::jsonb,
            0, '', 1, FALSE)
    RETURNING id
  `);
  decisionCaseId = decision.id;
  await db.execute(sql`
    INSERT INTO training_scoring_keys (assessment_type, assessment_id, payload)
    VALUES ('decision', ${decisionCaseId}, ${JSON.stringify({
      question_id: 'CASE-1',
      correct_index: 1,
      rationale: DECISION_SECRET,
      scoring_strategy: 'exact_decision_with_reason',
      max_points: 5,
    })}::jsonb)
  `);

  const [simulation] = await rows<{ id: number }>(sql`
    INSERT INTO training_simulations
      (module_id, key, title, scenario, max_score, order_index, is_published)
    VALUES (${moduleId}, 'SIM-1', 'Simulation 1', 'Scénario 1', 20, 1, FALSE)
    RETURNING id
  `);
  simulationId = simulation.id;
  await db.execute(sql`
    INSERT INTO training_scoring_keys (assessment_type, assessment_id, payload)
    VALUES ('simulation', ${simulationId}, ${JSON.stringify({
      simulation: { id: 'SIM-1' },
      rubric: { criteria: [{ name: 'ouverture', points: 20 }] },
      rationale: SIMULATION_SECRET,
    })}::jsonb)
  `);

  const [variant] = await rows<{ id: number }>(sql`
    INSERT INTO training_exam_variants
      (program_id, key, variant, title, passing_score, composition, is_published)
    VALUES (${draftProgramId}, 'FINAL-A', 'A', 'Examen final A', 90,
            ${JSON.stringify({
              parts: [
                { name: 'written', time_minutes: 20, question_ids: ['Q1', 'Q2'] },
                { name: 'simulation', time_minutes: 16, simulation_ids: ['SIM-1'] },
              ],
              question_ids: ['Q1', 'Q2'],
              open_ids: ['OPEN-1'],
              decision_ids: ['CASE-1'],
              simulation_ids: ['SIM-1'],
              counts: { mcq: 2, open: 1, decision: 1, simulation: 1 },
              estimated_minutes: 40,
              critical_compliance_must_pass: true,
            })}::jsonb,
            FALSE)
    RETURNING id
  `);
  examVariantId = variant.id;
  await db.execute(sql`
    INSERT INTO training_scoring_keys (assessment_type, assessment_id, payload)
    VALUES ('final', ${examVariantId}, ${JSON.stringify({
      answer_key: {
        Q1: { correct_index: 2, rationale: FINAL_SECRET },
        Q2: { correct_index: 2, rationale: FINAL_SECRET },
        'CASE-1': { correct_index: 1, rationale: FINAL_SECRET },
      },
    })}::jsonb)
  `);

  // File de revue : 2 entrées, d'abord pending (la publication doit être
  // bloquée), puis approuvées dans le test.
  await db.execute(sql`
    INSERT INTO training_review_queue (program_id, item_type, item_ref, status)
    VALUES (${draftProgramId}, 'quiz', 'REVIEW-1', 'pending'),
           (${draftProgramId}, 'open', 'REVIEW-2', 'pending')
  `);

  await db.execute(sql`
    INSERT INTO training_market_approvals (market, locale, status)
    VALUES ('CH', 'fr-CH', 'needs_review')
  `);

  // Certifications N1 actives : elles doivent être révoquées à la publication.
  await db.execute(sql`
    INSERT INTO training_certifications
      (user_id, level, source, status, score, issued_at, content_version)
    VALUES (${agentId}, 'N1', 'assessment', 'active', 100, NOW(), 'v0'),
           (${peerId}, 'N1', 'assessment', 'active', 100, NOW(), 'v0')
  `);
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

  const [deptA] = await db.insert(schema.departments).values({ name: 'Périmètre A' }).returning();
  const [deptB] = await db.insert(schema.departments).values({ name: 'Périmètre B' }).returning();

  await insertUser({ name: 'Admin V2', email: 'admin-v2@test.ch', role: 'admin', country: 'CH' });
  await insertUser({
    name: 'Manager A',
    email: 'manager-v2@test.ch',
    role: 'manager',
    country: 'CH',
    departmentId: deptA.id,
  });
  agentId = await insertUser({
    name: 'Agent A',
    email: 'agent-v2@test.ch',
    role: 'agent',
    country: 'CH',
    departmentId: deptA.id,
  });
  peerId = await insertUser({
    name: 'Agent Pair',
    email: 'peer-v2@test.ch',
    role: 'agent',
    country: 'CH',
    departmentId: deptA.id,
  });
  frAgentId = await insertUser({
    name: 'Agent FR',
    email: 'agent-fr-v2@test.ch',
    role: 'agent',
    country: 'FR',
    departmentId: deptA.id,
  });
  outOfScopeId = await insertUser({
    name: 'Agent Hors Scope',
    email: 'agent-b-v2@test.ch',
    role: 'agent',
    country: 'CH',
    departmentId: deptB.id,
  });
  startAgentId = await insertUser({
    name: 'Agent Start',
    email: 'agent-start-v2@test.ch',
    role: 'agent',
    country: 'CH',
    departmentId: deptA.id,
  });
  examAgentId = await insertUser({
    name: 'Agent Examen',
    email: 'agent-exam-v2@test.ch',
    role: 'agent',
    country: 'CH',
    departmentId: deptA.id,
  });

  await seedDraftProgram();

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-v2@test.ch');
  agentToken = await login('agent-v2@test.ch');
  peerToken = await login('peer-v2@test.ch');
  frAgentToken = await login('agent-fr-v2@test.ch');
  outOfScopeToken = await login('agent-b-v2@test.ch');
  managerToken = await login('manager-v2@test.ch');
  startAgentToken = await login('agent-start-v2@test.ch');
  examAgentToken = await login('agent-exam-v2@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

/* ======================================================================== *
 * 1. AVANT PUBLICATION — LE DRAFT N'EXISTE PAS
 * ======================================================================== */

describe('Formation V2 — avant publication', () => {
  it('cache complètement un programme draft dans le catalogue agent', async () => {
    const res = await auth(request(app).get('/api/training/v2/catalog'), agentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    assertNoScoringFields(res.body);
    assertNoSecrets(res.body);

    expect(res.body.locale).toBe('fr-CH');
    // Le seul programme publié est l'ancien : le draft n'apparaît nulle part.
    expect(res.body.program?.key).not.toBe('test-v2');
    expect(res.body.modules.map((m: any) => m.key)).not.toContain('M1');
  });

  it('renvoie 404 sur un module d’un programme draft', async () => {
    const res = await auth(request(app).get('/api/training/v2/modules/M1'), agentToken);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('module_not_found');
    assertNoScoringFields(res.body);
  });

  it('refuse une publication sans confirm=true', async () => {
    const res = await auth(
      request(app).post('/api/admin/training/v2/publications'),
      adminToken,
    ).send({ programId: draftProgramId, reason: 'On publie' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('confirm_required');

    const resFalse = await auth(
      request(app).post('/api/admin/training/v2/publications'),
      adminToken,
    ).send({ programId: draftProgramId, confirm: false, reason: 'On publie' });
    expect(resFalse.status).toBe(400);
    expect(resFalse.body.code).toBe('confirm_required');
  });

  it('refuse une publication dont les conditions ne sont pas réunies', async () => {
    const res = await auth(
      request(app).post('/api/admin/training/v2/publications'),
      adminToken,
    ).send({ programId: draftProgramId, confirm: true, reason: 'On publie' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('publication_blocked');
    const codes = (res.body.details.blockers as Array<{ code: string }>).map((b) => b.code);
    expect(codes).toContain('review_pending');
    expect(codes).toContain('market_not_approved');
  });

  it('expose l’impact AVANT confirmation : N1 de la locale publiée uniquement', async () => {
    // Deux agents hors fr-CH, avec une N1 active : ils ne doivent PAS être
    // comptés dans l'impact d'une publication fr-CH.
    deAgentId = await insertUser({
      name: 'Agent DE',
      email: 'agent-de-v2@test.ch',
      role: 'agent',
      country: 'DE',
    });
    // Repli CH→de-DE : un agent suisse germanophone (qualifié de-DE, non
    // qualifié fr-CH) relève de de-DE, pas de fr-CH.
    const chDeAgentId = await insertUser({
      name: 'Agent CH allemand',
      email: 'agent-ch-de-v2@test.ch',
      role: 'agent',
      country: 'CH',
    });
    await db.execute(sql`
      INSERT INTO training_language_qualifications
        (user_id, locale, status, qualified_at)
      VALUES (${chDeAgentId}, 'de-DE', 'qualified', NOW())
    `);
    await db.execute(sql`
      INSERT INTO training_certifications
        (user_id, level, source, status, score, issued_at, content_version)
      VALUES (${frAgentId}, 'N1', 'legacy', 'active', NULL, NOW(), 'v0'),
             (${deAgentId}, 'N1', 'legacy', 'active', NULL, NOW(), 'v0'),
             (${chDeAgentId}, 'N1', 'legacy', 'active', NULL, NOW(), 'v0')
    `);

    const res = await auth(
      request(app).get(
        `/api/admin/training/v2/publications/impact?programId=${draftProgramId}`,
      ),
      adminToken,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // Les deux N1 fr-CH connues (agent + pair) sont comptées ; FR, DE et le
    // Suisse germanophone (de-DE) non.
    expect(res.body).toEqual({ locale: 'fr-CH', agentsAffected: 2 });

    // Un programme de-DE (draft) : l'impact couvre DE + le repli CH→de-DE.
    const [deProgram] = await rows<{ id: number }>(sql`
      INSERT INTO training_programs (key, title, version, locale, market, status)
      VALUES ('impact-de', 'Impact DE', 'de-v1', 'de-DE', 'DE', 'draft')
      RETURNING id
    `);
    const deImpact = await auth(
      request(app).get(
        `/api/admin/training/v2/publications/impact?programId=${deProgram.id}`,
      ),
      adminToken,
    );
    expect(deImpact.status, JSON.stringify(deImpact.body)).toBe(200);
    expect(deImpact.body).toEqual({ locale: 'de-DE', agentsAffected: 2 });

    const missingParam = await auth(
      request(app).get('/api/admin/training/v2/publications/impact'),
      adminToken,
    );
    expect(missingParam.status).toBe(400);
    expect(missingParam.body.code).toBe('invalid_program_id');
  });

  it('la console rend le refus de publication et l’avertissement de révocation', async () => {
    const res = await auth(request(app).get('/api/admin/training/v2/programs'), adminToken);
    const draft = res.body.programs.find((program: any) => program.id === draftProgramId);
    expect(draft).toBeTruthy();

    const blockers = publicationBlockers(draft);
    expect(blockers.map((blocker) => blocker.code)).toEqual(
      expect.arrayContaining(['review_pending', 'market_not_approved']),
    );

    const html = renderToStaticMarkup(
      createElement(PublicationDialog, {
        open: true,
        program: draft,
        blockers,
        onClose: () => {},
        onConfirm: () => {},
      }),
    );

    expect(html).toContain('Les formations initiales validées de la locale');
    expect(html).toContain('sont révoquées');
    expect(html).toContain('repasser le parcours');
    expect(html).toContain('Publication refusée');
    expect(html).toMatch(/type="submit"[^>]*disabled/);
    // Le rendu ne peut pas transporter un secret de correction : il ne reçoit
    // déjà aucune donnée de ce type.
    expect(html).not.toContain(QUIZ_SECRET);
  });
});

/* ======================================================================== *
 * 2. PUBLICATION — AUDIT, ARCHIVAGE, RÉVOCATION N1
 * ======================================================================== */

describe('Formation V2 — publication', () => {
  it('publie après revue + marché approuvés, archive l’ancien et révoque les N1', async () => {
    const reviewItems = await rows<{ id: number }>(sql`
      SELECT id FROM training_review_queue WHERE program_id = ${draftProgramId} ORDER BY id
    `);
    expect(reviewItems).toHaveLength(2);
    for (const item of reviewItems) {
      const decision = await auth(
        request(app).post(`/api/admin/training/v2/review/${item.id}/decision`),
        adminToken,
      ).send({ decision: 'approve', notes: 'Relu' });
      expect(decision.status, JSON.stringify(decision.body)).toBe(200);
      expect(decision.body.status).toBe('approved');
    }

    const market = await auth(
      request(app).post('/api/admin/training/v2/markets/CH/approval'),
      adminToken,
    ).send({ locale: 'fr-CH', status: 'approved', evidence: 'Décision COMEX' });
    expect(market.status, JSON.stringify(market.body)).toBe(200);
    expect(market.body.status).toBe('approved');

    const published = await auth(
      request(app).post('/api/admin/training/v2/publications'),
      adminToken,
    ).send({ programId: draftProgramId, confirm: true, reason: 'Passage en production CH' });
    expect(published.status, JSON.stringify(published.body)).toBe(201);
    expect(published.body.publication.locale).toBe('fr-CH');
    expect(published.body.archivedProgramId).toBe(oldProgramId);
    // 2 N1 actives fr-CH (agent + pair) révoquées ; les locales FR et DE
    // conservent leur N1.
    expect(published.body.revokedCertifications).toBe(2);
    expect(published.body.impact).toEqual({ locale: 'fr-CH', agentsAffected: 2 });
    expect(published.body.publishedContent.quizzes).toBe(1);

    // Le flip de publication couvre AUSSI modules et leçons : sans lui, le
    // catalogue et le gate resteraient vides malgré le statut `published`.
    const contentRows = await rows<{
      module_published: boolean;
      lesson_published: boolean;
      peer_module_published: boolean;
      peer_lesson_published: boolean;
    }>(sql`
      SELECT
        (SELECT is_published FROM training_modules WHERE id = ${moduleId}) AS module_published,
        (SELECT is_published FROM training_lessons WHERE id = ${lessonOneId}) AS lesson_published,
        (SELECT is_published FROM training_modules WHERE id = ${peerModuleId}) AS peer_module_published,
        (SELECT is_published FROM training_lessons WHERE id = ${peerLessonId}) AS peer_lesson_published
    `);
    expect(contentRows[0]).toEqual({
      module_published: true,
      lesson_published: true,
      peer_module_published: false,
      peer_lesson_published: false,
    });

    // `getCatalog` (catalogue legacy) lit `is_published` sans filtrer par
    // programme : les modules publiés doivent y être visibles, et le module du
    // programme voisin ne doit pas l'être.
    const legacyCatalog = await auth(request(app).get('/api/training/catalog'), agentToken);
    expect(legacyCatalog.status, JSON.stringify(legacyCatalog.body)).toBe(200);
    const legacyKeys = legacyCatalog.body.modules.map((m: any) => m.key);
    expect(legacyKeys).toContain('M1');
    expect(legacyKeys).not.toContain('PEER-M1');

    const programs = await rows<{ id: number; status: string }>(sql`
      SELECT id, status FROM training_programs WHERE id IN (${oldProgramId}, ${draftProgramId})
    `);
    const statusById = new Map(programs.map((row) => [row.id, row.status]));
    expect(statusById.get(oldProgramId)).toBe('archived');
    expect(statusById.get(draftProgramId)).toBe('published');

    const certs = await rows<{ user_id: number; status: string; revoke_reason: string }>(sql`
      SELECT user_id, status, revoke_reason FROM training_certifications
       WHERE user_id IN (${agentId}, ${peerId}) ORDER BY user_id
    `);
    expect(certs).toHaveLength(2);
    for (const cert of certs) {
      expect(cert.status).toBe('revoked');
      expect(cert.revoke_reason).toBe('program_replaced');
    }

    // Les N1 des AUTRES locales restent actives : publier fr-CH ne révoque
    // pas les agents fr-FR / de-DE.
    const untouched = await rows<{ user_id: number; status: string }>(sql`
      SELECT user_id, status FROM training_certifications
       WHERE user_id IN (${frAgentId}, ${deAgentId}) ORDER BY user_id
    `);
    expect(untouched).toHaveLength(2);
    for (const cert of untouched) expect(cert.status).toBe('active');

    // Repli de locale : fr-FR n'a AUCUN programme V2 publié ⇒ le gate évalue
    // le programme legacy `crm-n1` et conserve l'accès N1.
    const frStatus = await auth(request(app).get('/api/training/status'), frAgentToken);
    expect(frStatus.status, JSON.stringify(frStatus.body)).toBe(200);
    expect(frStatus.body.allowed).toBe(true);
    expect(frStatus.body.locale).toBe('fr-FR');
    expect(frStatus.body.programKey).toBe('crm-n1');

    const audits = await rows<{ action: string }>(sql`
      SELECT action FROM audit_log WHERE action IN
        ('training_review_decision', 'training_market_approval', 'training_program_publish')
    `);
    const actions = audits.map((row) => row.action);
    expect(actions).toContain('training_program_publish');
    expect(actions).toContain('training_market_approval');
    expect(actions).toContain('training_review_decision');
  });
});

/* ======================================================================== *
 * 3. APRÈS PUBLICATION — CATALOGUE, NON-FUITE, TIRAGE, NOTATION
 * ======================================================================== */

describe('Formation V2 — catalogue publié', () => {
  it('expose le programme publié et la progression de l’agent connecté', async () => {
    const res = await auth(request(app).get('/api/training/v2/catalog'), agentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    assertNoScoringFields(res.body);
    assertNoSecrets(res.body);

    expect(res.body.program.key).toBe('test-v2');
    expect(res.body.program.status).toBe('published');
    expect(res.body.modules).toHaveLength(1);
    expect(res.body.modules[0]).toMatchObject({
      key: 'M1',
      lessonsTotal: 2,
      lessonsCompleted: 0,
      status: 'not_started',
    });
    expect(res.body.modules[0].quiz.drawCount).toBe(5);
  });

  it('ne montre JAMAIS les corrigés dans le détail d’un module', async () => {
    const res = await auth(request(app).get('/api/training/v2/modules/M1'), agentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    assertNoScoringFields(res.body);
    assertNoSecrets(res.body);

    expect(res.body.quiz.questions).toHaveLength(10);
    for (const question of res.body.quiz.questions) {
      expect(question.correctIndex).toBeUndefined();
      expect(question.explanation).toBeUndefined();
      expect(Object.keys(question).sort()).toEqual(['id', 'key', 'options', 'orderIndex', 'prompt']);
    }
    for (const item of res.body.decisionCases) {
      expect(item.correctIndex).toBeUndefined();
      expect(item.rationale).toBeUndefined();
    }
    expect(res.body.simulations[0].rubric).toBeUndefined();
    // La composition d'examen ne livre pas les identifiants de questions.
    expect(res.body.exams[0].composition.question_ids).toBeUndefined();
    expect(res.body.exams[0].composition.counts).toMatchObject({ mcq: 2, open: 1, decision: 1, simulation: 1 });
  });

  it('tire 5 questions parmi 10 et note côté serveur', async () => {
    // Toutes les bonnes réponses sont l'index 2 dans les corrigés.
    const answers = Array.from({ length: 10 }, (_, index) => ({
      questionKey: `Q${index + 1}`,
      selectedIndex: 2,
    }));
    const res = await auth(
      request(app).post(`/api/training/v2/quizzes/${quizId}/attempt`),
      agentToken,
    ).send({ answers });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    assertNoScoringFields(res.body);

    expect(res.body.drawnCount).toBe(5);
    expect(res.body.results).toHaveLength(5);
    expect(new Set(res.body.results.map((r: any) => r.questionKey)).size).toBe(5);
    expect(res.body.score).toBe(100);
    expect(res.body.passed).toBe(true);
    expect(res.body.attemptsUsed).toBe(1);

    // Le débriefing est bien livré APRÈS la tentative : la correction existe,
    // mais sous les noms d'API, jamais sous ceux du corrigé.
    expect(typeof res.body.results[0].correctIndex).toBe('number');
    expect(typeof res.body.results[0].explanation).toBe('string');
  });

  it('refuse une tentative au-delà de max_attempts', async () => {
    const answers = Array.from({ length: 10 }, (_, index) => ({
      questionKey: `Q${index + 1}`,
      selectedIndex: 0,
    }));
    await auth(request(app).post(`/api/training/v2/quizzes/${quizId}/attempt`), agentToken).send({ answers });
    await auth(request(app).post(`/api/training/v2/quizzes/${quizId}/attempt`), agentToken).send({ answers });
    const fourth = await auth(
      request(app).post(`/api/training/v2/quizzes/${quizId}/attempt`),
      agentToken,
    ).send({ answers });
    expect(fourth.status).toBe(409);
    expect(fourth.body.code).toBe('max_attempts_reached');
  });

  it('marque une leçon et recalcule la progression du module', async () => {
    const res = await auth(
      request(app).post(`/api/training/v2/lessons/${lessonOneId}/progress`),
      agentToken,
    ).send({ status: 'completed' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.lesson.status).toBe('completed');
    expect(res.body.module).toMatchObject({ key: 'M1', percent: 50, status: 'in_progress' });

    const peer = await auth(request(app).get('/api/training/v2/catalog'), peerToken);
    expect(peer.body.modules[0].lessonsCompleted).toBe(0);

    // La leçon du programme draft d'une AUTRE locale n'est pas touchable non plus.
    const fr = await auth(
      request(app).post(`/api/training/v2/lessons/${lessonTwoId}/progress`),
      frAgentToken,
    ).send({ status: 'completed' });
    expect(fr.status).toBe(404);
  });
});

/* ======================================================================== *
 * 4. PRODUCTIONS HUMAINES — PAS DE NOTE AVANT GRADE
 * ======================================================================== */

describe('Formation V2 — productions humaines', () => {
  it('soumet une réponse ouverte en pending_review, sans score', async () => {
    const res = await auth(
      request(app).post(`/api/training/v2/open-answers/${openAnswerId}/attempt`),
      agentToken,
    ).send({ text: 'Une fiche attribuée n’est pas une permission de contacter.' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    assertNoScoringFields(res.body);
    assertNoSecrets(res.body);
    expect(res.body.status).toBe('pending_review');
    expect(res.body.score).toBeNull();
    expect(res.body.maxScore).toBe(10);
  });

  it('note un cas décisionnel côté serveur', async () => {
    const res = await auth(
      request(app).post(`/api/training/v2/decision-cases/${decisionCaseId}/attempt`),
      agentToken,
    ).send({ selectedIndex: 1, justification: 'Le prospect a dit stop.' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    assertNoScoringFields(res.body);
    expect(res.body.correct).toBe(true);
    expect(res.body.score).toBe(100);
    expect(res.body.correctIndex).toBe(1);
  });

  it('soumet une simulation en pending_review, sans rubrique ni score', async () => {
    const res = await auth(
      request(app).post(`/api/training/v2/simulations/${simulationId}/attempt`),
      agentToken,
    ).send({ trace: 'Bonjour, je vérifie d’abord votre statut…' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    assertNoScoringFields(res.body);
    assertNoSecrets(res.body);
    expect(res.body.status).toBe('pending_review');
    expect(res.body.score).toBeNull();
  });

  it('ne délivre la note d’une ouverte qu’après grade admin', async () => {
    const before = await auth(request(app).get('/api/training/v2/me'), agentToken);
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    assertNoScoringFields(before.body);
    const pending = before.body.attempts.find(
      (a: any) => a.assessmentType === 'open' && a.status === 'pending_review',
    );
    expect(pending).toBeTruthy();
    expect(pending.score).toBeNull();

    const graded = await auth(
      request(app).post(`/api/admin/training/v2/attempts/${pending.id}/grade`),
      adminToken,
    ).send({
      points: 8,
      feedback: 'Bonne règle, action à préciser.',
      rubric: { rule: 4, action: 3, limit: 1 },
    });
    expect(graded.status, JSON.stringify(graded.body)).toBe(200);
    expect(graded.body.score).toBe(80);
    expect(graded.body.points).toBe(8);

    const gradeAudits = await rows<{ action: string }>(sql`
      SELECT action FROM audit_log WHERE action = 'training_attempt_grade'
    `);
    expect(gradeAudits.length).toBeGreaterThanOrEqual(1);

    const after = await auth(request(app).get('/api/training/v2/me'), agentToken);
    const gradedAttempt = after.body.attempts.find((a: any) => a.id === pending.id);
    expect(gradedAttempt.status).toBe('graded');
    expect(gradedAttempt.score).toBe(80);
    expect(gradedAttempt.feedback).toContain('Bonne règle');
  });

  it('refuse la notation manuelle d’un QCM (auto-noté)', async () => {
    const [quizAttempt] = await rows<{ id: number }>(sql`
      SELECT id FROM training_attempts
       WHERE user_id = ${agentId} AND assessment_type = 'quiz'
       ORDER BY id LIMIT 1
    `);
    const res = await auth(
      request(app).post(`/api/admin/training/v2/attempts/${quizAttempt.id}/grade`),
      adminToken,
    ).send({ points: 5 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('attempt_not_gradable');
  });
});

/* ======================================================================== *
 * 5. EXAMEN FINAL — COMPOSITION, SEUIL, REVUE DES PRODUCTIONS
 * ======================================================================== */

describe('Formation V2 — examen final', () => {
  it('soumet FINAL-A complet et recompose la note après les grades', async () => {
    const before = await auth(
      request(app).post(`/api/training/v2/exams/${examVariantId}/attempt`),
      agentToken,
    ).send({
      mcq: [
        { questionKey: 'Q1', selectedIndex: 2 },
        { questionKey: 'Q2', selectedIndex: 2 },
      ],
      decisions: [{ questionKey: 'CASE-1', selectedIndex: 1, justification: 'Stop = stop' }],
      openAnswers: [{ key: 'OPEN-1', text: 'Une fiche n’est pas une permission.' }],
      simulations: [{ key: 'SIM-1', trace: 'Je vérifie le statut avant d’appeler.' }],
    });
    expect(before.status, JSON.stringify(before.body)).toBe(201);
    assertNoScoringFields(before.body);
    expect(before.body.pendingReview).toBe(true);
    expect(before.body.passed).toBe(false);
    expect(before.body.sections.mcq).toMatchObject({ total: 2, correct: 2 });
    expect(before.body.sections.decisions).toMatchObject({ total: 1, correct: 1 });
    expect(before.body.sections.openAnswers.pending).toBe(1);
    expect(before.body.sections.simulations.pending).toBe(1);

    // Tant que les productions ne sont pas gradées, la note finale n'est pas
    // délivrée à l'agent.
    const mePending = await auth(request(app).get('/api/training/v2/me'), agentToken);
    const finalPending = mePending.body.attempts.find((a: any) => a.assessmentType === 'final');
    expect(finalPending.status).toBe('pending_review');
    expect(finalPending.score).toBeNull();

    const openAttemptId = before.body.sections.openAnswers.attemptIds[0];
    const simulationAttemptId = before.body.sections.simulations.attemptIds[0];
    const grades: Array<[number, number]> = [
      [openAttemptId, 10],
      [simulationAttemptId, 20],
    ];
    for (const [id, points] of grades) {
      const grade = await auth(
        request(app).post(`/api/admin/training/v2/attempts/${id}/grade`),
        adminToken,
      ).send({ points, feedback: 'Production complète.' });
      expect(grade.status, JSON.stringify(grade.body)).toBe(200);
    }

    // Les deux productions étaient notées sur 10 et 20 ; la note recomposée
    // vaut 100 (auto 7/7 + manuel 30/30).
    const meAfter = await auth(request(app).get('/api/training/v2/me'), agentToken);
    const finalAfter = meAfter.body.attempts.find((a: any) => a.assessmentType === 'final');
    expect(finalAfter.status).toBe('graded');
    expect(finalAfter.score).toBe(100);
    expect(finalAfter.passed).toBe(true);
  });
});

/* ======================================================================== *
 * 6. ADMIN — PROGRAMMES, STATS, AUDIT
 * ======================================================================== */

describe('Formation V2 — console admin', () => {
  it('liste tous les programmes (draft, publié, archivé) sans corrigé', async () => {
    const res = await auth(request(app).get('/api/admin/training/v2/programs'), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const byKey = new Map(res.body.programs.map((p: any) => [p.key, p]));
    expect(byKey.get('test-v2')?.status).toBe('published');
    expect(byKey.get('legacy-ch')?.status).toBe('archived');
    expect(byKey.get('test-v2')?.modules).toBe(1);
    assertNoSecrets(res.body);
  });

  it('renvoie les volumes et le taux de complétion par module', async () => {
    const res = await auth(request(app).get('/api/admin/training/v2/stats'), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.volumes.modules).toBeGreaterThan(0);
    expect(res.body.volumes.scoringKeys).toBe(5);
    expect(res.body.reviews.approved).toBe(2);
    const moduleStats = res.body.completionByModule.find((m: any) => m.key === 'M1');
    expect(moduleStats).toBeTruthy();
    // 2 apprenants ont lu une leçon (agent), 1 module terminé (aucun ici) :
    // le taux reste calculé, jamais inventé.
    expect(moduleStats.completionRate).toBeGreaterThanOrEqual(0);
    expect(moduleStats.learners).toBeGreaterThanOrEqual(1);
  });

  it('refuse un agent sur toute la console admin', async () => {
    const programs = await auth(request(app).get('/api/admin/training/v2/programs'), agentToken);
    expect(programs.status).toBe(403);
    const stats = await auth(request(app).get('/api/admin/training/v2/stats'), agentToken);
    expect(stats.status).toBe(403);
    const publication = await auth(
      request(app).post('/api/admin/training/v2/publications'),
      agentToken,
    ).send({ programId: draftProgramId, confirm: true, reason: 'Je tente' });
    expect(publication.status).toBe(403);
  });
});

/* ======================================================================== *
 * 7. MANAGER — PÉRIMÈTRE STRICT
 * ======================================================================== */

describe('Formation V2 — manager', () => {
  it('ne liste QUE les agents de son périmètre (département + pays)', async () => {
    const res = await auth(request(app).get('/api/manager/training/agents'), managerToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const ids = res.body.agents.map((a: any) => a.id);
    expect(ids).toContain(agentId);
    expect(ids).toContain(peerId);
    // Même département mais pays FR → hors périmètre pays.
    expect(ids).not.toContain(frAgentId);
    // Même pays mais autre département → hors périmètre département.
    expect(ids).not.toContain(outOfScopeId);
  });

  it('refuse l’approbation d’un agent hors périmètre', async () => {
    const res = await auth(
      request(app).post(`/api/manager/training/agents/${outOfScopeId}/approval`),
      managerToken,
    ).send({ programId: draftProgramId });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('agent_out_of_scope');

    const language = await auth(
      request(app).post(`/api/manager/training/agents/${frAgentId}/language`),
      managerToken,
    ).send({ locale: 'fr-FR', status: 'qualified' });
    expect(language.status).toBe(403);
  });

  it('approuve nominativement et qualifie la langue d’un agent de son périmètre', async () => {
    const approval = await auth(
      request(app).post(`/api/manager/training/agents/${agentId}/approval`),
      managerToken,
    ).send({ programId: draftProgramId, notes: 'Approuvé par le manager' });
    expect(approval.status, JSON.stringify(approval.body)).toBe(201);
    expect(approval.body.programId).toBe(draftProgramId);

    const language = await auth(
      request(app).post(`/api/manager/training/agents/${agentId}/language`),
      managerToken,
    ).send({ locale: 'de-DE', status: 'qualified' });
    expect(language.status, JSON.stringify(language.body)).toBe(200);
    expect(language.body).toMatchObject({ locale: 'de-DE', status: 'qualified' });

    const list = await auth(request(app).get('/api/manager/training/agents'), managerToken);
    const agent = list.body.agents.find((a: any) => a.id === agentId);
    expect(agent.approved).toBe(true);
    expect(agent.languages).toEqual(
      expect.arrayContaining([expect.objectContaining({ locale: 'de-DE', status: 'qualified' })]),
    );
  });

  it('refuse un agent sur les routes manager', async () => {
    const res = await auth(request(app).get('/api/manager/training/agents'), agentToken);
    expect(res.status).toBe(403);
  });
});

/* ======================================================================== *
 * 8. NON-FUITE GLOBALE — TOUTES LES RÉPONSES AGENT
 * ======================================================================== */

describe('Formation V2 — non-fuite globale du corrigé', () => {
  it('aucune réponse agent ne contient un champ de training_scoring_keys', async () => {
    const responses = await Promise.all([
      auth(request(app).get('/api/training/v2/catalog'), agentToken),
      auth(request(app).get('/api/training/v2/modules/M1'), agentToken),
      auth(request(app).get('/api/training/v2/me'), agentToken),
      auth(request(app).post(`/api/training/v2/quizzes/${quizId}/attempt`), peerToken).send({
        answers: Array.from({ length: 10 }, (_, index) => ({
          questionKey: `Q${index + 1}`,
          selectedIndex: 0,
        })),
      }),
      auth(request(app).post(`/api/training/v2/open-answers/${openAnswerId}/attempt`), peerToken)
        .send({ text: 'Réponse du pair' }),
      auth(request(app).post(`/api/training/v2/decision-cases/${decisionCaseId}/attempt`), peerToken)
        .send({ selectedIndex: 0, justification: 'Je tente' }),
      auth(request(app).post(`/api/training/v2/simulations/${simulationId}/attempt`), peerToken)
        .send({ trace: 'Trace du pair' }),
    ]);

    for (const response of responses) {
      assertNoScoringFields(response.body);
      assertNoScoringFields({ nested: response.body });
    }

    // Et la base ne doit pas non plus laisser filtrer le payload brut par une
    // route de lecture : aucun corps sérialisé ne contient les secrets.
    const preAnswerBodies = responses.slice(0, 3).map((response) => response.body);
    for (const body of preAnswerBodies) assertNoSecrets(body);
  });
});

/* ======================================================================== *
 * 9. TIRAGE FIGÉ, SOUMISSION PAR TENTATIVE, COMPOSITION SERVEUR
 * ======================================================================== */

describe('Formation V2 — tentative de quiz par start/submit', () => {
  let attemptId = 0;
  let drawnKeys: string[] = [];

  it('start renvoie exactement les 5 questions tirées, sans aucun corrigé', async () => {
    const res = await auth(
      request(app).post(`/api/training/v2/quizzes/${quizId}/start`),
      startAgentToken,
    ).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    assertNoScoringFields(res.body);
    assertNoSecrets(res.body);

    expect(res.body.resumed).toBe(false);
    expect(res.body.drawnCount).toBe(5);
    expect(res.body.questions).toHaveLength(5);
    attemptId = res.body.attemptId;
    drawnKeys = res.body.questions.map((question: any) => question.key);
    expect(new Set(drawnKeys).size).toBe(5);
    for (const question of res.body.questions) {
      expect(Object.keys(question).sort()).toEqual(['id', 'key', 'options', 'orderIndex', 'prompt']);
      expect(question.correctIndex).toBeUndefined();
      expect(question.explanation).toBeUndefined();
      expect(Array.isArray(question.options)).toBe(true);
    }

    // Le draft ne consomme pas une tentative : le catalogue reste à 0.
    const catalog = await auth(request(app).get('/api/training/v2/catalog'), startAgentToken);
    expect(catalog.body.modules[0].quiz.attempts).toBe(0);
  });

  it('start est idempotent tant que la tentative n’est ni expirée ni soumise', async () => {
    const res = await auth(
      request(app).post(`/api/training/v2/quizzes/${quizId}/start`),
      startAgentToken,
    ).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.resumed).toBe(true);
    expect(res.body.attemptId).toBe(attemptId);
    expect(res.body.questions.map((question: any) => question.key)).toEqual(drawnKeys);
  });

  it('submit note la tentative côté serveur et refuse la double soumission', async () => {
    const answers = drawnKeys.map((questionKey) => ({ questionKey, selectedIndex: 2 }));
    const res = await auth(
      request(app).post(`/api/training/v2/attempts/${attemptId}/submit`),
      startAgentToken,
    ).send({ answers });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    assertNoScoringFields(res.body);
    expect(res.body.results).toHaveLength(5);
    expect(res.body.score).toBe(100);
    expect(res.body.passed).toBe(true);
    expect(res.body.attemptsUsed).toBe(1);

    const again = await auth(
      request(app).post(`/api/training/v2/attempts/${attemptId}/submit`),
      startAgentToken,
    ).send({ answers });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('attempt_already_submitted');

    const otherAgent = await auth(
      request(app).post(`/api/training/v2/attempts/${attemptId}/submit`),
      peerToken,
    ).send({ answers });
    expect(otherAgent.status).toBe(403);
    expect(otherAgent.body.code).toBe('attempt_forbidden');
  });

  it('purge un brouillon expiré et en ouvre un nouveau', async () => {
    const [expired] = await rows<{ id: number }>(sql`
      INSERT INTO training_attempts
        (user_id, quiz_id, assessment_type, score, passed, answers, rubric_scores)
      VALUES (${startAgentId}, ${quizId}, 'quiz', 0, FALSE, '[]'::jsonb,
              ${JSON.stringify({
                draft: true,
                expiresAt: new Date(Date.now() - 60_000).toISOString(),
                questionKeys: ['Q1'],
              })}::jsonb)
      RETURNING id
    `);
    const res = await auth(
      request(app).post(`/api/training/v2/quizzes/${quizId}/start`),
      startAgentToken,
    ).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.resumed).toBe(false);
    expect(res.body.attemptId).not.toBe(expired.id);
    const leftover = await rows<{ id: number }>(sql`
      SELECT id FROM training_attempts WHERE id = ${expired.id}
    `);
    expect(leftover).toHaveLength(0);
  });
});

describe('Formation V2 — composition d’examen servie par l’API', () => {
  let examAttemptId = 0;

  it('GET /exams/:variantId livre ids et énoncés, sans corrigé', async () => {
    const res = await auth(
      request(app).get(`/api/training/v2/exams/${examVariantId}`),
      examAgentToken,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    assertNoScoringFields(res.body);
    assertNoSecrets(res.body);

    expect(res.body.variant).toBe('A');
    expect(res.body.questions.map((item: any) => item.key)).toEqual(['Q1', 'Q2']);
    expect(res.body.questions[0].prompt).toBe('Question 1');
    expect(res.body.openAnswers.map((item: any) => item.key)).toEqual(['OPEN-1']);
    expect(res.body.decisions.map((item: any) => item.key)).toEqual(['CASE-1']);
    expect(res.body.simulations.map((item: any) => item.key)).toEqual(['SIM-1']);
    expect(res.body.composition.questions.map((item: any) => item.key)).toEqual(['Q1', 'Q2']);
    expect(res.body.counts).toMatchObject({ mcq: 2, open: 1, decision: 1, simulation: 1 });
    for (const question of res.body.questions) {
      expect(question.correctIndex).toBeUndefined();
      expect(question.explanation).toBeUndefined();
    }
  });

  it('start est idempotent et submit note la tentative désignée', async () => {
    const first = await auth(
      request(app).post(`/api/training/v2/exams/${examVariantId}/start`),
      examAgentToken,
    ).send({});
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    assertNoScoringFields(first.body);
    expect(first.body.resumed).toBe(false);
    expect(first.body.composition.questions).toHaveLength(2);
    examAttemptId = first.body.attemptId;

    const second = await auth(
      request(app).post(`/api/training/v2/exams/${examVariantId}/start`),
      examAgentToken,
    ).send({});
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.resumed).toBe(true);
    expect(second.body.attemptId).toBe(examAttemptId);

    const submitted = await auth(
      request(app).post(`/api/training/v2/exam-attempts/${examAttemptId}/submit`),
      examAgentToken,
    ).send({
      mcq: [
        { questionKey: 'Q1', selectedIndex: 2 },
        { questionKey: 'Q2', selectedIndex: 2 },
      ],
      decisions: [{ questionKey: 'CASE-1', selectedIndex: 1, justification: 'Stop = stop' }],
      openAnswers: [{ key: 'OPEN-1', text: 'Une fiche n’est pas une permission.' }],
      simulations: [{ key: 'SIM-1', trace: 'Je vérifie le statut avant d’appeler.' }],
    });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    assertNoScoringFields(submitted.body);
    expect(submitted.body.pendingReview).toBe(true);
    expect(submitted.body.sections.mcq).toMatchObject({ total: 2, correct: 2 });

    const again = await auth(
      request(app).post(`/api/training/v2/exam-attempts/${examAttemptId}/submit`),
      examAgentToken,
    ).send({});
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('attempt_already_submitted');

    const otherAgent = await auth(
      request(app).post(`/api/training/v2/exam-attempts/${examAttemptId}/submit`),
      peerToken,
    ).send({});
    expect(otherAgent.status).toBe(403);
    expect(otherAgent.body.code).toBe('attempt_forbidden');
  });
});

describe('Formation V2 — listes admin alimentées par le serveur', () => {
  it('GET /programs/:id détaille modules, leçons, ordre, statuts et volumes', async () => {
    const res = await auth(
      request(app).get(`/api/admin/training/v2/programs/${draftProgramId}`),
      adminToken,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    assertNoSecrets(res.body);

    expect(res.body.program.key).toBe('test-v2');
    expect(res.body.volumes).toMatchObject({
      modules: 1,
      lessons: 2,
      lessonsPublished: 2,
      quizzes: 1,
      questions: 10,
      openAnswers: 1,
      decisionCases: 1,
      simulations: 1,
      exams: 1,
    });
    expect(res.body.modules).toHaveLength(1);
    const module = res.body.modules[0];
    expect(module.key).toBe('M1');
    expect(module.orderIndex).toBe(1);
    expect(module.isPublished).toBe(true);
    expect(module.lessons.map((lesson: any) => [lesson.key, lesson.orderIndex])).toEqual([
      ['M1-L01', 1],
      ['M1-L02', 2],
    ]);
    expect(module.quiz).toMatchObject({ key: 'M1-QUIZ', questions: 10, isPublished: true });
  });

  it('GET /publications expose publicationId, locale, version et auteur', async () => {
    const res = await auth(request(app).get('/api/admin/training/v2/publications'), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const publication = res.body.items.find((item: any) => item.programId === draftProgramId);
    expect(publication).toBeTruthy();
    expect(typeof publication.publicationId).toBe('number');
    expect(publication.locale).toBe('fr-CH');
    expect(publication.version).toBe('1.0.0');
    expect(publication.author?.name).toBe('Admin V2');
  });

  it('GET /attempts/pending liste agent, module et date, filtrable par type', async () => {
    const all = await auth(
      request(app).get('/api/admin/training/v2/attempts/pending'),
      adminToken,
    );
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.items.length).toBeGreaterThan(0);
    const item = all.body.items[0];
    expect(item.agent.name).toBeTruthy();
    expect(item.agent.email).toContain('@');
    expect(item.module.title).toBeTruthy();
    expect(item.submittedAt).toBeTruthy();
    expect(item.item.maxScore).toBeGreaterThan(0);

    const opens = await auth(
      request(app).get('/api/admin/training/v2/attempts/pending?type=open'),
      adminToken,
    );
    expect(opens.status).toBe(200);
    expect(opens.body.items.every((row: any) => row.assessmentType === 'open')).toBe(true);

    const invalid = await auth(
      request(app).get('/api/admin/training/v2/attempts/pending?type=final'),
      adminToken,
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_attempt_type');
  });

  it('GET /markets liste les approbations avec statut et preuve', async () => {
    const res = await auth(request(app).get('/api/admin/training/v2/markets'), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const approval = res.body.items.find(
      (item: any) => item.market === 'CH' && item.locale === 'fr-CH',
    );
    expect(approval).toBeTruthy();
    expect(approval.status).toBe('approved');
    expect(approval.evidence).toBe('Décision COMEX');
    expect(approval.author?.name).toBe('Admin V2');
  });
});

/* ======================================================================== *
 * 10. NON-FUITE ÉTENDUE AUX NOUVEAUX ENDPOINTS
 * ======================================================================== */

describe('Formation V2 — non-fuite des nouveaux endpoints', () => {
  it('aucune composition, tentative ou liste admin n’expose un corrigé', async () => {
    const responses = await Promise.all([
      auth(request(app).get(`/api/training/v2/exams/${examVariantId}`), startAgentToken),
      auth(request(app).post(`/api/training/v2/quizzes/${quizId}/start`), startAgentToken).send({}),
      auth(request(app).post(`/api/training/v2/exams/${examVariantId}/start`), examAgentToken).send({}),
      auth(request(app).get(`/api/admin/training/v2/programs/${draftProgramId}`), adminToken),
      auth(request(app).get('/api/admin/training/v2/publications'), adminToken),
      auth(request(app).get('/api/admin/training/v2/attempts/pending'), adminToken),
      auth(request(app).get('/api/admin/training/v2/markets'), adminToken),
    ]);
    for (const response of responses) {
      expect(response.status, JSON.stringify(response.body)).toBeLessThan(400);
      assertNoScoringFields(response.body);
      assertNoScoringFields({ nested: response.body });
      assertNoSecrets(response.body);
    }
  });
});

/* ======================================================================== *
 * 11. CONSOLE AGRÉGÉE — UN SEUL APPEL POUR TOUTE LA PAGE
 * ======================================================================== */

describe('Formation V2 — console agrégée', () => {
  it('renvoie les huit sections en un appel, sans corrigé', async () => {
    const res = await auth(
      request(app).get('/api/admin/training/v2/console?reviewStatus=pending'),
      adminToken,
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Array.isArray(res.body.programs)).toBe(true);
    expect(Array.isArray(res.body.reviewAll)).toBe(true);
    expect(Array.isArray(res.body.review)).toBe(true);
    expect(res.body.stats).toBeTruthy();
    expect(res.body.overview).toBeTruthy();
    expect(Array.isArray(res.body.publications)).toBe(true);
    expect(Array.isArray(res.body.markets)).toBe(true);
    expect(Array.isArray(res.body.pendingAttempts)).toBe(true);
    expect(res.body.errors).toEqual({});
    expect(res.body.reviewStatus).toBe('pending');
    assertNoScoringFields(res.body);
    assertNoSecrets(res.body);
  });

  it('refuse un statut de revue inconnu', async () => {
    const res = await auth(
      request(app).get('/api/admin/training/v2/console?reviewStatus=inconnu'),
      adminToken,
    );

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_status');
  });

  it('exige le rôle admin', async () => {
    const res = await auth(
      request(app).get('/api/admin/training/v2/console'),
      agentToken,
    );

    expect(res.status).toBe(403);
  });
});


/* ======================================================================== *
 * 12. DÉPUBLICATION PAR publicationId RÉEL
 * ======================================================================== */

describe('Formation V2 — dépublication par référence réelle', () => {
  it('dépublie la publication listée par l’API, sans dépendre de la session', async () => {
    const list = await auth(request(app).get('/api/admin/training/v2/publications'), adminToken);
    const publication = list.body.items.find((item: any) => item.programId === draftProgramId);
    expect(publication).toBeTruthy();

    const res = await auth(
      request(app).post(`/api/admin/training/v2/publications/${publication.publicationId}/unpublish`),
      adminToken,
    ).send({ reason: 'Retrait pour révision éditoriale' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ programId: draftProgramId, status: 'archived' });

    const programs = await rows<{ id: number; status: string }>(sql`
      SELECT id, status FROM training_programs WHERE id = ${draftProgramId}
    `);
    expect(programs[0].status).toBe('archived');

    // La dépublication est symétrique : modules et leçons repassent FALSE,
    // pour ne pas polluer le catalogue legacy. Le programme voisin, lui, n'a
    // jamais bougé.
    const contentRows = await rows<{
      module_published: boolean;
      lesson_published: boolean;
      peer_module_published: boolean;
      peer_lesson_published: boolean;
    }>(sql`
      SELECT
        (SELECT is_published FROM training_modules WHERE id = ${moduleId}) AS module_published,
        (SELECT is_published FROM training_lessons WHERE id = ${lessonOneId}) AS lesson_published,
        (SELECT is_published FROM training_modules WHERE id = ${peerModuleId}) AS peer_module_published,
        (SELECT is_published FROM training_lessons WHERE id = ${peerLessonId}) AS peer_lesson_published
    `);
    expect(contentRows[0]).toEqual({
      module_published: false,
      lesson_published: false,
      peer_module_published: false,
      peer_lesson_published: false,
    });

    const legacyCatalog = await auth(request(app).get('/api/training/catalog'), agentToken);
    const legacyKeys = legacyCatalog.body.modules.map((m: any) => m.key);
    expect(legacyKeys).not.toContain('M1');
    expect(legacyKeys).not.toContain('PEER-M1');

    const audits = await rows<{ action: string }>(sql`
      SELECT action FROM audit_log WHERE action = 'training_program_unpublish'
    `);
    expect(audits.length).toBeGreaterThanOrEqual(1);

    // Le programme n'est plus visible de l'agent.
    const catalog = await auth(request(app).get('/api/training/v2/catalog'), agentToken);
    expect(catalog.body.program).toBeNull();
  });
});
