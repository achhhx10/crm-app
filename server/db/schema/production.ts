import { sql } from 'drizzle-orm';
import { index, integer, pgTable, real, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { contacts } from './contacts';
import { deals } from './deals';
import { users } from './users';

/**
 * PRODUCTION / APRÈS-VENTE (D20, P07).
 *
 * Un dossier de production naît d'une affaire SIGNÉE. Le workflow confirmé est :
 *   à faire → en cours → livré → maintenance
 * Chaque transition est une validation admin explicite, tracée dans
 * `production_transitions`. Aucune transition inverse n'est autorisée.
 *
 * Les champs `deal_label`, `deal_amount` et `site_type` sont des snapshots :
 * supprimer l'affaire ne doit pas effacer l'historique de production.
 */
export const productionCases = pgTable(
  'production_cases',
  {
    id: serial('id').primaryKey(),
    /** SET NULL : la suppression d'une affaire ne détruit pas l'historique. */
    dealId: integer('deal_id').references(() => deals.id, { onDelete: 'set null' }),
    contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
    dealLabel: text('deal_label').notNull(),
    dealAmount: real('deal_amount'),
    siteType: text('site_type'),
    /** a_faire | en_cours | livre | maintenance */
    status: text('status').default('a_faire').notNull(),
    notes: text('notes'),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    statusChangedAt: timestamp('status_changed_at').defaultNow().notNull(),
    statusChangedBy: integer('status_changed_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (table) => ({
    onePerDeal: uniqueIndex('production_cases_deal_uq')
      .on(table.dealId)
      .where(sql`deal_id IS NOT NULL`),
    status: index('idx_production_cases_status').on(table.status, table.updatedAt),
  }),
);

export const productionTransitions = pgTable(
  'production_transitions',
  {
    id: serial('id').primaryKey(),
    caseId: integer('case_id')
      .notNull()
      .references(() => productionCases.id, { onDelete: 'cascade' }),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    actorId: integer('actor_id').references(() => users.id, { onDelete: 'set null' }),
    note: text('note'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    case: index('idx_production_transitions_case').on(table.caseId, table.createdAt),
  }),
);

export type ProductionCase = typeof productionCases.$inferSelect;
export type ProductionTransition = typeof productionTransitions.$inferSelect;
