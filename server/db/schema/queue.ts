import { boolean, index, integer, jsonb, pgTable, real, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { contacts } from './contacts';
import { teams, users } from './users';

/**
 * Files de travail et outbox.
 *
 * `email_outbox` est la file applicative existante (le SMTP ne doit jamais
 * bloquer une écriture métier). Les jobs planifiés historiques vivent dans
 * `utils/digest.ts` ; la file de prospection (campagnes, claims, quotas) est
 * décrite ci-dessous.
 */

export const emailOutbox = pgTable(
  'email_outbox',
  {
    id: serial('id').primaryKey(),
    toEmail: text('to_email').notNull(),
    subject: text('subject').notNull(),
    bodyHtml: text('body_html').notNull(),
    template: text('template'),
    dedupeKey: text('dedupe_key').unique(),
    status: text('status').default('pending'),
    attempts: integer('attempts').default(0),
    lastError: text('last_error'),
    /**
     * Bail de claim (migration 0054). Une ligne `pending` n'est envoyée que par
     * l'instance qui a posé `locked_by` ; le bail expire après
     * `OUTBOX_LEASE_SECONDS` pour qu'une instance morte soit récupérable.
     * `retry_after` porte le backoff 1/2/4/8 min : tant qu'il est futur, la
     * ligne n'est candidate à aucun drain.
     */
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    lockedBy: text('locked_by'),
    retryAfter: timestamp('retry_after', { withTimezone: true }),
    sentAt: timestamp('sent_at'),
    createdAt: timestamp('created_at').defaultNow(),
  },
  (table) => ({
    /** Index du claim : status = 'pending' AND retry_after dû, par ancienneté. */
    claimDue: index('idx_email_outbox_claim_due').on(
      table.status,
      table.retryAfter,
      table.createdAt,
    ),
  }),
);

// ---------------------------------------------------------------------------
// Campagnes de prospection (P1.1)
// ---------------------------------------------------------------------------

/**
 * Une campagne est un lot de prospects à travailler, avec son propre rythme.
 *
 * `team_id` est une ADDITION au modèle demandé : sans lui, « répartir sur les
 * agents actifs de l'équipe » n'a pas de sens dans un CRM multi-équipes (F0.2).
 * NULL = toutes les équipes (comportement historique d'une base mono-équipe).
 *
 * `scoring_config` porte les pondérations de `services/queue.ts` (note Google,
 * ancienneté, tentatives, source). Il est figé au moment de l'ajout : une
 * campagne ne doit pas réordonner sa file parce qu'un admin a modifié un
 * réglage global ailleurs.
 */
export const campaigns = pgTable('campaigns', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  /** draft | active | paused | closed */
  status: text('status').default('draft').notNull(),
  startAt: timestamp('start_at'),
  endAt: timestamp('end_at'),
  /** Une campagne de priorité haute passe avant les autres dans la file. */
  priority: integer('priority').default(0).notNull(),
  scoringConfig: jsonb('scoring_config').$type<Record<string, unknown>>().default({}).notNull(),
  teamId: integer('team_id').references(() => teams.id, { onDelete: 'set null' }),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/**
 * Un prospect à appeler dans une campagne.
 *
 * `UNIQUE (campaign_id, contact_id)` PARTIEL (états actifs) empêche le même
 * prospect d'avoir deux travaux en cours dans la même campagne — y compris lors
 * d'un double-clic admin ou d'un import rejoué. Les items terminés restent en
 * historique et une relance crée un NOUVEL item (SM3).
 *
 * `assigned_to` est une RÉSERVATION (distribution), pas encore une prise en
 * charge : l'agent la voit en premier dans `/next`, mais le verrou réel est la
 * ligne `queue_claims`. Une réservation n'empêche jamais un admin de la changer.
 *
 * `priority_score` est calculé à l'ajout (voir `computePriorityScore`) ; il est
 * dénormalisé pour que l'ordre de la file soit une simple lecture d'index.
 */
export const queueItems = pgTable(
  'queue_items',
  {
    id: serial('id').primaryKey(),
    campaignId: integer('campaign_id')
      .notNull()
      .references(() => campaigns.id, { onDelete: 'cascade' }),
    contactId: integer('contact_id')
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    assignedTo: integer('assigned_to').references(() => users.id, { onDelete: 'set null' }),
    /** pending | claimed | in_progress | done | skipped */
    status: text('status').default('pending').notNull(),
    priorityScore: real('priority_score').default(0).notNull(),
    /** Ordre manuel (reorder admin) ; sert de départage avant l'id. */
    position: integer('position').default(0).notNull(),
    attempts: integer('attempts').default(0).notNull(),
    dueAt: timestamp('due_at'),
    claimedAt: timestamp('claimed_at'),
    claimExpiresAt: timestamp('claim_expires_at'),
    /** Dernier résultat connu : appel, skip, expiry… (contrat P1.2). */
    lastOutcome: text('last_outcome'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    campaignContact: uniqueIndex('queue_items_campaign_contact_uq')
      .on(table.campaignId, table.contactId)
      .where(sql`status IN ('pending', 'claimed', 'in_progress')`),
    campaignStatus: index('idx_queue_items_campaign_status').on(
      table.campaignId,
      table.status,
      table.priorityScore,
      table.position,
      table.id,
    ),
    assigned: index('idx_queue_items_assigned').on(table.assignedTo, table.status),
    contact: index('idx_queue_items_contact').on(table.contactId),
  }),
);

/**
 * Prise en charge d'un prospect par un agent (append-only).
 *
 * `released_at IS NULL` = claim ACTIF. L'index unique partiel
 * `queue_claims_one_active` porte cette invariante au niveau de la base : même
 * si deux transactions arrivaient à contourner `FOR UPDATE SKIP LOCKED`, la
 * seconde insertion échouerait. C'est la preuve exécutable du « jamais deux
 * agents sur le même prospect ».
 */
export const queueClaims = pgTable(
  'queue_claims',
  {
    id: serial('id').primaryKey(),
    queueItemId: integer('queue_item_id')
      .notNull()
      .references(() => queueItems.id, { onDelete: 'cascade' }),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    claimedAt: timestamp('claimed_at').defaultNow().notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    releasedAt: timestamp('released_at'),
    /** completed | released | skipped | expired | reassigned */
    releaseReason: text('release_reason'),
    /**
     * ADDITION au modèle : vrai si le claim est ce qui a attribué le prospect à
     * l'agent (le contact était dans la file partagée). À la libération, on ne
     * rend le contact à la file que dans ce cas — un prospect que l'agent
     * possédait déjà ne doit pas lui être retiré par un simple release.
     */
    contactReassigned: boolean('contact_reassigned').default(false).notNull(),
  },
  (table) => ({
    item: index('idx_queue_claims_item').on(table.queueItemId),
    userActive: index('idx_queue_claims_user_active').on(table.userId, table.expiresAt),
    oneActive: uniqueIndex('queue_claims_one_active')
      .on(table.queueItemId)
      .where(sql`released_at IS NULL`),
  }),
);

/**
 * Quotas par agent, globaux (`campaign_id IS NULL`) ou par campagne.
 *
 * Un champ NULL = pas de plafond (et non « zéro appel ») : c'est le défaut
 * attendu d'un compte créé à la main. La résolution d'un quota de campagne est
 * « ligne de campagne si elle existe, sinon ligne globale », faite en SQL pour
 * ne jamais laisser une course entre la lecture et le claim.
 */
export const agentQuotas = pgTable(
  'agent_quotas',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    campaignId: integer('campaign_id').references(() => campaigns.id, { onDelete: 'cascade' }),
    dailyCalls: integer('daily_calls'),
    dailyRdv: integer('daily_rdv'),
    maxConcurrent: integer('max_concurrent'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    /** L'unicité réelle est portée par un index d'expression (COALESCE) en SQL. */
    user: index('idx_agent_quotas_user').on(table.userId),
    campaign: index('idx_agent_quotas_campaign').on(table.campaignId),
  }),
);

/**
 * Règle de distribution d'une campagne (une seule par campagne).
 *
 * `round_robin` : la file se parcourt dans l'ordre manuel et les agents actifs
 *                 se relaient, dans la limite de leurs capacités ;
 * `scoring`     : même rotation, mais les meilleurs scores passent devant ;
 * `manual`      : aucun agent ne peut tirer un prospect non réservé — seul un
 *                 admin l'affecte explicitement (`PATCH /api/queue/items/:id`).
 */
export const assignmentRules = pgTable(
  'assignment_rules',
  {
    id: serial('id').primaryKey(),
    campaignId: integer('campaign_id')
      .notNull()
      .references(() => campaigns.id, { onDelete: 'cascade' }),
    /** round_robin | scoring | manual */
    strategy: text('strategy').default('round_robin').notNull(),
    config: jsonb('config').$type<Record<string, unknown>>().default({}).notNull(),
    enabled: boolean('enabled').default(true).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    campaign: uniqueIndex('assignment_rules_campaign_uq').on(table.campaignId),
  }),
);

/**
 * JOURNAL DES TRANSITIONS D'UN ITEM DE FILE (0056).
 *
 * Append-only, une ligne par transition RÉELLE (jamais une ligne identité).
 * `idempotency_key` absorbe le rejeu d'une complétion/libération : la clé est
 * unique quand elle existe, NULL sinon (transitions historiques ou manuelles
 * sans clé).
 *
 * `claim_id` rattache la transition au claim concerné quand il y en a un. Il
 * est `SET NULL` si le claim disparaît, la transition restant prouvable.
 */
export const queueItemTransitions = pgTable(
  'queue_item_transitions',
  {
    id: serial('id').primaryKey(),
    queueItemId: integer('queue_item_id')
      .notNull()
      .references(() => queueItems.id, { onDelete: 'cascade' }),
    fromStatus: text('from_status').notNull(),
    toStatus: text('to_status').notNull(),
    event: text('event').notNull(),
    actorUserId: integer('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    claimId: integer('claim_id').references(() => queueClaims.id, { onDelete: 'set null' }),
    reason: text('reason'),
    idempotencyKey: text('idempotency_key'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    item: index('idx_queue_item_transitions_item').on(table.queueItemId, table.createdAt, table.id),
    actor: index('idx_queue_item_transitions_actor').on(table.actorUserId, table.createdAt),
    /**
     * La clé est SCOPÉE À L'ITEM : le même UUID de client rejoué sur une autre
     * fiche est un travail distinct, pas un conflit. L'index global transformait
     * ce cas normal en 409 définitif (corrigé en 0056).
     */
    idempotency: uniqueIndex('queue_item_transitions_idempotency_uq')
      .on(table.queueItemId, table.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
  }),
);

export type Campaign = typeof campaigns.$inferSelect;
export type QueueItem = typeof queueItems.$inferSelect;
export type QueueClaim = typeof queueClaims.$inferSelect;
export type QueueItemTransition = typeof queueItemTransitions.$inferSelect;
export type AgentQuota = typeof agentQuotas.$inferSelect;
export type AssignmentRule = typeof assignmentRules.$inferSelect;
