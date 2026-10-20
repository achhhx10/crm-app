import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { buildDigestHtml } from '../../server/utils/digest.js';
import { evaluateAlerts } from '../../server/utils/alerts.js';

/**
 * F0.2/F0.3 — non-régression des filtres de rôle après `demarcheur` → `agent`.
 *
 * La migration de données réécrit `users.role = 'demarcheur'` en `'agent'`.
 * Cinq modules interrogeaient encore l'ancien libellé en SQL : après migration,
 * leurs listes se vidaient sans erreur (équipe vide, digest à 0 commercial,
 * aucun destinataire de brief, aucune alerte d'inactivité, objectifs vides).
 *
 * Chaque test ci-dessous vérifie qu'un compte `agent` CANONIQUE et un compte
 * `demarcheur` HISTORIQUE (base restaurée, seed exécuté après la migration)
 * sont tous les deux vus par le module concerné. Le compte admin sert de
 * témoin négatif : il ne doit pas être compté comme commercial.
 *
 * L'application Express réelle est exercée contre PGlite : aucun accès réseau,
 * aucune base de production.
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

const PASSWORD = 'role-filters-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let adminId = 0;
let agentId = 0;
let legacyId = 0;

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
    .values({ name: 'Admin', email: 'admin@role-filters.test', password: hash, role: 'admin' })
    .returning();
  const [agent] = await db
    .insert(schema.users)
    .values({ name: 'Agent Canonique', email: 'agent@role-filters.test', password: hash, role: 'agent' })
    .returning();
  // Ligne historique : la migration 0003 la convertirait, mais un seed ou une
  // restauration peut en réintroduire après coup. Les filtres doivent la voir.
  const [legacy] = await db
    .insert(schema.users)
    .values({ name: 'Agent Historique', email: 'legacy@role-filters.test', password: hash, role: 'demarcheur' })
    .returning();

  adminId = admin.id;
  agentId = agent.id;
  legacyId = legacy.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: 'admin@role-filters.test', password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  adminToken = login.body.token;
});

afterAll(async () => {
  await pg?.close();
});

const auth = (req: request.Test) => req.set('Authorization', `Bearer ${adminToken}`);

describe('F0.2 — filtres de rôle legacy (demarcheur → agent)', () => {
  it('GET /api/teams/live liste l’agent canonique ET le démarcheur historique, jamais l’admin', async () => {
    const res = await auth(request(app).get('/api/teams/live'));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = res.body.members.map((m: any) => m.userId);
    expect(ids).toContain(agentId);
    expect(ids).toContain(legacyId);
    expect(ids).not.toContain(adminId);
  });

  it('GET /api/admin/reps/overview (sélecteur de reps) voit les deux rôles et garde l’admin', async () => {
    const res = await auth(request(app).get('/api/admin/reps/overview'));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = res.body.reps.map((r: any) => r.userId);
    expect(ids).toContain(agentId);
    expect(ids).toContain(legacyId);
    // Le roster admin reste volontairement inclus (file partagée du SuperAdmin).
    expect(ids).toContain(adminId);
    const legacy = res.body.reps.find((r: any) => r.userId === legacyId);
    expect(legacy.role).toBe('demarcheur');
  });

  it('le digest compte les deux rôles comme commerciaux', async () => {
    const { data } = await buildDigestHtml();
    expect(data.activeReps).toBe(2);
  });

  it('un brief sans destinataires explicites part vers les deux rôles, pas vers l’admin', async () => {
    const res = await auth(request(app).post('/api/briefs')).send({
      title: 'Consigne équipe',
      body: 'Merci de relancer vos prospects froids.',
    });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const targets: number[] = res.body.targetUserIds;
    expect(targets).toContain(agentId);
    expect(targets).toContain(legacyId);
    expect(targets).not.toContain(adminId);
    expect(targets).toHaveLength(2);
  });

  it('GET /api/admin/targets/board (console qualité) affiche les deux rôles', async () => {
    const res = await auth(request(app).get('/api/admin/targets/board'));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = res.body.rows.map((r: any) => r.userId);
    expect(ids).toContain(agentId);
    expect(ids).toContain(legacyId);
    expect(ids).not.toContain(adminId);
  });

  it('l’évaluation des alertes détecte l’inactivité des deux rôles', async () => {
    await evaluateAlerts();

    const raised = await db
      .select({ userId: schema.alerts.userId, ruleCode: schema.alerts.ruleCode })
      .from(schema.alerts)
      .where(eq(schema.alerts.ruleCode, 'repos_sans_activite'));
    const userIds = raised.map((a: any) => a.userId);

    expect(userIds).toContain(agentId);
    expect(userIds).toContain(legacyId);
    expect(userIds).not.toContain(adminId);
  });
});
