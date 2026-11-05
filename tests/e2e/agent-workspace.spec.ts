import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgents } from '../helpers/training.js';

/**
 * P1.3 — parcours serveur du POSTE D'APPEL AGENT.
 *
 * Le harnais E2E du projet exerce l'application Express réelle contre PGlite
 * (pas de navigateur). Ce fichier fige donc exactement la suite d'appels que
 * l'écran `src/pages/phoning/AgentWorkspacePage.tsx` déclenche :
 *
 *   queue/next (claim atomique) → sessions/start → connect → end
 *   → queue suivante + KPI personnels.
 *
 * Il couvre aussi les états que l'interface doit savoir rendre : 204 (file
 * vide), 401 (non authentifié), 403 (admin hors file agent) et projection
 * agent sans champ interdit.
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

const PASSWORD = 'agent-workspace-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentToken = '';
let secondAgentToken = '';

let campaignId = 0;
let contactA = 0;
let contactB = 0;
let contactDnc = 0;
/** Fiche ASSIGNÉE à l'agent, hors de toute campagne : la fiche de portefeuille. */
let contactPortfolio = 0;
/** Identifiant de l'agent du poste (le portefeuille lui est assigné). */
let agentId = 0;

let claimedA: any = null;
let claimedB: any = null;
let sessionA: any = null;
let callAId = 0;

const auth = (req: request.Test, token = agentToken) => req.set('Authorization', `Bearer ${token}`);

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
      googleRating: 4.5,
      googleReviews: 30,
      stage: 'identifie',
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

  await insertUser('Admin Poste', 'admin-workspace@test.ch', 'admin');
  agentId = await insertUser('Agent Poste', 'agent-workspace@test.ch', 'agent');
  const agent2Id = await insertUser('Agent Deux Poste', 'agent2-workspace@test.ch', 'agent');
  // Gate de formation (V2 lot 2) : la N1 conditionne la prise de fiche et
  // le démarrage d'appel. Ces agents sont en activité : certification legacy.
  await certifyLegacyAgents(db, [agentId, agent2Id]);

  contactA = await insertContact('Menuiserie Poste Alpha', {
    phone: '+41210000001',
    notes: 'Demande un rappel en fin de journée.',
  });
  contactB = await insertContact('Plomberie Poste Beta', {
    phone: '+41210000002',
    city: 'Genève',
    activity: 'plomberie',
  });
  contactDnc = await insertContact('Menuiserie Opt-out', { dnc: 1 });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-workspace@test.ch');
  agentToken = await login('agent-workspace@test.ch');
  secondAgentToken = await login('agent2-workspace@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('P1.3 poste agent — file et claim', () => {
  it('refuse une requête non authentifiée (401)', async () => {
    const res = await request(app).get('/api/queue/next');
    expect(res.status).toBe(401);
  });

  it('autorise l’admin à interroger la file (C6, plus de 403 de rôle)', async () => {
    const res = await auth(request(app).get('/api/queue/next'), adminToken);
    // Aucune campagne n'existe encore : 204 « rien à prendre ». Ce qui compte
    // ici est l'absence de 403 de rôle — l'admin peut utiliser le cockpit.
    expect(res.status).toBe(204);
  });

  it('prépare une campagne et en file deux prospects éligibles', async () => {
    const created = await auth(request(app).post('/api/queue/campaigns'), adminToken).send({
      name: 'Campagne poste agent',
      priority: 5,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    campaignId = created.body.campaign.id;

    const activated = await auth(
      request(app).patch(`/api/queue/campaigns/${campaignId}`),
      adminToken,
    ).send({ status: 'active' });
    expect(activated.status).toBe(200);

    const enqueued = await auth(
      request(app).post(`/api/queue/campaigns/${campaignId}/contacts`),
      adminToken,
    ).send({ contactIds: [contactA, contactB, contactDnc] });
    expect(enqueued.status, JSON.stringify(enqueued.body)).toBe(201);

    // Le prospect DNC est écarté par le service, même s'il est demandé par id.
    expect(enqueued.body.added).toBe(2);
  });

  it('suspend réellement la distribution pendant une pause', async () => {
    const paused = await auth(request(app).post('/api/me/presence')).send({ status: 'pause' });
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);

    const suspended = await auth(request(app).get('/api/queue/next'));
    expect(suspended.status).toBe(204);
    expect(suspended.headers['x-queue-reason']).toBe('paused');

    const online = await auth(request(app).post('/api/me/presence')).send({ status: 'online' });
    expect(online.status, JSON.stringify(online.body)).toBe(200);
  });

  it('tire et claim une fiche, avec la projection agent', async () => {
    const res = await auth(request(app).get('/api/queue/next'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.item).toMatchObject({ campaignId, status: 'claimed' });
    expect(res.body.contact).toBeTruthy();
    expect(res.body.campaign.id).toBe(campaignId);
    expect(res.body.claim).toMatchObject({ queueItemId: res.body.item.id, releasedAt: null });
    expect(res.body.reasoning).toMatchObject({ source: 'queue' });
    expect(typeof res.body.reasoning.primary).toBe('string');
    expect(Array.isArray(res.body.reasoning.details)).toBe(true);

    claimedA = res.body;

    // Le poste n'a besoin que de ces champs. La projection stricte est
    // vérifiée plus bas sur `/queue/mine` et `/contacts/:id` (P1.5).
    expect(res.body.contact).toHaveProperty('phone');
    expect(res.body.contact).toHaveProperty('dnc');
    expect(res.body.contact).toHaveProperty('stage');
    expect(res.body.contact).toHaveProperty('notes');
  });

  it('liste le travail en cours de l’agent', async () => {
    const res = await auth(request(app).get('/api/queue/mine'));
    expect(res.status).toBe(200);
    expect(res.body.claims).toHaveLength(1);
    expect(res.body.claims[0].item.id).toBe(claimedA.item.id);
    expect(res.body.claims[0].contact.id).toBe(claimedA.contact.id);
    expect(res.body.claims[0].contact).not.toHaveProperty('source');
  });

  it('le second agent prend l’autre fiche, puis la file rend 204', async () => {
    const second = await auth(request(app).get('/api/queue/next'), secondAgentToken);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    claimedB = second.body;
    expect(claimedB.item.id).not.toBe(claimedA.item.id);

    const empty = await auth(request(app).get('/api/queue/next'));
    expect(empty.status).toBe(204);
    expect(empty.text).toBe('');
  });

  it('l’admin peut libérer la fiche du second agent, qui redevient tirable', async () => {
    const released = await auth(
      request(app).post(`/api/queue/${claimedB.item.id}/release`),
      adminToken,
    );
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    expect(released.body.ok).toBe(true);

    const again = await auth(request(app).get('/api/queue/next'));
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.item.id).toBe(claimedB.item.id);
    claimedB = again.body;
  });
});

describe('P1.3 poste agent — session d’appel et compte rendu', () => {
  it('démarre la session en dialing, de façon idempotente par clientRef', async () => {
    const clientRef = 'cockpit-e2e-session-a';

    const started = await auth(request(app).post('/api/calls/sessions/start')).send({
      queueItemId: claimedA.item.id,
      contactId: claimedA.contact.id,
      campaignId,
      clientRef,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body.session).toMatchObject({
      state: 'dialing',
      contactId: claimedA.contact.id,
      queueItemId: claimedA.item.id,
      campaignId,
      clientRef,
      durationSeconds: null,
    });
    expect(started.body.contact).toMatchObject({ id: claimedA.contact.id });
    sessionA = started.body.session;

    const replay = await auth(request(app).post('/api/calls/sessions/start')).send({
      queueItemId: claimedA.item.id,
      clientRef,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.session.id).toBe(sessionA.id);

    // Sans clientRef, une deuxième session active sur le même prospect est
    // refusée : le poste ne peut pas double-dialer.
    const duplicate = await auth(request(app).post('/api/calls/sessions/start')).send({
      queueItemId: claimedA.item.id,
    });
    expect(duplicate.status).toBe(409);
  });

  it('passe en in_call au décrochage', async () => {
    const res = await auth(request(app).post(`/api/calls/sessions/${sessionA.id}/connect`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.session.state).toBe('in_call');
    expect(res.body.session.connectedAt).toBeTruthy();
    sessionA = res.body.session;
  });

  it('refuse un compte rendu incomplet sans faire perdre la session', async () => {
    // V2 E2.4 — la décision de prochaine action est obligatoire ET elle est
    // vérifiée : une suite manquante ou une date manquante sont refusées,
    // et la session reste raccrochée.
    const noDecision = await auth(request(app).post(`/api/calls/sessions/${sessionA.id}/end`)).send({
      disposition: 'interesse',
    });
    expect(noDecision.status).toBe(400);
    expect(noDecision.body.code).toBe('next_step_mode_required');

    const noStep = await auth(request(app).post(`/api/calls/sessions/${sessionA.id}/end`)).send({
      disposition: 'interesse',
      nextStepMode: 'date',
      nextStepAt: '2030-01-15',
    });
    expect(noStep.status).toBe(400);
    expect(noStep.body.code).toBe('next_step_required');

    const noDate = await auth(request(app).post(`/api/calls/sessions/${sessionA.id}/end`)).send({
      disposition: 'a_rappeler',
      nextStepMode: 'date',
      nextStep: 'Rappeler le prospect',
    });
    expect(noDate.status).toBe(400);
    expect(noDate.body.code).toBe('next_step_at_required');

    const stillActive = await auth(request(app).get(`/api/calls/sessions/${sessionA.id}`));
    expect(stillActive.body.session.state).toBe('in_call');
  });

  it('enregistre un a_rappeler valide : durée serveur, appel et complétion de file', async () => {
    const res = await auth(request(app).post(`/api/calls/sessions/${sessionA.id}/end`)).send({
      disposition: 'a_rappeler',
      notes: 'Rappel demandé par le gérant.',
      nextStep: 'Rappeler le prospect',
      nextStepAt: '2030-01-15',
      nextStepMode: 'date',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.session.state).toBe('ended');
    expect(res.body.session.disposition).toBe('a_rappeler');
    expect(typeof res.body.session.durationSeconds).toBe('number');
    // Le client n'a jamais envoyé de durée : le serveur l'a calculée.
    expect(res.body.call.duration).toBe(res.body.session.durationSeconds);
    expect(res.body.call.result).toBe('a_rappeler');
    expect(res.body.queueCompleted).toBe(true);
    expect(res.body.replayed).toBe(false);
    callAId = res.body.call.id;

    const replay = await auth(request(app).post(`/api/calls/sessions/${sessionA.id}/end`)).send({
      disposition: 'a_rappeler',
      nextStep: 'Rappeler le prospect',
      nextStepAt: '2030-01-15',
      nextStepMode: 'date',
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.call.id).toBe(callAId);
  });

  it('termine une seconde session avec interesse + suite, sans date', async () => {
    const started = await auth(request(app).post('/api/calls/sessions/start')).send({
      queueItemId: claimedB.item.id,
      clientRef: 'cockpit-e2e-session-b',
    });
    expect(started.status, JSON.stringify(started.body)).toBe(201);

    await auth(request(app).post(`/api/calls/sessions/${started.body.session.id}/connect`));

    const ended = await auth(
      request(app).post(`/api/calls/sessions/${started.body.session.id}/end`),
    ).send({
      disposition: 'interesse',
      nextStep: 'Envoyer une proposition commerciale',
      // « Relancer plus tard » : pas de date, la cadence programme la relance.
      nextStepMode: 'later',
    });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body.session.durationSeconds).toBeGreaterThanOrEqual(0);
    expect(ended.body.queueCompleted).toBe(true);
    expect(ended.body.call.nextStep).toBe('Envoyer une proposition commerciale');
  });

  it('ne propose plus aucune fiche après completion (204)', async () => {
    const res = await auth(request(app).get('/api/queue/next'));
    expect(res.status).toBe(204);
  });
});

describe('P1.3 poste agent — KPI et confidentialité', () => {
  it('renvoie les KPI personnels attendus pour la période', async () => {
    const today = await auth(request(app).get('/api/me/kpis?period=today'));
    expect(today.status, JSON.stringify(today.body)).toBe(200);
    expect(today.body).toMatchObject({
      period: 'today',
      calls: 2,
      connected: 2,
      conversations: 2,
      rdv: 0,
      deals: 0,
    });
    expect(today.body.conversionRate).toBe(0);
    expect(today.body.avgDurationSeconds).toBeGreaterThanOrEqual(0);
    expect(typeof today.body.dueFollowUps).toBe('number');

    const week = await auth(request(app).get('/api/me/kpis?period=week'));
    expect(week.status).toBe(200);
    expect(week.body.period).toBe('week');
    expect(week.body.calls).toBe(2);

    const invalid = await auth(request(app).get('/api/me/kpis?period=trimestre'));
    expect(invalid.status).toBe(400);
  });

  it('sert aussi les trois périodes en un appel (en-tête du poste)', async () => {
    const res = await auth(request(app).get('/api/me/summary'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.kpis.today.period).toBe('today');
    expect(res.body.kpis.week.period).toBe('week');
    expect(res.body.kpis.month.period).toBe('month');
    expect(res.body.kpis.today.calls).toBe(2);
  });

  it('projette la fiche contact sans les champs réservés à l’admin', async () => {
    const res = await auth(request(app).get(`/api/contacts/${claimedA.contact.id}`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      id: claimedA.contact.id,
      businessName: claimedA.contact.businessName,
    });
    expect(res.body).toHaveProperty('phone');
    expect(res.body).toHaveProperty('dnc');
    expect(res.body).not.toHaveProperty('source');
    expect(res.body).not.toHaveProperty('placeId');
    expect(res.body).not.toHaveProperty('dealValue');
    expect(res.body).not.toHaveProperty('createdBy');
  });

  it('capture rapide : l’agent enrichit sa fiche et la réponse reste projetée', async () => {
    const contactId = claimedA.contact.id;
    const res = await auth(request(app).put(`/api/contacts/${contactId}`)).send({
      contactName: 'Claire Morel',
      email: 'claire.morel@menuiserie-poste.test',
      phone: '+41210000001',
      city: 'Lausanne',
      activity: 'menuiserie',
      hasSite: 'site_vetuste',
      siteUrl: 'https://menuiserie-poste.example',
      notes: 'Préfère être appelée le matin.',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      contactName: 'Claire Morel',
      email: 'claire.morel@menuiserie-poste.test',
      hasSite: 'site_vetuste',
      siteUrl: 'https://menuiserie-poste.example',
      notes: 'Préfère être appelée le matin.',
    });
    // Le cockpit reçoit exactement la projection agent, pas la ligne brute.
    expect(res.body).not.toHaveProperty('source');
    expect(res.body).not.toHaveProperty('dealValue');
    expect(res.body).not.toHaveProperty('createdBy');
  });

  it('enrichit la fiche avec des coordonnées secondaires sans écraser le principal', async () => {
    const contactId = claimedA.contact.id;
    const before = await auth(request(app).get(`/api/contacts/${contactId}`));
    const originalPhone = before.body.phone;

    const added = await auth(request(app).post(`/api/contacts/${contactId}/channels`)).send({
      kind: 'phone',
      value: '+41790000123',
      label: 'Responsable',
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.channels).toHaveLength(1);

    const channels = await auth(request(app).get(`/api/contacts/${contactId}/channels`));
    expect(channels.status).toBe(200);
    expect(channels.body.channels[0]).toMatchObject({ value: '+41790000123', label: 'Responsable' });

    const promoted = await auth(
      request(app).post(`/api/contacts/${contactId}/channels/${added.body.channel.id}/promote`),
    );
    expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
    expect(promoted.body.primary).toBe('+41790000123');
    expect(promoted.body.channels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: originalPhone, label: 'Ancien principal' }),
      ]),
    );

    const after = await auth(request(app).get(`/api/contacts/${contactId}`));
    expect(after.body.phone).toBe('+41790000123');
  });

  it('capture rapide : la note durable accepte des tags, séparés de la note d’appel', async () => {
    const res = await auth(
      request(app).post(`/api/contacts/${claimedA.contact.id}/notes`),
    ).send({ body: 'Mise à jour de la fiche', tags: ['#Décideur', 'matin'] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.tags).toEqual(['décideur', 'matin']);
    expect(res.body.body).toBe('Mise à jour de la fiche');
  });

  it('renvoie 404 (pas 403) pour la fiche d’un pair', async () => {
    const res = await auth(
      request(app).get(`/api/contacts/${claimedA.contact.id}`),
      secondAgentToken,
    );
    expect(res.status).toBe(404);
  });

  it('refuse à un agent de lire les KPI d’un pair', async () => {
    const me = await auth(request(app).get('/api/auth/me'));
    const otherId = me.body.id === 1 ? 2 : 1;
    const res = await auth(request(app).get(`/api/me/kpis?period=today&userId=${otherId}`));
    expect(res.status).toBe(403);
  });
});

/* ------------------------------------------------------------------ *
 * V2 E2.4 — la fiche de PORTEFEUILLE, de bout en bout
 * ------------------------------------------------------------------ */

describe('V2 E2.4 poste agent — fiche de portefeuille', () => {
  beforeAll(async () => {
    // La fiche est créée ICI, et non dans le `beforeAll` général : tant
    // qu'elle n'existe pas, la file rend bien 204 (aucune fiche à servir).
    contactPortfolio = await insertContact('Charpenterie Portefeuille', {
      phone: '+41210000003',
      assignedTo: agentId,
    });
  });

  it('sert la fiche assignée hors campagne, avec des identifiants synthétiques', async () => {
    const res = await auth(request(app).get(`/api/queue/next?contactId=${contactPortfolio}`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.source).toBe('portfolio');
    expect(res.body.item.id).toBe(0);
    expect(res.body.campaign.id).toBe(0);
    expect(res.body.claim.id).toBe(0);
    expect(res.body.contact.id).toBe(contactPortfolio);
    expect(res.body.reasoning).toMatchObject({ source: 'portfolio' });
  });

  it('démarre l’appel, enregistre la disposition et la relance', async () => {
    const started = await auth(request(app).post('/api/calls/sessions/start')).send({
      contactId: contactPortfolio,
      clientRef: 'cockpit-e2e-portefeuille',
    });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    // Aucun item de file, aucune campagne : la session est « nue », et c'est
    // le poste qui appelle SANS `queueItemId`.
    expect(started.body.session.queueItemId).toBeNull();
    expect(started.body.session.campaignId).toBeNull();
    const sessionId = started.body.session.id;

    const connected = await auth(request(app).post(`/api/calls/sessions/${sessionId}/connect`));
    expect(connected.status).toBe(200);

    const ended = await auth(request(app).post(`/api/calls/sessions/${sessionId}/end`)).send({
      disposition: 'interesse',
      notes: 'Demande une proposition.',
      nextStep: 'Envoyer une proposition commerciale',
      nextStepAt: '2030-02-03',
      nextStepMode: 'date',
    });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body.call.result).toBe('interesse');
    expect(ended.body.call.nextStep).toBe('Envoyer une proposition commerciale');
    expect(ended.body.call.nextStepAt).toBeTruthy();
    expect(ended.body.call.queueItemId).toBeNull();
  });

  it('compte dans les KPI personnels du jour', async () => {
    const today = await auth(request(app).get('/api/me/kpis?period=today'));
    expect(today.status, JSON.stringify(today.body)).toBe(200);
    // 2 appels de campagne + 1 appel de portefeuille.
    expect(today.body.calls).toBe(3);
    expect(today.body.conversations).toBe(3);
  });

  it('exclut du portefeuille une fiche déjà écartée par l’auto-skip', async () => {
    const noPhone = await insertContact('Portefeuille sans numéro', {
      assignedTo: agentId,
      phone: null,
    });

    const first = await auth(request(app).get('/api/queue/next'));
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.source).toBe('portfolio');
    expect(first.body.contact.id).toBe(noPhone);

    // Le cockpit ajoute l'id à `exclude` : la même fiche ne revient pas en boucle.
    const excluded = await auth(request(app).get(`/api/queue/next?exclude=${noPhone}`));
    expect(excluded.status).toBe(204);
  });
});
