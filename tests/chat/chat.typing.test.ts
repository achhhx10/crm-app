import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { onEphemeral, type EphemeralEvent } from '../../server/utils/events.js';

/**
 * Frappe éphémère (Lot 3) — application Express réelle + PGlite.
 *
 * Ce que ces tests figent :
 *   - l'authentification, l'accès au canal (403/404) et l'archivage (409) ;
 *   - la validation du parent de fil : racine du même canal, active, un seul
 *     niveau — les mêmes codes stables que l'envoi de message ;
 *   - la visibilité SSE : tous les membres SAUF l'émetteur, direct strictement
 *     limité aux deux participants (aucun admin observateur) ;
 *   - le payload : identité minimale, `threadRootId`, horodatage, AUCUN corps
 *     de message ni brouillon ;
 *   - le quota de 240 signaux / 15 min / (IP + utilisateur).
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

const PASSWORD = 'chat-typing-password';

let app: any;
let pg: PGlite;
let db: any;
let offEphemeral: (() => void) | null = null;

let adminToken = '';
let aliceToken = '';
let bobToken = '';
let carolToken = '';
let daveToken = '';

let adminId = 0;
let aliceId = 0;
let bobId = 0;

let teamA = 0;
let teamB = 0;

let generalId = 0;
let teamAChannelId = 0;
let teamBChannelId = 0;
let directAliceBobId = 0;
let archivedChannelId = 0;

let generalRootId = 0;
let generalReplyId = 0;
let teamARootId = 0;
let deletedRootId = 0;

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

async function insertMessage(
  channelId: number,
  authorId: number,
  body: string,
  parentMessageId: number | null = null,
  deletedAt: Date | null = null,
): Promise<number> {
  const [row] = await db
    .insert(schema.chatMessages)
    .values({ channelId, authorId, body, parentMessageId, deletedAt })
    .returning({ id: schema.chatMessages.id });
  return row.id as number;
}

function postTyping(token: string, channelId: number, body: Record<string, unknown> = {}) {
  return auth(request(app).post(`/api/chat/channels/${channelId}/typing`), token).send(body);
}

function typingEventsFor(channelId: number): EphemeralEvent[] {
  return ephemeral.filter(
    (event) => event.kind === 'chat.typing' && Number(event.payload?.channelId) === channelId,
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

  adminId = await insertUser('Admin Typing', 'admin-typing@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Alpha', 'alice-typing@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob Alpha', 'bob-typing@test.ch', 'agent', null);
  const carolId = await insertUser('Carol Bêta', 'carol-typing@test.ch', 'agent', teamB);
  await insertUser('Dave Sans Équipe', 'dave-typing@test.ch', 'agent', null);

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-typing@test.ch');
  aliceToken = await login('alice-typing@test.ch');
  bobToken = await login('bob-typing@test.ch');
  carolToken = await login('carol-typing@test.ch');
  daveToken = await login('dave-typing@test.ch');

  const adminChannels = await channelsOf(adminToken);
  generalId = adminChannels.find((channel) => channel.slug === 'general')!.id;
  teamAChannelId = adminChannels.find((channel) => channel.slug === `team-${teamA}`)!.id;
  teamBChannelId = adminChannels.find((channel) => channel.slug === `team-${teamB}`)!.id;

  const direct = await auth(request(app).post('/api/chat/direct'), aliceToken).send({
    userId: bobId,
  });
  expect(direct.status, JSON.stringify(direct.body)).toBe(201);
  directAliceBobId = direct.body.channel.id;

  const [archived] = await db
    .insert(schema.chatChannels)
    .values({
      slug: `custom-archive-${Date.now()}`,
      name: 'Ancien canal',
      kind: 'custom',
      createdBy: adminId,
      isArchived: true,
    })
    .returning({ id: schema.chatChannels.id });
  archivedChannelId = archived.id;
  await db.insert(schema.chatChannelMembers).values([
    { channelId: archivedChannelId, userId: aliceId },
    { channelId: archivedChannelId, userId: bobId },
  ]);

  generalRootId = await insertMessage(generalId, bobId, 'Racine générale');
  generalReplyId = await insertMessage(generalId, bobId, 'Une réponse', generalRootId);
  teamARootId = await insertMessage(teamAChannelId, bobId, 'Racine équipe A');
  // Un tombstone porte un corps VIDE (contrainte SQL 0018/0038).
  deletedRootId = await insertMessage(generalId, bobId, '', null, new Date());

  offEphemeral = onEphemeral((event) => ephemeral.push(event));
});

beforeEach(() => {
  ephemeral.length = 0;
});

afterAll(async () => {
  offEphemeral?.();
  await pg?.close();
});

describe('Frappe — authentification et accès', () => {
  it('refuse un appel sans jeton', async () => {
    const res = await request(app).post(`/api/chat/channels/${generalId}/typing`).send({});
    expect(res.status).toBe(401);
  });

  it('refuse un identifiant de canal invalide', async () => {
    const res = await auth(
      request(app).post('/api/chat/channels/not-a-number/typing'),
      aliceToken,
    ).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_channel_id');
  });

  it('répond 204 sans corps pour un canal autorisé', async () => {
    const res = await postTyping(aliceToken, generalId);
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(typingEventsFor(generalId)).toHaveLength(1);
  });

  it('refuse un canal d’une autre équipe (403 stable)', async () => {
    const res = await postTyping(carolToken, teamAChannelId);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('channel_forbidden');
    expect(typingEventsFor(teamAChannelId)).toHaveLength(0);

    const bob = await postTyping(bobToken, teamBChannelId);
    expect(bob.status).toBe(403);
    expect(bob.body.code).toBe('channel_forbidden');
  });

  it('refuse un canal inexistant (404 stable)', async () => {
    const res = await postTyping(aliceToken, 999_999);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('channel_not_found');
  });

  it('refuse un direct à un admin non participant', async () => {
    const res = await postTyping(adminToken, directAliceBobId);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('channel_forbidden');
    expect(typingEventsFor(directAliceBobId)).toHaveLength(0);
  });

  it('refuse un canal archivé (409 stable)', async () => {
    const res = await postTyping(aliceToken, archivedChannelId);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('channel_archived');
    expect(typingEventsFor(archivedChannelId)).toHaveLength(0);
  });
});

describe('Frappe — visibilité et payload', () => {
  it('diffuse à tous les membres sauf l’émetteur, sans corps de message', async () => {
    const res = await postTyping(aliceToken, generalId);
    expect(res.status).toBe(204);

    const events = typingEventsFor(generalId);
    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event.actorUserId).toBe(aliceId);
    expect(event.visibleUserIds).toEqual(expect.arrayContaining([adminId, bobId]));
    expect(event.visibleUserIds).not.toContain(aliceId);
    expect(new Set(event.visibleUserIds).size).toBe(event.visibleUserIds.length);

    expect(event.payload).toEqual({
      channelId: generalId,
      userId: aliceId,
      name: 'Alice Alpha',
      threadRootId: null,
      at: expect.any(String),
    });
    expect(Number.isFinite(Date.parse(String(event.payload.at)))).toBe(true);
    expect(event.payload).not.toHaveProperty('body');
    expect(event.payload).not.toHaveProperty('draft');
  });

  it('limite un direct aux deux participants, admin compris', async () => {
    const res = await postTyping(aliceToken, directAliceBobId);
    expect(res.status).toBe(204);

    const [event] = typingEventsFor(directAliceBobId);
    expect(event).toBeDefined();
    expect(event.visibleUserIds).toEqual([bobId]);
    expect(event.visibleUserIds).not.toContain(adminId);
    expect(event.actorUserId).toBe(aliceId);
  });

  it('borne la diffusion à l’équipe et à ses admins', async () => {
    const res = await postTyping(aliceToken, teamAChannelId);
    expect(res.status).toBe(204);

    const [event] = typingEventsFor(teamAChannelId);
    expect(event.visibleUserIds).toEqual(expect.arrayContaining([bobId, adminId]));
    expect(event.visibleUserIds).not.toContain(aliceId);
  });
});

describe('Frappe — parent de fil', () => {
  it('accepte une racine du même canal et expose threadRootId', async () => {
    const res = await postTyping(aliceToken, generalId, { parentMessageId: generalRootId });
    expect(res.status).toBe(204);

    const [event] = typingEventsFor(generalId);
    expect(event.payload.threadRootId).toBe(generalRootId);
    expect(event.payload.channelId).toBe(generalId);
  });

  it('refuse une réponse comme parent (un seul niveau)', async () => {
    const res = await postTyping(aliceToken, generalId, { parentMessageId: generalReplyId });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('invalid_parent_level');
    expect(typingEventsFor(generalId)).toHaveLength(0);
  });

  it('refuse un parent d’un autre canal', async () => {
    const res = await postTyping(aliceToken, generalId, { parentMessageId: teamARootId });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_parent');
  });

  it('refuse un parent inexistant', async () => {
    const res = await postTyping(aliceToken, generalId, { parentMessageId: 999_999 });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('parent_not_found');
  });

  it('refuse un parent supprimé', async () => {
    const res = await postTyping(aliceToken, generalId, { parentMessageId: deletedRootId });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('parent_deleted');
  });

  it('refuse un parent mal typé', async () => {
    const res = await postTyping(aliceToken, generalId, { parentMessageId: '5' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_parent');
  });
});

describe('Frappe — quota', () => {
  it('autorise 240 signaux puis refuse le 241e (429 route)', async () => {
    for (let index = 0; index < 240; index += 1) {
      const res = await postTyping(daveToken, generalId);
      expect(res.status, `signal ${index + 1}`).toBe(204);
    }
    const limited = await postTyping(daveToken, generalId);
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('rate_limited');
    expect(limited.body.scope).toBe('route');
  });
});
