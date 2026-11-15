import { describe, expect, it } from 'vitest';
import {
  APP_ROLE,
  MIGRATOR_ROLE,
  buildPlan,
  describeStatement,
  grantStatements,
  missingPasswords,
  ownershipSql,
  quoteIdent,
  redactSecrets,
  redactUrl as redactRoleUrl,
  resolveAdminUrl,
  roleStatements,
  schemaMigrationsStatements,
  schemaStatements,
  sqlLiteral,
} from '../../scripts/db-roles.mjs';
import {
  computePending,
  evaluateApplicationRole,
  evaluateCatalogPrivileges,
  evaluateMigratorRole,
  evaluateNegativeProbe,
  evaluateOwnership,
  loadMigrationVersions,
} from '../../scripts/verify-db-roles.mjs';
import {
  assertSafeTarget,
  parseArgs,
  redactUrl as redactMigrationUrl,
  resolveMigrationUrl,
} from '../../scripts/migrate.mjs';

/**
 * Ces tests n'ouvrent AUCUNE connexion PostgreSQL de rôle.
 *
 * PGlite exécute le même moteur mais n'est pas un serveur multi-utilisateurs :
 * il ne remplace pas une vérification réelle des rôles. Les scripts sont donc
 * testés sur leur plan SQL et sur les garde-fous purs ; les contrôles réels
 * (CREATE refusé, TRUNCATE refusé) sont exécutés par
 * `scripts/verify-db-roles.mjs` sur une base PostgreSQL.
 */

const allOk = (checks: Array<{ ok: boolean }>) => checks.every((check) => check.ok);
const labels = (statements: Array<{ label: string }>) => statements.map((statement) => statement.label);

function table(relname: string, overrides: Record<string, unknown> = {}) {
  return {
    relname,
    can_select: true,
    can_insert: true,
    can_update: true,
    can_delete: true,
    can_truncate: false,
    ...overrides,
  };
}

describe('db-roles — identifiants et secrets', () => {
  it('échappe les identifiants et les littéraux SQL', () => {
    expect(quoteIdent('crm_app')).toBe('"crm_app"');
    expect(quoteIdent('crm"app')).toBe('"crm""app"');
    expect(sqlLiteral("l'été")).toBe("'l''été'");
    expect(() => quoteIdent('')).toThrow();
    expect(() => sqlLiteral('a\0b')).toThrow();
  });

  it('retire les mots de passe des messages d’erreur et des URL', () => {
    const message = 'connexion refusée postgresql://admin:topsecret@db:5432/crm password=topsecret';
    const redacted = redactSecrets(message, ['topsecret']);
    expect(redacted).not.toContain('topsecret');
    expect(redacted).toContain('admin:***@');
    expect(redacted).toContain('password=***');

    const url = redactRoleUrl('postgresql://crm_app:s3cret@db:5432/crm');
    expect(url).not.toContain('s3cret');
    expect(url).toContain('crm_app:***@');
    expect(redactRoleUrl('pas une url')).toBe('<url invalide>');
  });

  it('ne fuit jamais un ALTER ROLE PASSWORD dans le plan affichable', () => {
    const statements = roleStatements({
      appPassword: "s3cr'et",
      migratorPassword: 'migrator-secret',
    });
    const passwordStatements = statements.filter((statement: { sensitive?: boolean }) => statement.sensitive);
    expect(passwordStatements).toHaveLength(2);
    expect(passwordStatements[0].sql).toContain("'s3cr''et'");

    const display = statements.map((statement: { label: string }) => describeStatement(statement)).join('\n');
    expect(display).not.toContain('s3cr');
    expect(display).not.toContain('migrator-secret');
    expect(display).toContain('mot de passe masqué');
  });
});

describe('db-roles — plan de rôles', () => {
  it('crée les rôles de façon idempotente sans SUPERUSER, CREATEDB ni CREATEROLE', () => {
    const statements = roleStatements({ appPassword: 'a'.repeat(16), migratorPassword: 'b'.repeat(16) });
    const sql = statements.map((statement: { sql: string }) => statement.sql).join('\n');

    expect(sql).toContain('IF NOT EXISTS (SELECT 1 FROM pg_roles');
    expect(sql).toContain('CREATE ROLE "crm_app"');
    expect(sql).toContain('CREATE ROLE "crm_migrator"');
    expect(sql).toContain('LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS');
    // Les préfixes NO… sont attendus ; le mot SUPERUSER seul ne doit jamais
    // apparaître dans une option positive.
    expect(sql).not.toMatch(/(^|\s)SUPERUSER(\s|;|$)/);
    expect(sql).not.toMatch(/(^|\s)CREATEDB(\s|;|$)/);
    expect(sql).not.toMatch(/(^|\s)CREATEROLE(\s|;|$)/);
    // Aucune appartenance résiduelle ne doit donner le DDL à crm_app.
    expect(sql).toContain('REVOKE "crm_migrator" FROM "crm_app"');
  });

  it('exige un mot de passe uniquement quand le rôle n’existe pas encore', () => {
    expect(missingPasswords([], {})).toEqual([APP_ROLE, MIGRATOR_ROLE]);
    expect(missingPasswords([APP_ROLE, MIGRATOR_ROLE], {})).toEqual([]);
    expect(
      missingPasswords([APP_ROLE], {
        CRM_MIGRATOR_PASSWORD: 'fourni',
      }),
    ).toEqual([]);
    expect(missingPasswords([], { CRM_APP_PASSWORD: 'fourni' })).toEqual([MIGRATOR_ROLE]);
  });

  it('prépare le durcissement du schéma et la propriété du migrator', () => {
    const sql = schemaStatements().map((statement: { sql: string }) => statement.sql).join('\n');
    expect(sql).toContain('ALTER SCHEMA public OWNER TO "crm_migrator"');
    expect(sql).toContain('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    expect(sql).toContain('REVOKE CREATE ON SCHEMA public FROM "crm_app"');
    expect(sql).toContain('GRANT USAGE ON SCHEMA public TO "crm_app"');
    expect(sql).toContain('GRANT USAGE, CREATE ON SCHEMA public TO "crm_migrator"');

    const ownership = ownershipSql();
    expect(ownership).toContain('FROM pg_class c');
    expect(ownership).toContain("c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')");
    expect(ownership).toContain("'ALTER %s %I.%I OWNER TO %I'");
    expect(ownership).toContain("'crm_migrator'");
    // Les tables passent avant les séquences : une séquence SERIAL rattachée
    // ne peut pas changer de propriétaire avant sa table.
    expect(ownership).toContain("WHEN 'r' THEN 0");
    expect(ownership).toContain("WHEN 'S' THEN 2");
  });

  it('accorde le DML et les séquences à crm_app, les privilèges par défaut au migrator', () => {
    const statements = grantStatements({ databaseName: 'crm"prod' });
    const sql = statements.map((statement: { sql: string }) => statement.sql).join('\n');

    expect(sql).toContain('GRANT CONNECT ON DATABASE "crm""prod" TO "crm_app"');
    expect(sql).toContain('GRANT CREATE ON DATABASE "crm""prod" TO "crm_migrator"');
    expect(sql).toContain(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "crm_app"',
    );
    expect(sql).toContain('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "crm_app"');
    expect(sql).toContain('REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES');
    expect(sql).toContain(
      'ALTER DEFAULT PRIVILEGES FOR ROLE "crm_migrator" IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "crm_app"',
    );
    expect(sql).toContain(
      'ALTER DEFAULT PRIVILEGES FOR ROLE "crm_migrator" IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO "crm_app"',
    );
    // crm_app ne reçoit jamais CREATE sur le schéma.
    expect(sql).not.toContain('GRANT CREATE ON SCHEMA public TO "crm_app"');
  });

  it('laisse schema_migrations en lecture seule seulement si elle existe', () => {
    expect(schemaMigrationsStatements({ exists: false })).toEqual([]);
    const sql = schemaMigrationsStatements({ exists: true })
      .map((statement: { sql: string }) => statement.sql)
      .join('\n');
    expect(sql).toContain('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER');
    expect(sql).toContain('GRANT SELECT ON TABLE public.schema_migrations TO "crm_app"');
  });

  it('assemble un plan complet et signale les secrets absents', () => {
    const plan = buildPlan({
      databaseName: 'crm',
      existingRoles: [APP_ROLE, MIGRATOR_ROLE],
      env: {},
    });
    expect(plan.missingPasswords).toEqual([]);
    expect(plan.statements.length).toBeGreaterThan(15);
    expect(labels(plan.statements)).toContain('réassigner les objets existants à crm_migrator');
    expect(labels(plan.statements)).toContain(`DML sur toutes les tables pour ${APP_ROLE}`);

    const incomplete = buildPlan({ databaseName: 'crm', existingRoles: [], env: {} });
    expect(incomplete.missingPasswords).toEqual([APP_ROLE, MIGRATOR_ROLE]);
    expect(() => buildPlan({})).toThrow();
  });

  it('préfère ADMIN_DATABASE_URL et ne journalise jamais son mot de passe', () => {
    expect(
      resolveAdminUrl({
        ADMIN_DATABASE_URL: 'postgresql://admin:secret@db:5432/crm',
        DATABASE_URL: 'postgresql://crm_app:app@db:5432/crm',
      }),
    ).toEqual({
      connectionString: 'postgresql://admin:secret@db:5432/crm',
      source: 'ADMIN_DATABASE_URL',
    });
    expect(resolveAdminUrl({ DATABASE_URL: 'postgresql://postgres@db:5432/crm' })?.source).toBe(
      'DATABASE_URL',
    );
    expect(resolveAdminUrl({})).toBeNull();
  });
});

describe('verify-db-roles — évaluations pures', () => {
  it('valide un rôle applicatif correctement durci', () => {
    const checks = evaluateApplicationRole({
      actualRole: APP_ROLE,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolbypassrls: false,
      canConnect: true,
      canCreateSchema: false,
      isMigratorMember: false,
    });
    expect(allOk(checks)).toBe(true);
    expect(checks).toHaveLength(8);
  });

  it('refuse un superuser, un CREATE résiduel ou une appartenance au migrator', () => {
    const base = {
      actualRole: APP_ROLE,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolbypassrls: false,
      canConnect: true,
      canCreateSchema: false,
      isMigratorMember: false,
    };
    const superuser = evaluateApplicationRole({ ...base, rolsuper: true });
    expect(allOk(superuser)).toBe(false);
    expect(superuser.find((check: { name: string }) => check.name === 'rolsuper = false')?.ok).toBe(false);

    const creator = evaluateApplicationRole({ ...base, canCreateSchema: true });
    expect(creator.find((check: { name: string }) => check.name === 'CREATE sur public refusé')?.ok).toBe(
      false,
    );

    const member = evaluateApplicationRole({ ...base, isMigratorMember: true });
    expect(member.find((check: { name: string }) => check.name.includes('non membre'))?.ok).toBe(false);
  });

  it('exige le DML partout, TRUNCATE nulle part et schema_migrations en lecture seule', () => {
    const good = evaluateCatalogPrivileges({
      tables: [
        table('users'),
        table('training_modules'),
        table('schema_migrations', {
          can_insert: false,
          can_update: false,
          can_delete: false,
        }),
      ],
      sequences: [
        { relname: 'users_id_seq', can_usage: true, can_select: true },
        { relname: 'contacts_id_seq', can_usage: true, can_select: true },
      ],
    });
    expect(allOk(good)).toBe(true);

    const bad = evaluateCatalogPrivileges({
      tables: [
        table('users', { can_update: false, can_truncate: true }),
        table('schema_migrations', { can_update: true }),
      ],
      sequences: [{ relname: 'users_id_seq', can_usage: false, can_select: true }],
    });
    expect(allOk(bad)).toBe(false);
    expect(bad.find((check: { name: string }) => check.name.includes('SELECT/INSERT'))?.ok).toBe(false);
    expect(bad.find((check: { name: string }) => check.name.includes('TRUNCATE'))?.ok).toBe(false);
    expect(bad.find((check: { name: string }) => check.name.includes('schema_migrations'))?.ok).toBe(false);
    expect(bad.find((check: { name: string }) => check.name.includes('séquences'))?.ok).toBe(false);
  });

  it('refuse un objet encore possédé par un autre rôle', () => {
    const good = evaluateOwnership({
      objects: [{ relname: 'users', owner: MIGRATOR_ROLE }],
    });
    expect(allOk(good)).toBe(true);
    const bad = evaluateOwnership({
      objects: [
        { relname: 'users', owner: MIGRATOR_ROLE },
        { relname: 'contacts', owner: 'postgres' },
      ],
    });
    expect(allOk(bad)).toBe(false);
    expect(bad[0].detail).toContain('contacts');
  });

  it('valide le rôle de migration sans superuser et avec CREATE', () => {
    const good = evaluateMigratorRole({
      actualRole: MIGRATOR_ROLE,
      rolsuper: false,
      canCreateSchema: true,
      canConnect: true,
    });
    expect(allOk(good)).toBe(true);
    const bad = evaluateMigratorRole({
      actualRole: MIGRATOR_ROLE,
      rolsuper: true,
      canCreateSchema: false,
      canConnect: true,
    });
    expect(allOk(bad)).toBe(false);
  });

  it('n’accepte que SQLSTATE 42501 pour une sonde négative', () => {
    expect(allOk([evaluateNegativeProbe({ name: 'CREATE TABLE', succeeded: false, code: '42501' })])).toBe(
      true,
    );
    expect(allOk([evaluateNegativeProbe({ name: 'CREATE TABLE', succeeded: true, code: undefined })])).toBe(
      false,
    );
    expect(allOk([evaluateNegativeProbe({ name: 'TRUNCATE', succeeded: false, code: '42P01' })])).toBe(
      false,
    );
  });

  it('calcule les migrations en attente et les historiques orphelins', () => {
    expect(computePending(['0000', '0001', '0002'], ['0000', '0002'])).toEqual({
      pending: ['0001'],
      extra: [],
    });
    expect(computePending(['0000'], ['0000', '9999'])).toEqual({
      pending: [],
      extra: ['9999'],
    });
  });

  it('lit les 58 migrations réelles dans l’ordre du runner', async () => {
    const versions = await loadMigrationVersions();
    expect(versions).toHaveLength(58);
    expect(versions[0]).toBe('0000_baseline');
    expect(versions.at(-1)).toBe('0057_contact_queue_cleanup_reasons');
  });
});

describe('migrate — sélection de l’URL de migration', () => {
  it('privilégie MIGRATION_DATABASE_URL puis retombe sur DATABASE_URL', () => {
    expect(
      resolveMigrationUrl({
        MIGRATION_DATABASE_URL: 'postgresql://crm_migrator:mig@db/crm',
        DATABASE_URL: 'postgresql://crm_app:app@db/crm',
      }),
    ).toEqual({
      connectionString: 'postgresql://crm_migrator:mig@db/crm',
      source: 'MIGRATION_DATABASE_URL',
    });

    expect(resolveMigrationUrl({ DATABASE_URL: 'postgresql://crm_app:app@db/crm' })).toEqual({
      connectionString: 'postgresql://crm_app:app@db/crm',
      source: 'DATABASE_URL',
    });

    // Une variable blanche ne doit pas masquer le repli ni être utilisée.
    expect(
      resolveMigrationUrl({
        MIGRATION_DATABASE_URL: '   ',
        DATABASE_URL: ' postgresql://crm_app:app@db/crm ',
      }),
    ).toEqual({
      connectionString: 'postgresql://crm_app:app@db/crm',
      source: 'DATABASE_URL',
    });

    expect(resolveMigrationUrl({})).toBeNull();
  });

  it('refuse une cible distante sans autorisation explicite', () => {
    expect(() => assertSafeTarget('postgresql://crm_migrator@db.internal:5432/crm', false, {})).toThrow(
      /REFUS/,
    );
    expect(
      assertSafeTarget('postgresql://crm_migrator@db.internal:5432/crm', true, {}).hostname,
    ).toBe('db.internal');
    expect(
      assertSafeTarget('postgresql://crm_migrator@db.internal:5432/crm', false, {
        MIGRATE_ALLOW_REMOTE: '1',
      }).hostname,
    ).toBe('db.internal');
    expect(() => assertSafeTarget('postgresql://crm@localhost:5432/crm', false, {})).not.toThrow();
    expect(assertSafeTarget('postgresql://crm@localhost:5432/crm', false, {}).hostname).toBe('localhost');
    expect(() => assertSafeTarget('mysql://crm@localhost/crm', false, {})).toThrow(/Protocole/);
    expect(() => assertSafeTarget('pas une url', false, {})).toThrow(/invalide/);
  });

  it('masque le mot de passe de la cible dans les logs', () => {
    const redacted = redactMigrationUrl('postgresql://crm_migrator:mig-secret@db:5432/crm');
    expect(redacted).not.toContain('mig-secret');
    expect(redacted).toContain('crm_migrator:***@');
  });

  it('parse les options du CLI sans toucher à l’environnement', () => {
    expect(parseArgs(['--dry-run'])).toMatchObject({ dryRun: true, status: false, help: false });
    expect(parseArgs(['--status'])).toMatchObject({ status: true, dryRun: false });
    expect(parseArgs(['--baseline', '0000_baseline'])).toMatchObject({
      baseline: true,
      baselineThrough: '0000_baseline',
    });
    expect(parseArgs(['--dir', '/tmp/migrations'])).toMatchObject({ dir: '/tmp/migrations' });
    expect(parseArgs(['--allow-remote', '--help'])).toMatchObject({ allowRemote: true, help: true });
  });
});
