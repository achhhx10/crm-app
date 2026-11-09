import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.js';
import { runMigrations } from './migrations/runner.js';
import { applyTrainingContent } from '../services/trainingContent.js';
import { pgPoolOptions } from '../config/capacity.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('FATAL: DATABASE_URL must be set. Example: postgres://user:password@localhost:5432/crm');
  process.exit(1);
}

/**
 * Pool applicatif dimensionné pour le pilote (1–3 agents) puis 10 agents sur
 * une instance unique. Voir server/config/capacity.ts pour le calcul.
 *
 * `connectionTimeoutMillis` évite qu'une requête attende un slot libre sans
 * borne (saturation → 503 rapide plutôt que blocage). `statement_timeout` est
 * un GUC PostgreSQL appliqué à chaque nouvelle connexion : une requête qui
 * dérape est annulée et rend son slot au lieu de monopoliser le pool.
 * `idleTimeoutMillis` referme les connexions inactives après 30 s.
 */
export const pool = new Pool(pgPoolOptions(connectionString));
pool.on('error', (err) => {
  console.error('PG pool error:', err);
});

export const db = drizzle(pool, { schema });

/**
 * Rôle et URL des migrations au démarrage.
 *
 * `DATABASE_URL` reste la connexion APPLICATIVE (`crm_app` en production :
 * LOGIN NOSUPERUSER, DML seulement). Les migrations, elles, ont besoin de DDL
 * et utilisent donc `MIGRATION_DATABASE_URL` (`crm_migrator`) quand elle est
 * fournie. Le repli sur `DATABASE_URL` conserve le comportement historique des
 * environnements de développement qui n'ont qu'une seule URL.
 *
 * `MIGRATE_ON_START=false` délègue les migrations à une commande de release
 * (`npm run migrate`, exécutée avec `MIGRATION_DATABASE_URL`) : l'API ne tente
 * alors aucun DDL. La valeur est comparée sans tenir compte de la casse, mais
 * seule la chaîne `false` désactive les migrations — pas `0`, `no` ou vide.
 */
const migrateOnStart = (process.env.MIGRATE_ON_START ?? '').trim().toLowerCase() !== 'false';
const migrationConnectionString = process.env.MIGRATION_DATABASE_URL?.trim() || connectionString;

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
  if (migrateOnStart) {
    // Pool de migration SÉPARÉ du pool applicatif : il porte une seule
    // connexion, avec le rôle DDL, et il est refermé dès la fin du run. Sans
    // `end()`, un pool résiduel garderait un timer et empêcherait le process
    // de sortir proprement dans les scripts et tests qui importent ce module.
    const migrationPool = new Pool({ connectionString: migrationConnectionString, max: 1 });
    migrationPool.on('error', (err) => {
      console.error('PG migration pool error:', err);
    });
    try {
      // Une connexion DÉDIÉE pour toute la migration : le pool peut sinon
      // donner une connexion différente au BEGIN, au DDL, au COMMIT et au
      // verrou consultatif — la transaction serait éclatée entre plusieurs
      // sessions.
      const client = await migrationPool.connect();
      try {
        const identity = await client.query<{ role: string; is_superuser: boolean }>(
          'SELECT current_user AS role, r.rolsuper AS is_superuser FROM pg_roles r WHERE r.rolname = current_user',
        );
        const migrationRole = identity.rows[0];
        console.log(
          `[migrations] rôle ${migrationRole?.role ?? 'inconnu'}${migrationRole?.is_superuser ? ' (SUPERUSER)' : ''}`,
        );
        if (migrationRole?.is_superuser) {
          console.warn(
            '[migrations] rôle superuser : préférer crm_migrator (NOSUPERUSER, propriétaire du schéma).',
          );
        }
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
    } finally {
      await migrationPool.end();
    }
  } else {
    console.log(
      '[migrations] MIGRATE_ON_START=false — DDL délégué à la commande de release ; ' +
        'vérifier que schema_migrations est à jour avant de router du trafic.',
    );
  }

  // Le contenu de formation est du DML ordinaire : il passe par le pool
  // APPLICATIF (`DATABASE_URL`), jamais par la connexion de migration.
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
