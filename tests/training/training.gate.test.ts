import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { applyTrainingContent } from '../../server/services/trainingContent.js';
import {
  certifyLegacyAgent,
  revokeAgentCertification,
} from '../helpers/training.js';
import {
  checkTrainingGateBatch,
  invalidateTrainingGate,
  resolveTrainingStatus,
} from '../../server/middleware/trainingGate.js';

/**
 * ============================================================================
 * GATE DE FORMATION (V2 LOT 2) — la N1 conditionne l'accès au phoning.
 * ============================================================================
 *
 * Ce que ces tests verrouillent, sur l'application Express RÉELLE (PGlite) :
 *
 *   1. un agent SANS certification N1 est REFUSÉ (403) sur `/api/queue/next`,
 *      `/api/queue/:id/claim` et `/api/calls/sessions/start`, avec un corps
 *      STRUCTURÉ (`error`, `level`, `missing`, `resumeUrl`) ;
 *   2. une tentative refusée ne MUTE RIEN : aucun claim, aucune fiche
 *      réservée, aucun ownership déplacé, aucune session d'appel ;
 *   3. un agent certifié LEGACY (la situation de tous les agents en activité
 *      avant l'académie) passe ;
 *   4. un agent certifié ASSESSMENT passe ;
 *   5. une certification RÉVOQUÉE bloque à nouveau — sur la file ET sur le
 *      démarrage d'appel, et la révocation est détectée même quand la
 *      décision était déjà en cache ;
 *   6. un ADMIN n'est jamais bloqué ;
 *   7. l'aperçu en lecture seule montre la file sans rien écrire, sans
 *      montrer ce qu'un pair holds, et sans laisser fuiter un champ interdit ;
 *   8. la tentative refusée est TRACÉE dans le journal d'audit, et l'agent
 *      n'a aucun moyen de lire ce journal ;
 *   9. le chemin chaud est mis en CACHE : une décision inchangée ne recharge
 *      pas l'état complet, et la révocation invalide le cache sans attendre.
 *
 * Le catalogue de formation est APPLIQUÉ (`applyTrainingContent`) pour que le
 * refus porte sur une situation réelle : modules non terminés, quiz non
 * réussis, jeux de rôle à publier.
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

const PASSWORD = 'training-gate-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let adminId = 0;
let managerToken = '';
let legacyAgentToken = '';
let legacyAgentId = 0;
let assessmentAgentToken = '';
let assessmentAgentId = 0;
let newAgentToken = '';
let newAgentId = 0;
let revokedAgentToken = '';
let revokedAgentId = 0;
/** Agent dédié au test du cache de décision (révoqué sur place, sans effet). */
let cacheAgentId = 0;

let campaignId = 0;
/** Fiches de la campagne : plusieurs, pour que les scénarios ne se marchent pas dessus. */
let itemIds: number[] = [];
let contactIds: number[] = [];

const auth = (req: request.Test, token: string) => req.set('Authorization', `Bearer ${token}`);

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token as string;
}

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  // La barrière de prise en main est en amont du poste d'appel : ces tests
  // portent sur le gate de FORMATION, donc l'agent est considéré comme ayant
  // terminé sa visite.
  if (role === 'agent' || role === 'demarcheur') {
    await db.insert(schema.onboardingRuns).values({
      userId: row.id as number,
      currentStep: 'chat',
      status: 'completed',
      completedAt: new Date(),
    }).onConflictDoNothing();
  }
  return row.id as number;
}

async function insertContact(businessName: string, overrides: Record<string, unknown> = {}) {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      phone: '+41 79 000 00 00',
      ...overrides,
    })
    .returning();
  return row.id as number;
}

/**
 * État complet de la file et des appels — l'empreinte qui prouve qu'une
 * tentative refusée n'a RIEN écrit.
 */
async function snapshot(): Promise<string> {
  const claims = await db.execute(sql`
    SELECT COUNT(*)::int AS count FROM queue_claims
  `);
  const items = await db.execute(sql`
    SELECT id, status, assigned_to, attempts, claimed_at, claim_expires_at
      FROM queue_items ORDER BY id
  `);
  const owners = await db.execute(sql`
    SELECT id, assigned_to FROM contacts ORDER BY id
  `);
  const sessions = await db.execute(sql`
    SELECT COUNT(*)::int AS count FROM call_sessions
  `);
  return JSON.stringify({
    claims: (claims.rows as any[])?.[0]?.count ?? 0,
    items: items.rows ?? [],
    owners: owners.rows ?? [],
    sessions: (sessions.rows as any[])?.[0]?.count ?? 0,
  });
}

async function auditRows(action: string): Promise<Array<Record<string, any>>> {
  const res = await db.execute(
    sql`SELECT id, entity, action, actor_user_id, before, after, created_at
          FROM audit_log WHERE action = ${action} ORDER BY id`,
  );
  return (res.rows ?? []) as Array<Record<string, any>>;
}

/** Le corps 403 du gate : la forme EXACTE attendue par le cockpit. */
function expectGatePayload(body: any): void {
  expect(body).toBeTruthy();
  expect(body.error).toBe('training_required');
  expect(body.level).toBe('N1');
  expect(body.resumeUrl).toBe('/training');
  expect(body.missing).toBeTruthy();
  expect(Array.isArray(body.missing.modules)).toBe(true);
  expect(Array.isArray(body.missing.quizzes)).toBe(true);
  expect(typeof body.missing.roleplays).toBe('number');
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (sqlText: string, params?: readonly unknown[]) =>
        pg.query(sqlText, params === undefined ? undefined : [...params]) as never,
      exec: (sqlText: string) => pg.exec(sqlText),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  state.db = db;

  // Catalogue de formation appliqué : le refus doit porter sur une situation
  // réelle (modules non terminés, quiz non réussis, jeux de rôle à publier).
  await applyTrainingContent(db);

  adminId = await insertUser('Admin Gate', 'admin-gate@test.ch', 'admin');
  await insertUser('Manager Gate', 'manager-gate@test.ch', 'manager');
  legacyAgentId = await insertUser('Agent Legacy', 'agent-legacy-gate@test.ch', 'agent');
  assessmentAgentId = await insertUser('Agent Assessment', 'agent-assessment-gate@test.ch', 'agent');
  newAgentId = await insertUser('Agent Neophyte', 'agent-new-gate@test.ch', 'agent');
  revokedAgentId = await insertUser('Agent Revoqué', 'agent-revoked-gate@test.ch', 'agent');
  cacheAgentId = await insertUser('Agent Cache', 'agent-cache-gate@test.ch', 'agent');
  await certifyLegacyAgent(db, cacheAgentId);

  // Legacy = reprise d'un agent déjà en activité (migration 0013).
  await certifyLegacyAgent(db, legacyAgentId);
  // Assessment = parcours validé.
  await certifyLegacyAgent(db, assessmentAgentId, { source: 'assessment', score: 92 });
  // `newAgentId` n'a AUCUNE certification : c'est l'agent créé après la
  // migration, celui que le gate doit bloquer.
  // `revokedAgentId` est certifié puis révoqué plus bas (le veto).

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne du gate', status: 'active', updatedAt: new Date() })
    .returning();
  campaignId = campaign.id;

  // Plusieurs prospects, chacun avec SA fiche : les scénarios (prise de
  // fiche, appel, aperçu) ne doivent pas se disputer la même ligne.
  for (let i = 1; i <= 5; i += 1) {
    const contact = await insertContact(`Prospect du gate ${i}`, {
      // Le téléphone est unique (contrainte base) : un numéro par prospect.
      phone: `+41 79 000 00 0${i}`,
    });
    contactIds.push(contact);
    const [item] = await db
      .insert(schema.queueItems)
      .values({ campaignId, contactId: contact, status: 'pending' })
      .returning();
    itemIds.push(item.id);
  }

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-gate@test.ch');
  managerToken = await login('manager-gate@test.ch');
  legacyAgentToken = await login('agent-legacy-gate@test.ch');
  assessmentAgentToken = await login('agent-assessment-gate@test.ch');
  newAgentToken = await login('agent-new-gate@test.ch');
  revokedAgentToken = await login('agent-revoked-gate@test.ch');
  // Le montage (migrations + catalogue de formation) est lourd : on lui laisse
  // le temps nécessaire plutôt que de le faire échouer sur une machine chargée.
}, 180_000);

afterAll(async () => {
  await pg?.close();
});

describe('Gate de formation — refus d’un agent sans N1', () => {
  it('GET /api/queue/next refuse l’agent non certifié avec un 403 structuré', async () => {
    const res = await auth(request(app).get('/api/queue/next'), newAgentToken);
    expect(res.status).toBe(403);
    expectGatePayload(res.body);
    // La situation est réelle : modules non terminés, quiz non réussis,
    // jeux de rôle à publier.
    expect(res.body.missing.modules.length).toBeGreaterThan(0);
    expect(res.body.missing.quizzes.length).toBeGreaterThan(0);
    expect(res.body.missing.roleplays).toBeGreaterThan(0);
    expect(typeof res.body.blockReason).toBe('string');
  });

  it('POST /api/queue/:id/claim refuse l’agent non certifié', async () => {
    const res = await auth(request(app).post(`/api/queue/${itemIds[0]}/claim`), newAgentToken);
    expect(res.status).toBe(403);
    expectGatePayload(res.body);
  });

  it('POST /api/calls/sessions/start refuse l’agent non certifié', async () => {
    const res = await auth(request(app).post('/api/calls/sessions/start'), newAgentToken).send({
      contactId: contactIds[0],
    });
    expect(res.status).toBe(403);
    expectGatePayload(res.body);
  });

  it('une tentative refusée ne mute RIEN', async () => {
    const before = await snapshot();

    await auth(request(app).get('/api/queue/next'), newAgentToken);
    await auth(request(app).post(`/api/queue/${itemIds[0]}/claim`), newAgentToken);
    await auth(request(app).post('/api/calls/sessions/start'), newAgentToken).send({
      contactId: contactIds[0],
    });

    const after = await snapshot();
    expect(after).toBe(before);
    // Explicite, pour que le.failed soit lisible : aucune ligne de claim,
    // aucune session d'appel, la fiche toujours « pending » et non assignée.
    expect(JSON.parse(after).claims).toBe(0);
    expect(JSON.parse(after).sessions).toBe(0);
    expect(JSON.parse(after).items[0].status).toBe('pending');
    expect(JSON.parse(after).items[0].assigned_to ?? null).toBeNull();
  });
});

describe('Gate de formation — agents certifiés', () => {
  it('un agent certifié LEGACY prend une fiche normalement', async () => {
    const res = await auth(request(app).get('/api/queue/next'), legacyAgentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(itemIds).toContain(res.body.item.id);
    expect(contactIds).toContain(res.body.contact.id);
    expect(res.body.claim).toBeTruthy();
  });

  it('un agent certifié ASSESSMENT démarre un appel normalement', async () => {
    // Une fiche que personne n'a encore prise : l'agent assessment démarre
    // l'appel sans être bloqué par le gate.
    const res = await auth(request(app).post('/api/calls/sessions/start'), assessmentAgentToken).send({
      contactId: contactIds[1],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.session).toBeTruthy();
  });

  it('une certification RÉVOQUÉE bloque à nouveau', async () => {
    await certifyLegacyAgent(db, revokedAgentId);

    // D'abord : l'agent passe (et la décision est mise en cache).
    const allowed = await auth(request(app).get('/api/queue/next'), revokedAgentToken);
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);

    // Puis : la révocation est un VETO. Elle doit être vue IMMÉDIATEMENT,
    // sans attendre l'expiration du cache de décision.
    await revokeAgentCertification(db, revokedAgentId, 'Révocation de test');
    const blocked = await auth(request(app).get('/api/queue/next'), revokedAgentToken);
    expect(blocked.status).toBe(403);
    expectGatePayload(blocked.body);
    expect(
      (blocked.body.details ?? []).some((item: any) => item.code === 'certification_revoked'),
      JSON.stringify(blocked.body),
    ).toBe(true);

    // Une nouvelle certification lève le veto.
    await certifyLegacyAgent(db, revokedAgentId, { source: 'admin_override' });
    const allowedAgain = await auth(request(app).get('/api/queue/next'), revokedAgentToken);
    expect(allowedAgain.status, JSON.stringify(allowedAgain.body)).toBe(200);
  });

  it('la révocation bloque AUSSI le démarrage d’appel', async () => {
    // Le gate est partagé par les routes gardées : la révocation n'ouvre pas
    // une porte par la porte de service.
    await revokeAgentCertification(db, revokedAgentId, 'Révocation de test');
    const res = await auth(request(app).post('/api/calls/sessions/start'), revokedAgentToken).send({
      contactId: contactIds[2],
    });
    expect(res.status).toBe(403);
    expectGatePayload(res.body);
  });

  it('un ADMIN n’est jamais bloqué par le gate', async () => {
    // Une fiche sans session ouverte : l'admin n'est pas soumis au gate.
    const res = await auth(request(app).post('/api/calls/sessions/start'), adminToken).send({
      contactId: contactIds[4],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.error).toBeUndefined();
  });
});

describe('Gate de formation — contrôle batch', () => {
  it('répond pour plusieurs agents en un seul passage', async () => {
    const decisions = await checkTrainingGateBatch([
      { userId: legacyAgentId, role: 'agent' },
      { userId: newAgentId, role: 'agent' },
      { userId: adminId, role: 'admin' },
    ]);

    // Une entrée par agent demandé.
    expect(decisions.size).toBe(3);
    // Le certifié legacy passe.
    expect(decisions.get(legacyAgentId)?.certified).toBe(true);
    expect(decisions.get(legacyAgentId)?.payload).toBeNull();
    // Le nouveau compte est bloqué, avec le même 403 structuré.
    expect(decisions.get(newAgentId)?.certified).toBe(false);
    expect(decisions.get(newAgentId)?.payload?.error).toBe('training_required');
    expect(decisions.get(newAgentId)?.payload?.resumeUrl).toBe('/training');
    // L'admin n'est jamais bloqué.
    expect(decisions.get(adminId)?.admin).toBe(true);
    expect(decisions.get(adminId)?.certified).toBe(true);
  });
});

describe('Gate de formation — chemin chaud (cache à empreinte)', () => {
  it('une décision inchangée ne recharge pas l’état complet', async () => {
    // On compte les requêtes SQL RÉELLEMENT envoyées : le chemin chaud
    // (`/queue/next`, `/calls/sessions/start`) ne doit pas payer le chargement
    // complet de l'état de formation à chaque appel.
    const originalExecute = (db as any).execute.bind(db);
    let queries = 0;
    (db as any).execute = (...args: unknown[]) => {
      queries += 1;
      return originalExecute(...args);
    };

    try {
      // Cache vide : l'état complet est chargé.
      invalidateTrainingGate(cacheAgentId);
      queries = 0;
      const first = await resolveTrainingStatus(cacheAgentId);
      expect(first.certified).toBe(true);
      const fullLoad = queries;
      expect(fullLoad).toBeGreaterThan(1);

      // Cache valide, empreinte inchangée : UNE seule requête (la lecture de
      // l'empreinte de certification), pas le chargement complet.
      queries = 0;
      const second = await resolveTrainingStatus(cacheAgentId);
      expect(second.certified).toBe(true);
      expect(queries).toBe(1);

      // La RÉVOCATION est un VETO : elle change l'empreinte, donc l'état
      // complet est rechargé immédiatement — sans attendre l'expiration du TTL.
      await revokeAgentCertification(db, cacheAgentId, 'Révocation pour le cache');
      queries = 0;
      const third = await resolveTrainingStatus(cacheAgentId);
      expect(third.certified).toBe(false);
      expect(queries).toBeGreaterThan(1);
    } finally {
      (db as any).execute = originalExecute;
      invalidateTrainingGate(cacheAgentId);
    }
  });
});

describe('Gate de formation — lecture seule et trace', () => {
  it('GET /api/queue/preview montre la file sans rien écrire', async () => {
    const before = await snapshot();

    const res = await auth(request(app).get('/api/queue/preview'), newAgentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.readOnly).toBe(true);
    expect(res.body.certified).toBe(false);
    expect(res.body.resumeUrl).toBe('/training');
    expect(Array.isArray(res.body.queue)).toBe(true);
    // L'aperçu montre CE QUI ATTEND l'agent : des fiches de la campagne, non
    // encore prises, et AUCUNE des fiches déjà réservées par un pair.
    expect(res.body.queue.length).toBeGreaterThan(0);
    for (const lead of res.body.queue) {
      expect(lead.campaign.id).toBe(campaignId);
      expect(contactIds).toContain(lead.contact.id);
    }

    const after = await snapshot();
    expect(after).toBe(before);
  });

  it('l’aperçu ne renvoie que les champs autorisés pour un agent', async () => {
    // L'aperçu est une réponse AGENT : il passe par la projection de champs.
    // Sans cela, l'aperçu deviendrait une voie de contournement de la
    // politique de confidentialité.
    const res = await auth(request(app).get('/api/queue/preview'), newAgentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const forbidden = [
      'dealValue',
      'revenue',
      'amount',
      'dealsTotal',
      'totalRevenue',
      'createdBy',
      'created_by',
      'archivedBy',
      'placeId',
      'latitude',
      'longitude',
      'detailUrl',
    ];
    const contacts = [
      ...res.body.queue.map((lead: any) => lead.contact),
      ...res.body.portfolio,
    ];
    for (const contact of contacts) {
      for (const field of forbidden) {
        expect(Object.prototype.hasOwnProperty.call(contact, field), field).toBe(false);
      }
    }
  });

  it('l’aperçu reste accessible après plusieurs rafraîchissements', async () => {
    const before = await snapshot();
    for (let i = 0; i < 3; i += 1) {
      const res = await auth(request(app).get('/api/queue/preview'), newAgentToken);
      expect(res.status).toBe(200);
    }
    expect(await snapshot()).toBe(before);
  });

  it('l’aperçu ne montre pas une fiche de portefeuille prise par un pair', async () => {
    // Un prospect du PORTEFEUILLE de l'agent bloqué (attribué à lui, hors
    // campagne active), actuellement pris en charge par un pair.
    //
    // La campagne qui le portait est FERMÉE : le prospect n'est donc pas
    // filtré par la règle « pas de fiche dans une campagne non close ». Ce
    // qui l'exclut de l'aperçu est UNIQUEMENT le claim actif du pair — la
    // même prédiction que `claimPortfolioLead` applique à la prise en charge.
    // Un aperçu qui montrerait une fiche impossible à prendre serait un
    // mensonge : l'agent en formation n'a pas le droit de le vérifier.
    const peerContactId = await insertContact('Prospect du portefeuille partagé', {
      assignedTo: newAgentId,
      phone: '+41 79 000 00 99',
    });
    const [closedCampaign] = await db
      .insert(schema.campaigns)
      .values({ name: 'Campagne close du gate', status: 'closed', updatedAt: new Date() })
      .returning();
    const [peerItem] = await db
      .insert(schema.queueItems)
      .values({ campaignId: closedCampaign.id, contactId: peerContactId, status: 'claimed' })
      .returning();
    // Les bornes du claim viennent de l'HORLOGE DE LA BASE, exactement comme en
    // production (`server/services/queue.ts` recopie `claimed_at`/`expires_at`
    // depuis la ligne du item). Un `new Date()` applicatif diverge du fuseau de
    // PGlite — et le claim du pair passerait alors pour EXPIRÉ : le test
    // vérifierait autre chose que ce qu'il prétend vérifier.
    await db.execute(sql`
      INSERT INTO queue_claims (queue_item_id, user_id, claimed_at, expires_at, contact_reassigned)
      SELECT ${peerItem.id}, ${legacyAgentId}, NOW(), NOW() + INTERVAL '1 hour', FALSE
    `);

    const before = await snapshot();
    const res = await auth(request(app).get('/api/queue/preview'), newAgentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const portfolioIds = (res.body.portfolio ?? []).map((contact: any) => contact.id);
    expect(portfolioIds).not.toContain(peerContactId);

    // Et l'aperçu n'a rien écrit au passage.
    expect(await snapshot()).toBe(before);
  });

  it('la tentative refusée est tracée dans le journal d’audit', async () => {
    const before = (await auditRows('phoning_blocked')).length;

    await auth(request(app).get('/api/queue/next'), newAgentToken);

    const rows = await auditRows('phoning_blocked');
    expect(rows.length).toBe(before + 1);

    const row = rows[rows.length - 1];
    expect(row.entity).toBe('training_gate');
    // QUI : l'agent refusé.
    expect(Number(row.actor_user_id)).toBe(newAgentId);
    // QUAND : l'horodatage est posé par la base.
    expect(row.created_at).toBeTruthy();
    // CE QUI MANQUAIT : le détail du manque, pas un simple « refus ».
    expect(row.after).toBeTruthy();
    expect(row.after.level).toBe('N1');
    expect(row.after.missing).toBeTruthy();
    expect(Array.isArray(row.after.missing.modules)).toBe(true);
    expect(Array.isArray(row.after.missing.quizzes)).toBe(true);
    expect(typeof row.after.missing.roleplays).toBe('number');
    expect(row.after.resumeUrl).toBe('/training');
  });

  it('l’agent ne peut pas lire le journal d’audit', async () => {
    const res = await auth(request(app).get('/api/admin/audit'), newAgentToken);
    expect(res.status).toBe(403);
  });
});

/**
 * C6 — L'ADMIN UTILISE LE COCKPIT DE PHONING.
 *
 * Le gate de formation dispense déjà l'admin (aucune certification requise).
 * Ce qui bloquait encore, c'était la garde de rôle `requireRole('agent')` sur
 * `/next`, `/:id/claim` (et les routes de cockpit `/preview`, `/:id/undo-skip`).
 * Ces tests figent le nouveau contrat :
 *   - l'admin obtient une fiche (200) et peut en claim une (200) ;
 *   - les règles métier restent intactes : il ne vole PAS le claim actif d'un
 *     agent (409 `not_available`, titulaire inchangé) ;
 *   - un manager n'obtient JAMAIS d'item de campagne : il est servi en mode
 *     portefeuille seul (204 sans contact attribué ici) et le claim direct
 *     d'une fiche reste 403 ; sans jeton c'est 401 (authMiddleware, avant la
 *     garde de rôle).
 */
describe('Cockpit admin — accès à la file sans affaiblir les règles agent', () => {
  let adminCampaignId = 0;
  const adminItemIds: number[] = [];
  let adminNextItemId = 0;

  beforeAll(async () => {
    const [campaign] = await db
      .insert(schema.campaigns)
      .values({ name: 'Campagne cockpit admin', status: 'active', updatedAt: new Date() })
      .returning();
    adminCampaignId = campaign.id;

    for (let i = 1; i <= 2; i += 1) {
      const [contact] = await db
        .insert(schema.contacts)
        .values({
          businessName: `Prospect admin ${i}`,
          city: 'Lausanne',
          activity: 'menuiserie',
          source: 'google_maps',
          phone: `+41 79 100 00 0${i}`,
        })
        .returning();
      const [item] = await db
        .insert(schema.queueItems)
        .values({ campaignId: adminCampaignId, contactId: contact.id, status: 'pending' })
        .returning();
      adminItemIds.push(item.id);
    }
  });

  it('GET /api/queue/next sert une fiche à l’admin (pas de 403)', async () => {
    const res = await auth(
      request(app).get('/api/queue/next').query({ campaignId: adminCampaignId }),
      adminToken,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.item.campaignId).toBe(adminCampaignId);
    expect(res.body.item.status).toBe('claimed');
    expect(res.body.claim.userId).toBe(adminId);
    adminNextItemId = res.body.item.id;
  });

  it('POST /api/queue/:id/claim permet à l’admin de prendre une fiche', async () => {
    const itemId = adminItemIds.find((id) => id !== adminNextItemId);
    expect(itemId, 'une fiche pending doit rester disponible').toBeTruthy();

    const res = await auth(request(app).post(`/api/queue/${itemId}/claim`), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.item.id).toBe(itemId);
    expect(res.body.claim.userId).toBe(adminId);
  });

  it('l’admin ne vole pas le claim actif d’un agent', async () => {
    // Claim d'agent dédié, créé ici pour être indépendant de l'ordre des
    // tests : l'admin ne doit ni le voir comme disponible ni le réclamer.
    const [contact] = await db
      .insert(schema.contacts)
      .values({
        businessName: 'Prospect tenu par un agent',
        city: 'Lausanne',
        activity: 'menuiserie',
        source: 'google_maps',
        phone: '+41 79 100 00 99',
        assignedTo: legacyAgentId,
      })
      .returning();
    const [item] = await db
      .insert(schema.queueItems)
      .values({
        campaignId: adminCampaignId,
        contactId: contact.id,
        status: 'claimed',
        assignedTo: legacyAgentId,
      })
      .returning();
    await db.execute(sql`
      INSERT INTO queue_claims (queue_item_id, user_id, claimed_at, expires_at, contact_reassigned)
      VALUES (${item.id}, ${legacyAgentId}, NOW(), NOW() + INTERVAL '1 hour', TRUE)
    `);

    const res = await auth(request(app).post(`/api/queue/${item.id}/claim`), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.reason).toBe('not_available');

    const after = await db.execute(sql`
      SELECT user_id FROM queue_claims
       WHERE queue_item_id = ${item.id} AND released_at IS NULL
    `);
    const holders = ((after as { rows?: any[] }).rows ?? []) as Array<Record<string, any>>;
    expect(holders).toHaveLength(1);
    expect(Number(holders[0].user_id)).toBe(legacyAgentId);
  });

  it('un manager est servi en portefeuille seul, jamais depuis la file', async () => {
    // Contrat MP-1 : le manager prospecte UNIQUEMENT ses contacts assignés.
    // Aucun contact ne lui est attribué dans ce montage : `/next` répond donc
    // 204 « rien à prendre » — pas 403 (son rôle est accepté) et surtout
    // jamais un item de campagne.
    const pendingBefore = await db.execute(sql`
      SELECT COUNT(*)::int AS count FROM queue_items
       WHERE campaign_id = ${adminCampaignId} AND status = 'pending'
    `);
    const before = await snapshot();

    const next = await auth(request(app).get('/api/queue/next'), managerToken);
    expect(next.status, JSON.stringify(next.body)).toBe(204);
    expect(next.headers['x-queue-reason']).toBe('no_items');

    // Aucune écriture : la fiche de campagne n'est ni claimée, ni réservée,
    // ni consommée (statut, attempts, assigned_to, queue_claims inchangés).
    expect(await snapshot()).toBe(before);
    const pendingAfter = await db.execute(sql`
      SELECT COUNT(*)::int AS count FROM queue_items
       WHERE campaign_id = ${adminCampaignId} AND status = 'pending'
    `);
    expect(Number((pendingAfter.rows as any[])[0].count)).toBe(
      Number((pendingBefore.rows as any[])[0].count),
    );

    // L'isolation manager reste stricte : le claim direct d'une fiche de
    // campagne est toujours refusé.
    const claim = await auth(
      request(app).post(`/api/queue/${adminItemIds[0]}/claim`),
      managerToken,
    );
    expect(claim.status).toBe(403);
  });

  it('sans jeton, la file reste inaccessible (401)', async () => {
    const res = await request(app).get('/api/queue/next');
    expect(res.status).toBe(401);
  });
});
