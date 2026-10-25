import { defineConfig } from 'drizzle-kit';

/**
 * Configuration Drizzle.
 *
 * Les migrations exécutables vivent dans `server/db/migrations/*.sql` et sont
 * lues par le runner maison (`server/db/migrations/runner.ts`, table de suivi
 * `schema_migrations`). `drizzle-kit generate` écrit ses brouillons dans
 * `server/db/migrations/drafts/` : ils sont relus, éventuellement rendus
 * idempotents, puis promus à la main sous le prochain numéro. On évite ainsi
 * que le générateur réécrive la baseline ou crée un fichier 0003 non revu.
 *
 * `npm run db:generate` ne se connecte pas à la base (generate lit le schéma
 * TypeScript) ; `dbCredentials` n'est là que pour les commandes qui en ont
 * besoin (push/studio), à ne jamais lancer contre la production.
 */
export default defineConfig({
  schema: './server/db/schema/index.ts',
  out: './server/db/migrations/drafts',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? '',
  },
  strict: true,
  verbose: true,
});
