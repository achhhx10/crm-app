import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * P2.1 — parcours E2E du CHAT INTERNE sur l'application Express réelle et une
 * base PGlite migrée. Pas de navigateur : le harnais E2E du projet exerce les
 * routes que l'écran `/chat` appelle, dans l'ordre où il les appelle.
 *
 * Le parcours couvre exactement ce que l'interface promet :
 *   liste des canaux filtrée par périmètre → envoi avec mention → badge non-lu
 *   du destinataire → lecture qui remet le badge à zéro → pagination par
 *   curseur → refus d'un canal d'une autre équipe et des corps invalides.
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

const PASSWORD = 'chat-e2e-password';

let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let aliceId = 0;
let bobId = 0;
let carolId = 0;

let adminToken = '';
let aliceToken = '';
let bobToken = '';
let carolToken = '';

let teamA = 0;
let teamB = 0;

let generalChannelId = 0;
let adminChannelId = 0;
let teamAChannelId = 0;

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
  return res.body.channels as Array<{
    id: number;
    slug: string;
    name: string;
    kind: string;
    unread: number;
    lastMessagePreview: string | null;
    members: Array<{ id: number; name: string; role: string }>;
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

  const [a] = await db.insert(schema.teams).values({ name: 'Équipe Vente' }).returning();
  const [b] = await db.insert(schema.teams).values({ name: 'Équipe Support' }).returning();
  teamA = a.id;
  teamB = b.id;

  adminId = await insertUser('Admin Chat E2E', 'admin-chat-e2e@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Vente', 'alice-chat-e2e@test.ch', 'agent', teamA);
  // Bob n'a pas `users.team_id` : son accès passe par `team_members`. Le chat
  // doit le compter comme membre du canal d'équipe et comme cible de mention.
  bobId = await insertUser('Bob Vente', 'bob-chat-e2e@test.ch', 'agent', null);
  carolId = await insertUser('Carol Support', 'carol-chat-e2e@test.ch', 'agent', teamB);

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-chat-e2e@test.ch');
  aliceToken = await login('alice-chat-e2e@test.ch');
  bobToken = await login('bob-chat-e2e@test.ch');
  carolToken = await login('carol-chat-e2e@test.ch');

  // Premier chargement : la création paresseuse des canaux d'équipe et admin
  // doit avoir eu lieu avant de figer les identifiants.
  const adminChannels = await channelsOf(adminToken);
  const aliceChannels = await channelsOf(aliceToken);
  const carolChannels = await channelsOf(carolToken);

  generalChannelId = aliceChannels.find((channel) => channel.slug === 'general')!.id;
  teamAChannelId = aliceChannels.find((channel) => channel.slug === `team-${teamA}`)!.id;
  adminChannelId = adminChannels.find((channel) => channel.slug === 'admin')!.id;

  expect(adminChannels.some((channel) => channel.slug === `team-${teamB}`)).toBe(true);
  expect(carolChannels.some((channel) => channel.id === teamAChannelId)).toBe(false);
  expect(adminId).toBeGreaterThan(0);
});

afterAll(async () => {
  await pg?.close();
});

describe('P2.1 chat — périmètre affiché par la liste des canaux', () => {
  it('ne montre à un agent que le général et son équipe', async () => {
    const aliceChannels = await channelsOf(aliceToken);
    const carolChannels = await channelsOf(carolToken);
    const adminChannels = await channelsOf(adminToken);

    expect(aliceChannels.map((channel) => channel.slug)).toEqual(['general', `team-${teamA}`]);
    expect(carolChannels.map((channel) => channel.slug)).toEqual(['general', `team-${teamB}`]);
    expect(aliceChannels.some((channel) => channel.slug === 'admin')).toBe(false);
    expect(adminChannels.map((channel) => channel.slug)).toEqual(
      expect.arrayContaining(['general', 'admin', `team-${teamA}`, `team-${teamB}`]),
    );
  });

  it('fournit les membres réels du canal pour l’autocomplétion @', async () => {
    const channels = await channelsOf(aliceToken);
    const teamChannel = channels.find((channel) => channel.id === teamAChannelId)!;

    const memberIds = teamChannel.members.map((member) => member.id);
    expect(memberIds).toEqual(expect.arrayContaining([aliceId, bobId, adminId]));
    expect(memberIds).not.toContain(carolId);
    expect(teamChannel.members.find((member) => member.id === bobId)?.name).toBe('Bob Vente');
  });
});

describe('P2.1 chat — parcours d’envoi, mention et badge', () => {
  it('envoie, prévient le destinataire, puis remet le badge à zéro à la lecture', async () => {
    const body = 'Bonjour @Bob Vente, peux-tu vérifier le dossier ?';

    // 1. L'agent écrit dans le canal de son équipe, avec la mention résolue par
    //    le composeur à partir du texte.
    const sent = await auth(
      request(app).post(`/api/chat/channels/${teamAChannelId}/messages`),
      aliceToken,
    ).send({ body, mentions: [bobId] });

    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.message).toMatchObject({
      channelId: teamAChannelId,
      authorId: aliceId,
      authorName: 'Alice Vente',
      body,
      mentions: [bobId],
    });
    expect(typeof sent.body.message.id).toBe('number');
    expect(sent.body.message.createdAt).toBeTruthy();

    // 2. Le badge du destinataire vient du serveur, et seulement pour ce canal.
    const bobChannels = await channelsOf(bobToken);
    const bobTeamChannel = bobChannels.find((channel) => channel.id === teamAChannelId)!;
    expect(bobTeamChannel.unread).toBe(1);
    expect(bobTeamChannel.lastMessagePreview).toBe(body);
    expect(bobChannels.find((channel) => channel.id === generalChannelId)?.unread).toBe(0);

    const bobUnread = await auth(request(app).get('/api/chat/unread'), bobToken);
    expect(bobUnread.status, JSON.stringify(bobUnread.body)).toBe(200);
    expect(bobUnread.body.total).toBe(1);
    expect(
      bobUnread.body.channels.find(
        (channel: { channelId: number }) => channel.channelId === teamAChannelId,
      ),
    ).toMatchObject({ channelId: teamAChannelId, slug: `team-${teamA}`, unread: 1 });

    // 3. Le fil relu par Bob porte bien le nom de l'auteur et le corps intact.
    const bobMessages = await auth(
      request(app).get(`/api/chat/channels/${teamAChannelId}/messages?limit=50`),
      bobToken,
    );
    expect(bobMessages.status, JSON.stringify(bobMessages.body)).toBe(200);
    expect(bobMessages.body.messages.at(-1)).toMatchObject({
      id: sent.body.message.id,
      authorName: 'Alice Vente',
      body,
      mentions: [bobId],
    });

    // 4. La notification de mention pointe directement vers le bon canal.
    const notifications = await auth(request(app).get('/api/notifications?unread=1'), bobToken);
    expect(notifications.status, JSON.stringify(notifications.body)).toBe(200);
    const mention = notifications.body.notifications.find(
      (item: { kind: string }) => item.kind === 'chat.mention',
    );
    expect(mention).toMatchObject({
      title: 'Alice Vente vous a mentionné dans #Équipe Vente',
      body,
      link: `/chat?channel=${teamAChannelId}`,
    });

    // 5. Ouvrir le canal = POST /read : le badge retombe à zéro.
    const read = await auth(
      request(app).post(`/api/chat/channels/${teamAChannelId}/read`),
      bobToken,
    );
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body).toMatchObject({ channelId: teamAChannelId, unread: 0 });

    const bobUnreadAfter = await auth(request(app).get('/api/chat/unread'), bobToken);
    expect(bobUnreadAfter.body.total).toBe(0);

    // L'auteur ne se compte pas lui-même comme non lu.
    const aliceChannels = await channelsOf(aliceToken);
    expect(aliceChannels.find((channel) => channel.id === teamAChannelId)?.unread).toBe(0);
  });
});

describe('P2.1 chat — mentions et corps validés côté serveur', () => {
  it('refuse une mention d’une personne hors du canal sans insérer de message', async () => {
    const before = await auth(
      request(app).get(`/api/chat/channels/${teamAChannelId}/messages?limit=100`),
      aliceToken,
    );
    const beforeIds = before.body.messages.map((message: { id: number }) => message.id);

    const forbidden = await auth(
      request(app).post(`/api/chat/channels/${teamAChannelId}/messages`),
      aliceToken,
    ).send({ body: 'Coucou @Carol Support', mentions: [carolId] });

    expect(forbidden.status, JSON.stringify(forbidden.body)).toBe(400);
    expect(forbidden.body.code).toBe('mention_not_member');

    const after = await auth(
      request(app).get(`/api/chat/channels/${teamAChannelId}/messages?limit=100`),
      aliceToken,
    );
    expect(after.body.messages.map((message: { id: number }) => message.id)).toEqual(beforeIds);
  });

  it('refuse un corps vide, trop long ou non textuel', async () => {
    const blank = await auth(
      request(app).post(`/api/chat/channels/${teamAChannelId}/messages`),
      aliceToken,
    ).send({ body: '   ' });
    expect(blank.status).toBe(400);
    expect(blank.body.code).toBe('invalid_body');

    const tooLong = await auth(
      request(app).post(`/api/chat/channels/${teamAChannelId}/messages`),
      aliceToken,
    ).send({ body: 'x'.repeat(2001) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe('invalid_body');

    const notText = await auth(
      request(app).post(`/api/chat/channels/${teamAChannelId}/messages`),
      aliceToken,
    ).send({ body: 42 });
    expect(notText.status).toBe(400);
    expect(notText.body.code).toBe('invalid_body');
  });
});

describe('P2.1 chat — accès direct et pagination', () => {
  it('refuse un canal d’une autre équipe et distingue inconnu de interdit', async () => {
    const forbiddenRead = await auth(
      request(app).get(`/api/chat/channels/${teamAChannelId}/messages`),
      carolToken,
    );
    expect(forbiddenRead.status).toBe(403);
    expect(forbiddenRead.body.code).toBe('channel_forbidden');

    const forbiddenWrite = await auth(
      request(app).post(`/api/chat/channels/${teamAChannelId}/messages`),
      carolToken,
    ).send({ body: 'Je ne devrais pas passer' });
    expect(forbiddenWrite.status).toBe(403);

    const forbiddenAdmin = await auth(
      request(app).get(`/api/chat/channels/${adminChannelId}/messages`),
      aliceToken,
    );
    expect(forbiddenAdmin.status).toBe(403);

    const unknown = await auth(request(app).get('/api/chat/channels/999999/messages'), adminToken);
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('channel_not_found');

    // L'admin est le seul à pouvoir lire le canal d'administration.
    const adminRead = await auth(
      request(app).get(`/api/chat/channels/${adminChannelId}/messages`),
      adminToken,
    );
    expect(adminRead.status).toBe(200);
  });

  it('pagine par curseur `before` et borne la taille de page', async () => {
    const bodies = ['Premier message admin', 'Deuxième message admin', 'Troisième message admin'];
    for (const body of bodies) {
      const res = await auth(
        request(app).post(`/api/chat/channels/${adminChannelId}/messages`),
        adminToken,
      ).send({ body });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }

    const page = await auth(
      request(app).get(`/api/chat/channels/${adminChannelId}/messages?limit=2`),
      adminToken,
    );
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    expect(page.body.messages.map((message: { body: string }) => message.body)).toEqual(
      bodies.slice(1),
    );
    expect(page.body.hasMore).toBe(true);

    const older = await auth(
      request(app).get(
        `/api/chat/channels/${adminChannelId}/messages?limit=2&before=${page.body.messages[0].id}`,
      ),
      adminToken,
    );
    expect(older.status, JSON.stringify(older.body)).toBe(200);
    expect(older.body.messages.map((message: { body: string }) => message.body)).toEqual([
      bodies[0],
    ]);
    expect(older.body.hasMore).toBe(false);

    const tooLarge = await auth(
      request(app).get(`/api/chat/channels/${adminChannelId}/messages?limit=101`),
      adminToken,
    );
    expect(tooLarge.status).toBe(400);
    expect(tooLarge.body.code).toBe('invalid_query');
  });
});

describe('Chat — demandes de retrait et archivage admin', () => {
  it('l’agent reste membre jusqu’à la décision de l’admin créateur', async () => {
    const created = await auth(
      request(app).post('/api/admin/chat/channels'),
      adminToken,
    ).send({ name: 'Fil retrait', memberIds: [aliceId, bobId] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const channelId = created.body.channel.id;

    const sent = await auth(
      request(app).post(`/api/chat/channels/${channelId}/messages`),
      bobToken,
    ).send({ body: 'Message conservé après retrait' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);

    const requested = await auth(
      request(app).post(`/api/chat/channels/${channelId}/leave-request`),
      aliceToken,
    );
    expect(requested.status, JSON.stringify(requested.body)).toBe(201);

    // L'agent est TOUJOURS membre : la demande ne le retire pas.
    const beforeDecision = await channelsOf(aliceToken);
    expect(beforeDecision.some((channel) => channel.id === channelId)).toBe(true);

    // Un autre admin ne voit pas la demande et ne peut pas décider.
    const otherAdminEmail = 'other-chat-admin@test.ch';
    const otherAdminId = await insertUser('Autre Admin Chat', otherAdminEmail, 'admin', null);
    expect(otherAdminId).toBeGreaterThan(0);
    const otherAdminToken = await login(otherAdminEmail);
    const otherRequests = await auth(
      request(app).get('/api/admin/chat/leave-requests'),
      otherAdminToken,
    );
    expect(otherRequests.status).toBe(200);
    expect(otherRequests.body.requests).toHaveLength(0);

    const creatorRequests = await auth(
      request(app).get('/api/admin/chat/leave-requests'),
      adminToken,
    );
    expect(creatorRequests.status).toBe(200);
    expect(creatorRequests.body.requests).toEqual([
      expect.objectContaining({ channelId, userId: aliceId, channelName: 'Fil retrait' }),
    ]);

    const forbidden = await auth(
      request(app).post(`/api/admin/chat/leave-requests/${creatorRequests.body.requests[0].id}/approve`),
      otherAdminToken,
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('not_channel_owner');

    const approved = await auth(
      request(app).post(`/api/admin/chat/leave-requests/${creatorRequests.body.requests[0].id}/approve`),
      adminToken,
    );
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.status).toBe('approved');

    const afterDecision = await channelsOf(aliceToken);
    expect(afterDecision.some((channel) => channel.id === channelId)).toBe(false);

    // L'historique du fil reste lisible par l'admin.
    const history = await auth(
      request(app).get(`/api/chat/channels/${channelId}/messages`),
      adminToken,
    );
    expect(history.status).toBe(200);
    expect(history.body.messages.map((message: { body: string }) => message.body))
      .toContain('Message conservé après retrait');
  });
});
