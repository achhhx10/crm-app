import React, { useEffect, useId, useRef } from 'react';
import { RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import { Button } from '../ui/button';
import { FOCUS_RING } from '../ui/focus';
import { cn } from '../../lib/utils';

export interface ContactsFiltersDrawerProps {
  open: boolean;
  onClose: () => void;
  /** Nombre de filtres avancés actifs, affiché dans le titre et sur le bouton. */
  activeCount: number;
  /** Remet les filtres du tiroir à leurs valeurs par défaut. */
  onReset: () => void;
  /**
   * Total renvoyé par la liste filtrée. Affiché sur le bouton de fermeture
   * pour que l'utilisateur sache ce qu'il va retrouver derrière le tiroir.
   */
  resultCount?: number | null;
  children: React.ReactNode;
}

const FOCUSABLE_SELECTOR =
  'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/**
 * Tiroir des filtres secondaires de l'écran Prospects.
 *
 * L'audit UX relevait ~28 contrôles sur le premier écran. La recherche, la vue
 * et l'étape restent visibles ; tout le reste (activité, site, langue, pays,
 * avis, appels, archives, tri…) vit ici. Le panneau est une feuille latérale
 * plein écran sur mobile, limitée en largeur sur desktop.
 *
 * Accessibilité : dialogue modal, focus piégé, Échap ferme et le focus revient
 * au bouton « Filtres » à la fermeture. Aucune information n'est portée par la
 * seule couleur : le compteur est écrit en toutes lettres.
 */
export function ContactsFiltersDrawer({
  open,
  onClose,
  activeCount,
  onReset,
  resultCount = null,
  children,
}: ContactsFiltersDrawerProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const raf = requestAnimationFrame(() => {
      const body = bodyRef.current;
      const first = body?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      (first ?? panelRef.current)?.focus();
    });
    return () => {
      cancelAnimationFrame(raf);
      document.body.style.overflow = previousOverflow;
      openerRef.current?.focus?.();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      ).filter((element) => element.offsetParent !== null);
      if (focusables.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || active === panel) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const countLabel = activeCount === 0
    ? 'Aucun filtre actif'
    : `${activeCount} filtre${activeCount > 1 ? 's' : ''} actif${activeCount > 1 ? 's' : ''}`;

  return (
    <div className="fixed inset-0 z-50">
      <div
        className="absolute inset-0 bg-black/50"
        aria-hidden="true"
        onClick={onClose}
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="absolute inset-y-0 right-0 flex w-full max-w-md flex-col border-l border-border bg-card text-card-foreground shadow-xl focus:outline-none"
      >
        <header className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-start gap-2">
            <SlidersHorizontal className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
            <div className="min-w-0">
              <h2 id={titleId} className="font-display text-lg font-semibold leading-tight">
                Filtres
              </h2>
              <p className="text-xs text-muted-foreground">{countLabel}</p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="Fermer les filtres"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </header>

        <div
          ref={bodyRef}
          className="flex-1 space-y-5 overflow-y-auto px-4 py-4"
        >
          {children}
        </div>

        <footer className="flex items-center gap-2 border-t border-border px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <Button
            type="button"
            variant="ghost"
            onClick={onReset}
            disabled={activeCount === 0}
          >
            <RotateCcw className="mr-1 h-4 w-4" aria-hidden="true" />
            Réinitialiser
          </Button>
          <Button type="button" className="ml-auto" onClick={onClose}>
            {resultCount === null
              ? 'Voir les résultats'
              : `Voir ${resultCount.toLocaleString('fr-CH')} prospect${resultCount > 1 ? 's' : ''}`}
          </Button>
        </footer>
      </div>
    </div>
  );
}

/** Groupe de filtres du tiroir : un titre, puis les champs. */
export function FiltersSection({
  title,
  description,
  children,
  className = '',
}: {
  title: string;
  description?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cn('space-y-2', className)}>
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h3>
      {description && <p className="text-xs text-muted-foreground">{description}</p>}
      {children}
    </section>
  );
}

/** Libellé + champ, avec une cible tactile de 44 px. */
export function FiltersField({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: string;
  htmlFor: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1">
      <label htmlFor={htmlFor} className="block text-sm font-medium text-foreground">
        {label}
      </label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** Bouton de vue rapide du tiroir : état actif lisible sans couleur seule. */
export function FiltersPresetButton({
  active,
  label,
  hint,
  icon,
  onClick,
}: {
  active: boolean;
  label: string;
  hint?: string;
  icon?: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={hint}
      onClick={onClick}
      className={cn(
        'inline-flex min-h-11 items-center gap-1.5 rounded-md border px-3 py-2 text-sm font-medium transition-colors',
        FOCUS_RING,
        active
          ? 'border-primary bg-primary text-primary-foreground'
          : 'border-border bg-transparent text-foreground hover:bg-accent hover:text-accent-foreground',
      )}
    >
      {icon}
      {label}
      {active && <span className="sr-only"> (actif)</span>}
    </button>
  );
}
