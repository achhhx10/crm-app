import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';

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
 *   dueFollowUps         : relances échues, une par prospect (dernier appel) ;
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
  due_follow_ups?: number | string | null;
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
 * Agrégats personnels pour une période. Une seule requête SQL : les
 * sous-sélections partagent les mêmes bornes, donc « today » ne peut pas
 * désigner deux instants différents entre deux compteurs.
 */
export async function getPersonalKpis(userId: number, period: KpiPeriod = 'today'): Promise<PersonalKpis> {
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

  const result = await db.execute(sql`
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
        FROM (
          SELECT DISTINCT ON (c.contact_id) c.next_step_at
          FROM calls c
          WHERE c.user_id = ${userId}
            AND c.contact_id IS NOT NULL
            AND c.next_step_at IS NOT NULL
            AND c.next_step_at <= ${nowUtc}
          ORDER BY c.contact_id, c.date DESC, c.id DESC
        ) due
      ) AS due_follow_ups,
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
  `);

  const row = ((result as unknown as { rows?: KpiRow[] })?.rows?.[0] ?? {}) as KpiRow;

  const calls = toInt(row.calls);
  const connected = toInt(row.connected);
  const conversations = toInt(row.conversations);
  const rdv = toInt(row.rdv);
  const deals = toInt(row.deals);
  const dueFollowUps = toInt(row.due_follow_ups);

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
  const [today, week, month] = await Promise.all([
    getPersonalKpis(userId, 'today'),
    getPersonalKpis(userId, 'week'),
    getPersonalKpis(userId, 'month'),
  ]);
  return { today, week, month };
}
