import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { desc, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * V2 Lot 4 — messages directs et canaux de travail, sur l'application Express
 * RÉELLE avec PGlite (même harnais que `tests/chat/chat.routes.test.ts`).
 *
 * Ce que ces tests verrouillent :
 *   - un fil direct est unique pour une paire, DANS LES DEUX SENS ;
 *   - seuls ses deux membres peuvent le lire/écrire, même un admin est 403 ;
 *   - l'admin ne voit du direct que des MÉTADONNÉES (participants, volume,
 *     dernière activité) — jamais un corps ni un aperçu ;
 *   - un canal custom est créé par un admin avec des membres explicites, un
 *     non-membre reçoit 403, un membre ajouté le voit ;
 *   - un canal archivé disparaît de la liste mais son historique reste lisible
 *     et l'écriture est refusée ;
 *   - un agent ne peut ni créer, ni renommer, ni archiver, ni repeupler ;
 *   - les règles historiques general/team/admin sont inchangées.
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

const PASSWORD = 'chat-dm-password';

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
let inactiveId = 0;

let teamA = 0;
let teamB = 0;

let generalId = 0;
let adminChannelId = 0;
let teamAChannelId = 0;
let directId = 0;
let customId = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(
  name: string,
  email: string,
  role: string,
  teamId: number | null,
  disabledAt: Date | null = null,
) {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role, teamId, disabledAt })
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
  return res.body.channels as Array<{
    id: number;
    slug: string;
    name: string;
    kind: string;
    isArchived: boolean;
    unread: number;
    lastMessageAt: string | null;
    lastMessagePreview: string | null;
    members: Array<{ id: number; name: string; role: string }>;
  }>;
}

async function postDm(token: string, targetId: number) {
  return auth(request(app).post('/api/chat/direct'), token).send({ userId: targetId });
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

  adminId = await insertUser('Admin Chat', 'admin-dm@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Alpha', 'alice-dm@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob Alpha', 'bob-dm@test.ch', 'agent', teamA);
  carolId = await insertUser('Carol Bêta', 'carol-dm@test.ch', 'agent', teamB);
  inactiveId = await insertUser('Inactif', 'inactive-dm@test.ch', 'agent', null, new Date());

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-dm@test.ch');
  aliceToken = await login('alice-dm@test.ch');
  bobToken = await login('bob-dm@test.ch');
  carolToken = await login('carol-dm@test.ch');

  // Les canaux dérivés sont créés paresseusement au premier appel. On fixe
  // leurs ids ici pour les assertions des règles historiques.
  const adminChannels = await channelsOf(adminToken);
  generalId = adminChannels.find((channel) => channel.slug === 'general')!.id;
  adminChannelId = adminChannels.find((channel) => channel.slug === 'admin')!.id;
  teamAChannelId = adminChannels.find((channel) => channel.slug === `team-${teamA}`)!.id;
});

afterAll(async () => {
  await pg?.close();
});

describe('V2 Lot 4 — personnes joignables', () => {
  it('ne renvoie que id, nom et rôle ; exclut soi-même et les comptes désactivés', async () => {
    const res = await auth(request(app).get('/api/chat/people'), aliceToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const people = res.body.people as Array<Record<string, unknown>>;
    const ids = people.map((person) => Number(person.id));
    expect(ids).toEqual(expect.arrayContaining([adminId, bobId, carolId]));
    expect(ids).not.toContain(aliceId);
    expect(ids).not.toContain(inactiveId);

    for (const person of people) {
      expect(Object.keys(person).sort()).toEqual(['id', 'name', 'role']);
      expect(person).not.toHaveProperty('email');
      expect(person).not.toHaveProperty('password');
      expect(person).not.toHaveProperty('disabledAt');
    }
  });

  it('refuse un auto-message, un inconnu et un compte désactivé', async () => {
    const self = await postDm(aliceToken, aliceId);
    expect(self.status).toBe(400);
    expect(self.body.code).toBe('self_direct_forbidden');

    const unknown = await postDm(aliceToken, 999_999);
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('invalid_user');

    const inactive = await postDm(aliceToken, inactiveId);
    expect(inactive.status).toBe(400);
    expect(inactive.body.code).toBe('invalid_user');
  });
});

describe('V2 Lot 4 — fil direct : idempotence et confidentialité', () => {
  it('ouvre le MÊME fil pour A→B, B→A puis A→B (paire ordonnée unique)', async () => {
    const first = await postDm(aliceToken, bobId);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.channel.kind).toBe('direct');
    directId = first.body.channel.id;

    const reverse = await postDm(bobToken, aliceId);
    expect(reverse.status, JSON.stringify(reverse.body)).toBe(201);
    expect(reverse.body.channel.id).toBe(directId);

    const again = await postDm(aliceToken, bobId);
    expect(again.status).toBe(201);
    expect(again.body.channel.id).toBe(directId);

    // Une seule ligne de canal direct et deux membres explicites, pas quatre.
    const channels = await pg.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM chat_channels WHERE kind = 'direct'",
    );
    expect(Number(channels.rows[0].count)).toBe(1);
    const members = await pg.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_channel_members WHERE channel_id = $1',
      [directId],
    );
    expect(Number(members.rows[0].count)).toBe(2);
  });

  it('n’affiche le direct que pour ses deux participants', async () => {
    const alice = await channelsOf(aliceToken);
    const bob = await channelsOf(bobToken);
    const carol = await channelsOf(carolToken);
    const admin = await channelsOf(adminToken);

    expect(alice.find((channel) => channel.id === directId)?.kind).toBe('direct');
    expect(bob.find((channel) => channel.id === directId)?.kind).toBe('direct');
    expect(carol.map((channel) => channel.id)).not.toContain(directId);
    // Un admin non participant ne voit pas le fil dans sa liste : il n'aurait
    // droit qu'aux métadonnées, jamais à l'aperçu du dernier message.
    expect(admin.map((channel) => channel.id)).not.toContain(directId);
  });

  it('autorise Alice et Bob à lire/écrire, refuse Carol ET l’admin non membre', async () => {
    const sent = await auth(request(app).post(`/api/chat/channels/${directId}/messages`), aliceToken).send({
      body: 'Contenu privé Alice-Bob',
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.message.body).toBe('Contenu privé Alice-Bob');

    const bobRead = await auth(request(app).get(`/api/chat/channels/${directId}/messages`), bobToken);
    expect(bobRead.status, JSON.stringify(bobRead.body)).toBe(200);
    expect(bobRead.body.messages.map((message: any) => message.body)).toContain('Contenu privé Alice-Bob');

    const carolRead = await auth(request(app).get(`/api/chat/channels/${directId}/messages`), carolToken);
    expect(carolRead.status).toBe(403);
    expect(carolRead.body.code).toBe('channel_forbidden');

    const adminRead = await auth(request(app).get(`/api/chat/channels/${directId}/messages`), adminToken);
    expect(adminRead.status).toBe(403);
    expect(adminRead.body.code).toBe('channel_forbidden');

    const carolWrite = await auth(request(app).post(`/api/chat/channels/${directId}/messages`), carolToken)
      .send({ body: 'Intrusion' });
    expect(carolWrite.status).toBe(403);

    const adminWrite = await auth(request(app).post(`/api/chat/channels/${directId}/messages`), adminToken)
      .send({ body: 'Intrusion admin' });
    expect(adminWrite.status).toBe(403);

    // L'événement temps réel reste visible des deux participants uniquement.
    const [event] = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.message'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(1);
    expect(event.visibleUserIds).toEqual(expect.arrayContaining([aliceId, bobId]));
    expect(event.visibleUserIds).not.toContain(adminId);
    expect(event.visibleUserIds).not.toContain(carolId);
  });

  it('expose à l’admin des métadonnées SANS contenu ni aperçu', async () => {
    const forbidden = await auth(request(app).get('/api/admin/chat/directs'), aliceToken);
    expect(forbidden.status).toBe(403);

    const res = await auth(request(app).get('/api/admin/chat/directs'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const direct = (res.body.directs as any[]).find((entry) => entry.channelId === directId);
    expect(direct).toBeTruthy();
    expect(direct.participants.map((participant: any) => participant.id).sort()).toEqual(
      [aliceId, bobId].sort(),
    );
    expect(direct.messageCount).toBe(1);
    expect(direct.lastMessageAt).toBeTruthy();
    expect(direct).not.toHaveProperty('body');
    expect(direct).not.toHaveProperty('lastMessagePreview');
    expect(direct).not.toHaveProperty('preview');

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('Contenu privé Alice-Bob');
  });

  it('compte le non-lu par fil direct, jamais pour l’auteur', async () => {
    const bobBefore = await auth(request(app).get('/api/chat/unread'), bobToken);
    expect(bobBefore.status).toBe(200);
    const bobDirect = bobBefore.body.channels.find((channel: any) => channel.channelId === directId);
    expect(bobDirect.unread).toBe(1);

    const aliceBefore = await auth(request(app).get('/api/chat/unread'), aliceToken);
    expect(aliceBefore.body.channels.find((channel: any) => channel.channelId === directId).unread).toBe(0);

    const read = await auth(request(app).post(`/api/chat/channels/${directId}/read`), bobToken);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.unread).toBe(0);

    const reply = await auth(request(app).post(`/api/chat/channels/${directId}/messages`), bobToken).send({
      body: 'Réponse privée Bob-Alice',
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);

    const bobAfter = await auth(request(app).get('/api/chat/unread'), bobToken);
    expect(bobAfter.body.channels.find((channel: any) => channel.channelId === directId).unread).toBe(0);
    const aliceAfter = await auth(request(app).get('/api/chat/unread'), aliceToken);
    expect(aliceAfter.body.channels.find((channel: any) => channel.channelId === directId).unread).toBe(1);
  });

  it('garde le fil privé même face à un second direct distinct', async () => {
    const carolDm = await postDm(carolToken, bobId);
    expect(carolDm.status, JSON.stringify(carolDm.body)).toBe(201);
    expect(carolDm.body.channel.id).not.toBe(directId);

    const aliceRead = await auth(
      request(app).get(`/api/chat/channels/${carolDm.body.channel.id}/messages`),
      aliceToken,
    );
    expect(aliceRead.status).toBe(403);
  });
});

describe('V2 Lot 4 — canaux de travail custom (admin)', () => {
  it('l’admin crée un canal avec des membres explicites ; le non-membre est refusé', async () => {
    const created = await auth(request(app).post('/api/admin/chat/channels')).send({
      name: 'Partenariats Suisse',
      memberIds: [aliceId, bobId],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.channel.kind).toBe('custom');
    customId = created.body.channel.id;

    const alice = await channelsOf(aliceToken);
    const bob = await channelsOf(bobToken);
    const carol = await channelsOf(carolToken);
    expect(alice.find((channel) => channel.id === customId)?.name).toBe('Partenariats Suisse');
    expect(bob.map((channel) => channel.id)).toContain(customId);
    expect(carol.map((channel) => channel.id)).not.toContain(customId);

    const carolRead = await auth(request(app).get(`/api/chat/channels/${customId}/messages`), carolToken);
    expect(carolRead.status).toBe(403);
    const carolWrite = await auth(request(app).post(`/api/chat/channels/${customId}/messages`), carolToken)
      .send({ body: 'Je ne suis pas membre' });
    expect(carolWrite.status).toBe(403);

    // L'admin non listé administre le canal custom : il peut le lire.
    const adminRead = await auth(request(app).get(`/api/chat/channels/${customId}/messages`));
    expect(adminRead.status).toBe(200);
  });

  it('ajoute/retire des membres via PUT, avec effet immédiat sur l’accès', async () => {
    const updated = await auth(request(app).put(`/api/admin/chat/channels/${customId}/members`)).send({
      memberIds: [aliceId, carolId],
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.members.map((member: any) => member.id)).toEqual(
      expect.arrayContaining([aliceId, carolId, adminId]),
    );

    const bobRead = await auth(request(app).get(`/api/chat/channels/${customId}/messages`), bobToken);
    expect(bobRead.status).toBe(403);
    const carolRead = await auth(request(app).get(`/api/chat/channels/${customId}/messages`), carolToken);
    expect(carolRead.status).toBe(200);
    const carolChannels = await channelsOf(carolToken);
    expect(carolChannels.map((channel) => channel.id)).toContain(customId);
  });

  it('refuse un membre inconnu ou désactivé', async () => {
    const res = await auth(request(app).post('/api/admin/chat/channels')).send({
      name: 'Canal invalide',
      memberIds: [inactiveId],
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_members');
  });

  it('renomme puis archive : disparition de la liste, historique toujours lisible', async () => {
    const renamed = await auth(request(app).patch(`/api/admin/chat/channels/${customId}`)).send({
      name: 'Partenariats Romandie',
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.channel.name).toBe('Partenariats Romandie');

    const archived = await auth(request(app).patch(`/api/admin/chat/channels/${customId}`)).send({
      archived: true,
    });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect(archived.body.channel.isArchived).toBe(true);

    const aliceChannels = await channelsOf(aliceToken);
    expect(aliceChannels.map((channel) => channel.id)).not.toContain(customId);

    // L'historique reste lisible par un membre (choix documenté), mais plus
    // aucune écriture n'est acceptée.
    const read = await auth(request(app).get(`/api/chat/channels/${customId}/messages`), aliceToken);
    expect(read.status).toBe(200);
    const write = await auth(request(app).post(`/api/chat/channels/${customId}/messages`), aliceToken)
      .send({ body: 'Message dans un canal archivé' });
    expect(write.status).toBe(409);
    expect(write.body.code).toBe('channel_archived');

    // L'archivage est réversible : le canal réapparaît dans la liste.
    const restored = await auth(request(app).patch(`/api/admin/chat/channels/${customId}`)).send({
      archived: false,
    });
    expect(restored.status).toBe(200);
    const visibleAgain = await channelsOf(aliceToken);
    expect(visibleAgain.map((channel) => channel.id)).toContain(customId);
  });

  it('interdit à un agent de créer, renommer, archiver ou repeupler', async () => {
    const create = await auth(request(app).post('/api/admin/chat/channels'), aliceToken).send({
      name: 'Canal pirate',
      memberIds: [bobId],
    });
    expect(create.status).toBe(403);

    const rename = await auth(request(app).patch(`/api/admin/chat/channels/${customId}`), aliceToken).send({
      name: 'Renommé par un agent',
    });
    expect(rename.status).toBe(403);

    const archive = await auth(request(app).patch(`/api/admin/chat/channels/${customId}`), aliceToken).send({
      archived: true,
    });
    expect(archive.status).toBe(403);

    const members = await auth(
      request(app).put(`/api/admin/chat/channels/${customId}/members`),
      aliceToken,
    ).send({ memberIds: [carolId] });
    expect(members.status).toBe(403);
  });
});

describe('V2 Lot 4 — règles historiques inchangées', () => {
  it('general reste ouvert à tous, team à l’équipe + admins, admin aux admins', async () => {
    const alice = await channelsOf(aliceToken);
    const slugs = alice.map((channel) => channel.slug);
    expect(slugs).toContain('general');
    expect(slugs).toContain(`team-${teamA}`);
    expect(slugs).not.toContain(`team-${teamB}`);
    expect(slugs).not.toContain('admin');

    const general = await auth(request(app).get(`/api/chat/channels/${generalId}/messages`), carolToken);
    expect(general.status).toBe(200);

    const foreignTeam = await auth(
      request(app).get(`/api/chat/channels/${teamAChannelId}/messages`),
      carolToken,
    );
    expect(foreignTeam.status).toBe(403);

    const adminChannel = await auth(
      request(app).get(`/api/chat/channels/${adminChannelId}/messages`),
      aliceToken,
    );
    expect(adminChannel.status).toBe(403);

    const adminOk = await auth(request(app).get(`/api/chat/channels/${adminChannelId}/messages`));
    expect(adminOk.status).toBe(200);
  });

  it('conserve la pagination et la validation des messages du canal général', async () => {
    const sent = await auth(request(app).post(`/api/chat/channels/${generalId}/messages`), carolToken).send({
      body: '  Message général Lot 4  ',
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.message.body).toBe('Message général Lot 4');

    const empty = await auth(request(app).post(`/api/chat/channels/${generalId}/messages`), carolToken).send({
      body: '   ',
    });
    expect(empty.status).toBe(400);
  });
});
