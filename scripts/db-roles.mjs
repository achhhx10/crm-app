#!/usr/bin/env node
/**
 * Crée et durcit les deux rôles PostgreSQL du CRM.
 *
 *   crm_app       rôle APPLICATIF : LOGIN, NOSUPERUSER, NOCREATEDB,
 *                 NOCREATEROLE, CONNECT, USAGE sur `public`, DML sur les
 *                 tables et USAGE/SELECT sur les séquences. Aucun CREATE.
 *   crm_migrator  rôle de MIGRATION : LOGIN, NOSUPERUSER, NOCREATEDB,
 *                 NOCREATEROLE, propriétaire des objets de `public`, CREATE
 *                 sur le schéma et la base pour exécuter le DDL.
 *
 * Le script est IDEMPOTENT et ne pose AUCUNE question :
 *   ADMIN_DATABASE_URL=postgresql://… \
 *   CRM_APP_PASSWORD=… CRM_MIGRATOR_PASSWORD=… \
 *   node scripts/db-roles.mjs
 *
 * `ADMIN_DATABASE_URL` doit pouvoir créer des rôles et changer les
 * propriétaires (superuser ou rôle avec CREATEROLE + appartenance aux rôles).
 * À défaut, `DATABASE_URL` est utilisé : c'est le bootstrap d'un poste de dev
 * ou d'une base encore administrée par `postgres`. Après le cutover,
 * `DATABASE_URL` pointe vers crm_app et ne peut plus servir de bootstrap.
 *
 * Ordre recommandé sur une base existante :
 *   1. sauvegarde ;
 *   2. node scripts/db-roles.mjs          (crée les rôles, réassigne l'existant) ;
 *   3. MIGRATION_DATABASE_URL=… npm run migrate ;
 *   4. node scripts/db-roles.mjs          (rejoue les GRANT par défaut et
 *      restreint schema_migrations aux tables créées depuis le premier passage) ;
 *   5. node scripts/verify-db-roles.mjs   (avec DATABASE_URL=crm_app).
 *
 * Les mots de passe ne sont JAMAIS affichés : seuls les libellés d'étapes le
 * sont. `--dry-run` imprime le SQL non secret, les ALTER ROLE PASSWORD restent
 * masqués.
 *
 * SÉCURITÉ : `REVOKE CREATE ON SCHEMA public FROM PUBLIC` est volontaire.
 * Sans cela, crm_app hériterait du CREATE accordé à PUBLIC sur les anciens
 * clusters PostgreSQL et pourrait créer des tables malgré le REVOKE ciblé.
 * Les autres rôles qui créaient des objets dans `public` doivent recevoir un
 * GRANT explicite.
 */
import pg from 'pg';
import { pathToFileURL } from 'node:url';

const { Client } = pg;

export const APP_ROLE = 'crm_app';
export const MIGRATOR_ROLE = 'crm_migrator';

/** Variable d'environnement qui porte le mot de passe de chaque rôle. */
export const PASSWORD_ENV = Object.freeze({
  [APP_ROLE]: 'CRM_APP_PASSWORD',
  [MIGRATOR_ROLE]: 'CRM_MIGRATOR_PASSWORD',
});

const ROLE_FLAGS = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS';

/** Identifiant SQL sûr (`"..."`), utilisé pour les rôles et la base. */
export function quoteIdent(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('Identifiant SQL vide.');
  }
  if (value.includes('\0')) {
    throw new TypeError('Identifiant SQL invalide (caractère NUL).');
  }
  return `"${value.replace(/"/g, '""')}"`;
}

/** Littéral SQL sûr (`'...'`), utilisé pour les comparaisons et les mots de passe. */
export function sqlLiteral(value) {
  if (typeof value !== 'string') {
    throw new TypeError('Littéral SQL non textuel.');
  }
  if (value.includes('\0')) {
    throw new TypeError('Littéral SQL invalide (caractère NUL).');
  }
  return `'${value.replace(/'/g, "''")}'`;
}

/** URL sans mot de passe, pour les messages d'erreur et de progression. */
export function redactUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return '<url invalide>';
  }
}

/**
 * Retire les secrets d'un message avant de l'écrire.
 *
 * Les erreurs `pg` peuvent contenir l'URL complète (donc le mot de passe) et
 * PostgreSQL peut recopier une valeur refusée dans son message. On remplace
 * d'abord les mots de passe connus, puis tout `user:secret@` résiduel.
 */
export function redactSecrets(value, secrets = []) {
  let text = value instanceof Error ? `${value.name}: ${value.message}` : String(value);
  const ordered = secrets
    .filter((secret) => typeof secret === 'string' && secret.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    text = text.split(secret).join('***');
  }
  return text
    .replace(/\b(postgres(?:ql)?:\/\/[^:\s/@]+:)[^@\s/]+@/gi, '$1***@')
    .replace(/(password\s*[=:]\s*)[^\s,;]+/gi, '$1***');
}

function passwordFor(env, role) {
  const key = PASSWORD_ENV[role];
  const value = key ? env[key] : undefined;
  // Une valeur uniquement blanche est traitée comme absente, mais on conserve
  // les espaces éventuels d'un vrai secret (ils font partie du mot de passe).
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/**
 * URL d'administration : `ADMIN_DATABASE_URL` en priorité, puis un bootstrap
 * `DATABASE_URL` (base encore administrée par `postgres`). Retourne null quand
 * aucune des deux n'est fournie ; l'appelant décide du message et du code 2.
 */
export function resolveAdminUrl(env = process.env) {
  const admin = env.ADMIN_DATABASE_URL?.trim();
  if (admin) return { connectionString: admin, source: 'ADMIN_DATABASE_URL' };
  const fallback = env.DATABASE_URL?.trim();
  if (fallback) return { connectionString: fallback, source: 'DATABASE_URL' };
  return null;
}

/**
 * Rôles qui n'existent pas encore et dont le mot de passe n'est pas fourni.
 * Un rôle existant peut être durci sans rotation de mot de passe : l'absence
 * de variable n'écrase jamais un secret déjà en place.
 */
export function missingPasswords(existingRoles, env = process.env, roles = [APP_ROLE, MIGRATOR_ROLE]) {
  const existing = new Set(existingRoles);
  return roles.filter((role) => !existing.has(role) && !passwordFor(env, role));
}

/**
 * CREATE ROLE conditionnel + durcissement systématique.
 *
 * Le bloc DO évite l'échec « role already exists » sans avoir à interroger le
 * catalogue depuis le client : le script reste idempotent même si deux
 * opérateurs le lancent en parallèle (l'un des deux perd la course sur le
 * verrou interne de CREATE ROLE, l'autre voit le rôle).
 */
export function roleStatements({
  appRole = APP_ROLE,
  migratorRole = MIGRATOR_ROLE,
  appPassword,
  migratorPassword,
} = {}) {
  const statements = [];
  for (const [role, password] of [
    [appRole, appPassword],
    [migratorRole, migratorPassword],
  ]) {
    statements.push({
      label: `créer ${role} si absent`,
      sql: [
        'DO $do$',
        'BEGIN',
        `  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${sqlLiteral(role)}) THEN`,
        `    CREATE ROLE ${quoteIdent(role)} ${ROLE_FLAGS};`,
        '  END IF;',
        'END',
        '$do$;',
      ].join('\n'),
    });
    statements.push({
      label: `durcir ${role}`,
      sql: `ALTER ROLE ${quoteIdent(role)} ${ROLE_FLAGS};`,
    });
    if (password) {
      statements.push({
        label: `mot de passe ${role}`,
        sensitive: true,
        sql: `ALTER ROLE ${quoteIdent(role)} PASSWORD ${sqlLiteral(password)};`,
      });
    }
  }
  // Une appartenance résiduelle donnerait à crm_app le DDL de crm_migrator
  // (les privilèges de rôle sont additifs). Le REVOKE est un no-op s'il n'y a
  // pas d'appartenance, et le contrôle final échoue si elle réapparaît.
  statements.push({
    label: `retirer ${migratorRole} de ${appRole}`,
    sql: `REVOKE ${quoteIdent(migratorRole)} FROM ${quoteIdent(appRole)};`,
  });
  return statements;
}

/**
 * Privilèges de schéma et de base.
 *
 * `ALTER SCHEMA public OWNER` est marqué optionnel : sur un PostgreSQL géré,
 * l'administrateur n'est pas toujours autorisé à changer le propriétaire. Le
 * GRANT CREATE explicite à crm_migrator suffit alors pour le DDL ; l'échec est
 * signalé mais n'interrompt pas le reste du plan.
 */
export function schemaStatements({ appRole = APP_ROLE, migratorRole = MIGRATOR_ROLE } = {}) {
  return [
    {
      label: `propriétaire du schéma public -> ${migratorRole}`,
      sql: `ALTER SCHEMA public OWNER TO ${quoteIdent(migratorRole)};`,
      optional: true,
      warning:
        `Impossible de donner le schéma public à ${migratorRole} ; ` +
        `le GRANT CREATE explicite reste appliqué.`,
    },
    {
      label: 'retirer CREATE à PUBLIC sur public',
      sql: 'REVOKE CREATE ON SCHEMA public FROM PUBLIC;',
    },
    {
      label: `retirer CREATE à ${appRole}`,
      sql: `REVOKE CREATE ON SCHEMA public FROM ${quoteIdent(appRole)};`,
    },
    {
      label: `USAGE de public pour ${appRole}`,
      sql: `GRANT USAGE ON SCHEMA public TO ${quoteIdent(appRole)};`,
    },
    {
      label: `USAGE + CREATE de public pour ${migratorRole}`,
      sql: `GRANT USAGE, CREATE ON SCHEMA public TO ${quoteIdent(migratorRole)};`,
    },
  ];
}

/**
 * Réassigne les objets existants de `public` au rôle de migration.
 *
 * Tables, tables partitionnées, séquences, vues, vues matérialisées et tables
 * étrangères : sans cela, une table créée historiquement par `postgres` ne
 * pourrait pas être modifiée par crm_migrator (ALTER TABLE exige d'être
 * propriétaire). Les index et les triggers suivent automatiquement leur table.
 */
export function ownershipSql({ migratorRole = MIGRATOR_ROLE } = {}) {
  return [
    'DO $do$',
    'DECLARE',
    '  objet record;',
    'BEGIN',
    '  FOR objet IN',
    '    SELECT n.nspname, c.relname, c.relkind',
    '      FROM pg_class c',
    '      JOIN pg_namespace n ON n.oid = c.relnamespace',
    "     WHERE n.nspname = 'public'",
    "       AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')",
    `       AND pg_get_userbyid(c.relowner) <> ${sqlLiteral(migratorRole)}`,
    // Les TABLES passent AVANT les séquences : PostgreSQL refuse de changer
    // le propriétaire d'une séquence rattachée à une table (SERIAL/IDENTITY)
    // tant que la table ne l'est pas. Changer la table réassigne déjà sa
    // séquence ; l'ALTER SEQUENCE qui suit devient alors un no-op inoffensif.
    "     ORDER BY CASE c.relkind WHEN 'r' THEN 0 WHEN 'p' THEN 0 WHEN 'f' THEN 1 WHEN 'S' THEN 2 ELSE 3 END, c.relname",
    '  LOOP',
    '    EXECUTE format(',
    "      'ALTER %s %I.%I OWNER TO %I',",
    "      CASE objet.relkind",
    "        WHEN 'S' THEN 'SEQUENCE'",
    "        WHEN 'v' THEN 'VIEW'",
    "        WHEN 'm' THEN 'MATERIALIZED VIEW'",
    "        WHEN 'f' THEN 'FOREIGN TABLE'",
    "        ELSE 'TABLE'",
    '      END,',
    '      objet.nspname,',
    '      objet.relname,',
    `      ${sqlLiteral(migratorRole)}`,
    '    );',
    '  END LOOP;',
    'END',
    '$do$;',
  ].join('\n');
}

/**
 * GRANT/REVOKE idempotents.
 *
 * Les GRANT sur ALL TABLES couvrent l'existant ; les ALTER DEFAULT PRIVILEGES
 * couvrent les tables et séquences que crm_migrator créera ensuite. Sans ces
 * derniers, chaque nouvelle migration laisserait crm_app sans accès aux objets
 * fraîchement créés.
 */
export function grantStatements({
  databaseName,
  appRole = APP_ROLE,
  migratorRole = MIGRATOR_ROLE,
} = {}) {
  if (!databaseName) throw new TypeError('Nom de base requis pour les GRANT.');
  const database = quoteIdent(databaseName);
  const app = quoteIdent(appRole);
  const migrator = quoteIdent(migratorRole);

  return [
    {
      label: `CONNECT sur ${databaseName} pour ${appRole}`,
      sql: `GRANT CONNECT ON DATABASE ${database} TO ${app};`,
    },
    {
      label: `CONNECT sur ${databaseName} pour ${migratorRole}`,
      sql: `GRANT CONNECT ON DATABASE ${database} TO ${migrator};`,
    },
    {
      label: `CREATE sur la base ${databaseName} pour ${migratorRole} (extensions)`,
      sql: `GRANT CREATE ON DATABASE ${database} TO ${migrator};`,
    },
    {
      label: `DML sur toutes les tables pour ${appRole}`,
      sql: `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${app};`,
    },
    {
      label: `USAGE/SELECT sur toutes les séquences pour ${appRole}`,
      sql: `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${app};`,
    },
    {
      label: `retirer TRUNCATE/REFERENCES/TRIGGER à ${appRole}`,
      sql: `REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM ${app};`,
    },
    {
      label: `privilèges par défaut des tables créées par ${migratorRole}`,
      sql:
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator} IN SCHEMA public ` +
        `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${app};`,
    },
    {
      label: `privilèges par défaut des séquences créées par ${migratorRole}`,
      sql:
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator} IN SCHEMA public ` +
        `GRANT USAGE, SELECT ON SEQUENCES TO ${app};`,
    },
  ];
}

/**
 * `schema_migrations` est un journal de DDL : crm_app n'a besoin que de le
 * lire (diagnostic / état), jamais de l'écrire. Le GRANT global ci-dessus lui
 * donne le DML par simplicité ; ces deux instructions le retirent.
 *
 * La table peut ne pas exister lors du premier passage (base neuve) : dans ce
 * cas, rejouer db-roles.mjs après `npm run migrate`.
 */
export function schemaMigrationsStatements({ appRole = APP_ROLE, exists = true } = {}) {
  if (!exists) return [];
  const app = quoteIdent(appRole);
  return [
    {
      label: `lecture seule de schema_migrations pour ${appRole}`,
      sql: `REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.schema_migrations FROM ${app};`,
    },
    {
      label: `SELECT sur schema_migrations pour ${appRole}`,
      sql: `GRANT SELECT ON TABLE public.schema_migrations TO ${app};`,
    },
  ];
}

/** Construit le plan complet, sans toucher à la base. */
export function buildPlan({
  databaseName,
  existingRoles = [],
  env = process.env,
  appRole = APP_ROLE,
  migratorRole = MIGRATOR_ROLE,
  schemaMigrationsExists = true,
} = {}) {
  if (!databaseName) throw new TypeError('Nom de base requis pour construire le plan.');
  const appPassword = passwordFor(env, appRole);
  const migratorPassword = passwordFor(env, migratorRole);
  const warnings = [];
  for (const [role, password] of [
    [appRole, appPassword],
    [migratorRole, migratorPassword],
  ]) {
    if (password && password.length < 12) {
      warnings.push(`Le mot de passe ${PASSWORD_ENV[role]} fait moins de 12 caractères.`);
    }
  }

  return {
    missingPasswords: missingPasswords(existingRoles, env, [appRole, migratorRole]),
    warnings,
    statements: [
      ...roleStatements({ appRole, migratorRole, appPassword, migratorPassword }),
      ...schemaStatements({ appRole, migratorRole }),
      { label: `réassigner les objets existants à ${migratorRole}`, sql: ownershipSql({ migratorRole }) },
      ...grantStatements({ databaseName, appRole, migratorRole }),
      ...schemaMigrationsStatements({ appRole, exists: schemaMigrationsExists }),
    ],
  };
}

/** Forme affichable d'une étape : les ALTER ROLE PASSWORD ne fuient jamais. */
export function describeStatement(statement) {
  if (statement.sensitive) return `${statement.label} [mot de passe masqué]`;
  return `${statement.label}\n    ${statement.sql.replace(/\s+/g, ' ').trim()}`;
}

function parseArgs(argv) {
  const options = { dryRun: false, help: false };
  for (const arg of argv) {
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else {
      console.error(`Option inconnue : ${arg}`);
      return { ...options, error: true };
    }
  }
  return options;
}

function usage() {
  console.log(`Rôles PostgreSQL du CRM

Usage:
  ADMIN_DATABASE_URL=postgresql://… CRM_APP_PASSWORD=… CRM_MIGRATOR_PASSWORD=… \\
    node scripts/db-roles.mjs [--dry-run]

Options:
  --dry-run   Affiche le plan SQL (mots de passe masqués), ne modifie rien.
  --help      Affiche cette aide.

Variables:
  ADMIN_DATABASE_URL       Connexion d'administration (prioritaire).
  DATABASE_URL             Repli de bootstrap (base encore administrée par postgres).
  CRM_APP_PASSWORD         Mot de passe de crm_app (requis si le rôle est créé).
  CRM_MIGRATOR_PASSWORD    Mot de passe de crm_migrator (requis si le rôle est créé).

Le script est idempotent : le rejouer ne recrée ni les rôles ni les objets.
Après une migration qui ajoute des tables, le rejouer applique les GRANT aux
nouveaux objets et remet schema_migrations en lecture seule.
`);
}

/** Point d'entrée CLI, isolé pour que les tests importent le module sans I/O. */
export async function runRoleSetup(env = process.env, argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.error) {
    usage();
    return 2;
  }
  if (options.help) {
    usage();
    return 0;
  }

  const resolvedAdmin = resolveAdminUrl(env);
  if (!resolvedAdmin) {
    console.error('ADMIN_DATABASE_URL (ou DATABASE_URL pour un bootstrap) est requis.');
    return 2;
  }
  const { connectionString: adminUrl, source } = resolvedAdmin;

  let parsed;
  try {
    parsed = new URL(adminUrl);
  } catch {
    console.error(`${source} invalide.`);
    return 2;
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    console.error(`Protocole non supporté : ${parsed.protocol} (attendu postgres://).`);
    return 2;
  }

  const secrets = [env.CRM_APP_PASSWORD, env.CRM_MIGRATOR_PASSWORD].filter(Boolean);
  const client = new Client({ connectionString: adminUrl });
  let connected = false;
  try {
    await client.connect();
    connected = true;

    const identity = await client.query('SELECT current_user AS role, current_database() AS database');
    const databaseName = identity.rows[0]?.database;
    if (!databaseName) throw new Error('Nom de base introuvable (current_database() vide).');

    const roles = await client.query('SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])', [
      [APP_ROLE, MIGRATOR_ROLE],
    ]);
    const existingRoles = roles.rows.map((row) => row.rolname);
    const migrationTable = await client.query(
      "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present",
    );

    const plan = buildPlan({
      databaseName,
      existingRoles,
      env,
      schemaMigrationsExists: Boolean(migrationTable.rows[0]?.present),
    });

    console.log(`Cible : ${parsed.host}${parsed.pathname} (${source}, ${redactUrl(adminUrl)})`);
    console.log(`Rôle administrateur : ${identity.rows[0].role}`);
    console.log(`Rôles gérés : ${APP_ROLE}, ${MIGRATOR_ROLE}`);

    if (plan.missingPasswords.length > 0) {
      console.error(
        `Mot de passe manquant pour ${plan.missingPasswords.join(', ')} : ` +
          'définir CRM_APP_PASSWORD et CRM_MIGRATOR_PASSWORD (aucune saisie interactive).',
      );
      return 2;
    }
    for (const warning of plan.warnings) console.warn(`ATTENTION: ${warning}`);

    if (options.dryRun) {
      console.log(`\nPlan (${plan.statements.length} étapes, aucune modification) :`);
      for (const statement of plan.statements) console.log(`  - ${describeStatement(statement)}`);
      return 0;
    }

    let applied = 0;
    for (const statement of plan.statements) {
      try {
        await client.query(statement.sql);
        applied += 1;
        console.log(`  OK  ${statement.label}`);
      } catch (error) {
        if (statement.optional) {
          console.warn(
            `  ATTENTION  ${statement.warning ?? statement.label} — ${redactSecrets(error, secrets)}`,
          );
          continue;
        }
        throw new Error(`Échec « ${statement.label} » : ${redactSecrets(error, secrets)}`);
      }
    }

    // Contrôle final : crm_app ne doit pas pouvoir créer, crm_migrator si.
    const privileges = await client.query(
      `SELECT
         has_schema_privilege($1::name, 'public', 'CREATE') AS app_can_create,
         has_schema_privilege($2::name, 'public', 'CREATE') AS migrator_can_create,
         pg_has_role($1::name, $2::name, 'MEMBER') AS app_is_migrator`,
      [APP_ROLE, MIGRATOR_ROLE],
    );
    const check = privileges.rows[0];
    if (check?.app_can_create) {
      throw new Error(
        `${APP_ROLE} peut encore créer dans public : vérifier le propriétaire du schéma et les GRANT PUBLIC.`,
      );
    }
    if (!check?.migrator_can_create) {
      throw new Error(
        `${MIGRATOR_ROLE} n'a pas CREATE sur public : les migrations échoueront. ` +
          'Accorder CREATE au rôle ou changer le propriétaire du schéma.',
      );
    }
    if (check?.app_is_migrator) {
      throw new Error(
        `${APP_ROLE} est membre de ${MIGRATOR_ROLE} : il hérite du DDL. Retirer cette appartenance.`,
      );
    }

    console.log(`\nTerminé : ${applied} étape(s) appliquée(s).`);
    return 0;
  } catch (error) {
    console.error(`FATAL: ${redactSecrets(error, secrets)}`);
    return 1;
  } finally {
    if (connected) await client.end();
  }
}

const isDirectRun =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  runRoleSetup()
    .then((code) => {
      process.exitCode = code ?? 0;
    })
    .catch((error) => {
      console.error(`FATAL: ${redactSecrets(error)}`);
      process.exitCode = 1;
    });
}
