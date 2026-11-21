import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MIN_SEARCH_LENGTH,
  RESULTS_PER_CATEGORY,
  SEARCH_DEBOUNCE_MS,
  buildContactItems,
  buildDealItems,
  buildOfferItems,
  buildPageItems,
  buildScriptItems,
  createDebouncedTask,
  filterItems,
  groupItems,
  isEditableTarget,
  isPaletteShortcut,
  matchesQuery,
  nextActiveIndex,
  optionId,
  searchPlanForRole,
  shouldOpenPaletteOnSlash,
  shouldSearch,
  type PaletteItem,
} from '../../src/components/search/search-model';

/**
 * VAGUE 3 — RECHERCHE GLOBALE ⌘K.
 *
 * Le harnais Vitest du projet n'ouvre pas de navigateur. Les décisions qui
 * doivent être vraies partout (raccourcis, permissions, filtrage, debounce,
 * navigation clavier) sont donc extraites dans `search-model.ts` et testées
 * ici sans DOM ; le rendu et l'intégration Header/Layout sont verrouillés dans
 * `tests/regression/command-palette.test.ts`.
 */

const contact = (overrides: Record<string, unknown> = {}) => ({
  id: 7,
  businessName: 'Acme Conseil',
  contactName: 'Jean Dupont',
  city: 'Genève',
  phone: '+41 22 123 45 67',
  ...overrides,
});

describe('⌘K — raccourcis clavier', () => {
  it('accepte ⌘K et Ctrl+K, refuse une frappe nue ou Alt+K', () => {
    expect(isPaletteShortcut({ key: 'k', metaKey: true })).toBe(true);
    expect(isPaletteShortcut({ key: 'K', metaKey: true })).toBe(true);
    expect(isPaletteShortcut({ key: 'k', ctrlKey: true })).toBe(true);
    expect(isPaletteShortcut({ key: 'k' })).toBe(false);
    expect(isPaletteShortcut({ key: 'k', altKey: true, metaKey: true })).toBe(false);
    expect(isPaletteShortcut({ key: 'j', metaKey: true })).toBe(false);
  });

  it('« / » n’ouvre pas la palette depuis un champ de saisie', () => {
    const body = { tagName: 'BODY' } as unknown as EventTarget;
    const input = { tagName: 'INPUT' } as unknown as EventTarget;
    const textarea = { tagName: 'TEXTAREA' } as unknown as EventTarget;
    const select = { tagName: 'SELECT' } as unknown as EventTarget;
    const editable = { tagName: 'DIV', isContentEditable: true } as unknown as EventTarget;

    expect(shouldOpenPaletteOnSlash({ key: '/', target: body })).toBe(true);
    expect(shouldOpenPaletteOnSlash({ key: '/', target: input })).toBe(false);
    expect(shouldOpenPaletteOnSlash({ key: '/', target: textarea })).toBe(false);
    expect(shouldOpenPaletteOnSlash({ key: '/', target: select })).toBe(false);
    expect(shouldOpenPaletteOnSlash({ key: '/', target: editable })).toBe(false);
    expect(shouldOpenPaletteOnSlash({ key: '/', ctrlKey: true, target: body })).toBe(false);
    expect(shouldOpenPaletteOnSlash({ key: '/', metaKey: true, target: body })).toBe(false);
  });

  it('reconnaît les cibles éditables, y compris contenteditable', () => {
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget({ tagName: 'input' } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'BUTTON' } as unknown as EventTarget)).toBe(false);
  });
});

describe('⌘K — debounce des requêtes', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('250 ms, et seule la dernière frappe part', () => {
    vi.useFakeTimers();
    const task = createDebouncedTask<string>();
    const run = vi.fn();

    task.schedule('ac', run);
    vi.advanceTimersByTime(200);
    task.schedule('acme', run);
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS - 1);

    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('acme');
    expect(SEARCH_DEBOUNCE_MS).toBe(250);
  });

  it('annuler empêche la requête (fermeture, requête remplacée)', () => {
    vi.useFakeTimers();
    const task = createDebouncedTask<string>();
    const run = vi.fn();

    task.schedule('acme', run);
    task.cancel();
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS + 50);

    expect(run).not.toHaveBeenCalled();
  });

  it('aucune requête sous deux caractères utiles', () => {
    expect(shouldSearch('')).toBe(false);
    expect(shouldSearch(' a ')).toBe(false);
    expect(shouldSearch('é')).toBe(false);
    expect(shouldSearch('ab')).toBe(true);
    expect(shouldSearch(' ac ')).toBe(true);
    expect(MIN_SEARCH_LENGTH).toBe(2);
  });
});

describe('⌘K — pages du rôle courant (NAV_MATRIX)', () => {
  it('un agent ne voit que ses pages, jamais l’administration', () => {
    const agent = buildPageItems('agent');
    const targets = agent.map((item) => item.to);

    expect(targets).toEqual(
      expect.arrayContaining(['/today', '/phoning', '/contacts', '/affaires', '/training', '/chat']),
    );
    expect(agent.map((item) => item.title)).toEqual(
      expect.arrayContaining(['Ma journée', 'Prospection', 'Mes prospects', 'Ventes', 'Formation', 'Messagerie']),
    );
    expect(targets.some((to) => to.startsWith('/admin'))).toBe(false);
    expect(targets).not.toContain('/users');
    expect(targets).not.toContain('/import');
  });

  it('un admin ne voit pas les actions agent', () => {
    const admin = buildPageItems('admin');
    const targets = admin.map((item) => item.to);

    expect(targets).toEqual(
      expect.arrayContaining(['/admin/pilotage', '/admin/live', '/admin/conformite', '/users', '/admin/scripts', '/admin/catalogue']),
    );
    expect(targets).not.toContain('/phoning');
    expect(targets).not.toContain('/training');
    expect(targets).not.toContain('/followups');
    expect(admin.every((item) => item.category === 'page')).toBe(true);
  });

  it('un manager reste dans son périmètre', () => {
    expect(buildPageItems('manager').map((item) => item.to)).toEqual([
      '/today',
      '/phoning',
      '/contacts',
      '/affaires',
      '/manager',
      '/chat',
    ]);
    expect(buildPageItems(null)).toEqual([]);
  });

  it('les sources de données sont elles aussi limitées par rôle', () => {
    expect(searchPlanForRole('manager')).toEqual(['manager-contacts']);
    expect(searchPlanForRole('agent')).toEqual(['contacts', 'deals', 'offers']);
    expect(searchPlanForRole('admin')).toEqual(['contacts', 'deals', 'offers', 'scripts']);
    expect(searchPlanForRole(null)).toEqual([]);
    // Un agent ne peut pas déclencher la lecture des argumentaires admin.
    expect(searchPlanForRole('agent')).not.toContain('scripts');
  });
});

describe('⌘K — filtrage et présentation', () => {
  it('ignore accents et casse, et exige tous les mots', () => {
    expect(matchesQuery(['Genève'], 'geneve')).toBe(true);
    expect(matchesQuery(['Cœur de Ville'], 'coeur')).toBe(true);
    expect(matchesQuery(['Acme', 'Lyon'], 'lyon acme')).toBe(true);
    expect(matchesQuery(['Acme', 'Lyon'], 'acme paris')).toBe(false);
    expect(matchesQuery(['+41 22 123 45 67'], '22 123')).toBe(true);
  });

  it('plafonne à cinq résultats par catégorie', () => {
    const items: PaletteItem[] = Array.from({ length: 8 }, (_, index) => ({
      id: `contact:${index}`,
      category: 'contact',
      title: `Prospect ${index}`,
      to: `/contacts/${index}`,
      keywords: 'prospect',
    }));

    expect(filterItems(items, 'prospect')).toHaveLength(RESULTS_PER_CATEGORY);
    expect(RESULTS_PER_CATEGORY).toBe(5);

    const groups = groupItems(items, 'prospect');
    expect(groups).toHaveLength(1);
    expect(groups[0].items).toHaveLength(5);
  });

  it('groupe dans l’ordre et omet les catégories vides', () => {
    const groups = groupItems(
      [
        ...buildPageItems('agent').slice(0, 1),
        ...buildContactItems([contact()]),
        ...buildDealItems([{ id: 3, contactName: 'Acme Conseil', amount: 1200, status: 'signe' }]),
      ],
      '',
    );

    expect(groups.map((group) => group.category)).toEqual(['page', 'contact', 'deal']);
    expect(groups.map((group) => group.label)).toEqual(['Pages', 'Prospects', 'Ventes']);
  });

  it('prospects : nom, ville et téléphone, route de la fiche', () => {
    const [item] = buildContactItems([contact()]);

    expect(item.title).toBe('Acme Conseil');
    expect(item.detail).toContain('Jean Dupont');
    expect(item.detail).toContain('Genève');
    expect(item.detail).toContain('+41 22 123 45 67');
    expect(item.to).toBe('/contacts/7');
    expect(matchesQuery([item.title, item.detail, item.keywords], 'geneve')).toBe(true);

    expect(buildContactItems([contact({ businessName: null })])[0].title).toBe('Jean Dupont');
    expect(buildContactItems([contact({ businessName: null, contactName: null })])[0].title).toBe(
      'Prospect sans nom',
    );
  });

  it('ventes : contact en titre, montant et état en second', () => {
    const [deal] = buildDealItems([
      { id: 12, contactName: 'Acme Conseil', contactCity: 'Lyon', amount: 1234.5, status: 'signe' },
    ]);

    expect(deal.title).toBe('Acme Conseil');
    expect(deal.detail).toMatch(/1\s234,50\s€/);
    expect(deal.detail).toContain('Vente signée');
    expect(deal.detail).toContain('Lyon');
    expect(deal.to).toBe('/affaires');
    expect(matchesQuery([deal.title, deal.keywords], 'acme')).toBe(true);
    expect(matchesQuery([deal.detail, deal.keywords], '1234')).toBe(true);

    const empty = buildDealItems([{ id: 13, contactName: null, amount: null }])[0];
    expect(empty.title).toBe('Vente sans contact');
    expect(empty.detail).toContain('Montant non renseigné');
  });

  it('offres : active/inactive, prix et destination selon le rôle', () => {
    const offers = [
      { id: 1, name: 'Audit SEO', description: 'Analyse technique', unitPrice: 500, currency: 'EUR', active: true },
      { id: 2, name: 'Refonte', description: null, unitPrice: 2000, currency: 'EUR', active: false },
    ];

    expect(buildOfferItems(offers, 'admin')[0].to).toBe('/admin/catalogue');
    expect(buildOfferItems(offers, 'agent')[0].to).toBe('/affaires');
    expect(buildOfferItems(offers, 'manager')[0].to).toBe('/manager');
    expect(buildOfferItems(offers, 'admin')[0].detail).toContain('500,00');
    expect(buildOfferItems(offers, 'admin')[1].detail).toContain('Inactive');
    expect(buildOfferItems(offers, 'admin')[0].keywords).toContain('Analyse technique');
  });

  it('argumentaires : titre, type, langue et corps indexés', () => {
    const [script] = buildScriptItems([
      {
        id: 9,
        title: 'Ouvrir sans pitch',
        body: 'Bonjour, je vous appelle au sujet de votre site.',
        kind: 'appel',
        language: 'fr',
        active: true,
        stage: null,
        objection: null,
      },
    ]);

    expect(script.title).toBe('Ouvrir sans pitch');
    expect(script.detail).toContain('Ouverture');
    expect(script.detail).toContain('FR');
    expect(script.to).toBe('/admin/scripts');
    expect(matchesQuery([script.keywords], 'site')).toBe(true);
  });

  it('les identifiants d’option sont valides partout (aria-activedescendant)', () => {
    expect(optionId({ id: 'page:agent-today' })).toBe('command-palette-option-page-agent-today');
    expect(optionId({ id: 'contact:42' })).toBe('command-palette-option-contact-42');
    expect(optionId({ id: 'deal:1/chute' })).not.toContain('/');
  });
});

describe('⌘K — navigation clavier', () => {
  it('↑/↓ bouclent aux extrémités', () => {
    expect(nextActiveIndex(0, 1, 3)).toBe(1);
    expect(nextActiveIndex(2, 1, 3)).toBe(0);
    expect(nextActiveIndex(0, -1, 3)).toBe(2);
    expect(nextActiveIndex(0, 1, 0)).toBe(0);
    expect(nextActiveIndex(4, -1, 3)).toBe(0);
  });
});
