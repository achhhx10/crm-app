import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, desc, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * P2.1 — API du chat interne exercée sur l'application Express RÉELLE, avec
 * PGlite. Aucun port, aucune base externe.
 *
 * Ce que ces tests figent :
 *   - le périmètre des canaux (général / équipe / admin) et le refus
 *     inter-équipes, y compris sur les écritures ;
 *   - le non-lu (curseur `chat_reads`) et le total du badge ;
 *   - les mentions (validation contre les membres réels, notification, event
 *     `chat.message` visible des seuls ayants droit) ;
 *   - la pagination par curseur `before` et les bornes du corps.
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

const PASSWORD = 'chat-routes-password';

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
let adminChannelId = 0;
let teamAChannelId = 0;
let teamBChannelId = 0;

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
    members: Array<{ id: number; name: string }>;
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
  const [b] = await db.insert(schema.teams).values({ name: 'Équipe Bêta' }).returning();
  teamA = a.id;
  teamB = b.id;

  adminId = await insertUser('Admin Chat', 'admin-chat@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Alpha', 'alice-chat@test.ch', 'agent', teamA);
  // Bob n'a PAS `users.team_id` : son appartenance passe uniquement par
  // `team_members`, ce qui couvre la seconde source de la règle d'accès.
  bobId = await insertUser('Bob Alpha', 'bob-chat@test.ch', 'agent', null);
  carolId = await insertUser('Carol Bêta', 'carol-chat@test.ch', 'agent', teamB);
  daveId = await insertUser('Dave Sans Équipe', 'dave-chat@test.ch', 'agent', null);

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-chat@test.ch');
  aliceToken = await login('alice-chat@test.ch');
  bobToken = await login('bob-chat@test.ch');
  carolToken = await login('carol-chat@test.ch');
  daveToken = await login('dave-chat@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('P2.1 chat — périmètre des canaux', () => {
  it('refuse toute requête sans jeton', async () => {
    const res = await request(app).get('/api/chat/channels');
    expect(res.status).toBe(401);
  });

  it('un admin voit le général, toutes les équipes et le canal admin', async () => {
    const channels = await channelsOf(adminToken);
    const slugs = channels.map((channel) => channel.slug);

    expect(slugs).toEqual(expect.arrayContaining(['general', 'admin', `team-${teamA}`, `team-${teamB}`]));

    generalId = channels.find((channel) => channel.slug === 'general')!.id;
    adminChannelId = channels.find((channel) => channel.slug === 'admin')!.id;
    teamAChannelId = channels.find((channel) => channel.slug === `team-${teamA}`)!.id;
    teamBChannelId = channels.find((channel) => channel.slug === `team-${teamB}`)!.id;

    // Le canal général expose ses membres pour l'autocomplétion `@`.
    const general = channels.find((channel) => channel.slug === 'general')!;
    expect(general.kind).toBe('general');
    expect(general.members.map((member) => member.name)).toEqual(
      expect.arrayContaining(['Admin Chat', 'Alice Alpha', 'Bob Alpha', 'Carol Bêta', 'Dave Sans Équipe']),
    );

    // Les canaux d'équipe sont créés paresseusement et portent le nom de l'équipe.
    const alpha = channels.find((channel) => channel.slug === `team-${teamA}`)!;
    expect(alpha.name).toBe('Équipe Alpha');
    expect(alpha.kind).toBe('team');
    expect(alpha.members.map((member) => member.id)).toEqual(
      expect.arrayContaining([aliceId, bobId, adminId]),
    );
    expect(alpha.members.map((member) => member.id)).not.toContain(carolId);
  });

  it('un agent ne voit que le général et son équipe', async () => {
    const aliceChannels = await channelsOf(aliceToken);
    const slugs = aliceChannels.map((channel) => channel.slug);

    expect(slugs).toContain('general');
    expect(slugs).toContain(`team-${teamA}`);
    expect(slugs).not.toContain(`team-${teamB}`);
    expect(slugs).not.toContain('admin');
  });

  it('reconnaît une appartenance portée par team_members seule', async () => {
    const bobChannels = await channelsOf(bobToken);
    expect(bobChannels.map((channel) => channel.slug)).toEqual(
      expect.arrayContaining(['general', `team-${teamA}`]),
    );
    expect(bobChannels.map((channel) => channel.slug)).not.toContain(`team-${teamB}`);
  });

  it('un agent sans équipe ne voit que le général', async () => {
    const daveChannels = await channelsOf(daveToken);
    expect(daveChannels.map((channel) => channel.slug)).toEqual(['general']);
  });

  it('refuse le canal d’une autre équipe en lecture ET en écriture (403)', async () => {
    const read = await auth(request(app).get(`/api/chat/channels/${teamAChannelId}/messages`), carolToken);
    expect(read.status).toBe(403);
    expect(read.body.code).toBe('channel_forbidden');

    const write = await auth(request(app).post(`/api/chat/channels/${teamAChannelId}/messages`), carolToken)
      .send({ body: 'Je ne devrais pas pouvoir écrire ici' });
    expect(write.status).toBe(403);

    const readMark = await auth(request(app).post(`/api/chat/channels/${teamAChannelId}/read`), carolToken);
    expect(readMark.status).toBe(403);

    // Aucun message n'a été créé par la tentative.
    const count = await pg.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_messages WHERE channel_id = $1',
      [teamAChannelId],
    );
    expect(Number(count.rows[0].count)).toBe(0);
  });

  it('refuse le canal admin à un agent, l’ouvre à un admin', async () => {
    const forbidden = await auth(request(app).get(`/api/chat/channels/${adminChannelId}/messages`), aliceToken);
    expect(forbidden.status).toBe(403);

    const allowed = await auth(request(app).get(`/api/chat/channels/${adminChannelId}/messages`));
    expect(allowed.status).toBe(200);
    expect(Array.isArray(allowed.body.messages)).toBe(true);
  });

  it('répond 404 sur un canal inconnu et 400 sur un identifiant invalide', async () => {
    expect((await auth(request(app).get('/api/chat/channels/999999/messages'))).status).toBe(404);
    expect((await auth(request(app).get('/api/chat/channels/abc/messages'))).status).toBe(400);
  });
});

describe('P2.1 chat — messages, non-lu et mentions', () => {
  it('écrit dans le général, trime le corps et met à jour le curseur de l’auteur', async () => {
    const res = await auth(request(app).post(`/api/chat/channels/${generalId}/messages`), carolToken).send({
      body: '  Bonjour à tous  ',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.message).toMatchObject({
      channelId: generalId,
      authorId: carolId,
      authorName: 'Carol Bêta',
      body: 'Bonjour à tous',
      mentions: [],
    });

    // Deuxième message : son id ne coïncide plus avec celui du canal. C'est le
    // cas qui révèle une corrélation de sous-requête mal qualifiée, où le
    // compteur compare `chat_messages.id` au lieu de `chat_messages.channel_id`.
    const second = await auth(request(app).post(`/api/chat/channels/${generalId}/messages`), carolToken).send({
      body: 'Deuxième message',
    });
    expect(second.status, JSON.stringify(second.body)).toBe(201);

    // L'auteur ne se compte jamais comme non-lu.
    const ownUnread = await auth(request(app).get('/api/chat/unread'), carolToken);
    expect(ownUnread.status).toBe(200);
    expect(ownUnread.body.total).toBe(0);
  });

  it('calcule le non-lu des autres, puis le remet à zéro via /read', async () => {
    const before = await auth(request(app).get('/api/chat/unread'), aliceToken);
    expect(before.status).toBe(200);
    const general = before.body.channels.find((channel: any) => channel.channelId === generalId);
    expect(general.unread).toBe(2);
    expect(before.body.total).toBeGreaterThanOrEqual(2);

    const read = await auth(request(app).post(`/api/chat/channels/${generalId}/read`), aliceToken);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body).toMatchObject({ channelId: generalId, unread: 0 });

    const after = await auth(request(app).get('/api/chat/unread'), aliceToken);
    expect(after.body.channels.find((channel: any) => channel.channelId === generalId).unread).toBe(0);

    // La liste des canaux expose le dernier message et son aperçu.
    const channels = await channelsOf(aliceToken);
    const channel = channels.find((entry) => entry.id === generalId)!;
    expect(channel.lastMessagePreview).toBe('Deuxième message');
    expect(channel.lastMessageAt).toBeTruthy();
    expect(channel.unread).toBe(0);
  });

  it('accepte une mention d’un membre et notifie le destinataire', async () => {
    const res = await auth(request(app).post(`/api/chat/channels/${teamAChannelId}/messages`), aliceToken).send({
      body: 'Bonjour @Bob Alpha, tu peux regarder le dossier ?',
      mentions: [bobId],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.message.mentions).toEqual([bobId]);

    const [notification] = await db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.userId, bobId), eq(schema.notifications.kind, 'chat.mention')));
    expect(notification).toBeTruthy();
    expect(notification.title).toContain('Alice Alpha');
    expect(notification.title).toContain('vous a mentionné');
    expect(notification.title).toContain('Équipe Alpha');
    expect(notification.link).toBe(`/chat?channel=${teamAChannelId}`);
    expect(notification.body).toContain('tu peux regarder');
    expect(notification.dedupeKey).toBe(`chat-mention:${res.body.message.id}:${bobId}`);

    // L'événement temps réel est visible des membres de l'équipe et des admins,
    // jamais de l'agent de l'autre équipe.
    const [event] = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.message'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(1);
    expect(event).toBeTruthy();
    expect(event.payload).toMatchObject({
      channelId: teamAChannelId,
      messageId: res.body.message.id,
      authorId: aliceId,
      mentions: [bobId],
    });
    expect(event.visibleUserIds).toEqual(expect.arrayContaining([aliceId, bobId, adminId]));
    expect(event.visibleUserIds).not.toContain(carolId);
    expect(event.actorUserId).toBe(aliceId);
  });

  it('refuse une mention hors du canal (400) sans écrire de message', async () => {
    const before = await db
      .select({ id: schema.chatMessages.id })
      .from(schema.chatMessages)
      .where(eq(schema.chatMessages.channelId, teamAChannelId));

    const crossTeam = await auth(request(app).post(`/api/chat/channels/${teamAChannelId}/messages`), aliceToken)
      .send({ body: 'Coucou @Carol', mentions: [carolId] });
    expect(crossTeam.status).toBe(400);
    expect(crossTeam.body.code).toBe('mention_not_member');

    const unknown = await auth(request(app).post(`/api/chat/channels/${teamAChannelId}/messages`), aliceToken)
      .send({ body: 'Coucou fantôme', mentions: [999_999] });
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('mention_not_member');

    const after = await db
      .select({ id: schema.chatMessages.id })
      .from(schema.chatMessages)
      .where(eq(schema.chatMessages.channelId, teamAChannelId));
    expect(after).toHaveLength(before.length);
  });

  it('permet de mentionner un admin, qui accède à tous les canaux', async () => {
    const res = await auth(request(app).post(`/api/chat/channels/${teamAChannelId}/messages`), aliceToken).send({
      body: 'Une question pour @Admin Chat',
      mentions: [adminId],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.message.mentions).toEqual([adminId]);
  });

  it('refuse les corps vides, trop longs, et les mentions mal typées (400)', async () => {
    const empty = await auth(request(app).post(`/api/chat/channels/${generalId}/messages`), aliceToken).send({});
    expect(empty.status).toBe(400);

    const blank = await auth(request(app).post(`/api/chat/channels/${generalId}/messages`), aliceToken).send({ body: '   ' });
    expect(blank.status).toBe(400);

    const tooLong = await auth(request(app).post(`/api/chat/channels/${generalId}/messages`), aliceToken)
      .send({ body: 'x'.repeat(2001) });
    expect(tooLong.status).toBe(400);

    const badMentions = await auth(request(app).post(`/api/chat/channels/${generalId}/messages`), aliceToken)
      .send({ body: 'Bonjour', mentions: ['deux'] });
    expect(badMentions.status).toBe(400);
  });

  it('pagine par curseur `before` sans doublon ni trou', async () => {
    // 55 messages supplémentaires : la première page en tient 50, la seconde
    // doit contenir exactement le reste, du plus ancien au plus récent.
    const values = Array.from({ length: 55 }, (_, index) => ({
      channelId: generalId,
      authorId: carolId,
      body: `Message ${index + 1}`,
      mentions: [],
    }));
    await db.insert(schema.chatMessages).values(values);

    const totalRes = await pg.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_messages WHERE channel_id = $1',
      [generalId],
    );
    const total = Number(totalRes.rows[0].count);

    const first = await auth(request(app).get(`/api/chat/channels/${generalId}/messages?limit=50`), aliceToken);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.messages).toHaveLength(50);
    expect(first.body.hasMore).toBe(true);

    const ids = first.body.messages.map((message: any) => message.id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));

    const second = await auth(
      request(app).get(`/api/chat/channels/${generalId}/messages?limit=50&before=${ids[0]}`),
      aliceToken,
    );
    expect(second.status).toBe(200);
    expect(second.body.messages).toHaveLength(total - 50);
    expect(second.body.hasMore).toBe(false);

    // Aucun identifiant de la seconde page n'apparaît dans la première.
    const firstSet = new Set(ids);
    for (const message of second.body.messages) expect(firstSet.has(message.id)).toBe(false);

    const invalid = await auth(request(app).get(`/api/chat/channels/${generalId}/messages?limit=0`), aliceToken);
    expect(invalid.status).toBe(400);
  });
});

describe('V2.3 chat — édition, suppression logique, audit', () => {
  it('modifie un message de son auteur et expose editedAt, jamais pour les autres', async () => {
    const sent = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: 'Texte initial' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const messageId = sent.body.message.id as number;
    expect(sent.body.message.editedAt).toBeNull();

    const edited = await auth(
      request(app).patch(`/api/chat/messages/${messageId}`),
      aliceToken,
    ).send({ body: 'Texte corrigé' });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.message.body).toBe('Texte corrigé');
    expect(edited.body.message.editedAt).toBeTruthy();

    // Un collègue ne réécrit pas les mots d'Alice ; un admin non plus.
    const byBob = await auth(
      request(app).patch(`/api/chat/messages/${messageId}`),
      bobToken,
    ).send({ body: 'Texte de Bob' });
    expect(byBob.status).toBe(403);

    const byAdmin = await auth(
      request(app).patch(`/api/chat/messages/${messageId}`),
      adminToken,
    ).send({ body: 'Texte de l’admin' });
    expect(byAdmin.status).toBe(403);

    const empty = await auth(
      request(app).patch(`/api/chat/messages/${messageId}`),
      aliceToken,
    ).send({ body: '   ' });
    expect(empty.status).toBe(400);

    const page = await auth(
      request(app).get(`/api/chat/channels/${generalId}/messages?limit=50`),
      aliceToken,
    );
    const found = page.body.messages.find((message: any) => message.id === messageId);
    expect(found.body).toBe('Texte corrigé');
    expect(found.editedAt).toBeTruthy();

    const auditRow = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'chat_message'),
          eq(schema.auditLog.entityId, messageId),
          eq(schema.auditLog.action, 'edit'),
        ),
      )
      .orderBy(desc(schema.auditLog.id))
      .limit(1);
    expect(auditRow).toHaveLength(1);
    expect(auditRow[0].actorUserId).toBe(aliceId);
    expect(auditRow[0].before).toMatchObject({ body: 'Texte initial' });
    expect(auditRow[0].after).toMatchObject({ body: 'Texte corrigé' });

    const event = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.message.updated'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(1);
    expect(event).toHaveLength(1);
    expect(event[0].payload).toMatchObject({ channelId: generalId, messageId });
  });

  it('supprime logiquement : tombstone, corps masqué, audit et aperçu neutre', async () => {
    const sent = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: 'À supprimer', mentions: [bobId] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const messageId = sent.body.message.id as number;

    // Un collègue ne modère pas ; l'admin le peut.
    const byBob = await auth(request(app).delete(`/api/chat/messages/${messageId}`), bobToken);
    expect(byBob.status).toBe(403);

    const byAdmin = await auth(request(app).delete(`/api/chat/messages/${messageId}`), adminToken);
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).toBe(200);
    expect(byAdmin.body.message.deletedAt).toBeTruthy();
    expect(byAdmin.body.message.deletedBy).toBe(adminId);
    expect(byAdmin.body.message.body).toBe('');
    expect(byAdmin.body.message.mentions).toEqual([]);

    // La ligne reste dans le fil, avec son auteur et son horodatage.
    const page = await auth(
      request(app).get(`/api/chat/channels/${generalId}/messages?limit=50`),
      aliceToken,
    );
    const found = page.body.messages.find((message: any) => message.id === messageId);
    expect(found).toBeTruthy();
    expect(found.authorId).toBe(aliceId);
    expect(found.body).toBe('');
    expect(found.deletedAt).toBeTruthy();

    // Rejouer la suppression est idempotent et ne crée pas un second audit.
    const replay = await auth(request(app).delete(`/api/chat/messages/${messageId}`), adminToken);
    expect(replay.status).toBe(200);

    const auditRows = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'chat_message'),
          eq(schema.auditLog.entityId, messageId),
          eq(schema.auditLog.action, 'delete'),
        ),
      );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0].actorUserId).toBe(adminId);
    expect(auditRows[0].before).toMatchObject({ body: 'À supprimer', authorId: aliceId });
    expect(auditRows[0].after).toMatchObject({ deletedBy: adminId });

    const event = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'chat.message.deleted'))
      .orderBy(desc(schema.activityEvents.id))
      .limit(1);
    expect(event).toHaveLength(1);
    expect(event[0].payload).toMatchObject({ channelId: generalId, messageId, deletedBy: adminId });

    // L'aperçu du canal ne fuit pas le contenu supprimé.
    const channels = await channelsOf(aliceToken);
    const general = channels.find((channel) => channel.id === generalId)!;
    expect(general.lastMessagePreview).toBe('Message supprimé');

    // Un message supprimé ne peut plus être édité.
    const editDeleted = await auth(
      request(app).patch(`/api/chat/messages/${messageId}`),
      aliceToken,
    ).send({ body: 'Ressuscité ?' });
    expect(editDeleted.status).toBe(409);
    expect(editDeleted.body.code).toBe('message_deleted');
  });
});

describe('V2.3 chat — cycle de vie des canaux et audit', () => {
  it('trace création, renommage, archivage, restauration et membres', async () => {
    const created = await auth(request(app).post('/api/admin/chat/channels'), adminToken).send({
      name: 'Canal Audit',
      memberIds: [aliceId],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const channelId = created.body.channel.id as number;

    const renamed = await auth(
      request(app).patch(`/api/admin/chat/channels/${channelId}`),
      adminToken,
    ).send({ name: 'Canal Audit Renommé' });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);

    const archived = await auth(
      request(app).patch(`/api/admin/chat/channels/${channelId}`),
      adminToken,
    ).send({ archived: true });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);

    // Le canal disparaît de la navigation mais reste dans la liste admin.
    const channels = await channelsOf(aliceToken);
    expect(channels.some((channel) => channel.id === channelId)).toBe(false);

    const archivedList = await auth(
      request(app).get('/api/admin/chat/channels/archived'),
      adminToken,
    );
    expect(archivedList.status, JSON.stringify(archivedList.body)).toBe(200);
    expect(archivedList.body.channels.map((channel: any) => channel.id)).toContain(channelId);

    const agentArchivedList = await auth(
      request(app).get('/api/admin/chat/channels/archived'),
      aliceToken,
    );
    expect(agentArchivedList.status).toBe(403);

    const restored = await auth(
      request(app).patch(`/api/admin/chat/channels/${channelId}`),
      adminToken,
    ).send({ archived: false });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    const afterRestore = await auth(
      request(app).get('/api/admin/chat/channels/archived'),
      adminToken,
    );
    expect(afterRestore.body.channels.map((channel: any) => channel.id)).not.toContain(channelId);

    const members = await auth(
      request(app).put(`/api/admin/chat/channels/${channelId}/members`),
      adminToken,
    ).send({ memberIds: [bobId] });
    expect(members.status, JSON.stringify(members.body)).toBe(200);
    expect(members.body.members.map((member: any) => member.id)).toContain(bobId);

    const rows = await db
      .select({ action: schema.auditLog.action, actorUserId: schema.auditLog.actorUserId })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'chat_channel'),
          eq(schema.auditLog.entityId, channelId),
        ),
      )
      .orderBy(schema.auditLog.id);
    expect(rows.map((row) => row.action)).toEqual([
      'create',
      'rename',
      'archive',
      'restore',
      'members',
    ]);
    expect(rows.every((row) => row.actorUserId === adminId)).toBe(true);
  });
});
