import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * P2 — écran « Équipe en direct » (`AdminLivePage` + `/api/admin/teams/live`).
 *
 * Le harnais E2E du projet n'ouvre pas de navigateur : il exerce l'Express
 * réel contre PGlite, puis rend le composant de tableau en SSR avec la même
 * charge utile. Le test fige les deux moitiés du contrat :
 *   - le serveur renvoie l'appel en cours, le claim actif, la conversion et les
 *     relances dues, en admin seulement ;
 *   - le tableau affiche « Appel en cours », le prospect, le chronomètre live,
 *     le pourcentage de conversion et le compteur de relances.
 *
 * La fixture front est fournie par `api.teamsLive` MOCKÉ : aucun appel réseau
 * n'est fait par le rendu, exactement comme le fait la page après son fetch.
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

const liveFixture = vi.hoisted(() => {
  // Même instant que l'horloge figée de `beforeAll` : le fixture est construit
  // avant les hooks, donc `Date.now()` n'est pas encore simulé ici.
  const now = new Date('2026-10-25T11:00:00.000Z').getTime();
  return {
    generatedAt: new Date(now).toISOString(),
    members: [
      {
        userId: 42,
        name: 'Camille Terrain',
        email: 'camille@test.ch',
        status: 'actif' as const,
        lastActivityAt: new Date(now - 2 * 60_000).toISOString(),
        callsToday: 4,
        rdvToday: 2,
        conversionRate: 0.5,
        dealsOpen: 2,
        openAmount: 5_000,
        dealsSigned: 1,
        revenue: 12_000,
        overdue: 3,
        dueFollowUps: 3,
        presence: {
          status: 'online' as const,
          note: 'Terrain Lausanne',
          since: new Date(now - 10 * 60_000).toISOString(),
          updatedAt: new Date(now - 60_000).toISOString(),
          stale: false,
        },
        currentCall: {
          id: 99,
          state: 'in_call',
          contactId: 7,
          contactName: 'Appel En Cours SA',
          queueItemId: 3,
          campaignId: 1,
          campaignName: 'Campagne Live',
          startedAt: new Date(now - 85_000).toISOString(),
          connectedAt: new Date(now - 65_000).toISOString(),
          disposition: null,
        },
        currentQueue: null,
      },
    ],
  };
});

vi.mock('../../src/lib/api.js', () => ({
  api: {
    teamsLive: vi.fn(async () => liveFixture),
  },
}));

const PASSWORD = 'admin-live-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentToken = '';
let agent1Id = 0;
let agent2Id = 0;
let campaignId = 0;
let callContactId = 0;
let queueContactId = 0;
let queueItemId = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string, overrides: Record<string, unknown> = {}): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      ...overrides,
    })
    .returning();
  return row.id as number;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

beforeAll(async () => {
  // HORLOGE FIGÉE : `getTeamLive` compare `calls.date` (UTC naïf) à
  // `date_trunc('day', now())`, évalué dans le fuseau de session PGlite
  // (Etc/GMT-1). Entre 00:00 et 02:00 Zurich, les appels créés à `new Date()`
  // sortent du jour de la session : `callsToday` tombe à 0 et la conversion
  // aussi. Figer Date (PGlite lit Date.now() pour now()) rend l'e2e déterministe
  // sans modifier une seule assertion.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-25T11:00:00.000Z')); // midi à Zurich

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

  await insertUser('Admin Live', 'admin-live@test.ch', 'admin');
  agent1Id = await insertUser('Agent En Appel', 'agent1-live@test.ch', 'agent');
  agent2Id = await insertUser('Agent En File', 'agent2-live@test.ch', 'agent');

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne Live', status: 'active', updatedAt: new Date() })
    .returning();
  campaignId = campaign.id;

  callContactId = await insertContact('Appel En Cours SA', { assignedTo: agent1Id });
  queueContactId = await insertContact('File Active SARL', { assignedTo: agent2Id });
  const dueContact = await insertContact('Relance Oubliée SA', { assignedTo: agent2Id });

  await db.insert(schema.callSessions).values({
    contactId: callContactId,
    userId: agent1Id,
    campaignId,
    state: 'in_call',
    startedAt: new Date(Date.now() - 85_000),
    connectedAt: new Date(Date.now() - 65_000),
    updatedAt: new Date(),
  });

  // Claim actif : horloge de la BASE, comme `claimOnce` (cf. supervision).
  const [item] = await db
    .insert(schema.queueItems)
    .values({
      campaignId,
      contactId: queueContactId,
      assignedTo: agent2Id,
      status: 'claimed',
      claimedAt: sql`NOW() - interval '5 minutes'` as unknown as Date,
      claimExpiresAt: sql`NOW() + interval '10 minutes'` as unknown as Date,
      updatedAt: new Date(),
    })
    .returning();
  queueItemId = item.id;
  await db.insert(schema.queueClaims).values({
    queueItemId,
    userId: agent2Id,
    claimedAt: sql`NOW() - interval '5 minutes'` as unknown as Date,
    expiresAt: sql`NOW() + interval '10 minutes'` as unknown as Date,
  });

  await db.insert(schema.repPresence).values({
    userId: agent1Id,
    status: 'online',
    note: 'Terrain Lausanne',
    since: new Date(Date.now() - 10 * 60_000),
    updatedAt: new Date(Date.now() - 60_000),
  });

  const today = new Date();
  for (const result of ['rdv_obtenu', 'rdv_obtenu', 'pas_interesse', 'pas_interesse']) {
    await db.insert(schema.calls).values({
      contactId: callContactId,
      userId: agent1Id,
      userName: 'Agent En Appel',
      date: today,
      duration: 60,
      result,
    });
  }
  await db.insert(schema.calls).values({
    contactId: dueContact,
    userId: agent2Id,
    userName: 'Agent En File',
    date: new Date(Date.now() - 86_400_000),
    duration: 30,
    result: 'a_rappeler',
    nextStep: 'Rappeler le gérant',
    nextStepAt: new Date(Date.now() - 3_600_000),
  });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-live@test.ch');
  agentToken = await login('agent1-live@test.ch');
});

afterAll(async () => {
  await pg?.close();
  vi.useRealTimers();
});

describe('P2 admin live — contrat serveur', () => {
  it('expose l’appel en cours, le claim, la conversion et les relances', async () => {
    const res = await auth(request(app).get('/api/admin/teams/live'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const members = res.body.members as any[];
    const agent1 = members.find((member) => member.userId === agent1Id);
    const agent2 = members.find((member) => member.userId === agent2Id);
    expect(agent1).toBeTruthy();
    expect(agent2).toBeTruthy();

    expect(agent1.currentCall).toMatchObject({
      state: 'in_call',
      contactId: callContactId,
      contactName: 'Appel En Cours SA',
      campaignName: 'Campagne Live',
    });
    expect(typeof agent1.currentCall.connectedAt).toBe('string');
    expect(agent1.conversionRate).toBeCloseTo(0.5, 5);

    expect(agent2.currentQueue).toMatchObject({
      itemId: queueItemId,
      contactId: queueContactId,
      contactName: 'File Active SARL',
      campaignName: 'Campagne Live',
    });
    expect(agent2.dueFollowUps).toBe(1);
    expect(agent2.overdue).toBe(1);
    expect(typeof res.body.generatedAt).toBe('string');
  });

  it('refuse un agent (403)', async () => {
    const res = await auth(request(app).get('/api/admin/teams/live'), agentToken);
    expect(res.status).toBe(403);
  });
});

describe('P2 admin live — rendu du tableau (api.teamsLive mocké)', () => {
  it('affiche « Appel en cours », le prospect, le chrono, la conversion et les relances', async () => {
    const { api } = await import('../../src/lib/api.js');
    const snapshot = await api.teamsLive();
    expect(snapshot.members[0].currentCall?.contactName).toBe('Appel En Cours SA');

    const { TeamLiveTable } = await import('../../src/components/supervision/TeamLiveTable.js');
    const html = renderToStaticMarkup(
      React.createElement(TeamLiveTable as any, { members: snapshot.members }),
    );

    expect(html).toContain('Camille Terrain');
    expect(html).toContain('Appel en cours');
    expect(html).toContain('Appel En Cours SA');
    // 65 s de connexion au minimum : le chrono est dérivé de `connectedAt`,
    // jamais d'un compteur local. La durée exacte dépend du temps de montage
    // du harnais PGlite, d'où le seuil plutôt qu'une valeur figée.
    const timer = html.match(/data-testid="live-timer"[^>]*>([^<]+)</)?.[1];
    expect(timer).toMatch(/^\d{2}:\d{2}$/);
    const [minutes, seconds] = timer!.split(':').map(Number);
    expect(minutes * 60 + seconds).toBeGreaterThanOrEqual(65);
    expect(html).toContain('data-testid="conversion-42"');
    expect(html).toContain('50 %');
    expect(html).toMatch(/data-testid="due-followups-42"[^>]*>[\s\S]*?3/);
    expect(html).toContain('Terrain Lausanne');
    // Mobile et desktop sont rendus : aucune information réservée à un seul format.
    expect(html).toContain('data-testid="team-live-card-42"');
    expect(html).toContain('data-testid="team-live-row-42"');
  });

  it('expose un lien vers la vue agent en lecture seule dans les deux formats', async () => {
    const { api } = await import('../../src/lib/api.js');
    const snapshot = await api.teamsLive();

    const { TeamLiveTable } = await import('../../src/components/supervision/TeamLiveTable.js');
    const html = renderToStaticMarkup(
      React.createElement(TeamLiveTable as any, {
        members: snapshot.members,
        renderAction: (member: any) => (
          React.createElement('a', { href: `/admin/agents/${member.userId}` }, 'Voir en lecture seule')
        ),
      }),
    );

    // Une occurrence mobile + une occurrence desktop.
    expect(html.match(/\/admin\/agents\/42/g)).toHaveLength(2);
    expect(html).toContain('Voir en lecture seule');
  });
});

describe('VAGUE 2 — Supervision : équipe d’abord, communication en tiroir', () => {
  it('place la table d’équipe au-dessus du fil, des alertes et des demandes', async () => {
    const { SupervisionView, SupervisionHeader } = await import('../../src/pages/AdminLivePage.js');

    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(SupervisionView as any, {
          header: React.createElement(SupervisionHeader as any, {
            memberCount: 1,
            teamLoaded: true,
            teamError: null,
            connected: true,
            generatedAt: '2026-10-24T12:30:00.000Z',
            busy: false,
            onEvaluate: () => {},
            onOpenCommunication: () => {},
          }),
          team: React.createElement('div', { 'data-testid': 'team-marker' }, 'ÉQUIPE'),
          activity: React.createElement('div', { 'data-testid': 'activity-marker' }, 'FIL'),
          alerts: React.createElement('div', { 'data-testid': 'alerts-marker' }, 'ALERTES'),
          requests: React.createElement('div', { 'data-testid': 'requests-marker' }, 'DEMANDES'),
          communication: React.createElement('div', { 'data-testid': 'briefs-marker' }, 'BRIEFS'),
          communicationOpen: true,
          onCloseCommunication: () => {},
        }),
      ),
    );

    const team = html.indexOf('data-testid="supervision-team"');
    const activity = html.indexOf('data-testid="supervision-activity"');
    const alerts = html.indexOf('data-testid="supervision-alerts"');
    const requests = html.indexOf('data-testid="supervision-requests"');
    expect(team).toBeGreaterThan(-1);
    expect(team).toBeLessThan(activity);
    expect(activity).toBeLessThan(alerts);
    expect(alerts).toBeLessThan(requests);

    // Le composeur de briefs vit dans le dialogue « Communication », pas
    // entre l'équipe et les alertes.
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-label="Communication"');
    expect(html.indexOf('BRIEFS')).toBeGreaterThan(requests);
    expect(html).toContain('data-testid="communication-content"');
    // L'en-tête expose le déclencheur, et n'affiche plus de totaux concurrents.
    expect(html).toContain('Communication');
    expect(html).toContain('1 commercial en direct');
    expect(html).not.toContain('0 appel');
  });

  it('rend le prospect de l’appel en cours cliquable dans les deux formats', async () => {
    const { api } = await import('../../src/lib/api.js');
    const snapshot = await api.teamsLive();

    const { TeamLiveTable } = await import('../../src/components/supervision/TeamLiveTable.js');
    const html = renderToStaticMarkup(
      React.createElement(TeamLiveTable as any, {
        members: snapshot.members,
        renderContact: (contact: any) => (
          React.createElement(
            'a',
            { href: `/contacts/${contact.contactId}` },
            contact.contactName ?? `Prospect #${contact.contactId}`,
          )
        ),
      }),
    );

    // Une occurrence mobile + une occurrence desktop.
    expect(html.match(/href="\/contacts\/7"/g)).toHaveLength(2);
    expect(html).toContain('Appel En Cours SA');
  });

  it('garde TeamLiveTotals comme seule source des totaux', async () => {
    const { api } = await import('../../src/lib/api.js');
    const snapshot = await api.teamsLive();
    const { TeamLiveTotals } = await import('../../src/components/supervision/TeamLiveTable.js');

    const html = renderToStaticMarkup(
      React.createElement(TeamLiveTotals as any, { members: snapshot.members }),
    );
    expect(html).toContain('4 appels');
    expect(html).toContain('2 RDV');
  });
});
