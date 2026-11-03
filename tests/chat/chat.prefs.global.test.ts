import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * LOT 4b — préférence de notification chat GLOBALE et repli par canal.
 *
 * Application Express réelle + PGlite. Ce que ces tests verrouillent :
 *   - sans ligne `chat_channel_prefs`, le niveau effectif est
 *     `users.chat_notify_default` ;
 *   - une ligne avec `notify_level_explicit = TRUE` prime sur le défaut global ;
 *   - un PATCH `notifyLevel` (ou l'alias `muted`) pose le marqueur explicite ;
 *     un PATCH purement `pinned`/`archived` ne l'écrase pas ;
 *   - `listChannels`, `unreadSummary` et les notifications de mention lisent le
 *     même niveau effectif ;
 *   - `PUT /api/me/preferences` valide strictement et `GET /auth/me` expose
 *     `chatNotifyDefault`.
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

const PASSWORD = 'chat-prefs-global-password';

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

const auth = (req: request.Test, token = adminToken) =>
  req.set('Authorization', `Bearer ${token}`);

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

const setGlobal = (token: string, value: unknown) =>
  auth(request(app).put('/api/me/preferences'), token).send({ chatNotifyDefault: value });

async function channelsOf(token: string) {
  const res = await auth(request(app).get('/api/chat/channels'), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.channels as Array<{
    id: number;
    slug: string;
    kind: string;
    unread: number;
    prefs: {
      pinned: boolean;
      muted: boolean;
      archived: boolean;
      notifyLevel: 'all' | 'mentions' | 'none';
      mutedAt: string | null;
    };
  }>;
}

const setPrefs = (token: string, channelId: number, body: Record<string, unknown>) =>
  auth(request(app).patch(`/api/chat/channels/${channelId}/prefs`), token).send(body);

async function prefsRow(channelId: number, userId: number) {
  const [row] = await db
    .select({
      notifyLevel: schema.chatChannelPrefs.notifyLevel,
      notifyLevelExplicit: schema.chatChannelPrefs.notifyLevelExplicit,
      mutedAt: schema.chatChannelPrefs.mutedAt,
    })
    .from(schema.chatChannelPrefs)
    .where(
      and(
        eq(schema.chatChannelPrefs.channelId, channelId),
        eq(schema.chatChannelPrefs.userId, userId),
      ),
    );
  return row as
    | {
        notifyLevel: 'all' | 'mentions' | 'none';
        notifyLevelExplicit: boolean;
        mutedAt: Date | null;
      }
    | undefined;
}

async function createCustom(name: string, memberIds: number[]): Promise<number> {
  const res = await auth(request(app).post('/api/admin/chat/channels'), adminToken).send({
    name,
    memberIds,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.channel.id as number;
}

async function sendMessage(token: string, channelId: number, body: string, mentions: number[] = []) {
  const res = await auth(
    request(app).post(`/api/chat/channels/${channelId}/messages`),
    token,
  ).send({ body, mentions });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.message.id as number;
}

async function mentionNotification(messageId: number, userId: number) {
  const [row] = await db
    .select()
    .from(schema.notifications)
    .where(eq(schema.notifications.dedupeKey, `chat-mention:${messageId}:${userId}`));
  return row as { title: string } | undefined;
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

  const [a] = await db.insert(schema.teams).values({ name: 'Équipe Préfs A' }).returning();
  const [b] = await db.insert(schema.teams).values({ name: 'Équipe Préfs B' }).returning();
  teamA = a.id;
  teamB = b.id;

  adminId = await insertUser('Admin Préfs', 'admin-prefs-global@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Préfs', 'alice-prefs-global@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob Préfs', 'bob-prefs-global@test.ch', 'agent', teamA);
  carolId = await insertUser('Carol Préfs', 'carol-prefs-global@test.ch', 'agent', teamB);

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-prefs-global@test.ch');
  aliceToken = await login('alice-prefs-global@test.ch');
  bobToken = await login('bob-prefs-global@test.ch');
  carolToken = await login('carol-prefs-global@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('G — défaut global sans ligne de préférences', () => {
  it('PUT /api/me/preferences valide et GET /auth/me expose la valeur', async () => {
    const before = await auth(request(app).get('/api/auth/me'), aliceToken);
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body.chatNotifyDefault).toBe('all');

    const res = await setGlobal(aliceToken, 'none');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.chatNotifyDefault).toBe('none');

    const after = await auth(request(app).get('/api/auth/me'), aliceToken);
    expect(after.status).toBe(200);
    expect(after.body.chatNotifyDefault).toBe('none');

    const [row] = await db
      .select({ chatNotifyDefault: schema.users.chatNotifyDefault })
      .from(schema.users)
      .where(eq(schema.users.id, aliceId));
    expect(row.chatNotifyDefault).toBe('none');
  });

  it('applique le défaut global quand aucune ligne de préférences n’existe', async () => {
    const channels = await channelsOf(aliceToken);
    const general = channels.find((channel) => channel.slug === 'general');
    expect(general).toBeTruthy();
    expect(general!.prefs).toMatchObject({
      notifyLevel: 'none',
      muted: true,
      mutedAt: null,
    });
    expect(await prefsRow(general!.id, aliceId)).toBeUndefined();
  });

  it('exclut du résumé non-lu un canal laissé au défaut global none', async () => {
    const channelId = await createCustom('Préfs Global None', [aliceId, bobId]);
    await sendMessage(bobToken, channelId, 'Message non lu global');

    const unread = await auth(request(app).get('/api/chat/unread'), aliceToken);
    expect(unread.status, JSON.stringify(unread.body)).toBe(200);
    expect(
      (unread.body.channels as Array<{ channelId: number }>).map((entry) => entry.channelId),
    ).not.toContain(channelId);

    // Le canal reste visible avec son non-lu : le niveau coupe le badge, pas
    // la liste ni l'historique.
    const channels = await channelsOf(aliceToken);
    const channel = channels.find((entry) => entry.id === channelId)!;
    expect(channel.prefs.notifyLevel).toBe('none');
    expect(channel.unread).toBeGreaterThanOrEqual(1);
  });
});

describe('G — priorité du choix explicite par canal', () => {
  it('un PATCH notifyLevel pose notify_level_explicit et prime sur le global', async () => {
    const channelId = await createCustom('Préfs Explicites', [aliceId, bobId]);

    const mentions = await setPrefs(aliceToken, channelId, { notifyLevel: 'mentions' });
    expect(mentions.status, JSON.stringify(mentions.body)).toBe(200);
    expect(mentions.body.prefs).toMatchObject({ notifyLevel: 'mentions', muted: false });
    let row = await prefsRow(channelId, aliceId);
    expect(row).toMatchObject({ notifyLevel: 'mentions', notifyLevelExplicit: true });

    // Le défaut global reste `none` : le choix explicite gagne.
    let channels = await channelsOf(aliceToken);
    let channel = channels.find((entry) => entry.id === channelId)!;
    expect(channel.prefs.notifyLevel).toBe('mentions');

    // `mentions` reste compté dans le badge (seules les notifications sont
    // restreintes, pas le suivi de lecture).
    await sendMessage(bobToken, channelId, 'Message mentions');
    const unreadMentions = await auth(request(app).get('/api/chat/unread'), aliceToken);
    expect(
      (unreadMentions.body.channels as Array<{ channelId: number }>).map(
        (entry) => entry.channelId,
      ),
    ).toContain(channelId);

    const all = await setPrefs(aliceToken, channelId, { notifyLevel: 'all' });
    expect(all.status).toBe(200);
    expect(all.body.prefs.notifyLevel).toBe('all');
    row = await prefsRow(channelId, aliceId);
    expect(row).toMatchObject({ notifyLevel: 'all', notifyLevelExplicit: true });

    const none = await setPrefs(aliceToken, channelId, { notifyLevel: 'none' });
    expect(none.status).toBe(200);
    expect(none.body.prefs).toMatchObject({ notifyLevel: 'none', muted: true });
    row = await prefsRow(channelId, aliceId);
    expect(row).toMatchObject({ notifyLevel: 'none', notifyLevelExplicit: true });
    expect(row!.mutedAt).not.toBeNull();

    channels = await channelsOf(aliceToken);
    channel = channels.find((entry) => entry.id === channelId)!;
    expect(channel.prefs.notifyLevel).toBe('none');
  });

  it('l’alias legacy muted pose aussi le marqueur explicite', async () => {
    const channelId = await createCustom('Préfs Alias', [aliceId, bobId]);

    const muted = await setPrefs(aliceToken, channelId, { muted: true });
    expect(muted.status, JSON.stringify(muted.body)).toBe(200);
    expect(muted.body.prefs).toMatchObject({ notifyLevel: 'none', muted: true });
    let row = await prefsRow(channelId, aliceId);
    expect(row).toMatchObject({ notifyLevel: 'none', notifyLevelExplicit: true });

    const unmuted = await setPrefs(aliceToken, channelId, { muted: false });
    expect(unmuted.status).toBe(200);
    expect(unmuted.body.prefs).toMatchObject({ notifyLevel: 'all', muted: false });
    row = await prefsRow(channelId, aliceId);
    expect(row).toMatchObject({ notifyLevel: 'all', notifyLevelExplicit: true });
  });

  it('un PATCH pinned seul ne fige pas le niveau : le global continue de suivre', async () => {
    const channelId = await createCustom('Préfs Épinglées', [aliceId, bobId]);

    await setGlobal(aliceToken, 'none');
    const pinned = await setPrefs(aliceToken, channelId, { pinned: true });
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
    expect(pinned.body.prefs).toMatchObject({
      pinned: true,
      notifyLevel: 'none',
      muted: true,
    });

    const row = await prefsRow(channelId, aliceId);
    expect(row).toMatchObject({ notifyLevelExplicit: false });
    expect(row!.mutedAt).toBeNull();

    await setGlobal(aliceToken, 'mentions');
    const channels = await channelsOf(aliceToken);
    expect(channels.find((entry) => entry.id === channelId)!.prefs.notifyLevel).toBe('mentions');
  });

  it('isole les préférences : le global d’Alice n’affecte pas Bob', async () => {
    await setGlobal(aliceToken, 'none');
    const bobChannels = await channelsOf(bobToken);
    expect(bobChannels.every((channel) => channel.prefs.notifyLevel === 'all')).toBe(true);
  });
});

describe('G — notifications de mention', () => {
  it('utilise le défaut global puis le choix explicite du canal', async () => {
    const channelId = await createCustom('Préfs Mentions', [aliceId, bobId]);

    await setGlobal(bobToken, 'none');
    const silentMessage = await sendMessage(
      aliceToken,
      channelId,
      'Bonjour @Bob Préfs',
      [bobId],
    );
    expect(await mentionNotification(silentMessage, bobId)).toBeUndefined();

    // Choix explicite `mentions` : la cloche repart malgré le global `none`.
    const explicit = await setPrefs(bobToken, channelId, { notifyLevel: 'mentions' });
    expect(explicit.status, JSON.stringify(explicit.body)).toBe(200);
    const notifiedMessage = await sendMessage(
      aliceToken,
      channelId,
      'Encore @Bob Préfs',
      [bobId],
    );
    expect(await mentionNotification(notifiedMessage, bobId)).toBeTruthy();

    // Global `all` + choix explicite `none` : silence, le canal prime.
    await setGlobal(bobToken, 'all');
    const muted = await setPrefs(bobToken, channelId, { notifyLevel: 'none' });
    expect(muted.status).toBe(200);
    const mutedMessage = await sendMessage(
      aliceToken,
      channelId,
      'Toujours @Bob Préfs',
      [bobId],
    );
    expect(await mentionNotification(mutedMessage, bobId)).toBeUndefined();
  });
});

describe('G — validation de PUT /api/me/preferences', () => {
  it('refuse une valeur hors enum, un corps vide ou un champ inconnu', async () => {
    for (const body of [
      {},
      { chatNotifyDefault: 'daily' },
      { chatNotifyDefault: null },
      { chatNotifyDefault: 3 },
      { chatNotifyDefault: 'all', userId: 2 },
    ]) {
      const res = await auth(request(app).put('/api/me/preferences'), carolToken).send(body);
      expect(res.status, `corps ${JSON.stringify(body)}`).toBe(400);
      expect(res.body.code, `corps ${JSON.stringify(body)}`).toBe('invalid_preferences');
    }

    // Aucun écriture partielle : Carol est restée sur le défaut `all`.
    const [row] = await db
      .select({ chatNotifyDefault: schema.users.chatNotifyDefault })
      .from(schema.users)
      .where(eq(schema.users.id, carolId));
    expect(row.chatNotifyDefault).toBe('all');
  });

  it('accepte les trois valeurs pour le compte appelant uniquement', async () => {
    for (const level of ['all', 'mentions', 'none'] as const) {
      const res = await setGlobal(carolToken, level);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ id: carolId, chatNotifyDefault: level });
    }
  });
});
