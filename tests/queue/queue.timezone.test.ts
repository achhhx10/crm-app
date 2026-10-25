import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import * as queue from '../../server/services/queue.js';

/**
 * FUSEAU — QUOTAS DE FILE.
 *
 * Les colonnes `calls.date` sont des `timestamp` UTC naïfs. Le quota
 * `daily_calls` doit se réinitialiser à MINUIT À ZURICH, pas à minuit UTC ni
 * à minuit du fuseau de session PostgreSQL.
 *
 * Ces deux tests figent l'horloge de part et d'autre de la bascule. Ils
 * échouent avec `date_trunc('day', NOW())` :
 *   - à 00 h 30, l'appel de 23 h 30 la veille reste compté (quota bloqué) ;
 *   - à 23 h 30, un appel de 00 h 30 le même jour n'est pas compté (quota
 *     contourné).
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
let adminId = 0;
let agentLate = 0;
let agentEarly = 0;
let campaignLate = 0;
let campaignEarly = 0;

async function insertUser(name: string, email: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: 'not-used-in-service-tests', role: 'agent' })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
    })
    .returning();
  return row.id as number;
}

beforeAll(async () => {
  // Figer Date AVANT PGlite : now() SQL lit Date.now() (emscripten), ce qui
  // rend la bascule de minuit reproductible sans base externe.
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

  const [admin] = await db
    .insert(schema.users)
    .values({ name: 'Admin TZ Queue', email: 'admin-tz-queue@test.ch', password: 'x', role: 'admin' })
    .returning();
  adminId = admin.id;

  agentLate = await insertUser('Agent 00h30', 'agent-0030-tz@test.ch');
  agentEarly = await insertUser('Agent 23h30', 'agent-2330-tz@test.ch');

  // Un appel par jour maximum pour chaque agent : la moindre fuite de la
  // veille (ou l'oubli d'un appel du matin) change immédiatement le verdict.
  await queue.upsertQuota({ userId: agentLate, dailyCalls: 1 });
  await queue.upsertQuota({ userId: agentEarly, dailyCalls: 1 });

  const late = await queue.createCampaign({ name: 'TZ 00h30', status: 'active', createdBy: adminId });
  campaignLate = late.campaign.id;
  await queue.enqueueContacts(campaignLate, {
    contactIds: [await insertContact('Bascule Matin SA'), await insertContact('Bascule Matin Bis SA')],
  });

  const early = await queue.createCampaign({ name: 'TZ 23h30', status: 'active', createdBy: adminId });
  campaignEarly = early.campaign.id;
  await queue.enqueueContacts(campaignEarly, { contactIds: [await insertContact('Bascule Soir SA')] });
});

afterEach(() => {
  vi.setSystemTime(NOON);
});

afterAll(async () => {
  await pg?.close();
  vi.useRealTimers();
});

describe('quotas de file — jour civil Europe/Zurich', () => {
  it('à 23 h 30, un appel de 00 h 30 le même jour reste dans le quota', async () => {
    // 23 h 30 CEST le 15 juillet 2026.
    vi.setSystemTime(new Date('2026-07-15T21:30:00.000Z'));
    await db.insert(schema.calls).values({
      userId: agentEarly,
      result: 'pas_decroche',
      date: new Date('2026-07-14T22:30:00.000Z'), // 00 h 30 Zurich, même jour civil
    });

    const result = await queue.claimNext(agentEarly, { campaignId: campaignEarly });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // L'appel du matin compte : le quota de 1 est consommé.
    expect(result.reason).toBe('quota_daily_calls');
  });

  it('à 00 h 30, un appel de 23 h 30 la veille ne compte plus', async () => {
    // 00 h 30 CEST le 16 juillet 2026.
    vi.setSystemTime(new Date('2026-07-15T22:30:00.000Z'));
    await db.insert(schema.calls).values({
      userId: agentLate,
      result: 'pas_decroche',
      date: new Date('2026-07-15T21:30:00.000Z'), // 23 h 30 Zurich, la veille
    });

    const first = await queue.claimNext(agentLate, { campaignId: campaignLate });
    expect(first.ok, JSON.stringify(first)).toBe(true);

    // L'appel du jour, lui, doit bloquer la fiche suivante.
    await db.insert(schema.calls).values({
      userId: agentLate,
      result: 'pas_decroche',
      date: new Date('2026-07-15T22:30:00.000Z'), // 00 h 30 Zurich, aujourd'hui
    });
    const second = await queue.claimNext(agentLate, { campaignId: campaignLate });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe('quota_daily_calls');
  });
});
