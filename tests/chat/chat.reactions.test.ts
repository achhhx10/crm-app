import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { desc, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * Lot 2 — RÉACTIONS, de la route Express jusqu'à l'événement SSE.
 *
 * Le harnais est le même que `chat.routes.test.ts` : PGlite (vraies migrations,
 * vraie contrainte de clé primaire) + l'application Express réelle, sans port
 * ni base externe. Ce que ces tests figent :
 *   - le toggle idempotent (insert / delete) et les compteurs multi-utilisateurs ;
 *   - `reactedByMe`, propre à CHAQUE appelant, y compris dans `listMessages` ;
 *   - les refus 409 (message supprimé, canal archivé) et 400 (code inconnu) ;
 *   - le périmètre d'accès (403 hors canal, 404 message inconnu) ;
 *   - l'événement `chat.message.reaction`, visible des seuls membres du canal
 *     et sans corps de message dans son payload.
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

const PASSWORD = 'chat-reactions-password';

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

async function sendMessage(token: string, channelId: number, body: string) {
  const res = await auth(
    request(app).post(`/api/chat/channels/${channelId}/messages`),
    token,
  ).send({ body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.message as { id: number; channelId: number };
}

function react(token: string, messageId: number, reaction: unknown) {
  return auth(
    request(app).post(`/api/chat/messages/${messageId}/reactions`),
    token,
  ).send({ reaction });
}

async function listMessages(token: string, channelId: number) {
  const res = await auth(
    request(app).get(`/api/chat/channels/${channelId}/messages?limit=100`),
    token,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.messages as Array<{
    id: number;
    reactions: Array<{ reaction: string; count: number; reactedByMe: boolean }>;
    body: string;
    deletedAt: string | null;
  }>;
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
  teamA = a.id;

  adminId = await insertUser('Admin Réactions', 'admin-reactions@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Alpha', 'alice-reactions@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob Alpha', 'bob-reactions@test.ch', 'agent', null);
  carolId = await insertUser('Carol Bêta', 'carol-reactions@test.ch', 'agent', null);
  daveId = await insertUser('Dave Sans Équipe', 'dave-reactions@test.ch', 'agent', null);

  // Bob appartient à l'équipe uniquement via `team_members`, comme dans la
  // suite des routes : la visibilité SSE doit couvrir les deux sources.
  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-reactions@test.ch');
  aliceToken = await login('alice-reactions@test.ch');
  bobToken = await login('bob-reactions@test.ch');
  carolToken = await login('carol-reactions@test.ch');
  daveToken = await login('dave-reactions@test.ch');

  // `GET /channels` crée paresseusement le général et les canaux d'équipe.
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

describe('Lot 2 — toggle de réaction', () => {
  it('ajoute, retire puis ré-ajoute la même réaction sans doublon', async () => {
    const message = await sendMessage(aliceToken, generalId, 'Message à réactions');

    const added = await react(aliceToken, message.id, 'thumbs_up');
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body).toMatchObject({ messageId: message.id, reaction: 'thumbs_up', added: true });
    expect(added.body.reactions).toEqual([
      { reaction: 'thumbs_up', count: 1, reactedByMe: true },
    ]);

    // Le même appel retire la réaction : le triplet est la clé primaire.
    const removed = await react(aliceToken, message.id, 'thumbs_up');
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body).toMatchObject({ added: false });
    expect(removed.body.reactions).toEqual([]);

    const again = await react(aliceToken, message.id, 'thumbs_up');
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ added: true });
    expect(again.body.reactions).toEqual([
      { reaction: 'thumbs_up', count: 1, reactedByMe: true },
    ]);

    const rows = await pg.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_message_reactions WHERE message_id = $1',
      [message.id],
    );
    expect(rows.rows[0]?.count).toBe(1);
  });

  it('refuse un code inconnu (400 invalid_reaction) sans écrire de ligne', async () => {
    const message = await sendMessage(aliceToken, generalId, 'Réaction invalide');

    const unknown = await react(aliceToken, message.id, 'love');
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('invalid_reaction');

    const missing = await auth(
      request(app).post(`/api/chat/messages/${message.id}/reactions`),
      aliceToken,
    ).send({});
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('invalid_reaction');

    // Une tentative Unicode directe est également refusée : le contrat ne
    // transporte que les codes stables.
    const emoji = await react(aliceToken, message.id, '❤️');
    expect(emoji.status).toBe(400);

    const rows = await pg.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_message_reactions WHERE message_id = $1',
      [message.id],
    );
    expect(rows.rows[0]?.count).toBe(0);
  });
});

describe('Lot 2 — agrégats et reactedByMe', () => {
  it('compte les réactions de plusieurs utilisateurs et personnalise reactedByMe', async () => {
    const message = await sendMessage(aliceToken, generalId, 'Compteurs multi-utilisateurs');

    expect((await react(aliceToken, message.id, 'thumbs_up')).status).toBe(200);
    expect((await react(bobToken, message.id, 'thumbs_up')).status).toBe(200);
    expect((await react(bobToken, message.id, 'heart')).status).toBe(200);

    const asBob = await listMessages(bobToken, generalId);
    const bobView = asBob.find((entry) => entry.id === message.id)!;
    expect(bobView.reactions).toEqual([
      { reaction: 'thumbs_up', count: 2, reactedByMe: true },
      { reaction: 'heart', count: 1, reactedByMe: true },
    ]);

    const asCarol = await listMessages(carolToken, generalId);
    const carolView = asCarol.find((entry) => entry.id === message.id)!;
    expect(carolView.reactions).toEqual([
      { reaction: 'thumbs_up', count: 2, reactedByMe: false },
      { reaction: 'heart', count: 1, reactedByMe: false },
    ]);

    const asAlice = await listMessages(aliceToken, generalId);
    const aliceView = asAlice.find((entry) => entry.id === message.id)!;
    expect(aliceView.reactions).toEqual([
      { reaction: 'thumbs_up', count: 2, reactedByMe: true },
      { reaction: 'heart', count: 1, reactedByMe: false },
    ]);
  });

  it('expose reactions: [] pour un message sans réaction, jamais undefined', async () => {
    const message = await sendMessage(aliceToken, generalId, 'Sans aucune réaction');
    const page = await listMessages(aliceToken, generalId);
    const entry = page.find((item) => item.id === message.id)!;
    expect(entry.reactions).toEqual([]);
  });

  it('masque les réactions d’un message supprimé dans listMessages', async () => {
    const message = await sendMessage(aliceToken, generalId, 'Réactions puis tombstone');
    expect((await react(bobToken, message.id, 'check')).status).toBe(200);

    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${message.id}`),
      aliceToken,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

    const page = await listMessages(bobToken, generalId);
    const entry = page.find((item) => item.id === message.id)!;
    expect(entry.deletedAt).toBeTruthy();
    expect(entry.body).toBe('');
    expect(entry.reactions).toEqual([]);
  });
});

describe('Lot 2 — refus métier', () => {
  it('refuse une réaction sur un message supprimé (409 message_deleted)', async () => {
    const message = await sendMessage(aliceToken, generalId, 'Message supprimé avant réaction');
    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${message.id}`),
      aliceToken,
    );
    expect(deleted.status).toBe(200);

    const refused = await react(bobToken, message.id, 'heart');
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('message_deleted');
  });

  it('refuse une réaction dans un canal archivé (409 channel_archived)', async () => {
    const created = await auth(
      request(app).post('/api/admin/chat/channels'),
      adminToken,
    ).send({ name: 'Réactions archivées', memberIds: [aliceId] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const channelId = created.body.channel.id as number;

    const message = await sendMessage(aliceToken, channelId, 'Message avant archivage');
    const archived = await auth(
      request(app).patch(`/api/admin/chat/channels/${channelId}`),
      adminToken,
    ).send({ archived: true });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);

    const refused = await react(aliceToken, message.id, 'laugh');
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('channel_archived');
  });
});

describe('Lot 2 — contrôle d’accès', () => {
  it('refuse une réaction hors du canal (403) et un message inconnu (404)', async () => {
    const message = await sendMessage(aliceToken, teamAChannelId, 'Message privé Équipe Alpha');

    const forbidden = await react(carolToken, message.id, 'eyes');
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    const unknown = await react(aliceToken, 9_999_999, 'eyes');
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('message_not_found');

    const badId = await auth(
      request(app).post('/api/chat/messages/abc/reactions'),
      aliceToken,
    ).send({ reaction: 'eyes' });
    expect(badId.status).toBe(400);
    expect(badId.body.code).toBe('invalid_message_id');

    const rows = await pg.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_message_reactions WHERE message_id = $1',
      [message.id],
    );
    expect(rows.rows[0]?.count).toBe(0);
  });
});

describe('Lot 2 — événement temps réel des réactions', () => {
  it('émet chat.message.reaction visible des seuls membres, sans corps ni octets', async () => {
    const message = await sendMessage(aliceToken, teamAChannelId, 'Réaction temps réel');

    const added = await react(bobToken, message.id, 'tada');
    expect(added.status, JSON.stringify(added.body)).toBe(200);

    const [event] = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.message.reaction'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(1);

    expect(event).toBeTruthy();
    expect(event.actorUserId).toBe(bobId);
    expect(event.payload).toMatchObject({
      channelId: teamAChannelId,
      messageId: message.id,
      userId: bobId,
      reaction: 'tada',
      added: true,
    });
    // Le payload ne doit jamais contenir le message ni des octets de pièce
    // jointe : seuls les identifiants et le code stable circulent.
    expect(event.payload).not.toHaveProperty('body');
    expect(event.payload).not.toHaveProperty('bytes');
    expect(event.payload).not.toHaveProperty('data');

    // Membres réels de l'équipe + admins ; l'agent de l'autre équipe et
    // l'utilisateur sans équipe ne reçoivent rien.
    expect(event.visibleUserIds).toEqual(expect.arrayContaining([aliceId, bobId, adminId]));
    expect(event.visibleUserIds).not.toContain(carolId);
    expect(event.visibleUserIds).not.toContain(daveId);

    // Le retrait est un second événement distinct, pas un doublon absorbé.
    const removed = await react(bobToken, message.id, 'tada');
    expect(removed.status).toBe(200);
    expect(removed.body.added).toBe(false);

    const [second] = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.message.reaction'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(1);
    expect(second.id).toBeGreaterThan(event.id);
    expect(second.payload).toMatchObject({
      messageId: message.id,
      userId: bobId,
      reaction: 'tada',
      added: false,
    });
  });
});
