import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { onEphemeral, type EphemeralEvent } from '../../server/utils/events.js';

/**
 * Accusés de lecture (Lot 3) — application Express réelle + PGlite.
 *
 * Ce que ces tests figent :
 *   - DM : UN pair (`lastReadAt`, `hasRead`) et rien d'autre ;
 *   - groupe : agrégat `readCount` / `totalMembers`, dernier curseur global,
 *     AUCUN curseur par membre (pas de fuite de présence individuelle) ;
 *   - l'appelant est exclu du dénominateur ET du compteur ;
 *   - l'accès est celui du canal (403/404 stables), y compris pour un admin
 *     hors d'un direct ;
 *   - `markChannelRead` émet `chat.read` APRÈS l'UPSERT, uniquement pour
 *     direct/custom/team (jamais general/admin).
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

const PASSWORD = 'chat-receipts-password';

let app: any;
let pg: PGlite;
let db: any;
let offEphemeral: (() => void) | null = null;

let adminToken = '';
let aliceToken = '';
let bobToken = '';
let carolToken = '';

let adminId = 0;
let aliceId = 0;
let bobId = 0;

let teamA = 0;
let teamB = 0;

let generalId = 0;
let adminChannelId = 0;
let teamAChannelId = 0;
let directAliceBobId = 0;

const ephemeral: EphemeralEvent[] = [];

const auth = (req: request.Test, token: string) => req.set('Authorization', `Bearer ${token}`);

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
  return res.body.channels as Array<{ id: number; slug: string }>;
}

async function insertMessage(channelId: number, authorId: number, body: string) {
  const [row] = await db
    .insert(schema.chatMessages)
    .values({ channelId, authorId, body })
    .returning({
      id: schema.chatMessages.id,
      createdAt: schema.chatMessages.createdAt,
    });
  return { id: row.id as number, createdAt: row.createdAt as Date | string };
}

function getReceipts(token: string, channelId: number, messageId: number) {
  return auth(
    request(app).get(`/api/chat/channels/${channelId}/receipts?messageId=${messageId}`),
    token,
  );
}

function markRead(token: string, channelId: number) {
  return auth(request(app).post(`/api/chat/channels/${channelId}/read`), token).send({});
}

function readEventsFor(channelId: number): EphemeralEvent[] {
  return ephemeral.filter(
    (event) => event.kind === 'chat.read' && Number(event.payload?.channelId) === channelId,
  );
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

  adminId = await insertUser('Admin Receipts', 'admin-receipts@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Alpha', 'alice-receipts@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob Alpha', 'bob-receipts@test.ch', 'agent', null);
  const carolId = await insertUser('Carol Bêta', 'carol-receipts@test.ch', 'agent', teamB);

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-receipts@test.ch');
  aliceToken = await login('alice-receipts@test.ch');
  bobToken = await login('bob-receipts@test.ch');
  carolToken = await login('carol-receipts@test.ch');

  const adminChannels = await channelsOf(adminToken);
  generalId = adminChannels.find((channel) => channel.slug === 'general')!.id;
  adminChannelId = adminChannels.find((channel) => channel.slug === 'admin')!.id;
  teamAChannelId = adminChannels.find((channel) => channel.slug === `team-${teamA}`)!.id;

  const direct = await auth(request(app).post('/api/chat/direct'), aliceToken).send({
    userId: bobId,
  });
  expect(direct.status, JSON.stringify(direct.body)).toBe(201);
  directAliceBobId = direct.body.channel.id;

  offEphemeral = onEphemeral((event) => ephemeral.push(event));
});

beforeEach(() => {
  ephemeral.length = 0;
});

afterAll(async () => {
  offEphemeral?.();
  await pg?.close();
});

describe('Accusés — accès', () => {
  const messageId = 1;

  it('refuse un appel sans jeton', async () => {
    const res = await request(app).get(
      `/api/chat/channels/${generalId}/receipts?messageId=${messageId}`,
    );
    expect(res.status).toBe(401);
  });

  it('refuse un messageId manquant ou invalide', async () => {
    const missing = await auth(
      request(app).get(`/api/chat/channels/${generalId}/receipts`),
      aliceToken,
    );
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('invalid_message_id');

    const invalid = await auth(
      request(app).get(`/api/chat/channels/${generalId}/receipts?messageId=abc`),
      aliceToken,
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_message_id');
  });

  it('refuse un canal d’une autre équipe (403)', async () => {
    const message = await insertMessage(teamAChannelId, aliceId, 'Message équipe A');
    const res = await getReceipts(carolToken, teamAChannelId, message.id);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('channel_forbidden');
  });

  it('refuse un direct à un admin non participant (403)', async () => {
    const message = await insertMessage(directAliceBobId, aliceId, 'Message direct privé');
    const res = await getReceipts(adminToken, directAliceBobId, message.id);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('channel_forbidden');
  });

  it('répond 404 pour un canal inexistant', async () => {
    const res = await getReceipts(aliceToken, 999_999, 1);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('channel_not_found');
  });
});

describe('Accusés — direct', () => {
  it('expose le pair uniquement, avec hasRead calculé sur le curseur', async () => {
    const message = await insertMessage(directAliceBobId, aliceId, 'Bonjour Bob');

    const before = await getReceipts(aliceToken, directAliceBobId, message.id);
    expect(before.status).toBe(200);
    expect(before.body).toEqual({
      mode: 'direct',
      channelId: directAliceBobId,
      messageId: message.id,
      lastMessageAt: new Date(message.createdAt).toISOString(),
      peer: { userId: bobId, lastReadAt: null, hasRead: false },
    });
    // Aucune liste de membres ni curseur d'un tiers dans un direct.
    expect(before.body).not.toHaveProperty('totalMembers');
    expect(before.body).not.toHaveProperty('readCount');

    const read = await markRead(bobToken, directAliceBobId);
    expect(read.status, JSON.stringify(read.body)).toBe(200);

    const after = await getReceipts(aliceToken, directAliceBobId, message.id);
    expect(after.status).toBe(200);
    expect(after.body.mode).toBe('direct');
    expect(after.body.peer.userId).toBe(bobId);
    expect(after.body.peer.hasRead).toBe(true);
    expect(after.body.peer.lastReadAt).toBe(read.body.lastReadAt);
    expect(Object.keys(after.body.peer).sort()).toEqual(['hasRead', 'lastReadAt', 'userId']);
  });

  it('ignore le curseur de l’appelant : seul le pair compte', async () => {
    const message = await insertMessage(directAliceBobId, aliceId, 'Message avant lecture');
    const aliceRead = await markRead(aliceToken, directAliceBobId);
    expect(aliceRead.status).toBe(200);

    const res = await getReceipts(aliceToken, directAliceBobId, message.id);
    expect(res.status).toBe(200);
    expect(res.body.peer.userId).toBe(bobId);
    // Alice a lu, mais l'accusé affiché est celui du PAIR, pas le sien.
    expect(res.body.peer.hasRead).toBe(false);
  });

  it('ne considère pas comme lu un curseur antérieur au message', async () => {
    const past = new Date(Date.now() - 60_000);
    await db
      .insert(schema.chatReads)
      .values({ channelId: directAliceBobId, userId: bobId, lastReadAt: past })
      .onConflictDoUpdate({
        target: [schema.chatReads.channelId, schema.chatReads.userId],
        set: { lastReadAt: past },
      });
    const message = await insertMessage(directAliceBobId, aliceId, 'Message plus récent');

    const res = await getReceipts(aliceToken, directAliceBobId, message.id);
    expect(res.status).toBe(200);
    expect(res.body.peer.hasRead).toBe(false);
    expect(res.body.peer.lastReadAt).not.toBeNull();
  });
});

describe('Accusés — groupe', () => {
  it('agrège readCount / totalMembers sans exposer les curseurs individuels', async () => {
    const message = await insertMessage(teamAChannelId, aliceId, 'Message équipe A');
    const bobRead = await markRead(bobToken, teamAChannelId);
    expect(bobRead.status, JSON.stringify(bobRead.body)).toBe(200);

    const res = await getReceipts(aliceToken, teamAChannelId, message.id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      mode: 'group',
      channelId: teamAChannelId,
      messageId: message.id,
      readCount: 1,
      // Alice est exclue : seuls Bob et l'admin comptent dans le dénominateur.
      totalMembers: 2,
      lastMessageId: message.id,
      lastMessageAt: new Date(message.createdAt).toISOString(),
      lastReadAt: bobRead.body.lastReadAt,
    });

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('Bob');
    expect(serialized).not.toContain('Admin');
    expect(res.body).not.toHaveProperty('members');
    expect(res.body).not.toHaveProperty('reads');
    expect(res.body).not.toHaveProperty('cursors');
    expect(Object.keys(res.body).sort()).toEqual([
      'channelId',
      'lastMessageAt',
      'lastMessageId',
      'lastReadAt',
      'messageId',
      'mode',
      'readCount',
      'totalMembers',
    ]);
  });

  it('exclut l’appelant même après sa propre lecture', async () => {
    const message = await insertMessage(teamAChannelId, aliceId, 'Message relu par Alice');
    await markRead(bobToken, teamAChannelId);
    await markRead(aliceToken, teamAChannelId);

    const res = await getReceipts(aliceToken, teamAChannelId, message.id);
    expect(res.status).toBe(200);
    expect(res.body.readCount).toBe(1);
    expect(res.body.totalMembers).toBe(2);
  });

  it('ignore les curseurs antérieurs au message', async () => {
    const past = new Date(Date.now() - 60_000);
    await db
      .insert(schema.chatReads)
      .values({ channelId: teamAChannelId, userId: bobId, lastReadAt: past })
      .onConflictDoUpdate({
        target: [schema.chatReads.channelId, schema.chatReads.userId],
        set: { lastReadAt: past },
      });
    const message = await insertMessage(teamAChannelId, aliceId, 'Message postérieur');
    const res = await getReceipts(aliceToken, teamAChannelId, message.id);
    expect(res.status).toBe(200);
    expect(res.body.readCount).toBe(0);
    expect(res.body.lastReadAt).not.toBeNull();
  });
});

describe('Accusés — validation du message', () => {
  it('répond 404 pour un message d’un autre canal', async () => {
    const foreign = await insertMessage(generalId, bobId, 'Message du général');
    const res = await getReceipts(aliceToken, teamAChannelId, foreign.id);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('message_not_found');
  });

  it('répond 404 pour un message inexistant', async () => {
    const res = await getReceipts(aliceToken, teamAChannelId, 999_999);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('message_not_found');
  });

  it('répond 404 pour un message supprimé (tombstone)', async () => {
    const [row] = await db
      .insert(schema.chatMessages)
      .values({
        channelId: teamAChannelId,
        authorId: aliceId,
        // Un tombstone porte un corps vide (contrainte SQL 0018/0038).
        body: '',
        deletedAt: new Date(),
      })
      .returning({ id: schema.chatMessages.id });
    const res = await getReceipts(aliceToken, teamAChannelId, row.id);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('message_not_found');
  });
});

describe('Accusés — diffusion éphémère chat.read', () => {
  it('émet après l’UPSERT pour un direct, vers les deux participants', async () => {
    const message = await insertMessage(directAliceBobId, aliceId, 'Message à accuser');
    await markRead(bobToken, directAliceBobId);

    const events = readEventsFor(directAliceBobId);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event.actorUserId).toBe(bobId);
    expect(event.visibleUserIds).toEqual(expect.arrayContaining([aliceId, bobId]));
    expect(event.payload).toEqual({
      channelId: directAliceBobId,
      userId: bobId,
      lastReadAt: expect.any(String),
    });
    expect(event.payload).not.toHaveProperty('body');
    expect(Number.isFinite(Date.parse(String(event.payload.lastReadAt)))).toBe(true);

    // L'événement porte le MÊME curseur que la réponse HTTP / l'UPSERT.
    const receipts = await getReceipts(aliceToken, directAliceBobId, message.id);
    expect(receipts.body.peer.lastReadAt).toBe(event.payload.lastReadAt);
  });

  it('émet pour une équipe vers ses membres et ses admins', async () => {
    await markRead(bobToken, teamAChannelId);
    const [event] = readEventsFor(teamAChannelId);
    expect(event).toBeDefined();
    expect(event.visibleUserIds).toEqual(expect.arrayContaining([aliceId, adminId, bobId]));
  });

  it('n’émet rien pour le canal général', async () => {
    const res = await markRead(bobToken, generalId);
    expect(res.status).toBe(200);
    expect(readEventsFor(generalId)).toHaveLength(0);
  });

  it('n’émet rien pour le canal admin', async () => {
    const res = await markRead(adminToken, adminChannelId);
    expect(res.status).toBe(200);
    expect(readEventsFor(adminChannelId)).toHaveLength(0);
  });
});
