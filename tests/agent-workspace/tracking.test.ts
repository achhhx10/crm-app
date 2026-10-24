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
import { getPersonalKpis } from '../../server/services/kpis.js';
import { NAV_MATRIX } from '../../src/lib/permissions';
import {
  CoachingAxes,
  TrackingKpiTiles,
  TrackingNextActions,
  TrackingTrend,
  trackingComparisonLabel,
} from '../../src/pages/FollowUpsPage';
import type { PersonalTracking } from '../../src/lib/api';

/**
 * V2 — « MON SUIVI » (`/followups`).
 *
 * Deux contrats verrouillés ici :
 *   1. SERVEUR — `GET /api/me/tracking` est strictement personnel, refuse
 *      `userId`/`agentId`, produit une série de `days` jours, des totaux qui
 *      réconcilient avec `getPersonalKpis`, des taux/deltas calculés côté
 *      serveur, et des axes de coaching qui n'appartiennent qu'au lecteur.
 *   2. ÉCRAN — les composants de présentation affichent les chiffres reçus,
 *      dessinent une barre par jour et disent honnêtement quand il n'y a rien.
 *
 * Le harnais n'ouvre pas de navigateur : l'Express réel tourne sur PGlite et
 * les composants purs sont rendus avec `renderToStaticMarkup`.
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

const PASSWORD = 'tracking-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentAToken = '';
let agentBToken = '';
let agentCToken = '';

let adminId = 0;
let agentAId = 0;
let agentBId = 0;
let agentCId = 0;

const contactSeq = { value: 0 };
let agentAContactIds: number[] = [];
let agentBContactId = 0;
let adminContactId = 0;
let agentACallIds: number[] = [];
let agentBCallIds: number[] = [];

const auth = (req: request.Test, token = agentAToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string, assignedTo: number | null): Promise<number> {
  contactSeq.value += 1;
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      phone: `+4144${String(contactSeq.value).padStart(7, '0')}`,
      email: `tracking-${contactSeq.value}@test.ch`,
      city: 'Zurich',
      stage: 'contacte',
      hasSite: 'pas_de_site',
      siteStatus: 'pas_de_site',
      assignedTo,
    })
    .returning();
  return row.id as number;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

/** Jour Zurich `YYYY-MM-DD`, décalé de `offsetDays` (0 = aujourd'hui). */
async function localDayIso(offsetDays: number): Promise<string> {
  const res = await pg.query<{ day: string }>(
    `SELECT to_char(
       (date_trunc('day', now() AT TIME ZONE 'Europe/Zurich'))::date + $1::int,
       'YYYY-MM-DD'
     ) AS day`,
    [offsetDays],
  );
  return res.rows[0].day;
}

function sum(series: Array<{ calls: number; reached: number; rdv: number; deals: number; talkTimeSeconds: number }>, key: 'calls' | 'reached' | 'rdv' | 'deals' | 'talkTimeSeconds') {
  return series.reduce((total, day) => total + day[key], 0);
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

  adminId = await insertUser('Admin Tracking', 'admin-tracking@test.ch', 'admin');
  agentAId = await insertUser('Agent A Tracking', 'agent-a-tracking@test.ch', 'agent');
  agentBId = await insertUser('Agent B Tracking', 'agent-b-tracking@test.ch', 'agent');
  agentCId = await insertUser('Agent C Tracking', 'agent-c-tracking@test.ch', 'agent');

  agentAContactIds = [];
  for (let i = 1; i <= 6; i += 1) {
    agentAContactIds.push(await insertContact(`Prospect A${i}`, agentAId));
  }
  agentBContactId = await insertContact('Prospect B1', agentBId);
  adminContactId = await insertContact('Prospect Admin', null);

  const now = new Date(Date.now() - 1_000);

  // --- Agent A : 6 appels aujourd'hui, tous avec une relance échue ---------
  const currentResults = ['rdv_obtenu', 'interesse', 'a_rappeler', 'pas_decroche', 'messagerie', 'interesse'];
  for (let i = 0; i < currentResults.length; i += 1) {
    const [row] = await db
      .insert(schema.calls)
      .values({
        contactId: agentAContactIds[i],
        userId: agentAId,
        date: now,
        duration: 60 + i * 30,
        result: currentResults[i],
        nextStep: `Rappeler A${i + 1}`,
        nextStepAt: new Date(now.getTime() - (i + 1) * 60 * 60 * 1000),
      })
      .returning();
    agentACallIds.push(row.id);
  }

  // --- Agent A : 3 appels il y a 8 jours (fenêtre PRÉCÉDENTE des 7 jours) --
  const previousDay = await localDayIso(-8);
  const previousAt = new Date(`${previousDay}T12:00:00.000Z`);
  await db.insert(schema.calls).values([
    {
      contactId: agentAContactIds[0],
      userId: agentAId,
      date: previousAt,
      duration: 60,
      result: 'rdv_obtenu',
      nextStep: null,
      nextStepAt: null,
    },
    {
      contactId: agentAContactIds[1],
      userId: agentAId,
      date: previousAt,
      duration: 60,
      result: 'interesse',
      nextStep: null,
      nextStepAt: null,
    },
    {
      contactId: agentAContactIds[2],
      userId: agentAId,
      date: previousAt,
      duration: 60,
      result: 'refus',
      nextStep: null,
      nextStepAt: null,
    },
  ]);

  // --- Agent B : 5 appels ET une affaire — ne doivent jamais fuiter chez A -
  const [bCall] = await db
    .insert(schema.calls)
    .values({
      contactId: agentBContactId,
      userId: agentBId,
      date: now,
      duration: 999,
      result: 'rdv_obtenu',
      nextStep: 'Rappeler B1',
      nextStepAt: new Date(now.getTime() - 30 * 60 * 1000),
    })
    .returning();
  agentBCallIds = [bCall.id];
  for (let i = 0; i < 4; i += 1) {
    const [row] = await db
      .insert(schema.calls)
      .values({
        contactId: agentBContactId,
        userId: agentBId,
        date: new Date(now.getTime() - (i + 1) * 60_000),
        duration: 120,
        result: 'interesse',
        nextStep: null,
        nextStepAt: null,
      })
      .returning();
    agentBCallIds.push(row.id);
  }

  // --- Admin : un appel personnel, pour vérifier qu'il ne voit pas l'équipe -
  await db.insert(schema.calls).values({
    contactId: adminContactId,
    userId: adminId,
    date: now,
    duration: 45,
    result: 'interesse',
    nextStep: 'Rappeler Admin',
    nextStepAt: new Date(now.getTime() - 15 * 60 * 1000),
  });

  // --- Affaires signées -----------------------------------------------------
  await db.insert(schema.deals).values([
    { contactId: agentAContactIds[0], amount: 1_000, status: 'signe', assignedTo: agentAId, signedAt: now },
    { contactId: agentBContactId, amount: 9_000, status: 'signe', assignedTo: agentBId, signedAt: now },
  ]);

  // --- Coaching : publié pour A, brouillon pour A, publié pour B -------------
  const [publishedA1] = await db
    .insert(schema.callReviews)
    .values({
      callId: agentACallIds[0],
      agentId: agentAId,
      reviewerId: adminId,
      score: 4,
      strengths: 'Bonne écoute',
      improvements: 'Relancer plus tôt',
      tags: ['écoute', 'découverte'],
      status: 'published',
      publishedAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
    })
    .returning();
  expect(publishedA1.id).toBeTruthy();

  await db.insert(schema.callReviews).values({
    callId: agentACallIds[1],
    agentId: agentAId,
    reviewerId: adminId,
    score: 3,
    strengths: null,
    improvements: 'Relancer plus tôt',
    tags: ['écoute', 'objection'],
    status: 'published',
    publishedAt: new Date(now.getTime() - 60 * 60 * 1000),
  });

  await db.insert(schema.callReviews).values({
    callId: agentACallIds[3],
    agentId: agentAId,
    reviewerId: adminId,
    score: 2,
    strengths: null,
    improvements: 'Ne pas relâcher',
    tags: ['secret'],
    status: 'draft',
    publishedAt: null,
  });

  await db.insert(schema.callReviews).values({
    callId: agentBCallIds[0],
    agentId: agentBId,
    reviewerId: adminId,
    score: 5,
    strengths: null,
    improvements: 'Tenir le prix',
    tags: ['prix'],
    status: 'published',
    publishedAt: now,
  });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-tracking@test.ch');
  agentAToken = await login('agent-a-tracking@test.ch');
  agentBToken = await login('agent-b-tracking@test.ch');
  agentCToken = await login('agent-c-tracking@test.ch');
}, 60_000);

afterAll(async () => {
  await pg?.close();
});

/* ------------------------------------------------------------------ *
 * 1. Périmètre : personne d'autre que moi
 * ------------------------------------------------------------------ */

describe('GET /api/me/tracking — périmètre personnel', () => {
  it('ne renvoie que les appels, affaires et relances de l’agent A', async () => {
    const res = await auth(request(app).get('/api/me/tracking?days=7'), agentAToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(res.body.days).toBe(7);
    expect(res.body.series).toHaveLength(7);
    expect(res.body.totals.calls).toBe(6);
    expect(res.body.totals.reached).toBe(4);
    expect(res.body.totals.rdv).toBe(1);
    expect(res.body.totals.deals).toBe(1);

    // La série est la somme des lignes : aucun chiffre d'un collègue.
    expect(sum(res.body.series, 'calls')).toBe(res.body.totals.calls);
    expect(sum(res.body.series, 'reached')).toBe(res.body.totals.reached);
    expect(sum(res.body.series, 'rdv')).toBe(res.body.totals.rdv);
    expect(sum(res.body.series, 'deals')).toBe(res.body.totals.deals);
    expect(sum(res.body.series, 'talkTimeSeconds')).toBe(res.body.totals.talkTimeSeconds);

    // Aucune des affaires/appels de B (9000 / 999 s / contact B) n'apparaît.
    expect(res.body.series.some((day: any) => day.talkTimeSeconds >= 999)).toBe(false);
    expect(res.body.nextActions.items.every((item: any) => agentAContactIds.includes(item.contactId))).toBe(true);
  });

  it('réconcilie ses totaux avec getPersonalKpis pour la même période', async () => {
    const res = await auth(request(app).get('/api/me/tracking?days=7'), agentAToken);
    expect(res.status).toBe(200);

    // Tous les appels courants d'A sont aujourd'hui, donc la fenêtre 7 jours
    // et la semaine KPI contiennent exactement la même population.
    const kpis = await getPersonalKpis(agentAId, 'week');

    expect(res.body.totals.calls).toBe(kpis.calls);
    expect(res.body.totals.reached).toBe(kpis.connected);
    expect(res.body.totals.conversations).toBe(kpis.conversations);
    expect(res.body.totals.rdv).toBe(kpis.rdv);
    expect(res.body.totals.deals).toBe(kpis.deals);
    expect(res.body.totals.conversionRate).toBeCloseTo(kpis.conversionRate, 8);
  });

  it('calcule la comparaison avec la fenêtre précédente côté serveur', async () => {
    const res = await auth(request(app).get('/api/me/tracking?days=7'), agentAToken);
    expect(res.status).toBe(200);

    // 3 appels il y a 8 jours, 6 aujourd'hui : +100 %.
    expect(res.body.comparison.calls.previous).toBe(3);
    expect(res.body.comparison.calls.change).toBe(3);
    expect(res.body.comparison.calls.delta).toBeCloseTo(1, 8);
    expect(res.body.comparison.calls.direction).toBe('up');

    // Conversion : 1/6 contre 1/3 -> -50 %.
    expect(res.body.comparison.conversionRate.previous).toBeCloseTo(1 / 3, 8);
    expect(res.body.comparison.conversionRate.change).toBeCloseTo(1 / 6 - 1 / 3, 8);
    expect(res.body.comparison.conversionRate.delta).toBeCloseTo(-0.5, 8);
    expect(res.body.comparison.conversionRate.direction).toBe('down');
  });

  it('renvoie série et totaux cohérents pour chaque fenêtre demandée', async () => {
    for (const days of [7, 14, 30] as const) {
      const res = await auth(request(app).get(`/api/me/tracking?days=${days}`), agentAToken);
      expect(res.status).toBe(200);
      expect(res.body.days).toBe(days);
      expect(res.body.series).toHaveLength(days);
      expect(res.body.period.days).toBe(days);
      expect(res.body.period.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(res.body.period.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(sum(res.body.series, 'calls')).toBe(res.body.totals.calls);
    }

    // La fenêtre 14 jours inclut les 3 appels d'il y a 8 jours.
    const fourteen = await auth(request(app).get('/api/me/tracking?days=14'), agentAToken);
    expect(fourteen.body.totals.calls).toBe(9);
    expect(fourteen.body.comparison.calls.previous).toBe(0);
    expect(fourteen.body.comparison.calls.delta).toBeNull();
    expect(fourteen.body.comparison.calls.direction).toBe('up');
  });

  it('agrège les axes de coaching du seul agent, depuis ses revues publiées', async () => {
    const res = await auth(request(app).get('/api/me/tracking?days=14'), agentAToken);
    expect(res.status).toBe(200);

    expect(res.body.coaching.publishedReviews).toBe(2);
    expect(res.body.coaching.axes).toHaveLength(3);

    const labels = res.body.coaching.axes.map((axis: any) => axis.label);
    expect(labels).toContain('écoute');
    expect(labels).toContain('Relancer plus tôt');
    expect(labels).not.toContain('secret'); // brouillon
    expect(labels).not.toContain('prix'); // revue de B
    expect(res.body.coaching.axes.find((axis: any) => axis.label === 'écoute')?.occurrences).toBe(2);
  });

  it('B voit ses chiffres, pas ceux d’A', async () => {
    const res = await auth(request(app).get('/api/me/tracking?days=7'), agentBToken);
    expect(res.status).toBe(200);
    expect(res.body.totals.calls).toBe(5);
    expect(res.body.totals.deals).toBe(1);
    const bAxes = res.body.coaching.axes.map((axis: any) => axis.label);
    expect(bAxes).toContain('prix');
    expect(bAxes).toContain('Tenir le prix');
    expect(bAxes).not.toContain('écoute');
    expect(res.body.nextActions.items.every((item: any) => item.contactId === agentBContactId)).toBe(true);
  });
});

/* ------------------------------------------------------------------ *
 * 2. Requête stricte : aucun sélecteur de personne
 * ------------------------------------------------------------------ */

describe('GET /api/me/tracking — schéma de requête strict', () => {
  it('refuse userId et agentId, même pour un admin', async () => {
    const cases = [
      { url: `/api/me/tracking?userId=${agentAId}`, token: agentAToken },
      { url: `/api/me/tracking?agentId=${agentBId}`, token: agentAToken },
      { url: `/api/me/tracking?days=7&userId=${agentAId}`, token: agentAToken },
      { url: `/api/me/tracking?userId=${agentAId}`, token: adminToken },
      { url: `/api/me/tracking?agentId=${agentAId}`, token: adminToken },
    ];

    for (const { url, token } of cases) {
      const res = await auth(request(app).get(url), token);
      expect(res.status, `${url} aurait dû être refusé`).toBe(400);
      expect(res.body).not.toHaveProperty('totals');
      expect(String(res.body.error)).toMatch(/userId|agentId|non autorisé/i);
    }
  });

  it('refuse une fenêtre hors 7|14|30 et applique 14 jours par défaut', async () => {
    for (const raw of ['10', '0', '31', 'abc']) {
      const res = await auth(request(app).get(`/api/me/tracking?days=${raw}`), agentAToken);
      expect(res.status, `days=${raw}`).toBe(400);
    }

    const byDefault = await auth(request(app).get('/api/me/tracking'), agentAToken);
    expect(byDefault.status).toBe(200);
    expect(byDefault.body.days).toBe(14);
    expect(byDefault.body.series).toHaveLength(14);
  });
});

/* ------------------------------------------------------------------ *
 * 3. Admin : ses chiffres seulement, jamais l'équipe
 * ------------------------------------------------------------------ */

describe('GET /api/me/tracking — l’admin ne voit pas l’équipe', () => {
  it('ne renvoie que l’activité propre de l’admin', async () => {
    const res = await auth(request(app).get('/api/me/tracking?days=7'), adminToken);
    expect(res.status).toBe(200);

    expect(res.body.totals.calls).toBe(1);
    expect(res.body.totals.deals).toBe(0);
    expect(res.body.nextActions.count).toBe(1);
    expect(res.body.nextActions.items.map((item: any) => item.contactId)).toEqual([adminContactId]);
    // Aucune revue d'agent ne remonte dans ses axes.
    expect(res.body.coaching.axes).toEqual([]);
    // Les 6 relances d'A ne sont pas comptées.
    expect(res.body.nextActions.count).not.toBe(6);
  });
});

/* ------------------------------------------------------------------ *
 * 4. État vide honnête (serveur)
 * ------------------------------------------------------------------ */

describe('GET /api/me/tracking — agent sans activité', () => {
  it('renvoie zéro, une série de jours à zéro et aucun axe inventé', async () => {
    const res = await auth(request(app).get('/api/me/tracking?days=30'), agentCToken);
    expect(res.status).toBe(200);

    expect(res.body.totals).toMatchObject({
      calls: 0,
      reached: 0,
      conversations: 0,
      rdv: 0,
      deals: 0,
      talkTimeSeconds: 0,
      conversionRate: 0,
    });
    expect(res.body.series).toHaveLength(30);
    expect(res.body.series.every((day: any) => day.calls === 0 && day.deals === 0)).toBe(true);
    expect(res.body.comparison.calls).toEqual({
      previous: 0,
      change: 0,
      delta: null,
      direction: 'flat',
    });
    expect(res.body.nextActions).toEqual({ count: 0, items: [] });
    expect(res.body.coaching).toEqual({ publishedReviews: 0, axes: [] });
  });
});

/* ------------------------------------------------------------------ *
 * 5. Écran — rendu des composants de présentation
 * ------------------------------------------------------------------ */

const TRACKING: PersonalTracking = {
  days: 14,
  period: { from: '2026-10-09', to: '2026-10-22', days: 14 },
  previousPeriod: { from: '2026-09-25', to: '2026-10-08' },
  series: [
    { date: '2026-10-09', calls: 0, reached: 0, conversations: 0, rdv: 0, deals: 0, talkTimeSeconds: 0 },
    { date: '2026-10-10', calls: 2, reached: 1, conversations: 1, rdv: 1, deals: 0, talkTimeSeconds: 180 },
    { date: '2026-10-11', calls: 5, reached: 4, conversations: 3, rdv: 1, deals: 1, talkTimeSeconds: 600 },
    { date: '2026-10-12', calls: 3, reached: 2, conversations: 2, rdv: 1, deals: 0, talkTimeSeconds: 300 },
    { date: '2026-10-13', calls: 0, reached: 0, conversations: 0, rdv: 0, deals: 0, talkTimeSeconds: 0 },
    { date: '2026-10-14', calls: 8, reached: 6, conversations: 5, rdv: 3, deals: 1, talkTimeSeconds: 900 },
    { date: '2026-10-15', calls: 4, reached: 3, conversations: 3, rdv: 1, deals: 0, talkTimeSeconds: 420 },
    { date: '2026-10-16', calls: 6, reached: 5, conversations: 4, rdv: 2, deals: 1, talkTimeSeconds: 720 },
    { date: '2026-10-17', calls: 1, reached: 1, conversations: 1, rdv: 0, deals: 0, talkTimeSeconds: 60 },
    { date: '2026-10-18', calls: 0, reached: 0, conversations: 0, rdv: 0, deals: 0, talkTimeSeconds: 0 },
    { date: '2026-10-19', calls: 7, reached: 6, conversations: 4, rdv: 2, deals: 0, talkTimeSeconds: 840 },
    { date: '2026-10-20', calls: 3, reached: 2, conversations: 2, rdv: 0, deals: 0, talkTimeSeconds: 240 },
    { date: '2026-10-21', calls: 2, reached: 1, conversations: 1, rdv: 0, deals: 0, talkTimeSeconds: 120 },
    { date: '2026-10-22', calls: 1, reached: 1, conversations: 1, rdv: 0, deals: 0, talkTimeSeconds: 60 },
  ],
  totals: {
    calls: 42,
    reached: 31,
    conversations: 26,
    rdv: 11,
    deals: 3,
    talkTimeSeconds: 4440,
    conversionRate: 11 / 42,
  },
  comparison: {
    calls: { previous: 30, change: 12, delta: 0.4, direction: 'up' },
    reached: { previous: 20, change: 11, delta: 0.55, direction: 'up' },
    rdv: { previous: 8, change: 3, delta: 0.375, direction: 'up' },
    deals: { previous: 3, change: 0, delta: 0, direction: 'flat' },
    conversionRate: { previous: 8 / 30, change: 11 / 42 - 8 / 30, delta: 0.2, direction: 'up' },
    talkTimeSeconds: { previous: 3000, change: 1440, delta: 0.48, direction: 'up' },
  },
  nextActions: {
    count: 7,
    items: [
      {
        id: 101,
        contactId: 11,
        callDate: '2026-10-21T08:00:00.000Z',
        nextStep: 'Rappeler pour le devis',
        nextStepAt: '2026-10-21T08:00:00.000Z',
        businessName: 'Alpha SA',
        city: 'Lausanne',
        phone: '+41210000001',
        overdue: true,
      },
      {
        id: 102,
        contactId: 12,
        callDate: '2026-10-22T08:00:00.000Z',
        nextStep: null,
        nextStepAt: '2026-10-22T09:00:00.000Z',
        businessName: 'Bravo SA',
        city: 'Genève',
        phone: null,
        overdue: false,
      },
    ],
  },
  coaching: {
    publishedReviews: 3,
    axes: [
      { kind: 'tag', label: 'écoute', occurrences: 3 },
      { kind: 'improvement', label: 'Relancer plus tôt', occurrences: 2 },
      { kind: 'tag', label: 'objection', occurrences: 1 },
    ],
  },
};

function render(node: React.ReactElement, initialEntries: string[] = ['/followups']) {
  return renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries }, node),
  );
}

describe('Écran « Mon suivi » — KPI et tendance', () => {
  it('affiche les cinq chiffres de la période et la comparaison serveur', () => {
    const html = render(React.createElement(TrackingKpiTiles, { tracking: TRACKING }));

    expect(html).toContain('Mes chiffres sur la période');
    expect(html).toContain('Appels');
    expect(html).toContain('Décrochés');
    expect(html).toContain('RDV');
    expect(html).toContain('Affaires');
    expect(html).toContain('Conversion');
    expect(html).toContain('42');
    expect(html).toContain('31');
    expect(html).toContain('26 %'); // 11 / 42 arrondi
    expect(html).toContain('data-testid="tracking-comparison"');
    expect(html).toContain('+40 % vs les 14 jours précédents.');
    expect(html).toContain('1 h 14'); // 4 440 s
  });

  it('dit honnêtement qu’il n’y a pas encore d’appel', () => {
    const empty: PersonalTracking = {
      ...TRACKING,
      series: TRACKING.series.map((day) => ({ ...day, calls: 0, reached: 0, conversations: 0, rdv: 0, deals: 0, talkTimeSeconds: 0 })),
      totals: { calls: 0, reached: 0, conversations: 0, rdv: 0, deals: 0, talkTimeSeconds: 0, conversionRate: 0 },
      comparison: {
        ...TRACKING.comparison,
        calls: { previous: 0, change: 0, delta: null, direction: 'flat' },
      },
    };

    const html = render(React.createElement(TrackingKpiTiles, { tracking: empty }));
    expect(html).toContain('data-testid="tracking-empty"');
    expect(html).toContain('Pas encore d&#x27;appel sur la période');
    expect(html).toContain('Aucune activité sur les deux périodes de 14 jours.');
  });

  it('n’affiche ni chiffre ni fausse promesse pendant le chargement', () => {
    const html = render(React.createElement(TrackingKpiTiles, { tracking: null, loading: true }));
    expect(html).toContain('Chargement de vos chiffres');
    expect(html).toContain('—');
  });

  it('dessine une barre par jour, jours à zéro compris', () => {
    const html = render(React.createElement(TrackingTrend, { series: TRACKING.series }));

    expect(html).toContain('data-testid="tracking-trend"');
    expect(html.match(/data-testid="tracking-bar-/g)).toHaveLength(14);
    expect(html).toContain('data-date="2026-10-09"');
    expect(html).toContain('42 appels');
    expect(html).toContain('11 RDV sur 14 jours');
    // Le jour sans appel existe quand même : un trou est un zéro, pas un oubli.
    expect(html).toContain('data-testid="tracking-bar-2026-10-09"');
  });

  it('calcule la phrase de comparaison sans diviser par zéro', () => {
    expect(trackingComparisonLabel({ previous: 0, change: 2, delta: null, direction: 'up' }, 7))
      .toBe('Nouvelle activité : rien sur les 7 jours précédents.');
    expect(trackingComparisonLabel({ previous: 4, change: 0, delta: 0, direction: 'flat' }, 14))
      .toBe('Stable vs les 14 jours précédents.');
    expect(trackingComparisonLabel({ previous: 10, change: 1.2, delta: 0.12, direction: 'up' }, 14))
      .toBe('+12 % vs les 14 jours précédents.');
  });
});

describe('Écran « Mon suivi » — relances et coaching', () => {
  it('affiche le compteur SERVEUR et les liens cockpit / fiche', () => {
    const html = render(
      React.createElement(TrackingNextActions, { nextActions: TRACKING.nextActions }),
    );

    expect(html).toContain('Mes prochaines actions');
    expect(html).toContain('7');
    expect(html).toContain('les 2 plus urgentes sont affichées.');
    expect(html).toContain('Alpha SA');
    expect(html).toContain('href="/phoning?contact=11"');
    expect(html).toContain('href="/contacts/11"');
    expect(html).toContain('data-testid="tracking-next-action-101"');
    expect(html).toContain('En retard');
  });

  it('dit qu’aucune relance n’est due', () => {
    const html = render(
      React.createElement(TrackingNextActions, { nextActions: { count: 0, items: [] } }),
    );
    expect(html).toContain('data-testid="tracking-next-actions-empty"');
    expect(html).toContain('Aucune relance due');
  });

  it('affiche les axes agrégés et le nombre de revues publiées', () => {
    const html = render(React.createElement(CoachingAxes, { coaching: TRACKING.coaching }));

    expect(html).toContain('Mes axes de coaching');
    expect(html).toContain('écoute');
    expect(html).toContain('Relancer plus tôt');
    expect(html).toContain('objection');
    expect(html).toContain('×3');
    expect(html).toContain('3 revues publiées prises en compte');
  });

  it('ne fabrique pas d’axe quand aucune revue n’est publiée', () => {
    const html = render(React.createElement(CoachingAxes, { coaching: { publishedReviews: 0, axes: [] } }));
    expect(html).toContain('data-testid="tracking-coaching-empty"');
    expect(html).toContain('Pas encore d&#x27;axe de coaching publié.');
    expect(html).toContain('href="/coaching"');
  });
});

describe('Navigation — « Relances & suivi » reste l’entrée unique', () => {
  it('la matrice agent pointe /followups avec le libellé « Relances & suivi »', () => {
    const entry = NAV_MATRIX.find((item) => item.key === 'agent-followups');
    expect(entry).toBeDefined();
    expect(entry?.to).toBe('/followups');
    // V2.3 : le libellé de la matrice suit le wireframe agent.
    expect(entry?.label).toBe('Relances & suivi');
    expect(entry?.role).toBe('agent');
  });

  it('n’ajoute pas un second accueil KPI pour l’agent', () => {
    const agentEntries = NAV_MATRIX.filter((item) => item.role === 'agent');
    expect(agentEntries.filter((item) => item.to === '/followups')).toHaveLength(1);
    expect(agentEntries.map((item) => item.to)).not.toContain('/dashboard');
  });
});
