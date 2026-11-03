import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, desc, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * Lot 4a — ÉPINGLES DE CANAL (migration 0040).
 *
 * Harnais PGlite + Express réel. Contrats verrouillés :
 *   - seules les RACINES sont épinglables, tout membre lecteur peut le faire ;
 *   - plafond de 50 par canal (409 `pin_limit`), re-épingler reste idempotent ;
 *   - canal archivé : 409 en écriture, lecture des épingles toujours possible ;
 *   - audit `chat_channel_pin` (pin/unpin) et événement `chat.channel.pin`
 *     visible des SEULS membres (deux participants pour un direct) ;
 *   - un tombstone supprime physiquement ses épingles ;
 *   - aucune fuite de corps dans l'événement SSE.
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

const PASSWORD = 'chat-pins-password';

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
let teamBChannelId = 0;
let directId = 0;
let customId = 0;

const auth = (req: request.Test, token = aliceToken) => req.set('Authorization', `Bearer ${token}`);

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

async function pin(token: string, channelId: number, messageId: number) {
  return auth(request(app).post(`/api/chat/channels/${channelId}/pins/${messageId}`), token);
}

async function unpin(token: string, channelId: number, messageId: number) {
  return auth(request(app).delete(`/api/chat/channels/${channelId}/pins/${messageId}`), token);
}

async function listPins(token: string, channelId: number) {
  const res = await auth(request(app).get(`/api/chat/channels/${channelId}/pins`), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as {
    pins: Array<{
      messageId: number;
      channelId: number;
      pinnedBy: number | null;
      pinnedByName: string | null;
      authorId: number | null;
      authorName: string | null;
      body: string;
      parentMessageId: number | null;
    }>;
    limit: number;
  };
}

async function pinRows(messageId: number) {
  return db
    .select()
    .from(schema.chatChannelPins)
    .where(eq(schema.chatChannelPins.messageId, messageId));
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

  const [a] = await db.insert(schema.teams).values({ name: 'Équipe Épingles A' }).returning();
  const [b] = await db.insert(schema.teams).values({ name: 'Équipe Épingles B' }).returning();
  teamA = a.id;
  teamB = b.id;

  adminId = await insertUser('Admin Épingles', 'admin-pins@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Épingles', 'alice-pins@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob Épingles', 'bob-pins@test.ch', 'agent', teamA);
  carolId = await insertUser('Carol Épingles', 'carol-pins@test.ch', 'agent', teamB);

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-pins@test.ch');
  aliceToken = await login('alice-pins@test.ch');
  bobToken = await login('bob-pins@test.ch');
  carolToken = await login('carol-pins@test.ch');

  const adminChannels = await channelsOf(adminToken);
  generalId = adminChannels.find((channel) => channel.slug === 'general')!.id;
  teamAChannelId = adminChannels.find((channel) => channel.slug === `team-${teamA}`)!.id;
  teamBChannelId = adminChannels.find((channel) => channel.slug === `team-${teamB}`)!.id;

  const created = await auth(
    request(app).post('/api/admin/chat/channels'),
    adminToken,
  ).send({ name: 'Épingles custom', memberIds: [aliceId, bobId] });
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

describe('Lot 4a — racines, idempotence et audit', () => {
  it('épingle uniquement une racine et rejoue sans doublon', async () => {
    const root = await send(aliceToken, generalId, 'Épingle racine');
    const reply = await send(bobToken, generalId, 'Réponse non épinglable', root.id);

    const pinned = await pin(aliceToken, generalId, root.id);
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(201);
    expect(pinned.body).toMatchObject({
      channelId: generalId,
      messageId: root.id,
      pinned: true,
      count: expect.any(Number),
    });
    expect(await pinRows(root.id)).toHaveLength(1);

    const duplicate = await pin(bobToken, generalId, root.id);
    expect(duplicate.status).toBe(201);
    expect(duplicate.body.pinned).toBe(true);
    expect(await pinRows(root.id)).toHaveLength(1);

    const pinAudits = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'chat_channel_pin'),
          eq(schema.auditLog.entityId, root.id),
          eq(schema.auditLog.action, 'pin'),
        ),
      );
    expect(pinAudits).toHaveLength(1);
    expect(pinAudits[0].actorUserId).toBe(aliceId);

    const replyPin = await pin(aliceToken, generalId, reply.id);
    expect(replyPin.status).toBe(400);
    expect(replyPin.body.code).toBe('pin_requires_root');

    const listed = await listPins(bobToken, generalId);
    expect(listed.limit).toBe(50);
    expect(listed.pins.map((entry) => entry.messageId)).toContain(root.id);
    expect(listed.pins.every((entry) => entry.parentMessageId === null)).toBe(true);

    const removed = await unpin(bobToken, generalId, root.id);
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ pinned: false });
    expect(await pinRows(root.id)).toHaveLength(0);

    const again = await unpin(bobToken, generalId, root.id);
    expect(again.status).toBe(200);
    expect(again.body.pinned).toBe(false);

    const unpinAudits = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'chat_channel_pin'),
          eq(schema.auditLog.entityId, root.id),
          eq(schema.auditLog.action, 'unpin'),
        ),
      );
    expect(unpinAudits).toHaveLength(1);
  });

  it('refuse un message inconnu, un message d’un autre canal et un id invalide', async () => {
    const other = await send(carolToken, teamBChannelId, 'Message autre canal');

    const unknown = await pin(aliceToken, generalId, 9_999_999);
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('message_not_found');

    const mismatched = await pin(aliceToken, generalId, other.id);
    expect(mismatched.status).toBe(404);
    expect(mismatched.body.code).toBe('message_not_found');

    const badChannel = await auth(
      request(app).post('/api/chat/channels/abc/pins/1'),
      aliceToken,
    );
    expect(badChannel.status).toBe(400);
    expect(badChannel.body.code).toBe('invalid_channel_id');

    const badMessage = await auth(
      request(app).post(`/api/chat/channels/${generalId}/pins/abc`),
      aliceToken,
    );
    expect(badMessage.status).toBe(400);
    expect(badMessage.body.code).toBe('invalid_message_id');
  });
});

describe('Lot 4a — permissions, canaux archivés et isolement des directs', () => {
  it('autorise tout membre lecteur, refuse l’autre équipe et l’admin non membre d’un direct', async () => {
    const message = await send(bobToken, teamAChannelId, 'Épingle équipe A');
    expect((await pin(aliceToken, teamAChannelId, message.id)).status).toBe(201);

    const carol = await pin(carolToken, teamAChannelId, message.id);
    expect(carol.status).toBe(403);
    expect(carol.body.code).toBe('channel_forbidden');

    const admin = await pin(adminToken, teamAChannelId, message.id);
    expect(admin.status, JSON.stringify(admin.body)).toBe(201);

    const dmMessage = await send(aliceToken, directId, 'Épingle privée');
    const aliceDm = await pin(aliceToken, directId, dmMessage.id);
    expect(aliceDm.status, JSON.stringify(aliceDm.body)).toBe(201);

    const adminDm = await pin(adminToken, directId, dmMessage.id);
    expect(adminDm.status).toBe(403);
    expect(adminDm.body.code).toBe('channel_forbidden');

    const carolDm = await pin(carolToken, directId, dmMessage.id);
    expect(carolDm.status).toBe(403);
    expect(carolDm.body.code).toBe('channel_forbidden');

    const bobList = await listPins(bobToken, directId);
    expect(bobList.pins.map((entry) => entry.messageId)).toContain(dmMessage.id);
  });

  it('refuse l’écriture sur un canal archivé mais laisse lire ses épingles', async () => {
    const created = await auth(
      request(app).post('/api/admin/chat/channels'),
      adminToken,
    ).send({ name: 'Épingles archivées', memberIds: [aliceId, bobId] });
    expect(created.status).toBe(201);
    const archivedChannelId = created.body.channel.id as number;

    const message = await send(bobToken, archivedChannelId, 'Épingle avant archivage');
    expect((await pin(aliceToken, archivedChannelId, message.id)).status).toBe(201);

    const archived = await auth(
      request(app).patch(`/api/admin/chat/channels/${archivedChannelId}`),
      adminToken,
    ).send({ archived: true });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);

    const refusedPin = await pin(bobToken, archivedChannelId, message.id);
    expect(refusedPin.status).toBe(409);
    expect(refusedPin.body.code).toBe('channel_archived');

    const refusedUnpin = await unpin(bobToken, archivedChannelId, message.id);
    expect(refusedUnpin.status).toBe(409);
    expect(refusedUnpin.body.code).toBe('channel_archived');

    const readable = await listPins(bobToken, archivedChannelId);
    expect(readable.pins.map((entry) => entry.messageId)).toContain(message.id);
  });
});

describe('Lot 4a — plafond de 50 épingles', () => {
  it('refuse la 51e épingle mais rejoue une épingle existante sans erreur', async () => {
    const created = await auth(
      request(app).post('/api/admin/chat/channels'),
      adminToken,
    ).send({ name: 'Épingles plafond', memberIds: [aliceId, bobId] });
    expect(created.status).toBe(201);
    const capChannelId = created.body.channel.id as number;

    const messages = await db
      .insert(schema.chatMessages)
      .values(
        Array.from({ length: 51 }, (_, index) => ({
          channelId: capChannelId,
          authorId: bobId,
          body: `Racine plafond ${index}`,
        })),
      )
      .returning({ id: schema.chatMessages.id });

    await db.insert(schema.chatChannelPins).values(
      messages.slice(0, 50).map((message: { id: number }) => ({
        channelId: capChannelId,
        messageId: message.id,
        pinnedBy: aliceId,
      })),
    );

    const overflow = await pin(bobToken, capChannelId, messages[50].id);
    expect(overflow.status).toBe(409);
    expect(overflow.body.code).toBe('pin_limit');

    const alreadyPinned = await pin(bobToken, capChannelId, messages[0].id);
    expect(alreadyPinned.status).toBe(201);
    expect(alreadyPinned.body).toMatchObject({ pinned: true, count: 50 });

    const listed = await listPins(aliceToken, capChannelId);
    expect(listed.pins).toHaveLength(50);
    expect(listed.limit).toBe(50);
  });
});

describe('Lot 4a — audit et diffusion SSE', () => {
  it('émet chat.channel.pin aux seuls membres du canal, sans corps', async () => {
    const message = await send(bobToken, teamAChannelId, 'Épingle temps réel');
    expect((await pin(aliceToken, teamAChannelId, message.id)).status).toBe(201);

    const [event] = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.channel.pin'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(1);

    expect(event).toBeTruthy();
    expect(event.actorUserId).toBe(aliceId);
    expect(event.payload).toEqual({
      channelId: teamAChannelId,
      messageId: message.id,
      pinned: true,
      byUserId: aliceId,
    });
    expect(event.visibleUserIds).toEqual(expect.arrayContaining([aliceId, bobId, adminId]));
    expect(event.visibleUserIds).not.toContain(carolId);
    expect(JSON.stringify(event.payload)).not.toContain('Épingle temps réel');
    expect(event.payload).not.toHaveProperty('body');

    expect((await unpin(aliceToken, teamAChannelId, message.id)).status).toBe(200);

    const [second] = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.channel.pin'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(1);
    expect(second.id).toBeGreaterThan(event.id);
    expect(second.payload).toMatchObject({
      channelId: teamAChannelId,
      messageId: message.id,
      pinned: false,
      byUserId: aliceId,
    });
  });

  it('borne la visibilité d’un direct aux deux participants', async () => {
    const message = await send(bobToken, directId, 'Épingle directe SSE');
    expect((await pin(aliceToken, directId, message.id)).status).toBe(201);

    const [event] = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.channel.pin'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(1);

    expect(event.payload).toMatchObject({
      channelId: directId,
      messageId: message.id,
      pinned: true,
      byUserId: aliceId,
    });
    expect(event.visibleUserIds).toEqual(expect.arrayContaining([aliceId, bobId]));
    expect(event.visibleUserIds).not.toContain(adminId);
    expect(event.visibleUserIds).not.toContain(carolId);
    expect(JSON.stringify(event.payload)).not.toContain('Épingle directe SSE');
  });
});

describe('Lot 4a — tombstone et ordre du bandeau', () => {
  it('supprime physiquement les épingles d’un message supprimé', async () => {
    const root = await send(aliceToken, generalId, 'Racine épinglée puis supprimée');
    expect((await pin(bobToken, generalId, root.id)).status).toBe(201);
    expect(await pinRows(root.id)).toHaveLength(1);

    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${root.id}`),
      aliceToken,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

    expect(await pinRows(root.id)).toHaveLength(0);
    const listed = await listPins(aliceToken, generalId);
    expect(listed.pins.some((entry) => entry.messageId === root.id)).toBe(false);
  });

  it('affiche les épingles les plus récentes en premier', async () => {
    const first = await send(bobToken, customId, 'Épingle ancienne');
    const second = await send(bobToken, customId, 'Épingle récente');

    expect((await pin(aliceToken, customId, first.id)).status).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await pin(aliceToken, customId, second.id)).status).toBe(201);

    const listed = await listPins(aliceToken, customId);
    expect(listed.pins[0].messageId).toBe(second.id);
    expect(listed.pins[1].messageId).toBe(first.id);
    expect(listed.pins[0].pinnedByName).toBe('Alice Épingles');
    expect(listed.pins[0].authorName).toBe('Bob Épingles');
    expect(listed.pins[0].body).toBe('Épingle récente');
  });
});
