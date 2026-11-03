import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * LOT 4c — transfert de messages.
 *
 * Application Express réelle + PGlite, comme les autres suites chat. Ce que ces
 * tests verrouillent :
 *   - le contrat : 1 à 5 canaux, déduplication, 201 `{ messages }` avec la
 *     provenance `forwardedFrom*`, aucun parent / mention / pièce jointe ;
 *   - les permissions : source inaccessible (autre équipe ou direct dont on
 *     n'est pas participant), y compris un admin non participant d'un direct ;
 *   - les refus métier : tombstone, corps vide, cible archivée, lot trop gros ;
 *   - l'atomicité : toutes les cibles sont validées avant la moindre écriture ;
 *   - l'audit et le SSE : une entrée PAR copie sans corps, un `chat.message`
 *     visible des seuls membres du canal cible, jamais du corps.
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

const PASSWORD = 'chat-forwarding-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let aliceToken = '';
let bobToken = '';
let carolToken = '';
let quotaToken = '';

let adminId = 0;
let aliceId = 0;
let bobId = 0;
let carolId = 0;
let quotaId = 0;

let teamA = 0;
let teamB = 0;

let generalId = 0;
let adminChannelId = 0;
let teamAChannelId = 0;
let teamBChannelId = 0;
let customOneId = 0;
let customTwoId = 0;
let directId = 0;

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

async function channelIdBySlug(token: string, slug: string): Promise<number> {
  const res = await auth(request(app).get('/api/chat/channels'), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.channels as Array<{ id: number; slug: string }>).find(
    (channel) => channel.slug === slug,
  )!.id;
}

async function sendMessage(token: string, channelId: number, body: string) {
  const res = await auth(
    request(app).post(`/api/chat/channels/${channelId}/messages`),
    token,
  ).send({ body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.message.id as number;
}

function forward(token: string, messageId: number, channelIds: unknown) {
  return auth(
    request(app).post(`/api/chat/messages/${messageId}/forward`),
    token,
  ).send({ channelIds });
}

async function messageCount(channelId: number): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(schema.chatMessages)
    .where(eq(schema.chatMessages.channelId, channelId));
  return Number(row.count);
}

async function copyRows(channelId: number, sourceId: number) {
  return db
    .select()
    .from(schema.chatMessages)
    .where(
      and(
        eq(schema.chatMessages.channelId, channelId),
        eq(schema.chatMessages.forwardedFromMessageId, sourceId),
      ),
    );
}

async function forwardAuditRows(copyIds: number[]) {
  return db
    .select()
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.entity, 'chat_message'),
        eq(schema.auditLog.action, 'forward'),
        inArray(schema.auditLog.entityId, copyIds),
      ),
    )
    .orderBy(schema.auditLog.id);
}

async function messageEvent(messageId: number) {
  const rows = await db
    .select()
    .from(schema.activityEvents)
    .where(eq(schema.activityEvents.kind, 'chat.message'))
    .orderBy(desc(schema.activityEvents.id))
    .limit(50);
  return rows.find(
    (row: { payload?: { messageId?: number } }) => row.payload?.messageId === messageId,
  ) as
    | {
        payload: Record<string, unknown>;
        visibleUserIds: number[] | null;
        summary: string;
      }
    | undefined;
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

  const [a] = await db.insert(schema.teams).values({ name: 'Équipe Forward A' }).returning();
  const [b] = await db.insert(schema.teams).values({ name: 'Équipe Forward B' }).returning();
  teamA = a.id;
  teamB = b.id;

  adminId = await insertUser('Admin Forward', 'admin-forward@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Forward', 'alice-forward@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob Forward', 'bob-forward@test.ch', 'agent', teamA);
  carolId = await insertUser('Carol Forward', 'carol-forward@test.ch', 'agent', teamB);
  quotaId = await insertUser('Quota Forward', 'quota-forward@test.ch', 'agent', teamA);

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamA, userId: quotaId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-forward@test.ch');
  aliceToken = await login('alice-forward@test.ch');
  bobToken = await login('bob-forward@test.ch');
  carolToken = await login('carol-forward@test.ch');
  quotaToken = await login('quota-forward@test.ch');

  generalId = await channelIdBySlug(adminToken, 'general');
  adminChannelId = await channelIdBySlug(adminToken, 'admin');
  teamAChannelId = await channelIdBySlug(adminToken, `team-${teamA}`);
  teamBChannelId = await channelIdBySlug(adminToken, `team-${teamB}`);

  const first = await auth(request(app).post('/api/admin/chat/channels'), adminToken).send({
    name: 'Transfert Un',
    memberIds: [aliceId, bobId],
  });
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  customOneId = first.body.channel.id;

  const second = await auth(request(app).post('/api/admin/chat/channels'), adminToken).send({
    name: 'Transfert Deux',
    memberIds: [aliceId, bobId],
  });
  expect(second.status, JSON.stringify(second.body)).toBe(201);
  customTwoId = second.body.channel.id;

  const direct = await auth(request(app).post('/api/chat/direct'), aliceToken).send({
    userId: bobId,
  });
  expect(direct.status, JSON.stringify(direct.body)).toBe(201);
  directId = direct.body.channel.id;
});

afterAll(async () => {
  await pg?.close();
});

describe('F — contrat de transfert', () => {
  it('crée une copie par canal avec la provenance, sans fil ni mention', async () => {
    const sourceId = await sendMessage(bobToken, generalId, 'Texte source Lot 4c');

    const res = await forward(aliceToken, sourceId, [teamAChannelId, generalId]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.messages).toHaveLength(2);

    const byChannel = new Map(
      (res.body.messages as Array<Record<string, any>>).map((message) => [
        message.channelId,
        message,
      ]),
    );
    for (const channelId of [teamAChannelId, generalId]) {
      expect(byChannel.get(channelId)).toMatchObject({
        channelId,
        authorId: aliceId,
        body: 'Texte source Lot 4c',
        mentions: [],
        parentMessageId: null,
        forwardedFromMessageId: sourceId,
        forwardedFromAuthorId: bobId,
        forwardedFromAuthorName: 'Bob Forward',
        attachments: [],
      });
    }

    const rows = await copyRows(teamAChannelId, sourceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      channelId: teamAChannelId,
      authorId: aliceId,
      body: 'Texte source Lot 4c',
      mentions: [],
      parentMessageId: null,
    });
  });

  it('déduplique les canaux cibles identiques (une seule copie)', async () => {
    const sourceId = await sendMessage(bobToken, generalId, 'Doublon de cible');
    const before = await messageCount(teamAChannelId);

    const res = await forward(aliceToken, sourceId, [teamAChannelId, teamAChannelId]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.messages).toHaveLength(1);
    expect(await messageCount(teamAChannelId)).toBe(before + 1);
    expect(await copyRows(teamAChannelId, sourceId)).toHaveLength(1);
  });

  it('refuse une liste absente, vide ou mal typée avec invalid_forward', async () => {
    const sourceId = await sendMessage(bobToken, generalId, 'Cibles invalides');
    for (const channelIds of [undefined, [], [0], [-1], ['abc'], [1.5], [null]]) {
      const res = await forward(aliceToken, sourceId, channelIds as unknown);
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body.code, JSON.stringify(res.body)).toBe('invalid_forward');
    }
  });

  it('refuse plus de cinq canaux avec too_many_forward_targets', async () => {
    const sourceId = await sendMessage(bobToken, generalId, 'Trop de cibles');
    const res = await forward(adminToken, sourceId, [
      generalId,
      adminChannelId,
      teamAChannelId,
      teamBChannelId,
      customOneId,
      customTwoId,
    ]);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('too_many_forward_targets');
    expect(await copyRows(teamAChannelId, sourceId)).toHaveLength(0);
  });

  it('renvoie 404 pour un message inconnu et 400 pour un identifiant invalide', async () => {
    const missing = await forward(aliceToken, 999_999, [generalId]);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('message_not_found');

    const invalid = await forward(aliceToken, 0, [generalId]);
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_message_id');
  });

  it('autorise le re-transfert d’une copie (provenance vers la copie)', async () => {
    const sourceId = await sendMessage(bobToken, generalId, 'Premier transfert');
    const first = await forward(aliceToken, sourceId, [teamAChannelId]);
    expect(first.status).toBe(201);
    const copyId = first.body.messages[0].id as number;

    const second = await forward(aliceToken, copyId, [generalId]);
    expect(second.status).toBe(201);
    expect(second.body.messages[0]).toMatchObject({
      forwardedFromMessageId: copyId,
      forwardedFromAuthorId: aliceId,
      forwardedFromAuthorName: 'Alice Forward',
      body: 'Premier transfert',
    });
  });
});

describe('F — permissions, archivage et tombstones', () => {
  it('refuse une source d’une autre équipe (403) avant toute écriture', async () => {
    const sourceId = await sendMessage(bobToken, teamAChannelId, 'Source équipe A');
    const before = await messageCount(teamBChannelId);

    const res = await forward(carolToken, sourceId, [teamBChannelId]);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('channel_forbidden');
    expect(await messageCount(teamBChannelId)).toBe(before);
    expect(await copyRows(teamBChannelId, sourceId)).toHaveLength(0);
  });

  it('autorise les participants d’un direct et refuse un admin non participant', async () => {
    const sourceId = await sendMessage(aliceToken, directId, 'Secret du direct');

    const denied = await forward(adminToken, sourceId, [generalId]);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('channel_forbidden');
    expect(await copyRows(generalId, sourceId)).toHaveLength(0);

    const allowed = await forward(bobToken, sourceId, [generalId]);
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(201);
    expect(allowed.body.messages[0]).toMatchObject({
      channelId: generalId,
      body: 'Secret du direct',
      forwardedFromMessageId: sourceId,
      forwardedFromAuthorId: aliceId,
      forwardedFromAuthorName: 'Alice Forward',
    });
  });

  it('refuse un message supprimé (409 message_deleted)', async () => {
    const sourceId = await sendMessage(bobToken, teamAChannelId, 'À supprimer avant transfert');
    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${sourceId}`),
      bobToken,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

    const res = await forward(aliceToken, sourceId, [teamAChannelId]);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('message_deleted');
    expect(await copyRows(teamAChannelId, sourceId)).toHaveLength(0);
  });

  it('refuse un message sans texte (400 forward_empty_body)', async () => {
    const [empty] = await db
      .insert(schema.chatMessages)
      .values({ channelId: teamAChannelId, authorId: bobId, body: '   ' })
      .returning({ id: schema.chatMessages.id });

    const res = await forward(aliceToken, empty.id, [generalId]);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('forward_empty_body');
    expect(await copyRows(generalId, empty.id)).toHaveLength(0);
  });

  it('refuse une cible archivée sans écriture partielle', async () => {
    const archived = await auth(
      request(app).patch(`/api/admin/chat/channels/${customOneId}`),
      adminToken,
    ).send({ archived: true });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);

    const sourceId = await sendMessage(bobToken, generalId, 'Cible archivée');
    const before = await messageCount(teamAChannelId);

    const res = await forward(aliceToken, sourceId, [teamAChannelId, customOneId]);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('channel_archived');
    expect(await messageCount(teamAChannelId)).toBe(before);
    expect(await copyRows(teamAChannelId, sourceId)).toHaveLength(0);
  });

  it('valide TOUTES les cibles avant la transaction (403 = aucune copie)', async () => {
    const sourceId = await sendMessage(bobToken, teamAChannelId, 'Lot tout ou rien');
    const before = await messageCount(teamAChannelId);

    const res = await forward(aliceToken, sourceId, [teamAChannelId, teamBChannelId]);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('channel_forbidden');
    expect(await messageCount(teamAChannelId)).toBe(before);
    expect(await copyRows(teamAChannelId, sourceId)).toHaveLength(0);
  });
});

describe('F — audit et SSE', () => {
  it('audite chaque copie sans jamais journaliser le corps', async () => {
    const secretBody = 'Corps confidentiel qui ne doit pas entrer dans l’audit';
    const sourceId = await sendMessage(bobToken, generalId, secretBody);

    const res = await forward(aliceToken, sourceId, [teamAChannelId, generalId]);
    expect(res.status).toBe(201);
    const copyIds = (res.body.messages as Array<{ id: number }>).map((message) => message.id);

    const audits = await forwardAuditRows(copyIds);
    expect(audits).toHaveLength(2);
    for (const row of audits as Array<Record<string, any>>) {
      expect(row.actorUserId).toBe(aliceId);
      expect(row.before).toMatchObject({ sourceMessageId: sourceId });
      expect(row.after).toMatchObject({
        forwardedFromMessageId: sourceId,
        forwardedFromAuthorId: bobId,
      });
      const serialized = JSON.stringify([row.before, row.after]);
      expect(serialized).not.toContain(secretBody);
      expect(serialized).not.toContain('Corps confidentiel');
    }
  });

  it('émet un chat.message visible des seuls membres du canal cible, sans corps', async () => {
    const secretBody = 'Message SSE sans corps dans le payload';
    const sourceId = await sendMessage(bobToken, generalId, secretBody);

    const res = await forward(aliceToken, sourceId, [teamAChannelId]);
    expect(res.status).toBe(201);
    const copy = res.body.messages[0] as { id: number; channelId: number };

    const event = await messageEvent(copy.id);
    expect(event).toBeTruthy();
    expect(event!.payload).toMatchObject({
      channelId: teamAChannelId,
      messageId: copy.id,
      authorId: aliceId,
      mentions: [],
      parentMessageId: null,
      forwardedFromMessageId: sourceId,
      forwardedFromAuthorId: bobId,
    });
    expect(event!.payload).not.toHaveProperty('body');
    expect(JSON.stringify(event!.payload)).not.toContain(secretBody);
    expect(event!.summary).not.toContain(secretBody);
    expect(event!.visibleUserIds).toEqual(
      expect.arrayContaining([aliceId, bobId, adminId]),
    );
    expect(event!.visibleUserIds).not.toContain(carolId);
  });

  it('avance le curseur de l’auteur sur chaque canal cible', async () => {
    const sourceId = await sendMessage(bobToken, generalId, 'Curseur après transfert');
    const res = await forward(aliceToken, sourceId, [teamAChannelId, generalId]);
    expect(res.status).toBe(201);

    const reads = await db
      .select()
      .from(schema.chatReads)
      .where(
        and(
          eq(schema.chatReads.userId, aliceId),
          inArray(schema.chatReads.channelId, [teamAChannelId, generalId]),
        ),
      );
    expect(reads).toHaveLength(2);
    for (const read of reads as Array<{ lastReadAt: Date }>) {
      expect(read.lastReadAt).toBeTruthy();
    }
  });
});

describe('F — quota de transferts', () => {
  it('bloque au 25e transfert en 15 minutes (IP + utilisateur)', async () => {
    const sourceId = await sendMessage(bobToken, generalId, 'Message quota transfert');

    for (let index = 0; index < 24; index += 1) {
      const res = await forward(quotaToken, sourceId, [teamAChannelId]);
      expect(res.status, `appel ${index} : ${JSON.stringify(res.body)}`).toBe(201);
    }

    const limited = await forward(quotaToken, sourceId, [teamAChannelId]);
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('rate_limited');
  });
});
