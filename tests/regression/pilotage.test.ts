import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { getPersonalKpis } from '../../server/services/kpis.js';
import { certifyLegacyAgent, revokeAgentCertification } from '../helpers/training.js';
import {
  DataQualityBlock,
  TrainingPerformanceBlock,
  dataQualityCounters,
} from '../../src/pages/AdminPilotagePage';

/**
 * PILOTAGE — FORMATION × PERFORMANCE (V2, lot 5).
 *
 * Ce que ces tests verrouillent :
 *
 *   1. le résumé ne porte PLUS le bloc `training` vestigial (la console est la
 *      source unique ; deux agrégats de certification pourraient diverger) ;
 *   2. l'admin reçoit des cohortes `certified` / `in_progress` / `blocked`
 *      calculées par le serveur ;
 *   3. un agent reçoit une structure VIDE — jamais la performance d'un pair,
 *      jamais une réponse de quiz ni un message ;
 *   4. l'affectation suit les règles N1 : certification active (toute source),
 *      parcours commencé, révocation = veto ;
 *   5. le garde-fou petit échantillon masque les taux (null, pas 0) ;
 *   6. les totaux se réconcilient avec `getPersonalKpis` ;
 *   7. le bloc UI se rend pour l'admin et PAS pour l'agent ;
 *   8. les compteurs de qualité pointent vers de vrais filtres Prospects —
 *      et n'inventent pas de lien quand le filtre n'existe pas.
 *
 * L'application Express réelle est exercée contre PGlite : aucun accès réseau,
 * aucune base de production, aucune DATABASE_URL.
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

const PASSWORD = 'pilotage-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let inProgressToken = '';

let adminId = 0;
let certifiedAId = 0;
let certifiedBId = 0;
let certifiedCId = 0;
let inProgressId = 0;
let blockedId = 0;
let revokedId = 0;

/** Un contact par agent : les deals et appels doivent pointer une fiche. */
const contactIds = new Map<number, number>();

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

const auth = (req: request.Test) => req.set('Authorization', `Bearer ${adminToken}`);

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

  const hash = await hashPassword(PASSWORD);

  const [admin] = await db
    .insert(schema.users)
    .values({ name: 'Admin Pilotage', email: 'admin@pilotage.test', password: hash, role: 'admin' })
    .returning();
  adminId = admin.id;

  const created: Array<{ id: number; name: string; email: string }> = [];
  for (const entry of [
    { name: 'Certifié A', email: 'cert-a@pilotage.test' },
    { name: 'Certifié B', email: 'cert-b@pilotage.test' },
    { name: 'Certifié C', email: 'cert-c@pilotage.test' },
    { name: 'Parcours en cours', email: 'in-progress@pilotage.test' },
    { name: 'Bloqué sans activité', email: 'blocked@pilotage.test' },
    { name: 'Révoqué', email: 'revoked@pilotage.test' },
  ]) {
    const [user] = await db
      .insert(schema.users)
      .values({ ...entry, password: hash, role: 'agent' })
      .returning();
    created.push(user);
  }

  [certifiedAId, certifiedBId, certifiedCId, inProgressId, blockedId, revokedId] = created.map(
    (user) => user.id,
  );

  // Trois certifiés N1 actifs : la cohorte dépasse le garde-fou (< 3).
  await certifyLegacyAgent(db, certifiedAId);
  await certifyLegacyAgent(db, certifiedBId, { source: 'assessment' });
  await certifyLegacyAgent(db, certifiedCId, { source: 'admin_override' });

  // Révoqué : certification legacy PUIS révocation. Le veto doit le classer
  // « bloqué », même si son parcours avait commencé.
  await certifyLegacyAgent(db, revokedId);
  await revokeAgentCertification(db, revokedId, 'Écart de conformité');

  // Depuis la migration 0029, tout module/leçon appartient à un programme
  // (`program_id` NOT NULL). Le programme historique `crm-n1` est backfillé par
  // la migration : on y rattache la fixture, comme le contenu legacy réel.
  const legacyProgram = await db
    .select({ id: schema.trainingPrograms.id })
    .from(schema.trainingPrograms)
    .where(eq(schema.trainingPrograms.key, 'crm-n1'))
    .limit(1);
  const legacyProgramId = legacyProgram[0]!.id;

  // Un module publié + une leçon vue : c'est la trace qui distingue
  // « parcours en cours » de « bloqué sans activité ».
  const [trainingModule] = await db
    .insert(schema.trainingModules)
    .values({
      programId: legacyProgramId,
      key: 'm-pilotage-test',
      title: 'Module Pilotage',
      objective: 'Vérifier la cohorte en cours',
      isRequired: true,
      isPublished: true,
    })
    .returning();
  const [lesson] = await db
    .insert(schema.trainingLessons)
    .values({
      programId: legacyProgramId,
      moduleId: trainingModule.id,
      key: 'l-pilotage-test',
      title: 'Leçon vue',
      body: 'Contenu de test',
      kind: 'lesson',
      isPublished: true,
    })
    .returning();
  await db.insert(schema.trainingLessonProgress).values({
    userId: inProgressId,
    lessonId: lesson.id,
    status: 'in_progress',
    lastSeenAt: new Date(),
  });

  // Un contact par agent (les deals et appels y sont rattachés).
  for (const userId of created.map((user) => user.id)) {
    const [contact] = await db
      .insert(schema.contacts)
      .values({
        businessName: `Prospect ${userId}`,
        phone: `+4121000${String(userId).padStart(4, '0')}`,
        stage: 'contacte',
        assignedTo: userId,
      })
      .returning();
    contactIds.set(userId, contact.id);
  }

  const call = (userId: number, result: string) => ({
    contactId: contactIds.get(userId)!,
    userId,
    result,
    date: new Date(),
    duration: result === 'pas_decroche' ? 0 : 90,
  });
  const deal = (userId: number) => ({
    contactId: contactIds.get(userId)!,
    amount: 1500,
    status: 'signe',
    assignedTo: userId,
    signedAt: new Date(),
  });

  // Certifiés : 2 appels chacun (1 RDV + 1 intéressé), 2 deals au total.
  await db.insert(schema.calls).values([
    call(certifiedAId, 'rdv_obtenu'),
    call(certifiedAId, 'interesse'),
    call(certifiedBId, 'rdv_obtenu'),
    call(certifiedBId, 'interesse'),
    call(certifiedCId, 'rdv_obtenu'),
    call(certifiedCId, 'interesse'),
    // En cours : 1 RDV + 1 non-réponse.
    call(inProgressId, 'rdv_obtenu'),
    call(inProgressId, 'pas_decroche'),
    // Révoqué : un appel réel, mais la cohorte reste « bloquée ».
    call(revokedId, 'interesse'),
  ]);
  await db.insert(schema.deals).values([deal(certifiedAId), deal(certifiedCId)]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin@pilotage.test');
  inProgressToken = await login('in-progress@pilotage.test');
});

afterAll(async () => {
  await pg?.close();
});

function cohort(body: any, key: 'certified' | 'in_progress' | 'blocked') {
  return body.trainingPerformance.cohorts.find((entry: any) => entry.key === key);
}

describe('Pilotage — formation × performance', () => {
  it('l’admin reçoit les trois cohortes et leurs totaux', async () => {
    const res = await auth(request(app).get('/api/dashboard/summary'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // Vague 4 : la table par agent a son endpoint (cache 60 s), hors résumé.
    const agentsRes = await auth(request(app).get('/api/dashboard/agent-performance'));
    expect(agentsRes.status, JSON.stringify(agentsRes.body)).toBe(200);

    const payload = res.body.trainingPerformance;
    expect(payload.scope).toBe('admin');
    expect(payload.smallSampleThreshold).toBe(3);
    expect(payload.caveat).toContain('Corrélation, pas causalité');
    expect(payload.period.from).toBe(res.body.funnel.period.from);
    expect(payload.period.to).toBe(res.body.funnel.period.to);

    expect(payload.cohorts.map((entry: any) => entry.key)).toEqual([
      'certified',
      'in_progress',
      'blocked',
    ]);

    const certified = cohort(res.body, 'certified');
    expect(certified.agentCount).toBe(3);
    expect(certified.calls).toBe(6);
    expect(certified.reached).toBe(6);
    expect(certified.rdv).toBe(3);
    expect(certified.deals).toBe(2);
    expect(certified.conversion).toBeCloseTo(0.5);
    expect(certified.perAgent.calls).toBeCloseTo(2);
    expect(certified.perAgent.rdv).toBeCloseTo(1);
    expect(certified.perAgent.deals).toBeCloseTo(2 / 3);
    expect(certified.agents.map((agent: any) => agent.userId).sort((a: number, b: number) => a - b)).toEqual(
      [certifiedAId, certifiedBId, certifiedCId].sort((a, b) => a - b),
    );

    const inProgress = cohort(res.body, 'in_progress');
    expect(inProgress.agentCount).toBe(1);
    expect(inProgress.calls).toBe(2);
    expect(inProgress.reached).toBe(1);
    expect(inProgress.rdv).toBe(1);

    const blocked = cohort(res.body, 'blocked');
    expect(blocked.agentCount).toBe(2);
    expect(blocked.calls).toBe(1);
    expect(blocked.rdv).toBe(0);

    // Totaux = somme des cohortes, et même population que la table par agent.
    expect(payload.totals.agents).toBe(6);
    expect(payload.totals.calls).toBe(9);
    expect(payload.totals.rdv).toBe(4);
    expect(payload.totals.deals).toBe(2);
    expect(res.body.funnel.calls).toBe(payload.totals.calls);
    expect(agentsRes.body.agents.reduce((sum: number, row: any) => sum + row.kpis.month.calls, 0)).toBe(
      payload.totals.calls,
    );
    // L'admin lui-même n'est pas dans les cohortes : ce sont les commerciaux.
    const ids = payload.cohorts.flatMap((entry: any) => entry.agents.map((agent: any) => agent.userId));
    expect(ids).not.toContain(adminId);
  });

  it('un agent reçoit une structure vide, sans aucune donnée d’équipe', async () => {
    const res = await request(app)
      .get('/api/dashboard/summary')
      .set('Authorization', `Bearer ${inProgressToken}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const payload = res.body.trainingPerformance;
    expect(payload.scope).toBe('agent');
    expect(payload.cohorts).toEqual([]);
    expect(payload.totals.agents).toBe(0);
    expect(payload.totals.calls).toBe(0);
    expect(payload.totals.conversion).toBeNull();

    // Aucun nom d'un pair, aucune donnée personnelle de formation.
    const serialised = JSON.stringify(payload);
    expect(serialised).not.toContain('Certifié A');
    expect(serialised).not.toContain('Parcours en cours');
    expect(serialised).not.toMatch(/\b(quiz|roleplay|réponse|feedback|chat|message|dm)\b/i);
  });

  it('les cohortes suivent les règles de certification (dont révocation = veto)', async () => {
    const res = await auth(request(app).get('/api/dashboard/summary'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const userIds = (key: 'certified' | 'in_progress' | 'blocked') =>
      cohort(res.body, key).agents.map((agent: any) => agent.userId).sort((a: number, b: number) => a - b);

    expect(userIds('certified')).toEqual(
      [certifiedAId, certifiedBId, certifiedCId].sort((a, b) => a - b),
    );
    expect(userIds('in_progress')).toEqual([inProgressId]);
    expect(userIds('blocked')).toEqual([blockedId, revokedId].sort((a, b) => a - b));
  });

  it('le garde-fou petit échantillon masque les taux (null, pas 0)', async () => {
    const res = await auth(request(app).get('/api/dashboard/summary'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const certified = cohort(res.body, 'certified');
    expect(certified.smallSample).toBe(false);
    expect(certified.conversion).not.toBeNull();

    const inProgress = cohort(res.body, 'in_progress');
    expect(inProgress.smallSample).toBe(true);
    expect(inProgress.conversion).toBeNull();
    expect(inProgress.perAgent.calls).toBeNull();
    expect(inProgress.callsPerAgent).toBeNull();

    const blocked = cohort(res.body, 'blocked');
    expect(blocked.smallSample).toBe(true);
    expect(blocked.conversion).toBeNull();
  });

  it('le résumé ne porte plus le bloc `training` vestigial', async () => {
    const res = await auth(request(app).get('/api/dashboard/summary'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).not.toHaveProperty('training');
    expect(res.body).toHaveProperty('trainingPerformance');
  });

  it('les totaux se réconcilient avec le service des KPI personnels', async () => {
    const res = await auth(request(app).get('/api/dashboard/summary'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const members = res.body.trainingPerformance.cohorts.flatMap((entry: any) => entry.agents);
    expect(members).toHaveLength(6);

    for (const member of members) {
      const kpis = await getPersonalKpis(member.userId, 'month');
      expect(member.calls, `${member.name}: appels`).toBe(kpis.calls);
      expect(member.reached, `${member.name}: décrochés`).toBe(kpis.connected);
      expect(member.rdv, `${member.name}: RDV`).toBe(kpis.rdv);
      expect(member.deals, `${member.name}: deals`).toBe(kpis.deals);
    }
  });

  it('le bloc UI se rend pour l’admin, avec le caveat et le lien console', async () => {
    const res = await auth(request(app).get('/api/dashboard/summary'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(TrainingPerformanceBlock, {
          performance: res.body.trainingPerformance,
        }),
      ),
    );

    expect(html).toContain('Formation × performance');
    expect(html).toContain('Corrélation, pas causalité');
    expect(html).toContain('Certifiés N1');
    expect(html).toContain('Parcours en cours');
    expect(html).toContain('Bloqués');
    expect(html).toContain('50%');
    expect(html).toContain('href="/admin/formation"');
    // Réduit à un résumé : le détail par agent vit dans la console.
    expect(html).toContain('Résumé');
    expect(html).toContain('RDV / appels');
    expect(html).not.toContain('Détail par agent');
    expect(html).not.toContain('Certifié A');
  });

  it('le bloc UI ne se rend PAS pour la structure vide d’un agent', async () => {
    const res = await request(app)
      .get('/api/dashboard/summary')
      .set('Authorization', `Bearer ${inProgressToken}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(TrainingPerformanceBlock, {
          performance: res.body.trainingPerformance,
        }),
      ),
    );
    expect(html).toBe('');
  });

  it('les compteurs de qualité ne lient que les filtres qui existent dans Prospects', () => {
    const counters = dataQualityCounters({
      dnc: 4,
      missingPhone: 3,
      unassigned: 2,
      ownershipConflicts: 1,
      recentlyArchived: 5,
      recentlyArchivedDays: 30,
      archived: 5,
      merged: 0,
      active: 40,
      portfolio: 33,
    });
    const byKey = Object.fromEntries(counters.map((counter) => [counter.key, counter]));

    expect(byKey.dnc.href).toBe('/contacts?dnc=only&dueToday=all');
    expect(byKey.missingPhone.href).toBe('/contacts?reach=false&dueToday=all&dnc=include');
    expect(byKey.unassigned.href).toBe('/contacts?assignedTo=unassigned&dueToday=all&dnc=include');

    // Pas de faux lien : le filtre n'existe pas / pas la bonne fenêtre.
    expect(byKey.ownershipConflicts.href).toBeUndefined();
    expect(byKey.ownershipConflicts.followUp).toBeTruthy();
    expect(byKey.recentlyArchived.href).toBeUndefined();
    expect(byKey.recentlyArchived.explanation).toContain('30 jours');

    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DataQualityBlock, {
          quality: {
            dnc: 4,
            missingPhone: 3,
            unassigned: 2,
            ownershipConflicts: 1,
            recentlyArchived: 5,
            recentlyArchivedDays: 30,
            archived: 5,
            merged: 0,
            active: 40,
            portfolio: 33,
          },
        }),
      ),
    );
    expect(html).toContain('href="/contacts?dnc=only');
    expect(html).toContain('href="/contacts?reach=false');
    expect(html).toContain('href="/contacts?assignedTo=unassigned');
    expect(html).toContain('Voir la liste');
    expect(html).toContain('Suivi à prévoir');
  });

  it('aucun code client ne lit l’ancien bloc `training` du résumé', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) {
          walk(path);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(path)) continue;
        const source = readFileSync(path, 'utf8');
        // `summary.training` / `.training.available` : la forme exacte du bloc
        // supprimé. `trainingOverview` et `trainingPerformance` restent permis.
        if (/summary\.training\b|\.training\.available\b/.test(source)) offenders.push(path);
      }
    };
    walk('src');

    expect(offenders).toEqual([]);
  });

  it('l’entonnoir exposé est unique : 5 étapes et une seule formule de conversion', async () => {
    const res = await auth(request(app).get('/api/dashboard/funnel'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(res.body.steps.map((step: any) => step.label)).toEqual([
      'Prospects',
      'Contactés',
      'Qualifiés',
      'Devis envoyés',
      'Contrats signés',
    ]);
    // Une seule définition : signés ÷ prospects, calculée par le serveur.
    expect(res.body.conversionFormula).toBe('Signés ÷ Prospects');
    expect(res.body.conversion).toBeCloseTo(res.body.steps[4].value / res.body.steps[0].value);

    // Le funnel 4 étapes du résumé reste un contrat serveur historique, mais
    // l'écran ne le lit plus (couvert par `pilotage-synthese.test.ts`).
    const summary = await auth(request(app).get('/api/dashboard/summary'));
    expect(summary.status).toBe(200);
    expect(summary.body.funnel.stages.map((stage: any) => stage.key)).toEqual([
      'prospects',
      'calls',
      'rdv',
      'deals',
    ]);
  });
});
