import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { callReviews } from '../db/schema/qa.js';
import { notify } from '../utils/events.js';

/**
 * COACHING 1.0 — revue des appels par les administrateurs.
 *
 * RÈGLE D'ISOLATION (source unique) :
 *   - un admin voit toutes les revues et tous les appels ;
 *   - un agent ne voit QUE ses propres revues publiées. Une revue brouillon
 *     ou celle d'un pair est indiscernable d'une revue inexistante : on répond
 *     404, jamais 403, pour ne pas révéler son existence.
 *
 * PÉRIODE : `from`/`to` sont inclusifs, jour local. Par défaut les 30 derniers
 * jours (aujourd'hui compris), plafonnés à 366 jours. La liste des appels et
 * les compteurs « à revoir » filtrent sur la DATE DE L'APPEL ; la liste des
 * revues et les compteurs de publication filtrent sur la DATE DE CRÉATION de
 * la revue. C'est volontaire : un feedback publié aujourd'hui doit apparaître
 * dans la boîte de l'agent même s'il concerne un appel plus ancien.
 *
 * NOTIFICATION : une seule par revue, à la PREMIÈRE publication. Le dedupeKey
 * `coaching:<id>:published` est la ceinture de sécurité en base ; le service
 * vérifie aussi la transition draft → published pour ne pas dépendre d'un
 * rejeu d'écriture.
 */

export const MAX_COACHING_DAYS = 366;
const MS_PER_DAY = 86_400_000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export type ReviewStatus = 'draft' | 'published';

export interface CoachingActor {
  userId: number;
  role: string;
}

export interface CoachingPeriod {
  from: string;
  to: string;
}

export interface CoachingCallReviewRef {
  id: number;
  score: number;
  status: ReviewStatus;
}

export interface CoachingCall {
  id: number;
  contactId: number | null;
  contactName: string | null;
  agentId: number | null;
  agentName: string | null;
  result: string;
  duration: number | null;
  notes: string | null;
  date: Date | string | null;
  campaignName: string | null;
  review: CoachingCallReviewRef | null;
}

export interface CoachingCallList {
  period: CoachingPeriod;
  calls: CoachingCall[];
}

export interface CoachingReview {
  id: number;
  callId: number;
  agentId: number | null;
  agentName: string | null;
  reviewerId: number | null;
  reviewerName: string | null;
  score: number;
  strengths: string | null;
  improvements: string | null;
  tags: string[];
  status: ReviewStatus;
  publishedAt: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  call: {
    id: number;
    date: Date | string | null;
    result: string;
    duration: number | null;
    /** `null` pour un agent : la note libre de l'appel ne sort pas de l'admin. */
    notes: string | null;
    contactId: number | null;
    contactName: string | null;
    campaignName: string | null;
  };
}

export interface CoachingReviewList {
  period: CoachingPeriod;
  reviews: CoachingReview[];
}

export interface CoachingAdminSummary {
  role: 'admin';
  period: CoachingPeriod;
  reviewedCalls: number;
  averageScore: number;
  drafts: number;
  published: number;
  pendingCalls: number;
}

export interface CoachingAgentSummary {
  role: 'agent';
  period: CoachingPeriod;
  publishedCount: number;
  averageScore: number;
  latestScore: number | null;
  latestPublishedAt: Date | string | null;
}

export type CoachingSummary = CoachingAdminSummary | CoachingAgentSummary;

export interface ReviewInput {
  callId: number;
  score: number;
  strengths?: string | null;
  improvements?: string | null;
  tags?: string[];
  publish?: boolean;
}

export interface ReviewUpdateInput {
  score?: number;
  strengths?: string | null;
  improvements?: string | null;
  tags?: string[];
  publish?: boolean;
}

export class CoachingError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, message: string, code: string) {
    super(message);
    this.name = 'CoachingError';
    this.status = status;
    this.code = code;
  }
}

function isAdmin(actor: CoachingActor): boolean {
  return actor.role === 'admin';
}

/** Admin ou manager : le routeur manager vérifie ensuite le périmètre agent. */
function canManageReviews(actor: CoachingActor): boolean {
  return isAdmin(actor) || actor.role === 'manager';
}

/* ------------------------------------------------------------------ *
 * Période
 * ------------------------------------------------------------------ */

function parseBound(value: unknown, endOfDay: boolean): Date | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw === '') return null;

  if (DATE_ONLY.test(raw)) {
    const [year, month, day] = raw.split('-').map(Number);
    const date = new Date(year, month - 1, day);
    if (Number.isNaN(date.getTime())) return null;
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
    if (endOfDay) date.setHours(23, 59, 59, 999);
    return date;
  }

  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

function toLocalISODate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export type ResolvedCoachingPeriod =
  | { ok: true; from: Date; to: Date }
  | { ok: false; error: string };

/**
 * Résout `?from=&to=`. Défaut : 30 derniers jours, aujourd'hui inclus.
 * Une borne invalide, un ordre inversé ou plus de 366 jours est une erreur 400 :
 * on ne renvoie jamais silencieusement une autre période que celle demandée.
 */
export function resolveCoachingPeriod(
  query: Record<string, unknown>,
  now = new Date(),
): ResolvedCoachingPeriod {
  const rawFrom = query.from;
  const rawTo = query.to;

  const from = rawFrom === undefined || rawFrom === ''
    ? new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29)
    : parseBound(rawFrom, false);
  if (!from) return { ok: false, error: 'from doit être une date ISO valide (YYYY-MM-DD)' };

  const to = rawTo === undefined || rawTo === ''
    ? new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)
    : parseBound(rawTo, true);
  if (!to) return { ok: false, error: 'to doit être une date ISO valide (YYYY-MM-DD)' };

  if (from.getTime() > to.getTime()) {
    return { ok: false, error: 'from doit être antérieur ou égal à to' };
  }

  const spanDays = (to.getTime() - from.getTime()) / MS_PER_DAY;
  if (spanDays > MAX_COACHING_DAYS) {
    return { ok: false, error: `La période ne peut pas dépasser ${MAX_COACHING_DAYS} jours` };
  }

  return { ok: true, from, to };
}

function toPeriod(from: Date, to: Date): CoachingPeriod {
  return { from: toLocalISODate(from), to: toLocalISODate(to) };
}

/* ------------------------------------------------------------------ *
 * Lignes SQL
 * ------------------------------------------------------------------ */

interface RawReviewRow {
  id: number | string;
  call_id: number | string;
  agent_id: number | string | null;
  agent_name: string | null;
  reviewer_id: number | string | null;
  reviewer_name: string | null;
  score: number | string;
  strengths: string | null;
  improvements: string | null;
  tags: string[] | null;
  status: string;
  published_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  call_date: Date | string | null;
  call_result: string;
  call_duration: number | string | null;
  call_notes: string | null;
  contact_id: number | string | null;
  contact_name: string | null;
  campaign_name: string | null;
}

interface RawCallRow {
  id: number | string;
  contact_id: number | string | null;
  contact_name: string | null;
  agent_id: number | string | null;
  agent_name: string | null;
  result: string;
  duration: number | string | null;
  notes: string | null;
  date: Date | string | null;
  campaign_name: string | null;
  review_id: number | string | null;
  review_score: number | string | null;
  review_status: string | null;
}

function rowsOf<T>(result: unknown): T[] {
  return ((result as unknown as { rows?: T[] })?.rows ?? []) as T[];
}

function intOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function mapReview(row: RawReviewRow, includeNotes: boolean): CoachingReview {
  return {
    id: intOrNull(row.id) ?? 0,
    callId: intOrNull(row.call_id) ?? 0,
    agentId: intOrNull(row.agent_id),
    agentName: row.agent_name ?? null,
    reviewerId: intOrNull(row.reviewer_id),
    reviewerName: row.reviewer_name ?? null,
    score: Number(row.score) || 0,
    strengths: row.strengths ?? null,
    improvements: row.improvements ?? null,
    tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
    status: row.status === 'published' ? 'published' : 'draft',
    publishedAt: row.published_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    call: {
      id: intOrNull(row.call_id) ?? 0,
      date: row.call_date ?? null,
      result: String(row.call_result ?? ''),
      duration: intOrNull(row.call_duration),
      notes: includeNotes ? (row.call_notes ?? null) : null,
      contactId: intOrNull(row.contact_id),
      contactName: row.contact_name ?? null,
      campaignName: row.campaign_name ?? null,
    },
  };
}

const REVIEW_SELECT = sql`
  cr.id,
  cr.call_id,
  cr.agent_id,
  agent.name AS agent_name,
  cr.reviewer_id,
  reviewer.name AS reviewer_name,
  cr.score,
  cr.strengths,
  cr.improvements,
  cr.tags,
  cr.status,
  cr.published_at,
  cr.created_at,
  cr.updated_at,
  ca.date AS call_date,
  ca.result AS call_result,
  ca.duration AS call_duration,
  ca.notes AS call_notes,
  ca.contact_id,
  ct.business_name AS contact_name,
  cmp.name AS campaign_name
`;

const REVIEW_JOINS = sql`
  FROM call_reviews cr
  JOIN calls ca ON ca.id = cr.call_id
  LEFT JOIN contacts ct ON ct.id = ca.contact_id
  LEFT JOIN campaigns cmp ON cmp.id = ca.campaign_id
  LEFT JOIN users agent ON agent.id = cr.agent_id
  LEFT JOIN users reviewer ON reviewer.id = cr.reviewer_id
`;

/* ------------------------------------------------------------------ *
 * Lectures
 * ------------------------------------------------------------------ */

/** Appels récents + revue éventuelle. Route ADMIN uniquement. */
export async function listRecentCalls(params: {
  from: Date;
  to: Date;
  agentId?: number | null;
  limit?: number;
}): Promise<CoachingCallList> {
  const limit = Math.min(100, Math.max(1, params.limit ?? 30));
  const agentId = params.agentId ?? null;
  // Comparaison par JOUR LOCAL, jamais par instant : `calls.date` est un
  // timestamp sans fuseau et le bind d'un `Date` JS dépendrait du fuseau du
  // process. Le contrat de l'API est une période de jours civils.
  const fromDate = toLocalISODate(params.from);
  const toDate = toLocalISODate(params.to);

  const result = await db.execute(sql`
    SELECT
      ca.id,
      ca.contact_id,
      ct.business_name AS contact_name,
      ca.user_id AS agent_id,
      u.name AS agent_name,
      ca.result,
      ca.duration,
      ca.notes,
      ca.date,
      cmp.name AS campaign_name,
      cr.id AS review_id,
      cr.score AS review_score,
      cr.status AS review_status
    FROM calls ca
    LEFT JOIN contacts ct ON ct.id = ca.contact_id
    LEFT JOIN users u ON u.id = ca.user_id
    LEFT JOIN campaigns cmp ON cmp.id = ca.campaign_id
    LEFT JOIN call_reviews cr ON cr.call_id = ca.id
    WHERE ca.date::date >= ${fromDate}::date
      AND ca.date::date <= ${toDate}::date
      AND (${agentId}::int IS NULL OR ca.user_id = ${agentId}::int)
    ORDER BY ca.date DESC, ca.id DESC
    LIMIT ${limit}
  `);

  const calls: CoachingCall[] = rowsOf<RawCallRow>(result).map((row) => ({
    id: intOrNull(row.id) ?? 0,
    contactId: intOrNull(row.contact_id),
    contactName: row.contact_name ?? null,
    agentId: intOrNull(row.agent_id),
    agentName: row.agent_name ?? null,
    result: String(row.result ?? ''),
    duration: intOrNull(row.duration),
    notes: row.notes ?? null,
    date: row.date ?? null,
    campaignName: row.campaign_name ?? null,
    review: row.review_id === null || row.review_id === undefined
      ? null
      : {
          id: intOrNull(row.review_id) ?? 0,
          score: Number(row.review_score) || 0,
          status: row.review_status === 'published' ? 'published' : 'draft',
        },
  }));

  return { period: toPeriod(params.from, params.to), calls };
}

/** Revues visibles par l'acteur (admin : toutes ; agent : les siennes publiées). */
export async function listReviews(params: {
  actor: CoachingActor;
  from: Date;
  to: Date;
  agentId?: number | null;
  status?: ReviewStatus | null;
}): Promise<CoachingReviewList> {
  const admin = isAdmin(params.actor);

  if (!admin && params.agentId !== undefined && params.agentId !== null && params.agentId !== params.actor.userId) {
    throw new CoachingError(403, 'Accès interdit', 'forbidden');
  }

  // Agent : le filtre `status` est ignoré — sa seule vue possible est
  // « publiées », et demander « draft » ne doit pas élargir le périmètre.
  const agentFilter = admin ? (params.agentId ?? null) : params.actor.userId;
  const statusFilter = admin ? (params.status ?? null) : 'published';
  const fromDate = toLocalISODate(params.from);
  const toDate = toLocalISODate(params.to);

  const result = await db.execute(sql`
    SELECT ${REVIEW_SELECT}
    ${REVIEW_JOINS}
    WHERE cr.created_at::date >= ${fromDate}::date
      AND cr.created_at::date <= ${toDate}::date
      AND (${agentFilter}::int IS NULL OR cr.agent_id = ${agentFilter}::int)
      AND (${statusFilter}::text IS NULL OR cr.status = ${statusFilter}::text)
    ORDER BY cr.created_at DESC, cr.id DESC
  `);

  return {
    period: toPeriod(params.from, params.to),
    reviews: rowsOf<RawReviewRow>(result).map((row) => mapReview(row, admin)),
  };
}

/** Une revue. Admin : n'importe laquelle. Agent : la sienne, publiée seulement. */
export async function getReview(actor: CoachingActor, id: number): Promise<CoachingReview> {
  const admin = canManageReviews(actor);

  const result = await db.execute(sql`
    SELECT ${REVIEW_SELECT}
    ${REVIEW_JOINS}
    WHERE cr.id = ${id}
      ${admin ? sql`` : sql`AND cr.agent_id = ${actor.userId} AND cr.status = 'published'`}
    LIMIT 1
  `);

  const row = rowsOf<RawReviewRow>(result)[0];
  if (!row) {
    throw new CoachingError(404, 'Revue introuvable', 'review_not_found');
  }
  return mapReview(row, admin);
}

/* ------------------------------------------------------------------ *
 * Écritures (admin)
 * ------------------------------------------------------------------ */

interface CallIdentity {
  id: number;
  agentId: number | null;
  contactName: string | null;
}

async function findCall(callId: number): Promise<CallIdentity | null> {
  const result = await db.execute(sql`
    SELECT ca.id, ca.user_id AS agent_id, ct.business_name AS contact_name
    FROM calls ca
    LEFT JOIN contacts ct ON ct.id = ca.contact_id
    WHERE ca.id = ${callId}
    LIMIT 1
  `);
  const row = rowsOf<{ id: number | string; agent_id: number | string | null; contact_name: string | null }>(result)[0];
  if (!row) return null;
  return {
    id: intOrNull(row.id) ?? callId,
    agentId: intOrNull(row.agent_id),
    contactName: row.contact_name ?? null,
  };
}

async function findReviewRowByCall(callId: number) {
  return (await db
    .select()
    .from(callReviews)
    .where(eq(callReviews.callId, callId))
    .limit(1))[0] ?? null;
}

async function notifyPublished(params: {
  reviewId: number;
  agentId: number | null;
  score: number;
  contactName: string | null;
}): Promise<void> {
  if (!params.agentId) return;
  const body = `Score ${params.score}/5${params.contactName ? ` — ${params.contactName}` : ''}`;
  await notify({
    userId: params.agentId,
    kind: 'coaching.review',
    severity: 'info',
    title: 'Nouveau feedback de coaching',
    body,
    link: '/coaching',
    dedupeKey: `coaching:${params.reviewId}:published`,
  });
}

/**
 * Crée OU met à jour la revue d'un appel (une seule par appel).
 *
 * `publish:true` publie immédiatement. La notification n'est envoyée que si la
 * revue n'était pas déjà publiée : un second enregistrement ne re-notifie pas.
 */
export async function upsertReview(
  actor: CoachingActor,
  input: ReviewInput,
): Promise<CoachingReview> {
  if (!canManageReviews(actor)) throw new CoachingError(403, 'Accès interdit', 'forbidden');

  const call = await findCall(input.callId);
  if (!call) throw new CoachingError(404, 'Appel introuvable', 'call_not_found');

  const existing = await findReviewRowByCall(input.callId);
  const alreadyPublished = existing?.status === 'published';
  const publish = input.publish === true;
  const status: ReviewStatus = alreadyPublished || publish ? 'published' : 'draft';
  const publishedAt = publish && !alreadyPublished
    ? new Date()
    : (existing?.publishedAt ?? null);

  const values = {
    callId: input.callId,
    agentId: call.agentId,
    reviewerId: actor.userId,
    score: input.score,
    strengths: input.strengths ?? null,
    improvements: input.improvements ?? null,
    tags: input.tags ?? [],
    status,
    publishedAt,
    updatedAt: new Date(),
  };

  const [row] = await db
    .insert(callReviews)
    .values(values)
    .onConflictDoUpdate({
      target: callReviews.callId,
      set: {
        // `agent_id` est réactualisé depuis l'appel : si l'appel a été
        // réattribué, la revue doit suivre l'agent réellement évalué.
        agentId: call.agentId,
        reviewerId: actor.userId,
        score: values.score,
        strengths: values.strengths,
        improvements: values.improvements,
        tags: values.tags,
        status: values.status,
        publishedAt: values.publishedAt,
        updatedAt: values.updatedAt,
      },
    })
    .returning();

  if (!alreadyPublished && status === 'published') {
    await notifyPublished({
      reviewId: row.id,
      agentId: call.agentId,
      score: row.score,
      contactName: call.contactName,
    });
  }

  return getReview(actor, row.id);
}

/** Met à jour une revue existante et/ou la publie. Admin uniquement. */
export async function updateReview(
  actor: CoachingActor,
  id: number,
  input: ReviewUpdateInput,
): Promise<CoachingReview> {
  if (!canManageReviews(actor)) throw new CoachingError(403, 'Accès interdit', 'forbidden');

  const existing = (await db
    .select()
    .from(callReviews)
    .where(eq(callReviews.id, id))
    .limit(1))[0] ?? null;
  if (!existing) throw new CoachingError(404, 'Revue introuvable', 'review_not_found');

  const alreadyPublished = existing.status === 'published';
  const publish = input.publish === true;
  const status: ReviewStatus = alreadyPublished || publish ? 'published' : 'draft';

  const patch: Partial<typeof callReviews.$inferInsert> = { updatedAt: new Date() };
  if (input.score !== undefined) patch.score = input.score;
  if (input.strengths !== undefined) patch.strengths = input.strengths;
  if (input.improvements !== undefined) patch.improvements = input.improvements;
  if (input.tags !== undefined) patch.tags = input.tags;
  patch.status = status;
  if (publish && !alreadyPublished) patch.publishedAt = new Date();
  else patch.publishedAt = existing.publishedAt;

  const [row] = await db
    .update(callReviews)
    .set(patch)
    .where(eq(callReviews.id, id))
    .returning();

  if (!alreadyPublished && status === 'published') {
    const call = row.agentId ? await findCall(row.callId) : null;
    await notifyPublished({
      reviewId: row.id,
      agentId: row.agentId,
      score: row.score,
      contactName: call?.contactName ?? null,
    });
  }

  return getReview(actor, row.id);
}

/* ------------------------------------------------------------------ *
 * Résumé
 * ------------------------------------------------------------------ */

export async function getSummary(
  actor: CoachingActor,
  from: Date,
  to: Date,
): Promise<CoachingSummary> {
  const fromDate = toLocalISODate(from);
  const toDate = toLocalISODate(to);

  if (isAdmin(actor)) {
    const result = await db.execute(sql`
      SELECT
        count(*) FILTER (WHERE cr.id IS NOT NULL)::int AS reviewed_calls,
        COALESCE(round(avg(cr.score) FILTER (WHERE cr.id IS NOT NULL), 2), 0)::float8 AS average_score,
        count(*) FILTER (WHERE cr.status = 'draft')::int AS drafts,
        count(*) FILTER (WHERE cr.status = 'published')::int AS published,
        count(*) FILTER (WHERE cr.id IS NULL)::int AS pending_calls
      FROM calls ca
      LEFT JOIN call_reviews cr ON cr.call_id = ca.id
      WHERE ca.date::date >= ${fromDate}::date
        AND ca.date::date <= ${toDate}::date
    `);
    const row = rowsOf<{
      reviewed_calls: number | string | null;
      average_score: number | string | null;
      drafts: number | string | null;
      published: number | string | null;
      pending_calls: number | string | null;
    }>(result)[0];

    return {
      role: 'admin',
      period: toPeriod(from, to),
      reviewedCalls: Number(row?.reviewed_calls ?? 0) || 0,
      averageScore: Number(row?.average_score ?? 0) || 0,
      drafts: Number(row?.drafts ?? 0) || 0,
      published: Number(row?.published ?? 0) || 0,
      pendingCalls: Number(row?.pending_calls ?? 0) || 0,
    };
  }

  const aggregate = await db.execute(sql`
    SELECT
      count(*)::int AS published_count,
      COALESCE(round(avg(cr.score), 2), 0)::float8 AS average_score
    FROM call_reviews cr
    WHERE cr.agent_id = ${actor.userId}
      AND cr.status = 'published'
      AND cr.created_at::date >= ${fromDate}::date
      AND cr.created_at::date <= ${toDate}::date
  `);
  const aggregateRow = rowsOf<{ published_count: number | string | null; average_score: number | string | null }>(aggregate)[0];

  const latest = await db
    .select({ score: callReviews.score, publishedAt: callReviews.publishedAt })
    .from(callReviews)
    .where(and(eq(callReviews.agentId, actor.userId), eq(callReviews.status, 'published')))
    .orderBy(desc(callReviews.createdAt))
    .limit(1);

  return {
    role: 'agent',
    period: toPeriod(from, to),
    publishedCount: Number(aggregateRow?.published_count ?? 0) || 0,
    averageScore: Number(aggregateRow?.average_score ?? 0) || 0,
    latestScore: latest[0]?.score ?? null,
    latestPublishedAt: latest[0]?.publishedAt ?? null,
  };
}
