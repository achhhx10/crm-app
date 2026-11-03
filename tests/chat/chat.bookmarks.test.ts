import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, desc, eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * Lot 4a — SIGNETS PERSONNELS (migration 0040).
 *
 * Harnais PGlite + application Express réelle. Ce que ces tests figent :
 *   - toggle idempotent par la clé primaire (user_id, message_id) ;
 *   - accès vérifié sur le canal du message (custom, direct, admin exclu) ;
 *   - aucune notification pour un signet (préférence privée) ;
 *   - un tombstone reste listé sans corps (`body: null`, `deleted: true`) et
 *     le signet n'est jamais supprimé par `deleteMessage` ;
 *   - pagination keyset composite (`before` + `beforeId`) sans doublon ;
 *   - isolation entre utilisateurs et filtrage par accès réel : un signet sur
 *     un canal quitté disparaît de la liste sans être supprimé ;
 *   - aucune PII (email) ni agrégat admin dans la réponse.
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

const PASSWORD = 'chat-bookmarks-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let aliceToken = '';
let bobToken = '';
let carolToken = '';
let daveToken = '';

let adminId = 0;
let aliceId = 0;
let bobId = 0;
let carolId = 0;
let daveId = 0;

let teamA = 0;
let teamB = 0;

let generalId = 0;
let teamBChannelId = 0;
let customId = 0;
let directId = 0;

const auth = (req: request.Test, token = aliceToken) => req.set('Authorization', `Bearer ${token}`);

/** Laisse l'horloge SQL avancer entre deux écritures keyset. */
const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

async function insertUser(name: string, email: string, role: string, teamId: number | null) {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role, teamId })
    .returning();
  return row.id as number;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

async function channelsOf(token: string) {
  const res = await auth(request(app).get('/api/chat/channels'), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.channels as Array<{ id: number; slug: string; kind: string }>;
}

async function send(token: string, channelId: number, body: string, parentMessageId?: number) {
  const payload: Record<string, unknown> = { body };
  if (parentMessageId !== undefined) payload.parentMessageId = parentMessageId;
  const res = await auth(
    request(app).post(`/api/chat/channels/${channelId}/messages`),
    token,
  ).send(payload);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.message as { id: number; channelId: number; parentMessageId: number | null };
}

async function bookmark(token: string, messageId: number) {
  return auth(request(app).post(`/api/chat/messages/${messageId}/bookmark`), token);
}

async function listBookmarks(
  token: string,
  query: { before?: string; beforeId?: number; limit?: number } = {},
) {
  const params = new URLSearchParams();
  if (query.before) params.set('before', query.before);
  if (query.beforeId) params.set('beforeId', String(query.beforeId));
  if (query.limit) params.set('limit', String(query.limit));
  const suffix = params.toString();
  const res = await auth(
    request(app).get(`/api/chat/bookmarks${suffix ? `?${suffix}` : ''}`),
    token,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as {
    bookmarks: Array<{
      messageId: number;
      rootMessageId: number;
      channel: { id: number; name: string; kind: string };
      authorId: number | null;
      authorName: string | null;
      body: string | null;
      deleted: boolean;
      parentMessageId: number | null;
      bookmarkedAt: string;
      createdAt: string;
    }>;
    hasMore: boolean;
    nextBefore: string | null;
    nextBeforeId: number | null;
  };
}

async function bookmarkRows(userId: number, messageId: number) {
  return db
    .select()
    .from(schema.chatMessageBookmarks)
    .where(
      and(
        eq(schema.chatMessageBookmarks.userId, userId),
        eq(schema.chatMessageBookmarks.messageId, messageId),
      ),
    );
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
  state.db = db;

  const [a] = await db.insert(schema.teams).values({ name: 'Équipe Signets A' }).returning();
  const [b] = await db.insert(schema.teams).values({ name: 'Équipe Signets B' }).returning();
  teamA = a.id;
  teamB = b.id;

  adminId = await insertUser('Admin Signets', 'admin-bookmarks@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Signets', 'alice-bookmarks@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob Signets', 'bob-bookmarks@test.ch', 'agent', teamA);
  carolId = await insertUser('Carol Signets', 'carol-bookmarks@test.ch', 'agent', teamB);
  daveId = await insertUser('Dave Signets', 'dave-bookmarks@test.ch', 'agent', null);

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-bookmarks@test.ch');
  aliceToken = await login('alice-bookmarks@test.ch');
  bobToken = await login('bob-bookmarks@test.ch');
  carolToken = await login('carol-bookmarks@test.ch');
  daveToken = await login('dave-bookmarks@test.ch');

  const adminChannels = await channelsOf(adminToken);
  generalId = adminChannels.find((channel) => channel.slug === 'general')!.id;
  teamBChannelId = adminChannels.find((channel) => channel.slug === `team-${teamB}`)!.id;

  const created = await auth(
    request(app).post('/api/admin/chat/channels'),
    adminToken,
  ).send({ name: 'Signets custom', memberIds: [aliceId, bobId] });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  customId = created.body.channel.id;

  const direct = await auth(request(app).post('/api/chat/direct'), aliceToken).send({
    userId: bobId,
  });
  expect(direct.status, JSON.stringify(direct.body)).toBe(201);
  directId = direct.body.channel.id;
});

afterAll(async () => {
  await pg?.close();
});

describe('Lot 4a — toggle des signets', () => {
  it('bascule de façon idempotente, sans doublon ni notification', async () => {
    const message = await send(bobToken, generalId, 'Message à signer');

    const [notificationsBefore] = await db
      .select({ value: sql<number>`COUNT(*)::int` })
      .from(schema.notifications);

    const first = await bookmark(aliceToken, message.id);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toEqual({ messageId: message.id, bookmarked: true });
    expect(await bookmarkRows(aliceId, message.id)).toHaveLength(1);

    const second = await bookmark(aliceToken, message.id);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ messageId: message.id, bookmarked: false });
    expect(await bookmarkRows(aliceId, message.id)).toHaveLength(0);

    const third = await bookmark(aliceToken, message.id);
    expect(third.body.bookmarked).toBe(true);
    expect(await bookmarkRows(aliceId, message.id)).toHaveLength(1);

    // Un signet est une préférence privée : aucune notification n'est créée.
    const [notificationsAfter] = await db
      .select({ value: sql<number>`COUNT(*)::int` })
      .from(schema.notifications);
    expect(Number(notificationsAfter.value)).toBe(Number(notificationsBefore.value));

    const ids = await auth(request(app).get(`/api/chat/messages/${message.id}/replies`), aliceToken);
    expect(ids.status).toBe(200);
    expect(ids.body.root.bookmarked).toBe(true);
  });

  it('refuse un message inconnu, un canal hors périmètre et un identifiant invalide', async () => {
    const teamBMessage = await send(carolToken, teamBChannelId, 'Message équipe B');
    const forbidden = await bookmark(aliceToken, teamBMessage.id);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    const dmMessage = await send(aliceToken, directId, 'Message direct privé');
    const carolDm = await bookmark(carolToken, dmMessage.id);
    expect(carolDm.status).toBe(403);
    expect(carolDm.body.code).toBe('channel_forbidden');
    const adminDm = await bookmark(adminToken, dmMessage.id);
    expect(adminDm.status).toBe(403);
    expect(adminDm.body.code).toBe('channel_forbidden');

    const aliceDm = await bookmark(aliceToken, dmMessage.id);
    expect(aliceDm.status, JSON.stringify(aliceDm.body)).toBe(200);
    expect(aliceDm.body.bookmarked).toBe(true);

    const unknown = await bookmark(aliceToken, 9_999_999);
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('message_not_found');

    const badId = await auth(request(app).post('/api/chat/messages/abc/bookmark'), aliceToken);
    expect(badId.status).toBe(400);
    expect(badId.body.code).toBe('invalid_message_id');
  });
});

describe('Lot 4a — tombstones et racine de fil', () => {
  it('conserve le signet après suppression, sans jamais renvoyer le corps', async () => {
    const message = await send(aliceToken, generalId, 'Signet puis suppression');
    expect((await bookmark(aliceToken, message.id)).body.bookmarked).toBe(true);

    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${message.id}`),
      aliceToken,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(deleted.body.message.deletedAt).toBeTruthy();

    // Le signet survit au tombstone en base.
    expect(await bookmarkRows(aliceId, message.id)).toHaveLength(1);

    const page = await listBookmarks(aliceToken, { limit: 100 });
    const item = page.bookmarks.find((entry) => entry.messageId === message.id);
    expect(item).toBeTruthy();
    expect(item!.deleted).toBe(true);
    expect(item!.body).toBeNull();
    expect(item!.rootMessageId).toBe(message.id);
    expect(item!.parentMessageId).toBeNull();
  });

  it('expose la racine d’une réponse signée pour ouvrir le bon fil', async () => {
    const root = await send(bobToken, generalId, 'Racine du fil signé');
    const reply = await send(aliceToken, generalId, 'Réponse signée', root.id);
    expect((await bookmark(aliceToken, reply.id)).body.bookmarked).toBe(true);

    await auth(request(app).delete(`/api/chat/messages/${reply.id}`), aliceToken);

    const page = await listBookmarks(aliceToken, { limit: 100 });
    const item = page.bookmarks.find((entry) => entry.messageId === reply.id);
    expect(item).toBeTruthy();
    expect(item!.deleted).toBe(true);
    expect(item!.body).toBeNull();
    expect(item!.parentMessageId).toBe(root.id);
    expect(item!.rootMessageId).toBe(root.id);
  });
});

describe('Lot 4a — pagination, isolation et périmètre', () => {
  it('paginate par (bookmarkedAt, messageId) sans doublon', async () => {
    const ids: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      const message = await send(bobToken, generalId, `Pagination signet ${index}`);
      ids.push(message.id);
      const res = await bookmark(daveToken, message.id);
      expect(res.status).toBe(200);
      await pause();
    }

    const first = await listBookmarks(daveToken, { limit: 2 });
    expect(first.bookmarks).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    expect(first.nextBefore).toBeTruthy();
    expect(first.nextBeforeId).toBeTruthy();
    expect(first.bookmarks.map((item) => item.messageId)).toEqual([ids[2], ids[1]]);

    const second = await listBookmarks(daveToken, {
      before: first.nextBefore!,
      beforeId: first.nextBeforeId!,
      limit: 2,
    });
    expect(second.bookmarks).toHaveLength(1);
    expect(second.hasMore).toBe(false);
    expect(second.bookmarks[0].messageId).toBe(ids[0]);

    const all = [...first.bookmarks, ...second.bookmarks].map((item) => item.messageId);
    expect(new Set(all).size).toBe(3);
  });

  it('isole les signets de chaque utilisateur', async () => {
    const message = await send(adminToken, generalId, 'Signet isolé');
    expect((await bookmark(bobToken, message.id)).body.bookmarked).toBe(true);

    const bobPage = await listBookmarks(bobToken, { limit: 100 });
    expect(bobPage.bookmarks.some((item) => item.messageId === message.id)).toBe(true);

    const davePage = await listBookmarks(daveToken, { limit: 100 });
    expect(davePage.bookmarks.some((item) => item.messageId === message.id)).toBe(false);
  });

  it('filtre par accès réel sans supprimer la ligne signée', async () => {
    const message = await send(bobToken, customId, 'Message custom signé');
    expect((await bookmark(aliceToken, message.id)).body.bookmarked).toBe(true);

    const before = await listBookmarks(aliceToken, { limit: 100 });
    expect(before.bookmarks.some((item) => item.messageId === message.id)).toBe(true);

    // Alice est retirée du canal custom : son signet reste en base mais la
    // liste ne doit plus exposer un message qu'elle ne peut plus lire.
    const updated = await auth(
      request(app).put(`/api/admin/chat/channels/${customId}/members`),
      adminToken,
    ).send({ memberIds: [bobId] });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);

    const after = await listBookmarks(aliceToken, { limit: 100 });
    expect(after.bookmarks.some((item) => item.messageId === message.id)).toBe(false);
    expect(await bookmarkRows(aliceId, message.id)).toHaveLength(1);

    // Aucune PII dans la réponse : ni email, ni agrégat admin.
    const serialized = JSON.stringify(after);
    expect(serialized).not.toContain('alice-bookmarks@test.ch');
    expect(serialized).not.toContain('bob-bookmarks@test.ch');
    expect(serialized).not.toContain('"email"');
    expect(serialized).not.toContain('"total"');
  });

  it('valide les curseurs et la borne de limite', async () => {
    const invalidDate = await auth(
      request(app).get('/api/chat/bookmarks?before=pas-une-date'),
      aliceToken,
    );
    expect(invalidDate.status).toBe(400);
    expect(invalidDate.body.code).toBe('invalid_query');

    const tooLong = await auth(request(app).get('/api/chat/bookmarks?limit=101'), aliceToken);
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe('invalid_query');
  });
});
