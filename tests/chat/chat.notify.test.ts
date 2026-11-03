import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * N — niveaux de notification par canal (`all` | `mentions` | `none`).
 *
 * Application Express réelle + PGlite, comme les autres suites chat. Ce que ces
 * tests verrouillent :
 *   - le contrat PATCH : enum fermé, alias legacy `muted`, refus des deux clés
 *     dans la même requête (400 `invalid_prefs`) ;
 *   - le DTO : `prefs.notifyLevel` est toujours renvoyé par la liste et le PATCH ;
 *   - la synchronisation `notify_level` ↔ `muted_at` pour les clients legacy ;
 *   - le filtrage du résumé non-lu : `none` est exclu, `mentions` reste compté ;
 *   - les notifications de mention : `none` (et `muted`) les coupent,
 *     `mentions` et `all` les émettent (équivalents aujourd'hui) ;
 *   - l'isolation et les permissions (préférences personnelles, 403/404).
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

const PASSWORD = 'chat-notify-password';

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

async function createCustom(name: string, memberIds: number[]): Promise<number> {
  const res = await auth(request(app).post('/api/admin/chat/channels'), adminToken).send({
    name,
    memberIds,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.channel.id as number;
}

function setPrefs(token: string, channelId: number, body: Record<string, unknown>) {
  return auth(request(app).patch(`/api/chat/channels/${channelId}/prefs`), token).send(body);
}

async function unreadOf(token: string) {
  const res = await auth(request(app).get('/api/chat/unread'), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { total: number; channels: Array<{ channelId: number }> };
}

async function prefsRow(channelId: number, userId: number) {
  const [row] = await db
    .select({
      notifyLevel: schema.chatChannelPrefs.notifyLevel,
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
    | { notifyLevel: 'all' | 'mentions' | 'none'; mutedAt: Date | null }
    | undefined;
}

async function mentionNotification(messageId: number, userId: number) {
  const [row] = await db
    .select()
    .from(schema.notifications)
    .where(eq(schema.notifications.dedupeKey, `chat-mention:${messageId}:${userId}`));
  return row as { title: string; body: string | null } | undefined;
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

  const [a] = await db.insert(schema.teams).values({ name: 'Équipe Notif A' }).returning();
  const [b] = await db.insert(schema.teams).values({ name: 'Équipe Notif B' }).returning();
  teamA = a.id;
  teamB = b.id;

  adminId = await insertUser('Admin Notif', 'admin-notif@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Notif', 'alice-notif@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob Notif', 'bob-notif@test.ch', 'agent', null);
  carolId = await insertUser('Carol Notif', 'carol-notif@test.ch', 'agent', teamB);

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-notif@test.ch');
  aliceToken = await login('alice-notif@test.ch');
  bobToken = await login('bob-notif@test.ch');
  carolToken = await login('carol-notif@test.ch');

  const channels = await channelsOf(adminToken);
  generalId = channels.find((channel) => channel.slug === 'general')!.id;
});

afterAll(async () => {
  await pg?.close();
});

describe('N — contrat DTO et validation des niveaux', () => {
  it('renvoie notifyLevel=all par défaut, sans ligne de préférences', async () => {
    const channels = await channelsOf(aliceToken);
    const general = channels.find((channel) => channel.id === generalId)!;

    expect(general.prefs.notifyLevel).toBe('all');
    expect(general.prefs.muted).toBe(false);
    expect(general.prefs.mutedAt).toBeNull();
  });

  it('accepte les trois niveaux et les expose dans la liste', async () => {
    const channelId = await createCustom('Niveaux DTO', [aliceId, bobId]);

    for (const level of ['all', 'mentions', 'none'] as const) {
      const res = await setPrefs(aliceToken, channelId, { notifyLevel: level });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.prefs.notifyLevel).toBe(level);
      expect(res.body.prefs.muted).toBe(level === 'none');
      expect(res.body.prefs.mutedAt === null).toBe(level !== 'none');

      const channels = await channelsOf(aliceToken);
      const channel = channels.find((entry) => entry.id === channelId)!;
      expect(channel.prefs.notifyLevel).toBe(level);
      expect(channel.prefs.muted).toBe(level === 'none');
    }
  });

  it('rejette un niveau hors enum, un type invalide et un corps vide', async () => {
    const channelId = await createCustom('Validation Notif', [aliceId]);

    for (const body of [
      {},
      { notifyLevel: 'daily' },
      { notifyLevel: null },
      { notifyLevel: 3 },
      { notifyLevel: ['all'] },
      { muted: 'true' },
      { pinned: 'yes' },
    ]) {
      const res = await setPrefs(aliceToken, channelId, body);
      expect(res.status, `corps ${JSON.stringify(body)}`).toBe(400);
      expect(res.body.code, `corps ${JSON.stringify(body)}`).toBe('invalid_prefs');
    }
  });

  it('refuse notifyLevel et muted dans la même requête (400 invalid_prefs)', async () => {
    const channelId = await createCustom('Exclusif Notif', [aliceId]);

    for (const body of [
      { notifyLevel: 'none', muted: true },
      { notifyLevel: 'mentions', muted: false },
      { notifyLevel: 'all', muted: false, pinned: true },
    ]) {
      const res = await setPrefs(aliceToken, channelId, body);
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body.code).toBe('invalid_prefs');
    }

    // Aucune écriture partielle : le canal reste au défaut.
    const row = await prefsRow(channelId, aliceId);
    expect(row).toBeUndefined();
  });
});

describe('N — alias legacy muted et synchronisation des colonnes', () => {
  it('muted=true vaut none, muted=false vaut all, et muted_at suit', async () => {
    const channelId = await createCustom('Alias Notif', [aliceId, bobId]);

    const explicit = await setPrefs(aliceToken, channelId, { notifyLevel: 'mentions' });
    expect(explicit.status).toBe(200);
    expect(explicit.body.prefs.notifyLevel).toBe('mentions');
    let row = await prefsRow(channelId, aliceId);
    expect(row).toMatchObject({ notifyLevel: 'mentions' });
    expect(row!.mutedAt).toBeNull();

    const muted = await setPrefs(aliceToken, channelId, { muted: true });
    expect(muted.status, JSON.stringify(muted.body)).toBe(200);
    expect(muted.body.prefs).toMatchObject({ notifyLevel: 'none', muted: true });
    expect(muted.body.prefs.mutedAt).toBeTruthy();
    row = await prefsRow(channelId, aliceId);
    expect(row!.notifyLevel).toBe('none');
    expect(row!.mutedAt).not.toBeNull();

    const unmuted = await setPrefs(aliceToken, channelId, { muted: false });
    expect(unmuted.status, JSON.stringify(unmuted.body)).toBe(200);
    expect(unmuted.body.prefs).toMatchObject({ notifyLevel: 'all', muted: false });
    expect(unmuted.body.prefs.mutedAt).toBeNull();
    row = await prefsRow(channelId, aliceId);
    expect(row!.notifyLevel).toBe('all');
    expect(row!.mutedAt).toBeNull();

    // Un niveau explicite ultérieur défait l'état de sourdine.
    await setPrefs(aliceToken, channelId, { muted: true });
    const backToMentions = await setPrefs(aliceToken, channelId, { notifyLevel: 'mentions' });
    expect(backToMentions.body.prefs).toMatchObject({
      notifyLevel: 'mentions',
      muted: false,
      mutedAt: null,
    });
    row = await prefsRow(channelId, aliceId);
    expect(row!.notifyLevel).toBe('mentions');
    expect(row!.mutedAt).toBeNull();
  });

  it('garde les préférences personnelles : le niveau d’Alice n’affecte pas Bob', async () => {
    const channelId = await createCustom('Isolement Notif', [aliceId, bobId]);

    await setPrefs(aliceToken, channelId, { notifyLevel: 'none' });

    const bobChannels = await channelsOf(bobToken);
    const bobView = bobChannels.find((channel) => channel.id === channelId)!;
    expect(bobView.prefs.notifyLevel).toBe('all');
    expect(bobView.prefs.muted).toBe(false);
  });

  it('refuse un canal inaccessible (403) ou inconnu (404)', async () => {
    const channelId = await createCustom('Privé Notif', [aliceId]);

    const forbidden = await setPrefs(carolToken, channelId, { notifyLevel: 'none' });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    const missing = await setPrefs(aliceToken, 999_999, { notifyLevel: 'none' });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('channel_not_found');

    const invalid = await setPrefs(aliceToken, 0, { notifyLevel: 'none' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_channel_id');
  });

  it('un admin non participant ne règle pas les préférences d’un direct', async () => {
    const direct = await auth(request(app).post('/api/chat/direct'), aliceToken).send({
      userId: bobId,
    });
    expect(direct.status, JSON.stringify(direct.body)).toBe(201);

    const forbidden = await setPrefs(adminToken, direct.body.channel.id, {
      notifyLevel: 'none',
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');
  });
});

describe('N — filtrage du non-lu et notifications de mention', () => {
  it('exclut none du résumé non-lu, mais conserve mentions', async () => {
    const channelId = await createCustom('Non lu Notif', [aliceId, bobId]);

    const sent = await auth(
      request(app).post(`/api/chat/channels/${channelId}/messages`),
      bobToken,
    ).send({ body: 'Message à compter' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);

    const initial = await unreadOf(aliceToken);
    expect(initial.channels.map((entry) => entry.channelId)).toContain(channelId);

    const mentions = await setPrefs(aliceToken, channelId, { notifyLevel: 'mentions' });
    expect(mentions.status).toBe(200);
    const afterMentions = await unreadOf(aliceToken);
    expect(afterMentions.channels.map((entry) => entry.channelId)).toContain(channelId);

    const none = await setPrefs(aliceToken, channelId, { notifyLevel: 'none' });
    expect(none.status).toBe(200);
    const afterNone = await unreadOf(aliceToken);
    expect(afterNone.channels.map((entry) => entry.channelId)).not.toContain(channelId);

    // Le canal reste visible avec son non-lu : le niveau coupe le badge, pas
    // l'historique ni le compteur de la liste.
    const channels = await channelsOf(aliceToken);
    const channel = channels.find((entry) => entry.id === channelId)!;
    expect(channel.prefs.notifyLevel).toBe('none');
    expect(channel.unread).toBeGreaterThanOrEqual(1);

    await setPrefs(aliceToken, channelId, { notifyLevel: 'all' });
    const afterAll = await unreadOf(aliceToken);
    expect(afterAll.channels.map((entry) => entry.channelId)).toContain(channelId);
  });

  it('coupe la notification de mention pour none et l’alias muted', async () => {
    const channelId = await createCustom('Mentions Notif', [aliceId, bobId]);

    const sendMention = () =>
      auth(request(app).post(`/api/chat/channels/${channelId}/messages`), aliceToken).send({
        body: 'Bonjour @Bob Notif',
        mentions: [bobId],
      });

    await setPrefs(bobToken, channelId, { notifyLevel: 'none' });
    const silent = await sendMention();
    expect(silent.status, JSON.stringify(silent.body)).toBe(201);
    expect(await mentionNotification(silent.body.message.id, bobId)).toBeUndefined();

    // Legacy : muted=true doit produire exactement le même silence.
    await setPrefs(bobToken, channelId, { muted: true });
    const legacySilent = await sendMention();
    expect(legacySilent.status).toBe(201);
    expect(await mentionNotification(legacySilent.body.message.id, bobId)).toBeUndefined();

    // `mentions` et `all` notifient tous les deux : seule la mention existe
    // aujourd'hui, donc les deux niveaux sont équivalents côté cloche.
    await setPrefs(bobToken, channelId, { notifyLevel: 'mentions' });
    const mentioned = await sendMention();
    expect(mentioned.status).toBe(201);
    const mentionRow = await mentionNotification(mentioned.body.message.id, bobId);
    expect(mentionRow).toBeTruthy();
    expect(mentionRow!.title).toContain('Alice Notif');
    expect(mentionRow!.title).toContain('vous a mentionné');

    await setPrefs(bobToken, channelId, { notifyLevel: 'all' });
    const allMessage = await sendMention();
    expect(allMessage.status).toBe(201);
    expect(await mentionNotification(allMessage.body.message.id, bobId)).toBeTruthy();

    // Le retour à all depuis l'alias réactive bien la cloche.
    await setPrefs(bobToken, channelId, { muted: false });
    const afterUnmute = await sendMention();
    expect(afterUnmute.status).toBe(201);
    expect(await mentionNotification(afterUnmute.body.message.id, bobId)).toBeTruthy();
  });
});
