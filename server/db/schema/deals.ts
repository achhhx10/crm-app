import { boolean, index, integer, pgTable, real, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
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


/**
 * CATALOGUE D'OFFRES (P06).
 *
 * Offres simples : nom, description, prix unitaire, actif. Le devis peut
 * ajouter des lignes libres à côté. Une offre n'est jamais supprimée si elle
 * est référencée : on la désactive.
 */
export const offers = pgTable(
  'offers',
  {
    id: serial('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description'),
    unitPrice: real('unit_price').notNull().default(0),
    /** P02 : reporting et catalogue en EUR hors taxes. */
    currency: text('currency').notNull().default('EUR'),
    active: boolean('active').notNull().default(true),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    name: uniqueIndex('offers_name_uq').on(table.name),
    active: index('idx_offers_active').on(table.active, table.name),
  }),
);

/**
 * LIGNES D'UN DEVIS (P06).
 *
 * Une ligne vient d'une offre (`offer_id`) ou est libre. Le montant de
 * l'affaire est la somme des lignes quand il en existe ; sans ligne, le
 * montant manuel reste la référence.
 */
export const dealLineItems = pgTable(
  'deal_line_items',
  {
    id: serial('id').primaryKey(),
    dealId: integer('deal_id')
      .notNull()
      .references(() => deals.id, { onDelete: 'cascade' }),
    offerId: integer('offer_id').references(() => offers.id, { onDelete: 'set null' }),
    label: text('label').notNull(),
    description: text('description'),
    quantity: real('quantity').notNull().default(1),
    unitPrice: real('unit_price').notNull().default(0),
    position: integer('position').notNull().default(0),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    deal: index('idx_deal_line_items_deal').on(table.dealId, table.position, table.id),
    offer: index('idx_deal_line_items_offer').on(table.offerId),
  }),
);

export type Offer = typeof offers.$inferSelect;
export type DealLineItem = typeof dealLineItems.$inferSelect;


/**
 * ENCAISSEMENTS (P03/D21).
 *
 * Un encaissement est saisi par un admin puis VÉRIFIÉ manuellement. La
 * vérification est la seule source qui pourra alimenter un jour le CA encaissé
 * vérifié ; les commissions restent désactivées.
 *
 * Aucune devise autre que EUR n'est acceptée (P02). Les montants ne sont jamais
 * recalculés depuis un montant signé non encaissé.
 */
export const payments = pgTable(
  'payments',
  {
    id: serial('id').primaryKey(),
    dealId: integer('deal_id').references(() => deals.id, { onDelete: 'set null' }),
    contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
    amount: real('amount').notNull(),
    currency: text('currency').notNull().default('EUR'),
    /** virement | especes | carte | autre (texte libre côté API). */
    method: text('method').notNull().default('virement'),
    reference: text('reference'),
    receivedAt: timestamp('received_at').defaultNow().notNull(),
    /** pending | verified | rejected */
    status: text('status').notNull().default('pending'),
    /**
     * Motif obligatoire d'un rejet (0030). NULLABLE : les rejets antérieurs à
     * la migration n'ont pas de motif et ne doivent pas être réécrits.
     */
    rejectionReason: text('rejection_reason'),
    verifiedAt: timestamp('verified_at'),
    verifiedBy: integer('verified_by').references(() => users.id, { onDelete: 'set null' }),
    notes: text('notes'),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    deal: index('idx_payments_deal').on(table.dealId, table.receivedAt),
    status: index('idx_payments_status').on(table.status, table.receivedAt),
  }),
);

export type Payment = typeof payments.$inferSelect;
