import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { users } from './users';
import { contacts } from './contacts';
import { callSessions } from './calls';
import { deals } from './deals';

/**
 * Exploitation : activité temps réel, alertes, audit, demandes admin et
 * objectifs/présence de l'équipe. Ce sont les tables lues par le poste de
 * commandement et les workers, pas par le parcours commercial de base.
 */

// Journal d'activité temps réel : source de vérité de l'écran « En direct ».
// visibleUserIds null = public (tous les reps) ; [] = réservé aux admins.
export const activityEvents = pgTable('activity_events', {
  id: serial('id').primaryKey(),
  kind: text('kind').notNull(),
  actorUserId: integer('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  actorRole: text('actor_role'),
  actorName: text('actor_name'),
  contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  dealId: integer('deal_id').references(() => deals.id, { onDelete: 'set null' }),
  summary: text('summary').notNull(),
  payload: jsonb('payload').notNull().default({}),
  visibleUserIds: integer('visible_user_ids').array(),
  dedupeKey: text('dedupe_key').unique(),
  createdAt: timestamp('created_at').defaultNow(),
});

// Moteur d'alertes (P1) : règles = définitions activables, alertes =
// instances dédupliquées par dedupe_key (idempotence des évaluations).
export const alertRules = pgTable('alert_rules', {
  id: serial('id').primaryKey(),
  code: text('code').unique().notNull(),
  label: text('label').notNull(),
  severity: text('severity').default('warn'),
  params: jsonb('params').notNull().default({}),
  enabled: integer('enabled').default(1),
  recipients: text('recipients').array(),
  createdAt: timestamp('created_at').defaultNow(),
});

export const alerts = pgTable('alerts', {
  id: serial('id').primaryKey(),
  ruleCode: text('rule_code').notNull(),
  contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
  dedupeKey: text('dedupe_key').unique(),
  openedAt: timestamp('opened_at').defaultNow(),
  ackedAt: timestamp('acked_at'),
  ackedBy: integer('acked_by').references(() => users.id, { onDelete: 'set null' }),
  status: text('status').default('open'),
  summary: text('summary').notNull(),
});

// P4 — journal d'audit (avant/après des écritures sensibles).
export const auditLog = pgTable('audit_log', {
  id: serial('id').primaryKey(),
  entity: text('entity').notNull(),
  entityId: integer('entity_id'),
  action: text('action').notNull(),
  actorUserId: integer('actor_user_id'),
  /**
   * NOM de l'acteur, figé au moment de la suppression du compte.
   *
   * Même raison que `contact_notes.author_name` : `actor_user_id` est en
   * ON DELETE SET NULL. Sans cette copie, supprimer un démarcheur ferait dire
   * au journal que ses modifications ont été faites par « système » — ce qui
   * est faux, et pire qu'une absence de trace.
   */
  actorName: text('actor_name'),
  before: jsonb('before'),
  after: jsonb('after'),
  createdAt: timestamp('created_at').defaultNow(),
});

// P3 — demandes rep → admin (arbitrage, recherche technique, lead douteux).
export const adminRequests = pgTable('admin_requests', {
  id: serial('id').primaryKey(),
  contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  requestedBy: integer('requested_by').references(() => users.id, { onDelete: 'set null' }),
  reasonCode: text('reason_code').default('autre'),
  message: text('message'),
  status: text('status').default('open'),
  /** Contexte technique d'un signalement (bug report) — JSON libre, borné côté route. */
  context: jsonb('context'),
  assignedTo: integer('assigned_to').references(() => users.id, { onDelete: 'set null' }),
  answer: text('answer'),
  openedAt: timestamp('opened_at').defaultNow(),
  answeredAt: timestamp('answered_at'),
  answeredBy: integer('answered_by').references(() => users.id, { onDelete: 'set null' }),
});

// Démonstrations produit demandées par un rep (migration 0058).
//
// Le cycle de vie est fermé (`server/domain/demo.machine.ts`) :
//   requested -> preparing -> ready -> done
//   requested|preparing|ready -> cancelled
//
// `demo_requests_active_contact_uq` porte l'invariant « une seule demande
// active par prospect » : la création rejouée renvoie la demande existante au
// lieu d'empiler des doublons. `handled_by` trace l'admin qui a préparé/terminé
// sans jamais remplacer `requested_by` (l'auteur d'origine reste lisible).
export const demoRequests = pgTable(
  'demo_requests',
  {
    id: serial('id').primaryKey(),
    contactId: integer('contact_id')
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    requestedBy: integer('requested_by').references(() => users.id, { onDelete: 'set null' }),
    callSessionId: integer('call_session_id').references(() => callSessions.id, {
      onDelete: 'set null',
    }),
    note: text('note'),
    status: text('status').notNull().default('requested'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    doneAt: timestamp('done_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    handledBy: integer('handled_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (table) => ({
    statusCheck: check(
      'demo_requests_status_check',
      sql`${table.status} IN ('requested', 'preparing', 'ready', 'done', 'cancelled')`,
    ),
    activeContactUq: uniqueIndex('demo_requests_active_contact_uq')
      .on(table.contactId)
      .where(sql`${table.status} IN ('requested', 'preparing', 'ready')`),
    statusCreatedIdx: index('demo_requests_status_created_idx').on(
      table.status,
      table.createdAt,
    ),
    contactCreatedIdx: index('demo_requests_contact_created_idx').on(
      table.contactId,
      sql`${table.createdAt} DESC`,
    ),
  }),
);

// P2 — présence déclarée du rep (visible par l'admin en direct).
export const repPresence = pgTable('rep_presence', {
  userId: integer('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  status: text('status').default('off'),
  note: text('note'),
  since: timestamp('since').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

// P2 — objectifs mensuels par commercial.
export const repTargets = pgTable('rep_targets', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  periodStart: text('period_start').notNull(),
  periodEnd: text('period_end').notNull(),
  calls: integer('calls').default(0),
  rdv: integer('rdv').default(0),
  deals: integer('deals').default(0),
  revenue: integer('revenue').default(0),
  createdBy: integer('created_by'),
  createdAt: timestamp('created_at').defaultNow(),
});

/**
 * Journal des sauvegardes et des exercices de restauration (migration 0046).
 *
 * Une ligne par exécution : `kind` sépare la sauvegarde réelle (`database`) de
 * l'exercice de restauration (`restore_drill`), `status` trace `running` →
 * `success` | `failed`. `object_prefix`, `size_bytes` et `sha256` décrivent
 * l'artefact produit ; `error` conserve le motif d'échec. L'index
 * `(kind, started_at DESC)` sert le dernier run par type sur l'écran
 * d'exploitation.
 */
export const opsBackupRuns = pgTable(
  'ops_backup_runs',
  {
    id: serial('id').primaryKey(),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    startedAt: timestamp('started_at').notNull().defaultNow(),
    finishedAt: timestamp('finished_at'),
    objectPrefix: text('object_prefix'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    sha256: text('sha256'),
    error: text('error'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    kindStartedIdx: index('idx_ops_backup_runs_kind_started').on(
      table.kind,
      sql`${table.startedAt} DESC`,
    ),
    kindCheck: check(
      'ops_backup_runs_kind_check',
      sql`${table.kind} IN ('database', 'restore_drill')`,
    ),
    statusCheck: check(
      'ops_backup_runs_status_check',
      sql`${table.status} IN ('running', 'success', 'failed')`,
    ),
  }),
);
