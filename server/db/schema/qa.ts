/**
 * Domaine qualité — coaching des appels.
 *
 * `call_reviews` est la seule table de ce module. Elle porte la revue d'un
 * appel par un administrateur : note 1–5, points forts, axes d'amélioration,
 * tags libres et cycle de vie brouillon → publié.
 *
 * ISOLATION : une revue n'est lisible par un agent que si elle est publiée ET
 * que `agent_id` est son propre identifiant. Cette règle vit dans
 * `services/coaching.ts` (une seule source), pas dans le schéma.
 *
 * HISTORIQUE : `agent_id`/`reviewer_id` sont en SET NULL plutôt qu'en CASCADE.
 * Purger un compte ne doit pas effacer la trace du coaching — la revue reste
 * rattachée à l'appel, qui conserve lui-même son historique.
 */
import { desc } from 'drizzle-orm';
import { index, integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { calls } from './calls';
import { users } from './users';

export const callReviews = pgTable(
  'call_reviews',
  {
    id: serial('id').primaryKey(),
    /** Un appel = au plus une revue (UNIQUE en base, cible de l'upsert). */
    callId: integer('call_id')
      .notNull()
      .unique()
      .references(() => calls.id, { onDelete: 'cascade' }),
    /** Agent évalué, recopié de `calls.user_id` au moment de la revue. */
    agentId: integer('agent_id').references(() => users.id, { onDelete: 'set null' }),
    /** Administrateur auteur de la revue. */
    reviewerId: integer('reviewer_id').references(() => users.id, { onDelete: 'set null' }),
    score: integer('score').notNull(),
    strengths: text('strengths'),
    improvements: text('improvements'),
    tags: text('tags').array().notNull().default([]),
    /** 'draft' | 'published' */
    status: text('status').notNull().default('draft'),
    publishedAt: timestamp('published_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    agentStatusCreated: index('idx_call_reviews_agent_status_created').on(
      table.agentId,
      table.status,
      desc(table.createdAt),
    ),
    reviewerCreated: index('idx_call_reviews_reviewer_created').on(
      table.reviewerId,
      desc(table.createdAt),
    ),
  }),
);

export type CallReview = typeof callReviews.$inferSelect;
export type NewCallReview = typeof callReviews.$inferInsert;
