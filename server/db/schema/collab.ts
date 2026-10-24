import { integer, jsonb, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { users } from './users';
import { contacts } from './contacts';

/**
 * Boucle de communication interne : notes partagées sur un prospect, briefs
 * admin → reps et notifications in-app.
 */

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
   * Rempli par un trigger BEFORE DELETE sur `users` (voir migrations), donc
   * valable pour TOUTE voie de suppression, pas seulement la route dédiée.
   */
  authorName: text('author_name'),
  body: text('body').notNull(),
  tags: text('tags').array().default([]),
  createdAt: timestamp('created_at').defaultNow(),
});

/** Priorité d'un brief — vocabulaire fermé, contrôlé aussi par la base. */
export type BriefPriority = 'normal' | 'important' | 'urgent';

/**
 * Document `briefs.sections`.
 *
 * `null` sur une rubrique signifie « non renseignée » : la carte applique alors
 * son repli habituel (objectif = titre, action attendue = confirmation de
 * lecture…). `note` est le texte libre résiduel — il n'est jamais rendu comme
 * un second corps de brief, seulement comme note complémentaire.
 */
export interface BriefSectionsDocument {
  objective: string | null;
  action: string | null;
  timing: string | null;
  audience: string | null;
  expected: string | null;
  note?: string | null;
}

// P3 — briefs admin → rep(s) + acquittements individuels.
export const briefs = pgTable('briefs', {
  id: serial('id').primaryKey(),
  title: text('title').notNull(),
  /** Corps lisible : dérivé des rubriques pour un brief structuré, legacy sinon. */
  body: text('body'),
  /** Rubriques structurées (Briefs 2.0) — NULL = brief historique en texte libre. */
  sections: jsonb('sections').$type<BriefSectionsDocument>(),
  /** Priorité affichée à l'agent : normal (défaut), important ou urgent. */
  priority: text('priority').$type<BriefPriority>().notNull().default('normal'),
  /** Expiration : au-delà, le brief reste lisible mais n'est plus « à lire ». */
  expiresAt: timestamp('expires_at'),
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
