import { date, index, integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { users } from './users';

/**
 * CONGÉS — gel des compteurs de portefeuille.
 *
 * Une demande couvre une plage inclusive [start_date, end_date]. Pendant une
 * demande `approved`, les règles R1 (activation), R2 (rythme) et R4 (absence)
 * sont suspendues pour la personne, et l'échéance de ses lots est repoussée
 * du nombre de jours couverts.
 *
 * `decided_by` conserve l'auteur de la décision : le manager peut valider,
 * l'admin peut le remplacer — la trace dit toujours qui a tranché, y compris
 * quand le manager était absent.
 *
 * Aucune suppression : une demande annulée passe en `cancelled`, une demande
 * refusée en `refused`. L'historique reste lisible.
 */
export const leaveRequests = pgTable(
  'leave_requests',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Date de début, incluse (format YYYY-MM-DD). */
    startDate: date('start_date').notNull(),
    /** Date de fin, incluse. */
    endDate: date('end_date').notNull(),
    reason: text('reason'),
    /** pending | approved | refused | cancelled */
    status: text('status').default('pending').notNull(),
    decidedBy: integer('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionNote: text('decision_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    userDates: index('idx_leave_requests_user_dates').on(table.userId, table.startDate, table.endDate),
    status: index('idx_leave_requests_status').on(table.status, table.startDate),
  }),
);

export type LeaveRequest = typeof leaveRequests.$inferSelect;
export type NewLeaveRequest = typeof leaveRequests.$inferInsert;
