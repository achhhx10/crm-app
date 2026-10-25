/**
 * Préflight des variables d'environnement.
 *
 * Ce module est importé EN PREMIER par `server/index.ts`. En ESM, le premier
 * import est évalué avant le reste du graphe : une variable obligatoire absente
 * produit donc un message unique et explicite AVANT que les pools, les routeurs
 * et les workers ne soient construits.
 *
 * Pourquoi un contrôle ici alors que `server/db/index.ts` et
 * `server/utils/jwt.ts` en font déjà un ?
 *   - le contrôle de la base vivait dans un module qui parle SQL et le contrôle
 *     du JWT dans un module qui signe des jetons : un opérateur qui démarre avec
 *     deux variables manquantes recevait le premier message seulement ;
 *   - `JWT_SECRET` n'était refusé qu'en `NODE_ENV=production`. Railway ne
 *     garantit pas que cette variable soit posée par la plateforme ; sans elle,
 *     un déploiement pouvait signer des sessions avec le secret public du dépôt.
 *     Le contrôle est désormais indépendant de `NODE_ENV`.
 *
 * Exception volontaire : `NODE_ENV=test`. La suite Vitest monte l'application
 * réelle avec PGlite et sans `DATABASE_URL` (voir tests/setup/env.ts) ; elle
 * fournit en revanche un `JWT_SECRET` de test. Les gardes métier restent
 * inchangées, seul le préflight d'exploitation est désactivé.
 */

const REQUIRED_ENV = ['DATABASE_URL', 'JWT_SECRET'] as const;

const isTest = process.env.NODE_ENV === 'test';

if (!isTest) {
  const missing = REQUIRED_ENV.filter((key) => !process.env[key]?.trim());
  if (missing.length > 0) {
    console.error(
      `FATAL: variable(s) d'environnement obligatoire(s) manquante(s) : ${missing.join(', ')}.`,
    );
    console.error(
      '  - DATABASE_URL : PostgreSQL accessible depuis le service (Railway : référence du plugin Postgres).',
    );
    console.error(
      '  - JWT_SECRET   : secret aléatoire d’au moins 32 caractères (openssl rand -base64 64).',
    );
    console.error('Aucun repli silencieux n’est appliqué. Démarrage interrompu.');
    process.exit(1);
  }

  if (!process.env.CORS_ORIGIN?.trim()) {
    console.warn(
      'WARNING: CORS_ORIGIN n’est pas défini. Le front séparé (Vercel) sera bloqué ' +
        'par le navigateur ; la valeur de repli est http://localhost:5173.',
    );
  }
}

export const envPreflightPassed = true;
