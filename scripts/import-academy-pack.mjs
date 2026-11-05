#!/usr/bin/env node
/**
 * IMPORTEUR — Pack « prospection-academy » 1.0.0.
 *
 * Ce script importe le pack éditorial multi-locale dans le schéma Formation V2
 * (migrations 0028/0029). Il est volontairement séparé des migrations :
 *   - les migrations sont immuables (checksum) ;
 *   - le contenu doit pouvoir être réimporté/corrigé sans DDL.
 *
 * GARANTIES
 * ---------
 *  1. INTÉGRITÉ : manifest.json est lu, puis CHAQUE fichier qu'il décrit est
 *     revérifié (taille + SHA-256). Un seul écart bloque l'import avant toute
 *     connexion à la base.
 *  2. VALIDATION : les objets du pack sont validés contre `schemas/*.json`
 *     (sous-ensemble JSON Schema suffisant pour ces schémas), puis par des
 *     contrôles croisés de volumes et de références.
 *  3. EXTRACTION HORS DÉPÔT : le zip est décompressé sous
 *     `<tmp>/opencode/academy-import/run-*` et jamais dans le repo.
 *  4. AUCUNE PUBLICATION : programme `draft`, contenu `is_published = FALSE`.
 *  5. CORRIGÉS ISOLÉS : `answer_key.json`, `simulation_rubrics.json` et les
 *     champs sensibles ne sont écrits QUE dans `training_scoring_keys`.
 *  6. IDEMPOTENCE : upserts sur les clés par programme / par module.
 *  7. TRANSACTION PAR LOCALE : une locale échoue => rollback de cette locale.
 *
 * USAGE
 *   node scripts/import-academy-pack.mjs --zip <pack.zip> --locale fr-CH|fr-FR|de-DE|all \
 *     [--dry-run] [--database <postgres-url>]
 *
 * La base n'est jamais lue depuis `.env` : `--database` ou la variable
 * d'environnement DATABASE_URL explicitement fournie au processus.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, mkdir, rm, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACK_KEY = 'prospection-academy';
const PACK_VERSION = '1.0.0';
const SUPPORTED_LOCALES = ['fr-FR', 'fr-CH', 'de-DE'];
const LOCALE_MARKET = { 'fr-FR': 'FR', 'fr-CH': 'CH', 'de-DE': 'DE' };
const DEFAULT_DATABASE = process.env.DATABASE_URL || '';

/**
 * Compétences du pack → capacités CRM.
 *
 * `competencies.json` ne porte PAS de champ capability : le mapping est une
 * décision d'intégration explicite, documentée dans docs/training-v2-import.md.
 * `is_critical` est repris tel quel de `competencies[].critical`.
 */
const COMPETENCY_CAPABILITIES = {
  'C-BOOK': ['book_meeting'],
  'C-CRM': ['close_deal', 'view_amounts'],
  'C-DATA': ['call', 'view_amounts'],
  'C-DISCOVERY': ['call', 'book_meeting'],
  'C-FEEDBACK': ['view_amounts'],
  'C-HONEST': ['call', 'book_meeting'],
  'C-INTEGRATE': ['call', 'close_deal'],
  'C-KPI': ['view_amounts'],
  'C-LEGAL': ['call', 'view_amounts'],
  'C-LISTEN': ['call', 'book_meeting'],
  'C-OBJECTION': ['close_deal'],
  'C-OPEN': ['call'],
  'C-PREP': ['call'],
  'C-QUALIFY': ['book_meeting'],
  'C-STOP': ['call'],
  'C-WEB': ['call'],
};

/** Fichiers/racines qui ne doivent jamais être servis à un agent. */
const NEVER_EXPOSED_GLOBAL = [
  'manifest.json',
  'certification_policy.json',
  'review_queue.json',
  'legal_matrix.json',
  'source_traceability.json',
  'qa/',
  'schemas/',
];
const NEVER_EXPOSED_LOCALE = [
  'answer_key.json',
  'simulation_rubrics.json',
  'exams.json',
];

class PackError extends Error {}

const print = (...args) => console.log(...args);

function parseArgs(argv) {
  const options = {
    zip: null,
    locale: 'all',
    dryRun: false,
    database: DEFAULT_DATABASE,
    keepTemp: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--zip') options.zip = argv[++i];
    else if (token === '--locale') options.locale = argv[++i];
    else if (token === '--database') options.database = argv[++i];
    else if (token === '--dry-run') options.dryRun = true;
    else if (token === '--keep-temp') options.keepTemp = true;
    else if (token === '--help' || token === '-h') {
      print(`Usage: node scripts/import-academy-pack.mjs --zip <pack.zip> --locale fr-FR|fr-CH|de-DE|all [--dry-run] [--database <url>]`);
      process.exit(0);
    } else {
      throw new PackError(`Argument inconnu : ${token}`);
    }
  }
  if (!options.zip) throw new PackError('--zip <chemin> est obligatoire.');
  if (options.locale !== 'all' && !SUPPORTED_LOCALES.includes(options.locale)) {
    throw new PackError(`--locale invalide : ${options.locale}. Attendu : ${SUPPORTED_LOCALES.join(', ')} ou all.`);
  }
  if (!options.dryRun && !options.database) {
    throw new PackError('Base absente : fournir --database <url> (ou DATABASE_URL explicite). Refus de lire .env.');
  }
  return options;
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

async function sha256File(filePath) {
  return createHash('sha256').update(await readFile(filePath)).digest('hex');
}

async function walkFiles(root, relative = '') {
  const entries = await readdir(path.join(root, relative), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const rel = relative ? path.join(relative, entry.name) : entry.name;
    if (entry.isDirectory()) files.push(...(await walkFiles(root, rel)));
    else if (entry.isFile()) files.push(rel.split(path.sep).join('/'));
  }
  return files;
}

/* ------------------------------------------------------------------------- */
/* Validation JSON Schema (sous-ensemble strict, sans dépendance)            */
/* ------------------------------------------------------------------------- */

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateSchema(value, schema, pointer = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const matches = types.some((type) => {
      if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
      if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
      return type === actual;
    });
    if (!matches) {
      errors.push(`${pointer}: type ${actual}, attendu ${types.join('|')}`);
      return errors;
    }
  }

  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${pointer}: constante attendue ${JSON.stringify(schema.const)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) {
    errors.push(`${pointer}: valeur hors enum (${JSON.stringify(value)})`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${pointer}: chaîne trop courte (${value.length} < ${schema.minLength})`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${pointer}: ne correspond pas à ${schema.pattern}`);
    }
  }
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) {
    errors.push(`${pointer}: ${value} < minimum ${schema.minimum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${pointer}: ${value.length} élément(s), minimum ${schema.minItems}`);
    }
    if (schema.items) {
      value.forEach((item, index) => errors.push(...validateSchema(item, schema.items, `${pointer}[${index}]`)));
    }
  }
  if (isObject(value)) {
    for (const required of schema.required || []) {
      if (!(required in value)) errors.push(`${pointer}: propriété requise absente « ${required} »`);
    }
    for (const [key, child] of Object.entries(schema.properties || {})) {
      if (key in value) errors.push(...validateSchema(value[key], child, `${pointer}.${key}`));
    }
    if (schema.additionalProperties === false) {
      const allowed = new Set(Object.keys(schema.properties || {}));
      for (const key of Object.keys(value)) {
        if (!allowed.has(key)) errors.push(`${pointer}: propriété non autorisée « ${key} »`);
      }
    }
  }
  for (const [index, sub] of (schema.allOf || []).entries()) {
    errors.push(...validateSchema(value, sub, `${pointer}<allOf:${index}>`));
  }
  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.filter((sub) => validateSchema(value, sub, pointer).length === 0);
    if (matches.length === 0) errors.push(`${pointer}: aucun anyOf satisfait`);
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((sub) => validateSchema(value, sub, pointer).length === 0);
    if (matches.length !== 1) errors.push(`${pointer}: ${matches.length} branches oneOf satisfaites (1 attendue)`);
  }
  return errors;
}

function assertSchema(value, schema, label) {
  const errors = validateSchema(value, schema);
  if (errors.length > 0) {
    throw new PackError(`Validation schéma échouée pour ${label} :\n  - ${errors.slice(0, 8).join('\n  - ')}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new PackError(message);
}

/* ------------------------------------------------------------------------- */
/* Extraction + intégrité                                                    */
/* ------------------------------------------------------------------------- */

async function extractPack(zipPath) {
  const archiveStat = await stat(zipPath);
  assert(archiveStat.isFile(), `Archive introuvable : ${zipPath}`);

  const tmpRoot = path.join(os.tmpdir(), 'opencode', 'academy-import');
  await mkdir(tmpRoot, { recursive: true });
  const realTmpRoot = await realpath(tmpRoot);
  const realRepo = await realpath(REPO_ROOT);
  assert(
    !realTmpRoot.startsWith(`${realRepo}${path.sep}`) && realTmpRoot !== realRepo,
    `Refus d'extraire dans le dépôt : ${realTmpRoot}`,
  );

  const destination = await mkdtemp(path.join(realTmpRoot, 'run-'));
  const unzip = spawnSync('unzip', ['-qq', zipPath, '-d', destination], { encoding: 'utf8' });
  if (unzip.status !== 0) {
    throw new PackError(`unzip a échoué (${unzip.status}) : ${unzip.stderr || unzip.stdout}`);
  }

  const entries = await readdir(destination, { withFileTypes: true });
  let packRoot = destination;
  if (!entries.some((entry) => entry.isFile() && entry.name === 'manifest.json')) {
    const dirs = entries.filter((entry) => entry.isDirectory());
    assert(dirs.length === 1, 'Structure du zip inattendue : manifest.json introuvable à la racine.');
    packRoot = path.join(destination, dirs[0].name);
  }
  return { destination, packRoot };
}

async function verifyManifest(packRoot, zipPath) {
  const manifestPath = path.join(packRoot, 'manifest.json');
  const manifest = await readJson(manifestPath);

  const academySchema = await readJson(path.join(packRoot, 'schemas', 'academy.schema.json'));
  assertSchema(manifest, academySchema, 'manifest.json');

  const declared = new Map();
  const problems = [];
  let manifestSelfSha256 = null;
  for (const entry of manifest.files) {
    assert(typeof entry.path === 'string' && entry.path.length > 0, 'manifest: entrée sans chemin');
    const normalized = path.posix.normalize(entry.path);
    assert(!normalized.startsWith('../') && !path.posix.isAbsolute(normalized), `manifest: chemin non sûr ${entry.path}`);
    declared.set(normalized, entry);

    const absolute = path.join(packRoot, normalized);
    let content;
    try {
      content = await readFile(absolute);
    } catch {
      problems.push(`fichier absent : ${entry.path}`);
      continue;
    }
    const digest = createHash('sha256').update(content).digest('hex');
    // manifest.json ne peut pas stocker son propre SHA dans lui-même : le pack
    // le déclare explicitement avec sha256/bytes = null + integrity_note.
    // On calcule quand même l'empreinte et on la reporte (sans comparaison).
    if (normalized === 'manifest.json' && entry.sha256 === null && entry.bytes === null) {
      manifestSelfSha256 = digest;
      continue;
    }
    if (typeof entry.bytes === 'number' && content.byteLength !== entry.bytes) {
      problems.push(`taille ${entry.path}: ${content.byteLength} ≠ ${entry.bytes}`);
    }
    if (digest !== entry.sha256) {
      problems.push(`sha256 ${entry.path}: ${digest} ≠ ${entry.sha256}`);
    }
  }

  const actualFiles = await walkFiles(packRoot);
  for (const file of actualFiles) {
    if (!declared.has(file)) problems.push(`fichier non déclaré : ${file}`);
  }
  for (const file of declared.keys()) {
    if (!actualFiles.includes(file)) problems.push(`fichier déclaré mais absent : ${file}`);
  }

  if (problems.length > 0) {
    throw new PackError(
      `Intégrité du pack REFUSÉE (${problems.length} écart(s)) :\n  - ${problems.slice(0, 12).join('\n  - ')}`,
    );
  }

  const archiveSha256 = await sha256File(zipPath);
  return {
    manifest,
    archiveSha256,
    manifestSelfSha256,
    verifiedFiles: declared.size,
    manifestProblems: problems,
  };
}

/* ------------------------------------------------------------------------- */
/* Lecture + validation métier du pack                                       */
/* ------------------------------------------------------------------------- */

async function loadPack(packRoot, manifest, archiveSha256) {
  const schemas = {
    lesson: await readJson(path.join(packRoot, 'schemas', 'lesson.schema.json')),
    question: await readJson(path.join(packRoot, 'schemas', 'question.schema.json')),
    simulation: await readJson(path.join(packRoot, 'schemas', 'simulation.schema.json')),
    assessment: await readJson(path.join(packRoot, 'schemas', 'assessment.schema.json')),
  };

  const curriculum = await readJson(path.join(packRoot, 'curriculum.json'));
  const competencyDoc = await readJson(path.join(packRoot, 'competencies.json'));
  const legalMatrix = await readJson(path.join(packRoot, 'legal_matrix.json'));
  const reviewQueue = await readJson(path.join(packRoot, 'review_queue.json'));
  const certificationPolicy = await readJson(path.join(packRoot, 'certification_policy.json'));

  const teachingModules = curriculum.modules
    .filter((mod) => /^M\d{2}$/.test(mod.module_id))
    .sort((a, b) => a.order - b.order);
  const finalModule = curriculum.modules.find((mod) => mod.module_id === 'FINAL');
  assert(finalModule, 'curriculum: module FINAL absent.');
  assert(teachingModules.length === 10, `curriculum: ${teachingModules.length} modules d'enseignement (10 attendus).`);
  assert(
    teachingModules.map((mod) => mod.module_id).join(',') === 'M00,M01,M02,M03,M04,M05,M06,M07,M08,M09',
    'curriculum: ordre des modules inattendu.',
  );
  assert(finalModule.assessment_ids?.join(',') === 'FINAL-A,FINAL-B', 'curriculum: FINAL-A/FINAL-B attendus.');

  const competencies = new Map(competencyDoc.competencies.map((item) => [item.id, item]));
  assert(competencies.size === 16, `competencies: ${competencies.size} compétences (16 attendues).`);
  for (const competency of competencies.values()) {
    const capabilities = COMPETENCY_CAPABILITIES[competency.id];
    assert(capabilities?.length > 0, `compétences: aucune capacité CRM mappée pour ${competency.id}.`);
  }

  assert(legalMatrix.rules.length === 12, `legal_matrix: ${legalMatrix.rules.length} règles (12 attendues).`);
  assert(reviewQueue.entries.length === 17, `review_queue: ${reviewQueue.entries.length} entrées (17 attendues).`);

  const locales = {};
  for (const locale of SUPPORTED_LOCALES) {
    locales[locale] = await loadLocale(packRoot, locale, {
      schemas,
      curriculum,
      teachingModules,
      finalModule,
      certificationPolicy,
      manifest,
    });
  }

  return {
    root: packRoot,
    manifest,
    archiveSha256,
    schemas,
    curriculum,
    teachingModules,
    finalModule,
    competencies,
    legalMatrix,
    reviewQueue,
    certificationPolicy,
    locales,
  };
}

async function loadLocale(packRoot, locale, shared) {
  const moduleDirRoot = path.join(packRoot, 'content', locale, 'modules');
  const assessmentRoot = path.join(packRoot, 'assessments', locale);

  const modules = [];
  const officialLessonKeys = new Set();
  for (const mod of shared.teachingModules) {
    const moduleDir = path.join(moduleDirRoot, mod.module_id);
    const readmePath = path.join(moduleDir, 'README.md');
    const readme = await readFile(readmePath, 'utf8');
    const lessons = [];
    for (const [index, lessonId] of mod.lesson_ids.entries()) {
      const metadataPath = path.join(moduleDir, `${lessonId}.json`);
      const markdownPath = path.join(moduleDir, `${lessonId}.md`);
      const metadata = await readJson(metadataPath);
      const markdown = await readFile(markdownPath, 'utf8');
      assertSchema(metadata, shared.schemas.lesson, `${locale}/${lessonId}.json`);
      assert(metadata.id === lessonId, `${locale}: ${lessonId}.json porte id ${metadata.id}`);
      assert(metadata.module_id === mod.module_id, `${locale}: ${lessonId} rattachée à ${metadata.module_id}`);
      assert(metadata.locale === locale, `${locale}: ${lessonId} déclare ${metadata.locale}`);
      assert(metadata.content_path === `content/${locale}/modules/${mod.module_id}/${lessonId}.md`, `${locale}: content_path incohérent pour ${lessonId}`);
      assert(!officialLessonKeys.has(lessonId), `leçon dupliquée : ${lessonId}`);
      officialLessonKeys.add(lessonId);

      const heading = markdown.split('\n')[0].replace(/^#\s*/, '');
      const title = heading.includes('—') ? heading.split('—').slice(1).join('—').trim() : heading;
      lessons.push({
        key: lessonId,
        title: title || lessonId,
        body: markdown,
        kind: 'lesson',
        orderIndex: index + 1,
        durationMinutes: metadata.estimated_minutes,
        sourcePath: `content/${locale}/modules/${mod.module_id}/${lessonId}.md`,
        checksum: createHash('sha256').update(markdown).digest('hex'),
        competencyIds: metadata.competency_ids,
      });
    }
    assert(lessons.length === mod.lesson_ids.length, `${locale}: leçons manquantes pour ${mod.module_id}`);
    modules.push({
      key: mod.module_id,
      title: mod.title[locale],
      objective: mod.objective[locale],
      description: `Module ${mod.module_id} du pack ${PACK_KEY} ${PACK_VERSION}.`,
      orderIndex: mod.order + 1,
      durationMinutes: mod.estimated_minutes,
      competencies: mod.competency_ids,
      quizMinutes: mod.time_budget?.module_quiz_minutes ?? 0,
      sourcePath: `content/${locale}/modules/${mod.module_id}/README.md`,
      checksum: createHash('sha256').update(readme).digest('hex'),
      lessons,
    });
  }
  assert(officialLessonKeys.size === 32, `${locale}: ${officialLessonKeys.size} leçons officielles (32 attendues).`);

  const kpiMarkdown = await readFile(path.join(moduleDirRoot, 'M08', 'KPI_WORKSHOP.md'), 'utf8');
  const kpiPracticeRaw = await readFile(path.join(moduleDirRoot, 'M08', 'kpi_practice.json'), 'utf8');
  const kpiPractice = JSON.parse(kpiPracticeRaw);
  const kpiExtra = {
    key: 'M08-KPI-WORKSHOP',
    title: 'Atelier KPI — hors décompte officiel',
    body: `${kpiMarkdown.trim()}\n\n## Données d'entraînement (kpi_practice.json)\n\n\`\`\`json\n${kpiPracticeRaw.trim()}\n\`\`\`\n`,
    kind: 'exercise',
    orderIndex: 99,
    durationMinutes: 0,
    sourcePath: `content/${locale}/modules/M08/KPI_WORKSHOP.md`,
    checksum: createHash('sha256').update(kpiMarkdown).digest('hex'),
    attachedToModule: 'M08',
    extraPracticeChecksum: createHash('sha256').update(kpiPracticeRaw).digest('hex'),
  };

  const questionsDoc = await readJson(path.join(assessmentRoot, 'questions.json'));
  assert(questionsDoc.locale === locale, `${locale}: questions.json déclare ${questionsDoc.locale}`);
  for (const item of questionsDoc.items) {
    assertSchema(item, shared.schemas.question, `${locale}/${item.id}`);
    assert(item.locale === locale, `${locale}: ${item.id} déclare ${item.locale}`);
  }
  const mcqByModule = new Map();
  const openAnswers = [];
  const decisionCases = [];
  for (const item of questionsDoc.items) {
    if (item.item_type === 'single_choice') {
      if (!mcqByModule.has(item.module_id)) mcqByModule.set(item.module_id, []);
      mcqByModule.get(item.module_id).push(item);
    } else if (item.item_type === 'open') {
      openAnswers.push(item);
    } else if (item.item_type === 'decision_case') {
      decisionCases.push(item);
    } else {
      throw new PackError(`${locale}: item_type inconnu ${item.item_type} (${item.id}).`);
    }
  }
  for (const mod of shared.teachingModules) {
    const bank = mcqByModule.get(mod.module_id) || [];
    assert(bank.length === 10, `${locale}: ${bank.length} QCM pour ${mod.module_id} (10 attendus).`);
  }
  assert(openAnswers.length === 30, `${locale}: ${openAnswers.length} réponses ouvertes (30 attendues).`);
  assert(decisionCases.length === 24, `${locale}: ${decisionCases.length} cas décisionnels (24 attendus).`);

  const answerKeyDoc = await readJson(path.join(assessmentRoot, 'answer_key.json'));
  assert(answerKeyDoc.locale === locale, `${locale}: answer_key.json déclare ${answerKeyDoc.locale}`);
  assert(
    answerKeyDoc.access_policy === 'restricted_evaluator_only_never_send_to_learner',
    `${locale}: answer_key.json n'est pas marqué evaluator-only.`,
  );
  const answerKey = new Map(answerKeyDoc.items.map((item) => [item.id, item]));
  for (const item of questionsDoc.items) {
    assert(answerKey.has(item.id), `${locale}: corrigé manquant pour ${item.id}.`);
  }
  assert(answerKey.size === questionsDoc.items.length, `${locale}: corrigé en trop (${answerKey.size} vs ${questionsDoc.items.length}).`);

  for (const item of [...mcqByModule.values()].flat()) {
    const key = answerKey.get(item.id);
    assert(
      item.options.some((option) => option.id === key.correct_answer),
      `${locale}: ${item.id} corrigé ${key.correct_answer} absent des options.`,
    );
  }
  for (const item of decisionCases) {
    const key = answerKey.get(item.id);
    assert(
      item.options.some((option) => option.id === key.correct_answer),
      `${locale}: ${item.id} décision ${key.correct_answer} absente des options.`,
    );
  }
  for (const item of openAnswers) {
    const key = answerKey.get(item.id);
    assert(key.rubric && Array.isArray(key.rubric.criteria), `${locale}: ${item.id} sans rubric.`);
  }

  const simulationsDoc = await readJson(path.join(assessmentRoot, 'simulations.json'));
  assert(simulationsDoc.locale === locale, `${locale}: simulations.json déclare ${simulationsDoc.locale}`);
  assert(simulationsDoc.simulations.length === 12, `${locale}: ${simulationsDoc.simulations.length} simulations (12 attendues).`);
  for (const simulation of simulationsDoc.simulations) {
    assertSchema(simulation, shared.schemas.simulation, `${locale}/${simulation.id}`);
  }

  const rubricsDoc = await readJson(path.join(assessmentRoot, 'simulation_rubrics.json'));
  assert(rubricsDoc.access_policy === 'restricted_evaluator_only', `${locale}: rubrics non evaluator-only.`);
  const rubrics = new Map(rubricsDoc.rubrics.map((rubric) => [rubric.id, rubric]));
  for (const simulation of simulationsDoc.simulations) {
    assert(rubrics.has(simulation.id), `${locale}: rubrique manquante pour ${simulation.id}.`);
  }
  assert(rubrics.size === 12, `${locale}: ${rubrics.size} rubriques (12 attendues).`);

  const examsDoc = await readJson(path.join(assessmentRoot, 'exams.json'));
  assert(examsDoc.locale === locale, `${locale}: exams.json déclare ${examsDoc.locale}`);
  assert(examsDoc.exams.length === 2, `${locale}: ${examsDoc.exams.length} examens (2 attendus).`);
  const examIds = new Set();
  for (const exam of examsDoc.exams) {
    assertSchema(exam, shared.schemas.assessment, `${locale}/${exam.id}`);
    assert(!examIds.has(exam.id), `${locale}: examen dupliqué ${exam.id}`);
    examIds.add(exam.id);
    const written = exam.parts.find((part) => part.name === 'written');
    const simulation = exam.parts.find((part) => part.name === 'simulation');
    assert(written && simulation, `${locale}: ${exam.id} doit avoir les parties written et simulation.`);
    const ids = written.question_ids || [];
    const mcq = ids.filter((id) => id.startsWith('Q-'));
    const open = ids.filter((id) => id.startsWith('OPEN-'));
    const decision = ids.filter((id) => id.startsWith('CASE-'));
    assert(mcq.length === 14, `${locale}: ${exam.id} contient ${mcq.length} QCM (14 attendus).`);
    assert(open.length === 2, `${locale}: ${exam.id} contient ${open.length} ouvertes (2 attendues).`);
    assert(decision.length === 2, `${locale}: ${exam.id} contient ${decision.length} décisions (2 attendues).`);
    assert(simulation.simulation_ids?.length === 2, `${locale}: ${exam.id} contient ${simulation.simulation_ids?.length} simulations (2 attendues).`);
    for (const id of ids) {
      assert(answerKey.has(id), `${locale}: ${exam.id} référence ${id} sans corrigé.`);
    }
    for (const id of simulation.simulation_ids || []) {
      assert(rubrics.has(id), `${locale}: ${exam.id} référence la simulation ${id} sans rubrique.`);
    }
  }
  assert(examIds.has('FINAL-A') && examIds.has('FINAL-B'), `${locale}: FINAL-A et FINAL-B requis.`);

  const declaredCounts = shared.manifest.counts?.per_locale?.[locale];
  if (declaredCounts) {
    const actual = {
      lessons: officialLessonKeys.size,
      mcq: [...mcqByModule.values()].reduce((sum, bank) => sum + bank.length, 0),
      open: openAnswers.length,
      decisions: decisionCases.length,
      simulations: simulationsDoc.simulations.length,
    };
    for (const [field, count] of Object.entries(actual)) {
      assert(
        declaredCounts[field] === count,
        `${locale}: manifest.counts.${field}=${declaredCounts[field]} mais pack=${count}.`,
      );
    }
  }

  return {
    locale,
    market: LOCALE_MARKET[locale],
    modules,
    kpiExtra,
    questions: questionsDoc.items,
    mcqByModule,
    openAnswers,
    decisionCases,
    answerKey,
    exams: examsDoc.exams,
    simulations: simulationsDoc.simulations,
    rubrics,
  };
}

/* ------------------------------------------------------------------------- */
/* Import SQL                                                                */
/* ------------------------------------------------------------------------- */

function json(value) {
  return JSON.stringify(value);
}

function buildQuizScoringPayload(locale, module, mcq, answerKey) {
  const answers = {};
  for (const question of mcq) {
    const keyItem = answerKey.get(question.id);
    const correctIndex = question.options.findIndex((option) => option.id === keyItem.correct_answer);
    answers[question.id] = {
      question_id: question.id,
      module_id: question.module_id,
      lesson_id: question.lesson_id,
      correct_option_id: keyItem.correct_answer,
      correct_index: correctIndex,
      rationale: keyItem.rationale,
      distractor_feedback: keyItem.distractor_feedback,
      scoring_strategy: question.scoring_strategy,
      is_critical: question.is_critical,
      max_points: question.max_points,
      difficulty: question.difficulty,
      competency_ids: question.competency_ids,
      source_refs: question.source_refs,
      revision: question.revision,
    };
  }
  return {
    source: `assessments/${locale}/answer_key.json`,
    access_policy: 'restricted_evaluator_only_never_send_to_learner',
    module_key: module.key,
    draw_count: 5,
    answers,
  };
}

function buildOpenScoringPayload(locale, item, keyItem) {
  return {
    source: `assessments/${locale}/answer_key.json`,
    access_policy: 'restricted_evaluator_only_never_send_to_learner',
    question_id: item.id,
    module_id: item.module_id,
    lesson_id: item.lesson_id,
    scoring_strategy: item.scoring_strategy,
    is_critical: item.is_critical,
    max_points: item.max_points,
    competency_ids: item.competency_ids,
    source_refs: item.source_refs,
    correct_answer: keyItem.correct_answer,
    rubric: keyItem.rubric,
    rationale: keyItem.rationale,
  };
}

function buildDecisionScoringPayload(locale, item, keyItem) {
  const correctIndex = item.options.findIndex((option) => option.id === keyItem.correct_answer);
  return {
    source: `assessments/${locale}/answer_key.json`,
    access_policy: 'restricted_evaluator_only_never_send_to_learner',
    question_id: item.id,
    module_id: item.module_id,
    lesson_id: item.lesson_id,
    correct_option_id: keyItem.correct_answer,
    correct_index: correctIndex,
    rationale: keyItem.rationale,
    distractor_feedback: keyItem.distractor_feedback,
    scoring_strategy: item.scoring_strategy,
    is_critical: item.is_critical,
    max_points: item.max_points,
    competency_ids: item.competency_ids,
    source_refs: item.source_refs,
  };
}

function buildSimulationScenario(simulation) {
  return [
    `# ${simulation.title}`,
    '',
    `Contexte : ${JSON.stringify(simulation.context, null, 2)}`,
    '',
    `Tâche : ${simulation.practice_task}`,
    '',
    `Mode d'évaluation : ${simulation.evaluation_mode}`,
  ].join('\n');
}

function buildSimulationScoringPayload(locale, simulation, rubric) {
  return {
    source: `assessments/${locale}/simulations.json`,
    access_policy: 'restricted_evaluator_only',
    simulation,
    rubric,
  };
}

async function upsertProgram(client, locale, pack) {
  const manifest = pack.manifest;
  const sourceManifest = {
    name: manifest.name,
    version: manifest.content_version,
    sha256: pack.archiveSha256,
    reviewed_at: manifest.reviewed_at,
    schema_version: manifest.schema_version,
    status: manifest.status,
    locales: manifest.locales,
    markets: manifest.markets,
    legal_release_status: manifest.legal_release_status,
    files_including_manifest: manifest.counts?.files_including_manifest ?? null,
  };

  const result = await client.query(
    `INSERT INTO training_programs (key, title, version, locale, market, status, source_manifest)
     VALUES ($1, $2, $3, $4, $5, 'draft', $6::jsonb)
     ON CONFLICT (key, locale) DO UPDATE SET
       title = EXCLUDED.title,
       version = EXCLUDED.version,
       market = EXCLUDED.market,
       source_manifest = EXCLUDED.source_manifest,
       updated_at = NOW()
     RETURNING id, status`,
    [
      PACK_KEY,
      `Prospection Academy ${PACK_VERSION} — ${locale}`,
      PACK_VERSION,
      locale,
      LOCALE_MARKET[locale],
      json(sourceManifest),
    ],
  );
  if (!result.rows[0]?.id) throw new PackError(`${locale}: programme non upserté.`);
  return { programId: result.rows[0].id, status: result.rows[0].status };
}

async function upsertModule(client, programId, locale, module) {
  const result = await client.query(
    `INSERT INTO training_modules (
       program_id, key, title, objective, description, order_index, duration_minutes,
       language, locale, content_version, competencies, source_path, checksum,
       is_required, is_published, is_archived
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,TRUE,FALSE,FALSE)
     ON CONFLICT (program_id, key) DO UPDATE SET
       title = EXCLUDED.title,
       objective = EXCLUDED.objective,
       description = EXCLUDED.description,
       order_index = EXCLUDED.order_index,
       duration_minutes = EXCLUDED.duration_minutes,
       language = EXCLUDED.language,
       locale = EXCLUDED.locale,
       content_version = EXCLUDED.content_version,
       competencies = EXCLUDED.competencies,
       source_path = EXCLUDED.source_path,
       checksum = EXCLUDED.checksum,
       is_required = EXCLUDED.is_required,
       is_published = EXCLUDED.is_published,
       is_archived = EXCLUDED.is_archived,
       updated_at = NOW()
     RETURNING id`,
    [
      programId,
      module.key,
      module.title,
      module.objective,
      module.description,
      module.orderIndex,
      module.durationMinutes,
      locale.startsWith('de') ? 'de' : 'fr',
      locale,
      PACK_VERSION,
      json(module.competencies),
      module.sourcePath,
      module.checksum,
    ],
  );
  if (!result.rows[0]?.id) throw new PackError(`${locale}: module ${module.key} non upserté.`);
  return result.rows[0].id;
}

async function upsertLesson(client, programId, moduleId, locale, lesson) {
  const result = await client.query(
    `INSERT INTO training_lessons (
       module_id, program_id, key, title, body, kind, order_index, duration_minutes,
       is_published, source_path, checksum
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,FALSE,$9,$10)
     ON CONFLICT (program_id, key) DO UPDATE SET
       module_id = EXCLUDED.module_id,
       title = EXCLUDED.title,
       body = EXCLUDED.body,
       kind = EXCLUDED.kind,
       order_index = EXCLUDED.order_index,
       duration_minutes = EXCLUDED.duration_minutes,
       is_published = EXCLUDED.is_published,
       source_path = EXCLUDED.source_path,
       checksum = EXCLUDED.checksum
     RETURNING id`,
    [
      moduleId,
      programId,
      lesson.key,
      lesson.title,
      lesson.body,
      lesson.kind,
      lesson.orderIndex,
      lesson.durationMinutes,
      lesson.sourcePath,
      lesson.checksum,
    ],
  );
  if (!result.rows[0]?.id) throw new PackError(`${locale}: leçon ${lesson.key} non upsertée.`);
  return result.rows[0].id;
}

async function upsertQuiz(client, programId, moduleId, locale, quiz) {
  const result = await client.query(
    `INSERT INTO training_quizzes (
       module_id, program_id, key, title, kind, variant, passing_score, max_attempts,
       draw_count, duration_minutes, is_published
     )
     VALUES ($1,$2,$3,$4,'module',NULL,$5,$6,$7,$8,FALSE)
     ON CONFLICT (program_id, key) DO UPDATE SET
       module_id = EXCLUDED.module_id,
       title = EXCLUDED.title,
       kind = 'module',
       variant = NULL,
       passing_score = EXCLUDED.passing_score,
       max_attempts = EXCLUDED.max_attempts,
       draw_count = EXCLUDED.draw_count,
       duration_minutes = EXCLUDED.duration_minutes,
       is_published = EXCLUDED.is_published
     RETURNING id`,
    [
      moduleId,
      programId,
      quiz.key,
      quiz.title,
      quiz.passingScore,
      quiz.maxAttempts,
      quiz.drawCount,
      quiz.durationMinutes,
    ],
  );
  if (!result.rows[0]?.id) throw new PackError(`${locale}: quiz ${quiz.key} non upserté.`);
  return result.rows[0].id;
}

async function upsertQuestion(client, programId, quizId, locale, question, orderIndex) {
  await client.query(
    `INSERT INTO training_questions (
       quiz_id, program_id, key, prompt, options, correct_index, explanation, order_index
     )
     VALUES ($1,$2,$3,$4,$5::jsonb,0,'',$6)
     ON CONFLICT (program_id, key) DO UPDATE SET
       quiz_id = EXCLUDED.quiz_id,
       prompt = EXCLUDED.prompt,
       options = EXCLUDED.options,
       correct_index = 0,
       explanation = '',
       order_index = EXCLUDED.order_index`,
    [
      quizId,
      programId,
      question.id,
      question.stem,
      json(question.options.map((option) => option.text)),
      orderIndex,
    ],
  );
}

async function upsertOpenAnswer(client, moduleId, locale, item, orderIndex) {
  const result = await client.query(
    `INSERT INTO training_open_answers (module_id, key, prompt, max_score, order_index, is_published)
     VALUES ($1,$2,$3,$4,$5,FALSE)
     ON CONFLICT (module_id, key) DO UPDATE SET
       prompt = EXCLUDED.prompt,
       max_score = EXCLUDED.max_score,
       order_index = EXCLUDED.order_index,
       is_published = EXCLUDED.is_published
     RETURNING id`,
    [moduleId, item.id, item.stem, item.max_points, orderIndex],
  );
  if (!result.rows[0]?.id) throw new PackError(`${locale}: réponse ouverte ${item.id} non upsertée.`);
  return result.rows[0].id;
}

async function upsertDecisionCase(client, moduleId, locale, item, orderIndex) {
  const result = await client.query(
    `INSERT INTO training_decision_cases (
       module_id, key, context, options, correct_index, rationale, order_index, is_published
     )
     VALUES ($1,$2,$3,$4::jsonb,0,'',$5,FALSE)
     ON CONFLICT (module_id, key) DO UPDATE SET
       context = EXCLUDED.context,
       options = EXCLUDED.options,
       correct_index = 0,
       rationale = '',
       order_index = EXCLUDED.order_index,
       is_published = EXCLUDED.is_published
     RETURNING id`,
    [
      moduleId,
      item.id,
      item.stem,
      json(item.options.map((option) => option.text)),
      orderIndex,
    ],
  );
  if (!result.rows[0]?.id) throw new PackError(`${locale}: cas ${item.id} non upserté.`);
  return result.rows[0].id;
}

async function upsertSimulation(client, moduleId, locale, simulation, maxScore, orderIndex) {
  const result = await client.query(
    `INSERT INTO training_simulations (module_id, key, title, scenario, max_score, order_index, is_published)
     VALUES ($1,$2,$3,$4,$5,$6,FALSE)
     ON CONFLICT (module_id, key) DO UPDATE SET
       title = EXCLUDED.title,
       scenario = EXCLUDED.scenario,
       max_score = EXCLUDED.max_score,
       order_index = EXCLUDED.order_index,
       is_published = EXCLUDED.is_published
     RETURNING id`,
    [
      moduleId,
      simulation.id,
      simulation.title,
      buildSimulationScenario(simulation),
      maxScore,
      orderIndex,
    ],
  );
  if (!result.rows[0]?.id) throw new PackError(`${locale}: simulation ${simulation.id} non upsertée.`);
  return result.rows[0].id;
}

async function upsertExamVariant(client, programId, locale, exam, score) {
  const written = exam.parts.find((part) => part.name === 'written');
  const simulationPart = exam.parts.find((part) => part.name === 'simulation');
  const questionIds = written.question_ids || [];
  const composition = {
    source_exam_id: exam.id,
    parts: exam.parts,
    question_ids: questionIds.filter((id) => id.startsWith('Q-')),
    open_ids: questionIds.filter((id) => id.startsWith('OPEN-')),
    decision_ids: questionIds.filter((id) => id.startsWith('CASE-')),
    simulation_ids: simulationPart.simulation_ids || [],
    counts: {
      mcq: questionIds.filter((id) => id.startsWith('Q-')).length,
      open: questionIds.filter((id) => id.startsWith('OPEN-')).length,
      decision: questionIds.filter((id) => id.startsWith('CASE-')).length,
      simulation: simulationPart.simulation_ids?.length || 0,
    },
    estimated_minutes: exam.estimated_minutes,
    scoring_policy_id: exam.scoring_policy_id,
    critical_compliance_must_pass: exam.critical_compliance_must_pass,
    show_solutions_after_submission: exam.show_solutions_after_submission,
    grader_access: exam.grader_access,
    pool_description: exam.pool_description,
  };
  const variant = exam.id.endsWith('-A') ? 'A' : 'B';
  const result = await client.query(
    `INSERT INTO training_exam_variants (
       program_id, key, variant, title, passing_score, composition, is_published
     )
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,FALSE)
     ON CONFLICT (program_id, key) DO UPDATE SET
       variant = EXCLUDED.variant,
       title = EXCLUDED.title,
       passing_score = EXCLUDED.passing_score,
       composition = EXCLUDED.composition,
       is_published = EXCLUDED.is_published
     RETURNING id`,
    [
      programId,
      exam.id,
      variant,
      `${locale} — ${exam.id === 'FINAL-A' ? 'Examen final A' : 'Examen final B'}`,
      score,
      json(composition),
    ],
  );
  if (!result.rows[0]?.id) throw new PackError(`${locale}: examen ${exam.id} non upserté.`);
  return result.rows[0].id;
}

async function upsertScoringKey(client, assessmentType, assessmentId, payload) {
  await client.query(
    `INSERT INTO training_scoring_keys (assessment_type, assessment_id, payload)
     VALUES ($1,$2,$3::jsonb)
     ON CONFLICT (assessment_type, assessment_id) DO UPDATE SET payload = EXCLUDED.payload`,
    [assessmentType, assessmentId, json(payload)],
  );
}

/**
 * Référence EXACTE d'une entrée de revue de module.
 *
 * Le CHECK de `training_review_queue.item_type` n'autorise pas « module » :
 * l'UI reconnaît ces entrées au préfixe `module:<KEY>`. On normalise donc la
 * référence ici pour qu'un pack écrivant « Module: M00 », « module : M00 » ou
 * « module:module:M00 » ne produise jamais une entrée indistinguable d'un QCM.
 * Seules les références de module sont touchées ; les 17 entrées du pack
 * (quiz/open/decision/simulation/final) restent inchangées.
 */
function moduleReviewRef(moduleKey) {
  const raw = String(moduleKey ?? '').trim();
  const key = raw.replace(/^module\s*:\s*/i, '').trim();
  assert(key.length > 0, `référence de module vide : ${JSON.stringify(moduleKey)}`);
  return `module:${key}`;
}

async function ensureReviewQueueItem(client, programId, itemType, itemRef, decisionNotes) {
  const existing = await client.query(
    `SELECT id FROM training_review_queue
      WHERE program_id = $1 AND item_type = $2 AND item_ref = $3
      LIMIT 1`,
    [programId, itemType, itemRef],
  );
  if (existing.rowCount > 0) return false;
  await client.query(
    `INSERT INTO training_review_queue (program_id, item_type, item_ref, status, decision_notes)
     VALUES ($1,$2,$3,'pending',$4)`,
    [programId, itemType, itemRef, decisionNotes],
  );
  return true;
}

async function importLocale(client, locale, pack) {
  const data = pack.locales[locale];
  const policy = pack.certificationPolicy;
  const thresholds = policy.configurable_thresholds || {};
  const passingScore = thresholds.pass_theory_pct ?? 90;
  const maxAttempts = 3;
  const drawCount = thresholds.module_quiz_sample_size ?? 5;
  const summary = {
    locale,
    modules: 0,
    lessons: 0,
    kpiAttachments: 0,
    quizzes: 0,
    questions: 0,
    openAnswers: 0,
    decisionCases: 0,
    simulations: 0,
    examVariants: 0,
    scoringKeys: 0,
    reviewQueueInserted: 0,
    reviewQueueExisting: 0,
    marketApprovals: 0,
    competencyMap: 0,
    programStatus: null,
  };

  await client.query('BEGIN');
  try {
    const program = await upsertProgram(client, locale, pack);
    summary.programStatus = program.status;
    // Garde-fou : ne jamais réécrire silencieusement un programme publié. Une
    // révision après publication doit passer par le circuit C6, pas par un
    // import qui remettrait tout le contenu en is_published = FALSE.
    if (program.status !== 'draft' && program.status !== 'review') {
      throw new PackError(
        `programme ${PACK_KEY}/${locale} déjà en statut « ${program.status} » : import refusé (aucune republication automatique).`,
      );
    }
    const programId = program.programId;

    const moduleIds = new Map();
    for (const module of data.modules) {
      const moduleId = await upsertModule(client, programId, locale, module);
      moduleIds.set(module.key, moduleId);
      summary.modules += 1;
      for (const lesson of module.lessons) {
        await upsertLesson(client, programId, moduleId, locale, lesson);
        summary.lessons += 1;
      }
    }

    // Atelier KPI : rattaché à M08, HORS décompte officiel (pas de 12e module).
    const kpiModuleId = moduleIds.get(data.kpiExtra.attachedToModule);
    assert(kpiModuleId, `${locale}: module M08 introuvable pour rattacher l'atelier KPI.`);
    await upsertLesson(client, programId, kpiModuleId, locale, data.kpiExtra);
    summary.kpiAttachments += 1;

    for (const module of data.modules) {
      const moduleId = moduleIds.get(module.key);
      const mcq = data.mcqByModule.get(module.key) || [];
      const quizId = await upsertQuiz(client, programId, moduleId, locale, {
        key: `${module.key}-QUIZ`,
        title: `Quiz ${module.key} — ${module.title}`,
        passingScore,
        maxAttempts,
        drawCount,
        durationMinutes: module.quizMinutes,
      });
      summary.quizzes += 1;

      for (const [index, question] of mcq.entries()) {
        await upsertQuestion(client, programId, quizId, locale, question, index + 1);
        summary.questions += 1;
      }
      await upsertScoringKey(client, 'quiz', quizId, buildQuizScoringPayload(locale, module, mcq, data.answerKey));
      summary.scoringKeys += 1;
    }

    const openByModule = new Map();
    for (const item of data.openAnswers) {
      if (!openByModule.has(item.module_id)) openByModule.set(item.module_id, []);
      openByModule.get(item.module_id).push(item);
    }
    for (const module of data.modules) {
      const moduleId = moduleIds.get(module.key);
      for (const [index, item] of (openByModule.get(module.key) || []).entries()) {
        const id = await upsertOpenAnswer(client, moduleId, locale, item, index + 1);
        summary.openAnswers += 1;
        await upsertScoringKey(client, 'open', id, buildOpenScoringPayload(locale, item, data.answerKey.get(item.id)));
        summary.scoringKeys += 1;
      }
    }

    const decisionsByModule = new Map();
    for (const item of data.decisionCases) {
      if (!decisionsByModule.has(item.module_id)) decisionsByModule.set(item.module_id, []);
      decisionsByModule.get(item.module_id).push(item);
    }
    for (const module of data.modules) {
      const moduleId = moduleIds.get(module.key);
      for (const [index, item] of (decisionsByModule.get(module.key) || []).entries()) {
        const id = await upsertDecisionCase(client, moduleId, locale, item, index + 1);
        summary.decisionCases += 1;
        await upsertScoringKey(client, 'decision', id, buildDecisionScoringPayload(locale, item, data.answerKey.get(item.id)));
        summary.scoringKeys += 1;
      }
    }

    for (const [index, simulation] of data.simulations.entries()) {
      // Le pack ne porte pas de module_id sur les simulations : ce sont des
      // mises en situation intégratives. On les rattache au module M09
      // (intégration), jamais à un 12e module.
      const moduleId = moduleIds.get(simulation.module_id || 'M09');
      assert(moduleId, `${locale}: module ${simulation.module_id || 'M09'} introuvable pour ${simulation.id}.`);
      const rubric = data.rubrics.get(simulation.id);
      const maxScore = Array.isArray(rubric.rubric)
        ? rubric.rubric.reduce((sum, criterion) => sum + Number(criterion.points || 0), 0)
        : 100;
      const id = await upsertSimulation(client, moduleId, locale, simulation, maxScore, index + 1);
      summary.simulations += 1;
      await upsertScoringKey(client, 'simulation', id, buildSimulationScoringPayload(locale, simulation, rubric));
      summary.scoringKeys += 1;
    }

    for (const exam of data.exams) {
      const variantId = await upsertExamVariant(client, programId, locale, exam, passingScore);
      summary.examVariants += 1;
      const written = exam.parts.find((part) => part.name === 'written');
      const simulationPart = exam.parts.find((part) => part.name === 'simulation');
      const answerPayload = {
        source_exam_id: exam.id,
        answer_key: Object.fromEntries(
          (written.question_ids || []).map((id) => [id, data.answerKey.get(id)]),
        ),
        simulation_rubrics: Object.fromEntries(
          (simulationPart.simulation_ids || []).map((id) => [id, data.rubrics.get(id)]),
        ),
        scoring_policy: thresholds,
        critical_compliance_must_pass: exam.critical_compliance_must_pass,
        pool_description: exam.pool_description,
      };
      await upsertScoringKey(client, 'final', variantId, answerPayload);
      summary.scoringKeys += 1;
    }

    // Revue : 17 entrées du pack + 1 entrée par module importé (10).
    for (const entry of pack.reviewQueue.entries) {
      const inserted = await ensureReviewQueueItem(
        client,
        programId,
        'quiz',
        entry.id,
        json({
          mapping_note:
            "item_type='quiz' : la file V2 n'a pas de vocabulaire « claim » ; cette entrée est une revue de contenu.",
          scope: entry.scope,
          source_ref: entry.source_ref,
          question: entry.question,
          owner_role: entry.owner_role,
          blocking: entry.blocking,
          pack_status: entry.status,
        }),
      );
      if (inserted) summary.reviewQueueInserted += 1;
      else summary.reviewQueueExisting += 1;
    }
    for (const module of data.modules) {
      const inserted = await ensureReviewQueueItem(
        client,
        programId,
        'quiz',
        moduleReviewRef(module.key),
        json({ module_id: module.key, module_title: module.title, reason: 'module importé — revue éditoriale' }),
      );
      if (inserted) summary.reviewQueueInserted += 1;
      else summary.reviewQueueExisting += 1;
    }

    // Marchés : une ligne par marché visé, TOUJOURS en needs_review.
    const rulesByMarket = new Map();
    for (const rule of pack.legalMatrix.rules) {
      if (!rulesByMarket.has(rule.jurisdiction)) rulesByMarket.set(rule.jurisdiction, []);
      rulesByMarket.get(rule.jurisdiction).push(rule.id);
    }
    for (const [market, targetLocale] of [
      ['CH', 'fr-CH'],
      ['FR', 'fr-FR'],
      ['DE', 'de-DE'],
    ]) {
      const result = await client.query(
        `INSERT INTO training_market_approvals (market, locale, status, evidence, notes)
         VALUES ($1,$2,'needs_review',$3,$4)
         ON CONFLICT (market, locale) DO NOTHING
         RETURNING id`,
        [
          market,
          targetLocale,
          json({ pack: PACK_KEY, version: PACK_VERSION, legal_rules: rulesByMarket.get(market) || [] }),
          '12 règles légales du pack (legal_matrix.json) en needs_review — aucune approbation automatique.',
        ],
      );
      if (result.rowCount > 0) summary.marketApprovals += 1;
    }

    // Compétences → capacités (référentiel, pas de données personnelles).
    for (const competency of pack.competencies.values()) {
      for (const capability of COMPETENCY_CAPABILITIES[competency.id]) {
        await client.query(
          `INSERT INTO training_competency_map (competency_key, capability, is_critical)
           VALUES ($1,$2,$3)
           ON CONFLICT (competency_key, capability) DO UPDATE SET is_critical = EXCLUDED.is_critical`,
          [competency.id, capability, competency.critical === true],
        );
        summary.competencyMap += 1;
      }
    }

    await client.query('COMMIT');
    return summary;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw new PackError(`${locale}: import annulé (rollback complet) — ${error.message}`);
  }
}

/* ------------------------------------------------------------------------- */
/* Rapport                                                                   */
/* ------------------------------------------------------------------------- */

function plannedVolumes(data) {
  const officialLessons = data.modules.reduce((sum, module) => sum + module.lessons.length, 0);
  const questionCount = data.mcqByModule.size
    ? [...data.mcqByModule.values()].reduce((sum, bank) => sum + bank.length, 0)
    : 0;
  return {
    modules: data.modules.length,
    lessons: officialLessons,
    kpiAttachments: 1,
    quizzes: data.modules.length,
    questions: questionCount,
    openAnswers: data.openAnswers.length,
    decisionCases: data.decisionCases.length,
    simulations: data.simulations.length,
    examVariants: data.exams.length,
    scoringKeys: data.modules.length + data.openAnswers.length + data.decisionCases.length + data.simulations.length + data.exams.length,
    reviewQueue: 17 + data.modules.length,
    marketApprovals: 3,
    competencyMap: Object.values(COMPETENCY_CAPABILITIES).reduce((sum, list) => sum + list.length, 0),
  };
}

function printVolumes(label, volumes) {
  print(
    `  ${label}: ${volumes.modules} modules · ${volumes.lessons} leçons officielles (+${volumes.kpiAttachments} atelier KPI hors décompte) · ` +
      `${volumes.quizzes} quiz · ${volumes.questions} QCM · ${volumes.openAnswers} ouvertes · ` +
      `${volumes.decisionCases} décisions · ${volumes.simulations} simulations · ${volumes.examVariants} examens · ` +
      `${volumes.scoringKeys} clés de correction · ${volumes.reviewQueue} entrées de revue`,
  );
}

function printNeverExposed(manifest) {
  print('  Fichiers JAMAIS exposés au client :');
  for (const item of NEVER_EXPOSED_GLOBAL) print(`    - ${item}`);
  for (const locale of manifest.locales) {
    for (const item of NEVER_EXPOSED_LOCALE) print(`    - assessments/${locale}/${item}`);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const requestedLocales = options.locale === 'all' ? SUPPORTED_LOCALES : [options.locale];
  const zipPath = path.resolve(options.zip);

  print(`[1/5] Archive : ${zipPath}`);
  const extraction = await extractPack(zipPath);
  print(`      extraite hors dépôt : ${extraction.destination}`);

  try {
    print('[2/5] Intégrité manifest (taille + SHA-256 de chaque fichier)…');
    const integrity = await verifyManifest(extraction.packRoot, zipPath);
    print(
      `      OK — ${integrity.verifiedFiles} entrées manifest, 0 écart` +
        ` (manifest.json auto-référent : SHA calculé ${integrity.manifestSelfSha256}).`,
    );
    print(`      SHA-256 global (archive) : ${integrity.archiveSha256}`);

    print('[3/5] Validation des schémas et des références…');
    const pack = await loadPack(extraction.packRoot, integrity.manifest, integrity.archiveSha256);
    for (const locale of SUPPORTED_LOCALES) {
      const volumes = plannedVolumes(pack.locales[locale]);
      printVolumes(locale, volumes);
    }
    print('      Schémas academy/lesson/question/simulation/assessment : OK');

    print('[4/5] Volumes et périmètre');
    printNeverExposed(integrity.manifest);

    if (options.dryRun) {
      print('[5/5] DRY-RUN — aucune connexion à la base, aucune écriture.');
      print(`      Locales demandées : ${requestedLocales.join(', ')}`);
      print('      Import réel possible avec les mêmes arguments sans --dry-run.');
      return;
    }

    print(`[5/5] Import réel (${requestedLocales.join(', ')}) — transaction par locale…`);
    const client = new pg.Client({ connectionString: options.database });
    await client.connect();
    const results = [];
    try {
      for (const locale of requestedLocales) {
        const summary = await importLocale(client, locale, pack);
        results.push(summary);
        print(
          `      ${locale}: OK — ${summary.modules} modules, ${summary.lessons} leçons, ${summary.kpiAttachments} atelier KPI, ` +
            `${summary.quizzes} quiz, ${summary.questions} QCM, ${summary.openAnswers} ouvertes, ` +
            `${summary.decisionCases} décisions, ${summary.simulations} simulations, ${summary.examVariants} examens, ` +
            `${summary.scoringKeys} clés de correction, ${summary.reviewQueueInserted} revues créées ` +
            `(${summary.reviewQueueExisting} déjà présentes), ${summary.marketApprovals} marchés créés.`,
        );
      }
    } finally {
      await client.end();
    }
    print(`Import terminé — programme ${PACK_KEY}/${PACK_VERSION} en statut draft (aucune publication).`);
    for (const summary of results) {
      print(`  ${summary.locale}: statut programme = ${summary.programStatus}`);
    }
  } finally {
    if (!options.keepTemp) {
      await rm(extraction.destination, { recursive: true, force: true });
    } else {
      print(`Dossier temporaire conservé : ${extraction.destination}`);
    }
  }
}

main().catch((error) => {
  console.error(`\nERREUR: ${error instanceof PackError ? error.message : error.stack}`);
  process.exit(1);
});
