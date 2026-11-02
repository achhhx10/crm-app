import { sql } from 'drizzle-orm';
import {
  boolean,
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
 * CHAT INTERNE (P2.1, étendu V2 Lot 4).
 *
 * Quatre tables, volontairement minimales :
 *   - chat_channels        : le canal (général, équipe, administration,
 *                            personnalisé, message direct) ;
 *   - chat_channel_members : les membres EXPLICITES des canaux custom/direct ;
 *   - chat_messages        : le message, avec ses mentions résolues en ids ;
 *   - chat_reads           : le curseur de lecture de chaque utilisateur.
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
  },
  (table) => ({
    // Tri de lecture principal : derniers messages d'un canal, sans tri fichier.
    channelIdx: index('idx_chat_messages_channel').on(table.channelId, table.id),
    authorIdx: index('idx_chat_messages_author').on(table.authorId),
    deletedIdx: index('idx_chat_messages_deleted_at').on(table.deletedAt),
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
 * Préférences PAR UTILISATEUR et PAR CANAL (V2 Lot 1, migration 0037).
 *
 * Trois réglages personnels, indépendants du canal partagé :
 *   - `pinned_at`   : épinglé en tête de la liste ;
 *   - `muted_at`    : exclu du badge non-lu et des notifications ;
 *   - `archived_at` : masqué de la liste de CET utilisateur — c'est le mécanisme
 *                     de « quitter » un message direct sans supprimer la
 *                     membership (getOrCreateDirect la recréerait).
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
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.channelId, table.userId] }),
    userIdx: index('idx_chat_channel_prefs_user').on(table.userId),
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
