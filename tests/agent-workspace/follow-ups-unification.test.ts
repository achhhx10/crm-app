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
import { FOLLOW_UP_DEFINITION } from '../../server/services/followUps.js';
import { FollowUpsPage, FollowUpsWorklist, followUpCallHref } from '../../src/pages/FollowUpsPage';
import { ToastProvider } from '../../src/components/ui/toast';
import type { FollowUpSummary } from '../../src/lib/api';

/**
 * VAGUE 2 — RELANCES UNIFIÉES.
 *
 * Ce fichier verrouille trois choses, et seulement trois :
 *   1. ÉGALITÉ DES SURFACES — pour le même utilisateur et le même jeu de
 *      données, le KPI `dueFollowUps`, la file de `/today`, `me.tracking` et
 *      `calls/due` (+ son compteur de badge) renvoient LE MÊME total. Une
 *      seconde définition serveur ferait échouer ce test.
 *   2. REPORT — « demain » / « +3 j » déplace réellement l'échéance et toutes
 *      les surfaces se réalignent ; un appel périmé (pas le dernier du
 *      prospect) est refusé en 409.
 *   3. « RAPPELER » — le bouton de la worklist mène au POSTE D'APPEL avec le
 *      contact, jamais à un formulaire d'enregistrement d'appel.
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

const PASSWORD = 'followups-unification-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentAToken = '';
let agentBToken = '';
let adminId = 0;
let agentAId = 0;
let agentBId = 0;

let overdueContact = 0;
let todayContact = 0;
let futureContact = 0;
let signedContact = 0;
let lostDealContact = 0;
let rdvContact = 0;
let archivedContact = 0;
let newerCallContact = 0;
let staleFollowUpContact = 0;
let agentBContact = 0;

let todayCallId = 0;
let overdueCallId = 0;
/** Ancienne promesse de `staleFollowUpContact`, remplacée par une plus récente. */
let supersededDueCallId = 0;
/** Nouvelle promesse de `staleFollowUpContact` : c'est elle qui fait foi. */
let latestDueCallId = 0;
let contactSeq = 0;

const auth = (req: request.Test, token = agentAToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string, assignedTo: number, overrides: Record<string, unknown> = {}): Promise<number> {
  contactSeq += 1;
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      phone: `+4144${String(contactSeq).padStart(7, '0')}`,
      city: 'Zurich',
      stage: 'contacte',
      assignedTo,
      ...overrides,
    })
    .returning();
  return row.id as number;
}

async function insertCall(params: {
  contactId: number;
  userId: number;
  date: Date;
  nextStepAt: Date | null;
  nextStep?: string | null;
  result?: string;
}): Promise<number> {
  const [row] = await db
    .insert(schema.calls)
    .values({
      contactId: params.contactId,
      userId: params.userId,
      date: params.date,
      duration: 60,
      result: params.result ?? 'interesse',
      nextStep: params.nextStep ?? (params.nextStepAt ? 'Rappeler' : null),
      nextStepAt: params.nextStepAt,
    })
    .returning();
  return row.id as number;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

/** Fin de journée Zurich exprimée en UTC naïf, pour les assertions de report. */
async function endOfTodayUtcNaive(): Promise<Date> {
  const res = await pg.query<{ iso: string }>(`
    SELECT to_char(
      (((date_trunc('day', now() AT TIME ZONE 'Europe/Zurich') + interval '1 day'))
        AT TIME ZONE 'Europe/Zurich') AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS"Z"'
    ) AS iso
  `);
  return new Date(res.rows[0].iso);
}

interface Surfaces {
  kpiToday: number;
  kpiWeek: number;
  kpiMonth: number;
  todayTotal: number;
  todayOverdue: number;
  todayToday: number;
  todayRelanceItems: number;
  trackingCount: number;
  trackingItems: number;
  dueTotal: number;
  dueOverdue: number;
  dueToday: number;
  dueItems: number;
  badgeTotal: number;
  badgeOverdue: number;
  badgeToday: number;
  definition: string;
}

/** Lit les CINQ surfaces en parallèle et renvoie leurs compteurs. */
async function readSurfaces(token = agentAToken): Promise<{ raw: any; surfaces: Surfaces }> {
  const [kpis, summary, today, tracking, due, badge] = await Promise.all([
    auth(request(app).get('/api/me/kpis?period=today'), token),
    auth(request(app).get('/api/me/summary'), token),
    auth(request(app).get('/api/me/today'), token),
    auth(request(app).get('/api/me/tracking?days=7'), token),
    auth(request(app).get('/api/calls/due'), token),
    auth(request(app).get('/api/calls/due-count'), token),
  ]);

  for (const [name, res] of Object.entries({ kpis, summary, today, tracking, due, badge })) {
    expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(200);
  }

  return {
    raw: { kpis: kpis.body, summary: summary.body, today: today.body, tracking: tracking.body, due: due.body, badge: badge.body },
    surfaces: {
      kpiToday: kpis.body.dueFollowUps,
      kpiWeek: summary.body.kpis.week.dueFollowUps,
      kpiMonth: summary.body.kpis.month.dueFollowUps,
      todayTotal: today.body.followUps.total,
      todayOverdue: today.body.followUps.overdue,
      todayToday: today.body.followUps.today,
      todayRelanceItems: today.body.items.filter((item: any) => item.kind === 'relance').length,
      trackingCount: tracking.body.nextActions.count,
      trackingItems: tracking.body.nextActions.items.length,
      dueTotal: due.body.total,
      dueOverdue: due.body.overdue,
      dueToday: due.body.today,
      dueItems: due.body.items.length,
      badgeTotal: badge.body.total,
      badgeOverdue: badge.body.overdue,
      badgeToday: badge.body.today,
      definition: due.body.definition,
    },
  };
}

function expectAllSurfacesEqual(surfaces: Surfaces, expected: { total: number; overdue: number; today: number }) {
  expect(surfaces.kpiToday).toBe(expected.total);
  expect(surfaces.kpiWeek).toBe(expected.total);
  expect(surfaces.kpiMonth).toBe(expected.total);
  expect(surfaces.todayTotal).toBe(expected.total);
  expect(surfaces.todayOverdue).toBe(expected.overdue);
  expect(surfaces.todayToday).toBe(expected.today);
  expect(surfaces.todayRelanceItems).toBe(expected.total);
  expect(surfaces.trackingCount).toBe(expected.total);
  expect(surfaces.trackingItems).toBe(Math.min(expected.total, 5));
  expect(surfaces.dueTotal).toBe(expected.total);
  expect(surfaces.dueOverdue).toBe(expected.overdue);
  expect(surfaces.dueToday).toBe(expected.today);
  expect(surfaces.dueItems).toBe(Math.min(expected.total, 200));
  expect(surfaces.badgeTotal).toBe(expected.total);
  expect(surfaces.badgeOverdue).toBe(expected.overdue);
  expect(surfaces.badgeToday).toBe(expected.today);
  expect(surfaces.definition).toBe(FOLLOW_UP_DEFINITION);
}

beforeAll(async () => {
  // HORLOGE FIGÉE — source unique du déterminisme.
  //
  // Toute la suite raisonne en « aujourd'hui » (relances dues, en retard,
  // report à J+1). Avec l'heure réelle, un lancement après minuit Zurich
  // transformait `now - 1 h` en relance de la VEILLE : les buckets changeaient
  // et les assertions échouaient (5 échecs du 25/10/2026). PGlite est un WASM
  // qui lit `Date.now()` pour `now()` : figer Date fige donc AUSSI les bornes
  // SQL, et la suite ne peut plus basculer de jour en cours d'exécution.
  // 11:00 UTC = midi à Zurich (CET) : `now - 1 h` reste le même jour Zurich.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-25T11:00:00.000Z'));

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

  adminId = await insertUser('Admin Relances', 'admin-followups@test.ch', 'admin');
  agentAId = await insertUser('Agent A Relances', 'agent-a-followups@test.ch', 'agent');
  agentBId = await insertUser('Agent B Relances', 'agent-b-followups@test.ch', 'agent');

  overdueContact = await insertContact('En retard SA', agentAId);
  todayContact = await insertContact("Aujourd'hui SA", agentAId, { stage: 'interesse' });
  futureContact = await insertContact('Futur SA', agentAId);
  signedContact = await insertContact('Signé SA', agentAId, { stage: 'signe' });
  lostDealContact = await insertContact('Perdu SA', agentAId);
  rdvContact = await insertContact('RDV programmé SA', agentAId, { stage: 'rdv_programme' });
  archivedContact = await insertContact('Archivé SA', agentAId, { archivedAt: new Date() });
  newerCallContact = await insertContact('Rappelé depuis SA', agentAId);
  staleFollowUpContact = await insertContact('Dernier appel dû SA', agentAId);
  agentBContact = await insertContact('Prospect B', agentBId);

  const now = new Date();
  const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 3600 * 1000);
  const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 3600 * 1000);
  const fiveDaysAgo = new Date(now.getTime() - 5 * 24 * 3600 * 1000);
  const inThreeDays = new Date(now.getTime() + 3 * 24 * 3600 * 1000);

  // 1. En retard : la relance porte sur un appel d'il y a deux jours.
  overdueCallId = await insertCall({
    contactId: overdueContact, userId: agentAId,
    date: twoDaysAgo, nextStepAt: twoDaysAgo,
  });

  // 2. Aujourd'hui : due dès maintenant, donc due toute la journée.
  todayCallId = await insertCall({
    contactId: todayContact, userId: agentAId,
    date: now, nextStepAt: now,
  });

  // 3. Future : pas due avant trois jours.
  await insertCall({
    contactId: futureContact, userId: agentAId,
    date: now, nextStepAt: inThreeDays,
  });

  // 4. Signé : une relance due ne doit plus apparaître sur une affaire close.
  await insertCall({
    contactId: signedContact, userId: agentAId,
    date: now, nextStepAt: twoDaysAgo,
  });

  // 5. Affaire perdue : exclue par le statut de l'affaire, même si l'étape
  //    du prospect n'a pas été mise à jour.
  await insertCall({
    contactId: lostDealContact, userId: agentAId,
    date: now, nextStepAt: twoDaysAgo,
  });
  await db.insert(schema.deals).values({
    contactId: lostDealContact,
    amount: 1_000,
    status: 'perdu',
    assignedTo: agentAId,
  });

  // 5 bis. RDV déjà programmé : étape terminale pour la prospection, exclue
  //        de « Aujourd'hui » et de `calls/due` même avec une promesse due.
  await insertCall({
    contactId: rdvContact, userId: agentAId,
    date: now, nextStepAt: twoDaysAgo,
  });

  // 6. Archivé : hors population active.
  await insertCall({
    contactId: archivedContact, userId: agentAId,
    date: now, nextStepAt: twoDaysAgo,
  });

  // 7. Un appel plus récent SANS suite n'efface pas la promesse précédente :
  //    c'est le dernier appel PORTANT une date de relance qui fait foi.
  await insertCall({
    contactId: newerCallContact, userId: agentAId,
    date: threeDaysAgo, nextStepAt: twoDaysAgo,
  });
  await insertCall({
    contactId: newerCallContact, userId: agentAId,
    date: now, nextStepAt: null,
  });

  // 8. Deux promesses successives : la plus récente (par date) fait foi.
  supersededDueCallId = await insertCall({
    contactId: staleFollowUpContact, userId: agentAId,
    date: fiveDaysAgo, nextStepAt: fiveDaysAgo,
  });
  latestDueCallId = await insertCall({
    contactId: staleFollowUpContact, userId: agentAId,
    date: now, nextStepAt: new Date(now.getTime() - 3600 * 1000),
  });

  // 9. Un pair a sa propre relance : elle ne doit jamais entrer dans les
  //    surfaces d'A.
  await insertCall({
    contactId: agentBContact, userId: agentBId,
    date: now, nextStepAt: twoDaysAgo,
  });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-followups@test.ch');
  agentAToken = await login('agent-a-followups@test.ch');
  agentBToken = await login('agent-b-followups@test.ch');
}, 60_000);

afterAll(async () => {
  await pg?.close();
  vi.useRealTimers();
});

/* ------------------------------------------------------------------ *
 * 1. La définition unique, et l'égalité des surfaces
 * ------------------------------------------------------------------ */

describe('Relances — définition unique et égalité des surfaces', () => {
  it('le serveur documente la règle (fin de journée Zurich, affaire close exclue)', () => {
    expect(FOLLOW_UP_DEFINITION).toContain('fin de la journée');
    expect(FOLLOW_UP_DEFINITION).toContain('Europe/Zurich');
    expect(FOLLOW_UP_DEFINITION).toContain('dernier appel');
    expect(FOLLOW_UP_DEFINITION).toContain('signée');
    expect(FOLLOW_UP_DEFINITION).toContain('perdue');
  });

  it('KPI, /today, me.tracking, calls/due et badge donnent le MÊME nombre', async () => {
    const { surfaces } = await readSurfaces();

    expectAllSurfacesEqual(surfaces, { total: 4, overdue: 2, today: 2 });
  });

  it('la liste est ordonnée par échéance et porte prospect, étape et dernier appel', async () => {
    const res = await auth(request(app).get('/api/calls/due'));
    expect(res.status).toBe(200);

    const items = res.body.items as any[];
    expect(items).toHaveLength(4);

    // En retard d'abord, puis les relances du jour (la plus ancienne d'abord).
    // Aucun signé/perdu/archivé, aucune relance d'un pair.
    expect(items[0].contactId).toBe(overdueContact);
    expect(items[0].overdue).toBe(true);
    expect(items[0].dueToday).toBe(false);

    const contactIds = items.map((item) => item.contactId);
    expect(contactIds).not.toContain(signedContact);
    expect(contactIds).not.toContain(lostDealContact);
    // `rdv_programme` est une étape terminale : le rendez-vous obtenu est la
    // suite attendue, pas une relance à refaire.
    expect(contactIds).not.toContain(rdvContact);
    expect(contactIds).not.toContain(archivedContact);
    expect(contactIds).not.toContain(agentBContact);
    expect(contactIds).toContain(newerCallContact);
    expect(contactIds).toContain(staleFollowUpContact);

    // Deux promesses sur le même prospect : la plus récente est retenue.
    const staleItem = items.find((item) => item.contactId === staleFollowUpContact);
    expect(staleItem.id).toBe(latestDueCallId);
    expect(staleItem.id).not.toBe(supersededDueCallId);

    for (const item of items) {
      expect(item.callId).toBe(item.id);
      expect(item.stage).toBeTruthy();
      expect(item.lastCallAt).toBeTruthy();
      expect(item.businessName).toBeTruthy();
      expect(typeof item.overdue).toBe('boolean');
      expect(typeof item.dueToday).toBe('boolean');
    }
  });

  it('un admin ne voit que SES relances, pas celles de l’équipe', async () => {
    const { surfaces } = await readSurfaces(adminToken);
    expectAllSurfacesEqual(surfaces, { total: 0, overdue: 0, today: 0 });
  });
});

/* ------------------------------------------------------------------ *
 * 2. Report inline « demain » / « +3 j »
 * ------------------------------------------------------------------ */

describe('Relances — report inline', () => {
  it('reporte « demain » et réaligne TOUTES les surfaces', async () => {
    const before = await auth(request(app).get('/api/calls/due'));
    const item = before.body.items.find((row: any) => row.contactId === todayContact);
    expect(item).toBeDefined();

    const moved = await auth(
      request(app).post(`/api/calls/follow-ups/${item.id}/postpone`).send({ days: 1 }),
    );
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.days).toBe(1);

    const endOfToday = await endOfTodayUtcNaive();
    expect(new Date(moved.body.nextStepAt).getTime()).toBeGreaterThan(endOfToday.getTime());

    const { surfaces } = await readSurfaces();
    // Aujourd'hui : 2 -> 1 ; le total 4 -> 3 ; l'en-retard reste 2.
    expectAllSurfacesEqual(surfaces, { total: 3, overdue: 2, today: 1 });
  });

  it('reporte « +3 j » et retire la relance de la population due', async () => {
    const before = await auth(request(app).get('/api/calls/due'));
    const item = before.body.items.find((row: any) => row.contactId === overdueContact);
    expect(item).toBeDefined();

    const moved = await auth(
      request(app).post(`/api/calls/follow-ups/${item.id}/postpone`).send({ days: 3 }),
    );
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);

    const { surfaces } = await readSurfaces();
    expectAllSurfacesEqual(surfaces, { total: 2, overdue: 1, today: 1 });

    const after = await auth(request(app).get('/api/calls/due'));
    expect(after.body.items.map((row: any) => row.contactId)).not.toContain(overdueContact);
  });

  it('reporte une promesse même si un appel plus récent n’a pas programmé de suite', async () => {
    const before = await auth(request(app).get('/api/calls/due'));
    const item = before.body.items.find((row: any) => row.contactId === newerCallContact);
    expect(item).toBeDefined();

    const moved = await auth(
      request(app).post(`/api/calls/follow-ups/${item.id}/postpone`).send({ days: 1 }),
    );
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);

    const { surfaces } = await readSurfaces();
    expectAllSurfacesEqual(surfaces, { total: 1, overdue: 0, today: 1 });
  });

  it('refuse un report sur un appel qui n’est plus le dernier du prospect (409)', async () => {
    const res = await auth(
      request(app).post(`/api/calls/follow-ups/${supersededDueCallId}/postpone`).send({ days: 1 }),
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('stale_follow_up');
  });

  it('refuse le report d’une relance d’un pair (404) et les jours invalides (400)', async () => {
    const foreign = await auth(
      request(app).post(`/api/calls/follow-ups/${todayCallId}/postpone`).send({ days: 1 }),
      agentBToken,
    );
    expect(foreign.status).toBe(404);
    expect(foreign.body).not.toHaveProperty('nextStepAt');

    for (const days of [0, -1, 31, 1.5, '2']) {
      const res = await auth(
        request(app).post(`/api/calls/follow-ups/${overdueCallId}/postpone`).send({ days }),
      );
      expect(res.status, `days=${days}`).toBe(400);
    }
  });
});

/* ------------------------------------------------------------------ *
 * 3. Worklist et bouton « Rappeler »
 * ------------------------------------------------------------------ */

const SUMMARY: FollowUpSummary = {
  definition: FOLLOW_UP_DEFINITION,
  total: 3,
  overdue: 1,
  today: 2,
  due: 3,
  items: [
    {
      id: 101,
      callId: 101,
      contactId: 11,
      lastCallAt: '2026-10-22T08:00:00.000Z',
      callDate: '2026-10-22T08:00:00.000Z',
      nextStep: 'Rappeler pour le devis',
      nextStepAt: '2026-10-22T08:00:00.000Z',
      businessName: 'Alpha SA',
      city: 'Lausanne',
      phone: '+41210000001',
      stage: 'contacte',
      overdue: true,
      dueToday: false,
    },
    {
      id: 102,
      callId: 102,
      contactId: 12,
      lastCallAt: '2026-10-23T08:00:00.000Z',
      callDate: '2026-10-23T08:00:00.000Z',
      nextStep: null,
      nextStepAt: '2026-10-23T09:00:00.000Z',
      businessName: 'Bravo SA',
      city: 'Genève',
      phone: null,
      stage: 'interesse',
      overdue: false,
      dueToday: true,
    },
  ],
};

function render(node: React.ReactElement) {
  return renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: ['/followups'] }, node),
  );
}

describe('Écran « Relances & suivi » — worklist et Rappeler', () => {
  it('« Rappeler » pointe vers le POSTE D’APPEL avec le contact, pas vers un formulaire', () => {
    expect(followUpCallHref({ contactId: 11 })).toBe('/phoning?contact=11');

    const html = render(
      React.createElement(FollowUpsWorklist, { summary: SUMMARY, onPostpone: () => undefined }),
    );

    expect(html).toContain('Rappeler');
    expect(html).toContain('href="/phoning?contact=11"');
    expect(html).toContain('href="/phoning?contact=12"');
    // Le composant ne monte AUCUN dialogue d'enregistrement d'appel.
    expect(html).not.toContain('Enregistrer un appel');
    expect(html).not.toContain('call-form-dialog');
  });

  it('affiche la définition, les compteurs serveur, l’étape et le report inline', () => {
    const html = render(
      React.createElement(FollowUpsWorklist, { summary: SUMMARY, onPostpone: () => undefined }),
    );

    expect(html).toContain('Toutes mes relances');
    expect(html).toContain(FOLLOW_UP_DEFINITION);
    expect(html).toContain('data-testid="followup-total"');
    expect(html).toContain('data-testid="followup-overdue"');
    expect(html).toContain('data-testid="followup-today"');
    expect(html).toContain('Contacté');
    expect(html).toContain('Intéressé');
    expect(html).toContain('Dernier appel');
    expect(html).toContain('En retard');
    // Report inline : les deux pas proposés, sans menu caché.
    expect(html).toContain('Demain');
    expect(html).toContain('+3 j');
    expect(html).toContain('data-testid="followup-row-101"');
  });

  it('la worklist est rendue AVANT le bloc statistiques', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/followups'] },
          React.createElement(FollowUpsPage),
        ),
      ),
    );

    const worklistIndex = html.indexOf('Toutes mes relances');
    const statsIndex = html.indexOf('Mes statistiques');
    expect(worklistIndex).toBeGreaterThanOrEqual(0);
    expect(statsIndex).toBeGreaterThanOrEqual(0);
    expect(worklistIndex).toBeLessThan(statsIndex);
  });
});
