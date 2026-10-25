import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * E0.2 — contrat de métriques unique.
 *
 * On exerce l'application Express RÉELLE sur PGlite. Le scénario contient
 * volontairement tous les cas qui faisaient diverger les écrans :
 *   - étape terminale joignable (compte dans le portefeuille, exclue du board) ;
 *   - étape terminale DNC / sans téléphone (exclue aussi du board, priorité
 *     terminal dans la partition) ;
 *   - DNC à étape ouverte ;
 *   - téléphone manquant à étape ouverte, y compris un téléphone fait
 *     uniquement d'espaces (même règle btrim que la liste Prospects) ;
 *   - fiche archivée et fiche fusionnée ;
 *   - fiche non assignée et fiche d'un autre agent (périmètre strict) ;
 *   - 55 fiches dans la même colonne pour prouver que le plafond de 50 cartes
 *     ne change pas les totaux.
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

const PASSWORD = 'metrics-password';
const CAP_STAGE_COUNT = 55;

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentAToken = '';
let agentBToken = '';
let adminId = 0;
let agentAId = 0;
let agentBId = 0;
let contactSeq = 0;

const auth = (req: request.Test, token: string) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string) {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string, overrides: Record<string, unknown> = {}) {
  contactSeq += 1;
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      contactName: `Contact ${businessName}`,
      phone: `+4121${String(contactSeq).padStart(7, '0')}`,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      stage: 'contacte',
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

  adminId = await insertUser('Admin Metrics', 'admin@metrics.test', 'admin');
  agentAId = await insertUser('Agent A Metrics', 'agent-a@metrics.test', 'agent');
  agentBId = await insertUser('Agent B Metrics', 'agent-b@metrics.test', 'agent');

  // --- Agent A : le cœur du scénario -------------------------------------
  await insertContact('A ouvert joignable 1', { assignedTo: agentAId, stage: 'contacte' });
  await insertContact('A ouvert joignable 2', { assignedTo: agentAId, stage: 'interesse' });
  await insertContact('A ouvert DNC', { assignedTo: agentAId, stage: 'contacte', dnc: 1 });
  await insertContact('A ouvert sans telephone', { assignedTo: agentAId, stage: 'rdv_programme', phone: null });
  await insertContact('A ouvert telephone espaces', { assignedTo: agentAId, stage: 'contacte', phone: '   ' });
  await insertContact('A signe joignable', { assignedTo: agentAId, stage: 'signe' });
  await insertContact('A perdu joignable', { assignedTo: agentAId, stage: 'perdu' });
  await insertContact('A perdu DNC', { assignedTo: agentAId, stage: 'perdu', dnc: 1 });
  await insertContact('A signe sans telephone', { assignedTo: agentAId, stage: 'signe', phone: null });
  await insertContact('A archive', { assignedTo: agentAId, stage: 'contacte', archivedAt: new Date() });
  await insertContact('A fusionne', { assignedTo: agentAId, stage: 'contacte', mergedInto: 1, archivedAt: new Date() });

  // Les 55 fiches qui déclenchent le plafond de cartes de la colonne identifie.
  for (let i = 0; i < CAP_STAGE_COUNT; i += 1) {
    await insertContact(`A identifie ${i + 1}`, { assignedTo: agentAId, stage: 'identifie' });
  }

  // --- Hors périmètre d'A -------------------------------------------------
  await insertContact('B ouvert joignable', { assignedTo: agentBId, stage: 'contacte' });
  await insertContact('File partagee', { assignedTo: null, stage: 'contacte' });
  await insertContact('Admin ouvert joignable', { assignedTo: adminId, stage: 'contacte' });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin@metrics.test');
  agentAToken = await login('agent-a@metrics.test');
  agentBToken = await login('agent-b@metrics.test');
});

afterAll(async () => {
  await pg?.close();
});

describe('E0.2 — contrat de métriques', () => {
  it('expose les définitions et des totaux qui se réconcilient (agent A)', async () => {
    const res = await auth(request(app).get('/api/metrics/contacts'), agentAToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const m = res.body;
    expect(m.scope).toEqual({ kind: 'agent', userId: agentAId });
    expect(m.definitions.portfolio).toContain('dnc');
    expect(m.totals).toMatchObject({
      all: 66,
      active: 64,
      portfolio: 59,
      pipeline: 57,
      terminal: 4,
      hiddenTerminal: 2,
      dnc: 2,
      missingPhone: 3,
      archived: 2,
      merged: 1,
    });
    expect(m.exclusions.open).toEqual({ terminal: 4, dnc: 1, missingPhone: 2 });
    expect(m.exclusions.total).toBe(m.totals.active - m.totals.pipeline);
    expect(m.exclusions.activeMinusPipeline).toBe(7);
    // 55 fiches dans identifie + 2 portefeuille ouvert = 57 pipeline.
    expect(m.byStage.identifie.portfolio).toBe(CAP_STAGE_COUNT);
    expect(m.byStage.contacte.portfolio).toBe(1); // l'autre contacte est DNC
    expect(m.byStage.interesse.portfolio).toBe(1);
    expect(m.byStage.signe.portfolio).toBe(1); // le signé sans téléphone est exclu
    expect(m.byStage.perdu.portfolio).toBe(1); // le perdu DNC est exclu
  });

  it('garde le périmètre agent strict : ni autre agent, ni file partagée, ni admin', async () => {
    const [a, b, admin] = await Promise.all([
      auth(request(app).get('/api/metrics/contacts'), agentAToken),
      auth(request(app).get('/api/metrics/contacts'), agentBToken),
      auth(request(app).get('/api/metrics/contacts'), adminToken),
    ]);

    expect(a.body.totals.all).toBe(66);
    expect(b.body.totals.all).toBe(1);
    expect(b.body.totals.portfolio).toBe(1);
    expect(admin.body.scope).toEqual({ kind: 'admin', userId: adminId });
    expect(admin.body.totals).toMatchObject({
      all: 69,
      active: 67,
      portfolio: 62,
      pipeline: 60,
      terminal: 4,
      hiddenTerminal: 2,
      dnc: 2,
      missingPhone: 3,
      archived: 2,
      merged: 1,
    });
    // L'admin voit la file partagée et son propre prospect, l'agent non.
    expect(admin.body.totals.all - a.body.totals.all).toBe(3);
  });

  it('donne le même nombre avec les mêmes filtres dans Prospects, Pipeline et le dashboard', async () => {
    const agentHeaders = { Authorization: `Bearer ${agentAToken}` };

    const [metrics, list, pipeline, summary, funnel, dashboardPipeline] = await Promise.all([
      request(app).get('/api/metrics/contacts').set(agentHeaders),
      request(app).get('/api/contacts?limit=1&reach=true&dnc=exclude&archived=exclude').set(agentHeaders),
      request(app).get('/api/contacts/pipeline').set(agentHeaders),
      request(app).get('/api/dashboard/summary').set(agentHeaders),
      request(app).get('/api/dashboard/funnel').set(agentHeaders),
      request(app).get('/api/dashboard/pipeline').set(agentHeaders),
    ]);

    for (const res of [metrics, list, pipeline, summary, funnel, dashboardPipeline]) {
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }

    const totals = metrics.body.totals;
    // Prospects : filtre par défaut d'un agent = actif, non DNC, joignable.
    expect(list.body.total).toBe(totals.portfolio);
    // Pipeline : 5 étapes ouvertes, même portefeuille actionnable.
    expect(pipeline.body.total).toBe(totals.pipeline);
    expect(summary.body.contacts.total).toBe(totals.portfolio);
    // Entonnoir : le premier étage EST le portefeuille, pas le stock brut.
    expect(funnel.body.steps[0].value).toBe(totals.portfolio);
    // Dashboard pipeline : somme des 7 étapes = portefeuille complet.
    const dashboardStageSum = Object.values(dashboardPipeline.body.pipeline as Record<string, number>)
      .reduce((sum, n) => sum + Number(n), 0);
    expect(dashboardStageSum).toBe(totals.portfolio);
    expect(dashboardPipeline.body.metrics.totals.portfolio).toBe(totals.portfolio);
  });

  it('ventile explicitement terminal, DNC et téléphone manquant', async () => {
    const res = await auth(request(app).get('/api/metrics/contacts'), agentAToken);
    const m = res.body;

    // Les 4 terminales sont toutes exclues du board, dont 2 seulement sont
    // joignables et non DNC : `terminal` et `hiddenTerminal` ne se confondent pas.
    expect(m.totals.terminal).toBe(4);
    expect(m.totals.hiddenTerminal).toBe(2);
    expect(m.exclusions.open.terminal).toBe(4);
    // DNC et téléphone manquant comptent toutes étapes dans `totals`, mais la
    // partition du pipeline leur retire les terminales (priorité terminal).
    expect(m.totals.dnc).toBe(2);
    expect(m.exclusions.open.dnc).toBe(1);
    expect(m.totals.missingPhone).toBe(3);
    expect(m.exclusions.open.missingPhone).toBe(2);
  });

  it('ne laisse pas le plafond de 50 cartes modifier les totaux', async () => {
    const res = await auth(request(app).get('/api/contacts/pipeline'), agentAToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const identifie = res.body.buckets.identifie;
    expect(identifie.total).toBe(CAP_STAGE_COUNT);
    expect(identifie.cards).toHaveLength(50);
    // Le total de l'API ne peut pas être déduit du nombre de cartes.
    const cardsLoaded = Object.values(res.body.buckets as Record<string, { cards: any[] }>)
      .reduce((sum, bucket) => sum + bucket.cards.length, 0);
    expect(cardsLoaded).toBeLessThan(res.body.total);
    expect(res.body.total).toBe(res.body.metrics.totals.pipeline);
    expect(res.body.cardLimit).toBe(50);
    // Ancien bug : total - cartes était présenté comme des signés/perdus.
    expect(res.body.total - cardsLoaded).not.toBe(res.body.metrics.totals.hiddenTerminal);

    const withTerminal = await auth(
      request(app).get('/api/contacts/pipeline?includeTerminal=1'),
      agentAToken,
    );
    expect(withTerminal.status, JSON.stringify(withTerminal.body)).toBe(200);
    expect(withTerminal.body.total).toBe(withTerminal.body.metrics.totals.portfolio);
    expect(withTerminal.body.buckets.signe.total).toBe(1);
    expect(withTerminal.body.buckets.perdu.total).toBe(1);
  });

  it('refuse les métriques sans jeton', async () => {
    const res = await request(app).get('/api/metrics/contacts');
    expect(res.status).toBe(401);
  });
});
