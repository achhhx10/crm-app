import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../server/db/migrations/runner.js';
import {
  REQUIRED_TRAINING_MODULE_KEYS,
  TRAINING_CERTIFICATION_LEVEL,
  TRAINING_CONTENT_LANGUAGE,
  TRAINING_CONTENT_VERSION,
  TRAINING_MODULES,
  TRAINING_TOTAL_QUESTIONS,
  applyTrainingContent,
} from '../../server/services/trainingContent.js';

/**
 * CONTENU DE FORMATION — contrôles de structure, de qualité et d'idempotence.
 *
 * Ce que ces tests verrouillent :
 *   - le catalogue expose EXACTEMENT 7 modules, tous requis pour la N1 ;
 *   - chaque module a 3 à 6 leçons, 1 exercice, 1 checklist et un quiz de
 *     5 à 8 questions avec réponses et explications ;
 *   - les clés sont uniques et stables (cibles de l'upsert) ;
 *   - le contenu est RÉEL (pas de texte de remplissage) ;
 *   - les trois règles d'adaptation du script sont respectées : formulation
 *     neutre, « 48 H » présenté comme une claim à valider, réponse à
 *     « c'est une arnaque ? » conforme et factuelle ;
 *   - l'application est idempotente : aucun doublon au second passage, et
 *     la progression des agents n'est jamais réinitialisée ;
 *   - le service ne crée AUCUNE certification.
 */

let pg: PGlite;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  // UNE seule base PGlite pour toute la suite : le coût dominant est le
  // démarrage de WASM + le rejeu des 14 migrations, pas les requêtes.
  pg = new PGlite();
  await pg.waitReady;
  db = drizzle(pg);
  await runMigrations(
    {
      query: (sql, params) => pg.query(sql, params === undefined ? undefined : [...params]) as never,
      exec: (sql) => pg.exec(sql),
    },
    { lock: false },
  );
});

afterAll(async () => {
  await pg?.close();
});

describe('catalogue de formation (contenu)', () => {
  it('expose exactement 7 modules, tous requis pour la certification N1', () => {
    expect(TRAINING_MODULES).toHaveLength(7);
    expect(REQUIRED_TRAINING_MODULE_KEYS).toEqual(TRAINING_MODULES.map((module) => module.key));
    expect(TRAINING_MODULES.every((module) => module.isRequired)).toBe(true);
    expect(TRAINING_CERTIFICATION_LEVEL).toBe('N1');
    expect(TRAINING_CONTENT_LANGUAGE).toBe('fr');
    expect(TRAINING_CONTENT_VERSION).toBe('fr-v1');
  });

  it('couvre les 7 étapes du parcours annoncées par le lot V2', () => {
    expect(TRAINING_MODULES.map((module) => module.key)).toEqual([
      'm1-preparation',
      'm2-ouverture',
      'm3-decouverte',
      'm4-argumentation',
      'm5-objections',
      'm6-closing',
      'm7-conformite',
    ]);
    for (const module of TRAINING_MODULES) {
      expect(module.title).toMatch(/^M\d — /);
      expect(module.objective.length).toBeGreaterThan(60);
      expect(module.description.length).toBeGreaterThan(60);
      expect(module.durationMinutes).toBeGreaterThan(0);
    }
  });

  it('donne à chaque module 3 à 6 leçons, 1 exercice, 1 checklist et un quiz complet', () => {
    for (const module of TRAINING_MODULES) {
      const lessons = module.lessons.filter((lesson) => lesson.kind === 'lesson');
      const exercises = module.lessons.filter((lesson) => lesson.kind === 'exercise');
      const checklists = module.lessons.filter((lesson) => lesson.kind === 'checklist');

      expect(lessons.length, module.key).toBeGreaterThanOrEqual(3);
      expect(lessons.length, module.key).toBeLessThanOrEqual(6);
      expect(exercises, module.key).toHaveLength(1);
      expect(checklists, module.key).toHaveLength(1);

      // Le quiz : 5 à 8 questions, réponses et explications.
      expect(module.quiz.questions.length, module.key).toBeGreaterThanOrEqual(5);
      expect(module.quiz.questions.length, module.key).toBeLessThanOrEqual(8);
      expect(module.quiz.passingScore).toBeGreaterThan(0);
      expect(module.quiz.maxAttempts).toBeGreaterThan(0);
    }
  });

  it('utilise des clés stables et uniques (cibles de l\'upsert)', () => {
    const moduleKeys = TRAINING_MODULES.map((module) => module.key);
    expect(new Set(moduleKeys).size).toBe(moduleKeys.length);

    const lessonKeys: string[] = [];
    const quizKeys: string[] = [];
    const questionKeys: string[] = [];
    for (const module of TRAINING_MODULES) {
      // Le préfixe de famille est celui du module (« m1-… »), pas la clé
      // complète (« m1-preparation ») : il reste lisible et stable.
      const family = `${module.key.split('-')[0]}-`;
      for (const lesson of module.lessons) {
        expect(lesson.key.startsWith(family), lesson.key).toBe(true);
        lessonKeys.push(lesson.key);
      }
      expect(module.quiz.key.startsWith(family), module.quiz.key).toBe(true);
      quizKeys.push(module.quiz.key);
      for (const question of module.quiz.questions) {
        expect(question.key.startsWith(family), question.key).toBe(true);
        questionKeys.push(question.key);
      }
    }
    expect(new Set(lessonKeys).size).toBe(lessonKeys.length);
    expect(new Set(quizKeys).size).toBe(quizKeys.length);
    expect(new Set(questionKeys).size).toBe(questionKeys.length);
  });

  it('produit des questions evaluables (options, bonne réponse, explication)', () => {
    for (const module of TRAINING_MODULES) {
      for (const question of module.quiz.questions) {
        expect(question.prompt.length, question.key).toBeGreaterThan(20);
        expect(question.options.length, question.key).toBeGreaterThanOrEqual(3);
        expect(new Set(question.options).size, question.key).toBe(question.options.length);
        expect(question.correctIndex, question.key).toBeGreaterThanOrEqual(0);
        expect(question.correctIndex, question.key).toBeLessThan(question.options.length);
        expect(question.explanation.length, question.key).toBeGreaterThan(40);
      }
    }
    expect(TRAINING_TOTAL_QUESTIONS).toBe(
      TRAINING_MODULES.reduce((total, module) => total + module.quiz.questions.length, 0),
    );
    expect(TRAINING_TOTAL_QUESTIONS).toBeGreaterThanOrEqual(35);
  });

  it('rédige un contenu réel, jamais un texte de remplissage', () => {
    for (const module of TRAINING_MODULES) {
      for (const lesson of module.lessons) {
        expect(lesson.title.length, lesson.key).toBeGreaterThan(10);
        // Un contenu utilisable par un commercial, pas une phrase de remplissage.
        expect(lesson.body.length, lesson.key).toBeGreaterThan(400);
        expect(lesson.body.toLowerCase(), lesson.key).not.toContain('lorem');
        expect(lesson.body.toLowerCase(), lesson.key).not.toContain('todo');
        expect(lesson.body.toLowerCase(), lesson.key).not.toContain('à compléter');
      }
    }
  });

  it('reste neutre dans la formulation (le script d\'origine est au féminin)', () => {
    for (const module of TRAINING_MODULES) {
      for (const lesson of module.lessons) {
        // La seule mention admise du féminin d'origine est la note qui
        // documente la neutralisation : elle est explicitement signalée.
        const neutralised = lesson.body
          .split('\n')
          .filter((line) => !/neutre/i.test(line))
          .join('\n');
        expect(neutralised, lesson.key).not.toContain('tombée');
        expect(neutralised, lesson.key).not.toContain('transparente');
        expect(neutralised, lesson.key).not.toMatch(/\bje suis tombée\b/);
      }
    }
  });

  it('présente le « 48 H » comme une claim à valider, jamais comme une garantie', () => {
    const modulesWithDelay = TRAINING_MODULES.filter((module) =>
      module.lessons.some((lesson) => /48\s?H/.test(lesson.body)),
    );
    expect(modulesWithDelay.length).toBeGreaterThan(0);

    for (const module of TRAINING_MODULES) {
      for (const lesson of module.lessons) {
        if (!/48\s?H/.test(lesson.body)) continue;
        // Chaque mention du délai exige la validation par les opérations.
        expect(lesson.body, lesson.key).toMatch(/confirm/i);
        expect(lesson.body, lesson.key).toMatch(/opération/i);
      }
    }

    // Le module qui enseigne le délai énonce la règle, et le présente comme
    // une claim — pas comme une promesse de livraison.
    const m4 = TRAINING_MODULES.find((module) => module.key === 'm4-argumentation')!;
    const delayLessons = m4.lessons.filter((lesson) => /48\s?H/.test(lesson.body));
    expect(delayLessons.length).toBeGreaterThan(0);
    expect(delayLessons.some((lesson) => /pas une garantie/i.test(lesson.body))).toBe(true);
    expect(delayLessons.some((lesson) => /claim/i.test(lesson.body))).toBe(true);
  });

  it('traite l\'objection « c\'est une arnaque ? » de manière conforme et factuelle', () => {
    const all = TRAINING_MODULES.flatMap((module) => module.lessons);
    // La leçon qui enseigne la réponse reprend le verbatim du script.
    const answerLessons = all.filter(
      (lesson) =>
        `${lesson.title}\n${lesson.body}`.includes('arnaque') &&
        lesson.body.includes('EXTRAIT DU SCRIPT'),
    );
    expect(answerLessons.length).toBeGreaterThan(0);

    for (const lesson of answerLessons) {
      expect(lesson.body, lesson.key).toMatch(/légitime/i);
      expect(lesson.body, lesson.key).toMatch(/entreprise déclarée/i);
      expect(lesson.body, lesson.key).toMatch(/vérifi/i);
      expect(lesson.body, lesson.key).toMatch(/aucun paiement|paiement demandé/i);
      // On ne nie jamais le risque : la formulation reste factuelle. (La
      // phrase interdite n'apparaît que dans la liste des interdits.)
      const recommended = lesson.body.split('CE QU\'IL NE FAUT PAS FAIRE')[0];
      expect(recommended.toLowerCase(), lesson.key).not.toContain("il n'y a aucun risque");
      expect(recommended.toLowerCase(), lesson.key).not.toContain('aucun risque');
    }

    // L'exercice et la checklist renvoient bien à cette objection.
    expect(all.some((lesson) => lesson.body.includes("C'est une arnaque ?"))).toBe(true);
  });

  it('reprend les extraits verbatim du script de coaching', () => {
    const bodies = TRAINING_MODULES.flatMap((module) => module.lessons)
      .map((lesson) => lesson.body)
      .join('\n');

    // Accroche, objection « arnaque », proposition de rendez-vous : les trois
    // verbatim structurants du script PDF doivent être repris.
    expect(bodies).toContain('est-ce que je parle bien à');
    expect(bodies).toContain('C\'est une question totalement légitime');
    expect(bodies).toContain('Le rendez-vous est gratuit et non engageant');
    // Les six cas d'ouverture du script sont couverts.
    expect(bodies).toContain('C\'est volontaire ou c\'est quelque chose que vous avez déjà envisagé ?');
    expect(bodies).toContain('pleinement satisfait de votre site');
    expect(bodies).toContain('si vous pouviez changer');
    expect(bodies).toContain('Qu\'est-ce qui a fait que vous ne l\'avez pas encore fait');
    // Et les sept objections du script sont couvertes.
    for (const objection of [
      'Ça ne m\'intéresse pas',
      'Ce n\'est pas une priorité',
      'Je manque de temps',
      'Envoyez-moi un email',
      'Je n\'ai pas le budget',
      'Combien ça va me coûter',
      'J\'ai déjà quelqu\'un qui s\'en occupe',
    ]) {
      expect(bodies, objection).toContain(objection);
    }
  });
});

describe('application du contenu de formation (PGlite)', () => {
  it('publie les 7 modules, leurs leçons et leurs quiz après la migration', async () => {
    const before = await pg.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM training_modules',
    );
    expect(before.rows[0].count).toBe(0);

    const result = await applyTrainingContent(db);
    expect(result.modules).toBe(7);
    expect(result.quizzes).toBe(7);
    expect(result.contentVersion).toBe(TRAINING_CONTENT_VERSION);
    expect(result.lessons).toBe(
      TRAINING_MODULES.reduce((total, module) => total + module.lessons.length, 0),
    );
    expect(result.questions).toBe(TRAINING_TOTAL_QUESTIONS);

    const modules = await pg.query<{ key: string; title: string; language: string; content_version: string; is_required: boolean }>(
      'SELECT key, title, language, content_version, is_required FROM training_modules ORDER BY order_index',
    );
    expect(modules.rows.map((row) => row.key)).toEqual(TRAINING_MODULES.map((module) => module.key));
    expect(modules.rows.every((row) => row.language === 'fr')).toBe(true);
    expect(modules.rows.every((row) => row.content_version === TRAINING_CONTENT_VERSION)).toBe(true);
    expect(modules.rows.every((row) => row.is_required === true)).toBe(true);

    const lessons = await pg.query<{ module_key: string; kind: string; count: number }>(
      `SELECT m.key AS module_key, l.kind, COUNT(*)::int AS count
         FROM training_lessons l
         JOIN training_modules m ON m.id = l.module_id
        GROUP BY m.key, l.kind`,
    );
    const byModule = new Map<string, Record<string, number>>();
    for (const row of lessons.rows) {
      byModule.set(row.module_key, { ...(byModule.get(row.module_key) ?? {}), [row.kind]: row.count });
    }
    for (const module of TRAINING_MODULES) {
      const counts = byModule.get(module.key) ?? {};
      expect(counts.lesson, module.key).toBe(module.lessons.filter((l) => l.kind === 'lesson').length);
      expect(counts.exercise, module.key).toBe(1);
      expect(counts.checklist, module.key).toBe(1);
    }

    const quizzes = await pg.query<{ module_key: string; passing_score: number; questions: number }>(
      `SELECT m.key AS module_key, q.passing_score, COUNT(qu.id)::int AS questions
         FROM training_quizzes q
         JOIN training_modules m ON m.id = q.module_id
         LEFT JOIN training_questions qu ON qu.quiz_id = q.id
        GROUP BY m.key, q.passing_score`,
    );
    expect(quizzes.rows).toHaveLength(7);
    for (const row of quizzes.rows) {
      const module = TRAINING_MODULES.find((item) => item.key === row.module_key)!;
      expect(row.questions, row.module_key).toBe(module.quiz.questions.length);
      expect(row.passing_score).toBe(module.quiz.passingScore);
    }

    // Les propositions sont bien stockées en JSONB et la bonne réponse est
    // cohérente avec le tableau.
    const questions = await pg.query<{ key: string; options: string[]; correct_index: number }>(
      'SELECT key, options, correct_index FROM training_questions ORDER BY key',
    );
    for (const row of questions.rows) {
      const expected = TRAINING_MODULES.flatMap((module) => module.quiz.questions).find(
        (question) => question.key === row.key,
      )!;
      expect(row.options).toEqual(expected.options);
      expect(row.correct_index).toBe(expected.correctIndex);
    }
  });

  it('est idempotent : réappliquer le contenu ne duplique aucune ligne', async () => {
    await applyTrainingContent(db);
    const snapshot = async () => {
      const [modules, lessons, quizzes, questions, certifications] = await Promise.all([
        pg.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM training_modules'),
        pg.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM training_lessons'),
        pg.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM training_quizzes'),
        pg.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM training_questions'),
        pg.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM training_certifications'),
      ]);
      return {
        modules: modules.rows[0].count,
        lessons: lessons.rows[0].count,
        quizzes: quizzes.rows[0].count,
        questions: questions.rows[0].count,
        certifications: certifications.rows[0].count,
      };
    };

    const first = await snapshot();
    await applyTrainingContent(db);
    const second = await snapshot();
    await applyTrainingContent(db);
    const third = await snapshot();

    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(first.modules).toBe(7);
    expect(first.quizzes).toBe(7);
  });

  it('met à jour le contenu existant sans dupliquer ni casser la progression', async () => {
    await applyTrainingContent(db);

    // Un agent existe et a commencé le parcours.
    await pg.query(
      "INSERT INTO users (name, email, password, role) VALUES ('Agent', 'agent-training@test.ch', 'x', 'agent')",
    );
    const lesson = await pg.query<{ id: number }>(
      "SELECT id FROM training_lessons WHERE key = 'm1-lecon-01-objectif'",
    );
    await pg.query(
      `INSERT INTO training_lesson_progress (user_id, lesson_id, status, completed_at)
       VALUES (1, ${lesson.rows[0].id}, 'completed', NOW())`,
    );

    // Le contenu est modifié « à la main » en base (simule une version
    // éditoriale divergente) puis réappliqué : l'upsert converge.
    await pg.query("UPDATE training_modules SET title = 'Titre obsolète' WHERE key = 'm1-preparation'");
    await pg.query("UPDATE training_lessons SET body = 'corps obsolète' WHERE key = 'm1-lecon-01-objectif'");

    await applyTrainingContent(db);

    const module = await pg.query<{ title: string }>(
      "SELECT title FROM training_modules WHERE key = 'm1-preparation'",
    );
    expect(module.rows[0].title).toBe(TRAINING_MODULES[0].title);

    const restored = await pg.query<{ body: string }>(
      "SELECT body FROM training_lessons WHERE key = 'm1-lecon-01-objectif'",
    );
    const restoredCount = await pg.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM training_lessons WHERE key = 'm1-lecon-01-objectif'",
    );
    expect(restoredCount.rows[0].count).toBe(1);
    expect(restored.rows[0].body).toBe(TRAINING_MODULES[0].lessons[0].body);

    // La progression de l'agent n'a pas été touchée.
    const progress = await pg.query<{ status: string }>(
      'SELECT status FROM training_lesson_progress WHERE user_id = 1',
    );
    expect(progress.rows).toHaveLength(1);
    expect(progress.rows[0].status).toBe('completed');
  });

  it('ne crée aucune certification (le backfill legacy appartient à la migration)', async () => {
    // Un agent créé AVANT l'application du contenu.
    await pg.query(
      "INSERT INTO users (name, email, password, role) VALUES ('Agent', 'agent-legacy@test.ch', 'x', 'agent')",
    );

    await applyTrainingContent(db);

    const certifications = await pg.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM training_certifications',
    );
    expect(certifications.rows[0].count).toBe(0);
  });
});
