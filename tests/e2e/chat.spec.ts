import { PGlite } from '@electric-sql/pglite';
import { and, eq } from 'drizzle-orm';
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

async function channelsOf(token: string, query = '') {
  const res = await auth(request(app).get(`/api/chat/channels${query}`), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.channels as Array<{
    id: number;
    slug: string;
    name: string;
    kind: string;
    isArchived: boolean;
    unread: number;
    lastMessagePreview: string | null;
    members: Array<{ id: number; name: string; role: string }>;
    prefs: {
      pinned: boolean;
      muted: boolean;
      archived: boolean;
      pinnedAt: string | null;
      mutedAt: string | null;
      archivedAt: string | null;
    };
  }>;
}

let userSeq = 0;

/** Crée un compte isolé : chaque test Lot 1 a ses propres utilisateurs. */
async function createUser(
  prefix: string,
  role = 'agent',
  teamId: number | null = null,
): Promise<{ id: number; token: string; email: string; name: string }> {
  userSeq += 1;
  const name = `${prefix} ${userSeq}`;
  const email = `${prefix.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now()}-${userSeq}@test.ch`;
  const id = await insertUser(name, email, role, teamId);
  return { id, token: await login(email), email, name };
}

/** Crée un canal custom appartenant à l'admin du harnais (adminId). */
async function createCustomChannel(name: string, memberIds: number[]): Promise<number> {
  const created = await auth(request(app).post('/api/admin/chat/channels'), adminToken).send({
    name,
    memberIds,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.channel.id as number;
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

/**
 * Lot 1 — préférences personnelles, retrait par type de canal, non-lu manuel.
 *
 * Tous les cas créent leurs propres comptes et canaux : aucune dépendance à
 * l'ordre des tests ni aux compteurs de non-lu des parcours P2.1 ci-dessus.
 */
describe('Chat Lot 1 — préférences et retrait', () => {
  const prefsOf = async (token: string, channelId: number, includeArchived = false) => {
    const channels = await channelsOf(
      token,
      includeArchived ? '?includeArchived=true' : '',
    );
    return channels.find((channel) => channel.id === channelId);
  };

  it('valide les préférences, rend les épinglés en tête et masque les archivés', async () => {
    const user = await createUser('Prefs User', 'agent', teamA);
    const channels = await channelsOf(user.token);
    const general = channels.find((channel) => channel.slug === 'general')!;
    const teamChannel = channels.find((channel) => channel.slug === `team-${teamA}`)!;
    expect(general).toBeTruthy();
    expect(teamChannel).toBeTruthy();

    const empty = await auth(
      request(app).patch(`/api/chat/channels/${general.id}/prefs`),
      user.token,
    ).send({});
    expect(empty.status, JSON.stringify(empty.body)).toBe(400);
    expect(empty.body.code).toBe('invalid_prefs');

    const nonBoolean = await auth(
      request(app).patch(`/api/chat/channels/${general.id}/prefs`),
      user.token,
    ).send({ pinned: 'yes' });
    expect(nonBoolean.status, JSON.stringify(nonBoolean.body)).toBe(400);
    expect(nonBoolean.body.code).toBe('invalid_prefs');

    // Épingler le canal d'équipe : il passe devant `general`.
    const pinned = await auth(
      request(app).patch(`/api/chat/channels/${teamChannel.id}/prefs`),
      user.token,
    ).send({ pinned: true, muted: true });
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
    expect(pinned.body.prefs).toMatchObject({ pinned: true, muted: true, archived: false });

    const ordered = await channelsOf(user.token);
    expect(ordered[0].id).toBe(teamChannel.id);
    expect(ordered[0].prefs.pinned).toBe(true);

    // Archiver masque le canal par défaut, `includeArchived=true` le rend.
    const archived = await auth(
      request(app).patch(`/api/chat/channels/${general.id}/prefs`),
      user.token,
    ).send({ archived: true });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect(archived.body.prefs.archived).toBe(true);

    expect((await channelsOf(user.token)).some((channel) => channel.id === general.id)).toBe(false);
    const withArchived = await prefsOf(user.token, general.id, true);
    expect(withArchived).toBeTruthy();
    expect(withArchived!.prefs.archived).toBe(true);

    // Remettre à zéro reste possible : aucune préférence n'est définitive.
    const restored = await auth(
      request(app).patch(`/api/chat/channels/${general.id}/prefs`),
      user.token,
    ).send({ archived: false, pinned: false, muted: false });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.prefs).toMatchObject({ pinned: false, muted: false, archived: false });
  });

  it('sort les canaux en sourdine du résumé non-lu sans les cacher', async () => {
    const a = await createUser('Mute Alice');
    const b = await createUser('Mute Bob');
    const channelId = await createCustomChannel('Fil sourdine', [a.id, b.id]);

    const sent = await auth(
      request(app).post(`/api/chat/channels/${channelId}/messages`),
      b.token,
    ).send({ body: 'Message à mettre en sourdine' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);

    const beforeMute = await auth(request(app).get('/api/chat/unread'), a.token);
    expect(beforeMute.status, JSON.stringify(beforeMute.body)).toBe(200);
    expect(
      beforeMute.body.channels.some((channel: { channelId: number }) => channel.channelId === channelId),
    ).toBe(true);
    expect(beforeMute.body.total).toBeGreaterThanOrEqual(1);

    const muted = await auth(
      request(app).patch(`/api/chat/channels/${channelId}/prefs`),
      a.token,
    ).send({ muted: true });
    expect(muted.status, JSON.stringify(muted.body)).toBe(200);

    const afterMute = await auth(request(app).get('/api/chat/unread'), a.token);
    expect(afterMute.status, JSON.stringify(afterMute.body)).toBe(200);
    expect(
      afterMute.body.channels.some((channel: { channelId: number }) => channel.channelId === channelId),
    ).toBe(false);
    expect(afterMute.body.total).toBe(0);

    // Le canal reste visible avec son compteur : seul le badge est filtré.
    const listed = await prefsOf(a.token, channelId);
    expect(listed).toBeTruthy();
    expect(listed!.unread).toBe(1);
  });

  it('recalcule le non-lu manuel juste avant le dernier message', async () => {
    const a = await createUser('Unread Alice');
    const b = await createUser('Unread Bob');
    const channelId = await createCustomChannel('Fil non-lu', [a.id, b.id]);

    const sent = await auth(
      request(app).post(`/api/chat/channels/${channelId}/messages`),
      b.token,
    ).send({ body: 'Dernier message du fil' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);

    const read = await auth(
      request(app).post(`/api/chat/channels/${channelId}/read`),
      a.token,
    );
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.unread).toBe(0);

    const unread = await auth(
      request(app).post(`/api/chat/channels/${channelId}/unread`),
      a.token,
    );
    expect(unread.status, JSON.stringify(unread.body)).toBe(200);
    expect(unread.body).toMatchObject({ channelId, unread: 1 });
    expect(typeof unread.body.lastReadAt).toBe('string');

    const listed = await prefsOf(a.token, channelId);
    expect(listed!.unread).toBe(1);
  });

  it('retire immédiatement un membre d’un canal custom non vide', async () => {
    const a = await createUser('Custom Leave Alice');
    const b = await createUser('Custom Leave Bob');
    const channelId = await createCustomChannel('Fil quittable', [a.id, b.id]);

    const left = await auth(
      request(app).post(`/api/chat/channels/${channelId}/leave`),
      a.token,
    );
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    expect(left.body).toMatchObject({
      channelId,
      kind: 'custom',
      left: true,
      channelArchived: false,
    });

    expect((await channelsOf(a.token)).some((channel) => channel.id === channelId)).toBe(false);
    expect((await channelsOf(b.token)).some((channel) => channel.id === channelId)).toBe(true);

    // Le canal n'est pas archivé pour les membres restants.
    const stillWritable = await auth(
      request(app).post(`/api/chat/channels/${channelId}/messages`),
      b.token,
    ).send({ body: 'Toujours actif après un départ' });
    expect(stillWritable.status, JSON.stringify(stillWritable.body)).toBe(201);
  });

  it('archive le canal custom quand le dernier membre le quitte (audit + notification admin)', async () => {
    const last = await createUser('Dernier Membre');
    const channelId = await createCustomChannel('Fil dernier membre', [last.id]);

    const left = await auth(
      request(app).post(`/api/chat/channels/${channelId}/leave`),
      last.token,
    );
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    expect(left.body).toMatchObject({ channelId, kind: 'custom', left: true, channelArchived: true });

    // Trace d'audit dédiée au départ du dernier membre.
    const auditRows = await db
      .select({ action: schema.auditLog.action, after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'chat_channel'),
          eq(schema.auditLog.entityId, channelId),
          eq(schema.auditLog.action, 'leave_last_member'),
        ),
      );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0].after).toMatchObject({ left: true, channelArchived: true });

    // Les admins sont notifiés et retrouvent le canal dans « Canaux archivés ».
    const notifications = await auth(
      request(app).get('/api/notifications?unread=1'),
      adminToken,
    );
    expect(notifications.status, JSON.stringify(notifications.body)).toBe(200);
    expect(
      notifications.body.notifications.find(
        (item: { kind: string; title: string }) =>
          item.kind === 'chat.channel_archived' && item.title.includes('Fil dernier membre'),
      ),
    ).toBeTruthy();

    const archivedList = await auth(
      request(app).get('/api/admin/chat/channels/archived'),
      adminToken,
    );
    expect(archivedList.status, JSON.stringify(archivedList.body)).toBe(200);
    expect(
      archivedList.body.channels.some((channel: { id: number }) => channel.id === channelId),
    ).toBe(true);

    // Le canal archivé refuse les nouvelles écritures.
    const refused = await auth(
      request(app).post(`/api/chat/channels/${channelId}/messages`),
      adminToken,
    ).send({ body: 'Écriture interdite' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('channel_archived');
  });

  it('renvoie CHANNEL_NOT_LEAVABLE pour general, team et admin', async () => {
    const user = await createUser('Non Leavable', 'agent', teamA);
    const channels = await channelsOf(user.token);
    const general = channels.find((channel) => channel.slug === 'general')!;
    const teamChannel = channels.find((channel) => channel.slug === `team-${teamA}`)!;

    for (const channelId of [general.id, teamChannel.id]) {
      const res = await auth(
        request(app).post(`/api/chat/channels/${channelId}/leave`),
        user.token,
      );
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body.code).toBe('CHANNEL_NOT_LEAVABLE');
    }

    const adminLeave = await auth(
      request(app).post(`/api/chat/channels/${adminChannelId}/leave`),
      adminToken,
    );
    expect(adminLeave.status, JSON.stringify(adminLeave.body)).toBe(400);
    expect(adminLeave.body.code).toBe('CHANNEL_NOT_LEAVABLE');
  });

  it('masque un message direct pour soi, puis le fait réapparaître au message ou à la réouverture', async () => {
    const a = await createUser('DM Alice');
    const b = await createUser('DM Bob');

    const opened = await auth(request(app).post('/api/chat/direct'), a.token).send({
      userId: b.id,
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const channelId = opened.body.channel.id as number;
    expect(opened.body.channel.kind).toBe('direct');

    const hidden = await auth(
      request(app).post(`/api/chat/channels/${channelId}/leave`),
      a.token,
    );
    expect(hidden.status, JSON.stringify(hidden.body)).toBe(200);
    expect(hidden.body).toMatchObject({
      channelId,
      kind: 'direct',
      left: true,
      hidden: true,
      resurfacePolicy: 'new_message_or_reopen',
    });

    // Alice ne le voit plus par défaut ; Bob le voit toujours.
    expect((await channelsOf(a.token)).some((channel) => channel.id === channelId)).toBe(false);
    expect((await channelsOf(b.token)).some((channel) => channel.id === channelId)).toBe(true);
    const archivedView = await prefsOf(a.token, channelId, true);
    expect(archivedView).toBeTruthy();
    expect(archivedView!.prefs.archived).toBe(true);

    // Réouverture explicite via POST /api/chat/direct.
    const reopened = await auth(request(app).post('/api/chat/direct'), a.token).send({
      userId: b.id,
    });
    expect(reopened.status, JSON.stringify(reopened.body)).toBe(201);
    expect(reopened.body.channel.id).toBe(channelId);
    expect((await channelsOf(a.token)).some((channel) => channel.id === channelId)).toBe(true);

    // Re-masquage puis nouveau message : le fil revient tout seul.
    const hiddenAgain = await auth(
      request(app).post(`/api/chat/channels/${channelId}/leave`),
      a.token,
    );
    expect(hiddenAgain.status, JSON.stringify(hiddenAgain.body)).toBe(200);
    expect((await channelsOf(a.token)).some((channel) => channel.id === channelId)).toBe(false);

    const sent = await auth(
      request(app).post(`/api/chat/channels/${channelId}/messages`),
      b.token,
    ).send({ body: 'Je relance la conversation' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);

    expect((await channelsOf(a.token)).some((channel) => channel.id === channelId)).toBe(true);
  });

  it('annule seulement sa propre demande de retrait legacy en attente', async () => {
    const member = await createUser('Legacy Cancel');
    const peer = await createUser('Legacy Peer');
    const channelId = await createCustomChannel('Fil legacy annulable', [member.id, peer.id]);

    const requested = await auth(
      request(app).post(`/api/chat/channels/${channelId}/leave-request`),
      member.token,
    );
    expect(requested.status, JSON.stringify(requested.body)).toBe(201);
    expect(requested.body.request).toMatchObject({ channelId, status: 'pending' });

    const cancel = await auth(
      request(app).delete(`/api/chat/channels/${channelId}/leave-request`),
      member.token,
    );
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    expect(cancel.body).toMatchObject({ channelId, cancelled: true });

    // La demande a disparu de la file admin du créateur.
    const requests = await auth(
      request(app).get('/api/admin/chat/leave-requests'),
      adminToken,
    );
    expect(requests.status, JSON.stringify(requests.body)).toBe(200);
    expect(
      requests.body.requests.some((request: { channelId: number }) => request.channelId === channelId),
    ).toBe(false);

    // Une seconde annulation ne trouve plus rien : code stable.
    const again = await auth(
      request(app).delete(`/api/chat/channels/${channelId}/leave-request`),
      member.token,
    );
    expect(again.status).toBe(404);
    expect(again.body.code).toBe('leave_request_not_found');
  });
});

