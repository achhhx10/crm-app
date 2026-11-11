import { PGlite } from '@electric-sql/pglite';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import {
  ProspectDrawer,
  ProspectNameButton,
  type ProspectDrawerTab,
} from '../../src/components/contacts/ProspectDrawer.js';
import type { ContactDossier } from '../../src/lib/api.js';
import type { Contact } from '../../src/types/index.js';

/**
 * ESPACE PROSPECT (V2 lot 3) — contrat HTTP et rendu du panneau latéral.
 *
 * Ce que ces tests figent :
 *   1. masquer est une PRÉFÉRENCE PAR UTILISATEUR, persistée côté serveur :
 *      l'admin et les pairs continuent de voir le prospect, et AUCUN chiffre
 *      (métriques, pipeline, portefeuille) ne bouge ;
 *   2. la vue « masqués » est la seule à les montrer, et « rétablir » supprime
 *      la préférence de l'appelant — pas celle d'un pair ;
 *   3. les vues enregistrées sont CRUD, propres à leur utilisateur et au plus
 *      une par défaut ;
 *   4. un agent qui tente de réaffecter un prospect reçoit un refus explicite
 *      (403), jamais un succès silencieux ;
 *   5. le dossier du panneau ne fuit ni les appels, ni les objections, ni les
 *      revues, ni les briefs d'un pair ;
 *   6. le panneau rend les quatre onglets, les actions et le nom cliquable.
 *
 * Base WASM jetable : aucune connexion à la production, aucun `.env` lu.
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

const PASSWORD = 'contacts-routes-password';

let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let aliceId = 0;
let bobId = 0;

let adminToken = '';
let aliceToken = '';
let bobToken = '';

let aliceContactId = 0;
let bobContactId = 0;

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

async function insertContact(overrides: Record<string, unknown> = {}): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName: 'Prospect de test',
      phone: '+41791234567',
      city: 'Lausanne',
      stage: 'identifie',
      ...overrides,
    })
    .returning();
  return row.id as number;
}

/** Métriques canoniques du portefeuille de l'appelant. */
function getMetrics(token: string) {
  return auth(request(app).get('/api/metrics/contacts'), token);
}

/** Buckets du pipeline de l'appelant. */
function getPipeline(token: string) {
  return auth(request(app).get('/api/contacts/pipeline'), token);
}

/** Liste des prospects de l'appelant, avec ou sans le filtre « masqués ». */
async function listContacts(token: string, query = '?dueToday=true'): Promise<any[]> {
  const res = await auth(request(app).get(`/api/contacts${query}`), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.contacts as any[];
}

function renderInRouter(element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: ['/contacts'] }, element),
  );
}

function renderDrawer(
  dossier: ContactDossier,
  options: { tab?: ProspectDrawerTab; isAdmin?: boolean } = {},
): string {
  return renderInRouter(
    React.createElement(ProspectDrawer, {
      open: true,
      contact: dossier.contact,
      isAdmin: options.isAdmin ?? false,
      initialDossier: dossier,
      initialTab: options.tab ?? 'overview',
      onClose: () => {},
      onEdit: () => {},
      onToggleHidden: () => {},
      onArchive: () => {},
    }),
  );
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

  adminId = await insertUser('Admin Contacts', 'admin-contacts@test.ch', 'admin');
  aliceId = await insertUser('Alice Contacts', 'alice-contacts@test.ch', 'agent');
  bobId = await insertUser('Bob Contacts', 'bob-contacts@test.ch', 'agent');

  aliceContactId = await insertContact({
    businessName: 'Boulangerie Alice',
    contactName: 'Alice Dupont',
    email: 'boulangerie@test.ch',
    activity: 'Boulangerie',
    googleRating: 4.6,
    googleReviews: 22,
    stage: 'identifie',
    assignedTo: aliceId,
    notes: 'Note de la fiche',
    nextStepAt: new Date(Date.now() - 60 * 60 * 1000),
  });
  bobContactId = await insertContact({
    businessName: 'Garage Bob',
    city: 'Genève',
    stage: 'contacte',
    assignedTo: bobId,
    phone: '+41799876543',
  });

  // Deux appels d'Alice sur le même prospect : le plus récent porte la suite.
  await db.insert(schema.calls).values([
    {
      contactId: aliceContactId,
      userId: aliceId,
      userName: 'Alice Contacts',
      date: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
      duration: 180,
      result: 'interesse',
      objection: 'pas_de_temps',
      notes: 'Rappeler en fin de journée',
      nextStep: 'Rappeler jeudi',
      nextStepAt: new Date(Date.now() - 60 * 60 * 1000),
    },
    {
      contactId: aliceContactId,
      userId: aliceId,
      userName: 'Alice Contacts',
      date: new Date(Date.now() - 24 * 60 * 60 * 1000),
      duration: 90,
      result: 'pas_decroche',
      objection: 'deja_equippe',
      notes: 'Deuxième tentative',
    },
  ]);

  // Un appel d'un PAIR sur le même prospect : il ne doit jamais apparaître
  // dans le dossier d'Alice.
  const [bobCall] = await db.insert(schema.calls).values({
    contactId: aliceContactId,
    userId: bobId,
    userName: 'Bob Contacts',
    date: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
    duration: 60,
    result: 'pas_interesse',
    objection: 'trop_cher',
    notes: 'Appel du pair',
  }).returning();

  const aliceCalls = await db
    .select({ id: schema.calls.id })
    .from(schema.calls)
    .where(and(eq(schema.calls.contactId, aliceContactId), eq(schema.calls.userId, aliceId)));
  const [aliceCall] = aliceCalls;

  // Revue publiée d'Alice + revue brouillon : seule la publiée sort du dossier.
  await db.insert(schema.callReviews).values([
    {
      callId: aliceCall.id,
      agentId: aliceId,
      reviewerId: adminId,
      score: 4,
      strengths: 'Bonne écoute',
      improvements: 'Conclure plus tôt',
      tags: ['écoute'],
      status: 'published',
      publishedAt: new Date(),
    },
    {
      callId: bobCall.id,
      agentId: bobId,
      reviewerId: adminId,
      score: 2,
      strengths: 'Ton posé',
      improvements: 'Qualifier',
      tags: ['qualification'],
      status: 'published',
      publishedAt: new Date(),
    },
  ]);

  await db.insert(schema.briefs).values([
    { title: 'Brief Alice', body: 'Priorité Lausanne', targetUserIds: [aliceId], createdBy: adminId },
    { title: 'Brief Bob', body: 'Priorité Genève', targetUserIds: [bobId], createdBy: adminId },
    { title: 'Brief commun', body: 'Objectif de la semaine', targetUserIds: [aliceId, bobId], createdBy: adminId },
  ]);

  await db.insert(schema.contactNotes).values({
    contactId: aliceContactId,
    authorId: aliceId,
    body: 'Note partagée du dossier',
    tags: ['suivi'],
  });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-contacts@test.ch');
  aliceToken = await login('alice-contacts@test.ch');
  bobToken = await login('bob-contacts@test.ch');
});

beforeEach(async () => {
  // Les préférences et les vues sont les seules données mutables d'un test à
  // l'autre : on les isole pour que chaque cas parte d'un état connu.
  await db.delete(schema.contactPreferences);
  await db.delete(schema.contactSavedViews);
});

afterAll(async () => {
  await pg?.close();
});

describe('Masquage — préférence serveur par utilisateur', () => {
  it('masque pour l’appelant, mais ne change ni la liste admin ni les métriques', async () => {
    const beforeMetrics = await getMetrics(aliceToken);
    const beforePipeline = await getPipeline(aliceToken);
    expect(beforeMetrics.status, JSON.stringify(beforeMetrics.body)).toBe(200);
    expect(beforePipeline.status, JSON.stringify(beforePipeline.body)).toBe(200);
    expect(beforeMetrics.body.totals.portfolio).toBe(1);

    const hide = await auth(request(app).post(`/api/contacts/${aliceContactId}/hide`));
    expect(hide.status, JSON.stringify(hide.body)).toBe(200);
    expect(hide.body).toMatchObject({ contactId: aliceContactId, hidden: true });

    // Persistance : la préférence est une ligne serveur, pas un état mémoire.
    const prefs = await db
      .select()
      .from(schema.contactPreferences)
      .where(eq(schema.contactPreferences.userId, aliceId));
    expect(prefs).toHaveLength(1);
    expect(prefs[0]).toMatchObject({ userId: aliceId, contactId: aliceContactId });
    expect(prefs[0].hiddenAt).toBeInstanceOf(Date);

    // Audit nominatif : qui a masqué quoi, et quand.
    const auditRows = await db
      .select()
      .from(schema.auditLog)
      .where(and(
        eq(schema.auditLog.entity, 'contact_preference'),
        eq(schema.auditLog.action, 'hide'),
        eq(schema.auditLog.actorUserId, aliceId),
      ));
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0].entityId).toBe(aliceContactId);

    // La liste par défaut de l'appelant ne le montre plus…
    const hiddenList = await listContacts(aliceToken);
    expect(hiddenList.map((contact) => contact.id)).not.toContain(aliceContactId);

    // …la vue « masqués » le montre, et rien d'autre.
    const onlyHidden = await listContacts(aliceToken, '?hidden=only');
    expect(onlyHidden.map((contact) => contact.id)).toEqual([aliceContactId]);

    // L'admin continue de le voir dans SA liste : le masquage est personnel.
    const adminList = await listContacts(adminToken);
    expect(adminList.map((contact) => contact.id)).toContain(aliceContactId);

    // Aucun chiffre ne bouge — ni le contrat de métriques, ni le pipeline.
    // `generatedAt` est un horodatage de réponse : il change à chaque appel et
    // ne fait pas partie du contrat de comptage.
    const afterMetrics = await getMetrics(aliceToken);
    const afterPipeline = await getPipeline(aliceToken);
    const { generatedAt: _beforeAt, ...beforeMetricsRest } = beforeMetrics.body;
    const { generatedAt: _afterAt, ...afterMetricsRest } = afterMetrics.body;
    expect(afterMetricsRest).toEqual(beforeMetricsRest);
    expect(afterPipeline.body.buckets).toEqual(beforePipeline.body.buckets);
    expect(afterPipeline.body.total).toBe(beforePipeline.body.total);
    expect(afterPipeline.body.exclusions).toEqual(beforePipeline.body.exclusions);
    expect(afterMetrics.body.totals.portfolio).toBe(1);
  });

  it('rétablit le prospect et supprime seulement la préférence de l’appelant', async () => {
    await auth(request(app).post(`/api/contacts/${aliceContactId}/hide`));
    // Bob masque le même prospect : sa préférence est indépendante.
    await db.insert(schema.contactPreferences).values({ userId: bobId, contactId: aliceContactId });

    const unhide = await auth(request(app).post(`/api/contacts/${aliceContactId}/unhide`));
    expect(unhide.status, JSON.stringify(unhide.body)).toBe(200);
    expect(unhide.body).toMatchObject({ contactId: aliceContactId, hidden: false, changed: true });

    const alicePrefs = await db
      .select()
      .from(schema.contactPreferences)
      .where(eq(schema.contactPreferences.userId, aliceId));
    expect(alicePrefs).toHaveLength(0);
    const bobPrefs = await db
      .select()
      .from(schema.contactPreferences)
      .where(eq(schema.contactPreferences.userId, bobId));
    expect(bobPrefs).toHaveLength(1);

    const list = await listContacts(aliceToken);
    expect(list.map((contact) => contact.id)).toContain(aliceContactId);

    // Rétablir deux fois est idempotent : 200, aucune écriture.
    const again = await auth(request(app).post(`/api/contacts/${aliceContactId}/unhide`));
    expect(again.status).toBe(200);
    expect(again.body.changed).toBe(false);
  });

  it('répond 404 à un agent qui masque le prospect d’un pair, sans révéler son existence', async () => {
    const res = await auth(request(app).post(`/api/contacts/${aliceContactId}/hide`), bobToken);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Prospect non trouvé');

    const prefs = await db.select().from(schema.contactPreferences);
    expect(prefs).toHaveLength(0);
  });

  it('garde la vue « masqués » personnelle même pour un administrateur', async () => {
    await auth(request(app).post(`/api/contacts/${bobContactId}/hide`), adminToken);

    const adminHidden = await auth(request(app).get('/api/contacts/preferences/hidden'), adminToken);
    expect(adminHidden.status).toBe(200);
    expect(adminHidden.body.contactIds).toEqual([bobContactId]);

    const aliceHidden = await auth(request(app).get('/api/contacts/preferences/hidden'));
    expect(aliceHidden.status).toBe(200);
    expect(aliceHidden.body.contactIds).toEqual([]);

    // Alice ne voit pas la préférence de l'admin et ne peut pas rétablir pour
    // lui : la route ne supprime que SES lignes.
    const bobDossier = await auth(request(app).get(`/api/contacts/${bobContactId}/dossier`));
    expect(bobDossier.status).toBe(404);
  });
});

describe('Vues enregistrées — serveur, par utilisateur', () => {
  it('crée, liste, modifie et supprime les vues de l’appelant', async () => {
    const created = await auth(request(app).post('/api/contacts/saved-views')).send({
      name: 'Mes rendez-vous',
      filters: { stage: 'rdv_programme', dueToday: 'all' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      userId: aliceId,
      name: 'Mes rendez-vous',
      filters: { stage: 'rdv_programme', dueToday: 'all' },
      isDefault: false,
    });

    const listed = await auth(request(app).get('/api/contacts/saved-views'));
    expect(listed.status).toBe(200);
    expect(listed.body.views.map((view: any) => view.name)).toEqual(['Mes rendez-vous']);

    const updated = await auth(request(app).put(`/api/contacts/saved-views/${created.body.id}`)).send({
      name: 'Rendez-vous à venir',
      filters: { stage: 'rdv_programme' },
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body).toMatchObject({
      name: 'Rendez-vous à venir',
      filters: { stage: 'rdv_programme' },
    });

    // Une vue d'un pair n'existe pas pour l'appelant : 404, pas 403.
    const aliceViewId = created.body.id;
    const otherUserUpdate = await auth(
      request(app).put(`/api/contacts/saved-views/${aliceViewId}`),
      bobToken,
    ).send({ name: 'Vue volée' });
    expect(otherUserUpdate.status).toBe(404);
    const otherUserDelete = await auth(
      request(app).delete(`/api/contacts/saved-views/${aliceViewId}`),
      bobToken,
    );
    expect(otherUserDelete.status).toBe(404);

    const deleted = await auth(request(app).delete(`/api/contacts/saved-views/${aliceViewId}`));
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ success: true, id: aliceViewId });
    const after = await auth(request(app).get('/api/contacts/saved-views'));
    expect(after.body.views).toHaveLength(0);
  });

  it('ne garde qu’une vue par défaut par utilisateur, et n’écrase pas celle d’un pair', async () => {
    const first = await auth(request(app).post('/api/contacts/saved-views')).send({
      name: 'Première',
      filters: {},
      isDefault: true,
    });
    const second = await auth(request(app).post('/api/contacts/saved-views')).send({
      name: 'Seconde',
      filters: {},
      isDefault: true,
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    const views = await auth(request(app).get('/api/contacts/saved-views'));
    const byName = new Map(views.body.views.map((view: any) => [view.name, view]));
    expect((byName.get('Première') as any).isDefault).toBe(false);
    expect((byName.get('Seconde') as any).isDefault).toBe(true);
    expect(views.body.views.filter((view: any) => view.isDefault)).toHaveLength(1);

    // La bascule est réversible et laisse toujours exactement un défaut.
    const toggled = await auth(
      request(app).put(`/api/contacts/saved-views/${(byName.get('Première') as any).id}`),
    ).send({ isDefault: true });
    expect(toggled.status).toBe(200);
    const after = await auth(request(app).get('/api/contacts/saved-views'));
    expect(after.body.views.filter((view: any) => view.isDefault).map((view: any) => view.name)).toEqual([
      'Première',
    ]);

    // Bob n'a aucune vue : la vue par défaut d'Alice ne fuit pas.
    const bobViews = await auth(request(app).get('/api/contacts/saved-views'), bobToken);
    expect(bobViews.body.views).toEqual([]);
  });

  it('refuse les doublons, les noms vides et les filtres non-objet', async () => {
    const created = await auth(request(app).post('/api/contacts/saved-views')).send({
      name: 'Doublon',
      filters: {},
    });
    expect(created.status).toBe(201);

    const duplicate = await auth(request(app).post('/api/contacts/saved-views')).send({
      name: 'Doublon',
      filters: { stage: 'signe' },
    });
    expect(duplicate.status).toBe(409);

    const emptyName = await auth(request(app).post('/api/contacts/saved-views')).send({
      name: '   ',
      filters: {},
    });
    expect(emptyName.status).toBe(400);

    const badFilters = await auth(request(app).post('/api/contacts/saved-views')).send({
      name: 'Tableau',
      filters: ['stage'],
    });
    expect(badFilters.status).toBe(400);

    // Le même nom est autorisé pour un autre utilisateur.
    const bobView = await auth(request(app).post('/api/contacts/saved-views'), bobToken).send({
      name: 'Doublon',
      filters: {},
    });
    expect(bobView.status).toBe(201);
  });
});

describe('Politique de champs — réaffectation réservée à l’admin', () => {
  it('refuse explicitement un PUT agent contenant assignedTo, sans rien modifier', async () => {
    const res = await auth(request(app).put(`/api/contacts/${aliceContactId}`)).send({
      assignedTo: bobId,
      city: 'Vevey',
    });
    expect(res.status).toBe(403);
    expect(String(res.body.error)).toContain('Champ non autorisé');
    expect(String(res.body.error)).toContain('administrateur');

    const row = (await db.select().from(schema.contacts).where(eq(schema.contacts.id, aliceContactId)))[0];
    expect(row.assignedTo).toBe(aliceId);
    expect(row.city).toBe('Lausanne');
  });

  it('autorise l’admin à réaffecter et journalise le mouvement d’ownership', async () => {
    const contactId = await insertContact({
      businessName: 'Prospect à réaffecter',
      assignedTo: aliceId,
      // Téléphone distinct : l'index unique sur les chiffres refuse un doublon.
      phone: '+41790000001',
    });

    const res = await auth(request(app).put(`/api/contacts/${contactId}`), adminToken).send({
      assignedTo: bobId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.assignedTo).toBe(bobId);

    const assignments = await db
      .select()
      .from(schema.contactAssignments)
      .where(eq(schema.contactAssignments.contactId, contactId));
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).toMatchObject({
      fromUserId: aliceId,
      toUserId: bobId,
      assignedBy: adminId,
      reason: 'single_update',
    });
  });

  it('désassigne un prospect en unitaire : contact, historique et file suivent, le deal reste attribué', async () => {
    const contactId = await insertContact({
      businessName: 'Prospect à désassigner',
      assignedTo: aliceId,
      phone: '+41790000002',
    });
    const [campaign] = await db
      .insert(schema.campaigns)
      .values({ name: 'Campagne A3 désassignation', status: 'active', createdBy: adminId })
      .returning();
    const [item] = await db
      .insert(schema.queueItems)
      .values({ campaignId: campaign.id, contactId, assignedTo: aliceId, status: 'pending' })
      .returning();
    // Le deal est une trace commerciale : une désassignation ne doit pas
    // effacer son attribution (même no-op que le bulk unassign).
    const [deal] = await db
      .insert(schema.deals)
      .values({ contactId, amount: 1500, status: 'en_cours', assignedTo: aliceId })
      .returning();

    const res = await auth(request(app).put(`/api/contacts/${contactId}`), adminToken).send({
      assignedTo: null,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.assignedTo).toBeNull();

    const [row] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId));
    expect(row.assignedTo).toBeNull();

    const history = await db
      .select()
      .from(schema.contactAssignments)
      .where(eq(schema.contactAssignments.contactId, contactId));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      fromUserId: aliceId,
      toUserId: null,
      assignedBy: adminId,
      reason: 'single_update',
    });

    // La réservation de file pending est libérée : le prospect redevient
    // réclamable dans la file partagée.
    const [queueAfter] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(queueAfter).toMatchObject({ assignedTo: null, status: 'pending' });

    const [dealAfter] = await db.select().from(schema.deals).where(eq(schema.deals.id, deal.id));
    expect(dealAfter.assignedTo).toBe(aliceId);
  });

  it('refuse un PUT agent qui tente de désassigner avec assignedTo null', async () => {
    const res = await auth(request(app).put(`/api/contacts/${aliceContactId}`)).send({
      assignedTo: null,
      city: 'Vevey',
    });
    expect(res.status).toBe(403);
    expect(String(res.body.error)).toContain('Champ non autorisé');
    expect(String(res.body.error)).toContain('administrateur');

    const row = (await db.select().from(schema.contacts).where(eq(schema.contacts.id, aliceContactId)))[0];
    expect(row.assignedTo).toBe(aliceId);
    expect(row.city).toBe('Lausanne');
  });

  it('laisse le propriétaire intact quand assignedTo est absent du PUT', async () => {
    const contactId = await insertContact({
      businessName: 'Prospect sans changement de propriétaire',
      assignedTo: aliceId,
      phone: '+41790000003',
    });
    const [campaign] = await db
      .insert(schema.campaigns)
      .values({ name: 'Campagne A3 omission', status: 'active', createdBy: adminId })
      .returning();
    const [item] = await db
      .insert(schema.queueItems)
      .values({ campaignId: campaign.id, contactId, assignedTo: aliceId, status: 'pending' })
      .returning();

    const res = await auth(request(app).put(`/api/contacts/${contactId}`), adminToken).send({
      notes: 'Mise à jour sans toucher au portefeuille',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.assignedTo).toBe(aliceId);

    const [row] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId));
    expect(row.assignedTo).toBe(aliceId);
    expect(row.notes).toBe('Mise à jour sans toucher au portefeuille');

    // Aucun mouvement d'ownership ni réalignement de file : le champ absent
    // veut bien dire « ne pas changer ».
    const history = await db
      .select()
      .from(schema.contactAssignments)
      .where(eq(schema.contactAssignments.contactId, contactId));
    expect(history).toHaveLength(0);
    const [queueAfter] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(queueAfter.assignedTo).toBe(aliceId);
  });

  it('refuse une cible invalide ou inconnue sans modifier le propriétaire', async () => {
    const contactId = await insertContact({
      businessName: 'Prospect cible invalide',
      assignedTo: aliceId,
      phone: '+41790000004',
    });

    const badType = await auth(request(app).put(`/api/contacts/${contactId}`), adminToken).send({
      assignedTo: 'bob',
    });
    expect(badType.status).toBe(400);

    const unknown = await auth(request(app).put(`/api/contacts/${contactId}`), adminToken).send({
      assignedTo: 999999,
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toBe('Utilisateur inconnu');

    const [row] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId));
    expect(row.assignedTo).toBe(aliceId);
  });
});

describe('Restauration — un contact fusionné ou anonymisé ne ressuscite jamais', () => {
  async function restore(id: number) {
    return auth(request(app).post(`/api/contacts/${id}/restore`), adminToken);
  }

  async function restoreAuditRows(id: number) {
    return db
      .select()
      .from(schema.auditLog)
      .where(and(
        eq(schema.auditLog.entity, 'contact'),
        eq(schema.auditLog.entityId, id),
        eq(schema.auditLog.action, 'restore'),
      ));
  }

  it('refuse 409 un contact fusionné et le laisse archivé', async () => {
    const survivorId = await insertContact({ businessName: 'Survivant fusion', phone: null });
    const mergedId = await insertContact({
      businessName: 'Doublon fusionné',
      phone: null,
      mergedInto: survivorId,
      archivedAt: new Date(),
      archivedBy: adminId,
    });

    const res = await restore(mergedId);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe('contact_merged');
    expect(String(res.body.error)).toContain('fusionné');

    // Aucune résurrection : le lien de fusion et l'archive sont intacts, et
    // aucune ligne d'audit « restore » n'a été écrite.
    const [row] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, mergedId));
    expect(row.mergedInto).toBe(survivorId);
    expect(row.archivedAt).toBeInstanceOf(Date);
    expect(await restoreAuditRows(mergedId)).toHaveLength(0);
  });

  it('refuse 409 un contact anonymisé et le laisse archivé', async () => {
    const anonymizedAt = new Date();
    const anonymizedId = await insertContact({
      businessName: 'Prospect anonymisé',
      phone: null,
      anonymizedAt,
      archivedAt: new Date(),
      archivedBy: adminId,
    });

    const res = await restore(anonymizedId);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe('contact_anonymized');
    expect(String(res.body.error)).toContain('anonymisé');

    const [row] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, anonymizedId));
    expect(row.anonymizedAt).toBeInstanceOf(Date);
    expect(row.archivedAt).toBeInstanceOf(Date);
    expect(await restoreAuditRows(anonymizedId)).toHaveLength(0);
  });

  it('restaure un contact archivé normalement et journalise l’action', async () => {
    const archivedId = await insertContact({
      businessName: 'Prospect archivé normal',
      phone: null,
      archivedAt: new Date(),
      archivedBy: adminId,
    });

    const res = await restore(archivedId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ success: true });

    const [row] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, archivedId));
    expect(row.archivedAt).toBeNull();
    expect(row.archivedBy).toBeNull();
    expect(await restoreAuditRows(archivedId)).toHaveLength(1);
  });

  it('répond 200 sans rien écrire pour un contact déjà actif', async () => {
    const activeId = await insertContact({ businessName: 'Prospect actif', phone: null });
    const [before] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, activeId));

    const res = await restore(activeId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ success: true });

    // No-op strict : ni updated_at ni audit ne bougent.
    const [after] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, activeId));
    expect(after.archivedAt).toBeNull();
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(await restoreAuditRows(activeId)).toHaveLength(0);
  });
});

describe('Dossier du prospect — un appel, le bon périmètre', () => {
  it('ne renvoie à l’agent que ses appels, revues, objections et briefs', async () => {
    const res = await auth(request(app).get(`/api/contacts/${aliceContactId}/dossier`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const dossier = res.body as ContactDossier;
    expect(dossier.contact.id).toBe(aliceContactId);
    expect(dossier.contact.businessName).toBe('Boulangerie Alice');
    // Politique de champs : le nom du contact est utile au décroché et à la
    // capture rapide, il fait donc partie de la projection agent.
    expect((dossier.contact as any).contactName).toBe('Alice Dupont');
    expect(dossier.hidden).toBe(false);

    // Ses deux appels, jamais celui du pair.
    expect(dossier.calls).toHaveLength(2);
    expect(dossier.calls.every((call) => call.userName === 'Alice Contacts')).toBe(true);
    expect(dossier.calls.map((call) => call.notes)).not.toContain('Appel du pair');
    expect(dossier.calls[0]).toMatchObject({
      result: 'pas_decroche',
      nextStep: null,
      userName: 'Alice Contacts',
    });

    // Une seule revue publiée : celle d'Alice.
    expect(dossier.coaching.reviews).toHaveLength(1);
    expect(dossier.coaching.reviews[0]).toMatchObject({
      score: 4,
      strengths: 'Bonne écoute',
      tags: ['écoute'],
    });

    // Les axes d'objection sont ceux de SES appels.
    expect(dossier.coaching.objections.map((axis) => axis.objection).sort()).toEqual([
      'deja_equippe',
      'pas_de_temps',
    ]);

    // Les notes partagées restent lisibles, quel que soit l'auteur.
    expect(dossier.notes.map((note) => note.body)).toContain('Note partagée du dossier');

    // Briefs ciblés : Alice et le brief commun, jamais celui de Bob.
    const briefTitles = dossier.briefs.map((brief) => brief.title);
    expect(briefTitles).toContain('Brief Alice');
    expect(briefTitles).toContain('Brief commun');
    expect(briefTitles).not.toContain('Brief Bob');
  });

  it('donne à l’admin le dossier complet, tous agents confondus', async () => {
    const res = await auth(request(app).get(`/api/contacts/${aliceContactId}/dossier`), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const dossier = res.body as ContactDossier;
    // L'admin reçoit la fiche non projetée.
    expect((dossier.contact as Contact).contactName).toBe('Alice Dupont');
    expect(dossier.calls.length).toBeGreaterThanOrEqual(3);
    expect(dossier.calls.map((call) => call.userName)).toContain('Bob Contacts');
    expect(dossier.coaching.reviews).toHaveLength(2);
    expect(dossier.coaching.objections.map((axis) => axis.objection).sort()).toEqual([
      'deja_equippe',
      'pas_de_temps',
      'trop_cher',
    ]);
    expect(dossier.briefs.length).toBe(3);
  });

  it('répond 404 au dossier d’un prospect d’un pair et expose l’état masqué', async () => {
    const forb = await auth(request(app).get(`/api/contacts/${aliceContactId}/dossier`), bobToken);
    expect(forb.status).toBe(404);

    await auth(request(app).post(`/api/contacts/${aliceContactId}/hide`));
    const hidden = await auth(request(app).get(`/api/contacts/${aliceContactId}/dossier`));
    expect(hidden.status).toBe(200);
    expect(hidden.body.hidden).toBe(true);
    expect(hidden.body.hiddenAt).toBeTruthy();
  });
});

describe('Panneau latéral — rendu SSR', () => {
  it('rend les quatre onglets, les actions et le nom cliquable', async () => {
    const res = await auth(request(app).get(`/api/contacts/${aliceContactId}/dossier`));
    const dossier = res.body as ContactDossier;

    const html = renderDrawer(dossier);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('Vue prospect');
    expect(html).toContain('Boulangerie Alice');
    // React échappe l'apostrophe de « Vue d'ensemble ».
    expect(html).toContain('Vue d&#x27;ensemble');
    expect(html).toContain('Activité');
    expect(html).toContain('Notes');
    expect(html).toContain('Coaching');
    expect(html).toContain('Modifier');
    expect(html).toContain('Masquer');
    expect(html).toContain('Voir la fiche complète');
    // L'archivage est une action admin : absente pour un agent.
    expect(html).not.toContain('Archiver');
    expect(html).toContain('Téléphone');
    expect(html).toContain('Prochaine action');
  });

  it('montre Archiver et Rétablir selon le rôle et l’état masqué', async () => {
    // Le masquage est personnel : on masque avec le jeton de l'admin pour que
    // SON dossier porte bien `hidden: true`.
    const hide = await auth(
      request(app).post(`/api/contacts/${aliceContactId}/hide`),
      adminToken,
    );
    expect(hide.status).toBe(200);
    const res = await auth(request(app).get(`/api/contacts/${aliceContactId}/dossier`), adminToken);
    const dossier = res.body as ContactDossier;
    expect(dossier.hidden).toBe(true);

    const html = renderDrawer(dossier, { isAdmin: true });
    expect(html).toContain('Archiver');
    expect(html).toContain('Rétablir');
    expect(html).toContain('Masqué pour moi');

    const nameHtml = renderInRouter(
      React.createElement(ProspectNameButton, {
        contact: dossier.contact,
        onOpen: () => {},
      }),
    );
    expect(nameHtml).toContain('<button');
    expect(nameHtml).toContain('aria-label="Ouvrir le dossier de Boulangerie Alice"');
    expect(nameHtml).toContain('Boulangerie Alice');
  });

  it('rend les contenus des onglets Activité, Notes et Coaching', async () => {
    const res = await auth(request(app).get(`/api/contacts/${aliceContactId}/dossier`));
    const dossier = res.body as ContactDossier;

    const activity = renderDrawer(dossier, { tab: 'activity' });
    expect(activity).toContain('Briefs récents');
    expect(activity).toContain('Brief Alice');
    expect(activity).toContain('Appels récents');
    expect(activity).toContain('Deuxième tentative');

    const notes = renderDrawer(dossier, { tab: 'notes' });
    expect(notes).toContain('Note du prospect');
    expect(notes).toContain('Note de la fiche');
    expect(notes).toContain('Notes internes partagées');
    expect(notes).toContain('Note partagée du dossier');

    const coaching = renderDrawer(dossier, { tab: 'coaching' });
    expect(coaching).toContain('Revues d&#x27;appel publiées');
    expect(coaching).toContain('Note 4/5');
    expect(coaching).toContain('Bonne écoute');
    expect(coaching).toContain('Axes d&#x27;objection');
    expect(coaching).toContain('Pas le temps');
  });
});
