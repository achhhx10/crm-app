import { index, integer, pgTable, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './users';

/**
 * RECRUTEMENT DE PROSPECTEURS.
 *
 * Un agent N1 invite une recrue par email. La recrue confirme son intérêt et
 * fournit elle-même nom, téléphone, ville et consentement. L'admin valide, puis
 * un second token permet de définir le mot de passe et de créer le compte.
 *
 * Aucun compte `users` n'est créé avant cette dernière étape : une invitation
 * abandonnée ne laisse donc pas de compte dormant.
 */
export const recruitmentCandidates = pgTable(
  'recruitment_candidates',
  {
    id: serial('id').primaryKey(),
    email: text('email').notNull(),
    emailNormalized: text('email_normalized').notNull(),
    name: text('name'),
    phone: text('phone'),
    phoneNormalized: text('phone_normalized'),
    city: text('city'),
    message: text('message'),
    /** agent | public */
    source: text('source').notNull().default('agent'),
    invitedBy: integer('invited_by').references(() => users.id, { onDelete: 'set null' }),
    /** invited | email_confirmed | pending_admin | approved | account_created | rejected | expired */
    status: text('status').notNull().default('invited'),
    consentAt: timestamp('consent_at'),
    confirmedAt: timestamp('confirmed_at'),
    decidedBy: integer('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at'),
    adminNote: text('admin_note'),
    convertedUserId: integer('converted_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    emailActive: uniqueIndex('recruitment_candidates_email_active_uq')
      .on(table.emailNormalized)
      .where(sql`status NOT IN ('rejected', 'expired')`),
    phoneActive: uniqueIndex('recruitment_candidates_phone_active_uq')
      .on(table.phoneNormalized)
      .where(sql`phone_normalized IS NOT NULL AND status NOT IN ('rejected', 'expired')`),
    invitedBy: index('idx_recruitment_candidates_invited_by').on(table.invitedBy, table.createdAt),
    status: index('idx_recruitment_candidates_status').on(table.status, table.createdAt),
    updatedAt: index('idx_recruitment_candidates_updated_at').on(table.updatedAt),
  }),
);

export const recruitmentTokens = pgTable(
  'recruitment_tokens',
  {
    id: serial('id').primaryKey(),
    candidateId: integer('candidate_id')
      .notNull()
      .references(() => recruitmentCandidates.id, { onDelete: 'cascade' }),
    /** confirm_email | set_password */
    purpose: text('purpose').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at').notNull(),
    usedAt: timestamp('used_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    candidate: index('idx_recruitment_tokens_candidate').on(
      table.candidateId,
      table.purpose,
      table.usedAt,
    ),
  }),
);

export type RecruitmentCandidate = typeof recruitmentCandidates.$inferSelect;
export type RecruitmentToken = typeof recruitmentTokens.$inferSelect;
