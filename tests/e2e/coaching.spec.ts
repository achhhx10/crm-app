import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { AgentReviews, ReviewsTab } from '../../src/pages/CoachingPage';
import type { CoachingReview } from '../../src/lib/api';

/**
 * COACHING 1.0 — parcours de bout en bout.
 *
 * Le harnais E2E du projet n'ouvre pas de navigateur : on exerce l'Express réel
 * sur PGlite, puis on rend les vues avec `renderToStaticMarkup`, comme
 * `briefs.spec.ts` et `conversion.spec.ts`. On fige ainsi ce que voient
 * réellement l'admin et l'agent :
 *   - l'admin crée un brouillon, le publie, et une seule notification part ;
 *   - l'agent voit le feedback publié (note, points forts, axes, tags) ;
 *   - la vue agent ne rend AUCUN contrôle admin.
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

const PASSWORD = 'coaching-e2e-password';

/**
 * Fenêtre GLISSANTE, jamais une date figée.
 *
 * `GET /api/coaching/reviews` filtre sur `call_reviews.created_at` (le jour où
 * la revue a été créée), pas sur la date de l'appel. Une revue créée
 * aujourd'hui doit donc tomber dans la période interrogée. Une constante
 * `2026-10-01..2026-10-20` rendait le test vert le jour de son écriture puis
 * rouge dès le lendemain — exactement le pourrissement de test qu'on veut
 * éviter. On dérive la période et les dates d'appel de `Date.now()`.
 */
function localISODate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function daysAgo(days: number, hour: number): Date {
  const date = new Date();
  date.setDate(date.getDate() - days);
  date.setHours(hour, 0, 0, 0);
  return date;
}

const PERIOD_FROM = daysAgo(30, 0);
const PERIOD_TO = daysAgo(0, 0);
const PERIOD = `from=${localISODate(PERIOD_FROM)}&to=${localISODate(PERIOD_TO)}`;

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentToken = '';
let agentId = 0;
let firstCallId = 0;
let secondCallId = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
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

  await db.insert(schema.users).values({
    name: 'Admin Coaching E2E',
    email: 'admin-coaching-e2e@test.ch',
    password: await hashPassword(PASSWORD),
    role: 'admin',
  });
  const [agent] = await db.insert(schema.users).values({
    name: 'Agent Coaching E2E',
    email: 'agent-coaching-e2e@test.ch',
    password: await hashPassword(PASSWORD),
    role: 'agent',
  }).returning();
  agentId = agent.id;

  const [contact] = await db.insert(schema.contacts).values({
    businessName: 'Boulangerie E2E',
    city: 'Lausanne',
    activity: 'boulangerie',
    source: 'google_maps',
    stage: 'contacte',
  }).returning();

  const [firstCall] = await db.insert(schema.calls).values({
    contactId: contact.id,
    userId: agentId,
    date: daysAgo(10, 9),
    result: 'rdv_obtenu',
    duration: 120,
    notes: 'Très bon accueil',
  }).returning();
  firstCallId = firstCall.id;

  const [secondCall] = await db.insert(schema.calls).values({
    contactId: contact.id,
    userId: agentId,
    date: daysAgo(8, 10),
    result: 'interesse',
    duration: 90,
    notes: 'À rappeler',
  }).returning();
  secondCallId = secondCall.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-coaching-e2e@test.ch');
  agentToken = await login('agent-coaching-e2e@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('Coaching 1.0 — parcours admin puis agent', () => {
  it('crée un brouillon invisible pour l’agent, puis le publie', async () => {
    const draft = await auth(request(app).post('/api/coaching/reviews').send({
      callId: firstCallId,
      score: 4,
      strengths: 'Écoute active et reformulation claire',
      improvements: 'Annoncer le tarif dès la découverte',
      tags: ['écoute', 'découverte'],
    }));
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    expect(draft.body.status).toBe('draft');

    const before = await auth(request(app).get(`/api/coaching/reviews?${PERIOD}`), agentToken);
    expect(before.status).toBe(200);
    expect(before.body.reviews).toEqual([]);

    const emptyHtml = renderToStaticMarkup(
      React.createElement(AgentReviews as any, {
        reviews: before.body.reviews as CoachingReview[],
        loading: false,
        onRefresh: () => undefined,
      }),
    );
    expect(emptyHtml).toContain('Aucun feedback publié pour le moment');
    expect(emptyHtml).not.toContain('Créer la revue');
    expect(emptyHtml).not.toContain('Appels récents');

    const published = await auth(
      request(app).put(`/api/coaching/reviews/${draft.body.id}`),
    ).send({ publish: true });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');

    const after = await auth(request(app).get(`/api/coaching/reviews?${PERIOD}`), agentToken);
    expect(after.status).toBe(200);
    expect(after.body.reviews).toHaveLength(1);

    const html = renderToStaticMarkup(
      React.createElement(AgentReviews as any, {
        reviews: after.body.reviews as CoachingReview[],
        loading: false,
        onRefresh: () => undefined,
      }),
    );
    expect(html).toContain('4/5');
    expect(html).toContain('Écoute active et reformulation claire');
    expect(html).toContain('Annoncer le tarif dès la découverte');
    expect(html).toContain('écoute');
    expect(html).toContain('Boulangerie E2E');
    // Aucun contrôle d'écriture admin ne fuit dans la vue agent.
    expect(html).not.toContain('Créer la revue');
    expect(html).not.toContain('Modifier la revue');
    expect(html).not.toContain('Publier');
    expect(html).not.toContain('Appels récents');

    // Une seule notification de publication, avec le lien et la note.
    const notifications = await db.execute(
      `SELECT COUNT(*)::int AS count FROM notifications WHERE kind = 'coaching.review'`,
    );
    expect(Number(notifications.rows[0].count)).toBe(1);
    const row = await db.execute(
      `SELECT user_id, title, body, link FROM notifications WHERE kind = 'coaching.review' LIMIT 1`,
    );
    expect(row.rows[0]).toMatchObject({
      user_id: agentId,
      title: 'Nouveau feedback de coaching',
      link: '/coaching',
    });
    expect(String(row.rows[0].body)).toContain('4/5');
  });

  it('rend les contrôles admin dans l’onglet Revues, jamais côté agent', async () => {
    const draft = await auth(request(app).post('/api/coaching/reviews').send({
      callId: secondCallId,
      score: 3,
      strengths: 'Ton professionnel',
      improvements: 'Mieux qualifier le besoin',
      tags: ['qualification'],
    }));
    expect(draft.status).toBe(201);

    const adminList = await auth(request(app).get(`/api/coaching/reviews?${PERIOD}`));
    expect(adminList.status).toBe(200);

    const adminHtml = renderToStaticMarkup(
      React.createElement(ReviewsTab as any, {
        reviews: adminList.body.reviews as CoachingReview[],
        loading: false,
        publishingId: null,
        onEdit: () => undefined,
        onPublish: () => undefined,
      }),
    );
    expect(adminHtml).toContain('Modifier');
    expect(adminHtml).toContain('Publier');
    expect(adminHtml).toContain('Brouillon');

    const agentHtml = renderToStaticMarkup(
      React.createElement(AgentReviews as any, {
        reviews: adminList.body.reviews.filter((review: CoachingReview) => review.status === 'published'),
        loading: false,
        onRefresh: () => undefined,
      }),
    );
    expect(agentHtml).not.toContain('Publier');
    expect(agentHtml).not.toContain('Brouillon');
  });

  it('refuse à l’agent la file d’appels et toute écriture', async () => {
    const calls = await auth(request(app).get(`/api/coaching/calls?${PERIOD}`), agentToken);
    expect(calls.status).toBe(403);

    const create = await auth(
      request(app).post('/api/coaching/reviews').send({ callId: secondCallId, score: 5 }),
      agentToken,
    );
    expect(create.status).toBe(403);

    const update = await auth(
      request(app).put('/api/coaching/reviews/1').send({ score: 5 }),
      agentToken,
    );
    expect(update.status).toBe(403);
  });
});
