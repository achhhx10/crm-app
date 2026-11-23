import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import {
  canCloseDeal,
  evaluateCloseDeal,
  evaluateTrainingGateV2,
  invalidateTrainingGateV2,
  TRAINING_GATE_V2_REQUIRED_SIMULATIONS,
} from '../../server/services/training.js';
import { publishProgram } from '../../server/services/trainingV2.js';

/**
 * ============================================================================
 * GATE D'ACTIVATION V2 — LES 8 BARRIÈRES DU PACK PROSPECTION ACADEMY
 * ============================================================================
 *
 * Ce que ces tests verrouillent, sur l'application Express RÉELLE (PGlite) :
 *
 *   1. les 10 barrières du pack passent quand TOUTES les preuves sont là ;
 *   2. chaque barrière BLOQUE SEULE (compétence critique, modules, quiz,
 *      FINAL-A/B, simulations, approbation, langue, marché, certification,
 *      prospect) ;
 *   3. une révocation ou une expiration RE-BLOQUE immédiatement ;
 *   4. la revérification a lieu à CHAQUE tentative (`/queue/next`,
 *      `/queue/:id/claim`, `/calls/sessions/start`, `POST /calls`) ;
 *   5. aucune requête refusée ne MUTE quoi que ce soit (claim, session, appel) ;
 *   6. admin et manager ne sont jamais bloqués ;
 *   7. le contrat legacy (`missing.{modules,quizzes,roleplays}`, `resumeUrl`,
 *      `blockReason`) reste présent, avec `barriers` + `programKey` + `locale`
 *      en plus ;
 *   8. `canCloseDeal` exige les examens finaux quand un programme V2 est publié.
 *
 * Le programme de test est minimal mais porte TOUTES les formes du pack :
 * modules → leçons → quiz → examens A/B → simulations → approbations →
 * qualifications → marché → certification.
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

const PASSWORD = 'training-v2-gate-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let managerToken = '';
let agentToken = '';
let peerToken = '';
let uncertifiedToken = '';

let adminId = 0;
let managerId = 0;
let agentId = 0;
let peerId = 0;
let uncertifiedId = 0;

let programId = 0;
let moduleId = 0;
let quizId = 0;
let lessonIds: number[] = [];
let examAId = 0;
let examBId = 0;
let simulationIds: number[] = [];
let campaignId = 0;

let contactEligibleId = 0;
let contactDncId = 0;
let contactArchivedId = 0;
let contactSignedId = 0;
let contactLostId = 0;
let contactOutOfScopeId = 0;
let contactCooldownId = 0;
let contactFreshId = 0;
let contactFresh2Id = 0;
let contactClaimId = 0;
let contactClaim2Id = 0;

let queueItemEligibleId = 0;
let queueItemDncId = 0;
let queueItemClaimId = 0;
let queueItemClaim2Id = 0;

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

async function insertUser(email: string, role: string, name: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({
      name,
      email,
      password: await hashPassword(PASSWORD),
      role,
      country: 'CH',
    })
    .returning();
  // Gate de prise en main en amont du poste d'appel : ces tests portent sur le
  // gate de FORMATION, l'agent est donc considéré comme ayant terminé sa visite.
  if (role === 'agent' || role === 'demarcheur') {
    await db.insert(schema.onboardingRuns).values({
      userId: row.id as number,
      currentStep: 'chat',
      status: 'completed',
      completedAt: new Date(),
    }).onConflictDoNothing();
  }
  return row.id as number;
}

async function insertContact(
  businessName: string,
  overrides: Record<string, unknown> = {},
): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      phone: `+41 79 ${Math.floor(Math.random() * 900 + 100)} ${Math.floor(Math.random() * 90 + 10)} ${Math.floor(Math.random() * 90 + 10)}`,
      country: 'CH',
      stage: 'identifie',
      ...overrides,
    })
    .returning();
  return row.id as number;
}

/** État observé pour prouver qu'un refus n'a rien écrit. */
async function snapshot(): Promise<string> {
  const claims = await rows<{ count: number }>(sql`SELECT COUNT(*)::int AS count FROM queue_claims`);
  const sessions = await rows<{ count: number }>(sql`SELECT COUNT(*)::int AS count FROM call_sessions`);
  const calls = await rows<{ count: number }>(sql`SELECT COUNT(*)::int AS count FROM calls`);
  return JSON.stringify({
    claims: claims[0]?.count ?? 0,
    sessions: sessions[0]?.count ?? 0,
    calls: calls[0]?.count ?? 0,
  });
}

/** Le programme de test : une locale fr-CH publiée avec toutes les formes. */
async function seedDraftProgram(): Promise<void> {
  const [program] = await rows<{ id: number }>(sql`
    INSERT INTO training_programs (key, title, version, locale, market, status)
    VALUES ('pack-gate', 'Prospection Academy — test', '1.0.0', 'fr-CH', 'CH', 'draft')
    RETURNING id
  `);
  programId = program.id;

  // Comme l'import réel : tout le contenu naît non publié. C'est la
  // publication (plus bas, dans `beforeAll`) qui doit le rendre visible.
  const [module] = await rows<{ id: number }>(sql`
    INSERT INTO training_modules
      (program_id, key, title, objective, description, order_index, duration_minutes,
       language, locale, content_version, competencies, is_required, is_published, is_archived)
    VALUES (${programId}, 'M1', 'Module critique', 'Objectif', 'Description', 1, 30,
            'fr', 'fr-CH', '1.0.0', '[]'::jsonb, TRUE, FALSE, FALSE)
    RETURNING id
  `);
  moduleId = module.id;

  for (const index of [1, 2]) {
    const [lesson] = await rows<{ id: number }>(sql`
      INSERT INTO training_lessons
        (module_id, program_id, key, title, body, kind, order_index, is_published)
      VALUES (${moduleId}, ${programId}, ${`M1-L0${index}`}, ${`Leçon ${index}`},
              'Corps', 'lesson', ${index}, FALSE)
      RETURNING id
    `);
    lessonIds.push(lesson.id);
  }

  const [quiz] = await rows<{ id: number }>(sql`
    INSERT INTO training_quizzes
      (module_id, program_id, key, title, kind, passing_score, max_attempts, draw_count, is_published)
    VALUES (${moduleId}, ${programId}, 'M1-QUIZ', 'Quiz critique', 'module', 80, 3, 2, FALSE)
    RETURNING id
  `);
  quizId = quiz.id;

  await db.execute(sql`
    INSERT INTO training_open_answers (module_id, key, prompt, max_score, order_index, is_published)
    VALUES (${moduleId}, 'OPEN-1', 'Question ouverte', 10, 1, FALSE)
  `);
  await db.execute(sql`
    INSERT INTO training_decision_cases
      (module_id, key, context, options, correct_index, rationale, order_index, is_published)
    VALUES (${moduleId}, 'CASE-1', 'Contexte', ${JSON.stringify(['A', 'B'])}::jsonb, 0, '', 1, FALSE)
  `);

  for (const [index, key] of ['Q1', 'Q2'].entries()) {
    await db.execute(sql`
      INSERT INTO training_questions
        (quiz_id, program_id, key, prompt, options, correct_index, explanation, order_index)
      VALUES (${quizId}, ${programId}, ${key}, ${`Question ${key}`},
              ${JSON.stringify(['Bonne', 'Mauvaise'])}::jsonb, 0, '', ${index + 1})
    `);
  }

  await db.execute(sql`
    INSERT INTO training_scoring_keys (assessment_type, assessment_id, payload)
    VALUES ('quiz', ${quizId}, ${JSON.stringify({
      answers: {
        Q1: {
          question_id: 'Q1',
          correct_index: 0,
          is_critical: true,
          competency_ids: ['C-LEGAL', 'C-STOP'],
        },
        Q2: {
          question_id: 'Q2',
          correct_index: 0,
          is_critical: true,
          competency_ids: ['C-HONEST', 'C-DATA'],
        },
      },
    })}::jsonb)
  `);

  for (const competency of ['C-LEGAL', 'C-STOP', 'C-HONEST', 'C-DATA']) {
    await db.execute(sql`
      INSERT INTO training_competency_map (competency_key, capability, is_critical)
      VALUES (${competency}, 'call', TRUE)
    `);
  }

  const [examA] = await rows<{ id: number }>(sql`
    INSERT INTO training_exam_variants (program_id, key, variant, title, passing_score, composition, is_published)
    VALUES (${programId}, 'FINAL-A', 'A', 'Examen final A', 90,
            ${JSON.stringify({ question_ids: ['Q1', 'Q2'] })}::jsonb, FALSE)
    RETURNING id
  `);
  examAId = examA.id;
  const [examB] = await rows<{ id: number }>(sql`
    INSERT INTO training_exam_variants (program_id, key, variant, title, passing_score, composition, is_published)
    VALUES (${programId}, 'FINAL-B', 'B', 'Examen final B', 90,
            ${JSON.stringify({ question_ids: ['Q1', 'Q2'] })}::jsonb, FALSE)
    RETURNING id
  `);
  examBId = examB.id;

  for (const index of [1, 2, 3]) {
    const [simulation] = await rows<{ id: number }>(sql`
      INSERT INTO training_simulations
        (module_id, key, title, scenario, max_score, order_index, is_published)
      VALUES (${moduleId}, ${`SIM-${index}`}, ${`Simulation ${index}`}, 'Scénario', 20, ${index}, FALSE)
      RETURNING id
    `);
    simulationIds.push(simulation.id);
  }

  await db.execute(sql`
    INSERT INTO training_market_approvals (market, locale, status, approved_at, evidence)
    VALUES ('CH', 'fr-CH', 'approved', NOW(), 'test')
  `);

  // Revue déjà approuvée : la publication ci-dessous ne doit être bloquée ni
  // par la file de revue ni par le marché.
  await db.execute(sql`
    INSERT INTO training_review_queue (program_id, item_type, item_ref, status, decided_at)
    VALUES (${programId}, 'quiz', 'REVIEW-GATE', 'approved', NOW())
  `);
}

/** Remet l'agent dans l'état « toutes les preuves présentes ». */
async function resetAgent(userId: number): Promise<void> {
  await db.execute(sql`DELETE FROM training_attempts WHERE user_id = ${userId}`);
  await db.execute(sql`DELETE FROM training_lesson_progress WHERE user_id = ${userId}`);
  await db.execute(sql`DELETE FROM training_certifications WHERE user_id = ${userId}`);
  await db.execute(sql`DELETE FROM training_agent_approvals WHERE user_id = ${userId}`);
  await db.execute(sql`DELETE FROM training_language_qualifications WHERE user_id = ${userId}`);
  await db.execute(sql`UPDATE users SET can_close = TRUE WHERE id = ${userId}`);

  for (const lessonId of lessonIds) {
    await db.execute(sql`
      INSERT INTO training_lesson_progress (user_id, lesson_id, status, completed_at)
      VALUES (${userId}, ${lessonId}, 'completed', NOW())
    `);
  }

  await db.execute(sql`
    INSERT INTO training_attempts
      (user_id, quiz_id, assessment_type, score, passed, answers, reviewed_at)
    VALUES (${userId}, ${quizId}, 'quiz', 100, TRUE,
            ${JSON.stringify([
              { questionKey: 'Q1', selectedIndex: 0, correct: true },
              { questionKey: 'Q2', selectedIndex: 0, correct: true },
            ])}::jsonb,
            NOW())
  `);

  for (const [variant, examId] of [['A', examAId], ['B', examBId]] as const) {
    await db.execute(sql`
      INSERT INTO training_attempts
        (user_id, assessment_type, assessment_id, variant, score, passed, answers, reviewed_at)
      VALUES (${userId}, 'final', ${examId}, ${variant}, 95, TRUE,
              ${JSON.stringify([
                { questionKey: 'Q1', selectedIndex: 0, correct: true },
                { questionKey: 'Q2', selectedIndex: 0, correct: true },
              ])}::jsonb,
              NOW())
    `);
  }

  for (const simulationId of simulationIds.slice(0, TRAINING_GATE_V2_REQUIRED_SIMULATIONS)) {
    await db.execute(sql`
      INSERT INTO training_attempts
        (user_id, assessment_type, assessment_id, score, passed, answers, reviewed_at)
      VALUES (${userId}, 'simulation', ${simulationId}, 90, TRUE,
              ${JSON.stringify([{ questionKey: 'SIM', text: 'trace', correct: false }])}::jsonb,
              NOW())
    `);
  }

  await db.execute(sql`
    INSERT INTO training_certifications
      (user_id, level, source, status, score, issued_at, capabilities, content_version)
    VALUES (${userId}, 'N1', 'assessment', 'active', 95, NOW(),
            ${JSON.stringify(['call', 'book_meeting', 'close_deal', 'view_amounts'])}::jsonb,
            '1.0.0')
  `);

  await db.execute(sql`
    INSERT INTO training_agent_approvals (user_id, program_id, approved_by, approved_at, notes)
    VALUES (${userId}, ${programId}, ${managerId}, NOW(), 'test')
  `);

  await db.execute(sql`
    INSERT INTO training_language_qualifications
      (user_id, locale, status, qualified_by, qualified_at)
    VALUES (${userId}, 'fr-CH', 'qualified', ${managerId}, NOW())
  `);

  // Remet les faits GLOBAUX que certains tests mutent.
  await db.execute(sql`UPDATE training_programs SET status = 'published' WHERE id = ${programId}`);
  await db.execute(sql`
    UPDATE training_market_approvals
       SET status = 'approved', approved_at = NOW()
     WHERE market = 'CH' AND locale = 'fr-CH'
  `);
}

/** Barrières en échec, dans l'ordre. */
function failedKeys(result: { barriers: Array<{ key: string; ok: boolean }> }): string[] {
  return result.barriers.filter((barrier) => !barrier.ok).map((barrier) => barrier.key);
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

  adminId = await insertUser('admin-v2-gate@test.ch', 'admin', 'Admin Gate V2');
  managerId = await insertUser('manager-v2-gate@test.ch', 'manager', 'Manager Gate V2');
  agentId = await insertUser('agent-v2-gate@test.ch', 'agent', 'Agent Gate V2');
  peerId = await insertUser('peer-v2-gate@test.ch', 'agent', 'Pair Gate V2');
  uncertifiedId = await insertUser('new-v2-gate@test.ch', 'agent', 'Nouveau Gate V2');

  await seedDraftProgram();
  // La publication réelle : modules et leçons sont créés non publiés comme à
  // l'import, et doivent devenir visibles au gate par ce seul appel.
  await publishProgram({
    programId,
    confirm: true,
    reason: 'Publication du programme de test gate',
    adminId,
  });

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne gate V2', status: 'active', updatedAt: new Date() })
    .returning();
  campaignId = campaign.id;

  contactEligibleId = await insertContact('Prospect éligible', { assignedTo: agentId });
  contactDncId = await insertContact('Prospect DNC', { assignedTo: agentId, dnc: 1 });
  contactArchivedId = await insertContact('Prospect archivé', {
    assignedTo: agentId,
    archivedAt: new Date(),
  });
  contactSignedId = await insertContact('Prospect signé', { assignedTo: agentId, stage: 'signe' });
  contactLostId = await insertContact('Prospect perdu', { assignedTo: agentId, stage: 'perdu' });
  contactOutOfScopeId = await insertContact('Prospect hors périmètre', { assignedTo: peerId });
  contactCooldownId = await insertContact('Prospect cooldown', { assignedTo: agentId });
  contactFreshId = await insertContact('Prospect admin', {});
  contactFresh2Id = await insertContact('Prospect manager', {});
  contactClaimId = await insertContact('Prospect claim 1', { assignedTo: agentId });
  contactClaim2Id = await insertContact('Prospect claim 2', { assignedTo: agentId });

  await db.execute(sql`
    INSERT INTO contact_cooldowns (contact_id, reason)
    VALUES (${contactCooldownId}, 'candidate_rejected')
  `);

  for (const contactId of [contactEligibleId, contactDncId, contactClaimId, contactClaim2Id]) {
    const [item] = await db
      .insert(schema.queueItems)
      .values({ campaignId, contactId, status: 'pending' })
      .returning();
    if (contactId === contactEligibleId) queueItemEligibleId = item.id;
    else if (contactId === contactDncId) queueItemDncId = item.id;
    else if (contactId === contactClaimId) queueItemClaimId = item.id;
    else queueItemClaim2Id = item.id;
  }

  await resetAgent(agentId);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-v2-gate@test.ch');
  managerToken = await login('manager-v2-gate@test.ch');
  agentToken = await login('agent-v2-gate@test.ch');
  peerToken = await login('peer-v2-gate@test.ch');
  uncertifiedToken = await login('new-v2-gate@test.ch');
}, 180_000);

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  await resetAgent(agentId);
  // Les claims/sessions sont des faits GLOBAUX : on les remet à zéro pour que
  // l'ordre des tests ne change jamais le résultat (aucun test ne dépend d'un
  // claim laissé par un précédent).
  await db.execute(sql`DELETE FROM queue_claims`);
  await db.execute(sql`
    UPDATE queue_items
       SET status = 'pending', assigned_to = NULL, claimed_at = NULL, claim_expires_at = NULL
     WHERE id IN (${sql.join(
       [queueItemEligibleId, queueItemDncId, queueItemClaimId, queueItemClaim2Id],
       sql`, `,
     )})
  `);
  invalidateTrainingGateV2(agentId);
  invalidateTrainingGateV2(uncertifiedId);
});

describe('Gate V2 — toutes les barrières passent', () => {
  it('autorise un agent qui réunit les 10 preuves du pack', async () => {
    const result = await evaluateTrainingGateV2(agentId);

    expect(result.allowed, JSON.stringify(result.barriers)).toBe(true);
    expect(result.locale).toBe('fr-CH');
    expect(result.programKey).toBe('pack-gate');
    expect(result.blockReason).toBeNull();
    expect(result.barriers).toHaveLength(10);
    expect(result.barriers.every((barrier) => barrier.ok)).toBe(true);
    expect(result.missing).toMatchObject({
      modules: [],
      quizzes: [],
      roleplays: 0,
      exams: [],
      barriers: [],
    });
  });

  it('la publication a rendu les modules et leçons du programme visibles au gate', async () => {
    const moduleRows = await rows<{ is_published: boolean }>(sql`
      SELECT is_published FROM training_modules WHERE id = ${moduleId}
    `);
    expect(moduleRows).toHaveLength(1);
    expect(moduleRows[0].is_published).toBe(true);

    const lessonRows = await rows<{ is_published: boolean }>(sql`
      SELECT is_published FROM training_lessons WHERE module_id = ${moduleId} ORDER BY id
    `);
    expect(lessonRows).toHaveLength(2);
    for (const lesson of lessonRows) expect(lesson.is_published).toBe(true);

    const result = await evaluateTrainingGateV2(agentId);
    expect(result.barriers.find((barrier) => barrier.key === 'modules_completed')?.ok).toBe(true);
  });

  it('retourne le contrat legacy ET les additifs V2 dans un refus', async () => {
    const res = await auth(request(app).get('/api/queue/next'), uncertifiedToken);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('training_required');
    expect(res.body.level).toBe('N1');
    expect(res.body.resumeUrl).toBe('/training');
    expect(Array.isArray(res.body.missing.modules)).toBe(true);
    expect(Array.isArray(res.body.missing.quizzes)).toBe(true);
    expect(typeof res.body.missing.roleplays).toBe('number');
    expect(typeof res.body.blockReason).toBe('string');
    expect(Array.isArray(res.body.barriers)).toBe(true);
    expect(res.body.barriers.length).toBeGreaterThan(0);
    expect(res.body.programKey).toBe('pack-gate');
    expect(res.body.locale).toBe('fr-CH');
  });
});

describe('Gate V2 — chaque barrière bloque seule', () => {
  it('programme non publié', async () => {
    await db.execute(sql`UPDATE training_programs SET status = 'draft' WHERE id = ${programId}`);
    invalidateTrainingGateV2(agentId);
    const result = await evaluateTrainingGateV2(agentId);
    expect(result.allowed).toBe(false);
    expect(failedKeys(result)).toContain('program_published');
    expect(result.barriers[0].reason).toBe('no_published_program');
  });

  it('compétences critiques non acquises', async () => {
    // Les tentatives restent RÉUSSIES, mais aucune réponse critique correcte.
    await db.execute(sql`
      UPDATE training_attempts
         SET answers = ${JSON.stringify([
           { questionKey: 'Q1', selectedIndex: 1, correct: false },
           { questionKey: 'Q2', selectedIndex: 1, correct: false },
         ])}::jsonb
       WHERE user_id = ${agentId}
    `);
    invalidateTrainingGateV2(agentId);
    const result = await evaluateTrainingGateV2(agentId);
    expect(failedKeys(result)).toEqual(['critical_competencies']);
    expect(result.barriers.find((barrier) => barrier.key === 'critical_competencies')?.missing)
      .toEqual(['C-LEGAL', 'C-STOP', 'C-HONEST', 'C-DATA']);
  });

  it('modules et leçons non publiés : catalogue indisponible', async () => {
    await db.execute(sql`UPDATE training_modules SET is_published = FALSE WHERE id = ${moduleId}`);
    await db.execute(sql`
      UPDATE training_lessons SET is_published = FALSE WHERE module_id = ${moduleId}
    `);
    invalidateTrainingGateV2(agentId);
    try {
      const result = await evaluateTrainingGateV2(agentId);
      expect(failedKeys(result)).toEqual(['modules_completed']);
      const barrier = result.barriers.find((item) => item.key === 'modules_completed');
      expect(barrier?.reason).toBe('catalogue_unavailable');
    } finally {
      await db.execute(sql`UPDATE training_modules SET is_published = TRUE WHERE id = ${moduleId}`);
      await db.execute(sql`
        UPDATE training_lessons SET is_published = TRUE WHERE module_id = ${moduleId}
      `);
      invalidateTrainingGateV2(agentId);
    }
  });

  it('module requis non terminé', async () => {
    await db.execute(sql`
      UPDATE training_lesson_progress
         SET status = 'in_progress', completed_at = NULL
       WHERE user_id = ${agentId} AND lesson_id = ${lessonIds[0]}
    `);
    invalidateTrainingGateV2(agentId);
    const result = await evaluateTrainingGateV2(agentId);
    expect(failedKeys(result)).toEqual(['modules_completed']);
    expect(result.missing.modules).toEqual(['M1']);
  });

  it('quiz de module non réussi', async () => {
    await db.execute(sql`
      UPDATE training_attempts SET passed = FALSE
       WHERE user_id = ${agentId} AND assessment_type = 'quiz'
    `);
    invalidateTrainingGateV2(agentId);
    const result = await evaluateTrainingGateV2(agentId);
    expect(failedKeys(result)).toEqual(['quizzes_passed']);
    expect(result.missing.quizzes).toEqual(['M1']);
  });

  it('FINAL-A et FINAL-B : une seule variante ne suffit pas', async () => {
    await db.execute(sql`
      DELETE FROM training_attempts
       WHERE user_id = ${agentId} AND assessment_type = 'final' AND variant = 'B'
    `);
    invalidateTrainingGateV2(agentId);
    const result = await evaluateTrainingGateV2(agentId);
    expect(failedKeys(result)).toEqual(['final_exams']);
    expect(result.missing.exams).toEqual(['FINAL-B']);
  });

  it('moins de deux simulations validées', async () => {
    await db.execute(sql`
      DELETE FROM training_attempts
       WHERE user_id = ${agentId} AND assessment_type = 'simulation'
         AND assessment_id = ${simulationIds[0]}
    `);
    invalidateTrainingGateV2(agentId);
    const result = await evaluateTrainingGateV2(agentId);
    expect(failedKeys(result)).toEqual(['simulations']);
    expect(result.missing.roleplays).toBe(1);
  });

  it('approbation du responsable absente', async () => {
    await db.execute(sql`DELETE FROM training_agent_approvals WHERE user_id = ${agentId}`);
    invalidateTrainingGateV2(agentId);
    const result = await evaluateTrainingGateV2(agentId);
    expect(failedKeys(result)).toEqual(['agent_approval']);
  });

  it('langue du marché non qualifiée', async () => {
    await db.execute(sql`
      UPDATE training_language_qualifications SET status = 'revoked'
       WHERE user_id = ${agentId} AND locale = 'fr-CH'
    `);
    invalidateTrainingGateV2(agentId);
    const result = await evaluateTrainingGateV2(agentId);
    expect(failedKeys(result)).toEqual(['language_qualified']);
  });

  it('marché non approuvé juridiquement', async () => {
    await db.execute(sql`
      UPDATE training_market_approvals SET status = 'needs_review'
       WHERE market = 'CH' AND locale = 'fr-CH'
    `);
    invalidateTrainingGateV2(agentId);
    const result = await evaluateTrainingGateV2(agentId);
    expect(failedKeys(result)).toEqual(['market_approved']);
  });

  it('certification révoquée', async () => {
    await db.execute(sql`
      UPDATE training_certifications
         SET status = 'revoked', revoked_at = NOW(), revoke_reason = 'test'
       WHERE user_id = ${agentId}
    `);
    invalidateTrainingGateV2(agentId);
    const result = await evaluateTrainingGateV2(agentId);
    expect(failedKeys(result)).toEqual(['certification_valid']);
    expect(result.barriers.find((barrier) => barrier.key === 'certification_valid')?.reason)
      .toBe('certification_revoked');
  });

  it('certification expirée', async () => {
    await db.execute(sql`
      UPDATE training_certifications
         SET issued_at = NOW() - INTERVAL '2 days',
             expires_at = NOW() - INTERVAL '1 day',
             status = 'active'
       WHERE user_id = ${agentId}
    `);
    invalidateTrainingGateV2(agentId);
    const result = await evaluateTrainingGateV2(agentId);
    expect(failedKeys(result)).toEqual(['certification_valid']);
    expect(result.barriers.find((barrier) => barrier.key === 'certification_valid')?.reason)
      .toBe('certification_expired');
  });
});

describe('Gate V2 — prospect éligible', () => {
  it('accepte un prospect éligible et refuse chaque motif du pack', async () => {
    const ok = await evaluateTrainingGateV2(agentId, { contactId: contactEligibleId });
    expect(ok.allowed, JSON.stringify(ok.barriers)).toBe(true);
    expect(ok.barriers.some((barrier) => barrier.key === 'prospect_eligible' && barrier.ok)).toBe(true);
    expect(ok.barriers).toHaveLength(11);

    const cases: Array<[number, string]> = [
      [contactDncId, 'prospect_dnc'],
      [contactArchivedId, 'prospect_archived'],
      [contactSignedId, 'prospect_already_signed'],
      [contactLostId, 'prospect_lost'],
      [contactOutOfScopeId, 'prospect_out_of_scope'],
      [contactCooldownId, 'prospect_cooldown'],
    ];

    for (const [contactId, reason] of cases) {
      const result = await evaluateTrainingGateV2(agentId, { contactId });
      expect(result.allowed, reason).toBe(false);
      const barrier = result.barriers.find((item) => item.key === 'prospect_eligible');
      expect(barrier?.ok, reason).toBe(false);
      expect(barrier?.reason, reason).toBe(reason);
    }
  });
});

describe('Gate V2 — revérification à chaque tentative', () => {
  it('un claim autorisé puis une approbation retirée : le claim suivant est refusé', async () => {
    const first = await auth(request(app).get('/api/queue/next'), agentToken);
    expect(first.status, JSON.stringify(first.body)).toBe(200);

    await db.execute(sql`DELETE FROM training_agent_approvals WHERE user_id = ${agentId}`);

    const before = await snapshot();
    const second = await auth(request(app).get('/api/queue/next'), agentToken);
    expect(second.status).toBe(403);
    expect(second.body.error).toBe('training_required');
    expect(second.body.missing.barriers).toContain('agent_approval');
    expect(await snapshot()).toBe(before);
  });

  it('le claim d’une fiche DNC est refusé par la barrière prospect, sans écriture', async () => {
    const before = await snapshot();
    const res = await auth(request(app).post(`/api/queue/${queueItemDncId}/claim`), agentToken);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('training_required');
    expect(res.body.missing.barriers).toContain('prospect_eligible');
    expect(await snapshot()).toBe(before);
  });

  it('une certification révoquée re-bloque le claim suivant', async () => {
    // Premier claim : autorisé (et la décision passe en cache).
    const first = await auth(request(app).post(`/api/queue/${queueItemClaimId}/claim`), agentToken);
    expect(first.status, JSON.stringify(first.body)).toBe(200);

    // Révocation : le VETO doit être vu SANS attendre les 5 s du cache.
    await db.execute(sql`
      UPDATE training_certifications
         SET status = 'revoked', revoked_at = NOW(), revoke_reason = 'test claim'
       WHERE user_id = ${agentId}
    `);

    const before = await snapshot();
    const second = await auth(
      request(app).post(`/api/queue/${queueItemClaim2Id}/claim`),
      agentToken,
    );
    expect(second.status).toBe(403);
    expect(second.body.error).toBe('training_required');
    expect(second.body.missing.barriers).toContain('certification_valid');
    expect(await snapshot()).toBe(before);
  });

  it('POST /api/calls/sessions/start refuse sans créer de session', async () => {
    const before = await snapshot();
    const res = await auth(request(app).post('/api/calls/sessions/start'), uncertifiedToken).send({
      contactId: contactEligibleId,
    });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('training_required');
    expect(res.body.missing.barriers).toContain('certification_valid');
    expect(await snapshot()).toBe(before);
  });

  it('POST /api/calls refuse un agent non certifié sans créer d’appel', async () => {
    const before = await snapshot();
    const res = await auth(request(app).post('/api/calls'), uncertifiedToken).send({
      contactId: contactFreshId,
      result: 'pas_decroche',
      duration: 30,
    });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('training_required');
    expect(await snapshot()).toBe(before);
  });

  it('POST /api/calls passe pour un agent pleinement validé', async () => {
    const res = await auth(request(app).post('/api/calls'), agentToken).send({
      contactId: contactFresh2Id,
      result: 'pas_decroche',
      duration: 30,
    });
    expect([200, 201], JSON.stringify(res.body)).toContain(res.status);
  });
});

describe('Gate V2 — exemptions et contrat close_deal', () => {
  it('un admin n’est jamais bloqué', async () => {
    const res = await auth(request(app).post('/api/calls/sessions/start'), adminToken).send({
      contactId: contactFreshId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it('un manager n’est pas concerné par le gate de phoning', async () => {
    const res = await auth(request(app).post('/api/calls/sessions/start'), managerToken).send({
      contactId: contactFresh2Id,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it('canCloseDeal exige aussi les examens finaux quand un programme V2 est publié', async () => {
    expect(await canCloseDeal(agentId)).toBe(true);

    await db.execute(sql`
      DELETE FROM training_attempts
       WHERE user_id = ${agentId} AND assessment_type = 'final' AND variant = 'B'
    `);
    const decision = await evaluateCloseDeal(agentId);
    expect(decision.allowed).toBe(false);
    expect(decision.barriers.some((barrier) => barrier.key === 'final_exams' && !barrier.ok)).toBe(true);
  });

  it('expose le statut V2 sur GET /api/training/status', async () => {
    const res = await auth(request(app).get('/api/training/status'), agentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.allowed).toBe(true);
    expect(Array.isArray(res.body.barriers)).toBe(true);
    expect(res.body.programKey).toBe('pack-gate');

    const dnc = await auth(
      request(app).get(`/api/training/status?contactId=${contactDncId}`),
      agentToken,
    );
    expect(dnc.status).toBe(200);
    expect(dnc.body.allowed).toBe(false);
    expect(dnc.body.missing.barriers).toContain('prospect_eligible');
  });

  it('l’audit phoning_blocked porte la liste des barrières en échec', async () => {
    await auth(request(app).get('/api/queue/next'), uncertifiedToken);
    const auditRows = await rows<Record<string, any>>(sql`
      SELECT after FROM audit_log
       WHERE action = 'phoning_blocked'
       ORDER BY id DESC LIMIT 1
    `);
    expect(auditRows).toHaveLength(1);
    const after = auditRows[0].after as any;
    expect(after.mode).toBe('v2');
    expect(Array.isArray(after.barriers)).toBe(true);
    expect(after.barriers.length).toBeGreaterThan(0);
    expect(after.barriers.map((barrier: any) => barrier.key)).toContain('certification_valid');
  });
});
