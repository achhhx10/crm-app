import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { maybeRemindMeetings, resolveMeetingReminderTier } from '../../server/utils/digest.js';

/**
 * Rappels de rendez-vous — fenêtre, ordre et idempotence.
 *
 * Défauts corrigés :
 *   - la requête n'avait ni borne haute ni ORDER BY : 100 RDV lointains
 *     pouvaient masquer les rappels H-1, et deux RDV à la même heure sortaient
 *     dans un ordre arbitraire ;
 *   - une valeur `at` NULL/invalide ne doit jamais produire de rappel ni jeter.
 *
 * La fenêtre est désormais `now() < at <= now() + 24 h`, ordonnée par
 * `at ASC, id ASC`. Le dedupeKey existant (`meeting.reminder:<id>:<palier>`)
 * garantit qu'un second tick n'envoie pas de doublon.
 */
const state = vi.hoisted(() => ({ db: undefined as any }));

vi.mock('../../server/db/index.js', () => {
  const lazyDb: any = new Proxy(
    {},
    {
      get(_target, prop) {
        const real = state.db;
        if (!real) throw new Error('test database not initialised');
        const value = (real as any)[prop];
        return typeof value === 'function' ? value.bind(real) : value;
      },
    },
  );
  return {
    db: lazyDb,
    dbReady: Promise.resolve(),
    pool: { end: vi.fn(), on: vi.fn(), query: vi.fn(), connect: vi.fn() },
    default: lazyDb,
  };
});

let pg: PGlite;
let db: any;
let userId = 0;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (text: string, params?: readonly unknown[]) =>
        pg.query(text, params === undefined ? undefined : [...params]) as never,
      exec: (text: string) => pg.exec(text),
    },
    { lock: false },
  );
  db = drizzle(pg, { schema });
  state.db = db;

  const [user] = await db
    .insert(schema.users)
    .values({ name: 'Agent Rappels', email: 'agent-rappels@test.ch', password: 'x', role: 'agent' })
    .returning();
  userId = user.id;
});

beforeEach(async () => {
  await db.delete(schema.notifications);
  await db.delete(schema.meetings);
  await db.delete(schema.contacts);
});

afterAll(async () => {
  await pg.close();
});

async function insertMeeting(id: number, offsetSql: unknown): Promise<void> {
  const [contact] = await db
    .insert(schema.contacts)
    .values({ businessName: `Entreprise ${id}`, stage: 'identifie' })
    .returning();
  await db.execute(sql`
    INSERT INTO meetings (id, contact_id, user_id, at, status, mode)
    VALUES (${id}, ${contact.id}, ${userId}, ${offsetSql}, 'planifie', 'visite')
  `);
}

/** Timestamp aligné sur l'horloge de la BASE (évite tout décalage de fuseau). */
function dbOffset(amount: string): unknown {
  return sql`date_trunc('minute', now()) + interval ${sql.raw(`'${amount}'`)}`;
}

async function reminderKeys(): Promise<string[]> {
  const result = await db.execute(sql`
    SELECT dedupe_key FROM notifications
     WHERE kind = 'meeting.reminder'
     ORDER BY id ASC
  `);
  return ((result as any).rows as Array<{ dedupe_key: string }>).map((row) => row.dedupe_key);
}

describe('resolveMeetingReminderTier', () => {
  it('gère les valeurs absentes ou invalides sans lever', () => {
    const now = Date.now();
    expect(resolveMeetingReminderTier(null, now)).toBeNull();
    expect(resolveMeetingReminderTier(undefined, now)).toBeNull();
    expect(resolveMeetingReminderTier('pas-une-date', now)).toBeNull();
  });

  it('applique les paliers veille et H-1', () => {
    const now = Date.now();
    expect(resolveMeetingReminderTier(new Date(now + 23 * HOUR), now)).toEqual({
      key: 'veille',
      severity: 'info',
    });
    expect(resolveMeetingReminderTier(new Date(now + 60 * MINUTE), now)).toEqual({
      key: 'H-1',
      severity: 'warn',
    });
    expect(resolveMeetingReminderTier(new Date(now + 5 * MINUTE), now)).toBeNull();
    expect(resolveMeetingReminderTier(new Date(now + 26 * HOUR), now)).toBeNull();
  });
});

describe('maybeRemindMeetings', () => {
  it('borne la fenêtre à 24 h, ordonne par heure puis id, et ne double pas', async () => {
    // Deux RDV à la MÊME minute, insérés avec des ids inverses : le
    // tie-breaker `id ASC` doit produire 5 puis 10.
    await insertMeeting(10, dbOffset('60 minutes'));
    await insertMeeting(5, dbOffset('60 minutes'));
    // Veille (22 h) : doit être inclus.
    await insertMeeting(20, dbOffset('22 hours'));
    // Proche mais hors palier (5 min), et lointain (26 h) : aucun rappel.
    await insertMeeting(30, dbOffset('5 minutes'));
    await insertMeeting(40, dbOffset('26 hours'));

    await maybeRemindMeetings();

    expect(await reminderKeys()).toEqual([
      'meeting.reminder:5:H-1',
      'meeting.reminder:10:H-1',
      'meeting.reminder:20:veille',
    ]);

    // Second tick : les dedupeKey existent déjà, aucune nouvelle notification.
    await maybeRemindMeetings();
    expect(await reminderKeys()).toHaveLength(3);
  });
});
