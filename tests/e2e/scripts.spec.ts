import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { buildOpener, SCRIPT_OBJECTIONS } from '../../src/pages/phoning/script';
import { renderScriptBody, selectScripts } from '../../src/pages/phoning/scriptSelection';

/**
 * Scripts 2.0 — parcours de bout en bout (Express réel + PGlite).
 *
 * 1. L'écran `/admin/scripts` : liste active + inactive, création contextualisée,
 *    édition, bascule active, suppression.
 * 2. Le poste d'appel : l'agent récupère les scripts actifs de la langue du
 *    prospect, `selectScripts` choisit l'ouverture du stade et l'objection
 *    prioritaire, les placeholders sont rendus.
 * 3. Le repli : API vide ou en erreur → le contenu historique reste rendu
 *    exactement comme avant (aucune régression du discours).
 *
 * Ce fichier est un `.spec.ts` : `npm run test:e2e` uniquement.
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

const PASSWORD = 'scripts-e2e-password';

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

  await insertUser('Admin Scripts E2E', 'admin-scripts-e2e@test.ch', 'admin');
  await insertUser('Agent Scripts E2E', 'agent-scripts-e2e@test.ch', 'agent');

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-scripts-e2e@test.ch');
  agentToken = await login('agent-scripts-e2e@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('Scripts 2.0 — parcours admin', () => {
  it('crée, liste (inactif compris), édite, bascule puis supprime', async () => {
    const created = await auth(request(app).post('/api/scripts')).send({
      language: 'fr',
      kind: 'appel',
      title: 'Ouverture PME — site vitrine',
      body: 'Bonjour {entreprise}, je suis {votre nom}. Vous êtes à {ville} ?',
      stage: 'identifie',
      objection: null,
      position: 1,
      active: true,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id as number;
    expect(created.body).toMatchObject({ stage: 'identifie', objection: null, active: true });

    // L'admin voit l'actif et l'inactif ; le filtrage de la liste est serveur.
    const list = await auth(request(app).get('/api/scripts?includeInactive=1&language=fr&kind=appel'));
    expect(list.status).toBe(200);
    expect(list.body.scripts.map((row: any) => row.id)).toContain(id);

    const edited = await auth(request(app).put(`/api/scripts/${id}`)).send({
      title: 'Ouverture PME — site vitrine (v2)',
      stage: 'contacte',
      objection: 'pas_de_temps',
      active: false,
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body).toMatchObject({
      title: 'Ouverture PME — site vitrine (v2)',
      stage: 'contacte',
      objection: 'pas_de_temps',
      active: false,
    });

    // Toujours visible côté admin grâce à includeInactive.
    const withInactive = await auth(request(app).get('/api/scripts?includeInactive=1&language=fr&kind=appel'));
    expect(withInactive.body.scripts.find((row: any) => row.id === id)?.active).toBe(false);

    // Invisible côté agent, même s'il tente includeInactive.
    const agentList = await auth(request(app).get('/api/scripts?includeInactive=1&language=fr&kind=appel'), agentToken);
    expect(agentList.body.scripts.map((row: any) => row.id)).not.toContain(id);

    // Toggle de réactivation (ce que fait l'interrupteur de l'écran admin).
    const toggled = await auth(request(app).put(`/api/scripts/${id}`)).send({ active: true });
    expect(toggled.body.active).toBe(true);

    const removed = await auth(request(app).delete(`/api/scripts/${id}`));
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ ok: true });

    const after = await auth(request(app).get('/api/scripts?includeInactive=1&language=fr&kind=appel'));
    expect(after.body.scripts.map((row: any) => row.id)).not.toContain(id);
  });

  it('refuse toute écriture à un agent', async () => {
    const post = await auth(request(app).post('/api/scripts'), agentToken).send({
      language: 'fr', kind: 'appel', title: 'Interdit', body: 'Texte.',
    });
    expect(post.status).toBe(403);

    const put = await auth(request(app).put('/api/scripts/1'), agentToken).send({ title: 'Interdit' });
    expect(put.status).toBe(403);

    const del = await auth(request(app).delete('/api/scripts/1'), agentToken);
    expect(del.status).toBe(403);
  });
});

describe('Scripts 2.0 — cockpit contextuel', () => {
  it('sélectionne le script du stade et l’objection prioritaire, puis rend les placeholders', async () => {
    // Deux ouvertures : une générique, une pour le stade « contacte » avec une
    // position plus basse — c'est la règle de position qui tranche.
    await auth(request(app).post('/api/scripts')).send({
      language: 'fr', kind: 'appel', title: 'Ouverture générique E2E',
      body: 'Ouverture générique.', position: 5, stage: null,
    });
    await auth(request(app).post('/api/scripts')).send({
      language: 'fr', kind: 'appel', title: 'Ouverture contacté E2E',
      body: 'Bonjour {entreprise} à {ville} — secteur {activite}. Je suis {votre nom}.',
      position: 0, stage: 'contacte',
    });
    await auth(request(app).post('/api/scripts')).send({
      language: 'fr', kind: 'objection', title: 'Réponse « trop cher » E2E',
      body: '{entreprise} : je comprends, parlons budget.', position: 1, objection: 'trop_cher',
    });
    await auth(request(app).post('/api/scripts')).send({
      language: 'fr', kind: 'objection', title: 'Réponse « pas le temps » E2E',
      body: 'Je serai bref.', position: 2, objection: 'pas_de_temps',
    });

    // Le poste charge les scripts ACTIFS de la langue du prospect.
    const res = await auth(request(app).get('/api/scripts?language=fr'), agentToken);
    expect(res.status).toBe(200);
    const scripts = res.body.scripts;

    const contact = {
      businessName: 'Menuiserie du Lac',
      city: 'Neuchâtel',
      activity: 'menuiserie',
      stage: 'contacte',
      language: 'fr',
      nextStepAt: null,
    };

    const selection = selectScripts(scripts, contact, { objection: 'trop_cher', disposition: 'a_rappeler', nextStepAt: '' }, 'fr');
    expect(selection.languageFallback).toBe(false);
    expect(selection.opener?.title).toBe('Ouverture contacté E2E');
    // L'objection relevée passe devant, même si sa position est plus haute.
    expect(selection.objections[0]?.title).toBe('Réponse « trop cher » E2E');
    expect(selection.objections).toHaveLength(3);

    const opener = renderScriptBody(selection.opener!.body, { contact, userName: 'Alice' });
    expect(opener).toBe(
      'Bonjour Menuiserie du Lac à Neuchâtel — secteur menuiserie. Je suis Alice.',
    );
    expect(opener).not.toContain('{');

    const objectionReply = renderScriptBody(selection.objections[0].body, { contact, userName: 'Alice' });
    expect(objectionReply).toBe('Menuiserie du Lac : je comprends, parlons budget.');
  });

  it('sert un script personnalisé dès qu’il existe, sans mélanger le fallback', async () => {
    const res = await auth(request(app).get('/api/scripts?language=de'), agentToken);
    const selection = selectScripts(res.body.scripts, { stage: 'contacte', language: 'de' }, {}, 'de');

    // Le référentiel allemand ne contient que l'ouverture historique (0001).
    expect(selection.opener?.language).toBe('de');
    expect(selection.opener?.title).toContain('Eröffnung');
    expect(selection.opener?.title).not.toContain('Ouverture');
  });

  it('retombe sur le français quand la langue du prospect est vide', async () => {
    // Toutes langues : c'est ce que le panneau a en main après son repli fr.
    const res = await auth(request(app).get('/api/scripts'), agentToken);
    const all = res.body.scripts;

    const itSelection = selectScripts(all, { stage: 'identifie', language: 'it' }, {}, 'it');
    expect(itSelection.language).toBe('it');
    expect(itSelection.opener?.language).toBe('it');

    const absent = selectScripts(all, {}, {}, 'pt');
    expect(absent.language).toBe('fr');
    expect(absent.languageFallback).toBe(true);
    expect(absent.opener?.language).toBe('fr');
  });

  it('garde le contenu historique quand l’API ne renvoie aucun script', () => {
    // Panneau actuel : selection vide → buildOpener + SCRIPT_OBJECTIONS.
    const selection = selectScripts([], {
      businessName: 'Boulangerie Test',
      city: 'Lausanne',
      activity: 'boulangerie',
      stage: 'contacte',
    });

    expect(selection.opener).toBeNull();
    expect(selection.objections).toEqual([]);

    const contact = { businessName: 'Boulangerie Test', city: 'Lausanne', activity: 'boulangerie' };
    expect(buildOpener(contact)).toContain('Boulangerie Test');
    expect(SCRIPT_OBJECTIONS).toHaveLength(3);
    expect(SCRIPT_OBJECTIONS.map((objection) => objection.id)).toEqual([
      'pas_de_temps',
      'deja_equipe',
      'trop_cher',
    ]);
  });
});
