import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { desc, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * Lot 2 — FILS DE DISCUSSION, de la route Express jusqu'à l'événement SSE.
 *
 * Même harnais que `chat.routes.test.ts` : PGlite avec les vraies migrations et
 * l'application Express réelle, sans port ni base externe. Ce que ces tests
 * figent :
 *   - la liste principale ne contient QUE les racines, avec `replyCount` et
 *     `lastReplyAt` agrégés par page ;
 *   - la pagination des réponses par curseur `before`, ordre ascendant ;
 *   - les refus : parent d'un autre canal (400), réponse à une réponse (409),
 *     racine supprimée (409), canal archivé (409), non-membre (403/404) ;
 *   - l'événement `chat.message` d'une réponse porte `parentMessageId` ;
 *   - les réactions restent attachées aux réponses.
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

const PASSWORD = 'chat-threads-password';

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

let teamA = 0;
let teamB = 0;

let generalId = 0;
let teamAChannelId = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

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

async function sendAs(
  token: string,
  channelId: number,
  body: string,
  parentMessageId?: number,
) {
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
    lastReplyAt: string | null;
    body: string;
    reactions: Array<{ reaction: string; count: number; reactedByMe: boolean }>;
  };
}

async function listChannelRoots(token: string, channelId: number, query = '?limit=100') {
  const res = await auth(
    request(app).get(`/api/chat/channels/${channelId}/messages${query}`),
    token,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.messages as Array<{
    id: number;
    parentMessageId: number | null;
    replyCount: number;
    lastReplyAt: string | null;
    body: string;
    reactions: Array<{ reaction: string; count: number; reactedByMe: boolean }>;
  }>;
}

async function listReplies(token: string, messageId: number, query = '') {
  const res = await auth(
    request(app).get(`/api/chat/messages/${messageId}/replies${query}`),
    token,
  );
  return res;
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

  const [a] = await db.insert(schema.teams).values({ name: 'Équipe Alpha' }).returning();
  const [b] = await db.insert(schema.teams).values({ name: 'Équipe Bêta' }).returning();
  teamA = a.id;
  teamB = b.id;

  adminId = await insertUser('Admin Fils', 'admin-threads@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Alpha', 'alice-threads@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob Alpha', 'bob-threads@test.ch', 'agent', null);
  carolId = await insertUser('Carol Bêta', 'carol-threads@test.ch', 'agent', teamB);

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-threads@test.ch');
  aliceToken = await login('alice-threads@test.ch');
  bobToken = await login('bob-threads@test.ch');
  carolToken = await login('carol-threads@test.ch');

  const channels = await auth(request(app).get('/api/chat/channels'), adminToken);
  expect(channels.status, JSON.stringify(channels.body)).toBe(200);
  generalId = channels.body.channels.find((channel: any) => channel.slug === 'general').id;
  teamAChannelId = channels.body.channels.find(
    (channel: any) => channel.slug === `team-${teamA}`,
  ).id;
});

afterAll(async () => {
  await pg?.close();
});

describe('Lot 2 chat — liste racine et agrégats de fil', () => {
  let rootA = 0;
  let rootB = 0;
  let replyA1 = 0;

  it('ne renvoie que les racines et agrège replyCount / lastReplyAt', async () => {
    const a = await sendAs(aliceToken, generalId, 'Racine A');
    const b = await sendAs(bobToken, generalId, 'Racine B');
    const r1 = await sendAs(bobToken, generalId, 'Réponse A1', a.id);
    const r2 = await sendAs(aliceToken, generalId, 'Réponse A2', a.id);
    rootA = a.id;
    rootB = b.id;
    replyA1 = r1.id;

    expect(a.parentMessageId).toBeNull();
    expect(r1.parentMessageId).toBe(a.id);
    expect(r1.replyCount).toBe(0);
    expect(r1.lastReplyAt).toBeNull();

    const roots = await listChannelRoots(aliceToken, generalId);
    const ids = roots.map((message) => message.id);
    expect(ids).toContain(rootA);
    expect(ids).toContain(rootB);
    expect(ids).not.toContain(r1.id);
    expect(ids).not.toContain(r2.id);
    expect(ids).toEqual([...ids].sort((left, right) => left - right));

    const rootRow = roots.find((message) => message.id === rootA)!;
    expect(rootRow.parentMessageId).toBeNull();
    expect(rootRow.replyCount).toBe(2);
    expect(rootRow.lastReplyAt).toBeTruthy();
    expect(rootRow.reactions).toEqual([]);

    const cleanRoot = roots.find((message) => message.id === rootB)!;
    expect(cleanRoot.replyCount).toBe(0);
    expect(cleanRoot.lastReplyAt).toBeNull();
  });

  it('pagine les réponses par curseur avant, ordre croissant sans trou', async () => {
    const root = await sendAs(aliceToken, generalId, 'Racine pagination');
    await db.insert(schema.chatMessages).values(
      Array.from({ length: 60 }, (_, index) => ({
        channelId: generalId,
        authorId: bobId,
        body: `Réponse paginée ${index + 1}`,
        mentions: [],
        parentMessageId: root.id,
      })),
    );

    const first = await listReplies(aliceToken, root.id, '?limit=50');
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.root.id).toBe(root.id);
    expect(first.body.root.replyCount).toBe(60);
    expect(first.body.replies).toHaveLength(50);
    expect(first.body.hasMore).toBe(true);
    const firstIds = first.body.replies.map((reply: any) => reply.id);
    expect(firstIds).toEqual([...firstIds].sort((a, b) => a - b));
    expect(first.body.replies.every((reply: any) => reply.parentMessageId === root.id)).toBe(true);
    expect(first.body.replies.every((reply: any) => reply.replyCount === 0)).toBe(true);

    const second = await listReplies(
      aliceToken,
      root.id,
      `?limit=50&before=${firstIds[0]}`,
    );
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.replies).toHaveLength(10);
    expect(second.body.hasMore).toBe(false);
    const overlap = new Set(firstIds);
    for (const reply of second.body.replies) expect(overlap.has(reply.id)).toBe(false);

    // La queue par défaut est bornée à 50 elles aussi.
    const tail = await listReplies(aliceToken, root.id);
    expect(tail.status).toBe(200);
    expect(tail.body.replies).toHaveLength(50);
    expect(tail.body.hasMore).toBe(true);

    const invalid = await listReplies(aliceToken, root.id, '?limit=0');
    expect(invalid.status).toBe(400);
  });

  it('refuse un parent d’un autre canal sans écrire de réponse', async () => {
    const cross = await auth(
      request(app).post(`/api/chat/channels/${teamAChannelId}/messages`),
      aliceToken,
    ).send({ body: 'Réponse hors canal', parentMessageId: rootA });
    expect(cross.status, JSON.stringify(cross.body)).toBe(400);
    expect(cross.body.code).toBe('invalid_parent');

    // Aucune ligne n'a été écrite dans le canal cible par la tentative.
    const inTeam = await db
      .select({ id: schema.chatMessages.id })
      .from(schema.chatMessages)
      .where(eq(schema.chatMessages.channelId, teamAChannelId));
    expect(inTeam).toHaveLength(0);
    const replies = await db
      .select({ id: schema.chatMessages.id })
      .from(schema.chatMessages)
      .where(eq(schema.chatMessages.parentMessageId, rootA));
    expect(replies).toHaveLength(2);
  });

  it('refuse une réponse à une réponse (un seul niveau)', async () => {
    const nested = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: 'Réponse imbriquée', parentMessageId: replyA1 });
    expect(nested.status, JSON.stringify(nested.body)).toBe(409);
    expect(nested.body.code).toBe('invalid_parent_level');

    const opened = await listReplies(aliceToken, replyA1);
    expect(opened.status, JSON.stringify(opened.body)).toBe(400);
    expect(opened.body.code).toBe('invalid_parent_level');
  });

  it('refuse de répondre à une racine supprimée, mais laisse lire le fil', async () => {
    const root = await sendAs(aliceToken, generalId, 'Racine supprimée');
    const reply = await sendAs(bobToken, generalId, 'Réponse avant suppression', root.id);

    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${root.id}`),
      adminToken,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

    const refused = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      bobToken,
    ).send({ body: 'Réponse après suppression', parentMessageId: root.id });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.code).toBe('parent_deleted');

    const opened = await listReplies(aliceToken, root.id);
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(opened.body.root.deletedAt).toBeTruthy();
    expect(opened.body.root.body).toBe('');
    expect(opened.body.replies.map((entry: any) => entry.id)).toContain(reply.id);
  });

  it('refuse une réponse dans un canal archivé (409)', async () => {
    const created = await auth(request(app).post('/api/admin/chat/channels'), adminToken).send({
      name: 'Fil archivé',
      memberIds: [aliceId],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const channelId = created.body.channel.id as number;

    const root = await sendAs(aliceToken, channelId, 'Racine avant archivage');
    const archived = await auth(
      request(app).patch(`/api/admin/chat/channels/${channelId}`),
      adminToken,
    ).send({ archived: true });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);

    const refused = await auth(
      request(app).post(`/api/chat/channels/${channelId}/messages`),
      aliceToken,
    ).send({ body: 'Réponse impossible', parentMessageId: root.id });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.code).toBe('channel_archived');

    // L'historique reste lisible : l'archivage ne ferme pas la lecture.
    const opened = await listReplies(aliceToken, root.id);
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(opened.body.root.id).toBe(root.id);
  });

  it('protège le fil d’un canal privé : non-membre 403, inconnu 404', async () => {
    const root = await sendAs(aliceToken, teamAChannelId, 'Racine équipe A');

    const forbiddenRead = await listReplies(carolToken, root.id);
    expect(forbiddenRead.status).toBe(403);
    expect(forbiddenRead.body.code).toBe('channel_forbidden');

    const forbiddenWrite = await auth(
      request(app).post(`/api/chat/channels/${teamAChannelId}/messages`),
      carolToken,
    ).send({ body: 'Je ne suis pas membre', parentMessageId: root.id });
    expect(forbiddenWrite.status).toBe(403);

    const allowed = await listReplies(bobToken, root.id);
    expect(allowed.status).toBe(200);

    const missing = await listReplies(aliceToken, 999_999);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('message_not_found');
  });

  it('émet chat.message avec parentMessageId et les seuls membres du canal', async () => {
    const root = await sendAs(aliceToken, generalId, 'Racine événement');
    const reply = await sendAs(bobToken, generalId, 'Réponse événement', root.id);

    const events = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.message'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(2);
    const replyEvent = events.find((event: any) => event.payload?.messageId === reply.id);
    const rootEvent = events.find((event: any) => event.payload?.messageId === root.id);
    expect(replyEvent).toBeTruthy();
    expect(rootEvent).toBeTruthy();
    expect(replyEvent.payload).toMatchObject({
      channelId: generalId,
      messageId: reply.id,
      authorId: bobId,
      parentMessageId: root.id,
    });
    expect(rootEvent.payload.parentMessageId).toBeNull();
    expect(replyEvent.payload).not.toHaveProperty('body');
    expect(replyEvent.visibleUserIds).toEqual(
      expect.arrayContaining([adminId, aliceId, bobId, carolId]),
    );

    const channelRoots = await listChannelRoots(aliceToken, generalId);
    const rootRow = channelRoots.find((message) => message.id === root.id)!;
    expect(rootRow.replyCount).toBe(1);
    expect(rootRow.lastReplyAt).toBeTruthy();
  });

  it('conserve les réactions sur les réponses et l’état reactedByMe de chaque appelant', async () => {
    const root = await sendAs(aliceToken, generalId, 'Racine réactions');
    const reply = await sendAs(bobToken, generalId, 'Réponse réactions', root.id);

    const toggled = await auth(
      request(app).post(`/api/chat/messages/${reply.id}/reactions`),
      bobToken,
    ).send({ reaction: 'heart' });
    expect(toggled.status, JSON.stringify(toggled.body)).toBe(200);
    expect(toggled.body.reactions).toEqual([
      { reaction: 'heart', count: 1, reactedByMe: true },
    ]);

    const asAlice = await listReplies(aliceToken, root.id);
    const aliceReply = asAlice.body.replies.find((entry: any) => entry.id === reply.id);
    expect(aliceReply.reactions).toEqual([
      { reaction: 'heart', count: 1, reactedByMe: false },
    ]);
    expect(aliceReply.parentMessageId).toBe(root.id);
    expect(aliceReply.replyCount).toBe(0);

    const asBob = await listReplies(bobToken, root.id);
    const bobReply = asBob.body.replies.find((entry: any) => entry.id === reply.id);
    expect(bobReply.reactions).toEqual([{ reaction: 'heart', count: 1, reactedByMe: true }]);

    // La racine du fil n'hérite pas des réactions de ses réponses.
    const roots = await listChannelRoots(aliceToken, generalId);
    expect(roots.find((message) => message.id === root.id)!.reactions).toEqual([]);
  });
});
