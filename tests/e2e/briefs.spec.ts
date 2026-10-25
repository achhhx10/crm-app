import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * Briefs 2.0 — parcours de bout en bout (serveur réel sur PGlite + rendu SSR).
 *
 * Le harnais E2E du projet n'ouvre pas de navigateur : il exerce l'Express réel
 * puis rend les composants avec `renderToStaticMarkup`, comme le fait déjà
 * `admin-live.spec.ts`. On fige ainsi les deux moitiés du contrat :
 *   - l'admin cible une ÉQUIPE, seuls ses membres actifs reçoivent le brief ;
 *   - l'agent voit le brief en attente (`pending=1`) et son accusé de lecture
 *     fait passer la ligne admin de « En attente » à « Lu » ;
 *   - la bannière n'affiche que le brief courant et disparaît quand il n'y a
 *     plus rien à lire (acquittement).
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

const PASSWORD = 'briefs-e2e-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let aliceToken = '';
let bobToken = '';

let aliceId = 0;
let bobId = 0;
let teamAlpha = 0;
let teamBeta = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(
  name: string,
  email: string,
  role: string,
  overrides: Record<string, unknown> = {},
): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role, ...overrides })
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
      query: (text: string, params?: readonly unknown[]) =>
        pg.query(text, params === undefined ? undefined : [...params]) as never,
      exec: (text: string) => pg.exec(text),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  state.db = db;

  const [alpha] = await db.insert(schema.teams).values({ name: 'Équipe Terrain' }).returning();
  const [beta] = await db.insert(schema.teams).values({ name: 'Équipe Sédentaire' }).returning();
  teamAlpha = alpha.id;
  teamBeta = beta.id;

  await insertUser('Admin Briefs E2E', 'admin-briefs-e2e@test.ch', 'admin');
  aliceId = await insertUser('Alice Terrain', 'alice-briefs-e2e@test.ch', 'agent', { teamId: teamAlpha });
  bobId = await insertUser('Bob Sédentaire', 'bob-briefs-e2e@test.ch', 'agent', { teamId: teamBeta });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-briefs-e2e@test.ch');
  aliceToken = await login('alice-briefs-e2e@test.ch');
  bobToken = await login('bob-briefs-e2e@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('Briefs 2.0 — ciblage d’équipe et accusés de lecture', () => {
  it('publie pour une équipe : seuls ses membres actifs sont notifiés', async () => {
    const res = await auth(request(app).post('/api/briefs')).send({
      title: 'Script allemand prioritaire',
      body: 'Cette semaine, appeler les prospects DE avant 11 h.',
      teamIds: [teamAlpha],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.targetUserIds).toEqual([aliceId]);

    const aliceNotifs = await db.select().from(schema.notifications);
    expect(aliceNotifs.filter((row: any) => row.userId === aliceId)).toHaveLength(1);
    expect(aliceNotifs.filter((row: any) => row.userId === bobId)).toHaveLength(0);

    const pending = await auth(request(app).get('/api/briefs?pending=1'), aliceToken);
    expect(pending.status, JSON.stringify(pending.body)).toBe(200);
    expect(pending.body.briefs).toHaveLength(1);
    expect(pending.body.briefs[0]).toMatchObject({
      title: 'Script allemand prioritaire',
      acked: false,
      targetCount: 1,
      ackedBy: 0,
    });

    const bobPending = await auth(request(app).get('/api/briefs?pending=1'), bobToken);
    expect(bobPending.body.briefs).toHaveLength(0);
  });

  it('la bannière rend le brief en attente, puis disparaît une fois lu', async () => {
    const pending = await auth(request(app).get('/api/briefs?pending=1'), aliceToken);
    const brief = pending.body.briefs[0];

    const { BriefBannerView } = await import('../../src/components/collab/BriefBanner.js');
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(BriefBannerView as any, {
          brief,
          onAck: () => undefined,
          onDismiss: () => undefined,
        }),
      ),
    );

    expect(html).toContain('data-testid="brief-banner"');
    expect(html).toContain('Script allemand prioritaire');
    expect(html).toContain('appeler les prospects DE');
    expect(html).toContain("J&#x27;ai lu");
    expect(html).toContain('Voir tous');
    expect(html).toContain('href="/today"');

    // Après acquittement, `pending=1` est vide : la bannière n'a plus rien à
    // rendre (composant contrôlé par la donnée, pas par un état local).
    await auth(request(app).post(`/api/briefs/${brief.id}/ack`), aliceToken).expect(200);

    const after = await auth(request(app).get('/api/briefs?pending=1'), aliceToken);
    expect(after.body.briefs).toHaveLength(0);

    const emptyHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(BriefBannerView as any, {
          brief: after.body.briefs[0] ?? null,
          onAck: () => undefined,
          onDismiss: () => undefined,
        }),
      ),
    );
    expect(emptyHtml).not.toContain('data-testid="brief-banner"');
  });

  it('les reçus admin passent de « En attente » à « Lu »', async () => {
    const created = await auth(request(app).post('/api/briefs')).send({
      title: 'Point équipe',
      body: 'Merci de confirmer la lecture.',
      teamIds: [teamAlpha, teamBeta],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const before = await auth(request(app).get(`/api/briefs/${created.body.id}/receipts`));
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body).toMatchObject({ acked: 0, pending: 2 });
    expect(before.body.targets).toHaveLength(2);

    const aliceTarget = before.body.targets.find((target: any) => target.userId === aliceId);
    const bobTarget = before.body.targets.find((target: any) => target.userId === bobId);
    expect(aliceTarget.ackedAt).toBeNull();
    expect(bobTarget.ackedAt).toBeNull();

    const { BriefReceiptList } = await import('../../src/components/collab/BriefBanner.js');
    const pendingHtml = renderToStaticMarkup(
      React.createElement(BriefReceiptList as any, { receipts: before.body }),
    );
    expect(pendingHtml).toContain('En attente');
    expect(pendingHtml).toContain('0/2 ont lu');

    await auth(request(app).post(`/api/briefs/${created.body.id}/ack`), aliceToken).expect(200);

    const after = await auth(request(app).get(`/api/briefs/${created.body.id}/receipts`));
    expect(after.body).toMatchObject({ acked: 1, pending: 1 });
    expect(after.body.targets.find((target: any) => target.userId === aliceId).ackedAt).not.toBeNull();
    expect(after.body.targets.find((target: any) => target.userId === bobId).ackedAt).toBeNull();

    const afterHtml = renderToStaticMarkup(
      React.createElement(BriefReceiptList as any, { receipts: after.body }),
    );
    expect(afterHtml).toContain('Lu ·');
    expect(afterHtml).toContain('En attente');
    expect(afterHtml).toContain('1/2 ont lu');

    // Un agent n'a pas accès aux reçus.
    const forbidden = await auth(request(app).get(`/api/briefs/${created.body.id}/receipts`), bobToken);
    expect(forbidden.status).toBe(403);
  });
});
