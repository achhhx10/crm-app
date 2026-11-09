import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { counterBadgeFor } from '../../src/components/layout/Sidebar';
import {
  NAV_MATRIX,
  navigationForRole,
  navigationSectionsForRole,
  pageTitleForPath,
} from '../../src/lib/permissions';

/**
 * VAGUE 3 — navigation en sections.
 *
 * Deux invariants ne doivent jamais dépendre du rendu React :
 *   1. le regroupement est exhaustif (aucune entrée ne disparaît quand une
 *      section est repliée) ;
 *   2. un badge est résolu à partir de la DESTINATION de son entrée, pas de
 *      son rang dans une section (sinon déplacer « Relances » déplacerait le
 *      badge sur « Prospection »).
 */

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(join(projectRoot, relative), 'utf8');
const sidebarSource = read('src/components/layout/Sidebar.tsx');
const headerSource = read('src/components/layout/Header.tsx');

describe('VAGUE 3 — sections repliables de la Sidebar', () => {
  it('la Sidebar consomme le regroupement par section, pas une liste à plat', () => {
    expect(sidebarSource).toContain('navigationSectionsForRole');
    expect(sidebarSource).toContain('{navSections.map(({ section, entries }, index) => (');
    expect(sidebarSource).toContain('{entries.map(renderLink)}');
    // Le filtre de recherche local a été retiré (décision propriétaire) :
    // aucune entrée n'est masquée ni filtrée par un champ de saisie.
    expect(sidebarSource).not.toContain('sidebar-nav-filter');
    expect(sidebarSource).not.toContain('filterNavigationSections');
    expect(sidebarSource).not.toContain('Aucune entrée ne correspond');
    // Plus de libellé fourre-tout : chaque titre vient de la section.
    expect(sidebarSource).not.toContain("'Administration'");
    expect(sidebarSource).not.toContain("'Mon espace'");
  });

  it('chaque titre est discret, repliable et annoncé aux lecteurs d’écran', () => {
    expect(sidebarSource).toContain('<section aria-labelledby={`${id}-title`}');
    expect(sidebarSource).toContain('aria-expanded={open}');
    expect(sidebarSource).toContain('aria-controls={itemsId}');
    expect(sidebarSource).toContain('{title}');
    // Replié, le contenu n'est pas seulement masqué visuellement.
    expect(sidebarSource).toContain("!open && 'hidden'");
  });

  it('conserve le tiroir mobile : aria-expanded, Échap et fermeture au clic', () => {
    expect(headerSource).toContain('aria-expanded={sidebarOpen}');
    expect(headerSource).toContain('aria-controls={SIDEBAR_ID}');
    expect(sidebarSource).toContain('id={SIDEBAR_ID}');
    expect(sidebarSource).toContain("event.key === 'Escape'");
    expect(sidebarSource).toContain('onClick={handleNavClick}');
  });

  it('aucune entrée n’est perdue par le regroupement, quel que soit le rôle', () => {
    for (const role of ['agent', 'admin', 'manager'] as const) {
      const flat = navigationForRole({ role });
      const grouped = navigationSectionsForRole({ role }).flatMap((group) => group.entries);
      expect(grouped.map((entry) => entry.to)).toEqual(flat.map((entry) => entry.to));
      expect(grouped.map((entry) => entry.label)).toEqual(flat.map((entry) => entry.label));
    }
  });

  it('chaque entrée de la matrice appartient à une section et une seule', () => {
    for (const entry of NAV_MATRIX) {
      expect(entry.section, entry.label).toBeTruthy();
      const groups = navigationSectionsForRole({ role: entry.role }).filter((group) =>
        group.entries.includes(entry),
      );
      expect(groups, `${entry.role}/${entry.label}`).toHaveLength(1);
    }
  });

  it('le contrat route → titre reste vrai après regroupement', () => {
    // Un chemin partagé par deux rôles n'a qu'un titre d'écran : la matrice
    // fait foi (première entrée), et aucun chemin ne doit retomber sur « CRM ».
    for (const path of new Set(NAV_MATRIX.map((entry) => entry.to.split('?')[0]))) {
      expect(pageTitleForPath(path), path).toBeTruthy();
      expect(pageTitleForPath(path), path).not.toBe('CRM');
    }
    // L'éditeur de revues n'est plus au menu mais garde son titre d'écran
    // pour le deep link : il vit désormais dans NON_NAV_TITLES.
    expect(pageTitleForPath('/coaching')).toBe('Revues d’appels');
  });
});

describe('VAGUE 3 — badges attachés à la bonne entrée', () => {
  const agentEntries = navigationForRole({ role: 'agent' });
  const adminEntries = navigationForRole({ role: 'admin' });
  const managerEntries = navigationForRole({ role: 'manager' });

  it('le badge relances ne vit que sur l’entrée /followups', () => {
    const holders = agentEntries
      .map((entry) => [entry, counterBadgeFor(entry, 4, 0)] as const)
      .filter(([, badge]) => badge !== null)
      .map(([entry]) => entry.key);
    expect(holders).toEqual(['agent-followups']);
  });

  it('le badge non-lus ne vit que sur l’entrée /chat du rôle', () => {
    const holders = (entries: typeof agentEntries) =>
      entries
        .map((entry) => [entry, counterBadgeFor(entry, 0, 3)] as const)
        .filter(([, badge]) => badge !== null)
        .map(([entry]) => entry.key);
    expect(holders(agentEntries)).toEqual(['agent-messages']);
    expect(holders(adminEntries)).toEqual(['admin-messages']);
    expect(holders(managerEntries)).toEqual(['manager-messages']);
  });

  it('un compteur nul ou négatif ne produit aucun badge', () => {
    const followups = agentEntries.find((entry) => entry.to === '/followups')!;
    const chat = agentEntries.find((entry) => entry.to === '/chat')!;
    expect(counterBadgeFor(followups, 0, 0)).toBeNull();
    expect(counterBadgeFor(followups, -1, 0)).toBeNull();
    expect(counterBadgeFor(chat, 0, 0)).toBeNull();
  });

  it('déplacer une entrée de section ne déplace pas son badge', () => {
    const followups = agentEntries.find((entry) => entry.to === '/followups')!;
    const moved = { ...followups, section: 'Vendre' as const };
    expect(counterBadgeFor(moved, 4, 0)).toEqual(counterBadgeFor(followups, 4, 0));
    expect(counterBadgeFor(moved, 4, 0)?.ariaLabel).toBe('4 relances à faire');
  });

  it('le badge N1 reste accroché à la clé agent-training', () => {
    expect(sidebarSource).toContain("item.key === 'agent-training'");
    expect(sidebarSource).toContain('trainingBadgeFor(trainingStatus)');
    expect(agentEntries.filter((entry) => entry.key === 'agent-training')).toHaveLength(1);
  });
});
