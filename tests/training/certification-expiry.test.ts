import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import {
  expireStaleCertifications,
  getTrainingStatus,
  grantCertification,
  isPhoningAllowed,
} from '../../server/services/training.js';

/**
 * Cycle de vie des certifications — expiration et renouvellement.
 *
 * Avant ce chantier, `status = 'expired'` n'était JAMAIS écrit au runtime :
 * une certification échue restait `active`, l'admin la voyait valide et
 * l'index unique partiel (`training_certifications_active_user_uq`) empêchait
 * un renouvellement sans révocation manuelle.
 *
 * Ce que ces tests verrouillent :
 *   - une ligne `active` dont `expires_at` est passé ne vaut PAS une
 *     certification : le gate de phoning la bloque ;
 *   - le balayage idempotent la matérialise en `expired` avec audit ;
 *   - une certification future ou sans échéance n'est pas touchée ;
 *   - le renouvellement par `grantCertification` réussit sans révocation
 *     manuelle (l'ancienne preuve échue est expirée avant l'INSERT).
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

let pg: PGlite;
let db: any;
let adminId = 0;
let agentId = 0;

const DAY = 24 * 3600_000;

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: 'x', role })
    .returning();
  return row.id as number;
}

/**
 * Insère une certification directement. `issued_at` est reculé assez loin
 * pour respecter la contrainte SQL `expires_at > issued_at` quand l'échéance
 * est dans le passé.
 */
async function insertCertification(options: {
  userId: number;
  status?: string;
  expiresAt: Date | null;
  capabilities?: string[];
  source?: string;
}): Promise<number> {
  const issuedAt = new Date(Date.now() - 90 * DAY);
  const [row] = await db
    .insert(schema.trainingCertifications)
    .values({
      userId: options.userId,
      level: 'N1',
      source: options.source ?? 'admin_override',
      status: options.status ?? 'active',
      issuedAt,
      expiresAt: options.expiresAt,
      revokedAt: options.status === 'revoked' ? new Date(Date.now() - DAY) : null,
      revokeReason: options.status === 'revoked' ? 'test' : null,
      capabilities: options.capabilities ?? ['call', 'book_meeting', 'close_deal', 'view_amounts'],
      contentVersion: 'test',
    })
    .returning();
  return row.id as number;
}

async function certificationRow(id: number): Promise<any> {
  const [row] = await db
    .select()
    .from(schema.trainingCertifications)
    .where(eq(schema.trainingCertifications.id, id));
  return row;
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

  adminId = await insertUser('Admin Expiration', 'admin-expiration@test.ch', 'admin');
});

beforeEach(async () => {
  await db.delete(schema.auditLog);
  await db.delete(schema.trainingCertifications);
  await db.delete(schema.users).where(sql`email LIKE 'agent-expiration-%'`);
  agentId = await insertUser('Agent Expiration', 'agent-expiration-1@test.ch', 'agent');
});

afterAll(async () => {
  await pg.close();
});

describe('gate de phoning', () => {
  it('bloque une ligne active dont expires_at est dépassé', async () => {
    const certId = await insertCertification({
      userId: agentId,
      expiresAt: new Date(Date.now() - DAY),
    });

    // Le statut est encore `active` : c'est exactement l'état produit avant
    // que le balayage n'existe. Le gate doit refuser quand même.
    expect((await certificationRow(certId)).status).toBe('active');
    await expect(isPhoningAllowed(agentId)).resolves.toBe(false);

    const status = await getTrainingStatus(agentId);
    expect(status.certified).toBe(false);
    expect(status.canCall).toBe(false);
    expect(status.missing.map((item) => item.code)).toContain('certification_expired');
  });

  it('accepte une ligne active non échue', async () => {
    await insertCertification({ userId: agentId, expiresAt: new Date(Date.now() + 30 * DAY) });
    await expect(isPhoningAllowed(agentId)).resolves.toBe(true);
  });
});

describe('expireStaleCertifications', () => {
  it('matérialise les échéances passées, avec audit, sans toucher au reste', async () => {
    const pastId = await insertCertification({
      userId: agentId,
      expiresAt: new Date(Date.now() - DAY),
    });
    const futureId = await insertCertification({
      userId: await insertUser('Agent Futur', 'agent-expiration-2@test.ch', 'agent'),
      expiresAt: new Date(Date.now() + 30 * DAY),
    });
    const noExpiryId = await insertCertification({
      userId: await insertUser('Agent Sans Échéance', 'agent-expiration-3@test.ch', 'agent'),
      expiresAt: null,
    });
    const revokedId = await insertCertification({
      userId: await insertUser('Agent Révoqué', 'agent-expiration-4@test.ch', 'agent'),
      status: 'revoked',
      expiresAt: new Date(Date.now() - DAY),
    });

    const first = await expireStaleCertifications();
    expect(first.expired).toBe(1);
    expect(first.ids).toEqual([pastId]);

    expect((await certificationRow(pastId)).status).toBe('expired');
    expect((await certificationRow(futureId)).status).toBe('active');
    expect((await certificationRow(noExpiryId)).status).toBe('active');
    // Une révocation reste une révocation : le balayage ne réécrit pas le veto.
    expect((await certificationRow(revokedId)).status).toBe('revoked');

    const audits = await db.execute(sql`
      SELECT action, entity_id, actor_user_id, after
        FROM audit_log
       WHERE entity = 'training_certification'
       ORDER BY id
    `);
    const rows = (audits as any).rows as Array<any>;
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe('expire');
    expect(Number(rows[0].entity_id)).toBe(pastId);
    expect(rows[0].actor_user_id).toBeNull();
    expect(rows[0].after).toMatchObject({ status: 'expired' });

    // Idempotence : le second passage ne trouve plus rien.
    const second = await expireStaleCertifications();
    expect(second.expired).toBe(0);
    expect(second.ids).toEqual([]);
  });
});

describe('renouvellement', () => {
  it('renouvelle une certification active échue sans révocation manuelle', async () => {
    const oldId = await insertCertification({
      userId: agentId,
      expiresAt: new Date(Date.now() - DAY),
    });

    const renewed = await grantCertification(adminId, {
      userId: agentId,
      source: 'admin_override',
      capabilities: ['call', 'book_meeting', 'close_deal', 'view_amounts'],
    });

    expect(renewed.status).toBe('active');
    expect(renewed.expiresAt).toBeNull();
    // L'ancienne preuve n'est pas révoquée (ce n'est pas un veto) : elle est
    // simplement remplacée par une expiration.
    const old = await certificationRow(oldId);
    expect(old.status).toBe('expired');
    expect(old.revokedAt).toBeNull();

    // Le gate bascule immédiatement sur la nouvelle preuve active.
    await expect(isPhoningAllowed(agentId)).resolves.toBe(true);
    const status = await getTrainingStatus(agentId);
    expect(status.certified).toBe(true);
    expect(status.certification?.id).toBe(renewed.id);
  });

  it('renouvelle aussi une ligne déjà passée à expired par le balayage', async () => {
    await insertCertification({
      userId: agentId,
      status: 'expired',
      expiresAt: new Date(Date.now() - DAY),
    });

    const renewed = await grantCertification(adminId, {
      userId: agentId,
      source: 'admin_override',
    });
    expect(renewed.status).toBe('active');
    await expect(isPhoningAllowed(agentId)).resolves.toBe(true);
  });
});
