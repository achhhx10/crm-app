import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * P3.1 — conversion par campagne, exercée sur l'application Express RÉELLE
 * avec PGlite. Aucune connexion externe, aucune base de production.
 *
 * Les chiffres sont seedés pour figer les définitions du contrat :
 *   - leads = toutes les fiches de la campagne, y compris travaillées ;
 *   - calls = uniquement les appels dont `campaign_id` est la campagne ET dont
 *     `date` tombe dans la période ;
 *   - connected = hors `pas_decroche` / `messagerie` / `numero_invalide` ;
 *   - rdv = appels `rdv_obtenu` ;
 *   - deals/CA = contrats signés du contact, via les fiches de la campagne ;
 *   - les campagnes vides restent listées.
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

const PASSWORD = 'conversion-routes-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentToken = '';

let alphaId = 0;
let betaId = 0;
let emptyId = 0;

let alphaContact = 0;
let betaContact = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);
const URL = '/api/admin/conversion/campaigns';

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

async function insertUser(name: string, email: string, role: string) {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string) {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      stage: 'identifie',
    })
    .returning();
  return row.id as number;
}

async function insertCampaign(name: string, status = 'active') {
  const [row] = await db
    .insert(schema.campaigns)
    .values({ name, status })
    .returning();
  return row.id as number;
}

async function insertQueueItem(campaignId: number, contactId: number, status = 'pending') {
  const [row] = await db
    .insert(schema.queueItems)
    .values({ campaignId, contactId, status })
    .returning();
  return row.id as number;
}

async function insertCall(values: {
  contactId: number;
  campaignId: number;
  date: Date;
  result: string;
  duration?: number | null;
}) {
  const [row] = await db
    .insert(schema.calls)
    .values({
      contactId: values.contactId,
      campaignId: values.campaignId,
      date: values.date,
      result: values.result,
      duration: values.duration ?? null,
      direction: 'outbound',
    })
    .returning();
  return row.id as number;
}

async function insertDeal(values: {
  contactId: number;
  amount: number;
  status: string;
  signedAt: Date | null;
}) {
  const [row] = await db
    .insert(schema.deals)
    .values({
      contactId: values.contactId,
      amount: values.amount,
      status: values.status,
      signedAt: values.signedAt,
    })
    .returning();
  return row.id as number;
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

  await insertUser('Admin Conversion', 'admin-conversion@test.ch', 'admin');
  await insertUser('Agent Conversion', 'agent-conversion@test.ch', 'agent');

  alphaId = await insertCampaign('Campagne Alpha');
  betaId = await insertCampaign('Campagne Beta');
  emptyId = await insertCampaign('Campagne Vide', 'draft');

  // --- Campagne Alpha : 3 leads, 3 appels dans la période ----------------
  alphaContact = await insertContact('Alpha Menuiserie');
  const alphaNoAnswer = await insertContact('Alpha Non Réponse');
  const alphaInterested = await insertContact('Alpha Intéressé');

  await insertQueueItem(alphaId, alphaContact, 'done');
  await insertQueueItem(alphaId, alphaNoAnswer, 'claimed');
  await insertQueueItem(alphaId, alphaInterested, 'pending');

  await insertCall({ contactId: alphaContact, campaignId: alphaId, date: new Date(2026, 2, 10, 9, 0), result: 'rdv_obtenu', duration: 120 });
  await insertCall({ contactId: alphaNoAnswer, campaignId: alphaId, date: new Date(2026, 2, 11, 10, 0), result: 'pas_decroche', duration: null });
  await insertCall({ contactId: alphaInterested, campaignId: alphaId, date: new Date(2026, 2, 12, 11, 0), result: 'interesse', duration: 60 });

  // Appel hors période (février) : ne doit jamais compter en mars.
  await insertCall({ contactId: alphaContact, campaignId: alphaId, date: new Date(2026, 1, 20, 9, 0), result: 'interesse', duration: 30 });

  // Contrat signé dans la période, et deux pièges : signé hors période / non signé.
  await insertDeal({ contactId: alphaContact, amount: 1000, status: 'signe', signedAt: new Date(2026, 2, 15, 12, 0) });
  await insertDeal({ contactId: alphaNoAnswer, amount: 500, status: 'signe', signedAt: new Date(2026, 1, 15, 12, 0) });
  await insertDeal({ contactId: alphaInterested, amount: 200, status: 'en_cours', signedAt: new Date(2026, 2, 16, 12, 0) });

  // --- Campagne Beta : 2 leads, 2 appels dans la période -----------------
  betaContact = await insertContact('Beta Plomberie');
  const betaVoicemail = await insertContact('Beta Messagerie');
  await insertQueueItem(betaId, betaContact, 'done');
  await insertQueueItem(betaId, betaVoicemail, 'done');

  await insertCall({ contactId: betaContact, campaignId: betaId, date: new Date(2026, 2, 5, 9, 30), result: 'rdv_obtenu', duration: 200 });
  await insertCall({ contactId: betaVoicemail, campaignId: betaId, date: new Date(2026, 2, 6, 9, 30), result: 'messagerie', duration: null });

  await insertDeal({ contactId: betaContact, amount: 2500, status: 'signe', signedAt: new Date(2026, 2, 20, 12, 0) });

  // Deal d'un contact qui n'est dans AUCUNE campagne : hors périmètre.
  const orphan = await insertContact('Hors Campagne');
  await insertDeal({ contactId: orphan, amount: 9999, status: 'signe', signedAt: new Date(2026, 2, 21, 12, 0) });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-conversion@test.ch');
  agentToken = await login('agent-conversion@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('P3.1 conversion — agrégats par campagne', () => {
  it('compte leads, appels, décrochés, RDV, contrats et CA sur la période', async () => {
    const res = await auth(request(app).get(`${URL}?from=2026-03-01&to=2026-03-31`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    // Dates calendaires : le jour demandé, sans dérive de fuseau.
    expect(res.body.period).toEqual({ from: '2026-03-01', to: '2026-03-31' });

    const alpha = res.body.campaigns.find((campaign: any) => campaign.id === alphaId);
    expect(alpha).toMatchObject({
      name: 'Campagne Alpha',
      status: 'active',
      leads: 3,
      calls: 3,
      connected: 2,
      rdv: 1,
      deals: 1,
      revenue: 1000,
      avgDurationSeconds: 90,
    });
    // Bornés 0..1 : 1 RDV / 3 appels, 1 contrat / 1 RDV, 1 contrat / 3 appels.
    expect(alpha.callToRdv).toBeCloseTo(1 / 3, 6);
    expect(alpha.rdvToDeal).toBe(1);
    expect(alpha.conversion).toBeCloseTo(1 / 3, 6);

    const beta = res.body.campaigns.find((campaign: any) => campaign.id === betaId);
    expect(beta).toMatchObject({
      leads: 2,
      calls: 2,
      connected: 1,
      rdv: 1,
      deals: 1,
      revenue: 2500,
      avgDurationSeconds: 200,
    });
    expect(beta.callToRdv).toBe(0.5);
    expect(beta.conversion).toBe(0.5);

    // Campagne vide : présente, à zéro, taux à 0 (jamais NaN/null).
    const empty = res.body.campaigns.find((campaign: any) => campaign.id === emptyId);
    expect(empty).toMatchObject({
      name: 'Campagne Vide',
      status: 'draft',
      leads: 0,
      calls: 0,
      connected: 0,
      rdv: 0,
      deals: 0,
      revenue: 0,
      callToRdv: 0,
      rdvToDeal: 0,
      conversion: 0,
      avgDurationSeconds: 0,
    });

    expect(res.body.totals).toMatchObject({
      campaigns: 3,
      leads: 5,
      calls: 5,
      connected: 3,
      rdv: 2,
      deals: 2,
      revenue: 3500,
    });
    expect(res.body.totals.callToRdv).toBe(0.4);
    expect(res.body.totals.rdvToDeal).toBe(1);
  });

  it('isole la période : un appel ou un contrat hors bornes ne compte pas', async () => {
    const february = await auth(request(app).get(`${URL}?from=2026-02-01&to=2026-02-28`));
    expect(february.status).toBe(200);

    const alpha = february.body.campaigns.find((campaign: any) => campaign.id === alphaId);
    // Un appel de février, un contrat signé en février : les deux comptent.
    expect(alpha).toMatchObject({ leads: 3, calls: 1, connected: 1, rdv: 0, deals: 1, revenue: 500 });
    expect(alpha.callToRdv).toBe(0);
    // Le contrat de mars (1000) et l'appel de mars ne comptent pas.
    expect(alpha.conversion).toBe(1);
  });

  it('accepte un ISO complet et refuse les bornes invalides (400)', async () => {
    const iso = await auth(request(app).get(
      `${URL}?from=2026-03-01T00:00:00.000Z&to=2026-03-31T23:59:59.000Z`,
    ));
    expect(iso.status).toBe(200);
    expect(iso.body.totals.calls).toBe(5);

    const cases = [
      'from=pas-une-date&to=2026-03-31',
      'from=2026-03-01&to=pas-une-date',
      'from=2026-02-31&to=2026-03-31',
      'from=2026-04-01&to=2026-03-01',
      'from=2025-01-01&to=2026-12-31',
    ];
    for (const suffix of cases) {
      const res = await auth(request(app).get(`${URL}?${suffix}`));
      expect(res.status, suffix).toBe(400);
      expect(typeof res.body.error).toBe('string');
    }
  });

  it('réserve la vue à l’admin (403 agent, 401 sans jeton)', async () => {
    const agent = await auth(request(app).get(`${URL}?from=2026-03-01&to=2026-03-31`), agentToken);
    expect(agent.status).toBe(403);

    const anonymous = await request(app).get(`${URL}?from=2026-03-01&to=2026-03-31`);
    expect(anonymous.status).toBe(401);
  });

  it('applique le mois courant par défaut, sans erreur, campagnes vides comprises', async () => {
    const res = await auth(request(app).get(URL));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.period.from).toBeTruthy();
    expect(res.body.period.to).toBeTruthy();
    expect(res.body.campaigns.map((campaign: any) => campaign.id).sort()).toEqual(
      [alphaId, betaId, emptyId].sort(),
    );
    // Aucun appel daté « maintenant » n'a été seedé : le mois courant est vide,
    // mais les campagnes restent visibles.
    for (const campaign of res.body.campaigns) {
      expect(campaign.calls).toBe(0);
      expect(campaign.callToRdv).toBe(0);
    }
  });
});

describe('P3.1 conversion — fonctions pures du service', () => {
  it('safeRate borne à [0, 1] et renvoie 0 sans dénominateur', async () => {
    const { safeRate } = await import('../../server/services/conversion.js');
    expect(safeRate(0, 0)).toBe(0);
    expect(safeRate(5, 10)).toBe(0.5);
    expect(safeRate(15, 10)).toBe(1);
    expect(safeRate(-2, 10)).toBe(0);
    expect(safeRate(Number.NaN, 10)).toBe(0);
  });

  it('resolveConversionPeriod refuse l’ordre inversé et les périodes > 366 jours', async () => {
    const { resolveConversionPeriod } = await import('../../server/services/conversion.js');
    const now = new Date(2026, 2, 15, 12, 0);

    const defaulted = resolveConversionPeriod({}, now);
    expect(defaulted.ok).toBe(true);
    if (defaulted.ok) {
      expect(defaulted.from.getFullYear()).toBe(2026);
      expect(defaulted.from.getMonth()).toBe(2);
      expect(defaulted.from.getDate()).toBe(1);
    }

    expect(resolveConversionPeriod({ from: '2026-03-10', to: '2026-03-01' }, now).ok).toBe(false);
    expect(resolveConversionPeriod({ from: '2025-01-01', to: '2026-12-31' }, now).ok).toBe(false);
    expect(resolveConversionPeriod({ from: '31/03/2026' }, now).ok).toBe(false);
  });
});
