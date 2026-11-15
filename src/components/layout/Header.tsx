import React from 'react';
import { useLocation } from 'react-router-dom';
import { useMotionValueEvent, useScroll } from 'motion/react';
import { Menu, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { cn } from '../../lib/utils';
import { pageTitleForPath } from '../../lib/permissions';
import { NotificationBell } from '../NotificationBell';
import { ReportProblemButton } from '../report/ReportProblemButton';
import { SearchTrigger } from '../search/SearchTrigger';
import { AppearanceMenu } from '../ui/dark-mode-toggle';

interface HeaderProps {
  onMenuClick?: () => void;
  /** Desktop-only rail/expand toggle; the mobile drawer keeps its own button. */
  onToggleCollapse?: () => void;
  collapsed?: boolean;
  /** État réel du tiroir mobile, pour `aria-expanded`. */
  sidebarOpen?: boolean;
  /** Ouvre la recherche globale (⌘K). */
  onSearch?: () => void;
}

/** Identifiant du tiroir mobile, référencé par `aria-controls`. */
export const SIDEBAR_ID = 'app-sidebar';

// Pages whose content renders its own visible <h1> (title + counts + actions);
// for these the sticky bar shows controls only, so the page keeps a single h1.
// `/training` (Formation : onglets Parcours / Mes retours), `/coaching`
// (Revues d'appels, éditeur admin + manager) et `/admin/formation` (console de
// l'encadrant) en font partie : elles affichent leur propre titre. Le libellé
// de repli reste celui de la matrice (`pageTitleForPath`) : « Formation » pour
// `/training`, « Revues d'appels » pour `/coaching`. `/terrain` et
// `/admin/health` aussi : leur en-tête ne doit plus dire « CRM » ni produire
// un second h1.
const OWN_HEADER_ROUTES = new Set([
  '/contacts',
  // `/users` porte son PageHeader (« Équipe ») : la barre collante ne doit
  // pas produire un second h1.
  '/users',
  // `/affaires` porte son propre h1 (« Ventes ») et sa vue Liste/Kanban :
  // la barre collante ne doit pas produire un second h1.
  '/affaires',
  '/today',
  // Le poste d'appel porte désormais son PageHeader (« Poste d’appel ») :
  // la barre collante ne doit pas produire un second h1 « Prospection ».
  '/phoning',
  '/followups',
  '/settings',
  '/training',
  '/coaching',
  '/admin/formation',
  '/admin/production',
  '/admin/catalogue',
  // `/admin/attribution` porte son PageHeader (« Attribution des prospects ») :
  // la barre collante ne doit pas produire un second h1.
  '/admin/attribution',
  // `/admin/repartition` porte son PageHeader (« Répartition ») : même règle,
  // un seul h1 par écran.
  '/admin/repartition',
  '/manager',
  '/admin/live',
  '/admin/pilotage',
  '/admin/conformite',
  '/admin/campaigns',
  '/admin/scripts',
  '/admin/health',
  '/terrain',
]);

// Les fiches (prospect, agent) rendent leur propre h1 dynamique.
const OWN_HEADER_PREFIXES = ['/contacts/', '/admin/agents/'] as const;

export function Header({
  onMenuClick,
  onToggleCollapse,
  collapsed = false,
  sidebarOpen = false,
  onSearch,
}: HeaderProps) {
  const location = useLocation();
  const { scrollY } = useScroll();
  const [scrolled, setScrolled] = React.useState(false);

  useMotionValueEvent(scrollY, 'change', (y) => {
    setScrolled(y > 8);
  });

  const hasOwnH1 =
    OWN_HEADER_ROUTES.has(location.pathname) ||
    OWN_HEADER_PREFIXES.some((prefix) => location.pathname.startsWith(prefix));
  // Source unique : la matrice de navigation. Aucun titre inventé (« CRM »)
  // et aucun h1 en double sur les écrans qui portent déjà le leur.
  const title = hasOwnH1 ? null : pageTitleForPath(location.pathname);

  return (
    <header
      data-app-header
      className={cn(
        'sticky top-0 z-30 flex h-16 items-center border-b bg-background/85 px-4 backdrop-blur-xl transition-colors duration-150 md:px-6',
        scrolled ? 'border-border shadow-[0_8px_24px_rgba(0,0,0,0.08)]' : 'border-transparent',
      )}
    >
      <button
        onClick={onMenuClick}
        aria-label={sidebarOpen ? 'Fermer le menu de navigation' : 'Ouvrir le menu de navigation'}
        aria-expanded={sidebarOpen}
        aria-controls={SIDEBAR_ID}
        className="mr-2 min-h-[44px] min-w-[44px] rounded-md p-2 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground lg:hidden"
      >
        <Menu className="h-5 w-5" />
      </button>
      <button
        onClick={onToggleCollapse}
        aria-label={collapsed ? 'Déplier la barre latérale' : 'Replier la barre latérale'}
        aria-expanded={!collapsed}
        className="mr-2 hidden min-h-[44px] min-w-[44px] items-center justify-center rounded-md p-2 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground lg:flex"
      >
        {collapsed ? <PanelLeftOpen className="h-5 w-5" /> : <PanelLeftClose className="h-5 w-5" />}
      </button>
      {title && <h1 className="min-w-0 truncate font-display text-[17px] font-semibold tracking-[-0.025em]">{title}</h1>}
      <div className="ml-auto flex shrink-0 items-center gap-2">
        <SearchTrigger onClick={onSearch} />
        <ReportProblemButton />
        <NotificationBell />
        {/* Thème + densité sans quitter l'écran courant. */}
        <AppearanceMenu />
      </div>
    </header>
  );
}
