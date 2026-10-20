import { describe, expect, it } from 'vitest';
import { getTableColumns, getTableName, isTable } from 'drizzle-orm';
import * as legacySchema from '../../server/db/schema.js';
import * as modularSchema from '../../server/db/schema/index.js';
import * as usersModule from '../../server/db/schema/users.js';
import * as contactsModule from '../../server/db/schema/contacts.js';
import * as callsModule from '../../server/db/schema/calls.js';
import * as dealsModule from '../../server/db/schema/deals.js';
import * as opsModule from '../../server/db/schema/ops.js';
import * as collabModule from '../../server/db/schema/collab.js';
import * as queueModule from '../../server/db/schema/queue.js';
import * as scriptsModule from '../../server/db/schema/scripts.js';
import * as qaModule from '../../server/db/schema/qa.js';
import * as chatModule from '../../server/db/schema/chat.js';
import * as importsModule from '../../server/db/schema/imports.js';

const MODULES = {
  users: usersModule,
  contacts: contactsModule,
  calls: callsModule,
  deals: dealsModule,
  ops: opsModule,
  collab: collabModule,
  queue: queueModule,
  scripts: scriptsModule,
  qa: qaModule,
  chat: chatModule,
  imports: importsModule,
} as const;

function tablesOf(module: Record<string, unknown>): string[] {
  return Object.values(module)
    .filter((value) => isTable(value))
    .map((table) => getTableName(table as never));
}

describe('schéma modulaire', () => {
  it('conserve les 23 tables historiques + les 13 tables F0.2/F0.3/P1.1/P1.2/P2.1/P3.3 via schema.ts', () => {
    const names = Object.values(modularSchema)
      .filter((value) => isTable(value))
      .map((table) => getTableName(table as never))
      .sort();

    expect(names).toEqual(
      [
        'activity_events',
        'admin_requests',
        'agent_quotas',
        'alert_rules',
        'alerts',
        'assignment_rules',
        'audit_log',
        'brief_acks',
        'briefs',
        'call_sessions',
        'call_reviews',
        'calls',
        'campaigns',
        'chat_channels',
        'chat_messages',
        'chat_reads',
        'contact_assignments',
        'contact_notes',
        'contact_stage_history',
        'contacts',
        'deals',
        'email_outbox',
        'import_jobs',
        'meetings',
        'notifications',
        'queue_claims',
        'queue_items',
        'quote_links',
        'quote_views',
        'referrals',
        'rep_presence',
        'rep_targets',
        'scripts',
        'stage_probabilities',
        'team_members',
        'teams',
        'users',
      ].sort(),
    );
  });

  it('réexporte exactement le barrel via l’ancien point d’entrée', () => {
    expect(Object.keys(legacySchema).sort()).toEqual(Object.keys(modularSchema).sort());
    expect(legacySchema.contacts).toBe(modularSchema.contacts);
    expect(legacySchema.emailOutbox).toBe(modularSchema.emailOutbox);
    expect(legacySchema.scripts).toBe(modularSchema.scripts);
  });

  it('expose le contexte Scripts 2.0 (stage, objection, active booléen)', () => {
    const columns = getTableColumns(scriptsModule.scripts);
    expect(Object.keys(columns).sort()).toEqual(
      expect.arrayContaining(['stage', 'objection', 'active', 'kind', 'position']),
    );
    // `active` est un BOOLEAN PostgreSQL depuis la baseline : le type Drizzle
    // doit le refléter, sinon `RETURNING` contredit le contrat TypeScript.
    expect(columns.active.columnType).toBe('PgBoolean');
    expect(columns.stage.columnType).toBe('PgText');
    expect(columns.objection.columnType).toBe('PgText');
  });

  it('expose le cycle de vie d’un job d’import (compteurs, erreurs, reprise)', () => {
    const columns = getTableColumns(importsModule.importJobs);
    expect(Object.keys(columns).sort()).toEqual(
      expect.arrayContaining([
        'status',
        'filePath',
        'mapping',
        'totalRows',
        'processedRows',
        'imported',
        'skipped',
        'errorCount',
        'errors',
        'errorsTruncated',
        'attempts',
        'startedAt',
        'finishedAt',
      ]),
    );
    expect(columns.status.columnType).toBe('PgText');
    expect(columns.mapping.columnType).toBe('PgJsonb');
    expect(columns.errors.columnType).toBe('PgJsonb');
    expect(columns.errorsTruncated.columnType).toBe('PgBoolean');
    expect(columns.processedRows.columnType).toBe('PgInteger');
  });

  it('expose la date d’anonymisation RGPD sur les prospects', () => {
    const columns = getTableColumns(contactsModule.contacts);
    expect(columns.anonymizedAt).toBeDefined();
    expect(columns.anonymizedAt.columnType).toBe('PgTimestamp');
    // Additif : la colonne est nullable, une base existante n'a rien à migrer
    // de plus que l'ALTER de 0012.
    expect(columns.anonymizedAt.notNull).toBe(false);
  });

  it('répartit chaque table dans un seul module de domaine', () => {
    const seen = new Map<string, string>();
    for (const [moduleName, module] of Object.entries(MODULES)) {
      for (const table of tablesOf(module)) {
        expect(seen.has(table), `${table} est défini deux fois (${seen.get(table)} et ${moduleName})`).toBe(false);
        seen.set(table, moduleName);
      }
    }

    expect(seen.size).toBe(37);
    expect([...seen.entries()].filter(([, mod]) => mod === 'qa')).toHaveLength(1);
    expect(seen.get('call_reviews')).toBe('qa');
    expect(seen.get('import_jobs')).toBe('imports');
    expect(seen.get('teams')).toBe('users');
    expect(seen.get('team_members')).toBe('users');
    expect(seen.get('chat_channels')).toBe('chat');
    expect(seen.get('chat_messages')).toBe('chat');
    expect(seen.get('chat_reads')).toBe('chat');
  });
});
