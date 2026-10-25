import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { zurichDayStartSql, zurichMonthStartSql } from '../utils/zurichTime.js';

/**
 * SUPERVISION LIVE DE L'ÉQUIPE (P2).
 *
 * L'écran « En direct » doit répondre à trois questions en une seule lecture
 * serveur : qui est là, sur quoi travaille chaque rep MAINTENANT, et combien
 * il a produit aujourd'hui. Les données sont réparties entre `rep_presence`,
 * `call_sessions`, `queue_claims`, `calls`, `deals` et `activity_events`.
 *
 * INTERDICTION DU N+1 : la fiche de présence, l'appel actif et la prise en
 * charge active de CHAQUE membre sont lus par UNE requête à jointures
 * latérales, pas par trois requêtes par utilisateur. Les agrégats du jour
 * restent des `GROUP BY` globaux, comme la route historique.
 *
 * Les champs historiques (`status`, `callsToday`, `rdvToday`, `dealsOpen`,
 * `openAmount`, `dealsSigned`, `revenue`, `overdue`, `lastActivityAt`) sont
 * conservés à l'identique : `AdminLivePage` et d'éventuels consommateurs
 * externes ne cassent pas. Les blocs `presence`, `currentCall`,
 * `currentQueue`, `conversionRate` et `dueFollowUps` sont ADDITIFS.
 */

export const AGENT_ROLES = ['agent', 'demarcheur'] as const;

/** Une présence déclarée n'est fiable que quelques minutes. */
export const PRESENCE_STALE_MS = 5 * 60_000;
// Sans ligne `rep_presence`, une activité des 30 dernières minutes vaut
// « en ligne » (intervalle évalué par PostgreSQL, cf. requête plus bas).

export type SupervisionPresenceStatus = 'online' | 'pause' | 'off';

export interface SupervisionPresence {
  status: SupervisionPresenceStatus;
  note: string | null;
  since: string | null;
  updatedAt: string | null;
  /** Vrai si la déclaration n'a pas été rafraîchie depuis plus de 5 minutes. */
  stale: boolean;
}

export interface SupervisionCurrentCall {
  id: number;
  state: string;
  contactId: number;
  contactName: string | null;
  queueItemId: number | null;
  campaignId: number | null;
  campaignName: string | null;
  startedAt: string | null;
  connectedAt: string | null;
  disposition: string | null;
}

export interface SupervisionCurrentQueue {
  itemId: number;
  contactId: number;
  contactName: string | null;
  campaignId: number | null;
  campaignName: string | null;
  claimedAt: string;
  expiresAt: string;
}

export interface TeamLiveMember {
  userId: number;
  name: string;
  email: string;
  /** Statut historique dérivé de la dernière activité (compatibilité). */
  status: 'actif' | 'inactif' | 'hors ligne';
  lastActivityAt: string | null;
  callsToday: number;
  rdvToday: number;
  conversionRate: number;
  dealsOpen: number;
  openAmount: number;
  dealsSigned: number;
  revenue: number;
  /** Alias historique de `dueFollowUps`. */
  overdue: number;
  dueFollowUps: number;
  presence: SupervisionPresence;
  currentCall: SupervisionCurrentCall | null;
  currentQueue: SupervisionCurrentQueue | null;
}

export interface TeamLiveSnapshot {
  members: TeamLiveMember[];
  generatedAt: string;
}

type Executor = { execute(query: Parameters<typeof db.execute>[0]): Promise<unknown> };

/** `db.execute` rend `{ rows }` (node-postgres) ou un tableau (PGlite). */
async function executeRows<T>(executor: Executor, query: Parameters<typeof db.execute>[0]): Promise<T[]> {
  const result = (await executor.execute(query)) as { rows?: T[] } | T[];
  if (Array.isArray(result)) return result;
  return (result?.rows ?? []) as T[];
}

function toMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  const ms = date.getTime();
  return Number.isNaN(ms) ? null : ms;
}

function toIso(value: unknown): string | null {
  const ms = toMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

function normalizePresenceStatus(value: unknown): SupervisionPresenceStatus {
  return value === 'online' || value === 'pause' || value === 'off' ? value : 'off';
}

interface LiveRow {
  user_id: number;
  name: string;
  email: string;
  presence_status: string | null;
  presence_note: string | null;
  presence_since: unknown;
  presence_updated_at: unknown;
  presence_stale: boolean | null;
  call_id: number | null;
  call_state: string | null;
  call_contact_id: number | null;
  call_contact_name: string | null;
  call_queue_item_id: number | null;
  call_campaign_id: number | null;
  call_campaign_name: string | null;
  call_started_at: unknown;
  call_connected_at: unknown;
  call_disposition: string | null;
  claim_item_id: number | null;
  claim_contact_id: number | null;
  claim_contact_name: string | null;
  claim_campaign_id: number | null;
  claim_campaign_name: string | null;
  claim_claimed_at: unknown;
  claim_expires_at: unknown;
}

/**
 * Instantané complet de l'équipe.
 *
 * Une seule requête par préoccupation, toutes en parallèle :
 *   1. roster + présence + appel actif + claim actif (LATERAL, une passe) ;
 *   2. appels/RDV du jour ;
 *   3. deals du mois ;
 *   4. dernière activité ;
 *   5. relances échues (dernière suite promise par prospect).
 */
export async function getTeamLive(now: Date = new Date()): Promise<TeamLiveSnapshot> {
  const nowMs = now.getTime();
  // « Aujourd'hui » et « ce mois » sont les jours/mois civils Europe/Zurich,
  // convertis en UTC naïf pour les colonnes `timestamp` (convention unique
  // documentée dans `utils/zurichTime.ts`). Un simple `date_trunc('day',
  // now())` dépendrait du fuseau de session PostgreSQL et ferait glisser le
  // compteur autour de minuit.
  const dayStart = zurichDayStartSql;
  const monthStart = zurichMonthStartSql;
  // La borne de péremption est un PARAMÈTRE JS, pas `now()` :
  // `rep_presence.updated_at` est écrit par l'application (`new Date()`), donc
  // dans le fuseau du process, alors que `now()` est l'horloge de la base.
  // Comparer les deux colonnes directement décale la péremption dès que les
  // deux fuseaux diffèrent (PGlite en test, base UTC en production). Le même
  // `Date` sérialisé des deux côtés rend la comparaison cohérente partout.
  const staleBefore = new Date(nowMs - PRESENCE_STALE_MS);

  const [liveAgg, callsAgg, dealsAgg, lastActivity, overdueAgg] = await Promise.all([
    executeRows<LiveRow>(
      db,
      sql`
        SELECT u.id AS user_id,
               u.name,
               u.email,
               p.status AS presence_status,
               p.note AS presence_note,
               p.since AS presence_since,
               p.updated_at AS presence_updated_at,
               (p.updated_at < ${staleBefore}) AS presence_stale,
               cs.id AS call_id,
               cs.state AS call_state,
               cs.contact_id AS call_contact_id,
               COALESCE(cc.contact_name, cc.business_name) AS call_contact_name,
               cs.queue_item_id AS call_queue_item_id,
               cs.campaign_id AS call_campaign_id,
               ccamp.name AS call_campaign_name,
               cs.started_at AS call_started_at,
               cs.connected_at AS call_connected_at,
               cs.disposition AS call_disposition,
               qc.queue_item_id AS claim_item_id,
               qi.contact_id AS claim_contact_id,
               COALESCE(qcontact.contact_name, qcontact.business_name) AS claim_contact_name,
               qi.campaign_id AS claim_campaign_id,
               qcamp.name AS claim_campaign_name,
               qc.claimed_at AS claim_claimed_at,
               qc.expires_at AS claim_expires_at
          FROM users u
          LEFT JOIN rep_presence p ON p.user_id = u.id
          LEFT JOIN LATERAL (
            SELECT s.*
              FROM call_sessions s
             WHERE s.user_id = u.id
               AND s.state IN ('dialing', 'in_call', 'wrap_up')
             ORDER BY COALESCE(s.connected_at, s.started_at, s.created_at) DESC, s.id DESC
             LIMIT 1
          ) cs ON TRUE
          LEFT JOIN contacts cc ON cc.id = cs.contact_id
          LEFT JOIN campaigns ccamp ON ccamp.id = cs.campaign_id
          LEFT JOIN LATERAL (
            SELECT c.*
              FROM queue_claims c
             WHERE c.user_id = u.id
               AND c.released_at IS NULL
               AND c.expires_at > now()
             ORDER BY c.claimed_at DESC, c.id DESC
             LIMIT 1
          ) qc ON TRUE
          LEFT JOIN queue_items qi ON qi.id = qc.queue_item_id
          LEFT JOIN contacts qcontact ON qcontact.id = qi.contact_id
          LEFT JOIN campaigns qcamp ON qcamp.id = qi.campaign_id
         WHERE u.role IN ('agent', 'demarcheur')
         ORDER BY u.name
      `,
    ),
    executeRows<{ user_id: number; calls_today: number; rdv_today: number }>(
      db,
      sql`
        SELECT user_id,
               count(*) FILTER (WHERE date >= ${dayStart})::int AS calls_today,
               count(*) FILTER (WHERE date >= ${dayStart} AND result = 'rdv_obtenu')::int AS rdv_today
          FROM calls WHERE date >= ${dayStart} GROUP BY user_id
      `,
    ),
    executeRows<{
      assigned_to: number;
      deals_open: number;
      open_amount: string | number;
      deals_signed: number;
      revenue: string | number;
    }>(
      db,
      sql`
        SELECT assigned_to,
               count(*) FILTER (WHERE status = 'en_cours')::int AS deals_open,
               COALESCE(sum(amount) FILTER (WHERE status = 'en_cours'), 0) AS open_amount,
               count(*) FILTER (WHERE status = 'signe' AND signed_at >= ${monthStart})::int AS deals_signed,
               COALESCE(sum(amount) FILTER (WHERE status = 'signe' AND signed_at >= ${monthStart}), 0) AS revenue
          FROM deals GROUP BY assigned_to
      `,
    ),
    executeRows<{ actor_user_id: number; last_at: unknown; recent: boolean }>(
      db,
      sql`
        SELECT actor_user_id,
               max(created_at) AS last_at,
               (max(created_at) >= now() - interval '30 minutes') AS recent
          FROM activity_events GROUP BY actor_user_id
      `,
    ),
    executeRows<{ assigned_to: number; n: number }>(
      db,
      sql`
        WITH last_call AS (
          SELECT DISTINCT ON (contact_id) contact_id, next_step_at
            FROM calls WHERE next_step_at IS NOT NULL
            ORDER BY contact_id, date DESC
        )
        SELECT c.assigned_to, count(*)::int AS n
          FROM last_call l
          JOIN contacts c ON c.id = l.contact_id
         WHERE l.next_step_at < ${now} AND c.archived_at IS NULL
         GROUP BY c.assigned_to
      `,
    ),
  ]);

  const callsBy = new Map(callsAgg.map((r) => [r.user_id, r]));
  const dealsBy = new Map(dealsAgg.map((r) => [r.assigned_to, r]));
  const lastBy = new Map(lastActivity.map((r) => [r.actor_user_id, r]));
  const dueBy = new Map(overdueAgg.map((r) => [r.assigned_to, r.n]));

  const members: TeamLiveMember[] = liveAgg.map((row) => {
    const last = lastBy.get(row.user_id);
    const lastAtMs = toMs(last?.last_at);
    const minutesSinceActivity = lastAtMs === null ? Infinity : (nowMs - lastAtMs) / 60_000;
    const legacyStatus: TeamLiveMember['status'] =
      minutesSinceActivity <= 30 ? 'actif' : minutesSinceActivity <= 24 * 60 ? 'inactif' : 'hors ligne';

    // Présence déclarée d'abord ; à défaut, une activité des 30 dernières
    // minutes vaut « en ligne ». `stale` ne s'applique qu'à une déclaration
    // (ou à une déduction) vieille de plus de 5 minutes.
    const hasDeclaredPresence = row.presence_status !== null && row.presence_updated_at !== null;
    const presenceUpdatedMs = toMs(row.presence_updated_at);
    let presence: SupervisionPresence;
    if (hasDeclaredPresence) {
      presence = {
        status: normalizePresenceStatus(row.presence_status),
        note: row.presence_note ?? null,
        since: toIso(row.presence_since),
        updatedAt: toIso(row.presence_updated_at),
        // Comparaison faite par PostgreSQL contre une borne calculée en JS
        // (cf. `staleBefore`) : elle reste juste que le driver relise les
        // TIMESTAMP dans le fuseau du process ou en UTC.
        stale: row.presence_stale ?? (presenceUpdatedMs === null || nowMs - presenceUpdatedMs > PRESENCE_STALE_MS),
      };
    } else {
      const online = last?.recent === true;
      presence = {
        status: online ? 'online' : 'off',
        note: null,
        since: toIso(lastAtMs),
        updatedAt: toIso(lastAtMs),
        stale: !online,
      };
    }

    const callsToday = Number(callsBy.get(row.user_id)?.calls_today ?? 0);
    const rdvToday = Number(callsBy.get(row.user_id)?.rdv_today ?? 0);
    const dueFollowUps = Number(dueBy.get(row.user_id) ?? 0);

    return {
      userId: row.user_id,
      name: row.name,
      email: row.email,
      status: legacyStatus,
      lastActivityAt: toIso(lastAtMs),
      callsToday,
      rdvToday,
      conversionRate: callsToday > 0 ? Math.min(1, Math.max(0, rdvToday / callsToday)) : 0,
      dealsOpen: Number(dealsBy.get(row.user_id)?.deals_open ?? 0),
      openAmount: Number(dealsBy.get(row.user_id)?.open_amount ?? 0),
      dealsSigned: Number(dealsBy.get(row.user_id)?.deals_signed ?? 0),
      revenue: Number(dealsBy.get(row.user_id)?.revenue ?? 0),
      overdue: dueFollowUps,
      dueFollowUps,
      presence,
      currentCall:
        row.call_id !== null && row.call_state !== null
          ? {
              id: row.call_id,
              state: row.call_state,
              contactId: Number(row.call_contact_id),
              contactName: row.call_contact_name ?? null,
              queueItemId: row.call_queue_item_id === null ? null : Number(row.call_queue_item_id),
              campaignId: row.call_campaign_id === null ? null : Number(row.call_campaign_id),
              campaignName: row.call_campaign_name ?? null,
              startedAt: toIso(row.call_started_at),
              connectedAt: toIso(row.call_connected_at),
              disposition: row.call_disposition ?? null,
            }
          : null,
      currentQueue:
        row.claim_item_id !== null && row.claim_contact_id !== null
          ? {
              itemId: Number(row.claim_item_id),
              contactId: Number(row.claim_contact_id),
              contactName: row.claim_contact_name ?? null,
              campaignId: row.claim_campaign_id === null ? null : Number(row.claim_campaign_id),
              campaignName: row.claim_campaign_name ?? null,
              claimedAt: toIso(row.claim_claimed_at) ?? new Date(nowMs).toISOString(),
              expiresAt: toIso(row.claim_expires_at) ?? new Date(nowMs).toISOString(),
            }
          : null,
    };
  });

  members.sort((a, b) => b.callsToday - a.callsToday || a.name.localeCompare(b.name));
  return { members, generatedAt: new Date(nowMs).toISOString() };
}
