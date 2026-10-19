import { pgTable, text, integer, real, serial, timestamp, jsonb, AnyPgColumn } from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').unique().notNull(),
  password: text('password').notNull(),
  role: text('role').default('demarcheur').notNull(),
  // DÉACTIVATION, jamais de suppression physique.
  //
  // `users` est la racine de presque tout l'historique du CRM : la supprimer
  // déclenchait des CASCADE (brief_acks, notifications, rep_presence,
  // rep_targets, alerts) et laissait en SET NULL tous les auteurs
  // (calls.user_id, contact_notes.author_id, meetings.user_id,
  // contact_stage_history.changed_by, audit_log.actor_user_id,
  // activity_events.actor_user_id) — l'historique d'un commercial devenait
  // illisible juste au moment où l'admin voulait le consulter (litige,
  // contrôle interne, audit). On garde donc la ligne : `disabled_at` non nul
  // signifie « ne peut plus se connecter », et toutes ses données restent
  // rattachées à LUI (contacts.assigned_to, deals.assigned_to, calls.user_id…).
  //
  // `disabled_at` est aussi l'horloge de révocation : un jeton émis AVANT
  // cette date est considéré périmé (comparaison avec le claim `iat` du JWT,
  // cf. middleware/auth.ts) — c'est ce qui permet de couper une session déjà
  // ouverte sans attendre l'expiration du jeton.
  disabledAt: timestamp('disabled_at'),
  // Référence croisée sur la table qui se déclare : Drizzle exige le type de
  // retour explicite (`AnyPgColumn`) pour casser le cycle d'inférence du TS.
  disabledBy: integer('disabled_by').references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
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
  // Doublon fusionné : pointe vers le survivant (id conservé = liens intacts).
  mergedInto: integer('merged_into'),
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
  /** Nom de l'appelant figé avant suppression du compte (voir authorName). */
  userName: text('user_name'),
  date: timestamp('date').defaultNow(),
  duration: integer('duration'),
  result: text('result').notNull(),
  objection: text('objection'),
  notes: text('notes'),
  nextStep: text('next_step'),
  nextStepAt: timestamp('next_step_at'),
  // Idempotence hors-ligne : le même envoi terrain ne crée pas deux appels.
  clientRef: text('client_ref'),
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
  /** Nom figé avant suppression du compte : l'historique d'étapes reste nominatif. */
  changedByName: text('changed_by_name'),
  createdAt: timestamp('created_at').defaultNow(),
});

// Journal d'activité temps réel : source de vérité de l'écran « En direct ».
// visibleUserIds null = public (tous les reps) ; [] = réservé aux admins.
export const activityEvents = pgTable('activity_events', {
  id: serial('id').primaryKey(),
  kind: text('kind').notNull(),
  actorUserId: integer('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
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
  contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
  dedupeKey: text('dedupe_key').unique(),
  openedAt: timestamp('opened_at').defaultNow(),
  ackedAt: timestamp('acked_at'),
  ackedBy: integer('acked_by').references(() => users.id, { onDelete: 'set null' }),
  status: text('status').default('open'),
  summary: text('summary').notNull(),
});

// P2 — présence déclarée du rep (visible par l'admin en direct).
export const repPresence = pgTable('rep_presence', {
  userId: integer('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  status: text('status').default('off'),
  note: text('note'),
  since: timestamp('since').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

// P2 — rendez-vous (distincts d'une relance : heure + lieu + mode).
export const meetings = pgTable('meetings', {
  id: serial('id').primaryKey(),
  contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
  /** Nom figé avant suppression du compte : le RDV reste attribué. */
  userName: text('user_name'),
  at: timestamp('at').notNull(),
  mode: text('mode').default('visite'),
  address: text('address'),
  notes: text('notes'),
  status: text('status').default('planifie'),
  createdAt: timestamp('created_at').defaultNow(),
});

// P2 — notes internes horodatées + tags, partagées dans l'équipe assignée.
export const contactNotes = pgTable('contact_notes', {
  id: serial('id').primaryKey(),
  contactId: integer('contact_id').notNull().references(() => contacts.id, { onDelete: 'cascade' }),
  authorId: integer('author_id').references(() => users.id, { onDelete: 'set null' }),
  /**
   * NOM de l'auteur, figé au moment de la suppression du compte.
   *
   * `authorId` est en ON DELETE SET NULL : sans cette copie, supprimer un
   * démarcheur rendrait ses notes anonymes — le texte resterait, mais plus
   * personne ne saurait qui l'a écrit. C'est exactement l'invariant client :
   * « l'admin doit avoir accès à l'historique des notes prises par le
   * démarcheur, même quand le compte est supprimé ».
   *
   * Rempli par un trigger BEFORE DELETE sur `users` (voir db/index.ts), donc
   * valable pour TOUTE voie de suppression, pas seulement la route dédiée.
   */
  authorName: text('author_name'),
  body: text('body').notNull(),
  tags: text('tags').array().default([]),
  createdAt: timestamp('created_at').defaultNow(),
});

// P3 — demandes rep → admin (arbitrage, recherche technique, lead douteux).
export const adminRequests = pgTable('admin_requests', {
  id: serial('id').primaryKey(),
  contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'cascade' }),
  requestedBy: integer('requested_by').references(() => users.id, { onDelete: 'set null' }),
  reasonCode: text('reason_code').default('autre'),
  message: text('message'),
  status: text('status').default('open'),
  assignedTo: integer('assigned_to').references(() => users.id, { onDelete: 'set null' }),
  answer: text('answer'),
  openedAt: timestamp('opened_at').defaultNow(),
  answeredAt: timestamp('answered_at'),
  answeredBy: integer('answered_by').references(() => users.id, { onDelete: 'set null' }),
});

// P3 — briefs admin → rep(s) + acquittements individuels.
export const briefs = pgTable('briefs', {
  id: serial('id').primaryKey(),
  title: text('title').notNull(),
  body: text('body'),
  targetUserIds: integer('target_user_ids').array(),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow(),
});

export const briefAcks = pgTable('brief_acks', {
  briefId: integer('brief_id').notNull().references(() => briefs.id, { onDelete: 'cascade' }),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  ackedAt: timestamp('acked_at').defaultNow(),
});

// P3 — notifications in-app (badge persistant).
export const notifications = pgTable('notifications', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  severity: text('severity').default('info'),
  title: text('title').notNull(),
  body: text('body'),
  link: text('link'),
  dedupeKey: text('dedupe_key').unique(),
  readAt: timestamp('read_at'),
  actedAt: timestamp('acted_at'),
  createdAt: timestamp('created_at').defaultNow(),
});

// P3 — outbox e-mail (le SMTP ne doit jamais bloquer une écriture métier).
export const emailOutbox = pgTable('email_outbox', {
  id: serial('id').primaryKey(),
  toEmail: text('to_email').notNull(),
  subject: text('subject').notNull(),
  bodyHtml: text('body_html').notNull(),
  template: text('template'),
  dedupeKey: text('dedupe_key').unique(),
  status: text('status').default('pending'),
  attempts: integer('attempts').default(0),
  lastError: text('last_error'),
  sentAt: timestamp('sent_at'),
  createdAt: timestamp('created_at').defaultNow(),
});

// P4 — journal d'audit (avant/après des écritures sensibles).
export const auditLog = pgTable('audit_log', {
  id: serial('id').primaryKey(),
  entity: text('entity').notNull(),
  entityId: integer('entity_id'),
  action: text('action').notNull(),
  actorUserId: integer('actor_user_id'),
  /**
   * NOM de l'acteur, figé au moment de la suppression du compte.
   *
   * Même raison que `contact_notes.author_name` : `actor_user_id` est en
   * ON DELETE SET NULL. Sans cette copie, supprimer un démarcheur ferait dire
   * au journal que ses modifications ont été faites par « système » — ce qui
   * est faux, et pire qu'une absence de trace.
   */
  actorName: text('actor_name'),
  before: jsonb('before'),
  after: jsonb('after'),
  createdAt: timestamp('created_at').defaultNow(),
});

// P4 — poids de conversion par stage (prévisionnel).
export const stageProbabilities = pgTable('stage_probabilities', {
  stage: text('stage').primaryKey(),
  probability: real('probability').notNull().default(0),
  updatedAt: timestamp('updated_at').defaultNow(),
});

// P5 — argumentaires par langue (le rep appelle en DE/IT/FR).
export const scripts = pgTable('scripts', {
  id: serial('id').primaryKey(),
  language: text('language').default('fr'),
  kind: text('kind').default('appel'),
  title: text('title').notNull(),
  body: text('body').notNull(),
  position: integer('position').default(0),
  active: integer('active').default(1),
  updatedBy: integer('updated_by'),
  updatedAt: timestamp('updated_at').defaultNow(),
  createdAt: timestamp('created_at').defaultNow(),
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

// P2 — objectifs mensuels par commercial.
export const repTargets = pgTable('rep_targets', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  periodStart: text('period_start').notNull(),
  periodEnd: text('period_end').notNull(),
  calls: integer('calls').default(0),
  rdv: integer('rdv').default(0),
  deals: integer('deals').default(0),
  revenue: integer('revenue').default(0),
  createdBy: integer('created_by'),
  createdAt: timestamp('created_at').defaultNow(),
});
