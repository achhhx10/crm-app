import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.js';
import { runMigrations } from './migrations/runner.js';
import { applyTrainingContent } from '../services/trainingContent.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('FATAL: DATABASE_URL must be set. Example: postgres://user:password@localhost:5432/crm');
  process.exit(1);
}

export const pool = new Pool({ connectionString, max: 10 });
pool.on('error', (err) => {
  console.error('PG pool error:', err);
});

export const db = drizzle(pool, { schema });

/**
 * Initialisation du schéma par migrations versionnées.
 *
 * Le DDL monolithique exécuté à chaque démarrage a été extrait vers
 * server/db/migrations/*.sql (voir docs/migrations.md) :
 *   - 0000_baseline.sql        : tables, index, contraintes, trigger d'attribution ;
 *   - 0001_reference_data.sql  : seeds (alertes, probabilités, scripts) + normalisations ;
 *   - 0002_search_indexes.sql  : index pg_trgm si l'extension est disponible.
 *
 * Au démarrage on applique les migrations en attente. La table
 * `schema_migrations` garantit qu'une migration donnée ne s'exécute qu'une
 * fois : une base de production existante peut être baselinée sans rejouer
 * le DDL (`npm run migrate:baseline`). Les fichiers sont eux-mêmes idempotents,
 * donc l'exécution de la baseline sur une base déjà conforme ne recrée rien.
 *
 * En cas d'échec, le serveur ne démarre pas — comme avant, mais avec un
 * message qui nomme la migration fautive au lieu d'une erreur SQL brute.
 *
 * CONTENU DE FORMATION : après les migrations, le catalogue pédagogique
 * (`server/services/trainingContent.ts`) est appliqué par UPSERT sur les clés
 * métier. L'opération est idempotente : elle ne duplique aucune ligne et ne
 * touche jamais à la progression des agents. Elle est versionnée par
 * `content_version`, ce qui permet de faire évoluer le contenu sans DDL — les
 * migrations, elles, sont immuables (checksum vérifié par le runner).
 */
export const dbReady: Promise<void> = (async () => {
  // Une connexion DÉDIÉE pour toute la migration : le pool peut sinon donner
  // une connexion différente au BEGIN, au DDL, au COMMIT et au verrou
  // consultatif — la transaction serait éclatée entre plusieurs sessions.
  const client = await pool.connect();
  try {
    await runMigrations(
      {
        query: async <T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) => {
          const result = await client.query(sql, params === undefined ? undefined : [...params]);
          return { rows: result.rows as T[] };
        },
      },
      { logger: (message) => console.log(`[migrations] ${message}`) },
    );
  } finally {
    client.release();
  }

  const content = await applyTrainingContent(db);
  console.log(
    `[formation] contenu ${content.contentVersion} appliqué — ${content.modules} modules, ` +
      `${content.lessons} blocs, ${content.quizzes} quiz, ${content.questions} questions`,
  );
})().catch((err) => {
  console.error('FATAL: could not initialize database schema:', err);
  process.exit(1);
});

export default db;
