import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { BriefsSection } from '../../src/pages/TodayPage';

/**
 * E1.1 — ACCUEIL AGENT : contrat SERVEUR de « Aujourd'hui ».
 *
 * Le harnais E2E du projet n'ouvre pas de navigateur : il exerce l'Express
 * réel sur PGlite, puis rend les composants avec `renderToStaticMarkup`
 * (comme `briefs.spec.ts`).
 *
 * Ce qu'il fige :
 *   1. `/api/me/summary` et `/api/me/kpis` ne renvoient QUE les chiffres de
 *      l'agent — jamais ceux d'un pair, jamais un agrégat d'équipe ;
 *   2. `/api/me/briefs` renvoie les briefs DU LECTEUR, projetés en cartes
 *      (objectif, quoi faire, quand, qui, action attendue, accusé de
 *      lecture) et SANS chiffre d'équipe (ni destinataires, ni acquittés) ;
 *   3. `/api/metrics/contacts` reste le contrat de métriques : un agent n'y
 *      voit que SON portefeuille ;
 *   4. l'admin garde ses écrans : `/api/dashboard/kpis` lui répond 200, et
 *      `/api/me/briefs` ne lui renvoie aucun brief d'agent.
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

const PASSWORD = 'agent-today-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let aliceToken = '';
let bobToken = '';

let aliceId = 0;
let bobId = 0;
let aliceContact = 0;
let bobContact = 0;

const auth = (req: request.Test, token = aliceToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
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

async function insertContact(businessName: string, phone: string, assignedTo: number): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      phone,
      city: 'Zurich',
      stage: 'contacte',
      hasSite: 'non',
      siteStatus: 'pas_de_site',
      assignedTo,
    })
    .returning();
  return row.id as number;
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

  await insertUser('Admin Today E2E', 'admin-today-e2e@test.ch', 'admin');
  aliceId = await insertUser('Alice Today', 'alice-today-e2e@test.ch', 'agent');
  bobId = await insertUser('Bob Today', 'bob-today-e2e@test.ch', 'agent');

  aliceContact = await insertContact('Boulangerie Alice', '+41790000001', aliceId);
  bobContact = await insertContact('Boulangerie Bob', '+41790000002', bobId);

  const now = new Date();
  // 36 h, pas 24 h : le test tourne aussi près de minuit, et une insertion
  // directe d'un `Date` dans une colonne timestamp naïve peut basculer dans
  // la journée Zurich. 36 h garantit « hier » quel que soit l'heure du run.
  const yesterday = new Date(now.getTime() - 36 * 3600 * 1000);

  // Alice : 3 appels aujourd'hui (2 décrochés, 1 RDV) + 1 relance due.
  await db.insert(schema.calls).values([
    { contactId: aliceContact, userId: aliceId, date: now, result: 'rdv_obtenu', duration: 120, nextStep: 'Rappeler', nextStepAt: new Date(now.getTime() - 3600 * 1000) },
    { contactId: aliceContact, userId: aliceId, date: now, result: 'interesse', duration: 90 },
    { contactId: aliceContact, userId: aliceId, date: now, result: 'pas_decroche', duration: 10 },
    { contactId: aliceContact, userId: aliceId, date: yesterday, result: 'refus', duration: 30 },
  ]);

  // Bob : 5 appels aujourd'hui, sur SON prospect.
  await db.insert(schema.calls).values(
    Array.from({ length: 5 }, () => ({
      contactId: bobContact,
      userId: bobId,
      date: now,
      result: 'pas_decroche',
      duration: 5,
    })),
  );

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-today-e2e@test.ch');
  aliceToken = await login('alice-today-e2e@test.ch');
  bobToken = await login('bob-today-e2e@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('E1.1 — KPI personnels : le strict périmètre de l\'agent', () => {
  it('le résumé ne contient que les chiffres de l\'agent', async () => {
    const res = await auth(request(app).get('/api/me/summary'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(res.body.kpis.today.calls).toBe(3);
    expect(res.body.kpis.today.connected).toBe(2);
    expect(res.body.kpis.today.rdv).toBe(1);
    expect(res.body.kpis.today.dueFollowUps).toBe(1);
    // La conversion est un ratio 0..1, jamais un pourcentage recalculé.
    expect(res.body.kpis.today.conversionRate).toBeCloseTo(1 / 3, 5);
  });

  it('un agent ne peut pas demander les chiffres d\'un pair', async () => {
    const res = await auth(request(app).get(`/api/me/kpis?userId=${bobId}`));
    expect(res.status).toBe(403);
  });

  it('le portefeuille suit le contrat de métriques : chacun le sien', async () => {
    const aliceMetrics = await auth(request(app).get('/api/metrics/contacts'));
    expect(aliceMetrics.status, JSON.stringify(aliceMetrics.body)).toBe(200);
    expect(aliceMetrics.body.scope.kind).toBe('agent');
    expect(aliceMetrics.body.totals.portfolio).toBe(1);

    const bobMetrics = await auth(request(app).get('/api/metrics/contacts'), bobToken);
    expect(bobMetrics.body.totals.portfolio).toBe(1);

    // L'admin, lui, voit tout : c'est son espace.
    const adminMetrics = await auth(request(app).get('/api/metrics/contacts'), adminToken);
    expect(adminMetrics.body.scope.kind).toBe('admin');
    expect(adminMetrics.body.totals.portfolio).toBe(2);
  });
});

describe('E1.1 — briefs : des cartes lisibles, dans le périmètre du lecteur', () => {
  let briefId = 0;

  it('un brief publié pour un agent devient une carte structurée pour lui', async () => {
    const created = await auth(request(app).post('/api/briefs'), adminToken).send({
      title: 'Semaine pro DE',
      body: [
        'Objectif : Semaine pro DE 1792432800181',
        'Quoi faire : Script allemand en priorité.',
        'Quand : Avant 11 h',
        'Qui : Équipe terrain',
        'Action attendue : Confirmer la lecture',
      ].join('\n'),
      userIds: [aliceId],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    briefId = created.body.id;

    const mine = await auth(request(app).get('/api/me/briefs'));
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(mine.body.briefs).toHaveLength(1);
    expect(mine.body.pending).toBe(1);

    const card = mine.body.briefs[0];
    expect(card.objective).toBe('Semaine pro DE 1792432800181');
    expect(card.action).toBe('Script allemand en priorité.');
    expect(card.timing).toBe('Avant 11 h');
    expect(card.audience).toBe('Équipe terrain');
    expect(card.expected).toBe('Confirmer la lecture');
    expect(card.acked).toBe(false);
    expect(card.ackedAt).toBeNull();
    expect(card.link).toBe(`/today?brief=${briefId}`);

    // AUCUN chiffre d'équipe dans la réponse de l'agent.
    expect(card.targetCount).toBeUndefined();
    expect(card.ackedBy).toBeUndefined();
    expect(JSON.stringify(mine.body)).not.toContain('targetCount');
    expect(JSON.stringify(mine.body)).not.toContain('ackedBy');
  });

  it('un agent ne voit pas le brief d\'un autre agent', async () => {
    const bobBriefs = await auth(request(app).get('/api/me/briefs'), bobToken);
    expect(bobBriefs.status).toBe(200);
    expect(bobBriefs.body.briefs).toHaveLength(0);
    expect(bobBriefs.body.pending).toBe(0);
  });

  it('l\'admin ne reçoit aucun brief d\'agent sur sa route personnelle', async () => {
    const adminBriefs = await auth(request(app).get('/api/me/briefs'), adminToken);
    expect(adminBriefs.status).toBe(200);
    expect(adminBriefs.body.briefs).toHaveLength(0);
  });

  it('l\'accusé de lecture du lecteur est renvoyé avec sa date', async () => {
    const ack = await auth(request(app).post(`/api/briefs/${briefId}/ack`));
    expect(ack.status, JSON.stringify(ack.body)).toBe(200);

    const mine = await auth(request(app).get('/api/me/briefs'));
    expect(mine.body.briefs[0].acked).toBe(true);
    expect(mine.body.ackedAt).toBeUndefined();
    expect(mine.body.briefs[0].ackedAt).not.toBeNull();
    expect(mine.body.pending).toBe(0);
  });

  it('la carte rendue contient les rubriques structurées', async () => {
    const mine = await auth(request(app).get('/api/me/briefs'));
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(BriefsSection as any, { briefs: mine.body.briefs }),
      ),
    );

    expect(html).toContain('Objectif');
    expect(html).toContain('Semaine pro DE 1792432800181');
    expect(html).toContain('Quoi faire');
    expect(html).toContain('Script allemand en priorit');
    expect(html).toContain('Quand');
    expect(html).toContain('Avant 11 h');
    expect(html).toContain('Qui');
    expect(html).toContain('Action attendue');
    expect(html).toContain('Accusé de lecture');
    expect(html).toContain(`href=\"/today?brief=${briefId}\"`);
    // Aucun nom de collègue : l'agent ne voit que sa propre lecture.
    expect(html).not.toContain('Bob Today');
  });
});

describe('E1.1 — l\'espace admin reste intact', () => {
  it('l\'admin garde ses agrégats de pilotage', async () => {
    const res = await auth(request(app).get('/api/dashboard/kpis'), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toHaveProperty('revenueSigned');
    expect(res.body).toHaveProperty('range');
  });

  it('l\'agent n\'a pas de rôle dans l\'espace admin', async () => {
    const res = await auth(request(app).get('/api/admin/alerts'), aliceToken);
    expect(res.status).toBe(403);
  });
});
