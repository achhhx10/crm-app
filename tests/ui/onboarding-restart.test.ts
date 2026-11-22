import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ONBOARDING_STEPS } from '../../src/lib/onboardingSteps';

/**
 * REJOUER LA PRISE EN MAIN — contrat de câblage.
 *
 * Le bouton vit dans Réglages. Trois maillons doivent rester alignés, sinon le
 * bouton ne fait rien :
 *
 *   1. la route serveur `/onboarding/restart` vise l'utilisateur CONNECTÉ
 *      (jamais un `userId` fourni par le client) ;
 *   2. le client l'appelle et remplace l'état local ;
 *   3. Réglages affiche le bouton, et l'étape 1 est bien l'accueil (`/today`)
 *      pour que la visite reparte immédiatement.
 *
 * Tests statiques : aucun DOM, aucun serveur.
 */

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(`${root}${relative}`, 'utf8');

const routesSource = read('server/routes/onboarding.ts');
const apiSource = read('src/lib/api.ts');
const providerSource = read('src/components/onboarding/OnboardingProvider.tsx');
const summarySource = read('src/components/onboarding/OnboardingSummary.tsx');
const settingsSource = read('src/pages/SettingsPage.tsx');

describe('contrat — rejouer la prise en main', () => {
  it('la route serveur existe et ne reset que l’utilisateur connecté', () => {
    const block = /router\.post\(\s*['"]\/restart['"][\s\S]*?\n\);\n/.exec(routesSource)?.[0];
    expect(block, 'POST /api/onboarding/restart absent de server/routes/onboarding.ts').toBeTruthy();
    expect(block!, 'la route doit être ouverte à l’agent').toContain("requireRole('agent')");
    expect(
      block!,
      'la route doit utiliser req.user.userId : accepter un userId du corps permettrait de réinitialiser un collègue',
    ).toContain('resetOnboarding(req.user!.userId)');
    expect(block!, 'la route ne doit pas lire de userId dans la requête').not.toMatch(/req\.body[^\n]*userId/);
  });

  it('le client expose restart et le fournisseur remplace son état', () => {
    expect(apiSource, 'api.onboarding.restart manquant').toMatch(
      /restart:\s*\(\)\s*=>\s*request<OnboardingStateView>\('\/onboarding\/restart'/,
    );
    expect(providerSource, 'le contexte ne branche pas restart()').toContain('api.onboarding.restart()');
    expect(providerSource, 'restart doit être exposé dans la valeur du contexte').toMatch(
      /reset,\s*restart/,
    );
  });

  it('Réglages affiche le bouton et l’étape 1 reste l’accueil', () => {
    expect(settingsSource, 'Réglages ne monte plus le résumé de prise en main').toContain(
      '<OnboardingSummary />',
    );
    expect(summarySource, 'le bouton « Refaire la prise en main » a disparu').toContain(
      'Refaire la prise en main',
    );
    expect(summarySource, 'le rejeu doit demander une confirmation').toContain('window.confirm');
    expect(
      summarySource,
      'après le rejeu, l’agent doit être renvoyé sur l’accueil où démarre la visite',
    ).toContain("navigate('/today')");
    expect(ONBOARDING_STEPS[0].route, 'la première étape doit rester /today').toBe('/today');
  });
});
