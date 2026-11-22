import { index, integer, jsonb, pgTable, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { users } from './users';

/**
 * PRISE EN MAIN — état serveur du parcours de découverte de l'outil.
 *
 * Deux tables seulement :
 *   - `onboarding_runs` : une ligne par agent, l'étape courante et le statut
 *     du parcours (active, paused, completed) ;
 *   - `onboarding_progress` : une ligne par étape franchie, avec la source
 *     (clic, événement serveur, quiz), l'horodatage et les métadonnées.
 *
 * Pourquoi le serveur et pas `localStorage` : la progression doit survivre à
 * un changement d'appareil et être lisible par le manager et l'admin. La clé
 * locale n'est plus qu'un cache d'affichage.
 *
 * Les étapes elles-mêmes ne sont pas une table : leur ordre et leur statut
 * bloquant vivent dans `server/services/onboarding.ts`, source unique côté
 * serveur. Une étape inconnue est refusée.
 */
export const onboardingRuns = pgTable(
  'onboarding_runs',
  {
    userId: integer('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    currentStep: text('current_step').notNull(),
    status: text('status').notNull().default('active'),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => ({
    statusIdx: index('onboarding_runs_status_idx').on(table.status),
  }),
);

export const onboardingProgress = pgTable(
  'onboarding_progress',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    stepKey: text('step_key').notNull(),
    status: text('status').notNull().default('pending'),
    source: text('source'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    metadata: jsonb('metadata'),
  },
  (table) => ({
    userStepUq: uniqueIndex('onboarding_progress_user_step_uq').on(table.userId, table.stepKey),
    userIdx: index('onboarding_progress_user_idx').on(table.userId),
  }),
);

export type OnboardingRun = typeof onboardingRuns.$inferSelect;
export type OnboardingProgressRow = typeof onboardingProgress.$inferSelect;
