import { sql } from 'drizzle-orm';
import { index, integer, pgTable, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { users } from './users';
import { contacts } from './contacts';
import { campaigns, queueItems } from './queue';

/**
 * Taxonomie FERMÉE des dispositions d'appel (P1.2).
 *
 * Elle est la référence unique : validation API (`services/calls.ts`), CHECK
 * PostgreSQL (`0006_call_sessions.sql`) et libellés d'événements doivent tous
 * partir de ce tableau. Toute valeur hors de cette liste est refusée — un
 * « result » libre produisait des statistiques inexploitables et des relances
 * impossibles à décider.
 *
 * `numero_invalide` est une ADDITION P1.2 au vocabulaire historique (web 5 +
 * mobile 3). `decroche`, encore accepté sur `calls.result` pour ne pas casser
 * l'historique mobile (0004), n'est PAS une disposition de fin de session : une
 * session connectée doit choisir un résultat métier.
 */
export const CALL_DISPOSITIONS = [
  'pas_decroche',
  'messagerie',
  'pas_interesse',
  'interesse',
  'rdv_obtenu',
  'refus',
  'a_rappeler',
  'numero_invalide',
] as const;

export type CallDisposition = (typeof CALL_DISPOSITIONS)[number];

/** Dispositions pour lesquelles une suite commerciale est OBLIGATOIRE. */
export const NEXT_STEP_REQUIRED_DISPOSITIONS = ['interesse', 'rdv_obtenu', 'a_rappeler'] as const;

/** Dispositions qu'une cadence peut reprogrammer automatiquement. */
export const RETRYABLE_DISPOSITIONS = ['pas_decroche', 'messagerie', 'a_rappeler'] as const;

/** Appels téléphoniques (compte rendu, relance) et rendez-vous terrain. */
export const calls = pgTable(
  'calls',
  {
    id: serial('id').primaryKey(),
    contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** Nom de l'appelant figé avant suppression du compte (voir authorName). */
    userName: text('user_name'),
    date: timestamp('date').defaultNow(),
    duration: integer('duration'),
    result: text('result').notNull(),
    objection: text('objection'),
    notes: text('notes'),
    nextStep: text('next_step'),
    nextStepAt: timestamp('next_step_at'),
    // Idempotence hors-ligne : le même envoi terrain ne crée pas deux appels.
    clientRef: text('client_ref'),
    // --- P1.2 : rattachement à la file et à la campagne -------------------
    //
    // Nullable : l'historique (import, mobile, saisie manuelle) n'a ni file ni
    // campagne. ON DELETE SET NULL conserve l'appel même si la campagne est
    // supprimée — un compte rendu ne doit jamais disparaître avec sa file.
    queueItemId: integer('queue_item_id').references(() => queueItems.id, { onDelete: 'set null' }),
    campaignId: integer('campaign_id').references(() => campaigns.id, { onDelete: 'set null' }),
    /** outbound (prospection) | inbound (rapport d'appel entrant). */
    direction: text('direction').default('outbound').notNull(),
    /** Rang de la tentative pour ce prospect (1 = premier appel). */
    attemptNo: integer('attempt_no').default(1).notNull(),
  },
  (table) => ({
    queueItem: index('idx_calls_queue_item').on(table.queueItemId),
    campaign: index('idx_calls_campaign').on(table.campaignId),
  }),
);

/**
 * SESSION D'APPEL (P1.2).
 *
 * Une ligne par prise de téléphone, du décrochage du téléphone à la saisie du
 * compte rendu. Le client ne fournit JAMAIS de durée : `duration_seconds` est
 * calculé par le serveur à partir de `connected_at`/`ended_at` (voir
 * `services/calls.ts`), sinon un client bogué ou malveillant fausse toutes les
 * statistiques.
 *
 * `client_ref` est l'idempotence de bout en bout : le start rejoué (double
 * clic, retour réseau) rend la même session, et le compte rendu historique
 * `calls` porte la même clé. L'index unique partiel est le même mécanisme que
 * pour `calls` : la base absorbe le doublon, pas un SELECT-puis-INSERT.
 *
 * `retry_scheduled_at` et `sla_breached_at` sont des verrous d'idempotence des
 * deux balayages du worker : sans eux, chaque tick de 60 s reprogrammerait la
 * même relance et re-notifierait la même alerte.
 */
export const callSessions = pgTable(
  'call_sessions',
  {
    id: serial('id').primaryKey(),
    contactId: integer('contact_id')
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    queueItemId: integer('queue_item_id').references(() => queueItems.id, { onDelete: 'set null' }),
    campaignId: integer('campaign_id').references(() => campaigns.id, { onDelete: 'set null' }),
    /** idle | dialing | in_call | wrap_up | ended */
    state: text('state').default('idle').notNull(),
    startedAt: timestamp('started_at'),
    connectedAt: timestamp('connected_at'),
    endedAt: timestamp('ended_at'),
    /** Calculé serveur : `ended_at - connected_at` (jamais fourni par le client). */
    durationSeconds: integer('duration_seconds'),
    disposition: text('disposition'),
    objection: text('objection'),
    notes: text('notes'),
    nextStep: text('next_step'),
    nextStepAt: timestamp('next_step_at'),
    /** Idempotence start/end ET clé du compte rendu historique `calls`. */
    clientRef: text('client_ref'),
    /** Posé par le worker de cadence : ne jamais reprogrammer deux fois. */
    retryScheduledAt: timestamp('retry_scheduled_at'),
    /** Posé par le worker de cadence : ne jamais alerter deux fois. */
    slaBreachedAt: timestamp('sla_breached_at'),
    /**
     * RGPD — session effacée par l'anonymisation du prospect. Les champs
     * `notes`/`next_step`/`next_step_at` sont alors NULL, ce que les contraintes
     * de suite commerciale n'autorisent que pour ces lignes marquées.
     */
    anonymizedAt: timestamp('anonymized_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    user: index('idx_call_sessions_user').on(table.userId),
    contact: index('idx_call_sessions_contact').on(table.contactId),
    started: index('idx_call_sessions_started').on(table.startedAt),
    /** Lecture du worker : relances dues et SLA, sans balayer l'historique. */
    due: index('idx_call_sessions_due').on(table.state, table.nextStepAt),
    clientRef: uniqueIndex('call_sessions_client_ref_uq')
      .on(table.clientRef)
      .where(sql`client_ref IS NOT NULL`),
  }),
);

export type Call = typeof calls.$inferSelect;
export type CallSession = typeof callSessions.$inferSelect;

// P2 — rendez-vous (distincts d'une relance : heure + lieu + mode).
export const meetings = pgTable('meetings', {
  id: serial('id').primaryKey(),
  contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
  /** Nom figé avant suppression du compte : le RDV reste attribué. */
  userName: text('user_name'),
  at: timestamp('at').notNull(),
  mode: text('mode').default('visite'),
  address: text('address'),
  notes: text('notes'),
  status: text('status').default('planifie'),
  createdAt: timestamp('created_at').defaultNow(),
});
