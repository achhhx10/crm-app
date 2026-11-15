import { and, asc, desc, eq, gte, inArray, isNull, lte, notInArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  agentQuotas,
  assignmentRules,
  auditLog,
  callSessions,
  calls,
  campaigns,
  contacts,
  queueClaims,
  queueItems,
  queueItemTransitions,
  trainingLanguageQualifications,
  users,
  type AgentQuota,
  type AssignmentRule,
  type Campaign,
  type QueueClaim,
  type QueueItem,
} from '../db/schema.js';
import { emitEvent, notify, type EventKind } from '../utils/events.js';
import { zurichDayStartSql } from '../utils/zurichTime.js';
import { assignContactOwner, reserveQueueItemForAgent } from './ownership.js';
import {
  acquireContactAggregateLocksInTx,
  lockAgentQuotaInTx,
  lockContactAggregates,
  tryAcquireContactAggregateLocksInTx,
} from './aggregateLock.js';
import {
  QUEUE_ITEM_STATES,
  allowedQueueItemEvents,
  findQueueItemTransition,
  isTerminalQueueItemState,
  type QueueItemEvent,
  type QueueItemState,
} from '../domain/queue.machine.js';
import {
  CAMPAIGN_STATES,
  allowedCampaignEvents,
  findCampaignTransitionTo,
  isCampaignInitialState,
  isCampaignState,
  type CampaignState,
} from '../domain/campaign.machine.js';
import {
  appendCallSessionTransition,
  appendQueueItemTransition,
  auditQueueItemEvent,
} from './stateJournal.js';
import type { CallSessionState } from '../domain/call.machine.js';

/**
 * FILE DE TRAVAIL SERVEUR (P1.1)
 *
 * Le produit : l'admin fournit des prospects, les agents appellent depuis leur
 * propre téléphone. La file vit donc ENTIÈREMENT côté serveur ; le client ne
 * décide jamais quel prospect il reçoit. Deux agents ne doivent JAMAIS recevoir
 * la même fiche.
 *
 * COMMENT L'ATOMICITÉ EST GARANTIE (deux verrous indépendants) :
 *   1. `SELECT … FOR UPDATE SKIP LOCKED` sur `queue_items` : deux transactions
 *      concurrentes sautent la ligne que l'autre a déjà verrouillée. C'est le
 *      mécanisme qui rend `GET /api/queue/next` sûr sous charge.
 *   2. `queue_claims_one_active` (index unique partiel `WHERE released_at IS
 *      NULL`) : même si le code oubliait un jour le verrou, la base refuserait
 *      le second claim actif. C'est la garantie de dernier recours, testée
 *      explicitement (tests/queue/queue.service.test.ts).
 *
 * PGlite (tests) est un PostgreSQL mono-connexion : il ne peut pas exécuter
 * deux transactions en parallèle, donc les tests prouvent (a) que deux agents
 * successifs reçoivent des fiches différentes, (b) que la base refuse un second
 * claim actif. La concurrence réelle est couverte par le couple
 * SKIP LOCKED + index unique, que PGlite sait exécuter (vérifié).
 *
 * QUOTAS : les plafonds sont appliqués DANS la requête de sélection (sous-
 * requêtes corrélées), pas dans une lecture préalable : une lecture puis un
 * claim laisserait une fenêtre où un agent dépasse son quota. Un quota de
 * campagne prime sur le quota global (`campaign_id IS NULL`). NULL = illimité.
 */

export const QUEUE_ITEM_STATUSES = QUEUE_ITEM_STATES;
/**
 * Statuts de campagne : la liste vient de la machine (`campaign.machine.ts`).
 * Aucun `status` libre n'est accepté par l'API ; le service valide chaque
 * valeur et chaque transition contre la matrice.
 */
export const CAMPAIGN_STATUSES = CAMPAIGN_STATES;
export const ASSIGNMENT_STRATEGIES = ['round_robin', 'scoring', 'manual'] as const;

export type QueueItemStatus = QueueItemState;
export type CampaignStatus = CampaignState;
export type AssignmentStrategy = (typeof ASSIGNMENT_STRATEGIES)[number];

/** 15 minutes : assez pour un appel + notes, assez court pour récupérer un abandon. */
export const DEFAULT_CLAIM_TTL_SECONDS = 900;
/**
 * Marge de sécurité entre l'échéance du CLAIM et celle de la SESSION.
 *
 * Le claim doit survivre à la session : sinon une fin d'appel arrive après
 * l'expiration du claim et la complétion est refusée (409) alors que l'agent
 * travaille encore. Le balayage refuse aussi d'expirer un claim couvert par une
 * session active non expirée, mais cette marge reste la première barrière.
 */
export const CLAIM_SESSION_SAFETY_MARGIN_SECONDS = 300;
/** Plafond "aucune limite" passé aux sous-requêtes SQL (jamais atteignable). */
const UNLIMITED = 2_000_000_000;

/** Détails structurés d'un refus : l'UI peut resynchroniser son état. */
export interface StateErrorDetails {
  current?: string | null;
  allowedEvents?: readonly string[];
  /** Action de reprise suggérée (`claim`, `resume`…). */
  recovery?: string | null;
  /** Session active qui bloque une libération / réaffectation. */
  sessionId?: number | null;
}

/** Erreur métier avec statut HTTP : les routes la traduisent sans deviner. */
export class QueueError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: StateErrorDetails = {},
  ) {
    super(message);
    this.name = 'QueueError';
  }
}

export interface ScoringConfig {
  baseline?: number;
  ratingWeight?: number;
  reviewsWeight?: number;
  ageWeight?: number;
  ageCapDays?: number;
  attemptPenalty?: number;
  sourceWeights?: Record<string, number>;
  dueBoost?: number;
}

export const DEFAULT_SCORING_CONFIG: Required<Omit<ScoringConfig, 'sourceWeights'>> & {
  sourceWeights: Record<string, number>;
} = {
  baseline: 0,
  ratingWeight: 2,
  reviewsWeight: 0.5,
  ageWeight: 0.02,
  ageCapDays: 365,
  attemptPenalty: 4,
  sourceWeights: { google_maps: 0, referral: 2, manuel: 1, site_web: 1 },
  dueBoost: 5,
};

/**
 * Score de priorité d'un prospect dans une campagne.
 *
 * Volontairement simple et explicable à un commercial :
 *   note Google × poids  +  avis (log)  +  ancienneté  −  tentatives  +  source
 * `attempts` est passé séparément : le contact ne le porte pas, c'est l'item de
 * file qui l'accumule. Un score plus haut passe devant.
 */
export function computePriorityScore(
  contact: {
    googleRating?: number | null;
    googleReviews?: number | null;
    source?: string | null;
    createdAt?: Date | string | null;
  },
  options: { attempts?: number; config?: ScoringConfig | null; now?: Date } = {},
): number {
  const cfg = { ...DEFAULT_SCORING_CONFIG, ...(options.config ?? {}) };
  const rating = Number(contact.googleRating ?? 0) || 0;
  const reviews = Math.log10(Math.max(0, Number(contact.googleReviews ?? 0)) + 1);
  const created = contact.createdAt ? new Date(contact.createdAt).getTime() : NaN;
  const nowMs = (options.now ?? new Date()).getTime();
  const ageDays = Number.isFinite(created) ? Math.max(0, (nowMs - created) / 86_400_000) : 0;
  const cappedAge = Math.min(ageDays, Math.max(0, cfg.ageCapDays));
  const attempts = Math.max(0, Number(options.attempts ?? 0));
  const sourceWeight = cfg.sourceWeights[String(contact.source ?? '')] ?? 0;

  const score =
    cfg.baseline +
    rating * cfg.ratingWeight +
    reviews * cfg.reviewsWeight +
    cappedAge * cfg.ageWeight -
    attempts * cfg.attemptPenalty +
    sourceWeight;

  return Math.round(score * 100) / 100;
}

// ---------------------------------------------------------------------------
// Petites aides d'exécution (compatibles node-postgres ET PGlite)
// ---------------------------------------------------------------------------

interface Executor {
  execute(query: SQL): Promise<unknown>;
}

/**
 * `db.execute` renvoie `{ rows }` avec les deux drivers, mais PGlite a déjà
 * renvoyé un tableau dans certaines versions. On accepte les deux pour que le
 * service ne dépende pas du driver.
 */
async function executeRows<T>(executor: Executor, query: SQL): Promise<T[]> {
  const result = (await executor.execute(query)) as { rows?: T[] } | T[];
  if (Array.isArray(result)) return result;
  return (result?.rows ?? []) as T[];
}

/**
 * Prend le verrou d'agrégat du prospect AVANT de verrouiller une ligne de
 * l'agrégat de file. La lecture du `contact_id` est volontairement SANS
 * verrou : elle ne sert qu'à choisir la clé du verrou consultatif. C'est ce
 * verrou, et non l'ordre des `FOR UPDATE`, qui sérialise tous les chemins.
 */
async function lockQueueItemAggregateInTx(tx: Executor, itemId: number): Promise<void> {
  const [row] = await executeRows<{ contact_id: number }>(
    tx,
    sql`SELECT contact_id AS contact_id FROM queue_items WHERE id = ${itemId} LIMIT 1`,
  );
  if (row) await acquireContactAggregateLocksInTx(tx, row.contact_id);
}

/**
 * Écrit le compte rendu factuel d'une session terminée par un chemin SYSTÈME
 * (réaffectation forcée, expiration). Sans cette écriture, le rapport de
 * l'agent était perdu : sa session était close et `/end` répondait ensuite
 * `session_already_ended`.
 *
 * La clé d'idempotence est celle du service d'appel (`session:<id>` quand le
 * client n'a pas fourni de `clientRef`) : un rejeu ou une clôture ultérieure ne
 * crée pas un second appel.
 */
export async function recordSessionCallInTx(
  tx: any,
  session: {
    id: number;
    clientRef: string | null;
    contactId: number;
    userId: number | null;
    queueItemId: number | null;
    campaignId: number | null;
    startedAt: Date | string | null;
    connectedAt: Date | string | null;
  },
  options: {
    result?: string;
    notes: string;
    endedAt: Date;
    durationSeconds?: number;
  },
): Promise<boolean> {
  const clientRef = session.clientRef ?? `session:${session.id}`;
  const [existing] = await executeRows<{ id: number }>(
    tx,
    sql`SELECT id FROM calls WHERE client_ref = ${clientRef} LIMIT 1`,
  );
  if (existing) return false;

  const [attemptRow] = await executeRows<{ count: number }>(
    tx,
    sql`SELECT COUNT(*)::int AS count FROM calls WHERE contact_id = ${session.contactId}`,
  );
  const durationSeconds =
    options.durationSeconds ??
    (session.connectedAt
      ? Math.max(
          0,
          Math.floor(
            (options.endedAt.getTime() - new Date(session.connectedAt).getTime()) / 1_000,
          ),
        )
      : 0);
  const startedAt = session.startedAt ? new Date(session.startedAt) : options.endedAt;

  const inserted = await tx
    .insert(calls)
    .values({
      clientRef,
      contactId: session.contactId,
      userId: session.userId,
      date: startedAt,
      duration: durationSeconds,
      result: options.result ?? 'pas_decroche',
      notes: options.notes,
      queueItemId: session.queueItemId,
      campaignId: session.campaignId,
      direction: 'outbound',
      attemptNo: Number(attemptRow?.count ?? 0) + 1,
    })
    // L'index de `calls.client_ref` est PARTIEL : le WHERE est requis pour que
    // PostgreSQL puisse l'inférer (même précaution que `services/calls.ts`).
    .onConflictDoNothing({ target: calls.clientRef, where: sql`${calls.clientRef} is not null` })
    .returning({ id: calls.id });
  return inserted.length > 0;
}

/**
 * Compteur `maxConcurrent` : claims actifs + sessions actives qui ne sont PAS
 * couvertes par un claim actif, dédupliquées par item de file.
 *
 * Sans la seconde moitié, un appel direct au portefeuille (session sans item,
 * donc sans claim) ne consommait aucun jeton de concurrence : un agent à
 * `maxConcurrent = 1` pouvait ouvrir plusieurs appels directs en parallèle.
 */
function activeWorkCountSql(userId: number): SQL {
  return sql`(
    (SELECT COUNT(*)::int
       FROM queue_claims qc
      WHERE qc.user_id = ${userId}
        AND qc.released_at IS NULL
        AND qc.expires_at > NOW())
    +
    (SELECT COUNT(DISTINCT cs.queue_item_id)::int
            + COUNT(*) FILTER (WHERE cs.queue_item_id IS NULL)::int
       FROM call_sessions cs
      WHERE cs.user_id = ${userId}
        AND cs.state IN ('dialing', 'in_call')
        AND (
          cs.queue_item_id IS NULL
          OR NOT EXISTS (
               SELECT 1 FROM queue_claims qc2
                WHERE qc2.queue_item_id = cs.queue_item_id
                  AND qc2.released_at IS NULL
                  AND qc2.expires_at > NOW()
             )
        ))
  )`;
}

interface QueueUser {
  id: number;
  name: string;
  email: string;
  role: string;
  teamId: number | null;
  disabledAt: Date | null;
}

async function loadUser(executor: Executor, userId: number): Promise<QueueUser | null> {
  const [row] = await executeRows<QueueUser>(
    executor,
    sql`SELECT id, name, email, role, team_id AS "teamId", disabled_at AS "disabledAt"
          FROM users WHERE id = ${userId} LIMIT 1`,
  );
  return row ?? null;
}

function isAdminRole(role: string | undefined | null): boolean {
  return role === 'admin';
}

function isAgentRole(role: string | undefined | null): boolean {
  return role === 'agent' || role === 'demarcheur';
}

async function getCampaignRow(campaignId: number): Promise<Campaign | null> {
  const [row] = await db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
  return row ?? null;
}

export async function getCampaign(campaignId: number): Promise<Campaign> {
  const row = await getCampaignRow(campaignId);
  if (!row) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
  return row;
}

async function getRule(campaignId: number): Promise<AssignmentRule | null> {
  const [row] = await db.select().from(assignmentRules).where(eq(assignmentRules.campaignId, campaignId)).limit(1);
  return row ?? null;
}

/** Stratégie effective d'une campagne ; `round_robin` si aucune règle. */
export async function getCampaignStrategy(campaignId: number): Promise<AssignmentStrategy> {
  const rule = await getRule(campaignId);
  const strategy = (rule?.enabled ? rule.strategy : 'round_robin') as AssignmentStrategy;
  return ASSIGNMENT_STRATEGIES.includes(strategy) ? strategy : 'round_robin';
}

// ---------------------------------------------------------------------------
// Événements (Epic 2 — supervision)
// ---------------------------------------------------------------------------

type QueueEventKind = Extract<EventKind, 'queue.claimed' | 'queue.released' | 'queue.completed'>;

async function emitQueueEvent(
  kind: QueueEventKind,
  opts: {
    summary: string;
    contactId: number | null;
    payload: Record<string, unknown>;
    dedupeKey?: string;
  },
): Promise<void> {
  try {
    await emitEvent({
      kind,
      summary: opts.summary,
      contactIds: opts.contactId ? [opts.contactId] : [],
      payload: { ...opts.payload, queueEvent: kind },
      dedupeKey: opts.dedupeKey,
    });
  } catch (err) {
    // Principe 3 : le temps réel ne bloque jamais l'écriture métier.
    console.error('[queue] événement non émis (non bloquant):', err);
  }
}

// ---------------------------------------------------------------------------
// Campagnes — CRUD admin
// ---------------------------------------------------------------------------

export interface CreateCampaignInput {
  name: string;
  description?: string | null;
  status?: CampaignStatus;
  startAt?: Date | null;
  endAt?: Date | null;
  priority?: number;
  scoringConfig?: ScoringConfig | null;
  teamId?: number | null;
  createdBy?: number | null;
  strategy?: AssignmentStrategy;
}

export async function createCampaign(input: CreateCampaignInput): Promise<{ campaign: Campaign; rule: AssignmentRule }> {
  if (!input.name?.trim()) throw new QueueError(400, 'invalid_campaign', 'Le nom de la campagne est requis');
  if (input.status !== undefined && !isCampaignInitialState(input.status)) {
    throw new QueueError(
      400,
      'invalid_initial_status',
      'Une campagne ne peut être créée qu’en brouillon ou active',
    );
  }
  if (input.startAt && input.endAt && input.endAt < input.startAt) {
    throw new QueueError(400, 'invalid_dates', 'La date de fin doit être postérieure à la date de début');
  }

  return db.transaction(async (tx) => {
    const [campaign] = await tx
      .insert(campaigns)
      .values({
        name: input.name.trim(),
        description: input.description ?? null,
        status: input.status ?? 'draft',
        startAt: input.startAt ?? null,
        endAt: input.endAt ?? null,
        priority: input.priority ?? 0,
        scoringConfig: (input.scoringConfig ?? {}) as Record<string, unknown>,
        teamId: input.teamId ?? null,
        createdBy: input.createdBy ?? null,
        updatedAt: new Date(),
      })
      .returning();

    const [rule] = await tx
      .insert(assignmentRules)
      .values({
        campaignId: campaign.id,
        strategy: input.strategy ?? 'round_robin',
        config: {},
        enabled: true,
        updatedAt: new Date(),
      })
      .returning();

    return { campaign, rule };
  });
}

export interface UpdateCampaignInput {
  name?: string;
  description?: string | null;
  status?: CampaignStatus;
  startAt?: Date | null;
  endAt?: Date | null;
  priority?: number;
  scoringConfig?: ScoringConfig | null;
  teamId?: number | null;
}

/**
 * Met à jour une campagne. Le statut n'est JAMAIS écrit librement :
 *   • une valeur inconnue est refusée (400) ;
 *   • un changement de statut est traduit en ÉVÉNEMENT et validé par la
 *     matrice (`server/domain/campaign.machine.ts`) dans la MÊME transaction
 *     que les autres champs ;
 *   • `closed` est terminal : le PATCH ne peut pas rouvrir une campagne ;
 *   • la fermeture pose `endAt = maintenant` et écrit une ligne d'audit, y
 *     compris depuis le PATCH générique.
 *
 * Le verrou `FOR UPDATE` ferme la fenêtre entre la lecture du statut et
 * l'écriture : deux PATCH concurrents ne peuvent pas produire deux transitions
 * contradictoires.
 */
export async function updateCampaign(
  campaignId: number,
  patch: UpdateCampaignInput,
  actorUserId: number | null = null,
): Promise<Campaign> {
  if (patch.status !== undefined && !isCampaignState(patch.status)) {
    throw new QueueError(400, 'invalid_status', 'Statut de campagne invalide');
  }
  if (patch.name !== undefined && !patch.name.trim()) {
    throw new QueueError(400, 'invalid_campaign', 'Le nom de la campagne ne peut pas être vide');
  }

  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .limit(1)
      .for('update');
    if (!current) {
      throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    }

    const transition =
      patch.status !== undefined && patch.status !== current.status
        ? findCampaignTransitionTo(current.status as CampaignState, patch.status)
        : null;

    if (patch.status !== undefined && patch.status !== current.status && !transition) {
      throw new QueueError(
        409,
        'invalid_transition',
        `Transition de campagne refusée : ${current.status} → ${patch.status}`,
        {
          current: current.status,
          allowedEvents: allowedCampaignEvents(current.status),
        },
      );
    }

    // Fermer une campagne fige sa date de fin réelle, même si une date
    // prévisionnelle existait : `endAt` est la preuve de la fermeture.
    const nextEndAt =
      transition?.to === 'closed'
        ? new Date()
        : patch.endAt !== undefined
          ? patch.endAt
          : undefined;

    const [row] = await tx
      .update(campaigns)
      .set({
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(transition ? { status: transition.to } : {}),
        ...(patch.startAt !== undefined ? { startAt: patch.startAt } : {}),
        ...(nextEndAt !== undefined ? { endAt: nextEndAt } : {}),
        ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
        ...(patch.scoringConfig !== undefined
          ? { scoringConfig: (patch.scoringConfig ?? {}) as Record<string, unknown> }
          : {}),
        ...(patch.teamId !== undefined ? { teamId: patch.teamId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(campaigns.id, campaignId))
      .returning();

    if (transition) {
      await tx.insert(auditLog).values({
        entity: 'campaign',
        entityId: campaignId,
        action: transition.event,
        actorUserId,
        before: { status: current.status, endAt: current.endAt },
        after: {
          status: transition.to,
          endAt: row.endAt,
          event: transition.event,
        },
      });
    }

    return row;
  });
}

/**
 * Exécuteur unique des transitions de campagne (pause/resume/close et PATCH).
 * `actorUserId` alimente l'audit ; `null` reste valide pour les appels système
 * et les tests, mais les routes admin le renseignent toujours.
 */
export async function setCampaignStatus(
  campaignId: number,
  status: CampaignStatus,
  actorUserId: number | null = null,
): Promise<Campaign> {
  return updateCampaign(campaignId, { status }, actorUserId);
}

/**
 * Suppression définitive : réservée aux campagnes sans travail entamé. Une
 * campagne active se ferme (`closed`) — supprimer une file en cours effacerait
 * des claims et l'historique d'appels associé par cascade.
 */
export async function deleteCampaign(campaignId: number): Promise<void> {
  const campaign = await getCampaign(campaignId);
  if (campaign.status === 'active' || campaign.status === 'paused') {
    throw new QueueError(409, 'campaign_in_progress', 'Fermez la campagne avant de la supprimer');
  }
  await db.delete(campaigns).where(eq(campaigns.id, campaignId));
}

export async function listCampaigns(options: { status?: CampaignStatus; includeClosed?: boolean } = {}): Promise<
  Array<Campaign & { strategy: AssignmentStrategy; ruleEnabled: boolean }>
> {
  const conditions: SQL[] = [];
  if (options.status) conditions.push(eq(campaigns.status, options.status) as SQL);
  if (!options.includeClosed && !options.status) conditions.push(sql`${campaigns.status} <> 'closed'`);

  const rows = await db
    .select({ campaign: campaigns, rule: assignmentRules })
    .from(campaigns)
    .leftJoin(assignmentRules, eq(assignmentRules.campaignId, campaigns.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(campaigns.priority), desc(campaigns.id));

  return rows.map(({ campaign, rule }) => ({
    ...campaign,
    strategy: ((rule?.enabled ? rule.strategy : 'round_robin') ?? 'round_robin') as AssignmentStrategy,
    ruleEnabled: rule?.enabled ?? true,
  }));
}

export async function upsertAssignmentRule(
  campaignId: number,
  input: { strategy: AssignmentStrategy; config?: Record<string, unknown>; enabled?: boolean },
): Promise<AssignmentRule> {
  await getCampaign(campaignId);
  if (!ASSIGNMENT_STRATEGIES.includes(input.strategy)) {
    throw new QueueError(400, 'invalid_strategy', 'Stratégie de distribution invalide');
  }
  const [row] = await db
    .insert(assignmentRules)
    .values({
      campaignId,
      strategy: input.strategy,
      config: input.config ?? {},
      enabled: input.enabled ?? true,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: assignmentRules.campaignId,
      set: {
        strategy: input.strategy,
        ...(input.config !== undefined ? { config: input.config } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        updatedAt: new Date(),
      },
    })
    .returning();
  return row;
}

// ---------------------------------------------------------------------------
// Ajout de prospects à une campagne
// ---------------------------------------------------------------------------

export interface ContactFilters {
  city?: string;
  activity?: string;
  source?: string;
  minRating?: number;
  maxRating?: number;
  hasSite?: string;
  stage?: string;
  search?: string;
  onlyUnassigned?: boolean;
  createdBefore?: Date;
  createdAfter?: Date;
}

export interface EnqueueInput {
  filters?: ContactFilters;
  contactIds?: number[];
  limit?: number;
}

/** Filtres d'ÉLIGIBILITÉ communs à l'ajout et à la sélection : jamais un DNC. */
function eligibleContactConditions(): SQL[] {
  return [
    sql`COALESCE(${contacts.dnc}, 0) = 0`,
    isNull(contacts.archivedAt) as SQL,
    isNull(contacts.mergedInto) as SQL,
    // D17 — un prospect en cooldown (candidat refusé) ne rentre dans aucune
    // nouvelle campagne tant que l'admin ne l'a pas libéré.
    sql`NOT EXISTS (
      SELECT 1 FROM contact_cooldowns cc
       WHERE cc.contact_id = ${contacts.id}
         AND cc.released_at IS NULL
    )` as SQL,
  ];
}

function filterConditions(filters: ContactFilters): SQL[] {
  const conditions: SQL[] = [];
  if (filters.city?.trim()) {
    conditions.push(sql`lower(${contacts.city}) = lower(${filters.city.trim()})` as SQL);
  }
  if (filters.activity?.trim()) {
    conditions.push(sql`lower(${contacts.activity}) = lower(${filters.activity.trim()})` as SQL);
  }
  if (filters.source?.trim()) {
    conditions.push(sql`lower(${contacts.source}) = lower(${filters.source.trim()})` as SQL);
  }
  if (filters.stage?.trim()) {
    conditions.push(sql`lower(${contacts.stage}) = lower(${filters.stage.trim()})` as SQL);
  }
  if (filters.hasSite?.trim()) {
    conditions.push(sql`lower(${contacts.hasSite}) = lower(${filters.hasSite.trim()})` as SQL);
  }
  if (typeof filters.minRating === 'number') {
    conditions.push(gte(contacts.googleRating, filters.minRating) as SQL);
  }
  if (typeof filters.maxRating === 'number') {
    conditions.push(lte(contacts.googleRating, filters.maxRating) as SQL);
  }
  if (filters.search?.trim()) {
    const needle = `%${filters.search.trim()}%`;
    conditions.push(sql`(${contacts.businessName} ILIKE ${needle} OR ${contacts.contactName} ILIKE ${needle} OR ${contacts.city} ILIKE ${needle})` as SQL);
  }
  if (filters.onlyUnassigned) {
    conditions.push(isNull(contacts.assignedTo) as SQL);
  }
  if (filters.createdBefore) {
    conditions.push(lte(contacts.createdAt, filters.createdBefore) as SQL);
  }
  if (filters.createdAfter) {
    conditions.push(gte(contacts.createdAt, filters.createdAfter) as SQL);
  }
  return conditions;
}

/**
 * Ajoute des prospects à une campagne, par identifiants ou par filtres.
 *
 * Idempotent : `ON CONFLICT DO NOTHING` sur (campagne, contact) absorbe les
 * doublons. Les contacts DNC, archivés ou fusionnés sont TOUJOURS exclus, même
 * si l'appelant les demande explicitement par identifiant.
 */
export async function enqueueContacts(
  campaignId: number,
  input: EnqueueInput,
): Promise<{ added: number; skipped: number; total: number; campaignId: number }> {
  const campaign = await getCampaign(campaignId);
  const limit = Math.min(Math.max(Number(input.limit ?? 500), 1), 5_000);
  const ids = (input.contactIds ?? []).filter((id) => Number.isInteger(id) && id > 0);

  const conditions: SQL[] = [...eligibleContactConditions()];
  if (ids.length > 0) conditions.push(inArray(contacts.id, ids) as SQL);
  else if (input.filters) conditions.push(...filterConditions(input.filters));
  else throw new QueueError(400, 'no_contacts_selected', 'Indiquez des contacts ou au moins un filtre');

  const candidates = await db
    .select({
      id: contacts.id,
      businessName: contacts.businessName,
      googleRating: contacts.googleRating,
      googleReviews: contacts.googleReviews,
      source: contacts.source,
      createdAt: contacts.createdAt,
      // Le contact est la source de vérité : s'il appartient déjà à un agent,
      // l'item naît RÉSERVÉ à cet agent. Sans cela, la fiche entrait dans la
      // campagne sans être réclamable par son propriétaire (le claim exige
      // `qi.assigned_to IS NULL OR = moi`) ni par les autres (le contact leur
      // appartient pas), donc elle disparaissait des deux côtés.
      assignedTo: contacts.assignedTo,
    })
    .from(contacts)
    .where(and(...conditions))
    .orderBy(asc(contacts.id))
    .limit(ids.length > 0 ? ids.length : limit);

  const [maxRow] = await executeRows<{ max_position: number | null }>(
    db,
    sql`SELECT COALESCE(MAX(position), 0) AS max_position FROM queue_items WHERE campaign_id = ${campaignId}`,
  );
  let position = Number(maxRow?.max_position ?? 0);

  const values = candidates.map((contact) => {
    position += 1;
    return {
      campaignId,
      contactId: contact.id,
      assignedTo: contact.assignedTo ?? null,
      status: 'pending' as const,
      priorityScore: computePriorityScore(contact, {
        attempts: 0,
        config: campaign.scoringConfig as ScoringConfig,
      }),
      position,
      attempts: 0,
      updatedAt: new Date(),
    };
  });

  if (values.length === 0) {
    const [existing] = await executeRows<{ count: number }>(
      db,
      sql`SELECT COUNT(*)::int AS count FROM queue_items WHERE campaign_id = ${campaignId}`,
    );
    return { added: 0, skipped: 0, total: Number(existing?.count ?? 0), campaignId };
  }

  let added = 0;
  for (let index = 0; index < values.length; index += 200) {
    const chunk = values.slice(index, index + 200);
    const inserted = await db
      .insert(queueItems)
      .values(chunk)
      .onConflictDoNothing()
      .returning({ id: queueItems.id });
    added += inserted.length;
  }

  const [existing] = await executeRows<{ count: number }>(
    db,
    sql`SELECT COUNT(*)::int AS count FROM queue_items WHERE campaign_id = ${campaignId}`,
  );
  return {
    added,
    skipped: candidates.length - added,
    total: Number(existing?.count ?? 0),
    campaignId,
  };
}

export async function reorderCampaignItems(campaignId: number, itemIds: number[]): Promise<{ reordered: number }> {
  const campaign = await getCampaign(campaignId);
  if (campaign.status === 'closed') {
    throw new QueueError(409, 'campaign_closed', 'Une campagne fermée ne se réordonne plus');
  }
  const clean = itemIds.filter((id) => Number.isInteger(id) && id > 0);
  if (clean.length !== itemIds.length || new Set(clean).size !== clean.length) {
    throw new QueueError(400, 'invalid_items', 'Liste d’identifiants invalide ou en double');
  }
  if (clean.length === 0) return { reordered: 0 };

  const owned = await db
    .select({ id: queueItems.id })
    .from(queueItems)
    .where(and(eq(queueItems.campaignId, campaignId), inArray(queueItems.id, clean)));
  const ownedIds = new Set(owned.map((row) => row.id));
  const foreign = clean.filter((id) => !ownedIds.has(id));
  if (foreign.length > 0) {
    throw new QueueError(400, 'item_not_in_campaign', `Items hors campagne : ${foreign.join(', ')}`);
  }

  await db.transaction(async (tx) => {
    for (let index = 0; index < clean.length; index += 1) {
      await tx
        .update(queueItems)
        .set({ position: index + 1, updatedAt: new Date() })
        .where(and(eq(queueItems.campaignId, campaignId), eq(queueItems.id, clean[index])));
    }
  });
  return { reordered: clean.length };
}

// ---------------------------------------------------------------------------
// CLAIM ATOMIQUE
// ---------------------------------------------------------------------------

export type ClaimFailureReason =
  | 'no_items'
  | 'manual'
  | 'quota_concurrent'
  | 'quota_daily_calls'
  | 'quota_daily_rdv'
  | 'disabled'
  | 'not_found'
  | 'not_available'
  | 'not_owned';

export interface ClaimSuccess {
  ok: true;
  /**
   * Origine de la fiche servie.
   *
   * `queue` = item de campagne réel (claim en base). `portfolio` = prospect
   * assigné à l'agent mais absent de toute campagne exploitable : le poste
   * d'appel doit pouvoir le servir quand même (voir `claimPortfolioLead`).
   * Le champ est ADDITIF : les clients antérieurs l'ignorent et continuent de
   * lire `item`/`contact`/`campaign`/`claim`.
   */
  source: 'queue' | 'portfolio';
  item: QueueItem;
  contact: typeof contacts.$inferSelect;
  campaign: Campaign;
  claim: QueueClaim;
  /** Pourquoi le serveur a servi CETTE fiche maintenant. */
  reasoning: LeadReasoning;
}

export type LeadTimeBucket = 'morning' | 'afternoon' | 'evening';

/**
 * Explication serveur de la fiche servie. Elle est additive : les clients qui
 * ne la lisent pas continuent de fonctionner, mais le cockpit peut afficher
 * « pourquoi ce lead » sans recalculer une heuristique dans le navigateur.
 */
export interface LeadReasoning {
  primary: string;
  details: string[];
  timeBucket: LeadTimeBucket;
  languageMatch: boolean | null;
  source: 'queue' | 'portfolio';
}

const OUTCOME_LABELS: Record<string, string> = {
  pas_decroche: 'Pas décroché',
  messagerie: 'Messagerie',
  pas_interesse: 'Pas intéressé',
  interesse: 'Intéressé',
  rdv_obtenu: 'RDV obtenu',
  refus: 'Refus',
  a_rappeler: 'À rappeler',
  numero_invalide: 'Numéro invalide',
};

function zurichHour(now: Date = new Date()): number {
  return Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Zurich',
      hour: '2-digit',
      hour12: false,
    }).format(now),
  );
}

function shortDate(value: Date): string {
  return new Intl.DateTimeFormat('fr-CH', {
    timeZone: 'Europe/Zurich',
    day: '2-digit',
    month: '2-digit',
  }).format(value);
}

async function loadQualifiedLocales(userId: number, executor: any = db): Promise<string[]> {
  const rows = await executor
    .select({ locale: trainingLanguageQualifications.locale })
    .from(trainingLanguageQualifications)
    .where(
      and(
        eq(trainingLanguageQualifications.userId, userId),
        eq(trainingLanguageQualifications.status, 'qualified'),
      ),
    );
  return rows.map((row: { locale: string }) => row.locale);
}

export function buildLeadReasoning(
  source: 'queue' | 'portfolio',
  item: QueueItem,
  contact: typeof contacts.$inferSelect,
  localeList: string[],
  now: Date = new Date(),
): LeadReasoning {
  const hour = zurichHour(now);
  const timeBucket: LeadTimeBucket = hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
  const dueAt = item.dueAt ? new Date(item.dueAt) : null;
  const dueNow = dueAt !== null && dueAt.getTime() <= now.getTime();
  const languageMatch =
    contact.language && localeList.length > 0
      ? localeList.includes(contact.language)
      : null;

  let primary: string;
  if (source === 'portfolio') primary = 'Prospect de votre portefeuille';
  else if (dueNow) primary = 'Relance due';
  else if (item.attempts > 0 || item.lastOutcome) primary = 'Suite de votre dernier appel';
  else primary = 'Nouvelle fiche de campagne';

  const details: string[] = [];
  if (dueNow && dueAt) details.push(`Relance échue le ${shortDate(dueAt)}.`);
  if (item.attempts > 0) {
    const last = item.lastOutcome ? OUTCOME_LABELS[item.lastOutcome] ?? item.lastOutcome : null;
    details.push(
      `${item.attempts} tentative${item.attempts > 1 ? 's' : ''}${last ? ` · dernier résultat : ${last}` : ''}.`,
    );
  }
  if (contact.hasSite === 'pas_de_site') details.push('Aucun site : angle refonte.');
  if (contact.googleRating !== null && contact.googleRating >= 4.5) {
    details.push(`Note Google ${contact.googleRating.toFixed(1)}.`);
  }
  if (contact.language) {
    details.push(
      `Langue ${contact.language}${languageMatch === true ? ' · qualifiée' : languageMatch === false ? ' · non qualifiée' : ''}.`,
    );
  }
  details.push(
    timeBucket === 'morning'
      ? 'Matin : les relances passent devant.'
      : timeBucket === 'afternoon'
        ? 'Après-midi : place aux nouvelles fiches.'
        : 'Soir : dernière ligne droite, relances courtes.',
  );

  return {
    primary,
    details: details.slice(0, 3),
    timeBucket,
    languageMatch,
    source,
  };
}

export interface ClaimFailure {
  ok: false;
  reason: ClaimFailureReason;
  detail?: string;
  /** Code machine stable (souvent identique à `reason`). */
  code?: string;
  /** État courant de l'item, pour que l'UI se resynchronise. */
  current?: QueueItemState | null;
  allowedEvents?: readonly QueueItemEvent[];
}

export type ClaimResult = ClaimSuccess | ClaimFailure;

export interface ClaimOptions {
  campaignId?: number | null;
  ttlSeconds?: number;
  /**
   * Prospects à ne pas resservir (auto-skip du cockpit : fiche sans téléphone
   * ou en opposition). Évite que « Prochain » renvoie indéfiniment la même
   * fiche du portefeuille.
   */
  excludeContactIds?: number[];
  /**
   * Ouvre un prospect précis (deep link `/phoning?contact=<id>`).
   *
   * Sans ce filtre, `/next` peut servir n'importe quel prospect du portefeuille
   * ou de la file. Avec lui, l'agent demande explicitement CETTE fiche : on
   * renvoie son claim actif s'il existe, sinon on la claim, sinon on la sert
   * depuis son portefeuille. Un id appartenant à un pair reste un 204
   * `no_items` — jamais une erreur qui confirmerait son existence.
   */
  contactId?: number | null;
  /**
   * PORTEFEUILLE UNIQUEMENT — aucun item de campagne ne peut être sélectionné
   * ni claimé.
   *
   * Utilisé par le rôle `manager` : il prospecte les contacts que l'admin lui
   * a personnellement assignés (`contacts.assigned_to = manager`) et ne prend
   * JAMAIS une fiche de la file partagée. Le mode est un paramètre de SERVICE
   * (et non un contournement de rôle dispersé) : le chemin campagne est
   * entièrement sauté, y compris le diagnostic de file, et seule la sélection
   * du portefeuille est exécutée. Aucun `queue_item` n'est verrouillé, réservé
   * ou claimé.
   *
   * Le mode est STRICTEMENT plus restrictif que le comportement normal : il ne
   * peut pas élargir un périmètre.
   */
  portfolioOnly?: boolean;
}

interface ClaimTarget {
  itemId?: number;
  campaignId?: number | null;
  ttlSeconds?: number;
  contactId?: number | null;
  excludeContactIds?: number[];
  /**
   * `false` : ne pas transformer un `no_items` en diagnostic.
   *
   * `claimNext` doit pouvoir tenter le portefeuille APRÈS un `no_items` brut,
   * tout en gardant le diagnostic (quota/manuel) comme dernière réponse. Sans
   * ce drapeau, `claimOnce` renvoyait déjà `manual` et la fiche du portefeuille
   * n'était jamais servie. `claimItem` garde le diagnostic automatique.
   */
  diagnose?: boolean;
}

/**
 * Construit et exécute la sélection + prise en charge dans UNE transaction.
 *
 * Pourquoi une transaction et pas un simple UPDATE ... RETURNING : il faut
 * écrire trois choses cohérentes — l'item, le claim et l'ownership du contact.
 * Le `SELECT … FOR UPDATE SKIP LOCKED` tient le verrou de l'item jusqu'au
 * COMMIT, donc le second agent saute la ligne même si son INSERT de claim
 * n'est pas encore visible.
 */
/**
 * Nettoie la liste d'exclusion d'un `/next` : entiers positifs, sans doublon,
 * bornée pour qu'un client ne puisse pas fabriquer une requête démesurée.
 */
function normalizeExcludeIds(ids: number[] | null | undefined): number[] {
  return [...new Set((ids ?? []).filter((id) => Number.isInteger(id) && id > 0))].slice(0, 50);
}

/**
 * Nombre de candidats préchargés par groupe (échéance due / non due).
 *
 * Le préchargement ne fait AUCUN filtre contact/claim : il ne lit que l'ordre
 * indexé de `queue_items`. La requête historique reste le filet de sécurité
 * quand ce lot est épuisé, donc la valeur peut rester petite.
 */
const FAST_CANDIDATE_BATCH = 100;

/**
 * Nombre de candidats distincts essayés par `claimOnce` avant de rendre la
 * main. Chaque candidat dont le prospect est déjà verrouillé par une autre
 * transaction est sauté SANS attendre (verrou consultatif non bloquant) ; la
 * borne évite qu'un `/next` pathologique parcoure toute la file.
 */
const CLAIM_CANDIDATE_ATTEMPTS = 10;

/**
 * PRÉCHARGEMENT INDEXÉ des candidats de `claimOnce`.
 *
 * La requête historique doit trier TOUS les items `pending` de la campagne
 * (33 771 en production) avant de pouvoir appliquer `LIMIT 1`. Chaque ligne
 * déclenche ensuite quatre index scans (contact, règle, cooldown, claim), soit
 * ~150 ms sous verrou. Ce préchargement lit seulement les N premiers items
 * dans l'ordre exact de la file grâce à `idx_queue_items_next_rr` /
 * `idx_queue_items_next_score`; la requête historique, restreinte à ces ids,
 * valide ensuite les filtres métier et pose le verrou `SKIP LOCKED`.
 *
 * POURQUOI C'EST À COMPORTEMENT CONSTANT :
 *   - l'ordre K1/K3/K5/K6/K7/K8 est reproduit par l'index ;
 *   - K2 (priorité de campagne) est constant : le fast-path n'est activé que
 *     s'il n'y a qu'une campagne active accessible (ou si `campaignId` en
 *     désigne une seule) ;
 *   - K4 (langue) dépend des contacts : dès qu'une qualification de langue
 *     existe, on rend `null` et la requête historique reste utilisée ;
 *   - le lot peut ne contenir aucun candidat éligible : `claimOnce` relance
 *     alors la requête historique complète, donc le résultat reste exact ;
 *   - le `FOR UPDATE SKIP LOCKED` reste dans la requête historique, qui sert
 *     désormais de SÉLECTIONNEUR : il saute la ligne tenue par un autre
 *     écrivain et rend directement la suivante, au lieu de resélectionner le
 *     même candidat et de finir en 204.
 *
 * `null` = fast-path impossible, utiliser directement la requête historique.
 * Un tableau (même vide) = fast-path tenté; vide déclenche le fallback.
 */
async function selectFastCandidateIds(
  tx: Executor,
  options: {
    userId: number;
    admin: boolean;
    teamId: number | null;
    campaignId: number | null;
    excludeContactIds: number[];
    qualifiedLocales: string[];
  },
): Promise<number[] | null> {
  const { userId, admin, teamId, campaignId, excludeContactIds, qualifiedLocales } = options;

  // K4 (langue) est intercalé avant le score et la position. Sans index
  // multi-valués sur les qualifications, on laisse la requête historique
  // gérer ce cas (rare) plutôt que de risquer un ordre différent.
  if (qualifiedLocales.length > 0) return null;

  const campaigns = await executeRows<{ id: number; strategy: string }>(
    tx,
    sql`
      SELECT c.id, COALESCE(ar.strategy, 'round_robin') AS strategy
        FROM campaigns c
        LEFT JOIN assignment_rules ar ON ar.campaign_id = c.id AND ar.enabled = TRUE
       WHERE c.status = 'active'
         AND (c.start_at IS NULL OR c.start_at <= NOW())
         AND (c.end_at IS NULL OR c.end_at >= NOW())
         AND (${admin}::boolean
              OR c.team_id IS NULL
              OR ${teamId}::int = c.team_id
              OR EXISTS (
                   SELECT 1 FROM team_members tm
                    WHERE tm.user_id = ${userId} AND tm.team_id = c.team_id
                 ))
    `,
  );

  let campaign: { id: number; strategy: string } | null = null;
  if (campaignId === null) {
    // K2 n'est indexable que si sa valeur est unique : sinon la priorité de
    // campagne devrait être triée avant la position. On garde alors la
    // requête historique (correcte, simplement plus lente).
    if (campaigns.length !== 1) return null;
    campaign = campaigns[0];
  } else {
    campaign = campaigns.find((row) => row.id === campaignId) ?? null;
    if (!campaign) return null;
  }

  const strategy = campaign.strategy;
  const manual = strategy === 'manual';
  const contactExclusion =
    excludeContactIds.length === 0
      ? sql``
      : sql`AND qi.contact_id NOT IN (${sql.join(excludeContactIds.map((id) => sql`${id}`), sql`, `)})`;
  const manualFilter = manual ? sql`AND qi.assigned_to = ${userId}` : sql``;
  const scoreOrder = strategy === 'scoring' ? sql`qi.priority_score DESC,` : sql``;

  // K3 est une partition binaire : les relances dues passent devant le reste
  // le matin. On lit les deux partitions séparément pour que chacune reste
  // servie par l'index; la requête finale re-trie de toute façon avec le CASE
  // exact, donc l'ordre de concaténation n'a pas d'importance.
  const dueGroups = [
    sql`qi.due_at IS NOT NULL AND qi.due_at <= NOW()`,
    sql`NOT (qi.due_at IS NOT NULL AND qi.due_at <= NOW())`,
  ];
  const ids: number[] = [];
  for (const dueCondition of dueGroups) {
    const rows = await executeRows<{ id: number }>(
      tx,
      sql`
        SELECT qi.id
          FROM queue_items qi
         WHERE qi.campaign_id = ${campaign.id}
           AND qi.status = 'pending'
           AND (qi.assigned_to IS NULL OR qi.assigned_to = ${userId})
           ${manualFilter}
           ${contactExclusion}
           AND (${dueCondition})
         ORDER BY qi.assigned_to ASC NULLS LAST,
                  ${scoreOrder}
                  qi.position ASC,
                  qi.due_at ASC NULLS LAST,
                  qi.id ASC
         LIMIT ${FAST_CANDIDATE_BATCH}
      `,
    );
    for (const row of rows) ids.push(row.id);
  }

  return [...new Set(ids)];
}

async function claimOnce(userId: number, target: ClaimTarget): Promise<ClaimResult> {
  const ttlSeconds = Math.min(Math.max(Number(target.ttlSeconds ?? DEFAULT_CLAIM_TTL_SECONDS), 30), 86_400);

  let result: ClaimResult;
  try {
    result = await db.transaction(async (tx): Promise<ClaimResult> => {
    const user = await loadUser(tx, userId);
    if (!user || user.disabledAt) return { ok: false, reason: 'disabled' };
    if (!isAgentRole(user.role) && !isAdminRole(user.role)) return { ok: false, reason: 'disabled' };

    const admin = isAdminRole(user.role);
    const teamId = user.teamId ?? null;
    const campaignFilter = target.campaignId ?? null;
    const itemFilter = target.itemId ?? null;
    const contactFilter = target.contactId ?? null;
    const excludeContactIds = normalizeExcludeIds(target.excludeContactIds);

    // QUOTAS — SÉRIALISATION PAR AGENT AVANT TOUTE LECTURE.
    //
    // `maxConcurrent` et `dailyRdv` sont des read-check-write : deux claims du
    // même agent sous READ COMMITTED peuvent lire le même compteur sous la
    // limite puis l'écrire ensemble. Le verrou 43 est pris ICI, avant la
    // requête de sélection qui contient les sous-requêtes de quota, et avant
    // tout verrou de prospect (42). L'ordre global 43 -> 42 est le même dans
    // startSession, endSession et l'enregistrement direct d'appel.
    await lockAgentQuotaInTx(tx, userId);

    const qualifiedLocales = await loadQualifiedLocales(userId, tx);
    const languageMatchSql = qualifiedLocales.length === 0
      ? sql`FALSE`
      : sql`ct.language IN (${sql.join(qualifiedLocales.map((locale) => sql`${locale}`), sql`, `)})`;

    // La sous-requête de quota est répétée trois fois : c'est le prix pour que
    // la limite soit évaluée au moment exact du verrou, sans aller-retour
    // applicatif entre la lecture du compteur et l'écriture.
    //
    // `idFilter` permet de rejouer EXACTEMENT cette requête sur le lot de
    // candidats préchargé : mêmes filtres, même ordre, même verrou. Le
    // fallback (`TRUE`) conserve le comportement historique si le lot est
    // épuisé ou si le fast-path n'est pas applicable.
    const buildCandidateQuery = (
      idFilter: SQL,
      options: { forUpdate?: boolean } = {},
    ): SQL => sql`
        SELECT qi.id, qi.contact_id AS contact_id
          FROM queue_items qi
          JOIN campaigns c ON c.id = qi.campaign_id
          JOIN contacts ct ON ct.id = qi.contact_id
          LEFT JOIN assignment_rules ar ON ar.campaign_id = c.id AND ar.enabled = TRUE
         WHERE qi.status = 'pending'
           AND ${idFilter}
           AND ${itemFilter === null ? sql`TRUE` : sql`qi.id = ${itemFilter}`}
           AND ${campaignFilter === null ? sql`TRUE` : sql`qi.campaign_id = ${campaignFilter}`}
           AND ${contactFilter === null ? sql`TRUE` : sql`qi.contact_id = ${contactFilter}`}
           AND ${excludeContactIds.length === 0 ? sql`TRUE` : sql`ct.id NOT IN (${sql.join(excludeContactIds.map((id) => sql`${id}`), sql`, `)})`}
           AND c.status = 'active'
           AND (c.start_at IS NULL OR c.start_at <= NOW())
           AND (c.end_at IS NULL OR c.end_at >= NOW())
           AND COALESCE(ct.dnc, 0) = 0
           AND ct.archived_at IS NULL
           AND ct.merged_into IS NULL
           AND NOT EXISTS (
                 SELECT 1 FROM contact_cooldowns cc
                  WHERE cc.contact_id = ct.id AND cc.released_at IS NULL
               )
           AND (ct.assigned_to IS NULL OR ct.assigned_to = ${userId} OR qi.assigned_to = ${userId})
           AND (qi.assigned_to IS NULL OR qi.assigned_to = ${userId})
           AND (${admin}::boolean
                OR c.team_id IS NULL
                OR ${teamId}::int = c.team_id
                OR EXISTS (
                     SELECT 1 FROM team_members tm
                      WHERE tm.user_id = ${userId} AND tm.team_id = c.team_id
                   ))
           AND (COALESCE(ar.strategy, 'round_robin') <> 'manual' OR qi.assigned_to = ${userId})
           AND NOT EXISTS (
                 SELECT 1 FROM queue_claims qc
                  WHERE qc.queue_item_id = qi.id AND qc.released_at IS NULL
               )
           AND ${activeWorkCountSql(userId)} < COALESCE(
                 (SELECT aq.max_concurrent FROM agent_quotas aq
                   WHERE aq.user_id = ${userId} AND aq.campaign_id = c.id),
                 (SELECT aq.max_concurrent FROM agent_quotas aq
                   WHERE aq.user_id = ${userId} AND aq.campaign_id IS NULL),
                 ${UNLIMITED}
               )
           AND (
                 SELECT COUNT(*) FROM calls cl
                  WHERE cl.user_id = ${userId}
                    AND cl.date >= ${zurichDayStartSql}
               ) < COALESCE(
                 (SELECT aq.daily_calls FROM agent_quotas aq
                   WHERE aq.user_id = ${userId} AND aq.campaign_id = c.id),
                 (SELECT aq.daily_calls FROM agent_quotas aq
                   WHERE aq.user_id = ${userId} AND aq.campaign_id IS NULL),
                 ${UNLIMITED}
               )
           AND (
                 SELECT COUNT(*) FROM calls cl
                  WHERE cl.user_id = ${userId}
                    AND cl.result = 'rdv_obtenu'
                    AND cl.date >= ${zurichDayStartSql}
               ) < COALESCE(
                 (SELECT aq.daily_rdv FROM agent_quotas aq
                   WHERE aq.user_id = ${userId} AND aq.campaign_id = c.id),
                 (SELECT aq.daily_rdv FROM agent_quotas aq
                   WHERE aq.user_id = ${userId} AND aq.campaign_id IS NULL),
                 ${UNLIMITED}
               )
         ORDER BY
           CASE WHEN qi.assigned_to = ${userId} THEN 0 ELSE 1 END,
           c.priority DESC,
           CASE WHEN EXTRACT(HOUR FROM NOW() AT TIME ZONE 'Europe/Zurich') < 12
                     AND qi.due_at IS NOT NULL
                     AND qi.due_at <= NOW()
                THEN 0 ELSE 1 END,
           CASE WHEN ${languageMatchSql} THEN 0 ELSE 1 END,
           CASE WHEN COALESCE(ar.strategy, 'round_robin') = 'scoring'
                THEN qi.priority_score ELSE 0 END DESC,
           qi.position ASC,
           qi.due_at ASC NULLS LAST,
           qi.id ASC
         LIMIT 1
         ${options.forUpdate === false ? sql`` : sql`FOR UPDATE OF qi SKIP LOCKED`}
      `;

    // Fast-path : uniquement quand la sélection ne cible ni un item ni un
    // contact précis (ces deux chemins ont déjà un index direct), et quand
    // l'ordre K4 peut être ignoré (aucune qualification de langue).
    const canPrefetch = itemFilter === null && contactFilter === null;
    const fastIds = canPrefetch
      ? await selectFastCandidateIds(tx, {
          userId,
          admin,
          teamId,
          campaignId: campaignFilter,
          excludeContactIds,
          qualifiedLocales,
        })
      : null;

    // Lot vide = aucun item ne passe même les filtres de queue (campagne,
    // statut, assignation, échéance). La requête historique, plus restrictive,
    // ne trouverait rien non plus : inutile de payer son tri complet.
    if (fastIds !== null && fastIds.length === 0) {
      return { ok: false, reason: 'no_items' };
    }

    const fastFilter =
      fastIds === null
        ? sql`TRUE`
        : sql`qi.id IN (${sql.join(fastIds.map((id) => sql`${id}`), sql`, `)})`;

    // SÉLECTION SOUS VERROU, PUIS VERROU D'AGRÉGAT NON BLOQUANT.
    //
    // On ne pré-sélectionne plus le meilleur candidat SANS verrou pour le
    // relire ensuite : si un écrivain non consultatif tenait cette ligne sans
    // changer son statut, `SKIP LOCKED` ne renvoyait rien, la boucle
    // resélectionnait le MÊME item et `/next` répondait 204 alors que
    // d'autres fiches étaient disponibles.
    //
    // La requête verrouillée est maintenant le SÉLECTIONNEUR : `SKIP LOCKED`
    // saute la ligne tenue et renvoie directement la suivante dans l'ordre de
    // priorité. Le lot préchargé reste une borne (rejouée sur les ids), avec
    // repli sur la requête historique complète s'il est épuisé.
    //
    // Le verrou d'agrégat prospect (42) est pris APRÈS le verrou de ligne,
    // volontairement : il est NON BLOQUANT (`pg_try_advisory_xact_lock`). En
    // cas de conflit on saute le candidat sans attendre, donc aucun cycle
    // d'attente n'est possible avec les chemins qui prennent 42 puis les
    // lignes. Un seul verrou 42 peut être tenu par transaction de claim : un
    // refus n'en laisse aucun derrière lui.
    const attemptedItemIds: number[] = [];
    let usedFullFallback = fastIds === null;
    let itemId: number | null = null;

    let attempts = 0;
    while (attempts < CLAIM_CANDIDATE_ATTEMPTS) {
      const exclusion = attemptedItemIds.length === 0
        ? sql``
        : sql` AND qi.id NOT IN (${sql.join(attemptedItemIds.map((id) => sql`${id}`), sql`, `)})`;
      const baseFilter = fastIds !== null && !usedFullFallback ? fastFilter : sql`TRUE`;
      const rows = await executeRows<{ id: number; contact_id: number }>(
        tx,
        buildCandidateQuery(sql`${baseFilter}${exclusion}`),
      );

      if (rows.length === 0) {
        if (fastIds !== null && !usedFullFallback) {
          // Le lot préchargé ne contient plus de candidat libre : la requête
          // historique complète est le filet de sécurité exact. Ce repli ne
          // consomme pas une tentative de candidat.
          usedFullFallback = true;
          continue;
        }
        break;
      }

      attempts += 1;
      const candidate = rows[0];
      if (await tryAcquireContactAggregateLocksInTx(tx, candidate.contact_id)) {
        itemId = candidate.id;
        break;
      }
      // Prospect occupé par une autre transaction : on saute CE candidat sans
      // attendre et sans prendre un second verrou 42.
      attemptedItemIds.push(candidate.id);
    }

    if (itemId === null) {
      return {
        ok: false,
        reason: attemptedItemIds.length > 0 ? 'not_available' : 'no_items',
      };
    }

    // Item verrouillé. On lit le contact dans la même transaction pour décider
    // de l'ownership AVANT de le déplacer.
    const [before] = await executeRows<{ id: number; contact_id: number; campaign_id: number }>(
      tx,
      sql`SELECT id, contact_id AS contact_id, campaign_id AS campaign_id
            FROM queue_items WHERE id = ${itemId} FOR UPDATE`,
    );
    if (!before) return { ok: false, reason: 'no_items' };

    const [contactBefore] = await executeRows<{ assigned_to: number | null }>(
      tx,
      sql`SELECT assigned_to AS assigned_to FROM contacts WHERE id = ${before.contact_id} FOR UPDATE`,
    );

    const [item] = await tx
      .update(queueItems)
      .set({
        status: 'claimed',
        assignedTo: userId,
        claimedAt: sql`NOW()` as unknown as Date,
        claimExpiresAt: sql`NOW() + (${ttlSeconds} * INTERVAL '1 second')` as unknown as Date,
        attempts: sql`${queueItems.attempts} + 1` as unknown as number,
        updatedAt: sql`NOW()` as unknown as Date,
      })
      .where(and(eq(queueItems.id, itemId), eq(queueItems.status, 'pending')))
      .returning();

    if (!item) return { ok: false, reason: 'not_available' };

    const previousOwner = contactBefore?.assigned_to ?? null;
    const contactWasUnassigned = previousOwner === null;
    if (previousOwner !== userId) {
      // Deux cas mènent ici :
      //   • contact libre (prise normale depuis la file partagée) ;
      //   • contact appartenant à un pair MAIS item explicitement réservé à
      //     l'agent (`qi.assigned_to = userId`). La réservation admin est
      //     l'instruction la plus récente : le claim transfère l'ownership et
      //     le journalise (A→B), au lieu de laisser les deux sources diverger
      //     et de rendre la fiche inréclamable.
      await assignContactOwner(tx, {
        contactId: before.contact_id,
        toUserId: userId,
        assignedBy: userId,
        reason: contactWasUnassigned ? 'queue_claim' : 'queue_claim_transfer',
        moveDeals: false,
      });
    }

    // Les bornes du claim sont recopiées DEPUIS LA LIGNE mise à jour, en SQL :
    // `claimed_at`/`claim_expires_at` viennent de l'horloge de la base, pas
    // d'un `new Date()` applicatif. Mélanger les deux fait diverger l'horloge
    // applicative et celle du serveur (visible sous PGlite, dont le fuseau
    // n'est pas celui du process) et peut violer `expires_at > claimed_at`.
    const [insertedClaim] = await executeRows<{ id: number }>(
      tx,
      sql`
        INSERT INTO queue_claims (queue_item_id, user_id, claimed_at, expires_at, contact_reassigned)
        SELECT id, ${userId}, claimed_at, claim_expires_at, ${contactWasUnassigned}
          FROM queue_items
         WHERE id = ${itemId}
        RETURNING id
      `,
    );
    const [claim] = await tx
      .select()
      .from(queueClaims)
      .where(eq(queueClaims.id, insertedClaim.id))
      .limit(1);

    // Journal + audit DANS la même transaction que le claim : la preuve de la
    // transition ne peut pas manquer alors que l'item est déjà `claimed`.
    await appendQueueItemTransition(tx, {
      itemId,
      from: 'pending',
      to: 'claimed',
      event: 'claim',
      actorUserId: userId,
      claimId: claim.id,
      reason: 'queue_claim',
    });

    const [contact] = await tx.select().from(contacts).where(eq(contacts.id, before.contact_id)).limit(1);
    const [campaign] = await tx.select().from(campaigns).where(eq(campaigns.id, before.campaign_id)).limit(1);

    return {
      ok: true,
      source: 'queue',
      item,
      contact,
      campaign,
      claim,
      reasoning: buildLeadReasoning('queue', item, contact, qualifiedLocales),
    };
    });
  } catch (error) {
    // Filet de dernier recours : si deux claims actifs se croisaient malgré
    // SKIP LOCKED, l'index unique partiel lève 23505. La fiche est déjà prise :
    // l'agent peut simplement redemander /next.
    if ((error as { code?: string })?.code === '23505') {
      return { ok: false, reason: 'not_available' };
    }
    throw error;
  }

  if (result.ok) {
    await emitQueueEvent('queue.claimed', {
      summary: `File : ${result.contact.businessName} pris par l'agent #${userId}`,
      contactId: result.contact.id,
      payload: {
        queueItemId: result.item.id,
        campaignId: result.campaign.id,
        claimId: result.claim.id,
        userId,
        expiresAt: result.claim.expiresAt,
      },
    });
    return result;
  }

  if (result.reason === 'no_items' && target.diagnose !== false) {
    return diagnoseClaimFailure(userId, target);
  }
  return result;
}

/**
 * Diagnostique un refus de claim pour que l'API puisse répondre 204 avec une
 * cause utile (quota vs file vide) sans exposer de données d'un autre agent.
 */
async function diagnoseClaimFailure(userId: number, target: ClaimTarget): Promise<ClaimFailure> {
  const user = await loadUser(db, userId);
  if (!user || user.disabledAt) return { ok: false, reason: 'disabled' };

  const campaignFilter = target.campaignId ?? null;
  const itemFilter = target.itemId ?? null;
  if (itemFilter !== null) {
    const [item] = await executeRows<{ id: number; status: string; assigned_to: number | null; campaign_id: number }>(
      db,
      sql`SELECT id, status, assigned_to AS assigned_to, campaign_id AS campaign_id
            FROM queue_items WHERE id = ${itemFilter}`,
    );
    if (!item) return { ok: false, reason: 'not_found' };
    if (item.status !== 'pending') {
      const current = item.status as QueueItemState;
      return {
        ok: false,
        reason: 'not_available',
        code: 'invalid_transition',
        current,
        allowedEvents: allowedQueueItemEvents(current),
      };
    }
    const strategy = await getCampaignStrategy(item.campaign_id);
    if (strategy === 'manual' && item.assigned_to !== userId) return { ok: false, reason: 'not_found' };
    return { ok: false, reason: 'not_found' };
  }

  const [pending] = await executeRows<{ count: number }>(
    db,
    sql`
      SELECT COUNT(*)::int AS count
        FROM queue_items qi
        JOIN campaigns c ON c.id = qi.campaign_id
        JOIN contacts ct ON ct.id = qi.contact_id
        LEFT JOIN assignment_rules ar ON ar.campaign_id = c.id AND ar.enabled = TRUE
       WHERE qi.status = 'pending'
         AND ${campaignFilter === null ? sql`TRUE` : sql`qi.campaign_id = ${campaignFilter}`}
         AND c.status = 'active'
         AND (c.start_at IS NULL OR c.start_at <= NOW())
         AND (c.end_at IS NULL OR c.end_at >= NOW())
         AND COALESCE(ct.dnc, 0) = 0
         AND ct.archived_at IS NULL
         AND ct.merged_into IS NULL
         AND NOT EXISTS (
               SELECT 1 FROM contact_cooldowns cc
                WHERE cc.contact_id = ct.id AND cc.released_at IS NULL
             )
         AND (ct.assigned_to IS NULL OR ct.assigned_to = ${userId})
         AND (qi.assigned_to IS NULL OR qi.assigned_to = ${userId})
         AND (COALESCE(ar.strategy, 'round_robin') <> 'manual' OR qi.assigned_to = ${userId})
         AND NOT EXISTS (
               SELECT 1 FROM queue_claims qc
                WHERE qc.queue_item_id = qi.id AND qc.released_at IS NULL
             )
    `,
  );
  if (Number(pending?.count ?? 0) === 0) {
    if (campaignFilter !== null) {
      const strategy = await getCampaignStrategy(campaignFilter);
      if (strategy === 'manual') return { ok: false, reason: 'manual' };
    }
    return { ok: false, reason: 'no_items' };
  }

  // Il reste des fiches mais elles sont peut-être toutes bloquées par une
  // distribution MANUELLE (item non réservé). Sans ce test, le front affichait
  // « file vide » alors que l'admin devait simplement affecter les fiches.
  // On ne compte que les items réellement destinés à cet agent (contact libre
  // ou à lui) et sans claim actif : le reste ne le regarde pas.
  if (campaignFilter === null) {
    const [manualBlocked] = await executeRows<{ count: number }>(
      db,
      sql`
        SELECT COUNT(*)::int AS count
          FROM queue_items qi
          JOIN campaigns c ON c.id = qi.campaign_id
          JOIN contacts ct ON ct.id = qi.contact_id
          LEFT JOIN assignment_rules ar ON ar.campaign_id = c.id AND ar.enabled = TRUE
         WHERE qi.status = 'pending'
           AND c.status = 'active'
           AND (c.start_at IS NULL OR c.start_at <= NOW())
           AND (c.end_at IS NULL OR c.end_at >= NOW())
           AND COALESCE(ct.dnc, 0) = 0
           AND ct.archived_at IS NULL
           AND ct.merged_into IS NULL
           AND (ct.assigned_to IS NULL OR ct.assigned_to = ${userId})
           AND qi.assigned_to IS NULL
           AND COALESCE(ar.strategy, 'round_robin') = 'manual'
           AND NOT EXISTS (
                 SELECT 1 FROM queue_claims qc
                  WHERE qc.queue_item_id = qi.id AND qc.released_at IS NULL
               )
      `,
    );
    if (Number(manualBlocked?.count ?? 0) > 0) return { ok: false, reason: 'manual' };
  }

  // Il reste des fiches : c'est donc un quota (ou un cas déjà couvert plus
  // haut, mais le helper ne renvoie que les quotas).
  return (await diagnoseQuotaFailure(userId, campaignFilter)) ?? { ok: false, reason: 'no_items' };
}

/** Plafonds effectifs d'un agent et compteurs du jour civil Zurich. */
export interface QuotaSnapshot {
  limits: {
    maxConcurrent: number | null;
    dailyCalls: number | null;
    dailyRdv: number | null;
  };
  usage: {
    /**
     * Travail simultané : claims actifs non expirés ET sessions actives qui
     * ne sont pas couvertes par un claim actif (appel direct au portefeuille),
     * dédupliquées par item de file. C'est l'unité de `maxConcurrent`.
     */
    activeClaims: number;
    /** Appels enregistrés depuis minuit Europe/Zurich, TOUS résultats. */
    callsToday: number;
    /** Appels `rdv_obtenu` depuis minuit Europe/Zurich. */
    rdvToday: number;
  };
}

/**
 * Lit les plafonds et l'usage du jour en UNE passe.
 *
 * SOURCE UNIQUE DES QUOTAS : le claim de file, le portefeuille et
 * l'enregistrement direct d'un appel (`POST /api/calls`) passent tous par
 * cette lecture. Une copie locale de la règle ferait diverger les plafonds
 * selon la porte d'entrée — le trou que ce helper existe pour fermer.
 *
 * La précédence campagne → global est la même que dans la requête de claim :
 * une ligne `campaign_id = X` prime sur la ligne globale (`campaign_id IS
 * NULL`). `campaignFilter = null` ne lit donc que le quota global, exactement
 * comme le chemin portefeuille.
 */
export async function readQuotaSnapshot(
  userId: number,
  campaignFilter: number | null = null,
): Promise<QuotaSnapshot> {
  return readQuotaSnapshotInTx(db, userId, campaignFilter);
}

/**
 * Même lecture, mais dans la transaction de l'appelant.
 *
 * Utilisée par `services/calls.ts` pour appliquer les quotas au démarrage
 * d'un appel direct (portefeuille, sans item de file) au lieu de les réserver
 * uniquement au claim. Une lecture hors transaction laisserait une course entre
 * le compteur et l'insertion de la session.
 */
export async function readQuotaSnapshotInTx(
  executor: Executor,
  userId: number,
  campaignFilter: number | null = null,
): Promise<QuotaSnapshot> {
  const [quota] = await executeRows<{
    max_concurrent: number | null;
    daily_calls: number | null;
    daily_rdv: number | null;
  }>(
    executor,
    sql`
      SELECT
        COALESCE(
          (SELECT aq.max_concurrent FROM agent_quotas aq WHERE aq.user_id = ${userId} AND aq.campaign_id = ${campaignFilter}),
          (SELECT aq.max_concurrent FROM agent_quotas aq WHERE aq.user_id = ${userId} AND aq.campaign_id IS NULL)
        ) AS max_concurrent,
        COALESCE(
          (SELECT aq.daily_calls FROM agent_quotas aq WHERE aq.user_id = ${userId} AND aq.campaign_id = ${campaignFilter}),
          (SELECT aq.daily_calls FROM agent_quotas aq WHERE aq.user_id = ${userId} AND aq.campaign_id IS NULL)
        ) AS daily_calls,
        COALESCE(
          (SELECT aq.daily_rdv FROM agent_quotas aq WHERE aq.user_id = ${userId} AND aq.campaign_id = ${campaignFilter}),
          (SELECT aq.daily_rdv FROM agent_quotas aq WHERE aq.user_id = ${userId} AND aq.campaign_id IS NULL)
        ) AS daily_rdv
    `,
  );

  const [counts] = await executeRows<{ active_claims: number; calls_today: number; rdv_today: number }>(
    executor,
    sql`
      SELECT
        ${activeWorkCountSql(userId)} AS active_claims,
        (SELECT COUNT(*)::int FROM calls cl
          WHERE cl.user_id = ${userId} AND cl.date >= ${zurichDayStartSql}) AS calls_today,
        (SELECT COUNT(*)::int FROM calls cl
          WHERE cl.user_id = ${userId} AND cl.result = 'rdv_obtenu' AND cl.date >= ${zurichDayStartSql}) AS rdv_today
    `,
  );

  return {
    limits: {
      maxConcurrent: quota?.max_concurrent ?? null,
      dailyCalls: quota?.daily_calls ?? null,
      dailyRdv: quota?.daily_rdv ?? null,
    },
    usage: {
      activeClaims: Number(counts?.active_claims ?? 0),
      callsToday: Number(counts?.calls_today ?? 0),
      rdvToday: Number(counts?.rdv_today ?? 0),
    },
  };
}

/** Traduit un instantané de quota en refus de claim (`null` = autorisé). */
function quotaClaimFailure(snapshot: QuotaSnapshot): ClaimFailure | null {
  const { maxConcurrent, dailyCalls, dailyRdv } = snapshot.limits;
  const { activeClaims, callsToday, rdvToday } = snapshot.usage;

  if (maxConcurrent !== null && activeClaims >= maxConcurrent) {
    return { ok: false, reason: 'quota_concurrent' };
  }
  if (dailyCalls !== null && callsToday >= dailyCalls) {
    return { ok: false, reason: 'quota_daily_calls' };
  }
  if (dailyRdv !== null && rdvToday >= dailyRdv) {
    return { ok: false, reason: 'quota_daily_rdv' };
  }
  return null;
}

/**
 * Quota atteint, ou `null` si l'agent peut encore travailler.
 *
 * Extrait de `diagnoseClaimFailure` pour être appelé AUSSI avant le
 * portefeuille : une file de campagne vide ne doit pas permettre de contourner
 * un plafond en puisant dans les contacts assignés.
 */
async function diagnoseQuotaFailure(
  userId: number,
  campaignFilter: number | null,
): Promise<ClaimFailure | null> {
  return quotaClaimFailure(await readQuotaSnapshot(userId, campaignFilter));
}

export type CallQuotaCode = 'quota_calls' | 'quota_rdv';

export interface CallQuotaDecision {
  allowed: boolean;
  /** Code stable du refus, `null` si autorisé. */
  code: CallQuotaCode | null;
  /** Message lisible (français) pour l'agent. */
  message: string | null;
  dailyCalls: number | null;
  callsToday: number;
  dailyRdv: number | null;
  rdvToday: number;
}

/**
 * QUOTAS D'UN APPEL ENREGISTRÉ HORS FILE (`POST /api/calls`).
 *
 * Le claim de file applique déjà `dailyCalls`/`dailyRdv` dans son `WHERE` ;
 * l'enregistrement direct, lui, ne passait par aucun contrôle. Cette fonction
 * ferme cette porte avec la MÊME lecture que `readQuotaSnapshot` :
 *
 *   - admin : jamais bloqué (supervision) ;
 *   - manager : soumis à ses quotas s'il en a, comme un agent ;
 *   - agent : `dailyCalls` bloque tout nouvel appel, `dailyRdv` bloque en plus
 *     un `rdv_obtenu` ;
 *   - `maxConcurrent` n'est PAS regardé : l'appel est déjà passé, l'interrompre
 *     n'aurait aucun sens. On refuse seulement d'en ENREGISTRER un de plus.
 *
 * `campaignId` est optionnel : la route directe ne transporte pas de campagne,
 * donc elle lit le quota global. Les appelants qui connaissent la campagne
 * peuvent transmettre l'identifiant pour appliquer la précédence de campagne.
 */
export async function checkCallQuota(input: {
  userId: number;
  role?: string | null;
  result?: string | null;
  campaignId?: number | null;
}): Promise<CallQuotaDecision> {
  const snapshot = isAdminRole(input.role)
    ? {
        limits: { maxConcurrent: null, dailyCalls: null, dailyRdv: null },
        usage: { activeClaims: 0, callsToday: 0, rdvToday: 0 },
      }
    : await readQuotaSnapshot(input.userId, input.campaignId ?? null);

  return decideCallQuota(snapshot, input.result);
}

/**
 * Même décision, mais DANS la transaction de l'enregistrement.
 *
 * Le verrou 43 est pris avant la lecture : deux `POST /api/calls` simultanés
 * du même agent ne peuvent plus lire le même compteur sous la limite puis
 * insérer deux appels. Il doit être appelé avant l'INSERT, dans la même
 * transaction — un verrou relâché au COMMIT avant l'écriture ne protégerait
 * rien.
 */
export async function checkCallQuotaInTx(
  tx: Executor,
  input: {
    userId: number;
    role?: string | null;
    result?: string | null;
    campaignId?: number | null;
  },
): Promise<CallQuotaDecision> {
  if (isAdminRole(input.role)) {
    return decideCallQuota(
      {
        limits: { maxConcurrent: null, dailyCalls: null, dailyRdv: null },
        usage: { activeClaims: 0, callsToday: 0, rdvToday: 0 },
      },
      input.result,
    );
  }
  await lockAgentQuotaInTx(tx, input.userId);
  const snapshot = await readQuotaSnapshotInTx(tx, input.userId, input.campaignId ?? null);
  return decideCallQuota(snapshot, input.result);
}

/** Traduit un instantané de quota d'appel en décision (aucune lecture). */
function decideCallQuota(
  snapshot: QuotaSnapshot,
  result: string | null | undefined,
): CallQuotaDecision {
  const { dailyCalls, dailyRdv } = snapshot.limits;
  const { callsToday, rdvToday } = snapshot.usage;

  if (dailyCalls !== null && callsToday >= dailyCalls) {
    return {
      allowed: false,
      code: 'quota_calls',
      message: `Quota quotidien d'appels atteint (${callsToday}/${dailyCalls}).`,
      dailyCalls,
      callsToday,
      dailyRdv,
      rdvToday,
    };
  }
  if (result === 'rdv_obtenu' && dailyRdv !== null && rdvToday >= dailyRdv) {
    return {
      allowed: false,
      code: 'quota_rdv',
      message: `Quota quotidien de rendez-vous atteint (${rdvToday}/${dailyRdv}).`,
      dailyCalls,
      callsToday,
      dailyRdv,
      rdvToday,
    };
  }

  return {
    allowed: true,
    code: null,
    message: null,
    dailyCalls,
    callsToday,
    dailyRdv,
    rdvToday,
  };
}

/**
 * Claim actif de l'agent sur un contact précis, s'il existe.
 *
 * Sert au deep link `/phoning?contact=<id>` : recharger la page pendant un
 * appel ne doit pas créer un second claim ni renvoyer une autre fiche. La
 * fenêtre d'activité est la même que `/queue/mine` (non libéré, non expiré).
 */
async function findActiveClaimForContact(userId: number, contactId: number): Promise<ClaimSuccess | null> {
  const [row] = await db
    .select({ claim: queueClaims, item: queueItems, contact: contacts, campaign: campaigns })
    .from(queueClaims)
    .innerJoin(queueItems, eq(queueClaims.queueItemId, queueItems.id))
    .innerJoin(contacts, eq(queueItems.contactId, contacts.id))
    .innerJoin(campaigns, eq(queueItems.campaignId, campaigns.id))
    .where(
      and(
        eq(queueClaims.userId, userId),
        isNull(queueClaims.releasedAt),
        sql`${queueClaims.expiresAt} > NOW()`,
        eq(queueItems.contactId, contactId),
      ),
    )
    .limit(1);
  if (!row) return null;
  const qualifiedLocales = await loadQualifiedLocales(userId);
  return {
    ok: true,
    source: 'queue',
    ...row,
    reasoning: buildLeadReasoning('queue', row.item, row.contact, qualifiedLocales),
  };
}

/**
 * SERT UN PROSPECT DU PORTEFEUILLE SANS ITEM DE CAMPAGNE.
 *
 * C'est le trou de visibilité corrigé ici : `contacts.assigned_to` peut être
 * renseigné par l'affectation en masse ou par une campagne fermée, alors
 * qu'aucune ligne `queue_items` active n'existe. Le poste n'interrogeait que
 * `queue_items`, donc le commercial ne voyait jamais un prospect qui lui
 * appartenait pourtant.
 *
 * Ce que la sélection NE fait PAS :
 *   • elle ne sert jamais le prospect d'un pair (`assigned_to = userId`) ;
 *   • elle exclut DNC, archivés, fusionnés et les étapes terminales
 *     (`signe`/`perdu`) — un gagné/perdu n'est pas un lead de prospection ;
 *   • elle exclut tout contact ayant encore un item dans une campagne NON
 *     fermée, même `done`/`skipped` : une fiche déjà travaillée dans une
 *     campagne ne doit pas revenir en boucle par le portefeuille ;
 *   • elle exclut un contact déjà appelé AUJOURD'HUI par cet agent, pour que
 *     « prochain lead » avance au lieu de resservir la même fiche ;
 *   • elle exclut un contact sous claim actif d'un pair (transfert en cours).
 *
 * MODE PORTEFEUILLE PUR (`includeCampaignContacts`) : le manager ne claim
 * jamais un item de campagne. Exclure les contacts qui ont encore une ligne de
 * file le rendrait aveugle à une partie de SON portefeuille, précisément parce
 * que l'admin lui a confié la fiche. Le mode est donc passé explicitement par
 * `claimNext({ portfolioOnly: true })`, et jamais déduit ailleurs.
 *
 * La fiche est renvoyée avec un item/campagne/claim SYNTHÉTIQUES (`id = 0`,
 * campagne « Mon portefeuille »). Aucun claim n'est écrit : il n'existe pas de
 * ligne de file à verrouiller. L'atomicité inter-agents est portée par
 * `contacts.assigned_to` (un seul propriétaire), et l'appel se démarre avec
 * `queueItemId = null` — chemin déjà supporté par `services/calls.ts`.
 */
async function claimPortfolioLead(
  userId: number,
  options: {
    contactId?: number | null;
    ttlSeconds?: number;
    excludeContactIds?: number[];
    /**
     * `true` : un contact assigné reste servi même s'il possède encore un item
     * de campagne. Réservé au mode `portfolioOnly` (manager) : ce mode ne
     * sélectionne jamais l'item, il ne fait que servir le propriétaire.
     */
    includeCampaignContacts?: boolean;
  } = {},
): Promise<ClaimSuccess | ClaimFailure> {
  const now = new Date();
  const ttlSeconds = Math.min(Math.max(Number(options.ttlSeconds ?? DEFAULT_CLAIM_TTL_SECONDS), 30), 86_400);
  const contactFilter = options.contactId ?? null;
  const excludeContactIds = normalizeExcludeIds(options.excludeContactIds);
  // L'exclusion « encore dans une campagne non fermée » protège le cycle de
  // travail normal : une fiche déjà travaillée dans une campagne ne doit pas
  // revenir en boucle par le portefeuille. En mode portefeuille pur, elle
  // cacherait au manager une fiche que l'admin lui a explicitement confiée ;
  // l'appelant doit donc l'ouvrir nommément.
  const campaignItemExclusion = options.includeCampaignContacts
    ? undefined
    : sql`NOT EXISTS (
        SELECT 1
          FROM queue_items qi
          JOIN campaigns cp ON cp.id = qi.campaign_id
         WHERE qi.contact_id = ${contacts.id}
           AND cp.status <> 'closed'
      )`;

  const [contact] = await db
    .select()
    .from(contacts)
    .where(
      and(
        eq(contacts.assignedTo, userId),
        sql`COALESCE(${contacts.dnc}, 0) = 0`,
        isNull(contacts.archivedAt),
        isNull(contacts.mergedInto),
        sql`NOT EXISTS (
          SELECT 1 FROM contact_cooldowns cc
           WHERE cc.contact_id = ${contacts.id} AND cc.released_at IS NULL
        )`,
        sql`COALESCE(${contacts.stage}, 'identifie') NOT IN ('signe', 'perdu')`,
        contactFilter === null ? undefined : eq(contacts.id, contactFilter),
        excludeContactIds.length === 0 ? undefined : notInArray(contacts.id, excludeContactIds),
        campaignItemExclusion,
        sql`NOT EXISTS (
          SELECT 1
            FROM queue_claims qc
            JOIN queue_items qi2 ON qi2.id = qc.queue_item_id
           WHERE qi2.contact_id = ${contacts.id}
             AND qc.released_at IS NULL
             AND qc.expires_at > NOW()
             AND qc.user_id IS DISTINCT FROM ${userId}
        )`,
        sql`NOT EXISTS (
          SELECT 1
            FROM calls cl
           WHERE cl.contact_id = ${contacts.id}
             AND cl.user_id = ${userId}
             AND cl.date >= ${zurichDayStartSql}
        )`,
      ),
    )
    .orderBy(desc(contacts.updatedAt), desc(contacts.id))
    .limit(1);

  if (!contact) return { ok: false, reason: 'no_items' };

  // Dernier appel DE CET AGENT : la fiche doit afficher « jamais appelé » ou
  // la vraie date, sans exposer l'activité d'un pair.
  const [lastCall] = await db
    .select({ date: calls.date, nextStepAt: calls.nextStepAt })
    .from(calls)
    .where(and(eq(calls.contactId, contact.id), eq(calls.userId, userId)))
    .orderBy(desc(calls.date), desc(calls.id))
    .limit(1);

  const expiresAt = new Date(now.getTime() + ttlSeconds * 1_000);

  const item: QueueItem = {
    id: 0,
    campaignId: 0,
    contactId: contact.id,
    assignedTo: userId,
    status: 'claimed',
    priorityScore: 0,
    position: 0,
    attempts: 0,
    dueAt: null,
    claimedAt: now,
    claimExpiresAt: expiresAt,
    lastOutcome: null,
    createdAt: now,
    updatedAt: now,
  };

  const campaign: Campaign = {
    id: 0,
    name: 'Mon portefeuille',
    description: 'Prospects qui vous sont attribués hors campagne active.',
    status: 'active',
    startAt: null,
    endAt: null,
    priority: 0,
    scoringConfig: {},
    teamId: null,
    createdBy: null,
    createdAt: now,
    updatedAt: now,
  };

  const claim: QueueClaim = {
    id: 0,
    queueItemId: 0,
    userId,
    claimedAt: now,
    expiresAt,
    releasedAt: null,
    releaseReason: null,
    contactReassigned: false,
  };

  const qualifiedLocales = await loadQualifiedLocales(userId);
  const enrichedContact = {
    ...contact,
    lastCallAt: lastCall?.date ?? null,
    nextStepAt: lastCall?.nextStepAt ?? null,
  } as typeof contacts.$inferSelect;

  return {
    ok: true,
    source: 'portfolio',
    item,
    contact: enrichedContact,
    campaign,
    claim,
    reasoning: buildLeadReasoning('portfolio', item, enrichedContact, qualifiedLocales),
  };
}

/**
 * Tire le prochain prospect (agent). 204 côté route si `ok === false`.
 *
 * MODE `portfolioOnly` (manager) : branche séparée, AVANT toute sélection de
 * campagne. Elle vérifie le compte et les quotas, puis sert uniquement un
 * contact assigné au manager. Aucun item de campagne n'est lu, verrouillé,
 * réservé ou claimé.
 *
 * ORDRE DE DÉCISION (mode normal) — il est volontaire :
 *   1. deep link : un claim actif sur ce contact est renvoyé tel quel ;
 *   2. claim atomique d'un item de campagne (comportement historique) ;
 *   3. diagnostic (quota / manuel / vide) — un quota atteint ARRÊTE tout,
 *      y compris le portefeuille, pour ne pas contourner les plafonds ;
 *   4. portefeuille assigné sans item de campagne (si aucune campagne n'est
 *      explicitement demandée — un filtre `campaignId` reste une consigne).
 */
export async function claimNext(userId: number, options: ClaimOptions = {}): Promise<ClaimResult> {
  // PORTEFEUILLE UNIQUEMENT (manager) — on ne construit même pas la cible de
  // campagne : aucun `SELECT … FOR UPDATE` sur `queue_items`, donc aucune
  // réservation ou claim possible. Le contrôle est placé AVANT le deep link de
  // campagne : un claim de file préexistant ne doit pas être renvoyé à un rôle
  // qui n'a pas le droit de travailler la file partagée.
  if (options.portfolioOnly) {
    const user = await loadUser(db, userId);
    if (!user || user.disabledAt) return { ok: false, reason: 'disabled' };

    // Les quotas s'appliquent EXACTEMENT comme pour un agent : le portefeuille
    // n'est pas une porte de contournement des plafonds quotidiens.
    const quotaFailure = await diagnoseQuotaFailure(userId, null);
    if (quotaFailure) return quotaFailure;

    return claimPortfolioLead(userId, {
      contactId: options.contactId ?? null,
      ttlSeconds: options.ttlSeconds,
      excludeContactIds: options.excludeContactIds,
      includeCampaignContacts: true,
    });
  }

  const target: ClaimTarget = {
    campaignId: options.campaignId ?? null,
    ttlSeconds: options.ttlSeconds,
    contactId: options.contactId ?? null,
    excludeContactIds: options.excludeContactIds,
    // Diagnostic fait UNE fois, ici, après la tentative de portefeuille.
    diagnose: false,
  };

  const requestedContactId = target.contactId ?? null;
  if (requestedContactId !== null) {
    const existing = await findActiveClaimForContact(userId, requestedContactId);
    if (existing) return existing;
  }

  const result = await claimOnce(userId, target);
  if (result.ok) return result;
  if (result.reason !== 'no_items') return result;

  const diagnosis = await diagnoseClaimFailure(userId, target);
  // Un quota atteint arrête TOUT, y compris le portefeuille : le contourner
  // viderait de son sens le plafond quotidien. Une distribution manuelle, elle,
  // ne doit pas cacher les prospects déjà attribués à l'agent.
  if (diagnosis.reason !== 'no_items' && diagnosis.reason !== 'manual') {
    return diagnosis;
  }

  if (target.campaignId === null) {
    // Le portefeuille est soumis AUX MÊMES quotas : sans ce contrôle, un agent
    // à maxConcurrent 0 recevrait quand même ses contacts assignés.
    const quotaFailure = await diagnoseQuotaFailure(userId, null);
    if (quotaFailure) return quotaFailure;

    const portfolio = await claimPortfolioLead(userId, {
      contactId: target.contactId,
      ttlSeconds: target.ttlSeconds,
      excludeContactIds: target.excludeContactIds,
    });
    if (portfolio.ok) return portfolio;
  }

  return diagnosis;
}

/** Prise en charge d'un item précis (lien direct, réservation admin). */
export async function claimItem(userId: number, itemId: number, options: ClaimOptions = {}): Promise<ClaimResult> {
  return claimOnce(userId, {
    itemId,
    campaignId: options.campaignId ?? null,
    ttlSeconds: options.ttlSeconds,
    contactId: options.contactId ?? null,
  });
}

// ---------------------------------------------------------------------------
// Libération / skip / completion
// ---------------------------------------------------------------------------

interface ActiveClaimRow {
  id: number;
  queue_item_id: number;
  user_id: number | null;
  contact_reassigned: boolean;
  /** Échéance du claim, lue dans la même transaction. */
  expires_at?: Date | string | null;
  /** Vrai si `expires_at <= NOW()` au moment du verrou. */
  expired?: boolean;
}

async function findActiveClaim(
  tx: Executor,
  itemId: number,
  options: { forUpdate?: boolean; skipLocked?: boolean } = {},
): Promise<ActiveClaimRow | null> {
  const lockClause = options.forUpdate
    ? options.skipLocked
      ? sql` FOR UPDATE SKIP LOCKED`
      : sql` FOR UPDATE`
    : sql``;
  const [row] = await executeRows<ActiveClaimRow>(
    tx,
    sql`SELECT id, queue_item_id, user_id, contact_reassigned, expires_at,
               (expires_at <= NOW()) AS expired
          FROM queue_claims
         WHERE queue_item_id = ${itemId} AND released_at IS NULL${lockClause}`,
  );
  return row ?? null;
}

/**
 * Rend le contact à la file partagée UNIQUEMENT si le claim l'y avait mis.
 * Un prospect déjà possédé par l'agent avant le claim reste le sien : libérer
 * une prise en charge ne doit pas lui retirer son portefeuille.
 */
async function restoreContactOwnership(
  tx: Executor,
  contactId: number,
  claimantId: number | null,
  contactReassigned: boolean,
  actorId: number,
  reason: string,
): Promise<void> {
  if (!contactReassigned || claimantId === null) return;
  const [contact] = await executeRows<{ assigned_to: number | null }>(
    tx,
    sql`SELECT assigned_to AS assigned_to FROM contacts WHERE id = ${contactId} FOR UPDATE`,
  );
  if (!contact || contact.assigned_to !== claimantId) return;
  await executeRows(
    tx,
    sql`UPDATE contacts SET assigned_to = NULL, updated_at = NOW() WHERE id = ${contactId}`,
  );
  await executeRows(
    tx,
    sql`INSERT INTO contact_assignments (contact_id, from_user_id, to_user_id, assigned_by, reason)
        VALUES (${contactId}, ${claimantId}, NULL, ${actorId}, ${reason})`,
  );
}

export interface ItemActionResult {
  ok: boolean;
  item?: QueueItem;
  reason?: ClaimFailureReason;
  /** Code machine stable (`claim_expired`, `active_call`…). */
  code?: string;
  current?: QueueItemState | null;
  allowedEvents?: readonly QueueItemEvent[];
  /** Session active qui bloque la transition (`active_call`). */
  sessionId?: number | null;
}

interface QueueTransitionOutcome extends ItemActionResult {
  transition?: unknown;
  replayed?: boolean;
  alreadyCompleted?: boolean;
  /** Claim qui portait la transition (null pour un item sans claim). */
  claimId?: number | null;
}

function sqlTrue(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 't' || value === 'true';
}

async function claimIsExpired(
  tx: Executor,
  item: QueueItem,
  claim: ActiveClaimRow | null,
): Promise<boolean> {
  if (claim) return sqlTrue(claim.expired);
  if (item.claimExpiresAt === null || item.claimExpiresAt === undefined) return false;
  const [row] = await executeRows<{ expired: unknown }>(
    tx,
    sql`SELECT (claim_expires_at IS NOT NULL AND claim_expires_at <= NOW()) AS expired
          FROM queue_items WHERE id = ${item.id}`,
  );
  return sqlTrue(row?.expired);
}

function invalidQueueTransition(
  item: QueueItem,
  event: QueueItemEvent,
): QueueTransitionOutcome {
  const current = item.status as QueueItemState;
  return {
    ok: false,
    reason: 'not_available',
    code: 'invalid_transition',
    current,
    allowedEvents: allowedQueueItemEvents(current),
    item,
  };
}

/**
 * Ferme les sessions actives d'un item dans la transaction courante.
 *
 * Utilisée dès qu'un item est libéré, passé ou expiré : la session ne peut pas
 * survivre à son claim. L'ordre des verrous est celui de l'agrégat :
 * item (déjà verrouillé) -> claim (déjà verrouillé) -> sessions.
 *
 * `ended_reason` reste dans la taxonomie fermée de 0056 (`cancelled`,
 * `expired`, `reassigned`).
 *
 * `recordCall` : une session connectée ne disparaît jamais sans compte rendu.
 *   • `always`        — clôture forcée : on écrit toujours un appel neutre ;
 *   • `if_connected`  — expiration : on n'écrit que si l'appel a décroché ;
 *   • `never`         — aucune écriture (réservé aux appels jamais connectés).
 */
async function closeActiveSessionsForItemInTx(
  tx: any,
  itemId: number,
  endedReason: 'cancelled' | 'expired' | 'reassigned',
  actorUserId: number | null,
  options: {
    recordCall?: 'always' | 'if_connected' | 'never';
    note?: string;
  } = {},
): Promise<number> {
  const recordCall = options.recordCall ?? 'if_connected';
  const sessions = await executeRows<{
    id: number;
    state: string;
    connected_at: Date | string | null;
    client_ref: string | null;
    contact_id: number;
    user_id: number | null;
    queue_item_id: number | null;
    campaign_id: number | null;
    started_at: Date | string | null;
  }>(
    tx,
    sql`SELECT id, state, connected_at, client_ref, contact_id, user_id,
               queue_item_id, campaign_id, started_at
          FROM call_sessions
         WHERE queue_item_id = ${itemId}
           AND state IN ('dialing', 'in_call')
         FOR UPDATE`,
  );

  let closed = 0;
  for (const session of sessions) {
    const endedAt = new Date();
    const connectedAt = session.connected_at ? new Date(session.connected_at) : null;
    const durationSeconds =
      connectedAt && Number.isFinite(connectedAt.getTime())
        ? Math.max(0, Math.floor((endedAt.getTime() - connectedAt.getTime()) / 1_000))
        : 0;
    const [updated] = await tx
      .update(callSessions)
      .set({
        state: 'ended',
        endedAt,
        endedReason,
        durationSeconds,
        updatedAt: endedAt,
      })
      .where(
        and(
          eq(callSessions.id, session.id),
          inArray(callSessions.state, ['dialing', 'in_call']),
        ),
      )
      .returning({ id: callSessions.id });
    if (!updated) continue;
    closed += 1;

    // DATA-PRESERVING : le compte rendu est écrit AVANT la transition de
    // session, dans la même transaction. Un rejeu de `/end` retrouvera cette
    // ligne via `session:<id>` et répondra « rejoué », jamais « déjà terminée
    // sans compte rendu ».
    const shouldRecord =
      recordCall === 'always' || (recordCall === 'if_connected' && Boolean(session.connected_at));
    if (shouldRecord) {
      await recordSessionCallInTx(
        tx,
        {
          id: session.id,
          clientRef: session.client_ref,
          contactId: session.contact_id,
          userId: session.user_id,
          queueItemId: session.queue_item_id,
          campaignId: session.campaign_id,
          startedAt: session.started_at,
          connectedAt: session.connected_at,
        },
        {
          notes: options.note ?? `Session clôturée automatiquement (${endedReason}).`,
          endedAt,
          durationSeconds,
        },
      );
    }

    await appendCallSessionTransition(tx, {
      sessionId: session.id,
      from: session.state as CallSessionState,
      to: 'ended',
      // La machine n'a que `cancel` et `expire` comme sorties système.
      event: endedReason === 'expired' ? 'expire' : 'cancel',
      actorUserId,
      reason: endedReason,
      after: { endedReason, queueItemId: itemId, callRecorded: shouldRecord },
    });
  }
  return closed;
}

/**
 * LE TRANSITIONNEUR UNIQUE de `queue_items`.
 *
 * Toutes les écritures de statut (hors claim initial, exécuté par `claimOnce`
 * avec ses quotas) passent ici : in_progress, release, expire, complete, skip.
 * Il verrouille l'item puis le claim, vérifie l'ownership, refuse un claim
 * expiré (en le relâchant), ferme les sessions actives quand la fiche quitte
 * l'agent, applique la mise à jour puis écrit journal + audit DANS LA MÊME
 * TRANSACTION.
 *
 * IDEMPOTENCE : la clé est cherchée AVANT le contrôle d'ownership et l'état
 * attendu. Après un release/skip, l'item n'appartient plus à l'agent ; le rejeu
 * de SA clé doit pourtant rester un no-op 200, pas un 404.
 */
export async function applyQueueItemTransitionInTx(
  tx: any,
  input: {
    itemId: number;
    event: QueueItemEvent;
    userId: number | null;
    expectedFrom?: QueueItemState | null;
    idempotencyKey?: string | null;
    outcome?: string | null;
    admin?: boolean;
    reason?: string | null;
    ttlSeconds?: number;
    /** Réservé au balayage : pas de contrôle d'ownership. */
    system?: boolean;
    /**
     * Réaffectation A→B : l'ownership du prospect est transféré par l'appelant
     * dans la même transaction. Le transitionneur ne doit pas repasser par un
     * retour à vide (deux lignes d'historique au lieu d'une).
     */
    skipContactRestore?: boolean;
    /**
     * ADMIN uniquEMENT — libérer/passer une fiche pendant un appel actif.
     * Sans ce drapeau, la transition est refusée en `active_call` : clore la
     * session en silence détruirait le compte rendu de l'agent.
     */
    force?: boolean;
    /**
     * Complétion TARDIVE d'un claim expiré par la session qui le détient
     * encore : le compte rendu est conservé et la fiche est terminée.
     */
    lateCompletion?: boolean;
    /**
     * `endSession` peut trouver l'item déjà terminé par un autre chemin. Dans
     * ce cas la complétion est un succès idempotent, JAMAIS un conflit de clé :
     * le compte rendu doit pouvoir être écrit. Réservé aux appelants qui ont
     * déjà validé la session (propriété) et l'id de l'item.
     */
    terminalReplay?: boolean;
  },
): Promise<QueueTransitionOutcome> {
  if (input.event === 'claim') {
    // Le claim exige la sélection/quota atomique de `claimOnce` ; il ne doit
    // jamais être fabriqué ici sans ligne `queue_claims`.
    return { ok: false, reason: 'not_available', code: 'invalid_transition', current: 'pending' };
  }
  // VERROU D'AGRÉGAT D'ABORD : toutes les transactions qui touchent ce
  // prospect prennent la même clé consultative avant le moindre FOR UPDATE.
  await lockQueueItemAggregateInTx(tx, input.itemId);
  // ORDRE DE VERROU UNIQUE : item -> claim -> session active.
  const [item] = await tx
    .select()
    .from(queueItems)
    .where(eq(queueItems.id, input.itemId))
    .for('update');
  if (!item) return { ok: false, reason: 'not_found' };

  const current = item.status as QueueItemState;

  // Item déjà terminal : `endSession` a déjà validé la session et l'item. Une
  // clé d'idempotence DIFFÉRENTE (l'item a été terminé par un autre chemin)
  // ne doit pas transformer un compte rendu valide en conflit permanent.
  if (input.terminalReplay && isTerminalQueueItemState(current)) {
    return {
      ok: true,
      item,
      alreadyCompleted: current === 'done',
      replayed: true,
      claimId: null,
    };
  }

  // Rejeu SCOPÉ à l'item : deux fiches peuvent porter la même clé client.
  if (input.idempotencyKey) {
    const [existing] = await tx
      .select()
      .from(queueItemTransitions)
      .where(
        and(
          eq(queueItemTransitions.queueItemId, input.itemId),
          eq(queueItemTransitions.idempotencyKey, input.idempotencyKey),
        ),
      )
      .limit(1);
    if (existing) {
      if (existing.event === input.event) {
        return {
          ok: true,
          item,
          alreadyCompleted: input.event === 'complete',
          replayed: true,
          transition: existing,
          claimId: existing.claimId ?? null,
        };
      }
      return {
        ok: false,
        reason: 'not_available',
        code: 'idempotency_conflict',
        current,
        allowedEvents: [],
        item,
      };
    }
  }

  const claim = await findActiveClaim(tx, input.itemId, { forUpdate: true });
  const ownerId = claim?.user_id ?? item.assignedTo ?? null;
  const admin = Boolean(input.admin) || input.system === true;

  if (!admin && ownerId !== input.userId) {
    return { ok: false, reason: 'not_found' };
  }

  // Une complétion DÉJÀ faite est idempotente SANS clé, ou avec la clé qui a
  // réellement produit la transition (traitée ci-dessus). Une AUTRE clé sur un
  // item déjà terminé reste un conflit explicite : le client croit avoir
  // complété un travail qui n'est pas celui-ci.
  if (input.event === 'complete' && current === 'done') {
    if (input.idempotencyKey) {
      return {
        ok: false,
        reason: 'not_available',
        code: 'idempotency_conflict',
        current,
        allowedEvents: [],
        item,
      };
    }
    return {
      ok: true,
      item,
      alreadyCompleted: true,
      replayed: true,
      claimId: claim?.id ?? null,
    };
  }

  if (input.expectedFrom && current !== input.expectedFrom) {
    return {
      ok: false,
      reason: 'not_available',
      code: 'stale_state',
      current,
      allowedEvents: allowedQueueItemEvents(current),
      item,
    };
  }

  // LIBÉRATION / SKIP / COMPLÉTION PENDANT UN APPEL : refus explicite. L'ancien
  // code fermait la session sans écrire `calls` ; le rapport de l'agent était
  // perdu et son `/end` suivant répondait `session_already_ended`. Seul un admin
  // explicite (`force: true`) peut clore la session — et il écrit alors le
  // compte rendu factuel avant de libérer la fiche.
  //
  // La COMPLÉTION est incluse : `POST /queue/:id/complete` ne doit pas libérer
  // le claim pendant que la session est encore `in_call`. Sans cette garde,
  // une réaffectation suivante trouvait `claim = null` et répondait 200 alors
  // que l'appel était toujours vivant.
  if (
    (input.event === 'release' || input.event === 'skip' || input.event === 'complete')
    && input.force !== true
  ) {
    const [activeSession] = await executeRows<{ id: number }>(
      tx,
      sql`SELECT id FROM call_sessions
           WHERE queue_item_id = ${input.itemId}
             AND state IN ('dialing', 'in_call')
           ORDER BY id
           LIMIT 1
           FOR UPDATE`,
    );
    if (activeSession) {
      return {
        ok: false,
        reason: 'not_available',
        code: 'active_call',
        current,
        allowedEvents: allowedQueueItemEvents(current),
        item,
        sessionId: activeSession.id,
      };
    }
  }

  // Start/complete après l'échéance : refus explicite 409 et RELÂCHEMENT du
  // claim dans la même transaction. Sans ce relâchement, l'agent ne pourrait
  // ni terminer ni reprendre la fiche avant le prochain tick du worker.
  // `lateCompletion` est l'exception DATA-PRESERVING de `/end` : la session
  // courante possède encore le claim (même expiré), elle termine donc la fiche
  // et le compte rendu n'est pas perdu.
  if ((input.event === 'start' || input.event === 'complete')
      && input.lateCompletion !== true
      && current !== 'pending'
      && (await claimIsExpired(tx, item, claim))) {
    await closeActiveSessionsForItemInTx(tx, input.itemId, 'expired', input.userId);
    if (claim) {
      await tx
        .update(queueClaims)
        .set({ releasedAt: new Date(), releaseReason: 'expired' })
        .where(eq(queueClaims.id, claim.id));
    }
    const [released] = await tx
      .update(queueItems)
      .set({
        status: 'pending',
        assignedTo: null,
        claimedAt: null,
        claimExpiresAt: null,
        lastOutcome: 'expired',
        updatedAt: new Date(),
      })
      .where(eq(queueItems.id, input.itemId))
      .returning();
    await restoreContactOwnership(
      tx,
      item.contactId,
      claim?.user_id ?? null,
      Boolean(claim?.contact_reassigned),
      input.userId ?? 0,
      'queue_expired',
    );
    await appendQueueItemTransition(tx, {
      itemId: input.itemId,
      from: current,
      to: 'pending',
      event: 'expire',
      actorUserId: input.userId,
      claimId: claim?.id ?? null,
      reason: 'claim_expired',
    });
    return {
      ok: false,
      reason: 'not_available',
      code: 'claim_expired',
      current: 'pending',
      allowedEvents: ['claim'],
      item: released,
    };
  }

  const definition = findQueueItemTransition(current, input.event);
  if (!definition) return invalidQueueTransition(item, input.event);
  // Les transitions `systemOnly` (expire, retrait d'une fiche `pending`) ne
  // sont jamais déclenchables par un agent via une route : `admin` est un rôle
  // utilisateur, pas une autorisation de contourner la machine.
  if (definition.systemOnly && input.system !== true) {
    return invalidQueueTransition(item, input.event);
  }

  const ttlSeconds = Math.min(
    Math.max(Number(input.ttlSeconds ?? DEFAULT_CLAIM_TTL_SECONDS), 30),
    86_400,
  );
  const patch: Record<string, unknown> = {
    status: definition.to,
    updatedAt: new Date(),
  };

  if (input.event === 'start') {
    // La session peut durer `ttlSeconds` : le claim et l'item doivent expirer
    // APRÈS elle, avec une marge. Sinon /end trouve un claim déjà expiré.
    const claimTtlSeconds = ttlSeconds + CLAIM_SESSION_SAFETY_MARGIN_SECONDS;
    patch.claimExpiresAt = sql`GREATEST(COALESCE(claim_expires_at, NOW()), NOW() + (${claimTtlSeconds} * INTERVAL '1 second'))`;
    if (claim) {
      await executeRows(
        tx,
        sql`UPDATE queue_claims
               SET expires_at = GREATEST(expires_at, NOW() + (${claimTtlSeconds} * INTERVAL '1 second'))
             WHERE id = ${claim.id} AND released_at IS NULL`,
      );
    }
  }

  if (input.event === 'release') {
    patch.assignedTo = null;
    patch.claimedAt = null;
    patch.claimExpiresAt = null;
    patch.lastOutcome = input.reason ?? item.lastOutcome;
  }

  if (input.event === 'skip') {
    patch.assignedTo = null;
    patch.claimedAt = null;
    patch.claimExpiresAt = null;
    patch.dueAt = null;
    patch.lastOutcome = input.outcome?.trim() || 'skipped';
  }

  if (input.event === 'complete') {
    patch.assignedTo = claim?.user_id ?? item.assignedTo ?? input.userId;
    patch.claimedAt = null;
    patch.claimExpiresAt = null;
    patch.lastOutcome = input.outcome?.trim() || item.lastOutcome || 'done';
  }

  if (input.event === 'expire') {
    patch.assignedTo = null;
    patch.claimedAt = null;
    patch.claimExpiresAt = null;
    patch.lastOutcome = input.reason ?? 'expired';
  }

  // La session ne survit jamais à la sortie de la fiche : release (y compris
  // réaffectation), skip et expire la terminent dans la MÊME transaction.
  // Une session CONNECTÉE laisse toujours un compte rendu `calls` : la clore
  // sans écriture détruirait le travail de l'agent. Une session jamais
  // connectée peut être close sans appel (aucune conversation n'a eu lieu).
  if (input.event === 'release' || input.event === 'skip' || input.event === 'expire') {
    const endedReason =
      input.event === 'expire'
        ? 'expired'
        : input.event === 'release' && input.reason === 'reassigned'
          ? 'reassigned'
          : 'cancelled';
    await closeActiveSessionsForItemInTx(tx, input.itemId, endedReason, input.userId, {
      recordCall: input.force === true ? 'always' : 'if_connected',
      note:
        input.force === true
          ? `Clôture forcée par l’administration (#${input.userId ?? 'système'}) : ${input.reason ?? input.event}.`
          : `Session clôturée automatiquement (${endedReason}).`,
    });
  }

  const [updated] = await tx
    .update(queueItems)
    .set(patch)
    .where(eq(queueItems.id, input.itemId))
    .returning();

  let releaseReason: 'completed' | 'released' | 'skipped' | 'expired' | null = null;
  if (input.event === 'complete') releaseReason = 'completed';
  else if (input.event === 'release') releaseReason = 'released';
  else if (input.event === 'skip') releaseReason = 'skipped';
  else if (input.event === 'expire') releaseReason = 'expired';

  if (claim && releaseReason) {
    await tx
      .update(queueClaims)
      .set({ releasedAt: new Date(), releaseReason })
      .where(eq(queueClaims.id, claim.id));
  }

  if (!input.skipContactRestore && definition.effects.includes('restore_contact_ownership')) {
    await restoreContactOwnership(
      tx,
      item.contactId,
      claim?.user_id ?? null,
      Boolean(claim?.contact_reassigned),
      input.userId ?? 0,
      input.event === 'skip' ? 'queue_skip' : input.event === 'expire' ? 'queue_expired' : 'queue_release',
    );
  }

  const journal = await appendQueueItemTransition(tx, {
    itemId: input.itemId,
    from: current,
    to: definition.to,
    event: input.event,
    actorUserId: input.userId,
    claimId: claim?.id ?? null,
    reason: input.reason ?? null,
    idempotencyKey: input.idempotencyKey ?? null,
    after: input.event === 'complete' ? { outcome: updated.lastOutcome } : undefined,
  });

  return {
    ok: true,
    item: updated,
    transition: journal.row,
    replayed: journal.replayed,
    claimId: claim?.id ?? null,
  };
}

/** Passe l'item de `claimed` à `in_progress` au démarrage d'une session. */
export async function beginQueueItemSessionInTx(
  tx: any,
  input: {
    itemId: number;
    userId: number;
    admin?: boolean;
    ttlSeconds?: number;
  },
): Promise<QueueTransitionOutcome> {
  await lockQueueItemAggregateInTx(tx, input.itemId);
  const [item] = await tx
    .select()
    .from(queueItems)
    .where(eq(queueItems.id, input.itemId))
    .for('update');
  if (!item) return { ok: false, reason: 'not_found' };

  const current = item.status as QueueItemState;
  const claim = await findActiveClaim(tx, input.itemId, { forUpdate: true });
  const ownerId = claim?.user_id ?? item.assignedTo ?? null;
  if (!input.admin && ownerId !== input.userId) return { ok: false, reason: 'not_found' };

  // Le claim doit survivre à la session dans LES DEUX branches. Sans cette
  // extension, une reprise `in_progress` gardait l'ancienne échéance et `/end`
  // tombait sur un claim expiré en pleine conversation.
  const ttlSeconds = Math.min(
    Math.max(Number(input.ttlSeconds ?? DEFAULT_CLAIM_TTL_SECONDS), 30),
    86_400,
  );
  const claimTtlSeconds = ttlSeconds + CLAIM_SESSION_SAFETY_MARGIN_SECONDS;
  const extendClaimTtl = async (): Promise<void> => {
    await tx
      .update(queueItems)
      .set({
        claimExpiresAt: sql`GREATEST(COALESCE(claim_expires_at, NOW()), NOW() + (${claimTtlSeconds} * INTERVAL '1 second'))` as unknown as Date,
        updatedAt: new Date(),
      })
      .where(eq(queueItems.id, input.itemId));
    if (claim) {
      await executeRows(
        tx,
        sql`UPDATE queue_claims
               SET expires_at = GREATEST(expires_at, NOW() + (${claimTtlSeconds} * INTERVAL '1 second'))
             WHERE id = ${claim.id} AND released_at IS NULL`,
      );
    }
  };

  if (isTerminalQueueItemState(current)) {
    return {
      ok: false,
      reason: 'not_available',
      code: 'queue_item_unavailable',
      current,
      allowedEvents: [],
      item,
    };
  }
  if (current === 'pending') {
    return {
      ok: false,
      reason: 'not_available',
      code: 'queue_item_not_claimed',
      current,
      allowedEvents: ['claim'],
      item,
    };
  }
  if (current === 'in_progress') {
    const [active] = await tx
      .select({ id: callSessions.id })
      .from(callSessions)
      .where(
        and(
          eq(callSessions.queueItemId, input.itemId),
          inArray(callSessions.state, ['dialing', 'in_call']),
        ),
      )
      .limit(1);
    if (active) {
      return {
        ok: false,
        reason: 'not_available',
        code: 'session_active',
        current,
        allowedEvents: [],
        item,
      };
    }
    // Démarrage rejoué : la session active éventuelle est arbitrée par l'index
    // unique `call_sessions_one_active_per_item`. Un claim expiré, lui, doit
    // être relâché même dans cet état (sinon on rappellerait sur une fiche que
    // le balayage peut rendre à un pair à tout moment).
    if (await claimIsExpired(tx, item, claim)) {
      return applyQueueItemTransitionInTx(tx, {
        itemId: input.itemId,
        event: 'expire',
        userId: null,
        system: true,
        reason: 'claim_expired',
      }).then((expired) => ({
        ok: false,
        reason: 'not_available' as const,
        code: 'claim_expired',
        current: 'pending' as const,
        allowedEvents: ['claim'] as const,
        item: expired.item,
      }));
    }
    // BRANCHE `in_progress` : la session reprend (F5, second onglet). Le claim
    // est prolongé ici aussi, pas seulement au premier `start`.
    await extendClaimTtl();
    return { ok: true, item, claimId: claim?.id ?? null };
  }

  const started = await applyQueueItemTransitionInTx(tx, {
    itemId: input.itemId,
    event: 'start',
    userId: input.userId,
    admin: input.admin,
    ttlSeconds: input.ttlSeconds,
    expectedFrom: 'claimed',
  });
  return { ...started, claimId: claim?.id ?? started.claimId ?? null };
}

/** Complète un item dans la transaction de l'appelant (fin de session). */
export async function completeQueueItemInTx(
  tx: any,
  input: {
    userId: number;
    itemId: number;
    outcome?: string | null;
    admin?: boolean;
    idempotencyKey?: string | null;
    expectedFrom?: QueueItemState | null;
    /** `/end` : claim expiré détenu par cette session — complétion tardive. */
    lateCompletion?: boolean;
    /** `/end` : item déjà done/skipped par un autre chemin — succès idempotent. */
    terminalReplay?: boolean;
  },
): Promise<QueueTransitionOutcome> {
  return applyQueueItemTransitionInTx(tx, {
    itemId: input.itemId,
    event: 'complete',
    userId: input.userId,
    outcome: input.outcome ?? null,
    admin: input.admin,
    idempotencyKey: input.idempotencyKey ?? null,
    expectedFrom: input.expectedFrom,
    lateCompletion: input.lateCompletion,
    terminalReplay: input.terminalReplay,
  });
}

/** Libère un item dans la transaction de l'appelant (annulation de session). */
export async function releaseQueueItemInTx(
  tx: any,
  input: { userId: number; itemId: number; admin?: boolean; reason?: string | null; force?: boolean },
): Promise<QueueTransitionOutcome> {
  return applyQueueItemTransitionInTx(tx, {
    itemId: input.itemId,
    event: 'release',
    userId: input.userId,
    admin: input.admin,
    reason: input.reason ?? null,
    force: input.force,
  });
}

/**
 * Skip un item dans la transaction de l'appelant.
 *
 * Utilisé par les processus système (refus d'un test candidat, anonymisation)
 * qui doivent écrire une transition RÉELLE et son audit, jamais un UPDATE de
 * statut brut. `outcome` conserve le motif métier dans `last_outcome`.
 */
export async function skipQueueItemInTx(
  tx: any,
  input: {
    itemId: number;
    userId: number | null;
    reason?: string | null;
    outcome?: string | null;
    admin?: boolean;
    system?: boolean;
    idempotencyKey?: string | null;
    /** Système/admin : clore un appel actif en écrivant son compte rendu. */
    force?: boolean;
  },
): Promise<QueueTransitionOutcome> {
  return applyQueueItemTransitionInTx(tx, {
    itemId: input.itemId,
    event: 'skip',
    userId: input.userId,
    reason: input.reason ?? null,
    outcome: input.outcome ?? null,
    admin: input.admin,
    system: input.system,
    idempotencyKey: input.idempotencyKey ?? null,
    force: input.force,
  });
}

export interface ContactQueueCleanupResult {
  contactIds: number[];
  skippedItems: number;
  releasedClaims: number;
}

/**
 * NETTOIE LA FILE D'UN PROSPECT QUI SORT DU PÉRIMÈTRE ACTIF.
 *
 * Appelé par l'archivage (unitaire/groupé) et la fusion, DANS leur transaction.
 * Un prospect archivé ou fusionné ne doit plus être claimable : ses claims
 * actifs sont libérés avec un motif système (`archived` / `merged`) et chaque
 * item encore actionnable sort par l'EXÉCUTEUR de la machine (`skip` système),
 * jamais par un UPDATE de statut brut. Les items `done`/`skipped` restent
 * l'historique et ne sont pas réécrits.
 *
 * L'ordre suit `aggregateLock.ts` : verrou d'agrégat (réentrant si l'appelant
 * l'a déjà pris) → claims → items. Une erreur de transition remonte et annule
 * la transaction d'archivage : on ne peut pas laisser un prospect invisible
 * avec une fiche encore claimable.
 */
export async function cleanupContactQueueInTx(
  tx: any,
  input: {
    contactIds: readonly number[];
    actorUserId: number | null;
    /** Motif système stable : `archived`, `merged`, `anonymized`… */
    reason: string;
    outcome?: string | null;
  },
): Promise<ContactQueueCleanupResult> {
  const contactIds = [...new Set(
    input.contactIds.filter((id) => Number.isInteger(id) && id > 0),
  )].sort((left, right) => left - right);

  if (contactIds.length === 0) {
    return { contactIds: [], skippedItems: 0, releasedClaims: 0 };
  }

  await acquireContactAggregateLocksInTx(tx, contactIds);

  const activeItems = await tx
    .select({ id: queueItems.id })
    .from(queueItems)
    .where(and(
      inArray(queueItems.contactId, contactIds),
      inArray(queueItems.status, ['pending', 'claimed', 'in_progress']),
    ))
    .orderBy(queueItems.id);

  if (activeItems.length === 0) {
    return { contactIds, skippedItems: 0, releasedClaims: 0 };
  }

  const itemIds = activeItems.map((item: { id: number }) => item.id);

  // Les claims sont libérés AVANT le skip : l'index « un seul claim actif par
  // fiche » reste vrai à tout instant, et le motif métier n'est pas écrasé par
  // le `skipped` générique de l'exécuteur.
  const releasedClaims = await tx
    .update(queueClaims)
    .set({ releasedAt: sql`now()`, releaseReason: input.reason })
    .where(and(
      inArray(queueClaims.queueItemId, itemIds),
      isNull(queueClaims.releasedAt),
    ))
    .returning({ id: queueClaims.id });

  for (const item of activeItems) {
    const skipped = await skipQueueItemInTx(tx, {
      itemId: item.id,
      userId: input.actorUserId,
      system: true,
      force: true,
      reason: input.reason,
      outcome: input.outcome ?? input.reason,
      idempotencyKey: `contact_queue_cleanup:${input.reason}:${item.id}`,
    });
    if (!skipped.ok) {
      throw new QueueError(
        409,
        skipped.code ?? 'queue_cleanup_failed',
        `Nettoyage de la file impossible pour l’item #${item.id}`,
        {
          current: skipped.current ?? null,
          allowedEvents: skipped.allowedEvents ?? [],
        },
      );
    }
  }

  return {
    contactIds,
    skippedItems: activeItems.length,
    releasedClaims: releasedClaims.length,
  };
}

/** Expire un item (balayage système). */
export async function expireQueueItemInTx(
  tx: any,
  input: { itemId: number; actorId?: number | null; reason?: string | null },
): Promise<QueueTransitionOutcome> {
  return applyQueueItemTransitionInTx(tx, {
    itemId: input.itemId,
    event: 'expire',
    userId: input.actorId ?? null,
    system: true,
    reason: input.reason ?? 'expired',
  });
}

/** Libération volontaire : la fiche redevient disponible pour les autres. */
export async function releaseItem(
  userId: number,
  itemId: number,
  options: {
    admin?: boolean;
    expectedFrom?: QueueItemState;
    reason?: string | null;
    idempotencyKey?: string | null;
    /** Admin : libérer pendant un appel en écrivant le compte rendu. */
    force?: boolean;
  } = {},
): Promise<ItemActionResult> {
  const result = await db.transaction((tx) =>
    applyQueueItemTransitionInTx(tx, {
      itemId,
      event: 'release',
      userId,
      admin: options.admin,
      expectedFrom: options.expectedFrom,
      reason: options.reason ?? null,
      idempotencyKey: options.idempotencyKey ?? null,
      force: options.force,
    }),
  );

  // Un rejeu idempotent ne produit ni seconde ligne de journal ni événement.
  if (result.ok && result.item && !result.replayed) {
    await emitQueueEvent('queue.released', {
      summary: `File : ${result.item.id} libéré par l'agent #${userId}`,
      contactId: result.item.contactId,
      payload: {
        queueItemId: result.item.id,
        campaignId: result.item.campaignId,
        userId,
        reason: 'released',
      },
    });
  }
  return result;
}

/** Skip : la fiche ne revient pas dans la file de cette campagne. */
export async function skipItem(
  userId: number,
  itemId: number,
  options: {
    admin?: boolean;
    expectedFrom?: QueueItemState;
    reason?: string | null;
    idempotencyKey?: string | null;
    outcome?: string | null;
    /** Admin : passer pendant un appel en écrivant le compte rendu. */
    force?: boolean;
  } = {},
): Promise<ItemActionResult> {
  const result = await db.transaction((tx) =>
    applyQueueItemTransitionInTx(tx, {
      itemId,
      event: 'skip',
      userId,
      admin: options.admin,
      expectedFrom: options.expectedFrom,
      reason: options.reason ?? null,
      outcome: options.outcome ?? null,
      idempotencyKey: options.idempotencyKey ?? null,
      force: options.force,
    }),
  );

  if (result.ok && result.item && !result.replayed) {
    await emitQueueEvent('queue.released', {
      summary: `File : ${result.item.id} passé (skip) par l'agent #${userId}`,
      contactId: result.item.contactId,
      payload: {
        queueItemId: result.item.id,
        campaignId: result.item.campaignId,
        userId,
        reason: 'skipped',
      },
    });
  }
  return result;
}

/**
 * ANNULE UN SKIP RÉCENT — protection contre le passage accidentel.
 *
 * Depuis SM3, `skipped` est TERMINAL : on ne réécrit jamais l'item. L'undo
 * CRÉE un nouvel item `pending` (même campagne/contact), réservé à l'agent,
 * dans la fenêtre de 60 s et seulement si aucun travail n'a repris la fiche.
 * L'ancien item reste `skipped` comme preuve de l'action initiale.
 */
export async function undoSkippedItem(userId: number, itemId: number): Promise<ItemActionResult> {
  const result = await db.transaction(async (tx): Promise<ItemActionResult> => {
    await lockQueueItemAggregateInTx(tx, itemId);
    const [item] = await tx.select().from(queueItems).where(eq(queueItems.id, itemId)).for('update');
    if (!item) return { ok: false, reason: 'not_found' };
    if (item.status !== 'skipped') {
      return {
        ok: false,
        reason: 'not_available',
        code: 'invalid_transition',
        current: item.status as QueueItemState,
        allowedEvents: [],
      };
    }

    const since = new Date(Date.now() - 60_000);
    const [claim] = await tx
      .select()
      .from(queueClaims)
      .where(
        and(
          eq(queueClaims.queueItemId, itemId),
          eq(queueClaims.userId, userId),
          eq(queueClaims.releaseReason, 'skipped'),
          gte(queueClaims.releasedAt, since),
        ),
      )
      .orderBy(desc(queueClaims.releasedAt))
      .limit(1);
    if (!claim) return { ok: false, reason: 'not_available' };

    const [active] = await tx
      .select({ id: queueClaims.id })
      .from(queueClaims)
      .where(
        and(
          eq(queueClaims.queueItemId, itemId),
          isNull(queueClaims.releasedAt),
          sql`${queueClaims.expiresAt} > NOW()`,
        ),
      )
      .limit(1);
    if (active) return { ok: false, reason: 'not_available' };

    const [maxRow] = await executeRows<{ max_position: number | null }>(
      tx,
      sql`SELECT COALESCE(MAX(position), 0) AS max_position
            FROM queue_items WHERE campaign_id = ${item.campaignId}`,
    );

    try {
      const [created] = await tx
        .insert(queueItems)
        .values({
          campaignId: item.campaignId,
          contactId: item.contactId,
          assignedTo: userId,
          status: 'pending',
          priorityScore: item.priorityScore,
          position: Number(maxRow?.max_position ?? 0) + 1,
          attempts: item.attempts,
          dueAt: item.dueAt,
          lastOutcome: null,
          updatedAt: new Date(),
        })
        .returning();

      await auditQueueItemEvent(tx, {
        itemId: created.id,
        action: 'undo_skip',
        actorUserId: userId,
        before: { previousItemId: item.id, previousStatus: 'skipped' },
        after: { status: 'pending', assignedTo: userId },
      });

      return { ok: true, item: created };
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') {
        return { ok: false, reason: 'not_available' };
      }
      throw error;
    }
  });

  if (result.ok && result.item) {
    await emitQueueEvent('queue.released', {
      summary: `File : skip annulé, nouvel item ${result.item.id} pour l'agent #${userId}`,
      contactId: result.item.contactId,
      payload: {
        queueItemId: result.item.id,
        campaignId: result.item.campaignId,
        userId,
        reason: 'undo_skip',
        previousItemId: itemId,
      },
    });
  }
  return result;
}

export interface CompleteOptions {
  outcome?: string | null;
  admin?: boolean;
  expectedFrom?: QueueItemState;
  /** Idempotence de la complétion : même clé = même transition. */
  idempotencyKey?: string | null;
}

export interface CompleteResult extends ItemActionResult {
  alreadyCompleted?: boolean;
  replayed?: boolean;
}

/**
 * CONTRAT P1.2 — `POST /api/queue/:id/complete`
 *
 * Appelée après l'enregistrement de l'appel (ou depuis la fiche prospect).
 * - `outcome` : résultat de l'appel, recopié dans `queue_items.last_outcome` ;
 * - idempotent : rejouer la complétion d'un item déjà `done` répond ok. Avec
 *   une `idempotencyKey`, seule la MÊME clé est un rejeu ; une autre clé est un
 *   conflit 409 `idempotency_conflict` ;
 * - un claim expiré REFUSE la complétion (409 `claim_expired`) et relâche la
 *   fiche : l'agent ne peut pas « terminer » un travail qu'un pair a pu
 *   reprendre entre-temps. La reprise passe par `claim`.
 * - ne retire PAS le contact à l'agent : un travail terminé reste son
 *   portefeuille (c'est l'inverse d'un release).
 */
export async function completeItem(
  userId: number,
  itemId: number,
  options: CompleteOptions = {},
): Promise<CompleteResult> {
  const outcome = options.outcome?.trim() || null;

  const result = await db.transaction((tx) =>
    completeQueueItemInTx(tx, {
      userId,
      itemId,
      outcome,
      admin: options.admin,
      expectedFrom: options.expectedFrom,
      idempotencyKey: options.idempotencyKey ?? null,
    }),
  );

  if (result.ok && result.item && !result.alreadyCompleted) {
    await emitQueueEvent('queue.completed', {
      summary: `File : ${result.item.id} terminé par l'agent #${userId}${result.item.lastOutcome ? ` (${result.item.lastOutcome})` : ''}`,
      contactId: result.item.contactId,
      payload: {
        queueItemId: result.item.id,
        campaignId: result.item.campaignId,
        userId,
        outcome: result.item.lastOutcome,
      },
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Expiration des claims (worker 60 s)
// ---------------------------------------------------------------------------

export interface ExpiryResult {
  expiredClaims: number;
  releasedItems: number;
  /** Sessions actives clôturées par le balayage (claim lié ou non). */
  expiredSessions: number;
  items: Array<{ itemId: number; contactId: number; campaignId: number; userId: number | null }>;
  sessions: Array<{ sessionId: number; contactId: number; userId: number | null; queueItemId: number | null }>;
}

interface StaleSessionRow {
  id: number;
  state: string;
  client_ref: string | null;
  contact_id: number;
  user_id: number | null;
  queue_item_id: number | null;
  campaign_id: number | null;
  started_at: Date | string | null;
  connected_at: Date | string | null;
}

/** Clôt une session active par expiration, journal + audit dans la transaction. */
async function expireSessionInTx(
  tx: any,
  session: StaleSessionRow,
  actorId: number | null,
): Promise<StaleSessionRow | null> {
  const [updated] = await tx
    .update(callSessions)
    .set({
      state: 'ended',
      endedAt: new Date(),
      endedReason: 'expired',
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(callSessions.id, session.id),
        inArray(callSessions.state, ['dialing', 'in_call']),
      ),
    )
    .returning();
  if (!updated) return null;

  // Durée factuelle : la même règle que `computeDurationSeconds`, sans importer
  // le service des appels (le balayage ne doit pas créer de cycle de modules).
  const endedAt = new Date();
  const connectedAt = session.connected_at ? new Date(session.connected_at) : null;
  const durationSeconds =
    connectedAt && Number.isFinite(connectedAt.getTime())
      ? Math.max(0, Math.floor((endedAt.getTime() - connectedAt.getTime()) / 1_000))
      : 0;

  const [withDuration] = await tx
    .update(callSessions)
    .set({ durationSeconds, endedAt, updatedAt: endedAt })
    .where(eq(callSessions.id, session.id))
    .returning();

  // Une session CONNECTÉE laisse une trace d'appel, même expirée : la durée et
  // le prospect sont factuels. Une session jamais connectée n'a produit aucune
  // conversation et peut être close sans compte rendu.
  if (session.connected_at) {
    await recordSessionCallInTx(
      tx,
      {
        id: session.id,
        clientRef: session.client_ref,
        contactId: session.contact_id,
        userId: session.user_id,
        queueItemId: session.queue_item_id,
        campaignId: session.campaign_id,
        startedAt: session.started_at,
        connectedAt: session.connected_at,
      },
      {
        notes: 'Session expirée côté serveur : résultat non saisi par l’agent.',
        endedAt,
        durationSeconds,
      },
    );
  }

  await appendCallSessionTransition(tx, {
    sessionId: session.id,
    from: session.state as CallSessionState,
    to: 'ended',
    event: 'expire',
    actorUserId: actorId,
    reason: 'expired',
    after: { durationSeconds, endedReason: 'expired' },
  });

  return {
    ...session,
    state: 'ended',
    connected_at: withDuration?.connectedAt ?? session.connected_at,
    started_at: withDuration?.startedAt ?? session.started_at,
  };
}

/**
 * UN SEUL BALAYAGE POUR LES DEUX AGREGATS.
 *
 * ORDRE DE VERROU IDENTIQUE PARTOUT : item -> claim -> session active.
 * L'ancien balayage verrouillait claim -> session -> item alors que la
 * complétion verrouillait item -> claim : deux ticks pouvaient se bloquer
 * mutuellement. Ici :
 *   1. une lecture SANS VERROU choisit les candidats (aucun locks pendant le
 *      scan des grands ensembles) ;
 *   2. chaque candidat est traité dans SA transaction, avec `FOR UPDATE SKIP
 *      LOCKED` sur l'item puis le claim puis les sessions.
 *
 * RÈGLES MÉTIER :
 *   - un claim couvert par une session active NON expirée n'est JAMAIS expiré ;
 *   - un claim expiré est TOUJOURS libéré, même si l'item est déjà done/skipped
 *     (sinon il serait re-sélectionné à chaque tick et ne partirait jamais) ;
 *   - une session ne libère la fiche que si `session.claim_id` est le claim
 *     actif (une ancienne session ne peut pas voler le claim d'un nouvel agent) ;
 *   - `NOW()` (horloge base) décide de l'expiration ; `now` ne sert qu'aux clés
 *     de déduplication des événements.
 */
export async function expireStaleClaims(now: Date = new Date()): Promise<ExpiryResult> {
  const released: ExpiryResult['items'] = [];
  const sessionsExpired: ExpiryResult['sessions'] = [];
  let expiredClaims = 0;

  const sessionExpiredInTx = async (tx: any, sessionId: number): Promise<boolean> => {
    const [row] = await executeRows<{ expired: unknown }>(
      tx,
      sql`SELECT (expires_at IS NOT NULL AND expires_at <= NOW()) AS expired
            FROM call_sessions WHERE id = ${sessionId}`,
    );
    return sqlTrue(row?.expired);
  };

  // -------------------------------------------------------------------------
  // 1. Claims expirés, hors session active non expirée
  // -------------------------------------------------------------------------
  const claimCandidates = await executeRows<{ id: number; queue_item_id: number }>(
    db,
    sql`SELECT qc.id, qc.queue_item_id
          FROM queue_claims qc
         WHERE qc.released_at IS NULL
           AND qc.expires_at <= NOW()
           AND NOT EXISTS (
                 SELECT 1 FROM call_sessions cs
                  WHERE cs.claim_id = qc.id
                    AND cs.state IN ('dialing', 'in_call')
                    AND (cs.expires_at IS NULL OR cs.expires_at > NOW())
               )
         ORDER BY qc.expires_at
         LIMIT 500`,
  );

  for (const candidate of claimCandidates) {
    const outcome = await db.transaction(async (tx) => {
      // Verrou d'agrégat AVANT tout verrou de ligne (contact du candidat).
      await lockQueueItemAggregateInTx(tx, candidate.queue_item_id);
      // item d'abord, puis claim, puis sessions : l'ordre unique.
      const [item] = await tx
        .select()
        .from(queueItems)
        .where(eq(queueItems.id, candidate.queue_item_id))
        .for('update', { skipLocked: true });
      if (!item) return null;

      const claim = await findActiveClaim(tx, item.id, { forUpdate: true, skipLocked: true });
      if (!claim || claim.id !== candidate.id) return null;
      // Le claim a pu être prolongé (start de session) entre le scan et le
      // verrou : on re-vérifie l'échéance sous verrou.
      if (!sqlTrue(claim.expired)) return null;

      // La session qui couvre un claim est identifiée par `claim_id`. Une
      // session ANCIENNE (claim périmé après réaffectation) ne doit pas
      // empêcher le nouveau claim d'expirer.
      const [coveringSession] = await executeRows<{ id: number }>(
        tx,
        sql`SELECT id
              FROM call_sessions
             WHERE claim_id = ${claim.id}
               AND state IN ('dialing', 'in_call')
               AND (expires_at IS NULL OR expires_at > NOW())
             LIMIT 1
             FOR UPDATE`,
      );
      if (coveringSession) return null;

      const localSessions: ExpiryResult['sessions'] = [];
      const activeSessions = await executeRows<StaleSessionRow>(
        tx,
        sql`SELECT id, state, client_ref, contact_id, user_id, queue_item_id, campaign_id,
                   started_at, connected_at
              FROM call_sessions
             WHERE queue_item_id = ${item.id}
               AND state IN ('dialing', 'in_call')
             FOR UPDATE`,
      );
      for (const session of activeSessions) {
        const ended = await expireSessionInTx(tx, session, claim.user_id);
        if (ended) {
          localSessions.push({
            sessionId: ended.id,
            contactId: ended.contact_id,
            userId: ended.user_id,
            queueItemId: ended.queue_item_id,
          });
        }
      }

      let releasedItem: ExpiryResult['items'][number] | null = null;
      if (item.status === 'claimed' || item.status === 'in_progress') {
        const itemResult = await expireQueueItemInTx(tx, {
          itemId: item.id,
          actorId: claim.user_id,
          reason: 'expired',
        });
        if (itemResult.ok && itemResult.item) {
          releasedItem = {
            itemId: itemResult.item.id,
            contactId: itemResult.item.contactId,
            campaignId: itemResult.item.campaignId,
            userId: claim.user_id,
          };
        }
      }

      // TOUJOURS libérer le claim, même si l'item était déjà terminé (done /
      // skipped) : sans cela il reste éternellement candidat à chaque tick.
      await tx
        .update(queueClaims)
        .set({ releasedAt: new Date(), releaseReason: 'expired' })
        .where(and(eq(queueClaims.id, claim.id), isNull(queueClaims.releasedAt)));

      return { item: releasedItem, sessions: localSessions };
    });

    if (!outcome) continue;
    expiredClaims += 1;
    if (outcome.item) released.push(outcome.item);
    sessionsExpired.push(...outcome.sessions);
  }

  // -------------------------------------------------------------------------
  // 2. Sessions actives expirées (claim encore actif ou absent)
  // -------------------------------------------------------------------------
  const sessionCandidates = await executeRows<{ id: number }>(
    db,
    sql`SELECT id
          FROM call_sessions
         WHERE state IN ('dialing', 'in_call')
           AND expires_at IS NOT NULL
           AND expires_at <= NOW()
         ORDER BY expires_at
         LIMIT 500`,
  );

  for (const candidate of sessionCandidates) {
    const outcome = await db.transaction(async (tx) => {
      // Lecture sans verrou pour connaître l'item et le prospect, puis verrou
      // d'agrégat AVANT tout verrou de ligne.
      const [snapshot] = await tx
        .select({ queueItemId: callSessions.queueItemId, contactId: callSessions.contactId })
        .from(callSessions)
        .where(eq(callSessions.id, candidate.id))
        .limit(1);
      if (!snapshot) return null;
      await acquireContactAggregateLocksInTx(tx, snapshot.contactId);

      if (snapshot.queueItemId !== null) {
        const [lockedItem] = await tx
          .select({ id: queueItems.id })
          .from(queueItems)
          .where(eq(queueItems.id, snapshot.queueItemId))
          .for('update', { skipLocked: true });
        if (!lockedItem) return null;
        await findActiveClaim(tx, snapshot.queueItemId, { forUpdate: true, skipLocked: true });
      }

      const [session] = await tx
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, candidate.id))
        .for('update', { skipLocked: true });
      if (!session || (session.state !== 'dialing' && session.state !== 'in_call')) return null;
      if (!(await sessionExpiredInTx(tx, session.id))) return null;

      const ended = await expireSessionInTx(
        tx,
        {
          id: session.id,
          state: session.state,
          client_ref: session.clientRef,
          contact_id: session.contactId,
          user_id: session.userId,
          queue_item_id: session.queueItemId,
          campaign_id: session.campaignId,
          started_at: session.startedAt,
          connected_at: session.connectedAt,
        },
        session.userId,
      );
      if (!ended) return null;

      let releasedItem: ExpiryResult['items'][number] | null = null;
      if (session.queueItemId !== null) {
        // La session ne libère la fiche QUE si elle porte encore le claim
        // actif. Après réaffectation, son claim_id est périmé : on clôt la
        // session sans toucher au travail du nouvel agent. `skipLocked` évite
        // d'attendre un claim en cours de mutation : le prochain tick le verra.
        const activeClaim = await findActiveClaim(tx, session.queueItemId, {
          forUpdate: true,
          skipLocked: true,
        });
        if (session.claimId !== null && activeClaim && activeClaim.id === session.claimId) {
          const itemResult = await expireQueueItemInTx(tx, {
            itemId: session.queueItemId,
            actorId: session.userId,
            reason: 'session_expired',
          });
          if (itemResult.ok && itemResult.item) {
            releasedItem = {
              itemId: itemResult.item.id,
              contactId: itemResult.item.contactId,
              campaignId: itemResult.item.campaignId,
              userId: session.userId,
            };
          }
        }
      }

      return {
        session: {
          sessionId: ended.id,
          contactId: ended.contact_id,
          userId: ended.user_id,
          queueItemId: ended.queue_item_id,
        } satisfies ExpiryResult['sessions'][number],
        item: releasedItem,
      };
    });

    if (!outcome) continue;
    sessionsExpired.push(outcome.session);
    if (outcome.item) released.push(outcome.item);
  }

  // -------------------------------------------------------------------------
  // 3. Items orphelins : statut de travail mais aucun claim actif
  // -------------------------------------------------------------------------
  const orphanCandidates = await executeRows<{ id: number }>(
    db,
    sql`SELECT qi.id
          FROM queue_items qi
         WHERE qi.status IN ('claimed', 'in_progress')
           AND qi.claim_expires_at IS NOT NULL
           AND qi.claim_expires_at <= NOW()
           AND NOT EXISTS (
                 SELECT 1 FROM queue_claims qc
                  WHERE qc.queue_item_id = qi.id AND qc.released_at IS NULL
               )
         ORDER BY qi.claim_expires_at
         LIMIT 500`,
  );

  for (const candidate of orphanCandidates) {
    const outcome = await db.transaction(async (tx) => {
      await lockQueueItemAggregateInTx(tx, candidate.id);
      const [item] = await tx
        .select()
        .from(queueItems)
        .where(eq(queueItems.id, candidate.id))
        .for('update', { skipLocked: true });
      if (!item) return null;
      if (item.status !== 'claimed' && item.status !== 'in_progress') return null;
      if (item.claimExpiresAt === null || item.claimExpiresAt === undefined) return null;

      const [stillOrphan] = await executeRows<{ orphan: boolean }>(
        tx,
        sql`SELECT NOT EXISTS (
                   SELECT 1 FROM queue_claims qc
                    WHERE qc.queue_item_id = ${item.id} AND qc.released_at IS NULL
                 ) AS orphan`,
      );
      if (!stillOrphan?.orphan) return null;

      const itemResult = await expireQueueItemInTx(tx, {
        itemId: item.id,
        actorId: null,
        reason: 'expired',
      });
      if (!itemResult.ok || !itemResult.item) return null;
      return {
        itemId: itemResult.item.id,
        contactId: itemResult.item.contactId,
        campaignId: itemResult.item.campaignId,
        userId: null,
      } satisfies ExpiryResult['items'][number];
    });

    if (outcome) released.push(outcome);
  }

  for (const item of released) {
    await emitQueueEvent('queue.released', {
      summary: `File : ${item.itemId} expiré, remis à disposition`,
      contactId: item.contactId,
      payload: {
        queueItemId: item.itemId,
        campaignId: item.campaignId,
        userId: item.userId,
        reason: 'expired',
      },
      dedupeKey: `queue.released:expired:${item.itemId}:${now.toISOString()}`,
    });
  }

  for (const session of sessionsExpired) {
    await emitEvent({
      kind: 'call.completed',
      contactIds: [session.contactId],
      summary: `Session d’appel #${session.sessionId} expirée`,
      payload: {
        sessionId: session.sessionId,
        queueItemId: session.queueItemId,
        expired: true,
        endedReason: 'expired',
      },
      dedupeKey: `call.session_expired:${session.sessionId}`,
    });
  }

  return {
    expiredClaims,
    releasedItems: released.length,
    expiredSessions: sessionsExpired.length,
    items: released,
    sessions: sessionsExpired,
  };
}

// ---------------------------------------------------------------------------
// Distribution (round-robin / scoring / manual)
// ---------------------------------------------------------------------------

interface DistributionAgent {
  userId: number;
  name: string;
  activeClaims: number;
  callsToday: number;
  maxConcurrent: number | null;
  dailyCalls: number | null;
}

export interface DistributionResult {
  strategy: AssignmentStrategy;
  assigned: number;
  agents: Array<{ userId: number; name: string; assigned: number; capacity: number | null }>;
  reason?: 'manual' | 'no_agents' | 'no_items';
}

/**
 * Distribue les items NON RÉSERVÉS d'une campagne aux agents actifs.
 *
 * La rotation est la même pour `round_robin` et `scoring` ; seule change
 * l'ordre des fiches (manuel pour RR, score décroissant pour scoring). Les
 * capacités tiennent compte des claims actifs ET des appels déjà passés
 * aujourd'hui : distribuer au-delà du quota créerait des réservations que
 * l'agent ne pourrait jamais réclamer.
 *
 * DEUX GARDE-FOUS D'OWNERSHIP :
 *   • un contact déjà possédé par un agent n'est JAMAIS distribué à un autre
 *     (`contacts.assigned_to IS NULL`). Une distribution ne vole pas une fiche ;
 *   • réserver l'item ET écrire `contacts.assigned_to` partagent la même
 *     transaction (`reserveQueueItemForAgent`). L'agent reçoit donc une fiche
 *     qu'il peut réellement réclamer, et le portefeuille reste la source de
 *     vérité.
 *
 * `manual` ne distribue rien : c'est l'admin qui affecte (`reassignItem`).
 */
export async function distributeCampaign(
  campaignId: number,
  options: { limit?: number; actorId?: number | null } = {},
): Promise<DistributionResult> {
  const campaign = await getCampaign(campaignId);
  const strategy = await getCampaignStrategy(campaignId);
  if (strategy === 'manual') return { strategy, assigned: 0, agents: [], reason: 'manual' };

  const agents = await executeRows<QueueUser>(
    db,
    sql`
      SELECT u.id, u.name, u.email, u.role, u.team_id AS "teamId", u.disabled_at AS "disabledAt"
        FROM users u
       WHERE u.disabled_at IS NULL
         AND u.role IN ('agent', 'demarcheur')
         AND (
           ${campaign.teamId === null}::boolean
           OR u.team_id = ${campaign.teamId}
           OR EXISTS (
                SELECT 1 FROM team_members tm
                 WHERE tm.user_id = u.id AND tm.team_id = ${campaign.teamId}
              )
         )
       ORDER BY u.id
    `,
  );
  if (agents.length === 0) return { strategy, assigned: 0, agents: [], reason: 'no_agents' };

  const agentIds = agents.map((agent) => agent.id);
  const quotaRows = await db
    .select()
    .from(agentQuotas)
    .where(inArray(agentQuotas.userId, agentIds));

  const claimCounts = await executeRows<{ user_id: number; count: number }>(
    db,
    sql`SELECT user_id, COUNT(*)::int AS count
          FROM queue_claims
         WHERE released_at IS NULL AND expires_at > NOW() AND user_id IN (${sql.join(agentIds.map((id) => sql`${id}`), sql`, `)})
         GROUP BY user_id`,
  );
  // `maxConcurrent` compte aussi les sessions directes (portefeuille) qui ne
  // sont couvertes par aucun claim : distribuer à un agent déjà en appel
  // créerait une réservation qu'il ne pourrait pas réclamer.
  const directSessionCounts = await executeRows<{ user_id: number; count: number }>(
    db,
    sql`SELECT cs.user_id,
               (COUNT(DISTINCT cs.queue_item_id) + COUNT(*) FILTER (WHERE cs.queue_item_id IS NULL))::int AS count
          FROM call_sessions cs
         WHERE cs.state IN ('dialing', 'in_call')
           AND cs.user_id IN (${sql.join(agentIds.map((id) => sql`${id}`), sql`, `)})
           AND (
             cs.queue_item_id IS NULL
             OR NOT EXISTS (
                  SELECT 1 FROM queue_claims qc
                   WHERE qc.queue_item_id = cs.queue_item_id
                     AND qc.released_at IS NULL
                     AND qc.expires_at > NOW()
                )
           )
         GROUP BY cs.user_id`,
  );
  const callsToday = await executeRows<{ user_id: number; count: number }>(
    db,
    sql`SELECT user_id, COUNT(*)::int AS count
          FROM calls
         WHERE date >= ${zurichDayStartSql} AND user_id IN (${sql.join(agentIds.map((id) => sql`${id}`), sql`, `)})
         GROUP BY user_id`,
  );

  const claimByUser = new Map(claimCounts.map((row) => [Number(row.user_id), Number(row.count)]));
  const sessionByUser = new Map(directSessionCounts.map((row) => [Number(row.user_id), Number(row.count)]));
  const callsByUser = new Map(callsToday.map((row) => [Number(row.user_id), Number(row.count)]));

  const pool: DistributionAgent[] = agents.map((agent) => {
    const campaignQuota = quotaRows.find((q) => q.userId === agent.id && q.campaignId === campaignId);
    const globalQuota = quotaRows.find((q) => q.userId === agent.id && q.campaignId === null);
    // Précédence PAR CHAMP : un quota de campagne qui ne fixe que
    // `max_concurrent` ne doit pas annuler le plafond quotidien global.
    return {
      userId: agent.id,
      name: agent.name,
      activeClaims: (claimByUser.get(agent.id) ?? 0) + (sessionByUser.get(agent.id) ?? 0),
      callsToday: callsByUser.get(agent.id) ?? 0,
      maxConcurrent: campaignQuota?.maxConcurrent ?? globalQuota?.maxConcurrent ?? null,
      dailyCalls: campaignQuota?.dailyCalls ?? globalQuota?.dailyCalls ?? null,
    };
  });

  const limit = Math.min(Math.max(Number(options.limit ?? 5_000), 1), 5_000);
  const order = strategy === 'scoring'
    ? sql`ORDER BY qi.priority_score DESC, qi.position ASC, qi.id ASC`
    : sql`ORDER BY qi.position ASC, qi.id ASC`;

  const items = await executeRows<{ id: number; contact_id: number }>(
    db,
    sql`
      SELECT qi.id, qi.contact_id
        FROM queue_items qi
        JOIN contacts ct ON ct.id = qi.contact_id
       WHERE qi.campaign_id = ${campaignId}
         AND qi.status = 'pending'
         AND qi.assigned_to IS NULL
         AND ct.assigned_to IS NULL
         AND COALESCE(ct.dnc, 0) = 0
         AND ct.archived_at IS NULL
         AND ct.merged_into IS NULL
       ${order}
       LIMIT ${limit}
    `,
  );
  if (items.length === 0) {
    return {
      strategy,
      assigned: 0,
      agents: pool.map((agent) => ({ userId: agent.userId, name: agent.name, assigned: 0, capacity: capacityOf(agent) })),
      reason: 'no_items',
    };
  }

  // Capacité restante : claims actifs + appels du jour, plafonnés par les deux.
  const remaining = new Map<number, number>();
  for (const agent of pool) {
    const capacity = capacityOf(agent);
    remaining.set(agent.userId, capacity === null ? Number.POSITIVE_INFINITY : capacity);
  }

  const assignments: Array<{ itemId: number; contactId: number; userId: number }> = [];
  let cursor = 0;
  for (const item of items) {
    let attempts = 0;
    while (attempts < pool.length) {
      const agent = pool[cursor % pool.length];
      const left = remaining.get(agent.userId) ?? 0;
      if (left > 0) {
        remaining.set(agent.userId, left - 1);
        assignments.push({ itemId: item.id, contactId: Number(item.contact_id), userId: agent.userId });
        cursor += 1;
        break;
      }
      cursor += 1;
      attempts += 1;
    }
    if (attempts >= pool.length) break; // tout le monde est plein
  }

  let assignedCount = 0;
  // Compteurs PAR AGENT des réservations RÉELLEMENT acceptées.
  //
  // AVANT : `agent.assigned` était incrémenté au moment de la PLANIFICATION.
  // Or `reserveQueueItemForAgent` peut refuser une réservation (item réservé
  // entre-temps, ou contact affecté à quelqu'un d'autre pendant la
  // distribution). L'agent était alors crédité d'une fiche qu'il n'avait pas,
  // alors que le total `assigned` restait juste : `agents[].assigned`
  // sur-comptait. Le compteur n'est désormais incrémenté qu'après un retour
  // non nul de la réservation, donc `sum(agents[].assigned) === assigned`.
  const assignedByAgent = new Map<number, number>();
  if (assignments.length > 0) {
    await db.transaction(async (tx) => {
      // VERROU D'AGRÉGAT UNE SEULE FOIS, AVANT LES INSERTS.
      //
      // `lockContactAggregates` déduplique et trie les prospects. Deux
      // distributions qui se chevauchent prennent donc toujours les mêmes
      // verrous dans le même ordre (C1 puis C2), jamais C2 puis C1 : c'est ce
      // qui interdit le cycle de deadlock entre deux campagnes.
      await lockContactAggregates(tx, assignments.map((assignment) => assignment.contactId));

      for (const assignment of assignments) {
        // Item + contact dans la MÊME transaction. `reserveQueueItemForAgent`
        // refuse un item déjà réservé entre-temps et annule la réservation si
        // le contact vient d'être affecté à quelqu'un d'autre. Une distribution
        // ne vole donc jamais un prospect.
        const result = await reserveQueueItemForAgent(tx, {
          itemId: assignment.itemId,
          contactId: assignment.contactId,
          userId: assignment.userId,
          assignedBy: options.actorId ?? null,
          reason: 'campaign_distribution',
          requireUnassigned: true,
        });
        if (result) {
          assignedCount += 1;
          assignedByAgent.set(
            assignment.userId,
            (assignedByAgent.get(assignment.userId) ?? 0) + 1,
          );
        }
      }
    });
  }

  return {
    strategy,
    assigned: assignedCount,
    agents: pool.map((agent) => ({
      userId: agent.userId,
      name: agent.name,
      // Compteur des réservations acceptées, jamais des intentions.
      assigned: assignedByAgent.get(agent.userId) ?? 0,
      capacity: capacityOf(agent),
    })),
  };
}

function capacityOf(agent: {
  maxConcurrent: number | null;
  activeClaims: number;
  dailyCalls: number | null;
  callsToday: number;
}): number | null {
  const limits: number[] = [];
  if (agent.maxConcurrent !== null) limits.push(Math.max(0, Number(agent.maxConcurrent) - agent.activeClaims));
  if (agent.dailyCalls !== null) limits.push(Math.max(0, Number(agent.dailyCalls) - agent.callsToday));
  if (limits.length === 0) return null; // aucune limite
  return Math.min(...limits);
}

/**
 * Affectation / réaffectation manuelle d'un item (admin).
 *
 * Si l'item est actuellement réclamé par quelqu'un d'autre, le claim est
 * libéré (traçable : `release_reason = 'reassigned'`) avant la réservation.
 *
 * OWNERSHIP : une réaffectation vers un agent DÉPLACE aussi
 * `contacts.assigned_to` (dans la même transaction). L'item réservé et le
 * portefeuille ne peuvent donc plus diverger : le nouveau destinataire peut
 * réclamer la fiche, et elle apparaît dans son poste même sans campagne.
 *
 * `assignedTo = null` libère seulement la RÉSERVATION de l'item ; le prospect
 * ne quitte pas le portefeuille de son propriétaire (une désassignation
 * explicite passe par `PUT /contacts/:id` ou l'affectation en masse).
 */
export async function reassignItem(
  itemId: number,
  targetUserId: number | null,
  actorId: number,
  options: { force?: boolean } = {},
): Promise<QueueItem> {
  if (targetUserId !== null) {
    const target = await loadUser(db, targetUserId);
    if (!target) throw new QueueError(404, 'user_not_found', 'Agent introuvable');
    if (!isAgentRole(target.role) && !isAdminRole(target.role)) {
      throw new QueueError(400, 'invalid_agent', 'La cible n’est pas un commercial');
    }
    if (target.disabledAt) throw new QueueError(400, 'agent_disabled', 'Cet agent est désactivé');
  }

  const changed = await db.transaction(async (tx) => {
    // VERROU D'AGRÉGAT D'ABORD : la réaffectation touche l'item, le claim, les
    // sessions et l'ownership du contact. Tous les chemins prennent la même
    // clé consultative avant le moindre verrou de ligne.
    await lockQueueItemAggregateInTx(tx, itemId);
    // ORDRE DE VERROU : item -> claim -> session active.
    const [item] = await tx.select().from(queueItems).where(eq(queueItems.id, itemId)).for('update');
    if (!item) throw new QueueError(404, 'item_not_found', 'Item de file introuvable');

    const claim = await findActiveClaim(tx, itemId, { forUpdate: true });
    const activeStatus = item.status === 'claimed' || item.status === 'in_progress';

    // GARDE DE SESSION VIVANTE — HORS DU BLOC CLAIM.
    //
    // L'ancien garde était imbriqué dans `if (claim && claim.user_id !==
    // targetUserId)`. Si `POST /queue/:id/complete` avait libéré le claim
    // pendant que la session était encore `in_call`, `claim` valait null : la
    // réaffectation répondait 200 et la session restait vivante, sans claim
    // ni propriétaire cohérent. Toute réaffectation (même vers le même agent)
    // refuse maintenant tant qu'une session `dialing`/`in_call` existe, sauf
    // `force` explicite.
    const [activeSession] = await executeRows<{ id: number }>(
      tx,
      sql`SELECT id FROM call_sessions
           WHERE queue_item_id = ${itemId}
             AND state IN ('dialing', 'in_call')
           ORDER BY id
           LIMIT 1
           FOR UPDATE`,
    );
    if (activeSession && options.force !== true) {
      // Refus AVANT toute mutation : la session, son claim et le rapport
      // de l'agent restent intacts. L'admin peut réaffecter avec `force`.
      throw new QueueError(
        409,
        'active_call',
        'Un appel est en cours sur cette fiche. Terminez-le ou annulez-le, ou réaffectez avec force pour clore l’appel et enregistrer son compte rendu.',
        { current: item.status as QueueItemState, sessionId: activeSession.id },
      );
    }
    if (activeSession) {
      // FORCE : le compte rendu est écrit AVANT la libération, dans la
      // même transaction, puis la session est close. Aucun travail perdu.
      await closeActiveSessionsForItemInTx(tx, itemId, 'reassigned', actorId, {
        recordCall: 'always',
        note: `Réaffectation forcée par l’administration (#${actorId}) : compte rendu clos automatiquement.`,
      });
    }

    if (claim && claim.user_id !== targetUserId) {
      if (activeStatus) {
        // Passage par l'EXÉCUTEUR : libération du claim, fermeture atomique
        // d'une session active, journal + audit. `skipContactRestore` évite
        // le retour à vide A→null quand une cible B est fournie.
        const released = await applyQueueItemTransitionInTx(tx, {
          itemId,
          event: 'release',
          userId: actorId,
          system: true,
          reason: 'reassigned',
          skipContactRestore: targetUserId !== null,
          force: true,
        });
        if (!released.ok) {
          throw new QueueError(
            409,
            released.code ?? 'invalid_transition',
            'La fiche ne peut pas être réaffectée dans son état actuel.',
            { current: released.current ?? null, allowedEvents: released.allowedEvents ?? [] },
          );
        }
      } else {
        // État terminal/incohérent : on libère le claim orphelin sans rouvrir
        // la fiche. L'audit reste écrit même s'il n'y a pas de transition
        // d'état légale (done/skipped sont terminaux).
        await tx
          .update(queueClaims)
          .set({ releasedAt: new Date(), releaseReason: 'reassigned' })
          .where(eq(queueClaims.id, claim.id));
        if (targetUserId === null) {
          await restoreContactOwnership(
            tx,
            item.contactId,
            claim.user_id,
            Boolean(claim.contact_reassigned),
            actorId,
            'queue_reassign',
          );
        }
        await auditQueueItemEvent(tx, {
          itemId,
          action: 'claim_reassigned',
          actorUserId: actorId,
          before: { status: item.status, claimId: claim.id },
          after: { status: item.status, releaseReason: 'reassigned', targetUserId },
        });
      }
    } else if (!claim && activeStatus) {
      // Claim absent sur un item encore `claimed`/`in_progress` : état hérité
      // de l'ancienne course `complete` (claim libéré, session vivante) ou
      // donnée incohérente. Après la fermeture forcée de la session, on rend
      // la fiche à la file avant de la réaffecter — elle ne doit pas rester
      // `claimed` sans claim, ce qui la rendrait inréclamable.
      const released = await applyQueueItemTransitionInTx(tx, {
        itemId,
        event: 'release',
        userId: actorId,
        system: true,
        reason: 'reassigned',
        skipContactRestore: targetUserId !== null,
        force: true,
      });
      if (!released.ok) {
        throw new QueueError(
          409,
          released.code ?? 'invalid_transition',
          'La fiche ne peut pas être réaffectée dans son état actuel.',
          { current: released.current ?? null, allowedEvents: released.allowedEvents ?? [] },
        );
      }
    }

    if (targetUserId !== null) {
      await assignContactOwner(tx, {
        contactId: item.contactId,
        toUserId: targetUserId,
        assignedBy: actorId,
        reason: 'queue_reassign',
      });
    }

    const [updated] = await tx
      .update(queueItems)
      .set({ assignedTo: targetUserId, updatedAt: new Date() })
      .where(eq(queueItems.id, itemId))
      .returning();

    return {
      updated,
      previousAssignedTo: item.assignedTo,
      releasedClaim: claim && claim.user_id !== targetUserId ? claim : null,
    };
  });

  if (changed.releasedClaim) {
    await emitQueueEvent('queue.released', {
      summary: `File : ${itemId} réaffecté par l'admin #${actorId}`,
      contactId: changed.updated.contactId,
      payload: {
        queueItemId: itemId,
        campaignId: changed.updated.campaignId,
        userId: changed.releasedClaim.user_id,
        reason: 'reassigned',
        targetUserId,
      },
    });
  }

  // Notification instantanée du NOUVEAU destinataire. On ne notifie que si
  // l'affectation change réellement : ré-enregistrer le même agent (double
  // clic admin, rejeu de requête) ne doit pas produire une seconde pastille.
  // La clé de déduplication couvre en plus les allers-retours A→B→A.
  if (targetUserId !== null && changed.previousAssignedTo !== targetUserId) {
    try {
      const [info] = await executeRows<{ contact_name: string | null; campaign_name: string | null }>(
        db,
        sql`
          SELECT COALESCE(c.contact_name, c.business_name) AS contact_name,
                 ca.name AS campaign_name
            FROM queue_items qi
            JOIN contacts c ON c.id = qi.contact_id
            LEFT JOIN campaigns ca ON ca.id = qi.campaign_id
           WHERE qi.id = ${itemId}
           LIMIT 1
        `,
      );
      const contactName = info?.contact_name?.trim() || `Prospect #${changed.updated.contactId}`;
      const campaignName = info?.campaign_name?.trim();
      await notify({
        userId: targetUserId,
        kind: 'queue.assigned',
        title: 'Nouveau prospect assigné',
        body: campaignName ? `${contactName} — ${campaignName}` : contactName,
        link: '/phoning',
        dedupeKey: `queue-assigned:${itemId}:${targetUserId}`,
      });
    } catch (err) {
      // Principe 3 : une notification ne fait jamais échouer l'affectation.
      console.error('[queue] notification d’affectation non émise (non bloquant):', err);
    }
  }

  return changed.updated;
}

// ---------------------------------------------------------------------------
// Lecture : file de l'agent, items admin, stats
// ---------------------------------------------------------------------------

export interface AgentClaimView {
  claim: QueueClaim;
  item: QueueItem;
  contact: typeof contacts.$inferSelect;
  campaign: Campaign;
  reasoning: LeadReasoning;
}

/** Claims actifs de l'agent (son travail en cours), du plus urgent au plus ancien. */
export async function listAgentClaims(userId: number): Promise<AgentClaimView[]> {
  const rows = await db
    .select({ claim: queueClaims, item: queueItems, contact: contacts, campaign: campaigns })
    .from(queueClaims)
    .innerJoin(queueItems, eq(queueClaims.queueItemId, queueItems.id))
    .innerJoin(contacts, eq(queueItems.contactId, contacts.id))
    .innerJoin(campaigns, eq(queueItems.campaignId, campaigns.id))
    .where(
      and(
        eq(queueClaims.userId, userId),
        isNull(queueClaims.releasedAt),
        sql`${queueClaims.expiresAt} > NOW()`,
      ),
    )
    .orderBy(asc(queueClaims.expiresAt));
  const qualifiedLocales = await loadQualifiedLocales(userId);
  return rows.map((row) => ({
    ...row,
    reasoning: buildLeadReasoning('queue', row.item, row.contact, qualifiedLocales),
  }));
}

export interface ListItemsFilters {
  status?: QueueItemStatus;
  assignedTo?: number | null;
  limit?: number;
  offset?: number;
  order?: 'position' | 'score' | 'recent';
}

export async function listCampaignItems(
  campaignId: number,
  filters: ListItemsFilters = {},
): Promise<{ items: Array<{ item: QueueItem; contact: typeof contacts.$inferSelect }>; total: number }> {
  await getCampaign(campaignId);
  const conditions: SQL[] = [eq(queueItems.campaignId, campaignId) as SQL];
  if (filters.status) conditions.push(eq(queueItems.status, filters.status) as SQL);
  if (filters.assignedTo === null) conditions.push(isNull(queueItems.assignedTo) as SQL);
  else if (typeof filters.assignedTo === 'number') conditions.push(eq(queueItems.assignedTo, filters.assignedTo) as SQL);

  const limit = Math.min(Math.max(Number(filters.limit ?? 100), 1), 500);
  const offset = Math.max(Number(filters.offset ?? 0), 0);
  const orderBy =
    filters.order === 'score'
      ? [desc(queueItems.priorityScore), asc(queueItems.id)]
      : filters.order === 'recent'
        ? [desc(queueItems.id)]
        : [asc(queueItems.position), asc(queueItems.id)];

  const rows = await db
    .select({ item: queueItems, contact: contacts })
    .from(queueItems)
    .innerJoin(contacts, eq(queueItems.contactId, contacts.id))
    .where(and(...conditions))
    .orderBy(...orderBy)
    .limit(limit)
    .offset(offset);

  const [count] = await executeRows<{ count: number }>(
    db,
    sql`SELECT COUNT(*)::int AS count FROM queue_items WHERE ${and(...conditions)}`,
  );

  return { items: rows, total: Number(count?.count ?? 0) };
}

export interface QueueStats {
  campaignId: number | null;
  total: number;
  pending: number;
  claimed: number;
  inProgress: number;
  done: number;
  skipped: number;
  activeAgents: number;
  activeClaims: number;
  expiredToday: number;
  completedToday: number;
  /** Part des fiches déjà prises en charge (claimed + done + skipped) / total. */
  claimRate: number;
  /** Part des fiches terminées / total. */
  completionRate: number;
}

export async function queueStats(campaignId: number | null = null): Promise<QueueStats> {
  const filter = campaignId === null ? sql`TRUE` : sql`qi.campaign_id = ${campaignId}`;

  const [row] = await executeRows<{
    total: number;
    pending: number;
    claimed: number;
    in_progress: number;
    done: number;
    skipped: number;
    completed_today: number;
  }>(
    db,
    sql`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE qi.status = 'pending')::int AS pending,
        COUNT(*) FILTER (WHERE qi.status = 'claimed')::int AS claimed,
        COUNT(*) FILTER (WHERE qi.status = 'in_progress')::int AS in_progress,
        COUNT(*) FILTER (WHERE qi.status = 'done')::int AS done,
        COUNT(*) FILTER (WHERE qi.status = 'skipped')::int AS skipped,
        COUNT(*) FILTER (WHERE qi.status = 'done' AND qi.updated_at >= ${zurichDayStartSql})::int AS completed_today
       FROM queue_items qi
      WHERE ${filter}
    `,
  );

  const [claims] = await executeRows<{ active_agents: number; active_claims: number; expired_today: number }>(
    db,
    sql`
      SELECT
        COUNT(DISTINCT qc.user_id) FILTER (WHERE qc.released_at IS NULL)::int AS active_agents,
        COUNT(*) FILTER (WHERE qc.released_at IS NULL)::int AS active_claims,
        COUNT(*) FILTER (
          WHERE qc.release_reason = 'expired'
            AND qc.released_at >= ${zurichDayStartSql}
        )::int AS expired_today
       FROM queue_claims qc
       ${campaignId === null ? sql`` : sql`JOIN queue_items qi ON qi.id = qc.queue_item_id`}
      ${campaignId === null ? sql`` : sql`WHERE qi.campaign_id = ${campaignId}`}
    `,
  );

  const total = Number(row?.total ?? 0);
  const done = Number(row?.done ?? 0);
  const claimed = Number(row?.claimed ?? 0);
  const inProgress = Number(row?.in_progress ?? 0);
  const skipped = Number(row?.skipped ?? 0);

  return {
    campaignId,
    total,
    pending: Number(row?.pending ?? 0),
    claimed,
    inProgress,
    done,
    skipped,
    activeAgents: Number(claims?.active_agents ?? 0),
    activeClaims: Number(claims?.active_claims ?? 0),
    expiredToday: Number(claims?.expired_today ?? 0),
    completedToday: Number(row?.completed_today ?? 0),
    claimRate: total === 0 ? 0 : Math.round(((claimed + inProgress + done + skipped) / total) * 10_000) / 10_000,
    completionRate: total === 0 ? 0 : Math.round((done / total) * 10_000) / 10_000,
  };
}

/** Campagnes visibles d'un agent : actives, dans sa fenêtre et son équipe. */
export async function listCampaignsForAgent(userId: number): Promise<Array<Campaign & { strategy: AssignmentStrategy }>> {
  const user = await loadUser(db, userId);
  if (!user) return [];
  const teamId = user.teamId ?? null;
  const rows = await db
    .select({ campaign: campaigns, rule: assignmentRules })
    .from(campaigns)
    .leftJoin(assignmentRules, eq(assignmentRules.campaignId, campaigns.id))
    .where(
      and(
        eq(campaigns.status, 'active'),
        sql`(${campaigns.startAt} IS NULL OR ${campaigns.startAt} <= NOW())`,
        sql`(${campaigns.endAt} IS NULL OR ${campaigns.endAt} >= NOW())`,
        sql`(${campaigns.teamId} IS NULL OR ${teamId}::int = ${campaigns.teamId} OR EXISTS (
              SELECT 1 FROM team_members tm WHERE tm.user_id = ${userId} AND tm.team_id = ${campaigns.teamId}
            ))`,
      ),
    )
    .orderBy(desc(campaigns.priority), desc(campaigns.id));
  return rows.map(({ campaign, rule }) => ({
    ...campaign,
    strategy: ((rule?.enabled ? rule.strategy : 'round_robin') ?? 'round_robin') as AssignmentStrategy,
  }));
}

export async function getCampaignDetail(campaignId: number): Promise<{
  campaign: Campaign;
  rule: AssignmentRule | null;
  stats: QueueStats;
}> {
  const campaign = await getCampaign(campaignId);
  const [rule, stats] = await Promise.all([getRule(campaignId), queueStats(campaignId)]);
  return { campaign, rule, stats };
}

// ---------------------------------------------------------------------------
// Quotas — admin
// ---------------------------------------------------------------------------

export interface UpsertQuotaInput {
  userId: number;
  campaignId?: number | null;
  dailyCalls?: number | null;
  dailyRdv?: number | null;
  maxConcurrent?: number | null;
}

function validateQuotaValue(value: number | null | undefined, label: string): void {
  if (value !== null && value !== undefined && (!Number.isInteger(value) || value < 0)) {
    throw new QueueError(400, 'invalid_quota', `${label} doit être un entier positif ou null`);
  }
}

/**
 * Upsert d'un quota. On passe par du SQL brut : l'index unique est une
 * EXPRESSION `(user_id, COALESCE(campaign_id, 0))`, qu'`onConflictDoUpdate`
 * (Drizzle) ne sait pas cibler.
 */
export async function upsertQuota(input: UpsertQuotaInput): Promise<AgentQuota> {
  validateQuotaValue(input.dailyCalls, 'dailyCalls');
  validateQuotaValue(input.dailyRdv, 'dailyRdv');
  validateQuotaValue(input.maxConcurrent, 'maxConcurrent');

  const user = await loadUser(db, input.userId);
  if (!user) throw new QueueError(404, 'user_not_found', 'Agent introuvable');
  const campaignId = input.campaignId ?? null;
  if (campaignId !== null) await getCampaign(campaignId);

  const [row] = await executeRows<AgentQuota>(
    db,
    sql`
      INSERT INTO agent_quotas (user_id, campaign_id, daily_calls, daily_rdv, max_concurrent, updated_at)
      VALUES (${input.userId}, ${campaignId}, ${input.dailyCalls ?? null}, ${input.dailyRdv ?? null}, ${input.maxConcurrent ?? null}, NOW())
      ON CONFLICT (user_id, COALESCE(campaign_id, 0))
      DO UPDATE SET
        daily_calls = EXCLUDED.daily_calls,
        daily_rdv = EXCLUDED.daily_rdv,
        max_concurrent = EXCLUDED.max_concurrent,
        updated_at = NOW()
      RETURNING id, user_id AS "userId", campaign_id AS "campaignId",
                daily_calls AS "dailyCalls", daily_rdv AS "dailyRdv", max_concurrent AS "maxConcurrent",
                created_at AS "createdAt", updated_at AS "updatedAt"
    `,
  );
  return row;
}

export async function listQuotas(): Promise<AgentQuota[]> {
  return db.select().from(agentQuotas).orderBy(asc(agentQuotas.userId), asc(agentQuotas.campaignId));
}

export async function deleteQuota(quotaId: number): Promise<void> {
  const deleted = await db.delete(agentQuotas).where(eq(agentQuotas.id, quotaId)).returning({ id: agentQuotas.id });
  if (deleted.length === 0) throw new QueueError(404, 'quota_not_found', 'Quota introuvable');
}

// ---------------------------------------------------------------------------
// Ré-exports utiles aux tests / routes
// ---------------------------------------------------------------------------

export { isAgentRole };
