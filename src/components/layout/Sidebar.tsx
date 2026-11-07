import React, { useCallback, useEffect, useState } from 'react';
import { NavLink, Link, useNavigate } from 'react-router-dom';
import { FileText, Flag, GitBranch, ShieldCheck, LogOut, Users, PhoneCall, BellRing, Settings, Radio, ListChecks, Gauge, Megaphone, MessageSquare, GraduationCap, Headphones, LayoutDashboard, Upload, Factory, Tags, UserCog, ChevronDown, UserRoundPlus, Search } from 'lucide-react';
import { DarkModeToggle } from '../ui/dark-mode-toggle';
import { SIDEBAR_ID } from './Header';
import { api, FOLLOWUPS_CHANGED_EVENT, type TrainingMyTraining } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { navigationSectionsForRole, roleLabel, type NavEntry, type NavSectionGroup } from '../../lib/permissions';
import { cn } from '../../lib/utils';
import { BrandLogo } from '../brand/BrandLogo';
import { FOCUS_RING } from '../ui/focus';
import { CHAT_UNREAD_EVENT } from '../../hooks/useChat';
import { chatBadgeLabel } from '../chat/mentions';

/**
 * Icônes de la matrice de navigation.
 *
 * La matrice vit dans `lib/permissions.ts` (pure, testable sans DOM) ; ce
 * composant ne fait que lui associer une icône. Une clé sans icône retombe sur
 * un point neutre : ajouter une entrée de nav ne peut pas casser la sidebar.
 */
const NAV_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  'agent-today': ListChecks,
  'agent-training': GraduationCap,
  'agent-coaching': Headphones,
  'agent-phoning': PhoneCall,
  'agent-contacts': Users,
  'agent-messages': MessageSquare,
  'agent-followups': BellRing,
  'admin-dashboard': LayoutDashboard,
  'admin-today': ListChecks,
  'admin-pilotage': Gauge,
  'admin-supervision': Radio,
  'admin-prospects': Users,
  'admin-attribution': UserRoundPlus,
  'admin-import': Upload,
  'admin-team': Users,
  'admin-training': GraduationCap,
  'admin-production': Factory,
  'admin-catalogue': Tags,
  'manager-home': UserCog,
  'admin-prospection': GitBranch,
  'admin-campaigns': Megaphone,
  'admin-scripts': FileText,
  'admin-messages': MessageSquare,
  'admin-compliance': ShieldCheck,
  'admin-moderation': Flag,
};

/**
 * BADGE N1 DE LA BARRE LATÉRALE.
 *
 * Il ne raconte pas une histoire différente du gate : `canCall` est la valeur
 * EXACTE que le middleware de phoning vérifie. Tant qu'elle est fausse, le
 * badge affiche la progression du parcours (et non un « N1 » trompeur) ;
 * quand elle est vraie, il l'annonce comme validée même si des modules ont été
 * validés par équivalence (`admin_override`).
 */
export interface TrainingBadgeModel {
  label: string;
  ariaLabel: string;
  title: string;
  tone: 'success' | 'progress' | 'unknown';
  chipClass: string;
  dotClass: string;
}

export function trainingBadgeFor(
  status: TrainingMyTraining['status'] | null,
): TrainingBadgeModel {
  if (!status) {
    return {
      label: 'N1',
      ariaLabel: 'Formation N1 : état en cours de chargement',
      title: 'Formation N1',
      tone: 'unknown',
      chipClass: 'border-border bg-muted/50 text-muted-foreground',
      dotClass: 'bg-muted-foreground/50',
    };
  }

  if (status.canCall) {
    return {
      label: 'N1 ✓',
      ariaLabel: 'Formation N1 validée — poste d’appel ouvert',
      title: 'N1 validée — le poste d’appel est ouvert',
      tone: 'success',
      chipClass: 'border-success/40 bg-success/10 text-success',
      dotClass: 'bg-success',
    };
  }

  const total = status.modules.total;
  const completed = status.modules.completed;
  const percent = total > 0 ? Math.min(100, Math.max(0, Math.round((completed / total) * 100))) : 0;
  return {
    label: total > 0 ? `N1 ${percent} %` : 'N1',
    ariaLabel:
      total > 0
        ? `Formation N1 : ${percent} % du parcours, ${completed} module${completed > 1 ? 's' : ''} sur ${total} — poste d’appel fermé`
        : 'Formation N1 à commencer — poste d’appel fermé',
    title:
      total > 0
        ? `N1 en cours — ${completed}/${total} modules. Le poste d’appel reste fermé.`
        : 'N1 à commencer — le poste d’appel reste fermé.',
    tone: 'progress',
    chipClass: 'border-warning/40 bg-warning/10 text-warning',
    dotClass: 'bg-warning',
  };
}

export interface NavCounterBadge {
  count: number;
  ariaLabel: string;
}

/**
 * Badge compteur d'une entrée.
 *
 * La décision est prise sur la DESTINATION de l'entrée, jamais sur son rang
 * dans une section : déplacer « Relances & suivi » d'une section à l'autre ne
 * peut donc pas déplacer son badge sur une autre ligne, ni l'attacher à un
 * titre de section.
 */
export function counterBadgeFor(
  item: Pick<NavEntry, 'to'>,
  dueCount: number,
  chatUnread: number,
): NavCounterBadge | null {
  const count = item.to === '/followups' ? dueCount : item.to === '/chat' ? chatUnread : 0;
  if (count <= 0) return null;
  const ariaLabel =
    item.to === '/chat'
      ? `${count} message${count > 1 ? 's' : ''} non lu${count > 1 ? 's' : ''}`
      : `${count} relance${count > 1 ? 's' : ''} à faire`;
  return { count, ariaLabel };
}

interface NavSectionProps {
  title: string;
  id: string;
  collapsed: boolean;
  children: React.ReactNode;
}

/**
 * Section repliable de la barre latérale.
 *
 * Le titre est un bouton (repli clavier/souris), ouvert par défaut : aucune
 * entrée n'est cachée au premier rendu. En mode rail desktop, les titres
 * disparaissent et les entrées restent visibles même si la section avait été
 * repliée sur mobile.
 */
function NavSection({ title, id, collapsed, children }: NavSectionProps) {
  const [open, setOpen] = useState(true);
  const itemsId = `${id}-items`;
  return (
    <section aria-labelledby={`${id}-title`} data-section={title}>
      <button
        type="button"
        id={`${id}-title`}
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-controls={itemsId}
        className={cn(
          'mb-1.5 flex min-h-11 w-full items-center gap-2 rounded-md px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground/80 transition-colors hover:text-foreground',
          FOCUS_RING,
          collapsed && 'lg:hidden',
        )}
      >
        <span className="truncate">{title}</span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'ml-auto h-3 w-3 shrink-0 transition-transform duration-200',
            !open && '-rotate-90',
          )}
        />
      </button>
      <div
        id={itemsId}
        className={cn('space-y-1', !open && 'hidden', collapsed && 'lg:block')}
      >
        {children}
      </div>
    </section>
  );
}

/** Normalise une recherche : casse et accents ignorés (« equipe » → « Équipe »). */
export function normalizeNavQuery(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * Filtre LOCAL du menu — la matrice de permissions n'est jamais modifiée.
 *
 * La recherche porte sur le libellé et la destination, pas sur la section :
 * chercher « equipe » doit trouver « Équipe » même si l'accent est absent.
 * Une section sans résultat disparaît ; l'ordre des entrées survivantes est
 * celui de la matrice.
 */
export function filterNavigationSections(
  sections: readonly NavSectionGroup[],
  query: string,
): NavSectionGroup[] {
  const needle = normalizeNavQuery(query);
  if (!needle) return [...sections];
  return sections
    .map(({ section, entries }) => ({
      section,
      entries: entries.filter((entry) =>
        normalizeNavQuery(`${entry.label} ${entry.to}`).includes(needle),
      ),
    }))
    .filter((group) => group.entries.length > 0);
}

interface SidebarProps {
  isOpen?: boolean;
  onClose?: () => void;
  /**
   * Icon-only rail on desktop, toggled from the Header. Every collapsed style
   * is emitted as an `lg:` variant so the mobile drawer keeps full labels
   * whatever this state is.
   */
  collapsed?: boolean;
}

export function Sidebar({ isOpen = false, onClose, collapsed = false }: SidebarProps) {
  const navigate = useNavigate();
  // Le rôle vient du contexte d'authentification (déjà normalisé en
  // admin/agent), plus jamais d'une lecture directe de `crm_user`.
  const { user, role, logout } = useAuth();
  // Source unique : la matrice de `lib/permissions.ts`. Un admin ne reçoit
  // jamais les entrées agent (phoning, suivi) et inversement. Les entrées sont
  // déjà groupées par section, dans l'ordre de la matrice.
  const navSections = navigationSectionsForRole(user);
  /** Filtre local : il ne change que l'affichage, jamais la matrice de droits. */
  const [navQuery, setNavQuery] = useState('');
  const visibleSections = filterNavigationSections(navSections, navQuery);

  const [dueCount, setDueCount] = useState(0);
  const [chatUnread, setChatUnread] = useState(0);
  /**
   * État N1 de l'agent. Un admin ne le demande jamais : la navigation admin
   * n'a pas d'entrée Formation agent, et son propre statut n'a pas de sens ici.
   */
  const [trainingStatus, setTrainingStatus] = useState<TrainingMyTraining['status'] | null>(null);

  // Pendant une fenêtre de quota (429), les badges ne tirent PAS : le serveur a
  // demandé une pause globale, et un compteur légèrement périmé vaut mieux
  // qu'un refus prolongé. `request()` refuse de toute façon ; ce garde évite en
  // plus de réveiller inutilement les promesses.
  const loadDueCount = useCallback(() => {
    if (api.isRateLimited()) return;
    api.calls.dueCount()
      .then(res => setDueCount(res?.total ?? 0))
      .catch(() => setDueCount(0));
  }, []);

  const loadChatUnread = useCallback(() => {
    if (api.isRateLimited()) return;
    api.chat.unread()
      .then(res => setChatUnread(res?.total ?? 0))
      .catch(() => setChatUnread(0));
  }, []);

  /**
   * Le badge N1 se rafraîchit lentement (5 min) : une certification change à
   * l'échelle de la journée, pas de la seconde. Aucun tir pendant une fenêtre
   * de quota, comme les autres badges.
   */
  useEffect(() => {
    if (role !== 'agent') {
      setTrainingStatus(null);
      return;
    }
    let cancelled = false;
    const loadTraining = () => {
      if (api.isRateLimited()) return;
      api.training.me()
        .then((res) => {
          if (!cancelled) setTrainingStatus(res.status);
        })
        .catch(() => {
          if (!cancelled) setTrainingStatus(null);
        });
    };
    loadTraining();
    const timer = window.setInterval(loadTraining, 300_000);
    window.addEventListener('focus', loadTraining);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', loadTraining);
    };
  }, [role]);

  useEffect(() => {
    loadDueCount();
    loadChatUnread();
    const timer = setInterval(loadDueCount, 60_000);
    // Repli sans SSE : le chat pousse `CHAT_UNREAD_EVENT` à chaque message, et
    // ce polling couvre le cas où l'onglet est resté ouvert sans flux. Le
    // badge ne peut donc pas rester bloqué sur un compteur périmé.
    const chatTimer = setInterval(loadChatUnread, 30_000);
    const onFocus = () => {
      loadDueCount();
      loadChatUnread();
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener(CHAT_UNREAD_EVENT, loadChatUnread);
    // Une relance reportée/traitée sur `/followups` met le badge à jour sans
    // attendre le prochain polling. Une seule requête, même total serveur.
    window.addEventListener(FOLLOWUPS_CHANGED_EVENT, loadDueCount);
    return () => {
      clearInterval(timer);
      clearInterval(chatTimer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener(CHAT_UNREAD_EVENT, loadChatUnread);
      window.removeEventListener(FOLLOWUPS_CHANGED_EVENT, loadDueCount);
    };
  }, [loadDueCount, loadChatUnread]);

  // Tiroir mobile : Échap le ferme, comme un dialogue. L'écouteur n'existe que
  // pendant l'ouverture — pas de handler permanent sur une sidebar fermée.
  useEffect(() => {
    if (!isOpen || !onClose) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const handleLogout = () => {
    logout();
    navigate('/login');
  };

  const handleNavClick = () => {
    if (onClose) onClose();
  };

  const renderLink = (item: NavEntry) => {
    const Icon = NAV_ICONS[item.key] ?? MessageSquare;
    const badge = counterBadgeFor(item, dueCount, chatUnread);
    // Le badge N1 n'est PAS un compteur : il vit sur l'entrée Formation et
    // reflète le gate `canCall`, jamais un total d'équipe.
    const trainingBadge = item.key === 'agent-training' ? trainingBadgeFor(trainingStatus) : null;
    return (
    <NavLink
      key={item.to}
      to={item.to}
      end={item.end}
      onClick={handleNavClick}
      title={collapsed ? item.label : undefined}
      className={({ isActive }) =>
        cn(
          'group relative flex min-h-11 items-center gap-3 rounded-md px-2.5 py-2 text-[13px] font-medium transition-colors duration-150',
          FOCUS_RING,
          collapsed && 'lg:justify-center lg:px-0',
          isActive
            ? 'bg-accent text-foreground'
            : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground',
        )
      }
    >
      {({ isActive }) => (
        <>
          <span
            className={cn(
              'flex h-8 w-8 shrink-0 items-center justify-center rounded-md transition-colors duration-150',
              isActive
                ? 'bg-primary/10 text-primary'
                : 'bg-muted/50 text-muted-foreground group-hover:bg-muted group-hover:text-foreground',
            )}
          >
            <Icon className="h-4 w-4" />
          </span>
          <span className={cn('truncate', collapsed && 'lg:hidden')}>{item.label}</span>
          {badge !== null && (
            collapsed ? (
              // Rail mode: a glowing dot instead of the counter; the exact count
              // stays available because the visited page lists every item.
              <span
                className="absolute right-2.5 top-2 hidden h-2.5 w-2.5 rounded-full bg-destructive text-destructive neon lg:block"
                aria-label={badge.ariaLabel}
              />
            ) : (
              <span
                className="ml-auto rounded-full bg-destructive px-2 py-0.5 text-xs font-semibold text-destructive-foreground tabular-nums"
                aria-label={badge.ariaLabel}
              >
                {chatBadgeLabel(badge.count)}
              </span>
            )
          )}
          {trainingBadge && (
            collapsed ? (
              <span
                data-testid="sidebar-n1-dot"
                className={cn(
                  'absolute right-2.5 top-2 hidden h-2.5 w-2.5 rounded-full lg:block',
                  trainingBadge.dotClass,
                )}
                aria-label={trainingBadge.ariaLabel}
                title={trainingBadge.title}
              />
            ) : (
              <span
                data-testid="sidebar-n1-badge"
                className={cn(
                  'ml-auto rounded-full border px-2 py-0.5 text-[11px] font-semibold tabular-nums',
                  trainingBadge.chipClass,
                )}
                aria-label={trainingBadge.ariaLabel}
                title={trainingBadge.title}
              >
                {trainingBadge.label}
              </span>
            )
          )}
        </>
      )}
    </NavLink>
    );
  };

  return (
    <>
      {/* Backdrop overlay for mobile */}
      {isOpen && (
        <div
          className="fixed inset-0 z-30 animate-fade-in bg-black/60 lg:hidden"
          onClick={onClose}
        />
      )}

      <aside
        id={SIDEBAR_ID}
        aria-label="Navigation principale"
        className={cn(
          'fixed left-0 top-0 z-40 flex h-screen w-[13.75rem] border-r border-border bg-card transition-[transform,width] duration-150 ease-in-out lg:translate-x-0',
          collapsed ? 'lg:w-[4.5rem]' : 'lg:w-[13.75rem]',
          isOpen ? 'translate-x-0' : '-translate-x-full',
        )}
      >
        <div className="flex min-w-0 flex-1 flex-col">
          <div className={cn('flex h-14 items-center justify-center border-b border-border px-2', collapsed && 'lg:px-0')}>
            {/* Le basculement se fait sur le CONTENEUR, pas sur l'image : les
                images de BrandLogo portent déjà dark:block/dark:hidden, et un
                lg:hidden posé sur l'image perdrait contre la spécificité du
                variant sombre. */}
            <div className={cn('flex justify-center', collapsed && 'lg:hidden')}>
              <BrandLogo variant="full" className="h-12 max-w-[12rem]" />
            </div>
            <div className={cn('hidden', collapsed && 'lg:block')}>
              <BrandLogo variant="mark" className="h-auto w-[4.25rem] max-w-full" />
            </div>
          </div>

          {/* Account block, above the navigation like a user-centric shell.
              Clicking it opens the self-service profile page (/settings). */}
          <div className={cn('flex items-center gap-2 border-b border-border px-3 pb-3 pt-3', collapsed && 'lg:justify-center lg:px-0')}>
            <Link
              to="/settings"
              onClick={handleNavClick}
              className={cn(
                'flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-lg p-1 -m-1 transition-colors duration-200 hover:bg-muted/60',
                FOCUS_RING,
                // Rail replié : le lien ne doit pas rester étiré par `flex-1`,
                // sinon l'avatar se retrouve collé à gauche au lieu d'être
                // centré dans la largeur de 4,5 rem.
                collapsed && 'lg:flex-none lg:justify-center lg:p-0 lg:m-0',
              )}
              title={collapsed ? 'Mon compte' : undefined}
            >
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/15 text-sm font-semibold text-primary">
                {user?.name?.charAt(0) || '?'}
              </div>
              <div className={cn('min-w-0 flex-1', collapsed && 'lg:hidden')}>
                <p className="truncate text-sm font-medium leading-tight">{user?.name || 'Utilisateur'}</p>
                <p className="truncate text-[11px] uppercase tracking-wide text-muted-foreground">
                  {roleLabel(role)}
                </p>
              </div>
              <Settings className={cn('h-4 w-4 shrink-0 text-muted-foreground', collapsed && 'lg:hidden')} />
            </Link>
          </div>

          {/* Filtre local : retrouver une entrée sans parcourir 16 lignes.
              Masqué dans le rail d'icônes (desktop replié), où il n'aurait
              aucune place ; le tiroir mobile le garde toujours. */}
          <div className={cn('border-b border-border px-2.5 py-2', collapsed && 'lg:hidden')}>
            <label htmlFor="sidebar-nav-filter" className="sr-only">
              Filtrer le menu
            </label>
            <div className="relative">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              />
              <input
                id="sidebar-nav-filter"
                type="search"
                value={navQuery}
                onChange={(event) => setNavQuery(event.target.value)}
                placeholder="Filtrer le menu…"
                autoComplete="off"
                spellCheck={false}
                className={cn(
                  'min-h-11 w-full rounded-md border border-border bg-background py-2 pl-8 pr-2 text-sm text-foreground placeholder:text-muted-foreground',
                  FOCUS_RING,
                )}
              />
            </div>
          </div>

          <nav className="flex-1 space-y-3 overflow-y-auto p-2.5">
            {visibleSections.map(({ section, entries }, index) => (
              <NavSection
                // Remonter les sections pendant une recherche : une section
                // repliée ne doit pas cacher le résultat trouvé.
                key={`${section}:${navQuery ? 'filtered' : 'all'}`}
                id={`nav-section-${index}`}
                title={section}
                collapsed={collapsed}
              >
                {entries.map(renderLink)}
              </NavSection>
            ))}
            {visibleSections.length === 0 && (
              <p role="status" className="px-2.5 py-2 text-sm text-muted-foreground">
                Aucune entrée ne correspond à « {navQuery.trim()} ».
              </p>
            )}
          </nav>

          <div className="border-t border-border p-2.5">
            <div className={cn('flex items-center gap-2', collapsed && 'lg:flex-col')}>
              <button
                onClick={handleLogout}
                aria-label="Déconnexion"
                title={collapsed ? 'Déconnexion' : undefined}
                className={cn(
                  'flex min-h-11 min-w-11 flex-1 items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-sm text-muted-foreground transition-colors duration-200 hover:bg-destructive/10 hover:text-destructive',
                  FOCUS_RING,
                  collapsed && 'lg:flex-none',
                )}
              >
                <LogOut className="h-4 w-4 shrink-0" />
                <span className={cn('whitespace-nowrap', collapsed && 'lg:hidden')}>Déconnexion</span>
              </button>
              <DarkModeToggle />
            </div>
          </div>
        </div>
      </aside>
    </>
  );
}
