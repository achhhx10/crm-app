/**
 * PILOTAGE — FORMATION × PERFORMANCE.
 *
 * Ce service répond à UNE question de décision : « les agents certifiés
 * produisent-ils plus que ceux qui n'ont pas terminé leur parcours ? ».
 *
 * Il ne réinvente ni l'état de formation ni les KPI :
 *
 *   - l'ÉTAT DE FORMATION vient de `getAdminOverview()` (server/services/
 *     training.ts), c'est-à-dire la MÊME source que la console
 *     `/admin/formation`. Une certification révoquée, expirée ou accordée en
 *     `legacy` y est déjà tranchée par `evaluateTrainingRules` : le pilotage
 *     ne rejoue pas la règle N1 ;
 *
 *   - les PERFORMANCES par agent suivent le contrat des KPI personnels
 *     (`server/services/kpis.ts`) : appels de la période, appels décrochés
 *     (hors non-réponse / messagerie / numéro invalide), RDV (`rdv_obtenu`),
 *     deals signés sur `signed_at`, conversion = RDV / appels.
 *
 * POURQUOI PAS `getPersonalKpis` ICI : le service des KPI personnels expose
 * des périodes CALENDAIRES (`today`, `week`, `month`), alors que l'entonnoir
 * du pilotage accepte une fenêtre `from`/`to` arbitraire. Le bloc doit couvrir
 * la MÊME période que l'entonnoir, sinon les deux blocs de l'écran
 * compareraient deux populations différentes. La requête ci-dessous applique
 * donc exactement les mêmes prédicats que `getPersonalKpis`, sur la fenêtre
 * du funnel. Pour la période par défaut (le mois courant), les chiffres se
 * réconcilient à l'unité près avec `getPersonalKpis(userId, 'month')` — c'est
 * verrouillé par `tests/regression/pilotage.test.ts`.
 *
 * LE BLOC EST UNE CORRÉLATION, PAS UNE CAUSALITÉ. Les cohortes décrivent
 * l'état de formation AU MOMENT DE LA MESURE ; un agent certifié aujourd'hui
 * a peut-être passé ses appels avant sa certification. Le payload porte ce
 * caveat mot pour mot, et l'écran l'affiche.
 */

import { sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { calls, deals } from '../db/schema.js';
import type { ReportRange } from '../utils/dateRange.js';
import {
  getAdminOverview,
  type TrainingAdminAgentRow,
  type TrainingCertificationView,
} from './training.js';

/* ========================================================================= *
 * CONTRAT PUBLIC
 * ========================================================================= */

/** En dessous de ce nombre d'agents, un taux de cohorte n'est pas publiable. */
export const TRAINING_PERFORMANCE_MIN_COHORT = 3;

/**
 * Le caveat que l'API ET l'écran doivent afficher. Il est dans le payload
 * pour qu'aucun consommateur ne puisse présenter ces chiffres comme une
 * preuve de causalité, même s'il ne lit pas la documentation.
 */
export const TRAINING_PERFORMANCE_CAVEAT =
  'Corrélation, pas causalité : la formation est observée au moment de la mesure, pas au moment de chaque appel. Ces écarts ne prouvent pas que la formation a causé la performance.';

export const TRAINING_PERFORMANCE_NOTE =
  "Cohortes calculées sur le même périmètre et la même période que l'entonnoir. Un agent dont la certification est révoquée ou expirée est classé « bloqué », même s'il a commencé son parcours. Les données personnelles de formation (réponses de quiz, jeux de rôle, messages) ne figurent jamais dans ce bloc.";

export type TrainingCohortKey = 'certified' | 'in_progress' | 'blocked';

export interface TrainingPerformanceAgentRow {
  userId: number;
  name: string;
  calls: number;
  reached: number;
  rdv: number;
  deals: number;
}

export interface TrainingPerformanceCohort {
  key: TrainingCohortKey;
  label: string;
  description: string;
  /** Nombre d'agents de la cohorte (alias lisible de `agents.length`). */
  agentCount: number;
  /** Alias de `agentCount`, pour les consommateurs qui attendent `count`. */
  count: number;
  calls: number;
  reached: number;
  rdv: number;
  deals: number;
  /** RDV / appels, `null` si la cohorte est trop petite ou sans appel. */
  conversion: number | null;
  /** Ratios par agent, `null` si la cohorte est trop petite. */
  perAgent: {
    calls: number | null;
    rdv: number | null;
    deals: number | null;
  };
  /** Alias plats des ratios ci-dessus. */
  callsPerAgent: number | null;
  rdvPerAgent: number | null;
  dealsPerAgent: number | null;
  /** Vrai quand les taux sont masqués par le garde-fou petit échantillon. */
  smallSample: boolean;
  /** Détail par agent : uniquement des chiffres d'activité, jamais de formation. */
  agents: TrainingPerformanceAgentRow[];
}

export interface TrainingPerformanceTotals {
  agents: number;
  calls: number;
  reached: number;
  rdv: number;
  deals: number;
  conversion: number | null;
  perAgent: {
    calls: number | null;
    rdv: number | null;
    deals: number | null;
  };
  callsPerAgent: number | null;
  rdvPerAgent: number | null;
  dealsPerAgent: number | null;
  smallSample: boolean;
}

export interface TrainingPerformance {
  generatedAt: string;
  scope: 'admin' | 'agent';
  period: { from: string; to: string; label: string };
  smallSampleThreshold: number;
  caveat: string;
  note: string;
  totals: TrainingPerformanceTotals;
  cohorts: TrainingPerformanceCohort[];
}

interface AgentPeriodPerformance {
  userId: number;
  calls: number;
  reached: number;
  rdv: number;
  deals: number;
}

/* ========================================================================= *
 * LECTURE DES PERFORMANCES DE LA PÉRIODE
 * ========================================================================= */

type Row = Record<string, unknown>;

async function query<T = Row>(statement: SQL): Promise<T[]> {
  const result = (await db.execute(statement)) as { rows?: unknown } | null;
  const rows = result?.rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

function toInt(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

interface CallAggRow {
  user_id: number | string;
  calls?: number | string | null;
  reached?: number | string | null;
  rdv?: number | string | null;
}

interface DealAggRow {
  user_id: number | string;
  deals?: number | string | null;
}

/**
 * Une seule photographie par table pour tous les agents : deux requêtes
 * agrégées, pas deux requêtes par agent. Les agents sans activité sont
 * complétés à zéro côté JS pour que la cohorte garde son effectif réel.
 */
async function loadPeriodPerformance(
  userIds: number[],
  range: ReportRange,
): Promise<Map<number, AgentPeriodPerformance>> {
  const result = new Map<number, AgentPeriodPerformance>();
  for (const userId of userIds) {
    result.set(userId, { userId, calls: 0, reached: 0, rdv: 0, deals: 0 });
  }
  if (userIds.length === 0) return result;

  const ids = sql.join(userIds.map((id) => sql`${id}`), sql`, `);

  const [callRows, dealRows] = await Promise.all([
    query<CallAggRow>(sql`
      SELECT c.user_id,
             count(*)::int AS calls,
             count(*) FILTER (
               WHERE c.result NOT IN ('pas_decroche', 'messagerie', 'numero_invalide')
             )::int AS reached,
             count(*) FILTER (WHERE c.result = 'rdv_obtenu')::int AS rdv
        FROM calls c
       WHERE c.user_id IN (${ids})
         AND c.date >= ${range.from}
         AND c.date <= ${range.to}
       GROUP BY c.user_id
    `),
    query<DealAggRow>(sql`
      SELECT d.assigned_to AS user_id, count(*)::int AS deals
        FROM deals d
       WHERE d.assigned_to IN (${ids})
         AND d.status = 'signe'
         AND d.signed_at >= ${range.from}
         AND d.signed_at <= ${range.to}
       GROUP BY d.assigned_to
    `),
  ]);

  for (const row of callRows) {
    const current = result.get(toInt(row.user_id));
    if (!current) continue;
    current.calls = toInt(row.calls);
    current.reached = toInt(row.reached);
    current.rdv = toInt(row.rdv);
  }
  for (const row of dealRows) {
    const current = result.get(toInt(row.user_id));
    if (!current) continue;
    current.deals = toInt(row.deals);
  }

  return result;
}

/* ========================================================================= *
 * AFFECTATION DES COHORTES
 * ========================================================================= */

function isRevokedOrExpired(certification: TrainingCertificationView | null): boolean {
  if (!certification) return false;
  if (certification.status === 'revoked' || certification.status === 'expired') return true;
  // Une certification encore marquée `active` mais dont la date est passée est
  // déjà refusée par `evaluateTrainingRules` ; on la classe bloquée pour que
  // la cohorte raconte la même vérité que le gate.
  return (
    certification.expiresAt !== null &&
    certification.expiresAt !== undefined &&
    new Date(certification.expiresAt).getTime() <= Date.now()
  );
}

/**
 * Règle d'affectation, alignée sur `evaluateTrainingRules` :
 *
 *   certified    → `certified === true` (N1 active, toute source) ;
 *   blocked      → non certifié ET (révocation/expiration OU aucune trace) ;
 *   in_progress  → non certifié, mais le parcours a commencé.
 *
 * « Commencé » = au moins un module terminé, un quiz réussi, un jeu de rôle
 * déposé/publié, ou une activité de parcours (leçon vue, module mis à jour,
 * certification accordée). Le dernier critère vient de `lastActivityAt` de la
 * console : il couvre précisément l'agent qui a ouvert une leçon sans encore
 * terminer un module — le cas que des compteurs purement « terminés »
 * classeraient à tort en « bloqué ».
 */
export function classifyTrainingCohort(row: TrainingAdminAgentRow): TrainingCohortKey {
  if (row.certified) return 'certified';
  if (isRevokedOrExpired(row.certification)) return 'blocked';
  const pathStarted =
    row.modulesCompleted > 0 ||
    row.quizzesPassed > 0 ||
    row.roleplays.total > 0 ||
    row.lastActivityAt !== null;
  return pathStarted ? 'in_progress' : 'blocked';
}

const COHORT_LABELS: Record<TrainingCohortKey, { label: string; description: string }> = {
  certified: {
    label: 'Certifiés N1',
    description: 'Certification N1 active, quelle que soit sa source (legacy, parcours ou dérogation admin).',
  },
  in_progress: {
    label: 'Parcours en cours',
    description: 'Non certifiés, mais le parcours a commencé (module, quiz, jeu de rôle ou activité).',
  },
  blocked: {
    label: 'Bloqués',
    description: 'Non certifiés sans aucune activité, ou certification révoquée / expirée.',
  },
};

/* ========================================================================= *
 * AGRÉGATION
 * ========================================================================= */

function perAgentRate(value: number, agentCount: number, smallSample: boolean): number | null {
  return smallSample || agentCount <= 0 ? null : value / agentCount;
}

function conversionRate(rdv: number, calls: number, smallSample: boolean): number | null {
  return smallSample || calls <= 0 ? null : rdv / calls;
}

function buildCohort(
  key: TrainingCohortKey,
  agents: TrainingPerformanceAgentRow[],
): TrainingPerformanceCohort {
  const sorted = [...agents].sort(
    (a, b) => b.rdv - a.rdv || b.calls - a.calls || b.deals - a.deals || a.name.localeCompare(b.name),
  );
  const agentCount = sorted.length;
  const smallSample = agentCount < TRAINING_PERFORMANCE_MIN_COHORT;
  const totals = sorted.reduce(
    (acc, agent) => {
      acc.calls += agent.calls;
      acc.reached += agent.reached;
      acc.rdv += agent.rdv;
      acc.deals += agent.deals;
      return acc;
    },
    { calls: 0, reached: 0, rdv: 0, deals: 0 },
  );

  const callsPerAgent = perAgentRate(totals.calls, agentCount, smallSample);
  const rdvPerAgent = perAgentRate(totals.rdv, agentCount, smallSample);
  const dealsPerAgent = perAgentRate(totals.deals, agentCount, smallSample);

  return {
    key,
    label: COHORT_LABELS[key].label,
    description: COHORT_LABELS[key].description,
    agentCount,
    count: agentCount,
    calls: totals.calls,
    reached: totals.reached,
    rdv: totals.rdv,
    deals: totals.deals,
    conversion: conversionRate(totals.rdv, totals.calls, smallSample),
    perAgent: { calls: callsPerAgent, rdv: rdvPerAgent, deals: dealsPerAgent },
    callsPerAgent,
    rdvPerAgent,
    dealsPerAgent,
    smallSample,
    agents: sorted,
  };
}

function zeroTotals(): TrainingPerformanceTotals {
  return {
    agents: 0,
    calls: 0,
    reached: 0,
    rdv: 0,
    deals: 0,
    conversion: null,
    perAgent: { calls: null, rdv: null, deals: null },
    callsPerAgent: null,
    rdvPerAgent: null,
    dealsPerAgent: null,
    smallSample: true,
  };
}

/**
 * Structure VIDE servie à un agent. Elle a exactement les mêmes clés que la
 * structure admin, mais aucun agrégat d'équipe et aucun nom : un agent ne
 * peut pas déduire la performance d'un pair par différence.
 */
export function emptyTrainingPerformance(range: ReportRange): TrainingPerformance {
  return {
    generatedAt: new Date().toISOString(),
    scope: 'agent',
    period: { from: range.fromISO, to: range.toISO, label: range.label },
    smallSampleThreshold: TRAINING_PERFORMANCE_MIN_COHORT,
    caveat: TRAINING_PERFORMANCE_CAVEAT,
    note: "Données d'équipe : ce bloc est réservé aux administrateurs. Aucune cohorte n'est exposée à un agent.",
    totals: zeroTotals(),
    cohorts: [],
  };
}

/**
 * Construit le bloc admin. `getAdminOverview` est la source de l'état de
 * formation (la même que la console) ; la performance vient de la requête
 * ci-dessus, sur la fenêtre exacte du funnel.
 */
export async function buildTrainingPerformance(range: ReportRange): Promise<TrainingPerformance> {
  const overview = await getAdminOverview();
  const roster = overview.agents;
  const userIds = roster.map((row) => row.userId);
  const performance = await loadPeriodPerformance(userIds, range);

  const byCohort: Record<TrainingCohortKey, TrainingPerformanceAgentRow[]> = {
    certified: [],
    in_progress: [],
    blocked: [],
  };

  for (const agent of roster) {
    const kpi = performance.get(agent.userId) ?? {
      userId: agent.userId,
      calls: 0,
      reached: 0,
      rdv: 0,
      deals: 0,
    };
    byCohort[classifyTrainingCohort(agent)].push({
      userId: agent.userId,
      name: agent.name,
      calls: kpi.calls,
      reached: kpi.reached,
      rdv: kpi.rdv,
      deals: kpi.deals,
    });
  }

  const cohorts = (['certified', 'in_progress', 'blocked'] as const).map((key) =>
    buildCohort(key, byCohort[key]),
  );

  const totalAgents = cohorts.reduce((sum, cohort) => sum + cohort.agentCount, 0);
  const totalCalls = cohorts.reduce((sum, cohort) => sum + cohort.calls, 0);
  const totalReached = cohorts.reduce((sum, cohort) => sum + cohort.reached, 0);
  const totalRdv = cohorts.reduce((sum, cohort) => sum + cohort.rdv, 0);
  const totalDeals = cohorts.reduce((sum, cohort) => sum + cohort.deals, 0);
  const smallSample = totalAgents < TRAINING_PERFORMANCE_MIN_COHORT;
  const callsPerAgent = perAgentRate(totalCalls, totalAgents, smallSample);
  const rdvPerAgent = perAgentRate(totalRdv, totalAgents, smallSample);
  const dealsPerAgent = perAgentRate(totalDeals, totalAgents, smallSample);

  return {
    generatedAt: new Date().toISOString(),
    scope: 'admin',
    period: { from: range.fromISO, to: range.toISO, label: range.label },
    smallSampleThreshold: TRAINING_PERFORMANCE_MIN_COHORT,
    caveat: TRAINING_PERFORMANCE_CAVEAT,
    note: TRAINING_PERFORMANCE_NOTE,
    totals: {
      agents: totalAgents,
      calls: totalCalls,
      reached: totalReached,
      rdv: totalRdv,
      deals: totalDeals,
      conversion: conversionRate(totalRdv, totalCalls, smallSample),
      perAgent: { calls: callsPerAgent, rdv: rdvPerAgent, deals: dealsPerAgent },
      callsPerAgent,
      rdvPerAgent,
      dealsPerAgent,
      smallSample,
    },
    cohorts,
  };
}
