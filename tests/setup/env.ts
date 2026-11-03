/**
 * Environnement de test.
 *
 * - NODE_ENV=test désactive le préflight d'exploitation (`server/config/env.ts`)
 *   qui exigerait DATABASE_URL. Le JWT_SECRET de test ci-dessous reste
 *   obligatoire : `server/utils/jwt.ts` refuse désormais tout secret absent ou
 *   faible, quel que soit NODE_ENV.
 * - Aucune DATABASE_URL n'est posée : les tests unitaires ne doivent jamais
 *   ouvrir de connexion. Les tests DB utilisent PGlite (WASM, embarqué).
 * - PORT=0 rend le port éphémère ; le test de fumée intercepte de toute façon
 *   `app.listen` pour ne pas ouvrir de socket.
 */
process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.JWT_SECRET ??= 'test-only-secret-0123456789abcdef0123456789abcdef';
process.env.CORS_ORIGIN ??= 'http://localhost:5173';

/**
 * MFA — la contrainte « admin » est DÉSACTIVÉE par défaut dans les tests :
 * les suites existantes (login admin, smoke, e2e) ne doivent pas se transformer
 * en parcours d'enrôlement. Les tests du module MFA la rebasculent à `true`
 * lorsque c'est le comportement testé ; `isAdminMfaEnforced()` relit la
 * variable à chaque appel, donc pas besoin de réimporter l'application.
 *
 * La clé AES-256 est, elle, toujours définie : 32 octets exactement, encodés en
 * base64. Elle n'a aucune valeur de production et ne quitte pas ce processus.
 */
process.env.MFA_ENFORCE_ADMINS = 'false';
process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 0x42).toString('base64');
