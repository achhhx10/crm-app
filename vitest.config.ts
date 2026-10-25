import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['./tests/setup/env.ts'],
    // PGlite (WASM) et Express sont plus stables dans un seul fork que dans des
    // threads parallèles. Les migrations PGlite peuvent dépasser 30 s sous
    // charge (suite complète + autres process) : 60 s évite un faux timeout.
    pool: 'forks',
    poolOptions: {
      forks: { singleFork: true },
    },
    testTimeout: 60_000,
    hookTimeout: 120_000,
    reporters: ['default'],
  },
});
