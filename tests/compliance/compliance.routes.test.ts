import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgent } from '../helpers/training.js';

/**
 * Conformité par prospect — export JSON et anonymisation irréversible.
 *
 * L'application Express RÉELLE est exercée sur PGlite : mêmes middlewares,
 * mêmes routeurs, aucune base externe. Le jeu de données couvre TOUTES les
 * tables liées listées au contrat, y compris les cas piégeux :
 *   - un doublon fusionné (409), un prospect DNC (409 au démarrage d'appel) ;
 *   - un claim actif à libérer, deux références de parrainage (source et cible) ;
 *   - des notes/meetings/adresses qui ne doivent plus apparaître après coup.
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

const PASSWORD = 'compliance-routes-password';
const URL = '/api/admin/compliance/contacts';

const ORIGINAL = {
  business: 'Boulangerie PII',
  contact: 'Jean Dupont',
  phone: '+41791234567',
  email: 'jean.dupont@example.ch',
  city: 'Lausanne',
  activity: 'boulangerie',
  notes: 'Note très personnelle sur Jean',
  siteUrl: 'https://jean-dupont.example.ch',
  placeId: 'place-jean-123',
  callNotes: 'Jean rappelle après 18h',
  sessionNotes: 'Jean a un chien',
  noteBody: 'Jean Dupont préfère le mardi',
  meetingAddress: 'Rue de Jean 1, Lausanne',
  meetingNotes: 'Parler à Jean',
  referralName: 'Marie Dupont',
  referralPhone: '+41799876543',
  referralEmail: 'marie.dupont@example.ch',
  quoteLabel: 'Devis Jean Dupont',
  activitySummary: 'Appel de Jean Dupont',
  alertSummary: 'SLA Jean Dupont',
  requestMessage: 'Jean demande un rappel',
  requestAnswer: 'Rappeler Jean demain',
};

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentToken = '';
let adminId = 0;
let agentId = 0;

let targetId = 0;
let mergedId = 0;
let otherId = 0;
let dncContactId = 0;
let campaignId = 0;
let claimedQueueItemId = 0;
let pendingQueueItemId = 0;
let secondReferralId = 0;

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

async function auditRows(entityId: number, action?: string) {
  const rows = await db
    .select()
    .from(schema.auditLog)
    .where(eq(schema.auditLog.entityId, entityId));
  return action ? rows.filter((row: any) => row.action === action) : rows;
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

  adminId = await insertUser('Admin Conformité', 'admin-compliance@test.ch', 'admin');
  agentId = await insertUser('Agent Conformité', 'agent-compliance@test.ch', 'agent');
  // Gate de formation (V2 lot 2) : la N1 conditionne la prise de fiche et
  // le démarrage d'appel. Ces agents sont des commerciaux en activité :
  // ils reçoivent la certification legacy (comme la migration 0013). Le
  // gate n'est JAMAIS affaibli pour un test.
  await certifyLegacyAgent(db, agentId);

  const [target] = await db
    .insert(schema.contacts)
    .values({
      businessName: ORIGINAL.business,
      contactName: ORIGINAL.contact,
      phone: ORIGINAL.phone,
      email: ORIGINAL.email,
      activity: ORIGINAL.activity,
      city: ORIGINAL.city,
      googleRating: 4.7,
      googleReviews: 42,
      hasSite: 'site_fonctionnel',
      siteUrl: ORIGINAL.siteUrl,
      siteStatus: 'site_fonctionnel',
      source: 'google_maps',
      placeId: ORIGINAL.placeId,
      latitude: 46.5197,
      longitude: 6.6323,
      detailUrl: 'https://maps.example.ch/jean',
      stage: 'interesse',
      assignedTo: agentId,
      objection: 'trop_cher',
      notes: ORIGINAL.notes,
      dnc: 0,
      language: 'fr',
      languageSource: 'city',
    })
    .returning();
  targetId = target.id as number;

  const [merged] = await db
    .insert(schema.contacts)
    .values({ businessName: 'Doublon Fusionné', mergedInto: targetId, archivedAt: new Date() })
    .returning();
  mergedId = merged.id as number;

  const [other] = await db
    .insert(schema.contacts)
    .values({ businessName: 'Autre Entreprise', phone: 'OTHER-SECRET-PHONE' })
    .returning();
  otherId = other.id as number;

  const [dncContact] = await db
    .insert(schema.contacts)
    .values({ businessName: 'Opposition DNC', dnc: 1, phone: '+41790000000' })
    .returning();
  dncContactId = dncContact.id as number;

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne Conformité', status: 'active' })
    .returning();
  campaignId = campaign.id as number;

  const [secondCampaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne Conformité 2', status: 'active' })
    .returning();

  const [claimedItem] = await db
    .insert(schema.queueItems)
    .values({
      campaignId,
      contactId: targetId,
      assignedTo: agentId,
      status: 'claimed',
      claimedAt: new Date(),
      claimExpiresAt: new Date(Date.now() + 60_000),
      dueAt: new Date(),
      lastOutcome: 'claimed',
    })
    .returning();
  claimedQueueItemId = claimedItem.id as number;

  const [pendingItem] = await db
    .insert(schema.queueItems)
    .values({ campaignId: secondCampaign.id as number, contactId: targetId, status: 'pending' })
    .returning();
  pendingQueueItemId = pendingItem.id as number;

  await db.insert(schema.queueClaims).values({
    queueItemId: claimedQueueItemId,
    userId: agentId,
    // `claimed_at` est fourni explicitement : le DEFAULT now() utilise le
    // fuseau de la session PGlite, alors que Drizzle sérialise `expires_at` en
    // UTC. Sans cette borne, `expires_at > claimed_at` peut sembler faux à
    // l'insertion et la contrainte de 0005 refuse (à juste titre) la ligne.
    claimedAt: new Date(Date.now() - 1_000),
    expiresAt: new Date(Date.now() + 60_000),
  });

  const [callOne] = await db
    .insert(schema.calls)
    .values({
      contactId: targetId,
      userId: agentId,
      userName: 'Agent Conformité',
      date: new Date(2026, 9, 1, 10, 0),
      duration: 180,
      result: 'interesse',
      objection: 'trop_cher',
      notes: ORIGINAL.callNotes,
      nextStep: 'Rappeler Jean',
      nextStepAt: new Date(2026, 9, 5, 9, 0),
    })
    .returning();
  await db.insert(schema.calls).values({
    contactId: targetId,
    userId: agentId,
    date: new Date(2026, 9, 2, 11, 0),
    duration: 30,
    result: 'pas_decroche',
  });

  await db.insert(schema.callSessions).values({
    contactId: targetId,
    userId: agentId,
    state: 'ended',
    startedAt: new Date(2026, 9, 1, 10, 0),
    endedAt: new Date(2026, 9, 1, 10, 5),
    disposition: 'interesse',
    notes: ORIGINAL.sessionNotes,
    nextStep: 'Envoyer devis',
    nextStepAt: new Date(2026, 9, 6, 9, 0),
  });

  await db.insert(schema.deals).values({
    contactId: targetId,
    amount: 5000,
    siteType: 'vitrine_complete',
    status: 'signe',
    assignedTo: agentId,
    signedAt: new Date(2026, 8, 20),
  });

  await db.insert(schema.quoteLinks).values({
    dealId: null,
    contactId: targetId,
    token: 'quote-token-compliance',
    label: ORIGINAL.quoteLabel,
    amount: 5000,
  });

  await db.insert(schema.contactNotes).values({
    contactId: targetId,
    authorId: agentId,
    authorName: 'Agent Conformité',
    body: ORIGINAL.noteBody,
    tags: ['jean', 'suivi'],
  });

  await db.insert(schema.contactAssignments).values({
    contactId: targetId,
    fromUserId: null,
    toUserId: agentId,
    assignedBy: adminId,
    reason: 'backfill',
  });

  await db.insert(schema.contactStageHistory).values({
    contactId: targetId,
    fromStage: 'identifie',
    toStage: 'interesse',
    changedBy: adminId,
    changedByName: 'Admin Conformité',
  });

  await db.insert(schema.meetings).values({
    contactId: targetId,
    userId: agentId,
    userName: 'Agent Conformité',
    at: new Date(2026, 9, 10, 14, 0),
    mode: 'visite',
    address: ORIGINAL.meetingAddress,
    notes: ORIGINAL.meetingNotes,
    status: 'planifie',
  });

  await db.insert(schema.referrals).values({
    sourceContactId: targetId,
    referredName: ORIGINAL.referralName,
    referredPhone: ORIGINAL.referralPhone,
    referredEmail: ORIGINAL.referralEmail,
    status: 'contacte',
  });
  const [secondReferral] = await db
    .insert(schema.referrals)
    .values({
      sourceContactId: otherId,
      referredContactId: targetId,
      referredName: ORIGINAL.contact,
      referredPhone: ORIGINAL.phone,
      referredEmail: ORIGINAL.email,
      status: 'signe',
    })
    .returning();
  secondReferralId = secondReferral.id as number;

  await db.insert(schema.activityEvents).values({
    kind: 'call.completed',
    actorUserId: agentId,
    actorName: 'Agent Conformité',
    contactId: targetId,
    summary: ORIGINAL.activitySummary,
    payload: { phone: ORIGINAL.phone, note: ORIGINAL.callNotes },
  });

  await db.insert(schema.alerts).values({
    ruleCode: 'sla_breach',
    contactId: targetId,
    userId: agentId,
    summary: ORIGINAL.alertSummary,
    status: 'open',
  });

  await db.insert(schema.adminRequests).values({
    contactId: targetId,
    requestedBy: agentId,
    reasonCode: 'recherche_technique',
    message: ORIGINAL.requestMessage,
    status: 'answered',
    answer: ORIGINAL.requestAnswer,
  });

  // Historique d'audit préexistant, plus une ligne pour un AUTRE prospect qui
  // ne doit jamais sortir dans l'export ciblé.
  await db.insert(schema.auditLog).values({
    entity: 'contacts',
    entityId: targetId,
    action: 'update',
    actorUserId: agentId,
    before: { stage: 'identifie' },
    after: { stage: 'interesse' },
  });
  await db.insert(schema.auditLog).values({
    entity: 'contacts',
    entityId: otherId,
    action: 'update',
    after: { stage: 'identifie' },
  });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-compliance@test.ch');
  agentToken = await login('agent-compliance@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('conformité prospect — export JSON', () => {
  it('exporte le dossier complet en pièce jointe JSON, avec counts et audit', async () => {
    const res = await auth(request(app).get(`${URL}/${targetId}/export`));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="prospect-${targetId}-rgpd.json"`,
    );
    expect(res.headers['cache-control']).toBe('no-store');

    expect(res.body.formatVersion).toBe(1);
    expect(res.body.contactId).toBe(targetId);
    expect(typeof res.body.exportedAt).toBe('string');
    expect(res.body.contact.businessName).toBe(ORIGINAL.business);
    expect(res.body.contact.phone).toBe(ORIGINAL.phone);
    expect(res.body.contact.email).toBe(ORIGINAL.email);
    expect(res.body.contact.password).toBeUndefined();

    expect(res.body.counts).toEqual({
      calls: 2,
      callSessions: 1,
      deals: 1,
      quoteLinks: 1,
      notes: 1,
      assignments: 1,
      stageHistory: 1,
      meetings: 1,
      referrals: 2,
      queueItems: 2,
      activityEvents: 1,
      alerts: 1,
      adminRequests: 1,
      auditLog: 1,
    });

    // Les claims sont inclus dans leur fiche de file, pas dans une section
    // séparée (le contrat de sections reste exactement celui demandé).
    const claimed = res.body.queueItems.find((item: any) => item.id === claimedQueueItemId);
    expect(claimed.claims).toHaveLength(1);
    expect(claimed.claims[0].userId).toBe(agentId);

    // Jamais d'autre prospect ni le hash de mot de passe d'un utilisateur.
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('Autre Entreprise');
    expect(serialized).not.toContain('OTHER-SECRET-PHONE');
    expect(serialized).not.toContain('$2b$');
    expect(res.body.sections).toBeUndefined();

    const exports = await auditRows(targetId, 'export_contact');
    expect(exports).toHaveLength(1);
    expect(exports[0].entity).toBe('contacts');
    expect(exports[0].actorUserId).toBe(adminId);
    expect(exports[0].after).toMatchObject({
      format: 'json',
      counts: res.body.counts,
    });
    // L'audit d'export ne recopie jamais le payload.
    expect(JSON.stringify(exports[0].after)).not.toContain(ORIGINAL.phone);
    expect(JSON.stringify(exports[0].after)).not.toContain(ORIGINAL.noteBody);
  });

  it('réserve l’export à l’admin (403 agent, 401 anonyme) et répond 404 sur un inconnu', async () => {
    const agent = await auth(request(app).get(`${URL}/${targetId}/export`), agentToken);
    expect(agent.status).toBe(403);

    const anonymous = await request(app).get(`${URL}/${targetId}/export`);
    expect(anonymous.status).toBe(401);

    const unknown = await auth(request(app).get(`${URL}/999999/export`));
    expect(unknown.status).toBe(404);
  });
});

describe('conformité prospect — anonymisation', () => {
  it('exige confirm: true et un motif de 5 à 300 caractères', async () => {
    const missingConfirm = await auth(request(app).post(`${URL}/${targetId}/anonymize`))
      .send({ reason: 'Demande RGPD du client' });
    expect(missingConfirm.status).toBe(400);

    const falseConfirm = await auth(request(app).post(`${URL}/${targetId}/anonymize`))
      .send({ confirm: false, reason: 'Demande RGPD du client' });
    expect(falseConfirm.status).toBe(400);

    const stringConfirm = await auth(request(app).post(`${URL}/${targetId}/anonymize`))
      .send({ confirm: 'true', reason: 'Demande RGPD du client' });
    expect(stringConfirm.status).toBe(400);

    const shortReason = await auth(request(app).post(`${URL}/${targetId}/anonymize`))
      .send({ confirm: true, reason: 'trop' });
    expect(shortReason.status).toBe(400);

    const longReason = await auth(request(app).post(`${URL}/${targetId}/anonymize`))
      .send({ confirm: true, reason: 'x'.repeat(301) });
    expect(longReason.status).toBe(400);

    // Rien n'a été modifié par les tentatives invalides.
    const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, targetId));
    expect(contact.phone).toBe(ORIGINAL.phone);
    expect(contact.anonymizedAt).toBeNull();
  });

  it('refuse l’agent et l’anonyme, répond 404 sur un inconnu et 409 sur un doublon fusionné', async () => {
    const body = { confirm: true, reason: 'Demande d’effacement RGPD' };

    const agent = await auth(request(app).post(`${URL}/${targetId}/anonymize`), agentToken).send(body);
    expect(agent.status).toBe(403);

    const anonymous = await request(app).post(`${URL}/${targetId}/anonymize`).send(body);
    expect(anonymous.status).toBe(401);

    const unknown = await auth(request(app).post(`${URL}/999999/anonymize`)).send(body);
    expect(unknown.status).toBe(404);

    const merged = await auth(request(app).post(`${URL}/${mergedId}/anonymize`)).send(body);
    expect(merged.status).toBe(409);
    expect(merged.body.code).toBe('contact_merged');
  });

  it('efface toutes les coordonnées et le texte libre, en conservant l’agrégat', async () => {
    const res = await auth(request(app).post(`${URL}/${targetId}/anonymize`)).send({
      confirm: true,
      reason: 'Demande d’effacement RGPD du 20 octobre',
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.alreadyAnonymized).toBe(false);
    expect(res.body.contact.businessName).toBe(`Prospect anonymisé #${targetId}`);
    expect(res.body.contact.dnc).toBe(1);
    expect(res.body.contact.dncReason).toBe('anonymisation');
    expect(res.body.contact.phone).toBeUndefined();
    expect(res.body.counts).toEqual({
      calls: 2,
      callSessions: 1,
      notes: 1,
      meetings: 1,
      referrals: 2,
      quoteLinks: 1,
      activityEvents: 1,
      alerts: 1,
      adminRequests: 1,
      queueItems: 2,
      queueClaims: 1,
    });

    const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, targetId));
    expect(contact).toMatchObject({
      businessName: `Prospect anonymisé #${targetId}`,
      contactName: null,
      phone: null,
      email: null,
      activity: null,
      city: null,
      notes: null,
      objection: null,
      googleRating: null,
      googleReviews: null,
      hasSite: 'non',
      siteStatus: 'pas_de_site',
      siteUrl: null,
      detailUrl: null,
      placeId: null,
      latitude: null,
      longitude: null,
      source: 'anonymized',
      language: null,
      languageSource: null,
      assignedTo: null,
      dnc: 1,
      dncReason: 'anonymisation',
      archivedBy: adminId,
    });
    expect(contact.archivedAt).not.toBeNull();
    expect(contact.anonymizedAt).not.toBeNull();

    const callRows = await db.select().from(schema.calls).where(eq(schema.calls.contactId, targetId));
    expect(callRows).toHaveLength(2);
    for (const call of callRows) {
      expect(call.notes).toBeNull();
      expect(call.nextStep).toBeNull();
      expect(call.nextStepAt).toBeNull();
    }
    // Résultat, date, durée et objection restent : l'agrégat est la valeur.
    expect(callRows.map((call: any) => call.result).sort()).toEqual(['interesse', 'pas_decroche']);
    expect(callRows.some((call: any) => call.duration === 180)).toBe(true);
    expect(callRows.find((call: any) => call.result === 'interesse').objection).toBe('trop_cher');

    const sessions = await db.select().from(schema.callSessions).where(eq(schema.callSessions.contactId, targetId));
    expect(sessions[0]).toMatchObject({
      notes: null,
      nextStep: null,
      nextStepAt: null,
      disposition: 'interesse',
    });
    expect(sessions[0].anonymizedAt).not.toBeNull();

    const notes = await db.select().from(schema.contactNotes).where(eq(schema.contactNotes.contactId, targetId));
    expect(notes[0].body).toBe('[contenu supprimé — anonymisation]');
    expect(notes[0].tags).toEqual([]);

    const meetings = await db.select().from(schema.meetings).where(eq(schema.meetings.contactId, targetId));
    expect(meetings[0]).toMatchObject({ address: null, notes: null, status: 'planifie' });

    const referralRows = await db.select().from(schema.referrals);
    const targetReferrals = referralRows.filter(
      (row: any) => row.sourceContactId === targetId || row.referredContactId === targetId,
    );
    expect(targetReferrals).toHaveLength(2);
    for (const referral of targetReferrals) {
      expect(referral.referredName).toBeNull();
      expect(referral.referredPhone).toBeNull();
      expect(referral.referredEmail).toBeNull();
    }
    expect(targetReferrals.map((row: any) => row.status).sort()).toEqual(['contacte', 'signe']);

    const quotes = await db.select().from(schema.quoteLinks).where(eq(schema.quoteLinks.contactId, targetId));
    expect(quotes[0].label).toBeNull();

    const events = await db.select().from(schema.activityEvents).where(eq(schema.activityEvents.contactId, targetId));
    expect(events[0].summary).toBe('[événement anonymisé]');
    expect(events[0].payload).toEqual({});

    const alerts = await db.select().from(schema.alerts).where(eq(schema.alerts.contactId, targetId));
    expect(alerts[0]).toMatchObject({ summary: '[alerte anonymisée]', status: 'closed' });

    const requests = await db.select().from(schema.adminRequests).where(eq(schema.adminRequests.contactId, targetId));
    expect(requests[0]).toMatchObject({ message: null, answer: null });

    const queueRows = await db.select().from(schema.queueItems).where(eq(schema.queueItems.contactId, targetId));
    expect(queueRows).toHaveLength(2);
    for (const item of queueRows) {
      expect(item).toMatchObject({
        status: 'skipped',
        assignedTo: null,
        claimedAt: null,
        claimExpiresAt: null,
        dueAt: null,
        lastOutcome: 'anonymized',
      });

      // L'anonymisation ne réécrit plus `queue_items.status` en direct : chaque
      // fiche actionnable passe par la transition système `skip`, avec journal
      // et audit. Une fiche `pending` n'a AUCUNE autre transition avant celle-ci.
      const transitions = await db
        .select()
        .from(schema.queueItemTransitions)
        .where(eq(schema.queueItemTransitions.queueItemId, item.id));
      expect(transitions.length).toBeGreaterThanOrEqual(1);
      expect(transitions.at(-1)).toMatchObject({
        toStatus: 'skipped',
        event: 'skip',
        reason: 'anonymized',
      });
      const audits = await db
        .select()
        .from(schema.auditLog)
        .where(and(
          eq(schema.auditLog.entity, 'queue_item'),
          eq(schema.auditLog.entityId, item.id),
        ));
      expect(audits.map((row: any) => row.action)).toContain('skip');
    }

    const claims = await db.select().from(schema.queueClaims);
    expect(claims).toHaveLength(1);
    expect(claims[0].releasedAt).not.toBeNull();
    expect(claims[0].releaseReason).toBe('anonymized');

    // L'agrégat financier et l'historique d'assignation/stage survivent.
    const dealRows = await db.select().from(schema.deals).where(eq(schema.deals.contactId, targetId));
    expect(dealRows).toHaveLength(1);
    expect(dealRows[0].amount).toBe(5000);
    expect(dealRows[0].status).toBe('signe');

    const assignments = await db
      .select()
      .from(schema.contactAssignments)
      .where(eq(schema.contactAssignments.contactId, targetId));
    expect(assignments).toHaveLength(1);
    const history = await db
      .select()
      .from(schema.contactStageHistory)
      .where(eq(schema.contactStageHistory.contactId, targetId));
    expect(history).toHaveLength(1);
    // La recommandation de la fiche CIBLE garde son statut, pas son identité.
    expect(secondReferralId).toBeGreaterThan(0);
  });

  it('journalise l’anonymisation sans jamais recopier le PII effacé', async () => {
    const rows = await auditRows(targetId, 'anonymize');
    expect(rows).toHaveLength(1);
    expect(rows[0].entity).toBe('contacts');
    expect(rows[0].actorUserId).toBe(adminId);
    expect(rows[0].before).toEqual({ anonymizedAt: null });
    expect(rows[0].after).toMatchObject({
      reason: 'Demande d’effacement RGPD du 20 octobre',
    });
    expect(rows[0].after.anonymizedAt).toBeTruthy();
    expect(rows[0].after.fields).toEqual(
      expect.arrayContaining(['phone', 'email', 'contactName', 'notes', 'placeId']),
    );
    expect(rows[0].after.counts.calls).toBe(2);

    const serialized = JSON.stringify(rows[0]);
    for (const forbidden of [
      ORIGINAL.business,
      ORIGINAL.contact,
      ORIGINAL.phone,
      ORIGINAL.email,
      ORIGINAL.notes,
      ORIGINAL.callNotes,
      ORIGINAL.noteBody,
      ORIGINAL.meetingAddress,
      ORIGINAL.referralName,
      ORIGINAL.quoteLabel,
      'Jean',
    ]) {
      expect(serialized, `PII retrouvée dans l'audit : ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('est idempotente : seconde demande 200, aucun second audit, aucune réécriture', async () => {
    const before = await auditRows(targetId, 'anonymize');
    const [beforeContact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, targetId));

    const res = await auth(request(app).post(`${URL}/${targetId}/anonymize`)).send({
      confirm: true,
      reason: 'Deuxième demande — doit être idempotente',
    });
    expect(res.status).toBe(200);
    expect(res.body.alreadyAnonymized).toBe(true);
    expect(res.body.contact.businessName).toBe(`Prospect anonymisé #${targetId}`);
    expect(res.body.contact.anonymizedAt).toBeTruthy();

    const after = await auditRows(targetId, 'anonymize');
    expect(after).toHaveLength(before.length);

    const [afterContact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, targetId));
    expect(afterContact.anonymizedAt).toEqual(beforeContact.anonymizedAt);
  });

  it('n’expose plus aucune donnée personnelle dans l’export d’après anonymisation', async () => {
    const res = await auth(request(app).get(`${URL}/${targetId}/export`));
    expect(res.status).toBe(200);

    expect(res.body.contact.businessName).toBe(`Prospect anonymisé #${targetId}`);
    expect(res.body.contact.contactName).toBeNull();
    expect(res.body.contact.phone).toBeNull();
    expect(res.body.contact.email).toBeNull();
    expect(res.body.contact.placeId).toBeNull();
    expect(res.body.contact.notes).toBeNull();

    for (const call of res.body.calls) {
      expect(call.notes).toBeNull();
      expect(call.nextStep).toBeNull();
    }
    for (const session of res.body.callSessions) {
      expect(session.notes).toBeNull();
    }
    for (const meeting of res.body.meetings) {
      expect(meeting.address).toBeNull();
      expect(meeting.notes).toBeNull();
    }
    for (const referral of res.body.referrals) {
      expect(referral.referredName).toBeNull();
      expect(referral.referredPhone).toBeNull();
      expect(referral.referredEmail).toBeNull();
    }

    const serialized = JSON.stringify(res.body);
    for (const forbidden of [
      ORIGINAL.contact,
      ORIGINAL.phone,
      ORIGINAL.email,
      ORIGINAL.callNotes,
      ORIGINAL.sessionNotes,
      ORIGINAL.noteBody,
      ORIGINAL.meetingAddress,
      ORIGINAL.meetingNotes,
      ORIGINAL.referralName,
      ORIGINAL.referralPhone,
      ORIGINAL.referralEmail,
      ORIGINAL.quoteLabel,
      ORIGINAL.activitySummary,
      ORIGINAL.alertSummary,
      ORIGINAL.requestMessage,
      ORIGINAL.requestAnswer,
    ]) {
      expect(serialized, `PII retrouvée dans l'export : ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('le service d’appel refuse un prospect anonymisé (archivé) et un prospect DNC', async () => {
    const anonymized = await auth(request(app).post('/api/calls/sessions/start'))
      .send({ contactId: targetId });
    expect(anonymized.status).toBe(409);
    expect(anonymized.body.code).toBe('archived');

    const dnc = await auth(request(app).post('/api/calls/sessions/start'))
      .send({ contactId: dncContactId });
    expect(dnc.status).toBe(409);
    expect(dnc.body.code).toBe('contact_dnc');

    // La fiche fusionnée reste refusée à l'export ? Non : l'export d'un doublon
    // est un droit d'accès (lecture), seul l'effacement est refusé. On vérifie
    // ici que l'anonymisation n'a pas, par effet de bord, anonymisé le doublon.
    const [merged] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, mergedId));
    expect(merged.anonymizedAt).toBeNull();
    expect(merged.mergedInto).toBe(targetId);
  });
});
