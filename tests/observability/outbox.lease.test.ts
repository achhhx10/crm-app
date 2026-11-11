import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';

/**
 * SM5 — lease de l'outbox e-mail (migration 0054).
 *
 * Le worker peut tourner sur plusieurs instances (ou être déclenché en même
 * temps par le reset de mot de passe et le recrutement). Sans claim en base,
 * deux drains lisaient la même ligne `pending` et envoyaient l'e-mail deux
 * fois. Ces tests figent les invariantes :
 *
 *   1. claim ATOMIQUE : deux claims concurrents ne se partagent pas une ligne ;
 *   2. bail : une ligne claimée n'est pas reprise avant expiration ;
 *   3. récupération : un bail expiré redevient claimable ;
 *   4. retry_after : une ligne en backoff est invisible au claim ;
 *   5. envoi unique : deux drains concurrents = un seul appel transport ;
 *   6. backoff : 1 min après le premier échec, `failed` à la 6e tentative ;
 *   7. libération : après envoi, `claimed_at`/`locked_by` sont remis à NULL.
 *
 * PGlite exécute les vraies migrations : les colonnes et l'index testés sont
 * ceux de la production, pas un schéma de test divergent.
 */

const dbState = vi.hoisted(() => ({ db: undefined as any }));

vi.mock('../../server/db/index.js', () => {
  const lazyDb: any = new Proxy(
    {},
    {
      get(_target, prop) {
        const real = dbState.db;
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

import { claimOutboxBatch, drainOutbox } from '../../server/utils/digest.js';

const ENV_KEYS = ['BREVO_API_KEY', 'SMTP_HOST', 'SMTP_FROM', 'SMTP_USER', 'SMTP_PASS', 'SMTP_SECURE', 'SMTP_PORT'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

let pg: PGlite;
let db: any;

async function insertPending(overrides: Record<string, unknown> = {}): Promise<number> {
  const [row] = await db
    .insert(schema.emailOutbox)
    .values({
      toEmail: 'dest@example.test',
      subject: 'Sujet',
      bodyHtml: '<p>Corps</p>',
      status: 'pending',
      attempts: 0,
      ...overrides,
    })
    .returning({ id: schema.emailOutbox.id });
  return row.id as number;
}

async function readRow(id: number): Promise<any> {
  const result = await db.execute(
    // Colonnes nommées explicitement : le test lit l'état réel écrit par le
    // drain, pas un objet Drizzle reconstruit.
    sql`SELECT id, status, attempts, claimed_at, locked_by, retry_after, sent_at, last_error
          FROM email_outbox WHERE id = ${id}`,
  );
  return (result as { rows?: any[] }).rows?.[0];
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (sqlText: string, params?: readonly unknown[]) =>
        pg.query(sqlText, params === undefined ? undefined : [...params]) as never,
      exec: (sqlText: string) => pg.exec(sqlText),
    },
    { lock: false },
  );
  db = drizzle(pg, { schema });
  dbState.db = db;
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  for (const key of ENV_KEYS) delete process.env[key];
  await db.execute(sql`DELETE FROM email_outbox`);
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

describe('claim atomique', () => {
  it('deux claims concurrents ne reçoivent jamais la même ligne', async () => {
    await insertPending();

    const [a, b] = await Promise.all([
      claimOutboxBatch('instance-a', 10, 300),
      claimOutboxBatch('instance-b', 10, 300),
    ]);

    expect(a.length + b.length).toBe(1);
    const owner = a.length === 1 ? 'instance-a' : 'instance-b';
    const row = await readRow(1);
    expect(row.locked_by).toBe(owner);
    expect(row.claimed_at).not.toBeNull();
  });

  it('un bail actif masque la ligne, un bail expiré la rend récupérable', async () => {
    const id = await insertPending();

    expect(await claimOutboxBatch('instance-a', 10, 300)).toHaveLength(1);
    expect(await claimOutboxBatch('instance-b', 10, 300)).toHaveLength(0);

    // Simule une instance tuée il y a plus que le bail (5 min).
    await db.execute(
      sql`UPDATE email_outbox SET claimed_at = now() - interval '11 minutes' WHERE id = ${id}`,
    );

    const recovered = await claimOutboxBatch('instance-b', 10, 300);
    expect(recovered.map((row) => row.id)).toEqual([id]);
    expect((await readRow(id)).locked_by).toBe('instance-b');
  });

  it('respecte retry_after : une ligne en backoff est invisible au claim', async () => {
    const id = await insertPending({ retryAfter: new Date(Date.now() + 5 * 60_000) });

    expect(await claimOutboxBatch('instance-a')).toHaveLength(0);

    await db.execute(
      sql`UPDATE email_outbox SET retry_after = now() - interval '1 second' WHERE id = ${id}`,
    );

    expect((await claimOutboxBatch('instance-a')).map((row) => row.id)).toEqual([id]);
  });
});

describe('drain', () => {
  it('deux drains concurrents produisent un seul envoi', async () => {
    process.env.BREVO_API_KEY = 'xkeysib-lease-test';
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ messageId: '<lease@brevo>' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const id = await insertPending();

    const results = await Promise.all([drainOutbox(), drainOutbox()]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results.reduce((sum, result) => sum + result.sent, 0)).toBe(1);

    const row = await readRow(id);
    expect(row.status).toBe('sent');
    expect(row.attempts).toBe(1);
    expect(row.sent_at).not.toBeNull();
    // La ligne est libérée : aucune autre instance ne peut la reprendre.
    expect(row.claimed_at).toBeNull();
    expect(row.locked_by).toBeNull();
  });

  it('pose retry_after à +1 min après le premier échec', async () => {
    process.env.BREVO_API_KEY = 'xkeysib-lease-test';
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ message: 'boom' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    ));

    const id = await insertPending();
    await expect(drainOutbox()).resolves.toEqual({ sent: 0, pending: 1 });

    const row = await readRow(id);
    expect(row.status).toBe('pending');
    expect(row.attempts).toBe(1);
    expect(row.claimed_at).toBeNull();
    expect(row.locked_by).toBeNull();

    const delayMs = new Date(row.retry_after).getTime() - Date.now();
    expect(delayMs).toBeGreaterThan(50_000);
    expect(delayMs).toBeLessThanOrEqual(61_000);

    // Backoff respecté : un drain immédiat ne reprend pas la ligne.
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const before = fetchMock.mock.calls.length;
    await drainOutbox();
    expect(fetchMock.mock.calls.length).toBe(before);
  });

  it('passe en failed à la 6e tentative et ne redevient jamais candidate', async () => {
    process.env.BREVO_API_KEY = 'xkeysib-lease-test';
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ message: 'boom' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    ));

    const id = await insertPending({ attempts: 5 });
    await drainOutbox();

    const row = await readRow(id);
    expect(row.status).toBe('failed');
    expect(row.attempts).toBe(6);
    expect(row.retry_after).toBeNull();
    expect(row.claimed_at).toBeNull();
    expect(row.locked_by).toBeNull();

    expect(await claimOutboxBatch('instance-a')).toHaveLength(0);
  });
});
