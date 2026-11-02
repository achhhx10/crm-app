import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * V2 Lot 1 — préférences par utilisateur, retrait et non-lu manuel.
 *
 * Même harnais que `chat.dm.test.ts` : PGlite + l'application Express réelle.
 *
 * Ce que ces tests verrouillent :
 *   - quitter un canal custom retire la membership immédiatement ;
 *   - le départ du DERNIER membre archive le canal, l'audite et notifie les
 *     admins ;
 *   - quitter un message direct MASQUE le fil pour soi (archived_at) sans
 *     supprimer la membership ; un nouveau message (ou une réouverture) le
 *     fait réapparaître ;
 *   - general/team/admin ne sont pas quittables (code stable) ;
 *   - les préférences sont validées et personnelles ;
 *   - includeArchived, l'ordre des épinglés, la sourdine et le non-lu manuel ;
 *   - l'annulation d'une demande legacy et les endpoints d'approbation.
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

const PASSWORD = 'chat-leave-password';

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

let generalId = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string) {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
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
    kind: string;
    slug: string;
    unread: number;
    prefs: { pinned: boolean; muted: boolean; archived: boolean };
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

async function openDirect(token: string, userId: number): Promise<number> {
  const res = await auth(request(app).post('/api/chat/direct'), token).send({ userId });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.channel.id as number;
}

function setPrefs(token: string, channelId: number, body: Record<string, unknown>) {
  return auth(request(app).patch(`/api/chat/channels/${channelId}/prefs`), token).send(body);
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

  adminId = await insertUser('Admin Leave', 'admin-leave@test.ch', 'admin');
  aliceId = await insertUser('Alice Leave', 'alice-leave@test.ch', 'agent');
  bobId = await insertUser('Bob Leave', 'bob-leave@test.ch', 'agent');
  void (await insertUser('Carol Leave', 'carol-leave@test.ch', 'agent'));

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-leave@test.ch');
  aliceToken = await login('alice-leave@test.ch');
  bobToken = await login('bob-leave@test.ch');
  carolToken = await login('carol-leave@test.ch');

  const adminChannels = await channelsOf(adminToken);
  generalId = adminChannels.find((channel) => channel.slug === 'general')!.id;
});

afterAll(async () => {
  await pg?.close();
});

describe('V2 Lot 1 — préférences par utilisateur', () => {
  it('valide strictement le corps PATCH (booléens, non vide)', async () => {
    const channelId = await createCustom('Préférences', [aliceId]);

    const empty = await setPrefs(aliceToken, channelId, {});
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe('invalid_prefs');

    const wrongType = await setPrefs(aliceToken, channelId, { pinned: 'yes' });
    expect(wrongType.status).toBe(400);
    expect(wrongType.body.code).toBe('invalid_prefs');

    const ok = await setPrefs(aliceToken, channelId, { pinned: true, muted: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.prefs.pinned).toBe(true);
    expect(ok.body.prefs.muted).toBe(true);
    expect(ok.body.prefs.archived).toBe(false);
    expect(ok.body.prefs.pinnedAt).toBeTruthy();
  });

  it('épingle en tête, masque avec archived et respecte includeArchived', async () => {
    const channelId = await createCustom('À épingler', [aliceId, bobId]);

    await setPrefs(aliceToken, channelId, { pinned: true });
    const pinnedList = await channelsOf(aliceToken);
    const pinnedIndex = pinnedList.findIndex((channel) => channel.id === channelId);
    const generalIndex = pinnedList.findIndex((channel) => channel.id === generalId);
    expect(pinnedList[pinnedIndex].prefs.pinned).toBe(true);
    // Tous les épinglés passent devant les non-épinglés (le canal général, ici).
    expect(pinnedIndex).toBeGreaterThanOrEqual(0);
    expect(pinnedIndex).toBeLessThan(generalIndex);

    await setPrefs(aliceToken, channelId, { archived: true });
    const hidden = await channelsOf(aliceToken);
    expect(hidden.map((channel) => channel.id)).not.toContain(channelId);

    const visible = await channelsOf(aliceToken, '?includeArchived=true');
    const archived = visible.find((channel) => channel.id === channelId);
    expect(archived).toBeDefined();
    expect(archived!.prefs.archived).toBe(true);

    // Les préférences sont PERSONNELLES : Bob ne voit pas le masquage d'Alice.
    const bobList = await channelsOf(bobToken);
    expect(bobList.map((channel) => channel.id)).toContain(channelId);
  });

  it('refuse les préférences sur un canal inaccessible (403) et inconnu (404)', async () => {
    const channelId = await createCustom('Privé', [aliceId]);

    const forbidden = await setPrefs(carolToken, channelId, { pinned: true });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    const missing = await setPrefs(aliceToken, 999_999, { pinned: true });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('channel_not_found');
  });
});

describe('V2 Lot 1 — quitter un canal', () => {
  it('un canal custom : retire la membership immédiatement et coupe l’accès', async () => {
    const channelId = await createCustom('Projet Alice-Bob', [aliceId, bobId]);

    const left = await auth(request(app).post(`/api/chat/channels/${channelId}/leave`), aliceToken);
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    expect(left.body).toMatchObject({ channelId, kind: 'custom', left: true, channelArchived: false });

    // Alice n'est plus membre : accès refusé, et le canal disparaît de sa liste.
    const denied = await auth(request(app).get(`/api/chat/channels/${channelId}/messages`), aliceToken);
    expect(denied.status).toBe(403);
    const aliceChannels = await channelsOf(aliceToken);
    expect(aliceChannels.map((channel) => channel.id)).not.toContain(channelId);

    // Bob, lui, reste membre et voit toujours le canal.
    const bobChannels = await channelsOf(bobToken);
    expect(bobChannels.map((channel) => channel.id)).toContain(channelId);

    const members = await pg.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_channel_members WHERE channel_id = $1',
      [channelId],
    );
    expect(Number(members.rows[0].count)).toBe(1);
  });

  it('le départ du dernier membre archive le canal, l’audite et notifie les admins', async () => {
    const channelId = await createCustom('Dernier membre', [aliceId]);

    const left = await auth(request(app).post(`/api/chat/channels/${channelId}/leave`), aliceToken);
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    expect(left.body.channelArchived).toBe(true);

    const channel = await pg.query<{ is_archived: boolean }>(
      'SELECT is_archived FROM chat_channels WHERE id = $1',
      [channelId],
    );
    expect(channel.rows[0].is_archived).toBe(true);

    const audit = await pg.query<{ action: string }>(
      "SELECT action FROM audit_log WHERE entity = 'chat_channel' AND entity_id = $1 ORDER BY id DESC LIMIT 1",
      [channelId],
    );
    expect(audit.rows[0]?.action).toBe('leave_last_member');

    const notifications = await pg.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM notifications WHERE kind = 'chat.channel_archived'",
    );
    expect(Number(notifications.rows[0].count)).toBeGreaterThanOrEqual(1);

    // Reste restaurable par l'admin.
    const archivedList = await auth(request(app).get('/api/admin/chat/channels/archived'), adminToken);
    expect(archivedList.status).toBe(200);
    expect(archivedList.body.channels.map((entry: any) => entry.id)).toContain(channelId);
  });

  it('refuse de quitter general/team/admin avec le code CHANNEL_NOT_LEAVABLE', async () => {
    const general = await auth(request(app).post(`/api/chat/channels/${generalId}/leave`), aliceToken);
    expect(general.status).toBe(400);
    expect(general.body.code).toBe('CHANNEL_NOT_LEAVABLE');
    expect(general.body.error).toMatch(/sourdine|masquer/i);
  });

  it('un message direct : masque pour soi, réapparaît au nouveau message ou à la réouverture', async () => {
    const directId = await openDirect(aliceToken, bobId);

    const left = await auth(request(app).post(`/api/chat/channels/${directId}/leave`), aliceToken);
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    expect(left.body).toMatchObject({
      kind: 'direct',
      hidden: true,
      resurfacePolicy: 'new_message_or_reopen',
    });

    // Masqué pour Alice, toujours visible pour Bob : la membership n'est PAS
    // supprimée (getOrCreateDirect la recréerait).
    let aliceChannels = await channelsOf(aliceToken);
    expect(aliceChannels.map((channel) => channel.id)).not.toContain(directId);
    const bobChannels = await channelsOf(bobToken);
    expect(bobChannels.map((channel) => channel.id)).toContain(directId);

    const members = await pg.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_channel_members WHERE channel_id = $1',
      [directId],
    );
    expect(Number(members.rows[0].count)).toBe(2);

    // Un NOUVEAU message resurface le fil pour les deux participants.
    const sent = await auth(request(app).post(`/api/chat/channels/${directId}/messages`), bobToken).send({
      body: 'Je relance la conversation',
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    aliceChannels = await channelsOf(aliceToken);
    expect(aliceChannels.map((channel) => channel.id)).toContain(directId);

    // Re-masqué puis réouvert explicitement via POST /direct.
    await auth(request(app).post(`/api/chat/channels/${directId}/leave`), aliceToken);
    aliceChannels = await channelsOf(aliceToken);
    expect(aliceChannels.map((channel) => channel.id)).not.toContain(directId);
    await openDirect(aliceToken, bobId);
    aliceChannels = await channelsOf(aliceToken);
    expect(aliceChannels.map((channel) => channel.id)).toContain(directId);
  });

  it('refuse le retrait d’un non-membre (403) et d’un canal inconnu (404)', async () => {
    const channelId = await createCustom('Réservé', [aliceId]);

    const forbidden = await auth(request(app).post(`/api/chat/channels/${channelId}/leave`), carolToken);
    expect(forbidden.status).toBe(403);

    const missing = await auth(request(app).post('/api/chat/channels/999999/leave'), aliceToken);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('channel_not_found');
  });
});

describe('V2 Lot 1 — non-lu manuel et sourdine', () => {
  it('marque un canal comme non lu en reculant last_read_at avant le dernier message', async () => {
    const sent = await auth(request(app).post(`/api/chat/channels/${generalId}/messages`), bobToken).send({
      body: 'Message à relire',
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);

    await auth(request(app).post(`/api/chat/channels/${generalId}/read`), aliceToken);
    let aliceChannels = await channelsOf(aliceToken);
    expect(aliceChannels.find((channel) => channel.id === generalId)?.unread).toBe(0);

    const unread = await auth(request(app).post(`/api/chat/channels/${generalId}/unread`), aliceToken);
    expect(unread.status, JSON.stringify(unread.body)).toBe(200);
    expect(unread.body.unread).toBeGreaterThanOrEqual(1);

    aliceChannels = await channelsOf(aliceToken);
    expect(aliceChannels.find((channel) => channel.id === generalId)?.unread).toBeGreaterThanOrEqual(1);
  });

  it('exclut un canal en sourdine du résumé non-lu, puis le réintègre', async () => {
    await auth(request(app).post(`/api/chat/channels/${generalId}/unread`), aliceToken);

    const before = await auth(request(app).get('/api/chat/unread'), aliceToken);
    expect(before.status).toBe(200);
    expect(before.body.channels.map((entry: any) => entry.channelId)).toContain(generalId);

    await setPrefs(aliceToken, generalId, { muted: true });
    const muted = await auth(request(app).get('/api/chat/unread'), aliceToken);
    expect(muted.status).toBe(200);
    expect(muted.body.channels.map((entry: any) => entry.channelId)).not.toContain(generalId);

    await setPrefs(aliceToken, generalId, { muted: false });
    const unmuted = await auth(request(app).get('/api/chat/unread'), aliceToken);
    expect(unmuted.body.channels.map((entry: any) => entry.channelId)).toContain(generalId);
  });

  it('renvoie 409 quand le canal ne contient aucun message', async () => {
    const channelId = await createCustom('Vide', [aliceId]);
    const res = await auth(request(app).post(`/api/chat/channels/${channelId}/unread`), aliceToken);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('no_messages');
  });
});

describe('V2 Lot 1 — demandes de retrait legacy', () => {
  it('annule sa propre demande pending ; les autres ne sont pas touchées', async () => {
    const channelId = await createCustom('Demande legacy', [aliceId, bobId]);

    const created = await auth(request(app).post(`/api/chat/channels/${channelId}/leave-request`), aliceToken);
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    let pending = await auth(request(app).get('/api/admin/chat/leave-requests'), adminToken);
    expect(pending.status).toBe(200);
    expect(pending.body.requests.map((entry: any) => entry.channelId)).toContain(channelId);

    const cancelled = await auth(
      request(app).delete(`/api/chat/channels/${channelId}/leave-request`),
      aliceToken,
    );
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.cancelled).toBe(true);

    pending = await auth(request(app).get('/api/admin/chat/leave-requests'), adminToken);
    expect(pending.body.requests.map((entry: any) => entry.channelId)).not.toContain(channelId);

    const again = await auth(
      request(app).delete(`/api/chat/channels/${channelId}/leave-request`),
      aliceToken,
    );
    expect(again.status).toBe(404);
    expect(again.body.code).toBe('leave_request_not_found');
  });

  it('conserve le circuit d’approbation legacy (admin approuve)', async () => {
    const channelId = await createCustom('Approbation legacy', [aliceId]);

    const created = await auth(request(app).post(`/api/chat/channels/${channelId}/leave-request`), aliceToken);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const requestId = created.body.request.id;

    const approved = await auth(
      request(app).post(`/api/admin/chat/leave-requests/${requestId}/approve`),
      adminToken,
    );
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.status).toBe('approved');

    const denied = await auth(request(app).get(`/api/chat/channels/${channelId}/messages`), aliceToken);
    expect(denied.status).toBe(403);
  });
});
