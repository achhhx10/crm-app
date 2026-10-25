import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * COACHING 1.0 — API exercée sur l'application Express RÉELLE avec PGlite.
 *
 * Les assertions figent le contrat d'isolation, qui est la raison d'être de la
 * fonctionnalité :
 *   - un brouillon est invisible pour l'agent ;
 *   - une revue publiée n'est visible que par son agent, et une seule fois
 *     notifiée ;
 *   - un agent ne peut ni créer ni modifier une revue, ni lire celle d'un pair ;
 *   - une seule revue par appel (upsert), quel que soit le nombre d'écritures.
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

const PASSWORD = 'coaching-routes-password';

/* ------------------------------------------------------------------ *
 * Période et dates de fixture — ancrées sur « aujourd'hui ».
 *
 * POURQUOI CE N'EST PLUS UNE DATE FIGÉE
 *
 * La liste des revues (`GET /api/coaching/reviews`) filtre sur la DATE DE
 * CRÉATION de la revue (`cr.created_at::date`), et le résumé d'un agent
 * (`GET /api/coaching/summary`) fait de même ; le résumé d'un admin, lui,
 * filtre sur la date de l'APPEL. Une revue est créée PENDANT le test : sa
 * date de création est donc « aujourd'hui ».
 *
 * La suite utilisait une période figée `from=2026-10-01&to=2026-10-20`. Elle
 * fonctionnait tant que le jour de l'exécution était ≤ 2026-10-20 ; à partir du
 * 21 octobre 2026, les revues créées par le test tombaient HORS de la période
 * et six assertions échouaient (liste vide, `publishedCount` à 0) — un échec de
 * FIXTURE, pas une régression du service.
 *
 * La période est donc une fenêtre glissante de 30 jours qui contient à la fois
 * « aujourd'hui » (date de création des revues) et les appels de fixture
 * (toujours dans la fenêtre, donc toujours listés). Les assertions, elles, ne
 * sont pas relâchées : elles comptent exactement les mêmes éléments.
 * ------------------------------------------------------------------ */

/** Aujourd'hui à 00:00, heure locale (le serveur raisonne en jours civils locaux). */
function todayAtMidnight(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/** Une date décalée de `days` jours par rapport à aujourd'hui, à l'heure locale. */
function daysAgoAt(days: number, hours: number, minutes = 0): Date {
  const base = todayAtMidnight();
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() - days, hours, minutes);
}

/** Format `YYYY-MM-DD` en heure locale (même convention que `toLocalISODate`). */
function localISODate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Fenêtre de la période demandée : 30 derniers jours, aujourd'hui inclus. */
const PERIOD_FROM = localISODate(daysAgoAt(30, 0));
const PERIOD_TO = localISODate(todayAtMidnight());
const PERIOD = `from=${PERIOD_FROM}&to=${PERIOD_TO}`;

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentToken = '';
let otherAgentToken = '';

let agentId = 0;
let otherAgentId = 0;
let adminId = 0;

let earlyCallId = 0;
let secondCallId = 0;
let otherAgentCallId = 0;
let oldCallId = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

async function insertUser(name: string, email: string, role: string) {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string) {
  const [row] = await db
    .insert(schema.contacts)
    .values({ businessName, city: 'Lausanne', activity: 'menuiserie', source: 'google_maps', stage: 'contacte' })
    .returning();
  return row.id as number;
}

async function insertCall(values: {
  contactId: number | null;
  userId: number | null;
  date: Date;
  result: string;
  duration?: number | null;
  notes?: string | null;
  campaignId?: number | null;
}) {
  const [row] = await db
    .insert(schema.calls)
    .values({
      contactId: values.contactId,
      userId: values.userId,
      date: values.date,
      result: values.result,
      duration: values.duration ?? null,
      notes: values.notes ?? null,
      campaignId: values.campaignId ?? null,
      direction: 'outbound',
    })
    .returning();
  return row.id as number;
}

async function notificationCount(): Promise<number> {
  const res = await db.execute(
    `SELECT COUNT(*)::int AS count FROM notifications WHERE kind = 'coaching.review'`,
  );
  return Number(res.rows?.[0]?.count ?? 0);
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

  adminId = await insertUser('Admin Coach', 'admin-coach@test.ch', 'admin');
  agentId = await insertUser('Agent Coach', 'agent-coach@test.ch', 'agent');
  otherAgentId = await insertUser('Autre Agent', 'other-coach@test.ch', 'agent');

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne Coaching', status: 'active' })
    .returning();

  const contact = await insertContact('Boulangerie du Lac');
  const otherContact = await insertContact('Plomberie Riviera');

  earlyCallId = await insertCall({
    contactId: contact,
    userId: agentId,
    date: daysAgoAt(11, 9, 0),
    result: 'rdv_obtenu',
    duration: 120,
    notes: 'Note privée de l’agent évalué',
    campaignId: campaign.id,
  });
  secondCallId = await insertCall({
    contactId: contact,
    userId: agentId,
    date: daysAgoAt(9, 15, 30),
    result: 'interesse',
    duration: 60,
    notes: 'Deuxième note',
  });
  otherAgentCallId = await insertCall({
    contactId: otherContact,
    userId: otherAgentId,
    date: daysAgoAt(7, 11, 0),
    result: 'pas_decroche',
    duration: null,
    notes: 'Note du pair — ne doit jamais fuir',
  });
  // Hors période demandée : ne doit jamais apparaître dans la liste.
  oldCallId = await insertCall({
    contactId: contact,
    userId: agentId,
    date: daysAgoAt(60, 9, 0),
    result: 'messagerie',
    duration: 10,
    notes: 'Appel ancien',
  });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-coach@test.ch');
  agentToken = await login('agent-coach@test.ch');
  otherAgentToken = await login('other-coach@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('Coaching — appels récents (admin)', () => {
  it('liste les appels de la période avec contact, agent, campagne et revue éventuelle', async () => {
    const res = await auth(request(app).get(`/api/coaching/calls?${PERIOD}`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(res.body.period).toEqual({ from: PERIOD_FROM, to: PERIOD_TO });
    expect(res.body.calls).toHaveLength(3);

    // Tri date desc : 14, 12, 10 octobre.
    expect(res.body.calls.map((call: any) => call.id)).toEqual([otherAgentCallId, secondCallId, earlyCallId]);
    expect(res.body.calls[2]).toMatchObject({
      id: earlyCallId,
      contactName: 'Boulangerie du Lac',
      agentName: 'Agent Coach',
      result: 'rdv_obtenu',
      duration: 120,
      notes: 'Note privée de l’agent évalué',
      campaignName: 'Campagne Coaching',
      review: null,
    });
    expect(res.body.calls.map((call: any) => call.id)).not.toContain(oldCallId);
  });

  it('filtre par agent et borne la limite', async () => {
    const filtered = await auth(request(app).get(`/api/coaching/calls?${PERIOD}&agentId=${agentId}`));
    expect(filtered.status).toBe(200);
    expect(filtered.body.calls).toHaveLength(2);
    expect(filtered.body.calls.every((call: any) => call.agentId === agentId)).toBe(true);

    const limited = await auth(request(app).get(`/api/coaching/calls?${PERIOD}&limit=1`));
    expect(limited.status).toBe(200);
    expect(limited.body.calls).toHaveLength(1);
  });

  it('refuse l’agent (403) et l’anonyme (401)', async () => {
    const agent = await auth(request(app).get(`/api/coaching/calls?${PERIOD}`), agentToken);
    expect(agent.status).toBe(403);

    const anonymous = await request(app).get(`/api/coaching/calls?${PERIOD}`);
    expect(anonymous.status).toBe(401);
  });

  it('valide la période et la limite (400)', async () => {
    for (const suffix of [
      'from=pas-une-date&to=2026-10-20',
      'from=2026-10-20&to=2026-10-01',
      'from=2025-01-01&to=2026-12-31',
      'limit=0',
      'limit=101',
    ]) {
      const res = await auth(request(app).get(`/api/coaching/calls?${suffix}`));
      expect(res.status, suffix).toBe(400);
    }
  });
});

describe('Coaching — cycle brouillon → publié', () => {
  it('un brouillon est invisible pour l’agent et ne notifie pas', async () => {
    const created = await auth(request(app).post('/api/coaching/reviews').send({
      callId: earlyCallId,
      score: 4,
      strengths: 'Très bonne écoute',
      improvements: 'Annoncer le prix plus tôt',
      tags: ['écoute', 'découverte'],
    }));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      callId: earlyCallId,
      agentId,
      reviewerId: adminId,
      score: 4,
      status: 'draft',
      publishedAt: null,
      tags: ['écoute', 'découverte'],
    });
    expect(created.body.call.contactName).toBe('Boulangerie du Lac');
    expect(created.body.call.notes).toBe('Note privée de l’agent évalué');

    const agentList = await auth(request(app).get(`/api/coaching/reviews?${PERIOD}`), agentToken);
    expect(agentList.status).toBe(200);
    expect(agentList.body.reviews).toEqual([]);

    const agentSummary = await auth(request(app).get(`/api/coaching/summary?${PERIOD}`), agentToken);
    expect(agentSummary.body).toMatchObject({ role: 'agent', publishedCount: 0, averageScore: 0, latestScore: null });

    const agentRead = await auth(request(app).get(`/api/coaching/reviews/${created.body.id}`), agentToken);
    expect(agentRead.status).toBe(404);

    expect(await notificationCount()).toBe(0);
  });

  it('publier rend la revue visible et envoie exactement une notification', async () => {
    const adminList = await auth(request(app).get(`/api/coaching/reviews?${PERIOD}`));
    expect(adminList.status).toBe(200);
    expect(adminList.body.reviews).toHaveLength(1);
    const reviewId = adminList.body.reviews[0].id;

    const published = await auth(request(app).put(`/api/coaching/reviews/${reviewId}`).send({ publish: true }));
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');
    expect(published.body.publishedAt).toBeTruthy();

    const agentList = await auth(request(app).get(`/api/coaching/reviews?${PERIOD}`), agentToken);
    expect(agentList.status).toBe(200);
    expect(agentList.body.reviews).toHaveLength(1);
    expect(agentList.body.reviews[0]).toMatchObject({
      id: reviewId,
      score: 4,
      status: 'published',
      agentId,
      agentName: 'Agent Coach',
    });
    // L'agent voit les métadonnées de SON appel, mais pas les notes libres :
    // la projection agent les met à null même s'il s'agit de son propre appel.
    expect(agentList.body.reviews[0].call.contactName).toBe('Boulangerie du Lac');
    expect(agentList.body.reviews[0].call.notes).toBeNull();

    expect(await notificationCount()).toBe(1);
    const notification = await db.execute(
      `SELECT user_id, kind, severity, title, body, link, dedupe_key
         FROM notifications WHERE kind = 'coaching.review'`,
    );
    expect(notification.rows[0]).toMatchObject({
      user_id: agentId,
      kind: 'coaching.review',
      severity: 'info',
      title: 'Nouveau feedback de coaching',
      link: '/coaching',
      dedupe_key: `coaching:${reviewId}:published`,
    });
    expect(String(notification.rows[0].body)).toContain('4/5');
    expect(String(notification.rows[0].body)).toContain('Boulangerie du Lac');

    // Republier / réenregistrer ne crée pas de seconde notification.
    const again = await auth(request(app).put(`/api/coaching/reviews/${reviewId}`).send({ publish: true, score: 5 }));
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('published');
    expect(again.body.score).toBe(5);
    expect(await notificationCount()).toBe(1);
  });

  it('un agent ne peut ni créer ni modifier une revue (403)', async () => {
    const create = await auth(request(app).post('/api/coaching/reviews').send({ callId: secondCallId, score: 3 }), agentToken);
    expect(create.status).toBe(403);

    const list = await auth(request(app).get(`/api/coaching/reviews?${PERIOD}`));
    const reviewId = list.body.reviews[0].id;

    const update = await auth(request(app).put(`/api/coaching/reviews/${reviewId}`).send({ score: 1 }), agentToken);
    expect(update.status).toBe(403);
  });
});

describe('Coaching — isolation entre agents', () => {
  it('un agent ne lit jamais la revue d’un pair, même publiée', async () => {
    const created = await auth(request(app).post('/api/coaching/reviews').send({
      callId: otherAgentCallId,
      score: 2,
      strengths: 'Ton posé',
      improvements: 'Qualifier le besoin',
      publish: true,
    }));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.status).toBe('published');

    const otherRead = await auth(request(app).get(`/api/coaching/reviews/${created.body.id}`), otherAgentToken);
    expect(otherRead.status).toBe(200);
    expect(otherRead.body.agentId).toBe(otherAgentId);

    const agentRead = await auth(request(app).get(`/api/coaching/reviews/${created.body.id}`), agentToken);
    expect(agentRead.status).toBe(404);

    const agentList = await auth(request(app).get(`/api/coaching/reviews?${PERIOD}`), agentToken);
    expect(agentList.body.reviews.map((review: any) => review.id)).not.toContain(created.body.id);
    expect(agentList.body.reviews.every((review: any) => review.agentId === agentId)).toBe(true);

    // Un filtre agentId visant un pair est refusé, pas silencieusement ignoré.
    const targeted = await auth(
      request(app).get(`/api/coaching/reviews?${PERIOD}&agentId=${otherAgentId}`),
      agentToken,
    );
    expect(targeted.status).toBe(403);

    // Un filtre status=draft ne doit pas élargir la vue d'un agent.
    const draftFilter = await auth(
      request(app).get(`/api/coaching/reviews?${PERIOD}&status=draft`),
      agentToken,
    );
    expect(draftFilter.status).toBe(200);
    expect(draftFilter.body.reviews.every((review: any) => review.status === 'published')).toBe(true);
  });
});

describe('Coaching — upsert et validation', () => {
  it('conserve une seule revue par appel et met à jour les champs', async () => {
    const first = await auth(request(app).post('/api/coaching/reviews').send({
      callId: secondCallId,
      score: 3,
      strengths: 'Bonne ouverture',
      tags: ['opening'],
    }));
    expect(first.status).toBe(201);

    const second = await auth(request(app).post('/api/coaching/reviews').send({
      callId: secondCallId,
      score: 5,
      strengths: 'Écoute active',
      improvements: 'Proposer un RDV plus tôt',
      tags: ['écoute', 'rdv'],
      publish: true,
    }));
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    expect(second.body).toMatchObject({ score: 5, status: 'published', tags: ['écoute', 'rdv'] });

    const count = await db.execute(
      `SELECT COUNT(*)::int AS count FROM call_reviews WHERE call_id = ${secondCallId}`,
    );
    expect(Number(count.rows[0].count)).toBe(1);
  });

  it('refuse une note hors 1..5, des tags trop longs et un appel inconnu', async () => {
    for (const score of [0, 6, 2.5, -1]) {
      const res = await auth(request(app).post('/api/coaching/reviews').send({ callId: secondCallId, score }));
      expect(res.status, `score=${score}`).toBe(400);
    }

    const tooManyTags = await auth(request(app).post('/api/coaching/reviews').send({
      callId: secondCallId,
      score: 3,
      tags: Array.from({ length: 11 }, (_, index) => `tag-${index}`),
    }));
    expect(tooManyTags.status).toBe(400);

    const longTag = await auth(request(app).post('/api/coaching/reviews').send({
      callId: secondCallId,
      score: 3,
      tags: ['x'.repeat(41)],
    }));
    expect(longTag.status).toBe(400);

    const unknown = await auth(request(app).post('/api/coaching/reviews').send({ callId: 999999, score: 3 }));
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('call_not_found');
  });

  it('refuse un identifiant de revue invalide et une revue inconnue', async () => {
    const invalid = await auth(request(app).put('/api/coaching/reviews/abc').send({ score: 3 }));
    expect(invalid.status).toBe(400);

    const missing = await auth(request(app).put('/api/coaching/reviews/999999').send({ score: 3 }));
    expect(missing.status).toBe(404);
  });
});

describe('Coaching — résumés et filtres admin', () => {
  it('compte pour l’admin les appels revus, brouillons, publiées et restants', async () => {
    const res = await auth(request(app).get(`/api/coaching/summary?${PERIOD}`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    // 3 appels dans la période, tous revus (dont celui du pair) ; aucun restant.
    expect(res.body).toMatchObject({
      role: 'admin',
      reviewedCalls: 3,
      published: 3,
      drafts: 0,
      pendingCalls: 0,
    });
    expect(res.body.averageScore).toBeCloseTo(4, 5);
  });

  it('filtre les revues admin par agent et par statut', async () => {
    const draft = await auth(request(app).post('/api/coaching/reviews').send({
      callId: oldCallId === 0 ? secondCallId : oldCallId,
      score: 1,
      improvements: 'À retravailler',
    }));
    // Le brouillon porte sur un appel HORS période : la liste des revues filtre
    // sur la date de CRÉATION de la revue, il doit donc apparaître.
    expect(draft.status).toBe(201);

    const byAgent = await auth(request(app).get(`/api/coaching/reviews?${PERIOD}&agentId=${otherAgentId}`));
    expect(byAgent.status).toBe(200);
    expect(byAgent.body.reviews).toHaveLength(1);
    expect(byAgent.body.reviews[0].agentId).toBe(otherAgentId);

    const drafts = await auth(request(app).get(`/api/coaching/reviews?${PERIOD}&status=draft`));
    expect(drafts.status).toBe(200);
    expect(drafts.body.reviews).toHaveLength(1);
    expect(drafts.body.reviews[0].status).toBe('draft');

    const published = await auth(request(app).get(`/api/coaching/reviews?${PERIOD}&status=published`));
    expect(published.status).toBe(200);
    expect(published.body.reviews.every((review: any) => review.status === 'published')).toBe(true);
  });

  it('expose les moyennes et la dernière note de l’agent', async () => {
    const res = await auth(request(app).get(`/api/coaching/summary?${PERIOD}`), agentToken);
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('agent');
    expect(res.body.publishedCount).toBe(2);
    expect(res.body.averageScore).toBeCloseTo(5, 5);
    expect(res.body.latestScore).toBe(5);
    expect(res.body.latestPublishedAt).toBeTruthy();
  });

  it('donne à l’admin la revue de n’importe quel agent', async () => {
    const list = await auth(request(app).get(`/api/coaching/reviews?${PERIOD}&status=published`));
    const target = list.body.reviews.find((review: any) => review.agentId === otherAgentId);
    expect(target).toBeTruthy();

    const res = await auth(request(app).get(`/api/coaching/reviews/${target.id}`));
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(target.id);
    expect(res.body.call.notes).toBe('Note du pair — ne doit jamais fuir');
  });
});
