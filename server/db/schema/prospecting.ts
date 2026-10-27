import { sql } from 'drizzle-orm';
import { index, integer, jsonb, pgTable, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { users } from './users';
import { campaigns } from './queue';

export interface ProspectingSkippedContact {
  contactId: number;
  reason: 'dnc' | 'missing_phone';
  skippedAt: string;
}

/**
 * SESSION DE PROSPECTION (Lot 2).
 *
 * Une session n'est PAS un appel : elle regroupe le travail d'un agent sur une
 * plage de temps (objectif, pauses, débrief). Les compteurs ne sont pas stockés
 * ici : ils sont recalculés côté serveur depuis les `call_sessions` terminées
 * dans la fenêtre de la session. La table ne peut donc pas dériver d'un
 * compteur incrémenté deux fois par un rejeu réseau.
 *
 * Une seule session active ou en pause par agent : l'index partiel le garantit
 * au niveau PostgreSQL, pas seulement dans le service.
 */
export const prospectingSessions = pgTable(
  'prospecting_sessions',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** active | paused | ended */
    status: text('status').notNull().default('active'),
    objectiveCalls: integer('objective_calls').notNull().default(15),
    objectiveRdv: integer('objective_rdv').notNull().default(2),
    /** queue | portfolio | mixed — d'où venait la file au démarrage. */
    queueSource: text('queue_source').notNull().default('queue'),
    campaignId: integer('campaign_id').references(() => campaigns.id, { onDelete: 'set null' }),
    language: text('language'),
    startedAt: timestamp('started_at').notNull().defaultNow(),
    /** Non nul uniquement pendant une pause en cours. */
    pausedAt: timestamp('paused_at'),
    /** Temps cumulé des pauses déjà terminées, en secondes. */
    pausedSeconds: integer('paused_seconds').notNull().default(0),
    /** Fiches écartées automatiquement pendant CETTE session. */
    skippedContacts: jsonb('skipped_contacts')
      .$type<ProspectingSkippedContact[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    endedAt: timestamp('ended_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    oneOpenPerUser: uniqueIndex('prospecting_sessions_one_open_uq')
      .on(table.userId)
      .where(sql`status IN ('active', 'paused')`),
    userStarted: index('idx_prospecting_sessions_user_started').on(table.userId, table.startedAt),
    statusStarted: index('idx_prospecting_sessions_status_started').on(table.status, table.startedAt),
  }),
);

export type ProspectingSession = typeof prospectingSessions.$inferSelect;
