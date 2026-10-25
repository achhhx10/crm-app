import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { agentRolePredicate } from '../utils/ownership.js';
import { getFollowUpSummary } from './followUps.js';

/**
 * KPI PERSONNELS — P1.5
 *
 * Un agent ne voit QUE ses propres chiffres. Aucune fonction de ce module
 * n'accepte un périmètre global : la seule variable est `userId`, et les
 * routes `/api/me/*` refusent qu'un agent demande celui d'un pair. Les
 * agrégats d'équipe/global restent dans les routes admin (`/api/admin`,
 * `/api/dashboard`), qui ont leur propre contrôle d'accès.
 *
 * FUSEAU HORAIRE : les bornes sont calculées par PostgreSQL en
 * `Europe/Zurich`, pas en heure locale du process. Un serveur API déployé en
 * UTC ne doit pas changer la journée d'un commercial suisse : « aujourd'hui »
 * commence à minuit à Zurich, été comme hiver. `date_trunc(... AT TIME ZONE
 * 'Europe/Zurich') AT TIME ZONE 'Europe/Zurich'` produit un `timestamptz`
 * conventionnel, comparable directement aux colonnes `timestamp` de l'app.
 *
 * DÉFINITIONS (contrat P1.5) :
 *   calls                : appels journalisés dans la période ;
 *   connected            : appels décrochés (ni non-réponse, ni messagerie,
 *                          ni numéro invalide) ;
 *   conversations        : échanges réellement qualifiés (intéressé, pas
 *                          intéressé, refus, à rappeler, RDV) ;
 *   rdv                  : appels dont la disposition est `rdv_obtenu` ;
 *   deals                : affaires signées dans la période ;
 *   conversionRate       : rdv / calls, borné à [0, 1] ;
 *   dueFollowUps         : relances dues (définition unique dans
 *                          `services/followUps.ts` : échéance <= fin de la
 *                          journée Zurich, dernier appel portant une promesse,
 *                          prospect actif dont l'affaire n'est ni signée ni
 *                          perdue) ;
 *   avgDurationSeconds   : durée moyenne des sessions d'appel de la période,
 *                          avec repli sur `calls.duration` pour l'historique
 *                          antérieur à P1.2.
 *
 * Les chiffres sont « à date » : du début de la période jusqu'à maintenant.
 * Un appel daté demain ne gonfle donc pas le mois en cours.
 */

export const KPI_PERIODS = ['today', 'week', 'month'] as const;
export type KpiPeriod = (typeof KPI_PERIODS)[number];

export interface PersonalKpis {
  period: KpiPeriod;
  calls: number;
  connected: number;
  conversations: number;
  rdv: number;
  deals: number;
  conversionRate: number;
  dueFollowUps: number;
  avgDurationSeconds: number;
}

export function isKpiPeriod(value: unknown): value is KpiPeriod {
  return typeof value === 'string' && (KPI_PERIODS as readonly string[]).includes(value);
}

/**
 * Borne de début en UTC NAÏF, choisie par période.
 *
 * Les colonnes `calls.date`, `deals.signed_at`, etc. sont des `timestamp`
 * sans fuseau, écrites par l'application en UTC. Les comparer directement à
 * un `timestamptz` (minuit Zurich) laisse PostgreSQL convertir la colonne
 * selon le fuseau de SESSION : à 00 h 30 à Zurich, une session PGlite en
 * `Etc/GMT-1` excluait les appels du jour. On convertit donc la borne Zurich
 * en instant UTC, puis en timestamp naïf UTC : la comparaison ne dépend plus
 * ni du fuseau du process ni de celui de la session.
 */
function periodStartExpression(period: KpiPeriod) {
  const unit = period === 'today' ? 'day' : period === 'week' ? 'week' : 'month';
  return sql`((date_trunc(${unit}, now() AT TIME ZONE 'Europe/Zurich') AT TIME ZONE 'Europe/Zurich') AT TIME ZONE 'UTC')`;
}

interface KpiRow {
  calls?: number | string | null;
  connected?: number | string | null;
  conversations?: number | string | null;
  rdv?: number | string | null;
  deals?: number | string | null;
  session_count?: number | string | null;
  avg_session_duration?: number | string | null;
  avg_call_duration?: number | string | null;
}

function toInt(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function toNullableInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/**
 * Agrégats personnels pour une période.
 *
 * Les appels, RDV et affaires tiennent dans une seule requête (les
 * sous-sélections partagent les mêmes bornes). Les relances, elles, viennent
 * de `getFollowUpSummary` — la définition unique : le KPI ne peut pas
 * contredire la worklist ni le badge.
 */
export async function getPersonalKpis(
  userId: number,
  period: KpiPeriod = 'today',
  /** Total de relances déjà calculé (évite de refaire la même requête 3×). */
  knownDueFollowUps?: number,
): Promise<PersonalKpis> {
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error('userId invalide');
  }
  if (!isKpiPeriod(period)) {
    throw new Error('period invalide');
  }

  const start = periodStartExpression(period);
  // Même normalisation pour la borne haute : `now()` est un timestamptz,
  // les colonnes métier sont des timestamps UTC naïfs.
  const nowUtc = sql`(now() AT TIME ZONE 'UTC')`;

  const [result, followUps] = await Promise.all([
    db.execute(sql`
    WITH bounds AS (
      SELECT ${start} AS start_at
    )
    SELECT
      (
        SELECT count(*)::int
        FROM calls c
        WHERE c.user_id = ${userId}
          AND c.date >= b.start_at
          AND c.date <= ${nowUtc}
      ) AS calls,
      (
        SELECT count(*)::int
        FROM calls c
        WHERE c.user_id = ${userId}
          AND c.date >= b.start_at
          AND c.date <= ${nowUtc}
          AND c.result NOT IN ('pas_decroche', 'messagerie', 'numero_invalide')
      ) AS connected,
      (
        SELECT count(*)::int
        FROM calls c
        WHERE c.user_id = ${userId}
          AND c.date >= b.start_at
          AND c.date <= ${nowUtc}
          AND c.result IN ('interesse', 'pas_interesse', 'refus', 'a_rappeler', 'rdv_obtenu')
      ) AS conversations,
      (
        SELECT count(*)::int
        FROM calls c
        WHERE c.user_id = ${userId}
          AND c.date >= b.start_at
          AND c.date <= ${nowUtc}
          AND c.result = 'rdv_obtenu'
      ) AS rdv,
      (
        SELECT count(*)::int
        FROM deals d
        WHERE d.assigned_to = ${userId}
          AND d.status = 'signe'
          AND d.signed_at >= b.start_at
          AND d.signed_at <= ${nowUtc}
      ) AS deals,
      (
        SELECT count(*)::int
        FROM call_sessions cs
        WHERE cs.user_id = ${userId}
          AND cs.started_at >= b.start_at
          AND cs.started_at <= ${nowUtc}
      ) AS session_count,
      (
        SELECT round(avg(cs.duration_seconds))::int
        FROM call_sessions cs
        WHERE cs.user_id = ${userId}
          AND cs.started_at >= b.start_at
          AND cs.started_at <= ${nowUtc}
          AND cs.duration_seconds IS NOT NULL
      ) AS avg_session_duration,
      (
        SELECT round(avg(c.duration))::int
        FROM calls c
        WHERE c.user_id = ${userId}
          AND c.date >= b.start_at
          AND c.date <= ${nowUtc}
          AND c.duration IS NOT NULL
          AND c.duration >= 0
      ) AS avg_call_duration
    FROM bounds b
  `),
    // Définition UNIQUE des relances : le KPI ne recompte plus une variante.
    knownDueFollowUps === undefined ? getFollowUpSummary(userId, { limit: 0 }) : Promise.resolve(null),
  ]);

  const row = ((result as unknown as { rows?: KpiRow[] })?.rows?.[0] ?? {}) as KpiRow;

  const calls = toInt(row.calls);
  const connected = toInt(row.connected);
  const conversations = toInt(row.conversations);
  const rdv = toInt(row.rdv);
  const deals = toInt(row.deals);
  const dueFollowUps = knownDueFollowUps ?? followUps!.total;

  // Borné par construction : un `rdv_obtenu` est un appel, donc rdv <= calls.
  // Le clamp protège néanmoins le contrat contre une donnée historique
  // incohérente (import) et garantit 0..1 au consommateur.
  const rawRate = calls > 0 ? rdv / calls : 0;
  const conversionRate = Math.min(1, Math.max(0, rawRate));

  // P1.2 écrit `call_sessions.duration_seconds`; les appels antérieurs
  // (import, mobile) n'ont que `calls.duration`. On ne mélange pas les deux
  // unités de la même population : si des sessions existent dans la période,
  // elles sont la mesure de référence.
  const sessionCount = toInt(row.session_count);
  const avgSession = toNullableInt(row.avg_session_duration);
  const avgCall = toNullableInt(row.avg_call_duration);
  const avgDurationSeconds = sessionCount > 0 && avgSession !== null ? avgSession : (avgCall ?? 0);

  return {
    period,
    calls,
    connected,
    conversations,
    rdv,
    deals,
    conversionRate,
    dueFollowUps,
    avgDurationSeconds,
  };
}

/** Les trois périodes en parallèle, pour `/api/me/summary`. */
export async function getPersonalKpiSummary(
  userId: number,
): Promise<Record<KpiPeriod, PersonalKpis>> {
  // Les relances ne dépendent pas de la période : on les compte UNE fois et on
  // passe le total aux trois requêtes. Sans cela, `/me/summary` interrogerait
  // trois fois la même population pour afficher trois fois le même nombre.
  const followUps = await getFollowUpSummary(userId, { limit: 0 });
  const [today, week, month] = await Promise.all([
    getPersonalKpis(userId, 'today', followUps.total),
    getPersonalKpis(userId, 'week', followUps.total),
    getPersonalKpis(userId, 'month', followUps.total),
  ]);
  return { today, week, month };
}

/* ------------------------------------------------------------------ *
 * PERFORMANCE PAR AGENT (Vague 4) — hors du résumé, avec cache 60 s
 * ------------------------------------------------------------------ */

/**
 * PERFORMANCE PAR AGENT — les KPI PERSONNELS de chaque commercial.
 *
 * Ces chiffres ne sont PAS un agrégat recalculé par le dashboard : ce sont
 * exactement ceux que le commercial voit sur SON accueil, parce qu'ils sortent
 * du même service (`getPersonalKpiSummary`, celui de `/api/me/summary` et de la
 * vue lecture seule `/admin/agents/:id`). Un total d'appels recompté à la
 * main ici pourrait diverger de l'écran de l'agent — c'est précisément le
 * malentendu que cette table doit éviter.
 *
 * Le roster passe par `agentRolePredicate` (`agent` + alias historique
 * `demarcheur`) : un compte `demarcheur` est un commercial, pas un trou dans
 * l'équipe.
 */
export interface AgentPerformanceRow {
  userId: number;
  name: string;
  /** Compte désactivé : ses chiffres sont gelés, il n'est plus dans l'équipe. */
  disabled: boolean;
  /** Chemin de la vue lecture seule SEULE voie vers le détail d'un agent. */
  workspacePath: string;
  kpis: Record<KpiPeriod, PersonalKpis>;
}

/**
 * Durée de vie du cache de la performance par agent.
 *
 * 60 s est un compromis EXPLICITE : le calcul coûte 4 requêtes par agent
 * (relances + today + week + month) et le pilotage est un écran de lecture,
 * pas un compteur temps réel. Au-delà d'une minute, un admin qui vient de
 * saisir un appel doit voir le chiffre bouger ; en deçà, chaque rafraîchissement
 * d'écran relancerait le N+1 complet.
 */
export const AGENT_PERFORMANCE_CACHE_TTL_MS = 60_000;

export type AgentPerformanceCacheStatus = 'hit' | 'miss';

export interface AgentPerformanceResult {
  agents: AgentPerformanceRow[];
  /** Horodatage ISO du calcul effectivement servi (pas de la requête). */
  generatedAt: string;
  /** `hit` : servi depuis le cache ; `miss` : recalculé. */
  cache: AgentPerformanceCacheStatus;
}

export interface GetAgentPerformanceOptions {
  /**
   * Clé de cache « période + périmètre » (ex. `admin:2026-10-01:2026-10-31`).
   * Deux écrans qui demandent la même période partagent le même calcul ; un
   * autre périmètre ne peut jamais lire les lignes d'un premier.
   */
  cacheKey: string;
  /** Recalcule et remplace l'entrée (invalidation ponctuelle). */
  force?: boolean;
  /** Horloge injectable, pour tester l'expiration sans attendre 60 s. */
  now?: number;
}

interface AgentPerformanceCacheEntry {
  agents: AgentPerformanceRow[];
  generatedAt: number;
}

const agentPerformanceCache = new Map<string, AgentPerformanceCacheEntry>();
const agentPerformanceInFlight = new Map<string, Promise<AgentPerformanceCacheEntry>>();

/**
 * Invalidation simple : vide tout le cache.
 *
 * Le TTL reste le filet de sécurité ; cette fonction existe pour les écritures
 * qui veulent une lecture fraîche immédiate (et pour les tests, qui doivent
 * distinguer un cache qui HITTE d'un cache dont la clé ne correspond jamais).
 * Retourne le nombre d'entrées supprimées.
 */
export function invalidateAgentPerformanceCache(): number {
  const entries = agentPerformanceCache.size;
  agentPerformanceCache.clear();
  // Les calculs déjà lancés se termineront, mais ne ré-alimenteront pas le
  // cache : leur entrée a été invalidée pendant le vol.
  agentPerformanceInFlight.clear();
  return entries;
}

/** Purge les entrées expirées : le cache ne grandit pas avec les périodes. */
function pruneAgentPerformanceCache(now: number): void {
  for (const [key, entry] of agentPerformanceCache) {
    if (now - entry.generatedAt >= AGENT_PERFORMANCE_CACHE_TTL_MS) {
      agentPerformanceCache.delete(key);
    }
  }
}

/**
 * Le N+1 historique, isolé ici : 1 requête de roster + `getPersonalKpiSummary`
 * par agent. Aucun chiffre n'est modifié — c'est le MÊME calcul qu'avant la
 * Vague 4, seulement sorti du résumé et mis derrière un cache.
 */
async function loadAgentPerformance(): Promise<AgentPerformanceRow[]> {
  const roster = await db
    .select({ id: users.id, name: users.name, disabledAt: users.disabledAt })
    .from(users)
    .where(agentRolePredicate(users.role));

  const rows = await Promise.all(
    roster.map(async (user): Promise<AgentPerformanceRow> => ({
      userId: user.id,
      name: user.name,
      disabled: user.disabledAt !== null && user.disabledAt !== undefined,
      workspacePath: `/admin/agents/${user.id}`,
      kpis: await getPersonalKpiSummary(user.id),
    })),
  );

  // Classement par la décision : qui a obtenu des RDV ce mois-ci, puis qui
  // a le plus travaillé. Le tri est une LECTURE, pas une mesure : il ne
  // modifie aucun chiffre.
  rows.sort(
    (a, b) =>
      b.kpis.month.rdv - a.kpis.month.rdv ||
      b.kpis.month.calls - a.kpis.month.calls ||
      a.name.localeCompare(b.name),
  );
  return rows;
}

/**
 * Performance par agent, servie depuis un cache mémoire de 60 s.
 *
 * Deux requêtes simultanées sur la même clé partagent le MÊME calcul : sans
 * cela, le premier chargement du pilotage lancerait deux fois le N+1 complet.
 */
export async function getAgentPerformance(
  options: GetAgentPerformanceOptions,
): Promise<AgentPerformanceResult> {
  const { cacheKey, force = false, now = Date.now() } = options;

  pruneAgentPerformanceCache(now);

  const cached = agentPerformanceCache.get(cacheKey);
  if (!force && cached && now - cached.generatedAt < AGENT_PERFORMANCE_CACHE_TTL_MS) {
    return {
      agents: cached.agents,
      generatedAt: new Date(cached.generatedAt).toISOString(),
      cache: 'hit',
    };
  }

  let pending = force ? undefined : agentPerformanceInFlight.get(cacheKey);
  if (!pending) {
    pending = loadAgentPerformance().then((agents) => ({ agents, generatedAt: now }));
    agentPerformanceInFlight.set(cacheKey, pending);
    pending.then(
      (entry) => {
        // Un `invalidateAgentPerformanceCache()` pendant le calcul doit gagner :
        // on ne réinsère pas une entrée que l'appelant a explicitement purgée.
        if (agentPerformanceInFlight.get(cacheKey) === pending) {
          agentPerformanceCache.set(cacheKey, entry);
        }
      },
      () => {
        // L'échec est rendu à l'appelant ; il ne doit pas empoisonner le cache.
      },
    ).finally(() => {
      if (agentPerformanceInFlight.get(cacheKey) === pending) {
        agentPerformanceInFlight.delete(cacheKey);
      }
    });
  }

  const entry = await pending;
  return {
    agents: entry.agents,
    generatedAt: new Date(entry.generatedAt).toISOString(),
    cache: 'miss',
  };
}


/* ------------------------------------------------------------------ *
 * SUIVI PERSONNEL — V2 « Mon suivi »
 * ------------------------------------------------------------------ */

/**
 * Fenêtres proposées à l'écran « Mon suivi ».
 *
 * Contrairement aux KPI `today|week|month`, le suivi regarde en arrière sur un
 * nombre de JOURS fixe : c'est un historique, pas une période calendaire. La
 * fenêtre comprend aujourd'hui et les `days - 1` jours précédents, en fuseau
 * Europe/Zurich.
 */
export const TRACKING_DAYS = [7, 14, 30] as const;
export type TrackingDays = (typeof TRACKING_DAYS)[number];

export function isTrackingDays(value: unknown): value is TrackingDays {
  return typeof value === 'number' && (TRACKING_DAYS as readonly number[]).includes(value);
}

/** Un jour de la série — toujours présent, même sans aucun appel. */
export interface TrackingDayPoint {
  /** Date locale Zurich `YYYY-MM-DD`. */
  date: string;
  calls: number;
  /** Appels décrochés (même définition que `connected` des KPI). */
  reached: number;
  conversations: number;
  rdv: number;
  deals: number;
  /** Somme des durées renseignées sur les appels du jour, en secondes. */
  talkTimeSeconds: number;
}

export interface TrackingTotals {
  calls: number;
  reached: number;
  conversations: number;
  rdv: number;
  deals: number;
  talkTimeSeconds: number;
  /** Même définition et même bornage que `PersonalKpis.conversionRate`. */
  conversionRate: number;
}

/**
 * Comparaison avec la fenêtre précédente de MÊME longueur.
 *
 * `delta` est un taux relatif (0,12 = +12 %) et vaut `null` quand la période
 * précédente est à zéro : diviser par zéro n'a pas de sens commercial. L'écran
 * dit alors « nouvelle activité » plutôt que d'afficher un faux pourcentage.
 */
export interface TrackingMetricComparison {
  previous: number;
  /** Différence absolue `current - previous` (pour les taux, en points). */
  change: number;
  delta: number | null;
  direction: 'up' | 'down' | 'flat';
}

export interface TrackingNextAction {
  id: number;
  contactId: number;
  callDate: Date | string | null;
  nextStep: string | null;
  nextStepAt: Date | string;
  businessName: string | null;
  city: string | null;
  phone: string | null;
  overdue: boolean;
}

export interface TrackingCoachingAxis {
  kind: 'tag' | 'improvement';
  label: string;
  occurrences: number;
}

export interface PersonalTracking {
  days: TrackingDays;
  period: { from: string; to: string; days: number };
  previousPeriod: { from: string; to: string };
  series: TrackingDayPoint[];
  totals: TrackingTotals;
  comparison: {
    calls: TrackingMetricComparison;
    reached: TrackingMetricComparison;
    rdv: TrackingMetricComparison;
    deals: TrackingMetricComparison;
    conversionRate: TrackingMetricComparison;
    talkTimeSeconds: TrackingMetricComparison;
  };
  nextActions: { count: number; items: TrackingNextAction[] };
  coaching: { publishedReviews: number; axes: TrackingCoachingAxis[] };
}

interface RawTrackingDay {
  date: string;
  calls?: number | string | null;
  reached?: number | string | null;
  conversations?: number | string | null;
  rdv?: number | string | null;
  deals?: number | string | null;
  talk_time_seconds?: number | string | null;
}

function trackingPoint(row: RawTrackingDay): TrackingDayPoint {
  return {
    date: String(row.date),
    calls: toInt(row.calls),
    reached: toInt(row.reached),
    conversations: toInt(row.conversations),
    rdv: toInt(row.rdv),
    deals: toInt(row.deals),
    talkTimeSeconds: toInt(row.talk_time_seconds),
  };
}

function sumTracking(series: TrackingDayPoint[]): TrackingTotals {
  const totals = series.reduce(
    (acc, day) => {
      acc.calls += day.calls;
      acc.reached += day.reached;
      acc.conversations += day.conversations;
      acc.rdv += day.rdv;
      acc.deals += day.deals;
      acc.talkTimeSeconds += day.talkTimeSeconds;
      return acc;
    },
    { calls: 0, reached: 0, conversations: 0, rdv: 0, deals: 0, talkTimeSeconds: 0 },
  );

  // Même formule que `getPersonalKpis` : rdv / calls, borné 0..1.
  const rawRate = totals.calls > 0 ? totals.rdv / totals.calls : 0;
  return { ...totals, conversionRate: Math.min(1, Math.max(0, rawRate)) };
}

function compareTrackingMetric(current: number, previous: number): TrackingMetricComparison {
  const change = current - previous;
  return {
    previous,
    change,
    delta: previous > 0 ? change / previous : null,
    direction: change === 0 ? 'flat' : change > 0 ? 'up' : 'down',
  };
}

/**
 * Série journalière d'un utilisateur sur `days` jours.
 *
 * `offsetDays` décale la fenêtre dans le passé : 0 = période courante,
 * `days` = période précédente de même longueur. Les jours sans activité sont
 * produits par `generate_series` — l'écran peut dessiner une tendance honnête
 * (un trou est un zéro, pas un jour manquant).
 *
 * Le regroupement se fait en DATE ZURICH, à partir de la colonne UTC naïve :
 * `(date AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Zurich')::date`. Une journée
 * commerciale ne dépend donc ni du fuseau du serveur ni de celui de PGlite.
 */
async function fetchTrackingSeries(
  userId: number,
  days: TrackingDays,
  offsetDays: number,
): Promise<TrackingDayPoint[]> {
  const result = await db.execute(sql`
    WITH bounds AS (
      SELECT
        (date_trunc('day', now() AT TIME ZONE 'Europe/Zurich'))::date
          - ${offsetDays}::int AS end_day,
        (date_trunc('day', now() AT TIME ZONE 'Europe/Zurich'))::date
          - (${days}::int - 1)
          - ${offsetDays}::int AS start_day
    ),
    days AS (
      SELECT generate_series(
        b.start_day::timestamp,
        b.end_day::timestamp,
        interval '1 day'
      )::date AS day
      FROM bounds b
    ),
    call_rows AS (
      SELECT
        (c.date AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Zurich')::date AS day,
        count(*)::int AS calls,
        count(*) FILTER (
          WHERE c.result NOT IN ('pas_decroche', 'messagerie', 'numero_invalide')
        )::int AS reached,
        count(*) FILTER (
          WHERE c.result IN ('interesse', 'pas_interesse', 'refus', 'a_rappeler', 'rdv_obtenu')
        )::int AS conversations,
        count(*) FILTER (WHERE c.result = 'rdv_obtenu')::int AS rdv,
        COALESCE(sum(GREATEST(COALESCE(c.duration, 0), 0)), 0)::int AS talk_time_seconds
      FROM calls c
      CROSS JOIN bounds b
      WHERE c.user_id = ${userId}
        AND c.date >= ((b.start_day::timestamp AT TIME ZONE 'Europe/Zurich') AT TIME ZONE 'UTC')
        AND c.date <= (now() AT TIME ZONE 'UTC')
      GROUP BY 1
    ),
    deal_rows AS (
      SELECT
        (d.signed_at AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Zurich')::date AS day,
        count(*)::int AS deals
      FROM deals d
      CROSS JOIN bounds b
      WHERE d.assigned_to = ${userId}
        AND d.status = 'signe'
        AND d.signed_at >= ((b.start_day::timestamp AT TIME ZONE 'Europe/Zurich') AT TIME ZONE 'UTC')
        AND d.signed_at <= (now() AT TIME ZONE 'UTC')
      GROUP BY 1
    )
    SELECT
      to_char(days.day, 'YYYY-MM-DD') AS date,
      COALESCE(cr.calls, 0)::int AS calls,
      COALESCE(cr.reached, 0)::int AS reached,
      COALESCE(cr.conversations, 0)::int AS conversations,
      COALESCE(cr.rdv, 0)::int AS rdv,
      COALESCE(dr.deals, 0)::int AS deals,
      COALESCE(cr.talk_time_seconds, 0)::int AS talk_time_seconds
    FROM days
    LEFT JOIN call_rows cr ON cr.day = days.day
    LEFT JOIN deal_rows dr ON dr.day = days.day
    ORDER BY days.day ASC
  `);

  const rows = ((result as unknown as { rows?: RawTrackingDay[] })?.rows ?? []) as RawTrackingDay[];
  return rows.map(trackingPoint);
}

/**
 * Relances dues de l'utilisateur, depuis la DÉFINITION UNIQUE
 * (`services/followUps.ts`).
 *
 * Il n'y a plus de seconde requête SQL ici : `me.tracking.nextActions` est la
 * même population que le KPI `dueFollowUps`, que la worklist `/followups` et
 * que le badge de la barre latérale. Le périmètre est TOUJOURS
 * `c.user_id = userId`, admin compris.
 */
async function fetchTrackingNextActions(
  userId: number,
  limit: number,
): Promise<{ count: number; items: TrackingNextAction[] }> {
  const summary = await getFollowUpSummary(userId, { limit });

  return {
    count: summary.total,
    items: summary.items.map((item) => ({
      id: item.callId,
      contactId: item.contactId,
      callDate: item.lastCallAt,
      nextStep: item.nextStep,
      nextStepAt: item.nextStepAt,
      businessName: item.businessName,
      city: item.city,
      phone: item.phone,
      overdue: item.overdue,
    })),
  };
}

/**
 * Axes de coaching DU LECTEUR, agrégés côté serveur.
 *
 * Source unique : ses revues PUBLIÉES (`agent_id = userId AND status =
 * 'published'`). Les brouillons et les revues d'un pair ne sortent jamais.
 * Les tags et les axes d'amélioration sont fusionnés, comptés, puis limités
 * aux trois plus fréquents (départage : plus récent, puis alphabétique).
 */
async function fetchTrackingCoaching(
  userId: number,
): Promise<{ publishedReviews: number; axes: TrackingCoachingAxis[] }> {
  const [countResult, axesResult] = await Promise.all([
    db.execute(sql`
      SELECT count(*)::int AS total
      FROM call_reviews
      WHERE agent_id = ${userId}
        AND status = 'published'
    `),
    db.execute(sql`
      WITH published AS (
        SELECT cr.tags, cr.improvements, cr.published_at
        FROM call_reviews cr
        WHERE cr.agent_id = ${userId}
          AND cr.status = 'published'
      ),
      axes AS (
        SELECT
          'tag'::text AS kind,
          btrim(t.tag) AS label,
          count(*)::int AS occurrences,
          max(p.published_at) AS last_at
        FROM published p
        CROSS JOIN LATERAL unnest(COALESCE(p.tags, ARRAY[]::text[])) AS t(tag)
        WHERE btrim(t.tag) <> ''
        GROUP BY btrim(t.tag)

        UNION ALL

        SELECT
          'improvement'::text AS kind,
          btrim(p.improvements) AS label,
          count(*)::int AS occurrences,
          max(p.published_at) AS last_at
        FROM published p
        WHERE p.improvements IS NOT NULL
          AND btrim(p.improvements) <> ''
        GROUP BY btrim(p.improvements)
      )
      SELECT kind, label, occurrences
      FROM axes
      ORDER BY occurrences DESC, last_at DESC NULLS LAST, label ASC
      LIMIT 3
    `),
  ]);

  const countRow = ((countResult as unknown as { rows?: Array<{ total?: number | string | null }> })?.rows?.[0]);
  const axisRows = ((axesResult as unknown as { rows?: Array<{ kind?: string; label?: string | null; occurrences?: number | string | null }> })?.rows ?? []);

  return {
    publishedReviews: toInt(countRow?.total),
    axes: axisRows
      .filter((row) => row.label)
      .map((row) => ({
        kind: row.kind === 'improvement' ? 'improvement' : 'tag',
        label: String(row.label),
        occurrences: toInt(row.occurrences),
      })),
  };
}

/**
 * « Mon suivi » — l'historique PERSONNEL de l'agent.
 *
 * Aucune donnée d'un pair, aucun agrégat d'équipe, même pour un admin : le
 * périmètre est `userId`, et `userId` vient toujours du jeton authentifié
 * (jamais d'un paramètre de requête). Les totaux sont la somme exacte de la
 * série (le jour est l'unité de vérité), et les taux sont recalculés ici avec
 * la formule des KPI personnels.
 */
export async function getPersonalTracking(
  userId: number,
  days: TrackingDays = 14,
): Promise<PersonalTracking> {
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error('userId invalide');
  }
  if (!isTrackingDays(days)) {
    throw new Error('days invalide');
  }

  const [currentSeries, previousSeries, nextActions, coaching] = await Promise.all([
    fetchTrackingSeries(userId, days, 0),
    fetchTrackingSeries(userId, days, days),
    fetchTrackingNextActions(userId, 5),
    fetchTrackingCoaching(userId),
  ]);

  const totals = sumTracking(currentSeries);
  const previousTotals = sumTracking(previousSeries);

  return {
    days,
    period: {
      from: currentSeries[0]?.date ?? '',
      to: currentSeries[currentSeries.length - 1]?.date ?? '',
      days,
    },
    previousPeriod: {
      from: previousSeries[0]?.date ?? '',
      to: previousSeries[previousSeries.length - 1]?.date ?? '',
    },
    series: currentSeries,
    totals,
    comparison: {
      calls: compareTrackingMetric(totals.calls, previousTotals.calls),
      reached: compareTrackingMetric(totals.reached, previousTotals.reached),
      rdv: compareTrackingMetric(totals.rdv, previousTotals.rdv),
      deals: compareTrackingMetric(totals.deals, previousTotals.deals),
      conversionRate: compareTrackingMetric(totals.conversionRate, previousTotals.conversionRate),
      talkTimeSeconds: compareTrackingMetric(totals.talkTimeSeconds, previousTotals.talkTimeSeconds),
    },
    nextActions,
    coaching,
  };
}
