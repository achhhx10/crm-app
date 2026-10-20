import { integer, pgTable, real, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { users } from './users';
import { contacts } from './contacts';

/** Pipeline commercial : affaires, prévisionnel, devis partageables. */
export const deals = pgTable('deals', {
  id: serial('id').primaryKey(),
  contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  amount: real('amount'),
  siteType: text('site_type').default('vitrine_simple'),
  status: text('status').default('en_cours'),
  assignedTo: integer('assigned_to').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow(),
  signedAt: timestamp('signed_at'),
});

// P4 — poids de conversion par stage (prévisionnel).
export const stageProbabilities = pgTable('stage_probabilities', {
  stage: text('stage').primaryKey(),
  probability: real('probability').notNull().default(0),
  updatedAt: timestamp('updated_at').defaultNow(),
});

// P5 — liens de devis partageables + journal des vues (le client l'ouvre).
export const quoteLinks = pgTable('quote_links', {
  id: serial('id').primaryKey(),
  dealId: integer('deal_id'),
  contactId: integer('contact_id'),
  token: text('token').unique().notNull(),
  label: text('label'),
  amount: real('amount'),
  expiresAt: timestamp('expires_at'),
  views: integer('views').default(0),
  createdBy: integer('created_by'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const quoteViews = pgTable('quote_views', {
  id: serial('id').primaryKey(),
  quoteId: integer('quote_id').notNull(),
  viewedAt: timestamp('viewed_at').defaultNow(),
});
