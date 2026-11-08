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
  TRAINING_ROLEPLAY_SCENARIOS,
  TRAINING_TOTAL_QUESTIONS,
  applyTrainingContent,
} from '../../server/services/trainingContent.js';

/**
 * CONTENU DE FORMATION — contrôles de structure, de qualité et d'idempotence.
 *
 * Ce que ces tests verrouillent :
 *   - le catalogue expose EXACTEMENT 7 modules, tous requis pour la N1 ;
 *   - le parcours fait 41 blocs (3 à 6 leçons par module, 1 exercice,
 *     1 checklist) et la durée déclarée de chaque module est la somme de ses
 *     blocs ;
 *   - les clés sont uniques et stables (cibles de l'upsert) ;
 *   - le contenu est RÉEL (pas de texte de remplissage) ;
 *   - le contenu apprendant VOUVOIE systématiquement (aucun « tu / ton / tes ») ;
 *   - la promesse validée est « Maquette sous 48h » — et aucune autre
 *     formulation « 48 H » ne subsiste ;
 *   - les trois mises en situation (M2, M5, M6) sont structurées et évaluables ;
 *   - l'hygiène des quiz est contrôlée (pas de doublon DNC en M1, pas de
 *     question méta en M7, pas de question sur un contenu non enseigné) ;
 *   - l'application est idempotente : aucun doublon au second passage, les
 *     blocs retirés sont dépubliés et la progression n'est jamais réinitialisée ;
 *   - le service ne crée AUCUNE certification.
 */

let pg: PGlite;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  // UNE seule base PGlite pour toute la suite : le coût dominant est le
  // démarrage de WASM + le rejeu des migrations, pas les requêtes.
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

/** Tous les textes lus par l'apprenant : sert aux contrôles de ton et de coquilles. */
function learnerTexts(): Array<{ label: string; text: string }> {
  const texts: Array<{ label: string; text: string }> = [];
  for (const module of TRAINING_MODULES) {
    texts.push({ label: `${module.key}.objective`, text: module.objective });
    texts.push({ label: `${module.key}.description`, text: module.description });
    for (const lesson of module.lessons) {
      texts.push({ label: lesson.key, text: `${lesson.title}\n${lesson.body}` });
    }
    for (const question of module.quiz.questions) {
      texts.push({ label: `${question.key}.prompt`, text: question.prompt });
      texts.push({ label: `${question.key}.options`, text: question.options.join('\n') });
      texts.push({ label: `${question.key}.explanation`, text: question.explanation });
    }
  }
  for (const scenario of TRAINING_ROLEPLAY_SCENARIOS) {
    texts.push({
      label: `roleplay.${scenario.key}`,
      text: [
        scenario.title,
        scenario.context,
        scenario.prospectRole,
        scenario.objective,
        scenario.evaluationCriteria.join('\n'),
        scenario.sampleAnswer,
      ].join('\n'),
    });
  }
  return texts;
}

const ALL_LESSONS = TRAINING_MODULES.flatMap((module) => module.lessons);
const ALL_LESSON_BODIES = ALL_LESSONS.map((lesson) => lesson.body).join('\n');
const TOTAL_BLOCKS = TRAINING_MODULES.reduce((total, module) => total + module.lessons.length, 0);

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

  it('réduit le parcours à 41 blocs, avec 3 à 6 leçons, 1 exercice et 1 checklist par module', () => {
    // Révision éditoriale : 48 → 41 blocs, sans perte de compétence.
    expect(TOTAL_BLOCKS).toBe(41);
    expect(TOTAL_BLOCKS).toBeGreaterThanOrEqual(38);
    expect(TOTAL_BLOCKS).toBeLessThanOrEqual(42);

    for (const module of TRAINING_MODULES) {
      const lessons = module.lessons.filter((lesson) => lesson.kind === 'lesson');
      const exercises = module.lessons.filter((lesson) => lesson.kind === 'exercise');
      const checklists = module.lessons.filter((lesson) => lesson.kind === 'checklist');

      expect(lessons.length, module.key).toBeGreaterThanOrEqual(3);
      expect(lessons.length, module.key).toBeLessThanOrEqual(6);
      expect(exercises, module.key).toHaveLength(1);
      expect(checklists, module.key).toHaveLength(1);
    }
  });

  it('déclare une durée de module cohérente avec la somme de ses blocs', () => {
    for (const module of TRAINING_MODULES) {
      const sum = module.lessons.reduce((total, lesson) => total + lesson.durationMinutes, 0);
      expect(module.durationMinutes, module.key).toBe(sum);
    }
  });

  it('donne à chaque module un quiz complet de 5 à 8 questions', () => {
    for (const module of TRAINING_MODULES) {
      // Le quiz : 5 à 8 questions, réponses et explications.
      expect(module.quiz.questions.length, module.key).toBeGreaterThanOrEqual(5);
      expect(module.quiz.questions.length, module.key).toBeLessThanOrEqual(8);
      expect(module.quiz.passingScore).toBeGreaterThan(0);
      expect(module.quiz.maxAttempts).toBeGreaterThan(0);
    }
    expect(TRAINING_TOTAL_QUESTIONS).toBe(42);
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
    const prompts = new Set<string>();
    for (const module of TRAINING_MODULES) {
      for (const question of module.quiz.questions) {
        expect(question.prompt.length, question.key).toBeGreaterThan(20);
        expect(question.options.length, question.key).toBeGreaterThanOrEqual(3);
        expect(new Set(question.options).size, question.key).toBe(question.options.length);
        expect(question.correctIndex, question.key).toBeGreaterThanOrEqual(0);
        expect(question.correctIndex, question.key).toBeLessThan(question.options.length);
        expect(question.explanation.length, question.key).toBeGreaterThan(40);

        const normalized = question.prompt.toLowerCase().replace(/\s+/g, ' ').trim();
        expect(prompts.has(normalized), `prompt dupliqué : ${question.key}`).toBe(false);
        prompts.add(normalized);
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

  it('vouvoie systématiquement le contenu apprenant (aucun tu / ton / tes)', () => {
    // Les seules formes verbales admises s'adressent au lecteur avec « vous ».
    // Les frontières sont Unicode : « obsolète » ne doit pas déclencher « te ».
    const tutoiement =
      /(?<![\p{L}\p{M}])(tu|ton|ta|tes|toi|te)(?![\p{L}\p{M}])|(?<![\p{L}\p{M}])t['’](as|es|en|y)(?![\p{L}\p{M}])/iu;
    for (const { label, text } of learnerTexts()) {
      const match = text.match(tutoiement);
      expect(match?.[0], `${label} contient un tutoiement : « ${match?.[0]} »`).toBeUndefined();
    }
  });

  it('utilise la promesse validée « Maquette sous 48h », sans ancienne mention 48 H', () => {
    expect(ALL_LESSON_BODIES).toContain('Maquette sous 48h');

    // Aucune ancienne formulation « 48 H » / « 48H » ne doit subsister.
    expect(ALL_LESSON_BODIES).not.toMatch(/\b48\s+H\b/i);
    expect(ALL_LESSON_BODIES).not.toMatch(/48H/);
    expect(ALL_LESSON_BODIES).not.toMatch(/48\s*heures?/i);

    // Chaque occurrence de « 48h » est incluse dans la formulation exacte.
    const occurrences = ALL_LESSON_BODIES.match(/48\s?h/gi) ?? [];
    const exact = ALL_LESSON_BODIES.match(/Maquette sous 48h/g) ?? [];
    expect(occurrences.length).toBe(exact.length);

    // La promesse est enseignée dans les modules qui la portent.
    for (const moduleKey of ['m1-preparation', 'm4-argumentation', 'm5-objections']) {
      const module = TRAINING_MODULES.find((item) => item.key === moduleKey)!;
      expect(
        module.lessons.some((lesson) => lesson.body.includes('Maquette sous 48h')),
        moduleKey,
      ).toBe(true);
    }
  });

  it('fournit trois mises en situation structurées (M2, M5, M6)', () => {
    expect(TRAINING_ROLEPLAY_SCENARIOS).toHaveLength(3);
    expect(TRAINING_ROLEPLAY_SCENARIOS.map((scenario) => scenario.moduleKey)).toEqual([
      'm2-ouverture',
      'm5-objections',
      'm6-closing',
    ]);

    for (const scenario of TRAINING_ROLEPLAY_SCENARIOS) {
      expect(scenario.title.length, scenario.key).toBeGreaterThan(15);
      expect(scenario.context.length, scenario.key).toBeGreaterThan(80);
      expect(scenario.prospectRole.length, scenario.key).toBeGreaterThan(60);
      expect(scenario.objective.length, scenario.key).toBeGreaterThan(60);
      expect(scenario.evaluationCriteria, scenario.key).toHaveLength(3);
      for (const criteria of scenario.evaluationCriteria) {
        expect(criteria.length, scenario.key).toBeGreaterThan(30);
      }
      expect(scenario.sampleAnswer.length, scenario.key).toBeGreaterThan(150);

      // Le texte est directement utilisable comme `training_roleplays.scenario`.
      expect(scenario.scenarioText).toContain('CONTEXTE :');
      expect(scenario.scenarioText).toContain('RÔLE DU PROSPECT :');
      expect(scenario.scenarioText).toContain('OBJECTIF :');
      expect(scenario.scenarioText).toContain("CRITÈRES D'ÉVALUATION :");
      expect(scenario.scenarioText).toContain('EXEMPLE DE BONNE RÉPONSE :');
    }
  });

  it('nettoie les quiz : un seul thème DNC en M1, pas de question méta en M7', () => {
    const m1 = TRAINING_MODULES[0];
    const m1DncQuestions = m1.quiz.questions.filter((question) =>
      /DNC|liste de blocage/i.test(question.prompt),
    );
    expect(m1DncQuestions).toHaveLength(1);

    // La question M1 sur la vérification DNC ne doit pas être un doublon de
    // celle qui demande ce qu'on fait face à un prospect en liste de blocage.
    expect(m1DncQuestions[0].key).toBe('m1-q3');

    const m7 = TRAINING_MODULES[6];
    const m7Meta = m7.quiz.questions.find((question) =>
      /formation.*obligatoire|certification|phoner/i.test(`${question.prompt}\n${question.options.join(' ')}`),
    );
    expect(m7Meta?.key ?? null).toBeNull();

    // La question M2 sur le rappel teste un contenu désormais enseigné.
    const m2 = TRAINING_MODULES[1];
    expect(m2.quiz.questions.some((question) => question.key === 'm2-q6')).toBe(true);
    expect(
      m2.lessons.some((lesson) => /créneau précis de rappel/i.test(lesson.body)),
      'm2-q6 doit porter sur un contenu enseigné dans M2',
    ).toBe(true);

    // Plus aucune coquille anglaise ou faute signalée par l'audit.
    for (const { label, text } of learnerTexts()) {
      for (const typo of [
        'professionally',
        'prospectscus',
        'requests un rappel',
        'Peufficient',
        'mistrust',
        'considerez que le besoin',
        'engagement l\'entreprise',
        'envoyierez',
      ]) {
        expect(text.toLowerCase(), `${label} contient « ${typo} »`).not.toContain(typo.toLowerCase());
      }
    }
  });

  it('traite l\'objection « c\'est une arnaque ? » de manière conforme et factuelle', () => {
    // La leçon qui enseigne la réponse reprend le verbatim du script.
    const answerLessons = ALL_LESSONS.filter(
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
    expect(ALL_LESSONS.some((lesson) => lesson.body.includes("C'est une arnaque ?"))).toBe(true);
  });

  it('reprend les extraits verbatim du script de coaching', () => {
    // Accroche, objection « arnaque », proposition de rendez-vous : les trois
    // verbatim structurants du script PDF doivent être repris.
    expect(ALL_LESSON_BODIES).toContain('est-ce que je parle bien à');
    expect(ALL_LESSON_BODIES).toContain('C\'est une question totalement légitime');
    expect(ALL_LESSON_BODIES).toContain('Le rendez-vous est gratuit et non engageant');
    // Les six cas d'ouverture du script sont couverts.
    expect(ALL_LESSON_BODIES).toContain('C\'est volontaire ou c\'est quelque chose que vous avez déjà envisagé ?');
    expect(ALL_LESSON_BODIES).toContain('pleinement satisfait de votre site');
    expect(ALL_LESSON_BODIES).toContain('si vous pouviez changer');
    expect(ALL_LESSON_BODIES).toContain('Qu\'est-ce qui a fait que vous ne l\'avez pas encore fait');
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
      expect(ALL_LESSON_BODIES, objection).toContain(objection);
    }
  });
});

describe('application du contenu de formation (PGlite)', () => {
  it('publie les 7 modules, leurs 41 blocs et leurs quiz après la migration', async () => {
    const before = await pg.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM training_modules',
    );
    expect(before.rows[0].count).toBe(0);

    const result = await applyTrainingContent(db);
    expect(result.modules).toBe(7);
    expect(result.quizzes).toBe(7);
    expect(result.lessons).toBe(41);
    expect(result.retiredLessons).toBe(0);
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
        WHERE l.is_published = TRUE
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
    expect(first.lessons).toBe(41);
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

  it('dépublie un bloc retiré du catalogue sans supprimer sa progression', async () => {
    await applyTrainingContent(db);

    const module = await pg.query<{ id: number; program_id: number }>(
      "SELECT id, program_id FROM training_modules WHERE key = 'm1-preparation'",
    );
    await pg.query(
      `INSERT INTO training_lessons
         (module_id, program_id, key, title, body, kind, order_index, duration_minutes, is_published)
       VALUES
         (${module.rows[0].id}, ${module.rows[0].program_id}, 'm1-ancien-bloc', 'Ancien bloc', 'Corps retiré', 'lesson', 99, 5, TRUE)`,
    );
    await pg.query(
      `INSERT INTO training_lesson_progress (user_id, lesson_id, status, completed_at)
       SELECT 1, id, 'completed', NOW() FROM training_lessons WHERE key = 'm1-ancien-bloc'`,
    );

    const result = await applyTrainingContent(db);
    expect(result.retiredLessons).toBe(1);

    const retired = await pg.query<{ is_published: boolean }>(
      "SELECT is_published FROM training_lessons WHERE key = 'm1-ancien-bloc'",
    );
    expect(retired.rows[0].is_published).toBe(false);

    const progress = await pg.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
         FROM training_lesson_progress p
         JOIN training_lessons l ON l.id = p.lesson_id
        WHERE l.key = 'm1-ancien-bloc'`,
    );
    expect(progress.rows[0].count).toBe(1);

    // Idempotent : le bloc déjà dépublié n'est plus compté.
    const second = await applyTrainingContent(db);
    expect(second.retiredLessons).toBe(0);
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
