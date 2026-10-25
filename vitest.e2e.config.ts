import { defineConfig } from 'vitest/config';

/**
 * Configuration dédiée aux parcours E2E serveur (supertest + PGlite).
 *
 * `npm test` garde la configuration rapide de `vitest.config.ts` (tests
 * unitaires et d'intégration). Cette configuration-ci ne s'exécute que via
 * `npm run test:e2e` et couvre les specs `tests/e2e`.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/e2e/**/*.spec.ts'],
    setupFiles: ['./tests/setup/env.ts'],
    // Même contrainte que la suite principale : PGlite (WASM) et Express sont
    // plus stables dans un seul fork que dans des threads parallèles.
    pool: 'forks',
    poolOptions: {
      forks: { singleFork: true },
    },
    // Les migrations PGlite prennent plusieurs secondes par base ; sous charge
    // (suite complète + autres process), 30 s ne suffisait pas. 60 s laisse
    // la marge nécessaire sans masquer un vrai blocage.
    testTimeout: 60_000,
    hookTimeout: 120_000,
    reporters: ['default'],
  },
});
