import { pgTable, text, integer, real, serial, timestamp, jsonb } from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').unique().notNull(),
  password: text('password').notNull(),
  role: text('role').default('demarcheur').notNull(),
  createdAt: timestamp('created_at').defaultNow(),
});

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
  archivedBy: integer('archived_by').references(() => users.id, { onDelete: 'set null' }),
  // Language of the business, detected from legal form / vocabulary / city / website.
  // 'de' | 'fr' | 'it' | 'en' | null when undetermined.
  language: text('language'),
  // How the value was obtained: 'legal_form' | 'vocabulary' | 'city' | 'website'.
  languageSource: text('language_source'),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const calls = pgTable('calls', {
  id: serial('id').primaryKey(),
  contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
  date: timestamp('date').defaultNow(),
  duration: integer('duration'),
  result: text('result').notNull(),
  objection: text('objection'),
  notes: text('notes'),
  nextStep: text('next_step'),
  nextStepAt: timestamp('next_step_at'),
});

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

// Every stage movement of a prospect, append-only. Powers the detail-page
// timeline and lets the funnel be audited retroactively (who moved what, when).
export const contactStageHistory = pgTable('contact_stage_history', {
  id: serial('id').primaryKey(),
  contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  fromStage: text('from_stage'),
  toStage: text('to_stage').notNull(),
  changedBy: integer('changed_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow(),
});

// Journal d'activité temps réel : source de vérité de l'écran « En direct ».
// visibleUserIds null = public (tous les reps) ; [] = réservé aux admins.
export const activityEvents = pgTable('activity_events', {
  id: serial('id').primaryKey(),
  kind: text('kind').notNull(),
  actorUserId: integer('actor_user_id'),
  actorRole: text('actor_role'),
  actorName: text('actor_name'),
  contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  dealId: integer('deal_id').references(() => deals.id, { onDelete: 'set null' }),
  summary: text('summary').notNull(),
  payload: jsonb('payload').notNull().default({}),
  visibleUserIds: integer('visible_user_ids').array(),
  dedupeKey: text('dedupe_key').unique(),
  createdAt: timestamp('created_at').defaultNow(),
});

// Moteur d'alertes (P1) : règles = définitions activables, alertes =
// instances dédupliquées par dedupe_key (idempotence des évaluations).
export const alertRules = pgTable('alert_rules', {
  id: serial('id').primaryKey(),
  code: text('code').unique().notNull(),
  label: text('label').notNull(),
  severity: text('severity').default('warn'),
  params: jsonb('params').notNull().default({}),
  enabled: integer('enabled').default(1),
  recipients: text('recipients').array(),
  createdAt: timestamp('created_at').defaultNow(),
});

export const alerts = pgTable('alerts', {
  id: serial('id').primaryKey(),
  ruleCode: text('rule_code').notNull(),
  contactId: integer('contact_id'),
  userId: integer('user_id'),
  dedupeKey: text('dedupe_key').unique(),
  openedAt: timestamp('opened_at').defaultNow(),
  ackedAt: timestamp('acked_at'),
  ackedBy: integer('acked_by'),
  status: text('status').default('open'),
  summary: text('summary').notNull(),
});
