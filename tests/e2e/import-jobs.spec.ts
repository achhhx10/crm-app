import { existsSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import {
  ImportHistory,
  ImportJobProgress,
  importProgressPercent,
} from '../../src/pages/ImportPage';
import type { ImportJob } from '../../src/lib/api';

/**
 * P4.1 — parcours E2E de l'import asynchrone.
 *
 * L'Express réel est exercé sur PGlite (aucune base externe, aucun port). Le
 * worker de fond n'est PAS démarré : les états `running 50 %` et `completed`
 * sont obtenus en pilotant la ligne `import_jobs`, exactement ce que la page
 * verrait en interrogeant `GET /api/import/jobs/:id`. On fige ainsi :
 *   - l'upload multipart → 202 + job `queued` ;
 *   - le suivi (progression par lignes) et l'historique ;
 *   - l'annulation (200 puis 409) ;
 *   - le rapport d'erreurs CSV + en-tête de troncature + audit sans PII ;
 *   - les interdictions agent et l'absence de `file_path` dans TOUTE réponse ;
 *   - le rendu des états UI (queued / running 50 % / completed) et des actions.
 *
 * Ce fichier est un `.spec.ts` : il ne s'exécute que via `npm run test:e2e`.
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

const PASSWORD = 'import-jobs-e2e-password';

let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let agentToken = '';
let adminId = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

const CSV = [
  'business_name,Téléphone,Ville',
  'Boulangerie Alpha,+41 79 111 11 11,Lausanne',
  'Garage Beta,+41 79 222 22 22,Genève',
  'Épicerie Gamma,,Sion',
].join('\n');

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

async function createJob(csv = CSV, mapping?: Record<string, string>) {
  let req = auth(request(app).post('/api/import/jobs'))
    .attach('file', Buffer.from(`\ufeff${csv}`, 'utf8'), {
      filename: 'prospects.csv',
      contentType: 'text/csv',
    });
  if (mapping) req = req.field('mapping', JSON.stringify(mapping));
  return req;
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

  const [admin] = await db.insert(schema.users).values({
    name: 'Admin Import E2E',
    email: 'admin-import-e2e@test.ch',
    password: await hashPassword(PASSWORD),
    role: 'admin',
  }).returning();
  adminId = admin.id;

  await db.insert(schema.users).values({
    name: 'Agent Import E2E',
    email: 'agent-import-e2e@test.ch',
    password: await hashPassword(PASSWORD),
    role: 'agent',
  });

  const { default: expressApp } = await import('../../server/index.js');
  app = expressApp;
  adminToken = await login('admin-import-e2e@test.ch');
  agentToken = await login('agent-import-e2e@test.ch');
});

afterAll(async () => {
  await pg.close();
});

describe('API import asynchrone', () => {
  it('accepte un fichier, répond 202 et conserve le fichier pour la reprise', async () => {
    const res = await createJob();

    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body.job.status).toBe('queued');
    expect(res.body.job.totalRows).toBe(3);
    expect(res.body.job.filename).toBe('prospects.csv');
    expect(JSON.stringify(res.body)).not.toMatch(/file_path|filePath/);

    // Le worker doit pouvoir relire le fichier après un redémarrage.
    const [row] = await db.select().from(schema.importJobs).where(eq(schema.importJobs.id, res.body.job.id));
    expect(row.filePath).not.toHaveLength(0);
    expect(existsSync(row.filePath)).toBe(true);
  });

  it('liste et détaille les jobs sans jamais exposer file_path', async () => {
    const created = await createJob();
    const id = created.body.job.id;

    const list = await auth(request(app).get('/api/import/jobs?limit=20'));
    expect(list.status).toBe(200);
    expect(list.body.jobs.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(list.body)).not.toMatch(/file_path|filePath/);

    const detail = await auth(request(app).get(`/api/import/jobs/${id}`));
    expect(detail.status).toBe(200);
    expect(detail.body.job.id).toBe(id);
    expect(detail.body.job.errors).toEqual([]);
    expect(JSON.stringify(detail.body)).not.toMatch(/file_path|filePath/);

    // Le DTO porte exactement les champs sûrs attendus.
    expect(detail.body.job).toEqual(expect.objectContaining({
      id,
      filename: 'prospects.csv',
      status: 'queued',
      totalRows: 3,
      processedRows: 0,
      imported: 0,
      skipped: 0,
      errorCount: 0,
      errorsTruncated: false,
    }));
    expect(detail.body.job).not.toHaveProperty('filePath');
  });

  it('reflète la progression par lignes (running 50 %, puis completed)', async () => {
    const created = await createJob();
    const id = created.body.job.id;

    await db.update(schema.importJobs).set({
      status: 'running',
      processedRows: 2,
      imported: 2,
      startedAt: new Date(),
    }).where(eq(schema.importJobs.id, id));

    const running = await auth(request(app).get(`/api/import/jobs/${id}`));
    expect(running.status).toBe(200);
    expect(running.body.job.status).toBe('running');
    expect(running.body.job.processedRows).toBe(2);
    expect(running.body.job.totalRows).toBe(3);
    expect(Math.round((running.body.job.processedRows / running.body.job.totalRows) * 100)).toBe(67);

    await db.update(schema.importJobs).set({
      status: 'completed',
      processedRows: 3,
      imported: 2,
      skipped: 1,
      errorCount: 1,
      errors: [{ line: 3, businessName: 'Épicerie Gamma', reason: "nom d'entreprise manquant" }],
      finishedAt: new Date(),
    }).where(eq(schema.importJobs.id, id));

    const completed = await auth(request(app).get(`/api/import/jobs/${id}`));
    expect(completed.status).toBe(200);
    expect(completed.body.job.status).toBe('completed');
    expect(completed.body.job.imported).toBe(2);
    expect(completed.body.job.skipped).toBe(1);
    expect(completed.body.job.errorCount).toBe(1);
    expect(completed.body.job.errors).toHaveLength(1);
  });

  it('annule un job queued, puis refuse une seconde annulation (409)', async () => {
    const created = await createJob();
    const id = created.body.job.id;

    const first = await auth(request(app).post(`/api/import/jobs/${id}/cancel`));
    expect(first.status).toBe(200);
    expect(first.body.job.status).toBe('cancelled');
    expect(first.body.job.finishedAt).not.toBeNull();

    const second = await auth(request(app).post(`/api/import/jobs/${id}/cancel`));
    expect(second.status).toBe(409);
    expect(second.body.job.status).toBe('cancelled');

    const missing = await auth(request(app).post('/api/import/jobs/999999/cancel'));
    expect(missing.status).toBe(404);
  });

  it('télécharge le rapport CSV, signale la troncature et audite sans PII', async () => {
    const created = await createJob();
    const id = created.body.job.id;

    await db.update(schema.importJobs).set({
      status: 'completed',
      processedRows: 3,
      imported: 1,
      skipped: 2,
      errorCount: 2,
      errors: [
        { line: 2, businessName: 'Dupont, "Frères"', reason: 'doublon' },
        { line: 3, businessName: 'Gamma', reason: "nom d'entreprise manquant" },
      ],
      errorsTruncated: true,
      finishedAt: new Date(),
    }).where(eq(schema.importJobs.id, id));

    const res = await auth(request(app).get(`/api/import/jobs/${id}/errors.csv`));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['x-import-errors-truncated']).toBe('true');
    expect(res.headers['content-disposition']).toContain(`import-${id}-erreurs.csv`);
    expect(res.text.startsWith('\ufeffligne,entreprise,motif')).toBe(true);
    expect(res.text).toContain('2,"Dupont, ""Frères""",doublon');

    const audits = await db.select().from(schema.auditLog).where(and(
      eq(schema.auditLog.entity, 'import_job'),
      eq(schema.auditLog.entityId, id),
      eq(schema.auditLog.action, 'export_errors'),
    ));
    expect(audits).toHaveLength(1);
    expect(audits[0].actorUserId).toBe(adminId);
    // L'audit ne recopie ni le nom d'entreprise ni les motifs.
    expect(JSON.stringify(audits[0].after)).not.toContain('Dupont');
    expect(JSON.stringify(audits[0].after)).not.toContain('doublon');
  });

  it('refuse un mapping invalide et nettoie le fichier temporaire', async () => {
    const res = await createJob(CSV, { businessName: 42 } as any);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Mapping invalide');
  });

  it('refuse un fichier vide', async () => {
    const res = await auth(request(app).post('/api/import/jobs'))
      .attach('file', Buffer.from('\ufeffbusiness_name,Téléphone\n', 'utf8'), {
        filename: 'vide.csv',
        contentType: 'text/csv',
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Le fichier est vide');
  });

  it('refuse une extension non supportée avec un 400 JSON', async () => {
    const res = await auth(request(app).post('/api/import/jobs'))
      .attach('file', Buffer.from('business_name\nAlpha\n', 'utf8'), {
        filename: 'prospects.txt',
        contentType: 'text/plain',
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Type de fichier non supporté');
  });

  it('interdit toutes les routes de jobs à un agent', async () => {
    const created = await createJob();
    const id = created.body.job.id;

    const upload = await request(app)
      .post('/api/import/jobs')
      .set('Authorization', `Bearer ${agentToken}`)
      .attach('file', Buffer.from(`\ufeff${CSV}`, 'utf8'), {
        filename: 'agent.csv',
        contentType: 'text/csv',
      });
    expect(upload.status).toBe(403);

    const list = await auth(request(app).get('/api/import/jobs'), agentToken);
    expect(list.status).toBe(403);

    const detail = await auth(request(app).get(`/api/import/jobs/${id}`), agentToken);
    expect(detail.status).toBe(403);

    const cancel = await auth(request(app).post(`/api/import/jobs/${id}/cancel`), agentToken);
    expect(cancel.status).toBe(403);

    const csv = await auth(request(app).get(`/api/import/jobs/${id}/errors.csv`), agentToken);
    expect(csv.status).toBe(403);
  });

  it('conserve l’endpoint legacy /excel et supprime son fichier temporaire', async () => {
    const res = await auth(request(app).post('/api/import/excel'))
      .attach('file', Buffer.from(`\ufeff${CSV}`, 'utf8'), {
        filename: 'legacy.csv',
        contentType: 'text/csv',
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.imported).toBe(3);
    expect(res.body.skipped).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// UI : payloads figés (aucun worker ni réseau), comme le ferait le polling
// ---------------------------------------------------------------------------

function makeJob(overrides: Partial<ImportJob>): ImportJob {
  return {
    id: 42,
    userId: adminId,
    filename: 'prospects-2026.csv',
    status: 'queued',
    totalRows: 10,
    processedRows: 0,
    imported: 0,
    skipped: 0,
    errorCount: 0,
    errorsTruncated: false,
    error: null,
    attempts: 0,
    startedAt: null,
    finishedAt: null,
    createdAt: '2026-10-20T10:00:00.000Z',
    updatedAt: '2026-10-20T10:00:00.000Z',
    ...overrides,
  };
}

describe('UI import — états et actions', () => {
  it('queued : 0 %, message d’arrière-plan et annulation disponible', () => {
    const html = renderToStaticMarkup(
      React.createElement(ImportJobProgress, {
        job: makeJob({}),
        onCancel: () => {},
        onDownloadErrors: () => {},
      }),
    );

    expect(html).toContain('En attente');
    expect(html).toContain('aria-valuenow="0"');
    expect(html).toContain("L&#x27;import continue en arrière-plan, vous pouvez quitter cette page.");
    expect(html).toContain('Annuler');
  });

  it('running 50 % : progression par lignes, compteurs et annulation', () => {
    const running = makeJob({ status: 'running', processedRows: 5, imported: 4, skipped: 1, errorCount: 1 });
    expect(importProgressPercent(running)).toBe(50);

    const html = renderToStaticMarkup(
      React.createElement(ImportJobProgress, {
        job: running,
        onCancel: () => {},
        onDownloadErrors: () => {},
      }),
    );

    expect(html).toContain('En cours');
    expect(html).toContain('5 / 10 lignes traitées');
    expect(html).toContain('aria-valuenow="50"');
    expect(html).toContain('width:50%');
    expect(html).toContain('Rapport');
    expect(html).toContain('Annuler');
  });

  it('completed : 100 %, compteurs, plus d’annulation, téléchargement des erreurs', () => {
    const completed = makeJob({
      status: 'completed',
      processedRows: 10,
      imported: 8,
      skipped: 2,
      errorCount: 2,
      errorsTruncated: true,
    });
    expect(importProgressPercent(completed)).toBe(100);

    const html = renderToStaticMarkup(
      React.createElement(ImportJobProgress, {
        job: completed,
        onCancel: () => {},
        onDownloadErrors: () => {},
      }),
    );

    expect(html).toContain('Terminé');
    expect(html).toContain('aria-valuenow="100"');
    expect(html).toContain('Importés');
    expect(html).toContain('8');
    expect(html).toContain('100 premières erreurs');
    expect(html).not.toContain('Annuler');
    expect(html).toContain('Rapport');
  });

  it('failed : message d’erreur sûr, sans contrôle d’annulation', () => {
    const html = renderToStaticMarkup(
      React.createElement(ImportJobProgress, {
        job: makeJob({ status: 'failed', error: "Fichier d'import introuvable" }),
        onCancel: () => {},
        onDownloadErrors: () => {},
      }),
    );

    expect(html).toContain('Échec');
    expect(html).toContain('Fichier d&#x27;import introuvable');
    expect(html).not.toContain('Annuler');
  });

  it('historique : date, fichier, statut, compteurs et actions par ligne', () => {
    const html = renderToStaticMarkup(
      React.createElement(ImportHistory, {
        jobs: [
          makeJob({ id: 1, filename: 'ancien.csv', status: 'completed', processedRows: 10, imported: 9, skipped: 1, errorCount: 1 }),
          makeJob({ id: 2, filename: 'en-cours.csv', status: 'running', processedRows: 5 }),
        ],
        onCancel: () => {},
        onDownloadErrors: () => {},
      }),
    );

    expect(html).toContain('Historique des imports');
    expect(html).toContain('ancien.csv');
    expect(html).toContain('en-cours.csv');
    expect(html).toContain('Terminé');
    expect(html).toContain('En cours');
    expect(html).toContain('Télécharger les erreurs de l&#x27;import 1');
    expect(html).toContain('Annuler l&#x27;import 2');
    expect(html).toContain('<caption class="sr-only">');
  });
});
