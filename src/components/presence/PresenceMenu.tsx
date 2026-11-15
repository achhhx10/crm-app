import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { cn } from '../../lib/utils';
import { usePresence } from '../../hooks/usePresence';
import { useToast } from '../ui/toast';
import { FOCUS_RING } from '../ui/focus';
import {
  PRESENCE_META,
  PresenceIndicator,
  type PresenceStatus,
} from './PresenceIndicator';

const OPTIONS: PresenceStatus[] = ['online', 'pause', 'off'];

/**
 * MENU DE PRÉSENCE — persistant dans le bloc compte de la sidebar.
 *
 * Pourquoi ici et pas dans le header : la présence est une propriété du compte,
 * pas une action de page. Le header a déjà Recherche, Aide, Notifications et
 * Apparence ; un cinquième contrôle le surchargerait. La sidebar est visible
 * sur toutes les pages desktop et le rail replié garde une pastille compacte.
 */
export function PresenceMenu({
  collapsed = false,
  className,
}: {
  collapsed?: boolean;
  className?: string;
}) {
  const { status, loading, error, setStatus, refresh } = usePresence();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const choose = async (next: PresenceStatus) => {
    setOpen(false);
    const ok = await setStatus(next);
    if (!ok) {
      toast(error ?? 'Présence non mise à jour', 'error');
      return;
    }
    if (next === 'pause') toast('En pause : la distribution est suspendue.', 'info');
    if (next === 'off') toast('Hors ligne : vous ne recevrez plus de nouvelles fiches.', 'info');
  };

  return (
    <div ref={rootRef} className={cn('relative', className)}>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-label={`Présence : ${PRESENCE_META[status].label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`Présence : ${PRESENCE_META[status].label}`}
        className={cn(
          'inline-flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
          FOCUS_RING,
          collapsed && 'lg:h-11 lg:w-11 lg:justify-center lg:px-0',
        )}
      >
        <PresenceIndicator
          status={status}
          showLabel
          labelClassName={collapsed ? 'lg:hidden' : undefined}
        />
        <ChevronDown
          className={cn('ml-auto h-3.5 w-3.5 shrink-0', collapsed && 'lg:hidden')}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Choisir la présence"
          className={cn(
            'absolute z-50 rounded-lg border border-border bg-card p-1 shadow-card-hover',
            'left-0 right-0 top-full mt-1',
            collapsed && 'lg:left-full lg:right-auto lg:top-0 lg:ml-2 lg:mt-0 lg:w-48',
          )}
        >
          {OPTIONS.map((option) => {
            const meta = PRESENCE_META[option];
            const Icon = meta.Icon;
            const selected = option === status;
            return (
              <button
                key={option}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => void choose(option)}
                disabled={loading}
                className={cn(
                  'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted',
                  selected && 'bg-muted/60 font-medium',
                  FOCUS_RING,
                )}
              >
                <span className={cn('h-2 w-2 shrink-0 rounded-full', meta.dotClass)} aria-hidden="true" />
                <Icon className={cn('h-3.5 w-3.5 shrink-0', meta.iconClass)} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{meta.label}</span>
                {selected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />}
              </button>
            );
          })}
          {error && (
            <button
              type="button"
              onClick={() => void refresh()}
              className="mt-1 w-full rounded-md px-2 py-1.5 text-left text-[11px] text-destructive hover:bg-destructive/10"
            >
              {error} — réessayer
            </button>
          )}
        </div>
      )}
    </div>
  );
}
