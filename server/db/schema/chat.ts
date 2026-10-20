import { sql } from 'drizzle-orm';
import {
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
 * CHAT INTERNE (P2.1).
 *
 * Trois tables seulement, volontairement minimales :
 *   - chat_channels : le canal (général, équipe, administration) ;
 *   - chat_messages : le message, avec ses mentions résolues en ids ;
 *   - chat_reads    : le curseur de lecture de chaque utilisateur par canal.
 *
 * POURQUOI UN CURSEUR `last_read_at` ET PAS UN `last_read_message_id`.
 * Le reste du produit manipule des horodatages (activité, notifications,
 * présence). Un seul type de curseur évite deux horloges à comparer et permet
 * de calculer le non-lu par simple prédicat `created_at > last_read_at`.
 * Le prix est un cas limite : deux messages insérés dans la même milliseconde
 * peuvent être comptés ensemble. Le tri d'affichage, lui, reste sur `id` —
 * l'ordre de lecture ne dépend jamais de l'horloge.
 *
 * ADDITIF : aucune table existante n'est modifiée. La migration 0007 est la
 * seule à créer ce domaine et sème le canal `general`.
 */

/** `general` = tout le monde, `team` = équipe + admins, `admin` = admins. */
export type ChatChannelKind = 'general' | 'team' | 'admin';

export const chatChannels = pgTable(
  'chat_channels',
  {
    id: serial('id').primaryKey(),
    /** Identifiant stable et lisible (`general`, `admin`, `team-<id>`). */
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    /** general | team | admin — contrôlé aussi par la contrainte SQL. */
    kind: text('kind').notNull().default('general'),
    /** NULL pour `general`/`admin`, obligatoire pour un canal d'équipe. */
    teamId: integer('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    // L'unicité du slug est le point d'appui de l'idempotence (`ON CONFLICT`).
    slugUq: uniqueIndex('chat_channels_slug_uq').on(table.slug),
    kindIdx: index('idx_chat_channels_kind').on(table.kind),
    teamIdx: index('idx_chat_channels_team').on(table.teamId),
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
  },
  (table) => ({
    // Tri de lecture principal : derniers messages d'un canal, sans tri fichier.
    channelIdx: index('idx_chat_messages_channel').on(table.channelId, table.id),
    authorIdx: index('idx_chat_messages_author').on(table.authorId),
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
