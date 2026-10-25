import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import {
  ProspectsListErrorBanner,
  listLoadErrorMessage,
  prospectsListState,
} from '../../src/pages/ContactsPage';
import { ApiError } from '../../src/lib/api';

/**
 * EXPORT PROSPECTS & ÉCHEC DE LISTE — contrats HTTP et rendu.
 *
 * Ce qui était cassé (audit V2.3) :
 *   1. l'export ignorait `dueToday` : l'écran par défaut montre « à appeler
 *      aujourd'hui », l'export sortait tout le portefeuille ;
 *   2. l'export ignorait `called` / `excludeCalled` : exporter « jamais
 *      appelés » renvoyait aussi les prospects déjà travaillés ;
 *   3. un échec de `loadContacts` était avalé (`console.error`) et la page
 *      affichait « Aucun prospect » — une panne serveur déguisée en
 *      portefeuille vide.
 *
 * Les tests comparent le CONTENU de l'export (identifiants = noms) à celui de
 * la liste rendue, avec les mêmes filtres. Base WASM jetable, aucun réseau.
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

const PASSWORD = 'contacts-export-password';

let app: any;
let pg: PGlite;
let db: any;
let adminId = 0;
let adminToken = '';

const auth = (req: request.Test) => req.set('Authorization', `Bearer ${adminToken}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function insertContact(overrides: Record<string, unknown> = {}): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName: 'Prospect de test',
      stage: 'identifie',
      assignedTo: adminId,
      ...overrides,
    })
    .returning();
  return row.id as number;
}

/** Noms d'entreprise d'un CSV exporté (1re colonne, en-tête exclu). */
function csvBusinessNames(csv: string): string[] {
  const lines = csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  return lines
    .slice(1)
    .filter((line) => line.length > 0)
    .map((line) => line.split(',')[0].replace(/^"|"$/g, '').replace(/""/g, '"'));
}

/** Liste affichée par l'écran, avec les mêmes filtres que l'export. */
async function listedNames(query: string): Promise<{ names: string[]; total: number }> {
  const res = await auth(request(app).get(`/api/contacts?${query}&limit=100`));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return {
    names: res.body.contacts.map((contact: any) => contact.businessName),
    total: res.body.total,
  };
}

async function exportedNames(query: string): Promise<string[]> {
  const res = await auth(request(app).get(`/api/contacts/export?${query}`));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return csvBusinessNames(res.text ?? String(res.body));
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

  adminId = await insertUser('Admin Export', 'admin-export@test.ch', 'admin');

  // « dueToday » = relance due OU jamais appelé par l'appelant.
  await insertContact({ businessName: 'Alpha Jamais Appelé' });
  const betaId = await insertContact({ businessName: 'Beta Relance Due' });
  const gammaId = await insertContact({ businessName: 'Gamma Relance Future' });
  const deltaId = await insertContact({ businessName: 'Delta Appelé Sans Suite' });
  await insertContact({
    businessName: 'Epsilon Archivé',
    archivedAt: new Date(),
    archivedBy: adminId,
  });

  // Étapes terminales : un dossier clos ou déjà converti en RDV ne doit
  // JAMAIS apparaître dans « à appeler aujourd'hui », même jamais appelé.
  await insertContact({ businessName: 'Zeta Signé Sans Appel', stage: 'signe' });
  await insertContact({ businessName: 'Eta Perdu Sans Appel', stage: 'perdu' });
  await insertContact({ businessName: 'Theta RDV Sans Appel', stage: 'rdv_programme' });
  const closedDealId = await insertContact({
    businessName: 'Iota Affaire Close',
    stage: 'contacte',
  });

  await db.insert(schema.calls).values([
    {
      contactId: betaId,
      userId: adminId,
      userName: 'Admin Export',
      date: new Date(Date.now() - 24 * 60 * 60 * 1000),
      duration: 120,
      result: 'interesse',
      nextStep: 'Rappeler',
      nextStepAt: new Date(Date.now() - 60 * 60 * 1000),
    },
    {
      contactId: gammaId,
      userId: adminId,
      userName: 'Admin Export',
      date: new Date(Date.now() - 24 * 60 * 60 * 1000),
      duration: 90,
      result: 'pas_decroche',
      nextStep: 'Rappeler la semaine prochaine',
      nextStepAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000),
    },
    {
      contactId: deltaId,
      userId: adminId,
      userName: 'Admin Export',
      date: new Date(Date.now() - 24 * 60 * 60 * 1000),
      duration: 60,
      result: 'pas_interesse',
    },
    {
      contactId: closedDealId,
      userId: adminId,
      userName: 'Admin Export',
      date: new Date(Date.now() - 24 * 60 * 60 * 1000),
      duration: 60,
      result: 'interesse',
      nextStep: 'Rappeler',
      nextStepAt: new Date(Date.now() - 60 * 60 * 1000),
    },
  ]);

  await db.insert(schema.deals).values({
    contactId: closedDealId,
    amount: 2_500,
    status: 'perdu',
    assignedTo: adminId,
  });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: 'admin-export@test.ch', password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  adminToken = login.body.token;
});

beforeEach(async () => {
  // Les fixtures sont immuables : rien à réinitialiser entre les cas.
});

afterAll(async () => {
  await pg?.close();
});

describe('export Prospects — fidèle à la vue affichée', () => {
  it('« à appeler aujourd’hui » : mêmes identifiants que la liste, pas tout le portefeuille', async () => {
    const query = 'dueToday=true&dnc=exclude&archived=exclude';
    const listed = await listedNames(query);
    const exported = await exportedNames(query);

    expect(listed.names).toHaveLength(2);
    expect(listed.total).toBe(2);
    expect(exported).toHaveLength(listed.names.length);
    expect(new Set(exported)).toEqual(new Set(listed.names));

    // Les preuves du défaut : la relance future, l'appelé sans suite et
    // l'archivé ne doivent PAS sortir dans l'export « aujourd'hui ».
    expect(exported).not.toContain('Gamma Relance Future');
    expect(exported).not.toContain('Delta Appelé Sans Suite');
    expect(exported).not.toContain('Epsilon Archivé');
  });

  it('exclut signé, perdu, RDV programmé et affaire close de « Aujourd’hui »', async () => {
    const query = 'dueToday=true&dnc=exclude&archived=exclude';
    const listed = await listedNames(query);
    const exported = await exportedNames(query);

    // Le total reste celui des deux seuls prospects actionnables (Alpha,
    // jamais appelé, et Beta, relance due) : aucune étape terminale ne compte.
    expect(listed.total).toBe(2);
    expect(listed.names).toHaveLength(2);

    for (const terminal of [
      'Zeta Signé Sans Appel',
      'Eta Perdu Sans Appel',
      'Theta RDV Sans Appel',
      'Iota Affaire Close',
    ]) {
      expect(listed.names, `${terminal} ne doit pas être dans « Aujourd’hui »`).not.toContain(terminal);
      expect(exported, `${terminal} ne doit pas être exporté depuis « Aujourd’hui »`).not.toContain(terminal);
    }
  });

  it('sans le filtre, l’export contient bien les relances futures (le filtre est actif, pas décoratif)', async () => {
    const exported = await exportedNames('dnc=exclude&archived=exclude');

    expect(exported).toContain('Gamma Relance Future');
    expect(exported).toContain('Delta Appelé Sans Suite');
    expect(exported).not.toContain('Epsilon Archivé');
  });

  it('« déjà appelés » : export = liste, ni plus ni moins', async () => {
    const query = 'called=only&dnc=exclude&archived=exclude';
    const listed = await listedNames(query);
    const exported = await exportedNames(query);

    expect(new Set(listed.names)).toEqual(
      new Set([
        'Beta Relance Due',
        'Gamma Relance Future',
        'Delta Appelé Sans Suite',
        // Fixture « affaire close » : elle a bien été appelée, elle doit donc
        // figurer dans « déjà appelés » (ce filtre n'est pas un filtre métier).
        'Iota Affaire Close',
      ]),
    );
    expect(exported).toHaveLength(listed.names.length);
    expect(new Set(exported)).toEqual(new Set(listed.names));
  });

  it('« jamais appelés » : export = liste, ni plus ni moins', async () => {
    const query = 'excludeCalled=true&dnc=exclude&archived=exclude';
    const listed = await listedNames(query);
    const exported = await exportedNames(query);

    // Les trois étapes terminales jamais appelées sont bien présentes ici :
    // `excludeCalled` est un filtre d'historique, pas le filtre « Aujourd'hui ».
    expect(new Set(listed.names)).toEqual(
      new Set([
        'Alpha Jamais Appelé',
        'Zeta Signé Sans Appel',
        'Eta Perdu Sans Appel',
        'Theta RDV Sans Appel',
      ]),
    );
    // Même population que la liste, ni plus ni moins.
    expect(exported).toHaveLength(listed.names.length);
    expect(new Set(exported)).toEqual(new Set(listed.names));
  });
});

describe('échec de chargement de la liste — jamais « aucun prospect »', () => {
  it('l’erreur prime sur le vide, et laisse les lignes déjà chargées visibles', () => {
    expect(prospectsListState(true, 0, null)).toBe('loading');
    expect(prospectsListState(false, 0, 'Service indisponible')).toBe('error');
    expect(prospectsListState(false, 0, null)).toBe('empty');
    // Des lignes déjà affichées restent affichées : le bandeau s'ajoute.
    expect(prospectsListState(false, 3, 'Service indisponible')).toBe('table');
  });

  it('rend un bandeau persistant avec un bouton Réessayer', () => {
    const html = renderToStaticMarkup(
      React.createElement(ProspectsListErrorBanner, {
        message: 'Le serveur a rencontré une erreur.',
        onRetry: () => {},
      }),
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain('Impossible de charger les prospects');
    expect(html).toContain('Le serveur a rencontré une erreur.');
    expect(html).toContain('Réessayer');
    expect(html).not.toContain('Aucun prospect');
  });

  it('traduit les erreurs sans divulguer de code brut', () => {
    expect(listLoadErrorMessage(new ApiError(429, 'Trop de requêtes'))).toContain(
      'Trop de requêtes',
    );
    expect(listLoadErrorMessage(new TypeError('Failed to fetch'))).toContain(
      'Connexion au serveur impossible',
    );
    expect(listLoadErrorMessage(new ApiError(500, 'boom'))).toContain(
      'Vos données n’ont pas été modifiées',
    );
  });
});
