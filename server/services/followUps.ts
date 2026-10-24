import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';

/**
 * RELANCES — DÉFINITION UNIQUE (Vague 2).
 *
 * Avant ce module, quatre requêtes répondaient à la même question avec quatre
 * réponses différentes :
 *   - le KPI `dueFollowUps` (`services/kpis.ts`) ;
 *   - la file de « Ma journée » (`utils/today.ts`) ;
 *   - `me.tracking.nextActions` (`services/kpis.ts`) ;
 *   - `GET /api/calls/due` + le badge de la barre latérale (`routes/calls.ts`).
 *
 * Elles ne s'accordaient ni sur le fuseau (`NOW()` vs fin de journée), ni sur
 * le périmètre (admin = toute l'équipe quelque part, soi-même ailleurs), ni sur
 * les prospects terminaux (un signé pouvait encore apparaître en relance).
 *
 * DÉFINITION RETENUE — une seule, documentée et renvoyée par l'API :
 *
 *   Une relance est due quand le DERNIER appel du prospect porte une prochaine
 *   action (`calls.next_step_at`) prévue au plus tard à la FIN DE LA JOURNÉE
 *   en Europe/Zurich, que le prospect est actif (ni archivé, ni fusionné) et
 *   que son affaire n'est ni signée ni perdue (étape contact et statut des
 *   affaires).
 *
 * Deux conséquences volontaires :
 *   1. « dernier appel » = le plus récent des appels QUI PORTE une date de
 *      relance. Un appel sans suite ne doit pas effacer une promesse encore
 *      ouverte ; en revanche, un nouvel appel qui programme une date remplace
 *      l'ancienne (sinon un rappel de trois semaines ressurgirait à chaque
 *      conversation).
 *   2. « aujourd'hui » est une partie de « dû » : une relance due à 14 h est
 *      due toute la journée, pas seulement après 14 h. Seul ce qui est
 *      antérieur à minuit (Zurich) est « en retard ».
 *
 * Les colonnes `calls.*` sont des `timestamp` naïfs écrits en UTC par
 * l'application. Les bornes Zurich sont donc converties en UTC naïf avant
 * comparaison (même précaution que `services/kpis.ts`), sinon la journée
 * dépendrait du fuseau de session PostgreSQL/PGlite.
 */

export const FOLLOW_UP_DEFINITION =
  'Relance due = prochaine action (calls.next_step_at) prévue au plus tard à la fin de la journée (Europe/Zurich), sur le dernier appel portant une promesse, avec un prospect actif dont l’affaire n’est ni signée, ni perdue, ni déjà convertie en rendez-vous (étape rdv_programme).';

/**
 * Étapes terminales pour une relance : le prospect n'a plus d'appel à recevoir.
 *
 * `rdv_programme` rejoint `signe` et `perdu` : le rendez-vous est la suite
 * attendue de la prospection, donc re-proposer un appel le jour même
 * contredirait l'action déjà obtenue. La même liste doit être appliquée par
 * « Aujourd'hui », `calls/due` et le filtre `dueToday` de la liste des
 * prospects — sinon les surfaces divergent à nouveau.
 */
export const TERMINAL_FOLLOW_UP_STAGES = ['signe', 'perdu', 'rdv_programme'] as const;

export interface FollowUpItem {
  /** Identifiant de l'appel porteur de la relance (contrat historique). */
  id: number;
  callId: number;
  contactId: number;
  /** Date du dernier appel — la « dernière prise de contact ». */
  lastCallAt: Date | string | null;
  /** Alias historique de `lastCallAt` (compat `/api/calls/due`). */
  callDate: Date | string | null;
  nextStep: string | null;
  nextStepAt: Date | string;
  businessName: string | null;
  city: string | null;
  phone: string | null;
  /** Étape du prospect, pour que la worklist dise où en est l'affaire. */
  stage: string | null;
  /** Vrai si l'échéance est antérieure à aujourd'hui (minuit Zurich). */
  overdue: boolean;
  /** Vrai si l'échéance tombe aujourd'hui (jour Zurich). */
  dueToday: boolean;
}

export interface FollowUpSummary {
  definition: string;
  /** Total dû : en retard + aujourd'hui (jamais plafonné par `items`). */
  total: number;
  overdue: number;
  today: number;
  /** Liste ordonnée par échéance croissante, puis par prospect. */
  items: FollowUpItem[];
}

export interface FollowUpSummaryOptions {
  /**
   * Nombre maximum d'éléments renvoyés. `0` ne charge aucune ligne (utile aux
   * KPI qui ne veulent que les compteurs). Les compteurs restent ceux de la
   * population complète.
   */
  limit?: number;
}

const toInt = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};

/** Minuit du jour Zurich, exprimé en timestamp naïf UTC. */
const startOfTodaySql = sql`(((date_trunc('day', now() AT TIME ZONE 'Europe/Zurich')) AT TIME ZONE 'Europe/Zurich') AT TIME ZONE 'UTC')`;
/** Minuit du lendemain Zurich, exprimé en timestamp naïf UTC. */
const endOfTodaySql = sql`((((date_trunc('day', now() AT TIME ZONE 'Europe/Zurich') + interval '1 day')) AT TIME ZONE 'Europe/Zurich') AT TIME ZONE 'UTC')`;

/**
 * CTE partagée par le compteur et la liste. Une seule définition de la
 * population : les deux requêtes ne peuvent pas diverger.
 */
function dueCte(userId: number) {
  return sql`
    WITH last_call AS (
      SELECT DISTINCT ON (c.contact_id)
        c.id, c.contact_id, c.date, c.next_step, c.next_step_at
      FROM calls c
      WHERE c.contact_id IS NOT NULL
        AND c.user_id = ${userId}
        -- Seuls les appels qui portent une promesse entrent dans la course :
        -- c'est le dernier de CEUX-LÀ qui fait foi (comportement historique
        -- verrouillé par les tests de /today et de /calls/due).
        AND c.next_step_at IS NOT NULL
      ORDER BY c.contact_id, c.date DESC, c.id DESC
    ),
    due AS (
      SELECT
        l.id,
        l.contact_id,
        l.date AS last_call_at,
        l.next_step,
        l.next_step_at,
        ct.business_name,
        ct.city,
        ct.phone,
        COALESCE(ct.stage, 'identifie') AS stage
      FROM last_call l
      JOIN contacts ct ON ct.id = l.contact_id
      WHERE l.next_step_at IS NOT NULL
        AND l.next_step_at <= ${endOfTodaySql}
        AND ct.archived_at IS NULL
        AND ct.merged_into IS NULL
        AND COALESCE(ct.stage, 'identifie') NOT IN (${sql.join(
          TERMINAL_FOLLOW_UP_STAGES.map((stage) => sql`${stage}`),
          sql`, `,
        )})
        AND NOT EXISTS (
          SELECT 1
          FROM deals d
          WHERE d.contact_id = ct.id
            AND d.status IN ('signe', 'perdu')
        )
    )
  `;
}

/**
 * Source unique des relances d'un utilisateur.
 *
 * Le périmètre est TOUJOURS `calls.user_id = userId`, admin compris : comme
 * `/api/me/*`, cet écran parle de « mes » relances. Les agrégats d'équipe
 * restent dans la supervision (`services/supervision.ts`).
 */
export async function getFollowUpSummary(
  userId: number,
  options: FollowUpSummaryOptions = {},
): Promise<FollowUpSummary> {
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error('userId invalide');
  }

  const limit = options.limit === undefined ? 500 : Math.max(0, Math.trunc(options.limit));

  const countsResult = await db.execute(sql`
    ${dueCte(userId)}
    SELECT
      count(*)::int AS total,
      count(*) FILTER (WHERE next_step_at < ${startOfTodaySql})::int AS overdue,
      count(*) FILTER (WHERE next_step_at >= ${startOfTodaySql})::int AS today
    FROM due
  `);

  const counts = ((countsResult as unknown as { rows?: any[] })?.rows?.[0] ?? {}) as any;
  const total = toInt(counts.total);
  const overdue = toInt(counts.overdue);
  const today = toInt(counts.today);

  if (limit === 0) {
    return { definition: FOLLOW_UP_DEFINITION, total, overdue, today, items: [] };
  }

  const itemsResult = await db.execute(sql`
    ${dueCte(userId)}
    SELECT
      id,
      contact_id AS "contactId",
      last_call_at AS "lastCallAt",
      next_step AS "nextStep",
      next_step_at AS "nextStepAt",
      business_name AS "businessName",
      city,
      phone,
      stage,
      (next_step_at < ${startOfTodaySql}) AS overdue,
      (next_step_at >= ${startOfTodaySql}) AS "dueToday"
    FROM due
    ORDER BY next_step_at ASC, contact_id ASC, id ASC
    LIMIT ${limit}
  `);

  const rows = ((itemsResult as unknown as { rows?: any[] })?.rows ?? []) as any[];

  const items: FollowUpItem[] = rows.map((row) => {
    const callId = Number(row.id);
    return {
      id: callId,
      callId,
      contactId: Number(row.contactId),
      lastCallAt: row.lastCallAt ?? null,
      callDate: row.lastCallAt ?? null,
      nextStep: row.nextStep ?? null,
      nextStepAt: row.nextStepAt,
      businessName: row.businessName ?? null,
      city: row.city ?? null,
      phone: row.phone ?? null,
      stage: row.stage ?? null,
      overdue: row.overdue === true,
      dueToday: row.dueToday === true,
    };
  });

  return { definition: FOLLOW_UP_DEFINITION, total, overdue, today, items };
}
