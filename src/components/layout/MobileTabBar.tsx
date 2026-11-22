import React from 'react';
import { NavLink } from 'react-router-dom';
import { Handshake, ListChecks, PhoneCall, Users, type LucideIcon } from 'lucide-react';
import { cn } from '../../lib/utils';
import { FOCUS_RING } from '../ui/focus';

/**
 * BARRE DE NAVIGATION MOBILE DE L'AGENT.
 *
 * Les agents appellent depuis leur téléphone personnel : le tiroir de la
 * sidebar demande deux gestes (ouvrir, choisir) avant chaque écran. Cette
 * barre fixe donne les QUATRE destinations du quotidien en un seul tap.
 *
 * Elle est rendue par le shell (`Layout`) pour un agent ET pour un manager :
 * depuis MP-2, le manager prospecte un portefeuille personnel et utilise les
 * mêmes quatre destinations. Un admin ne la voit jamais, même s'il ouvre une
 * route partagée (`/contacts`, `/affaires`).
 *
 * Contraintes tenues ici :
 *   - visible uniquement sous `md` (`md:hidden`), la sidebar reprend la main
 *     sur tablette/desktop ;
 *   - cible tactile ≥ 44 px (ici 52 px de haut) ;
 *   - état actif visible (couleur primaire + pastille) ET annoncé
 *     (`aria-current="page"`, posé par `NavLink`) ;
 *   - zone sûre iPhone respectée via `env(safe-area-inset-bottom)`.
 */

export interface MobileTabEntry {
  key: string;
  to: string;
  /** Libellé COURT : il doit tenir sur un quart de largeur d'écran. */
  label: string;
  icon: LucideIcon;
}

/**
 * Les quatre écrans les plus utilisés par un agent, dans l'ordre de sa
 * journée. Les autres entrées (Relances, Formation, Messagerie) restent
 * accessibles par le tiroir de la sidebar.
 */
export const MOBILE_AGENT_TABS: readonly MobileTabEntry[] = [
  { key: 'agent-today', to: '/today', label: 'Aujourd’hui', icon: ListChecks },
  { key: 'agent-phoning', to: '/phoning', label: 'Appeler', icon: PhoneCall },
  { key: 'agent-contacts', to: '/contacts', label: 'Prospects', icon: Users },
  { key: 'affaires', to: '/affaires', label: 'Ventes', icon: Handshake },
] as const;

/** Identifiant stable, utile aux tests et à `aria-controls`. */
export const MOBILE_TAB_BAR_ID = 'agent-mobile-tab-bar';

const MOBILE_TOUR: Record<string, string> = {
  '/today': 'mobile-nav-today',
};

export function MobileTabBar() {
  return (
    <nav
      id={MOBILE_TAB_BAR_ID}
      aria-label="Navigation rapide agent"
      data-testid="mobile-tab-bar"
      data-tour="mobile-nav"
      className="fixed inset-x-0 bottom-0 z-20 border-t border-border bg-sidebar/95 backdrop-blur-xl md:hidden"
      style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
    >
      <ul className="mx-auto grid max-w-lg grid-cols-4">
        {MOBILE_AGENT_TABS.map((tab) => {
          const Icon = tab.icon;
          return (
            <li key={tab.key}>
              <NavLink
                to={tab.to}
                data-testid={`mobile-tab-${tab.key}`}
                data-tour={MOBILE_TOUR[tab.to]}
                className={({ isActive }) =>
                  cn(
                    'flex min-h-[52px] min-w-[44px] flex-col items-center justify-center gap-0.5 px-1 py-1.5 text-[11px] font-medium transition-colors',
                    FOCUS_RING,
                    isActive
                      ? 'text-primary'
                      : 'text-muted-foreground hover:text-foreground',
                  )
                }
              >
                {({ isActive }) => (
                  <>
                    <span
                      className={cn(
                        'flex h-7 w-10 items-center justify-center rounded-full transition-colors',
                        isActive && 'bg-primary/10',
                      )}
                    >
                      <Icon className="h-[18px] w-[18px]" aria-hidden="true" />
                    </span>
                    <span className="max-w-full truncate leading-none">{tab.label}</span>
                  </>
                )}
              </NavLink>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
