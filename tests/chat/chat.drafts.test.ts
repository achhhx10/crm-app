import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq, isNull } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * Brouillons de chat (Lot 3) — application Express réelle + PGlite.
 *
 * Ce que ces tests figent :
 *   - le CRUD et l'UPSERT sur les DEUX index partiels (canal / fil), sans
 *     doublon même après plusieurs PUT ;
 *   - l'accès : un brouillon direct reste invisible aux non-participants,
 *     ADMIN COMPRIS, et un canal d'équipe reste fermé aux autres équipes ;
 *   - la validation du parent de fil (racine, même canal, non supprimée) ;
 *   - la suppression atomique par l'envoi : seul le brouillon du contexte
 *     envoyé disparaît, et un envoi refusé conserve le brouillon ;
 *   - l'isolation canal / fil / racine / utilisateur.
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

const PASSWORD = 'chat-drafts-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let aliceToken = '';
let bobToken = '';
let carolToken = '';

let aliceId = 0;
let bobId = 0;
let carolId = 0;

let teamA = 0;
let teamB = 0;

let generalId = 0;
let adminChannelId = 0;
let teamAChannelId = 0;
let teamBChannelId = 0;
let directAliceBobId = 0;

let generalRoot1 = 0;
let generalRoot2 = 0;
let generalReply = 0;
let teamARoot = 0;
let deletedRoot = 0;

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

async function insertMessage(
  channelId: number,
  authorId: number,
  body: string,
  parentMessageId: number | null = null,
): Promise<number> {
  const [row] = await db
    .insert(schema.chatMessages)
    .values({ channelId, authorId, body, parentMessageId })
    .returning({ id: schema.chatMessages.id });
  return row.id as number;
}

function draftPath(channelId: number, parentMessageId?: number | null): string {
  const base = `/api/chat/channels/${channelId}/draft`;
  return typeof parentMessageId === 'number' && parentMessageId > 0
    ? `${base}?parentMessageId=${parentMessageId}`
    : base;
}

async function getDraft(
  token: string,
  channelId: number,
  parentMessageId?: number | null,
): Promise<{ status: number; body: any }> {
  return auth(request(app).get(draftPath(channelId, parentMessageId)), token);
}

async function putDraft(
  token: string,
  channelId: number,
  body: unknown,
  parentMessageId?: number | null,
): Promise<{ status: number; body: any }> {
  const payload: Record<string, unknown> = { body };
  if (parentMessageId !== undefined && parentMessageId !== null) {
    payload.parentMessageId = parentMessageId;
  }
  return auth(request(app).put(`/api/chat/channels/${channelId}/draft`), token).send(payload);
}

async function removeDraft(
  token: string,
  channelId: number,
  parentMessageId?: number | null,
): Promise<{ status: number; body: any }> {
  return auth(request(app).delete(draftPath(channelId, parentMessageId)), token);
}

async function countDrafts(
  channelId: number,
  parentMessageId: number | null = null,
  userId?: number,
): Promise<number> {
  const conditions = [
    eq(schema.chatDrafts.channelId, channelId),
    parentMessageId === null
      ? isNull(schema.chatDrafts.parentMessageId)
      : eq(schema.chatDrafts.parentMessageId, parentMessageId),
  ];
  if (typeof userId === 'number') conditions.push(eq(schema.chatDrafts.userId, userId));
  const rows = await db
    .select({ id: schema.chatDrafts.id })
    .from(schema.chatDrafts)
    .where(and(...conditions));
  return rows.length;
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

  await insertUser('Admin Drafts', 'admin-drafts@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Alpha', 'alice-drafts@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob Alpha', 'bob-drafts@test.ch', 'agent', teamA);
  carolId = await insertUser('Carol Bêta', 'carol-drafts@test.ch', 'agent', teamB);

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-drafts@test.ch');
  aliceToken = await login('alice-drafts@test.ch');
  bobToken = await login('bob-drafts@test.ch');
  carolToken = await login('carol-drafts@test.ch');

  const channelsRes = await auth(request(app).get('/api/chat/channels'), adminToken);
  expect(channelsRes.status, JSON.stringify(channelsRes.body)).toBe(200);
  const channels = channelsRes.body.channels as Array<{ id: number; slug: string }>;
  generalId = channels.find((channel) => channel.slug === 'general')!.id;
  adminChannelId = channels.find((channel) => channel.slug === 'admin')!.id;
  teamAChannelId = channels.find((channel) => channel.slug === `team-${teamA}`)!.id;
  teamBChannelId = channels.find((channel) => channel.slug === `team-${teamB}`)!.id;

  const direct = await auth(request(app).post('/api/chat/direct'), aliceToken).send({
    userId: bobId,
  });
  expect(direct.status, JSON.stringify(direct.body)).toBe(201);
  directAliceBobId = direct.body.channel.id;

  generalRoot1 = await insertMessage(generalId, aliceId, 'racine générale 1');
  generalRoot2 = await insertMessage(generalId, aliceId, 'racine générale 2');
  generalReply = await insertMessage(generalId, bobId, 'réponse du fil 1', generalRoot1);
  teamARoot = await insertMessage(teamAChannelId, aliceId, 'racine équipe Alpha');
  deletedRoot = await insertMessage(generalId, aliceId, 'racine supprimée');
  await db
    .update(schema.chatMessages)
    .set({ deletedAt: new Date(), body: '' })
    .where(eq(schema.chatMessages.id, deletedRoot));
});

afterAll(async () => {
  await pg?.close();
});

describe('Brouillons chat — CRUD et upsert', () => {
  it('renvoie { draft: null } quand aucun brouillon n’existe', async () => {
    const res = await getDraft(aliceToken, generalId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ draft: null });
  });

  it('crée puis relit un brouillon de canal', async () => {
    const created = await putDraft(aliceToken, generalId, '  Bonjour le canal  ');
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.draft.body).toBe('Bonjour le canal');
    expect(typeof created.body.draft.updatedAt).toBe('string');
    expect(Number.isNaN(new Date(created.body.draft.updatedAt).getTime())).toBe(false);

    const read = await getDraft(aliceToken, generalId);
    expect(read.status).toBe(200);
    expect(read.body.draft.body).toBe('Bonjour le canal');
    expect(await countDrafts(generalId)).toBe(1);
  });

  it('met à jour la MÊME ligne (pas de doublon d’index partiel)', async () => {
    const updated = await putDraft(aliceToken, generalId, 'Bonjour modifié');
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.draft.body).toBe('Bonjour modifié');
    expect(await countDrafts(generalId)).toBe(1);

    const second = await putDraft(aliceToken, generalId, 'Bonjour encore modifié');
    expect(second.status).toBe(200);
    expect(await countDrafts(generalId)).toBe(1);
    expect((await getDraft(aliceToken, generalId)).body.draft.body).toBe('Bonjour encore modifié');
  });

  it('supprime via un corps vide, puis reste idempotent avec DELETE', async () => {
    const emptied = await putDraft(aliceToken, generalId, '   ');
    expect(emptied.status, JSON.stringify(emptied.body)).toBe(200);
    expect(emptied.body).toEqual({ draft: null });
    expect(await countDrafts(generalId)).toBe(0);

    const deleted = await removeDraft(aliceToken, generalId);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deleted: true });
    expect((await removeDraft(aliceToken, generalId)).body).toEqual({ deleted: true });
  });

  it('accepte 2000 caractères et refuse 2001 sans écraser le brouillon existant', async () => {
    await putDraft(aliceToken, generalId, 'base conservée');

    const max = await putDraft(aliceToken, generalId, 'x'.repeat(2000));
    expect(max.status, JSON.stringify(max.body)).toBe(200);
    expect(max.body.draft.body).toHaveLength(2000);

    const tooLong = await putDraft(aliceToken, generalId, 'x'.repeat(2001));
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe('invalid_body');
    expect((await getDraft(aliceToken, generalId)).body.draft.body).toHaveLength(2000);

    await removeDraft(aliceToken, generalId);
    await putDraft(aliceToken, generalId, 'base conservée');
    const stillThere = await putDraft(aliceToken, generalId, 'y'.repeat(2001));
    expect(stillThere.status).toBe(400);
    expect((await getDraft(aliceToken, generalId)).body.draft.body).toBe('base conservée');
  });

  it('refuse un corps absent ou non textuel, et un parent non entier', async () => {
    const missing = await auth(request(app).put(`/api/chat/channels/${generalId}/draft`), aliceToken).send({});
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('invalid_body');

    expect((await putDraft(aliceToken, generalId, 42)).status).toBe(400);
    expect((await putDraft(aliceToken, generalId, 'ok', 0)).status).toBe(400);
    expect((await putDraft(aliceToken, generalId, 'ok', 'abc' as never)).status).toBe(400);

    const badQuery = await auth(
      request(app).get(`/api/chat/channels/${generalId}/draft?parentMessageId=abc`),
      aliceToken,
    );
    expect(badQuery.status).toBe(400);
    expect(badQuery.body.code).toBe('invalid_parent');
  });

  it('traite un parent null ou absent de valeur comme brouillon de canal', async () => {
    const nullParent = await auth(
      request(app).put(`/api/chat/channels/${generalId}/draft`),
      aliceToken,
    ).send({ body: 'canal avec parent null', parentMessageId: null });
    expect(nullParent.status, JSON.stringify(nullParent.body)).toBe(200);
    expect(nullParent.body.draft.body).toBe('canal avec parent null');

    const emptyQuery = await auth(
      request(app).get(`/api/chat/channels/${generalId}/draft?parentMessageId=`),
      aliceToken,
    );
    expect(emptyQuery.status).toBe(200);
    expect(emptyQuery.body.draft.body).toBe('canal avec parent null');
    expect(await countDrafts(generalId, null, aliceId)).toBe(1);

    await removeDraft(aliceToken, generalId);
  });
});

describe('Brouillons chat — accès et périmètre', () => {
  it('exige un jeton', async () => {
    const anonymous = await request(app).get(`/api/chat/channels/${generalId}/draft`);
    expect(anonymous.status).toBe(401);
  });

  it('refuse un canal d’une autre équipe ou administrateur (403)', async () => {
    const otherTeam = await getDraft(carolToken, teamAChannelId);
    expect(otherTeam.status).toBe(403);
    expect(otherTeam.body.code).toBe('channel_forbidden');

    expect((await getDraft(aliceToken, teamBChannelId)).status).toBe(403);
    expect((await getDraft(aliceToken, adminChannelId)).status).toBe(403);
    expect((await putDraft(carolToken, teamAChannelId, 'intrusion')).status).toBe(403);
  });

  it('renvoie 404 pour un canal inexistant et 400 pour un identifiant invalide', async () => {
    const missing = await getDraft(aliceToken, 999_999);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('channel_not_found');

    const invalid = await getDraft(aliceToken, 'abc' as never);
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_channel_id');
  });

  it('réserve le brouillon direct aux deux participants, admin compris', async () => {
    expect((await getDraft(aliceToken, directAliceBobId)).status).toBe(200);
    expect((await putDraft(aliceToken, directAliceBobId, 'secret alice')).status).toBe(200);
    // Un brouillon est PERSONNEL : Bob a le droit d'entrer dans le direct,
    // mais ne voit jamais celui d'Alice.
    const bobView = await getDraft(bobToken, directAliceBobId);
    expect(bobView.status).toBe(200);
    expect(bobView.body.draft).toBeNull();

    expect((await putDraft(bobToken, directAliceBobId, 'secret bob')).status).toBe(200);
    expect((await getDraft(aliceToken, directAliceBobId)).body.draft.body).toBe('secret alice');
    expect((await getDraft(bobToken, directAliceBobId)).body.draft.body).toBe('secret bob');

    const admin = await getDraft(adminToken, directAliceBobId);
    expect(admin.status).toBe(403);
    expect(admin.body.code).toBe('channel_forbidden');

    const carol = await putDraft(carolToken, directAliceBobId, 'pas à moi');
    expect(carol.status).toBe(403);

    await removeDraft(aliceToken, directAliceBobId);
    await removeDraft(bobToken, directAliceBobId);
  });
});

describe('Brouillons chat — isolation canal / fil / utilisateur', () => {
  it('sépare le brouillon du canal de celui de chaque racine de fil', async () => {
    await putDraft(aliceToken, generalId, 'canal alice');
    await putDraft(aliceToken, generalId, 'fil alice 1', generalRoot1);
    await putDraft(aliceToken, generalId, 'fil alice 2', generalRoot2);
    await putDraft(bobToken, generalId, 'canal bob');
    await putDraft(aliceToken, teamAChannelId, 'canal équipe');

    expect((await getDraft(aliceToken, generalId)).body.draft.body).toBe('canal alice');
    expect((await getDraft(aliceToken, generalId, generalRoot1)).body.draft.body).toBe('fil alice 1');
    expect((await getDraft(aliceToken, generalId, generalRoot2)).body.draft.body).toBe('fil alice 2');
    expect((await getDraft(bobToken, generalId)).body.draft.body).toBe('canal bob');
    expect((await getDraft(aliceToken, teamAChannelId)).body.draft.body).toBe('canal équipe');

    expect(await countDrafts(generalId, null)).toBe(2);
    expect(await countDrafts(generalId, generalRoot1)).toBe(1);
    expect(await countDrafts(generalId, generalRoot2)).toBe(1);
    expect(await countDrafts(teamAChannelId, null)).toBe(1);
  });

  it('ne mélange jamais deux utilisateurs sur le même contexte', async () => {
    await putDraft(bobToken, generalId, 'brouillon de bob', generalRoot1);
    expect((await getDraft(aliceToken, generalId, generalRoot1)).body.draft.body).toBe('fil alice 1');
    expect((await getDraft(bobToken, generalId, generalRoot1)).body.draft.body).toBe('brouillon de bob');

    await putDraft(bobToken, generalId, 'brouillon de bob modifié');
    expect((await getDraft(aliceToken, generalId)).body.draft.body).toBe('canal alice');
    expect((await getDraft(bobToken, generalId)).body.draft.body).toBe('brouillon de bob modifié');
  });
});

describe('Brouillons chat — validation du parent de fil', () => {
  it('accepte une racine du même canal', async () => {
    const res = await putDraft(aliceToken, generalId, 'réponse en préparation', generalRoot2);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.draft.body).toBe('réponse en préparation');
  });

  it('refuse une réponse, une racine d’un autre canal, une racine supprimée et un parent inconnu', async () => {
    const reply = await putDraft(aliceToken, generalId, 'parent réponse', generalReply);
    expect(reply.status).toBe(409);
    expect(reply.body.code).toBe('invalid_parent_level');

    const otherChannel = await putDraft(aliceToken, generalId, 'parent autre canal', teamARoot);
    expect(otherChannel.status).toBe(400);
    expect(otherChannel.body.code).toBe('invalid_parent');

    const removed = await putDraft(aliceToken, generalId, 'parent supprimé', deletedRoot);
    expect(removed.status).toBe(409);
    expect(removed.body.code).toBe('parent_deleted');

    const unknown = await putDraft(aliceToken, generalId, 'parent inconnu', 999_999);
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('parent_not_found');
  });
});

describe('Brouillons chat — l’envoi supprime le bon brouillon', () => {
  it('supprime le brouillon de canal après un message racine réussi', async () => {
    await removeDraft(aliceToken, generalId);
    await putDraft(aliceToken, generalId, 'texte du brouillon à envoyer');
    await putDraft(aliceToken, generalId, 'fil intact 1', generalRoot1);

    const sent = await auth(request(app).post(`/api/chat/channels/${generalId}/messages`), aliceToken).send({
      body: 'message envoyé',
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);

    expect((await getDraft(aliceToken, generalId)).body.draft).toBeNull();
    expect((await getDraft(aliceToken, generalId, generalRoot1)).body.draft.body).toBe('fil intact 1');
  });

  it('supprime le brouillon du fil après une réponse réussie, sans toucher au canal', async () => {
    await putDraft(aliceToken, generalId, 'canal toujours là');
    await putDraft(aliceToken, generalId, 'réponse à envoyer', generalRoot1);
    await putDraft(aliceToken, generalId, 'autre fil intact', generalRoot2);

    const sent = await auth(request(app).post(`/api/chat/channels/${generalId}/messages`), aliceToken).send({
      body: 'réponse envoyée',
      parentMessageId: generalRoot1,
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.message.parentMessageId).toBe(generalRoot1);

    expect((await getDraft(aliceToken, generalId, generalRoot1)).body.draft).toBeNull();
    expect((await getDraft(aliceToken, generalId)).body.draft.body).toBe('canal toujours là');
    expect((await getDraft(aliceToken, generalId, generalRoot2)).body.draft.body).toBe('autre fil intact');
  });

  it('ne supprime que le brouillon du canal où l’envoi a lieu', async () => {
    await putDraft(aliceToken, teamAChannelId, 'brouillon équipe');
    await putDraft(aliceToken, generalId, 'brouillon général');

    const sent = await auth(request(app).post(`/api/chat/channels/${generalId}/messages`), aliceToken).send({
      body: 'message général',
    });
    expect(sent.status).toBe(201);

    expect((await getDraft(aliceToken, generalId)).body.draft).toBeNull();
    expect((await getDraft(aliceToken, teamAChannelId)).body.draft.body).toBe('brouillon équipe');
  });

  it('conserve le brouillon quand l’envoi échoue', async () => {
    await putDraft(aliceToken, generalId, 'brouillon à conserver');
    const tooLong = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: 'x'.repeat(2001) });
    expect(tooLong.status).toBe(400);
    expect((await getDraft(aliceToken, generalId)).body.draft.body).toBe('brouillon à conserver');

    await putDraft(aliceToken, generalId, 'fil à conserver', generalRoot2);
    const badParent = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: 'réponse invalide', parentMessageId: teamARoot });
    expect(badParent.status).toBe(400);
    expect(badParent.body.code).toBe('invalid_parent');
    expect((await getDraft(aliceToken, generalId, generalRoot2)).body.draft.body).toBe('fil à conserver');
  });

  it('restaure le brouillon quand une pièce jointe fait échouer la transaction', async () => {
    // Pièce déjà rattachée à un message : la validation échoue APRÈS l'insert
    // du message et la suppression du brouillon, donc seul le rollback peut le
    // ramener. C'est le scénario qui distingue un DELETE transactionnel d'un
    // DELETE prématuré hors transaction.
    const [attachment] = await db
      .insert(schema.chatAttachments)
      .values({
        channelId: generalId,
        uploaderId: aliceId,
        messageId: generalRoot1,
        filename: 'deja-utilisee.png',
        mime: 'image/png',
        size: 1,
        data: Buffer.from([1]),
      })
      .returning({ id: schema.chatAttachments.id });

    await putDraft(aliceToken, generalId, 'brouillon sauvé par le rollback');
    const failed = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: 'message avec pièce déjà liée', attachmentIds: [attachment.id] });
    expect(failed.status).toBe(400);
    expect(failed.body.code).toBe('invalid_attachment');
    expect((await getDraft(aliceToken, generalId)).body.draft.body).toBe(
      'brouillon sauvé par le rollback',
    );
  });

  it('n’invente jamais de brouillon lors d’un envoi', async () => {
    await removeDraft(aliceToken, generalId);
    await removeDraft(aliceToken, generalId, generalRoot2);

    const sent = await auth(request(app).post(`/api/chat/channels/${generalId}/messages`), aliceToken).send({
      body: 'sans brouillon préalable',
      parentMessageId: generalRoot2,
    });
    expect(sent.status).toBe(201);

    expect((await getDraft(aliceToken, generalId)).body.draft).toBeNull();
    expect((await getDraft(aliceToken, generalId, generalRoot2)).body.draft).toBeNull();
    expect(await countDrafts(generalId, null, aliceId)).toBe(0);
    expect(await countDrafts(generalId, generalRoot2, aliceId)).toBe(0);
  });
});
