import { describe, expect, it, vi } from 'vitest';
import {
  IMPORT_FIELD_ALIASES,
  mapExcelRow,
} from '../../server/services/importJobs.js';
import {
  IMPORT_POLL_INTERVAL_MS,
  IMPORT_POLL_MAX_BACKOFF_MS,
  IMPORT_POLL_MAX_CONSECUTIVE_ERRORS,
  IMPORT_POLL_MAX_INTERVAL_MS,
  IMPORT_TEMPLATE_HEADERS,
  IMPORT_TEMPLATE_ROWS,
  buildImportTemplateCsv,
  importPollDelay,
} from '../../src/pages/ImportPage';

// Le service importe `server/db/index.js`, qui REFUSE de démarrer sans
// DATABASE_URL. Ces tests sont purement unitaires (aucune requête) : on
// neutralise le client pour ne pas ouvrir de connexion ni tuer le process.
vi.mock('../../server/db/index.js', () => ({
  db: {},
  dbReady: Promise.resolve(),
  pool: {},
  default: {},
}));

/**
 * MODÈLE CSV & POLLING D'IMPORT — contrats verrouillés.
 *
 * 1. Le modèle téléchargé depuis /import doit s'importer TEL QUEL. Il ne le
 *    faisait pas : « Nom entreprise », « Activité » et « Site web » n'étaient
 *    des alias d'aucun champ reconnu, donc chaque ligne partait sans nom
 *    d'entreprise et finissait en « ignoré ». Le test vérifie d'abord que
 *    CHAQUE en-tête du modèle est couvert par `IMPORT_FIELD_ALIASES` (garde
 *    anti-dérive), puis que la ligne se mappe correctement sans mapping.
 * 2. Le polling d'import ne doit plus pouvoir produire un 429 : la fenêtre du
 *    limiteur global est de 300 requêtes / 15 min / IP. Un sondage à 1 s en
 *    consommait 900 à lui seul ; 5 s avec backoff et respect de `Retry-After`
 *    en consomme 180 au maximum.
 *
 * Le parcours « fichier réel → job → base » est couvert par
 * `tests/import/importJobs.test.ts` (PGlite), qui importe ce même modèle.
 */
describe('modèle CSV — contrat d’en-têtes', () => {
  it('n’utilise que des en-têtes reconnus par le parseur', () => {
    const recognized = new Set<string>(
      Object.values(IMPORT_FIELD_ALIASES).flat(),
    );

    for (const header of IMPORT_TEMPLATE_HEADERS) {
      expect(
        recognized.has(header),
        `en-tête du modèle non reconnu par importJobs.ts : « ${header} »`,
      ).toBe(true);
    }
  });

  it('mappe chaque colonne du modèle sans mapping explicite', () => {
    const [firstRow] = IMPORT_TEMPLATE_ROWS;
    const row = Object.fromEntries(
      IMPORT_TEMPLATE_HEADERS.map((header, index) => [header, firstRow[index]]),
    );

    const mapped = mapExcelRow(row);

    expect(mapped.businessName).toBe('Boulangerie Dupont');
    expect(mapped.contactName).toBe('Marie Dupont');
    expect(mapped.phone).toBe('+41791234567');
    expect(mapped.email).toBe('contact@exemple.ch');
    expect(mapped.activity).toBe('boulangerie');
    expect(mapped.city).toBe('Delémont');
    expect(mapped.country).toBe('CH');
    // Pas d'URL dans cette ligne : pas de site, et surtout pas d'URL inventée.
    expect(mapped.siteUrl).toBeNull();
    expect(mapped.hasSite).toBe('pas_de_site');
  });

  it('reconnaît « Site web » et en déduit un site fonctionnel', () => {
    const mapped = mapExcelRow({
      'Nom entreprise': 'Garage Zenetti',
      'Site web': 'https://garage-zenetti.ch',
    });

    expect(mapped.siteUrl).toBe('https://garage-zenetti.ch');
    expect(mapped.hasSite).toBe('site_fonctionnel');
    expect(mapped.siteStatus).toBe('site_fonctionnel');
  });

  it('accepte les variantes FR sans mapping (dont note à virgule)', () => {
    const mapped = mapExcelRow({
      Entreprise: 'Épicerie du Coin',
      'Nom contact': 'Sam',
      'E-mail': 'sam@epicerie.ch',
      Activité: 'alimentation',
      'Site internet': 'https://epicerie.ch',
      Note: '4,5',
      Avis: '12',
    });

    expect(mapped.businessName).toBe('Épicerie du Coin');
    expect(mapped.contactName).toBe('Sam');
    expect(mapped.email).toBe('sam@epicerie.ch');
    expect(mapped.activity).toBe('alimentation');
    expect(mapped.siteUrl).toBe('https://epicerie.ch');
    expect(mapped.googleRating).toBe(4.5);
    expect(mapped.googleReviews).toBe(12);
  });

  it('garde le mapping explicite prioritaire sur les alias', () => {
    const mapped = mapExcelRow(
      { 'Colonne maison': 'Boulangerie', 'Nom entreprise': 'Autre' },
      { businessName: 'Colonne maison' },
    );
    expect(mapped.businessName).toBe('Boulangerie');
  });

  it('produit un CSV avec les en-têtes canoniques et une ligne par exemple', () => {
    const lines = buildImportTemplateCsv().split('\r\n');
    expect(lines[0]).toBe(IMPORT_TEMPLATE_HEADERS.join(','));
    expect(lines).toHaveLength(1 + IMPORT_TEMPLATE_ROWS.length);
    // Le modèle parlé à l'utilisateur ne doit pas exposer les noms techniques.
    expect(lines[0]).not.toContain('business_name');
    expect(lines[0]).not.toContain('site_url');
  });
});

describe('polling d’import — budget et backoff', () => {
  it('tient dans le quota global de 300 requêtes / 15 min', () => {
    const perWindow = Math.ceil((15 * 60_000) / IMPORT_POLL_INTERVAL_MS);
    expect(IMPORT_POLL_INTERVAL_MS).toBe(5_000);
    expect(perWindow).toBe(180);
    expect(perWindow).toBeLessThan(300);
  });

  it('sonde à 5 s, puis double le délai à chaque échec', () => {
    expect(importPollDelay(0)).toBe(5_000);
    expect(importPollDelay(1)).toBe(10_000);
    expect(importPollDelay(2)).toBe(20_000);
    expect(importPollDelay(3)).toBe(40_000);
    expect(importPollDelay(4)).toBe(IMPORT_POLL_MAX_BACKOFF_MS);
    expect(importPollDelay(50)).toBe(IMPORT_POLL_MAX_BACKOFF_MS);
  });

  it('respecte Retry-After, sans dépasser la fenêtre du limiteur', () => {
    expect(importPollDelay(1, 30)).toBe(30_000);
    // 8 minutes demandées par le serveur : on attend 8 minutes, pas 60 s.
    expect(importPollDelay(3, 480)).toBe(480_000);
    expect(importPollDelay(1, 99_999)).toBe(IMPORT_POLL_MAX_INTERVAL_MS);
  });

  it('met le suivi en pause après plusieurs échecs consécutifs', () => {
    expect(IMPORT_POLL_MAX_CONSECUTIVE_ERRORS).toBe(6);
    expect(IMPORT_POLL_MAX_CONSECUTIVE_ERRORS).toBeLessThan(10);
  });
});
