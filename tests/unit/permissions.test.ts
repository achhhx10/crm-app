import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ADMIN_ATTRIBUTION_PATH,
  ADMIN_HOME_PATH,
  ADMIN_HOME_REDIRECT,
  ADMIN_MODERATION_PATH,
  AFFAIRES_PATH,
  NAV_MATRIX,
  NON_NAV_TITLES,
  affairesLandingForRole,
  canAccessAdmin,
  canAccessAffaires,
  canAccessAgent,
  canAccessManager,
  canAccessWorkspace,
  canEditCoaching,
  homePathForRole,
  isAdmin,
  navigationForRole,
  navigationSectionsForRole,
  normalizeRole,
  pageTitleForPath,
  roleLabel,
  roleOf,
} from '../../src/lib/permissions';
import { ADMIN_NAV_ENTRY_COUNT } from '../helpers/navigation';

/**
 * F0.4 — décisions de rôle canoniques.
 *
 * `demarcheur` n'est plus qu'un alias d'entrée : une session écrite avant
 * F0.2 ne doit jamais rouvrir un écran « agent » avec un rôle inconnu, ni
 * accorder l'administration par accident.
 */
describe('rôles canoniques', () => {
  it('admin reste admin', () => {
    expect(normalizeRole('admin')).toBe('admin');
    expect(roleOf({ role: 'admin' })).toBe('admin');
    expect(isAdmin({ role: 'admin' })).toBe(true);
    expect(canAccessAdmin({ role: 'admin' })).toBe(true);
  });

  it('agent et l’alias demarcheur sont lus agent', () => {
    expect(normalizeRole('agent')).toBe('agent');
    expect(normalizeRole('demarcheur')).toBe('agent');
    expect(isAdmin({ role: 'agent' })).toBe(false);
    expect(isAdmin({ role: 'demarcheur' })).toBe(false);
    expect(canAccessAdmin({ role: 'demarcheur' })).toBe(false);
  });

  it('manager est un rôle scopé, jamais admin ni agent', () => {
    expect(normalizeRole('manager')).toBe('manager');
    expect(isAdmin({ role: 'manager' })).toBe(false);
    expect(canAccessAdmin({ role: 'manager' })).toBe(false);
    expect(canAccessManager({ role: 'manager' })).toBe(true);
    expect(canAccessManager({ role: 'agent' })).toBe(false);
  });

  it('l’accueil dépend du rôle, et l’admin n’a qu’un seul accueil', () => {
    expect(homePathForRole('admin')).toBe(ADMIN_HOME_PATH);
    expect(homePathForRole('admin')).toBe('/admin/pilotage');
    expect(ADMIN_HOME_REDIRECT).toBe('/admin/pilotage?tab=synthese');
    expect(homePathForRole('manager')).toBe('/manager');
    expect(homePathForRole('agent')).toBe('/today');
    expect(homePathForRole('demarcheur')).toBe('/today');
  });

  it('une valeur inconnue ne donne jamais l’administration', () => {
    expect(normalizeRole('superadmin')).toBe('agent');
    expect(normalizeRole(null)).toBe('agent');
    expect(normalizeRole(undefined)).toBe('agent');
    expect(isAdmin({})).toBe(false);
    expect(isAdmin(null)).toBe(false);
    expect(isAdmin(undefined)).toBe(false);
  });

  it('le cockpit agent est strictement réservé au rôle agent', () => {
    // E0.3 : l'admin ne prend jamais le poste d'appel. Il consulte la vue
    // lecture seule `/admin/agents/:id`.
    expect(canAccessAgent({ role: 'admin' })).toBe(false);
    expect(canAccessAgent({ role: 'agent' })).toBe(true);
    expect(canAccessAgent({ role: 'demarcheur' })).toBe(true);
    expect(canAccessAgent(null)).toBe(false);
    expect(canAccessAgent(undefined)).toBe(false);
    expect(roleOf(null)).toBeNull();
    // Les écrans partagés (prospects, affaires, chat…) restent ouverts à tous.
    expect(canAccessWorkspace({ role: 'admin' })).toBe(true);
    expect(canAccessWorkspace({ role: 'agent' })).toBe(true);
    expect(canAccessWorkspace(null)).toBe(false);
  });

  it('les affaires sont ouvertes à l’admin, aux agents et aux managers', () => {
    expect(canAccessAffaires({ role: 'admin' })).toBe(true);
    expect(canAccessAffaires({ role: 'agent' })).toBe(true);
    expect(canAccessAffaires({ role: 'demarcheur' })).toBe(true);
    // MP-2 : le manager tient un portefeuille personnel, l'API des deals est
    // déjà scopée « non-admin = ses deals ».
    expect(canAccessAffaires({ role: 'manager' })).toBe(true);
    expect(canAccessAffaires(null)).toBe(false);

    // Redirections de signets : la décision de destination est unique.
    expect(AFFAIRES_PATH).toBe('/affaires');
    expect(affairesLandingForRole('admin')).toBe(AFFAIRES_PATH);
    expect(affairesLandingForRole('agent')).toBe(AFFAIRES_PATH);
    expect(affairesLandingForRole('manager')).toBe(AFFAIRES_PATH);
  });

  it('les libellés sont Admin / Agent', () => {
    expect(roleLabel('admin')).toBe('Admin');
    expect(roleLabel('agent')).toBe('Agent');
    expect(roleLabel('demarcheur')).toBe('Agent');
  });
});

describe('E0.3 — matrice de navigation par rôle', () => {
  const labelsOf = (role: 'agent' | 'admin') =>
    navigationForRole({ role }).map((entry) => entry.label);

  it('l’agent voit exactement son espace de travail, sans revues d’appels', () => {
    // La revue d'appel est un acte de formation : les retours publiés sont
    // l'onglet `?tab=retours` de `/training`. Il n'existe plus d'entrée
    // « Revues d'appels » côté agent (7 → 6 entrées d'espace de travail, la
    // messagerie restant une commodité partagée hors décompte).
    expect(labelsOf('agent')).toEqual([
      'Ma journée',
      'Prospection',
      'Relances & suivi',
      'Mes prospects',
      'Ventes',
      'Formation',
      'Messagerie',
    ]);
    const workspace = navigationForRole({ role: 'agent' }).filter((entry) => entry.to !== '/chat');
    expect(workspace).toHaveLength(6);
    expect(navigationForRole({ role: 'agent' }).some((entry) => entry.key === 'agent-coaching')).toBe(false);
  });

  it('l’entrée Formation porte le parcours ET les retours', () => {
    const agentEntries = navigationForRole({ role: 'agent' });
    const training = agentEntries.find((entry) => entry.key === 'agent-training');
    expect(training?.to).toBe('/training');
    expect(training?.label).toBe('Formation');
    // Aucun écran agent séparé pour les revues.
    expect(agentEntries.some((entry) => entry.to === '/coaching')).toBe(false);
  });

  it('l’éditeur de revues reste réservé à l’encadrement, hors menu', () => {
    const adminEntries = navigationForRole({ role: 'admin' });
    const managerEntries = navigationForRole({ role: 'manager' });
    // L'écran n'est plus une entrée de menu : il reste accessible par deep
    // link (et par l'onglet Coaching du manager), avec la même garde.
    expect(adminEntries.some((entry) => entry.to === '/coaching')).toBe(false);
    expect(managerEntries.some((entry) => entry.to === '/coaching')).toBe(false);

    expect(canEditCoaching({ role: 'admin' })).toBe(true);
    expect(canEditCoaching({ role: 'manager' })).toBe(true);
    expect(canEditCoaching({ role: 'agent' })).toBe(false);
    expect(canEditCoaching({ role: 'demarcheur' })).toBe(false);
    expect(canEditCoaching(null)).toBe(false);
  });

  it('l’admin voit sa journée, le pilotage et la supervision — un seul accueil', () => {
    // Trois sections (voir le describe dédié). `/coaching` n'est plus dans le
    // menu : c'est un éditeur hors navigation.
    expect(labelsOf('admin')).toEqual([
      'Ma journée',
      'Pilotage',
      'Supervision',
      'Conformité',
      'Modération',
      'Prospects',
      'Attribution',
      'Répartition',
      'Portefeuilles',
      'Ventes',
      'Campagnes',
      'Équipe',
      'Formation',
      'Argumentaires',
      'Messagerie',
      'Import',
      'Catalogue',
      'Production & commissions',
    ]);
    expect(labelsOf('admin')).toHaveLength(ADMIN_NAV_ENTRY_COUNT);
  });

  it('« Tableau de bord » a disparu : / n’est plus une entrée de menu', () => {
    expect(NAV_MATRIX.some((entry) => entry.key === 'admin-dashboard')).toBe(false);
    expect(NAV_MATRIX.some((entry) => entry.to === '/')).toBe(false);
    expect(NAV_MATRIX.some((entry) => entry.label === 'Tableau de bord')).toBe(false);
    // Le Pilotage est bien l'accueil admin de la matrice.
    expect(NAV_MATRIX.find((entry) => entry.key === 'admin-pilotage')?.to).toBe('/admin/pilotage');
  });

  it('« Équipe » et « Formation » sont deux entrées distinctes', () => {
    // V2 lot 2 : la gestion des comptes et la console de certification N1
    // sont deux écrans différents. « Équipe & Formation » n'en était qu'un.
    const adminEntries = navigationForRole({ role: 'admin' });
    const team = adminEntries.find((entry) => entry.key === 'admin-team');
    const training = adminEntries.find((entry) => entry.key === 'admin-training');
    expect(team?.to).toBe('/users');
    expect(training?.to).toBe('/admin/formation');
    expect(team?.label).not.toBe(training?.label);
  });

  it('aucune entrée agent (cockpit, suivi) ne fuit vers l’admin', () => {
    const adminEntries = navigationForRole({ role: 'admin' });
    expect(adminEntries.some((entry) => entry.to === '/phoning')).toBe(false);
    expect(adminEntries.some((entry) => entry.to === '/followups')).toBe(false);
    // `/today` est partagé par la route, mais chaque rôle a SA propre entrée
    // et son propre contenu : « Ma journée » admin n'est pas l'accueil agent.
    const adminToday = adminEntries.find((entry) => entry.to === '/today');
    expect(adminToday?.role).toBe('admin');
    // `/coaching` n'est plus un écran agent, mais c'est bien un outil admin
    // (et manager) : c'est l'éditeur des revues, pas un cockpit d'appel.
    expect(adminEntries.some((entry) => entry.to === '/phoning')).toBe(false);
  });

  it('aucune entrée admin ne fuit vers l’agent', () => {
    const agentEntries = navigationForRole({ role: 'agent' });
    expect(agentEntries.some((entry) => entry.to.startsWith('/admin'))).toBe(false);
    expect(agentEntries.some((entry) => entry.to === '/users')).toBe(false);
  });

  it('la supervision admin est une consultation, pas une action agent', () => {
    const supervision = navigationForRole({ role: 'admin' }).find(
      (entry) => entry.label === 'Supervision',
    );
    expect(supervision?.to).toBe('/admin/live');
  });

  it('la modération est une entrée admin de « Piloter », jamais visible d’un agent', () => {
    const entry = navigationForRole({ role: 'admin' }).find(
      (candidate) => candidate.key === 'admin-moderation',
    );
    expect(ADMIN_MODERATION_PATH).toBe('/admin/moderation');
    expect(entry).toMatchObject({
      role: 'admin',
      section: 'Piloter',
      to: ADMIN_MODERATION_PATH,
      label: 'Modération',
    });
    expect(
      navigationForRole({ role: 'agent' }).some((candidate) => candidate.to === ADMIN_MODERATION_PATH),
    ).toBe(false);
    expect(pageTitleForPath(ADMIN_MODERATION_PATH)).toBe('Modération');
  });

  it('l’attribution est une entrée admin unique, jamais visible ailleurs', () => {
    const entries = NAV_MATRIX.filter((entry) => entry.key === 'admin-attribution');
    expect(entries).toHaveLength(1);
    expect(ADMIN_ATTRIBUTION_PATH).toBe('/admin/attribution');
    expect(entries[0]).toMatchObject({
      role: 'admin',
      section: 'Piloter',
      to: ADMIN_ATTRIBUTION_PATH,
      label: 'Attribution',
      title: 'Attribution des prospects',
    });

    expect(pageTitleForPath(ADMIN_ATTRIBUTION_PATH)).toBe('Attribution des prospects');
    for (const role of ['agent', 'manager'] as const) {
      expect(
        navigationForRole({ role }).some(
          (candidate) => candidate.to === ADMIN_ATTRIBUTION_PATH,
        ),
        `le rôle ${role} ne doit jamais voir l’attribution`,
      ).toBe(false);
    }
  });

  it('le manager voit son espace de prospection ET son espace scopé', () => {
    // MP-2 : quatre gestes de prospection personnelle, puis l'équipe et la
    // messagerie. L'ordre suit la journée, comme côté agent.
    expect(navigationForRole({ role: 'manager' }).map((entry) => entry.label)).toEqual([
      'Aujourd’hui',
      'Appeler',
      'Prospects',
      'Ventes',
      'Mon équipe',
      'Messagerie',
    ]);
    expect(
      navigationForRole({ role: 'manager' })
        .filter((entry) => entry.section === 'Prospection')
        .map((entry) => entry.to),
    ).toEqual(['/today', '/phoning', '/contacts', '/affaires']);
  });

  it('la matrice contient les trois rôles canoniques', () => {
    expect(new Set(NAV_MATRIX.map((entry) => entry.role))).toEqual(new Set(['agent', 'admin', 'manager']));
    expect(navigationForRole(null)).toEqual([]);
    expect(navigationForRole({ role: 'superadmin' }).map((entry) => entry.role)).toEqual(
      Array(navigationForRole({ role: 'agent' }).length).fill('agent'),
    );
  });
});

describe('VAGUE 3 — sections de la barre latérale', () => {
  const shapeOf = (role: 'agent' | 'admin' | 'manager') =>
    navigationSectionsForRole({ role }).map(({ section, entries }) => ({
      section,
      labels: entries.map((entry) => entry.label),
    }));

  it(`admin — trois sections lisibles, ${ADMIN_NAV_ENTRY_COUNT} entrées`, () => {
    expect(shapeOf('admin')).toEqual([
      {
        section: 'Piloter',
        labels: [
          'Ma journée',
          'Pilotage',
          'Supervision',
          'Conformité',
          'Modération',
          'Prospects',
          'Attribution',
          'Répartition',
          'Portefeuilles',
          'Ventes',
          'Campagnes',
        ],
      },
      {
        section: 'Équipe & formation',
        labels: ['Équipe', 'Formation', 'Argumentaires', 'Messagerie'],
      },
      {
        section: 'Système',
        labels: ['Import', 'Catalogue', 'Production & commissions'],
      },
    ]);
    expect(shapeOf('admin').flatMap((group) => group.labels)).toHaveLength(ADMIN_NAV_ENTRY_COUNT);
  });

  it('agent — quatre sections, ordre du brief', () => {
    expect(shapeOf('agent')).toEqual([
      { section: 'Agir', labels: ['Ma journée', 'Prospection', 'Relances & suivi'] },
      { section: 'Vendre', labels: ['Mes prospects', 'Ventes'] },
      { section: 'Apprendre', labels: ['Formation'] },
      { section: 'Équipe', labels: ['Messagerie'] },
    ]);
  });

  it('manager — trois sections : prospection, périmètre, équipe', () => {
    expect(shapeOf('manager')).toEqual([
      { section: 'Prospection', labels: ['Aujourd’hui', 'Appeler', 'Prospects', 'Ventes'] },
      { section: 'Mon périmètre', labels: ['Mon équipe'] },
      { section: 'Équipe', labels: ['Messagerie'] },
    ]);
  });

  it('le regroupement ne perd ni ne duplique aucune entrée', () => {
    for (const role of ['agent', 'admin', 'manager'] as const) {
      const flat = navigationForRole({ role });
      const grouped = navigationSectionsForRole({ role }).flatMap((group) => group.entries);
      expect(grouped.map((entry) => entry.key)).toEqual(flat.map((entry) => entry.key));
      expect(new Set(grouped.map((entry) => entry.key)).size).toBe(flat.length);
      // Aucune entrée sans section, et une seule section par entrée.
      for (const entry of flat) {
        expect(entry.section, entry.label).toBeTruthy();
      }
    }
  });

  it('l’ordre des sections suit leur première entrée dans la matrice', () => {
    for (const role of ['agent', 'admin', 'manager'] as const) {
      const firstSeen: string[] = [];
      for (const entry of navigationForRole({ role })) {
        if (!firstSeen.includes(entry.section)) firstSeen.push(entry.section);
      }
      expect(navigationSectionsForRole({ role }).map((group) => group.section)).toEqual(firstSeen);
    }
  });

  it('le badge N1 ne peut viser que l’entrée Formation de l’agent', () => {
    const trainingEntries = NAV_MATRIX.filter((entry) => entry.key === 'agent-training');
    expect(trainingEntries).toHaveLength(1);
    expect(trainingEntries[0]).toMatchObject({ role: 'agent', to: '/training' });
    expect(NAV_MATRIX.some((entry) => entry.key === 'admin-training' && entry.to === '/training')).toBe(false);
  });
});

describe('libellés d’écran — la matrice fait foi', () => {
  it('chaque chemin de la matrice a un titre dérivé (jamais « CRM »)', () => {
    const paths = new Set(NAV_MATRIX.map((entry) => entry.to.split('?')[0]));
    for (const path of paths) {
      expect(pageTitleForPath(path), path).toBeTruthy();
      expect(pageTitleForPath(path)).not.toBe('CRM');
    }
  });

  it('aligne les écrans dont le libellé divergeait', () => {
    expect(pageTitleForPath('/chat')).toBe('Messagerie');
    expect(pageTitleForPath('/settings')).toBe('Mon compte');
    expect(pageTitleForPath('/today')).toBe('Ma journée');
    expect(pageTitleForPath('/followups')).toBe('Relances & suivi');
    expect(pageTitleForPath('/coaching')).toBe('Revues d’appels');
    expect(pageTitleForPath('/admin/campaigns')).toBe('Campagnes');
    expect(pageTitleForPath('/training')).toBe('Formation');
    // Les affaires remplacent le pipeline : un seul libellé, une seule cible.
    expect(pageTitleForPath('/affaires')).toBe('Ventes');
    expect(pageTitleForPath('/pipeline')).toBeNull();
    expect(pageTitleForPath('/import')).toBe('Import');
    expect(pageTitleForPath('/admin/scripts')).toBe('Argumentaires');
  });

  it('titre les routes hors menu et les fiches dynamiques', () => {
    expect(pageTitleForPath('/terrain')).toBe('Terrain');
    expect(pageTitleForPath('/admin/health')).toBe('Santé du service');
    expect(pageTitleForPath('/contacts/42')).toBe('Fiche prospect');
    expect(pageTitleForPath('/admin/agents/7')).toBe('Vue agent — lecture seule');
    // `/deals` n'a plus de titre : c'est une redirection, pas un écran.
    expect(NON_NAV_TITLES['/deals']).toBeUndefined();
    expect(NON_NAV_TITLES['/calls']).toBe('Appels');
    expect(NON_NAV_TITLES['/referrals']).toBe('Recommandations');
  });

  it('une route inconnue n’affiche aucun titre inventé', () => {
    expect(pageTitleForPath('/cette-route-nexiste-pas')).toBeNull();
  });
});

describe('session stockée', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  function stubStorage(entries: Record<string, string>) {
    const store = new Map(Object.entries(entries));
    const localStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    };
    vi.stubGlobal('window', {
      localStorage,
      dispatchEvent: vi.fn(),
      location: { pathname: '/settings', assign: vi.fn() },
    });
    return store;
  }

  it('une session héritée « demarcheur » est normalisée en agent', async () => {
    stubStorage({
      crm_token: 'token',
      crm_user: JSON.stringify({ id: 7, name: 'Ancien rep', role: 'demarcheur' }),
    });

    const api = await import('../../src/lib/api');
    const user = api.currentUser();
    expect(user).toMatchObject({ id: 7, role: 'agent', teamId: null });
    expect(api.isAdminUser()).toBe(false);
  });

  it('teamId est conservé et une valeur absente devient null', async () => {
    stubStorage({
      crm_token: 'token',
      crm_user: JSON.stringify({ id: 8, role: 'admin', teamId: 3 }),
    });
    let api = await import('../../src/lib/api');
    expect(api.currentUser()).toMatchObject({ role: 'admin', teamId: 3 });

    vi.resetModules();
    stubStorage({
      crm_token: 'token',
      crm_user: JSON.stringify({ id: 9, role: 'agent' }),
    });
    api = await import('../../src/lib/api');
    expect(api.currentUser()).toMatchObject({ role: 'agent', teamId: null });
  });

  it('une entrée corrompue se lit comme « pas connecté », sans lever', async () => {
    stubStorage({ crm_token: 'token', crm_user: '{ pas du json' });
    const api = await import('../../src/lib/api');
    expect(api.currentUser()).toBeNull();
    expect(api.isAdminUser()).toBe(false);
  });
});
