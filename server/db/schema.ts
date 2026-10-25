/**
 * Compatibilité : l'ancien schéma monolithique reste le point d'import public.
 *
 * Le contenu vit désormais dans `server/db/schema/*.ts` (un fichier par
 * domaine). Ce fichier ne fait que réexporter le barrel, ce qui garantit que
 * `import { contacts, calls, … } from '../db/schema.js'` continue de compiler
 * et que `drizzle(pool, { schema })` reçoit toujours toutes les tables.
 */
export * from './schema/index';
