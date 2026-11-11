import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgent } from '../helpers/training.js';
import {
  DEAL_EVENTS,
  DEAL_MACHINE_MANIFEST,
  DEAL_STATES,
  DEAL_TRANSITIONS,
  allowedDealEvents,
  findDealTransition,
  isTerminalDealState,
} from '../../server/domain/deal.machine.js';
import {
  DealTransitionError,
  applyDealStatusChange,
  applyDealTransition,
} from '../../server/services/deals.js';

/**
 * SM1a — MACHINE VENTE.
 *
 * Preuves couvertes, sur un vrai PostgreSQL embarqué (PGlite) :
 *   1. le manifeste est fermé et JSON-safe ;
 *   2. `sign` écrit statut, `signed_at`, étape du prospect, historique, audit
 *      et ligne de transition ;
 *   3. `lose` fait de même sans exiger le droit de conclure ;
 *   4. les états terminaux refusent toute transition (pas de reopen) ;
 *   5. le guard `can_close` refuse une signature non autorisée en 403 ;
 *   6. `expectedFrom` périmé refuse en 409 `stale_state` ;
 *   7. la même clé d'idempotence ne produit qu'une écriture ;
 *   8. deux signatures concurrentes ne produisent qu'une transition ;
 *   9. l'API HTTP expose les contrats 200/403/409, et le PUT existant refuse
 *      un changement direct depuis un état terminal tout en conservant les
 *      modifications de champs hors statut.
 */

const PASSWORD = 'deals-machine-password';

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

let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let closerId = 0;
let noCloseId = 0;
let closerToken = '';
let noCloseToken = '';

async function insertUser(name: string, role: string, canClose = false): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({
      name,
      email: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}@deals-machine.test`,
      password: await hashPassword(PASSWORD),
      role,
      canClose,
    })
    .returning();
  return row.id as number;
}

async function insertContact(
  businessName: string,
  overrides: Record<string, unknown> = {},
): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      stage: 'proposition_envoyee',
      assignedTo: closerId,
      ...overrides,
    })
    .returning();
  return row.id as number;
}

async function insertDeal(
  contactId: number,
  overrides: Record<string, unknown> = {},
): Promise<number> {
  const [row] = await db
    .insert(schema.deals)
    .values({
      contactId,
      amount: 1_500,
      siteType: 'vitrine_simple',
      status: 'en_cours',
      assignedTo: closerId,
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

function auth(req: request.Test, token = closerToken) {
  return req.set('Authorization', `Bearer ${token}`);
}

async function readTransitions(dealId: number): Promise<
  Array<{
    id: number;
    deal_id: number;
    from_status: string;
    to_status: string;
    event: string;
    actor_id: number | null;
    reason: string | null;
    idempotency_key: string | null;
  }>
> {
  const result = await db.execute(sql`
    SELECT id, deal_id, from_status, to_status, event, actor_id, reason, idempotency_key
      FROM deal_transitions
     WHERE deal_id = ${dealId}
     ORDER BY id
  `);
  return result.rows as any[];
}

async function readAudit(dealId: number): Promise<any[]> {
  return db
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.entity, 'deal'), eq(schema.auditLog.entityId, dealId)));
}

async function readActivity(dealId: number): Promise<any[]> {
  return db.select().from(schema.activityEvents).where(eq(schema.activityEvents.dealId, dealId));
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

  adminId = await insertUser('Admin Machine', 'admin', true);
  closerId = await insertUser('Closer Machine', 'agent', true);
  noCloseId = await insertUser('No Close Machine', 'agent', false);

  // Le droit de conclure exige AUSSI une capacité close_deal : la
  // certification legacy la porte (comme les agents déjà en activité).
  await certifyLegacyAgent(db, closerId);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  closerToken = await login('closer-machine@deals-machine.test');
  noCloseToken = await login('no-close-machine@deals-machine.test');
});

afterAll(async () => {
  await pg?.close();
});

/* ------------------------------------------------------------------------- *
 * MANIFESTE
 * ------------------------------------------------------------------------- */

describe('machine vente — manifeste', () => {
  it('ferme le vocabulaire et déclare signe/perdu terminaux', () => {
    expect(DEAL_STATES).toEqual(['en_cours', 'signe', 'perdu']);
    expect(DEAL_EVENTS).toEqual(['sign', 'lose']);
    expect(isTerminalDealState('signe')).toBe(true);
    expect(isTerminalDealState('perdu')).toBe(true);
    expect(isTerminalDealState('en_cours')).toBe(false);
    expect(allowedDealEvents('en_cours')).toEqual(['sign', 'lose']);
    expect(allowedDealEvents('signe')).toEqual([]);
    expect(allowedDealEvents('perdu')).toEqual([]);
    expect(findDealTransition('en_cours', 'sign')?.to).toBe('signe');
    expect(findDealTransition('en_cours', 'lose')?.to).toBe('perdu');
    expect(findDealTransition('signe', 'sign')).toBeNull();
    expect(findDealTransition('perdu', 'lose')).toBeNull();
  });

  it('décrit guards, effets et audit, et reste sérialisable pour l’UI', () => {
    const sign = DEAL_TRANSITIONS.find((transition) => transition.event === 'sign')!;
    expect(sign.guard).toBe('can_close');
    expect(sign.effects).toContain('set_signed_at');
    expect(sign.effects).toContain('contact_stage_signed');
    expect(sign.audit).toEqual({ entity: 'deal', action: 'sign' });

    const lose = DEAL_TRANSITIONS.find((transition) => transition.event === 'lose')!;
    expect(lose.guard).toBeNull();
    expect(lose.effects).toContain('contact_stage_lost');
    expect(lose.audit).toEqual({ entity: 'deal', action: 'lose' });

    const json = JSON.parse(JSON.stringify(DEAL_MACHINE_MANIFEST));
    expect(json).toEqual(DEAL_MACHINE_MANIFEST);
    expect(json.states.map((entry: any) => entry.id)).toEqual(['en_cours', 'signe', 'perdu']);
    expect(json.states.filter((entry: any) => entry.terminal).map((entry: any) => entry.id)).toEqual([
      'signe',
      'perdu',
    ]);
    expect(json.transitions).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------------- *
 * EXÉCUTEUR
 * ------------------------------------------------------------------------- */

describe('machine vente — exécuteur', () => {
  it('signe : statut, signed_at, étape prospect, historique, transition et audit', async () => {
    const contactId = await insertContact('Boulangerie Signature');
    const dealId = await insertDeal(contactId, { amount: 2_400 });

    const result = await applyDealTransition({
      dealId,
      event: 'sign',
      actorId: closerId,
      expectedFrom: 'en_cours',
      reason: 'Bon de commande signé',
      idempotencyKey: `sign-${dealId}`,
    });

    expect(result.replayed).toBe(false);
    expect(result.previousStatus).toBe('en_cours');
    expect(result.deal.status).toBe('signe');
    expect(result.deal.signedAt).toBeTruthy();
    expect(result.contactStage).toBe('signe');

    const contact = (await db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId)))[0];
    expect(contact.stage).toBe('signe');

    const history = await db
      .select()
      .from(schema.contactStageHistory)
      .where(eq(schema.contactStageHistory.contactId, contactId));
    expect(history).toHaveLength(1);
    expect(history[0].fromStage).toBe('proposition_envoyee');
    expect(history[0].toStage).toBe('signe');
    expect(history[0].changedBy).toBe(closerId);

    const transitions = await readTransitions(dealId);
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({
      deal_id: dealId,
      from_status: 'en_cours',
      to_status: 'signe',
      event: 'sign',
      actor_id: closerId,
      reason: 'Bon de commande signé',
    });
    expect(transitions[0].idempotency_key).toBe(`sign-${dealId}`);

    const audits = await readAudit(dealId);
    expect(audits).toHaveLength(1);
    expect(audits[0].action).toBe('sign');
    expect(audits[0].actorUserId).toBe(closerId);
    expect(audits[0].before?.status).toBe('en_cours');
    expect(audits[0].after?.status).toBe('signe');

    const events = await readActivity(dealId);
    expect(events.map((event: any) => event.kind)).toContain('deal.signed');
  });

  it('perd : étape perdu, transition et audit, sans droit de conclure', async () => {
    const contactId = await insertContact('Garage Perdu');
    const dealId = await insertDeal(contactId);

    const result = await applyDealTransition({
      dealId,
      event: 'lose',
      actorId: noCloseId,
      expectedFrom: 'en_cours',
      reason: 'Budget refusé',
    });

    expect(result.deal.status).toBe('perdu');
    expect(result.deal.signedAt).toBeNull();
    expect(result.contactStage).toBe('perdu');

    const contact = (await db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId)))[0];
    expect(contact.stage).toBe('perdu');

    const history = await db
      .select()
      .from(schema.contactStageHistory)
      .where(eq(schema.contactStageHistory.contactId, contactId));
    expect(history.map((row: any) => row.toStage)).toEqual(['perdu']);

    const transitions = await readTransitions(dealId);
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({ event: 'lose', to_status: 'perdu' });

    const audits = await readAudit(dealId);
    expect(audits.map((row: any) => row.action)).toEqual(['lose']);
  });

  it('refuse toute transition depuis un état terminal (pas de reopen)', async () => {
    const contactId = await insertContact('Studio Terminal');
    const dealId = await insertDeal(contactId);
    await applyDealTransition({ dealId, event: 'sign', actorId: closerId, expectedFrom: 'en_cours' });

    await expect(
      applyDealTransition({ dealId, event: 'lose', actorId: closerId, expectedFrom: 'signe' }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'invalid_transition',
      current: 'signe',
      allowedEvents: [],
    });

    // Le PUT direct suit la même règle : aucun reopen silencieux.
    await expect(
      applyDealStatusChange({ dealId, status: 'en_cours', actorId: adminId, expectedFrom: 'signe' }),
    ).rejects.toMatchObject({ status: 409, code: 'invalid_transition', current: 'signe' });

    const deal = (await db.select().from(schema.deals).where(eq(schema.deals.id, dealId)))[0];
    expect(deal.status).toBe('signe');
    expect(await readTransitions(dealId)).toHaveLength(1);
  });

  it('refuse une signature sans droit de conclure (403 close_deal_required)', async () => {
    const contactId = await insertContact('Café Sans Droit');
    const dealId = await insertDeal(contactId);

    await expect(
      applyDealTransition({ dealId, event: 'sign', actorId: noCloseId, expectedFrom: 'en_cours' }),
    ).rejects.toMatchObject({
      status: 403,
      code: 'close_deal_required',
      current: 'en_cours',
      allowedEvents: ['sign', 'lose'],
    });

    const deal = (await db.select().from(schema.deals).where(eq(schema.deals.id, dealId)))[0];
    expect(deal.status).toBe('en_cours');
    expect(await readTransitions(dealId)).toHaveLength(0);
  });

  it('refuse un expectedFrom périmé (409 stale_state) sans écrire', async () => {
    const contactId = await insertContact('Pressing Périmé');
    const dealId = await insertDeal(contactId);

    await expect(
      applyDealTransition({ dealId, event: 'sign', actorId: closerId, expectedFrom: 'signe' }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'stale_state',
      current: 'en_cours',
      allowedEvents: ['sign', 'lose'],
    });

    expect(await readTransitions(dealId)).toHaveLength(0);
  });

  it('idempotence : la même clé renvoie le résultat sans double écriture', async () => {
    const contactId = await insertContact('Fleuriste Idempotente');
    const dealId = await insertDeal(contactId);
    const key = `idem-${dealId}`;

    const first = await applyDealTransition({
      dealId,
      event: 'sign',
      actorId: closerId,
      expectedFrom: 'en_cours',
      idempotencyKey: key,
    });
    const second = await applyDealTransition({
      dealId,
      event: 'sign',
      actorId: closerId,
      expectedFrom: 'en_cours',
      idempotencyKey: key,
    });

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.transition.id).toBe(first.transition.id);
    expect(second.deal.signedAt).toEqual(first.deal.signedAt);

    expect(await readTransitions(dealId)).toHaveLength(1);
    expect(await readAudit(dealId)).toHaveLength(1);
    expect(await readActivity(dealId)).toHaveLength(1);
  });

  it('concurrence : deux sign ne produisent qu’une transition', async () => {
    const contactId = await insertContact('Boucherie Concurrence');
    const dealId = await insertDeal(contactId);

    const results = await Promise.allSettled([
      applyDealTransition({ dealId, event: 'sign', actorId: closerId, expectedFrom: 'en_cours' }),
      applyDealTransition({ dealId, event: 'sign', actorId: closerId, expectedFrom: 'en_cours' }),
    ]);

    const fulfilled = results.filter((entry) => entry.status === 'fulfilled');
    const rejected = results.filter((entry) => entry.status === 'rejected') as PromiseRejectedResult[];

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0].reason as DealTransitionError).code).toBe('stale_state');
    expect(await readTransitions(dealId)).toHaveLength(1);
    expect(await readActivity(dealId)).toHaveLength(1);

    const deal = (await db.select().from(schema.deals).where(eq(schema.deals.id, dealId)))[0];
    expect(deal.status).toBe('signe');
  });

  it('refuse une clé d’idempotence réutilisée pour une autre affaire', async () => {
    const key = 'clef-partagee';
    const firstContact = await insertContact('Première Clé');
    const secondContact = await insertContact('Deuxième Clé');
    const firstDeal = await insertDeal(firstContact);
    const secondDeal = await insertDeal(secondContact);

    await applyDealTransition({
      dealId: firstDeal,
      event: 'sign',
      actorId: closerId,
      expectedFrom: 'en_cours',
      idempotencyKey: key,
    });

    await expect(
      applyDealTransition({
        dealId: secondDeal,
        event: 'sign',
        actorId: closerId,
        expectedFrom: 'en_cours',
        idempotencyKey: key,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' });
  });
});

/* ------------------------------------------------------------------------- *
 * API HTTP
 * ------------------------------------------------------------------------- */

describe('machine vente — API', () => {
  it('POST /api/deals/:id/transitions signe puis expose l’état et les actions', async () => {
    const contactId = await insertContact('API Signature');
    const dealId = await insertDeal(contactId, { assignedTo: closerId });

    const signed = await auth(
      request(app).post(`/api/deals/${dealId}/transitions`),
    ).send({ event: 'sign', expectedFrom: 'en_cours', reason: 'API' });

    expect(signed.status, JSON.stringify(signed.body)).toBe(200);
    expect(signed.body.deal.status).toBe('signe');
    expect(signed.body.transition.event).toBe('sign');
    expect(signed.body.replayed).toBe(false);
    expect(signed.body.current).toBe('signe');
    expect(signed.body.allowedEvents).toEqual([]);

    const stale = await auth(
      request(app).post(`/api/deals/${dealId}/transitions`),
    ).send({ event: 'sign', expectedFrom: 'en_cours' });

    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      code: 'stale_state',
      current: 'signe',
      allowedEvents: [],
    });
  });

  it('POST signe refuse un agent sans droit de conclure en 403', async () => {
    const contactId = await insertContact('API Sans Droit', { assignedTo: noCloseId });
    const dealId = await insertDeal(contactId, { assignedTo: noCloseId });

    const denied = await auth(
      request(app).post(`/api/deals/${dealId}/transitions`),
      noCloseToken,
    ).send({ event: 'sign', expectedFrom: 'en_cours' });

    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({
      code: 'close_deal_required',
      current: 'en_cours',
      allowedEvents: ['sign', 'lose'],
    });
  });

  it('PUT /api/deals/:id refuse un reopen terminal mais conserve les autres champs', async () => {
    const contactId = await insertContact('API PUT Terminal');
    const dealId = await insertDeal(contactId, { assignedTo: closerId });
    await applyDealTransition({ dealId, event: 'sign', actorId: closerId, expectedFrom: 'en_cours' });

    const reopen = await auth(request(app).put(`/api/deals/${dealId}`)).send({
      status: 'en_cours',
    });
    expect(reopen.status).toBe(409);
    expect(reopen.body).toMatchObject({
      code: 'invalid_transition',
      current: 'signe',
      allowedEvents: [],
    });

    const edit = await auth(request(app).put(`/api/deals/${dealId}`)).send({
      amount: 3_200,
      siteType: 'ecommerce',
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect(edit.body.amount).toBe(3_200);
    expect(edit.body.siteType).toBe('ecommerce');
    expect(edit.body.status).toBe('signe');
    expect(edit.body.signedAt).toBeTruthy();
  });
});
