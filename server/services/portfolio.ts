import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  callSessions,
  calls,
  contactAssignmentBatches,
  contacts,
  leaveRequests,
  trainingCertifications,
  users,
} from '../db/schema.js';
import { audit } from '../utils/audit.js';
import { notify, notifyAdmins } from '../utils/events.js';
import {
  businessDaysBetween,
  coverageRatio,
  leaveDayCount,
  PORTFOLIO_RULES,
} from './portfolioRules.js';
import {
  acquireContactAggregateLocksInTx,
} from './aggregateLock.js';
import { syncQueueReservationsForContacts } from './ownership.js';
import { moveDealsToContactOwner, recordContactAssignments } from '../utils/ownership.js';

/**
 * PORTEFEUILLES — lots à échéance, couverture et règles de rétention.
 *
 * Principe : pas de plafond dur. Un agent reçoit un LOT daté ; à l'échéance,
 * les fiches qu'il n'a pas travaillées retournent à la file, celles qu'il a
 * travaillées restent à lui.
 *
 * Une fiche est « travaillée » si elle a au moins un appel loggé depuis son
 * attribution, ou si elle a atteint un état terminal (signé / perdu). Un
 * numéro invalide ne compte ni comme travaillée ni dans le dénominateur : il
 * est retiré du lot par l'admin, pas sanctionné chez l'agent.
 */

export { PORTFOLIO_RULES, businessDaysBetween, leaveDayCount, coverageRatio };

type Executor = typeof db;

async function executeRows<T>(executor: Executor, query: SQL): Promise<T[]> {
  const result = (await executor.execute(query)) as { rows?: T[] } | T[];
  if (Array.isArray(result)) return result;
  return (result?.rows ?? []) as T[];
}

export interface PortfolioBatchView {
  id: string;
  dueAt: string | null;
  createdAt: string;
  closedAt: string | null;
  closedReason: string | null;
  total: number;
  worked: number;
  coverage: number;
}

export interface PortfolioSummary {
  userId: number;
  activeContacts: number;
  weeklyCalls: number;
  weeklyMinCalls: number;
  weeklyTargetCalls: number;
  onLeave: boolean;
  leave: { id: number; startDate: string; endDate: string } | null;
  lastActivityAt: string | null;
  batches: PortfolioBatchView[];
  risk: 'ok' | 'warning' | 'critical';
}

const VALID_CONTACT_SQL = sql`
  c.phone IS NOT NULL AND btrim(c.phone) <> ''
  AND COALESCE(c.dnc, 0) = 0
  AND c.archived_at IS NULL
  AND c.merged_into IS NULL
`;

const WORKED_SQL = sql`(
  c.stage IN ('signe', 'perdu')
  OR EXISTS (
    SELECT 1 FROM calls ca
    WHERE ca.contact_id = c.id
      AND (c.assigned_at IS NULL OR ca.date >= c.assigned_at)
  )
)`;

// ---------------------------------------------------------------------------
// LECTURE
// ---------------------------------------------------------------------------

export async function isOnLeave(userId: number, onDate = new Date()): Promise<boolean> {
  const rows = await executeRows<{ ok: number }>(
    db,
    sql`SELECT 1 AS ok FROM leave_requests
        WHERE user_id = ${userId}
          AND status = 'approved'
          AND ${onDate.toISOString().slice(0, 10)}::date BETWEEN start_date AND end_date
        LIMIT 1`,
  );
  return rows.length > 0;
}

export async function currentLeave(
  userId: number,
): Promise<{ id: number; startDate: string; endDate: string } | null> {
  const rows = await executeRows<{ id: number; start_date: string; end_date: string }>(
    db,
    sql`SELECT id, start_date::text AS start_date, end_date::text AS end_date
        FROM leave_requests
        WHERE user_id = ${userId}
          AND status = 'approved'
          AND CURRENT_DATE BETWEEN start_date AND end_date
        ORDER BY start_date DESC
        LIMIT 1`,
  );
  const row = rows[0];
  return row ? { id: row.id, startDate: row.start_date, endDate: row.end_date } : null;
}

export async function listBatchesForUser(userId: number): Promise<PortfolioBatchView[]> {
  const rows = await executeRows<{
    id: string;
    due_at: Date | null;
    created_at: Date;
    closed_at: Date | null;
    closed_reason: string | null;
    total: number;
    worked: number;
  }>(
    db,
    sql`SELECT b.id,
               b.due_at,
               b.created_at,
               b.closed_at,
               b.closed_reason,
               COUNT(c.id)::int AS total,
               COUNT(c.id) FILTER (WHERE ${WORKED_SQL})::int AS worked
        FROM contact_assignment_batches b
        JOIN contacts c ON c.portfolio_batch_id = b.id
        WHERE b.target_user_id = ${userId}
          AND ${VALID_CONTACT_SQL}
        GROUP BY b.id
        ORDER BY b.closed_at NULLS FIRST, b.created_at DESC`,
  );
  return rows.map((row) => {
    const total = Number(row.total ?? 0);
    const worked = Number(row.worked ?? 0);
    return {
      id: row.id,
      dueAt: row.due_at ? new Date(row.due_at).toISOString() : null,
      createdAt: new Date(row.created_at).toISOString(),
      closedAt: row.closed_at ? new Date(row.closed_at).toISOString() : null,
      closedReason: row.closed_reason,
      total,
      worked,
      coverage: coverageRatio(worked, total),
    };
  });
}

export async function getPortfolioSummary(userId: number): Promise<PortfolioSummary> {
  const [counts] = await executeRows<{ active: number; calls7d: number; last_call: string | null }>(
    db,
    sql`SELECT
          (SELECT COUNT(*)::int FROM contacts c
            WHERE c.assigned_to = ${userId} AND ${VALID_CONTACT_SQL}) AS active,
          (SELECT COUNT(*)::int FROM calls ca
            WHERE ca.user_id = ${userId} AND ca.date >= now() - interval '7 days') AS calls7d,
          (SELECT MAX(ca.date)::text FROM calls ca WHERE ca.user_id = ${userId}) AS last_call`,
  );

  const [presence] = await executeRows<{ last_seen: string | null }>(
    db,
    sql`SELECT MAX(updated_at)::text AS last_seen FROM rep_presence WHERE user_id = ${userId}`,
  );

  const leave = await currentLeave(userId);
  const batches = await listBatchesForUser(userId);
  const weeklyCalls = Number(counts?.calls7d ?? 0);
  const activeContacts = Number(counts?.active ?? 0);

  const lastActivity = [counts?.last_call, presence?.last_seen]
    .filter(Boolean)
    .map((value) => new Date(value as string).getTime())
    .sort((a, b) => b - a)[0];
  const lastActivityAt = lastActivity ? new Date(lastActivity).toISOString() : null;

  const open = batches.filter((batch) => !batch.closedAt && batch.dueAt);
  const dueSoon = open.some(
    (batch) => new Date(batch.dueAt as string).getTime() - Date.now() <= 3 * 86_400_000,
  );
  const underCovered = open.some((batch) => batch.coverage < PORTFOLIO_RULES.coverageTarget);
  // Grâce de 2 jours : un lot reçu aujourd'hui ne rend pas l'agent « critique »
  // le soir même. Sans cette borne, la carte contredirait le worker, qui
  // n'applique R2 qu'après deux jours.
  const oldestOpen = open.length
    ? Math.min(...open.map((batch) => new Date(batch.createdAt).getTime()))
    : null;
  const rhythmGraceOver = oldestOpen === null || Date.now() - oldestOpen >= 2 * 86_400_000;

  const risk: PortfolioSummary['risk'] =
    !leave && rhythmGraceOver && weeklyCalls < PORTFOLIO_RULES.weeklyMinCalls && activeContacts > 0
      ? 'critical'
      : dueSoon || underCovered
        ? 'warning'
        : 'ok';

  return {
    userId,
    activeContacts,
    weeklyCalls,
    weeklyMinCalls: PORTFOLIO_RULES.weeklyMinCalls,
    weeklyTargetCalls: PORTFOLIO_RULES.weeklyTargetCalls,
    onLeave: Boolean(leave),
    leave,
    lastActivityAt,
    batches,
    risk,
  };
}

export interface PortfolioAgentOverview extends PortfolioSummary {
  name: string;
  email: string;
  role: string;
}

export async function getPortfolioOverview(userIds: number[]): Promise<PortfolioAgentOverview[]> {
  if (userIds.length === 0) return [];
  const rows = await db
    .select({ id: users.id, name: users.name, email: users.email, role: users.role })
    .from(users)
    .where(inArray(users.id, userIds))
    .orderBy(users.name);

  const out: PortfolioAgentOverview[] = [];
  for (const row of rows) {
    const summary = await getPortfolioSummary(row.id);
    out.push({ ...summary, name: row.name, email: row.email, role: row.role });
  }
  return out;
}

// ---------------------------------------------------------------------------
// ÉCRITURE — libération de fiches
// ---------------------------------------------------------------------------

async function releaseContacts(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  contactIds: number[],
  reason: string,
): Promise<number> {
  const ids = [...new Set(contactIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return 0;

  await acquireContactAggregateLocksInTx(tx, ids);
  const before = await tx
    .select({ id: contacts.id, assignedTo: contacts.assignedTo })
    .from(contacts)
    .where(inArray(contacts.id, ids))
    .for('update');

  const moved = before.filter((row) => row.assignedTo !== null);
  if (moved.length === 0) return 0;
  const movedIds = moved.map((row) => row.id);

  await tx
    .update(contacts)
    .set({ assignedTo: null, portfolioBatchId: null, assignedAt: null, updatedAt: new Date() })
    .where(inArray(contacts.id, movedIds));

  await syncQueueReservationsForContacts(tx, movedIds, null);
  await recordContactAssignments(
    tx,
    moved.map((row) => ({
      contactId: row.id,
      fromUserId: row.assignedTo,
      toUserId: null,
      reason: 'portfolio_rule' as const,
    })),
    null,
  );
  await moveDealsToContactOwner(tx, movedIds, null);

  return movedIds.length;
}

async function unworkedContactIds(batchId: string): Promise<number[]> {
  const rows = await executeRows<{ id: number }>(
    db,
    sql`SELECT c.id
        FROM contacts c
        WHERE c.portfolio_batch_id = ${batchId}
          AND ${VALID_CONTACT_SQL}
          AND NOT ${WORKED_SQL}`,
  );
  return rows.map((row) => Number(row.id));
}

async function activeBatchIds(userId: number): Promise<string[]> {
  const rows = await executeRows<{ id: string }>(
    db,
    sql`SELECT id FROM contact_assignment_batches
        WHERE target_user_id = ${userId} AND closed_at IS NULL
        ORDER BY created_at`,
  );
  return rows.map((row) => row.id);
}

async function closeBatch(batchId: string, reason: string): Promise<void> {
  await db
    .update(contactAssignmentBatches)
    .set({ closedAt: new Date(), closedReason: reason })
    .where(eq(contactAssignmentBatches.id, batchId));
}

async function releaseUnworkedOfBatches(
  batchIds: string[],
  reason: string,
  closeBatches = true,
): Promise<{ batches: number; contacts: number }> {
  let released = 0;
  for (const batchId of batchIds) {
    const ids = await unworkedContactIds(batchId);
    if (ids.length > 0) {
      const count = await db.transaction((tx) => releaseContacts(tx, ids, reason));
      released += count;
    }
    if (closeBatches) await closeBatch(batchId, reason);
  }
  return { batches: batchIds.length, contacts: released };
}

// ---------------------------------------------------------------------------
// CRÉATION D'UN LOT
// ---------------------------------------------------------------------------

export interface PortfolioFilters {
  city?: string;
  activity?: string;
  stage?: string;
  hasSite?: string;
  reach?: boolean;
  search?: string;
  onlyUnassigned?: boolean;
}

export interface CreateBatchInput {
  actorId: number;
  targetUserId: number;
  contactIds?: number[];
  filters?: PortfolioFilters;
  dueInDays?: number;
  note?: string;
  limit?: number;
}

export interface CreateBatchResult {
  batchId: string;
  matched: number;
  changed: number;
  dueAt: string;
}

/**
 * Crée un lot et affecte ses fiches à un agent. Refuse toute cible qui n'est
 * pas un commercial : un manager ou un admin ne peut pas posséder un
 * portefeuille, car son écran Prospects est en lecture seule — la fiche
 * deviendrait inaccessible.
 */
export async function createPortfolioBatch(input: CreateBatchInput): Promise<CreateBatchResult> {
  const [target] = await db
    .select({ id: users.id, role: users.role, disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, input.targetUserId));
  if (!target) throw Object.assign(new Error('Agent inconnu'), { status: 400 });
  if (target.disabledAt) throw Object.assign(new Error('Ce compte est désactivé'), { status: 400 });
  if (!['agent', 'demarcheur', 'manager'].includes(target.role)) {
    throw Object.assign(new Error('Un lot ne peut être attribué qu’à un agent ou un manager'), { status: 400 });
  }

  const conditions: SQL[] = [
    isNull(contacts.archivedAt) as SQL,
    isNull(contacts.mergedInto) as SQL,
    sql`COALESCE(${contacts.dnc}, 0) = 0`,
  ];
  const filters = input.filters ?? {};
  if (input.contactIds?.length) {
    conditions.push(inArray(contacts.id, input.contactIds));
  } else {
    if (filters.city) conditions.push(sql`lower(${contacts.city}) = lower(${filters.city})` as SQL);
    if (filters.activity) conditions.push(sql`lower(${contacts.activity}) = lower(${filters.activity})` as SQL);
    if (filters.stage) conditions.push(sql`lower(${contacts.stage}) = lower(${filters.stage})` as SQL);
    if (filters.hasSite) conditions.push(sql`lower(${contacts.hasSite}) = lower(${filters.hasSite})` as SQL);
    if (filters.search) {
      const needle = `%${filters.search}%`;
      conditions.push(
        sql`(${contacts.businessName} ILIKE ${needle} OR ${contacts.contactName} ILIKE ${needle} OR ${contacts.city} ILIKE ${needle})` as SQL,
      );
    }
    if (filters.onlyUnassigned) conditions.push(isNull(contacts.assignedTo) as SQL);
    // Un lot par filtres ne doit contenir que des fiches appelables : sans
    // téléphone, la fiche ne peut jamais être « travaillée » et ferait baisser
    // la couverture sans qu'aucune action ne soit possible.
    if (filters.reach !== false) {
      conditions.push(sql`${contacts.phone} IS NOT NULL AND btrim(${contacts.phone}) <> ''` as SQL);
    }
    if (filters.reach === false) conditions.push(sql`(${contacts.phone} IS NULL OR btrim(${contacts.phone}) = '')` as SQL);
  }

  const candidates = await db
    .select({ id: contacts.id, assignedTo: contacts.assignedTo })
    .from(contacts)
    .where(and(...conditions))
    .limit(Math.min(Math.max(input.limit ?? 5000, 1), 5000));

  if (candidates.length === 0) {
    throw Object.assign(new Error('Aucun prospect ne correspond à ce lot'), { status: 400 });
  }

  const batchId = randomUUID();
  const dueAt = new Date(Date.now() + (input.dueInDays ?? PORTFOLIO_RULES.batchDays) * 86_400_000);
  const ids = candidates.map((row) => row.id);

  await db.transaction(async (tx) => {
    // Le lot est écrit AVANT les contacts : `contacts.portfolio_batch_id` est
    // une FK vers lui. `changed` est mis à jour après le calcul des mouvements.
    await tx.insert(contactAssignmentBatches).values({
      id: batchId,
      createdBy: input.actorId,
      targetUserId: target.id,
      filters: (input.filters ?? {}) as Record<string, unknown>,
      matched: candidates.length,
      changed: 0,
      dueAt,
      kind: 'batch',
      note: input.note ?? null,
    });

    await acquireContactAggregateLocksInTx(tx, ids);
    const before = await tx
      .select({ id: contacts.id, assignedTo: contacts.assignedTo })
      .from(contacts)
      .where(inArray(contacts.id, ids))
      .for('update');
    const previous = new Map(before.map((row) => [row.id, row.assignedTo]));

    const now = new Date();
    await tx
      .update(contacts)
      .set({ assignedTo: target.id, portfolioBatchId: batchId, assignedAt: now, updatedAt: now })
      .where(inArray(contacts.id, ids));

    await syncQueueReservationsForContacts(tx, ids, target.id);
    const changes = ids
      .map((id) => ({
        contactId: id,
        fromUserId: previous.get(id) ?? null,
        toUserId: target.id,
        reason: 'bulk_assign' as const,
      }))
      .filter((change) => change.fromUserId !== change.toUserId);
    await recordContactAssignments(tx, changes, input.actorId);
    await moveDealsToContactOwner(tx, ids, target.id);

    await tx
      .update(contactAssignmentBatches)
      .set({ changed: changes.length })
      .where(eq(contactAssignmentBatches.id, batchId));
  });

  await audit({
    entity: 'contact_assignment_batch',
    entityId: null,
    action: 'portfolio_batch_created',
    actorUserId: input.actorId,
    after: { batchId, targetUserId: target.id, matched: candidates.length, dueAt: dueAt.toISOString() },
  });

  return {
    batchId,
    matched: candidates.length,
    changed: candidates.length,
    dueAt: dueAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// CONGÉS
// ---------------------------------------------------------------------------

export async function requestLeave(input: {
  userId: number;
  startDate: string;
  endDate: string;
  reason?: string | null;
}): Promise<{ id: number }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(input.endDate)) {
    throw Object.assign(new Error('Dates invalides'), { status: 400 });
  }
  if (input.endDate < input.startDate) {
    throw Object.assign(new Error('La date de fin doit suivre la date de début'), { status: 400 });
  }
  const [row] = await db
    .insert(leaveRequests)
    .values({
      userId: input.userId,
      startDate: input.startDate,
      endDate: input.endDate,
      reason: input.reason ?? null,
    })
    .returning({ id: leaveRequests.id });
  return { id: row.id };
}

export async function decideLeave(input: {
  leaveId: number;
  decision: 'approved' | 'refused';
  actorId: number;
  note?: string | null;
}): Promise<{ extendedBatches: number }> {
  const [leave] = await db.select().from(leaveRequests).where(eq(leaveRequests.id, input.leaveId));
  if (!leave) throw Object.assign(new Error('Demande introuvable'), { status: 404 });
  if (leave.status !== 'pending') throw Object.assign(new Error('Demande déjà tranchée'), { status: 409 });

  await db
    .update(leaveRequests)
    .set({
      status: input.decision,
      decidedBy: input.actorId,
      decidedAt: new Date(),
      decisionNote: input.note ?? null,
    })
    .where(eq(leaveRequests.id, input.leaveId));

  let extended = 0;
  if (input.decision === 'approved') {
    const days = leaveDayCount(leave.startDate, leave.endDate);
    const rows = await db
      .update(contactAssignmentBatches)
      .set({ dueAt: sql`${contactAssignmentBatches.dueAt} + make_interval(days => ${days})` })
      .where(
        and(
          eq(contactAssignmentBatches.targetUserId, leave.userId),
          isNull(contactAssignmentBatches.closedAt),
          sql`${contactAssignmentBatches.dueAt} IS NOT NULL`,
        ),
      )
      .returning({ id: contactAssignmentBatches.id });
    extended = rows.length;
  }

  await audit({
    entity: 'leave_request',
    entityId: input.leaveId,
    action: input.decision === 'approved' ? 'leave_approved' : 'leave_refused',
    actorUserId: input.actorId,
    before: { status: leave.status },
    after: { status: input.decision, extendedBatches: extended },
  });

  await notify({
    userId: leave.userId,
    kind: 'leave_decision',
    title: input.decision === 'approved' ? 'Congé validé' : 'Congé refusé',
    body:
      input.decision === 'approved'
        ? `Du ${leave.startDate} au ${leave.endDate}. Tes compteurs sont gelés et l'échéance de ton lot repoussée de ${leaveDayCount(leave.startDate, leave.endDate)} jour(s).`
        : `Ta demande du ${leave.startDate} au ${leave.endDate} a été refusée.`,
    severity: input.decision === 'approved' ? 'info' : 'warn',
    link: '/regles-portefeuille',
    dedupeKey: `leave_${input.leaveId}_${input.decision}`,
  });

  return { extendedBatches: extended };
}

export async function cancelLeave(leaveId: number, userId: number): Promise<void> {
  const [leave] = await db.select().from(leaveRequests).where(eq(leaveRequests.id, leaveId));
  if (!leave || leave.userId !== userId) {
    throw Object.assign(new Error('Demande introuvable'), { status: 404 });
  }
  if (leave.status !== 'pending') {
    throw Object.assign(new Error('Seule une demande en attente peut être annulée'), { status: 409 });
  }
  // La contrainte SQL exige `(status = 'pending') = (decided_at IS NULL)` :
  // une annulation est une décision de l'auteur, elle doit donc être datée,
  // sinon l'UPDATE viole le CHECK.
  await db
    .update(leaveRequests)
    .set({ status: 'cancelled', decidedBy: userId, decidedAt: new Date() })
    .where(eq(leaveRequests.id, leaveId));
}

// ---------------------------------------------------------------------------
// MOTEUR DE RÈGLES
// ---------------------------------------------------------------------------

export interface RuleRunResult {
  rule: string;
  users: number;
  batches: number;
  contacts: number;
  /** Avertissements envoyés (préavis) — aucun retrait n'a eu lieu pour eux. */
  warned?: number;
}

/**
 * Date du dernier avertissement de préavis pour un agent et une règle.
 *
 * Le préavis est une promesse du document de règles : « toute reprise est
 * annoncée à J-2 ». Il ne pouvait pas être implémenté sans mémoire — la
 * notification est cette mémoire, et sa clé de déduplication empêche de la
 * répéter chaque heure.
 */
async function lastWarningAt(userId: number, rule: string): Promise<Date | null> {
  const rows = await executeRows<{ created_at: string | null }>(
    db,
    sql`SELECT created_at::text AS created_at
          FROM notifications
         WHERE user_id = ${userId}
           AND kind = 'portfolio_warning'
           AND dedupe_key LIKE ${`portfolio:warn:${rule}:%`}
         ORDER BY created_at DESC
         LIMIT 1`,
  );
  const raw = rows[0]?.created_at;
  return raw ? new Date(raw) : null;
}

async function latestCertification(userId: number): Promise<Date | null> {
  const [row] = await db
    .select({ issuedAt: trainingCertifications.issuedAt })
    .from(trainingCertifications)
    .where(and(eq(trainingCertifications.userId, userId), eq(trainingCertifications.status, 'active')))
    .orderBy(sql`${trainingCertifications.issuedAt} DESC`)
    .limit(1);
  return row?.issuedAt ? new Date(row.issuedAt) : null;
}

async function callsSince(userId: number, since: Date): Promise<number> {
  const [row] = await executeRows<{ count: number }>(
    db,
    sql`SELECT COUNT(*)::int AS count FROM calls
        WHERE user_id = ${userId} AND date >= ${since.toISOString()}`,
  );
  return Number(row?.count ?? 0);
}

async function lastActivityAt(userId: number): Promise<Date | null> {
  const [row] = await executeRows<{ last: string | null }>(
    db,
    sql`SELECT GREATEST(
          (SELECT MAX(date) FROM calls WHERE user_id = ${userId}),
          (SELECT MAX(updated_at) FROM rep_presence WHERE user_id = ${userId}),
          (SELECT MAX(started_at) FROM call_sessions WHERE user_id = ${userId})
        )::text AS last`,
  );
  return row?.last ? new Date(row.last) : null;
}

async function notifyPortfolio(opts: {
  userId: number;
  kind: string;
  title: string;
  body: string;
  link?: string;
  dedupeKey: string;
  severity?: 'info' | 'warn' | 'critical';
}): Promise<void> {
  await notify({ ...opts, link: opts.link ?? '/regles-portefeuille' });
}

/**
 * Exécute les règles R1, R2, R3, R4 et R5. Idempotent : une fiche déjà
 * libérée ne l'est pas deux fois, et les notifications portent une clé de
 * déduplication par utilisateur / règle / jour.
 */
export async function runPortfolioRules(now = new Date()): Promise<RuleRunResult[]> {
  const results: RuleRunResult[] = [];
  const dayKey = now.toISOString().slice(0, 10);

  // R5 — comptes désactivés : tout le portefeuille retourne à la file.
  {
    const rows = await executeRows<{ user_id: number }>(
      db,
      sql`SELECT DISTINCT assigned_to AS user_id FROM contacts
          WHERE assigned_to IS NOT NULL
            AND EXISTS (SELECT 1 FROM users u WHERE u.id = contacts.assigned_to AND u.disabled_at IS NOT NULL)`,
    );
    let batches = 0;
    let released = 0;
    for (const row of rows) {
      // R5 = départ : TOUT le portefeuille revient à la file, y compris les
      // fiches déjà travaillées et celles qui n'étaient rattachées à aucun lot.
      // Avant, seule la part non travaillée des lots actifs était libérée : le
      // reste restait sur un compte désactivé, invisible et inappelable.
      const ids = await activeBatchIds(row.user_id);
      const held = await executeRows<{ id: number }>(
        db,
        sql`SELECT id FROM contacts
             WHERE assigned_to = ${row.user_id} AND ${VALID_CONTACT_SQL}`,
      );
      const heldIds = held.map((contact) => Number(contact.id));
      if (heldIds.length > 0) {
        released += await db.transaction((tx) => releaseContacts(tx, heldIds, 'agent_disabled'));
      }
      for (const batchId of ids) await closeBatch(batchId, 'agent_disabled');
      batches += ids.length;
    }
    if (rows.length > 0) results.push({ rule: 'R5', users: rows.length, batches, contacts: released });
  }

  const agentRows = await executeRows<{ id: number; role: string; disabled_at: string | null }>(
    db,
    // « Commercial » couvre agent et manager (le manager peut détenir un lot) :
    // l'oublier ici rendait ses lots invisibles au moteur de règles.
    sql`SELECT id, role, disabled_at FROM users WHERE role IN ('agent', 'demarcheur', 'manager') ORDER BY id`,
  );

  for (const agent of agentRows) {
    if (agent.disabled_at) continue;
    if (await isOnLeave(agent.id)) continue;

    const batchIds = await activeBatchIds(agent.id);
    if (batchIds.length === 0) continue;

    const certifiedAt = await latestCertification(agent.id);

    // R1 — activation : 7 jours après la certification, 100 appels minimum.
    // La fenêtre de 14 jours évite qu'une certification ancienne fasse
    // déclencher R1 sur un lot reçu des mois plus tard.
    if (certifiedAt) {
      const activationEnds = new Date(certifiedAt.getTime() + PORTFOLIO_RULES.activationDays * 86_400_000);
      const activationWindowEnds = new Date(
        certifiedAt.getTime() + PORTFOLIO_RULES.activationWindowDays * 86_400_000,
      );
      if (now >= activationEnds && now <= activationWindowEnds) {
        const callCount = await callsSince(agent.id, certifiedAt);
        if (callCount < PORTFOLIO_RULES.activationMinCalls) {
          let batches = 0;
          let released = 0;
          for (const batchId of batchIds) {
            const ids = await unworkedContactIds(batchId);
            const all = await db
              .select({ id: contacts.id })
              .from(contacts)
              .where(eq(contacts.portfolioBatchId, batchId));
            const targets = [...new Set([...ids, ...all.map((row) => row.id)])];
            const count = targets.length
              ? await db.transaction((tx) => releaseContacts(tx, targets, 'portfolio_rule'))
              : 0;
            released += count;
            await closeBatch(batchId, 'activation_failed');
            batches += 1;
          }
          await notifyPortfolio({
            userId: agent.id,
            kind: 'portfolio_activation_failed',
            title: 'Ton lot est retourné à la file',
            body: `Moins de ${PORTFOLIO_RULES.activationMinCalls} appels dans les ${PORTFOLIO_RULES.activationDays} jours suivant ta certification. Ton manager et l'admin ont été prévenus.`,
            severity: 'critical',
            dedupeKey: `portfolio:R1:${agent.id}:${dayKey}`,
          });
          await notifyAdmins({
            kind: 'portfolio_activation_failed',
            title: 'Activation échouée',
            body: `Un agent n'a pas atteint ${PORTFOLIO_RULES.activationMinCalls} appels en ${PORTFOLIO_RULES.activationDays} jours. Son lot est retourné à la file.`,
            severity: 'warn',
            dedupeKey: `portfolio:R1:admin:${agent.id}:${dayKey}`,
          });
          results.push({ rule: 'R1', users: 1, batches, contacts: released });
          continue;
        }
      } else {
        // Préavis R1 : à partir de J+5 et avant l'échéance, si le seuil n'est
        // pas atteint, on avertit SANS rien retirer. C'est la promesse du
        // document (« J+5 : avertissement ») qui n'était pas implémentée.
        if (now < activationEnds) {
          const warnFrom = new Date(certifiedAt.getTime() + 5 * 86_400_000);
          if (now >= warnFrom) {
            const callCount = await callsSince(agent.id, certifiedAt);
            if (callCount < PORTFOLIO_RULES.activationMinCalls) {
              await notifyPortfolio({
                userId: agent.id,
                kind: 'portfolio_warning',
                title: 'Ton lot est en sursis',
                body: `${callCount} appels depuis ta certification. Sans ${PORTFOLIO_RULES.activationMinCalls} appels avant le ${activationEnds.toLocaleDateString('fr-CH')}, ton lot retournera à la file.`,
                severity: 'warn',
                dedupeKey: `portfolio:warn:R1:${agent.id}`,
              });
              results.push({ rule: 'R1-preavis', users: 1, batches: 0, contacts: 0, warned: 1 });
            }
          }
        }
        // Semaine d'activation en cours : R2 ne s'applique pas encore.
        continue;
      }
    }

    // R2 — rythme : 100 appels sur 7 jours glissants, et pas 5 jours ouvrés de silence.
    // Grâce de 2 jours après la création du lot : un agent qui reçoit ses fiches
    // aujourd'hui n'est pas « en retard » ce soir.
    const [oldest] = await executeRows<{ created_at: string | null }>(
      db,
      sql`SELECT MIN(created_at)::text AS created_at
          FROM contact_assignment_batches
          WHERE target_user_id = ${agent.id} AND closed_at IS NULL`,
    );
    const batchAgeDays = oldest?.created_at
      ? (now.getTime() - new Date(oldest.created_at).getTime()) / 86_400_000
      : 0;
    if (batchAgeDays >= 2) {
      const weekStart = new Date(now.getTime() - 7 * 86_400_000);
      const weeklyCalls = await callsSince(agent.id, weekStart);
      const last = (await lastActivityAt(agent.id)) ?? now;
      const silentBusinessDays = Math.max(0, businessDaysBetween(last, now) - 1);
      const belowRhythm = weeklyCalls < PORTFOLIO_RULES.weeklyMinCalls;
      const tooSilent = silentBusinessDays >= PORTFOLIO_RULES.silenceBusinessDays;

      if (belowRhythm || tooSilent) {
        // PRÉAVIS R2 — la reprise n'a lieu qu'après un avertissement de 48 h.
        // Avant, l'agent découvrait la perte en même temps qu'elle : la doc
        // promet « avertissement à J+5, exécution à J+0 ».
        const warnedAt = await lastWarningAt(agent.id, 'R2');
        const graceOver = warnedAt !== null
          && now.getTime() - warnedAt.getTime() >= 2 * 86_400_000;
        const weekBucket = Math.floor(now.getTime() / (7 * 86_400_000));
        if (!graceOver) {
          await notifyPortfolio({
            userId: agent.id,
            kind: 'portfolio_warning',
            title: 'Reprise de tes fiches dans 2 jours',
            body: tooSilent
              ? `Aucune activité depuis ${silentBusinessDays} jours ouvrés. Sans reprise, les fiches non travaillées retourneront à la file dans 2 jours.`
              : `${weeklyCalls} appels sur 7 jours, sous le minimum de ${PORTFOLIO_RULES.weeklyMinCalls}. Sans reprise, les fiches non travaillées retourneront à la file dans 2 jours.`,
            severity: 'warn',
            // Un avertissement par semaine : la clé porte la semaine, pas le
            // jour, sinon un nouvel envoi quotidien repousserait la grâce
            // indéfiniment.
            dedupeKey: `portfolio:warn:R2:${agent.id}:w${weekBucket}`,
          });
          results.push({ rule: 'R2-preavis', users: 1, batches: 0, contacts: 0, warned: 1 });
        } else {
          // R2 ne ferme PAS le lot : l'agent garde ce qu'il a travaillé et peut
          // continuer avec le reste. C'est R3 (échéance) qui clôt le lot.
          const { batches, contacts } = await releaseUnworkedOfBatches(batchIds, 'inactive', false);
          if (contacts > 0 || batches > 0) {
            await notifyPortfolio({
              userId: agent.id,
              kind: 'portfolio_rhythm',
              title: 'Fiches non travaillées retournées à la file',
              body: tooSilent
                ? `Aucune activité depuis ${silentBusinessDays} jours ouvrés. Les fiches non travaillées sont revenues à la file ; celles que tu as appelées restent à toi.`
                : `${weeklyCalls} appels sur 7 jours, sous le minimum de ${PORTFOLIO_RULES.weeklyMinCalls}. Les fiches non travaillées sont revenues à la file.`,
              severity: 'warn',
              dedupeKey: `portfolio:R2:${agent.id}:${dayKey}`,
            });
            results.push({ rule: 'R2', users: 1, batches, contacts });
          }
        }
      }
    }

    // Préavis R3 : à J-3 et à J-1, si la couverture est insuffisante, on
    // annonce le reliquat SANS rien retirer. C'est la promesse « J-3 et J-1 :
    // relance » du document, absente du moteur.
    const dueSoon = await executeRows<{ id: string; due_at: string; total: number; worked: number }>(
      db,
      sql`SELECT b.id, b.due_at::text AS due_at,
                 COUNT(c.id)::int AS total,
                 COUNT(c.id) FILTER (WHERE ${WORKED_SQL})::int AS worked
            FROM contact_assignment_batches b
            JOIN contacts c ON c.portfolio_batch_id = b.id AND ${VALID_CONTACT_SQL}
           WHERE b.target_user_id = ${agent.id}
             AND b.closed_at IS NULL
             AND b.due_at IS NOT NULL
             AND b.due_at > ${now.toISOString()}
             AND b.due_at <= ${new Date(now.getTime() + 3 * 86_400_000).toISOString()}
           GROUP BY b.id, b.due_at`,
    );
    for (const batch of dueSoon) {
      const total = Number(batch.total);
      const worked = Number(batch.worked);
      if (total === 0 || coverageRatio(worked, total) >= PORTFOLIO_RULES.coverageTarget) continue;
      const daysLeft = Math.max(
        1,
        Math.ceil((new Date(batch.due_at).getTime() - now.getTime()) / 86_400_000),
      );
      const bucket = daysLeft <= 1 ? 'J1' : 'J3';
      await notifyPortfolio({
        userId: agent.id,
        kind: 'portfolio_warning',
        title: `Il te reste ${total - worked} fiches à travailler`,
        body: `Échéance dans ${daysLeft} jour(s). Les fiches non appelées retourneront à la file ; celles que tu as travaillées restent à toi.`,
        severity: daysLeft <= 1 ? 'critical' : 'warn',
        dedupeKey: `portfolio:warn:R3:${agent.id}:${batch.id}:${bucket}`,
      });
      results.push({ rule: 'R3-preavis', users: 1, batches: 1, contacts: 0, warned: 1 });
    }

    // R3 — échéance du lot : 80 % de couverture à due_at.
    const due = await executeRows<{ id: string }>(
      db,
      sql`SELECT id FROM contact_assignment_batches
          WHERE target_user_id = ${agent.id}
            AND closed_at IS NULL
            AND due_at IS NOT NULL
            AND due_at <= ${now.toISOString()}`,
    );
    for (const batch of due) {
      const [row] = await executeRows<{
        total: number;
        worked: number;
      }>(
        db,
        sql`SELECT COUNT(c.id)::int AS total,
                   COUNT(c.id) FILTER (WHERE ${WORKED_SQL})::int AS worked
            FROM contacts c
            WHERE c.portfolio_batch_id = ${batch.id} AND ${VALID_CONTACT_SQL}`,
      );
      const total = Number(row?.total ?? 0);
      const worked = Number(row?.worked ?? 0);
      if (coverageRatio(worked, total) < PORTFOLIO_RULES.coverageTarget) {
        const ids = await unworkedContactIds(batch.id);
        const released = ids.length
          ? await db.transaction((tx) => releaseContacts(tx, ids, 'portfolio_rule'))
          : 0;
        await closeBatch(batch.id, 'coverage');
        await notifyPortfolio({
          userId: agent.id,
          kind: 'portfolio_due',
          title: 'Échéance de ton lot',
          body: `${worked}/${total} fiches travaillées. Les fiches restantes sont retournées à la file ; celles que tu as appelées restent à toi.`,
          severity: 'warn',
          dedupeKey: `portfolio:R3:${agent.id}:${batch.id}`,
        });
        results.push({ rule: 'R3', users: 1, batches: 1, contacts: released });
      } else {
        await closeBatch(batch.id, 'complete');
      }
    }

    // R4 — absence : 7 jours calendaires sans aucune activité, hors congé.
    const lastForAbsence = await lastActivityAt(agent.id);
    const absentCalendarDays = lastForAbsence
      ? (now.getTime() - lastForAbsence.getTime()) / 86_400_000
      : 0;
    if (absentCalendarDays >= 5 && absentCalendarDays < PORTFOLIO_RULES.absenceDays) {
      // Préavis R4 : le gel et l'alerte manager à J+5, avant la reprise à J+7.
      await notifyPortfolio({
        userId: agent.id,
        kind: 'portfolio_warning',
        title: 'Ton portefeuille est gelé',
        body: `Aucune connexion depuis ${Math.floor(absentCalendarDays)} jours. Ton lot sera repris dans ${Math.max(1, Math.ceil(PORTFOLIO_RULES.absenceDays - absentCalendarDays))} jour(s) si tu ne reprends pas. Un congé validé gèle ce compteur.`,
        severity: 'critical',
        dedupeKey: `portfolio:warn:R4:${agent.id}`,
      });
      await notifyAdmins({
        kind: 'portfolio_warning',
        title: 'Agent inactif — portefeuille gelé',
        body: `Un commercial n'a plus d'activité depuis ${Math.floor(absentCalendarDays)} jours. Son lot sera repris à ${PORTFOLIO_RULES.absenceDays} jours.`,
        severity: 'warn',
        dedupeKey: `portfolio:warn:R4:admin:${agent.id}`,
      });
      results.push({ rule: 'R4-preavis', users: 1, batches: 0, contacts: 0, warned: 1 });
    }
    if (absentCalendarDays >= PORTFOLIO_RULES.absenceDays) {
      // Filet de sécurité : si R2 n'a pas déjà tout libéré.
      const remaining = await activeBatchIds(agent.id);
      if (remaining.length > 0) {
        const { batches, contacts } = await releaseUnworkedOfBatches(remaining, 'inactive');
        if (contacts > 0) {
          results.push({ rule: 'R4', users: 1, batches, contacts });
        }
      }
    }
  }

  return results;
}

export interface PortfolioStats {
  threshold: number | null;
  minCalls: number;
  agents: Array<{ userId: number; name: string; calls: number; answered: number; rdv: number; rate: number }>;
  median: number;
  quartile: number;
}

/**
 * R6 — observation seule. Aucun coaching n'est déclenché tant que l'admin
 * n'a pas fixé de seuil. On expose la distribution pour qu'il puisse le faire
 * sur des données réelles.
 */
export async function getQualityDistribution(): Promise<PortfolioStats> {
  const rows = await executeRows<{
    user_id: number;
    name: string;
    calls: number;
    answered: number;
    rdv: number;
  }>(
    db,
    sql`SELECT u.id AS user_id,
               u.name,
               COUNT(ca.id)::int AS calls,
               COUNT(ca.id) FILTER (
                 WHERE ca.result IN ('interesse', 'pas_interesse', 'refus', 'a_rappeler', 'rdv_obtenu')
               )::int AS answered,
               COUNT(ca.id) FILTER (WHERE ca.result = 'rdv_obtenu')::int AS rdv
        FROM users u
        LEFT JOIN calls ca ON ca.user_id = u.id AND ca.date >= now() - interval '30 days'
        WHERE u.role IN ('agent', 'demarcheur') AND u.disabled_at IS NULL
        GROUP BY u.id, u.name
        HAVING COUNT(ca.id) >= 20
        ORDER BY u.name`,
  );

  const agents = rows.map((row) => ({
    userId: Number(row.user_id),
    name: row.name,
    calls: Number(row.calls),
    answered: Number(row.answered),
    rdv: Number(row.rdv),
    rate: Number(row.answered) > 0 ? Number(row.rdv) / Number(row.answered) : 0,
  }));

  const rates = agents.map((agent) => agent.rate).sort((a, b) => a - b);
  const median = rates.length ? rates[Math.floor(rates.length / 2)] : 0;
  const quartile = rates.length ? rates[Math.floor(rates.length / 4)] : 0;

  return { threshold: null, minCalls: 20, agents, median, quartile };
}

// ---------------------------------------------------------------------------
// HISTORIQUE DES LOTS — lecture seule
// ---------------------------------------------------------------------------

export interface AssignmentBatchHistoryItem {
  id: string;
  /** `batch` = lot de portefeuille daté ; `withdrawal` = retrait motivé ; `assignment` = lot historique sans échéance. */
  kind: string;
  note: string | null;
  matched: number;
  changed: number;
  createdAt: string;
  dueAt: string | null;
  closedAt: string | null;
  closedReason: string | null;
  undoneAt: string | null;
  target: { id: number; name: string; email: string } | null;
  createdBy: { id: number; name: string } | null;
}

/**
 * Les derniers lots, tous types confondus, du plus récent au plus ancien.
 *
 * C'est la mémoire que l'écran d'attribution n'avait pas : `due_at`,
 * `closed_at`/`closed_reason`, `undone_at` et `note` étaient écrits sans
 * qu'aucune surface ne les lise. Un admin ne pouvait donc pas répondre à
 * « qu'ai-je attribué cette semaine, et qu'est-ce qui est revenu ».
 */
export async function listAssignmentBatches(limit = 50): Promise<AssignmentBatchHistoryItem[]> {
  const borne = Math.min(Math.max(Number.isFinite(limit) ? Math.trunc(limit) : 50, 1), 200);
  const rows = await executeRows<{
    id: string; kind: string; note: string | null; matched: number; changed: number;
    created_at: string | Date; due_at: string | Date | null; closed_at: string | Date | null;
    closed_reason: string | null; undone_at: string | Date | null;
    target_id: number | null; target_name: string | null; target_email: string | null;
    creator_id: number | null; creator_name: string | null;
  }>(
    db,
    sql`SELECT b.id, b.kind, b.note, b.matched, b.changed,
               b.created_at, b.due_at, b.closed_at, b.closed_reason, b.undone_at,
               t.id AS target_id, t.name AS target_name, t.email AS target_email,
               c.id AS creator_id, c.name AS creator_name
          FROM contact_assignment_batches b
          LEFT JOIN users t ON t.id = b.target_user_id
          LEFT JOIN users c ON c.id = b.created_by
         ORDER BY b.created_at DESC
         LIMIT ${borne}`,
  );

  const iso = (value: string | Date | null): string | null => {
    if (value === null || value === undefined) return null;
    const date = value instanceof Date ? value : new Date(String(value));
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  };

  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    note: row.note,
    matched: Number(row.matched),
    changed: Number(row.changed),
    createdAt: iso(row.created_at) as string,
    dueAt: iso(row.due_at),
    closedAt: iso(row.closed_at),
    closedReason: row.closed_reason,
    undoneAt: iso(row.undone_at),
    target: row.target_id === null
      ? null
      : { id: Number(row.target_id), name: row.target_name ?? '', email: row.target_email ?? '' },
    createdBy: row.creator_id === null
      ? null
      : { id: Number(row.creator_id), name: row.creator_name ?? '' },
  }));
}
