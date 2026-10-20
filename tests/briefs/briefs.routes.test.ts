import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * Briefs 2.0 — contrat HTTP exercé sur l'application Express réelle, sur PGlite.
 *
 * Ce que ces tests figent :
 *   - le ciblage par équipe ne retient que les membres ACTIFS et n'inclut
 *     jamais un admin (même membre de l'équipe) ;
 *   - un ciblage nominatif exclut aussi admins / comptes désactivés ;
 *   - un ciblage invalide (utilisateur ou équipe inconnus, résolution vide)
 *     répond 400 au lieu de publier un brief fantôme ;
 *   - seuls les destinataires reçoivent la notification et peuvent acquitter ;
 *   - l'acquittement est idempotent, marque la bonne notification lue ;
 *   - les accusés de lecture sont réservés à l'admin et exacts ;
 *   - `pending=1` et `/briefs/unread` ne comptent que le non-acquitté.
 *
 * Aucune connexion à la production : base WASM jetable.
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

const PASSWORD = 'briefs-routes-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let aliceToken = '';
let bobToken = '';
let daveToken = '';

let adminId = 0;
let adminAlphaId = 0;
let aliceId = 0;
let bobId = 0;
let carolId = 0;
let daveId = 0;
let erinId = 0;

let teamAlpha = 0;
let teamBeta = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(
  name: string,
  email: string,
  role: string,
  overrides: Record<string, unknown> = {},
): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role, ...overrides })
    .returning();
  return row.id as number;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

/** Publie un brief et renvoie la réponse HTTP brute (pour tester les 400). */
function postBrief(body: Record<string, unknown>, token = adminToken) {
  return auth(request(app).post('/api/briefs'), token).send(body);
}

/** Notifications `brief.published` d'un utilisateur. */
async function briefNotifications(userId: number): Promise<any[]> {
  return db
    .select()
    .from(schema.notifications)
    .where(eq(schema.notifications.userId, userId));
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (text: string, params?: readonly unknown[]) =>
        pg.query(text, params === undefined ? undefined : [...params]) as never,
      exec: (text: string) => pg.exec(text),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  state.db = db;

  const [alpha] = await db.insert(schema.teams).values({ name: 'Équipe Alpha' }).returning();
  const [beta] = await db.insert(schema.teams).values({ name: 'Équipe Bêta' }).returning();
  teamAlpha = alpha.id;
  teamBeta = beta.id;

  adminId = await insertUser('Admin Briefs', 'admin-briefs@test.ch', 'admin');
  adminAlphaId = await insertUser('Admin Alpha', 'admin-alpha-briefs@test.ch', 'admin', { teamId: teamAlpha });
  aliceId = await insertUser('Alice Alpha', 'alice-briefs@test.ch', 'agent', { teamId: teamAlpha });
  bobId = await insertUser('Bob Bêta', 'bob-briefs@test.ch', 'agent', { teamId: teamBeta });
  carolId = await insertUser('Carol Désactivée', 'carol-briefs@test.ch', 'agent', {
    teamId: teamAlpha,
    disabledAt: new Date(),
  });
  daveId = await insertUser('Dave Sans Équipe', 'dave-briefs@test.ch', 'agent');
  // Erin n'a pas d'équipe principale : seule son appartenance `team_members`
  // la rattache à Alpha (cas des appartenances multiples).
  erinId = await insertUser('Erin Membre Alpha', 'erin-briefs@test.ch', 'agent');
  await db.insert(schema.teamMembers).values({ teamId: teamAlpha, userId: erinId, roleInTeam: 'agent' });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-briefs@test.ch');
  aliceToken = await login('alice-briefs@test.ch');
  bobToken = await login('bob-briefs@test.ch');
  daveToken = await login('dave-briefs@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('Briefs 2.0 — ciblage', () => {
  it('cible les membres actifs d’une équipe, jamais les admins ni les désactivés', async () => {
    const res = await postBrief({ title: 'Brief Alpha', body: 'Priorité allemand', teamIds: [teamAlpha] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    const targets = (res.body.targetUserIds as number[]).slice().sort((a, b) => a - b);
    expect(targets).toEqual([aliceId, erinId].sort((a, b) => a - b));
    expect(targets).not.toContain(adminAlphaId);
    expect(targets).not.toContain(carolId);
    expect(targets).not.toContain(bobId);

    // Seuls les destinataires reçoivent la notification, avec le lien profond.
    const aliceNotifs = await briefNotifications(aliceId);
    expect(aliceNotifs).toHaveLength(1);
    expect(aliceNotifs[0]).toMatchObject({
      kind: 'brief.published',
      link: `/today?brief=${res.body.id}`,
      dedupeKey: `brief:${res.body.id}:${aliceId}`,
    });
    expect(await briefNotifications(erinId)).toHaveLength(1);
    expect(await briefNotifications(bobId)).toHaveLength(0);
    expect(await briefNotifications(adminAlphaId)).toHaveLength(0);
    expect(await briefNotifications(carolId)).toHaveLength(0);
  });

  it('combine userIds et teamIds en union dédoublonnée, en excluant admins et désactivés', async () => {
    const res = await postBrief({
      title: 'Brief Union',
      userIds: [bobId, aliceId, carolId, adminId],
      teamIds: [teamAlpha],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    const targets = (res.body.targetUserIds as number[]).slice().sort((a, b) => a - b);
    expect(targets).toEqual([aliceId, bobId, erinId].sort((a, b) => a - b));
  });

  it('sans sélecteur, cible tous les agents actifs (jamais les admins)', async () => {
    const res = await postBrief({ title: 'Brief Général' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    const targets = (res.body.targetUserIds as number[]).slice().sort((a, b) => a - b);
    expect(targets).toEqual([aliceId, bobId, daveId, erinId].sort((a, b) => a - b));
    expect(targets).not.toContain(adminId);
    expect(targets).not.toContain(carolId);
  });

  it('refuse proprement un destinataire inconnu (400)', async () => {
    const res = await postBrief({ title: 'Brief Fantôme', userIds: [999_999] });
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toMatch(/inconnu/i);
  });

  it('refuse proprement une équipe inconnue (400)', async () => {
    const res = await postBrief({ title: 'Brief Équipe Fantôme', teamIds: [999_999] });
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toMatch(/inconnue/i);
  });

  it('refuse un ciblage qui ne résout aucun destinataire actif (400)', async () => {
    const res = await postBrief({ title: 'Brief Vide', userIds: [carolId, adminId] });
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toMatch(/aucun destinataire/i);
  });

  it('interdit à un agent de publier (403)', async () => {
    const res = await postBrief({ title: 'Brief Interdit' }, aliceToken);
    expect(res.status).toBe(403);
  });
});

describe('Briefs 2.0 — lecture, pending et unread', () => {
  it('ne liste à un agent que les briefs qui le ciblent', async () => {
    const res = await auth(request(app).get('/api/briefs'), bobToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const titles = (res.body.briefs as any[]).map((brief) => brief.title);
    expect(titles).toContain('Brief Union');
    expect(titles).toContain('Brief Général');
    expect(titles).not.toContain('Brief Alpha');

    const alphaBrief = (res.body.briefs as any[]).find((brief) => brief.title === 'Brief Union');
    expect(alphaBrief.targetCount).toBe(3);
    expect(alphaBrief.acked).toBe(false);
    expect(alphaBrief.ackedBy).toBe(0);
  });

  it('pending=1 ne renvoie que les briefs non acquittés', async () => {
    const all = await auth(request(app).get('/api/briefs'), aliceToken);
    const ids = (all.body.briefs as any[]).map((brief) => brief.id);
    expect(ids.length).toBeGreaterThan(0);

    const firstId = (all.body.briefs as any[]).find((brief) => brief.title === 'Brief Alpha').id;
    await auth(request(app).post(`/api/briefs/${firstId}/ack`), aliceToken).expect(200);

    const pending = await auth(request(app).get('/api/briefs?pending=1'), aliceToken);
    expect(pending.status).toBe(200);
    const pendingIds = (pending.body.briefs as any[]).map((brief) => brief.id);
    expect(pendingIds).not.toContain(firstId);
    expect(pendingIds.length).toBe(ids.length - 1);
  });

  it('expose le compteur unread et le décrémente à l’acquittement', async () => {
    const before = await auth(request(app).get('/api/briefs/unread'), daveToken);
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    // Dave n'est ciblé que par le brief général, non acquitté.
    expect(before.body.count).toBe(1);

    const all = await auth(request(app).get('/api/briefs?pending=1'), daveToken);
    const generalId = (all.body.briefs as any[])[0].id;
    await auth(request(app).post(`/api/briefs/${generalId}/ack`), daveToken).expect(200);

    const after = await auth(request(app).get('/api/briefs/unread'), daveToken);
    expect(after.body.count).toBe(0);
  });
});

describe('Briefs 2.0 — accusés de lecture', () => {
  it('réserve les reçus à l’admin (403 agent)', async () => {
    const list = await auth(request(app).get('/api/briefs'), adminToken);
    const briefId = (list.body.briefs as any[])[0].id;

    const forbidden = await auth(request(app).get(`/api/briefs/${briefId}/receipts`), aliceToken);
    expect(forbidden.status).toBe(403);
  });

  it('renvoie 404 pour un brief inconnu', async () => {
    const res = await auth(request(app).get('/api/briefs/999999/receipts'));
    expect(res.status).toBe(404);
  });

  it('compte les acquittements de façon exacte et liste les cibles', async () => {
    const created = await postBrief({ title: 'Brief Reçus', teamIds: [teamBeta] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const briefId = created.body.id;

    // Bob (Bêta) acquitte ; Alice n'est pas ciblée.
    await auth(request(app).post(`/api/briefs/${briefId}/ack`), bobToken).expect(200);
    // Alice tente d'acquitter un brief de l'équipe Bêta.
    const forbidden = await auth(request(app).post(`/api/briefs/${briefId}/ack`), aliceToken);
    expect(forbidden.status).toBe(403);

    const receipts = await auth(request(app).get(`/api/briefs/${briefId}/receipts`));
    expect(receipts.status, JSON.stringify(receipts.body)).toBe(200);
    expect(receipts.body.brief).toMatchObject({ id: briefId, title: 'Brief Reçus', targetCount: 1 });
    expect(receipts.body.acked).toBe(1);
    expect(receipts.body.pending).toBe(0);
    expect(receipts.body.targets).toHaveLength(1);
    expect(receipts.body.targets[0]).toMatchObject({ userId: bobId, name: 'Bob Bêta' });
    expect(typeof receipts.body.targets[0].ackedAt).toBe('string');
  });

  it('affiche « en attente » pour une cible qui n’a pas acquitté', async () => {
    const created = await postBrief({ title: 'Brief En Attente', userIds: [aliceId, bobId] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    await auth(request(app).post(`/api/briefs/${created.body.id}/ack`), aliceToken).expect(200);

    const receipts = await auth(request(app).get(`/api/briefs/${created.body.id}/receipts`));
    expect(receipts.status).toBe(200);
    expect(receipts.body.acked).toBe(1);
    expect(receipts.body.pending).toBe(1);
    const bobRow = (receipts.body.targets as any[]).find((target) => target.userId === bobId);
    expect(bobRow).toMatchObject({ name: 'Bob Bêta', ackedAt: null });
  });
});

describe('Briefs 2.0 — acquittement', () => {
  it('est idempotent et marque la notification correspondante lue', async () => {
    const created = await postBrief({ title: 'Brief Idempotent', userIds: [aliceId] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const briefId = created.body.id;

    const first = await auth(request(app).post(`/api/briefs/${briefId}/ack`), aliceToken);
    const second = await auth(request(app).post(`/api/briefs/${briefId}/ack`), aliceToken);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ briefId, acked: true });

    const acks = await db
      .select()
      .from(schema.briefAcks)
      .where(eq(schema.briefAcks.briefId, briefId));
    expect(acks).toHaveLength(1);

    const notification = (await briefNotifications(aliceId))
      .find((row) => row.dedupeKey === `brief:${briefId}:${aliceId}`);
    expect(notification).toBeTruthy();
    expect(notification.readAt).not.toBeNull();
    expect(notification.actedAt).not.toBeNull();

    const receipts = await auth(request(app).get(`/api/briefs/${briefId}/receipts`));
    expect(receipts.body.acked).toBe(1);
    expect(receipts.body.pending).toBe(0);
  });

  it('ne marque pas lue la notification d’un autre brief', async () => {
    const first = await postBrief({ title: 'Brief Non Lu A', userIds: [aliceId] });
    const second = await postBrief({ title: 'Brief Non Lu B', userIds: [aliceId] });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    // Alice acquitte A : la notification de B doit rester non lue.
    await auth(request(app).post(`/api/briefs/${first.body.id}/ack`), aliceToken).expect(200);

    const notifications = await briefNotifications(aliceId);
    const a = notifications.find((row) => row.dedupeKey === `brief:${first.body.id}:${aliceId}`);
    const b = notifications.find((row) => row.dedupeKey === `brief:${second.body.id}:${aliceId}`);
    expect(a.readAt).not.toBeNull();
    expect(b.readAt).toBeNull();
  });

  it('refuse un agent non destiné (403) et un identifiant illisible (404)', async () => {
    const created = await postBrief({ title: 'Brief Privé', userIds: [aliceId] });
    expect(created.status).toBe(201);

    const forbidden = await auth(request(app).post(`/api/briefs/${created.body.id}/ack`), bobToken);
    expect(forbidden.status).toBe(403);

    const notFound = await auth(request(app).post('/api/briefs/not-a-number/ack'), aliceToken);
    expect(notFound.status).toBe(404);
  });
});
