import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { onboardingProgress, onboardingRuns, users } from '../db/schema.js';
import { notifyAdmins } from '../utils/events.js';
import { getManagerScope } from './manager.js';

/**
 * PRISE EN MAIN — source unique de l'ordre des étapes côté serveur.
 *
 * Le front a le même ordre dans `src/lib/onboardingSteps.ts`. Un test de
 * contrat compare les deux listes ; toute étape ajoutée d'un côté doit être
 * ajoutée de l'autre, sinon la validation est refusée.
 *
 * `blocking` définit le cœur : tant que ces étapes ne sont pas faites, le
 * poste d'appel réel est fermé (côté interface dans cette version). Les étapes
 * recommandées se valident plus tard, avec l'usage réel.
 */
export const ONBOARDING_STEPS = [
  { key: 'welcome', blocking: true },
  { key: 'workspace', blocking: true },
  { key: 'today', blocking: true },
  { key: 'phoning', blocking: true },
  { key: 'phoning-report', blocking: true },
  { key: 'contacts', blocking: true },
  { key: 'contacts-table', blocking: true },
  { key: 'prospect-drawer', blocking: false },
  { key: 'prospect-tabs', blocking: true },
  { key: 'portfolio-rules', blocking: true },
  { key: 'followups', blocking: false },
  { key: 'deals', blocking: false },
  { key: 'chat', blocking: false },
] as const;

export type OnboardingStepKey = (typeof ONBOARDING_STEPS)[number]['key'];

const STEP_KEYS = new Set<string>(ONBOARDING_STEPS.map((step) => step.key));
const BLOCKING_KEYS = new Set<string>(ONBOARDING_STEPS.filter((step) => step.blocking).map((step) => step.key));

export function isOnboardingStepKey(value: string): value is OnboardingStepKey {
  return STEP_KEYS.has(value);
}

export interface OnboardingState {
  userId: number;
  status: 'active' | 'paused' | 'completed';
  currentStep: OnboardingStepKey;
  startedAt: string | null;
  completedAt: string | null;
  steps: Array<{
    key: OnboardingStepKey;
    blocking: boolean;
    status: 'pending' | 'active' | 'completed';
    completedAt: string | null;
    source: string | null;
  }>;
  progress: { completed: number; total: number; percent: number };
  coreComplete: boolean;
}

async function ensureRun(userId: number) {
  const [existing] = await db
    .select()
    .from(onboardingRuns)
    .where(eq(onboardingRuns.userId, userId))
    .limit(1);
  if (existing) return existing;

  await db
    .insert(onboardingRuns)
    .values({ userId, currentStep: ONBOARDING_STEPS[0].key, status: 'active' })
    .onConflictDoNothing({ target: onboardingRuns.userId });

  const [created] = await db
    .select()
    .from(onboardingRuns)
    .where(eq(onboardingRuns.userId, userId))
    .limit(1);
  return created;
}

async function completedRows(userId: number) {
  return db
    .select({
      stepKey: onboardingProgress.stepKey,
      completedAt: onboardingProgress.completedAt,
      source: onboardingProgress.source,
    })
    .from(onboardingProgress)
    .where(and(eq(onboardingProgress.userId, userId), eq(onboardingProgress.status, 'completed')));
}

function buildState(
  userId: number,
  run: Awaited<ReturnType<typeof ensureRun>>,
  rows: Array<{ stepKey: string; completedAt: Date | null; source: string | null }>,
): OnboardingState {
  const completed = new Map(rows.map((row) => [row.stepKey, row]));
  const steps = ONBOARDING_STEPS.map((step) => ({
    key: step.key,
    blocking: step.blocking,
    status: completed.has(step.key)
      ? ('completed' as const)
      : step.key === run.currentStep
        ? ('active' as const)
        : ('pending' as const),
    completedAt: completed.get(step.key)?.completedAt?.toISOString() ?? null,
    source: completed.get(step.key)?.source ?? null,
  }));
  const done = steps.filter((step) => step.status === 'completed').length;
  const coreComplete = steps.filter((step) => step.blocking).every((step) => step.status === 'completed');
  return {
    userId,
    status: run.status as OnboardingState['status'],
    currentStep: run.currentStep as OnboardingStepKey,
    startedAt: run.startedAt?.toISOString() ?? null,
    completedAt: run.completedAt?.toISOString() ?? null,
    steps,
    progress: {
      completed: done,
      total: steps.length,
      percent: Math.round((done / steps.length) * 100),
    },
    coreComplete,
  };
}

export async function getOnboardingState(userId: number): Promise<OnboardingState> {
  const run = await ensureRun(userId);
  const rows = await completedRows(userId);
  return buildState(userId, run, rows);
}

/**
 * Marque une étape terminée et avance le curseur.
 *
 * Idempotent : une étape déjà faite ne réécrit pas sa date. Une étape inconnue
 * est refusée. Une étape hors ordre est acceptée (les événements serveur
 * peuvent arriver après coup) mais le curseur reste sur la première étape
 * non faite.
 */
export async function completeOnboardingStep(
  userId: number,
  stepKey: string,
  source: 'auto_client' | 'auto_server' | 'quiz' = 'auto_client',
  metadata?: Record<string, unknown>,
): Promise<OnboardingState> {
  if (!isOnboardingStepKey(stepKey)) {
    throw Object.assign(new Error('Étape de prise en main inconnue'), { status: 400 });
  }

  const run = await ensureRun(userId);
  if (run.status === 'completed') return getOnboardingState(userId);

  const beforeRows = await completedRows(userId);
  const beforeKeys = new Set(beforeRows.map((row) => row.stepKey));

  // ORDRE : une étape ne peut être validée que si c'est l'étape courante (ou
  // une étape déjà faite, auquel cas l'appel est idempotent). Accepter
  // n'importe quelle clé dans n'importe quel ordre rendait la progression
  // déclarative : un simple POST validait tout le parcours.
  if (!beforeKeys.has(stepKey) && stepKey !== run.currentStep) {
    throw Object.assign(
      new Error(`Étape hors ordre : l’étape en cours est « ${run.currentStep} ».`),
      { status: 409 },
    );
  }

  const wasCoreComplete = ONBOARDING_STEPS.filter((step) => step.blocking).every((step) => beforeKeys.has(step.key));

  const now = new Date();
  await db
    .insert(onboardingProgress)
    .values({
      userId,
      stepKey,
      status: 'completed',
      source,
      startedAt: now,
      completedAt: now,
      metadata: metadata ?? null,
    })
    .onConflictDoUpdate({
      target: [onboardingProgress.userId, onboardingProgress.stepKey],
      set: {
        status: 'completed',
        source,
        completedAt: now,
        metadata: metadata ?? sql`${onboardingProgress.metadata}`,
      },
    });

  const rows = await completedRows(userId);
  const completedKeys = new Set(rows.map((row) => row.stepKey));
  const next = ONBOARDING_STEPS.find((step) => !completedKeys.has(step.key));
  const status: OnboardingState['status'] = next
    ? run.status === 'paused'
      ? 'paused'
      : 'active'
    : 'completed';

  await db
    .update(onboardingRuns)
    .set({
      currentStep: next?.key ?? ONBOARDING_STEPS[ONBOARDING_STEPS.length - 1].key,
      status,
      updatedAt: now,
      completedAt: next ? null : now,
    })
    .where(eq(onboardingRuns.userId, userId));

  const coreComplete = ONBOARDING_STEPS.filter((step) => step.blocking).every((step) => completedKeys.has(step.key));
  if (coreComplete && !wasCoreComplete) {
    const [agent] = await db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    await notifyAdmins({
      kind: 'onboarding_complete',
      title: 'Prise en main terminée',
      body: `${agent?.name ?? 'Un agent'} a terminé le cœur de la prise en main. Vous pouvez lui attribuer ses prospects.`,
      link: '/admin/attribution',
      dedupeKey: `onboarding:complete:${userId}`,
    });
  }

  return getOnboardingState(userId);
}

/**
 * Termine la visite dès que le cœur est fait. Les étapes recommandées restent
 * disponibles plus tard, mais elles ne doivent pas retenir l'agent ni la
 * notification à l'admin.
 */
export async function finishOnboarding(userId: number): Promise<OnboardingState> {
  const state = await getOnboardingState(userId);
  if (!state.coreComplete) {
    throw Object.assign(new Error('Le cœur de la prise en main n’est pas terminé'), { status: 400 });
  }
  const now = new Date();
  await db
    .update(onboardingRuns)
    .set({ status: 'completed', completedAt: now, updatedAt: now })
    .where(eq(onboardingRuns.userId, userId));
  return getOnboardingState(userId);
}

export async function pauseOnboarding(userId: number): Promise<OnboardingState> {
  await ensureRun(userId);
  await db
    .update(onboardingRuns)
    .set({ status: 'paused', updatedAt: new Date() })
    .where(and(eq(onboardingRuns.userId, userId), sql`${onboardingRuns.status} <> 'completed'`));
  return getOnboardingState(userId);
}

export async function resumeOnboarding(userId: number): Promise<OnboardingState> {
  await ensureRun(userId);
  await db
    .update(onboardingRuns)
    .set({ status: 'active', updatedAt: new Date() })
    .where(and(eq(onboardingRuns.userId, userId), sql`${onboardingRuns.status} <> 'completed'`));
  return getOnboardingState(userId);
}

export async function resetOnboarding(userId: number): Promise<OnboardingState> {
  await db.delete(onboardingProgress).where(eq(onboardingProgress.userId, userId));
  const now = new Date();
  await db
    .insert(onboardingRuns)
    .values({ userId, currentStep: ONBOARDING_STEPS[0].key, status: 'active', startedAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: onboardingRuns.userId,
      set: {
        currentStep: ONBOARDING_STEPS[0].key,
        status: 'active',
        startedAt: now,
        updatedAt: now,
        completedAt: null,
      },
    });
  return getOnboardingState(userId);
}

/** Réponses du quiz des règles : 3 questions, index de la bonne réponse. */
const QUIZ_ANSWERS = [1, 1, 1] as const;

export interface QuizResult {
  score: number;
  total: number;
  passed: boolean;
  state: OnboardingState;
}

export async function submitRulesQuiz(userId: number, answers: number[]): Promise<QuizResult> {
  if (!Array.isArray(answers) || answers.length !== QUIZ_ANSWERS.length) {
    throw Object.assign(new Error('Réponses du quiz invalides'), { status: 400 });
  }
  const score = QUIZ_ANSWERS.reduce((total, correct, index) => total + (answers[index] === correct ? 1 : 0), 0);
  const passed = score === QUIZ_ANSWERS.length;

  if (passed) {
    const state = await completeOnboardingStep(userId, 'portfolio-rules', 'quiz', { score });
    return { score, total: QUIZ_ANSWERS.length, passed, state };
  }

  // Échec : on journalise la tentative sans valider l'étape.
  await db
    .insert(onboardingProgress)
    .values({
      userId,
      stepKey: 'portfolio-rules',
      status: 'active',
      source: 'quiz',
      startedAt: new Date(),
      attempts: 1,
      metadata: { score },
    })
    .onConflictDoUpdate({
      target: [onboardingProgress.userId, onboardingProgress.stepKey],
      set: {
        status: sql`CASE WHEN ${onboardingProgress.status} = 'completed' THEN 'completed' ELSE 'active' END`,
        attempts: sql`${onboardingProgress.attempts} + 1`,
        metadata: { score },
      },
    });

  return {
    score,
    total: QUIZ_ANSWERS.length,
    passed,
    state: await getOnboardingState(userId),
  };
}

export interface OnboardingOverviewRow {
  userId: number;
  name: string;
  email: string;
  role: string;
  status: 'not_started' | 'active' | 'paused' | 'completed';
  currentStep: string;
  completed: number;
  total: number;
  percent: number;
  coreComplete: boolean;
  lastActivityAt: string | null;
}

/**
 * Prospects de démonstration.
 *
 * Aucune ligne en base : le bac à sable est entièrement côté serveur et ne
 * touche ni la file, ni les statistiques, ni les fiches réelles. Les deux
 * leads portent un numéro fictif et un nom explicite.
 */
const DEMO_LEADS = [
  {
    id: 'demo-boulangerie',
    businessName: 'Boulangerie du Lac (démo)',
    contactName: 'Marie Démo',
    phone: '+41 00 000 00 01',
    city: 'Neuchâtel',
    stage: 'identified',
    source: 'Démonstration',
  },
  {
    id: 'demo-garage',
    businessName: 'Garage Central (démo)',
    contactName: 'Luc Démo',
    phone: '+41 00 000 00 02',
    city: 'Sion',
    stage: 'identified',
    source: 'Démonstration',
  },
] as const;

export function getOnboardingDemoLeads() {
  return DEMO_LEADS.map((lead) => ({ ...lead }));
}

export interface DemoReportInput {
  leadId: string;
  disposition: string;
  note?: string;
  nextStepAt?: string;
}

/**
 * Enregistre un compte rendu de démonstration et valide les deux étapes du
 * poste. Aucune session, aucun appel, aucune statistique : seuls l'état de
 * prise en main et son journal changent.
 */
export async function submitOnboardingDemoReport(
  userId: number,
  input: DemoReportInput,
): Promise<OnboardingState> {
  const lead = DEMO_LEADS.find((candidate) => candidate.id === input.leadId);
  if (!lead) throw Object.assign(new Error('Prospect de démonstration inconnu'), { status: 400 });
  const disposition = String(input.disposition ?? '').trim();
  if (!disposition) throw Object.assign(new Error('Choisissez un résultat d’appel'), { status: 400 });

  await completeOnboardingStep(userId, 'phoning', 'auto_server', {
    demo: true,
    leadId: lead.id,
  });
  return completeOnboardingStep(userId, 'phoning-report', 'auto_server', {
    demo: true,
    leadId: lead.id,
    disposition,
    note: input.note?.slice(0, 2000) ?? null,
    nextStepAt: input.nextStepAt ?? null,
  });
}

/**
 * Vue manager/admin : une ligne par agent, sans exposer les réponses du quiz.
 * Le manager est borné à son périmètre par `getManagerScope` ; l'admin voit
 * tous les agents actifs. Un agent sans run est « not_started », pas une
 * erreur.
 */
export async function getOnboardingOverview(viewer: {
  userId: number;
  role: string;
}): Promise<OnboardingOverviewRow[]> {
  let userIds: number[];
  if (viewer.role === 'admin') {
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.role, ['agent', 'demarcheur']), isNull(users.disabledAt)));
    userIds = rows.map((row) => row.id);
  } else if (viewer.role === 'manager') {
    const scope = await getManagerScope(viewer.userId);
    userIds = scope.agentIds;
  } else {
    throw Object.assign(new Error('Accès réservé au manager et à l’admin'), { status: 403 });
  }

  if (userIds.length === 0) return [];

  const people = await db
    .select({ id: users.id, name: users.name, email: users.email, role: users.role })
    .from(users)
    .where(inArray(users.id, userIds));

  const runs = await db
    .select()
    .from(onboardingRuns)
    .where(inArray(onboardingRuns.userId, userIds));
  const progress = await db
    .select()
    .from(onboardingProgress)
    .where(inArray(onboardingProgress.userId, userIds));

  const runsByUser = new Map(runs.map((run) => [run.userId, run]));
  const completedByUser = new Map<number, Set<string>>();
  const lastByUser = new Map<number, Date | null>();
  for (const row of progress) {
    if (row.status !== 'completed') continue;
    const set = completedByUser.get(row.userId) ?? new Set<string>();
    set.add(row.stepKey);
    completedByUser.set(row.userId, set);
    const at = row.completedAt ?? null;
    const previous = lastByUser.get(row.userId) ?? null;
    if (at && (!previous || at > previous)) lastByUser.set(row.userId, at);
  }

  return people
    .map((person) => {
      const run = runsByUser.get(person.id);
      const done = completedByUser.get(person.id) ?? new Set<string>();
      const completed = ONBOARDING_STEPS.filter((step) => done.has(step.key)).length;
      const coreComplete = ONBOARDING_STEPS.filter((step) => step.blocking).every((step) => done.has(step.key));
      return {
        userId: person.id,
        name: person.name,
        email: person.email,
        role: person.role,
        status: (run?.status as OnboardingOverviewRow['status']) ?? 'not_started',
        currentStep: run?.currentStep ?? ONBOARDING_STEPS[0].key,
        completed,
        total: ONBOARDING_STEPS.length,
        percent: Math.round((completed / ONBOARDING_STEPS.length) * 100),
        coreComplete,
        lastActivityAt: (lastByUser.get(person.id) ?? run?.updatedAt ?? null)?.toISOString() ?? null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'fr'));
}
