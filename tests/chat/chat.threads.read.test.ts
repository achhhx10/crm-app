import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * Lot 4a — CURSEURS DE LECTURE PAR FIL.
 *
 * Même harnais PGlite + Express réel que les tests de fils : les migrations
 * sont appliquées, donc `chat_thread_reads` existe exactement comme en
 * production. Ce que ces tests figent :
 *   - `threadUnread` par racine, avec exclusion de ses propres réponses ;
 *   - l'invariant `sum(threadUnread) <= channel.unread` sur une page ;
 *   - `POST /messages/:rootId/read` calcule `MAX(reply.id)` côté serveur ;
 *   - lire un fil ne déplace PAS le curseur du canal ;
 *   - lire le canal (ou le marquer non lu) purge les curseurs de fil ;
 *   - permissions (non-membre, réponse au lieu d'une racine, message inconnu).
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

const PASSWORD = 'chat-thread-reads-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let aliceToken = '';
let bobToken = '';
let carolToken = '';

let adminId = 0;
let aliceId = 0;
let bobId = 0;
let carolId = 0;

let channelId = 0;
let rootA = 0;
let replyA1 = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

/** Laisse l'horloge SQL avancer entre un curseur et le message suivant. */
const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

async function insertUser(name: string, email: string, role: string) {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

async function sendAs(token: string, body: string, parentMessageId?: number) {
  const payload: Record<string, unknown> = { body };
  if (parentMessageId !== undefined) payload.parentMessageId = parentMessageId;
  const res = await auth(
    request(app).post(`/api/chat/channels/${channelId}/messages`),
    token,
  ).send(payload);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.message as {
    id: number;
    channelId: number;
    parentMessageId: number | null;
    replyCount: number;
    threadUnread: number;
  };
}

async function listRoots(token: string) {
  const res = await auth(
    request(app).get(`/api/chat/channels/${channelId}/messages?limit=100`),
    token,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.messages as Array<{
    id: number;
    parentMessageId: number | null;
    replyCount: number;
    threadUnread: number;
  }>;
}

async function listReplies(token: string, rootId: number) {
  const res = await auth(
    request(app).get(`/api/chat/messages/${rootId}/replies?limit=100`),
    token,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as {
    root: { id: number; threadUnread: number };
    replies: Array<{ id: number; parentMessageId: number | null }>;
  };
}

async function channelUnread(token: string): Promise<number> {
  const res = await auth(request(app).get('/api/chat/channels'), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const row = (res.body.channels as Array<{ id: number; unread: number }>).find(
    (entry) => entry.id === channelId,
  );
  expect(row, 'canal de test absent de la liste').toBeTruthy();
  return row!.unread;
}

async function markChannelRead(token: string) {
  const res = await auth(
    request(app).post(`/api/chat/channels/${channelId}/read`),
    token,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function markThreadRead(token: string, rootId: number) {
  const res = await auth(
    request(app).post(`/api/chat/messages/${rootId}/read`),
    token,
  );
  return res;
}

async function threadCursorRows(userId: number) {
  return db
    .select({
      rootMessageId: schema.chatThreadReads.rootMessageId,
      lastReadMessageId: schema.chatThreadReads.lastReadMessageId,
    })
    .from(schema.chatThreadReads)
    .where(eq(schema.chatThreadReads.userId, userId));
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (sql: string, params?: readonly unknown[]) =>
        pg.query(sql, params === undefined ? undefined : [...params]) as never,
      exec: (sql: string) => pg.exec(sql),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  state.db = db;

  adminId = await insertUser('Admin Thread Reads', 'admin-thread-reads@test.ch', 'admin');
  aliceId = await insertUser('Alice Thread Reads', 'alice-thread-reads@test.ch', 'agent');
  bobId = await insertUser('Bob Thread Reads', 'bob-thread-reads@test.ch', 'agent');
  carolId = await insertUser('Carol Thread Reads', 'carol-thread-reads@test.ch', 'agent');

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-thread-reads@test.ch');
  aliceToken = await login('alice-thread-reads@test.ch');
  bobToken = await login('bob-thread-reads@test.ch');
  carolToken = await login('carol-thread-reads@test.ch');

  // Canal custom dédié : Alice + Bob membres explicites, Carol exclue.
  await auth(request(app).get('/api/chat/channels'), adminToken);
  const created = await auth(
    request(app).post('/api/admin/chat/channels'),
    adminToken,
  ).send({ name: 'Lectures de fils', memberIds: [aliceId, bobId] });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  channelId = created.body.channel.id;

  // Tout le monde part d'un canal lu : les compteurs ci-dessous sont absolus.
  await markChannelRead(aliceToken);
  await markChannelRead(bobToken);
});

afterAll(async () => {
  await pg?.close();
});

describe('Lot 4a — curseurs de lecture par fil', () => {
  it('calcule threadUnread par racine sans compter ses propres réponses', async () => {
    const root = await sendAs(bobToken, 'Racine A');
    const reply = await sendAs(bobToken, 'Réponse A1', root.id);
    rootA = root.id;
    replyA1 = reply.id;

    const aliceRoots = await listRoots(aliceToken);
    const aliceRoot = aliceRoots.find((entry) => entry.id === rootA)!;
    expect(aliceRoot.replyCount).toBe(1);
    expect(aliceRoot.threadUnread).toBe(1);
    // La racine de Bob + sa réponse : deux non-lus de canal, dont un seul fil.
    expect(await channelUnread(aliceToken)).toBe(2);
    expect(aliceRoots.reduce((sum, entry) => sum + entry.threadUnread, 0)).toBe(1);

    // Bob est l'auteur de la racine ET de la réponse : rien ne doit luire.
    const bobRoots = await listRoots(bobToken);
    expect(bobRoots.find((entry) => entry.id === rootA)!.threadUnread).toBe(0);
    expect(await channelUnread(bobToken)).toBe(0);

    // Le panneau de fil renvoie le même compteur que la liste de racines.
    expect((await listReplies(aliceToken, rootA)).root.threadUnread).toBe(1);
    expect((await listReplies(bobToken, rootA)).root.threadUnread).toBe(0);
  });

  it('marque le fil lu avec MAX(reply.id) sans avancer le curseur du canal', async () => {
    const before = await listRoots(aliceToken);
    expect(before.find((entry) => entry.id === rootA)!.threadUnread).toBe(1);

    const marked = await markThreadRead(aliceToken, rootA);
    expect(marked.status, JSON.stringify(marked.body)).toBe(200);
    expect(marked.body).toEqual({
      rootMessageId: rootA,
      lastReadMessageId: replyA1,
      threadUnread: 0,
    });

    // Lire le fil a bien consommé la réponse, mais PAS la racine : le canal
    // reste non lu (1), il n'a pas été marqué lu par effet de bord.
    const after = await listRoots(aliceToken);
    expect(after.find((entry) => entry.id === rootA)!.threadUnread).toBe(0);
    expect(await channelUnread(aliceToken)).toBe(1);

    // Nouvelle lecture : le curseur ne recule pas et la réponse reste couverte.
    const again = await markThreadRead(aliceToken, rootA);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.lastReadMessageId).toBe(replyA1);

    const rows = await threadCursorRows(aliceId);
    expect(rows).toEqual([{ rootMessageId: rootA, lastReadMessageId: replyA1 }]);
  });

  it('lire le canal efface les badges de fil sans supprimer le fil', async () => {
    await pause();
    const reply2 = await sendAs(bobToken, 'Réponse A2', rootA);

    const unread = await listRoots(aliceToken);
    expect(unread.find((entry) => entry.id === rootA)!.threadUnread).toBe(1);
    expect(await channelUnread(aliceToken)).toBe(2); // racine + nouvelle réponse

    await markChannelRead(aliceToken);

    const read = await listRoots(aliceToken);
    expect(read.find((entry) => entry.id === rootA)!.threadUnread).toBe(0);
    expect(await channelUnread(aliceToken)).toBe(0);
    // Les curseurs de fil du canal ont été purgés, les messages restent.
    expect(await threadCursorRows(aliceId)).toEqual([]);

    const open = await listReplies(aliceToken, rootA);
    expect(open.replies.map((entry) => entry.id)).toContain(reply2.id);
  });

  it('marquer le canal non lu purge aussi les curseurs de fil', async () => {
    await pause();
    const reply3 = await sendAs(bobToken, 'Réponse A3', rootA);

    const markedThread = await markThreadRead(aliceToken, rootA);
    expect(markedThread.status, JSON.stringify(markedThread.body)).toBe(200);
    expect(markedThread.body.lastReadMessageId).toBe(reply3.id);
    expect(await threadCursorRows(aliceId)).toHaveLength(1);

    const unread = await auth(
      request(app).post(`/api/chat/channels/${channelId}/unread`),
      aliceToken,
    );
    expect(unread.status, JSON.stringify(unread.body)).toBe(200);

    // Le curseur de fil a disparu : la dernière réponse redevient un badge.
    expect(await threadCursorRows(aliceId)).toEqual([]);
    const roots = await listRoots(aliceToken);
    expect(roots.find((entry) => entry.id === rootA)!.threadUnread).toBe(1);
    expect(await channelUnread(aliceToken)).toBe(1);
  });

  it('n’auto-marque jamais non lue une réponse envoyée par l’appelant', async () => {
    await pause();
    await markChannelRead(aliceToken);
    expect(await channelUnread(aliceToken)).toBe(0);

    await sendAs(aliceToken, 'Réponse A4 (Alice)', rootA);

    const roots = await listRoots(aliceToken);
    expect(roots.find((entry) => entry.id === rootA)!.threadUnread).toBe(0);
    expect(await channelUnread(aliceToken)).toBe(0);
  });

  it('refuse un non-membre, une réponse et un message inconnu', async () => {
    const forbidden = await markThreadRead(carolToken, rootA);
    expect(forbidden.status, JSON.stringify(forbidden.body)).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    const nested = await markThreadRead(aliceToken, replyA1);
    expect(nested.status, JSON.stringify(nested.body)).toBe(400);
    expect(nested.body.code).toBe('invalid_parent_level');

    const missing = await markThreadRead(aliceToken, 999_999);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('message_not_found');

    const invalid = await auth(request(app).post('/api/chat/messages/abc/read'), aliceToken);
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_message_id');
  });

  it('préserve sum(threadUnread) <= channel.unread pour chaque appelant', async () => {
    for (const token of [aliceToken, bobToken]) {
      const roots = await listRoots(token);
      const threadSum = roots.reduce((sum, entry) => sum + entry.threadUnread, 0);
      const unread = await channelUnread(token);
      expect(threadSum).toBeLessThanOrEqual(unread);
      for (const root of roots) {
        expect(root.threadUnread).toBeGreaterThanOrEqual(0);
        expect(root.threadUnread).toBeLessThanOrEqual(root.replyCount);
      }
    }
  });
});
