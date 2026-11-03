import { sql } from 'drizzle-orm';
import { bigint, index, integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { users } from './users';

/**
 * AUTHENTIFICATION FORTE (migration 0044).
 *
 * Le secret TOTP et les codes de récupération vivent dans des tables dédiées,
 * jamais dans `users` : les lectures de compte existantes (auth, JWT,
 * middleware) ne doivent pas transporter de matériel cryptographique.
 */

/**
 * Enrôlement TOTP d'un compte — au plus une ligne par utilisateur.
 *
 * Le secret n'est écrit qu'une fois l'enrôlement confirmé
 * (`secret_encrypted`, AES-256-GCM). Pendant l'enrôlement,
 * `pending_secret_encrypted` et `pending_ticket_id` portent l'état transitoire :
 * la ligne reste inutilisable tant que `enabled_at` est NULL.
 *
 * `last_used_step` (pas de 30 s) est le garde d'anti-rejeu : un même code ne
 * peut pas être accepté deux fois. `failed_attempts` et `locked_until` arment
 * le verrouillage après plusieurs échecs.
 */
export const userTotp = pgTable('user_totp', {
  userId: integer('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  secretEncrypted: text('secret_encrypted'),
  pendingSecretEncrypted: text('pending_secret_encrypted'),
  pendingTicketId: text('pending_ticket_id'),
  enabledAt: timestamp('enabled_at'),
  lastUsedStep: bigint('last_used_step', { mode: 'number' }).notNull().default(0),
  failedAttempts: integer('failed_attempts').notNull().default(0),
  lockedUntil: timestamp('locked_until'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

/**
 * Codes de récupération à usage unique (migration 0044).
 *
 * Seule l'empreinte bcrypt est stockée (`code_hash`) : le code en clair
 * n'existe qu'au moment de sa génération. `used_at` marque la consommation ;
 * une ligne consommée est conservée pour l'audit. L'index partiel
 * `(user_id) WHERE used_at IS NULL` sert le comptage des codes restants sans
 * indexer l'historique.
 */
export const userRecoveryCodes = pgTable(
  'user_recovery_codes',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: timestamp('used_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    unusedIdx: index('idx_user_recovery_codes_unused')
      .on(table.userId)
      .where(sql`${table.usedAt} IS NULL`),
  }),
);

/**
 * Jetons de réinitialisation de mot de passe (migration 0045).
 *
 * Seule l'empreinte SHA-256 du jeton est stockée : le jeton en clair n'existe
 * que dans l'e-mail. `expires_at` borne la validité, `used_at` marque la
 * consommation et `requested_ip_hash` garde une empreinte d'adresse pour la
 * limitation de débit. L'index `(user_id, expires_at)` sert l'invalidation des
 * jetons d'un compte et leur purge par expiration.
 */
export const passwordResetTokens = pgTable(
  'password_reset_tokens',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique('password_reset_tokens_token_hash_key'),
    expiresAt: timestamp('expires_at').notNull(),
    usedAt: timestamp('used_at'),
    requestedIpHash: text('requested_ip_hash'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    userExpiresIdx: index('idx_password_reset_tokens_user_expires').on(
      table.userId,
      table.expiresAt,
    ),
  }),
);
