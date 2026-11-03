import { PGlite } from '@electric-sql/pglite';
import { and, desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import {
  purgeOrphanChatAttachments,
  purgeStaleChatDrafts,
  purgeStaleChatReports,
} from '../../server/services/chatMaintenance.js';
import { resetChatStorage, type ChatStorage } from '../../server/services/chatStorage.js';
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

// Signatures binaires minimales : le serveur décide du format par magic bytes,
// jamais par le Content-Type ni l'extension fournis par le client.
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from([0x00, 0x00, 0x00, 0x0d]),
  Buffer.from('fake-png-payload'),
]);
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('fake-jpeg-payload'),
]);
const WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('fake-webp-payload'),
]);
const GIF = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.from([0x01, 0x00])]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const HTML = Buffer.from('<!doctype html><script>alert(1)</script>');
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n', 'ascii'), Buffer.from('fake-pdf-payload')]);
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('fake-zip-payload')]);

function postMessage(token: string, channelId: number, payload: Record<string, unknown>) {
  return auth(request(app).post(`/api/chat/channels/${channelId}/messages`), token).send(payload);
}

async function postMessageOk(
  token: string,
  channelId: number,
  payload: Record<string, unknown>,
) {
  const res = await postMessage(token, channelId, payload);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.message as {
    id: number;
    channelId: number;
    parentMessageId: number | null;
    body: string;
    replyCount: number;
    lastReplyAt: string | null;
    reactions: Array<{ reaction: string; count: number; reactedByMe: boolean }>;
    attachments: Array<{ id: number; filename: string; mime: string; size: number }>;
  };
}

function channelMessages(token: string, channelId: number, query = '?limit=100') {
  return auth(
    request(app).get(`/api/chat/channels/${channelId}/messages${query}`),
    token,
  );
}

async function channelMessagesOk(token: string, channelId: number, query = '?limit=100') {
  const res = await channelMessages(token, channelId, query);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.messages as Array<{
    id: number;
    parentMessageId: number | null;
    body: string;
    deletedAt: string | null;
    replyCount: number;
    lastReplyAt: string | null;
    threadUnread: number;
    bookmarked: boolean;
    reactions: Array<{ reaction: string; count: number; reactedByMe: boolean }>;
    attachments: Array<{ id: number; filename: string; mime: string; size: number }>;
  }>;
}

function threadOf(token: string, messageId: number, query = '') {
  return auth(request(app).get(`/api/chat/messages/${messageId}/replies${query}`), token);
}

function postReaction(token: string, messageId: number, reaction: unknown) {
  return auth(
    request(app).post(`/api/chat/messages/${messageId}/reactions`),
    token,
  ).send({ reaction });
}

function uploadImage(
  token: string,
  channelId: number,
  data: Buffer,
  filename = 'image.png',
  contentType = 'image/png',
) {
  return auth(
    request(app).post(`/api/chat/channels/${channelId}/attachments`),
    token,
  ).attach('file', data, { filename, contentType });
}

async function uploadImageOk(
  token: string,
  channelId: number,
  data: Buffer,
  filename?: string,
  contentType?: string,
) {
  const res = await uploadImage(token, channelId, data, filename, contentType);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.attachment as {
    id: number;
    filename: string;
    mime: string;
    size: number;
  };
}

async function unreadTotal(token: string): Promise<number> {
  const res = await auth(request(app).get('/api/chat/unread'), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.total as number;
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
    // Depuis le Lot 2, un corps vide est un `body_required` : il n'est accepté
    // qu'avec au moins une pièce jointe (voir les cas pièces jointes ci-dessous).
    expect(blank.body.code).toBe('body_required');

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


/**
 * Lot 2 — RÉACTIONS, FILS ET PIÈCES JOINTES.
 *
 * Chaque cas crée ses propres comptes et canaux : aucune dépendance à l'ordre
 * des tests, aucun compteur de non-lu partagé avec les parcours précédents.
 * Le harnais exerce l'application Express réelle sur une base PGlite migrée.
 */
describe('Chat Lot 2 — réactions', () => {
  it('bascule une réaction et agrège les compteurs par utilisateur', async () => {
    const alice = await createUser('Réaction Alice');
    const bob = await createUser('Réaction Bob');
    const carol = await createUser('Réaction Carol');
    const channelId = await createCustomChannel('Réactions toggle', [
      alice.id,
      bob.id,
      carol.id,
    ]);

    const message = await postMessageOk(alice.token, channelId, {
      body: 'Message à réactions',
    });

    const added = await postReaction(bob.token, message.id, 'heart');
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body).toMatchObject({
      messageId: message.id,
      reaction: 'heart',
      added: true,
    });
    expect(added.body.reactions).toEqual([
      { reaction: 'heart', count: 1, reactedByMe: true },
    ]);

    const second = await postReaction(carol.token, message.id, 'heart');
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.reactions).toEqual([
      { reaction: 'heart', count: 2, reactedByMe: true },
    ]);

    // `reactedByMe` est propre à chaque appelant, jamais global.
    const asAlice = await channelMessagesOk(alice.token, channelId);
    expect(asAlice.find((entry) => entry.id === message.id)!.reactions).toEqual([
      { reaction: 'heart', count: 2, reactedByMe: false },
    ]);

    // Rejouer le même triplet retire la réaction : le toggle est idempotent.
    const removed = await postReaction(bob.token, message.id, 'heart');
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.added).toBe(false);
    expect(removed.body.reactions).toEqual([
      { reaction: 'heart', count: 1, reactedByMe: false },
    ]);

    const readded = await postReaction(bob.token, message.id, 'heart');
    expect(readded.status, JSON.stringify(readded.body)).toBe(200);
    expect(readded.body.added).toBe(true);

    // L'ordre des chips suit l'ordre canonique, pas l'ordre d'insertion.
    const several = await postReaction(bob.token, message.id, 'thumbs_up');
    expect(several.status, JSON.stringify(several.body)).toBe(200);
    expect(several.body.reactions).toEqual([
      { reaction: 'thumbs_up', count: 1, reactedByMe: true },
      { reaction: 'heart', count: 2, reactedByMe: true },
    ]);
  });

  it('refuse un code inconnu, un emoji brut ou un corps absent (400 invalid_reaction)', async () => {
    const alice = await createUser('Réaction Invalide');
    const channelId = await createCustomChannel('Réactions invalides', [alice.id]);
    const message = await postMessageOk(alice.token, channelId, {
      body: 'Aucune réaction ne doit être écrite',
    });

    for (const reaction of ['love', '❤️', 42, null]) {
      const res = await postReaction(alice.token, message.id, reaction);
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body.code).toBe('invalid_reaction');
    }

    const missing = await auth(
      request(app).post(`/api/chat/messages/${message.id}/reactions`),
      alice.token,
    ).send({});
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('invalid_reaction');

    const rows = await db
      .select({ messageId: schema.chatMessageReactions.messageId })
      .from(schema.chatMessageReactions)
      .where(eq(schema.chatMessageReactions.messageId, message.id));
    expect(rows).toHaveLength(0);
  });

  it('refuse un message supprimé (409) et un canal archivé (409)', async () => {
    const alice = await createUser('Réaction Refus Alice');
    const bob = await createUser('Réaction Refus Bob');
    const channelId = await createCustomChannel('Réactions refus', [alice.id, bob.id]);

    const deletedMessage = await postMessageOk(alice.token, channelId, {
      body: 'Message bientôt supprimé',
    });
    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${deletedMessage.id}`),
      alice.token,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

    const onDeleted = await postReaction(bob.token, deletedMessage.id, 'heart');
    expect(onDeleted.status).toBe(409);
    expect(onDeleted.body.code).toBe('message_deleted');

    const archivedChannelId = await createCustomChannel('Réactions archivées', [
      alice.id,
      bob.id,
    ]);
    const archivedMessage = await postMessageOk(alice.token, archivedChannelId, {
      body: 'Message avant archivage',
    });
    const archived = await auth(
      request(app).patch(`/api/admin/chat/channels/${archivedChannelId}`),
      adminToken,
    ).send({ archived: true });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);

    const onArchived = await postReaction(bob.token, archivedMessage.id, 'laugh');
    expect(onArchived.status).toBe(409);
    expect(onArchived.body.code).toBe('channel_archived');
  });

  it('applique le périmètre du canal et diffuse un événement sans corps', async () => {
    const alice = await createUser('Réaction SSE Alice');
    const bob = await createUser('Réaction SSE Bob');
    const outsider = await createUser('Réaction SSE Outsider');
    const channelId = await createCustomChannel('Réactions SSE', [alice.id, bob.id]);
    const message = await postMessageOk(alice.token, channelId, {
      body: 'Réaction temps réel',
    });

    const forbidden = await postReaction(outsider.token, message.id, 'eyes');
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    const unknown = await postReaction(alice.token, 9_999_999, 'eyes');
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('message_not_found');

    const badId = await auth(
      request(app).post('/api/chat/messages/abc/reactions'),
      alice.token,
    ).send({ reaction: 'eyes' });
    expect(badId.status).toBe(400);
    expect(badId.body.code).toBe('invalid_message_id');

    const added = await postReaction(bob.token, message.id, 'tada');
    expect(added.status, JSON.stringify(added.body)).toBe(200);

    const [event] = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.message.reaction'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(1);
    expect(event).toBeTruthy();
    expect(event.actorUserId).toBe(bob.id);
    expect(event.payload).toMatchObject({
      channelId,
      messageId: message.id,
      userId: bob.id,
      reaction: 'tada',
      added: true,
    });
    expect(event.payload).not.toHaveProperty('body');
    expect(event.payload).not.toHaveProperty('data');
    expect(event.visibleUserIds).toEqual(
      expect.arrayContaining([alice.id, bob.id, adminId]),
    );
    expect(event.visibleUserIds).not.toContain(outsider.id);

    // Le retrait est un fait distinct : pas de déduplication qui l'absorbe.
    const removed = await postReaction(bob.token, message.id, 'tada');
    expect(removed.status).toBe(200);
    expect(removed.body.added).toBe(false);
    const [second] = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.message.reaction'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(1);
    expect(second.id).toBeGreaterThan(event.id);
    expect(second.payload).toMatchObject({ added: false, reaction: 'tada' });
  });
});

describe('Chat Lot 2 — fils de discussion', () => {
  it('ne liste que les racines et agrège replyCount / lastReplyAt', async () => {
    const alice = await createUser('Fil Racine Alice');
    const bob = await createUser('Fil Racine Bob');
    const channelId = await createCustomChannel('Fil racines', [alice.id, bob.id]);

    const rootA = await postMessageOk(alice.token, channelId, { body: 'Racine A' });
    const rootB = await postMessageOk(bob.token, channelId, { body: 'Racine B' });
    const reply1 = await postMessageOk(bob.token, channelId, {
      body: 'Réponse A1',
      parentMessageId: rootA.id,
    });
    const reply2 = await postMessageOk(alice.token, channelId, {
      body: 'Réponse A2',
      parentMessageId: rootA.id,
    });

    expect(rootA.parentMessageId).toBeNull();
    expect(reply1.parentMessageId).toBe(rootA.id);
    expect(reply1.replyCount).toBe(0);
    expect(reply1.lastReplyAt).toBeNull();

    const roots = await channelMessagesOk(alice.token, channelId);
    const ids = roots.map((message) => message.id);
    expect(ids).toContain(rootA.id);
    expect(ids).toContain(rootB.id);
    expect(ids).not.toContain(reply1.id);
    expect(ids).not.toContain(reply2.id);

    const rootRow = roots.find((message) => message.id === rootA.id)!;
    expect(rootRow.parentMessageId).toBeNull();
    expect(rootRow.replyCount).toBe(2);
    expect(rootRow.lastReplyAt).toBeTruthy();

    const cleanRoot = roots.find((message) => message.id === rootB.id)!;
    expect(cleanRoot.replyCount).toBe(0);
    expect(cleanRoot.lastReplyAt).toBeNull();
  });

  it('pagine les réponses par curseur before, ordre croissant sans trou', async () => {
    const alice = await createUser('Fil Pagination Alice');
    const bob = await createUser('Fil Pagination Bob');
    const channelId = await createCustomChannel('Fil pagination', [alice.id, bob.id]);
    const root = await postMessageOk(alice.token, channelId, {
      body: 'Racine pagination',
    });

    for (let index = 1; index <= 7; index += 1) {
      await postMessageOk(index % 2 === 0 ? alice.token : bob.token, channelId, {
        body: `Réponse ${index}`,
        parentMessageId: root.id,
      });
    }

    const first = await threadOf(alice.token, root.id, '?limit=5');
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.root.id).toBe(root.id);
    expect(first.body.root.replyCount).toBe(7);
    expect(first.body.replies).toHaveLength(5);
    expect(first.body.hasMore).toBe(true);
    const firstIds = first.body.replies.map((reply: { id: number }) => reply.id);
    expect(firstIds).toEqual([...firstIds].sort((left: number, right: number) => left - right));
    expect(
      first.body.replies.every(
        (reply: { parentMessageId: number }) => reply.parentMessageId === root.id,
      ),
    ).toBe(true);

    const second = await threadOf(
      alice.token,
      root.id,
      `?limit=5&before=${firstIds[0]}`,
    );
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.replies).toHaveLength(2);
    expect(second.body.hasMore).toBe(false);
    const overlap = new Set<number>(firstIds);
    for (const reply of second.body.replies) expect(overlap.has(reply.id)).toBe(false);

    const invalid = await threadOf(alice.token, root.id, '?limit=0');
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_query');
  });

  it('refuse un parent d’un autre canal et une réponse à une réponse', async () => {
    const alice = await createUser('Fil Refus Alice');
    const bob = await createUser('Fil Refus Bob');
    const channelA = await createCustomChannel('Fil canal A', [alice.id, bob.id]);
    const channelB = await createCustomChannel('Fil canal B', [alice.id, bob.id]);
    const root = await postMessageOk(alice.token, channelA, { body: 'Racine canal A' });

    const cross = await postMessage(alice.token, channelB, {
      body: 'Réponse hors canal',
      parentMessageId: root.id,
    });
    expect(cross.status, JSON.stringify(cross.body)).toBe(400);
    expect(cross.body.code).toBe('invalid_parent');
    expect(await channelMessagesOk(alice.token, channelB)).toEqual([]);

    const reply = await postMessageOk(bob.token, channelA, {
      body: 'Réponse de premier niveau',
      parentMessageId: root.id,
    });
    const nested = await postMessage(alice.token, channelA, {
      body: 'Réponse imbriquée',
      parentMessageId: reply.id,
    });
    expect(nested.status, JSON.stringify(nested.body)).toBe(409);
    expect(nested.body.code).toBe('invalid_parent_level');

    const opened = await threadOf(alice.token, reply.id);
    expect(opened.status).toBe(400);
    expect(opened.body.code).toBe('invalid_parent_level');
  });

  it('refuse de répondre à une racine supprimée mais laisse lire le fil', async () => {
    const alice = await createUser('Fil Supprimé Alice');
    const bob = await createUser('Fil Supprimé Bob');
    const channelId = await createCustomChannel('Fil supprimé', [alice.id, bob.id]);
    const root = await postMessageOk(alice.token, channelId, {
      body: 'Racine supprimée',
    });
    const reply = await postMessageOk(bob.token, channelId, {
      body: 'Réponse avant suppression',
      parentMessageId: root.id,
    });

    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${root.id}`),
      alice.token,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

    const refused = await postMessage(bob.token, channelId, {
      body: 'Réponse après suppression',
      parentMessageId: root.id,
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.code).toBe('parent_deleted');

    const opened = await threadOf(alice.token, root.id);
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(opened.body.root.deletedAt).toBeTruthy();
    expect(opened.body.root.body).toBe('');
    expect(opened.body.replies.map((entry: { id: number }) => entry.id)).toContain(reply.id);
  });

  it('protège le fil d’un canal privé et refuse un parent archivé', async () => {
    const alice = await createUser('Fil Privé Alice');
    const bob = await createUser('Fil Privé Bob');
    const outsider = await createUser('Fil Privé Outsider');
    const channelId = await createCustomChannel('Fil privé', [alice.id, bob.id]);
    const root = await postMessageOk(alice.token, channelId, { body: 'Racine privée' });

    const forbiddenRead = await threadOf(outsider.token, root.id);
    expect(forbiddenRead.status).toBe(403);
    expect(forbiddenRead.body.code).toBe('channel_forbidden');

    const forbiddenWrite = await postMessage(outsider.token, channelId, {
      body: 'Je ne suis pas membre',
      parentMessageId: root.id,
    });
    expect(forbiddenWrite.status).toBe(403);

    const missing = await threadOf(alice.token, 9_999_999);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('message_not_found');

    const badId = await threadOf(alice.token, Number.NaN);
    expect(badId.status).toBe(400);

    const archivedChannelId = await createCustomChannel('Fil archivé', [
      alice.id,
      bob.id,
    ]);
    const archivedRoot = await postMessageOk(alice.token, archivedChannelId, {
      body: 'Racine avant archivage',
    });
    const archived = await auth(
      request(app).patch(`/api/admin/chat/channels/${archivedChannelId}`),
      adminToken,
    ).send({ archived: true });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);

    const refused = await postMessage(bob.token, archivedChannelId, {
      body: 'Réponse impossible',
      parentMessageId: archivedRoot.id,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('channel_archived');

    const readable = await threadOf(bob.token, archivedRoot.id);
    expect(readable.status, JSON.stringify(readable.body)).toBe(200);
  });

  it('diffuse parentMessageId et compte les réponses dans le non-lu du canal', async () => {
    const alice = await createUser('Fil SSE Alice');
    const bob = await createUser('Fil SSE Bob');
    const outsider = await createUser('Fil SSE Outsider');
    const channelId = await createCustomChannel('Fil SSE', [alice.id, bob.id]);
    const root = await postMessageOk(alice.token, channelId, { body: 'Racine événement' });

    const before = await unreadTotal(alice.token);
    const reply = await postMessageOk(bob.token, channelId, {
      body: 'Réponse événement',
      parentMessageId: root.id,
    });
    expect(await unreadTotal(alice.token)).toBe(before + 1);

    // Lire le fil ne remet PAS le canal à zéro : le non-lu reste au niveau du
    // canal, il n'existe pas de curseur par fil.
    const opened = await threadOf(alice.token, root.id);
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(await unreadTotal(alice.token)).toBe(before + 1);

    const read = await auth(
      request(app).post(`/api/chat/channels/${channelId}/read`),
      alice.token,
    );
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(await unreadTotal(alice.token)).toBe(before);

    const [event] = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.message'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(1);
    expect(event).toBeTruthy();
    expect(event.payload).toMatchObject({
      channelId,
      messageId: reply.id,
      authorId: bob.id,
      parentMessageId: root.id,
    });
    expect(event.payload).not.toHaveProperty('body');
    expect(event.visibleUserIds).toEqual(
      expect.arrayContaining([alice.id, bob.id, adminId]),
    );
    expect(event.visibleUserIds).not.toContain(outsider.id);

    const roots = await channelMessagesOk(alice.token, channelId);
    expect(roots.find((message) => message.id === root.id)!.replyCount).toBe(1);
    expect(roots.find((message) => message.id === root.id)!.lastReplyAt).toBeTruthy();
  });
});

describe('Chat Lot 2 — pièces jointes images', () => {
  it('accepte PNG, JPEG et WebP par signature et ne renvoie que les métadonnées', async () => {
    const alice = await createUser('PJ Format Alice');
    const bob = await createUser('PJ Format Bob');
    const channelId = await createCustomChannel('PJ formats', [alice.id, bob.id]);

    const png = await uploadImageOk(alice.token, channelId, PNG, 'capture.png');
    expect(png).toEqual({
      id: expect.any(Number),
      filename: 'capture.png',
      mime: 'image/png',
      size: PNG.length,
      kind: 'image',
    });
    expect(png).not.toHaveProperty('data');

    const jpeg = await uploadImageOk(alice.token, channelId, JPEG, 'photo.jpg');
    expect(jpeg.mime).toBe('image/jpeg');
    const webp = await uploadImageOk(alice.token, channelId, WEBP, 'image.webp');
    expect(webp.mime).toBe('image/webp');

    const rows = await db
      .select({ data: schema.chatAttachments.data, mime: schema.chatAttachments.mime })
      .from(schema.chatAttachments)
      .where(eq(schema.chatAttachments.id, png.id));
    expect(rows).toHaveLength(1);
    expect(Buffer.from(rows[0].data).equals(PNG)).toBe(true);
    expect(rows[0].mime).toBe('image/png');

    // Le client peut mentir sur le type/extension : seuls les octets comptent.
    const spoofed = await uploadImage(alice.token, channelId, PNG, 'attaque.html', 'text/html');
    expect(spoofed.status, JSON.stringify(spoofed.body)).toBe(201);
    expect(spoofed.body.attachment.mime).toBe('image/png');
  });

  it('refuse GIF, SVG et HTML (415), plus de 2 Mio (413) et un fichier vide (400)', async () => {
    const alice = await createUser('PJ Refus Alice');
    const channelId = await createCustomChannel('PJ refus', [alice.id]);

    for (const payload of [GIF, SVG, HTML]) {
      const res = await uploadImage(alice.token, channelId, payload, 'faux.png', 'image/png');
      expect(res.status, JSON.stringify(res.body)).toBe(415);
      expect(res.body.code).toBe('unsupported_attachment_type');
    }

    const tooBig = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);
    const big = await uploadImage(alice.token, channelId, tooBig, 'enorme.png');
    expect(big.status).toBe(413);
    expect(big.body.code).toBe('attachment_too_large');

    const empty = await uploadImage(alice.token, channelId, Buffer.alloc(0), 'vide.png');
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe('invalid_attachment');

    const rows = await db
      .select({ id: schema.chatAttachments.id })
      .from(schema.chatAttachments)
      .where(eq(schema.chatAttachments.channelId, channelId));
    expect(rows).toHaveLength(0);
  });

  it('rattache 1 à 3 images et refuse un quatrième identifiant (400 too_many_attachments)', async () => {
    const alice = await createUser('PJ Lot Alice');
    const channelId = await createCustomChannel('PJ lot', [alice.id]);

    const first = await uploadImageOk(alice.token, channelId, PNG, 'un.png');
    const second = await uploadImageOk(alice.token, channelId, JPEG, 'deux.jpg');
    const third = await uploadImageOk(alice.token, channelId, WEBP, 'trois.webp');

    const sent = await postMessage(alice.token, channelId, {
      body: 'Trois images',
      attachmentIds: [first.id, second.id, third.id],
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.message.attachments).toEqual([
      { id: first.id, filename: 'un.png', mime: 'image/png', size: first.size, kind: 'image' },
      { id: second.id, filename: 'deux.jpg', mime: 'image/jpeg', size: second.size, kind: 'image' },
      { id: third.id, filename: 'trois.webp', mime: 'image/webp', size: third.size, kind: 'image' },
    ]);

    const ids: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      ids.push(
        (await uploadImageOk(alice.token, channelId, PNG, `plein-${index}.png`)).id,
      );
    }
    const tooMany = await postMessage(alice.token, channelId, {
      body: 'Trop d’images',
      attachmentIds: ids,
    });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.code).toBe('too_many_attachments');
  });

  it('accepte un message image seule et refuse un corps vide sans image', async () => {
    const alice = await createUser('PJ Vide Alice');
    const bob = await createUser('PJ Vide Bob');
    const channelId = await createCustomChannel('PJ vide', [alice.id, bob.id]);

    const empty = await postMessage(alice.token, channelId, {});
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe('body_required');

    const blank = await postMessage(alice.token, channelId, { body: '   ' });
    expect(blank.status).toBe(400);
    expect(blank.body.code).toBe('body_required');

    const attachment = await uploadImageOk(alice.token, channelId, PNG, 'seule.png');
    const sent = await postMessage(alice.token, channelId, {
      attachmentIds: [attachment.id],
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.message.body).toBe('');
    expect(sent.body.message.attachments).toEqual([
      { id: attachment.id, filename: 'seule.png', mime: 'image/png', size: PNG.length, kind: 'image' },
    ]);

    // L'aperçu de canal ne doit pas être vide pour une image seule.
    const channels = await channelsOf(bob.token);
    expect(channels.find((channel) => channel.id === channelId)?.lastMessagePreview).toBe(
      'Pièce jointe',
    );
  });

  it('ne transporte que les métadonnées de pièce jointe, jamais data', async () => {
    const alice = await createUser('PJ Liste Alice');
    const channelId = await createCustomChannel('PJ liste', [alice.id]);
    const attachment = await uploadImageOk(alice.token, channelId, PNG, 'liste.png');
    const sent = await postMessage(alice.token, channelId, {
      attachmentIds: [attachment.id],
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);

    const page = await channelMessages(alice.token, channelId);
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    const found = page.body.messages.find(
      (message: { id: number }) => message.id === sent.body.message.id,
    );
    expect(found.attachments).toEqual([
      { id: attachment.id, filename: 'liste.png', mime: 'image/png', size: PNG.length, kind: 'image' },
    ]);
    expect(JSON.stringify(page.body)).not.toContain('"data"');
  });

  it('sert les octets avec les en-têtes de sécurité et le bon périmètre', async () => {
    const alice = await createUser('PJ Lecture Alice');
    const bob = await createUser('PJ Lecture Bob');
    const outsider = await createUser('PJ Lecture Outsider');
    const channelId = await createCustomChannel('PJ lecture', [alice.id, bob.id]);
    const attachment = await uploadImageOk(alice.token, channelId, PNG, 'servie.png');
    const sent = await postMessage(alice.token, channelId, {
      attachmentIds: [attachment.id],
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);

    const served = await auth(
      request(app).get(`/api/chat/attachments/${attachment.id}`),
      bob.token,
    );
    expect(served.status, JSON.stringify(served.body)).toBe(200);
    expect(served.headers['content-type']).toContain('image/png');
    expect(served.headers['content-length']).toBe(String(PNG.length));
    expect(served.headers['x-content-type-options']).toBe('nosniff');
    expect(served.headers['content-security-policy']).toBe("default-src 'none'");
    expect(served.headers['cache-control']).toBe('private, no-store');
    expect(served.headers['content-disposition']).toContain('inline');
    expect(served.headers['content-disposition']).toContain('servie.png');
    expect(Buffer.from(served.body).equals(PNG)).toBe(true);

    const forbidden = await auth(
      request(app).get(`/api/chat/attachments/${attachment.id}`),
      outsider.token,
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    const anonymous = await request(app).get(`/api/chat/attachments/${attachment.id}`);
    expect(anonymous.status).toBe(401);

    const unknown = await auth(
      request(app).get('/api/chat/attachments/999999'),
      alice.token,
    );
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('attachment_not_found');
  });

  it('réserve un upload non rattaché à son uploader (404 pour les autres)', async () => {
    const alice = await createUser('PJ Orpheline Alice');
    const bob = await createUser('PJ Orpheline Bob');
    const channelId = await createCustomChannel('PJ orpheline', [alice.id, bob.id]);
    const orphan = await uploadImageOk(alice.token, channelId, PNG, 'orpheline.png');

    const owner = await auth(
      request(app).get(`/api/chat/attachments/${orphan.id}`),
      alice.token,
    );
    expect(owner.status).toBe(200);

    const stranger = await auth(
      request(app).get(`/api/chat/attachments/${orphan.id}`),
      bob.token,
    );
    expect(stranger.status).toBe(404);
    expect(stranger.body.code).toBe('attachment_not_found');

    const admin = await auth(
      request(app).get(`/api/chat/attachments/${orphan.id}`),
      adminToken,
    );
    expect(admin.status).toBe(404);
  });

  it('refuse un rattachement d’un autre canal, d’un autre uploader ou déjà lié', async () => {
    const alice = await createUser('PJ Lien Alice');
    const bob = await createUser('PJ Lien Bob');
    const channelA = await createCustomChannel('PJ lien A', [alice.id, bob.id]);
    const channelB = await createCustomChannel('PJ lien B', [alice.id, bob.id]);

    const aliceAttachment = await uploadImageOk(alice.token, channelA, PNG, 'a-alice.png');
    const stolen = await postMessage(bob.token, channelA, {
      body: 'Vol de pièce jointe',
      attachmentIds: [aliceAttachment.id],
    });
    expect(stolen.status).toBe(403);
    expect(stolen.body.code).toBe('attachment_forbidden');

    const crossChannel = await postMessage(alice.token, channelB, {
      body: 'Mauvais canal',
      attachmentIds: [aliceAttachment.id],
    });
    expect(crossChannel.status).toBe(400);
    expect(crossChannel.body.code).toBe('invalid_attachment');

    const unknown = await postMessage(alice.token, channelA, {
      body: 'Fantôme',
      attachmentIds: [999_999],
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('attachment_not_found');

    const linked = await postMessage(alice.token, channelA, {
      body: 'Premier lien',
      attachmentIds: [aliceAttachment.id],
    });
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);

    const replay = await postMessage(alice.token, channelA, {
      body: 'Deuxième lien',
      attachmentIds: [aliceAttachment.id],
    });
    expect(replay.status).toBe(400);
    expect(replay.body.code).toBe('invalid_attachment');
  });

  it('purge les octets et les réactions au tombstone', async () => {
    const alice = await createUser('PJ Tombstone Alice');
    const bob = await createUser('PJ Tombstone Bob');
    const channelId = await createCustomChannel('PJ tombstone', [alice.id, bob.id]);
    const attachment = await uploadImageOk(alice.token, channelId, PNG, 'a-supprimer.png');
    const sent = await postMessage(alice.token, channelId, {
      attachmentIds: [attachment.id],
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const messageId = sent.body.message.id as number;

    const reacted = await postReaction(bob.token, messageId, 'heart');
    expect(reacted.status, JSON.stringify(reacted.body)).toBe(200);

    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${messageId}`),
      alice.token,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(deleted.body.message.attachments).toEqual([]);

    const attachmentRows = await db
      .select({ id: schema.chatAttachments.id })
      .from(schema.chatAttachments)
      .where(eq(schema.chatAttachments.messageId, messageId));
    expect(attachmentRows).toHaveLength(0);
    const reactionRows = await db
      .select({ messageId: schema.chatMessageReactions.messageId })
      .from(schema.chatMessageReactions)
      .where(eq(schema.chatMessageReactions.messageId, messageId));
    expect(reactionRows).toHaveLength(0);

    const served = await auth(
      request(app).get(`/api/chat/attachments/${attachment.id}`),
      alice.token,
    );
    expect(served.status).toBe(404);

    const replay = await auth(
      request(app).delete(`/api/chat/messages/${messageId}`),
      alice.token,
    );
    expect(replay.status).toBe(200);
  });

  it('rattache une image à une réponse de fil et l’expose dans le fil', async () => {
    const alice = await createUser('PJ Fil Alice');
    const bob = await createUser('PJ Fil Bob');
    const channelId = await createCustomChannel('PJ fil', [alice.id, bob.id]);
    const root = await postMessageOk(alice.token, channelId, { body: 'Racine du fil PJ' });
    const attachment = await uploadImageOk(alice.token, channelId, PNG, 'reponse.png');

    const reply = await postMessage(alice.token, channelId, {
      body: '',
      parentMessageId: root.id,
      attachmentIds: [attachment.id],
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    expect(reply.body.message.parentMessageId).toBe(root.id);
    expect(reply.body.message.attachments).toHaveLength(1);

    const opened = await threadOf(bob.token, root.id);
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(opened.body.replies[0].attachments).toEqual([
      { id: attachment.id, filename: 'reponse.png', mime: 'image/png', size: PNG.length, kind: 'image' },
    ]);
    expect(JSON.stringify(opened.body)).not.toContain('"data"');

    const roots = await channelMessagesOk(bob.token, channelId);
    expect(roots.find((message) => message.id === root.id)!.replyCount).toBe(1);
  });

  it('refuse l’upload hors canal (403) et sur un canal archivé (409)', async () => {
    const alice = await createUser('PJ Accès Alice');
    const outsider = await createUser('PJ Accès Outsider');
    const channelId = await createCustomChannel('PJ accès', [alice.id]);

    const forbidden = await uploadImage(outsider.token, channelId, PNG);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    const anonymous = await request(app)
      .post(`/api/chat/channels/${channelId}/attachments`)
      .attach('file', PNG, { filename: 'a.png', contentType: 'image/png' });
    expect(anonymous.status).toBe(401);

    const archivedChannelId = await createCustomChannel('PJ archivé', [alice.id]);
    const archived = await auth(
      request(app).patch(`/api/admin/chat/channels/${archivedChannelId}`),
      adminToken,
    ).send({ archived: true });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);

    const refused = await uploadImage(alice.token, archivedChannelId, PNG);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('channel_archived');
  });
});

// ---------------------------------------------------------------------------
// Lot 3 — recherche, brouillons, frappe, accusés et niveaux de notification
// ---------------------------------------------------------------------------

function searchChat(token: string, q: string, extra = '') {
  return auth(
    request(app).get(`/api/chat/search?q=${encodeURIComponent(q)}${extra}`),
    token,
  );
}

async function searchOk(token: string, q: string, extra = '') {
  const res = await searchChat(token, q, extra);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as {
    results: Array<{
      id: number;
      channelId: number;
      body: string;
      isReply: boolean;
      parentMessageId: number | null;
      rootMessageId: number;
    }>;
    hasMore: boolean;
  };
}

function markChannelRead(token: string, channelId: number) {
  return auth(request(app).post(`/api/chat/channels/${channelId}/read`), token);
}

function setChannelPrefs(token: string, channelId: number, prefs: Record<string, unknown>) {
  return auth(request(app).patch(`/api/chat/channels/${channelId}/prefs`), token).send(prefs);
}

function markThreadReadOf(token: string, rootMessageId: number) {
  return auth(request(app).post(`/api/chat/messages/${rootMessageId}/read`), token);
}

function toggleBookmark(token: string, messageId: number) {
  return auth(request(app).post(`/api/chat/messages/${messageId}/bookmark`), token);
}

async function bookmarksOf(token: string, query = '') {
  const res = await auth(request(app).get(`/api/chat/bookmarks${query}`), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as {
    bookmarks: Array<{
      messageId: number;
      rootMessageId: number;
      body: string | null;
      deleted: boolean;
      channel: { id: number; name: string; kind: string };
    }>;
    hasMore: boolean;
  };
}

function listPinsOf(token: string, channelId: number) {
  return auth(request(app).get(`/api/chat/channels/${channelId}/pins`), token);
}

function pinChatMessage(token: string, channelId: number, messageId: number) {
  return auth(
    request(app).post(`/api/chat/channels/${channelId}/pins/${messageId}`),
    token,
  );
}

function unpinChatMessage(token: string, channelId: number, messageId: number) {
  return auth(
    request(app).delete(`/api/chat/channels/${channelId}/pins/${messageId}`),
    token,
  );
}

function signalTyping(token: string, channelId: number, payload: Record<string, unknown> = {}) {
  return auth(request(app).post(`/api/chat/channels/${channelId}/typing`), token).send(payload);
}

describe('Chat Lot 3 — recherche transverse', () => {
  it('retrouve un message du canal et respecte le périmètre', async () => {
    const alice = await createUser('Rch Alice');
    const bob = await createUser('Rch Bob');
    const carol = await createUser('Rch Carol');
    const channelId = await createCustomChannel(`Rch périmètre ${alice.id}`, [alice.id, bob.id]);
    const marker = `zebre-scope-${channelId}`;
    const sent = await postMessageOk(alice.token, channelId, { body: `Message ${marker}` });

    const mine = await searchOk(alice.token, marker);
    expect(mine.results).toEqual([
      expect.objectContaining({
        id: sent.id,
        channelId,
        body: `Message ${marker}`,
        isReply: false,
        parentMessageId: null,
        rootMessageId: sent.id,
      }),
    ]);
    expect((await searchOk(bob.token, marker)).results.map((row) => row.id)).toEqual([sent.id]);
    // Carol n'est pas membre du canal custom ; l'admin administre le canal.
    expect((await searchOk(carol.token, marker)).results).toEqual([]);
    expect((await searchOk(adminToken, marker)).results.map((row) => row.id)).toEqual([sent.id]);
  });

  it('exclut les tombstones et inclut les réponses de fil', async () => {
    const alice = await createUser('Rch Tomb Alice');
    const channelId = await createCustomChannel(`Rch tomb ${alice.id}`, [alice.id]);
    const marker = `zebre-tomb-${channelId}`;
    const kept = await postMessageOk(alice.token, channelId, { body: `Gardé ${marker}` });
    const removed = await postMessageOk(alice.token, channelId, { body: `Supprimé ${marker}` });

    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${removed.id}`),
      alice.token,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

    const found = await searchOk(alice.token, marker);
    expect(found.results.map((row) => row.id)).toEqual([kept.id]);

    const replyMarker = `zebre-reply-${channelId}`;
    const root = await postMessageOk(alice.token, channelId, { body: 'Racine recherche fil' });
    const reply = await postMessageOk(alice.token, channelId, {
      body: `Réponse ${replyMarker}`,
      parentMessageId: root.id,
    });
    const replyResults = await searchOk(alice.token, replyMarker);
    expect(replyResults.results).toEqual([
      expect.objectContaining({
        id: reply.id,
        isReply: true,
        parentMessageId: root.id,
        rootMessageId: root.id,
      }),
    ]);
  });

  it('pagine du plus récent au plus ancien avec before', async () => {
    const alice = await createUser('Rch Page Alice');
    const channelId = await createCustomChannel(`Rch page ${alice.id}`, [alice.id]);
    const marker = `zebre-page-${channelId}`;
    const first = await postMessageOk(alice.token, channelId, { body: `${marker} 1` });
    const second = await postMessageOk(alice.token, channelId, { body: `${marker} 2` });
    const third = await postMessageOk(alice.token, channelId, { body: `${marker} 3` });

    const page = await searchOk(alice.token, marker, '&limit=2');
    expect(page.results.map((row) => row.id)).toEqual([third.id, second.id]);
    expect(page.hasMore).toBe(true);

    const next = await searchOk(alice.token, marker, `&limit=2&before=${second.id}`);
    expect(next.results.map((row) => row.id)).toEqual([first.id]);
    expect(next.hasMore).toBe(false);
  });

  it('refuse une requête trop courte ou une limite hors bornes', async () => {
    const short = await searchChat(aliceToken, 'a');
    expect(short.status).toBe(400);
    expect(short.body.code).toBe('invalid_query');

    const tooMany = await searchChat(aliceToken, 'message', '&limit=51');
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.code).toBe('invalid_query');
  });

  it('ne divulgue pas un direct aux non-participants, admin compris', async () => {
    const alice = await createUser('Rch DM Alice');
    const bob = await createUser('Rch DM Bob');
    const carol = await createUser('Rch DM Carol');
    const opened = await auth(request(app).post('/api/chat/direct'), alice.token).send({
      userId: bob.id,
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const directId = opened.body.channel.id as number;
    const marker = `zebre-dm-${directId}`;
    const sent = await postMessageOk(alice.token, directId, { body: `Secret ${marker}` });

    expect((await searchOk(alice.token, marker)).results.map((row) => row.id)).toEqual([sent.id]);
    expect((await searchOk(bob.token, marker)).results.map((row) => row.id)).toEqual([sent.id]);
    expect((await searchOk(carol.token, marker)).results).toEqual([]);
    expect((await searchOk(adminToken, marker)).results).toEqual([]);
  });
});

describe('Chat Lot 3 — brouillons serveur', () => {
  it('enregistre, relit et isole le brouillon par utilisateur', async () => {
    const alice = await createUser('Drf Alice');
    const bob = await createUser('Drf Bob');
    const channelId = await createCustomChannel(`Drf ${alice.id}`, [alice.id, bob.id]);

    const saved = await auth(
      request(app).put(`/api/chat/channels/${channelId}/draft`),
      alice.token,
    ).send({ body: '  Bonjour brouillon  ' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.draft.body).toBe('Bonjour brouillon');
    expect(typeof saved.body.draft.updatedAt).toBe('string');

    const mine = await auth(
      request(app).get(`/api/chat/channels/${channelId}/draft`),
      alice.token,
    );
    expect(mine.status).toBe(200);
    expect(mine.body.draft.body).toBe('Bonjour brouillon');

    const other = await auth(
      request(app).get(`/api/chat/channels/${channelId}/draft`),
      bob.token,
    );
    expect(other.status).toBe(200);
    expect(other.body).toEqual({ draft: null });
  });

  it('efface le brouillon du contexte envoyé, sans toucher à l’autre contexte', async () => {
    const alice = await createUser('Drf Send Alice');
    const channelId = await createCustomChannel(`Drf send ${alice.id}`, [alice.id]);

    // Le brouillon de canal est posé APRÈS la racine : envoyer un message de
    // canal le supprimerait (c'est précisément le contrat testé plus bas).
    const root = await postMessageOk(alice.token, channelId, { body: 'Racine brouillon fil' });
    const channelDraft = await auth(
      request(app).put(`/api/chat/channels/${channelId}/draft`),
      alice.token,
    ).send({ body: 'brouillon canal conservé' });
    expect(channelDraft.status).toBe(200);

    const threadDraft = await auth(
      request(app).put(`/api/chat/channels/${channelId}/draft`),
      alice.token,
    ).send({ body: 'brouillon du fil', parentMessageId: root.id });
    expect(threadDraft.status, JSON.stringify(threadDraft.body)).toBe(200);

    await postMessageOk(alice.token, channelId, {
      body: 'Réponse envoyée',
      parentMessageId: root.id,
    });

    const threadAfter = await auth(
      request(app).get(`/api/chat/channels/${channelId}/draft?parentMessageId=${root.id}`),
      alice.token,
    );
    expect(threadAfter.body).toEqual({ draft: null });
    const channelAfter = await auth(
      request(app).get(`/api/chat/channels/${channelId}/draft`),
      alice.token,
    );
    expect(channelAfter.body.draft.body).toBe('brouillon canal conservé');

    // Un message de canal efface, lui, le brouillon de canal.
    await postMessageOk(alice.token, channelId, { body: 'Message de canal' });
    const cleared = await auth(
      request(app).get(`/api/chat/channels/${channelId}/draft`),
      alice.token,
    );
    expect(cleared.body).toEqual({ draft: null });
  });

  it('supprime par corps vide et DELETE idempotent, refuse plus de 2000 caractères', async () => {
    const alice = await createUser('Drf Clear Alice');
    const channelId = await createCustomChannel(`Drf clear ${alice.id}`, [alice.id]);
    const draftUrl = `/api/chat/channels/${channelId}/draft`;

    const tooLong = await auth(request(app).put(draftUrl), alice.token).send({
      body: 'x'.repeat(2001),
    });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe('invalid_body');

    const emptied = await auth(request(app).put(draftUrl), alice.token).send({ body: '   ' });
    expect(emptied.status).toBe(200);
    expect(emptied.body).toEqual({ draft: null });

    const deleted = await auth(request(app).delete(draftUrl), alice.token);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deleted: true });
    const replay = await auth(request(app).delete(draftUrl), alice.token);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ deleted: true });
  });
});

describe('Chat Lot 3 — frappe éphémère', () => {
  it('accepte un membre et refuse anonyme ou hors canal', async () => {
    const alice = await createUser('Typ Alice');
    const outsider = await createUser('Typ Outsider');
    const channelId = await createCustomChannel(`Typ ${alice.id}`, [alice.id]);

    const ok = await signalTyping(alice.token, channelId);
    expect(ok.status, JSON.stringify(ok.body)).toBe(204);
    expect(ok.text).toBe('');

    const anonymous = await request(app).post(`/api/chat/channels/${channelId}/typing`).send({});
    expect(anonymous.status).toBe(401);

    const forbidden = await signalTyping(outsider.token, channelId);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');
  });

  it('valide le parent de fil et refuse un canal archivé', async () => {
    const alice = await createUser('Typ Fil Alice');
    const bob = await createUser('Typ Fil Bob');
    const channelId = await createCustomChannel(`Typ fil ${alice.id}`, [alice.id, bob.id]);
    const root = await postMessageOk(alice.token, channelId, { body: 'Racine frappe' });
    const reply = await postMessageOk(bob.token, channelId, {
      body: 'Réponse frappe',
      parentMessageId: root.id,
    });

    const inThread = await signalTyping(alice.token, channelId, { parentMessageId: root.id });
    expect(inThread.status).toBe(204);

    const onReply = await signalTyping(alice.token, channelId, { parentMessageId: reply.id });
    expect(onReply.status).toBe(409);
    expect(onReply.body.code).toBe('invalid_parent_level');

    const unknown = await signalTyping(alice.token, channelId, { parentMessageId: 999_999 });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('parent_not_found');

    const malformed = await signalTyping(alice.token, channelId, { parentMessageId: 'abc' });
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('invalid_parent');

    const archivedChannelId = await createCustomChannel(`Typ archivé ${alice.id}`, [alice.id]);
    const archived = await auth(
      request(app).patch(`/api/admin/chat/channels/${archivedChannelId}`),
      adminToken,
    ).send({ archived: true });
    expect(archived.status).toBe(200);
    const refused = await signalTyping(alice.token, archivedChannelId);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('channel_archived');
  });
});

describe('Chat Lot 3 — accusés de lecture', () => {
  it('expose le pair d’un direct et son curseur', async () => {
    const alice = await createUser('Rcp Alice');
    const bob = await createUser('Rcp Bob');
    const opened = await auth(request(app).post('/api/chat/direct'), alice.token).send({
      userId: bob.id,
    });
    expect(opened.status).toBe(201);
    const directId = opened.body.channel.id as number;
    const message = await postMessageOk(alice.token, directId, { body: 'Message à accuser' });

    const before = await auth(
      request(app).get(`/api/chat/channels/${directId}/receipts?messageId=${message.id}`),
      alice.token,
    );
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body).toMatchObject({
      mode: 'direct',
      channelId: directId,
      messageId: message.id,
      peer: { userId: bob.id, lastReadAt: null, hasRead: false },
    });

    const read = await markChannelRead(bob.token, directId);
    expect(read.status, JSON.stringify(read.body)).toBe(200);

    const after = await auth(
      request(app).get(`/api/chat/channels/${directId}/receipts?messageId=${message.id}`),
      alice.token,
    );
    expect(after.status).toBe(200);
    expect(after.body.peer.hasRead).toBe(true);
    expect(after.body.peer.lastReadAt).toBe(read.body.lastReadAt);
    expect(Object.keys(after.body.peer).sort()).toEqual(['hasRead', 'lastReadAt', 'userId']);
  });

  it('agrège un groupe sans exposer les curseurs individuels', async () => {
    const alice = await createUser('Rcp Grp Alice');
    const bob = await createUser('Rcp Grp Bob');
    const channelId = await createCustomChannel(`Rcp groupe ${alice.id}`, [alice.id, bob.id]);
    const message = await postMessageOk(alice.token, channelId, { body: 'Message groupe' });
    const read = await markChannelRead(bob.token, channelId);
    expect(read.status).toBe(200);
    // Le dénominateur exclut l'appelant et compte TOUS les autres membres réels :
    // Bob + chaque admin (le harnais en crée un second dans un autre cas).
    const channel = (await channelsOf(alice.token)).find((item) => item.id === channelId)!;
    const expectedTotal = channel.members.filter((member) => member.id !== alice.id).length;

    const res = await auth(
      request(app).get(`/api/chat/channels/${channelId}/receipts?messageId=${message.id}`),
      alice.token,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      mode: 'group',
      channelId,
      messageId: message.id,
      readCount: 1,
      totalMembers: expectedTotal,
      lastMessageId: message.id,
      lastReadAt: read.body.lastReadAt,
    });
    expect(res.body).not.toHaveProperty('members');
    expect(res.body).not.toHaveProperty('cursors');
    expect(JSON.stringify(res.body)).not.toContain('Rcp Grp Bob');
  });

  it('refuse un non-membre et un message d’un autre canal', async () => {
    const alice = await createUser('Rcp Acc Alice');
    const outsider = await createUser('Rcp Acc Outsider');
    const channelId = await createCustomChannel(`Rcp accès ${alice.id}`, [alice.id]);
    const message = await postMessageOk(alice.token, channelId, { body: 'Message accusé' });
    const otherChannelId = await createCustomChannel(`Rcp autre ${alice.id}`, [alice.id]);
    const otherMessage = await postMessageOk(alice.token, otherChannelId, {
      body: 'Message autre canal',
    });

    const forbidden = await auth(
      request(app).get(`/api/chat/channels/${channelId}/receipts?messageId=${message.id}`),
      outsider.token,
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    const wrongChannel = await auth(
      request(app).get(
        `/api/chat/channels/${channelId}/receipts?messageId=${otherMessage.id}`,
      ),
      alice.token,
    );
    expect(wrongChannel.status).toBe(404);
    expect(wrongChannel.body.code).toBe('message_not_found');

    const invalid = await auth(
      request(app).get(`/api/chat/channels/${channelId}/receipts?messageId=abc`),
      alice.token,
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_message_id');

    const anonymous = await request(app).get(
      `/api/chat/channels/${channelId}/receipts?messageId=${message.id}`,
    );
    expect(anonymous.status).toBe(401);
  });
});

describe('Chat Lot 3 — niveaux de notification', () => {
  it('exclut un canal en none du badge, mentions le conserve', async () => {
    const user = await createUser('Ntf E2E');
    const channelId = await createCustomChannel(`Ntf ${user.id}`, [user.id]);
    const before = await unreadTotal(user.token);

    const none = await setChannelPrefs(user.token, channelId, { notifyLevel: 'none' });
    expect(none.status, JSON.stringify(none.body)).toBe(200);
    expect(none.body.prefs).toMatchObject({
      notifyLevel: 'none',
      muted: true,
    });

    await postMessageOk(adminToken, channelId, { body: 'Message canal en sourdine' });
    expect(await unreadTotal(user.token)).toBe(before);
    const mutedChannel = (await channelsOf(user.token)).find(
      (channel) => channel.id === channelId,
    )!;
    expect(mutedChannel.unread).toBeGreaterThanOrEqual(1);
    expect(mutedChannel.prefs.notifyLevel).toBe('none');

    // Remet le curseur à zéro AVANT de repasser en mentions : sinon le message
    // envoyé pendant `none` réapparaîtrait dans le badge avec le nouveau niveau.
    const read = await markChannelRead(user.token, channelId);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(await unreadTotal(user.token)).toBe(before);

    const mentions = await setChannelPrefs(user.token, channelId, {
      notifyLevel: 'mentions',
    });
    expect(mentions.status, JSON.stringify(mentions.body)).toBe(200);
    expect(mentions.body.prefs).toMatchObject({
      notifyLevel: 'mentions',
      muted: false,
    });

    await postMessageOk(adminToken, channelId, { body: 'Message visible au badge' });
    expect(await unreadTotal(user.token)).toBe(before + 1);

    const all = await setChannelPrefs(user.token, channelId, { notifyLevel: 'all' });
    expect(all.status).toBe(200);
    expect(all.body.prefs.notifyLevel).toBe('all');
  });

  it('refuse un niveau inconnu, la double clé, et normalise l’alias muted', async () => {
    const user = await createUser('Ntf Alias');
    const channelId = await createCustomChannel(`Ntf alias ${user.id}`, [user.id]);

    const unknown = await setChannelPrefs(user.token, channelId, { notifyLevel: 'daily' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('invalid_prefs');

    const both = await setChannelPrefs(user.token, channelId, {
      notifyLevel: 'none',
      muted: true,
    });
    expect(both.status).toBe(400);
    expect(both.body.code).toBe('invalid_prefs');

    const muted = await setChannelPrefs(user.token, channelId, { muted: true });
    expect(muted.status).toBe(200);
    expect(muted.body.prefs).toMatchObject({ notifyLevel: 'none', muted: true });

    const unmuted = await setChannelPrefs(user.token, channelId, { muted: false });
    expect(unmuted.status).toBe(200);
    expect(unmuted.body.prefs).toMatchObject({ notifyLevel: 'all', muted: false });
  });
});

// ---------------------------------------------------------------------------
// Lot 4a — lecture par fil, signets, épingles, filtres et purge des brouillons
// ---------------------------------------------------------------------------

describe('Chat Lot 4a — lecture par fil et invariant du canal', () => {
  it('lit un fil sans toucher au canal, puis la lecture du canal purge les curseurs de fil', async () => {
    const alice = await createUser('L4a Lecture Alice');
    const bob = await createUser('L4a Lecture Bob');
    const channelId = await createCustomChannel('L4a lecture', [alice.id, bob.id]);

    const before = await unreadTotal(alice.token);
    const root = await postMessageOk(bob.token, channelId, { body: 'Racine à lire' });
    const reply = await postMessageOk(bob.token, channelId, {
      body: 'Réponse non lue',
      parentMessageId: root.id,
    });
    // Racine + réponse de Bob : deux non-lus de canal, un seul de fil.
    expect(await unreadTotal(alice.token)).toBe(before + 2);

    let roots = await channelMessagesOk(alice.token, channelId);
    expect(roots.find((message) => message.id === root.id)!.threadUnread).toBe(1);

    const marked = await markThreadReadOf(alice.token, root.id);
    expect(marked.status, JSON.stringify(marked.body)).toBe(200);
    expect(marked.body).toEqual({
      rootMessageId: root.id,
      lastReadMessageId: reply.id,
      threadUnread: 0,
    });

    // Lire le fil ne remet PAS le badge du canal à zéro : la racine de Bob
    // reste non lue, seul le compteur de fil est consommé.
    roots = await channelMessagesOk(alice.token, channelId);
    expect(roots.find((message) => message.id === root.id)!.threadUnread).toBe(0);
    expect(await unreadTotal(alice.token)).toBe(before + 1);

    // Lire le canal efface le badge de fil ET supprime le curseur de fil.
    const read = await markChannelRead(alice.token, channelId);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(await unreadTotal(alice.token)).toBe(0);
    roots = await channelMessagesOk(alice.token, channelId);
    expect(roots.find((message) => message.id === root.id)!.threadUnread).toBe(0);
    const cursors = await db
      .select()
      .from(schema.chatThreadReads)
      .where(
        and(
          eq(schema.chatThreadReads.userId, alice.id),
          eq(schema.chatThreadReads.rootMessageId, root.id),
        ),
      );
    expect(cursors).toEqual([]);

    // Une nouvelle réponse redevient un badge de fil, sans remettre le canal
    // à zéro rétroactivement.
    await postMessageOk(bob.token, channelId, {
      body: 'Réponse après lecture du canal',
      parentMessageId: root.id,
    });
    roots = await channelMessagesOk(alice.token, channelId);
    expect(roots.find((message) => message.id === root.id)!.threadUnread).toBe(1);
    expect(await unreadTotal(alice.token)).toBe(1);

    // Une réponse n'est pas une racine : on ne peut pas marquer son fil lu.
    const replyRead = await markThreadReadOf(alice.token, reply.id);
    expect(replyRead.status).toBe(400);
    expect(replyRead.body.code).toBe('invalid_parent_level');
  });
});

describe('Chat Lot 4a — signets personnels', () => {
  it('bascule, liste et conserve le signet après un tombstone', async () => {
    const alice = await createUser('L4a Signet Alice');
    const bob = await createUser('L4a Signet Bob');
    const channelId = await createCustomChannel('L4a signets', [alice.id, bob.id]);
    const message = await postMessageOk(alice.token, channelId, { body: 'Message à signer' });

    const added = await toggleBookmark(alice.token, message.id);
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body).toEqual({ messageId: message.id, bookmarked: true });

    const mine = await channelMessagesOk(alice.token, channelId);
    expect(mine.find((entry) => entry.id === message.id)!.bookmarked).toBe(true);
    const theirs = await channelMessagesOk(bob.token, channelId);
    expect(theirs.find((entry) => entry.id === message.id)!.bookmarked).toBe(false);

    const page = await bookmarksOf(alice.token);
    expect(page.bookmarks).toEqual([
      expect.objectContaining({
        messageId: message.id,
        rootMessageId: message.id,
        body: 'Message à signer',
        deleted: false,
        channel: expect.objectContaining({ id: channelId }),
      }),
    ]);
    expect((await bookmarksOf(bob.token)).bookmarks).toEqual([]);

    // La suppression logique ne supprime pas le signet : le corps devient nul.
    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${message.id}`),
      alice.token,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    const afterDelete = await bookmarksOf(alice.token);
    expect(afterDelete.bookmarks).toEqual([
      expect.objectContaining({
        messageId: message.id,
        rootMessageId: message.id,
        body: null,
        deleted: true,
      }),
    ]);

    const removed = await toggleBookmark(alice.token, message.id);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body).toEqual({ messageId: message.id, bookmarked: false });
    expect((await bookmarksOf(alice.token)).bookmarks).toEqual([]);
  });
});

describe('Chat Lot 4a — épingles de canal', () => {
  it('épingle une racine, refuse une réponse, isole les directs et désépingle', async () => {
    const alice = await createUser('L4a Épingle Alice');
    const bob = await createUser('L4a Épingle Bob');
    const outsider = await createUser('L4a Épingle Outsider');
    const channelId = await createCustomChannel('L4a épingles', [alice.id, bob.id]);

    const root = await postMessageOk(alice.token, channelId, { body: 'Racine épinglée' });
    const reply = await postMessageOk(bob.token, channelId, {
      body: 'Réponse non épinglable',
      parentMessageId: root.id,
    });

    const pinned = await pinChatMessage(bob.token, channelId, root.id);
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(201);
    expect(pinned.body).toMatchObject({ channelId, messageId: root.id, pinned: true, count: 1 });

    const replay = await pinChatMessage(alice.token, channelId, root.id);
    expect(replay.status, JSON.stringify(replay.body)).toBe(201);
    expect(replay.body).toMatchObject({ pinned: true, count: 1 });

    const list = await listPinsOf(alice.token, channelId);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.pins.map((pin: { messageId: number }) => pin.messageId)).toEqual([root.id]);

    const replyPin = await pinChatMessage(alice.token, channelId, reply.id);
    expect(replyPin.status).toBe(400);
    expect(replyPin.body.code).toBe('pin_requires_root');

    const forbidden = await pinChatMessage(outsider.token, channelId, root.id);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    // Direct : l'admin n'est pas participant, il ne peut ni lire ni écrire.
    const direct = await auth(request(app).post('/api/chat/direct'), alice.token).send({
      userId: bob.id,
    });
    expect(direct.status, JSON.stringify(direct.body)).toBe(201);
    const directChannelId = direct.body.channel.id as number;
    const directRoot = await postMessageOk(alice.token, directChannelId, {
      body: 'Racine du direct',
    });
    const adminPins = await listPinsOf(adminToken, directChannelId);
    expect(adminPins.status).toBe(403);
    expect(adminPins.body.code).toBe('channel_forbidden');
    const adminPin = await pinChatMessage(adminToken, directChannelId, directRoot.id);
    expect(adminPin.status).toBe(403);
    expect(adminPin.body.code).toBe('channel_forbidden');

    const unpinned = await unpinChatMessage(alice.token, channelId, root.id);
    expect(unpinned.status, JSON.stringify(unpinned.body)).toBe(200);
    expect(unpinned.body).toMatchObject({ pinned: false, count: 0 });
    expect((await listPinsOf(alice.token, channelId)).body.pins).toEqual([]);

    const replayUnpin = await unpinChatMessage(alice.token, channelId, root.id);
    expect(replayUnpin.status, JSON.stringify(replayUnpin.body)).toBe(200);
    expect(replayUnpin.body).toMatchObject({ pinned: false, count: 0 });
  });

  it('plafonne à 50 épingles et audite sans diffuser le corps', async () => {
    const owner = await createUser('L4a Plafond');
    const outsider = await createUser('L4a Plafond Outsider');
    const channelId = await createCustomChannel('L4a plafond', [owner.id]);
    const rows = await db
      .insert(schema.chatMessages)
      .values(
        Array.from({ length: 51 }, (_, index) => ({
          channelId,
          authorId: owner.id,
          body: `Message plafond ${index + 1}`,
        })),
      )
      .returning({ id: schema.chatMessages.id });

    for (let index = 0; index < 50; index += 1) {
      const response = await pinChatMessage(owner.token, channelId, rows[index].id);
      expect(response.status, `épingle ${index + 1}: ${JSON.stringify(response.body)}`).toBe(201);
    }

    const overflow = await pinChatMessage(owner.token, channelId, rows[50].id);
    expect(overflow.status).toBe(409);
    expect(overflow.body.code).toBe('pin_limit');

    const list = await listPinsOf(owner.token, channelId);
    expect(list.body.pins).toHaveLength(50);
    expect(list.body.limit).toBe(50);

    const [event] = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.channel.pin'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(1);
    expect(event).toBeTruthy();
    expect(event.payload).toMatchObject({
      channelId,
      messageId: rows[49].id,
      pinned: true,
      byUserId: owner.id,
    });
    expect(event.payload).not.toHaveProperty('body');
    expect(event.visibleUserIds).toEqual(expect.arrayContaining([owner.id, adminId]));
    expect(event.visibleUserIds).not.toContain(outsider.id);
  });
});

describe('Chat Lot 4a — filtres de recherche', () => {
  it('filtre par canal, auteur et date, rejoue les filtres et valide les bornes', async () => {
    const alice = await createUser('L4a Filtre Alice');
    const bob = await createUser('L4a Filtre Bob');
    const outsider = await createUser('L4a Filtre Outsider');
    const channelA = await createCustomChannel('L4a filtre A', [alice.id, bob.id]);
    const channelB = await createCustomChannel('L4a filtre B', [alice.id, bob.id]);
    const marker = `filtre-l4a-${channelA}`;

    const a1 = await postMessageOk(alice.token, channelA, { body: `${marker} A1` });
    const a2 = await postMessageOk(alice.token, channelA, { body: `${marker} A2` });
    const a3 = await postMessageOk(bob.token, channelA, { body: `${marker} A3 Bob` });
    const b1 = await postMessageOk(alice.token, channelB, { body: `${marker} B1` });

    expect(
      (await searchOk(alice.token, marker, `&channelId=${channelA}`)).results.map((row) => row.id),
    ).toEqual([a3.id, a2.id, a1.id]);
    expect(
      (await searchOk(alice.token, marker, `&authorId=${alice.id}`)).results.map((row) => row.id),
    ).toEqual([b1.id, a2.id, a1.id]);
    expect(
      (
        await searchOk(
          alice.token,
          marker,
          `&channelId=${channelA}&authorId=${alice.id}`,
        )
      ).results.map((row) => row.id),
    ).toEqual([a2.id, a1.id]);

    // Pagination : les filtres sont rejoués, B1 ne doit jamais apparaître.
    const first = await searchOk(
      alice.token,
      marker,
      `&channelId=${channelA}&authorId=${alice.id}&limit=1`,
    );
    expect(first.results.map((row) => row.id)).toEqual([a2.id]);
    expect(first.hasMore).toBe(true);
    const second = await searchOk(
      alice.token,
      marker,
      `&channelId=${channelA}&authorId=${alice.id}&limit=1&before=${a2.id}`,
    );
    expect(second.results.map((row) => row.id)).toEqual([a1.id]);
    expect(second.hasMore).toBe(false);

    // Dates bornées côté serveur (jour entier inclus).
    await db
      .update(schema.chatMessages)
      .set({ createdAt: new Date('2026-01-15T10:00:00.000Z') })
      .where(eq(schema.chatMessages.id, a1.id));
    await db
      .update(schema.chatMessages)
      .set({ createdAt: new Date('2026-01-16T10:00:00.000Z') })
      .where(eq(schema.chatMessages.id, a2.id));
    const dated = await searchOk(
      alice.token,
      marker,
      '&from=2026-01-15&to=2026-01-15',
    );
    expect(dated.results.map((row) => row.id)).toEqual([a1.id]);

    // Un canal inaccessible reste refusé même avec le filtre explicite.
    const forbidden = await searchChat(outsider.token, marker, `&channelId=${channelA}`);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    const reversed = await searchChat(alice.token, marker, '&from=2026-02-01&to=2026-01-01');
    expect(reversed.status).toBe(400);
    expect(reversed.body.code).toBe('invalid_date_range');

    const malformed = await searchChat(alice.token, marker, '&from=2026-02-30');
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('invalid_query');

    const badChannel = await searchChat(alice.token, marker, '&channelId=abc');
    expect(badChannel.status).toBe(400);
    expect(badChannel.body.code).toBe('invalid_query');
  });
});

describe('Chat Lot 4a — purge des brouillons', () => {
  it('supprime les brouillons de plus de 30 jours et conserve le récent', async () => {
    const user = await createUser('L4a Purge');
    const channelId = await createCustomChannel('L4a purge', [user.id]);
    const root = await postMessageOk(user.token, channelId, { body: 'Contexte de fil' });

    const staleAt = new Date(Date.now() - 31 * 86_400_000);
    const freshAt = new Date(Date.now() - 86_400_000);
    await db.insert(schema.chatDrafts).values([
      {
        userId: user.id,
        channelId,
        parentMessageId: null,
        body: 'Brouillon abandonné',
        createdAt: staleAt,
        updatedAt: staleAt,
      },
      {
        userId: user.id,
        channelId,
        parentMessageId: root.id,
        body: 'Brouillon récent',
        createdAt: freshAt,
        updatedAt: freshAt,
      },
    ]);

    const result = await purgeStaleChatDrafts();
    expect(result).toEqual({ deleted: 1, batches: 1 });

    const remaining = await db
      .select({ body: schema.chatDrafts.body })
      .from(schema.chatDrafts)
      .where(eq(schema.chatDrafts.userId, user.id));
    expect(remaining).toEqual([{ body: 'Brouillon récent' }]);
  });
});

// ---------------------------------------------------------------------------
// Lot 4b — signalements, modération et notification globale
// ---------------------------------------------------------------------------

const reportMessage = (
  token: string,
  messageId: number,
  payload: Record<string, unknown> = {},
) =>
  auth(request(app).post(`/api/chat/messages/${messageId}/report`), token).send(payload);

const adminReports = (query = '?status=all&limit=100') =>
  auth(request(app).get(`/api/admin/chat/reports${query}`), adminToken);

const decideReport = (
  reportId: number,
  action: 'resolve' | 'dismiss' | 'tombstone',
  payload: Record<string, unknown> = {},
) =>
  auth(
    request(app).post(`/api/admin/chat/reports/${reportId}/${action}`),
    adminToken,
  ).send(payload);

const setGlobalNotify = (token: string, value: unknown) =>
  auth(request(app).put('/api/me/preferences'), token).send({ chatNotifyDefault: value });

async function unreadChannelIds(token: string): Promise<number[]> {
  const res = await auth(request(app).get('/api/chat/unread'), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.channels as Array<{ channelId: number }>).map((entry) => entry.channelId);
}

async function mentionNotifications(token: string): Promise<any[]> {
  const res = await auth(request(app).get('/api/notifications?unread=1'), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.notifications as Array<{ kind: string }>).filter(
    (item) => item.kind === 'chat.mention',
  );
}

describe('Chat Lot 4b — création et validations de signalement', () => {
  it('valide motif, note, permissions, propre message, suppression et doublon', async () => {
    const alice = await createUser('L4b Report Alice');
    const bob = await createUser('L4b Report Bob');
    const outsider = await createUser('L4b Report Outsider');
    const channelId = await createCustomChannel('L4b signalements', [alice.id, bob.id]);
    const message = await postMessageOk(alice.token, channelId, {
      body: 'Message signalable Lot 4b',
    });

    const invalidReason = await reportMessage(bob.token, message.id, { reason: 'abuse' });
    expect(invalidReason.status, JSON.stringify(invalidReason.body)).toBe(400);
    expect(invalidReason.body.code).toBe('invalid_report');

    const invalidNote = await reportMessage(bob.token, message.id, {
      reason: 'spam',
      note: 'x'.repeat(501),
    });
    expect(invalidNote.status, JSON.stringify(invalidNote.body)).toBe(400);
    expect(invalidNote.body.code).toBe('invalid_report');

    const invalidId = await auth(
      request(app).post('/api/chat/messages/not-a-number/report'),
      bob.token,
    ).send({ reason: 'spam' });
    expect(invalidId.status, JSON.stringify(invalidId.body)).toBe(400);
    expect(invalidId.body.code).toBe('invalid_message_id');

    const own = await reportMessage(alice.token, message.id, { reason: 'other' });
    expect(own.status, JSON.stringify(own.body)).toBe(400);
    expect(own.body.code).toBe('cannot_report_own');

    const doomed = await postMessageOk(alice.token, channelId, {
      body: 'Message déjà supprimé',
    });
    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${doomed.id}`),
      alice.token,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    const deletedReport = await reportMessage(bob.token, doomed.id, { reason: 'offensive' });
    expect(deletedReport.status, JSON.stringify(deletedReport.body)).toBe(409);
    expect(deletedReport.body.code).toBe('message_deleted');

    const first = await reportMessage(bob.token, message.id, {
      reason: 'spam',
      note: 'Note privée du signalant',
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.report).toMatchObject({
      messageId: message.id,
      status: 'pending',
    });
    expect(JSON.stringify(first.body)).not.toContain('Message signalable Lot 4b');

    const duplicate = await reportMessage(bob.token, message.id, { reason: 'spam' });
    expect(duplicate.status, JSON.stringify(duplicate.body)).toBe(409);
    expect(duplicate.body.code).toBe('already_reported');

    const forbidden = await reportMessage(outsider.token, message.id, { reason: 'spam' });
    expect(forbidden.status, JSON.stringify(forbidden.body)).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    const missing = await reportMessage(bob.token, 99_999_999, { reason: 'spam' });
    expect(missing.status, JSON.stringify(missing.body)).toBe(404);
    expect(missing.body.code).toBe('message_not_found');
  });
});

describe('Chat Lot 4b — confidentialité des DM et modération', () => {
  it('ne divulgue aucun corps de DM dans la file et permet un tombstone admin', async () => {
    const alice = await createUser('L4b DM Alice');
    const bob = await createUser('L4b DM Bob');
    const direct = await auth(request(app).post('/api/chat/direct'), alice.token).send({
      userId: bob.id,
    });
    expect(direct.status, JSON.stringify(direct.body)).toBe(201);
    const dmChannelId = direct.body.channel.id as number;

    const secret = `SECRET-DM-LOT4B-${Date.now()}`;
    const dmMessage = await postMessageOk(bob.token, dmChannelId, {
      body: `${secret} contenu privé`,
    });
    const created = await reportMessage(alice.token, dmMessage.id, {
      reason: 'harassment',
      note: 'Signalement direct',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const page = await adminReports();
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    const item = (page.body.reports as any[]).find(
      (entry) => entry.id === created.body.report.id,
    );
    expect(item).toBeTruthy();
    expect(item).toMatchObject({
      messageId: dmMessage.id,
      status: 'pending',
      messageDeleted: false,
      messagePreview: null,
    });
    expect(item.channel).toMatchObject({ id: dmChannelId, kind: 'direct' });
    expect(JSON.stringify(item)).not.toContain(secret);

    // L'admin non participant ne peut pas ouvrir le direct : la file ne doit
    // donc jamais lui livrer le corps, même par un aperçu.
    const adminRead = await channelMessages(adminToken, dmChannelId);
    expect(adminRead.status, JSON.stringify(adminRead.body)).toBe(403);
    expect(adminRead.body.code).toBe('channel_forbidden');

    const tombstone = await decideReport(created.body.report.id, 'tombstone', {
      resolutionNote: 'DM modéré',
    });
    expect(tombstone.status, JSON.stringify(tombstone.body)).toBe(200);
    expect(tombstone.body.message).toMatchObject({
      id: dmMessage.id,
      channelId: dmChannelId,
    });
    expect(JSON.stringify(tombstone.body)).not.toContain(secret);

    const deletedEvents = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.message.deleted'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(30);
    const event = deletedEvents.find(
      (row: any) => row.payload?.messageId === dmMessage.id,
    );
    expect(event).toBeTruthy();
    expect(event!.payload).toMatchObject({
      channelId: dmChannelId,
      messageId: dmMessage.id,
      authorId: bob.id,
      source: 'report',
    });
    expect(JSON.stringify(event!.payload)).not.toContain(secret);
    expect(event!.visibleUserIds).toEqual(expect.arrayContaining([alice.id, bob.id]));
    expect(event!.visibleUserIds).not.toContain(adminId);

    const [messageAudit] = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'chat_message'),
          eq(schema.auditLog.entityId, dmMessage.id),
          eq(schema.auditLog.action, 'delete'),
        ),
      )
      .orderBy(desc(schema.auditLog.id))
      .limit(1);
    expect(messageAudit).toBeTruthy();
    expect(messageAudit.after).toMatchObject({
      source: 'report',
      channelId: dmChannelId,
      authorId: bob.id,
    });
    expect(JSON.stringify(messageAudit)).not.toContain(secret);
    expect((messageAudit.after as Record<string, unknown>).body).toBeUndefined();

    const after = await channelMessagesOk(bob.token, dmChannelId);
    const tombstoned = after.find((entry) => entry.id === dmMessage.id)!;
    expect(tombstoned.body).toBe('');
    expect(tombstoned.deletedAt).toBeTruthy();

    const afterPage = await adminReports();
    const afterItem = (afterPage.body.reports as any[]).find(
      (entry) => entry.id === created.body.report.id,
    );
    expect(afterItem).toMatchObject({
      status: 'resolved',
      messageDeleted: true,
      messagePreview: null,
    });
  });
});

describe('Chat Lot 4b — décisions de modération et audit sans corps', () => {
  it('résout, rejette et tombe des signalements, avec audit et SSE minimaux', async () => {
    const stamp = Date.now();
    const alice = await createUser('L4b Mod Alice');
    const bob = await createUser('L4b Mod Bob');
    const outsider = await createUser('L4b Mod Outsider');
    const channelId = await createCustomChannel('L4b modération', [alice.id, bob.id]);

    const secret1 = `SECRET-MOD-1-${stamp}`;
    const secret2 = `SECRET-MOD-2-${stamp}`;
    const secret3 = `SECRET-MOD-3-${stamp}`;
    const message1 = await postMessageOk(alice.token, channelId, { body: secret1 });
    const message2 = await postMessageOk(alice.token, channelId, { body: secret2 });
    const message3 = await postMessageOk(alice.token, channelId, { body: secret3 });

    const report1 = await reportMessage(bob.token, message1.id, {
      reason: 'spam',
      note: `NOTE-SIGNALEMENT-${stamp}`,
    });
    const report2 = await reportMessage(bob.token, message2.id, { reason: 'offensive' });
    const report3 = await reportMessage(bob.token, message3.id, {
      reason: 'harassment',
      note: `NOTE-TOMBSTONE-${stamp}`,
    });
    expect([report1.status, report2.status, report3.status]).toEqual([201, 201, 201]);

    const nonAdmin = await auth(
      request(app).get('/api/admin/chat/reports'),
      alice.token,
    );
    expect(nonAdmin.status, JSON.stringify(nonAdmin.body)).toBe(403);
    // Refus du routeur `requireRole('admin')` : pas de `code`, seulement le
    // message générique de politique d'accès.
    expect(nonAdmin.body.error).toContain('Accès interdit');

    const resolved = await decideReport(report1.body.report.id, 'resolve', {
      resolutionNote: `NOTE-RESOLUTION-${stamp}`,
    });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body.report).toMatchObject({
      id: report1.body.report.id,
      messageId: message1.id,
      status: 'resolved',
      resolvedBy: adminId,
      resolutionNote: `NOTE-RESOLUTION-${stamp}`,
    });
    expect(JSON.stringify(resolved.body)).not.toContain(secret1);

    const replay = await decideReport(report1.body.report.id, 'resolve');
    expect(replay.status, JSON.stringify(replay.body)).toBe(409);
    expect(replay.body.code).toBe('already_decided');

    const dismissed = await decideReport(report2.body.report.id, 'dismiss', {
      resolutionNote: 'Bruit de fond',
    });
    expect(dismissed.status, JSON.stringify(dismissed.body)).toBe(200);
    expect(dismissed.body.report).toMatchObject({
      status: 'dismissed',
      resolvedBy: adminId,
    });

    const tombstone = await decideReport(report3.body.report.id, 'tombstone');
    expect(tombstone.status, JSON.stringify(tombstone.body)).toBe(200);
    expect(tombstone.body.report).toMatchObject({
      status: 'resolved',
      messageId: message3.id,
      resolvedBy: adminId,
      resolutionNote: 'Message supprimé par la modération',
    });
    expect(JSON.stringify(tombstone.body)).not.toContain(secret3);

    const messages = await channelMessagesOk(bob.token, channelId);
    expect(messages.find((entry) => entry.id === message1.id)!.body).toBe(secret1);
    expect(messages.find((entry) => entry.id === message2.id)!.body).toBe(secret2);
    const tombstoned = messages.find((entry) => entry.id === message3.id)!;
    expect(tombstoned.body).toBe('');
    expect(tombstoned.deletedAt).toBeTruthy();

    const [createAudit] = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'chat_message_report'),
          eq(schema.auditLog.entityId, report1.body.report.id),
          eq(schema.auditLog.action, 'create'),
        ),
      )
      .orderBy(desc(schema.auditLog.id))
      .limit(1);
    expect(createAudit).toBeTruthy();
    expect(createAudit.after).toMatchObject({
      messageId: message1.id,
      channelId,
      reason: 'spam',
      status: 'pending',
    });
    expect(JSON.stringify(createAudit)).not.toContain(secret1);
    expect(JSON.stringify(createAudit)).not.toContain(`NOTE-SIGNALEMENT-${stamp}`);

    const [resolveAudit] = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'chat_message_report'),
          eq(schema.auditLog.entityId, report1.body.report.id),
          eq(schema.auditLog.action, 'resolve'),
        ),
      )
      .orderBy(desc(schema.auditLog.id))
      .limit(1);
    expect(resolveAudit).toBeTruthy();
    expect(resolveAudit.after).toMatchObject({
      status: 'resolved',
      resolvedBy: adminId,
      messageId: message1.id,
    });
    expect(JSON.stringify(resolveAudit)).not.toContain(secret1);
    expect(JSON.stringify(resolveAudit)).not.toContain(`NOTE-RESOLUTION-${stamp}`);

    const [deleteAudit] = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'chat_message'),
          eq(schema.auditLog.entityId, message3.id),
          eq(schema.auditLog.action, 'delete'),
        ),
      )
      .orderBy(desc(schema.auditLog.id))
      .limit(1);
    expect(deleteAudit).toBeTruthy();
    expect(deleteAudit.after).toMatchObject({
      source: 'report',
      reportId: report3.body.report.id,
      channelId,
      authorId: alice.id,
    });
    expect(JSON.stringify(deleteAudit)).not.toContain(secret3);
    expect((deleteAudit.after as Record<string, unknown>).body).toBeUndefined();

    const deletedEvents = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.message.deleted'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(30);
    const event = deletedEvents.find(
      (row: any) => row.payload?.messageId === message3.id,
    );
    expect(event).toBeTruthy();
    expect(event!.payload).toMatchObject({
      source: 'report',
      reportId: report3.body.report.id,
      channelId,
    });
    expect(JSON.stringify(event!.payload)).not.toContain(secret3);
    expect(event!.visibleUserIds).toEqual(expect.arrayContaining([alice.id, bob.id]));
    expect(event!.visibleUserIds).not.toContain(outsider.id);
  });
});

describe('Chat Lot 4b — notification globale et préférences', () => {
  it('applique le défaut global puis le choix explicite du canal', async () => {
    const user = await createUser('L4b Notify Default');
    const channelId = await createCustomChannel('L4b défaut global', [user.id]);

    const me = await auth(request(app).get('/api/auth/me'), user.token);
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect(me.body.chatNotifyDefault).toBe('all');

    const none = await setGlobalNotify(user.token, 'none');
    expect(none.status, JSON.stringify(none.body)).toBe(200);
    expect(none.body).toMatchObject({ id: user.id, chatNotifyDefault: 'none' });
    const meNone = await auth(request(app).get('/api/auth/me'), user.token);
    expect(meNone.body.chatNotifyDefault).toBe('none');

    let channel = (await channelsOf(user.token)).find((entry) => entry.id === channelId)!;
    expect((channel.prefs as any).notifyLevel).toBe('none');
    expect(channel.prefs.muted).toBe(true);

    await postMessageOk(adminToken, channelId, {
      body: 'Message ignoré par le défaut global',
    });
    expect(await unreadChannelIds(user.token)).not.toContain(channelId);
    channel = (await channelsOf(user.token)).find((entry) => entry.id === channelId)!;
    expect(channel.unread).toBeGreaterThanOrEqual(1);

    // Le choix explicite `all` du canal prime sur le défaut global `none`.
    const explicitAll = await setChannelPrefs(user.token, channelId, {
      notifyLevel: 'all',
    });
    expect(explicitAll.status, JSON.stringify(explicitAll.body)).toBe(200);
    expect(explicitAll.body.prefs).toMatchObject({ notifyLevel: 'all', muted: false });
    expect(await unreadChannelIds(user.token)).toContain(channelId);

    // Inversement, `none` explicite prime sur un défaut global `all`.
    const all = await setGlobalNotify(user.token, 'all');
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    const explicitNone = await setChannelPrefs(user.token, channelId, {
      notifyLevel: 'none',
    });
    expect(explicitNone.status, JSON.stringify(explicitNone.body)).toBe(200);
    expect(explicitNone.body.prefs).toMatchObject({ notifyLevel: 'none', muted: true });
    expect(await unreadChannelIds(user.token)).not.toContain(channelId);
  });

  it('ne fige pas le niveau quand seul pinned change', async () => {
    const user = await createUser('L4b Notify Pinned');
    const channelId = await createCustomChannel('L4b pin global', [user.id]);

    await setGlobalNotify(user.token, 'none');
    const pinned = await setChannelPrefs(user.token, channelId, { pinned: true });
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
    expect(pinned.body.prefs).toMatchObject({
      pinned: true,
      notifyLevel: 'none',
      muted: true,
    });

    await setGlobalNotify(user.token, 'mentions');
    const channel = (await channelsOf(user.token)).find((entry) => entry.id === channelId)!;
    expect((channel.prefs as any).notifyLevel).toBe('mentions');
    expect(channel.prefs.muted).toBe(false);
  });

  it('ne notifie que les mentions autorisées par le niveau effectif', async () => {
    const alice = await createUser('L4b Notif Alice');
    const bob = await createUser('L4b Notif Bob');
    const channelId = await createCustomChannel('L4b notifications', [alice.id, bob.id]);

    await setGlobalNotify(bob.token, 'none');
    await postMessageOk(alice.token, channelId, {
      body: '@Bob première mention silencieuse',
      mentions: [bob.id],
    });
    expect(await mentionNotifications(bob.token)).toHaveLength(0);

    const explicit = await setChannelPrefs(bob.token, channelId, {
      notifyLevel: 'mentions',
    });
    expect(explicit.status, JSON.stringify(explicit.body)).toBe(200);
    await postMessageOk(alice.token, channelId, {
      body: '@Bob mention autorisée',
      mentions: [bob.id],
    });
    expect(await mentionNotifications(bob.token)).toHaveLength(1);

    await setGlobalNotify(bob.token, 'all');
    await setChannelPrefs(bob.token, channelId, { notifyLevel: 'none' });
    await postMessageOk(alice.token, channelId, {
      body: '@Bob mention coupée par le canal',
      mentions: [bob.id],
    });
    expect(await mentionNotifications(bob.token)).toHaveLength(1);
  });

  it('valide strictement PUT /api/me/preferences et expose les trois valeurs', async () => {
    const user = await createUser('L4b Notify Validation');

    for (const body of [
      {},
      { chatNotifyDefault: 'daily' },
      { chatNotifyDefault: null },
      { chatNotifyDefault: 3 },
      { chatNotifyDefault: 'all', userId: adminId },
    ]) {
      const res = await auth(request(app).put('/api/me/preferences'), user.token).send(body);
      expect(res.status, `corps ${JSON.stringify(body)}`).toBe(400);
      expect(res.body.code, `corps ${JSON.stringify(body)}`).toBe('invalid_preferences');
    }

    const me = await auth(request(app).get('/api/auth/me'), user.token);
    expect(me.body.chatNotifyDefault).toBe('all');

    for (const level of ['none', 'mentions', 'all'] as const) {
      const res = await setGlobalNotify(user.token, level);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ id: user.id, chatNotifyDefault: level });
      const after = await auth(request(app).get('/api/auth/me'), user.token);
      expect(after.body.chatNotifyDefault).toBe(level);
    }
  });
});

describe('Chat Lot 4b — quota de signalements', () => {
  it('bloque au 11e signalement en 15 minutes (IP + utilisateur)', async () => {
    const user = await createUser('L4b Quota');
    const channelId = await createCustomChannel('L4b quota', [user.id]);
    const message = await postMessageOk(adminToken, channelId, {
      body: 'Cible du quota Lot 4b',
    });

    for (let index = 0; index < 10; index += 1) {
      const res = await reportMessage(user.token, message.id, { reason: 'spam' });
      // Le premier crée, les suivants sont des doublons : les deux comptent.
      expect([201, 409], `appel ${index} : ${JSON.stringify(res.body)}`).toContain(res.status);
    }

    const limited = await reportMessage(user.token, message.id, { reason: 'spam' });
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ code: 'rate_limited', scope: 'route' });
    expect(limited.body.retryAfter).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Lot 4c — transferts, notes vocales et rétention des signalements
// ---------------------------------------------------------------------------

const WEBM_AUDIO = Buffer.concat([
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
  Buffer.from('fake-webm-audio-payload'),
]);
const MP4_AUDIO = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypM4A '),
  Buffer.from('fake-m4a-audio-payload'),
]);
const OGG_AUDIO = Buffer.concat([
  Buffer.from('OggS', 'ascii'),
  Buffer.from('fake-ogg-audio-payload'),
]);

function forward(
  token: string,
  messageId: number,
  channelIds: unknown,
) {
  return auth(
    request(app).post(`/api/chat/messages/${messageId}/forward`),
    token,
  ).send({ channelIds });
}

async function forwardedCopies(channelId: number, sourceId: number) {
  return db
    .select({ id: schema.chatMessages.id })
    .from(schema.chatMessages)
    .where(
      and(
        eq(schema.chatMessages.channelId, channelId),
        eq(schema.chatMessages.forwardedFromMessageId, sourceId),
      ),
    );
}

describe('Chat Lot 4c — transfert de messages', () => {
  it('transfère le corps seul, applique permissions, lots et atomicité', async () => {
    const stamp = Date.now();
    const alice = await createUser('L4c Forward Alice');
    const bob = await createUser('L4c Forward Bob');
    const carol = await createUser('L4c Forward Carol');

    const sourceChannel = await createCustomChannel('L4c source', [alice.id, bob.id]);
    const targetOne = await createCustomChannel('L4c cible un', [alice.id, bob.id]);
    const targetTwo = await createCustomChannel('L4c cible deux', [alice.id, bob.id]);
    const carolOnly = await createCustomChannel('L4c cible carol', [carol.id]);

    // La source porte un corps, une mention et une pièce jointe : la copie ne
    // doit transporter que le corps.
    const attachment = await uploadImageOk(bob.token, sourceChannel, PNG, 'source.png');
    const secret = `SECRET-FORWARD-${stamp}`;
    const source = await postMessageOk(bob.token, sourceChannel, {
      body: `${secret} texte transférable`,
      mentions: [alice.id],
      attachmentIds: [attachment.id],
    });
    const sourceBody = `${secret} texte transférable`;

    const sent = await forward(alice.token, source.id, [targetOne, targetTwo]);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.messages).toHaveLength(2);
    const byChannel = new Map(
      (sent.body.messages as Array<Record<string, any>>).map((message) => [
        message.channelId,
        message,
      ]),
    );
    for (const channelId of [targetOne, targetTwo]) {
      expect(byChannel.get(channelId)).toMatchObject({
        channelId,
        authorId: alice.id,
        body: sourceBody,
        mentions: [],
        parentMessageId: null,
        forwardedFromMessageId: source.id,
        forwardedFromAuthorId: bob.id,
        forwardedFromAuthorName: bob.name,
        attachments: [],
      });
    }

    // Aucune pièce jointe n'a suivi la copie.
    expect(await forwardedCopies(targetOne, source.id)).toHaveLength(1);
    const targetRows = await db
      .select({ attachments: schema.chatAttachments.id })
      .from(schema.chatAttachments)
      .innerJoin(
        schema.chatMessages,
        eq(schema.chatAttachments.messageId, schema.chatMessages.id),
      )
      .where(eq(schema.chatMessages.channelId, targetOne));
    expect(targetRows).toEqual([]);

    // Audit et SSE par copie, sans corps.
    const copyId = byChannel.get(targetOne)!.id as number;
    const [audit] = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'chat_message'),
          eq(schema.auditLog.entityId, copyId),
          eq(schema.auditLog.action, 'forward'),
        ),
      )
      .orderBy(desc(schema.auditLog.id))
      .limit(1);
    expect(audit).toBeTruthy();
    expect(JSON.stringify(audit)).not.toContain(secret);
    const events = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.message'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(30);
    const event = events.find(
      (row: any) => row.payload?.messageId === copyId,
    );
    expect(event).toBeTruthy();
    expect(event!.visibleUserIds).toEqual(expect.arrayContaining([alice.id, bob.id]));
    expect(event!.visibleUserIds).not.toContain(carol.id);
    expect(JSON.stringify(event!.payload)).not.toContain(secret);

    // Source inaccessible : refus avant toute écriture.
    const forbidden = await forward(carol.token, source.id, [carolOnly]);
    expect(forbidden.status, JSON.stringify(forbidden.body)).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');
    expect(await forwardedCopies(carolOnly, source.id)).toHaveLength(0);

    // Un direct n'est transférable que par ses participants, jamais par un
    // admin non participant.
    const direct = await auth(request(app).post('/api/chat/direct'), alice.token).send({
      userId: bob.id,
    });
    expect(direct.status, JSON.stringify(direct.body)).toBe(201);
    const directId = direct.body.channel.id as number;
    const dmSource = await postMessageOk(alice.token, directId, {
      body: `SECRET-DM-FORWARD-${stamp}`,
    });
    const adminDenied = await forward(adminToken, dmSource.id, [targetOne]);
    expect(adminDenied.status, JSON.stringify(adminDenied.body)).toBe(403);
    expect(adminDenied.body.code).toBe('channel_forbidden');
    const participantAllowed = await forward(bob.token, dmSource.id, [targetOne]);
    expect(participantAllowed.status, JSON.stringify(participantAllowed.body)).toBe(201);
    expect(participantAllowed.body.messages[0]).toMatchObject({
      channelId: targetOne,
      forwardedFromMessageId: dmSource.id,
      forwardedFromAuthorId: alice.id,
    });

    // Plus de cinq cibles et lot partiel refusé sans écriture.
    const tooMany = await forward(alice.token, source.id, [
      targetOne,
      targetTwo,
      carolOnly,
      sourceChannel,
      generalChannelId,
      adminChannelId,
    ]);
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.code).toBe('too_many_forward_targets');

    const partialSource = await postMessageOk(bob.token, sourceChannel, {
      body: `SECRET-PARTIAL-${stamp}`,
    });
    const partial = await forward(alice.token, partialSource.id, [targetTwo, carolOnly]);
    expect(partial.status, JSON.stringify(partial.body)).toBe(403);
    expect(partial.body.code).toBe('channel_forbidden');
    expect(await forwardedCopies(targetTwo, partialSource.id)).toHaveLength(0);
    expect(await forwardedCopies(carolOnly, partialSource.id)).toHaveLength(0);
  });
});

describe('Chat Lot 4c — notes vocales', () => {
  it('accepte WebM, MP4 et OGG par signature et sert les octets audio', async () => {
    const alice = await createUser('L4c Voice Alice');
    const bob = await createUser('L4c Voice Bob');
    const channelId = await createCustomChannel('L4c vocal', [alice.id, bob.id]);

    const webm = await uploadImageOk(
      alice.token,
      channelId,
      WEBM_AUDIO,
      'note-vocale.webm',
      'application/octet-stream',
    );
    expect(webm).toMatchObject({ mime: 'audio/webm', size: WEBM_AUDIO.length });

    const mp4 = await uploadImageOk(
      alice.token,
      channelId,
      MP4_AUDIO,
      'note-vocale.m4a',
      'audio/mp4',
    );
    expect(mp4.mime).toBe('audio/mp4');

    const ogg = await uploadImageOk(
      alice.token,
      channelId,
      OGG_AUDIO,
      'note-vocale.ogg',
      'text/plain',
    );
    expect(ogg.mime).toBe('audio/ogg');

    const sent = await postMessage(alice.token, channelId, {
      body: 'Note vocale',
      attachmentIds: [webm.id],
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.message.attachments).toEqual([
      { id: webm.id, filename: 'note-vocale.webm', mime: 'audio/webm', size: WEBM_AUDIO.length, kind: 'audio' },
    ]);

    const served = await auth(
      request(app).get(`/api/chat/attachments/${webm.id}`),
      bob.token,
    );
    expect(served.status, JSON.stringify(served.body)).toBe(200);
    expect(served.headers['content-type']).toContain('audio/webm');
    expect(served.headers['content-length']).toBe(String(WEBM_AUDIO.length));
    expect(served.headers['x-content-type-options']).toBe('nosniff');
    expect(served.headers['content-security-policy']).toBe("default-src 'none'");
    expect(served.headers['cache-control']).toBe('private, no-store');
    expect(served.headers['content-disposition']).toContain('inline');
    expect(served.headers['content-disposition']).toContain('note-vocale.webm');
    expect(Buffer.from(served.body).equals(WEBM_AUDIO)).toBe(true);
  });
});

describe('Chat Lot 4c — rétention des signalements traités', () => {
  it('purge resolved/dismissed de plus de 365 jours, jamais les pending', async () => {
    const user = await createUser('L4c Retention');
    const channelId = await createCustomChannel('L4c rétention', [user.id]);

    const messageFor = async (label: string) =>
      postMessageOk(user.token, channelId, { body: `Report retention ${label}` });

    const oldResolvedMessage = await messageFor('old-resolved');
    const oldDismissedMessage = await messageFor('old-dismissed');
    const recentResolvedMessage = await messageFor('recent-resolved');
    const oldPendingMessage = await messageFor('old-pending');

    const at = (days: number) => new Date(Date.now() - days * 86_400_000);
    await db.insert(schema.chatMessageReports).values([
      {
        messageId: oldResolvedMessage.id,
        reporterId: user.id,
        reason: 'spam',
        status: 'resolved',
        resolvedAt: at(400),
        resolvedBy: adminId,
        createdAt: at(401),
      },
      {
        messageId: oldDismissedMessage.id,
        reporterId: user.id,
        reason: 'offensive',
        status: 'dismissed',
        resolvedAt: at(800),
        resolvedBy: adminId,
        createdAt: at(801),
      },
      {
        messageId: recentResolvedMessage.id,
        reporterId: user.id,
        reason: 'harassment',
        status: 'resolved',
        resolvedAt: at(10),
        resolvedBy: adminId,
        createdAt: at(11),
      },
      {
        messageId: oldPendingMessage.id,
        reporterId: user.id,
        reason: 'other',
        status: 'pending',
        resolvedAt: null,
        createdAt: at(500),
      },
    ]);

    const result = await purgeStaleChatReports();
    expect(result).toEqual({ deleted: 2, resolved: 1, dismissed: 1, batches: 1 });

    const remaining = await db
      .select({
        messageId: schema.chatMessageReports.messageId,
        status: schema.chatMessageReports.status,
      })
      .from(schema.chatMessageReports)
      .where(
        and(
          eq(schema.chatMessageReports.reporterId, user.id),
        ),
      )
      .orderBy(schema.chatMessageReports.id);
    expect(remaining).toEqual([
      { messageId: recentResolvedMessage.id, status: 'resolved' },
      { messageId: oldPendingMessage.id, status: 'pending' },
    ]);
  });
});

describe('Chat Lot 4d — documents, bornes et quota', () => {
  it('accepte PDF/ZIP par signature, les sert en téléchargement et refuse HTML/SVG', async () => {
    const alice = await createUser('L4d Doc Alice');
    const bob = await createUser('L4d Doc Bob');
    const channelId = await createCustomChannel('L4d documents', [alice.id, bob.id]);

    const pdf = await uploadImageOk(
      alice.token,
      channelId,
      PDF,
      'contrat.pdf',
      'application/pdf',
    );
    expect(pdf).toMatchObject({
      filename: 'contrat.pdf',
      mime: 'application/pdf',
      size: PDF.length,
      kind: 'file',
    });

    const zip = await uploadImageOk(
      alice.token,
      channelId,
      ZIP,
      'archive.zip',
      'application/zip',
    );
    expect(zip).toMatchObject({ mime: 'application/zip', kind: 'file' });

    const sent = await postMessage(alice.token, channelId, {
      attachmentIds: [pdf.id],
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);

    const served = await auth(
      request(app).get(`/api/chat/attachments/${pdf.id}`),
      bob.token,
    );
    expect(served.status, JSON.stringify(served.body)).toBe(200);
    expect(served.headers['content-type']).toContain('application/pdf');
    expect(served.headers['content-length']).toBe(String(PDF.length));
    expect(served.headers['content-disposition']).toContain('attachment');
    expect(served.headers['content-disposition']).toContain('contrat.pdf');
    expect(served.headers['x-content-type-options']).toBe('nosniff');
    expect(served.headers['content-security-policy']).toBe("default-src 'none'");
    expect(served.headers['cache-control']).toBe('private, no-store');
    expect(Buffer.from(served.body).equals(PDF)).toBe(true);

    // HTML et SVG déguisés en PDF : le sniff binaire gagne, refus 415.
    for (const payload of [HTML, SVG]) {
      const refused = await uploadImage(
        alice.token,
        channelId,
        payload,
        'faux.pdf',
        'application/pdf',
      );
      expect(refused.status, JSON.stringify(refused.body)).toBe(415);
      expect(refused.body.code).toBe('unsupported_attachment_type');
    }
  });

  it('applique 2 Mio aux images/audio et 10 Mio aux documents', async () => {
    const alice = await createUser('L4d Bornes Alice');
    const channelId = await createCustomChannel('L4d bornes', [alice.id]);

    const bigImage = await uploadImage(
      alice.token,
      channelId,
      Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]),
      'enorme.png',
    );
    expect(bigImage.status).toBe(413);
    expect(bigImage.body.code).toBe('attachment_too_large');

    const bigAudio = await uploadImage(
      alice.token,
      channelId,
      Buffer.concat([WEBM_AUDIO, Buffer.alloc(2 * 1024 * 1024)]),
      'longue.webm',
    );
    expect(bigAudio.status).toBe(413);
    expect(bigAudio.body.code).toBe('attachment_too_large');

    // Un PDF juste sous 10 Mio passe ; au-delà, le plafond dur de multer refuse.
    const exactDocument = Buffer.alloc(10 * 1024 * 1024 - 1, 0x20);
    exactDocument.write('%PDF-1.7\n', 0, 'ascii');
    const exact = await uploadImageOk(
      alice.token,
      channelId,
      exactDocument,
      'gros.pdf',
      'application/pdf',
    );
    expect(exact.size).toBe(exactDocument.length);
    expect(exact.kind).toBe('file');

    const tooBig = await uploadImage(
      alice.token,
      channelId,
      Buffer.concat([exactDocument, Buffer.alloc(2)]),
      'trop-gros.pdf',
      'application/pdf',
    );
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.code).toBe('attachment_too_large');
  });

  it('refuse au-delà du quota glissant avec 429 et Retry-After', async () => {
    const alice = await createUser('L4d Quota Alice');
    const channelId = await createCustomChannel('L4d quota', [alice.id]);

    vi.stubEnv('CHAT_ATTACHMENT_QUOTA_BYTES', String(PNG.length));
    vi.stubEnv('CHAT_ATTACHMENT_QUOTA_WINDOW_HOURS', '24');
    try {
      const first = await uploadImageOk(alice.token, channelId, PNG, 'quota-ok.png');
      expect(first.size).toBe(PNG.length);

      const blocked = await uploadImage(alice.token, channelId, PNG, 'quota-refus.png');
      expect(blocked.status, JSON.stringify(blocked.body)).toBe(429);
      expect(blocked.body.code).toBe('attachment_quota_exceeded');
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

      const rows = await db
        .select({ id: schema.chatAttachments.id })
        .from(schema.chatAttachments)
        .where(eq(schema.chatAttachments.uploaderId, alice.id));
      expect(rows).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('replie les nouveaux uploads sur la base quand S3 est incomplet', async () => {
    const alice = await createUser('L4d Repli Alice');
    const channelId = await createCustomChannel('L4d repli', [alice.id]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.stubEnv('CHAT_STORAGE_DRIVER', 's3');
    vi.stubEnv('CHAT_S3_ENDPOINT', '');
    vi.stubEnv('CHAT_S3_BUCKET', '');
    vi.stubEnv('CHAT_S3_ACCESS_KEY_ID', '');
    vi.stubEnv('CHAT_S3_SECRET_ACCESS_KEY', '');
    resetChatStorage();
    try {
      const pdf = await uploadImageOk(
        alice.token,
        channelId,
        PDF,
        'repli.pdf',
        'application/pdf',
      );
      const [row] = await db
        .select({
          storageDriver: schema.chatAttachments.storageDriver,
          storageKey: schema.chatAttachments.storageKey,
          data: schema.chatAttachments.data,
        })
        .from(schema.chatAttachments)
        .where(eq(schema.chatAttachments.id, pdf.id));

      expect(row.storageDriver).toBe('db');
      expect(row.storageKey).toBeNull();
      expect(Buffer.from(row.data).equals(PDF)).toBe(true);
      expect(warn.mock.calls.some((call) => String(call[0]).includes('repli'))).toBe(true);
    } finally {
      resetChatStorage();
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });
});

describe('Chat Lot 4d — purge des objets et cascade', () => {
  it('supprime l’objet S3 d’un orphelin purgé (stockage injecté)', async () => {
    const alice = await createUser('L4d Orphelin Alice');
    const channelId = await createCustomChannel('L4d orphelin', [alice.id]);
    const key = `chat/${channelId}/orphelin-e2e.pdf`;
    const [orphan] = await db
      .insert(schema.chatAttachments)
      .values({
        channelId,
        messageId: null,
        uploaderId: alice.id,
        filename: 'orphelin.pdf',
        mime: 'application/pdf',
        storageDriver: 's3',
        storageKey: key,
        sha256: null,
        kind: 'file',
        size: PDF.length,
        data: null,
        createdAt: new Date(Date.now() - 48 * 3_600_000),
      })
      .returning({ id: schema.chatAttachments.id });

    const deletedKeys: string[] = [];
    const storage = {
      driver: 's3',
      put: async () => {
        throw new Error('put non attendu');
      },
      get: async () => {
        throw new Error('get non attendu');
      },
      delete: async (row: { storageKey: string | null }) => {
        if (row.storageKey) deletedKeys.push(row.storageKey);
      },
    } as unknown as ChatStorage;

    const result = await purgeOrphanChatAttachments({
      hours: 24,
      batch: 50,
      maxBatches: 5,
      storage,
    });
    expect(result.deleted).toBeGreaterThanOrEqual(1);
    expect(result.objectsDeleted).toBeGreaterThanOrEqual(1);
    expect(deletedKeys).toContain(key);

    const remaining = await db
      .select({ id: schema.chatAttachments.id })
      .from(schema.chatAttachments)
      .where(eq(schema.chatAttachments.id, orphan.id));
    expect(remaining).toEqual([]);
  });

  it('supprime l’objet S3 d’un compte purgé, avant le CASCADE des lignes', async () => {
    const target = await createUser('L4d Cascade Cible');
    const channelId = await createCustomChannel('L4d cascade', [target.id]);

    const originalFetch = globalThis.fetch;
    const objects = new Map<string, Buffer>();
    const deletedKeys: string[] = [];
    const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const bucketPrefix = 'https://r2.e2e.test/crm-e2e/';
      if (!request.url.startsWith(bucketPrefix)) {
        return originalFetch(input, init);
      }
      const key = decodeURIComponent(request.url.slice(bucketPrefix.length).split('?')[0] ?? '');
      if (request.method === 'PUT') {
        objects.set(key, Buffer.from(await request.arrayBuffer()));
        return new Response(null, { status: 200 });
      }
      if (request.method === 'GET') {
        const body = objects.get(key);
        return body
          ? new Response(body, { status: 200 })
          : new Response(null, { status: 404 });
      }
      if (request.method === 'DELETE') {
        deletedKeys.push(key);
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 405 });
    };

    vi.stubEnv('CHAT_STORAGE_DRIVER', 's3');
    vi.stubEnv('CHAT_S3_ENDPOINT', 'https://r2.e2e.test');
    vi.stubEnv('CHAT_S3_BUCKET', 'crm-e2e');
    vi.stubEnv('CHAT_S3_REGION', 'auto');
    vi.stubEnv('CHAT_S3_ACCESS_KEY_ID', 'test-key-id');
    vi.stubEnv('CHAT_S3_SECRET_ACCESS_KEY', 'test-secret');
    vi.stubEnv('CHAT_S3_FORCE_PATH_STYLE', 'true');
    vi.stubEnv('CHAT_S3_PREFIX', 'chat');
    vi.stubGlobal('fetch', fakeFetch);
    resetChatStorage();
    try {
      const pdf = await uploadImageOk(
        target.token,
        channelId,
        PDF,
        'cascade.pdf',
        'application/pdf',
      );
      const [row] = await db
        .select({
          storageDriver: schema.chatAttachments.storageDriver,
          storageKey: schema.chatAttachments.storageKey,
          data: schema.chatAttachments.data,
        })
        .from(schema.chatAttachments)
        .where(eq(schema.chatAttachments.id, pdf.id));

      expect(row.storageDriver).toBe('s3');
      expect(row.storageKey).toMatch(new RegExp(`^chat/${channelId}/[0-9a-f-]{36}$`));
      expect(row.data).toBeNull();
      expect(objects.get(row.storageKey as string)).toEqual(PDF);

      // Le service route bien par la ligne S3 (flux signé, pas d'URL publique).
      const served = await auth(
        request(app).get(`/api/chat/attachments/${pdf.id}`),
        target.token,
      );
      expect(served.status, JSON.stringify(served.body)).toBe(200);
      expect(served.headers['content-disposition']).toContain('attachment');
      expect(Buffer.from(served.body).equals(PDF)).toBe(true);

      const purged = await auth(
        request(app).post(`/api/auth/users/${target.id}/purge`),
        adminToken,
      ).send({ confirm: true, confirmName: target.name });
      expect(purged.status, JSON.stringify(purged.body)).toBe(200);

      // L'objet a été supprimé APRÈS le commit, à partir d'une clé collectée
      // avant le CASCADE ; la ligne et l'utilisateur ont disparu.
      expect(deletedKeys).toContain(row.storageKey);
      expect(objects.has(row.storageKey as string)).toBe(false);

      const remainingRows = await db
        .select({ id: schema.chatAttachments.id })
        .from(schema.chatAttachments)
        .where(eq(schema.chatAttachments.uploaderId, target.id));
      expect(remainingRows).toEqual([]);
      const remainingUser = await db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.id, target.id));
      expect(remainingUser).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      resetChatStorage();
    }
  });
});
