import { PGlite } from '@electric-sql/pglite';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import {
  CONTACT_MACHINE_MANIFEST,
  CONTACT_STAGES,
  OPEN_CONTACT_STAGES,
  TERMINAL_CONTACT_STAGES,
  allowedContactTargets,
  findContactTransition,
  isTerminalContactStage,
  normalizeContactStage,
} from '../../server/domain/contact.machine.js';
import {
  ContactTransitionError,
  applyContactTransition,
} from '../../server/services/contacts.js';
import { applyDealTransition } from '../../server/services/deals.js';
import {
  contactStageErrorMessage,
  manualStageOptions,
} from '../../src/lib/contactMachine.js';

/**
 * SM2 — MACHINE PROSPECT.
 *
 * Preuves couvertes, sur un vrai PostgreSQL embarqué (PGlite) :
 *   1. le manifeste est fermé, JSON-safe et expose les cibles manuelles ;
 *   2. les cinq étapes ouvertes sont librement atteignables (avant/arrière) ;
 *   3. `signe`/`perdu` sont terminales pour une action manuelle (403/409) et
 *      seule la machine de vente peut les poser (`system: true`) ;
 *   4. un contact fusionné ou anonymisé refuse tout changement d'étape (409) ;
 *   5. `expectedFrom` périmé renvoie `stale_state` avec l'état réel ;
 *   6. l'idempotence ne produit ni seconde ligne d'historique ni second audit ;
 *   7. `PUT /contacts/:id` et `bulk-stage` passent par le même exécuteur ;
 *   8. l'exécuteur de vente reste compatible et écrit une ligne `system: true` ;
 *   9. l'UI ne propose que les cibles du manifeste et sait expliquer un refus.
 */

const PASSWORD = 'contact-stage-password';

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
let agentId = 0;
let adminToken = '';
let agentToken = '';

const auth = (req: request.Test, token = agentToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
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

async function insertContact(overrides: Record<string, unknown> = {}): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName: `Prospect ${Math.random().toString(36).slice(2, 8)}`,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      stage: 'identifie',
      assignedTo: agentId,
      ...overrides,
    })
    .returning();
  return row.id as number;
}

async function stageHistory(contactId: number): Promise<any[]> {
  return db
    .select()
    .from(schema.contactStageHistory)
    .where(eq(schema.contactStageHistory.contactId, contactId))
    .orderBy(schema.contactStageHistory.id);
}

async function contactAudit(contactId: number): Promise<any[]> {
  return db
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.entity, 'contact'), eq(schema.auditLog.entityId, contactId)))
    .orderBy(schema.auditLog.id);
}

async function stageEvents(contactId: number): Promise<any[]> {
  return db
    .select()
    .from(schema.activityEvents)
    .where(
      and(
        eq(schema.activityEvents.contactId, contactId),
        eq(schema.activityEvents.kind, 'contact.stage_changed'),
      ),
    );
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

  adminId = await insertUser('Admin Stage', 'admin-stage@contact-stage.test', 'admin');
  agentId = await insertUser('Agent Stage', 'agent-stage@contact-stage.test', 'agent');

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-stage@contact-stage.test');
  agentToken = await login('agent-stage@contact-stage.test');
});

afterAll(async () => {
  await pg?.close();
});

/* ------------------------------------------------------------------------- *
 * MANIFESTE
 * ------------------------------------------------------------------------- */

describe('machine prospect — manifeste', () => {
  it('ferme le vocabulaire et distingue les étapes ouvertes des terminales', () => {
    expect(CONTACT_STAGES).toEqual([
      'identifie', 'contacte', 'interesse', 'rdv_programme',
      'proposition_envoyee', 'signe', 'perdu',
    ]);
    expect(OPEN_CONTACT_STAGES).toEqual([
      'identifie', 'contacte', 'interesse', 'rdv_programme', 'proposition_envoyee',
    ]);
    expect(TERMINAL_CONTACT_STAGES).toEqual(['signe', 'perdu']);
    expect(isTerminalContactStage('signe')).toBe(true);
    expect(isTerminalContactStage('perdu')).toBe(true);
    expect(isTerminalContactStage('interesse')).toBe(false);
    expect(normalizeContactStage(null)).toBe('identifie');
    expect(normalizeContactStage('inconnu')).toBeNull();
  });

  it('autorise les allers-retours entre étapes ouvertes, jamais une réouverture manuelle', () => {
    for (const from of OPEN_CONTACT_STAGES) {
      const targets = allowedContactTargets(from);
      expect(targets).toHaveLength(OPEN_CONTACT_STAGES.length - 1);
      expect(targets).not.toContain(from);
      expect(targets).not.toContain('signe');
      expect(targets).not.toContain('perdu');
    }

    expect(allowedContactTargets('proposition_envoyee')).toContain('contacte');
    expect(allowedContactTargets('identifie')).toContain('proposition_envoyee');
    expect(allowedContactTargets('signe')).toEqual([]);
    expect(allowedContactTargets('perdu')).toEqual([]);

    // Système : la vente peut corriger une fiche terminale, jamais l'UI.
    expect(allowedContactTargets('signe', { system: true })).toEqual(['perdu']);
    expect(allowedContactTargets('perdu', { system: true })).toEqual(['signe']);

    expect(findContactTransition('contacte', 'interesse')?.event).toBe('move');
    expect(findContactTransition('contacte', 'signe')?.systemOnly).toBe(true);
    expect(findContactTransition('signe', 'contacte')).toBeNull();
  });

  it('reste sérialisable et décrit les états de cycle de vie', () => {
    const json = JSON.parse(JSON.stringify(CONTACT_MACHINE_MANIFEST));
    expect(json).toEqual(CONTACT_MACHINE_MANIFEST);
    expect(json.states.map((state: any) => state.id)).toEqual([
      ...CONTACT_STAGES, 'merged', 'anonymized', 'archived',
    ]);
    expect(json.terminalStates).toEqual(['signe', 'perdu']);
    expect(json.states.find((state: any) => state.id === 'merged')).toMatchObject({
      kind: 'lifecycle',
      terminal: true,
    });
    expect(json.states.find((state: any) => state.id === 'anonymized')).toMatchObject({
      kind: 'lifecycle',
      terminal: true,
    });
    expect(json.states.find((state: any) => state.id === 'archived')).toMatchObject({
      kind: 'lifecycle',
      terminal: false,
      orthogonal: true,
    });
    expect(json.transitions.filter((transition: any) => !transition.systemOnly)).toHaveLength(20);
    expect(json.manualTargets.signe).toEqual([]);
    expect(json.manualTargets.contacte).toEqual([
      'identifie', 'interesse', 'rdv_programme', 'proposition_envoyee',
    ]);
  });
});

/* ------------------------------------------------------------------------- *
 * EXÉCUTEUR
 * ------------------------------------------------------------------------- */

describe('machine prospect — exécuteur', () => {
  it('déplace une étape ouverte et écrit historique + audit + SSE', async () => {
    const contactId = await insertContact({ stage: 'identifie' });

    const result = await applyContactTransition({
      contactId,
      to: 'contacte',
      expectedFrom: 'identifie',
      actorId: agentId,
      reason: 'Premier appel',
      idempotencyKey: `move-${contactId}`,
    });

    expect(result.changed).toBe(true);
    expect(result.replayed).toBe(false);
    expect(result.previousStage).toBe('identifie');
    expect(result.currentStage).toBe('contacte');
    expect(result.allowedTo).toContain('interesse');

    const contact = (await db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId)))[0];
    expect(contact.stage).toBe('contacte');

    const history = await stageHistory(contactId);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      fromStage: 'identifie',
      toStage: 'contacte',
      changedBy: agentId,
      reason: 'Premier appel',
      system: false,
      idempotencyKey: `move-${contactId}`,
    });

    const audits = await contactAudit(contactId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'stage_change', actorUserId: agentId });
    expect(audits[0].before?.stage).toBe('identifie');
    expect(audits[0].after?.stage).toBe('contacte');

    const events = await stageEvents(contactId);
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ from: 'identifie', to: 'contacte' });
  });

  it('accepte un retour en arrière entre étapes ouvertes', async () => {
    const contactId = await insertContact({ stage: 'proposition_envoyee' });

    const result = await applyContactTransition({
      contactId,
      to: 'contacte',
      expectedFrom: 'proposition_envoyee',
      actorId: agentId,
      reason: 'Le devis est à refaire',
    });

    expect(result.changed).toBe(true);
    expect(result.currentStage).toBe('contacte');
    expect(result.previousStage).toBe('proposition_envoyee');
  });

  it('rejoue une clé sans seconde ligne, et no-op quand déjà dans la cible', async () => {
    const contactId = await insertContact({ stage: 'contacte' });
    const key = `idem-${contactId}`;

    const first = await applyContactTransition({
      contactId, to: 'interesse', expectedFrom: 'contacte', actorId: agentId, idempotencyKey: key,
    });
    expect(first.changed).toBe(true);

    const replay = await applyContactTransition({
      contactId, to: 'interesse', expectedFrom: 'contacte', actorId: agentId, idempotencyKey: key,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.changed).toBe(false);
    expect(replay.transition?.id).toBe(first.transition?.id);

    // Même cible sans clé : 200 no-op, même avec un expectedFrom périmé.
    const noop = await applyContactTransition({
      contactId, to: 'interesse', expectedFrom: 'contacte', actorId: agentId,
    });
    expect(noop.replayed).toBe(true);
    expect(noop.changed).toBe(false);

    expect(await stageHistory(contactId)).toHaveLength(1);
    expect(await contactAudit(contactId)).toHaveLength(1);
  });

  it('refuse un expectedFrom périmé avec stale_state et l’état réel', async () => {
    const contactId = await insertContact({ stage: 'interesse' });

    await expect(applyContactTransition({
      contactId, to: 'rdv_programme', expectedFrom: 'contacte', actorId: agentId,
    })).rejects.toMatchObject({
      status: 409,
      code: 'stale_state',
      current: 'interesse',
    });
  });

  it('refuse une étape finale manuelle et une réouverture', async () => {
    const open = await insertContact({ stage: 'interesse' });
    await expect(applyContactTransition({
      contactId: open, to: 'signe', actorId: agentId,
    })).rejects.toMatchObject({ status: 403, code: 'system_only' });

    const signed = await insertContact({ stage: 'signe' });
    await expect(applyContactTransition({
      contactId: signed, to: 'contacte', actorId: agentId,
    })).rejects.toMatchObject({
      status: 409,
      code: 'invalid_transition',
      current: 'signe',
      allowedTo: [],
    });

    const lost = await insertContact({ stage: 'perdu' });
    await expect(applyContactTransition({
      contactId: lost, to: 'signe', actorId: agentId,
    })).rejects.toMatchObject({ status: 403, code: 'system_only' });
  });

  it('autorise la machine de vente à poser une étape finale (system)', async () => {
    const contactId = await insertContact({ stage: 'proposition_envoyee' });

    const result = await applyContactTransition({
      contactId,
      to: 'signe',
      actorId: adminId,
      system: true,
      reason: 'Bon de commande signé',
    });

    expect(result.changed).toBe(true);
    expect(result.system).toBe(true);
    const history = await stageHistory(contactId);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      fromStage: 'proposition_envoyee',
      toStage: 'signe',
      system: true,
      reason: 'Bon de commande signé',
    });
  });

  it('refuse une fiche fusionnée ou anonymisée avec un code stable', async () => {
    const survivor = await insertContact({ stage: 'identifie' });
    const merged = await insertContact({
      stage: 'contacte',
      mergedInto: survivor,
      archivedAt: new Date(),
    });
    await expect(applyContactTransition({
      contactId: merged, to: 'interesse', actorId: adminId,
    })).rejects.toMatchObject({ status: 409, code: 'contact_merged', current: 'contacte' });

    const anonymized = await insertContact({
      stage: 'contacte',
      anonymizedAt: new Date(),
      archivedAt: new Date(),
    });
    await expect(applyContactTransition({
      contactId: anonymized, to: 'interesse', actorId: adminId,
    })).rejects.toMatchObject({ status: 409, code: 'contact_anonymized', current: 'contacte' });

    // Même une écriture « identité » ne réveille pas une fiche fusionnée.
    await expect(applyContactTransition({
      contactId: merged, to: 'contacte', actorId: adminId,
    })).rejects.toMatchObject({ status: 409, code: 'contact_merged' });
  });

  it('détecte une clé d’idempotence réutilisée pour une autre intention', async () => {
    const first = await insertContact({ stage: 'identifie' });
    const second = await insertContact({ stage: 'identifie' });
    const key = `conflict-${first}`;

    await applyContactTransition({
      contactId: first, to: 'contacte', actorId: agentId, idempotencyKey: key,
    });
    await expect(applyContactTransition({
      contactId: second, to: 'contacte', actorId: agentId, idempotencyKey: key,
    })).rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' });
  });

  it('sérialise deux transitions concurrentes : une seule gagne', async () => {
    const contactId = await insertContact({ stage: 'identifie' });
    const results = await Promise.allSettled([
      applyContactTransition({ contactId, to: 'contacte', expectedFrom: 'identifie', actorId: agentId }),
      applyContactTransition({ contactId, to: 'interesse', expectedFrom: 'identifie', actorId: agentId }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0].reason as ContactTransitionError).code).toBe('stale_state');
    expect(await stageHistory(contactId)).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------- *
 * ROUTES
 * ------------------------------------------------------------------------- */

describe('machine prospect — routes', () => {
  it('POST /contacts/:id/transitions expose 200 puis 409 stale_state', async () => {
    const contactId = await insertContact({ stage: 'identifie' });

    const ok = await auth(request(app).post(`/api/contacts/${contactId}/transitions`).send({
      to: 'contacte', expectedFrom: 'identifie', reason: 'Appel entrant',
    }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({
      changed: true,
      replayed: false,
      current: 'contacte',
    });
    expect(ok.body.allowedTo).toContain('interesse');
    expect(ok.body.contact.stage).toBe('contacte');

    const stale = await auth(request(app).post(`/api/contacts/${contactId}/transitions`).send({
      to: 'interesse', expectedFrom: 'identifie',
    }));
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'stale_state', current: 'contacte' });
    expect(stale.body.allowedTo).toContain('interesse');
  });

  it('POST refuse signe/perdu sans la machine de vente', async () => {
    const contactId = await insertContact({ stage: 'proposition_envoyee' });
    const res = await auth(request(app).post(`/api/contacts/${contactId}/transitions`).send({
      to: 'signe', expectedFrom: 'proposition_envoyee',
    }));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('system_only');
    expect(res.body.current).toBe('proposition_envoyee');
  });

  it('PUT /contacts/:id passe l’étape par le même exécuteur', async () => {
    const contactId = await insertContact({ stage: 'identifie' });
    const res = await auth(request(app).put(`/api/contacts/${contactId}`).send({
      stage: 'interesse', notes: 'Note mise à jour',
    }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.stage).toBe('interesse');
    expect(res.body.notes).toBe('Note mise à jour');

    const history = await stageHistory(contactId);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ fromStage: 'identifie', toStage: 'interesse' });

    const bad = await auth(request(app).put(`/api/contacts/${contactId}`).send({ stage: 'signe' }));
    expect(bad.status).toBe(403);
    expect(bad.body.code).toBe('system_only');
    expect((await db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId)))[0].stage)
      .toBe('interesse');
  });

  it('bulk-stage applique les cibles ouvertes et rapporte les refus', async () => {
    const open = await insertContact({ stage: 'identifie' });
    const terminal = await insertContact({ stage: 'signe' });

    const res = await auth(request(app).put('/api/contacts/bulk-stage').send({
      ids: [open, terminal], stage: 'contacte',
    }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.updated).toBe(1);
    expect(res.body.skipped).toHaveLength(1);
    expect(res.body.skipped[0]).toMatchObject({ contactId: terminal, code: 'invalid_transition' });

    const allTerminal = await auth(request(app).put('/api/contacts/bulk-stage').send({
      ids: [terminal], stage: 'contacte',
    }));
    expect(allTerminal.status).toBe(409);
    expect(allTerminal.body.code).toBe('invalid_transition');
  });

  it('bulk-stage refuse une cible terminale pour toute la sélection', async () => {
    const first = await insertContact({ stage: 'contacte' });
    const second = await insertContact({ stage: 'interesse' });

    const res = await auth(request(app).put('/api/contacts/bulk-stage').send({
      ids: [first, second], stage: 'perdu',
    }));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('system_only');
    expect(res.body.updated).toBe(0);
  });
});

/* ------------------------------------------------------------------------- *
 * COMPATIBILITÉ MACHINE VENTE
 * ------------------------------------------------------------------------- */

describe('machine prospect — compatibilité ventes', () => {
  it('signer une vente écrit l’étape via l’exécuteur système, puis la réouverture manuelle est refusée', async () => {
    const contactId = await insertContact({ stage: 'proposition_envoyee' });
    const [deal] = await db.insert(schema.deals).values({
      contactId,
      amount: 1_800,
      siteType: 'vitrine_simple',
      status: 'en_cours',
      assignedTo: agentId,
    }).returning();

    const result = await applyDealTransition({
      dealId: deal.id,
      event: 'sign',
      actorId: adminId,
      expectedFrom: 'en_cours',
      idempotencyKey: `deal-sign-${deal.id}`,
    });

    expect(result.deal.status).toBe('signe');
    expect(result.contactStage).toBe('signe');
    const history = await stageHistory(contactId);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      fromStage: 'proposition_envoyee',
      toStage: 'signe',
      system: true,
    });

    await expect(applyContactTransition({
      contactId, to: 'contacte', actorId: agentId,
    })).rejects.toMatchObject({ status: 409, code: 'invalid_transition' });

    // Un rejeu de la transition de vente ne duplique pas l'historique contact.
    const replay = await applyDealTransition({
      dealId: deal.id,
      event: 'sign',
      actorId: adminId,
      expectedFrom: 'en_cours',
      idempotencyKey: `deal-sign-${deal.id}`,
    });
    expect(replay.replayed).toBe(true);
    expect(await stageHistory(contactId)).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------- *
 * CONTRAT UI
 * ------------------------------------------------------------------------- */

describe('machine prospect — contrat UI', () => {
  it('ne propose jamais une étape terminale comme cible', () => {
    expect(manualStageOptions('contacte')).toEqual([
      'contacte', 'identifie', 'interesse', 'rdv_programme', 'proposition_envoyee',
    ]);
    expect(manualStageOptions('signe')).toEqual(['signe']);
    expect(manualStageOptions('perdu')).toEqual(['perdu']);
    expect(manualStageOptions('inconnu')).toEqual([]);
  });

  it('explique chaque refus en français, sans dead end', () => {
    expect(contactStageErrorMessage({ code: 'contact_merged' }, 'Boulangerie A'))
      .toContain('fusionné');
    expect(contactStageErrorMessage({ code: 'contact_anonymized' }, 'Boulangerie A'))
      .toContain('anonymisé');
    expect(contactStageErrorMessage({ code: 'system_only' }, 'Boulangerie A'))
      .toContain('clôture d’une vente');
    expect(contactStageErrorMessage({ code: 'invalid_transition', payload: { current: 'signe' } }, 'Boulangerie A'))
      .toContain('rouvrir');
    expect(contactStageErrorMessage({ code: 'stale_state' }, 'Boulangerie A'))
      .toContain('changé entre-temps');
    expect(contactStageErrorMessage({ status: 500, message: 'Erreur serveur' }, 'Boulangerie A'))
      .toContain('Erreur serveur');
  });
});
