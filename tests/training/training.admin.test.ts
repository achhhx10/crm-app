import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import {
  TRAINING_MODULES,
  applyTrainingContent,
} from '../../server/services/trainingContent.js';
import { certifyLegacyAgent } from '../helpers/training.js';
import { TrainingBlock } from '../../src/pages/AdminPilotagePage';
import {
  EMPTY_TRAINING_AGENT_FILTERS,
  RevokeCertificationForm,
  RoleplayPublishConfirmation,
  RoleplayReviewQueue,
  TrainingAgentsTable,
  TrainingGlobalHeader,
  filterTrainingAgents,
  readTrainingSection,
  refusalFrom,
} from '../../src/pages/AdminTrainingPage';
import type { TrainingAdminAgentRow } from '../../src/lib/api';
import {
  ApiError,
  type TrainingV2AdminMarketApproval,
  type TrainingV2AdminProgram,
  type TrainingV2AdminProgramDetail,
  type TrainingV2PendingManualAttempt,
  type TrainingV2ReviewItem,
} from '../../src/lib/api';
import {
  MarketMatrix,
  GradingSection,
  ProgramPreviewDialog,
  ProgramsSection,
  PublicationsSection,
  PublicationDialog,
  ReviewDecisionDialog,
  ReviewQueueSection,
  TrainingErrorBanner,
  TrainingReviewConsole,
  UnpublishDialog,
} from '../../src/components/admin/TrainingReviewConsole';
import { ToastProvider } from '../../src/components/ui/toast';
import {
  buildMarketMatrix,
  canPublish,
  filterReviewItems,
  isModuleReviewItem,
  moduleKeyFromReviewItem,
  publicationBlockers,
  reviewItemKind,
  reviewItemKindLabel,
} from '../../src/components/admin/trainingReview';

/**
 * ============================================================================
 * CONSOLE DE FORMATION ADMIN — V2 LOT 2
 * ============================================================================
 *
 * La console `/admin/formation` doit répondre à « mon rep a-t-il fini sa
 * formation ? » et donner les actions pour valider, certifier et révoquer.
 *
 * Ce que ces tests verrouillent :
 *   - l'admin voit l'aperçu (compteurs, lignes, blocages motivés) ;
 *   - un AGENT est refusé sur TOUTES les routes admin de formation (403) ;
 *   - un jeu de rôle se relit (publier / renvoyer) et l'action est AUDITÉE ;
 *   - publier un jeu de rôle ne certifie QUE si le parcours complet est
 *     validé — la relecture ne peut pas valider un agent à la place du
 *     parcours ;
 *   - une certification `assessment` est REFUSÉE (409) quand les règles ne
 *     sont pas réunies, et le refus dit ce qui manque ;
 *   - une révocation exige un MOTIF et rebloque l'agent (le gate le refuse
 *     de nouveau) ;
 *   - la vue agent en lecture seule rapporte l'état N1 RÉEL ;
 *   - le bloc « Formation » du pilotage affiche les chiffres DU SERVEUR.
 *
 * L'application Express réelle est exercée contre PGlite : aucun accès
 * réseau, aucune base de production.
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

const PASSWORD = 'training-admin-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let adminId = 0;
/** Agent certifié LEGACY : il ne doit pas refaire le parcours. */
let legacyAgentId = 0;
/** Agent sans rien : le cas « bloqué » avec la liste de ce qui manque. */
let blockedAgentId = 0;
/** Agent dont le parcours est fait, mais sans jeu de rôle publié. */
let pathAgentId = 0;
/** Agent certifié puis révoqué : le veto. */
let revokedAgentId = 0;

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
  return row.id as number;
}

async function moduleRows(): Promise<Array<{ id: number; key: string }>> {
  const res = await db.execute(sql`SELECT id, key FROM training_modules ORDER BY order_index, id`);
  return (res.rows ?? []) as Array<{ id: number; key: string }>;
}

async function lessonRows(moduleId: number): Promise<Array<{ id: number; key: string }>> {
  const res = await db.execute(
    sql`SELECT id, key FROM training_lessons WHERE module_id = ${moduleId} ORDER BY order_index, id`,
  );
  return (res.rows ?? []) as Array<{ id: number; key: string }>;
}

async function quizRow(moduleId: number): Promise<{ id: number; key: string } | null> {
  const res = await db.execute(
    sql`SELECT id, key FROM training_quizzes WHERE module_id = ${moduleId} LIMIT 1`,
  );
  return (res.rows?.[0] as { id: number; key: string }) ?? null;
}

/**
 * Remplit le parcours (leçons + quiz) d'un agent DIRECTEMENT en base.
 *
 * Le parcours compte 48 leçons et 7 quiz : le parcourir par HTTP dans une
 * suite serait lent et ne testerait pas la console. On écrit donc les lignes
 * de progression, et on teste le COMPORTEMENT de l'API par-dessus.
 */
async function seedFullPath(userId: number): Promise<void> {
  const modules = await moduleRows();
  for (const module of modules) {
    const lessons = await lessonRows(module.id);
    for (const lesson of lessons) {
      await db.execute(sql`
        INSERT INTO training_lesson_progress (user_id, lesson_id, status, completed_at, last_seen_at)
        VALUES (${userId}, ${lesson.id}, 'completed', NOW(), NOW())
        ON CONFLICT (user_id, lesson_id) DO NOTHING
      `);
    }
    await db.execute(sql`
      INSERT INTO training_module_progress (user_id, module_id, percent, status, completed_at, updated_at)
      VALUES (${userId}, ${module.id}, 100, 'completed', NOW(), NOW())
      ON CONFLICT (user_id, module_id) DO NOTHING
    `);
    const quiz = await quizRow(module.id);
    if (!quiz) continue;
    await db.execute(sql`
      INSERT INTO training_attempts (user_id, quiz_id, score, passed, answers)
      VALUES (${userId}, ${quiz.id}, 100, TRUE, '[]'::jsonb)
    `);
  }
}

/** Nombre de lignes d'audit portant une action donnée. */
async function auditCount(action: string): Promise<number> {
  const res = await db.execute(
    sql`SELECT COUNT(*)::int AS count FROM audit_log WHERE action = ${action}`,
  );
  return Number(res.rows?.[0]?.count ?? 0);
}

/** L'agent envoie une mise en situation à l'encadrant. */
async function submitRoleplay(token: string, moduleKey: string, scenario: string): Promise<number> {
  const res = await auth(request(app).post('/api/training/roleplays'), token).send({
    moduleKey,
    scenario,
    script: 'Bonjour, je me permets de revenir vers vous…',
    status: 'submitted',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as number;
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

  // Le catalogue est publié comme au démarrage de l'application.
  await applyTrainingContent(db);

  adminId = await insertUser('Admin Console', 'admin-console@test.ch', 'admin');
  legacyAgentId = await insertUser('Agent Historique', 'legacy-console@test.ch', 'agent');
  blockedAgentId = await insertUser('Agent Bloqué', 'blocked-console@test.ch', 'agent');
  pathAgentId = await insertUser('Agent Parcours', 'path-console@test.ch', 'agent');
  revokedAgentId = await insertUser('Agent Révoqué', 'revoked-console@test.ch', 'agent');

  // L'agent « historique » est certifié comme la migration l'a fait :
  // source 'legacy', statut 'active', sans expiration.
  await certifyLegacyAgent(db, legacyAgentId);

  // L'agent « parcours » a fini les modules et les quiz : il ne manque que
  // les trois jeux de rôle publiés.
  await seedFullPath(pathAgentId);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-console@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

/* ======================================================================== *
 * ACCÈS
 * ======================================================================== */

describe('Console de formation — accès', () => {
  it('un agent est refusé sur TOUTES les routes admin de formation (403)', async () => {
    const agentToken = await login('blocked-console@test.ch');

    const overview = await auth(request(app).get('/api/admin/training/overview'), agentToken);
    expect(overview.status).toBe(403);

    const queue = await auth(request(app).get('/api/admin/training/roleplays'), agentToken);
    expect(queue.status).toBe(403);

    const review = await auth(
      request(app).post('/api/admin/training/roleplays/1/review'),
      agentToken,
    ).send({ action: 'publish', score: 90 });
    expect(review.status).toBe(403);

    const grant = await auth(
      request(app).post('/api/admin/training/certifications'),
      agentToken,
    ).send({ action: 'grant', userId: blockedAgentId, source: 'admin_override' });
    expect(grant.status).toBe(403);

    const revoke = await auth(
      request(app).post('/api/admin/training/certifications'),
      agentToken,
    ).send({ action: 'revoke', userId: legacyAgentId, reason: 'essai' });
    expect(revoke.status).toBe(403);
  });

  it('un admin voit l’aperçu : compteurs, lignes et blocages motivés', async () => {
    const res = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    // Les compteurs globaux sont ceux du serveur.
    expect(res.body.global.agents).toBe(res.body.agents.length);
    expect(res.body.global.certified).toBe(
      res.body.agents.filter((a: any) => a.certified).length,
    );
    expect(res.body.global.blocked).toBe(
      res.body.agents.filter((a: any) => !a.certified).length,
    );
    expect(res.body.global.completionRate).toBeGreaterThanOrEqual(0);
    expect(res.body.global.completionRate).toBeLessThanOrEqual(1);

    // L'agent historique est certifié, et sa certification dit d'où elle
    // vient : c'est ce qui distingue « certifié historique » de « certifié
    // par formation ».
    const legacy = res.body.agents.find((a: any) => a.userId === legacyAgentId);
    expect(legacy.certified).toBe(true);
    expect(legacy.certification).toMatchObject({ source: 'legacy', status: 'active' });

    // L'agent sans rien : la ligne dit CE QUI MANQUE, pas juste « bloqué ».
    const blocked = res.body.agents.find((a: any) => a.userId === blockedAgentId);
    expect(blocked.certified).toBe(false);
    expect(blocked.missing.map((m: any) => m.code)).toContain('module_not_completed');
    expect(blocked.missing.map((m: any) => m.code)).toContain('quiz_not_passed');
    expect(blocked.missing.map((m: any) => m.code)).toContain('roleplays_missing');
    expect(blocked.blockReason).toBeTruthy();

    // L'agent bloqué est dans la liste de blocage, avec son motif.
    const blocking = res.body.blockingList.find((b: any) => b.userId === blockedAgentId);
    expect(blocking).toBeDefined();
    expect(blocking.missing.length).toBeGreaterThan(0);

    // Le parcours fait mais sans jeu de rôle publié : il manque ÇA, rien d'autre.
    const path = res.body.agents.find((a: any) => a.userId === pathAgentId);
    expect(path.modulesCompleted).toBe(TRAINING_MODULES.length);
    expect(path.quizzesPassed).toBe(TRAINING_MODULES.length);
    expect(path.certified).toBe(false);
    expect(path.missing.map((m: any) => m.code)).toEqual(['roleplays_missing']);
  });
});

/* ======================================================================== *
 * FILE DE RELECTURE DES JEUX DE RÔLE
 * ======================================================================== */

describe('Console de formation — file de relecture', () => {
  it('la file dit QUI a envoyé la mise en situation', async () => {
    const agentToken = await login('blocked-console@test.ch');
    const moduleKey = TRAINING_MODULES[2].key;
    const roleplayId = await submitRoleplay(
      agentToken,
      moduleKey,
      'Le client accuse l\'arnaque au téléphone',
    );

    const res = await auth(
      request(app).get('/api/admin/training/roleplays?status=submitted'),
      adminToken,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const row = res.body.roleplays.find((r: any) => r.id === roleplayId);
    expect(row).toBeDefined();
    expect(row.scenario).toContain('arnaque');
    expect(row.agent).toMatchObject({ userId: blockedAgentId, name: 'Agent Bloqué' });
  });

  it('publier un jeu de rôle ne certifie QUE si le parcours complet est validé', async () => {
    const blockedToken = await login('blocked-console@test.ch');
    const moduleKey = TRAINING_MODULES[1].key;

    // Trois jeux de rôle publiés pour un agent qui n'a fait NI module NI quiz :
    // la relecture ne peut pas valider un parcours qui n'existe pas.
    for (let index = 0; index < 3; index += 1) {
      const id = await submitRoleplay(blockedToken, moduleKey, `Situation bloquée ${index}`);
      const published = await auth(
        request(app).post(`/api/admin/training/roleplays/${id}/review`),
        adminToken,
      ).send({ action: 'publish', score: 80, feedback: 'À retravailler' });
      expect(published.status, JSON.stringify(published.body)).toBe(200);
      expect(published.body.status).toBe('published');
      expect(published.body.score).toBe(80);
    }

    const me = await auth(request(app).get('/api/training/me'), blockedToken);
    expect(me.body.status.certified).toBe(false);
    expect(me.body.status.eligible).toBe(false);
    expect(me.body.certifications).toHaveLength(0);

    const overview = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    const blocked = overview.body.agents.find((a: any) => a.userId === blockedAgentId);
    expect(blocked.certified).toBe(false);
    expect(blocked.roleplays.published).toBe(3);
    // Il lui manque toujours les modules et les quiz.
    expect(blocked.missing.map((m: any) => m.code)).toContain('module_not_completed');
  });

  it('la relecture est auditée, et un retour est obligatoire pour renvoyer', async () => {
    const agentToken = await login('blocked-console@test.ch');
    const moduleKey = TRAINING_MODULES[3].key;
    const roleplayId = await submitRoleplay(agentToken, moduleKey, 'Silence du prospect');

    const noFeedback = await auth(
      request(app).post(`/api/admin/training/roleplays/${roleplayId}/review`),
      adminToken,
    ).send({ action: 'send_back' });
    expect(noFeedback.status).toBe(400);
    expect(noFeedback.body.code).toBe('feedback_required');

    const noScore = await auth(
      request(app).post(`/api/admin/training/roleplays/${roleplayId}/review`),
      adminToken,
    ).send({ action: 'publish' });
    expect(noScore.status).toBe(400);
    expect(noScore.body.code).toBe('score_required');

    // Un renvoi qui laisserait `submitted` ne renverrait RIEN : le jeu de rôle
    // resterait dans la file. Le service doit refuser cet état.
    const stillQueued = await auth(
      request(app).post(`/api/admin/training/roleplays/${roleplayId}/review`),
      adminToken,
    ).send({ action: 'send_back', feedback: 'Sans effet', status: 'submitted' });
    expect(stillQueued.status).toBe(400);
    expect(stillQueued.body.code).toBe('send_back_status_invalid');

    const queueBefore = await auth(
      request(app).get('/api/admin/training/roleplays?status=submitted'),
      adminToken,
    );
    expect(queueBefore.body.roleplays.some((r: any) => r.id === roleplayId)).toBe(true);

    const sentBack = await auth(
      request(app).post(`/api/admin/training/roleplays/${roleplayId}/review`),
      adminToken,
    ).send({ action: 'send_back', feedback: 'Reprenez la reformulation du prix' });
    expect(sentBack.status, JSON.stringify(sentBack.body)).toBe(200);
    // Le renvoi produit `draft` : c'est ce statut qui SORT de la file.
    expect(sentBack.body.status).toBe('draft');
    expect(sentBack.body.feedback).toBe('Reprenez la reformulation du prix');

    // La preuve : le jeu de rôle a bien disparu de la file de relecture.
    const queueAfter = await auth(
      request(app).get('/api/admin/training/roleplays?status=submitted'),
      adminToken,
    );
    expect(queueAfter.body.roleplays.some((r: any) => r.id === roleplayId)).toBe(false);

    expect(await auditCount('review_send_back')).toBeGreaterThanOrEqual(1);
    expect(await auditCount('review_publish')).toBeGreaterThanOrEqual(3);
  });
});

/* ======================================================================== *
 * CERTIFICATION : ACCORDER ET RÉVOQUER
 * ======================================================================== */

describe('Console de formation — certification', () => {
  it('une certification « assessment » est REFUSÉE quand les règles ne sont pas réunies', async () => {
    const refused = await auth(request(app).post('/api/admin/training/certifications'), adminToken)
      .send({ action: 'grant', userId: blockedAgentId, source: 'assessment' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('rules_not_met');
    // Le refus DIT ce qui manque : c'est ce que la console affiche.
    expect(Array.isArray(refused.body.details.missing)).toBe(true);
    expect(refused.body.details.missing.length).toBeGreaterThan(0);

    // Rien n'a été écrit : l'agent est toujours sans certification.
    const me = await auth(request(app).get('/api/training/me'), await login('blocked-console@test.ch'));
    expect(me.body.certifications).toHaveLength(0);
  });

  it('la certification est accordée quand le parcours est complet', async () => {
    // L'agent « parcours » a modules et quiz : il lui faut 3 jeux de rôle
    // publiés. On les publie par la file admin — la relecture est le seul
    // moyen de les valider.
    const pathToken = await login('path-console@test.ch');
    const moduleKey = TRAINING_MODULES[0].key;
    for (let index = 0; index < 3; index += 1) {
      const id = await submitRoleplay(pathToken, moduleKey, `Parcours complet ${index}`);
      const published = await auth(
        request(app).post(`/api/admin/training/roleplays/${id}/review`),
        adminToken,
      ).send({ action: 'publish', score: 90, feedback: 'Bonne accroche' });
      expect(published.status, JSON.stringify(published.body)).toBe(200);
    }

    // Le parcours est désormais complet : l'auto-délivrance a joue.
    const me = await auth(request(app).get('/api/training/me'), pathToken);
    expect(me.body.status.eligible).toBe(true);
    expect(me.body.status.certified).toBe(true);
    expect(me.body.status.certification.source).toBe('assessment');

    // Une certification active existe déjà (auto-délivrance) : un second grant
    // est refusé. L'accord explicite n'est possible qu'après révocation — la
    // révocation est un préalable, pas un contournement.
    const duplicate = await auth(request(app).post('/api/admin/training/certifications'), adminToken)
      .send({ action: 'grant', userId: pathAgentId, source: 'assessment' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('active_certification_exists');

    const revoked = await auth(request(app).post('/api/admin/training/certifications'), adminToken)
      .send({ action: 'revoke', userId: pathAgentId, reason: 'Renouvellement explicite' });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);

    const granted = await auth(request(app).post('/api/admin/training/certifications'), adminToken)
      .send({ action: 'grant', userId: pathAgentId, source: 'assessment' });
    expect(granted.status, JSON.stringify(granted.body)).toBe(201);
    expect(granted.body.certification).toMatchObject({
      level: 'N1',
      source: 'assessment',
      status: 'active',
      grantedBy: adminId,
    });

    const overview = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    const path = overview.body.agents.find((a: any) => a.userId === pathAgentId);
    expect(path.certified).toBe(true);
    expect(path.certification.source).toBe('assessment');
  });

  it('une révocation exige un MOTIF', async () => {
    const noReason = await auth(request(app).post('/api/admin/training/certifications'), adminToken)
      .send({ action: 'revoke', userId: legacyAgentId });
    expect(noReason.status).toBe(400);
    expect(noReason.body.error).toContain('motif de révocation');

    const tooShort = await auth(request(app).post('/api/admin/training/certifications'), adminToken)
      .send({ action: 'revoke', userId: legacyAgentId, reason: 'x' });
    expect(tooShort.status).toBe(400);
    expect(tooShort.body.error).toContain('motif de révocation');

    // La certification est INTACTE : un refus n'écrit rien.
    const overview = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    const legacy = overview.body.agents.find((a: any) => a.userId === legacyAgentId);
    expect(legacy.certified).toBe(true);
    expect(legacy.certification.status).toBe('active');
  });

  it('une révocation bloque l’agent À NOUVEAU (le veto)', async () => {
    // L'agent « révoqué » est d'abord certifié legacy.
    await certifyLegacyAgent(db, revokedAgentId);
    const before = await auth(request(app).get('/api/training/me'), await login('revoked-console@test.ch'));
    expect(before.body.status.certified).toBe(true);

    const revoked = await auth(request(app).post('/api/admin/training/certifications'), adminToken)
      .send({ action: 'revoke', userId: revokedAgentId, reason: 'Reprise de la formation obligatoire' });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    expect(revoked.body.certification).toMatchObject({ status: 'revoked' });
    expect(revoked.body.certification.revokeReason).toBe('Reprise de la formation obligatoire');

    // L'agent est rebloqué : il ne peut plus phoner.
    const after = await auth(request(app).get('/api/training/me'), await login('revoked-console@test.ch'));
    expect(after.body.status.certified).toBe(false);
    expect(after.body.status.missing.map((m: any) => m.code)).toContain('certification_revoked');

    const gate = await auth(
      request(app).get('/api/queue/next'),
      await login('revoked-console@test.ch'),
    );
    expect(gate.status).toBe(403);
    expect(gate.body.error).toBe('training_required');

    // La console montre la révocation et son motif.
    const overview = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    const row = overview.body.agents.find((a: any) => a.userId === revokedAgentId);
    expect(row.certified).toBe(false);
    expect(row.certification).toMatchObject({ status: 'revoked' });
    expect(row.certification.revokeReason).toBe('Reprise de la formation obligatoire');
    expect(overview.body.revoked.some((r: any) => r.userId === revokedAgentId)).toBe(true);
    expect(overview.body.global.revokedCertifications).toBeGreaterThanOrEqual(1);

    expect(await auditCount('revoke')).toBeGreaterThanOrEqual(1);
  });
});

/* ======================================================================== *
 * SUPERVISION EN LECTURE SEULE
 * ======================================================================== */

describe('Console de formation — supervision d’un agent', () => {
  it('la vue agent rapporte l’état N1 RÉEL', async () => {
    const res = await auth(
      request(app).get(`/api/admin/agents/${legacyAgentId}/workspace`),
      adminToken,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.readOnly).toBe(true);

    // L'agent historique : certifié, et la source de la certification est
    // visible — pas une reconstruction.
    expect(res.body.n1).toBeDefined();
    expect(res.body.n1.certified).toBe(true);
    expect(res.body.n1.certification).toMatchObject({ source: 'legacy', status: 'active' });
    expect(res.body.n1.modules.total).toBe(TRAINING_MODULES.length);
    expect(res.body.n1.roleplays.required).toBe(3);
  });

  it('la vue agent d’un agent bloqué dit ce qui lui manque', async () => {
    const res = await auth(
      request(app).get(`/api/admin/agents/${blockedAgentId}/workspace`),
      adminToken,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.n1.certified).toBe(false);
    expect(res.body.n1.missing.length).toBeGreaterThan(0);
    expect(res.body.n1.missing.map((m: any) => m.code)).toContain('module_not_completed');
    expect(res.body.n1.blockReason).toBeTruthy();
  });

  it('la vue agent d’un agent révoqué dit la révocation et son motif', async () => {
    const res = await auth(
      request(app).get(`/api/admin/agents/${revokedAgentId}/workspace`),
      adminToken,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.n1.certified).toBe(false);
    expect(res.body.n1.certification).toMatchObject({ status: 'revoked' });
    expect(res.body.n1.certification.revokeReason).toBe('Reprise de la formation obligatoire');
  });
});

/* ======================================================================== *
 * ÉCRANS — RENDU DES COMPOSANTS
 * ======================================================================== */

describe('Console de formation — écrans', () => {
  it('le bloc « Formation » du pilotage affiche les chiffres DU SERVEUR', async () => {
    const res = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/admin/pilotage'] },
        createElement(TrainingBlock, { overview: res.body }),
      ),
    );

    // Les chiffres affichés sont ceux du serveur, pas un recomptage.
    expect(html).toContain('Certifiés');
    expect(html).toContain('Bloqués');
    expect(html).toContain(String(res.body.global.certified));
    expect(html).toContain(String(res.body.global.blocked));
    // Le pilotage renvoie vers la console.
    expect(html).toContain('href="/admin/formation"');
  });

  it('l’en-tête global de la console affiche les compteurs globaux', async () => {
    const res = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    const html = renderToStaticMarkup(
      createElement(TrainingGlobalHeader, { overview: res.body }),
    );

    expect(html).toContain('Certifiés');
    expect(html).toContain('Bloqués');
    expect(html).toContain('Taux de complétion');
    expect(html).toContain(`${Math.round(res.body.global.completionRate * 100)} %`);
  });

  it('le tableau des agents distingue certifié historique, révoqué et non certifié', async () => {
    const res = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, { initialEntries: ['/admin/formation'] }, createElement(TrainingAgentsTable, {
        rows: res.body.agents,
        expandedUserId: blockedAgentId,
        onToggle: () => {},
        onGrant: () => {},
        onRevoke: () => {},
      })),
    );

    // Le lien vers la supervision en lecture seule.
    expect(html).toContain(`href="/admin/agents/${blockedAgentId}"`);
    // Les trois situations de certification ne se confondent pas.
    expect(html).toContain('Validée');
    expect(html).toContain('Révoquée');
    expect(html).toContain('À valider');
    expect(html).toContain('Reprise d’activité');
    // Le détail du blocage : ce qui manque, nommément (leçon non terminée).
    expect(html).toContain('Ce qui manque');
    expect(html).toContain('non terminée');
  });

  it('un refus du serveur est traduit en liste de ce qui manque', () => {
    const error = new ApiError(
      409,
      'Le parcours de formation n\'est pas validé : la certification ne peut pas être attestée',
      {
        error: 'Le parcours de formation n\'est pas validé',
        code: 'rules_not_met',
        details: {
          missing: [{ code: 'roleplays_missing', label: '2 jeux de rôle à publier', count: 2 }],
        },
      },
    );

    const refusal = refusalFrom(error, 42);
    expect(refusal.userId).toBe(42);
    expect(refusal.message).toContain('parcours de formation');
    expect(refusal.missing).toHaveLength(1);
    expect(refusal.missing[0].label).toBe('2 jeux de rôle à publier');
  });

  it('le motif de révocation est obligatoire : le bouton reste désactivé', () => {
    const html = renderToStaticMarkup(
      createElement(RevokeCertificationForm, {
        agentName: 'Agent Bloqué',
        busy: false,
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );

    expect(html).toContain('Motif de la révocation');
    // Le bouton de confirmation est désactivé tant qu'il n'y a pas de motif.
    expect(html).toMatch(/type="submit"[^>]*disabled/);
  });

  it('la file de relecture montre la situation et le déroulé de l’agent', async () => {
    const agentToken = await login('blocked-console@test.ch');
    const moduleKey = TRAINING_MODULES[4].key;
    const roleplayId = await submitRoleplay(
      agentToken,
      moduleKey,
      'Le client veut stopper avant la fin du rendez-vous',
    );

    const res = await auth(
      request(app).get('/api/admin/training/roleplays?status=submitted'),
      adminToken,
    );
    const row = res.body.roleplays.find((r: any) => r.id === roleplayId);

    const html = renderToStaticMarkup(
      createElement(RoleplayReviewQueue, {
        roleplays: [row],
        busyId: null,
        onPublish: () => {},
        onSendBack: () => {},
      }),
    );

    expect(html).toContain('Le client veut stopper avant la fin du rendez-vous');
    expect(html).toContain('Mise en situation');
    expect(html).toContain('Déroulé');
    expect(html).toContain('Valider');
    expect(html).toContain('Renvoyer');
  });

  it('publier un jeu de rôle demande une confirmation qui nomme l’agent et la N1', () => {
    const html = renderToStaticMarkup(
      createElement(RoleplayPublishConfirmation, {
        roleplay: {
          id: 77,
          moduleId: 1,
          moduleKey: TRAINING_MODULES[0].key,
          moduleTitle: TRAINING_MODULES[0].title,
          scenario: 'Le client refuse le prix',
          script: null,
          status: 'submitted',
          score: null,
          feedback: null,
          reviewerUserId: null,
          createdAt: '2026-10-23T09:30:00.000Z',
          reviewedAt: null,
          agent: {
            userId: blockedAgentId,
            name: 'Agent Bloqué',
            email: 'blocked-console@test.ch',
          },
        },
        busy: false,
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );

    // La confirmation est explicite et NOMINATIVE : un clic « Valider » peut
    // délivrer la formation initiale, ce n'est pas une simple relecture.
    expect(html).toContain('Confirmer la validation');
    expect(html).toContain('Agent Bloqué');
    expect(html).toContain('formation initiale');
    expect(html).toContain('Confirmer et publier');
  });

  it('un agent incomplet reçoit « Voir » et non « Certifier »', async () => {
    const res = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    const blocked = res.body.agents.find((a: any) => a.userId === blockedAgentId);
    expect(blocked.missing.length).toBeGreaterThan(0);

    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/admin/formation'] },
        createElement(TrainingAgentsTable, {
          rows: [blocked],
          expandedUserId: blockedAgentId,
          onToggle: () => {},
          onGrant: () => {},
          onGrantPartial: () => {},
          onRevoke: () => {},
        }),
      ),
    );

    // L'action primaire est « Voir » : on ne certifie pas un parcours
    // incomplet, et le détail dit ce qui manque encore.
    expect(html).toContain(`data-testid="view-${blockedAgentId}"`);
    expect(html).not.toContain(`data-testid="certify-${blockedAgentId}"`);
    expect(html).toContain('À valider');
    expect(html).toContain('non terminée');
  });

  it('les formulaires d’octroi et de révocation sont rendus DANS la ligne dépliée', async () => {
    const res = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    const blocked = res.body.agents.find((a: any) => a.userId === blockedAgentId);

    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/admin/formation'] },
        createElement(TrainingAgentsTable, {
          rows: [blocked],
          expandedUserId: blockedAgentId,
          onToggle: () => {},
          onGrant: () => {},
          onGrantPartial: () => {},
          onRevoke: () => {},
          renderExpandedFooter: () =>
            createElement('div', { 'data-testid': 'expanded-form-slot' }, 'Formulaire ici'),
        }),
      ),
    );

    const detailIndex = html.indexOf(`training-agent-detail-${blockedAgentId}`);
    const formIndex = html.indexOf('expanded-form-slot');
    const tableEnd = html.indexOf('</table>');
    expect(detailIndex).toBeGreaterThan(-1);
    expect(formIndex).toBeGreaterThan(detailIndex);
    // Le formulaire est DANS le tableau (donc dans la ligne), pas après.
    expect(formIndex).toBeLessThan(tableEnd);
  });
});

/* ======================================================================== *
 * ÉCRANS — REVUE ET PUBLICATION V2
 * ======================================================================== */

function adminProgramFixture(
  overrides: Partial<TrainingV2AdminProgram> = {},
): TrainingV2AdminProgram {
  return {
    id: 101,
    key: 'pack-v2',
    title: 'Parcours de prospection V2',
    version: '2.0.0',
    locale: 'fr-CH',
    market: 'CH',
    status: 'draft',
    updatedAt: '2026-10-20T10:00:00.000Z',
    modules: 10,
    lessons: 32,
    quizzes: 10,
    questions: 100,
    openAnswers: 10,
    decisionCases: 10,
    simulations: 3,
    exams: 2,
    reviewsPending: 0,
    reviewsApproved: 27,
    reviewsRejected: 0,
    marketStatus: 'approved',
    publishedAt: null,
    ...overrides,
  };
}

function reviewItemFixture(overrides: Partial<TrainingV2ReviewItem> = {}): TrainingV2ReviewItem {
  return {
    id: 900,
    programId: 101,
    programLocale: 'fr-CH',
    itemType: 'quiz',
    itemRef: 'claim-001',
    status: 'pending',
    decisionNotes: JSON.stringify({
      question: 'Peut-on appeler une fiche sans statut vérifié ?',
      scope: 'module M00',
      mapping_note: 'Revue éditoriale du pack',
    }),
    reviewerId: null,
    createdAt: '2026-10-20T10:00:00.000Z',
    decidedAt: null,
    ...overrides,
  };
}

describe('Console de revue et publication — écrans', () => {
  it('bloque la publication quand la revue et le marché sont incomplets, et liste ce qui manque', () => {
    const program = adminProgramFixture({
      reviewsPending: 3,
      marketStatus: 'needs_review',
    });

    const blockers = publicationBlockers(program);
    const codes = blockers.map((blocker) => blocker.code);
    expect(codes).toContain('review_pending');
    expect(codes).toContain('market_not_approved');
    expect(canPublish(program)).toBe(false);

    const html = renderToStaticMarkup(
      createElement(PublicationDialog, {
        open: true,
        program,
        blockers,
        onClose: () => {},
        onConfirm: () => {},
      }),
    );

    // Le dialogue est nommé pour les lecteurs d'écran.
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-labelledby="publication-dialog-title"');
    // L'avertissement de révocation est visible AVANT toute confirmation.
    expect(html).toContain('Les formations initiales validées de la locale');
    expect(html).toContain('sont révoquées');
    expect(html).toContain('repasser le parcours');
    expect(html).toContain('Publication refusée');
    expect(html).toContain('la revue, les marchés ou le contenu ne sont pas complets');
    expect(html).toContain('Des entrées de revue sont encore en attente');
    expect(html).toContain('n’est pas approuvée');
    // Le bouton destructif reste désactivé.
    expect(html).toMatch(/type="submit"[^>]*disabled/);
  });

  it('un programme prêt à publier exige quand même motif et case de confirmation', () => {
    const program = adminProgramFixture();
    expect(canPublish(program)).toBe(true);

    const html = renderToStaticMarkup(
      createElement(PublicationDialog, {
        open: true,
        program,
        blockers: [],
        onClose: () => {},
        onConfirm: () => {},
      }),
    );

    expect(html).toContain('visible des agents');
    expect(html).toContain('archivé');
    expect(html).toContain('Les formations initiales validées de la locale');
    expect(html).toContain('sont révoquées');
    expect(html).toContain('repasser le parcours');
    expect(html).toContain('Motif de la publication');
    expect(html).toContain('Je comprends');
    // Tant que le motif et la case ne sont pas remplis, on ne peut pas publier.
    expect(html).toMatch(/type="submit"[^>]*disabled/);
  });

  it('la décision de revue exige une note et ne peut pas être prise par défaut', () => {
    const html = renderToStaticMarkup(
      createElement(ReviewDecisionDialog, {
        open: true,
        item: reviewItemFixture(),
        decision: 'approve',
        onClose: () => {},
        onConfirm: () => {},
      }),
    );

    expect(html).toContain('Note de décision');
    expect(html).toContain('obligatoire');
    expect(html).toContain('Aucune décision n’est prise automatiquement');
    expect(html).toMatch(/type="submit"[^>]*disabled/);
  });

  it('une entrée de leçon est libellée « Leçon » et filtrée séparément d’un exercice', () => {
    const moduleItem = reviewItemFixture({
      id: 901,
      // Le contrat DB n'autorise pas item_type='module' : l'import écrit 'quiz'.
      itemType: 'quiz',
      itemRef: 'module:M00',
      decisionNotes: JSON.stringify({
        module_id: 'M00',
        module_title: 'Préparer son appel',
        reason: 'module importé — revue éditoriale',
      }),
    });
    const quizItem = reviewItemFixture({ id: 902, itemType: 'quiz', itemRef: 'Q-M00-01' });

    // Détection DÉRIVÉE de la référence : aucun item_type inventé, aucune migration.
    expect(moduleKeyFromReviewItem(moduleItem)).toBe('M00');
    expect(isModuleReviewItem(moduleItem)).toBe(true);
    expect(isModuleReviewItem(quizItem)).toBe(false);
    expect(reviewItemKind(moduleItem)).toBe('module');
    expect(reviewItemKind(quizItem)).toBe('quiz');
    expect(reviewItemKindLabel(moduleItem)).toBe('Module');
    expect(reviewItemKindLabel(quizItem)).toBe('QCM');

    // Le filtre « Modules » ne retient que l'entrée de module.
    expect(filterReviewItems([moduleItem, quizItem], { kind: 'module' })).toEqual([moduleItem]);
    expect(filterReviewItems([moduleItem, quizItem], { kind: 'quiz' })).toEqual([quizItem]);

    const html = renderToStaticMarkup(
      createElement(ReviewQueueSection, {
        items: [moduleItem, quizItem],
        status: 'pending',
        counts: { pending: 2, approved: 0, rejected: 0 },
        programs: [adminProgramFixture()],
        loading: false,
        busyId: null,
        onStatusChange: () => {},
        onDecide: () => {},
      }),
    );

    // Badge distinct pour la leçon, et option de filtre dédiée.
    expect(html).toMatch(/data-testid="review-kind-901"[^>]*>Leçon</);
    expect(html).toMatch(/<option value="module">Leçon<\/option>/);
    // Un exercice reste un exercice : il n'est pas étiqueté « Module ».
    expect(html).toMatch(/data-testid="review-kind-902"[^>]*>Exercice</);
    // Le titre du module (lu dans la note d'import) reste visible.
    expect(html).toContain('Préparer son appel');
  });

  it('le dialogue de décision nomme le module et son titre', () => {
    const moduleItem = reviewItemFixture({
      id: 903,
      itemType: 'quiz',
      itemRef: 'module:M03',
      decisionNotes: JSON.stringify({
        module_id: 'M03',
        module_title: 'Qualifier le besoin',
        reason: 'module importé — revue éditoriale',
      }),
    });

    const html = renderToStaticMarkup(
      createElement(ReviewDecisionDialog, {
        open: true,
        item: moduleItem,
        decision: 'approve',
        onClose: () => {},
        onConfirm: () => {},
      }),
    );

    expect(html).toContain('Approuver la leçon M03');
    expect(html).toContain('Leçon M03 · Qualifier le besoin');
  });

  it('la matrice des marchés montre les 9 couples et aucun approbation par défaut', () => {
    const html = renderToStaticMarkup(
      createElement(MarketMatrix, {
        cells: buildMarketMatrix([adminProgramFixture()]),
        onDecide: () => {},
      }),
    );

    expect(html).toContain('Aucun marché n’est approuvé par défaut');
    expect(html.match(/data-testid="market-/g)).toHaveLength(9);
    expect(html).toContain('Non approuvé');
    expect(html).toContain('Approuvé');
    // Le couple CH / fr-CH est le seul connu du programme.
    expect(html).toContain('Suisse');
    expect(html).toContain('Français (Suisse)');
  });

  it('la dépublication demande une confirmation et refuse sans référence de publication', () => {
    const html = renderToStaticMarkup(
      createElement(UnpublishDialog, {
        open: true,
        program: adminProgramFixture({ status: 'published', publishedAt: '2026-10-21T10:00:00.000Z' }),
        publicationId: null,
        onClose: () => {},
        onConfirm: () => {},
      }),
    );

    expect(html).toContain('Dépublier');
    expect(html).toContain('Conséquences de la dépublication');
    expect(html).toContain('Aucune publication n’est enregistrée');
    expect(html).toMatch(/type="submit"[^>]*disabled/);
  });

  it('le bandeau d’erreur est persistant et propose de réessayer', () => {
    const html = renderToStaticMarkup(
      createElement(TrainingErrorBanner, {
        errors: ['Programmes : réseau indisponible', 'Statistiques : délai dépassé'],
        onRetry: () => {},
      }),
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain('Certaines données n’ont pas pu être chargées');
    expect(html).toContain('Programmes : réseau indisponible');
    expect(html).toContain('Réessayer');
  });

  it('l’aperçu ne rend aucun corrigé, aucune clé et aucune rubrique', () => {
    const html = renderToStaticMarkup(
      createElement(ProgramPreviewDialog, {
        open: true,
        program: adminProgramFixture(),
        reviewItems: [reviewItemFixture()],
        moduleStats: [],
        onClose: () => {},
      }),
    );

    expect(html).toContain('Aperçu sans corrigé');
    expect(html).toContain('Peut-on appeler une fiche sans statut vérifié ?');
    for (const forbidden of ['correct_index', 'scoring_key', 'answer_key', 'expected_points', 'rubric']) {
      expect(html, `champ interdit rendu : ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('l’aperçu consomme le détail serveur : modules, leçons, ordre et statuts', () => {
    const detail: TrainingV2AdminProgramDetail = {
      program: {
        id: 101,
        key: 'pack-v2',
        title: 'Parcours de prospection V2',
        version: '2.0.0',
        locale: 'fr-CH',
        market: 'CH',
        status: 'draft',
        updatedAt: '2026-10-20T10:00:00.000Z',
        publishedAt: null,
      },
      volumes: {
        modules: 1,
        lessons: 2,
        lessonsPublished: 2,
        quizzes: 1,
        questions: 10,
        openAnswers: 1,
        decisionCases: 1,
        simulations: 0,
        exams: 1,
      },
      modules: [
        {
          id: 1,
          key: 'M00',
          title: 'Préparer son appel',
          objective: 'Choisir la bonne cible.',
          description: null,
          orderIndex: 1,
          durationMinutes: 30,
          isRequired: true,
          isPublished: true,
          isArchived: false,
          contentVersion: '2.0.0',
          lessonsTotal: 2,
          lessonsPublished: 2,
          lessons: [
            {
              id: 11,
              key: 'M00-L01',
              title: 'Choisir sa cible',
              kind: 'lesson',
              orderIndex: 1,
              durationMinutes: 15,
              isPublished: true,
            },
            {
              id: 12,
              key: 'M00-L02',
              title: 'Préparer ses arguments',
              kind: 'exercise',
              orderIndex: 2,
              durationMinutes: 15,
              isPublished: false,
            },
          ],
          quiz: {
            id: 21,
            key: 'QUIZ-M00',
            title: 'Quiz M00',
            passingScore: 80,
            maxAttempts: 3,
            drawCount: 5,
            durationMinutes: 10,
            isPublished: true,
            questions: 10,
          },
          openAnswers: 1,
          decisionCases: 1,
          simulations: 0,
        },
      ],
      generatedAt: '2026-10-24T05:00:00.000Z',
    };

    const html = renderToStaticMarkup(
      createElement(ProgramPreviewDialog, {
        open: true,
        program: adminProgramFixture(),
        reviewItems: [],
        detail,
        onClose: () => {},
      }),
    );

    expect(html).toContain('M00 — Préparer son appel');
    expect(html).toContain('1. Choisir sa cible');
    expect(html).toContain('2. Préparer ses arguments');
    expect(html).toContain('Publié');
    expect(html).toContain('brouillon');
    expect(html).toContain('Exercice · 10 questions');
    expect(html).toContain('Sections publiées');
    expect(html).toContain('data-testid="preview-lesson-M00-L01"');
    for (const forbidden of ['correct_index', 'answer_key', 'expected_points', 'rubric']) {
      expect(html, `champ interdit rendu : ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('la notation liste les tentatives serveur avec agent, module et date', () => {
    const pending: TrainingV2PendingManualAttempt[] = [
      {
        id: 4242,
        assessmentType: 'open',
        assessmentId: 601,
        agent: { id: 7, name: 'Agent Bloqué', email: 'blocked@test.ch' },
        program: { id: 101, title: 'Parcours V2', locale: 'fr-CH' },
        module: { id: 1, key: 'M00', title: 'Préparer son appel' },
        item: { key: 'OPEN-M00-01', title: 'Expliquez la règle', maxScore: 10 },
        submittedAt: '2026-10-23T09:30:00.000Z',
      },
    ];

    const html = renderToStaticMarkup(
      createElement(GradingSection, {
        stats: null,
        pending,
        pendingLoading: false,
        pendingError: null,
        onGrade: () => {},
      }),
    );

    expect(html).toContain('Agent Bloqué');
    expect(html).toContain('blocked@test.ch');
    expect(html).toContain('M00 — Préparer son appel');
    expect(html).toContain('Expliquez la règle');
    expect(html).toContain('barème 10 points');
    expect(html).toContain('data-testid="pending-attempt-4242"');
    // Plus de saisie manuelle d'une référence de tentative.
    expect(html).not.toContain('Référence de la tentative');
  });

  it('les programmes publiés reçoivent leur publicationId serveur pour dépublier', () => {
    const program = adminProgramFixture({
      status: 'published',
      publishedAt: '2026-10-21T10:00:00.000Z',
    });
    const html = renderToStaticMarkup(
      createElement(ProgramsSection, {
        programs: [program],
        loading: false,
        publicationIds: { 101: 77 },
        busyProgramId: null,
        onPreview: () => {},
        onPublish: () => {},
        onUnpublish: () => {},
      }),
    );

    expect(html).toContain('Dépublier');
    expect(html).not.toContain('Aucune publication enregistrée');
  });

  it('l’historique des publications montre référence, locale, version, auteur et date', () => {
    const html = renderToStaticMarkup(
      createElement(PublicationsSection, {
        publications: [
          {
            publicationId: 77,
            programId: 101,
            programKey: 'pack-v2',
            programTitle: 'Parcours de prospection V2',
            locale: 'fr-CH',
            version: '2.0.0',
            marketStatus: { CH: 'approved' },
            author: { id: 3, name: 'Admin Console' },
            authorName: 'Admin Console',
            publishedBy: 3,
            publishedAt: '2026-10-21T10:00:00.000Z',
            notes: 'Passage en production',
          },
        ],
        loading: false,
      }),
    );

    expect(html).toContain('#77');
    expect(html).toContain('Parcours de prospection V2');
    expect(html).toContain('Français (Suisse)');
    expect(html).toContain('2.0.0');
    expect(html).toContain('Admin Console');
    expect(html).toContain('21.10.2026');
    expect(html).toContain('data-testid="publication-77"');
  });

  it('la matrice affiche la preuve et la date de la décision serveur', () => {
    const approvals: TrainingV2AdminMarketApproval[] = [
      {
        id: 1,
        market: 'CH',
        locale: 'fr-CH',
        status: 'approved',
        approvedBy: 3,
        approvedAt: '2026-10-21T10:00:00.000Z',
        evidence: 'Décision COMEX',
        notes: null,
        author: { id: 3, name: 'Admin Console' },
      },
    ];
    const html = renderToStaticMarkup(
      createElement(MarketMatrix, {
        cells: buildMarketMatrix([adminProgramFixture()], {}, approvals),
        onDecide: () => {},
      }),
    );

    expect(html).toContain('Preuve : Décision COMEX');
    expect(html).toContain('Décidé le 21.10.2026');
  });
});

describe('Console de formation — sections et recherche', () => {
  it('lit la section dans l’URL, avec « Revue » par défaut', () => {
    expect(readTrainingSection(new URLSearchParams())).toBe('revue');
    expect(readTrainingSection(new URLSearchParams('section=revue'))).toBe('revue');
    expect(readTrainingSection(new URLSearchParams('section=programmes'))).toBe('programmes');
    expect(readTrainingSection(new URLSearchParams('section=certification'))).toBe(
      'certification',
    );
    // Les anciens noms restent acceptés ; une valeur inconnue retombe sur le défaut.
    expect(readTrainingSection(new URLSearchParams('section=n1'))).toBe('certification');
    expect(readTrainingSection(new URLSearchParams('section=inconnue'))).toBe('revue');
  });

  it('recherche par nom ou email, sans dépendre des accents', async () => {
    const res = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    const rows = res.body.agents as TrainingAdminAgentRow[];

    const byName = filterTrainingAgents(rows, {
      ...EMPTY_TRAINING_AGENT_FILTERS,
      query: 'bloque',
    });
    expect(byName.map((row) => row.name)).toContain('Agent Bloqué');

    const byEmail = filterTrainingAgents(rows, {
      ...EMPTY_TRAINING_AGENT_FILTERS,
      query: 'legacy-console@',
    });
    expect(byEmail.every((row) => row.email === 'legacy-console@test.ch')).toBe(true);
    expect(byEmail).toHaveLength(1);
  });

  it('filtre par statut et par certification, puis trie par progression', async () => {
    const res = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    const rows = res.body.agents as TrainingAdminAgentRow[];

    const upToDate = filterTrainingAgents(rows, {
      ...EMPTY_TRAINING_AGENT_FILTERS,
      status: 'a_jour',
    });
    expect(upToDate.length).toBeGreaterThan(0);
    expect(upToDate.every((row) => row.certified)).toBe(true);

    const revoked = filterTrainingAgents(rows, {
      ...EMPTY_TRAINING_AGENT_FILTERS,
      certification: 'revoquee',
    });
    expect(revoked.every((row) => row.certification?.status === 'revoked')).toBe(true);

    const sorted = filterTrainingAgents(rows, {
      ...EMPTY_TRAINING_AGENT_FILTERS,
      sort: 'progress_desc',
    });
    for (let index = 1; index < sorted.length; index += 1) {
      const previous =
        sorted[index - 1].modulesRequired > 0
          ? sorted[index - 1].modulesCompleted / sorted[index - 1].modulesRequired
          : 0;
      const current =
        sorted[index].modulesRequired > 0
          ? sorted[index].modulesCompleted / sorted[index].modulesRequired
          : 0;
      expect(previous).toBeGreaterThanOrEqual(current);
    }
  });
});

describe('Console de revue et publication — état initial', () => {
  it('affiche un chargement explicite et n’invente aucun zéro', () => {
    const html = renderToStaticMarkup(
      createElement(ToastProvider, null, createElement(TrainingReviewConsole)),
    );

    expect(html).toContain('Formation initiale — revue et publication');
    expect(html).toContain('Chargement des programmes');
    expect(html).toContain('Chargement de la file');
    expect(html).toContain('Aucun marché n’est approuvé par défaut');
    // Les compteurs non chargés restent « — ».
    expect(html).toContain('—');
    expect(html).not.toContain('0 %');
  });
});
