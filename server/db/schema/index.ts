/**
 * Point d'entrée du schéma Drizzle, découpé par domaine.
 *
 * `server/db/schema.ts` réexporte ce barrel pour préserver tous les imports
 * historiques (`from '../db/schema.js'`) et le typage de `drizzle(pool, { schema })`.
 *
 * Règle d'organisation : un fichier = un domaine métier, les tables y restent
 * définies en une seule fois (pas de redéfinition ailleurs). Les domaines
 * futurs (queue, qa) ont déjà leur fichier pour absorber les prochaines tables
 * sans re-gonfler un module existant.
 */
export * from './users';
export * from './authSecurity';
export * from './contacts';
export * from './calls';
export * from './deals';
export * from './ops';
export * from './collab';
export * from './queue';
export * from './scripts';
export * from './qa';
export * from './chat';
export * from './imports';
export * from './training';
export * from './candidates';
export * from './modules';
export * from './production';
export * from './prospecting';
export * from './onboarding';
export * from './channels';
export * from './recruitment';
export * from './portfolio';
