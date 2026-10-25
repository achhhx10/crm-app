import { index, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { users } from './users';

/**
 * ÉTAT DES MODULES MÉTIER VOLONTAIREMENT INACTIFS (V2.3, D20/D21/D22).
 *
 * Après-vente/production et commissions sont DANS le périmètre ferme, mais
 * leurs règles restent PENDING (P02/P03/P04/P06/P07). Cette table porte donc
 * uniquement un état explicite — `unconfigured`, `draft`, `active`, `disabled`
 * — et un emplacement de configuration vide.
 *
 * AUCUNE valeur métier n'est inventée : pas de taux, pas de devise, pas de
 * workflow. Un module n'est jamais calculé tant que l'état n'est pas `active`
 * ET que ses décisions ne sont pas tranchées.
 */
export const moduleConfigurations = pgTable(
  'module_configurations',
  {
    /** Identifiant stable : after_sales, commissions, … */
    module: text('module').primaryKey(),
    /** unconfigured | draft | active | disabled */
    status: text('status').default('unconfigured').notNull(),
    /** Configuration future ; vide tant que les décisions sont PENDING. */
    config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (table) => ({
    status: index('idx_module_configurations_status').on(table.status),
  }),
);

export type ModuleConfiguration = typeof moduleConfigurations.$inferSelect;
