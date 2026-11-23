import { and, asc, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  callReviews,
  calls,
  contacts,
  deals,
  departments,
  prospectingSessions,
  users,
} from '../db/schema.js';
import {
  assignContactOwner,
  syncQueueReservationsForContacts,
} from './ownership.js';
import {
  getTrainingStatuses,
  grantCertification,
  revokeCertification,
  type CertificationCapability,
  type TrainingMissingItem,
} from './training.js';
import {
  updateReview,
  upsertReview,
  type ReviewInput,
  type ReviewUpdateInput,
} from './coaching.js';
import { getProspectingSessionStats, STALE_SESSION_HOURS } from './prospectingSessions.js';

/**
 * ESPACE MANAGER (D15/P10).
 *
 * Un manager est scopé par département et, s'il est renseigné, par pays.
 *   - département + pays : INTERSECTION (ex. département « Ventes » en CH) ;
 *   - département + pays NULL : le département dans TOUS les pays (décision
 *     propriétaire) — c'est le cas « Tous les pays » de l'écran Comptes ;
 *   - pays seul (managers historiques sans département) : TOUT LE PAYS.
 *
 * Le département reste la borne obligatoire de tout NOUVEAU manager
 * (server/routes/auth.ts) : `country = NULL` n'est jamais un défaut
 * silencieux, seulement un choix explicite. L'API expose `scopeMode` et
 * `scopeWarning` pour que l'écran nomme le périmètre réel.
 *
 * Le manager peut :
 *   - voir les agents de son périmètre et leur certification ;
 *   - voir/réassigner les prospects de ces agents ;
 *   - accorder/révoquer une certification N1 avec motif ;
 *   - créer/publier une revue de coaching sur un appel de son périmètre.
 *
 * Il ne peut pas : valider un paiement, toucher aux paramètres globaux, voir
 * les autres départements/pays, ni utiliser les routes admin non scopées.
 */
export class ManagerScopeError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ManagerScopeError';
    this.status = status;
    this.code = code;
  }
}

export interface ManagerScope {
  managerId: number;
  departmentId: number | null;
  departmentName: string | null;
  /** NULL = tous les pays (uniquement possible avec un département). */
  country: string | null;
  /**
   * `department` = un département (dans son pays, ou tous les pays si
   * `country` est NULL) ; `country` = tous les départements d'un pays
   * (managers historiques sans département).
   */
  scopeMode: 'department' | 'country';
  /** Phrase prête à afficher quand le périmètre dépasse un département. */
  scopeWarning: string | null;
  agentIds: number[];
}

interface ManagerContext extends ManagerScope {
  agentRows: Array<{
    id: number;
    name: string;
    email: string;
    teamId: number | null;
    departmentId: number | null;
    country: string | null;
    disabledAt: Date | null;
  }>;
}

/**
 * Décrit le périmètre réel sans le masquer : un manager sans département est
 * explicitement « tout le pays », et un manager sans pays est explicitement
 * « tous les pays » — jamais un département ou un pays par défaut.
 */
function describeScope(
  departmentId: number | null,
  departmentName: string | null,
  country: string | null,
): { scopeMode: 'department' | 'country'; scopeWarning: string | null } {
  if (departmentId === null) {
    return {
      scopeMode: 'country',
      scopeWarning: country === null
        ? 'Aucun département ni pays : ce manager ne voit aucun commercial. Renseignez son département ou son pays.'
        : `Aucun département : le périmètre couvre TOUS les départements de ${country}.`,
    };
  }
  if (country === null) {
    return {
      scopeMode: 'department',
      scopeWarning: `Tous les pays : le périmètre couvre chaque pays, limité au département « ${departmentName ?? 'non renseigné'} ».`,
    };
  }
  return { scopeMode: 'department', scopeWarning: null };
}

async function getManagerContext(managerId: number): Promise<ManagerContext> {
  const [manager] = await db
    .select({
      id: users.id,
      role: users.role,
      disabledAt: users.disabledAt,
      departmentId: users.departmentId,
      country: users.country,
      departmentName: departments.name,
    })
    .from(users)
    .leftJoin(departments, eq(departments.id, users.departmentId))
    .where(eq(users.id, managerId))
    .limit(1);

  if (!manager || manager.role !== 'manager') {
    throw new ManagerScopeError(403, 'manager_only', 'Espace réservé aux managers');
  }
  if (manager.disabledAt) {
    throw new ManagerScopeError(403, 'manager_disabled', 'Compte manager désactivé');
  }

  const scopeConditions = [
    inArray(users.role, ['agent', 'demarcheur']),
    isNull(users.disabledAt),
  ];
  if (manager.departmentId !== null) {
    scopeConditions.push(eq(users.departmentId, manager.departmentId));
  }
  if (manager.country) {
    scopeConditions.push(eq(users.country, manager.country));
  }
  // Périmètre vide : un manager sans département NI pays ne voit personne.
  // Avant, l'absence de filtre signifiait « tous les départements de tous les
  // pays » — un manager historique voyait toute l'entreprise, alors que la
  // règle documentée est un cloisonnement département + pays.
  if (manager.departmentId === null && !manager.country) {
    scopeConditions.push(sql`false`);
  }

  const agentRows = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      teamId: users.teamId,
      departmentId: users.departmentId,
      country: users.country,
      disabledAt: users.disabledAt,
    })
    .from(users)
    .where(and(...scopeConditions))
    .orderBy(asc(users.name));

  return {
    managerId,
    departmentId: manager.departmentId ?? null,
    departmentName: manager.departmentName ?? null,
    country: manager.country ?? null,
    ...describeScope(
      manager.departmentId ?? null,
      manager.departmentName ?? null,
      manager.country ?? null,
    ),
    agentIds: agentRows.map((row) => row.id),
    agentRows,
  };
}

export async function getManagerScope(managerId: number): Promise<ManagerScope> {
  const context = await getManagerContext(managerId);
  return {
    managerId: context.managerId,
    departmentId: context.departmentId,
    departmentName: context.departmentName,
    country: context.country,
    scopeMode: context.scopeMode,
    scopeWarning: context.scopeWarning,
    agentIds: context.agentIds,
  };
}

export interface ManagerAgentView {
  id: number;
  name: string;
  email: string;
  departmentId: number | null;
  departmentName: string | null;
  country: string;
  teamId: number | null;
  certified: boolean;
  fullyCertified: boolean;
  canCall: boolean;
  /** Les quatre droits détenus : call, book_meeting, close_deal, view_amounts. */
  capabilities: CertificationCapability[];
  missing: TrainingMissingItem[];
}

export interface ManagerActiveSessionView {
  id: number;
  agentId: number;
  agentName: string;
  status: 'active' | 'paused';
  startedAt: string;
  objectiveCalls: number;
  objectiveRdv: number;
  calls: number;
  rdv: number;
}

export interface ManagerOverview {
  scope: {
    departmentId: number | null;
    departmentName: string | null;
    country: string | null;
    scopeMode: 'department' | 'country';
    scopeWarning: string | null;
    agentCount: number;
  };
  agents: ManagerAgentView[];
  activeSessions: ManagerActiveSessionView[];
  counts: { contacts: number; calls7d: number; signedDeals30d: number; certified: number; partial: number; blocked: number };
}

export async function getManagerOverview(managerId: number): Promise<ManagerOverview> {
  const context = await getManagerContext(managerId);
  const statuses = await getTrainingStatuses(context.agentIds);

  const agents: ManagerAgentView[] = context.agentRows.map((row) => {
    const status = statuses.get(row.id);
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      departmentId: row.departmentId,
      departmentName: context.departmentName,
      country: row.country ?? 'CH',
      teamId: row.teamId,
      certified: status?.certified === true,
      fullyCertified: status?.fullyCertified === true,
      canCall: status?.canCall === true,
      capabilities: status?.capabilities ?? [],
      missing: status?.missing ?? [],
    };
  });

  if (context.agentIds.length === 0) {
    return {
      scope: {
        departmentId: context.departmentId,
        departmentName: context.departmentName,
        country: context.country,
        scopeMode: context.scopeMode,
        scopeWarning: context.scopeWarning,
        agentCount: 0,
      },
      agents: [],
      activeSessions: [],
      counts: { contacts: 0, calls7d: 0, signedDeals30d: 0, certified: 0, partial: 0, blocked: 0 },
    };
  }

  const agentIds = context.agentIds;
  const sevenDaysAgo = new Date(Date.now() - 7 * 86_400_000);
  const thirtyDaysAgo = new Date(Date.now() - 30 * 86_400_000);

  const [contactCount] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(contacts)
    .where(and(inArray(contacts.assignedTo, agentIds), isNull(contacts.archivedAt)));
  const [callCount] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(calls)
    .where(and(inArray(calls.userId, agentIds), gte(calls.date, sevenDaysAgo)));
  const [signed] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(deals)
    .where(
      and(
        eq(deals.status, 'signe'),
        inArray(deals.assignedTo, agentIds),
        gte(deals.signedAt, thirtyDaysAgo),
      ),
    );

  const certified = agents.filter((agent) => agent.fullyCertified).length;
  // « Partielle » se juge sur les droits détenus, pas sur `certified` : une
  // certification limitée à `call` n'est pas complète mais n'est pas bloquée.
  const partial = agents.filter(
    (agent) => agent.capabilities.length > 0 && !agent.fullyCertified,
  ).length;
  const blocked = agents.filter((agent) => !agent.canCall).length;

  // Sessions de prospection ouvertes dans le périmètre. Les compteurs sont
  // calculés par le service de session, jamais par le navigateur du manager.
  const sessionRows = await db
    .select()
    .from(prospectingSessions)
    .where(
      and(
        inArray(prospectingSessions.userId, agentIds),
        inArray(prospectingSessions.status, ['active', 'paused']),
        gte(
          prospectingSessions.startedAt,
          new Date(Date.now() - STALE_SESSION_HOURS * 3_600_000),
        ),
      ),
    )
    .orderBy(desc(prospectingSessions.startedAt));
  const nameByAgent = new Map(context.agentRows.map((row) => [row.id, row.name]));
  const activeSessions: ManagerActiveSessionView[] = await Promise.all(
    sessionRows.map(async (session) => {
      const stats = await getProspectingSessionStats(session);
      return {
        id: session.id,
        agentId: session.userId,
        agentName: nameByAgent.get(session.userId) ?? `Agent #${session.userId}`,
        status: session.status as 'active' | 'paused',
        startedAt: session.startedAt.toISOString(),
        objectiveCalls: session.objectiveCalls,
        objectiveRdv: session.objectiveRdv,
        calls: stats.calls,
        rdv: stats.rdv,
      };
    }),
  );

  return {
    scope: {
      departmentId: context.departmentId,
      departmentName: context.departmentName,
      country: context.country,
      scopeMode: context.scopeMode,
      scopeWarning: context.scopeWarning,
      agentCount: agents.length,
    },
    agents,
    activeSessions,
    counts: {
      contacts: Number(contactCount?.n ?? 0),
      calls7d: Number(callCount?.n ?? 0),
      signedDeals30d: Number(signed?.n ?? 0),
      certified,
      partial,
      blocked,
    },
  };
}

export interface ManagerContactView {
  id: number;
  businessName: string;
  phone: string | null;
  city: string | null;
  country: string;
  stage: string | null;
  assignedTo: number | null;
  agentName: string | null;
}

export async function listManagerContacts(
  managerId: number,
  options: { search?: string; agentId?: number | null; limit?: number } = {},
): Promise<ManagerContactView[]> {
  const context = await getManagerContext(managerId);
  if (context.agentIds.length === 0) return [];
  if (options.agentId !== undefined && options.agentId !== null && !context.agentIds.includes(options.agentId)) {
    throw new ManagerScopeError(404, 'contact_not_found', 'Prospect introuvable');
  }
  const scopedIds = options.agentId ? [options.agentId] : context.agentIds;
  const search = options.search?.trim();
  const limit = Math.min(Math.max(Number(options.limit ?? 100) || 100, 1), 200);

  const contactConditions = [
    inArray(contacts.assignedTo, scopedIds),
    isNull(contacts.archivedAt),
  ];
  if (search) {
    contactConditions.push(
      sql`(${contacts.businessName} ILIKE ${`%${search}%`} OR ${contacts.city} ILIKE ${`%${search}%`} OR ${contacts.phone} ILIKE ${`%${search}%`})`,
    );
  }
  const rows = await db
    .select({
      id: contacts.id,
      businessName: contacts.businessName,
      phone: contacts.phone,
      city: contacts.city,
      country: contacts.country,
      stage: contacts.stage,
      assignedTo: contacts.assignedTo,
      agentName: users.name,
    })
    .from(contacts)
    .leftJoin(users, eq(users.id, contacts.assignedTo))
    .where(and(...contactConditions))
    .orderBy(asc(contacts.businessName))
    .limit(limit);

  return rows.map((row) => ({
    id: row.id,
    businessName: row.businessName,
    phone: row.phone ?? null,
    city: row.city ?? null,
    country: row.country ?? 'CH',
    stage: row.stage ?? null,
    assignedTo: row.assignedTo ?? null,
    agentName: row.agentName ?? null,
  }));
}

export async function reassignManagerContact(input: {
  managerId: number;
  contactId: number;
  toUserId: number | null;
}): Promise<{ contactId: number; fromUserId: number | null; toUserId: number | null; changed: boolean }> {
  const context = await getManagerContext(input.managerId);
  if (context.agentIds.length === 0) {
    throw new ManagerScopeError(404, 'contact_not_found', 'Prospect introuvable');
  }
  if (input.toUserId !== null && !context.agentIds.includes(input.toUserId)) {
    throw new ManagerScopeError(403, 'target_out_of_scope', 'Le destinataire est hors de votre périmètre');
  }

  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({ id: contacts.id, assignedTo: contacts.assignedTo })
      .from(contacts)
      .where(eq(contacts.id, input.contactId))
      .for('update');
    if (!current || current.assignedTo === null || !context.agentIds.includes(current.assignedTo)) {
      throw new ManagerScopeError(404, 'contact_not_found', 'Prospect introuvable');
    }

    const result = await assignContactOwner(tx, {
      contactId: input.contactId,
      toUserId: input.toUserId,
      assignedBy: input.managerId,
      reason: 'manager_reassign',
      moveDeals: true,
    });
    if (!result) {
      throw new ManagerScopeError(404, 'contact_not_found', 'Prospect introuvable');
    }
    await syncQueueReservationsForContacts(tx, [input.contactId], input.toUserId);
    return result;
  });
}

export interface ManagerCallView {
  id: number;
  contactId: number | null;
  contactName: string | null;
  agentId: number | null;
  agentName: string | null;
  result: string;
  duration: number | null;
  notes: string | null;
  date: string;
  reviewId: number | null;
  reviewStatus: string | null;
  /** Contenu de la revue existante, pour éditer sans écraser. */
  reviewScore: number | null;
  reviewStrengths: string | null;
  reviewImprovements: string | null;
  reviewTags: string[];
}

export async function listManagerCalls(
  managerId: number,
  options: { limit?: number; agentId?: number | null } = {},
): Promise<ManagerCallView[]> {
  const context = await getManagerContext(managerId);
  if (context.agentIds.length === 0) return [];
  if (options.agentId !== undefined && options.agentId !== null && !context.agentIds.includes(options.agentId)) {
    throw new ManagerScopeError(404, 'call_not_found', 'Appel introuvable');
  }
  const scopedIds = options.agentId ? [options.agentId] : context.agentIds;
  const limit = Math.min(Math.max(Number(options.limit ?? 50) || 50, 1), 100);
  const since = new Date(Date.now() - 30 * 86_400_000);

  const rows = await db
    .select({
      id: calls.id,
      contactId: calls.contactId,
      contactName: contacts.businessName,
      agentId: calls.userId,
      agentName: users.name,
      result: calls.result,
      duration: calls.duration,
      notes: calls.notes,
      date: calls.date,
      reviewId: callReviews.id,
      reviewStatus: callReviews.status,
      reviewScore: callReviews.score,
      reviewStrengths: callReviews.strengths,
      reviewImprovements: callReviews.improvements,
      reviewTags: callReviews.tags,
    })
    .from(calls)
    .leftJoin(contacts, eq(contacts.id, calls.contactId))
    .leftJoin(users, eq(users.id, calls.userId))
    .leftJoin(callReviews, eq(callReviews.callId, calls.id))
    .where(and(inArray(calls.userId, scopedIds), gte(calls.date, since)))
    .orderBy(desc(calls.date), desc(calls.id))
    .limit(limit);

  return rows.map((row) => ({
    id: row.id,
    contactId: row.contactId ?? null,
    contactName: row.contactName ?? null,
    agentId: row.agentId ?? null,
    agentName: row.agentName ?? null,
    result: row.result,
    duration: row.duration ?? null,
    notes: row.notes ?? null,
    date: row.date
      ? (row.date instanceof Date ? row.date.toISOString() : new Date(row.date).toISOString())
      : new Date().toISOString(),
    reviewId: row.reviewId ?? null,
    reviewStatus: row.reviewStatus ?? null,
    reviewScore: row.reviewScore ?? null,
    reviewStrengths: row.reviewStrengths ?? null,
    reviewImprovements: row.reviewImprovements ?? null,
    reviewTags: row.reviewTags ?? [],
  }));
}

export async function upsertManagerReview(
  managerId: number,
  input: ReviewInput,
): Promise<Awaited<ReturnType<typeof upsertReview>>> {
  const context = await getManagerContext(managerId);
  const [call] = await db
    .select({ userId: calls.userId })
    .from(calls)
    .where(eq(calls.id, input.callId))
    .limit(1);
  if (!call || call.userId === null || !context.agentIds.includes(call.userId)) {
    throw new ManagerScopeError(404, 'call_not_found', 'Appel introuvable');
  }
  // One review per call: the manager editor must update the existing one
  // rather than silently replace its score/notes with a fresh POST.
  const [existing] = await db
    .select({ id: callReviews.id })
    .from(callReviews)
    .where(eq(callReviews.callId, input.callId))
    .limit(1);
  if (existing) {
    throw new ManagerScopeError(
      409,
      'review_exists',
      'Une revue existe déjà pour cet appel : modifiez-la au lieu de la recréer.',
    );
  }
  return upsertReview({ userId: managerId, role: 'manager' }, input);
}

export async function updateManagerReview(
  managerId: number,
  reviewId: number,
  input: ReviewUpdateInput,
): Promise<Awaited<ReturnType<typeof updateReview>>> {
  const context = await getManagerContext(managerId);
  const [review] = await db
    .select({ agentId: callReviews.agentId })
    .from(callReviews)
    .where(eq(callReviews.id, reviewId))
    .limit(1);
  if (!review || review.agentId === null || !context.agentIds.includes(review.agentId)) {
    throw new ManagerScopeError(404, 'review_not_found', 'Revue introuvable');
  }
  return updateReview({ userId: managerId, role: 'manager' }, reviewId, input);
}

export async function grantManagerCertification(
  managerId: number,
  agentId: number,
  capabilities?: string[],
): Promise<Awaited<ReturnType<typeof grantCertification>>> {
  const context = await getManagerContext(managerId);
  if (!context.agentIds.includes(agentId)) {
    throw new ManagerScopeError(403, 'agent_out_of_scope', 'Cet agent est hors de votre périmètre');
  }
  return grantCertification(managerId, {
    userId: agentId,
    source: 'admin_override',
    capabilities: capabilities as any,
  });
}

export async function revokeManagerCertification(
  managerId: number,
  agentId: number,
  reason: string,
): Promise<Awaited<ReturnType<typeof revokeCertification>>> {
  const context = await getManagerContext(managerId);
  if (!context.agentIds.includes(agentId)) {
    throw new ManagerScopeError(403, 'agent_out_of_scope', 'Cet agent est hors de votre périmètre');
  }
  return revokeCertification(managerId, { userId: agentId, reason });
}
