import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { CheckCircle2, XCircle, Info, X, type LucideIcon } from 'lucide-react';
import { cn } from '../../lib/utils';

export type ToastType = 'success' | 'error' | 'info';

export interface ToastData {
  id: number;
  message: string;
  type: ToastType;
  /** Total visible time in ms (see TOAST_DURATIONS). */
  duration: number;
}

interface ToastContextValue {
  toast: (message: string, type?: ToastType) => void;
}

/**
 * Auto-dismiss delays. Errors stay 8 s: they are the only place the failure is
 * written down, and WCAG 2.2.1 allows extra time for status messages that the
 * user may need to read or act on. 6–8 s is the agreed window.
 */
export const TOAST_DURATIONS: Record<ToastType, number> = {
  success: 5000,
  info: 5000,
  error: 8000,
};

export const TOAST_MAX_VISIBLE = 3;

export function toastDuration(type: ToastType): number {
  return TOAST_DURATIONS[type];
}

const ToastContext = createContext<ToastContextValue | null>(null);

const typeConfig: Record<ToastType, { className: string; iconClassName: string; icon: LucideIcon }> = {
  success: { className: 'border-success/30 bg-card text-foreground', iconClassName: 'text-success', icon: CheckCircle2 },
  error: { className: 'border-destructive/30 bg-card text-foreground', iconClassName: 'text-destructive', icon: XCircle },
  info: { className: 'border-border bg-card text-foreground', iconClassName: 'text-primary', icon: Info },
};

let nextId = 0;

export interface ToastItemProps {
  toast: ToastData;
  /** True while the pointer or focus is inside the toast: the bar is frozen. */
  paused?: boolean;
  onDismiss?: (id: number) => void;
  onPause?: (id: number) => void;
  onResume?: (id: number) => void;
}

/**
 * One notification, as pure markup. Bottom-right, coloured by severity.
 * The close button is reachable by keyboard and Escape dismisses this toast
 * when focus is inside it. Kept separate from the provider so the SSR harness
 * (which never runs effects) can assert its accessible attributes.
 */
export function ToastItem({ toast, paused = false, onDismiss, onPause, onResume }: ToastItemProps) {
  const config = typeConfig[toast.type];
  const Icon = config.icon;
  const reduce = useReducedMotion();

  return (
    <motion.div
      layout
      data-toast-type={toast.type}
      initial={reduce ? false : { opacity: 0, x: 16, scale: 0.98 }}
      animate={{ opacity: 1, x: 0, scale: 1 }}
      exit={reduce ? undefined : { opacity: 0, x: 16, scale: 0.98 }}
      transition={reduce ? { duration: 0 } : { duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
      onMouseEnter={() => onPause?.(toast.id)}
      onMouseLeave={() => onResume?.(toast.id)}
      // React's focus/blur bubble: pausing while the close button is focused
      // keeps the toast on screen for keyboard and screen-reader users.
      onFocus={() => onPause?.(toast.id)}
      onBlur={() => onResume?.(toast.id)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        onDismiss?.(toast.id);
      }}
      className={cn(
        'pointer-events-auto relative flex items-start gap-3 overflow-hidden rounded-md border px-4 py-3 text-sm shadow-card-hover',
        config.className
      )}
    >
      <Icon aria-hidden="true" className={cn('mt-0.5 h-4 w-4 shrink-0', config.iconClassName)} />
      <span className="flex-1">{toast.message}</span>
      <button
        type="button"
        onClick={() => onDismiss?.(toast.id)}
        className="-m-2 flex h-11 w-11 items-center justify-center rounded-md opacity-70 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label="Fermer la notification"
      >
        <X aria-hidden="true" className="h-4 w-4" />
      </button>
      <div
        aria-hidden="true"
        className="toast-progress absolute bottom-0 left-0 h-0.5 w-full bg-current opacity-40"
        style={{
          animationDuration: `${toast.duration}ms`,
          animationPlayState: paused ? 'paused' : 'running',
        }}
      />
    </motion.div>
  );
}

export interface ToastViewportProps {
  toasts: ToastData[];
  pausedIds?: Record<number, boolean>;
  onDismiss?: (id: number) => void;
  onPause?: (id: number) => void;
  onResume?: (id: number) => void;
}

/**
 * Live regions for toasts, split by politeness:
 *  - `role="status"` + `aria-live="polite"` for success/info;
 *  - `role="alert"` + `aria-live="assertive"` for errors, which must interrupt.
 *
 * Two regions rather than one: `aria-live` belongs to the region, so mixing
 * severities in a single polite container would under-announce failures.
 * Pure props -> markup, so tests can assert both regions without a browser.
 */
export function ToastViewport({ toasts, pausedIds = {}, onDismiss, onPause, onResume }: ToastViewportProps) {
  const polite = toasts.filter((toast) => toast.type !== 'error');
  const assertive = toasts.filter((toast) => toast.type === 'error');

  const renderItems = (items: ToastData[]) => (
    <AnimatePresence initial={false}>
      {items.map((toast) => (
        <ToastItem
          key={toast.id}
          toast={toast}
          paused={Boolean(pausedIds[toast.id])}
          onDismiss={onDismiss}
          onPause={onPause}
          onResume={onResume}
        />
      ))}
    </AnimatePresence>
  );

  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-full max-w-sm flex-col gap-2 px-4 sm:px-0">
      <div
        role="status"
        aria-live="polite"
        aria-atomic="false"
        aria-relevant="additions text"
        className="flex flex-col gap-2"
      >
        {renderItems(polite)}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="false"
        aria-relevant="additions text"
        className="flex flex-col gap-2"
      >
        {renderItems(assertive)}
      </div>
    </div>
  );
}

interface TimerEntry {
  handle: ReturnType<typeof setTimeout> | null;
  remaining: number;
  startedAt: number | null;
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastData[]>([]);
  const [pausedIds, setPausedIds] = useState<Record<number, boolean>>({});
  const timers = useRef(new Map<number, TimerEntry>());
  const toastsRef = useRef<ToastData[]>([]);

  useEffect(() => {
    toastsRef.current = toasts;
  }, [toasts]);

  const dismiss = useCallback((id: number) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
    setPausedIds((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    const timer = timers.current.get(id);
    if (timer?.handle) clearTimeout(timer.handle);
    timers.current.delete(id);
  }, []);

  // Start the countdown for each new toast, and clear timers of toasts that
  // were dropped by the max-visible cap.
  useEffect(() => {
    const live = new Set(toasts.map((toast) => toast.id));
    for (const [id, timer] of timers.current) {
      if (live.has(id)) continue;
      if (timer.handle) clearTimeout(timer.handle);
      timers.current.delete(id);
    }
    for (const toast of toasts) {
      if (timers.current.has(toast.id)) continue;
      timers.current.set(toast.id, {
        handle: setTimeout(() => dismiss(toast.id), toast.duration),
        remaining: toast.duration,
        startedAt: Date.now(),
      });
    }
  }, [toasts, dismiss]);

  // Never leave a timer behind on unmount.
  useEffect(
    () => () => {
      for (const timer of timers.current.values()) {
        if (timer.handle) clearTimeout(timer.handle);
      }
      timers.current.clear();
    },
    []
  );

  const toast = useCallback((message: string, type: ToastType = 'info') => {
    const id = nextId++;
    const duration = toastDuration(type);
    setToasts((prev) => {
      const next = [...prev, { id, message, type, duration }];
      return next.length > TOAST_MAX_VISIBLE ? next.slice(-TOAST_MAX_VISIBLE) : next;
    });
  }, []);

  const pause = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer?.handle) {
      clearTimeout(timer.handle);
      const elapsed = timer.startedAt === null ? 0 : Date.now() - timer.startedAt;
      timer.remaining = Math.max(0, timer.remaining - elapsed);
      timer.handle = null;
      timer.startedAt = null;
    }
    setPausedIds((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
  }, []);

  const resume = useCallback(
    (id: number) => {
      const timer = timers.current.get(id);
      if (timer && timer.handle === null) {
        timer.startedAt = Date.now();
        timer.handle = setTimeout(() => dismiss(id), timer.remaining);
      }
      setPausedIds((prev) => {
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    },
    [dismiss]
  );

  // Escape closes the newest toast when nothing else consumed the key. Dialog
  // calls preventDefault() in its Escape handler, so closing a dialog never
  // also throws away a notification.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const newest = toastsRef.current[toastsRef.current.length - 1];
      if (newest) dismiss(newest.id);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [dismiss]);

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      <ToastViewport
        toasts={toasts}
        pausedIds={pausedIds}
        onDismiss={dismiss}
        onPause={pause}
        onResume={resume}
      />
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used within a ToastProvider');
  return ctx;
}
