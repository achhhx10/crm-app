import { index, integer, pgTable, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { contacts } from './contacts';
import { users } from './users';

/**
 * Coordonnées secondaires collectées pendant un appel.
 *
 * Le principal reste dans `contacts.phone` / `contacts.email`. Une promotion
 * échange la valeur du canal avec le principal : la valeur précédente est
 * conservée ici, jamais supprimée.
 */
export const contactChannels = pgTable(
  'contact_channels',
  {
    id: serial('id').primaryKey(),
    contactId: integer('contact_id')
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    /** phone | email */
    kind: text('kind').notNull(),
    value: text('value').notNull(),
    label: text('label'),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    uniqueValue: uniqueIndex('contact_channels_contact_kind_value_uq').on(
      table.contactId,
      table.kind,
      sql`lower(${table.value})`,
    ),
    contactKind: index('idx_contact_channels_contact').on(table.contactId, table.kind),
  }),
);

export type ContactChannel = typeof contactChannels.$inferSelect;
