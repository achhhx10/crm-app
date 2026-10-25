import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  loadMigrations,
  runMigrations,
  type MigrationDatabase,
} from '../../server/db/migrations/runner.js';

/**
 * FORMATION V2 — schéma multi-locale et backfill legacy.
 *
 * Ces tests appliquent TOUTES les migrations sur une base PGlite vide, puis
 * vérifient :
 *   1. les tables/colonnes/contraintes ajoutées par 0028 ;
 *   2. le backfill du programme `crm-n1` (locale `fr`, version `fr-v1`) par
 *      0029, y compris le rattachement des lignes historiques ;
 *   3. l'unicité PAR PROGRAMME (et non plus globale) des clés métier ;
 *   4. les invariants polymorphes des tentatives et des files de revue ;
 *   5. l'idempotence des deux migrations (rejeu).
 *
 * Aucun service métier n'est importé : ces tests ne dépendent que du SQL et
 * du moteur. Ils doivent rester exécutables sans PostgreSQL local.
 */

const instances: PGlite[] = [];
const tempDirs: string[] = [];

async function newDb(): Promise<MigrationDatabase & { raw: PGlite }> {
  const pg = new PGlite();
  instances.push(pg);
  await pg.waitReady;
  return {
    raw: pg,
    query: (sql, params) => pg.query(sql, params === undefined ? undefined : [...params]) as never,
    exec: (sql) => pg.exec(sql),
  };
}

afterEach(async () => {
  await Promise.all(instances.splice(0).map((pg) => pg.close()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tableNames(db: MigrationDatabase): Promise<string[]> {
  const { rows } = await db.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  );
  return rows.map((row) => row.tablename);
}

/**
 * Rejoue un fichier de migration déjà chargé. Utile pour prouver
 * l'idempotence sans repasser par le tracking `schema_migrations`.
 */
async function replay(db: MigrationDatabase, version: string): Promise<void> {
  const migration = (await loadMigrations()).find((item) => item.version === version);
  expect(migration, `migration ${version} introuvable`).toBeDefined();
  await db.exec?.(migration!.sql);
}

/** Construit un répertoire ne contenant que les migrations < `before`. */
async function migrationsBefore(before: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'crm-training-v2-'));
  tempDirs.push(dir);
  const all = await loadMigrations();
  for (const migration of all.filter((item) => item.version < before)) {
    await writeFile(path.join(dir, migration.filename), migration.sql, 'utf8');
  }
  return dir;
}

const V2_TABLES = [
  'training_programs',
  'training_open_answers',
  'training_decision_cases',
  'training_simulations',
  'training_exam_variants',
  'training_scoring_keys',
  'training_review_queue',
  'training_market_approvals',
  'training_agent_approvals',
  'training_language_qualifications',
  'training_competency_map',
  'training_publications',
];

describe('formation V2 — 0028 schéma + 0029 backfill legacy (PGlite)', () => {
  it('applique toutes les migrations et crée le socle V2 sur une base vide', async () => {
    const db = await newDb();
    const result = await runMigrations(db, { lock: false });

    expect(result.pending).toEqual([]);
    const versions = result.applied;
    expect(versions).toContain('0028_training_v2_schema');
    expect(versions).toContain('0029_training_v2_seed_legacy');
    // Aucune migration antérieure n'a été sautée ou réordonnée : le backfill
    // legacy suit immédiatement le schéma V2, même si des migrations
    // additives postérieures existent (0030).
    expect(versions.indexOf('0029_training_v2_seed_legacy')).toBe(
      versions.indexOf('0028_training_v2_schema') + 1,
    );

    const tables = await tableNames(db);
    for (const table of V2_TABLES) {
      expect(tables, `table manquante : ${table}`).toContain(table);
    }

    // Le programme legacy est créé même sur une base SANS contenu (le seed de
    // contenu vit dans le service, pas dans la migration).
    const legacy = await db.query<{
      id: number;
      key: string;
      title: string;
      version: string;
      locale: string;
      market: string | null;
      status: string;
      source_manifest: Record<string, unknown>;
    }>(
      "SELECT id, key, title, version, locale, market, status, source_manifest FROM training_programs WHERE key = 'crm-n1'",
    );
    expect(legacy.rows).toHaveLength(1);
    expect(legacy.rows[0]).toMatchObject({
      key: 'crm-n1',
      version: 'fr-v1',
      locale: 'fr',
      market: null,
      status: 'published',
      source_manifest: {},
    });

    // Colonnes V2 — nullabilité exacte.
    const columns = await db.query<{
      table_name: string;
      column_name: string;
      is_nullable: string;
    }>(
      `SELECT table_name, column_name, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name IN (
            'training_modules', 'training_lessons', 'training_quizzes',
            'training_questions', 'training_attempts'
          )`,
    );
    const nullableOf = (table: string, column: string) =>
      columns.rows.find((row) => row.table_name === table && row.column_name === column)?.is_nullable;

    for (const table of ['training_modules', 'training_lessons', 'training_quizzes', 'training_questions']) {
      expect(nullableOf(table, 'program_id'), `program_id nullable sur ${table}`).toBe('NO');
    }
    expect(nullableOf('training_modules', 'competencies')).toBe('NO');
    expect(nullableOf('training_modules', 'is_archived')).toBe('NO');
    expect(nullableOf('training_quizzes', 'module_id')).toBe('YES');
    expect(nullableOf('training_quizzes', 'kind')).toBe('NO');
    expect(nullableOf('training_quizzes', 'variant')).toBe('YES');
    expect(nullableOf('training_quizzes', 'draw_count')).toBe('NO');
    expect(nullableOf('training_quizzes', 'duration_minutes')).toBe('NO');
    expect(nullableOf('training_attempts', 'quiz_id')).toBe('YES');
    expect(nullableOf('training_attempts', 'assessment_type')).toBe('NO');
    expect(nullableOf('training_attempts', 'assessment_id')).toBe('YES');
    expect(nullableOf('training_attempts', 'rubric_scores')).toBe('NO');

    // Les anciennes unicité globales ont bien été remplacées.
    const constraints = await db.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE conrelid IN (
          'training_modules'::regclass, 'training_lessons'::regclass,
          'training_quizzes'::regclass, 'training_questions'::regclass
        )`,
    );
    const names = constraints.rows.map((row) => row.conname);
    expect(names).toEqual(
      expect.arrayContaining([
        'training_modules_program_key_uq',
        'training_lessons_program_key_uq',
        'training_quizzes_program_key_uq',
        'training_questions_program_key_uq',
      ]),
    );
    expect(names).not.toContain('training_modules_key_uq');
    expect(names).not.toContain('training_lessons_key_uq');
    expect(names).not.toContain('training_quizzes_key_uq');
    expect(names).not.toContain('training_quizzes_module_uq');
    expect(names).not.toContain('training_questions_key_uq');

    const v2Indexes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = ANY($1::text[])`,
      [
        [
          'training_quizzes_program_module_uq',
          'training_quizzes_program_final_variant_uq',
          'idx_training_attempts_user_type_created',
          'idx_training_attempts_type_assessment',
          'idx_training_review_queue_program_status',
          'idx_training_market_approvals_status',
          'idx_training_publications_program_locale',
        ],
      ],
    );
    expect(v2Indexes.rows.map((row) => row.indexname).sort()).toEqual([
      'idx_training_attempts_type_assessment',
      'idx_training_attempts_user_type_created',
      'idx_training_market_approvals_status',
      'idx_training_publications_program_locale',
      'idx_training_review_queue_program_status',
      'training_quizzes_program_final_variant_uq',
      'training_quizzes_program_module_uq',
    ]);

    // -----------------------------------------------------------------------
    // Unicité PAR PROGRAMME : la même clé métier coexiste sur deux locales.
    // -----------------------------------------------------------------------
    const otherProgram = await db.query<{ id: number }>(
      `INSERT INTO training_programs (key, title, version, locale, market, status)
       VALUES ('crm-n1', 'CRM N1 fr-FR', 'fr-FR-v1', 'fr-FR', 'FR', 'draft')
       RETURNING id`,
    );
    const programA = legacy.rows[0].id;
    const programB = otherProgram.rows[0].id;

    await expect(
      db.query(
        `INSERT INTO training_programs (key, title, version, locale)
         VALUES ('crm-n1', 'Doublon', 'fr-v1', 'fr')`,
      ),
    ).rejects.toThrow(/training_programs_key_locale_uq/);

    const moduleA = await db.query<{ id: number }>(
      `INSERT INTO training_modules (program_id, key, title, objective)
       VALUES ($1, 'm1-preparation', 'M1', 'Objectif') RETURNING id`,
      [programA],
    );
    // Même clé sur un AUTRE programme : autorisé (multi-locale).
    const moduleB = await db.query<{ id: number }>(
      `INSERT INTO training_modules (program_id, key, title, objective, locale)
       VALUES ($1, 'm1-preparation', 'M1', 'Objectif', 'fr-FR') RETURNING id`,
      [programB],
    );
    await expect(
      db.query(
        `INSERT INTO training_modules (program_id, key, title, objective)
         VALUES ($1, 'm1-preparation', 'Doublon', 'Objectif')`,
        [programA],
      ),
    ).rejects.toThrow(/training_modules_program_key_uq/);

    const lessonA = await db.query<{ id: number }>(
      `INSERT INTO training_lessons (module_id, program_id, key, title, body)
       VALUES ($1, $2, 'm1-lecon-01', 'Leçon', 'Corps') RETURNING id`,
      [moduleA.rows[0].id, programA],
    );
    await db.query(
      `INSERT INTO training_lessons (module_id, program_id, key, title, body)
       VALUES ($1, $2, 'm1-lecon-01', 'Leçon', 'Corps')`,
      [moduleB.rows[0].id, programB],
    );
    await expect(
      db.query(
        `INSERT INTO training_lessons (module_id, program_id, key, title, body)
         VALUES ($1, $2, 'm1-lecon-01', 'Doublon', 'Corps')`,
        [moduleA.rows[0].id, programA],
      ),
    ).rejects.toThrow(/training_lessons_program_key_uq/);

    const quizA = await db.query<{ id: number }>(
      `INSERT INTO training_quizzes (module_id, program_id, key, title)
       VALUES ($1, $2, 'm1-quiz', 'Quiz M1') RETURNING id`,
      [moduleA.rows[0].id, programA],
    );
    await expect(
      db.query(
        `INSERT INTO training_quizzes (module_id, program_id, key, title)
         VALUES ($1, $2, 'm1-quiz', 'Doublon')`,
        [moduleA.rows[0].id, programA],
      ),
    ).rejects.toThrow(/training_quizzes_program_key_uq/);
    // Un second quiz pour le MÊME module est refusé (index partiel).
    await expect(
      db.query(
        `INSERT INTO training_quizzes (module_id, program_id, key, title)
         VALUES ($1, $2, 'm1-quiz-bis', 'Doublon')`,
        [moduleA.rows[0].id, programA],
      ),
    ).rejects.toThrow(/training_quizzes_program_module_uq/);

    // Examens finaux : module_id NULL, variante obligatoire, un seul A et B.
    await db.query(
      `INSERT INTO training_quizzes (module_id, program_id, key, title, kind, variant, draw_count, duration_minutes)
       VALUES (NULL, $1, 'final-a', 'FINAL-A', 'final', 'A', 5, 45)`,
      [programA],
    );
    await expect(
      db.query(
        `INSERT INTO training_quizzes (module_id, program_id, key, title, kind, variant)
         VALUES (NULL, $1, 'final-a-bis', 'FINAL-A bis', 'final', 'A')`,
        [programA],
      ),
    ).rejects.toThrow(/training_quizzes_program_final_variant_uq/);
    await db.query(
      `INSERT INTO training_quizzes (module_id, program_id, key, title, kind, variant)
       VALUES (NULL, $1, 'final-b', 'FINAL-B', 'final', 'B')`,
      [programA],
    );
    // Un quiz de module ne peut pas porter de variante (shape check).
    await expect(
      db.query(
        `INSERT INTO training_quizzes (module_id, program_id, key, title, kind, variant)
         VALUES ($1, $2, 'm1-quiz-variant', 'Invalide', 'module', 'A')`,
        [moduleA.rows[0].id, programA],
      ),
    ).rejects.toThrow(/training_quizzes_shape_check/);

    await db.query(
      `INSERT INTO training_questions (quiz_id, program_id, key, prompt, explanation)
       VALUES ($1, $2, 'm1-q1', 'Question', 'Explication')`,
      [quizA.rows[0].id, programA],
    );
    await expect(
      db.query(
        `INSERT INTO training_questions (quiz_id, program_id, key, prompt, explanation)
         VALUES ($1, $2, 'm1-q1', 'Doublon', 'Explication')`,
        [quizA.rows[0].id, programA],
      ),
    ).rejects.toThrow(/training_questions_program_key_uq/);

    // -----------------------------------------------------------------------
    // Tentatives polymorphes.
    // -----------------------------------------------------------------------
    await db.query("INSERT INTO users (name, email, password) VALUES ('Agent V2', 'agent-v2@test.ch', 'x')");
    const userId = (await db.query<{ id: number }>('SELECT id FROM users LIMIT 1')).rows[0].id;

    // QCM historique : quiz_id seul.
    await db.query(
      `INSERT INTO training_attempts (user_id, quiz_id, score, passed)
       VALUES ($1, $2, 80, TRUE)`,
      [userId, quizA.rows[0].id],
    );
    // Production humaine : assessment_id seul, quiz_id NULL.
    const openAttempt = await db.query<{ id: number; assessment_type: string }>(
      `INSERT INTO training_attempts (user_id, assessment_type, assessment_id, score, passed, rubric_scores)
       VALUES ($1, 'open', 42, 0, FALSE, '{"structure": 2}'::jsonb)
       RETURNING id, assessment_type`,
      [userId],
    );
    expect(openAttempt.rows[0].assessment_type).toBe('open');
    await expect(
      db.query(
        `INSERT INTO training_attempts (user_id, assessment_type, score, passed)
         VALUES ($1, 'quiz', 10, FALSE)`,
        [userId],
      ),
    ).rejects.toThrow(/training_attempts_assessment_ref_check/);
    await expect(
      db.query(
        `INSERT INTO training_attempts (user_id, assessment_type, assessment_id, score, passed)
         VALUES ($1, 'interrogation', 1, 10, FALSE)`,
        [userId],
      ),
    ).rejects.toThrow(/training_attempts_assessment_type_check/);
    await expect(
      db.query(
        `INSERT INTO training_attempts (user_id, assessment_id, score, passed, rubric_scores)
         VALUES ($1, 7, 0, FALSE, '[]'::jsonb)`,
        [userId],
      ),
    ).rejects.toThrow(/training_attempts_rubric_object_check/);

    // -----------------------------------------------------------------------
    // Tables neuves : contenu, corrections, revue, approbations, publication.
    // -----------------------------------------------------------------------
    const openAnswer = await db.query<{ id: number }>(
      `INSERT INTO training_open_answers (module_id, key, prompt)
       VALUES ($1, 'm1-open-01', 'Décrivez votre accroche.') RETURNING id`,
      [moduleA.rows[0].id],
    );
    await expect(
      db.query(
        `INSERT INTO training_open_answers (module_id, key, prompt)
         VALUES ($1, 'm1-open-01', 'Doublon')`,
        [moduleA.rows[0].id],
      ),
    ).rejects.toThrow(/training_open_answers_module_key_uq/);

    await db.query(
      `INSERT INTO training_decision_cases (module_id, key, context, options, correct_index, rationale)
       VALUES ($1, 'm1-case-01', 'Contexte', '["A","B"]'::jsonb, 1, 'Parce que.')`,
      [moduleA.rows[0].id],
    );
    await expect(
      db.query(
        `INSERT INTO training_decision_cases (module_id, key, context, options, correct_index, rationale)
         VALUES ($1, 'm1-case-02', 'Contexte', '{}'::jsonb, 0, 'Parce que.')`,
        [moduleA.rows[0].id],
      ),
    ).rejects.toThrow(/training_decision_cases_options_check/);
    await expect(
      db.query(
        `INSERT INTO training_decision_cases (module_id, key, context, options, correct_index, rationale)
         VALUES ($1, 'm1-case-01', 'Doublon', '[]'::jsonb, 0, 'Parce que.')`,
        [moduleA.rows[0].id],
      ),
    ).rejects.toThrow(/training_decision_cases_module_key_uq/);

    await db.query(
      `INSERT INTO training_simulations (module_id, key, title, scenario)
       VALUES ($1, 'm1-sim-01', 'Simulation', 'Scénario')`,
      [moduleA.rows[0].id],
    );
    await expect(
      db.query(
        `INSERT INTO training_simulations (module_id, key, title, scenario)
         VALUES ($1, 'm1-sim-01', 'Doublon', 'Scénario')`,
        [moduleA.rows[0].id],
      ),
    ).rejects.toThrow(/training_simulations_module_key_uq/);

    await db.query(
      `INSERT INTO training_exam_variants (program_id, key, variant, title)
       VALUES ($1, 'final-a', 'A', 'Examen final A')`,
      [programA],
    );
    await expect(
      db.query(
        `INSERT INTO training_exam_variants (program_id, key, variant, title)
         VALUES ($1, 'final-a-bis', 'A', 'Doublon')`,
        [programA],
      ),
    ).rejects.toThrow(/training_exam_variants_program_variant_uq/);

    await db.query(
      `INSERT INTO training_scoring_keys (assessment_type, assessment_id, payload)
       VALUES ('open', $1, '{"criteria":["structure"]}'::jsonb)`,
      [openAnswer.rows[0].id],
    );
    await expect(
      db.query(
        `INSERT INTO training_scoring_keys (assessment_type, assessment_id, payload)
         VALUES ('open', $1, '{}'::jsonb)`,
        [openAnswer.rows[0].id],
      ),
    ).rejects.toThrow(/training_scoring_keys_assessment_uq/);

    // File de revue : une décision est datée.
    await db.query(
      `INSERT INTO training_review_queue (program_id, item_type, item_ref)
       VALUES ($1, 'open', 'm1-open-01')`,
      [programA],
    );
    await expect(
      db.query(
        `INSERT INTO training_review_queue (program_id, item_type, item_ref, status)
         VALUES ($1, 'open', 'm1-open-02', 'approved')`,
        [programA],
      ),
    ).rejects.toThrow(/training_review_queue_decided_at_check/);

    // Approbations marché : unique par couple, approuvée = datée.
    await db.query(
      `INSERT INTO training_market_approvals (market, locale) VALUES ('CH', 'fr-CH')`,
    );
    await expect(
      db.query(
        `INSERT INTO training_market_approvals (market, locale) VALUES ('CH', 'fr-CH')`,
      ),
    ).rejects.toThrow(/training_market_approvals_market_locale_uq/);
    await expect(
      db.query(
        `INSERT INTO training_market_approvals (market, locale, status) VALUES ('FR', 'fr-FR', 'approved')`,
      ),
    ).rejects.toThrow(/training_market_approvals_approved_at_check/);
    await expect(
      db.query(
        `INSERT INTO training_market_approvals (market, locale) VALUES ('BE', 'fr-FR')`,
      ),
    ).rejects.toThrow(/training_market_approvals_market_check/);

    await db.query(
      `INSERT INTO training_agent_approvals (user_id, program_id) VALUES ($1, $2)`,
      [userId, programA],
    );
    await expect(
      db.query(
        `INSERT INTO training_agent_approvals (user_id, program_id) VALUES ($1, $2)`,
        [userId, programA],
      ),
    ).rejects.toThrow(/training_agent_approvals_user_program_uq/);

    await db.query(
      `INSERT INTO training_language_qualifications (user_id, locale, status, qualified_at)
       VALUES ($1, 'de-DE', 'qualified', NOW())`,
      [userId],
    );
    await expect(
      db.query(
        `INSERT INTO training_language_qualifications (user_id, locale) VALUES ($1, 'de-DE')`,
        [userId],
      ),
    ).rejects.toThrow(/training_language_qualifications_user_locale_uq/);

    await db.query(
      `INSERT INTO training_competency_map (competency_key, capability, is_critical)
       VALUES ('m2-objections', 'close_deal', TRUE)`,
    );
    await expect(
      db.query(
        `INSERT INTO training_competency_map (competency_key, capability)
         VALUES ('m2-objections', 'close_deal')`,
      ),
    ).rejects.toThrow();
    await expect(
      db.query(
        `INSERT INTO training_competency_map (competency_key, capability)
         VALUES ('m2-objections', 'fly')`,
      ),
    ).rejects.toThrow(/training_competency_map_capability_check/);

    await db.query(
      `INSERT INTO training_publications (program_id, locale, version, market_status)
       VALUES ($1, 'fr', 'fr-v1', '{"CH":"approved"}'::jsonb)`,
      [programA],
    );
    await expect(
      db.query(
        `INSERT INTO training_publications (program_id, locale, version, market_status)
         VALUES ($1, 'fr', 'fr-v1', '{}'::jsonb)`,
        [programA],
      ),
    ).rejects.toThrow(/training_publications_program_locale_version_uq/);
    await expect(
      db.query(
        `INSERT INTO training_publications (program_id, locale, version, market_status)
         VALUES ($1, 'fr', 'fr-v2', '[]'::jsonb)`,
        [programA],
      ),
    ).rejects.toThrow(/training_publications_market_status_object_check/);

    // Rejouer les deux migrations ne casse rien : aucune contrainte/colonne
    // dupliquée, aucun programme legacy supplémentaire.
    await replay(db, '0028_training_v2_schema');
    await replay(db, '0029_training_v2_seed_legacy');
    const programs = await db.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM training_programs WHERE key = 'crm-n1' AND locale = 'fr'",
    );
    expect(programs.rows[0].count).toBe(1);
    const moduleCount = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM training_modules',
    );
    expect(moduleCount.rows[0].count).toBe(2);
  });

  it('rattache tout le contenu existant au programme legacy et fige les unicité par programme (0029)', async () => {
    const db = await newDb();
    // Base migrée JUSQU'À 0028 : `program_id` est encore nullable.
    const dir = await migrationsBefore('0029_training_v2_seed_legacy');
    await runMigrations(db, { dir, lock: false });

    const moduleId = (
      await db.query<{ id: number }>(
        `INSERT INTO training_modules (key, title, objective, language)
         VALUES ('m1-legacy', 'Module historique', 'Objectif', 'fr') RETURNING id`,
      )
    ).rows[0].id;
    const lessonId = (
      await db.query<{ id: number }>(
        `INSERT INTO training_lessons (module_id, key, title, body)
         VALUES ($1, 'm1-legacy-lecon', 'Leçon historique', 'Corps') RETURNING id`,
        [moduleId],
      )
    ).rows[0].id;
    const quizId = (
      await db.query<{ id: number }>(
        `INSERT INTO training_quizzes (module_id, key, title)
         VALUES ($1, 'm1-legacy-quiz', 'Quiz historique') RETURNING id`,
        [moduleId],
      )
    ).rows[0].id;
    const questionId = (
      await db.query<{ id: number }>(
        `INSERT INTO training_questions (quiz_id, key, prompt, explanation)
         VALUES ($1, 'm1-legacy-q1', 'Question historique', 'Explication') RETURNING id`,
        [quizId],
      )
    ).rows[0].id;
    const userId = (
      await db.query<{ id: number }>(
        `INSERT INTO users (name, email, password, role)
         VALUES ('Agent legacy', 'agent-legacy-v2@test.ch', 'x', 'agent') RETURNING id`,
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO training_attempts (user_id, quiz_id, score, passed)
       VALUES ($1, $2, 75, FALSE)`,
      [userId, quizId],
    );

    // Avant 0029 : aucune ligne n'est rattachée, et la clé est encore globale.
    const before = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM training_modules WHERE program_id IS NOT NULL',
    );
    expect(before.rows[0].count).toBe(0);

    await replay(db, '0029_training_v2_seed_legacy');

    const program = (
      await db.query<{ id: number; status: string; locale: string; version: string }>(
        "SELECT id, status, locale, version FROM training_programs WHERE key = 'crm-n1'",
      )
    ).rows[0];
    expect(program).toMatchObject({ status: 'published', locale: 'fr', version: 'fr-v1' });

    const attached = await db.query<{
      module_program: number;
      lesson_program: number;
      quiz_program: number;
      question_program: number;
      assessment_type: string;
      quiz_id: number | null;
    }>(
      `SELECT m.program_id AS module_program,
              l.program_id AS lesson_program,
              q.program_id AS quiz_program,
              qu.program_id AS question_program,
              a.assessment_type,
              a.quiz_id
         FROM training_modules m
         JOIN training_lessons l ON l.module_id = m.id
         JOIN training_quizzes q ON q.module_id = m.id
         JOIN training_questions qu ON qu.quiz_id = q.id
         JOIN training_attempts a ON a.quiz_id = q.id
        WHERE m.id = $1 AND l.id = $2 AND q.id = $3 AND qu.id = $4`,
      [moduleId, lessonId, quizId, questionId],
    );
    expect(attached.rows).toHaveLength(1);
    expect(attached.rows[0]).toEqual({
      module_program: program.id,
      lesson_program: program.id,
      quiz_program: program.id,
      question_program: program.id,
      assessment_type: 'quiz',
      quiz_id: quizId,
    });

    // Une nouvelle insertion sans programme échoue : plus de contenu orphelin.
    await expect(
      db.query(
        `INSERT INTO training_modules (key, title, objective) VALUES ('orphelin', 'Orphelin', 'Objectif')`,
      ),
    ).rejects.toThrow(/program_id/);

    // La clé est désormais unique PAR programme : un second programme peut
    // réutiliser exactement les mêmes clés.
    const other = (
      await db.query<{ id: number }>(
        `INSERT INTO training_programs (key, title, version, locale)
         VALUES ('crm-n1', 'CRM N1 fr-CH', 'fr-CH-v1', 'fr-CH') RETURNING id`,
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO training_modules (program_id, key, title, objective, locale)
       VALUES ($1, 'm1-legacy', 'Module fr-CH', 'Objectif', 'fr-CH')`,
      [other],
    );
    await db.query(
      `INSERT INTO training_lessons (module_id, program_id, key, title, body)
       SELECT id, $1, 'm1-legacy-lecon', 'Leçon fr-CH', 'Corps'
         FROM training_modules WHERE program_id = $1 LIMIT 1`,
      [other],
    );
    await db.query(
      `INSERT INTO training_quizzes (module_id, program_id, key, title)
       SELECT id, $1, 'm1-legacy-quiz', 'Quiz fr-CH'
         FROM training_modules WHERE program_id = $1 LIMIT 1`,
      [other],
    );

    // Rejouer 0029 ne duplique ni le programme, ni le contenu, ni les
    // contraintes (le DROP/ADD est transactionnel et idempotent).
    await replay(db, '0029_training_v2_seed_legacy');
    const counts = await db.query<{ programs: number; modules: number; lessons: number; quizzes: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM training_programs WHERE key = 'crm-n1' AND locale = 'fr') AS programs,
         (SELECT COUNT(*)::int FROM training_modules) AS modules,
         (SELECT COUNT(*)::int FROM training_lessons) AS lessons,
         (SELECT COUNT(*)::int FROM training_quizzes) AS quizzes`,
    );
    expect(counts.rows[0]).toEqual({ programs: 1, modules: 2, lessons: 2, quizzes: 2 });

    // Et l'ancienne unicité globale ne revient jamais.
    const globalUnique = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
         FROM pg_constraint
        WHERE conname IN ('training_modules_key_uq', 'training_lessons_key_uq', 'training_quizzes_key_uq', 'training_questions_key_uq')`,
    );
    expect(globalUnique.rows[0].count).toBe(0);
  });
});
