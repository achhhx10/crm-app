import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_ATTRIBUTION_PATH,
  ADMIN_HOME_PATH,
  NAV_MATRIX,
  canAccessAdmin,
  navigationForRole,
} from '../../src/lib/permissions';
import { AdminAttributionPage } from '../../src/pages/AdminAttributionPage';
import { agentRoutes } from '../../src/routes/agent';
import { AffairesRedirect } from '../../src/pages/DealsPage';
import { adminRoutes } from '../../src/routes/admin';
import { managerRoutes } from '../../src/routes/manager';
import { routes as agentWorkspaceRoutes } from '../../src/routes/features/agent-workspace';
import { routes as adminHealthRoutes } from '../../src/routes/features/admin-health';
import { routes as adminScriptsRoutes } from '../../src/routes/features/admin-scripts';
import { routes as campaignRoutes } from '../../src/routes/features/campaigns';
import { routes as chatRoutes } from '../../src/routes/features/chat';
import { routes as coachingRoutes } from '../../src/routes/features/coaching';
import { routes as trainingRoutes } from '../../src/routes/features/training';
import { routes as adminPortfoliosRoutes } from '../../src/routes/features/admin-portfolios';

/**
 * E0.3 — contrat de navigation et gardes de routes.
 *
 * La matrice de `permissions.ts` promet une navigation par rôle ; ce test
 * vérifie que chaque entrée pointe vers une route réellement déclarée, et que
 * les routes sensibles portent la bonne garde :
 *   - `/phoning` est `agentOnly` (mais `agentAllowAdmin` ouvre le cockpit à
 *     l'admin pour test/supervision, C6) ;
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
  ...adminPortfoliosRoutes,
];

const declaredPaths = new Set(allRoutes.map((route) => route.path));
const pathOf = (to: string) => to.split('?')[0];

/** Routes publiques déclarées hors `allRoutes` (assemblage de `routes/index.tsx`). */
const publicPaths = ['/login'];

/**
 * Anciennes URL conservées UNIQUEMENT comme redirections de signets.
 * Elles n'ont ni entrée de menu ni lien entrant : c'est voulu, ce ne sont pas
 * des écrans. Le test dédié plus bas vérifie qu'elles ne montent pas une page.
 */
const LEGACY_REDIRECT_PATHS = new Set(['/pipeline', '/deals']);

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const sourceRoot = join(projectRoot, 'src');

function collectSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) return collectSourceFiles(fullPath);
    return /\.(ts|tsx)$/.test(entry.name) ? [fullPath] : [];
  });
}

const sourceCorpus = collectSourceFiles(sourceRoot)
  .map((file) => readFileSync(file, 'utf8'))
  .join('\n');

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Une route a-t-elle un lien entrant littéral dans le code source ?
 *
 * On cherche `to="/route"` (les entrées de la matrice ne sont pas des liens
 * JSX) et, pour les routes dynamiques, `to={`/contacts/${…}`}`. Les
 * déclarations `path: '/route'` ne comptent jamais comme un lien entrant.
 */
function hasIncomingLink(routePath: string): boolean {
  const normalized = pathOf(routePath);
  if (!normalized.includes(':')) {
    // `to="/x"` en JSX ou `to: '/x'` dans une configuration rendue par <Link>.
    return new RegExp(`(?:to=|to:)\\s*["']${escapeRegExp(normalized)}["']`).test(sourceCorpus);
  }
  const prefix = normalized.slice(0, normalized.indexOf(':'));
  return new RegExp(`to=\\{[\`'"]${escapeRegExp(prefix)}\\$\\{`).test(sourceCorpus);
}

describe('E0.3 — cohérence matrice / routes', () => {
  it('chaque entrée de la matrice pointe vers une route déclarée', () => {
    for (const entry of NAV_MATRIX) {
      expect(declaredPaths.has(pathOf(entry.to)), `${entry.label} → ${entry.to}`).toBe(true);
    }
  });

  it('le cockpit agent est marqué agentOnly, avec les exceptions admin C6 et manager MP-2', () => {
    const phoning = allRoutes.find((route) => route.path === '/phoning');
    expect(phoning?.agentOnly).toBe(true);
    expect(phoning?.agentAllowAdmin).toBe(true);
    // MP-2 — le manager prospecte son portefeuille personnel depuis le cockpit.
    expect(phoning?.agentAllowManager).toBe(true);
    expect(phoning?.admin).toBeFalsy();
    expect(phoning?.manager).toBeFalsy();

    // L'académie reste strictement agent : aucune exception ne fuit.
    const training = allRoutes.find((route) => route.path === '/training');
    expect(training?.agentAllowManager).toBeFalsy();
    expect(training?.agentAllowAdmin).toBeFalsy();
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

  it('l’attribution des prospects est une route admin, déclarée et gardée', () => {
    const route = allRoutes.find((candidate) => candidate.path === ADMIN_ATTRIBUTION_PATH);
    expect(route, `la route ${ADMIN_ATTRIBUTION_PATH} doit être déclarée`).toBeTruthy();
    expect(route?.admin).toBe(true);
    expect(route?.agentOnly).toBeFalsy();
    expect(route?.manager).toBeFalsy();
    expect(route?.coachingEditor).toBeFalsy();

    expect(canAccessAdmin({ role: 'admin' })).toBe(true);
    expect(canAccessAdmin({ role: 'agent' })).toBe(false);
    expect(canAccessAdmin({ role: 'manager' })).toBe(false);
  });

  it('l’attribution est visible une seule fois, dans le menu admin', () => {
    const entries = NAV_MATRIX.filter(
      (entry) => pathOf(entry.to) === ADMIN_ATTRIBUTION_PATH,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'admin-attribution',
      role: 'admin',
      section: 'Piloter',
      to: ADMIN_ATTRIBUTION_PATH,
      label: 'Attribution',
      title: 'Attribution des prospects',
    });

    expect(
      navigationForRole({ role: 'admin' }).some(
        (entry) => pathOf(entry.to) === ADMIN_ATTRIBUTION_PATH,
      ),
    ).toBe(true);
    for (const role of ['agent', 'manager'] as const) {
      expect(
        navigationForRole({ role }).some(
          (entry) => pathOf(entry.to) === ADMIN_ATTRIBUTION_PATH,
        ),
        `le rôle ${role} ne doit jamais voir l’attribution`,
      ).toBe(false);
    }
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

  it('toute route déclarée a une entrée de menu ou un lien entrant', () => {
    const menuPaths = new Set(NAV_MATRIX.map((entry) => pathOf(entry.to)));
    const routes = [...declaredPaths, ...publicPaths].filter(
      (route) => route !== '*' && !LEGACY_REDIRECT_PATHS.has(route),
    );
    for (const route of routes) {
      expect(
        menuPaths.has(route) || hasIncomingLink(route),
        `route orpheline (aucun menu ni lien entrant) : ${route}`,
      ).toBe(true);
    }
  });

  it('Affaires est un écran, /pipeline et /deals ne sont que des redirections', () => {
    const affaires = agentRoutes.find((route) => route.path === '/affaires');
    expect(affaires, 'la route /affaires doit être déclarée').toBeTruthy();
    expect(affaires?.admin).toBeFalsy();

    for (const legacy of LEGACY_REDIRECT_PATHS) {
      const route = agentRoutes.find((candidate) => candidate.path === legacy);
      expect(route, `${legacy} doit rester déclarée pour les signets`).toBeTruthy();
      // La route monte la redirection role-aware, jamais l'ancien écran.
      expect((route!.element as { type?: unknown }).type, legacy).toBe(AffairesRedirect);
    }

    // Aucune entrée de menu ne pointe plus vers les anciennes URL.
    const menuPaths = new Set(NAV_MATRIX.map((entry) => pathOf(entry.to)));
    expect(menuPaths.has('/pipeline')).toBe(false);
    expect(menuPaths.has('/deals')).toBe(false);
    expect(menuPaths.has('/affaires')).toBe(true);
  });

  it('l’admin voit la bibliothèque d’argumentaires dans son menu', () => {
    const scripts = navigationForRole({ role: 'admin' }).find(
      (entry) => entry.key === 'admin-scripts',
    );
    expect(scripts?.to).toBe('/admin/scripts');
    expect(scripts?.label).toBe('Argumentaires');
  });

  it('/ reste une route de redirection pour les signets, jamais un écran', () => {
    const home = allRoutes.find((route) => route.path === '/');
    expect(home, 'la route / doit rester déclarée').toBeTruthy();
    expect(home?.admin).toBeFalsy();
    // Aucune entrée de menu ne pointe vers `/` : le seul accueil admin est
    // Pilotage. La redirection reste couverte par un test d'accueil dédié.
    expect(NAV_MATRIX.some((entry) => pathOf(entry.to) === '/')).toBe(false);
    expect(navigationForRole({ role: 'admin' }).some((entry) => entry.to === '/')).toBe(false);
    expect(ADMIN_HOME_PATH).toBe('/admin/pilotage');
  });
});

describe('Header et menu mobile — sources uniques', () => {
  const headerSource = readFileSync(join(sourceRoot, 'components/layout/Header.tsx'), 'utf8');
  const sidebarSource = readFileSync(join(sourceRoot, 'components/layout/Sidebar.tsx'), 'utf8');

  it('le Header ne duplique plus les libellés dans une table locale', () => {
    expect(headerSource).not.toContain('pageTitles');
    expect(headerSource).toContain('pageTitleForPath');
    expect(headerSource).toContain("'/terrain'");
    expect(headerSource).toContain("'/admin/health'");
  });

  it('le tiroir mobile expose son état réel et se ferme avec Échap', () => {
    expect(headerSource).toContain('aria-expanded={sidebarOpen}');
    expect(headerSource).toContain('aria-controls={SIDEBAR_ID}');
    expect(sidebarSource).toContain('id={SIDEBAR_ID}');
    expect(sidebarSource).toContain("event.key === 'Escape'");
  });
});

describe('page Attribution — module et câblage admin', () => {
  const adminRoutesSource = readFileSync(join(sourceRoot, 'routes/admin.tsx'), 'utf8');
  const attributionPageSource = readFileSync(
    join(sourceRoot, 'pages/AdminAttributionPage.tsx'),
    'utf8',
  );

  it('le module exporte le composant monté par la route', () => {
    expect(typeof AdminAttributionPage).toBe('function');
    expect(attributionPageSource).toContain('export function AdminAttributionPage');
    expect(attributionPageSource).toContain('data-testid="admin-attribution-page"');
  });

  it('la route est montée avec `admin: true` et l’import paresseux de la page', () => {
    expect(adminRoutesSource).toContain("import('../pages/AdminAttributionPage')");
    expect(adminRoutesSource).toMatch(
      /path:\s*['"]\/admin\/attribution['"][^}]*\badmin:\s*true/,
    );
    expect(adminRoutesSource).toMatch(
      /path:\s*['"]\/admin\/attribution['"][^}]*element:\s*<AdminAttributionPage\s*\/>/,
    );
  });
});
