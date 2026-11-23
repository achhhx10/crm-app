import { sql } from 'drizzle-orm';
import { boolean, index, integer, jsonb, pgTable, real, serial, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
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
  /** Pays du prospect : CH, FR ou DE (P01). */
  country: text('country').default('CH').notNull(),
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
  /** Lot de portefeuille courant. NULL = affectation historique, non suivie. */
  portfolioBatchId: uuid('portfolio_batch_id').references(() => contactAssignmentBatches.id, { onDelete: 'set null' }),
  /** Date d'attribution : borne basse de la couverture (« appels depuis »). */
  assignedAt: timestamp('assigned_at', { withTimezone: true }),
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
 * Référentiel des villes (D14).
 *
 * `contacts.city` reste le texte affiché et stocké, mais il est TOUJOURS
 * normalisé avant écriture : espaces compactés, puis résolution d'alias via
 * cette table. Le couple `alias_key` (clé insensible à la casse, aux accents
 * et à la ponctuation) → `canonical` permet de fusionner « Neuchatel »,
 * « NEUCHÂTEL » et « Neuchâtel » sans imposer une règle de couverture : la
 * couverture géographique reste une décision humaine.
 *
 * Aucune règle automatique d'affectation ne lit cette table. Elle ne sert
 * qu'à l'orthographe et aux filtres.
 */
export const cityAliases = pgTable('city_aliases', {
  aliasKey: text('alias_key').primaryKey(),
  alias: text('alias').notNull(),
  canonical: text('canonical').notNull(),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  canonical: index('idx_city_aliases_canonical').on(table.canonical),
}));

/**
 * LOT D'ATTRIBUTION PAR FILTRES (A1).
 *
 * Chaque opération d'affectation par filtres crée UNE ligne : elle fige le
 * périmètre demandé (`filters`), la cible et les compteurs, et sert de point
 * d'ancrage à l'annulation d'un lot. L'identifiant UUID est généré par
 * l'application (`crypto.randomUUID()`), pas par la base : aucune extension
 * (`pgcrypto`) n'est nécessaire et le même identifiant est écrit dans
 * `contact_assignments.batch_id` au moment du mouvement.
 *
 * `matched` = prospects correspondant aux filtres (archivés/fusionnés et
 * protégés compris) ; `changed` = mouvements d'ownership réellement écrits.
 * `undone_at` / `undone_by` restent NULL tant que le lot n'a pas été annulé.
 */
export const contactAssignmentBatches = pgTable(
  'contact_assignment_batches',
  {
    id: uuid('id').primaryKey(),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    targetUserId: integer('target_user_id').references(() => users.id, { onDelete: 'set null' }),
    filters: jsonb('filters').$type<Record<string, unknown>>().notNull(),
    matched: integer('matched').notNull(),
    changed: integer('changed').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    undoneAt: timestamp('undone_at', { withTimezone: true }),
    undoneBy: integer('undone_by').references(() => users.id, { onDelete: 'set null' }),
    /** Échéance du lot. NULL = lot historique, sans règle de consommation. */
    dueAt: timestamp('due_at', { withTimezone: true }),
    /** assignment = opération historique ; batch = lot de portefeuille suivi ; withdrawal = retrait motivé. */
    kind: text('kind').default('assignment').notNull(),
    note: text('note'),
    /** Clôture logique : plus de règle R3 calculée sur ce lot. */
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closedReason: text('closed_reason'),
  },
  (table) => ({
    created: index('idx_contact_assignment_batches_created').on(table.createdAt),
    target: index('idx_contact_assignment_batches_target').on(table.targetUserId, table.createdAt),
    due: index('idx_contact_assignment_batches_due').on(table.dueAt),
  }),
);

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
 *
 * `batch_id` (A1) relie le mouvement au lot d'attribution par filtres : c'est
 * la clé d'une annulation exacte, sans dépendre d'un rejeu des filtres.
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
  batchId: uuid('batch_id').references(() => contactAssignmentBatches.id, { onDelete: 'set null' }),
}, (table) => ({
  batch: index('idx_contact_assignments_batch').on(table.batchId),
}));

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
  /** Motif facultatif, journalisé avec la transition. */
  reason: text('reason'),
  /**
   * Transition système (machine de vente). `false` pour toute action manuelle ;
   * la colonne rend l'origine d'une étape signée/perdue démontrable.
   */
  system: boolean('system').default(false).notNull(),
  /**
   * Clé anti-double-clic. NULLABLE : les lignes historiques et les transitions
   * sans clé restent valides ; l'index unique partiel empêche un rejeu de
   * produire une seconde ligne.
   */
  idempotencyKey: text('idempotency_key'),
  createdAt: timestamp('created_at').defaultNow(),
}, (table) => ({
  contactCreated: index('idx_stage_history_contact_created').on(
    table.contactId,
    table.createdAt,
    table.id,
  ),
  idempotency: uniqueIndex('contact_stage_history_idempotency_uq')
    .on(table.idempotencyKey)
    .where(sql`${table.idempotencyKey} IS NOT NULL`),
}));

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

/**
 * PRÉFÉRENCES D'AFFICHAGE D'UN PROSPECT, PAR UTILISATEUR (Lot 3).
 *
 * « Masquer » un prospect est une préférence de VUE, pas une propriété de la
 * donnée : la table porte donc le couple (utilisateur, prospect), jamais le
 * prospect seul. Masquer un prospect pour moi ne le masque ni pour l'admin ni
 * pour mes pairs, et ne change AUCUN chiffre (métriques, KPI, pipeline,
 * portefeuille).
 *
 * UNE LIGNE PAR COUPLE : la contrainte unique (user_id, contact_id) rend le
 * masquage idempotent — masquer deux fois le même prospect met à jour la
 * ligne au lieu d'en créer une seconde.
 *
 * `hiddenAt` est TOUJOURS renseigné : l'audit doit pouvoir dire QUAND le
 * prospect a été masqué, pas seulement par qui.
 */
export const contactPreferences = pgTable(
  'contact_preferences',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    contactId: integer('contact_id')
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    hiddenAt: timestamp('hidden_at').defaultNow().notNull(),
  },
  (table) => ({
    userContact: uniqueIndex('contact_preferences_user_contact_uq').on(table.userId, table.contactId),
    contact: index('idx_contact_preferences_contact').on(table.contactId),
  }),
);

/**
 * VUES ENREGISTRÉES DE L'ÉCRAN PROSPECTS, PAR UTILISATEUR (Lot 3).
 *
 * Une vue est un jeu de filtres nommé (« à appeler aujourd'hui », « premium
 * Lausanne »). Elle vit côté serveur : elle survit au navigateur, au poste et
 * au téléphone, et elle n'est jamais partagée entre reps.
 *
 * `filters` est un JSONB : la forme des filtres évolue sans DDL. L'index
 * partiel `oneDefault` garantit AU PLUS une vue par défaut par utilisateur.
 */
export const contactSavedViews = pgTable(
  'contact_saved_views',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    filters: jsonb('filters').$type<Record<string, string>>().notNull().default({}),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    userName: uniqueIndex('contact_saved_views_user_name_uq').on(table.userId, table.name),
    user: index('idx_contact_saved_views_user').on(table.userId),
    // Même index partiel que la migration : sans lui, `db:generate` verrait un
    // index présent en base mais absent du schéma et proposerait de le DROP.
    oneDefault: uniqueIndex('idx_contact_saved_views_one_default')
      .on(table.userId)
      .where(sql`is_default = TRUE`),
  }),
);
