import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import * as queue from '../../server/services/queue.js';
import { runQueueMaintenance } from '../../server/workers/queue.js';

/**
 * P1.1 — file de travail : preuve des invariants métier sur PGlite.
 *
 * PGlite est un PostgreSQL mono-connexion : il ne peut pas jouer deux
 * transactions EN PARALLÈLE. On prouve donc :
 *   1. deux agents successifs reçoivent des fiches différentes (le premier
 *      claim rend l'item invisible au second) ;
 *   2. la base REFUSE un second claim actif sur le même item (index unique
 *      partiel `queue_claims_one_active`) — la garantie de dernier recours
 *      qui couvre la concurrence réelle, où `FOR UPDATE SKIP LOCKED` fait le
 *      travail en amont (PGlite exécute bien cette clause, vérifié).
 *
 * Toutes les données sont locales et jetables : aucune base de production.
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
let agentA = 0;
let agentB = 0;
let agentS = 0;
let agentR1 = 0;
let agentR2 = 0;
let agentD = 0;
let agentT1 = 0;
let agentT2 = 0;
let disabledId = 0;
let team1Id = 0;
let team2Id = 0;

let claimsCampaign = 0;
let scoreCampaign = 0;
let dailyCampaign = 0;
let distCampaign = 0;
let manualCampaign = 0;
let teamCampaign = 0;
let constraintCampaign = 0;
let pauseCampaign = 0;
let expiryCampaign = 0;

let contactA = 0;
let contactB = 0;
let contactC = 0;
let contactPreOwned = 0;
let claimA: any;
let claimB: any;
let claimTargetItemId = 0;

async function insertUser(name: string, role: string, options: { teamId?: number; disabled?: boolean } = {}) {
  const [row] = await db
    .insert(schema.users)
    .values({
      name,
      email: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}@queue.test`,
      password: 'not-used-in-service-tests',
      role,
      teamId: options.teamId ?? null,
      disabledAt: options.disabled ? new Date() : null,
    })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string, overrides: Record<string, unknown> = {}) {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      googleRating: 4,
      googleReviews: 10,
      ...overrides,
    })
    .returning();
  return row.id as number;
}

async function activeClaimsFor(userId: number): Promise<any[]> {
  return db
    .select()
    .from(schema.queueClaims)
    .where(and(eq(schema.queueClaims.userId, userId), isNull(schema.queueClaims.releasedAt)));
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

  const [team1] = await db.insert(schema.teams).values({ name: 'Équipe Test 1' }).returning();
  const [team2] = await db.insert(schema.teams).values({ name: 'Équipe Test 2' }).returning();
  team1Id = team1.id;
  team2Id = team2.id;

  adminId = await insertUser('Admin Queue', 'admin');
  agentA = await insertUser('Agent A', 'agent');
  agentB = await insertUser('Agent B', 'agent');
  agentS = await insertUser('Agent Scoring', 'agent');
  agentR1 = await insertUser('Agent R1', 'agent', { teamId: team2Id });
  agentR2 = await insertUser('Agent R2', 'agent', { teamId: team2Id });
  agentD = await insertUser('Agent Daily', 'agent');
  agentT1 = await insertUser('Agent Team1', 'agent', { teamId: team1Id });
  agentT2 = await insertUser('Agent Team2', 'agent');
  disabledId = await insertUser('Agent Disabled', 'agent', { disabled: true });

  // Quotas : A ne peut tenir qu'une fiche à la fois, D a droit à un appel/jour.
  await queue.upsertQuota({ userId: agentA, maxConcurrent: 1 });
  await queue.upsertQuota({ userId: agentD, dailyCalls: 1 });

  const claims = await queue.createCampaign({
    name: 'Campagne Claims',
    status: 'active',
    createdBy: adminId,
  });
  claimsCampaign = claims.campaign.id;

  contactA = await insertContact('Alpha Menuiserie', { googleRating: 4.8 });
  contactB = await insertContact('Beta Plomberie', { googleRating: 3.1 });
  contactC = await insertContact('Gamma Électricité', { googleRating: 2.2 });
  const contactDnc = await insertContact('Delta DNC', { dnc: 1 });
  const contactArchived = await insertContact('Epsilon Archivé', { archivedAt: new Date() });
  const contactMerged = await insertContact('Zeta Fusionné', { mergedInto: contactA });
  contactPreOwned = await insertContact('Eta Déjà Possédé', { assignedTo: agentB });

  const enqueued = await queue.enqueueContacts(claimsCampaign, {
    contactIds: [contactA, contactB, contactC, contactDnc, contactArchived, contactMerged, contactPreOwned],
  });
  expect(enqueued.added).toBe(4);
});

afterAll(async () => {
  await pg?.close();
});

describe('P1.1 — ajout et éligibilité', () => {
  it('exclut DNC, archivés et fusionnés, et absorbe un rejeu', async () => {
    const again = await queue.enqueueContacts(claimsCampaign, {
      contactIds: [contactA, contactB, contactC, contactPreOwned],
    });
    expect(again.added).toBe(0);
    expect(again.skipped).toBe(4);
    expect(again.total).toBe(4);

    const items = await db.select().from(schema.queueItems).where(eq(schema.queueItems.campaignId, claimsCampaign));
    const contactIds = items.map((item: any) => item.contactId).sort();
    expect(contactIds).toEqual([contactA, contactB, contactC, contactPreOwned].sort());
  });

  it('applique les filtres ville/activité/note de l’ajout en masse', async () => {
    const campaign = await queue.createCampaign({ name: 'Campagne Filtres', status: 'draft', createdBy: adminId });
    const result = await queue.enqueueContacts(campaign.campaign.id, {
      filters: { city: 'lausanne', activity: 'MENUISERIE', minRating: 4.5 },
    });
    // Seul Alpha (4.8, menuiserie, Lausanne) passe ; les autres contacts du
    // jeu de test sont hors filtre ou exclus (DNC/archivé/fusionné).
    expect(result.added).toBe(1);
  });
});

describe('P1.1 — claim atomique', () => {
  it('attribue une fiche à l’agent, crée le claim et l’ownership du contact', async () => {
    const result = await queue.claimNext(agentA, { campaignId: claimsCampaign });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    claimA = result;

    expect(result.item.status).toBe('claimed');
    expect(result.item.assignedTo).toBe(agentA);
    expect(result.claim.releasedAt).toBeNull();
    expect(result.claim.userId).toBe(agentA);
    expect(result.contact.assignedTo).toBe(agentA);

    const history = await db
      .select()
      .from(schema.contactAssignments)
      .where(eq(schema.contactAssignments.contactId, result.contact.id));
    expect(history.some((row: any) => row.reason === 'queue_claim' && row.toUserId === agentA)).toBe(true);

    const events = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'queue.claimed'));
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].payload.queueItemId).toBe(result.item.id);
  });

  it('ne donne jamais la même fiche au second agent', async () => {
    const result = await queue.claimNext(agentB, { campaignId: claimsCampaign });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    claimB = result;

    expect(result.item.id).not.toBe(claimA.item.id);
    expect(result.contact.id).not.toBe(claimA.contact.id);
  });

  it('refuse un agent au-delà de max_concurrent', async () => {
    const result = await queue.claimNext(agentA, { campaignId: claimsCampaign });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('quota_concurrent');
    expect(await activeClaimsFor(agentA)).toHaveLength(1);
  });

  it('refuse un compte désactivé', async () => {
    const result = await queue.claimNext(disabledId, { campaignId: claimsCampaign });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('disabled');
  });

  it('ne vole pas un contact déjà possédé par un autre agent', async () => {
    // Le seul item encore non réclamé dont le contact appartient à B ne doit
    // jamais être attribué à A (qui a par ailleurs atteint son quota).
    const items = await db.select().from(schema.queueItems).where(eq(schema.queueItems.campaignId, claimsCampaign));
    const preOwnedItem = items.find((item: any) => item.contactId === contactPreOwned);
    expect(preOwnedItem).toBeTruthy();
    expect(preOwnedItem.status).toBe('pending');
  });
});

describe('P1.1 — release, skip, complete', () => {
  it('release remet la fiche en pending, libère le claim et rend le contact', async () => {
    const released = await queue.releaseItem(agentA, claimA.item.id);
    expect(released.ok, JSON.stringify(released)).toBe(true);

    const [item] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.id, claimA.item.id));
    expect(item.status).toBe('pending');
    expect(item.assignedTo).toBeNull();

    const claims = await activeClaimsFor(agentA);
    expect(claims).toHaveLength(0);

    const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, claimA.contact.id));
    expect(contact.assignedTo).toBeNull();

    const events = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'queue.released'));
    expect(events.length).toBeGreaterThanOrEqual(1);
  });

  it('un autre agent ne peut pas libérer une fiche qui ne lui appartient pas', async () => {
    const refused = await queue.releaseItem(agentB, claimA.item.id);
    expect(refused.ok).toBe(false);
  });

  it('complete marque done, garde le contact et reste idempotent', async () => {
    const reclaimed = await queue.claimNext(agentA, { campaignId: claimsCampaign });
    expect(reclaimed.ok).toBe(true);
    if (!reclaimed.ok) return;

    const completed = await queue.completeItem(agentA, reclaimed.item.id, { outcome: 'rdv_obtenu' });
    expect(completed.ok, JSON.stringify(completed)).toBe(true);
    if (!completed.ok) return;
    expect(completed.item?.status).toBe('done');
    expect(completed.item?.lastOutcome).toBe('rdv_obtenu');

    const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, reclaimed.contact.id));
    expect(contact.assignedTo).toBe(agentA);

    const replay = await queue.completeItem(agentA, reclaimed.item.id, { outcome: 'rdv_obtenu' });
    expect(replay.ok).toBe(true);
    expect(replay.alreadyCompleted).toBe(true);

    const events = await db
      .select()
      .from(schema.activityEvents)
      .where(eq(schema.activityEvents.kind, 'queue.completed'));
    expect(events.length).toBe(1); // le rejeu n'émet pas un second événement
  });

  it('skip sort la fiche de la campagne', async () => {
    const skipped = await queue.skipItem(agentB, claimB.item.id);
    expect(skipped.ok, JSON.stringify(skipped)).toBe(true);

    const [item] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.id, claimB.item.id));
    expect(item.status).toBe('skipped');
    expect(item.lastOutcome).toBe('skipped');

    const claims = await activeClaimsFor(agentB);
    expect(claims).toHaveLength(0);
  });

  it('les statistiques reflètent les états réels', async () => {
    const stats = await queue.queueStats(claimsCampaign);
    expect(stats.total).toBe(4);
    expect(stats.done).toBe(1);
    expect(stats.skipped).toBe(1);
    expect(stats.pending).toBe(2);
    expect(stats.activeClaims).toBe(0);
    expect(stats.completionRate).toBe(0.25);
  });
});

describe('P1.1 — garanties au niveau base', () => {
  it('refuse un second claim actif sur le même item (index unique partiel)', async () => {
    const campaign = await queue.createCampaign({ name: 'Campagne Contrainte', status: 'active', createdBy: adminId });
    constraintCampaign = campaign.campaign.id;
    const contact = await insertContact('Contrainte SARL');
    await queue.enqueueContacts(constraintCampaign, { contactIds: [contact] });
    const [item] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.campaignId, constraintCampaign));
    claimTargetItemId = item.id;

    // Dates calculées en SQL : PGlite a son propre fuseau, une Date JS passée
    // en paramètre ne représente pas le même instant que son `NOW()`.
    await db.execute(
      sql`INSERT INTO queue_claims (queue_item_id, user_id, claimed_at, expires_at)
          VALUES (${item.id}, ${agentA}, NOW() - INTERVAL '5 seconds', NOW() + INTERVAL '10 minutes')`,
    );

    await expect(
      db.execute(
        sql`INSERT INTO queue_claims (queue_item_id, user_id, claimed_at, expires_at)
            VALUES (${item.id}, ${agentB}, NOW() - INTERVAL '5 seconds', NOW() + INTERVAL '10 minutes')`,
      ),
    ).rejects.toThrow(/duplicate key|unique/i);

    const active = await db.select().from(schema.queueClaims).where(eq(schema.queueClaims.queueItemId, item.id));
    expect(active).toHaveLength(1);
  });

  it('interdit le même contact deux fois dans une campagne', async () => {
    const [item] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.campaignId, constraintCampaign));
    await expect(
      db.insert(schema.queueItems).values({
        campaignId: constraintCampaign,
        contactId: item.contactId,
        status: 'pending',
      }),
    ).rejects.toThrow(/duplicate key|unique/i);
  });

  it('refuse un claim dont expires_at précède claimed_at', async () => {
    // Retire le claim actif du test précédent : sinon l'insertion échouerait
    // sur l'unicité et le test ne prouverait pas la contrainte de dates.
    await db.delete(schema.queueClaims).where(eq(schema.queueClaims.queueItemId, claimTargetItemId));
    await expect(
      db.execute(
        sql`INSERT INTO queue_claims (queue_item_id, user_id, claimed_at, expires_at)
            VALUES (${claimTargetItemId}, ${agentB}, NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '20 minutes')`,
      ),
    ).rejects.toThrow(/check|contrainte|violates/i);
  });
});

describe('P1.1 — expiration (worker 60 s)', () => {
  it('remet en file un claim expiré et rend le contact', async () => {
    const campaign = await queue.createCampaign({ name: 'Campagne Expiration', status: 'active', createdBy: adminId });
    expiryCampaign = campaign.campaign.id;
    const contact = await insertContact('Expiration SA');
    await queue.enqueueContacts(expiryCampaign, { contactIds: [contact] });

    const claimed = await queue.claimNext(agentS, { campaignId: expiryCampaign });
    expect(claimed.ok, JSON.stringify(claimed)).toBe(true);
    if (!claimed.ok) return;

    // Vieillit le claim au-delà de son TTL. On recule AUSSI claimed_at pour
    // respecter `expires_at > claimed_at` : on simule 20 minutes écoulées, pas
    // une horloge incohérente.
    await db.execute(
      sql`UPDATE queue_claims
             SET claimed_at = NOW() - INTERVAL '20 minutes',
                 expires_at = NOW() - INTERVAL '5 minutes'
           WHERE id = ${claimed.claim.id}`,
    );
    await db
      .update(schema.queueItems)
      .set({ claimExpiresAt: new Date(Date.now() - 300_000) })
      .where(eq(schema.queueItems.id, claimed.item.id));

    const tick = await runQueueMaintenance(() => {});
    expect(tick?.expiredClaims).toBe(1);
    expect(tick?.releasedItems).toBe(1);

    const [item] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.id, claimed.item.id));
    expect(item.status).toBe('pending');
    expect(item.assignedTo).toBeNull();

    const [claim] = await db.select().from(schema.queueClaims).where(eq(schema.queueClaims.id, claimed.claim.id));
    expect(claim.releasedAt).not.toBeNull();
    expect(claim.releaseReason).toBe('expired');

    const [owner] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, claimed.contact.id));
    expect(owner.assignedTo).toBeNull();

    // Second tick : plus rien à expirer.
    const again = await runQueueMaintenance(() => {});
    expect(again?.expiredClaims).toBe(0);
  });
});

describe('P1.1 — stratégie scoring', () => {
  it('sert d’abord la fiche au meilleur score', async () => {
    const campaign = await queue.createCampaign({
      name: 'Campagne Scoring',
      status: 'active',
      createdBy: adminId,
      strategy: 'scoring',
      scoringConfig: { ratingWeight: 5, reviewsWeight: 0, ageWeight: 0, baseline: 0, sourceWeights: {} },
    });
    scoreCampaign = campaign.campaign.id;

    const low = await insertContact('Score Bas', { googleRating: 2 });
    const high = await insertContact('Score Haut', { googleRating: 5 });
    // Ajout dans l'ordre inverse du score : c'est bien le score, pas l'id, qui décide.
    await queue.enqueueContacts(scoreCampaign, { contactIds: [low, high] });

    const claimed = await queue.claimNext(agentS, { campaignId: scoreCampaign });
    expect(claimed.ok, JSON.stringify(claimed)).toBe(true);
    if (!claimed.ok) return;
    expect(claimed.contact.id).toBe(high);
  });
});

describe('P1.1 — quotas quotidiens', () => {
  it('bloque un agent qui a atteint son quota d’appels du jour, puis se débloque', async () => {
    const campaign = await queue.createCampaign({ name: 'Campagne Daily', status: 'active', createdBy: adminId });
    dailyCampaign = campaign.campaign.id;
    const contact = await insertContact('Daily SARL');
    await queue.enqueueContacts(dailyCampaign, { contactIds: [contact] });

    await db.insert(schema.calls).values({
      contactId: contact,
      userId: agentD,
      result: 'pas_decroche',
      date: new Date(),
    });

    const blocked = await queue.claimNext(agentD, { campaignId: dailyCampaign });
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.reason).toBe('quota_daily_calls');

    await db.delete(schema.calls).where(eq(schema.calls.userId, agentD));
    const allowed = await queue.claimNext(agentD, { campaignId: dailyCampaign });
    expect(allowed.ok, JSON.stringify(allowed)).toBe(true);
  });
});

describe('P1.1 — distribution', () => {
  it('répartit en round-robin sur l’équipe, dans la limite des quotas', async () => {
    const campaign = await queue.createCampaign({
      name: 'Campagne Distribution',
      status: 'active',
      createdBy: adminId,
      teamId: team2Id,
    });
    distCampaign = campaign.campaign.id;

    const ids: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      ids.push(await insertContact(`Distribution ${index}`));
    }
    await queue.enqueueContacts(distCampaign, { contactIds: ids });
    await queue.upsertQuota({ userId: agentR1, campaignId: distCampaign, maxConcurrent: 2 });
    await queue.upsertQuota({ userId: agentR2, campaignId: distCampaign, maxConcurrent: 2 });

    const result = await queue.distributeCampaign(distCampaign);
    expect(result.strategy).toBe('round_robin');
    expect(result.assigned).toBe(4);
    expect(result.agents).toHaveLength(2); // uniquement l'équipe 2
    expect(result.agents.every((agent) => agent.assigned === 2)).toBe(true);

    const items = await db.select().from(schema.queueItems).where(eq(schema.queueItems.campaignId, distCampaign));
    expect(items.filter((item: any) => item.assignedTo === agentR1)).toHaveLength(2);
    expect(items.filter((item: any) => item.assignedTo === agentR2)).toHaveLength(2);

    // Plus rien à distribuer.
    const second = await queue.distributeCampaign(distCampaign);
    expect(second.assigned).toBe(0);
    expect(second.reason).toBe('no_items');

    const stats = await queue.queueStats(distCampaign);
    expect(stats.total).toBe(4);
    expect(stats.pending).toBe(4);
    expect(stats.claimed).toBe(0);
  });

  it('manual n’attribue rien automatiquement mais permet une affectation explicite', async () => {
    const campaign = await queue.createCampaign({
      name: 'Campagne Manuelle',
      status: 'active',
      createdBy: adminId,
      teamId: team2Id,
      strategy: 'manual',
    });
    manualCampaign = campaign.campaign.id;
    const contact = await insertContact('Manuel SA');
    await queue.enqueueContacts(manualCampaign, { contactIds: [contact] });

    const distribution = await queue.distributeCampaign(manualCampaign);
    expect(distribution.assigned).toBe(0);
    expect(distribution.reason).toBe('manual');

    const [item] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.campaignId, manualCampaign));
    const assigned = await queue.reassignItem(item.id, agentR1, adminId);
    expect(assigned.assignedTo).toBe(agentR1);

    const claimed = await queue.claimNext(agentR1, { campaignId: manualCampaign });
    expect(claimed.ok, JSON.stringify(claimed)).toBe(true);
  });
});

describe('P1.1 — périmètre équipe et pause', () => {
  it('un agent hors équipe ne voit pas la campagne, un membre la voit', async () => {
    const campaign = await queue.createCampaign({
      name: 'Campagne Équipe 1',
      status: 'active',
      createdBy: adminId,
      teamId: team1Id,
    });
    teamCampaign = campaign.campaign.id;
    const contact = await insertContact('Équipe Un SA');
    await queue.enqueueContacts(teamCampaign, { contactIds: [contact] });

    const outsider = await queue.claimNext(agentT2, { campaignId: teamCampaign });
    expect(outsider.ok).toBe(false);
    if (!outsider.ok) expect(outsider.reason).toBe('no_items');

    const member = await queue.claimNext(agentT1, { campaignId: teamCampaign });
    expect(member.ok, JSON.stringify(member)).toBe(true);
  });

  it('une campagne en pause ne sert plus de fiche, puis reprend', async () => {
    const campaign = await queue.createCampaign({ name: 'Campagne Pause', status: 'active', createdBy: adminId });
    pauseCampaign = campaign.campaign.id;
    const contact = await insertContact('Pause SA');
    await queue.enqueueContacts(pauseCampaign, { contactIds: [contact] });

    await queue.setCampaignStatus(pauseCampaign, 'paused');
    const paused = await queue.claimNext(agentS, { campaignId: pauseCampaign });
    expect(paused.ok).toBe(false);

    await queue.setCampaignStatus(pauseCampaign, 'active');
    const resumed = await queue.claimNext(agentS, { campaignId: pauseCampaign });
    expect(resumed.ok, JSON.stringify(resumed)).toBe(true);
  });
});

describe('P1.1 — quotas (admin)', () => {
  it('upsert idempotent : une seule ligne globale par agent', async () => {
    await queue.upsertQuota({ userId: agentS, dailyRdv: 3 });
    await queue.upsertQuota({ userId: agentS, dailyRdv: 5 });
    const quotas = (await queue.listQuotas()).filter(
      (quota) => quota.userId === agentS && quota.campaignId === null,
    );
    expect(quotas).toHaveLength(1);
    expect(quotas[0].dailyRdv).toBe(5);
  });
});
