import React from 'react';
import { useLocation } from 'react-router-dom';
import { useMotionValueEvent, useScroll } from 'motion/react';
import { Menu, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { cn } from '../../lib/utils';
import { NotificationBell } from '../NotificationBell';

const pageTitles: Record<string, string> = {
  '/': 'Tableau de bord',
  '/pipeline': 'Pipeline de vente',
  '/contacts': 'Prospects',
  '/phoning': 'Mon poste',
  '/today': 'Ma journée',
  '/contacts/:id': 'Fiche prospect',
  '/followups': 'Relances & suivi',
  '/deals': 'Deals',
  '/calls': 'Appels',
  '/referrals': 'Recommandations',
  '/chat': 'Chat interne',
  // V2 lot 2 : « Formation » est l'ACADÉMIE (`/training`). Les revues
  // d'appels gardent leur propre libellé — elles restent accessibles, mais
  // elles ne sont plus le point d'entrée de la formation.
  '/training': 'Formation',
  '/coaching': 'Revues d’appels',
  '/import': 'Import de prospects',
  // V2 lot 2 : « Équipe » (comptes) et « Formation » (console N1 de
  // l'encadrant) sont deux écrans distincts — l'en-tête doit le dire aussi.
  '/users': 'Équipe',
  '/admin/formation': 'Formation',
  '/admin/production': 'Production & commissions',
  '/admin/catalogue': 'Catalogue',
  '/manager': 'Mon équipe',
  '/admin/live': 'Supervision',
  '/admin/pilotage': 'Pilotage',
  '/admin/conformite': 'Conformité',
  '/admin/campaigns': 'Campagnes & scripts',
  '/admin/scripts': 'Scripts',
  '/settings': 'Paramètres',
};

interface HeaderProps {
  onMenuClick?: () => void;
  /** Desktop-only rail/expand toggle; the mobile drawer keeps its own button. */
  onToggleCollapse?: () => void;
  collapsed?: boolean;
}

// Pages whose content renders its own visible <h1> (title + counts + actions);
// for these the sticky bar shows controls only, so the page keeps a single h1.
// `/training` (l'académie) et `/admin/formation` (la console de l'encadrant)
// en font partie : elles affichent leur propre titre.
const OWN_HEADER_ROUTES = new Set([
  '/contacts',
  '/today',
  '/followups',
  '/settings',
  '/training',
  '/coaching',
  '/admin/formation',
  '/admin/production',
  '/admin/catalogue',
  '/manager',
  '/admin/live',
  '/admin/pilotage',
  '/admin/conformite',
  '/admin/campaigns',
  '/admin/scripts',
]);

export function Header({ onMenuClick, onToggleCollapse, collapsed = false }: HeaderProps) {
  const location = useLocation();
  const { scrollY } = useScroll();
  const [scrolled, setScrolled] = React.useState(false);

  useMotionValueEvent(scrollY, 'change', (y) => {
    setScrolled(y > 8);
  });

  const hasOwnH1 = OWN_HEADER_ROUTES.has(location.pathname) || location.pathname.startsWith('/contacts/');
  const title = hasOwnH1
    ? ''
    : location.pathname.startsWith('/admin/agents/')
      ? 'Vue agent — lecture seule'
      : (pageTitles[location.pathname] || 'CRM');

  return (
    <header
      className={cn(
        'sticky top-0 z-30 flex h-16 items-center border-b px-6 transition-[box-shadow,background-color] duration-300',
        scrolled
          ? 'border-b bg-background/90 shadow-card backdrop-blur supports-[backdrop-filter]:bg-background/70 dark:shadow-card-dark'
          : 'border-transparent bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60'
      )}
    >
      <button
        onClick={onMenuClick}
        aria-label="Menu de navigation"
        aria-expanded={false}
        className="mr-3 min-h-[44px] min-w-[44px] rounded-lg p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground lg:hidden"
      >
        <Menu className="h-5 w-5" />
      </button>
      <button
        onClick={onToggleCollapse}
        aria-label={collapsed ? 'Déplier la barre latérale' : 'Replier la barre latérale'}
        aria-expanded={!collapsed}
        className="mr-3 hidden min-h-[44px] min-w-[44px] items-center justify-center rounded-lg p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground lg:flex"
      >
        {collapsed ? <PanelLeftOpen className="h-5 w-5" /> : <PanelLeftClose className="h-5 w-5" />}
      </button>
      {!hasOwnH1 && <h1 className="text-xl font-semibold tracking-tight">{title}</h1>}
      <div className="ml-auto">
        <NotificationBell />
      </div>
    </header>
  );
}
