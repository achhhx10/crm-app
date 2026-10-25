import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * Scripts 2.0 — CRUD admin et lecture contextuelle.
 *
 * L'application Express RÉELLE est exercée contre PGlite. Le contrat vérifié
 * est celui des deux écrans :
 *   - `/admin/scripts` : CRUD complet, filtres langue/type/stade/objection,
 *     bascule active, visibilité de l'inactif ;
 *   - poste d'appel : un agent ne reçoit QUE l'actif, quoi qu'il demande.
 *
 * Aucune base distante, aucun port : `NODE_ENV=test` et le Proxy Drizzle sur
 * `server/db/index.js` (même harnais que tests/queue/queue.routes.test.ts).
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

const PASSWORD = 'scripts-routes-password';

let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let agentToken = '';

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string) {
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

async function listScripts(query = '', token = adminToken) {
  const res = await auth(request(app).get(`/api/scripts${query}`), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.scripts as Array<{
    id: number;
    language: string;
    kind: string;
    title: string;
    body: string;
    position: number;
    active: boolean;
    stage: string | null;
    objection: string | null;
  }>;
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

  await insertUser('Admin Scripts', 'admin-scripts@routes.test', 'admin');
  await insertUser('Agent Scripts', 'agent-scripts@routes.test', 'agent');

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-scripts@routes.test');
  agentToken = await login('agent-scripts@routes.test');
});

afterAll(async () => {
  await pg?.close();
});

describe('Scripts 2.0 — lecture contexte et sécurité', () => {
  it('refuse la lecture sans jeton', async () => {
    const res = await request(app).get('/api/scripts');
    expect(res.status).toBe(401);
  });

  it('renvoie le contexte (stage, objection, active) dans chaque ligne', async () => {
    const rows = await listScripts('?language=fr&kind=objection');
    expect(rows.length).toBeGreaterThanOrEqual(4);
    for (const row of rows) {
      expect(row).toHaveProperty('stage');
      expect(row).toHaveProperty('objection');
      expect(row).toHaveProperty('active');
      expect(row.active).toBe(true);
    }
    // La seed 0008 est bien exposée avec sa clé d'objection.
    const byObjection = new Map(rows.map((row) => [row.objection, row]));
    expect(byObjection.get('pas_de_temps')?.title).toContain("Je n'ai pas le temps");
    expect(byObjection.get('deja_equippe')?.title).toContain('déjà équipé');
    expect(byObjection.get('faut_en_parler')?.title).toContain('associé');
  });

  it('filtre par langue, type, stade et objection', async () => {
    const staged = await auth(request(app).post('/api/scripts')).send({
      language: 'fr',
      kind: 'appel',
      title: 'Ouverture — prospects contactés',
      body: 'Bonjour {entreprise}, je vous appelle à {ville}.',
      stage: 'contacte',
      objection: null,
      position: 7,
    });
    expect(staged.status, JSON.stringify(staged.body)).toBe(201);

    const byStage = await listScripts('?language=fr&kind=appel&stage=contacte');
    expect(byStage.map((row) => row.id)).toEqual([staged.body.id]);

    const byObjection = await listScripts('?objection=objection_inconnue');
    expect(byObjection).toEqual([]);

    const keyed = await listScripts('?language=fr&kind=objection&objection=pas_de_temps');
    expect(keyed).toHaveLength(1);
    expect(keyed[0].objection).toBe('pas_de_temps');

    // `all` / `toutes` ne filtrent pas (valeurs envoyées par les selects UI).
    const allStages = await listScripts('?language=fr&kind=appel&stage=toutes');
    expect(allStages.map((row) => row.id)).toContain(staged.body.id);

    // Nettoyage : les tests suivants comptent les scripts actifs.
    await auth(request(app).delete(`/api/scripts/${staged.body.id}`));
  });

  it('masque l’inactif à l’agent, même avec includeInactive=1', async () => {
    const created = await auth(request(app).post('/api/scripts')).send({
      language: 'fr',
      kind: 'relance',
      title: 'Relance inactive (test agent)',
      body: 'Rappel de votre rendez-vous.',
      active: false,
      position: 9,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.active).toBe(false);

    const agentDefault = await listScripts('?language=fr&kind=relance', agentToken);
    expect(agentDefault.map((row) => row.id)).not.toContain(created.body.id);

    const agentInactive = await listScripts('?includeInactive=1&language=fr&kind=relance', agentToken);
    expect(agentInactive.map((row) => row.id)).not.toContain(created.body.id);

    const adminDefault = await listScripts('?language=fr&kind=relance');
    expect(adminDefault.map((row) => row.id)).not.toContain(created.body.id);

    const adminInactive = await listScripts('?includeInactive=1&language=fr&kind=relance');
    const row = adminInactive.find((item) => item.id === created.body.id);
    expect(row).toBeDefined();
    expect(row!.active).toBe(false);
  });

  it('réactive un script via PUT et le rend de nouveau visible à l’agent', async () => {
    const created = await auth(request(app).post('/api/scripts')).send({
      language: 'fr',
      kind: 'relance',
      title: 'Relance à réactiver (test PUT)',
      body: 'Rappel de votre rendez-vous.',
      active: false,
      position: 10,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const updated = await auth(request(app).put(`/api/scripts/${created.body.id}`)).send({
      active: true,
      stage: 'interesse',
      objection: 'trop_cher',
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.active).toBe(true);
    expect(updated.body.stage).toBe('interesse');
    expect(updated.body.objection).toBe('trop_cher');

    const agentRows = await listScripts('?language=fr&kind=relance', agentToken);
    expect(agentRows.map((row) => row.id)).toContain(created.body.id);
  });

  it('persiste puis efface le contexte quand PUT reçoit null', async () => {
    const created = await auth(request(app).post('/api/scripts')).send({
      language: 'de',
      kind: 'objection',
      title: 'Einwand — keine Zeit',
      body: 'Ich verstehe, ich fasse mich kurz.',
      stage: 'kontaktiert',
      objection: 'pas_de_temps',
      position: 5,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.stage).toBe('kontaktiert');

    const cleared = await auth(request(app).put(`/api/scripts/${created.body.id}`)).send({
      stage: null,
      objection: '',
    });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.stage).toBeNull();
    expect(cleared.body.objection).toBeNull();
  });

  it('refuse les contextes trop longs', async () => {
    const longStage = await auth(request(app).post('/api/scripts')).send({
      language: 'fr',
      kind: 'appel',
      title: 'Stade trop long',
      body: 'Texte.',
      stage: 'x'.repeat(41),
    });
    expect(longStage.status).toBe(400);

    const longObjection = await auth(request(app).post('/api/scripts')).send({
      language: 'fr',
      kind: 'objection',
      title: 'Objection trop longue',
      body: 'Texte.',
      objection: 'y'.repeat(81),
    });
    expect(longObjection.status).toBe(400);
  });
});

describe('Scripts 2.0 — écritures réservées à l’admin', () => {
  it('refuse POST, PUT et DELETE à un agent', async () => {
    const post = await auth(request(app).post('/api/scripts'), agentToken).send({
      language: 'fr',
      kind: 'appel',
      title: 'Création interdite',
      body: 'Texte.',
    });
    expect(post.status).toBe(403);

    const put = await auth(request(app).put('/api/scripts/1'), agentToken).send({ title: 'Modification interdite' });
    expect(put.status).toBe(403);

    const del = await auth(request(app).delete('/api/scripts/1'), agentToken);
    expect(del.status).toBe(403);
  });

  it('supprime un script (admin) et journalise l’action', async () => {
    const created = await auth(request(app).post('/api/scripts')).send({
      language: 'it',
      kind: 'appel',
      title: 'Apertura temporanea',
      body: 'Buongiorno, sono {votre nom}.',
      stage: 'identifie',
      position: 11,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const del = await auth(request(app).delete(`/api/scripts/${created.body.id}`));
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    expect(del.body).toEqual({ ok: true });

    const rows = await listScripts('?includeInactive=1&language=it&kind=appel');
    expect(rows.map((row) => row.id)).not.toContain(created.body.id);

    const missing = await auth(request(app).delete(`/api/scripts/${created.body.id}`));
    expect(missing.status).toBe(404);

    const audit = await pg.query(
      "SELECT action, entity_id FROM audit_log WHERE entity = 'script' AND action = 'deleted' AND entity_id = $1",
      [created.body.id],
    );
    expect(audit.rows).toHaveLength(1);
  });

  it('conserve la contrainte d’unicité (langue, type, titre)', async () => {
    const payload = {
      language: 'fr',
      kind: 'appel',
      title: 'Doublon scripts 2.0',
      body: 'Premier texte.',
    };
    const first = await auth(request(app).post('/api/scripts')).send(payload);
    expect(first.status).toBe(201);
    const second = await auth(request(app).post('/api/scripts')).send(payload);
    expect(second.status).toBe(409);
    await auth(request(app).delete(`/api/scripts/${first.body.id}`));
  });
});
