import { describe, expect, it, vi } from 'vitest';
import {
  AFFAIRES_FETCH_PAGE_SIZE,
  AFFAIRES_MAX_FETCH,
  AFFAIRES_PAGE_SIZE,
  affaireDayKey,
  affaireOwnerLabel,
  affaireStage,
  affairesEmptyMessage,
  affairesMoveErrorMessage,
  countActiveAffaireFilters,
  dealAmountLabel,
  effectiveAffaireRange,
  fetchAllAffaires,
  filterAffaires,
  formatDealAmount,
  groupAffairesByStage,
  nextVenteStage,
  paginateAffaires,
  reopenVenteStage,
  sortAffaires,
  statsParamsForPeriod,
  ventesStageTotals,
  type Affaire,
} from '../../src/pages/AffairesPage';
import { ApiError } from '../../src/lib/api';

/**
 * VAGUE 2 — CONTRATS PURS DE L'ÉCRAN AFFAIRES.
 *
 * L'écran unifie l'ancien kanban d'étapes et le module deals : montants,
 * filtres, tri, pagination et messages d'échec sont testés ici, sans DOM.
 */

function localIso(year: number, monthIndex: number, day: number, hours = 10): string {
  return new Date(year, monthIndex, day, hours).toISOString();
}

const deals: Affaire[] = [
  {
    id: 1,
    contactId: 10,
    amount: 1200.5,
    siteType: 'vitrine_simple',
    status: 'signe',
    // Le prospect est encore en proposition : le statut terminal de la vente
    // doit gagner sur l'étape ouverte.
    contactStage: 'proposition_envoyee',
    assignedTo: 7,
    createdAt: localIso(2026, 9, 2),
    signedAt: localIso(2026, 9, 8),
    contactName: 'Boulangerie Léman',
    contactCity: 'Genève',
  },
  {
    id: 2,
    contactId: 11,
    amount: 300,
    siteType: 'ecommerce',
    status: 'en_cours',
    contactStage: 'contacte',
    assignedTo: null,
    createdAt: localIso(2026, 8, 20),
    signedAt: null,
    contactName: 'Studio Martin',
    contactCity: 'Lausanne',
  },
  {
    id: 3,
    contactId: 12,
    amount: null,
    siteType: 'sur_mesure',
    status: 'perdu',
    contactStage: 'rdv_programme',
    assignedTo: 9,
    createdAt: localIso(2026, 9, 15),
    signedAt: null,
    contactName: 'Garage Perrin',
    contactCity: 'Nyon',
  },
];

const allFilters = { search: '', stage: '', owner: '', from: '', to: '' };

describe('affaires — montants', () => {
  it('formate en euros avec DEUX décimales', () => {
    const normalize = (value: string) => value.replace(/\u202f|\u00a0/g, ' ');
    expect(normalize(formatDealAmount(1234.5))).toBe('1 234,50 €');
    expect(normalize(formatDealAmount(0))).toBe('0,00 €');
    expect(normalize(formatDealAmount(99))).toBe('99,00 €');
    expect(normalize(dealAmountLabel(1200.5))).toBe('1 200,50 €');
    // Un montant absent n'est pas un zéro : la cellule doit le dire.
    expect(dealAmountLabel(null)).toBe('—');
    expect(dealAmountLabel(undefined)).toBe('—');
  });

  it('nomme le propriétaire sans inventer un nom', () => {
    expect(affaireOwnerLabel(null, [])).toBe('Non attribuée');
    expect(affaireOwnerLabel(7, [{ id: 7, name: 'Alice' }])).toBe('Alice');
    expect(affaireOwnerLabel(99, [{ id: 7, name: 'Alice' }])).toBe('Commercial #99');
  });
});

describe('affaires — filtres', () => {
  it('cherche sans tenir compte des accents, de la casse ou de l’ordre', () => {
    expect(filterAffaires(deals, { ...allFilters, search: 'leman' }).map((d) => d.id)).toEqual([1]);
    expect(filterAffaires(deals, { ...allFilters, search: 'LÉMAN' }).map((d) => d.id)).toEqual([1]);
    expect(filterAffaires(deals, { ...allFilters, search: 'genève' }).map((d) => d.id)).toEqual([1]);
    expect(filterAffaires(deals, { ...allFilters, search: 'studio lausanne' }).map((d) => d.id)).toEqual([2]);
    expect(filterAffaires(deals, { ...allFilters, search: '#3' }).map((d) => d.id)).toEqual([3]);
  });

  it('filtre par étape réelle, propriétaire et « non attribuées »', () => {
    // L'étape de la vente suit `contacts.stage` tant que la vente est ouverte ;
    // un statut terminal (signée/perdue) la remplace.
    expect(affaireStage(deals[0])).toBe('signe');
    expect(affaireStage(deals[1])).toBe('contacte');
    expect(affaireStage(deals[2])).toBe('perdu');
    expect(filterAffaires(deals, { ...allFilters, stage: 'contacte' }).map((d) => d.id)).toEqual([2]);
    expect(filterAffaires(deals, { ...allFilters, stage: 'signe' }).map((d) => d.id)).toEqual([1]);
    expect(filterAffaires(deals, { ...allFilters, owner: '7' }).map((d) => d.id)).toEqual([1]);
    expect(filterAffaires(deals, { ...allFilters, owner: 'none' }).map((d) => d.id)).toEqual([2]);
  });

  it('retombe sur « Identifié » si l’étape du prospect est inconnue ou terminale', () => {
    expect(affaireStage({ ...deals[1], contactStage: null })).toBe('identifie');
    expect(affaireStage({ ...deals[1], contactStage: 'code_inconnu' })).toBe('identifie');
    // Une étape terminale sur une vente encore ouverte ne doit pas la faire
    // passer pour signée/perdue : le statut de la vente fait foi.
    expect(affaireStage({ ...deals[1], contactStage: 'signe' })).toBe('identifie');
  });

  it('avance d’une étape et rouvre sans inventer une étape plus avancée', () => {
    expect(nextVenteStage('identifie')).toBe('contacte');
    expect(nextVenteStage('proposition_envoyee')).toBe('signe');
    expect(nextVenteStage('perdu')).toBeNull();
    expect(reopenVenteStage(deals[0])).toBe('proposition_envoyee');
    expect(reopenVenteStage({ ...deals[0], contactStage: null })).toBe('identifie');
  });

  it('compare la période en JOUR LOCAL, bornes incluses', () => {
    expect(affaireDayKey(deals[0].createdAt)).toBe('2026-10-02');
    expect(
      filterAffaires(deals, { ...allFilters, from: '2026-10-01', to: '2026-10-02' }).map((d) => d.id),
    ).toEqual([1]);
    expect(
      filterAffaires(deals, { ...allFilters, from: '2026-10-03', to: '2026-10-31' }).map((d) => d.id),
    ).toEqual([3]);
    // Une affaire sans date de création ne peut pas satisfaire une période.
    expect(
      filterAffaires([{ ...deals[0], createdAt: null }], { ...allFilters, from: '2026-10-01' }),
    ).toEqual([]);
  });

  it('la période n’est pas un « filtre à réinitialiser »', () => {
    // « Ce mois » est actif par défaut : compter la période affichait un
    // bouton « Réinitialiser » sans effet et un message « aucun résultat »
    // alors que le portefeuille était simplement vide.
    expect(
      countActiveAffaireFilters({ search: '', stage: '', owner: '', from: '2026-10-01', to: '2026-10-31' }),
    ).toBe(0);
    expect(
      countActiveAffaireFilters({ search: 'leman', stage: 'signe', owner: 'none', from: '', to: '' }),
    ).toBe(3);

    expect(affairesEmptyMessage(0, false)).toContain('Aucune vente pour le moment');
    expect(affairesEmptyMessage(0, true)).toContain('sur cette période');
    expect(affairesEmptyMessage(2, true)).toContain('ne correspond aux filtres');
  });

  it('la fenêtre de période est celle du sélecteur, jamais un mois implicite', () => {
    const now = new Date(2026, 9, 24, 12);
    expect(effectiveAffaireRange('all', { from: '', to: '' }, now)).toEqual({ from: '', to: '' });
    expect(effectiveAffaireRange('7d', { from: '', to: '' }, now)).toEqual({
      from: '2026-10-18',
      to: '2026-10-24',
    });
    expect(effectiveAffaireRange('custom', { from: '2026-01-01', to: '2026-02-01' }, now)).toEqual({
      from: '2026-01-01',
      to: '2026-02-01',
    });
    // Les statistiques reçoivent des bornes explicites, y compris pour « Tout ».
    expect(statsParamsForPeriod('7d', { from: '', to: '' }, now)).toEqual({
      from: '2026-10-18',
      to: '2026-10-24',
    });
    expect(statsParamsForPeriod('all', { from: '', to: '' }, now)).toEqual({
      from: '1970-01-01',
      to: '2026-10-24',
    });
  });
});

describe('affaires — tri et pagination', () => {
  it('trie par montant croissant/décroissant, montants absents EN FIN', () => {
    expect(sortAffaires(deals, 'amount', 'asc').map((d) => d.id)).toEqual([2, 1, 3]);
    expect(sortAffaires(deals, 'amount', 'desc').map((d) => d.id)).toEqual([1, 2, 3]);
  });

  it('trie par date de création et de signature, valeurs absentes en fin', () => {
    expect(sortAffaires(deals, 'createdAt', 'asc').map((d) => d.id)).toEqual([2, 1, 3]);
    expect(sortAffaires(deals, 'createdAt', 'desc').map((d) => d.id)).toEqual([3, 1, 2]);
    expect(sortAffaires(deals, 'signedAt', 'desc').map((d) => d.id)).toEqual([1, 2, 3]);
  });

  it('pagine 20 par défaut et borne la page demandée', () => {
    const many = Array.from({ length: 45 }, (_, index) => ({ ...deals[0], id: index + 1 }));
    const first = paginateAffaires(many, 1);
    expect(first.rows).toHaveLength(AFFAIRES_PAGE_SIZE);
    expect(first.totalPages).toBe(3);
    expect(first.total).toBe(45);
    expect(paginateAffaires(many, 99).page).toBe(3);
    expect(paginateAffaires(many, 0).page).toBe(1);
    expect(paginateAffaires([], 4)).toEqual({ rows: [], page: 1, totalPages: 1, total: 0 });
  });

  it('regroupe par étape réelle et totalise chaque étape', () => {
    const grouped = groupAffairesByStage(deals);
    expect(grouped.contacte.map((d) => d.id)).toEqual([2]);
    expect(grouped.signe.map((d) => d.id)).toEqual([1]);
    expect(grouped.perdu.map((d) => d.id)).toEqual([3]);
    expect(grouped.identifie).toEqual([]);

    const totals = ventesStageTotals(deals);
    expect(totals.signe).toEqual({ count: 1, amount: 1200.5 });
    expect(totals.contacte).toEqual({ count: 1, amount: 300 });
    expect(totals.perdu).toEqual({ count: 1, amount: 0 });
    expect(totals.proposition_envoyee).toEqual({ count: 0, amount: 0 });
  });
});

describe('affaires — échec d’un changement d’étape', () => {
  it('nomme la vente, l’étape visée, la cause et le retour arrière', () => {
    const message = affairesMoveErrorMessage('Boulangerie Léman', 'signe', new ApiError(500, 'boom'));
    expect(message).toContain('Boulangerie Léman');
    expect(message).toContain('Vente signée');
    expect(message).toContain('erreur serveur');
    expect(message).toContain('étape précédente a été restaurée');

    const offline = affairesMoveErrorMessage('Studio Martin', 'perdu', new TypeError('Failed to fetch'));
    expect(offline).toContain('Studio Martin');
    expect(offline).toContain('Vente perdue');
    expect(offline).toContain('connexion au serveur impossible');
  });

  it('traduit le refus métier du droit de conclure', () => {
    const denied = new ApiError(403, 'refusé', { code: 'close_deal_required' });
    expect(affairesMoveErrorMessage('Garage Perrin', 'signe', denied)).toContain(
      'droit de conclure',
    );
  });
});

describe('affaires — chargement de la fenêtre complète', () => {
  function pageOf(count: number, total: number, start = 1) {
    return {
      deals: Array.from({ length: count }, (_, index) => ({ ...deals[0], id: start + index })),
      total,
    };
  }

  it('enchaîne les pages jusqu’au total annoncé', async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(pageOf(AFFAIRES_FETCH_PAGE_SIZE, 150, 1))
      .mockResolvedValueOnce(pageOf(50, 150, 101));

    const result = await fetchAllAffaires(fetchPage);
    expect(result.deals).toHaveLength(150);
    expect(result.total).toBe(150);
    expect(result.truncated).toBe(false);
    expect(fetchPage).toHaveBeenNthCalledWith(1, {
      page: '1',
      limit: String(AFFAIRES_FETCH_PAGE_SIZE),
    });
    expect(fetchPage).toHaveBeenNthCalledWith(2, {
      page: '2',
      limit: String(AFFAIRES_FETCH_PAGE_SIZE),
    });
  });

  it('plafonne et le DIT quand le portefeuille dépasse la fenêtre', async () => {
    const fetchPage = vi.fn(async (params: Record<string, string>) => {
      const page = Number(params.page);
      return pageOf(AFFAIRES_FETCH_PAGE_SIZE, AFFAIRES_MAX_FETCH + 500, (page - 1) * AFFAIRES_FETCH_PAGE_SIZE + 1);
    });

    const result = await fetchAllAffaires(fetchPage);
    expect(result.deals).toHaveLength(AFFAIRES_MAX_FETCH);
    expect(result.truncated).toBe(true);
    expect(result.total).toBe(AFFAIRES_MAX_FETCH + 500);
    expect(fetchPage).toHaveBeenCalledTimes(AFFAIRES_MAX_FETCH / AFFAIRES_FETCH_PAGE_SIZE);
  });

  it('s’arrête sur une page vide au lieu de boucler', async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(pageOf(0, 500))
      .mockResolvedValueOnce(pageOf(0, 500));
    const result = await fetchAllAffaires(fetchPage);
    expect(result.deals).toEqual([]);
    expect(result.truncated).toBe(true);
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });
});
