import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  customType,
  index,
  integer,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { teams, users } from './users';

/**
 * `bytea` n'a pas de builder natif dans Drizzle : le type custom garde le
 * typage (`Buffer`) aligné sur le DDL de la migration 0038. Les listes de
 * messages ne sélectionnent JAMAIS cette colonne — seules les méta
 * (id, filename, mime, size) sortent de l'API.
 */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

/**
 * CHAT INTERNE (P2.1, étendu V2 Lot 4).
 *
 * Six tables, volontairement minimales :
 *   - chat_channels        : le canal (général, équipe, administration,
 *                            personnalisé, message direct) ;
 *   - chat_channel_members : les membres EXPLICITES des canaux custom/direct ;
 *   - chat_messages        : le message, avec ses mentions résolues en ids ;
 *   - chat_reads           : le curseur de lecture de chaque utilisateur ;
 *   - chat_message_reactions : réactions stables par message et utilisateur ;
 *   - chat_attachments     : pièces jointes images, octets en base.
 *
 * APPARTENANCE DÉRIVÉE vs EXPLICITE
 * ----------------------------------
 * `general` = tous les comptes actifs, `team` = membres de l'équipe + admins,
 * `admin` = admins. Ces trois-là n'ont AUCUNE ligne dans
 * `chat_channel_members` : leur périmètre se calcule à la lecture. `custom`
 * (canal de travail créé par un admin) et `direct` (1:1 privé) portent au
 * contraire une liste explicite — c'est elle qui décide qui lit.
 *
 * POURQUOI UN CURSEUR `last_read_at` ET PAS UN `last_read_message_id`.
 * Le reste du produit manipule des horodatages (activité, notifications,
 * présence). Un seul type de curseur évite deux horloges à comparer et permet
 * de calculer le non-lu par simple prédicat `created_at > last_read_at`.
 * Le prix est un cas limite : deux messages insérés dans la même milliseconde
 * peuvent être comptés ensemble. Le tri d'affichage, lui, reste sur `id` —
 * l'ordre de lecture ne dépend jamais de l'horloge.
 *
 * ADDITIF : la migration 0007 crée les trois tables historiques, la migration
 * 0015 ajoute les colonnes `created_by`, `is_archived`, `direct_key` et la
 * table `chat_channel_members`. Aucune ligne existante n'est réécrite.
 */

/** `general` = tout le monde, `team` = équipe + admins, `admin` = admins. */
export type ChatChannelKind = 'general' | 'team' | 'admin' | 'custom' | 'direct';

export const chatChannels = pgTable(
  'chat_channels',
  {
    id: serial('id').primaryKey(),
    /** Identifiant stable et lisible (`general`, `admin`, `team-<id>`, `dm-<a>-<b>`). */
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    /** general | team | admin | custom | direct — contrôlé aussi par la contrainte SQL. */
    kind: text('kind').notNull().default('general'),
    /** NULL pour `general`/`admin`/`custom`/`direct`, obligatoire pour un canal d'équipe. */
    teamId: integer('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    /**
     * Auteur de la création (admin pour un canal custom, initiateur pour un
     * direct). SET NULL : supprimer un compte ne doit pas effacer le canal des
     * autres participants.
     */
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    /**
     * Canal masqué de la liste. L'historique reste lisible par les membres et
     * l'écriture est refusée par le service. Réversible, jamais supprimé.
     */
    isArchived: boolean('is_archived').notNull().default(false),
    /**
     * Paire ordonnée `min(user_id):max(user_id)` d'un message direct, NULL
     * pour tous les autres canaux. UNIQUE en base : deux appels simultanés
     * A→B et B→A retombent sur la MÊME ligne.
     */
    directKey: text('direct_key'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    // L'unicité du slug est le point d'appui de l'idempotence (`ON CONFLICT`).
    slugUq: uniqueIndex('chat_channels_slug_uq').on(table.slug),
    kindIdx: index('idx_chat_channels_kind').on(table.kind),
    teamIdx: index('idx_chat_channels_team').on(table.teamId),
    directKeyUq: uniqueIndex('chat_channels_direct_key_uq').on(table.directKey),
  }),
);

/**
 * Membres explicites d'un canal `custom` ou `direct`.
 *
 * `general`, `team` et `admin` n'utilisent PAS cette table : leur appartenance
 * est dérivée à la lecture (tous / équipe+admins / admins). Pour un canal
 * custom, les admins sont ajoutés au périmètre par le service sans être
 * stockés ici (ils administrent le canal sans en être « membres explicites »).
 */
export const chatChannelMembers = pgTable(
  'chat_channel_members',
  {
    channelId: integer('channel_id')
      .notNull()
      .references(() => chatChannels.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    addedAt: timestamp('added_at').notNull().defaultNow(),
  },
  (table) => ({
    // UNIQUE(channel_id, user_id) + index de lecture des membres d'un canal.
    pk: primaryKey({ columns: [table.channelId, table.userId] }),
    // Index inverse : canaux explicites d'un utilisateur (liste des DMs).
    userIdx: index('idx_chat_channel_members_user').on(table.userId),
  }),
);

export const chatMessages = pgTable(
  'chat_messages',
  {
    id: serial('id').primaryKey(),
    channelId: integer('channel_id')
      .notNull()
      .references(() => chatChannels.id, { onDelete: 'cascade' }),
    // SET NULL : purger un compte ne doit pas effacer la conversation des
    // autres. Le nom affiché est résolu à la lecture ; absent, l'UI écrit
    // « Compte supprimé ».
    authorId: integer('author_id').references(() => users.id, { onDelete: 'set null' }),
    body: text('body').notNull(),
    /** Ids des utilisateurs mentionnés, validés côté service avant insertion. */
    mentions: integer('mentions').array().notNull().default(sql`'{}'::integer[]`),
    /**
     * Message racine d'un fil (Lot 2, migration 0038). NULL = message racine.
     * Un seul niveau : le service n'accepte qu'un parent racine, la base
     * interdit seulement l'auto-réponse (parent_message_id <> id).
     */
    parentMessageId: integer('parent_message_id').references(
      (): AnyPgColumn => chatMessages.id,
      { onDelete: 'cascade' },
    ),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    /**
     * Dernière modification du corps par son auteur. NULL = jamais modifié.
     * La fenêtre d'édition reste PENDING : aucune limite arbitraire n'est
     * posée ici tant que la décision n'est pas prise.
     */
    editedAt: timestamp('edited_at'),
    /**
     * SUPPRESSION LOGIQUE (tombstone). La ligne et son auteur restent en base
     * pour l'audit et l'historique du canal ; le corps est effacé et l'API ne
     * renvoie plus que « Message supprimé ».
     */
    deletedAt: timestamp('deleted_at'),
    /** Auteur de la suppression (l'auteur ou un admin modérateur). */
    deletedBy: integer('deleted_by').references(() => users.id, { onDelete: 'set null' }),
    /**
     * Message d'origine d'un TRANSFERT (Lot 4c, migration 0042). NULL = message
     * saisi dans ce canal. AUTO-RÉFÉRENCE `ON DELETE SET NULL` : supprimer la
     * source ne doit pas emporter les copies déjà transférées, seulement leur
     * provenance. Les pièces jointes ne sont jamais copiées par un transfert.
     */
    forwardedFromMessageId: integer('forwarded_from_message_id').references(
      (): AnyPgColumn => chatMessages.id,
      { onDelete: 'set null' },
    ),
    /** Auteur du message d'origine ; NULL = compte purgé ou message local. */
    forwardedFromAuthorId: integer('forwarded_from_author_id').references(
      (): AnyPgColumn => users.id,
      { onDelete: 'set null' },
    ),
  },
  (table) => ({
    // Tri de lecture principal : derniers messages d'un canal, sans tri fichier.
    channelIdx: index('idx_chat_messages_channel').on(table.channelId, table.id),
    authorIdx: index('idx_chat_messages_author').on(table.authorId),
    deletedIdx: index('idx_chat_messages_deleted_at').on(table.deletedAt),
    // Lot 2 — flux d'un canal sans les réponses de fil (index partiel), puis
    // lecture des réponses d'un message racine.
    rootsIdx: index('idx_chat_messages_roots')
      .on(table.channelId, table.id)
      .where(sql`${table.parentMessageId} IS NULL`),
    parentIdx: index('idx_chat_messages_parent').on(table.parentMessageId, table.id),
    // Lot 4c — traçabilité des transferts. Index PARTIEL : la très grande
    // majorité des messages n'est pas transférée, le NULL ne coûte rien.
    forwardedIdx: index('idx_chat_messages_forwarded_from_message')
      .on(table.forwardedFromMessageId)
      .where(sql`${table.forwardedFromMessageId} IS NOT NULL`),
    parentCheck: check(
      'chat_messages_parent_message_check',
      sql`${table.parentMessageId} IS NULL OR ${table.parentMessageId} <> ${table.id}`,
    ),
  }),
);

/**
 * Réactions d'un message (Lot 2, migration 0038).
 *
 * Un code stable et fermé par utilisateur et par message :
 * `thumbs_up | heart | laugh | tada | eyes | check`. La clé primaire complète
 * porte l'unicité du toggle ; l'index sur `message_id` sert l'agrégation d'un
 * lot de messages. Aucune notification n'est déclenchée par une réaction.
 */
export const chatMessageReactions = pgTable(
  'chat_message_reactions',
  {
    messageId: integer('message_id')
      .notNull()
      .references(() => chatMessages.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    reaction: text('reaction').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.messageId, table.userId, table.reaction] }),
    messageIdx: index('idx_chat_message_reactions_message').on(table.messageId),
    reactionCheck: check(
      'chat_message_reactions_reaction_check',
      sql`${table.reaction} IN ('thumbs_up', 'heart', 'laugh', 'tada', 'eyes', 'check')`,
    ),
  }),
);

/**
 * Pièces jointes (Lot 2, migrations 0038/0042, stockage Lot 4d / 0043).
 *
 * Deux supports sont possibles, décrits par `storage_driver` :
 *   - `db` : les octets vivent dans `data BYTEA` (historique) ;
 *   - `s3` : les octets vivent dans un bucket privé, `data` est NULL et
 *     `storage_key` porte la clé de l'objet (`chat/<channel_id>/<uuid>`).
 *
 * Aucune URL publique : la lecture passe par une route qui vérifie l'accès au
 * canal puis délègue au driver de la ligne (`chatStorage`). `sha256` porte
 * l'empreinte hexadécimale des octets, `kind` le type métier qui décide de la
 * borne de taille (image/audio 2 Mio, fichier 10 Mio). `message_id` est
 * NULLABLE le temps de l'upload, puis rattaché au message dans la même
 * transaction. Seules les méta (id, filename, mime, size) sont renvoyées par
 * les listes : `data` n'est jamais sélectionnée.
 */
export const chatAttachments = pgTable(
  'chat_attachments',
  {
    id: serial('id').primaryKey(),
    channelId: integer('channel_id')
      .notNull()
      .references(() => chatChannels.id, { onDelete: 'cascade' }),
    /** NULL = upload non encore rattaché à un message. */
    messageId: integer('message_id').references(() => chatMessages.id, { onDelete: 'cascade' }),
    uploaderId: integer('uploader_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    filename: text('filename').notNull(),
    mime: text('mime').notNull(),
    /** Support effectif de la ligne : base (`db`) ou bucket S3 (`s3`). */
    storageDriver: text('storage_driver').notNull().default('db'),
    /** Clé de l'objet S3 ; NULL pour une ligne stockée en base. */
    storageKey: text('storage_key'),
    /** SHA-256 hexadécimal minuscule ; NULL pour les lignes historiques. */
    sha256: text('sha256'),
    /** Type métier qui décide de la borne de taille. */
    kind: text('kind').notNull().default('image'),
    /** 1 octet .. 2 Mio (image/audio) ou 10 Mio (fichier), borné en base. */
    size: integer('size').notNull(),
    /** NULL en mode s3 : les octets vivent dans le bucket, pas en base. */
    data: bytea('data'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    messageIdx: index('idx_chat_attachments_message').on(table.messageId),
    channelMessageIdx: index('idx_chat_attachments_channel_message').on(
      table.channelId,
      table.messageId,
    ),
    // Quota et liste des uploads d'un utilisateur.
    uploaderCreatedIdx: index('idx_chat_attachments_uploader_created').on(
      table.uploaderId,
      table.createdAt,
    ),
    // Une clé S3 n'appartient qu'à une ligne ; index PARTIEL pour ignorer les
    // lignes db dont `storage_key` est NULL.
    storageKeyUq: uniqueIndex('chat_attachments_storage_key_uq')
      .on(table.storageKey)
      .where(sql`${table.storageKey} IS NOT NULL`),
    storageDriverCheck: check(
      'chat_attachments_storage_driver_check',
      sql`${table.storageDriver} IN ('db', 's3')`,
    ),
    kindCheck: check(
      'chat_attachments_kind_check',
      sql`${table.kind} IN ('image', 'audio', 'file')`,
    ),
    // db ⇒ octets présents et aucune clé ; s3 ⇒ aucun octet et une clé.
    storageCheck: check(
      'chat_attachments_storage_check',
      sql`(${table.storageDriver} = 'db' AND ${table.data} IS NOT NULL AND ${table.storageKey} IS NULL)
          OR (${table.storageDriver} = 's3' AND ${table.data} IS NULL AND ${table.storageKey} IS NOT NULL)`,
    ),
    sha256Check: check(
      'chat_attachments_sha256_check',
      sql`${table.sha256} IS NULL OR ${table.sha256} ~ '^[0-9a-f]{64}$'`,
    ),
    sizeCheck: check(
      'chat_attachments_size_check',
      sql`(${table.kind} IN ('image', 'audio') AND ${table.size} BETWEEN 1 AND 2097152)
          OR (${table.kind} = 'file' AND ${table.size} BETWEEN 1 AND 10485760)`,
    ),
    mimeCheck: check(
      'chat_attachments_mime_check',
      sql`${table.mime} IN ('image/jpeg', 'image/png', 'image/webp', 'audio/webm', 'audio/mp4', 'audio/ogg', 'application/pdf', 'application/zip')`,
    ),
  }),
);

/**
 * Brouillons de message (Lot 3, migration 0039).
 *
 * Un brouillon par utilisateur et par contexte :
 *   - `parent_message_id IS NULL`  : brouillon du composer du canal ;
 *   - `parent_message_id NOT NULL` : brouillon de réponse dans un fil.
 *
 * L'unicité est portée par DEUX index partiels (PostgreSQL considère les NULL
 * distincts). Le corps est borné à 1..2000 caractères comme un message actif ;
 * `updated_at` sert au tri et à la purge des brouillons inactifs (30 jours).
 */
export const chatDrafts = pgTable(
  'chat_drafts',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    channelId: integer('channel_id')
      .notNull()
      .references(() => chatChannels.id, { onDelete: 'cascade' }),
    /** NULL = brouillon de canal ; non NULL = brouillon de fil. */
    parentMessageId: integer('parent_message_id').references(() => chatMessages.id, {
      onDelete: 'cascade',
    }),
    body: text('body').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    // Un seul brouillon de canal par (utilisateur, canal).
    rootUq: uniqueIndex('chat_drafts_root_uq')
      .on(table.userId, table.channelId)
      .where(sql`${table.parentMessageId} IS NULL`),
    // Un seul brouillon par (utilisateur, canal, message racine).
    threadUq: uniqueIndex('chat_drafts_thread_uq')
      .on(table.userId, table.channelId, table.parentMessageId)
      .where(sql`${table.parentMessageId} IS NOT NULL`),
    userUpdatedIdx: index('idx_chat_drafts_user_updated').on(
      table.userId,
      sql`${table.updatedAt} DESC`,
    ),
    updatedIdx: index('idx_chat_drafts_updated_at').on(table.updatedAt),
    bodyCheck: check(
      'chat_drafts_body_check',
      sql`char_length(${table.body}) BETWEEN 1 AND 2000`,
    ),
  }),
);

export const chatReads = pgTable(
  'chat_reads',
  {
    channelId: integer('channel_id')
      .notNull()
      .references(() => chatChannels.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Tout message STRICTEMENT postérieur compte comme non lu. */
    lastReadAt: timestamp('last_read_at').notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.channelId, table.userId] }),
  }),
);

/**
 * Niveau de notification personnel d'un canal (Lot 3, migration 0039).
 *
 *   - `all`      : chaque message notifie (défaut historique) ;
 *   - `mentions` : seules les mentions explicites notifient ;
 *   - `none`     : aucune notification (aligné avec `muted_at`).
 */
export type ChatNotifyLevel = 'all' | 'mentions' | 'none';

/**
 * Préférences PAR UTILISATEUR et PAR CANAL (V2 Lot 1, migration 0037).
 *
 * Réglages personnels, indépendants du canal partagé :
 *   - `pinned_at`    : épinglé en tête de la liste ;
 *   - `muted_at`     : exclu du badge non-lu et des notifications ;
 *   - `archived_at`  : masqué de la liste de CET utilisateur — c'est le
 *                      mécanisme de « quitter » un message direct sans
 *                      supprimer la membership (getOrCreateDirect la
 *                      recréerait) ;
 *   - `notify_level` : granularité des notifications (`all` par défaut,
 *                      `mentions`, `none`).
 *
 * Une ligne par couple (canal, utilisateur), supprimée en cascade. Aucun canal
 * dérivé (general/team/admin) n'a besoin d'une ligne pour exister : son
 * périmètre reste calculé à la lecture.
 */
export const chatChannelPrefs = pgTable(
  'chat_channel_prefs',
  {
    channelId: integer('channel_id')
      .notNull()
      .references(() => chatChannels.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Non NULL = épinglé (la date sert de tri secondaire entre épinglés). */
    pinnedAt: timestamp('pinned_at'),
    /** Non NULL = en sourdine : pas de badge, pas de notification. */
    mutedAt: timestamp('muted_at'),
    /** Non NULL = masqué pour cet utilisateur uniquement. */
    archivedAt: timestamp('archived_at'),
    /**
     * `all` (défaut) | `mentions` | `none` (Lot 3, migration 0039).
     * Vocabulaire fermé, contrôlé aussi par la contrainte SQL.
     */
    notifyLevel: text('notify_level').notNull().default('all'),
    /**
     * TRUE = `notify_level` a été choisi explicitement par l'utilisateur
     * (Lot 4b, migration 0041). FALSE = ligne héritée du défaut historique ;
     * elle pourra suivre `users.chat_notify_default` sans écraser un choix
     * personnel.
     */
    notifyLevelExplicit: boolean('notify_level_explicit').notNull().default(false),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.channelId, table.userId] }),
    userIdx: index('idx_chat_channel_prefs_user').on(table.userId),
    notifyLevelCheck: check(
      'chat_channel_prefs_notify_level_check',
      sql`${table.notifyLevel} IN ('all', 'mentions', 'none')`,
    ),
  }),
);

/**
 * DEMANDE DE RETRAIT d'un fil custom.
 *
 * L'agent reste membre tant que l'admin créateur du fil n'a pas approuvé. Une
 * seule demande pending par (canal, agent) ; une décision est horodatée et
 * nominative. Le fil et ses messages restent intacts.
 */
export const chatLeaveRequests = pgTable(
  'chat_leave_requests',
  {
    id: serial('id').primaryKey(),
    channelId: integer('channel_id')
      .notNull()
      .references(() => chatChannels.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('pending'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    decidedAt: timestamp('decided_at'),
    decidedBy: integer('decided_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (table) => ({
    onePending: uniqueIndex('chat_leave_requests_one_pending_uq')
      .on(table.channelId, table.userId)
      .where(sql`status = 'pending'`),
    channelStatus: index('idx_chat_leave_requests_channel').on(table.channelId, table.status),
  }),
);

/**
 * Curseur de lecture d'un FIL (Lot 4a, migration 0040).
 *
 * Contrairement à `chat_reads` (curseur de canal horodaté), le fil utilise un
 * **id de message** : dans un fil, l'ordre de lecture est l'ordre des ids, pas
 * celui de l'horloge. `last_read_message_id = 0` signifie « aucun message lu » :
 * la valeur par défaut rend une ligne immédiatement valide pour un upsert.
 *
 * La clé primaire `(user_id, root_message_id)` garantit un seul curseur par
 * utilisateur et par message racine. Supprimer le message racine (ou le compte)
 * supprime le curseur en cascade.
 */
export const chatThreadReads = pgTable(
  'chat_thread_reads',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    rootMessageId: integer('root_message_id')
      .notNull()
      .references(() => chatMessages.id, { onDelete: 'cascade' }),
    /** Dernier id de message lu dans le fil ; 0 = aucun message lu. */
    lastReadMessageId: integer('last_read_message_id').notNull().default(0),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.userId, table.rootMessageId] }),
    // Calcul du non-lu d'une page de fils : une lecture par racine.
    rootIdx: index('idx_chat_thread_reads_root').on(table.rootMessageId),
  }),
);

/**
 * Signets personnels (Lot 4a, migration 0040).
 *
 * Un signet par couple (utilisateur, message) : la clé primaire rend le toggle
 * idempotent sans index unique supplémentaire. L'index
 * `(user_id, created_at DESC, message_id DESC)` sert la pagination keyset de la
 * liste des signets ; `message_id` sert l'agrégation par message et la purge en
 * cascade. Aucun compteur public n'est exposé (donnée personnelle).
 */
export const chatMessageBookmarks = pgTable(
  'chat_message_bookmarks',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    messageId: integer('message_id')
      .notNull()
      .references(() => chatMessages.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.userId, table.messageId] }),
    userCreatedIdx: index('idx_chat_message_bookmarks_user_created').on(
      table.userId,
      sql`${table.createdAt} DESC`,
      sql`${table.messageId} DESC`,
    ),
    messageIdx: index('idx_chat_message_bookmarks_message').on(table.messageId),
  }),
);

/**
 * Épingles de canal (Lot 4a, migration 0040).
 *
 * Le service limite l'épingle à un message RACINE du même canal ; la base porte
 * l'unicité `(channel_id, message_id)` et les cascades. `pinned_by` est
 * nullable `ON DELETE SET NULL` : purger un compte ne doit pas retirer
 * l'épingle du canal ni effacer l'audit de son existence.
 */
export const chatChannelPins = pgTable(
  'chat_channel_pins',
  {
    channelId: integer('channel_id')
      .notNull()
      .references(() => chatChannels.id, { onDelete: 'cascade' }),
    messageId: integer('message_id')
      .notNull()
      .references(() => chatMessages.id, { onDelete: 'cascade' }),
    /** NULL = auteur du pin supprimé (compte purgé), l'épingle reste. */
    pinnedBy: integer('pinned_by').references(() => users.id, { onDelete: 'set null' }),
    pinnedAt: timestamp('pinned_at').notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.channelId, table.messageId] }),
    // Bandeau des épingles : plus récentes d'abord.
    channelPinnedIdx: index('idx_chat_channel_pins_channel_pinned').on(
      table.channelId,
      sql`${table.pinnedAt} DESC`,
    ),
    messageIdx: index('idx_chat_channel_pins_message').on(table.messageId),
  }),
);

/** Motif fermé d'un signalement de message (Lot 4b, migration 0041). */
export type ChatReportReason = 'spam' | 'harassment' | 'offensive' | 'other';

/** Statut de modération d'un signalement (Lot 4b, migration 0041). */
export type ChatReportStatus = 'pending' | 'resolved' | 'dismissed';

/**
 * Signalements de messages (Lot 4b, migration 0041).
 *
 * Un utilisateur signale un message avec un motif fermé. `reporter_id` est
 * nullable `ON DELETE SET NULL` : purger un compte ne doit pas effacer la
 * preuve du signalement. `resolved_by` suit la même règle pour conserver la
 * décision datée même si le modérateur est purgé. La clé primaire est un id
 * technique : un même utilisateur peut signaler plusieurs messages, mais un
 * index UNIQUE PARTIEL `(reporter_id, message_id) WHERE status = 'pending'`
 * interdit deux signalements simultanément en attente sur le même message. Le
 * prédicat partiel autorise un nouvel envoi après `resolved` ou `dismissed`.
 */
export const chatMessageReports = pgTable(
  'chat_message_reports',
  {
    id: serial('id').primaryKey(),
    messageId: integer('message_id')
      .notNull()
      .references(() => chatMessages.id, { onDelete: 'cascade' }),
    /** NULL = compte du signalant purgé, le signalement reste. */
    reporterId: integer('reporter_id').references(() => users.id, { onDelete: 'set null' }),
    reason: text('reason').notNull(),
    /** Note libre du signalant, NULL ou 1..500 caractères. */
    note: text('note'),
    status: text('status').notNull().default('pending'),
    /** NULL = modérateur purgé, la décision et sa date restent. */
    resolvedBy: integer('resolved_by').references(() => users.id, { onDelete: 'set null' }),
    resolvedAt: timestamp('resolved_at'),
    /** Note de résolution, NULL ou 1..500 caractères. */
    resolutionNote: text('resolution_note'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    // Au plus un signalement pending par (signalant, message).
    onePending: uniqueIndex('chat_message_reports_one_pending_uq')
      .on(table.reporterId, table.messageId)
      .where(sql`status = 'pending'`),
    // File de modération : statut puis ancienneté.
    statusCreatedIdx: index('idx_chat_message_reports_status_created').on(
      table.status,
      table.createdAt,
    ),
    // Agrégation par message et purge en cascade.
    messageIdx: index('idx_chat_message_reports_message').on(table.messageId),
    // Lot 4c — rétention : seules les décisions traitées portent `resolved_at`.
    resolvedIdx: index('idx_chat_message_reports_status_resolved')
      .on(table.status, table.resolvedAt)
      .where(sql`${table.status} IN ('resolved', 'dismissed')`),
    reasonCheck: check(
      'chat_message_reports_reason_check',
      sql`${table.reason} IN ('spam', 'harassment', 'offensive', 'other')`,
    ),
    noteCheck: check(
      'chat_message_reports_note_check',
      sql`${table.note} IS NULL OR char_length(${table.note}) <= 500`,
    ),
    statusCheck: check(
      'chat_message_reports_status_check',
      sql`${table.status} IN ('pending', 'resolved', 'dismissed')`,
    ),
    resolutionNoteCheck: check(
      'chat_message_reports_resolution_note_check',
      sql`${table.resolutionNote} IS NULL OR char_length(${table.resolutionNote}) <= 500`,
    ),
  }),
);
