import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, desc, eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * LOT 4b — signalements de messages et modération.
 *
 * Application Express réelle + PGlite, comme les autres suites chat. Ce que ces
 * tests verrouillent :
 *   - la création : validation, propre message, message supprimé, doublon
 *     pending, permissions et quota 10 / 15 min ;
 *   - la file admin : compteurs, pagination keyset, absence totale de corps de
 *     DM (ni dans `messagePreview`, ni dans la réponse sérialisée) ;
 *   - resolve / dismiss : verrou, `already_decided`, audit sans note ni corps ;
 *   - tombstone : nettoyage des pièces jointes/réactions/épingles, audit
 *     `chat_message` sans corps, SSE aux seuls membres, DM traité par un admin
 *     non participant.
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

const PASSWORD = 'chat-reports-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let aliceToken = '';
let bobToken = '';
let carolToken = '';
let daveToken = '';
let quotaToken = '';

let adminId = 0;
let aliceId = 0;
let bobId = 0;
let carolId = 0;
let daveId = 0;
let quotaId = 0;

let teamA = 0;
let teamB = 0;
let modChannelId = 0;
let generalId = 0;

let firstMessageId = 0;
let firstReportId = 0;
let firstNote = '';
let dmSecret = '';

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

async function sendMessage(token: string, channelId: number, body: string) {
  const res = await auth(
    request(app).post(`/api/chat/channels/${channelId}/messages`),
    token,
  ).send({ body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.message.id as number;
}

function reportMessage(token: string, messageId: number, body: Record<string, unknown>) {
  return auth(request(app).post(`/api/chat/messages/${messageId}/report`), token).send(body);
}

async function channelIdBySlug(token: string, slug: string): Promise<number> {
  const res = await auth(request(app).get('/api/chat/channels'), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.channels as Array<{ id: number; slug: string }>).find(
    (channel) => channel.slug === slug,
  )!.id;
}

async function messageRow(messageId: number) {
  const [row] = await db
    .select({
      body: schema.chatMessages.body,
      mentions: schema.chatMessages.mentions,
      deletedAt: schema.chatMessages.deletedAt,
      deletedBy: schema.chatMessages.deletedBy,
    })
    .from(schema.chatMessages)
    .where(eq(schema.chatMessages.id, messageId));
  return row as
    | {
        body: string;
        mentions: number[];
        deletedAt: Date | null;
        deletedBy: number | null;
      }
    | undefined;
}

async function reportRow(reportId: number) {
  const [row] = await db
    .select()
    .from(schema.chatMessageReports)
    .where(eq(schema.chatMessageReports.id, reportId));
  return row;
}

async function reportAudit(entityId: number, action: string) {
  const [row] = await db
    .select()
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.entity, 'chat_message_report'),
        eq(schema.auditLog.entityId, entityId),
        eq(schema.auditLog.action, action),
      ),
    )
    .orderBy(desc(schema.auditLog.id));
  return row as { before: unknown; after: unknown } | undefined;
}

async function messageDeleteAudit(messageId: number) {
  const [row] = await db
    .select()
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.entity, 'chat_message'),
        eq(schema.auditLog.entityId, messageId),
        eq(schema.auditLog.action, 'delete'),
      ),
    )
    .orderBy(desc(schema.auditLog.id));
  return row as { before: unknown; after: unknown } | undefined;
}

async function deletedEvent(messageId: number) {
  const rows = await db
    .select()
    .from(schema.activityEvents)
    .where(eq(schema.activityEvents.kind, 'chat.message.deleted'))
    .orderBy(desc(schema.activityEvents.id))
    .limit(30);
  return rows.find(
    (row: { payload: { messageId?: number } }) => row.payload?.messageId === messageId,
  ) as
    | {
        payload: Record<string, unknown>;
        visibleUserIds: number[] | null;
        summary: string;
      }
    | undefined;
}

async function countsInDb() {
  const rows = await db
    .select({
      status: schema.chatMessageReports.status,
      count: sql<number>`COUNT(*)::int`,
    })
    .from(schema.chatMessageReports)
    .groupBy(schema.chatMessageReports.status);
  const counts = { pending: 0, resolved: 0, dismissed: 0 };
  for (const row of rows as Array<{ status: string; count: number }>) {
    if (row.status === 'pending' || row.status === 'resolved' || row.status === 'dismissed') {
      counts[row.status] = Number(row.count);
    }
  }
  return counts;
}

async function insertDirectReport(input: {
  messageId: number;
  reporterId: number;
  createdAt: Date;
  status?: string;
}) {
  const [row] = await db
    .insert(schema.chatMessageReports)
    .values({
      messageId: input.messageId,
      reporterId: input.reporterId,
      reason: 'other',
      status: input.status ?? 'pending',
      createdAt: input.createdAt,
    })
    .returning({ id: schema.chatMessageReports.id });
  return row.id as number;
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

  const [a] = await db.insert(schema.teams).values({ name: 'Équipe Reports A' }).returning();
  const [b] = await db.insert(schema.teams).values({ name: 'Équipe Reports B' }).returning();
  teamA = a.id;
  teamB = b.id;

  adminId = await insertUser('Admin Reports', 'admin-reports@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Reports', 'alice-reports@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob Reports', 'bob-reports@test.ch', 'agent', teamA);
  carolId = await insertUser('Carol Reports', 'carol-reports@test.ch', 'agent', teamB);
  daveId = await insertUser('Dave Reports', 'dave-reports@test.ch', 'agent', teamA);
  quotaId = await insertUser('Quota Reports', 'quota-reports@test.ch', 'agent', teamA);

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamA, userId: daveId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-reports@test.ch');
  aliceToken = await login('alice-reports@test.ch');
  bobToken = await login('bob-reports@test.ch');
  carolToken = await login('carol-reports@test.ch');
  daveToken = await login('dave-reports@test.ch');
  quotaToken = await login('quota-reports@test.ch');

  const created = await auth(request(app).post('/api/admin/chat/channels'), adminToken).send({
    name: 'Modération Reports',
    memberIds: [aliceId, bobId],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  modChannelId = created.body.channel.id;
  // Dave est membre de ce canal : les scénarios de signalements multiples ont
  // besoin d'un troisième reporter distinct (auteur = Bob).
  await db.insert(schema.chatChannelMembers).values({ channelId: modChannelId, userId: daveId });
  generalId = await channelIdBySlug(adminToken, 'general');
});

afterAll(async () => {
  await pg?.close();
});

describe('R — création d’un signalement', () => {
  it('crée un signalement pending, sans copier le corps du message', async () => {
    firstMessageId = await sendMessage(bobToken, modChannelId, 'Bonjour la modération');
    firstNote = 'Ce message est déplacé dans le fil public';

    const res = await reportMessage(aliceToken, firstMessageId, {
      reason: 'spam',
      note: firstNote,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.report).toMatchObject({
      messageId: firstMessageId,
      status: 'pending',
    });
    expect(typeof res.body.report.createdAt).toBe('string');
    firstReportId = res.body.report.id;

    const row = await reportRow(firstReportId);
    expect(row).toMatchObject({
      messageId: firstMessageId,
      reporterId: aliceId,
      reason: 'spam',
      note: firstNote,
      status: 'pending',
    });

    const audit = await reportAudit(firstReportId, 'create');
    expect(audit).toBeTruthy();
    expect(JSON.stringify(audit!.after)).toContain('"reason":"spam"');
    expect(JSON.stringify(audit!.after)).not.toContain('Bonjour la modération');
    expect(JSON.stringify(audit!.after)).not.toContain(firstNote);
  });

  it('valide le motif et la note', async () => {
    for (const body of [
      {},
      { reason: 'insulte' },
      { reason: 3 },
      { reason: 'spam', note: 'x'.repeat(501) },
      { reason: 'spam', note: { texte: 'non' } },
    ]) {
      const res = await reportMessage(bobToken, firstMessageId, body);
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body.code, JSON.stringify(res.body)).toBe('invalid_report');
    }
  });

  it('refuse de signaler son propre message', async () => {
    const own = await sendMessage(aliceToken, modChannelId, 'Mon propre message');
    const res = await reportMessage(aliceToken, own, { reason: 'other' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('cannot_report_own');
  });

  it('refuse un message supprimé', async () => {
    const messageId = await sendMessage(bobToken, modChannelId, 'À supprimer avant signalement');
    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${messageId}`),
      bobToken,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

    const res = await reportMessage(aliceToken, messageId, { reason: 'spam' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('message_deleted');
  });

  it('refuse un signalement en double tant que le premier est pending', async () => {
    const res = await reportMessage(aliceToken, firstMessageId, { reason: 'harassment' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('already_reported');
  });

  it('refuse un non-membre du canal en 403 avant de révéler l’auteur', async () => {
    const res = await reportMessage(carolToken, firstMessageId, { reason: 'spam' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('channel_forbidden');
  });

  it('renvoie 404 pour un message inconnu et 400 pour un id invalide', async () => {
    const missing = await reportMessage(daveToken, 999_999, { reason: 'other' });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('message_not_found');

    const invalid = await reportMessage(daveToken, 0, { reason: 'other' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_message_id');
  });

  it('autorise un nouveau signalement après résolution', async () => {
    const messageId = await sendMessage(aliceToken, modChannelId, 'Message temporaire');
    const first = await reportMessage(bobToken, messageId, { reason: 'offensive' });
    expect(first.status, JSON.stringify(first.body)).toBe(201);

    const resolved = await auth(
      request(app).post(`/api/admin/chat/reports/${first.body.report.id}/resolve`),
      adminToken,
    ).send({ resolutionNote: 'Sans suite' });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);

    const again = await reportMessage(bobToken, messageId, { reason: 'offensive' });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.report.status).toBe('pending');
  });
});

describe('R — file de modération admin', () => {
  it('refuse un agent sur les routes admin', async () => {
    const res = await auth(request(app).get('/api/admin/chat/reports'), aliceToken);
    expect(res.status).toBe(403);
  });

  it('renvoie les DTO complets, les compteurs et l’aperçu non direct', async () => {
    const res = await auth(
      request(app).get('/api/admin/chat/reports?status=all&limit=100'),
      adminToken,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const report = (res.body.reports as any[]).find((row) => row.id === firstReportId);
    expect(report).toBeTruthy();
    expect(report).toMatchObject({
      messageId: firstMessageId,
      messageDeleted: false,
      messageAuthorName: 'Bob Reports',
      messagePreview: 'Bonjour la modération',
      status: 'pending',
      reason: 'spam',
      note: firstNote,
    });
    expect(report.channel).toMatchObject({
      id: modChannelId,
      slug: expect.any(String),
      name: 'Modération Reports',
      kind: 'custom',
      isArchived: false,
    });
    expect(report.reporter).toEqual({ id: aliceId, name: 'Alice Reports' });

    expect(res.body.counts).toEqual(await countsInDb());
  });

  it('pagine par curseur composite sans doublon ni trou', async () => {
    // Trois signalements datés explicitement pour exercer le keyset même si
    // PGlite pose la même milliseconde sur des insertions successives.
    const now = Date.now();
    const ids: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      const messageId = await sendMessage(
        bobToken,
        modChannelId,
        `Message pagination ${index}`,
      );
      ids.push(
        await insertDirectReport({
          messageId,
          reporterId: daveId,
          createdAt: new Date(now - 60_000 + index * 1000),
        }),
      );
    }

    const page1 = await auth(
      request(app).get('/api/admin/chat/reports?status=pending&limit=2'),
      adminToken,
    );
    expect(page1.status, JSON.stringify(page1.body)).toBe(200);
    expect(page1.body.reports).toHaveLength(2);
    expect(page1.body.hasMore).toBe(true);
    expect(typeof page1.body.nextCursor).toBe('string');

    const page2 = await auth(
      request(app).get(
        `/api/admin/chat/reports?status=pending&limit=2&cursor=${encodeURIComponent(page1.body.nextCursor)}`,
      ),
      adminToken,
    );
    expect(page2.status, JSON.stringify(page2.body)).toBe(200);

    const seen = [...page1.body.reports, ...page2.body.reports].map((row: any) => row.id);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expect.arrayContaining(ids.slice(-2)));

    const invalid = await auth(
      request(app).get('/api/admin/chat/reports?cursor=pas-un-curseur'),
      adminToken,
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_cursor');

    const invalidStatus = await auth(
      request(app).get('/api/admin/chat/reports?status=archived'),
      adminToken,
    );
    expect(invalidStatus.status).toBe(400);
    expect(invalidStatus.body.code).toBe('invalid_status');
  });

  it('ne renvoie JAMAIS le corps d’un message direct', async () => {
    const direct = await auth(request(app).post('/api/chat/direct'), aliceToken).send({
      userId: bobId,
    });
    expect(direct.status, JSON.stringify(direct.body)).toBe(201);
    const dmChannelId = direct.body.channel.id;

    dmSecret = 'SECRET-DM-BODY-NE-DOIT-JAMAIS-SORTIR';
    const dmMessageId = await sendMessage(bobToken, dmChannelId, dmSecret);

    const created = await reportMessage(aliceToken, dmMessageId, {
      reason: 'harassment',
      note: 'Signalement direct',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const dmReportId = created.body.report.id;

    const res = await auth(
      request(app).get('/api/admin/chat/reports?status=all&limit=100'),
      adminToken,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const dmReport = (res.body.reports as any[]).find((row) => row.id === dmReportId);
    expect(dmReport).toBeTruthy();
    expect(dmReport.channel).toMatchObject({ id: dmChannelId, kind: 'direct' });
    expect(dmReport.messagePreview).toBeNull();
    expect(dmReport.messageDeleted).toBe(false);

    // La sérialisation COMPLÈTE de la réponse ne contient pas le secret : ni
    // dans un aperçu, ni dans une note, ni dans un champ oublié.
    expect(JSON.stringify(res.body)).not.toContain(dmSecret);
  });
});

describe('R — resolve / dismiss', () => {
  it('résout un signalement avec verrou, note et audit sans note', async () => {
    const res = await auth(
      request(app).post(`/api/admin/chat/reports/${firstReportId}/resolve`),
      adminToken,
    ).send({ resolutionNote: 'Traité par la modération' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.report).toMatchObject({
      id: firstReportId,
      messageId: firstMessageId,
      status: 'resolved',
      resolvedBy: adminId,
      resolutionNote: 'Traité par la modération',
    });

    const row = await reportRow(firstReportId);
    expect(row.status).toBe('resolved');
    expect(row.resolvedBy).toBe(adminId);
    expect(row.resolvedAt).toBeTruthy();
    expect(row.resolutionNote).toBe('Traité par la modération');

    const audit = await reportAudit(firstReportId, 'resolve');
    expect(audit).toBeTruthy();
    expect(audit!.after).toMatchObject({ status: 'resolved', resolvedBy: adminId });
    const serialized = JSON.stringify(audit);
    expect(serialized).not.toContain('Traité par la modération');
    expect(serialized).not.toContain('Bonjour la modération');
    expect((audit!.after as Record<string, unknown>).body).toBeUndefined();
    expect((audit!.after as Record<string, unknown>).note).toBeUndefined();
  });

  it('refuse une seconde décision en 409 already_decided', async () => {
    const res = await auth(
      request(app).post(`/api/admin/chat/reports/${firstReportId}/resolve`),
      adminToken,
    ).send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('already_decided');
  });

  it('rejette un signalement pending et l’audite comme dismiss', async () => {
    // Le second signalement de Bob sur le message temporaire est encore pending.
    const [pending] = await db
      .select({ id: schema.chatMessageReports.id })
      .from(schema.chatMessageReports)
      .where(
        and(
          eq(schema.chatMessageReports.reporterId, bobId),
          eq(schema.chatMessageReports.status, 'pending'),
        ),
      )
      .limit(1);
    expect(pending).toBeTruthy();

    const res = await auth(
      request(app).post(`/api/admin/chat/reports/${pending.id}/dismiss`),
      adminToken,
    ).send({ resolutionNote: 'Pas de suite' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.report.status).toBe('dismissed');
    expect((await reportRow(pending.id)).status).toBe('dismissed');

    const audit = await reportAudit(pending.id, 'dismiss');
    expect(audit).toBeTruthy();
    expect(JSON.stringify(audit!.after)).not.toContain('Pas de suite');
  });

  it('renvoie 404 pour un signalement inconnu et 403 pour un agent', async () => {
    const missing = await auth(
      request(app).post('/api/admin/chat/reports/999999/resolve'),
      adminToken,
    ).send({});
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('report_not_found');

    const forbidden = await auth(
      request(app).post(`/api/admin/chat/reports/${firstReportId}/dismiss`),
      aliceToken,
    ).send({});
    expect(forbidden.status).toBe(403);
  });
});

describe('R — tombstone de modération', () => {
  it('supprime le message signalé, nettoie réactions/épingles et audite sans corps', async () => {
    const secretBody = 'CORPS-QUI-NE-DOIT-PAS-FINIR-DANS-AUDIT';
    const messageId = await sendMessage(bobToken, modChannelId, secretBody);

    const reaction = await auth(
      request(app).post(`/api/chat/messages/${messageId}/reactions`),
      aliceToken,
    ).send({ reaction: 'eyes' });
    expect(reaction.status, JSON.stringify(reaction.body)).toBe(200);

    const pin = await auth(
      request(app).post(`/api/chat/channels/${modChannelId}/pins/${messageId}`),
      aliceToken,
    );
    expect(pin.status, JSON.stringify(pin.body)).toBe(201);

    const report = await reportMessage(aliceToken, messageId, { reason: 'offensive' });
    expect(report.status, JSON.stringify(report.body)).toBe(201);
    const reportId = report.body.report.id;

    const res = await auth(
      request(app).post(`/api/admin/chat/reports/${reportId}/tombstone`),
      adminToken,
    ).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.report).toMatchObject({
      id: reportId,
      messageId,
      status: 'resolved',
      resolvedBy: adminId,
      resolutionNote: 'Message supprimé par la modération',
    });
    expect(res.body.message).toMatchObject({ id: messageId, channelId: modChannelId, deletedBy: adminId });

    const row = await messageRow(messageId);
    expect(row!.body).toBe('');
    expect(row!.mentions).toEqual([]);
    expect(row!.deletedAt).toBeTruthy();
    expect(row!.deletedBy).toBe(adminId);

    const reactions = await db
      .select()
      .from(schema.chatMessageReactions)
      .where(eq(schema.chatMessageReactions.messageId, messageId));
    const pins = await db
      .select()
      .from(schema.chatChannelPins)
      .where(eq(schema.chatChannelPins.messageId, messageId));
    expect(reactions).toHaveLength(0);
    expect(pins).toHaveLength(0);

    const audit = await messageDeleteAudit(messageId);
    expect(audit).toBeTruthy();
    expect(audit!.after).toMatchObject({
      source: 'report',
      reportId,
      channelId: modChannelId,
      authorId: bobId,
    });
    expect(JSON.stringify(audit)).not.toContain(secretBody);
    expect((audit!.after as Record<string, unknown>).body).toBeUndefined();

    const reportAuditRow = await reportAudit(reportId, 'resolve');
    expect(reportAuditRow).toBeTruthy();
    expect(reportAuditRow!.after).toMatchObject({ source: 'tombstone', status: 'resolved' });
    expect(JSON.stringify(reportAuditRow)).not.toContain(secretBody);

    const event = await deletedEvent(messageId);
    expect(event).toBeTruthy();
    expect(event!.payload).toMatchObject({
      channelId: modChannelId,
      messageId,
      authorId: bobId,
      deletedBy: adminId,
      source: 'report',
    });
    expect(JSON.stringify(event!.payload)).not.toContain(secretBody);
    expect(JSON.stringify(event!.payload)).not.toContain('body');
    expect(event!.visibleUserIds).toEqual(expect.arrayContaining([aliceId, bobId]));
    expect(event!.visibleUserIds).not.toContain(carolId);
  });

  it('permet à un admin non participant de modérer un DM signalé', async () => {
    const direct = await auth(request(app).post('/api/chat/direct'), aliceToken).send({
      userId: bobId,
    });
    const dmChannelId = direct.body.channel.id;

    const dmBody = 'SECRET-DM-A-SUPPRIMER';
    const dmMessageId = await sendMessage(bobToken, dmChannelId, dmBody);
    const report = await reportMessage(aliceToken, dmMessageId, { reason: 'other' });
    expect(report.status, JSON.stringify(report.body)).toBe(201);

    const res = await auth(
      request(app).post(`/api/admin/chat/reports/${report.body.report.id}/tombstone`),
      adminToken,
    ).send({ resolutionNote: 'DM modéré' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.message).toMatchObject({ id: dmMessageId, channelId: dmChannelId });
    expect(JSON.stringify(res.body)).not.toContain(dmBody);

    const row = await messageRow(dmMessageId);
    expect(row!.body).toBe('');
    expect(row!.deletedAt).toBeTruthy();

    const audit = await messageDeleteAudit(dmMessageId);
    expect(audit).toBeTruthy();
    expect(JSON.stringify(audit)).not.toContain(dmBody);
    expect((audit!.after as Record<string, unknown>).body).toBeUndefined();

    const event = await deletedEvent(dmMessageId);
    expect(event).toBeTruthy();
    expect(event!.visibleUserIds).toEqual(expect.arrayContaining([aliceId, bobId]));
    expect(event!.visibleUserIds).not.toContain(adminId);
    expect(JSON.stringify(event!.payload)).not.toContain(dmBody);
  });

  it('refuse un tombstone sur un signalement déjà traité', async () => {
    const res = await auth(
      request(app).post(`/api/admin/chat/reports/${firstReportId}/tombstone`),
      adminToken,
    ).send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('already_decided');
  });
});

describe('R — suppression du message et signalements pending', () => {
  it('un tombstone ferme TOUS les signalements pending du message', async () => {
    const messageId = await sendMessage(bobToken, modChannelId, 'Message à signaler trois fois');

    const aliceReport = await reportMessage(aliceToken, messageId, { reason: 'spam' });
    expect(aliceReport.status, JSON.stringify(aliceReport.body)).toBe(201);
    const daveReport = await reportMessage(daveToken, messageId, { reason: 'offensive' });
    expect(daveReport.status, JSON.stringify(daveReport.body)).toBe(201);
    const adminReport = await reportMessage(adminToken, messageId, { reason: 'other' });
    expect(adminReport.status, JSON.stringify(adminReport.body)).toBe(201);

    const reportIds = [aliceReport.body.report.id, daveReport.body.report.id, adminReport.body.report.id];
    const tombstone = await auth(
      request(app).post(`/api/admin/chat/reports/${reportIds[0]}/tombstone`),
      adminToken,
    ).send({ resolutionNote: 'Message retiré' });
    expect(tombstone.status, JSON.stringify(tombstone.body)).toBe(200);

    const rows = await db
      .select()
      .from(schema.chatMessageReports)
      .where(eq(schema.chatMessageReports.messageId, messageId))
      .orderBy(schema.chatMessageReports.id);

    expect(rows).toHaveLength(3);
    expect(rows.every((row: any) => row.status === 'resolved')).toBe(true);
    expect(rows.every((row: any) => row.resolvedBy === adminId)).toBe(true);
    expect(rows.find((row: any) => row.id === reportIds[0])?.resolutionNote).toBe('Message retiré');
    expect(rows.find((row: any) => row.id === reportIds[1])?.resolutionNote).toBe(
      'Message supprimé par la modération',
    );
    expect(rows.find((row: any) => row.id === reportIds[2])?.resolutionNote).toBe(
      'Message supprimé par la modération',
    );

    // Aucun signalement pending orphelin sur un message supprimé.
    const pending = await db
      .select({ id: schema.chatMessageReports.id })
      .from(schema.chatMessageReports)
      .where(and(
        eq(schema.chatMessageReports.messageId, messageId),
        eq(schema.chatMessageReports.status, 'pending'),
      ));
    expect(pending).toHaveLength(0);

    for (const reportId of reportIds) {
      const audit = await reportAudit(reportId, 'resolve');
      expect(audit).toBeTruthy();
      expect(audit!.after).toMatchObject({ status: 'resolved', source: 'tombstone' });
    }

    // Le signalement frère est déjà traité : une seconde décision est un 409.
    const second = await auth(
      request(app).post(`/api/admin/chat/reports/${reportIds[1]}/resolve`),
      adminToken,
    ).send({});
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('already_decided');
  });

  it('une suppression par l’auteur rejette tous les signalements pending', async () => {
    const messageId = await sendMessage(bobToken, modChannelId, 'Message que son auteur retire');
    const aliceReport = await reportMessage(aliceToken, messageId, { reason: 'harassment' });
    expect(aliceReport.status).toBe(201);
    const daveReport = await reportMessage(daveToken, messageId, { reason: 'spam' });
    expect(daveReport.status).toBe(201);

    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${messageId}`),
      bobToken,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

    const rows = await db
      .select()
      .from(schema.chatMessageReports)
      .where(eq(schema.chatMessageReports.messageId, messageId))
      .orderBy(schema.chatMessageReports.id);
    expect(rows).toHaveLength(2);
    expect(rows.every((row: any) => row.status === 'dismissed')).toBe(true);
    expect(rows.every((row: any) => row.resolvedBy === bobId)).toBe(true);
    expect(rows.every((row: any) => row.resolutionNote === 'Message supprimé par son auteur')).toBe(true);

    for (const reportId of [aliceReport.body.report.id, daveReport.body.report.id]) {
      const audit = await reportAudit(reportId, 'dismiss');
      expect(audit).toBeTruthy();
      expect(audit!.after).toMatchObject({ status: 'dismissed', source: 'message_delete' });
    }

    // Le signalement n'est plus pending : un nouveau report se heurte au
    // tombstone du message, pas à `already_reported`.
    const again = await reportMessage(aliceToken, messageId, { reason: 'spam' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('message_deleted');
  });

  it('une suppression par un admin non auteur résout les signalements pending', async () => {
    const messageId = await sendMessage(bobToken, modChannelId, 'Message modéré hors signalement');
    const report = await reportMessage(adminToken, messageId, { reason: 'offensive' });
    expect(report.status).toBe(201);

    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${messageId}`),
      adminToken,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

    const [row] = await db
      .select()
      .from(schema.chatMessageReports)
      .where(eq(schema.chatMessageReports.id, report.body.report.id));
    expect(row.status).toBe('resolved');
    expect(row.resolvedBy).toBe(adminId);
    expect(row.resolutionNote).toBe('Message supprimé par un administrateur');
  });
});

describe('R — quota de signalements', () => {
  it('bloque au 11e signalement en 15 minutes (IP + utilisateur)', async () => {
    const messageId = await sendMessage(bobToken, generalId, 'Message quota signalements');

    for (let index = 0; index < 10; index += 1) {
      const res = await reportMessage(quotaToken, messageId, { reason: 'spam' });
      // Le premier crée, les suivants sont des doublons : les deux comptent
      // dans le quota, la réponse métier n'entre pas dans le compteur.
      expect([201, 409], `appel ${index} : ${JSON.stringify(res.body)}`).toContain(res.status);
    }

    const limited = await reportMessage(quotaToken, messageId, { reason: 'spam' });
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('rate_limited');
  });
});
