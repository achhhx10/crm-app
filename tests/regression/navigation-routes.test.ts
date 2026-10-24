import { describe, expect, it } from 'vitest';
import { NAV_MATRIX, navigationForRole } from '../../src/lib/permissions';
import { agentRoutes } from '../../src/routes/agent';
import { adminRoutes } from '../../src/routes/admin';
import { managerRoutes } from '../../src/routes/manager';
import { routes as agentWorkspaceRoutes } from '../../src/routes/features/agent-workspace';
import { routes as adminHealthRoutes } from '../../src/routes/features/admin-health';
import { routes as adminScriptsRoutes } from '../../src/routes/features/admin-scripts';
import { routes as campaignRoutes } from '../../src/routes/features/campaigns';
import { routes as chatRoutes } from '../../src/routes/features/chat';
import { routes as coachingRoutes } from '../../src/routes/features/coaching';
import { routes as trainingRoutes } from '../../src/routes/features/training';

/**
 * E0.3 — contrat de navigation et gardes de routes.
 *
 * La matrice de `permissions.ts` promet une navigation par rôle ; ce test
 * vérifie que chaque entrée pointe vers une route réellement déclarée, et que
 * les routes sensibles portent la bonne garde :
 *   - `/phoning` est `agentOnly` (l'admin est redirigé vers Supervision) ;
 *   - `/training` est `agentOnly` (l'académie est un espace agent) ;
 *   - `/admin/agents/:id` est `admin` (jamais accessible à un agent) ;
 *   - aucune route agent n'est `admin`.
 */
const allRoutes = [
  ...agentRoutes,
  ...adminRoutes,
  ...managerRoutes,
  ...agentWorkspaceRoutes,
  ...adminHealthRoutes,
  ...adminScriptsRoutes,
  ...campaignRoutes,
  ...chatRoutes,
  ...coachingRoutes,
  ...trainingRoutes,
];

const declaredPaths = new Set(allRoutes.map((route) => route.path));
const pathOf = (to: string) => to.split('?')[0];

describe('E0.3 — cohérence matrice / routes', () => {
  it('chaque entrée de la matrice pointe vers une route déclarée', () => {
    for (const entry of NAV_MATRIX) {
      expect(declaredPaths.has(pathOf(entry.to)), `${entry.label} → ${entry.to}`).toBe(true);
    }
  });

  it('le cockpit agent est marqué agentOnly, pas admin', () => {
    const phoning = allRoutes.find((route) => route.path === '/phoning');
    expect(phoning?.agentOnly).toBe(true);
    expect(phoning?.admin).toBeFalsy();
  });

  it('l’académie de formation est un espace agent', () => {
    const training = allRoutes.find((route) => route.path === '/training');
    expect(training?.agentOnly).toBe(true);
    expect(training?.admin).toBeFalsy();
  });

  it('la vue lecture seule est une route admin', () => {
    const view = allRoutes.find((route) => route.path === '/admin/agents/:id');
    expect(view?.admin).toBe(true);
    expect(view?.agentOnly).toBeFalsy();
  });

  it('la console de formation est une route admin (jamais un espace agent)', () => {
    const formation = allRoutes.find((route) => route.path === '/admin/formation');
    expect(formation?.admin).toBe(true);
    expect(formation?.agentOnly).toBeFalsy();
  });

  it('aucune route admin n’est accessible sans le drapeau admin', () => {
    for (const route of adminRoutes) {
      expect(route.admin, route.path).toBe(true);
    }
  });

  it('les routes agent ne portent jamais une garde admin', () => {
    for (const route of agentRoutes) {
      expect(route.admin, route.path).toBeFalsy();
    }
  });

  it('la matrice agent ne contient aucune route admin', () => {
    for (const entry of navigationForRole({ role: 'agent' })) {
      expect(pathOf(entry.to).startsWith('/admin')).toBe(false);
      expect(pathOf(entry.to)).not.toBe('/users');
    }
  });
});
