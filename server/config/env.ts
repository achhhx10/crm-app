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
 * Depuis la parité commerciale (MFA, reset de mot de passe, ops health,
 * sauvegardes), ce préflight vérifie aussi les variables d'exploitation :
 *   - `MFA_ENCRYPTION_KEY` est OBLIGATOIRE en production quand la politique
 *     `MFA_ENFORCE_ADMINS` est active (défaut en production). La clé doit
 *     décoder exactement 32 octets base64 (AES-256-GCM). Sans elle, le login
 *     admin répondrait 503 après le mot de passe : mieux vaut refuser le
 *     démarrage tout de suite ;
 *   - `OPS_HEALTH_TOKEN`, `SMTP_REPLY_TO`, `MIGRATION_DATABASE_URL` et
 *     `MIGRATE_ON_START` sont optionnels. Une valeur douteuse produit un
 *     WARNING (jamais un exit) : la route ops reste fermée sans jeton, et un
 *     SMTP non configuré laisse simplement l'outbox en attente.
 *
 * Exception volontaire : `NODE_ENV=test`. La suite Vitest monte l'application
 * réelle avec PGlite et sans `DATABASE_URL` (voir tests/setup/env.ts) ; elle
 * fournit en revanche `JWT_SECRET` et une clé MFA de test. Les gardes métier
 * restent inchangées, seul le préflight d'exploitation est désactivé.
 */

import {
  MfaEncryptionKeyError,
  getMfaEncryptionKey,
  isAdminMfaEnforced,
} from '../utils/mfaCrypto.js';

const REQUIRED_ENV = ['DATABASE_URL', 'JWT_SECRET'] as const;

const isTest = process.env.NODE_ENV === 'test';
const isProduction = process.env.NODE_ENV === 'production';

/** Regroupe tous les diagnostics puis interrompt le démarrage une seule fois. */
function interrupt(lines: string[]): never {
  for (const line of lines) console.error(line);
  console.error('Aucun repli silencieux n’est appliqué. Démarrage interrompu.');
  process.exit(1);
}

if (!isTest) {
  const fatal: string[] = [];

  const missing = REQUIRED_ENV.filter((key) => !process.env[key]?.trim());
  if (missing.length > 0) {
    fatal.push(
      `FATAL: variable(s) d'environnement obligatoire(s) manquante(s) : ${missing.join(', ')}.`,
    );
    if (missing.includes('DATABASE_URL')) {
      fatal.push(
        '  - DATABASE_URL : PostgreSQL accessible depuis le service (Railway : référence du plugin Postgres).',
      );
    }
    if (missing.includes('JWT_SECRET')) {
      fatal.push(
        '  - JWT_SECRET   : secret aléatoire d’au moins 32 caractères (openssl rand -base64 64).',
      );
    }
  }

  // ---------------------------------------------------------------------
  // MFA — obligatoire seulement quand la politique admin est active
  // ---------------------------------------------------------------------
  const mfaEnforced = isAdminMfaEnforced();
  const mfaKey = process.env.MFA_ENCRYPTION_KEY?.trim();

  if (!mfaKey) {
    if (isProduction && mfaEnforced) {
      fatal.push(
        '  - MFA_ENCRYPTION_KEY : obligatoire en production quand MFA_ENFORCE_ADMINS est actif (défaut). ' +
          'Clé AES-256 de 32 octets en base64 : openssl rand -base64 32.',
      );
    } else if (isProduction) {
      console.warn(
        'WARNING: MFA_ENCRYPTION_KEY absente alors que MFA_ENFORCE_ADMINS=false. ' +
          'Les comptes ayant déjà activé le MFA ne pourront plus vérifier leur code ; ' +
          'posez la clé avant de réactiver la politique.',
      );
    }
  } else {
    try {
      getMfaEncryptionKey();
    } catch (error) {
      const detail = error instanceof MfaEncryptionKeyError
        ? error.message
        : 'valeur illisible';
      const line =
        `  - MFA_ENCRYPTION_KEY invalide : ${detail}. ` +
        'Attendu : exactement 32 octets encodés en base64 (openssl rand -base64 32). ' +
        'Ne jamais changer cette clé sans réinitialiser le MFA des comptes : les secrets existants deviendraient illisibles.';
      if (isProduction && mfaEnforced) {
        fatal.push(line);
      } else {
        console.warn(`WARNING: ${line.trim()}`);
      }
    }
  }

  // ---------------------------------------------------------------------
  // Variables optionnelles — un WARNING suffit, la fonctionnalité se dégrade
  // proprement sans elles.
  // ---------------------------------------------------------------------
  const opsToken = process.env.OPS_HEALTH_TOKEN?.trim();
  if (opsToken && opsToken.length < 32) {
    console.warn(
      'WARNING: OPS_HEALTH_TOKEN fait moins de 32 caractères. ' +
        'Générer un secret avec openssl rand -hex 32 ; la route /api/health/ops reste fermée sans jeton.',
    );
  }

  const replyTo = process.env.SMTP_REPLY_TO?.trim();
  if (replyTo && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyTo)) {
    console.warn(
      'WARNING: SMTP_REPLY_TO n’est pas une adresse e-mail valide. ' +
        'Les réponses aux e-mails transactionnels risquent d’être rejetées.',
    );
  }

  const migrateOnStart = process.env.MIGRATE_ON_START?.trim().toLowerCase();
  if (migrateOnStart && migrateOnStart !== 'true' && migrateOnStart !== 'false') {
    console.warn(
      `WARNING: MIGRATE_ON_START="${process.env.MIGRATE_ON_START}" n’est pas reconnu. ` +
        'Seule la valeur exacte "false" désactive les migrations au démarrage ; toute autre valeur les laisse actives.',
    );
  }

  const migrationUrl = process.env.MIGRATION_DATABASE_URL?.trim();
  if (migrationUrl && !/^postgres(ql)?:\/\//i.test(migrationUrl)) {
    console.warn(
      'WARNING: MIGRATION_DATABASE_URL ne ressemble pas à une URL PostgreSQL (postgres:// ou postgresql://). ' +
        'Le rôle crm_migrator doit pouvoir exécuter le DDL.',
    );
  }

  if (isProduction && !process.env.PUBLIC_APP_URL?.trim()) {
    console.warn(
      'WARNING: PUBLIC_APP_URL n’est pas défini en production. ' +
        'Les liens de réinitialisation de mot de passe et d’invitation retomberont sur localhost:5173.',
    );
  }

  if (!process.env.CORS_ORIGIN?.trim()) {
    console.warn(
      'WARNING: CORS_ORIGIN n’est pas défini. Le front séparé (Cloudflare Pages) sera bloqué ' +
        'par le navigateur ; la valeur de repli est http://localhost:5173.',
    );
  }

  if (fatal.length > 0) interrupt(fatal);
}

export const envPreflightPassed = true;
