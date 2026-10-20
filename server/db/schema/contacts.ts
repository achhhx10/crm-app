import { integer, pgTable, real, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { users } from './users';

/**
 * Prospects et tout ce qui prolonge leur cycle de vie (historique de stade,
 * parrainages). Les appels et les deals vivent dans leurs modules dédiés.
 */
export const contacts = pgTable('contacts', {
  id: serial('id').primaryKey(),
  businessName: text('business_name').notNull(),
  contactName: text('contact_name'),
  phone: text('phone'),
  email: text('email'),
  activity: text('activity'),
  city: text('city'),
  googleRating: real('google_rating'),
  googleReviews: integer('google_reviews'),
  hasSite: text('has_site').default('non'),
  siteUrl: text('site_url'),
  siteStatus: text('site_status').default('pas_de_site'),
  source: text('source').default('google_maps'),
  placeId: text('place_id').unique(),
  latitude: real('latitude'),
  longitude: real('longitude'),
  detailUrl: text('detail_url'),
  stage: text('stage').default('identifie'),
  assignedTo: integer('assigned_to').references(() => users.id, { onDelete: 'set null' }),
  objection: text('objection'),
  notes: text('notes'),
  // Opt-out: the business asked not to be called again. Honoured by the calling
  // queue by default, because calling back after an objection is a legal and
  // reputational risk (revDSG) and burns the contact for good.
  dnc: integer('dnc').default(0),
  dncReason: text('dnc_reason'),
  // Archive instead of delete. contacts is the parent of calls, deals and
  // referrals with ON DELETE CASCADE, so removing a prospect destroyed their
  // whole history with no way back.
  archivedAt: timestamp('archived_at'),
  // Doublon fusionné : pointe vers le survivant (id conservé = liens intacts).
  mergedInto: integer('merged_into'),
  archivedBy: integer('archived_by').references(() => users.id, { onDelete: 'set null' }),
  // RGPD — anonymisation irréversible. Une fois posée, les coordonnées sont
  // effacées et l'historique agrégé (appels, deals) reste, rattaché à un
  // pseudonyme stable « Prospect anonymisé #<id> ». La colonne sert de verrou
  // d'idempotence : une seconde demande répond 200 sans rien réécrire.
  anonymizedAt: timestamp('anonymized_at'),
  // Language of the business, detected from legal form / vocabulary / city / website.
  // 'de' | 'fr' | 'it' | 'en' | null when undetermined.
  language: text('language'),
  // How the value was obtained: 'legal_form' | 'vocabulary' | 'city' | 'website'.
  languageSource: text('language_source'),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

/**
 * Historique d'assignation d'un prospect (F0.3).
 *
 * `contacts.assigned_to` est la source de vérité de l'ownership : il ne dit que
 * le propriétaire ACTUEL. Cette table conserve chaque mouvement, y compris les
 * désassignations (`to_user_id = NULL`, retour à la file partagée), ce qui rend
 * une réaffectation contestée démontrable. `assigned_by` et `reason` disent qui
 * a déplacé le prospect et dans quel cadre (route unitaire, affectation de
 * masse, remise à zéro, backfill de migration).
 *
 * Append-only : rien dans l'application ne met à jour ni ne supprime ces
 * lignes. Les FK utilisateurs sont en SET NULL pour que l'historique survive à
 * la suppression d'un compte, comme calls.user_id.
 */
export const contactAssignments = pgTable('contact_assignments', {
  id: serial('id').primaryKey(),
  contactId: integer('contact_id')
    .notNull()
    .references(() => contacts.id, { onDelete: 'cascade' }),
  fromUserId: integer('from_user_id').references(() => users.id, { onDelete: 'set null' }),
  toUserId: integer('to_user_id').references(() => users.id, { onDelete: 'set null' }),
  assignedBy: integer('assigned_by').references(() => users.id, { onDelete: 'set null' }),
  assignedAt: timestamp('assigned_at').defaultNow().notNull(),
  reason: text('reason'),
});

// Every stage movement of a prospect, append-only. Powers the detail-page
// timeline and lets the funnel be audited retroactively (who moved what, when).
export const contactStageHistory = pgTable('contact_stage_history', {
  id: serial('id').primaryKey(),
  contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  fromStage: text('from_stage'),
  toStage: text('to_stage').notNull(),
  changedBy: integer('changed_by').references(() => users.id, { onDelete: 'set null' }),
  /** Nom figé avant suppression du compte : l'historique d'étapes reste nominatif. */
  changedByName: text('changed_by_name'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const referrals = pgTable('referrals', {
  id: serial('id').primaryKey(),
  sourceContactId: integer('source_contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  referredName: text('referred_name'),
  referredPhone: text('referred_phone'),
  referredEmail: text('referred_email'),
  referredContactId: integer('referred_contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  status: text('status').default('contacte'),
  createdAt: timestamp('created_at').defaultNow(),
});
