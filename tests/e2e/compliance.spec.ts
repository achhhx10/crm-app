import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import {
  ComplianceCard,
  anonymizeSuccessPlan,
  isAnonymizeFormValid,
} from '../../src/pages/ContactDetailPage';

/**
 * Conformité prospect — parcours de bout en bout.
 *
 * Le harnais E2E du projet n'ouvre pas de navigateur (cf. coaching.spec.ts,
 * conversion.spec.ts) : l'Express RÉEL tourne sur PGlite (module `db` mocké),
 * puis la carte est rendue en SSR. On fige ainsi le parcours complet :
 *   1. l'admin télécharge l'export JSON attaché ;
 *   2. le formulaire destructif reste désactivé tant que ANONYMISER n'est pas
 *      saisi avec un motif valide ;
 *   3. l'anonymisation réussit, le dossier est effacé et la carte bascule en
 *      lecture seule (l'écran redirige ensuite vers /contacts) ;
 *   4. un agent ne voit ni carte ni action, et l'API lui répond 403.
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

const PASSWORD = 'compliance-e2e-password';
const URL = '/api/admin/compliance/contacts';

const PII = {
  business: 'E2E Boulangerie',
  phone: '+41791112233',
  email: 'e2e.pii@example.ch',
  contact: 'E2E Jean',
  notes: 'Note confidentielle E2E',
};

let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let agentToken = '';
let contactId = 0;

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

  const adminId = await insertUser('Admin E2E Conformité', 'admin-compliance-e2e@test.ch', 'admin');
  const agentId = await insertUser('Agent E2E Conformité', 'agent-compliance-e2e@test.ch', 'agent');

  const [contact] = await db
    .insert(schema.contacts)
    .values({
      businessName: PII.business,
      contactName: PII.contact,
      phone: PII.phone,
      email: PII.email,
      city: 'Genève',
      activity: 'boulangerie',
      notes: PII.notes,
      stage: 'interesse',
      assignedTo: agentId,
      source: 'google_maps',
      placeId: 'place-e2e-compliance',
    })
    .returning();
  contactId = contact.id as number;

  await db.insert(schema.calls).values({
    contactId,
    userId: agentId,
    result: 'interesse',
    duration: 120,
    notes: 'Compte rendu nominatif E2E',
    nextStep: 'Rappeler E2E Jean',
  });
  await db.insert(schema.contactNotes).values({
    contactId,
    authorId: agentId,
    body: 'Note interne nominative E2E',
    tags: ['e2e'],
  });
  await db.insert(schema.deals).values({
    contactId,
    amount: 1200,
    status: 'signe',
    signedAt: new Date(2026, 8, 15),
  });
  await db.insert(schema.auditLog).values({
    entity: 'contacts',
    entityId: contactId,
    action: 'update',
    actorUserId: adminId,
    after: { stage: 'interesse' },
  });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-compliance-e2e@test.ch');
  agentToken = await login('agent-compliance-e2e@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('Conformité E2E — export admin', () => {
  it('télécharge un JSON attaché, complet, et journalise l’export', async () => {
    const res = await auth(request(app).get(`${URL}/${contactId}/export`));

    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="prospect-${contactId}-rgpd.json"`,
    );
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['cache-control']).toBe('no-store');

    expect(res.body).toMatchObject({
      formatVersion: 1,
      contactId,
      contact: { businessName: PII.business, phone: PII.phone },
      counts: { calls: 1, deals: 1, notes: 1, auditLog: 1 },
    });
    expect(res.body.deals[0].amount).toBe(1200);

    const exports = (await db.select().from(schema.auditLog)).filter(
      (row: any) => row.action === 'export_contact' && row.entityId === contactId,
    );
    expect(exports).toHaveLength(1);
    expect(exports[0].after.format).toBe('json');
    expect(exports[0].after.counts.calls).toBe(1);
    expect(JSON.stringify(exports[0].after)).not.toContain(PII.phone);
  });
});

describe('Conformité E2E — anonymisation et redirection', () => {
  it('valide le formulaire destructif avant tout appel API', () => {
    expect(isAnonymizeFormValid('', '')).toBe(false);
    expect(isAnonymizeFormValid('Motif suffisant', 'ANONYMISE')).toBe(false);
    expect(isAnonymizeFormValid('Motif suffisant', 'ANONYMISER')).toBe(true);

    const plan = anonymizeSuccessPlan(contactId);
    expect(plan.redirectTo).toBe('/contacts');
    expect(plan.message).toContain('anonymisé');
  });

  it('anonymise, efface le PII et bascule la carte en lecture seule', async () => {
    const res = await auth(request(app).post(`${URL}/${contactId}/anonymize`)).send({
      confirm: true,
      reason: 'Demande RGPD E2E',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.alreadyAnonymized).toBe(false);

    const [contact] = await db.select().from(schema.contacts);
    expect(contact.phone).toBeNull();
    expect(contact.email).toBeNull();
    expect(contact.contactName).toBeNull();
    expect(contact.notes).toBeNull();
    expect(contact.businessName).toBe(`Prospect anonymisé #${contactId}`);
    expect(contact.dnc).toBe(1);
    expect(contact.archivedAt).not.toBeNull();
    expect(contact.anonymizedAt).not.toBeNull();

    const [call] = await db.select().from(schema.calls);
    expect(call.notes).toBeNull();
    expect(call.nextStep).toBeNull();
    expect(call.result).toBe('interesse');

    const [note] = await db.select().from(schema.contactNotes);
    expect(note.body).toBe('[contenu supprimé — anonymisation]');
    expect(note.tags).toEqual([]);

    const [deal] = await db.select().from(schema.deals);
    expect(deal.amount).toBe(1200);

    const audits = (await db.select().from(schema.auditLog)).filter(
      (row: any) => row.action === 'anonymize',
    );
    expect(audits).toHaveLength(1);
    const serializedAudit = JSON.stringify(audits[0]);
    for (const forbidden of [PII.business, PII.phone, PII.email, PII.contact, PII.notes]) {
      expect(serializedAudit).not.toContain(forbidden);
    }

    // Après succès, l'écran affiche le badge et n'offre plus les deux actions.
    const html = renderToStaticMarkup(
      React.createElement(ComplianceCard, {
        isAdmin: true,
        contact: {
          id: contactId,
          businessName: contact.businessName,
          anonymizedAt: contact.anonymizedAt?.toISOString?.() ?? String(contact.anonymizedAt),
        },
      }),
    );
    expect(html).toContain('Anonymisé');
    expect(html).not.toContain('Exporter en JSON');
    expect(html).not.toContain('Anonymiser ce prospect');

    // L'export d'après coup ne contient plus les valeurs d'origine.
    const exported = await auth(request(app).get(`${URL}/${contactId}/export`));
    expect(exported.status).toBe(200);
    expect(exported.body.contact.phone).toBeNull();
    expect(JSON.stringify(exported.body)).not.toContain(PII.phone);
    expect(JSON.stringify(exported.body)).not.toContain(PII.notes);
  });
});

describe('Conformité E2E — agent', () => {
  it('ne voit aucune carte ni action et reçoit 403 sur les deux routes', async () => {
    const html = renderToStaticMarkup(
      React.createElement(ComplianceCard, {
        isAdmin: false,
        contact: { id: contactId, businessName: PII.business, anonymizedAt: null },
      }),
    );
    expect(html).toBe('');

    const exportRes = await auth(request(app).get(`${URL}/${contactId}/export`), agentToken);
    expect(exportRes.status).toBe(403);

    const anonymizeRes = await auth(request(app).post(`${URL}/${contactId}/anonymize`), agentToken)
      .send({ confirm: true, reason: 'Tentative agent' });
    expect(anonymizeRes.status).toBe(403);
  });
});
