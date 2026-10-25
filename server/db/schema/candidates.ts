import { index, integer, pgTable, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { campaigns } from './queue';
import { contacts } from './contacts';
import { users } from './users';

/**
 * TESTS CANDIDATS (V2.3, décisions D16/D17).
 *
 * Un test candidat est un lot de vrais prospects, réservé à UN candidat, sans
 * durée fixe. L'admin décide manuellement de l'acceptation ou du refus.
 *
 * Le test ne crée AUCUN prospect : il sélectionne des prospects éligibles de
 * la file partagée et les place dans une campagne dédiée (`campaign_id`).
 * L'appartenance au test est portée par cette campagne, pas par une copie des
 * contacts.
 */
export const candidateTests = pgTable(
  'candidate_tests',
  {
    id: serial('id').primaryKey(),
    candidateUserId: integer('candidate_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    campaignId: integer('campaign_id')
      .notNull()
      .references(() => campaigns.id, { onDelete: 'restrict' }),
    /** active | accepted | rejected */
    status: text('status').default('active').notNull(),
    /** Objectif demandé (100 par défaut). */
    targetProspects: integer('target_prospects').default(100).notNull(),
    /** Nombre réellement placé dans la campagne (peut être < target). */
    prospectsTotal: integer('prospects_total').default(0).notNull(),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    decidedAt: timestamp('decided_at'),
    decidedBy: integer('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decisionNote: text('decision_note'),
  },
  (table) => ({
    oneActivePerCandidate: uniqueIndex('candidate_tests_one_active_uq')
      .on(table.candidateUserId)
      .where(sql`status = 'active'`),
    campaign: uniqueIndex('candidate_tests_campaign_uq').on(table.campaignId),
    status: index('idx_candidate_tests_status').on(table.status, table.createdAt),
    candidate: index('idx_candidate_tests_candidate').on(table.candidateUserId),
  }),
);

/**
 * COOLDOWN D'UN PROSPECT TRAVAILLÉ (D17).
 *
 * À la décision de refus, les prospects NON travaillés retournent au pool ;
 * ceux qui ont été appelés passent en cooldown. Le prospect reste attaché au
 * candidat refusé (compte désactivé) et une ligne de cooldown active le rend
 * inéligible à toute nouvelle campagne.
 *
 * `until = NULL` signifie « durée non configurée » : c'est un état PENDING
 * (P12), pas une durée inventée. La libération est manuelle par l'admin, qui
 * remet le prospect dans la file partagée. Un futur worker pourra poser une
 * date sans changer le modèle.
 */
export const contactCooldowns = pgTable(
  'contact_cooldowns',
  {
    id: serial('id').primaryKey(),
    contactId: integer('contact_id')
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    candidateTestId: integer('candidate_test_id')
      .references(() => candidateTests.id, { onDelete: 'set null' }),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** candidate_rejected (extensible sans migration : texte documenté). */
    reason: text('reason').default('candidate_rejected').notNull(),
    startedAt: timestamp('started_at').defaultNow().notNull(),
    /** P12/D24 : 30 jours après le refus ; NULL possible pour un ancien manuel. */
    until: timestamp('until').default(sql`NOW() + INTERVAL '30 days'`),
    releasedAt: timestamp('released_at'),
    releasedBy: integer('released_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    oneActivePerContact: uniqueIndex('contact_cooldowns_one_active_uq')
      .on(table.contactId)
      .where(sql`released_at IS NULL`),
    active: index('idx_contact_cooldowns_active').on(table.releasedAt, table.until),
    candidateTest: index('idx_contact_cooldowns_test').on(table.candidateTestId),
  }),
);

export type CandidateTest = typeof candidateTests.$inferSelect;
export type ContactCooldown = typeof contactCooldowns.$inferSelect;
