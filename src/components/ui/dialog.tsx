import React, { createContext, useContext, useEffect, useId, useRef } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { cn } from '../../lib/utils';

/**
 * Accessible-name plumbing.
 *
 * `<Dialog>` generates one stable id per instance with React `useId()` and
 * exposes it through this context. `<DialogTitle>` writes that id on its <h2>,
 * and the panel points `aria-labelledby` at it. Callers keep the exact same
 * API they had before (no id/prop to pass), so every existing dialog gets a
 * name as soon as it renders a DialogTitle.
 *
 * Escape hatch: `<Dialog aria-label="…">` wins over the title-derived name
 * (used for dialogs without a visible heading, e.g. media previews).
 */
const DialogTitleContext = createContext<{ titleId: string } | null>(null);

interface DialogProps {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
  className?: string;
  /** Explicit accessible name. When set, it takes precedence over the `DialogTitle` id. */
  'aria-label'?: string;
  /** Id of an element that describes the dialog, if any. */
  'aria-describedby'?: string;
}

export function Dialog({
  open,
  onClose,
  children,
  className = '',
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
}: DialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  // Element focused before the dialog opened; focus returns to it on close.
  const openerRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const reduce = useReducedMotion();

  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement as HTMLElement | null;
    document.body.style.overflow = 'hidden';
    const raf = requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (!panel) return;
      const first = panel.querySelector<HTMLElement>(
        'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
      );
      (first ?? panel).focus();
    });
    return () => {
      cancelAnimationFrame(raf);
      document.body.style.overflow = '';
      openerRef.current?.focus?.();
    };
  }, [open]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && open) {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== 'Tab' || !open) return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null);
      if (focusables.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || active === panel) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
          initial={reduce ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={reduce ? undefined : { opacity: 0 }}
          transition={reduce ? { duration: 0 } : { duration: 0.14 }}
          onClick={onClose}
        >
          <motion.div
            className="absolute inset-0 bg-foreground/40 backdrop-blur-[2px] dark:bg-background/80"
            initial={reduce ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={reduce ? undefined : { opacity: 0 }}
          />
          <motion.div
            ref={panelRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            {...(ariaLabel ? { 'aria-label': ariaLabel } : { 'aria-labelledby': titleId })}
            aria-describedby={ariaDescribedBy}
            onClick={(e) => e.stopPropagation()}
            className={cn('relative w-full max-w-lg rounded-md border border-border/70 bg-card text-card-foreground shadow-card-hover focus:outline-none', className)}
            initial={reduce ? false : { opacity: 0, scale: 0.98, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={reduce ? undefined : { opacity: 0, scale: 0.98, y: 6 }}
            transition={reduce ? { duration: 0 } : { duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          >
            <div className="max-h-[80vh] overflow-y-auto p-4 sm:p-5">
              <DialogTitleContext.Provider value={{ titleId }}>{children}</DialogTitleContext.Provider>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export function DialogHeader({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return <div className={cn('flex flex-col space-y-1.5 text-center sm:text-left', className)}>{children}</div>;
}

export function DialogTitle({
  children,
  className = '',
  id,
}: {
  children: React.ReactNode;
  className?: string;
  /** Optional explicit id; otherwise the enclosing Dialog id is used. */
  id?: string;
}) {
  const context = useContext(DialogTitleContext);
  // Always call the hook (rules of hooks); only used when rendered outside a Dialog.
  const fallbackId = useId();
  const titleId = id ?? context?.titleId ?? fallbackId;

  return (
    <h2 id={titleId} className={cn('font-display text-lg font-semibold leading-tight tracking-[-0.02em]', className)}>
      {children}
    </h2>
  );
}

export function DialogFooter({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return <div className={cn('mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end', className)}>{children}</div>;
}
