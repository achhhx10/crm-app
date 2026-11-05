import { PGlite } from '@electric-sql/pglite';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgents } from '../helpers/training.js';
import { navigationForRole } from '../../src/lib/permissions';
import { agentRoutes } from '../../src/routes/agent';
import { adminRoutes } from '../../src/routes/admin';
import { routes as agentWorkspaceRoutes } from '../../src/routes/features/agent-workspace';

/**
 * LOT 0 — RECETTE D'ACCEPTATION (V2 Stabilisation V1.1)
 * ============================================================================
 *
 * Un seul fichier qui PROUVE les critères d'acceptation du lot 0, bout en bout,
 * sur l'application Express RÉELLE et une base PGlite (aucun accès réseau,
 * aucune base de production).
 *
 * Ce que les suites existantes NE prouvent pas déjà, et que ce fichier ajoute :
 *
 *  C1 — Un lead AFFECTÉ à un agent apparaît dans `/queue/next` (« Mon poste »)
 *       même SANS item de campagne actif, et les exclusions (DNC, sans
 *       téléphone, étape terminale) sont respectées.
 *       → `tests/queue/queue.service.test.ts` le prouve au niveau SERVICE ;
 *         ici on le prouve au niveau HTTP, sur la route que le cockpit appelle.
 *
 *  C2 — Prospects, Pipeline et Dashboard partagent le MÊME contrat de
 *       métriques, et le plafond de 50 cartes ne change pas les totaux.
 *       → `tests/metrics/metrics.test.ts` le prouve ; ici on rejoue le contrat
 *         complet sur un autre jeu de données (55 cartes + exclusions) et on
 *         verrouille l'égalité des totaux entre les trois écrans.
 *
 *  C3 — « Recharger la file » connaît la raison d'un 204 : `no_items`,
 *       `manual`, `quota_*`. Le motif `manual` n'était testé NI par le service
 *       NI par la route : c'est ici qu'il est figé, des deux côtés (en-tête
 *       `X-Queue-Reason` et lecture par le client front).
 *
 *  C4 — `/phoning?contact=<id>` ouvre le BON prospect (y compris un lead
 *       affecté hors campagne), et un contact inaccessible ne laisse FUITE
 *       aucune trace : la réponse est IDENTIQUE à celle d'un identifiant
 *       inexistant.
 *
 *  C5 — La navigation admin ne contient AUCUNE page d'action agent ;
 *       `/phoning` reste une route agent (`agentOnly`) mais accepte l'admin
 *       via `agentAllowAdmin` pour tester/superviser la file (C6) ;
 *       `/admin/agents/:id` est en LECTURE SEULE, AUDITÉ, et ne claim rien,
 *       n'appelle rien, ne déplace aucun portefeuille.
 *
 * Le harness n'ouvre aucun navigateur : le rendu React se fait en SSR
 * (`renderToStaticMarkup`), comme dans `tests/e2e/admin-live.spec.ts`.
 */

/* ------------------------------------------------------------------ *
 * Injection de la base PGlite dans le serveur (même motif que les
 * autres suites d'intégration).
 * ------------------------------------------------------------------ */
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

/* ------------------------------------------------------------------ *
 * Rendu de la garde de route : `useAuth` simulé et `Navigate` instrumenté.
 *
 * `Navigate` est remplacé par un marqueur qui porte la CIBLE de la
 * redirection : en SSR, un `<Navigate>` ne rend rien, la destination serait
 * donc invisible. Aucune modification du code applicatif n'est nécessaire.
 * ------------------------------------------------------------------ */
const authState = vi.hoisted(() => ({
  current: { status: 'authenticated', user: { id: 1, name: 'Admin', role: 'admin' } } as any,
}));

vi.mock('../../src/lib/auth', () => ({
  useAuth: () => authState.current,
  AuthProvider: ({ children }: any) => children,
}));

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { createElement } = await import('react');
  return {
    ...actual,
    Navigate: (props: any) =>
      createElement('span', {
        'data-testid': 'redirect',
        'data-to': String(props?.to ?? ''),
        'data-replace': props?.replace ? 'true' : 'false',
      }),
  };
});

const PASSWORD = 'lot0-acceptance-password';
/** Nombre de fiches dans la colonne « identifie » : dépasse le plafond de 50. */
const CAP_STAGE_COUNT = 55;

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
/** Agent A : un seul lead affected, sans item de campagne. */
let agentToken = '';
/** Agent B : le prospect d'un pair (doit rester inaccessible à A). */
let peerToken = '';
/** Agent C : 55 cartes + les exclusions (contrat de métriques). */
let metricsToken = '';
/** Agent D : aucun lead (file vide). */
let emptyToken = '';
/** Agent E : quota `max_concurrent = 0`. */
let quotaToken = '';
/** Agent F : supervisé en lecture seule (file + appel). */
let supervisedToken = '';
/** Agent G : uniquement des leads exclus (DNC, étape terminale). */
let exclusionToken = '';
/** Agent H : un seul lead SANS téléphone (divergence file / métriques). */
let noPhoneToken = '';

let adminId = 0;
let agentId = 0;
let peerId = 0;
let metricsId = 0;
let quotaId = 0;
let supervisedId = 0;
let exclusionId = 0;
let noPhoneId = 0;
let emptyId = 0;

let leadId = 0;
let leadDncId = 0;
let leadNoPhoneId = 0;
let leadTerminalId = 0;
let peerLeadId = 0;
let manualContactId = 0;
let supervisedContactId = 0;
let supervisedItemId = 0;
let manualCampaignId = 0;

/** Compteur de téléphone : valeurs déterministes, pas de `Math.random`. */
let phoneSeq = 0;

const auth = (req: request.Test, token = adminToken) =>
  req.set('Authorization', `Bearer ${token}`);

/** Un seul hachage pour tous les comptes : bcrypt est volontairement lent. */
let passwordHash = '';

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: passwordHash, role })
    .returning();
  return row.id as number;
}

async function insertContact(
  businessName: string,
  overrides: Record<string, unknown> = {},
): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      contactName: `Contact ${businessName}`,
      phone: `+4122000${String(phoneSeq++).padStart(5, '0')}`,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      stage: 'contacte',
      ...overrides,
    })
    .returning();
  return row.id as number;
}

/**
 * Insertion en lot des 55 fiches de la colonne « identifie ».
 *
 * Un INSERT multi-lignes : 55 allers-retours séparés feraient exploser le
 * délai du hook d'installation sur une base WASM.
 */
async function insertCapContacts(ownerId: number, count: number): Promise<void> {
  const values = Array.from({ length: count }, (_, index) => ({
    businessName: `C Identifie ${index + 1}`,
    contactName: `Contact C Identifie ${index + 1}`,
    phone: `+41221${String(index).padStart(7, '0')}`,
    city: 'Lausanne',
    activity: 'menuiserie',
    source: 'google_maps',
    stage: 'identifie',
    assignedTo: ownerId,
  }));
  await db.insert(schema.contacts).values(values);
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
      query: (text: string, params?: readonly unknown[]) =>
        pg.query(text, params === undefined ? undefined : [...params]) as never,
      exec: (text: string) => pg.exec(text),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  state.db = db;

  passwordHash = await hashPassword(PASSWORD);

  adminId = await insertUser('Admin Lot 0', 'admin-lot0@test.ch', 'admin');
  agentId = await insertUser('Agent Lot 0 A', 'agent-lot0-a@test.ch', 'agent');
  peerId = await insertUser('Agent Lot 0 B', 'agent-lot0-b@test.ch', 'agent');
  metricsId = await insertUser('Agent Lot 0 C', 'agent-lot0-c@test.ch', 'agent');
  emptyId = await insertUser('Agent Lot 0 D', 'agent-lot0-d@test.ch', 'agent');
  quotaId = await insertUser('Agent Lot 0 E', 'agent-lot0-e@test.ch', 'agent');
  supervisedId = await insertUser('Agent Lot 0 F', 'agent-lot0-f@test.ch', 'agent');
  exclusionId = await insertUser('Agent Lot 0 G', 'agent-lot0-g@test.ch', 'agent');
  noPhoneId = await insertUser('Agent Lot 0 H', 'agent-lot0-h@test.ch', 'agent');
  // Gate de formation (V2 lot 2) : la N1 conditionne la prise de fiche et
  // le démarrage d'appel. Ces agents sont des commerciaux en activité :
  // ils reçoivent la certification legacy (comme la migration 0013). Le
  // gate n'est JAMAIS affaibli pour un test.
  await certifyLegacyAgents(db, [
    agentId,
    peerId,
    metricsId,
    quotaId,
    supervisedId,
    exclusionId,
    noPhoneId,
    emptyId,
  ]);

  /* --- Agent A : un lead AFFECTÉ, sans item de campagne ---------------- */
  // Agent A ne porte QUE le lead Affected : le portefeuille est ainsi
  // déterministe (un seul lead éligible).
  leadId = await insertContact('Lead Affecté SA', { assignedTo: agentId });

  /* --- Agent G : uniquement des leads que la file doit EXCLURE --------- */
  leadDncId = await insertContact('Lead Affecté DNC SA', { assignedTo: exclusionId, dnc: 1 });
  leadTerminalId = await insertContact('Lead Affecté Signé SA', {
    assignedTo: exclusionId,
    stage: 'signe',
  });

  /* --- Agent H : un lead SANS téléphone (divergence voir plus bas) ------ */
  leadNoPhoneId = await insertContact('Lead Affecté Sans Téléphone SA', {
    assignedTo: noPhoneId,
    phone: null,
  });

  /* --- Agent B : le prospect d'un pair --------------------------------- */
  peerLeadId = await insertContact('Lead d’un Pair SA', { assignedTo: peerId });

  /* --- Agent C : 55 cartes + exclusions (contrat de métriques) ---------- */
  await insertCapContacts(metricsId, CAP_STAGE_COUNT);
  await insertContact('C Ouvert Joignable SA', { assignedTo: metricsId, stage: 'contacte' });
  await insertContact('C Signé Joignable SA', { assignedTo: metricsId, stage: 'signe' });
  await insertContact('C Ouvert DNC SA', { assignedTo: metricsId, stage: 'contacte', dnc: 1 });
  await insertContact('C Ouvert Sans Téléphone SA', { assignedTo: metricsId, phone: null });

  /* --- Contact d'une campagne en distribution MANUELLE ------------------ */
  manualContactId = await insertContact('Lead Distribution Manuelle SA');

  /* --- Agent F : supervisé (file + appel) ------------------------------- */
  supervisedContactId = await insertContact('Lead Supervisé SA', { assignedTo: supervisedId });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-lot0@test.ch');
  agentToken = await login('agent-lot0-a@test.ch');
  peerToken = await login('agent-lot0-b@test.ch');
  metricsToken = await login('agent-lot0-c@test.ch');
  emptyToken = await login('agent-lot0-d@test.ch');
  quotaToken = await login('agent-lot0-e@test.ch');
  supervisedToken = await login('agent-lot0-f@test.ch');
  exclusionToken = await login('agent-lot0-g@test.ch');
  noPhoneToken = await login('agent-lot0-h@test.ch');

  /* --- Campagne « distribution manuelle » -------------------------------- */
  const created = await auth(request(app).post('/api/queue/campaigns')).send({
    name: 'Campagne Manuelle Lot 0',
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  manualCampaignId = created.body.campaign.id;

  const activated = await auth(
    request(app).patch(`/api/queue/campaigns/${manualCampaignId}`),
  ).send({ status: 'active' });
  expect(activated.status, JSON.stringify(activated.body)).toBe(200);

  const added = await auth(
    request(app).post(`/api/queue/campaigns/${manualCampaignId}/contacts`),
  ).send({ contactIds: [manualContactId] });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  expect(added.body.added).toBe(1);

  const rule = await auth(
    request(app).put(`/api/queue/campaigns/${manualCampaignId}/rules`),
  ).send({ strategy: 'manual', enabled: true });
  expect(rule.status, JSON.stringify(rule.body)).toBe(200);
  expect(rule.body.rule.strategy).toBe('manual');

  /* --- Campagne + item CLAIMÉ pour l'agent supervisé -------------------- */
  const supervisedCampaign = await auth(request(app).post('/api/queue/campaigns')).send({
    name: 'Campagne Supervisée Lot 0',
  });
  expect(supervisedCampaign.status, JSON.stringify(supervisedCampaign.body)).toBe(201);
  const supervisedCampaignId = supervisedCampaign.body.campaign.id;
  await auth(request(app).patch(`/api/queue/campaigns/${supervisedCampaignId}`)).send({
    status: 'active',
  });
  const supervisedAdded = await auth(
    request(app).post(`/api/queue/campaigns/${supervisedCampaignId}/contacts`),
  ).send({ contactIds: [supervisedContactId] });
  expect(supervisedAdded.status, JSON.stringify(supervisedAdded.body)).toBe(201);

  // L'item existe déjà (créé par l'API, statut `pending`) : on le passe en
  // `claimed` comme le fait `claimOnce`, puis on ouvre le claim correspondant.
  const [item] = await db
    .update(schema.queueItems)
    .set({
      status: 'claimed',
      assignedTo: supervisedId,
      // Horloge de la BASE : une Date JS sérialisée peut être décalée par le
      // fuseau du processus (cf. tests/api/admin-agent-workspace.test.ts).
      claimedAt: sql`NOW() - interval '1 minute'` as unknown as Date,
      claimExpiresAt: sql`NOW() + interval '10 minutes'` as unknown as Date,
      updatedAt: new Date(),
    })
    .where(eq(schema.queueItems.contactId, supervisedContactId))
    .returning();
  supervisedItemId = item.id;

  await db.insert(schema.queueClaims).values({
    queueItemId: supervisedItemId,
    userId: supervisedId,
    claimedAt: sql`NOW() - interval '1 minute'` as unknown as Date,
    expiresAt: sql`NOW() + interval '10 minutes'` as unknown as Date,
  });

  await db.insert(schema.calls).values({
    contactId: supervisedContactId,
    userId: supervisedId,
    userName: 'Agent Lot 0 F',
    campaignId: supervisedCampaignId,
    date: new Date(),
    duration: 95,
    result: 'rdv_obtenu',
  });
});

afterAll(async () => {
  await pg?.close();
});

/* ================================================================== *
 * C1 — LE LEAD AFFECTÉ APPARAÎT DANS « MON POSTE »
 * ================================================================== */
describe('Lot 0 — C1 : un lead affecté sans item de campagne sert dans /queue/next', () => {
  it('sert le lead affecté (source=portfolio) alors qu’aucune campagne ne le vise', async () => {
    const res = await auth(request(app).get('/api/queue/next'), agentToken);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.source).toBe('portfolio');
    expect(res.body.contact.id).toBe(leadId);
    expect(res.body.contact.businessName).toBe('Lead Affecté SA');
    // Identifiants synthétiques : aucun item de campagne n'existe pour ce lead.
    expect(res.body.item.id).toBe(0);
    expect(res.body.campaign.id).toBe(0);
    expect(res.body.claim.id).toBe(0);
  });

  it('n’exclut pas le lead affecté pour une simple raison de campagne', async () => {
    // Le contact du lead n'est dans AUCUNE ligne `queue_items` : la visibilité
    // vient bien de `contacts.assigned_to`, pas d'une réservation de campagne.
    const rows = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.contactId, leadId));
    expect(rows).toHaveLength(0);

    const [contact] = await db
      .select()
      .from(schema.contacts)
      .where(eq(schema.contacts.id, leadId))
      .limit(1);
    expect(contact.assignedTo).toBe(agentId);
  });

  it('exclut DNC et étape terminale du portefeuille', async () => {
    // Agent G ne porte qu'un lead DNC et un lead signé : aucun n'est
    // actionnable, la file est donc VIDE (et non « le mauvais lead »).
    const res = await auth(request(app).get('/api/queue/next'), exclusionToken);
    expect(res.status).toBe(204);
    expect(res.headers['x-queue-reason']).toBe('no_items');
    expect(res.text).toBe('');
  });

  it('DIVERGENCE CONSCIENTE : le portefeuille de la FILE ne filtre pas le téléphone', async () => {
    // Le CONTRAT DE MÉTRIQUES (`server/services/metrics.ts`) définit le
    // portefeuille actionnable comme « actif, non DNC, AVEC téléphone » :
    // une fiche sans numéro « ne peut pas être appelée ».
    //
    // Le portefeuille de la FILE (`server/services/queue.ts`,
    // `claimPortfolioLead`) applique DNC / archivé / fusionné / étape
    // terminale / déjà appelé aujourd'hui / claim d'un pair — mais PAS le
    // filtre téléphone. Un agent peut donc recevoir dans « Mon poste » une
    // fiche que la page Prospects ne lui affiche pas.
    //
    // Ce test ne fige pas un arbitrage : il rend la divergence VISIBLE, pour
    // qu'elle soit tranchée (le lot 0 ne doit pas changer ce comportement
    // sans décision explicite).
    const metrics = await auth(request(app).get('/api/metrics/contacts'), noPhoneToken);
    expect(metrics.status, JSON.stringify(metrics.body)).toBe(200);
    expect(metrics.body.totals.portfolio).toBe(0); // invisible dans Prospects
    expect(metrics.body.totals.missingPhone).toBe(1);

    const res = await auth(request(app).get('/api/queue/next'), noPhoneToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.source).toBe('portfolio');
    expect(res.body.contact.id).toBe(leadNoPhoneId);
  });
});

/* ================================================================== *
 * C2 — UN CONTRAT DE MÉTRIQUES UNIQUE
 * ================================================================== */
describe('Lot 0 — C2 : Prospects, Pipeline et Dashboard partagent le même contrat', () => {
  it('donne le même total partout, sans le plafond de cartes', async () => {
    const headers = { Authorization: `Bearer ${metricsToken}` };

    const [metrics, list, pipeline, summary, funnel, dashboardPipeline] = await Promise.all([
      request(app).get('/api/metrics/contacts').set(headers),
      request(app).get('/api/contacts?limit=1&reach=true&dnc=exclude&archived=exclude').set(headers),
      request(app).get('/api/contacts/pipeline').set(headers),
      request(app).get('/api/dashboard/summary').set(headers),
      request(app).get('/api/dashboard/funnel').set(headers),
      request(app).get('/api/dashboard/pipeline').set(headers),
    ]);

    for (const res of [metrics, list, pipeline, summary, funnel, dashboardPipeline]) {
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }

    const totals = metrics.body.totals;
    // 55 « identifie » + 1 « contacte » + 1 « signe » = 57 actionnables.
    expect(totals.portfolio).toBe(57);
    // Le pipeline ouvert exclut l'étape terminale.
    expect(totals.pipeline).toBe(56);

    expect(list.body.total).toBe(totals.portfolio);
    expect(pipeline.body.total).toBe(totals.pipeline);
    expect(summary.body.contacts.total).toBe(totals.portfolio);
    expect(funnel.body.steps[0].value).toBe(totals.portfolio);
    expect(dashboardPipeline.body.metrics.totals.portfolio).toBe(totals.portfolio);
  });

  it('ne laisse pas le plafond de 50 cartes modifier les totaux', async () => {
    const res = await auth(request(app).get('/api/contacts/pipeline'), metricsToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(res.body.cardLimit).toBe(50);
    const identifie = res.body.buckets.identifie;
    expect(identifie.total).toBe(CAP_STAGE_COUNT);
    expect(identifie.cards).toHaveLength(50);

    const cardsLoaded = Object.values(res.body.buckets as Record<string, { cards: any[] }>)
      .reduce((sum, bucket) => sum + bucket.cards.length, 0);
    // Le total affiché n'est PAS déduit du nombre de cartes rendues.
    expect(cardsLoaded).toBeLessThan(res.body.total);
    expect(res.body.total).toBe(res.body.metrics.totals.pipeline);
  });

  it('ventile explicitement terminal, DNC et téléphone manquant', async () => {
    const res = await auth(request(app).get('/api/metrics/contacts'), metricsToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const m = res.body;

    expect(m.totals.terminal).toBe(1);
    expect(m.totals.hiddenTerminal).toBe(1);
    expect(m.totals.dnc).toBe(1);
    expect(m.totals.missingPhone).toBe(1);

    // Partition exacte de `active - pipeline` : terminal > DNC > téléphone.
    expect(m.exclusions.open).toEqual({ terminal: 1, dnc: 1, missingPhone: 1 });
    expect(m.exclusions.total).toBe(m.totals.active - m.totals.pipeline);
    expect(m.exclusions.activeMinusPipeline).toBe(3);
  });

  it('respecte le périmètre : un agent ne voit pas la file partagée ni un pair', async () => {
    const [mine, admin] = await Promise.all([
      auth(request(app).get('/api/metrics/contacts'), metricsToken),
      auth(request(app).get('/api/metrics/contacts'), adminToken),
    ]);

    expect(mine.body.scope).toEqual({ kind: 'agent', userId: metricsId });
    expect(admin.body.scope).toEqual({ kind: 'admin', userId: adminId });
    expect(admin.body.totals.all).toBeGreaterThan(mine.body.totals.all);
    // L'admin voit les prospects d'un agent ; l'agent ne voit que les siens.
    expect(admin.body.totals.all - mine.body.totals.all).toBeGreaterThan(0);
  });
});

/* ================================================================== *
 * C3 — « RECHARGER LA FILE » CONNAÎT LA RAISON
 * ================================================================== */
describe('Lot 0 — C3 : le motif du 204 est explicite (no_items / manual / quota)', () => {
  it('renvoie `no_items` quand la file et le portefeuille sont vides', async () => {
    const res = await auth(request(app).get('/api/queue/next'), emptyToken);
    expect(res.status).toBe(204);
    expect(res.headers['x-queue-reason']).toBe('no_items');
    expect(res.text).toBe('');
  });

  it('renvoie `manual` quand la campagne attend une affectation explicite', async () => {
    const res = await auth(
      request(app).get('/api/queue/next').query({ campaignId: manualCampaignId }),
      emptyToken,
    );
    expect(res.status).toBe(204);
    expect(res.headers['x-queue-reason']).toBe('manual');
    expect(res.text).toBe('');
  });

  it('renvoie `quota_concurrent` et arrête même le portefeuille', async () => {
    // Un quota à 0 bloque le tirage ET le portefeuille : le plafond ne se
    // contourne pas en puisant dans les contacts affectés.
    const quota = await auth(request(app).put(`/api/queue/quotas/${quotaId}`)).send({
      maxConcurrent: 0,
    });
    expect(quota.status, JSON.stringify(quota.body)).toBe(200);
    expect(quota.body.quota.maxConcurrent).toBe(0);

    const res = await auth(request(app).get('/api/queue/next'), quotaToken);
    expect(res.status).toBe(204);
    expect(res.headers['x-queue-reason']).toBe('quota_concurrent');

    const removed = await auth(request(app).delete(`/api/queue/quotas/${quota.body.quota.id}`));
    expect(removed.status).toBe(200);
  });

  it('le client front lit le motif du 204 (X-Queue-Reason)', async () => {
    const { api } = await import('../../src/lib/api.js');
    const originalFetch = globalThis.fetch;
    try {
      for (const reason of ['no_items', 'manual', 'quota_concurrent', 'quota_daily_calls']) {
        globalThis.fetch = (async () =>
          new Response(null, {
            status: 204,
            headers: { 'X-Queue-Reason': reason },
          })) as any;

        const outcome = await api.queue.nextDetailed();
        expect(outcome.result).toBeNull();
        expect(outcome.reason).toBe(reason);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

/* ================================================================== *
 * C4 — LE DEEP LINK /phoning?contact=<id>
 * ================================================================== */
describe('Lot 0 — C4 : /phoning?contact=<id> ouvre le bon prospect', () => {
  it('ouvre le lead affecté hors campagne (portefeuille)', async () => {
    const res = await auth(
      request(app).get('/api/queue/next').query({ contactId: leadId }),
      agentToken,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.source).toBe('portfolio');
    expect(res.body.contact.id).toBe(leadId);
  });

  it('ne laisse FUITER ni l’existence ni le contenu d’un contact inaccessible', async () => {
    // Le prospect d'un pair : 204 « no_items », corps vide.
    const peer = await auth(
      request(app).get('/api/queue/next').query({ contactId: peerLeadId }),
      agentToken,
    );
    expect(peer.status).toBe(204);
    expect(peer.headers['x-queue-reason']).toBe('no_items');
    expect(peer.text).toBe('');

    // Un identifiant INEXISTANT : réponse IDENTIQUE. Pas d'oracle d'existence.
    const ghost = await auth(
      request(app).get('/api/queue/next').query({ contactId: 999_999 }),
      agentToken,
    );
    expect(ghost.status).toBe(204);
    expect(ghost.headers['x-queue-reason']).toBe('no_items');
    expect(ghost.text).toBe('');

    // Le repli du front (`GET /contacts/:id`) applique le contrôle d'accès :
    // 404, jamais 403, et jamais de donnée du pair.
    const fallback = await auth(request(app).get(`/api/contacts/${peerLeadId}`), agentToken);
    expect(fallback.status).toBe(404);
    expect(JSON.stringify(fallback.body)).not.toContain('Lead d’un Pair');

    // Témoin positif : le PAIR accède à SON propre prospect. Le 404 ci-dessus
    // vient donc bien de la propriété, pas d'une route cassée.
    const owner = await auth(request(app).get(`/api/contacts/${peerLeadId}`), peerToken);
    expect(owner.status, JSON.stringify(owner.body)).toBe(200);
    expect(owner.body.businessName).toBe('Lead d’un Pair SA');
  });

  it('refuse un identifiant invalide (400) sans consulter la base', async () => {
    const res = await auth(
      request(app).get('/api/queue/next').query({ contactId: 'abc' }),
      agentToken,
    );
    expect(res.status).toBe(400);
  });
});

/* ================================================================== *
 * C5 — ADMINISTRATION EN LECTURE SEULE
 * ================================================================== */
describe('Lot 0 — C5 : l’admin n’a pas d’action agent, la supervision est auditée', () => {
  it('la navigation admin ne contient aucune page d’action agent', () => {
    const adminNav = navigationForRole({ role: 'admin' });
    const agentNav = navigationForRole({ role: 'agent' });

    const paths = (entries: typeof adminNav) => entries.map((entry) => entry.to.split('?')[0]);
    for (const actionPath of ['/phoning', '/followups']) {
      expect(paths(adminNav)).not.toContain(actionPath);
    }
    // V2.3 D04 : `/today` est aussi une page ADMIN, mais c'est « Ma journée »
    // personnelle de l'admin, distincte du tableau de bord global. Ce n'est pas
    // une action agent (pas de file d'appels, pas de relances).
    expect(paths(adminNav)).toContain('/today');
    // Le poste d'appel reste une page AGENT : l'entrée n'a pas été supprimée
    // pour tout le monde, elle a été retirée à l'admin.
    expect(paths(agentNav)).toContain('/phoning');
    // La supervision est bien une entrée admin.
    expect(paths(adminNav)).toContain('/admin/live');
  });

  it('la matrice de routes marque /phoning « agent » (accès admin C6) et /admin/agents/:id « admin »', () => {
    const all = [...agentRoutes, ...adminRoutes, ...agentWorkspaceRoutes];
    const phoning = all.find((route) => route.path === '/phoning');
    expect(phoning?.agentOnly).toBe(true);
    // C6 : la garde reste agentOnly, mais le cockpit accepte aussi l'admin
    // (test/supervision). `/training` n'a PAS ce modificateur.
    expect(phoning?.agentAllowAdmin).toBe(true);
    expect(phoning?.admin).toBeFalsy();

    const agentView = all.find((route) => route.path === '/admin/agents/:id');
    expect(agentView?.admin).toBe(true);
    expect(agentView?.agentOnly).toBeFalsy();
  });

  it('AgentRoute sans allowAdmin refuse toujours l’admin (autres routes agentOnly)', async () => {
    authState.current = { status: 'authenticated', user: { id: 1, name: 'Admin', role: 'admin' } };
    const { AgentRoute } = await import('../../src/routes/guards');
    const { MemoryRouter } = await import('react-router-dom');

    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter as any,
        { initialEntries: ['/phoning'] },
        React.createElement(
          AgentRoute as any,
          null,
          React.createElement('p', null, 'cockpit agent'),
        ),
      ),
    );

    expect(html).toContain('data-to="/admin/live"');
    expect(html).not.toContain('cockpit agent');
  });

  it('AgentRoute allowAdmin ouvre le cockpit à l’admin (C6)', async () => {
    authState.current = { status: 'authenticated', user: { id: 1, name: 'Admin', role: 'admin' } };
    const { AgentRoute } = await import('../../src/routes/guards');
    const { MemoryRouter } = await import('react-router-dom');

    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter as any,
        { initialEntries: ['/phoning'] },
        React.createElement(
          AgentRoute as any,
          { allowAdmin: true },
          React.createElement('p', null, 'cockpit agent'),
        ),
      ),
    );

    expect(html).toContain('cockpit agent');
    expect(html).not.toContain('data-testid="redirect"');
  });

  it('un agent, lui, ouvre le cockpit', async () => {
    authState.current = { status: 'authenticated', user: { id: 2, name: 'Agent', role: 'agent' } };
    const { AgentRoute } = await import('../../src/routes/guards');
    const { MemoryRouter } = await import('react-router-dom');

    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter as any,
        { initialEntries: ['/phoning'] },
        React.createElement(
          AgentRoute as any,
          null,
          React.createElement('p', null, 'cockpit agent'),
        ),
      ),
    );

    expect(html).toContain('cockpit agent');
    expect(html).not.toContain('data-testid="redirect"');
  });

  it('la vue lecture seule n’écrit QU’UNE ligne d’audit (ni claim, ni appel, ni ownership)', async () => {
    const before = {
      items: await db.select().from(schema.queueItems),
      claims: await db.select().from(schema.queueClaims),
      calls: await db.select().from(schema.calls),
      contacts: await db.select().from(schema.contacts),
      events: await db.select().from(schema.activityEvents),
      audit: await db.select().from(schema.auditLog),
    };

    const res = await auth(request(app).get(`/api/admin/agents/${supervisedId}/workspace`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.readOnly).toBe(true);
    expect(res.body.agent).toMatchObject({ id: supervisedId, role: 'agent' });

    const after = {
      items: await db.select().from(schema.queueItems),
      claims: await db.select().from(schema.queueClaims),
      calls: await db.select().from(schema.calls),
      contacts: await db.select().from(schema.contacts),
      events: await db.select().from(schema.activityEvents),
      audit: await db.select().from(schema.auditLog),
    };

    // Aucun claim consommé ou libéré, aucun appel créé, aucun portefeuille
    // déplacé, aucun événement d'activité (donc aucun KPI pollué).
    expect(after.items.map((item: any) => [item.id, item.status, item.assignedTo])).toEqual(
      before.items.map((item: any) => [item.id, item.status, item.assignedTo]),
    );
    expect(after.claims.map((claim: any) => [claim.id, claim.releasedAt])).toEqual(
      before.claims.map((claim: any) => [claim.id, claim.releasedAt]),
    );
    expect(after.calls.length).toBe(before.calls.length);
    expect(after.contacts.map((contact: any) => [contact.id, contact.assignedTo])).toEqual(
      before.contacts.map((contact: any) => [contact.id, contact.assignedTo]),
    );
    expect(after.events.length).toBe(before.events.length);

    // La SEULE écriture est la ligne d'audit de la consultation.
    expect(after.audit.length).toBe(before.audit.length + 1);
    const written = after.audit[after.audit.length - 1];
    expect(written).toMatchObject({
      entity: 'agent_workspace',
      entityId: supervisedId,
      action: 'view_readonly',
      actorUserId: adminId,
    });
  });

  it('la supervision reste en lecture seule et ne vole pas la fiche supervisée', async () => {
    // C6 — l'admin peut utiliser le cockpit de phoning, mais il ne prend pas
    // une fiche DÉJÀ tenue par l'agent supervisé : le service applique les
    // mêmes règles de claim qu'à un agent (claim actif non volable).
    const claim = await auth(request(app).post(`/api/queue/${supervisedItemId}/claim`));
    expect(claim.status, JSON.stringify(claim.body)).toBe(409);
    expect(claim.body.reason).toBe('not_available');

    // La ressource de supervision est en lecture seule : aucune méthode
    // d'écriture n'est montée sur ce chemin.
    const post = await auth(request(app).post(`/api/admin/agents/${supervisedId}/workspace`));
    expect(post.status).toBe(404);

    const put = await auth(request(app).put(`/api/admin/agents/${supervisedId}/workspace`)).send({});
    expect(put.status).toBe(404);

    // Un agent ne peut pas non plus lire la supervision d'un pair.
    const asAgent = await auth(
      request(app).get(`/api/admin/agents/${supervisedId}/workspace`),
      supervisedToken,
    );
    expect(asAgent.status).toBe(403);
  });

  it('l’agent supervisé reste seul propriétaire de son portfolio', async () => {
    const [contact] = await db
      .select()
      .from(schema.contacts)
      .where(eq(schema.contacts.id, supervisedContactId))
      .limit(1);
    expect(contact.assignedTo).toBe(supervisedId);

    const [item] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, supervisedItemId))
      .limit(1);
    expect(item.assignedTo).toBe(supervisedId);
    expect(item.status).toBe('claimed');
  });
});

/* ================================================================== *
 * GARDES TRANSVERSES — les exclusions du lot 0 ne doivent pas
 * contredire le contrat de propriété.
 * ================================================================== */
describe('Lot 0 — cohérence du contrat de propriété', () => {
  it('le contact du portefeuille reste possédé par son agent après le tirage', async () => {
    const [contact] = await db
      .select()
      .from(schema.contacts)
      .where(eq(schema.contacts.id, leadId))
      .limit(1);
    expect(contact.assignedTo).toBe(agentId);

    // Aucun claim n'est écrit pour un lead de portefeuille : il n'y a pas de
    // ligne de file à verrouiller.
    const claims = await db
      .select()
      .from(schema.queueClaims)
      .where(
        and(
          eq(schema.queueClaims.userId, agentId),
          eq(schema.queueClaims.releasedAt, null as any),
        ),
      );
    expect(claims).toHaveLength(0);
  });
});
