/**
 * Domaine import — jobs d'import asynchrone (P4.1).
 *
 * `import_jobs` est la source de vérité DURABLE d'un import de prospects :
 * le fichier reste sur disque (chemin privé, jamais exposé par l'API), les
 * compteurs et les erreurs sont persistés après chaque lot, ce qui permet de
 * reprendre un import interrompu par un redémarrage.
 *
 * CYCLE DE VIE : `queued` → `running` → `completed` | `failed` | `cancelled`.
 *   - `processed_rows` avance APRÈS chaque lot committé (le curseur de reprise) ;
 *   - `errors` ne stocke que les 100 premières erreurs (borne mémoire/API) ;
 *     `error_count` conserve le total et `errors_truncated` signale la coupe ;
 *   - `attempts` compte les prises en charge du worker ; une reprise manuelle
 *     (fichier perdu, processus tué) ne perd pas ce compteur.
 *
 * `file_path` est volontairement dans le schéma (le worker en a besoin) mais
 * n'est JAMAIS projeté dans une réponse HTTP : voir `toImportJobDto` dans
 * `server/services/importJobs.ts`.
 */
import { desc } from 'drizzle-orm';
import { boolean, index, integer, jsonb, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { users } from './users';

export const IMPORT_JOB_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
export type ImportJobStatus = (typeof IMPORT_JOB_STATUSES)[number];

/** Une erreur de ligne, telle que stockée (jamais de contenu de fichier). */
export interface ImportJobRowError {
  /** Position 1-based dans les données du fichier (après l'en-tête). */
  line: number;
  businessName: string;
  reason: string;
}

export const importJobs = pgTable(
  'import_jobs',
  {
    id: serial('id').primaryKey(),
    /** Propriétaire du job ; SET NULL conserve l'historique après purge du compte. */
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    filename: text('filename').notNull(),
    /** Chemin disque privé — jamais renvoyé par l'API. */
    filePath: text('file_path').notNull(),
    /** 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' */
    status: text('status').notNull().default('queued'),
    /** Mapping colonne → champ métier fourni par l'admin. */
    mapping: jsonb('mapping').$type<Record<string, string>>().notNull().default({}),
    totalRows: integer('total_rows').notNull().default(0),
    /** Curseur de reprise : nombre de lignes déjà traitées (committées). */
    processedRows: integer('processed_rows').notNull().default(0),
    imported: integer('imported').notNull().default(0),
    skipped: integer('skipped').notNull().default(0),
    /** Total des erreurs (non borné), alors que `errors` est plafonné. */
    errorCount: integer('error_count').notNull().default(0),
    errors: jsonb('errors').$type<ImportJobRowError[]>().notNull().default([]),
    errorsTruncated: boolean('errors_truncated').notNull().default(false),
    /** Message d'échec du job (≤ 500 caractères, sans contenu de fichier ni PII). */
    error: text('error'),
    attempts: integer('attempts').notNull().default(0),
    startedAt: timestamp('started_at'),
    finishedAt: timestamp('finished_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    statusCreated: index('idx_import_jobs_status_created').on(table.status, table.createdAt),
    userCreated: index('idx_import_jobs_user_created').on(table.userId, desc(table.createdAt)),
  }),
);

export type ImportJob = typeof importJobs.$inferSelect;
export type NewImportJob = typeof importJobs.$inferInsert;
