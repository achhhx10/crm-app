/// <reference types="vite/client" />
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_MODERATION_PATH,
  NAV_MATRIX,
  NON_NAV_TITLES,
  canAccessAdmin,
  canAccessAgent,
  canAccessManager,
  canEditCoaching,
  navigationForRole,
  navigationSectionsForRole,
  pageTitleForPath,
  type CanonicalRole,
} from '../../src/lib/permissions';
import { PAGE_TABS, readTab, type PageTabKey } from '../../src/lib/tabParams';
import { MOBILE_AGENT_TABS } from '../../src/components/layout/MobileTabBar';
import { agentRoutes } from '../../src/routes/agent';
import { adminRoutes } from '../../src/routes/admin';
import { managerRoutes } from '../../src/routes/manager';
import type { AppRoute } from '../../src/routes/types';
import { ADMIN_NAV_ENTRY_COUNT, ADMIN_NAV_SECTIONS } from '../helpers/navigation';

/**
 * VAGUE 4 — contrat de navigation (complément).
 *
 * `navigation-routes.test.ts` vérifie déjà que la matrice pointe vers des
 * routes déclarées et que l'admin a bien ses gardes. Ce fichier couvre les
 * régressions SILENCIEUSES qu'aucun test existant ne voit :
 *
 *   • une route déclarée par un NOUVEAU module `routes/features/*` oubliée par
 *     la liste d'imports d'un test (ici la découverte est dynamique) ;
 *   • une entrée de menu sans icône (repli silencieux) ou une icône morte ;
 *   • un titre d'écran qui ne correspond plus à aucun libellé de menu ;
 *   • un doublon de libellé dans un même rôle ;
 *   • une section déclarée mais vide (section fantôme) ;
 *   • un écran à onglets oublié dans `PAGE_TABS` (le cas `users` échappait aux
 *     tests existants) ;
 *   • une entrée de menu que la garde de sa route refuserait (lien mort).
 *
 * Tests 100 % statiques (lecture des sources) + fonctions pures : aucun PGlite,
 * aucun DOM, aucun navigateur.
 */

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const sourceRoot = join(projectRoot, 'src');
const read = (relativePath: string) => readFileSync(join(projectRoot, relativePath), 'utf8');

function collectSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) return collectSourceFiles(fullPath);
    return /\.(ts|tsx)$/.test(entry.name) ? [fullPath] : [];
  });
}

const sourceFiles = collectSourceFiles(sourceRoot);

/**
 * Corpus de CODE, sans les lignes de commentaire.
 *
 * Un `to="/route"` cité dans un commentaire ne doit pas compter comme lien
 * entrant : sinon une route orpheline redeviendrait « atteignable » en
 * documentation seulement, et le test ne détecterait plus rien.
 */
const codeCorpus = sourceFiles
  .flatMap((file) => readFileSync(file, 'utf8').split('\n'))
  .filter((line) => {
    const trimmed = line.trim();
    return !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*');
  })
  .join('\n');

const permissionsSource = read('src/lib/permissions.ts');
const sidebarSource = read('src/components/layout/Sidebar.tsx');
const routesIndexSource = read('src/routes/index.tsx');
const guardsSource = read('src/routes/guards.tsx');

/**
 * Les modules `routes/features/*` sont montés AUTOMATIQUEMENT par
 * `routes/index.tsx` (import.meta.glob). Les importer de la même façon évite
 * qu'un nouveau module soit absent de ce contrat : c'est précisément le trou
 * que la liste d'imports explicite d'un test ne peut pas boucher.
 */
const featureModules = import.meta.glob<{ routes?: AppRoute[] }>(
  '../../src/routes/features/*.tsx',
  { eager: true },
);

const featureRoutes: AppRoute[] = Object.values(featureModules).flatMap(
  (module) => module.routes ?? [],
);

const allRoutes: AppRoute[] = [
  ...agentRoutes,
  ...adminRoutes,
  ...managerRoutes,
  ...featureRoutes,
];

const routesByPath = new Map(allRoutes.map((route) => [route.path, route]));
const declaredPaths = new Set(allRoutes.map((route) => route.path));
const matrixPath = (to: string) => to.split('?')[0];
const menuPaths = new Set(NAV_MATRIX.map((entry) => matrixPath(entry.to)));
const canonicalRoles: readonly CanonicalRole[] = ['agent', 'admin', 'manager'];

/**
 * Routes SANS entrée de menu ET sans lien entrant, assumées.
 *
 * Ce ne sont pas des écrans : ce sont des redirections de signets. Une route
 * qui atterrit ici sans être listée est une page morte (inatteignable) — le
 * test échoue avec son chemin exact.
 */
const ORPHAN_ALLOWLIST: Readonly<Record<string, string>> = {
  '/pipeline': 'redirection de signet vers /affaires (aucun écran)',
  '/deals': 'redirection de signet vers /affaires (aucun écran)',
};

/**
 * Routes de DÉTAIL : pas d'entrée de menu (on n'affiche pas une fiche dans la
 * barre latérale), mais un lien entrant OBLIGATOIRE. La liste blanche ne
 * dispense donc que de l'entrée de menu, jamais du lien : une fiche sans aucun
 * lien resterait une page morte.
 */
const DETAIL_ROUTES: Readonly<Record<string, string>> = {
  '/contacts/:id': 'fiche prospect, ouverte depuis les listes et le live',
  '/admin/agents/:id': 'vue agent en lecture seule, ouverte depuis /admin/live',
};

/** Routes de redirection : jamais d'écran, donc jamais de titre d'en-tête. */
const REDIRECT_PATHS = new Set(['/', '/pipeline', '/deals']);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Un lien entrant littéral existe-t-il dans le code (hors commentaires) ? */
function hasIncomingLink(routePath: string): boolean {
  const normalized = routePath.split('?')[0].replace(/\/$/, '') || '/';
  if (!normalized.includes(':')) {
    return new RegExp(`(?:to=|to:)\\s*["']${escapeRegExp(normalized)}["']`).test(codeCorpus);
  }
  // Route dynamique : `to={`/contacts/${…}`}`. La déclaration `path: '/x/:id'`
  // ne compte jamais comme lien entrant.
  const prefix = normalized.slice(0, normalized.indexOf(':'));
  return new RegExp('to=\\{[`\'"]' + escapeRegExp(prefix) + '\\$\\{').test(codeCorpus);
}

// ---------------------------------------------------------------------------
// 1. Routes déclarées ↔ entrées de menu / liens entrants
// ---------------------------------------------------------------------------

describe('contrat — une route privée est joignable', () => {
  it('découvre bien tous les modules de routes (aucun module fantôme)', () => {
    const modules = Object.entries(featureModules);
    expect(modules.length, 'aucun module src/routes/features/*.tsx détecté').toBeGreaterThan(0);
    for (const [modulePath, module] of modules) {
      expect(
        Array.isArray(module.routes),
        `${modulePath} doit exporter \`routes: AppRoute[]\` sinon il n’est jamais monté`,
      ).toBe(true);
    }
  });

  it('aucune route n’est déclarée deux fois (React Router garderait la première)', () => {
    const seen = new Map<string, number>();
    for (const route of allRoutes) {
      seen.set(route.path, (seen.get(route.path) ?? 0) + 1);
    }
    const duplicates = [...seen].filter(([, count]) => count > 1).map(([path]) => path);
    expect(
      duplicates,
      `chemins déclarés deux fois dans src/routes/* : ${duplicates.join(', ')}`,
    ).toEqual([]);
  });

  it('chaque entrée de la matrice pointe vers une route déclarée', () => {
    for (const entry of NAV_MATRIX) {
      expect(
        declaredPaths.has(matrixPath(entry.to)),
        `« ${entry.label} » pointe vers ${entry.to}, qui n’est déclarée dans aucun module de routes`,
      ).toBe(true);
    }
  });

  it('la navigation admin compte 18 entrées réparties en 3 groupes', () => {
    const adminEntries = navigationForRole({ role: 'admin' });
    expect(adminEntries).toHaveLength(ADMIN_NAV_ENTRY_COUNT);
    expect(
      adminEntries.find((entry) => entry.key === 'admin-moderation'),
    ).toMatchObject({
      role: 'admin',
      section: 'Piloter',
      to: ADMIN_MODERATION_PATH,
      label: 'Modération',
    });
    expect(
      adminEntries
        .filter((entry) => entry.section === 'Piloter')
        .map((entry) => entry.label),
    ).toEqual([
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
    ]);
    expect(
      navigationSectionsForRole({ role: 'admin' }).map((group) => group.section),
    ).toEqual([...ADMIN_NAV_SECTIONS]);
  });

  it('chaque entrée de la matrice est admise par la garde de sa propre route', () => {
    const admits = (route: AppRoute, role: CanonicalRole): boolean => {
      const user = { role };
      if (route.admin) return canAccessAdmin(user);
      if (route.manager) return canAccessManager(user);
      if (route.agentOnly) {
        return canAccessAgent(user)
          || (route.agentAllowAdmin === true && canAccessAdmin(user))
          || (route.agentAllowManager === true && canAccessManager(user));
      }
      if (route.coachingEditor) return canEditCoaching(user);
      return true;
    };

    for (const entry of NAV_MATRIX) {
      const route = routesByPath.get(matrixPath(entry.to));
      expect(
        route,
        `« ${entry.label} » (${entry.role}) pointe vers une route non déclarée : ${entry.to}`,
      ).toBeTruthy();
      expect(
        admits(route!, entry.role),
        `« ${entry.label} » est affichée au rôle ${entry.role} mais la garde de ${route!.path} la renvoie : ` +
          'menu et garde divergent (l’utilisateur voit un lien qui le éjecte)',
      ).toBe(true);
    }
  });

  it('les routes de détail n’ont pas de menu mais gardent un lien entrant', () => {
    for (const [routePath, reason] of Object.entries(DETAIL_ROUTES)) {
      expect(declaredPaths.has(routePath), `route de détail non déclarée : ${routePath} (${reason})`).toBe(
        true,
      );
      expect(
        menuPaths.has(routePath),
        `${routePath} (${reason}) n’a pas à figurer au menu : une fiche se relie depuis son écran parent, pas depuis la sidebar`,
      ).toBe(false);
      expect(
        hasIncomingLink(routePath),
        `${routePath} (${reason}) n’a AUCUN lien entrant : la fiche est inatteignable. ` +
          'Ajouter un <Link> depuis l’écran parent ou retirer la route.',
      ).toBe(true);
    }
  });

  it('la liste blanche des routes orphelines est exacte et à jour', () => {
    const computed = allRoutes
      .map((route) => route.path)
      .filter((routePath) => !menuPaths.has(routePath) && !hasIncomingLink(routePath))
      .sort();

    const allowed = Object.keys(ORPHAN_ALLOWLIST).sort();
    expect(
      computed,
      'route(s) morte(s) : aucune entrée de menu et aucun lien entrant. ' +
        'Soit la relier, soit documenter dans ORPHAN_ALLOWLIST avec une raison.\n' +
        `calculées = ${computed.join(', ') || '(aucune)'}`,
    ).toEqual(allowed);

    for (const [routePath, reason] of Object.entries(ORPHAN_ALLOWLIST)) {
      expect(declaredPaths.has(routePath), `ORPHAN_ALLOWLIST cite ${routePath}, route inexistante`).toBe(
        true,
      );
      expect(reason.length, `${routePath} doit documenter POURQUOI elle est exemptée`).toBeGreaterThan(
        10,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Icônes de la Sidebar
// ---------------------------------------------------------------------------

/** Clés réellement présentes dans le littéral `NAV_ICONS` de la Sidebar. */
function iconKeys(): string[] {
  const block = /const NAV_ICONS[^=]*=\s*\{([\s\S]*?)\n\};/.exec(sidebarSource)?.[1];
  if (!block) {
    throw new Error(
      'Impossible de lire le littéral NAV_ICONS dans src/components/layout/Sidebar.tsx : ' +
        'le test de contrat d’icônes ne peut plus vérifier la couverture.',
    );
  }
  return [...block.matchAll(/'([a-z0-9-]+)':/g)].map((match) => match[1]);
}

/**
 * Icônes historiques conservées alors que leur entrée de menu a disparu.
 *
 * Elles sont mortes (aucune entrée de NAV_MATRIX ne porte ces clés). On les
 * tolère pour ne pas casser une branche en cours, mais la liste est fermée :
 * une NOUVELLE clé orpheline fait échouer le test. Dette à purger côté src.
 */
const LEGACY_ICON_KEYS = new Set(['agent-coaching', 'admin-dashboard']);

/**
 * Entrées qui n’ont PAS d’icône dédiée et assument le repli `MessageSquare`.
 *
 * Une entrée listée ici est un choix documenté, pas un oubli : le repli doit
 * produire l’icône attendue (ici Messagerie = MessageSquare, comme les clés
 * sœurs `agent-messages` / `admin-messages`). Toute autre clé absente échoue.
 * ÉCART CONNU : `manager-messages` n’a pas sa ligne dans NAV_ICONS ; elle
 * n’est correcte que parce que le repli tombe sur la bonne icône.
 */
const FALLBACK_ICON_KEYS: Readonly<Record<string, string>> = {
  'manager-messages': 'Messagerie : repli MessageSquare, identique à admin-messages',
};

describe('contrat — chaque entrée de menu a une icône', () => {
  const icons = iconKeys();
  const iconSet = new Set(icons);

  it('lit au moins une icône (le test ne peut pas passer à vide)', () => {
    expect(icons.length, 'NAV_ICONS vide : le contrat d’icônes ne vérifie plus rien').toBeGreaterThan(
      5,
    );
  });

  it('toute entrée de NAV_MATRIX a une icône dédiée, ou un repli documenté', () => {
    const missing = NAV_MATRIX.filter(
      (entry) => !iconSet.has(entry.key) && !(entry.key in FALLBACK_ICON_KEYS),
    );
    expect(
      missing.map((entry) => `${entry.label} (clé « ${entry.key} »)`),
      'entrée(s) sans icône dans NAV_ICONS : la sidebar retomberait silencieusement sur ' +
        'MessageSquare. Ajouter l’icône dans src/components/layout/Sidebar.tsx, ou documenter ' +
        'le repli dans FALLBACK_ICON_KEYS en justifiant que MessageSquare est la bonne icône.',
    ).toEqual([]);
  });

  it('la liste des replis documentés ne ment pas sur son état', () => {
    for (const [key, reason] of Object.entries(FALLBACK_ICON_KEYS)) {
      expect(
        NAV_MATRIX.some((entry) => entry.key === key),
        `FALLBACK_ICON_KEYS cite « ${key} », qui n’est plus une entrée de menu`,
      ).toBe(true);
      expect(
        iconSet.has(key),
        `« ${key} » a désormais une icône dédiée : retirer l’exception FALLBACK_ICON_KEYS`,
      ).toBe(false);
      expect(reason.length, `${key} : le repli doit être justifié`).toBeGreaterThan(10);
    }
  });

  it('aucune nouvelle icône orpheline (clé qui ne correspond à aucune entrée)', () => {
    const usedKeys = new Set(NAV_MATRIX.map((entry) => entry.key));
    const orphans = icons.filter((key) => !usedKeys.has(key) && !LEGACY_ICON_KEYS.has(key));
    expect(
      orphans,
      `icône(s) sans entrée de menu : ${orphans.join(', ')}. ` +
        'Retirer la clé de NAV_ICONS ou l’ajouter à LEGACY_ICON_KEYS avec une raison.',
    ).toEqual([]);
  });

  it('le repli d’icône reste documenté dans le rendu', () => {
    expect(
      sidebarSource,
      'le repli `NAV_ICONS[item.key] ?? MessageSquare` a disparu : une clé manquante ' +
        'pourrait produire une ligne sans icône au lieu d’un repli assumé',
    ).toContain('NAV_ICONS[item.key] ?? MessageSquare');
  });
});

// ---------------------------------------------------------------------------
// 3. Titres d'écran
// ---------------------------------------------------------------------------

describe('contrat — titre d’écran et libellé de menu', () => {
  it('toute route hors menu (sauf redirection) a un titre explicite', () => {
    for (const routePath of declaredPaths) {
      if (menuPaths.has(routePath) || REDIRECT_PATHS.has(routePath)) continue;
      expect(
        pageTitleForPath(routePath),
        `${routePath} n’a ni entrée de menu ni titre : l’en-tête restera vide. ` +
          'Ajouter la route à NON_NAV_TITLES (ou au menu) dans src/lib/permissions.ts.',
      ).toBeTruthy();
    }
  });

  it('aucun titre ne survit à sa route (NON_NAV_TITLES sans route morte)', () => {
    const orphans = Object.keys(NON_NAV_TITLES).filter((path) => !declaredPaths.has(path));
    expect(
      orphans,
      `NON_NAV_TITLES contient des chemins qu’aucune route ne déclare : ${orphans.join(', ')}. ` +
        'Supprimer ces titres morts (ou déclarer la route).',
    ).toEqual([]);
  });

  it('les redirections n’affichent aucun titre inventé', () => {
    for (const redirect of REDIRECT_PATHS) {
      expect(
        pageTitleForPath(redirect),
        `${redirect} est une redirection : elle ne doit pas produire de h1 (titre trouvé : ` +
          `${pageTitleForPath(redirect)})`,
      ).toBeNull();
      expect(
        menuPaths.has(redirect),
        `${redirect} est une redirection : aucune entrée de menu ne doit y pointer`,
      ).toBe(false);
    }
  });

  it('les routes de premier niveau ont un titre non vide et issu du menu', () => {
    const topLevel = [...new Set(NAV_MATRIX.map((entry) => matrixPath(entry.to)))].filter(
      (path) => /^\/[^/:]+$/.test(path),
    );
    expect(topLevel.length, 'aucune route de premier niveau détectée').toBeGreaterThan(5);

    for (const path of topLevel) {
      const entries = NAV_MATRIX.filter((entry) => matrixPath(entry.to) === path);
      const title = pageTitleForPath(path);
      const firstTitle = entries[0].title ?? entries[0].label;
      const accepted = new Set(entries.map((entry) => entry.title ?? entry.label));

      expect(title, `titre vide pour la route de premier niveau ${path}`).toBeTruthy();
      expect(title, `${path} : un titre ne doit pas être le chemin brut`).not.toBe(path);
      expect(title, `${path} : le titre doit être le libellé de la première entrée`).toBe(firstTitle);
      expect(
        accepted.has(title!),
        `${path} : le titre « ${title} » ne correspond à AUCUN libellé de menu ` +
          `(${[...accepted].join(', ')}). Menu et en-tête ont divergé : ` +
          'corriger la matrice de src/lib/permissions.ts.',
      ).toBe(true);
      expect(title, `le titre de ${path} ne doit pas avoir d’espaces parasites`).toBe(title!.trim());
    }
  });

  it('les libellés divergents d’un chemin partagé sont documentés', () => {
    // Un chemin partagé peut avoir un libellé par rôle (« Mes prospects » côté
    // agent, « Prospects » côté admin). L’en-tête suit la PREMIÈRE entrée de la
    // matrice : toute divergence doit donc être listée ici, sinon elle est
    // silencieuse pour l’autre rôle.
    const KNOWN_DIVERGENCES: Readonly<Record<string, Record<string, string>>> = {
      // MP-2 : le manager voit le même écran sous « Prospects », mais son
      // onglet par défaut reste « Mes prospects » (portefeuille personnel).
      '/contacts': { agent: 'Mes prospects', manager: 'Prospects', admin: 'Prospects' },
      // Le groupe de prospection du manager nomme l'accueil « Aujourd'hui »,
      // alors que l'agent et l'admin lisent « Ma journée » sur le même écran.
      '/today': { agent: 'Ma journée', manager: 'Aujourd’hui', admin: 'Ma journée' },
      // Même écran de cockpit, libellé orienté action côté manager.
      '/phoning': { agent: 'Prospection', manager: 'Appeler' },
    };

    const byPath = new Map<string, Map<string, string>>();
    for (const entry of NAV_MATRIX) {
      const path = matrixPath(entry.to);
      const labels = byPath.get(path) ?? new Map<string, string>();
      labels.set(entry.role, entry.label);
      byPath.set(path, labels);
    }

    for (const [path, labels] of byPath) {
      if (labels.size < 2) continue;
      const distinct = new Set(labels.values());
      if (distinct.size === 1) continue;

      const known = KNOWN_DIVERGENCES[path];
      expect(
        known,
        `le chemin ${path} a des libellés différents selon le rôle ` +
          `(${[...labels].map(([role, label]) => `${role}="${label}"`).join(', ')}) sans être documenté. ` +
          'Soit unifier le libellé, soit l’ajouter à KNOWN_DIVERGENCES avec le titre affiché.',
      ).toBeTruthy();
      expect(
        Object.fromEntries(labels),
        `la divergence documentée pour ${path} ne correspond plus à la matrice : mettre à jour KNOWN_DIVERGENCES.`,
      ).toEqual(known);

      // Le titre affiché est celui de la première entrée : on le fige pour que
      // l’écart (« Mes prospects » vu par un admin) reste visible et assumé.
      const firstEntry = NAV_MATRIX.find((entry) => matrixPath(entry.to) === path)!;
      expect(pageTitleForPath(path), `titre affiché de ${path} (première entrée de la matrice)`).toBe(
        firstEntry.title ?? firstEntry.label,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Doublons de libellé et intégrité des entrées
// ---------------------------------------------------------------------------

describe('contrat — aucun doublon de libellé dans un rôle', () => {
  it('chaque rôle voit des libellés uniques (deux routes ne partagent pas un nom)', () => {
    for (const role of canonicalRoles) {
      const byLabel = new Map<string, string[]>();
      for (const entry of navigationForRole({ role })) {
        const paths = byLabel.get(entry.label) ?? [];
        paths.push(entry.to);
        byLabel.set(entry.label, paths);
      }
      for (const [label, paths] of byLabel) {
        const distinct = [...new Set(paths)];
        expect(
          distinct,
          `rôle ${role} : le libellé « ${label} » désigne ${distinct.length} destinations ` +
            `(${distinct.join(', ')}). Renommer l’une des entrées : l’utilisateur ne peut pas les distinguer.`,
        ).toHaveLength(1);
      }
    }
  });

  it('les libellés et les clés sont propres et uniques par rôle', () => {
    for (const role of canonicalRoles) {
      const entries = navigationForRole({ role });
      const keys = entries.map((entry) => entry.key);
      expect(new Set(keys).size, `rôle ${role} : clés dupliquées (icône ambiguë) : ${keys.join(', ')}`).toBe(
        keys.length,
      );
      for (const entry of entries) {
        expect(entry.label, `rôle ${role} : libellé vide`).toBeTruthy();
        expect(entry.label, `« ${entry.label} » : espaces en trop dans le libellé`).toBe(
          entry.label.trim(),
        );
        expect(entry.key, `« ${entry.label} » : clé vide`).toBeTruthy();
        expect(matrixPath(entry.to), `« ${entry.label} » : destination invalide ${entry.to}`).toMatch(
          /^\/[^\s]*$/,
        );
        expect(
          entry.to,
          `« ${entry.label} » : destination avec double slash ou slash final : ${entry.to}`,
        ).not.toMatch(/\/\/|\/$/);
      }
    }
  });

  it('une destination avec `?tab=` ne référence qu’un onglet déclaré', () => {
    for (const entry of NAV_MATRIX) {
      const [, query] = entry.to.split('?');
      if (!query) continue;
      const tab = new URLSearchParams(query).get('tab');
      expect(tab, `« ${entry.label} » : paramètre ?tab= vide dans ${entry.to}`).toBeTruthy();

      const declared = Object.values(PAGE_TABS).some((tabs) =>
        (tabs as readonly string[]).includes(tab!),
      );
      expect(
        declared,
        `« ${entry.label} » pointe vers ?tab=${tab}, absent de PAGE_TABS : ` +
          'l’écran retomberait sur son onglet par défaut sans que le menu le dise.',
      ).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Sections de navigation
// ---------------------------------------------------------------------------

/** Membres déclarés de l’union `NavSection` (source unique du type). */
function declaredSections(): string[] {
  const block = /export type NavSection\s*=([\s\S]*?);/.exec(permissionsSource)?.[1];
  if (!block) {
    throw new Error(
      'Impossible de lire l’union `NavSection` dans src/lib/permissions.ts : ' +
        'le contrat d’exhaustivité des sections ne peut plus être vérifié.',
    );
  }
  return [...block.matchAll(/'([^']+)'/g)].map((match) => match[1]);
}

describe('contrat — sections exhaustives, aucune section vide', () => {
  const sections = declaredSections();

  it('lit l’union NavSection', () => {
    expect(sections.length, 'union NavSection illisible ou vide').toBeGreaterThan(3);
  });

  it('toute section déclarée est utilisée par au moins une entrée', () => {
    const used = new Set<string>(NAV_MATRIX.map((entry) => entry.section));
    const empty = sections.filter((section) => !used.has(section));
    expect(
      empty,
      `section(s) déclarée(s) mais vide(s) : ${empty.join(', ')}. ` +
        'Supprimer du type NavSection (src/lib/permissions.ts) ou ajouter une entrée.',
    ).toEqual([]);
  });

  it('toute entrée appartient à une section déclarée et non vide', () => {
    for (const entry of NAV_MATRIX) {
      expect(
        sections,
        `« ${entry.label} » est rangée dans la section inconnue « ${entry.section} »`,
      ).toContain(entry.section);
    }

    for (const role of canonicalRoles) {
      const groups = navigationSectionsForRole({ role });
      expect(groups.length, `rôle ${role} : aucune section rendue`).toBeGreaterThan(0);
      for (const group of groups) {
        expect(
          group.entries.length,
          `rôle ${role} : la section « ${group.section} » est vide dans la sidebar`,
        ).toBeGreaterThan(0);
        expect(sections, `section non déclarée rendue pour ${role} : ${group.section}`).toContain(
          group.section,
        );
        expect(group.section.trim(), 'titre de section vide ou avec espaces parasites').toBe(
          group.section,
        );
      }
    }
  });

  it('les sections d’un rôle couvrent exactement ses entrées (aucune perdue, aucune doublée)', () => {
    for (const role of canonicalRoles) {
      const flat = navigationForRole({ role }).map((entry) => entry.key);
      const grouped = navigationSectionsForRole({ role }).flatMap((group) =>
        group.entries.map((entry) => entry.key),
      );
      expect(grouped, `rôle ${role} : le regroupement perd ou duplique une entrée`).toEqual(flat);
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Onglets deep-linkables
// ---------------------------------------------------------------------------

describe('contrat — onglets deep-linkables', () => {
  const pageKeys = Object.keys(PAGE_TABS) as PageTabKey[];

  it('chaque écran déclare une liste non vide, unique et URL-safe', () => {
    for (const key of pageKeys) {
      const tabs = PAGE_TABS[key] as readonly string[];
      expect(tabs.length, `PAGE_TABS.${key} est vide : aucun onglet par défaut`).toBeGreaterThan(0);
      expect(new Set(tabs).size, `PAGE_TABS.${key} contient un doublon : ${tabs.join(', ')}`).toBe(
        tabs.length,
      );
      for (const tab of tabs) {
        expect(
          tab,
          `PAGE_TABS.${key} : l’onglet « ${tab} » n’est pas un slug URL-safe (minuscules/chiffres/tirets)`,
        ).toMatch(/^[a-z0-9-]+$/);
      }
    }
  });

  it('une valeur absente, vide, inconnue ou d’un autre écran retombe sur le défaut', () => {
    for (const key of pageKeys) {
      const tabs = PAGE_TABS[key] as readonly string[];
      const fallback = tabs[0];
      const otherScreenTab = pageKeys
        .filter((other) => other !== key)
        .flatMap((other) => PAGE_TABS[other] as readonly string[])
        .find((tab) => !tabs.includes(tab));

      expect(readTab(key, new URLSearchParams()), `${key} : défaut absent`).toBe(fallback);
      expect(readTab(key, new URLSearchParams('tab=')), `${key} : valeur vide`).toBe(fallback);
      expect(readTab(key, new URLSearchParams('tab=inconnu')), `${key} : valeur inconnue`).toBe(
        fallback,
      );
      if (otherScreenTab) {
        expect(readTab(key, new URLSearchParams(`tab=${otherScreenTab}`)), `${key} : onglet d’un autre écran`).toBe(
          fallback,
        );
      }
    }
  });

  it('aucun écran à onglets n’est utilisé sans être déclaré dans PAGE_TABS', () => {
    const usedKeys = new Set<string>();
    for (const file of sourceFiles) {
      for (const match of readFileSync(file, 'utf8').matchAll(/readTab\(\s*'([^']+)'/g)) {
        usedKeys.add(match[1]);
      }
    }
    expect(usedKeys.size, 'aucun appel readTab détecté : le test ne vérifie plus rien').toBeGreaterThan(
      0,
    );

    const undeclared = [...usedKeys].filter((key) => !(key in PAGE_TABS));
    expect(
      undeclared,
      `écran(s) à onglets absent(s) de PAGE_TABS : ${undeclared.join(', ')}. ` +
        'Ajouter la clé dans src/lib/tabParams.ts sinon l’URL ?tab= est ignorée.',
    ).toEqual([]);

    const unused = pageKeys.filter((key) => !usedKeys.has(key));
    expect(
      unused,
      `PAGE_TABS déclare des écrans qu’aucune page ne lit : ${unused.join(', ')} (catalogue mort)`,
    ).toEqual([]);
  });

  it('tout écran à onglets lit ET écrit l’URL (partage, F5, Retour)', () => {
    const tabbedPages = sourceFiles.filter((file) =>
      /readTab\(\s*'/.test(readFileSync(file, 'utf8')),
    );
    for (const file of tabbedPages) {
      const source = readFileSync(file, 'utf8');
      const relative = file.slice(projectRoot.length);
      expect(source, `${relative} : onglet lu sans useSearchParams`).toContain('useSearchParams');
      expect(
        source,
        `${relative} : onglet lu mais jamais écrit via withTab() — le changement d’onglet ne survivrait pas au Retour`,
      ).toContain('withTab(');
      expect(
        source,
        `${relative} : état local d’onglet détecté — l’onglet doit venir de l’URL (deep link)`,
      ).not.toMatch(/const \[tab, setTab\] = useState/);
    }
  });

  it('l’écran « users » (5e écran à onglets) est couvert', () => {
    expect(PAGE_TABS.users, 'PAGE_TABS.users a disparu alors que /users a des onglets').toEqual([
      'comptes',
      'equipes',
      'candidats',
    ]);
  });
});

// ---------------------------------------------------------------------------
// 7. Gardes de routes
// ---------------------------------------------------------------------------

describe('contrat — gardes de routes', () => {
  it('toute route /admin/* (et /users, /import) porte la garde admin', () => {
    const ADMIN_SCOPED_OUTSIDE_PREFIX = ['/users', '/import'];
    const adminScoped = allRoutes.filter(
      (route) =>
        route.path.startsWith('/admin') || ADMIN_SCOPED_OUTSIDE_PREFIX.includes(route.path),
    );
    expect(adminScoped.length, 'aucune route admin détectée').toBeGreaterThan(5);

    for (const route of adminScoped) {
      expect(
        route.admin,
        `${route.path} est une route d’administration mais n’a pas \`admin: true\` : ` +
          'elle serait accessible à un agent. Ajouter le drapeau dans son module de routes.',
      ).toBe(true);
      expect(
        canAccessAdmin({ role: 'agent' }),
        `${route.path} : la garde admin laisse passer un agent`,
      ).toBe(false);
      expect(
        canAccessAdmin({ role: 'manager' }),
        `${route.path} : la garde admin laisse passer un manager`,
      ).toBe(false);
    }

    // Inversement : aucun drapeau admin hors du préfixe /admin ou de la liste
    // explicite (sinon une route « admin » cachée échappe à la revue).
    const misplaced = allRoutes
      .filter((route) => route.admin)
      .filter(
        (route) =>
          !route.path.startsWith('/admin') && !ADMIN_SCOPED_OUTSIDE_PREFIX.includes(route.path),
      )
      .map((route) => route.path);
    expect(
      misplaced,
      `route(s) admin hors /admin (et hors liste explicite /users, /import) : ${misplaced.join(', ')}`,
    ).toEqual([]);
  });

  it('toute route manager porte la garde manager, et elle seule', () => {
    const managerGuarded = allRoutes.filter((route) => route.manager).map((route) => route.path);
    expect(
      managerGuarded,
      `routes avec \`manager: true\` : ${managerGuarded.join(', ')}. ` +
        'L’espace manager est /manager (ajouter une route scopée doit être un choix explicite).',
    ).toEqual(['/manager']);

    for (const route of managerRoutes) {
      expect(route.manager, `${route.path} : /manager sans garde manager`).toBe(true);
      expect(route.admin, `${route.path} : une route manager ne peut pas être admin`).toBeFalsy();
    }

    expect(canAccessManager({ role: 'manager' }), 'le manager doit entrer dans /manager').toBe(true);
    expect(canAccessManager({ role: 'admin' }), 'un admin global n’entre pas dans /manager').toBe(
      false,
    );
    expect(canAccessManager({ role: 'agent' }), 'un agent n’entre pas dans /manager').toBe(false);
  });

  it('les écrans d’action agent sont sous garde agent, avec l’exception admin du cockpit', () => {
    const agentOnly = allRoutes.filter((route) => route.agentOnly).map((route) => route.path);
    expect(
      [...agentOnly].sort(),
      `routes avec \`agentOnly: true\` : ${[...agentOnly].sort().join(', ')}. ` +
        'Un nouvel écran d’action agent (/phoning-like) doit opter pour AgentRoute, ' +
        'sinon l’admin y entre et la page refuse ensuite chaque action.',
    ).toEqual(['/phoning', '/training']);

    // `canAccessAgent` reste STRICT : seul le cockpit /phoning élargit sa
    // garde à l'admin via `agentAllowAdmin`, pas la matrice de rôles.
    expect(canAccessAgent({ role: 'admin' }), 'canAccessAgent reste strict').toBe(false);

    for (const routePath of agentOnly) {
      const route = routesByPath.get(routePath);
      expect(canAccessAgent({ role: 'agent' }), `${routePath} : l’agent doit passer`).toBe(true);
      // MP-2 : seul /phoning ouvre explicitement le cockpit au manager. Toute
      // autre route agentOnly (dont /training) garde le refus.
      expect(
        canAccessAgent({ role: 'manager' }),
        `${routePath} : canAccessAgent reste strict, même pour un manager`,
      ).toBe(false);
      expect(
        route?.agentAllowManager === true,
        `${routePath} : seul /phoning doit porter agentAllowManager`,
      ).toBe(routePath === '/phoning');
      // C6 : seul /phoning ouvre explicitement le cockpit à l'admin.
      expect(
        route?.agentAllowAdmin === true,
        `${routePath} : seul /phoning doit porter agentAllowAdmin`,
      ).toBe(routePath === '/phoning');
      expect(
        NAV_MATRIX.some((entry) => matrixPath(entry.to) === routePath && entry.role === 'agent'),
        `${routePath} est agentOnly mais n’apparaît pas au menu de l’agent : écran inatteignable`,
      ).toBe(true);
    }
  });

  it('/coaching est réservé à l’encadrement (admin + manager), jamais à l’agent', () => {
    const coaching = routesByPath.get('/coaching');
    expect(coaching, '/coaching doit rester déclarée (deep link d’encadrement)').toBeTruthy();
    expect(coaching?.coachingEditor, '/coaching doit porter `coachingEditor: true`').toBe(true);

    const editors = allRoutes.filter((route) => route.coachingEditor).map((route) => route.path);
    expect(editors, `routes coachingEditor inattendues : ${editors.join(', ')}`).toEqual(['/coaching']);

    expect(canEditCoaching({ role: 'admin' }), 'l’admin édite les revues').toBe(true);
    expect(canEditCoaching({ role: 'manager' }), 'le manager édite ses revues').toBe(true);
    expect(canEditCoaching({ role: 'agent' }), 'un agent n’édite pas de revue').toBe(false);
    expect(
      NAV_MATRIX.some((entry) => matrixPath(entry.to) === '/coaching' && entry.role === 'agent'),
      '/coaching ne doit plus être une entrée de menu agent (redirigé vers ?tab=retours)',
    ).toBe(false);
  });

  it('les quatre drapeaux de garde sont mutuellement exclusifs', () => {
    for (const route of allRoutes) {
      const flags = [
        route.admin ? 'admin' : null,
        route.manager ? 'manager' : null,
        route.agentOnly ? 'agentOnly' : null,
        route.coachingEditor ? 'coachingEditor' : null,
      ].filter(Boolean);
      expect(
        flags.length,
        `${route.path} cumule plusieurs gardes (${flags.join(' + ')}) : ` +
          'routes/index.tsx n’en appliquerait qu’une, les autres seraient ignorées.',
      ).toBeLessThanOrEqual(1);
    }
  });

  it('routes/index.tsx branche chaque drapeau sur la bonne garde', () => {
    for (const [flag, guard] of [
      ['admin', 'AdminRoute'],
      ['manager', 'ManagerRoute'],
      ['agentOnly', 'AgentRoute'],
      ['coachingEditor', 'CoachingEditorRoute'],
    ] as const) {
      expect(
        routesIndexSource,
        `routes/index.tsx n’utilise plus \`route.${flag}\` : la garde ${guard} est morte`,
      ).toContain(`route.${flag}`);

      // Le drapeau doit être immédiatement suivi de SA garde dans le ternaire
      // de `element={…}`. On exclut la clé React (`key={...}`) qui mentionne
      // aussi les drapeaux mais ne monte aucune garde. `AgentRoute` accepte un
      // prop (`allowAdmin`) pour le cockpit /phoning : le motif tolère donc des
      // attributs entre le nom de la garde et `>`.
      const wiring =
        flag === 'agentOnly'
          ? new RegExp(`route\\.${flag}\\s*\\?\\s*<${guard}(?:\\s[^>]*)?>`)
          : new RegExp(`route\\.${flag}\\s*\\?\\s*<${guard}>`);
      expect(
        routesIndexSource,
        `route.${flag} n’est plus relié à <${guard}> : une route marquée ${flag} ` +
          'serait rendue SANS garde (ou avec la garde d’un autre drapeau).',
      ).toMatch(wiring);
    }
    // C6 — le prop qui ouvre /phoning à l'admin est bien transmis ; le retirer
    // remettrait l'admin dehors sans qu'aucun autre test ne le voie.
    expect(
      routesIndexSource,
      'AgentRoute doit recevoir allowAdmin={route.agentAllowAdmin}',
    ).toContain('allowAdmin={route.agentAllowAdmin}');
    expect(
      routesIndexSource,
      'AgentRoute doit recevoir allowManager={route.agentAllowManager}',
    ).toContain('allowManager={route.agentAllowManager}');
    expect(
      routesIndexSource,
      'la route joker « * » doit rester SOUS PrivateRoute (404 authentifiée, jamais publique)',
    ).toContain('<Route path="*" element={<NotFoundPage />} />');
  });

  it('les gardes de routes s’appuient sur les prédicats purs de permissions.ts', () => {
    for (const predicate of [
      'canAccessAdmin(user)',
      'canAccessManager(user)',
      'canAccessAgent(user)',
      'canEditCoaching(user)',
    ]) {
      expect(
        guardsSource,
        `src/routes/guards.tsx ne délègue plus à ${predicate} : la décision de rôle ` +
          'est dupliquée et peut diverger de la matrice de navigation',
      ).toContain(predicate);
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Contrat manager MP-2/MP-3 — prospection personnelle, pas administration
// ---------------------------------------------------------------------------

describe('contrat — navigation manager (prospection personnelle)', () => {
  const managerEntries = navigationForRole({ role: 'manager' });
  const managerPaths = managerEntries.map((entry) => matrixPath(entry.to));

  it('le manager voit SES six destinations, dans l’ordre de sa journée', () => {
    expect(managerPaths).toEqual([
      '/today',
      '/phoning',
      '/contacts',
      '/affaires',
      '/manager',
      '/chat',
    ]);
    expect(managerEntries).toHaveLength(6);
    expect(navigationSectionsForRole({ role: 'manager' })).toHaveLength(3);
  });

  it('chaque destination manager est déclarée et admise par sa garde', () => {
    for (const path of managerPaths) {
      expect(declaredPaths.has(path), `${path} n’est déclarée par aucun module`).toBe(true);
    }
    // Les quatre gestes de prospection partagent les routes agent, avec la
    // même garde élargie explicitement au manager.
    for (const path of ['/today', '/phoning', '/contacts', '/affaires']) {
      const route = routesByPath.get(path);
      expect(route, `${path} doit rester une route déclarée`).toBeTruthy();
      if (route?.agentOnly) {
        expect(
          route.agentAllowManager,
          `${path} est agentOnly : sans agentAllowManager, le lien manager est mort`,
        ).toBe(true);
      } else {
        // Route partagée non gardée : la matrice et la route restent alignées.
        expect(route?.admin, `${path} ne doit pas être admin`).toBeFalsy();
        expect(route?.manager, `${path} ne doit pas devenir une route /manager`).toBeFalsy();
      }
    }
  });

  it('/phoning est ouvert au manager, /training reste strictement agent', () => {
    const phoning = routesByPath.get('/phoning');
    expect(phoning?.agentOnly).toBe(true);
    expect(phoning?.agentAllowManager, '/phoning doit ouvrir le cockpit au manager').toBe(true);
    expect(
      managerEntries.some((entry) => matrixPath(entry.to) === '/phoning'),
      'le manager doit voir « Appeler » dans sa matrice',
    ).toBe(true);

    const training = routesByPath.get('/training');
    expect(training?.agentOnly, '/training reste un écran agent').toBe(true);
    expect(
      training?.agentAllowManager,
      '/training ne doit JAMAIS être ouvert au manager',
    ).toBeFalsy();
    expect(
      managerEntries.some((entry) => matrixPath(entry.to) === '/training'),
      'Formation ne doit pas apparaître dans la navigation manager',
    ).toBe(false);
    // `canAccessAgent` reste strict : c'est la route, pas le prédicat, qui
    // porte l'exception manager.
    expect(canAccessAgent({ role: 'manager' })).toBe(false);
  });

  it('la barre mobile du manager reprend ses quatre destinations de prospection', () => {
    expect(MOBILE_AGENT_TABS.map((tab) => tab.to)).toEqual([
      '/today',
      '/phoning',
      '/contacts',
      '/affaires',
    ]);
    expect(MOBILE_AGENT_TABS).toHaveLength(4);
    const managerPathSet = new Set(managerPaths);
    for (const tab of MOBILE_AGENT_TABS) {
      expect(
        managerPathSet.has(tab.to),
        `${tab.to} est dans la barre mobile mais absent de la matrice manager`,
      ).toBe(true);
    }
    // Le shell monte la barre pour agent ET manager, jamais pour un admin.
    expect(read('src/components/layout/Layout.tsx')).toContain(
      '(canAccessAgent || canAccessManager) && <MobileTabBar />',
    );
  });

  it('aucune entrée admin ne fuit vers le manager', () => {
    expect(managerPaths.some((path) => path.startsWith('/admin'))).toBe(false);
    expect(managerPaths).not.toContain('/users');
    expect(managerPaths).not.toContain('/import');
    // Les compteurs admin et agent ne sont pas rognés par l'ajout manager.
    expect(navigationForRole({ role: 'admin' })).toHaveLength(ADMIN_NAV_ENTRY_COUNT);
    expect(navigationForRole({ role: 'agent' })).toHaveLength(7);
  });
});
