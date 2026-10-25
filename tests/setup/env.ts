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
