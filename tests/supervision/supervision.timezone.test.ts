import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { getTeamLive } from '../../server/services/supervision.js';

/**
 * FUSEAU — SUPERVISION LIVE.
 *
 * `callsToday`/`rdvToday` doivent suivre le jour civil Europe/Zurich. Avec
 * `date_trunc('day', now())`, la borne dépend du fuseau de session : à
 * 00 h 30 les appels de la veille gonflent le compteur, et à 23 h 30 les
 * appels du matin peuvent disparaître. Les deux tests figent l'horloge de
 * part et d'autre de minuit.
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

const NOON = new Date('2026-07-15T10:00:00.000Z');

let pg: PGlite;
let db: any;
let agentId = 0;

async function insertAgent(name: string, email: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: 'not-used-in-service-tests', role: 'agent' })
    .returning();
  return row.id as number;
}

async function insertCall(date: Date, result: string): Promise<void> {
  await db.insert(schema.calls).values({
    userId: agentId,
    result,
    date,
  });
}

async function liveForCurrentTime() {
  const snapshot = await getTeamLive();
  const member = snapshot.members.find((m) => m.userId === agentId);
  expect(member, JSON.stringify(snapshot.members)).toBeTruthy();
  return member!;
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOON);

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
  agentId = await insertAgent('Agent TZ Live', 'agent-tz-live@test.ch');
});

beforeEach(async () => {
  vi.setSystemTime(NOON);
  await db.delete(schema.calls);
});

afterAll(async () => {
  await pg?.close();
  vi.useRealTimers();
});

describe('supervision — compteurs du jour Europe/Zurich', () => {
  it('à 23 h 30, les appels depuis 00 h 30 le même jour sont comptés', async () => {
    vi.setSystemTime(new Date('2026-07-15T21:30:00.000Z')); // 23 h 30 CEST
    await insertCall(new Date('2026-07-14T21:30:00.000Z'), 'pas_decroche'); // 23 h 30 la veille
    await insertCall(new Date('2026-07-14T22:30:00.000Z'), 'rdv_obtenu'); // 00 h 30 le même jour

    const member = await liveForCurrentTime();
    expect(member.callsToday).toBe(1);
    expect(member.rdvToday).toBe(1);
  });

  it('à 00 h 30, les appels de 23 h 30 la veille ne comptent plus', async () => {
    vi.setSystemTime(new Date('2026-07-15T22:30:00.000Z')); // 00 h 30 CEST
    await insertCall(new Date('2026-07-15T21:30:00.000Z'), 'rdv_obtenu'); // 23 h 30 la veille
    await insertCall(new Date('2026-07-15T22:30:00.000Z'), 'pas_decroche'); // 00 h 30 aujourd'hui

    const member = await liveForCurrentTime();
    expect(member.callsToday).toBe(1);
    expect(member.rdvToday).toBe(0);
  });
});
