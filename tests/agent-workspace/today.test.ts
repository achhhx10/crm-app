import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildBriefCard,
  parseBriefSections,
} from '../../server/services/briefCards';
import {
  ADMIN_HOME_PATH,
  BRIEF_LINK_PARAM,
  AgentTodayView,
  BriefCardView,
  BriefsSection,
  NextActionsPanel,
  PersonalKpiTiles,
  ShortcutsRow,
  TodayPriorityCard,
  TrainingNudge,
  type AgentTodayViewProps,
} from '../../src/pages/TodayPage';
import { AGENT_HOME_PATH, DashboardPage, homeRedirectForRole } from '../../src/pages/DashboardPage';
import { agentRoutes } from '../../src/routes/agent';
import { ToastProvider } from '../../src/components/ui/toast';
import type {
  AgentBriefCard,
  PersonalKpis,
  PersonalKpiSummary,
  TrainingCatalog,
} from '../../src/lib/api';

/**
 * E1.1 — ACCUEIL AGENT « AUJOURD'HUI ».
 *
 * Le harnais du projet n'ouvre pas de navigateur : on fige ici les décisions
 * qui commandent l'écran (chiffres affichés, rubriques d'un brief, estados
 * vides) ET le HTML réellement rendu via `renderToStaticMarkup`, comme le fait
 * déjà `tests/compliance/compliance.ui.test.ts`.
 *
 * Trois propriétés sont verrouillées :
 *   1. l'agent ne voit QUE ses propres chiffres (le composant ne calcule rien) ;
 *   2. un brief est rendu comme une CARTE (objectif, quoi faire, quand, qui,
 *      action attendue, accusé de lecture) et non comme un texte brut ;
 *   3. le dashboard d'administration n'est pas accessible à un agent, et
 *      l'espace agent n'est pas accessible à un admin.
 */

/**
 * État mutable lu par le mock d'authentification. La factory `vi.mock` ne
 * touche pas cet objet : `useAuth` le lit au moment du rendu, après
 * l'initialisation du module.
 */
const authState: { role: 'admin' | 'agent'; status: 'authenticated' | 'loading' | 'anonymous' } = {
  role: 'agent',
  status: 'authenticated',
};

vi.mock('../../src/lib/auth', () => ({
  useAuth: () => ({
    user: { id: 1, name: 'Agent Test', email: 'agent@test.ch', role: authState.role },
    role: authState.role,
    teamId: null,
    token: 'test-token',
    status: authState.status,
    isAuthenticated: authState.status === 'authenticated',
    isAdmin: authState.role === 'admin',
    canAccessAdmin: authState.role === 'admin',
    canAccessAgent: authState.role === 'agent',
    login: async () => {
      throw new Error('hors sujet dans un test de rendu');
    },
    logout: () => undefined,
    refresh: async () => null,
  }),
}));

const KPI: PersonalKpis = {
  period: 'today',
  calls: 12,
  connected: 7,
  conversations: 5,
  rdv: 3,
  deals: 1,
  conversionRate: 0.25,
  dueFollowUps: 4,
  avgDurationSeconds: 95,
};

const BRIEF: AgentBriefCard = {
  id: 42,
  title: 'Semaine pro DE',
  objective: 'Semaine pro DE 1792432800181',
  action: 'Script allemand en priorité.',
  timing: 'Avant 11 h, chaque jour.',
  audience: "L'équipe",
  expected: 'Confirmer la lecture du brief',
  note: null,
  sections: {
    objective: 'Semaine pro DE 1792432800181',
    action: 'Script allemand en priorité.',
    timing: 'Avant 11 h, chaque jour.',
    audience: "L'équipe",
    expected: 'Confirmer la lecture du brief',
    note: null,
  },
  priority: 'normal',
  expiresAt: null,
  expired: false,
  body: 'Objectif : Semaine pro DE 1792432800181\nQuoi faire : Script allemand en priorité.',
  publishedAt: '2026-10-21T08:00:00.000Z',
  publishedBy: 'Admin Pilotage',
  acked: false,
  ackedAt: null,
  link: '/today?brief=42',
};

beforeEach(() => {
  authState.role = 'agent';
  authState.status = 'authenticated';
});

/**
 * Le HTML rendu échappe les caractères specials (`'` devient `&#x27;`).
 * On compare donc au texte échappé : l'assertion porte sur le TEXTE VU, pas
 * sur sa sérialisation HTML.
 */
function shown(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&#x27;');
}

/* ------------------------------------------------------------------ *
 * 1. Le serveur sait structurer un brief
 * ------------------------------------------------------------------ */

describe('E1.1 — projection serveur des briefs', () => {
  it('découpe un corps écrit avec la convention « Libellé : valeur »', () => {
    const sections = parseBriefSections(
      [
        'Objectif : Semaine pro DE 1792432800181',
        'Quoi faire : Script allemand en priorité.',
        'Quand : Avant 11 h',
        'Qui : Équipe terrain',
        'Action attendue : Confirmer la lecture',
      ].join('\n'),
    );

    expect(sections.objective).toBe('Semaine pro DE 1792432800181');
    expect(sections.action).toBe('Script allemand en priorité.');
    expect(sections.timing).toBe('Avant 11 h');
    expect(sections.audience).toBe('Équipe terrain');
    expect(sections.expected).toBe('Confirmer la lecture');
    expect(sections.remainder).toBeNull();
  });

  it('reconnaît les libellés sans tenir compte de la casse ni des accents', () => {
    const sections = parseBriefSections('OBJECTIF : Calling\nQuand : 14h');
    expect(sections.objective).toBe('Calling');
    expect(sections.timing).toBe('14h');
  });

  it('ne devine rien : sans libellé, le corps reste la consigne', () => {
    const sections = parseBriefSections('Semaine pro DE 1792432800181 / Script allemand en priorité.');
    expect(sections.objective).toBeNull();
    expect(sections.remainder).toBe('Semaine pro DE 1792432800181 / Script allemand en priorité.');
  });

  it('remplit les rubriques de repli sans inventer de consigne', () => {
    const card = buildBriefCard({
      id: 7,
      title: 'Point équipe',
      body: 'Semaine pro DE',
      publishedAt: new Date('2026-10-21T08:00:00.000Z'),
      publishedBy: 'Admin',
      acked: false,
      ackedAt: null,
      targetCount: 1,
    });

    // Objectif = titre, action = corps, audience = « Vous » (brief individuel).
    expect(card.objective).toBe('Point équipe');
    expect(card.action).toBe('Semaine pro DE');
    expect(card.timing).toBeNull();
    expect(card.audience).toBe('Vous');
    expect(card.expected).toBe('Confirmer la lecture du brief');
    expect(card.link).toBe('/today?brief=7');
  });

  it('dit « L’équipe » pour un brief collectif, sans nommer personne', () => {
    const card = buildBriefCard({
      id: 8,
      title: 'Point équipe',
      body: null,
      publishedAt: null,
      publishedBy: null,
      acked: true,
      ackedAt: new Date('2026-10-21T09:30:00.000Z'),
      targetCount: 3,
    });
    expect(card.audience).toBe("L'équipe");
    expect(card.action).toBeNull();
    expect(card.acked).toBe(true);
    expect(card.ackedAt).toBe('2026-10-21T09:30:00.000Z');
  });

  it('préfère les rubriques stockées au parsing du corps dérivé', () => {
    const card = buildBriefCard({
      id: 9,
      title: 'Stocks',
      // Le corps dérivé contient les mêmes valeurs ; c'est la colonne JSONB
      // qui fait foi, et la note est rendue séparément.
      body: 'Objectif : Vérifier les stocks\nQuoi faire : Compter les palettes',
      sections: {
        objective: 'Vérifier les stocks',
        action: 'Compter les palettes',
        timing: 'Avant 9 h',
        audience: 'Entrepôt',
        expected: 'Envoyer le tableau',
        note: 'Prévenir si écart > 2 %',
      },
      priority: 'urgent',
      expiresAt: '2026-10-22T00:00:00.000Z',
      now: '2026-10-23T00:00:00.000Z',
      publishedAt: null,
      publishedBy: null,
      acked: false,
      ackedAt: null,
      targetCount: 1,
    });

    expect(card.objective).toBe('Vérifier les stocks');
    expect(card.action).toBe('Compter les palettes');
    expect(card.timing).toBe('Avant 9 h');
    expect(card.audience).toBe('Entrepôt');
    expect(card.expected).toBe('Envoyer le tableau');
    expect(card.note).toBe('Prévenir si écart > 2 %');
    expect(card.priority).toBe('urgent');
    expect(card.expired).toBe(true);
    expect(card.sections.note).toBe('Prévenir si écart > 2 %');
  });

  it('traite un paragraphe libre legacy comme une note, pas comme un second corps', () => {
    const card = buildBriefCard({
      id: 10,
      title: 'Relances',
      body: 'Objectif : Relancer les devis\nQuoi faire : Appeler avant 10 h\n\nMerci de me dire si un client bloque.',
      publishedAt: null,
      publishedBy: null,
      acked: false,
      ackedAt: null,
      targetCount: 1,
    });
    expect(card.action).toBe('Appeler avant 10 h');
    expect(card.note).toBe('Merci de me dire si un client bloque.');
  });
});

/* ------------------------------------------------------------------ *
 * 2. Les KPI personnels du jour
 * ------------------------------------------------------------------ */

describe('E1.1 — KPI personnels du jour', () => {
  it('affiche les cinq chiffres DU LECTEUR', () => {
    const html = renderToStaticMarkup(React.createElement(PersonalKpiTiles, { kpis: KPI }));

    expect(html).toContain('Mes chiffres du jour');
    expect(html).toContain('Appels');
    expect(html).toContain('Décrochés');
    expect(html).toContain('RDV');
    expect(html).toContain('Conversion');
    expect(html).toContain('Relances dues');
    expect(html).toContain('12');
    expect(html).toContain('25 %');
    expect(html).toContain('data-testid="kpi-dueFollowUps"');
  });

  it('dit plainly qu\'il n\'y a pas encore d\'activité', () => {
    const html = renderToStaticMarkup(
      React.createElement(PersonalKpiTiles, {
        kpis: { ...KPI, calls: 0, connected: 0, rdv: 0, conversionRate: 0 },
      }),
    );
    expect(html).toContain(shown('Pas encore d\'appel aujourd\'hui'));
    expect(html).toContain('data-testid="today-kpis-empty"');
  });

  it('ne montre aucun chiffre tant que le serveur n\'a pas répondu', () => {
    const html = renderToStaticMarkup(React.createElement(PersonalKpiTiles, { kpis: null }));
    expect(html).toContain('Chargement de vos chiffres');
    expect(html).toContain('—');
  });
});

/* ------------------------------------------------------------------ *
 * 3. Les prochaines actions
 * ------------------------------------------------------------------ */

describe('E1.1 — prochaines actions', () => {
  it('renseigne les compteurs DU SERVEUR et le lien correspondant', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(NextActionsPanel as any, {
          dueFollowUps: 4,
          pendingBriefs: 1,
          queueCount: 9,
          portfolio: 27,
        }),
      ),
    );

    expect(html).toContain('Relances dues');
    expect(html).toContain('Briefs à lire');
    expect(html).toContain('Fiches dans la file');
    expect(html).toContain('Mes prospects');
    expect(html).toContain('href="/followups"');
    expect(html).toContain('href="/contacts"');
    // Les ancres internes sont résolues par le routeur : on vérifie la cible
    // déclarée, pas sa sérialisation.
    expect(html).toContain('data-testid="next-action-briefs"');
    expect(html).toContain('data-testid="next-action-queue"');
  });

  it('dit qu\'il n\'y a rien à faire quand tout est à zéro', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(NextActionsPanel as any, {
          dueFollowUps: 0,
          pendingBriefs: 0,
          queueCount: 0,
          portfolio: 12,
        }),
      ),
    );
    expect(html).toContain(shown('Rien à faire pour l\'instant'));
    expect(html).toContain('data-testid="today-next-actions-empty"');
  });
});

/* ------------------------------------------------------------------ *
 * 4. Les briefs en cartes
 * ------------------------------------------------------------------ */

describe('E1.1 — brief rendu en carte', () => {
  it('affiche les rubriques structurées et le lien profond', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(BriefCardView as any, { brief: BRIEF, onAck: () => undefined }),
      ),
    );

    expect(html).toContain('Objectif');
    expect(html).toContain('Semaine pro DE 1792432800181');
    expect(html).toContain('Quoi faire');
    expect(html).toContain('Script allemand en priorité.');
    expect(html).toContain('Quand');
    expect(html).toContain('Avant 11 h, chaque jour.');
    expect(html).toContain('Qui');
    expect(html).toContain(shown("L'équipe"));
    expect(html).toContain('Action attendue');
    expect(html).toContain('Accusé de lecture');
    expect(html).toContain('Pas encore lu');
    expect(html).toContain('href="/today?brief=42"');
    expect(html).toContain('Ouvrir le brief');
  });

  it('affiche priorité, expiration et note — sans jamais rendre le corps brut', () => {
    const structured: AgentBriefCard = {
      ...BRIEF,
      id: 43,
      title: 'Brief structuré',
      objective: 'Contrôler les stocks',
      action: 'Compter les palettes du dépôt',
      timing: 'Avant 9 h',
      audience: 'Entrepôt',
      expected: 'Envoyer le tableau',
      note: 'Prévenir si écart supérieur à 2 %.',
      sections: {
        objective: 'Contrôler les stocks',
        action: 'Compter les palettes du dépôt',
        timing: 'Avant 9 h',
        audience: 'Entrepôt',
        expected: 'Envoyer le tableau',
        note: 'Prévenir si écart supérieur à 2 %.',
      },
      priority: 'urgent',
      expiresAt: '2026-10-20T08:00:00.000Z',
      expired: true,
      // Le corps contient TOUT le brief : s'il était rendu, chaque phrase
      // apparaîtrait une seconde fois sous les rubriques.
      body: [
        'Objectif : Contrôler les stocks',
        'Quoi faire : Compter les palettes du dépôt',
        'Quand : Avant 9 h',
        'Qui : Entrepôt',
        'Action attendue : Envoyer le tableau',
        '',
        'Prévenir si écart supérieur à 2 %.',
      ].join('\n'),
    };

    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(BriefCardView as any, { brief: structured, onAck: () => undefined }),
      ),
    );

    expect(html).toContain('Urgent');
    expect(html).toContain('Expiré');
    expect(html).toContain('Note complémentaire');
    expect(html).toContain('Prévenir si écart supérieur à 2 %.');
    expect(html).toContain('data-testid="brief-note"');
    expect(html).toContain('data-expired="true"');
    // Le corps brut n'est pas rendu : chaque rubrique n'apparaît qu'une fois.
    expect(html).not.toContain('Objectif : Contrôler les stocks');
    expect(html.match(/Compter les palettes du dépôt/g)).toHaveLength(1);
  });

  it('n\'invente pas de consigne : « Non précisé » plutôt qu\'une phrase', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(BriefCardView as any, {
          brief: { ...BRIEF, action: null, timing: null },
          onAck: () => undefined,
        }),
      ),
    );
    expect(html).toContain('Non précisé');
  });

  it('affiche l\'accusé de lecture quand le brief est lu', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(BriefCardView as any, {
          brief: { ...BRIEF, acked: true, ackedAt: '2026-10-21T09:30:00.000Z' },
          onAck: () => undefined,
        }),
      ),
    );
    expect(html).toContain('Lu le');
    expect(html).toContain('Brief acquitté');
    expect(html).toContain('data-acked="true"');
  });

  it('classe les briefs non lus devant les briefs acquittés', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(BriefsSection as any, {
          briefs: [
            { ...BRIEF, id: 1, acked: true },
            { ...BRIEF, id: 2, acked: false },
          ],
          onAck: () => undefined,
        }),
      ),
    );
    expect(html.indexOf('data-testid="brief-card-2"')).toBeLessThan(
      html.indexOf('data-testid="brief-card-1"'),
    );
  });

  it('dit plainly qu\'il n\'y a pas de brief', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(BriefsSection as any, { briefs: [] }),
      ),
    );
    expect(html).toContain(shown('Aucun brief pour le moment'));
    expect(html).toContain('data-testid="today-briefs-empty"');
  });
});

/* ------------------------------------------------------------------ *
 * 5. Raccourcis phoning / formation
 * ------------------------------------------------------------------ */

describe('E1.1 — raccourcis', () => {
  it('ouvre le cockpit de phoning, l’académie et les revues d’appels', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(ShortcutsRow as any, {}),
      ),
    );
    expect(html).toContain('href="/phoning"');
    // V2 lot 2 : la formation mène à l'académie ; les revues d'appels
    // restent accessibles, mais plus par l'entrée « Formation ».
    expect(html).toContain('href="/training"');
    expect(html).toContain('href="/coaching"');
    // `/terrain` n'a pas d'entrée de menu : il reste joignable depuis l'accueil.
    expect(html).toContain('href="/terrain"');
    expect(html).toContain('Aller au poste d’appel');
    expect(html).toContain(shown('Ma formation'));
    expect(html).toContain(shown('Revues d’appels'));
  });
});

/* ------------------------------------------------------------------ *
 * 6. Séparation des espaces par rôle
 * ------------------------------------------------------------------ */

describe('E1.1 — espaces distincts par rôle', () => {
  it('le dashboard n\'est plus un écran : chaque rôle a une destination', () => {
    expect(homeRedirectForRole('admin')).toBe('/admin/pilotage?tab=synthese');
    expect(homeRedirectForRole('agent')).toBe('/today');
    expect(homeRedirectForRole('manager')).toBe('/manager');
    expect(homeRedirectForRole(null)).toBe('/today');
  });

  it('un agent qui ouvre `/` ne voit aucun bloc d\'administration', () => {
    authState.role = 'agent';
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/'] },
        React.createElement(DashboardPage as any, {}),
      ),
    );

    // `<Navigate>` ne rend aucun balisage : l'écran du dashboard n'existe
    // plus, donc aucun de ses blocs ne peut fuiter.
    expect(html).not.toContain('Performance par démarcheur');
    expect(html).not.toContain('Pilotage par origine');
    expect(html).not.toContain('Entonnoir de vente');
    expect(html).not.toContain('Activité récente');
    expect(AGENT_HOME_PATH).toBe('/today');
  });

  it('l\'accueil de l\'agent et l\'accueil de l\'admin ne se confondent pas', () => {
    expect(AGENT_HOME_PATH).toBe('/today');
    // Un seul accueil admin : le Pilotage. `/` n'est qu'une redirection.
    expect(ADMIN_HOME_PATH).toBe('/admin/pilotage');
    expect(BRIEF_LINK_PARAM).toBe('brief');
  });

  it('les routes déclarent bien les deux accueils', () => {
    const paths = agentRoutes.map((route) => route.path);
    expect(paths).toContain('/');
    expect(paths).toContain('/today');
  });

  it('un admin n\'est pas renvoyé hors de ses écrans par la navigation agent', () => {
    // La matrice de navigation reste la source unique : un admin n'a aucune
    // entrée agent, un agent aucune entrée admin.
    const paths = agentRoutes.map((route) => route.path);
    expect(paths.some((path) => path.startsWith('/admin'))).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * 7. Hiérarchie « une priorité, un bouton »
 * ------------------------------------------------------------------ */

const TODAY_DATA: AgentTodayViewProps['data'] = {
  items: [
    { kind: 'rdv', contactId: 11, businessName: 'RDV SA', city: 'Lausanne', phone: '+41', priority: 95, label: 'RDV visio · 14:00', ageDays: null, link: '/contacts/11' },
    { kind: 'relance', contactId: 12, businessName: 'Rappel SA', city: 'Genève', phone: '+41', priority: 90, label: 'Rappeler', ageDays: 2, link: '/contacts/12' },
    { kind: 'lead', contactId: 13, businessName: 'Fiche SA', city: 'Berne', phone: '+41', priority: 50, label: 'Sans site · joignable', ageDays: null, link: '/contacts/13' },
    { kind: 'devis', contactId: 14, businessName: 'Devis SA', city: 'Fribourg', phone: '+41', priority: 60, label: 'Devis sans réponse', ageDays: 6, link: '/contacts/14' },
  ],
  done: { calls: 3, rdv: 1 },
  followUps: { definition: 'test', total: 4, overdue: 2, today: 2 },
  remaining: 4,
  generatedAt: '2026-11-07T08:00:00.000Z',
};

const TODAY_SUMMARY: PersonalKpiSummary = {
  user: { id: 1, name: 'Alice Martin', email: 'alice@test.ch', role: 'agent', teamId: null },
  presence: { status: 'online', note: null, since: null, updatedAt: null },
  kpis: {
    today: { ...KPI, dueFollowUps: 4 },
    week: { ...KPI, period: 'week' },
    month: { ...KPI, period: 'month' },
  },
} as PersonalKpiSummary;

const INCOMPLETE_TRAINING = {
  status: { canCall: false, modules: { total: 2, completed: 0 } },
  modules: [],
} as unknown as TrainingCatalog;

const view = (props: Partial<AgentTodayViewProps> = {}) =>
  renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(
        ToastProvider,
        null,
        React.createElement(AgentTodayView, {
          data: TODAY_DATA,
          summary: TODAY_SUMMARY,
          briefs: [],
          pendingBriefs: 1,
          training: INCOMPLETE_TRAINING,
          v2Certified: false,
          presence: 'online',
          error: null,
          deepLinkId: null,
          onChangePresence: () => undefined,
          onAckBrief: () => undefined,
          ...props,
        } as AgentTodayViewProps),
      ),
    ),
  );

describe('Aujourd’hui — une priorité, un bouton, le reste derrière', () => {
  it('met la carte priorité avant la liste et les chiffres', () => {
    const html = view();
    const priority = html.indexOf('data-testid="today-session"');
    const actions = html.indexOf('data-testid="today-priorities"');
    const kpis = html.indexOf('data-testid="today-kpis-details"');

    expect(priority).toBeGreaterThanOrEqual(0);
    expect(actions).toBeGreaterThan(priority);
    expect(kpis).toBeGreaterThan(actions);
    expect(html).toContain('Ta priorité aujourd’hui');
    expect(html).toContain('4 rappels dus aujourd’hui');
    expect(html).toContain('Dont 2 en retard');
  });

  it('n’expose qu’un CTA « Appeler maintenant » dans la carte priorité', () => {
    const html = view();

    expect(html.match(/data-testid="today-priority-call"/g)).toHaveLength(1);
    expect(html).toContain('Appeler maintenant');
    expect(html).toContain('href="/phoning"');
    // Le secondaire ouvre la liste filtrée sur les fiches du jour.
    expect(html).toContain('Voir ma liste');
    expect(html).toContain('href="/contacts?assignedTo=me&amp;dueToday=today"');
  });

  it('ne montre la formation que tant qu’elle bloque les appels', () => {
    const incomplete = view();
    expect(incomplete).toContain('data-testid="today-training"');
    expect(incomplete).toContain('Termine ta formation initiale');
    expect(incomplete).toContain('data-testid="session-training-cta"');
    expect(incomplete).toContain('href="/training"');
    expect(incomplete).toContain('Continuer');

    const certified = view({ v2Certified: true });
    expect(certified).not.toContain('data-testid="today-training"');
    expect(certified).not.toContain('data-testid="n1-progress"');
  });

  it('replie les chiffres par défaut', () => {
    const html = view();
    expect(html).toMatch(/data-testid="today-kpis-details"/);
    // Un <details> ouvert porterait l’attribut `open` : les chiffres ne doivent
    // pas concurrencer la priorité au premier regard.
    expect(html).not.toMatch(/data-testid="today-kpis-details"[^>]*\bopen\b/);
  });

  it('limite la liste visible à trois fiches et cache le reste derrière « Voir les N »', () => {
    const html = view();

    expect(html.match(/data-testid="priority-call-/g)).toHaveLength(3);
    expect(html).toContain('À rappeler aujourd’hui');
    expect(html).toContain('Voir les 4');
    expect(html).toContain('data-testid="today-queue-details"');
    // La quatrième fiche n’est pas une priorité visible.
    expect(html).not.toContain('data-testid="priority-devis-14"');
  });

  it('dit clairement qu’aucun rappel n’est en retard, avec une action', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(TodayPriorityCard, { dueTotal: 0, dueOverdue: 0 }),
      ),
    );

    expect(html).toContain('Aucun rappel en retard');
    expect(html).toContain('data-testid="today-priority-call"');
  });

  it('affiche la carte formation autonome avec sa progression', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(TrainingNudge, { training: INCOMPLETE_TRAINING }),
      ),
    );

    expect(html).toContain('Termine ta formation initiale');
    expect(html).toContain('0/2 modules terminés');
    expect(html).toContain('data-testid="n1-progress"');
    expect(html).toContain('Prochaine étape :');
  });
});
