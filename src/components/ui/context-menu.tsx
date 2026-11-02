import React, {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { MoreVertical } from 'lucide-react';
import { cn } from '../../lib/utils';
import { FOCUS_RING } from './focus';

/**
 * Primitive de menu contextuel accessible, indépendante de la messagerie.
 *
 * Rendu : EN LIGNE (aucun portail). Le panneau est un enfant du conteneur
 * `relative inline-flex` et se positionne en `position: fixed` à partir des
 * coordonnées viewport (clic droit / clavier / kebab). Conséquence à connaître :
 * un ancêtre transformé (`transform`, `filter`, `will-change`) crée un bloc
 * conteneur et décalerait un `fixed` ; dans ce cas, placer le menu à la racine
 * de l'écran ou monter l'ancêtre hors de la zone transformée. Aucun `z-index`
 * d'ancêtre ne peut alors rogner le menu, et il n'y a pas de gestion de focus
 * inter-portails à faire.
 *
 * Déclencheurs :
 *  - clic droit (`onContextMenu`) sur l'élément enfant ;
 *  - clavier : touche `ContextMenu` ou `Shift+F10` sur l'enfant ;
 *  - repli tactile : bouton kebab rendu à côté de l'enfant (désactivable).
 *
 * Clavier dans le menu : flèches haut/bas (boucle), Home/End, Entrée/Espace
 * active, Tab ferme, Échap ferme et rend le focus au déclencheur.
 */

export interface ContextMenuAction {
  type?: 'item';
  id: string;
  label: React.ReactNode;
  /** Action exécutée quand l'élément est activé. */
  onSelect?: () => void;
  /** Élément annoncé mais non activable (ignoré par la navigation clavier). */
  disabled?: boolean;
  /** Action dangereuse : texte et icône en `destructive`. */
  destructive?: boolean;
  /**
   * État coché (épinglé / muet, etc.). Présent => `role="menuitemcheckbox"`
   * avec `aria-checked`.
   */
  checked?: boolean;
  /** Raccourci affiché à droite (purement décoratif pour l'instant). */
  shortcut?: string;
  icon?: React.ReactNode;
}

export interface ContextMenuSeparator {
  type: 'separator';
  id?: string;
}

export type ContextMenuItem = ContextMenuAction | ContextMenuSeparator;

export interface ContextMenuProps {
  /** Libellé accessible du menu (`aria-label`), obligatoire. */
  label: string;
  items: ContextMenuItem[];
  /** Élément déclencheur unique (bouton, ligne de tableau, carte…). */
  children: React.ReactElement;
  /** Mode contrôlé optionnel. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** État initial en mode non contrôlé. */
  defaultOpen?: boolean;
  /** Bouton kebab de repli tactile (activé par défaut). */
  kebab?: boolean;
  /** Nom accessible du bouton kebab. */
  kebabLabel?: string;
  className?: string;
  menuClassName?: string;
  /** Désactive tous les déclencheurs. */
  disabled?: boolean;
  /** Callback commun, appelé après l'action propre à l'élément. */
  onSelect?: (id: string) => void;
}

/** Marge minimale entre le panneau et les bords du viewport (px). */
export const MENU_VIEWPORT_PADDING = 8;

/** Décalage vertical entre le déclencheur et le menu ouvert au clavier (px). */
export const MENU_TRIGGER_GAP = 4;

export interface MenuPlacementInput {
  /** Point d'ouverture (coordonnées viewport). */
  x: number;
  y: number;
  menuWidth: number;
  menuHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  padding?: number;
}

export interface MenuPlacement {
  left: number;
  top: number;
  /** Le menu a-t-il été retourné au-dessus du point d'ouverture ? */
  flippedY: boolean;
  /** Le menu a-t-il été retourné à gauche du point d'ouverture ? */
  flippedX: boolean;
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), Math.max(min, max));

/**
 * Positionne le menu près du point d'ouverture en le gardant dans le viewport.
 * - sous le point si la place existe, sinon au-dessus (flip vertical) ;
 * - à droite du point, sinon à gauche (flip horizontal) ;
 * - toujours à au moins `padding` des bords.
 *
 * Fonction pure exportée : testable sans navigateur.
 */
export function clampMenuPosition({
  x,
  y,
  menuWidth,
  menuHeight,
  viewportWidth,
  viewportHeight,
  padding = MENU_VIEWPORT_PADDING,
}: MenuPlacementInput): MenuPlacement {
  const maxLeft = viewportWidth - menuWidth - padding;
  const maxTop = viewportHeight - menuHeight - padding;

  let left = x;
  let flippedX = false;
  if (x + menuWidth + padding > viewportWidth) {
    left = x - menuWidth;
    flippedX = true;
  }
  left = clamp(left, padding, maxLeft);

  let top = y;
  let flippedY = false;
  if (y + menuHeight + padding > viewportHeight) {
    top = y - menuHeight;
    flippedY = true;
  }
  top = clamp(top, padding, maxTop);

  return { left, top, flippedX, flippedY };
}

/**
 * Index suivant dans une liste d'éléments activables, en bouclant.
 * `current = -1` part du début (step 1) ou de la fin (step -1).
 * Renvoie -1 si aucun élément n'est activable.
 *
 * Fonction pure exportée : testable sans navigateur.
 */
export function nextEnabledIndex(
  current: number,
  step: 1 | -1,
  enabled: boolean[],
): number {
  const count = enabled.length;
  if (count === 0) return -1;
  for (let offset = 1; offset <= count; offset += 1) {
    const index = (((current + step * offset) % count) + count) % count;
    if (enabled[index]) return index;
  }
  return -1;
}

const MENU_ITEM_SELECTOR =
  '[role="menuitem"], [role="menuitemcheckbox"]';

const ENABLED_ITEM_SELECTOR =
  '[role="menuitem"]:not([aria-disabled="true"]), [role="menuitemcheckbox"]:not([aria-disabled="true"])';

const FALLBACK_WIDTH = 224;
const ITEM_HEIGHT = 36;
const SEPARATOR_HEIGHT = 9;

function fallbackMenuHeight(items: ContextMenuItem[]): number {
  return (
    items.reduce(
      (height, item) => height + (item.type === 'separator' ? SEPARATOR_HEIGHT : ITEM_HEIGHT),
      8,
    ) || ITEM_HEIGHT + 8
  );
}

export function ContextMenu({
  label,
  items,
  children,
  open,
  onOpenChange,
  defaultOpen = false,
  kebab = true,
  kebabLabel = 'Ouvrir le menu contextuel',
  className = '',
  menuClassName = '',
  disabled = false,
  onSelect,
}: ContextMenuProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const [point, setPoint] = useState({ x: 0, y: 0 });
  const [placement, setPlacement] = useState<MenuPlacement | null>(null);

  const controlled = open !== undefined;
  const isOpen = controlled ? open : uncontrolledOpen;

  const menuRef = useRef<HTMLDivElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  // Élément à re-focaliser à la fermeture (Échap / activation).
  const triggerRef = useRef<HTMLElement | null>(null);

  const menuId = useId();

  const setOpenState = useCallback(
    (next: boolean) => {
      if (!controlled) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [controlled, onOpenChange],
  );

  const close = useCallback(
    (restoreFocus: boolean) => {
      setOpenState(false);
      if (restoreFocus) triggerRef.current?.focus?.({ preventScroll: true });
    },
    [setOpenState],
  );

  const openAt = useCallback(
    (x: number, y: number, trigger: HTMLElement | null) => {
      if (disabled) return;
      triggerRef.current = trigger;
      setPlacement(null);
      setPoint({ x, y });
      setOpenState(true);
    },
    [disabled, setOpenState],
  );

  // Ouverture au clavier depuis le déclencheur.
  const onTriggerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      const opensWithContextKey = event.key === 'ContextMenu';
      const opensWithShiftF10 = event.shiftKey && event.key === 'F10';
      if (!opensWithContextKey && !opensWithShiftF10) return;
      event.preventDefault();
      event.stopPropagation();
      const trigger = event.currentTarget as HTMLElement;
      const rect = trigger.getBoundingClientRect();
      openAt(rect.left, rect.bottom + MENU_TRIGGER_GAP, trigger);
    },
    [openAt],
  );

  const onTriggerContextMenu = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      event.preventDefault();
      const trigger = event.currentTarget as HTMLElement;
      openAt(event.clientX, event.clientY, trigger);
    },
    [openAt],
  );

  const openFromKebab = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      const trigger = event.currentTarget;
      const rect = trigger.getBoundingClientRect();
      openAt(rect.left, rect.bottom + MENU_TRIGGER_GAP, trigger);
    },
    [openAt],
  );

  // Fermeture par pointeur extérieur, molette extérieure et redimensionnement.
  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (wrapperRef.current?.contains(target)) return;
      close(false);
    };
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      close(false);
    };
    const onResize = () => close(false);
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [isOpen, close]);

  // Échap à l'échelle du document : le focus peut avoir quitté le panneau
  // (ex. clic dans un champ) sans que pointerdown l'ait fermé sur Safari.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      close(true);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen, close]);

  // Mesure réelle puis clamp/flip (le rendu statique n'exécute pas cet effet).
  useEffect(() => {
    if (!isOpen) {
      setPlacement(null);
      return;
    }
    const panel = menuRef.current;
    if (!panel || typeof window === 'undefined') return;
    const update = () => {
      const rect = panel.getBoundingClientRect();
      setPlacement(
        clampMenuPosition({
          x: point.x,
          y: point.y,
          menuWidth: rect.width || FALLBACK_WIDTH,
          menuHeight: rect.height || fallbackMenuHeight(items),
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
        }),
      );
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [isOpen, point.x, point.y, items.length]);

  // Focus du premier élément activable à l'ouverture.
  useEffect(() => {
    if (!isOpen) return;
    const raf = requestAnimationFrame(() => {
      const panel = menuRef.current;
      if (!panel) return;
      const first = panel.querySelector<HTMLElement>(ENABLED_ITEM_SELECTOR);
      (first ?? panel).focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [isOpen]);

  const focusIndex = useCallback((index: number) => {
    const panel = menuRef.current;
    if (!panel || index < 0) return;
    const elements = Array.from(panel.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR));
    elements[index]?.focus({ preventScroll: true });
  }, []);

  const moveFocus = useCallback(
    (step: 1 | -1, edge?: 'first' | 'last') => {
      const panel = menuRef.current;
      if (!panel) return;
      const elements = Array.from(panel.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR));
      const enabled = elements.map(
        (element) => element.getAttribute('aria-disabled') !== 'true',
      );
      const current =
        edge === 'first'
          ? -1
          : edge === 'last'
            ? -1
            : elements.indexOf(document.activeElement as HTMLElement);
      const direction: 1 | -1 = edge === 'last' ? -1 : edge === 'first' ? 1 : step;
      const next = nextEnabledIndex(current, direction, enabled);
      if (next >= 0) focusIndex(next);
    },
    [focusIndex],
  );

  const activate = useCallback(
    (item: ContextMenuAction) => {
      if (item.disabled) return;
      item.onSelect?.();
      onSelect?.(item.id);
      close(true);
    },
    [close, onSelect],
  );

  const onMenuKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      switch (event.key) {
        case 'Escape':
          event.preventDefault();
          event.stopPropagation();
          close(true);
          return;
        case 'Tab':
          // Tab quitte le menu : on ferme sans piéger le focus.
          close(false);
          return;
        case 'ArrowDown':
          event.preventDefault();
          moveFocus(1);
          return;
        case 'ArrowUp':
          event.preventDefault();
          moveFocus(-1);
          return;
        case 'Home':
          event.preventDefault();
          moveFocus(1, 'first');
          return;
        case 'End':
          event.preventDefault();
          moveFocus(-1, 'last');
          return;
        case 'Enter':
        case ' ':
        case 'Spacebar': {
          event.preventDefault();
          const active = document.activeElement as HTMLElement | null;
          if (active && panelContains(menuRef.current, active)) active.click();
          return;
        }
        default:
          return;
      }
    },
    [close, moveFocus],
  );

  const trigger = React.isValidElement(children) ? children : null;

  const resolved =
    placement ??
    clampMenuPosition({
      x: point.x,
      y: point.y,
      menuWidth: FALLBACK_WIDTH,
      menuHeight: fallbackMenuHeight(items),
      // Valeurs neutres côté serveur ; l'effet les remplace côté navigateur.
      viewportWidth: 1024,
      viewportHeight: 768,
    });

  return (
    <div ref={wrapperRef} className={cn('relative inline-flex items-center', className)}>
      {trigger &&
        React.cloneElement(
          trigger as React.ReactElement<React.HTMLAttributes<HTMLElement>>,
          {
            'aria-haspopup': 'menu',
            'aria-expanded': isOpen,
            'aria-controls': isOpen ? menuId : undefined,
            onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
              (trigger.props as React.HTMLAttributes<HTMLElement>).onContextMenu?.(event);
              if (event.defaultPrevented) return;
              onTriggerContextMenu(event);
            },
            onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
              (trigger.props as React.HTMLAttributes<HTMLElement>).onKeyDown?.(event);
              if (event.defaultPrevented) return;
              onTriggerKeyDown(event);
            },
          },
        )}

      {kebab && (
        <button
          type="button"
          onClick={openFromKebab}
          aria-label={kebabLabel}
          aria-haspopup="menu"
          aria-expanded={isOpen}
          aria-controls={isOpen ? menuId : undefined}
          aria-disabled={disabled || undefined}
          disabled={disabled}
          className={cn(
            'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground',
            FOCUS_RING,
          )}
        >
          <MoreVertical aria-hidden="true" className="h-4 w-4" />
        </button>
      )}

      {isOpen && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          aria-orientation="vertical"
          tabIndex={-1}
          onKeyDown={onMenuKeyDown}
          onContextMenu={(event) => event.preventDefault()}
          style={{
            position: 'fixed',
            left: resolved.left,
            top: resolved.top,
            visibility: placement ? 'visible' : 'hidden',
          }}
          className={cn(
            'z-50 min-w-[14rem] max-w-[calc(100vw-16px)] rounded-lg border border-border bg-card p-1 text-card-foreground shadow-lg focus:outline-none',
            menuClassName,
          )}
        >
          {items.map((item, index) => {
            if (item.type === 'separator') {
              return (
                <div
                  key={item.id ?? `separator-${index}`}
                  role="separator"
                  aria-orientation="horizontal"
                  className="my-1 h-px bg-border"
                />
              );
            }

            const disabledItem = item.disabled === true;
            const checked = typeof item.checked === 'boolean';
            return (
              <button
                key={item.id}
                type="button"
                role={checked ? 'menuitemcheckbox' : 'menuitem'}
                tabIndex={-1}
                aria-checked={checked ? item.checked : undefined}
                aria-disabled={disabledItem || undefined}
                data-destructive={item.destructive ? 'true' : undefined}
                onClick={() => activate(item)}
                className={cn(
                  'flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm transition-colors',
                  disabledItem
                    ? 'cursor-not-allowed text-muted-foreground opacity-50'
                    : 'hover:bg-accent hover:text-accent-foreground',
                  item.destructive && !disabledItem && 'text-destructive',
                  FOCUS_RING,
                )}
              >
                {checked && (
                  <span aria-hidden="true" className="w-4 shrink-0 text-center">
                    {item.checked ? '✓' : ''}
                  </span>
                )}
                {!checked && item.icon && (
                  <span aria-hidden="true" className="flex h-4 w-4 shrink-0 items-center justify-center">
                    {item.icon}
                  </span>
                )}
                <span className="flex-1">{item.label}</span>
                {item.shortcut && (
                  <span aria-hidden="true" className="ml-2 text-xs text-muted-foreground">
                    {item.shortcut}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** `contains` sûr quand le panneau est déjà démonté. */
function panelContains(panel: HTMLElement | null, element: HTMLElement): boolean {
  return panel !== null && panel.contains(element);
}
