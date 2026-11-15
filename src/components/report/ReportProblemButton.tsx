import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { LifeBuoy } from 'lucide-react';
import { cn } from '../../lib/utils';
import { useAuth } from '../../lib/auth';
import { FOCUS_RING } from '../ui/focus';
import { ReportProblemDialog } from './ReportProblemDialog';

/**
 * Bouton global de signalement, monté dans les actions de l'en-tête.
 *
 * Il vit à côté de la recherche et de la cloche : un utilisateur bloqué doit
 * pouvoir le trouver sans connaître un raccourci ni ouvrir un menu. 44 × 44
 * exactement, comme les autres actions de l'en-tête.
 */
export function ReportProblemButton() {
  const [open, setOpen] = useState(false);
  const { user, role } = useAuth();

  // La palette (⌘K) peut demander l'ouverture : un seul dialogue, deux entrées.
  React.useEffect(() => {
    const onRequest = () => setOpen(true);
    window.addEventListener('crm:report-problem', onRequest);
    return () => window.removeEventListener('crm:report-problem', onRequest);
  }, []);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="Signaler un problème"
        aria-label="Signaler un problème"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="report-problem-button"
        className={cn(
          'inline-flex h-11 w-11 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
          FOCUS_RING,
        )}
      >
        <LifeBuoy className="h-5 w-5" aria-hidden="true" />
      </button>
      {/*
        Le header porte `backdrop-blur-xl`, qui crée un containing block pour
        les descendants `position: fixed`. Sans portal, l'overlay du dialogue
        se positionne par rapport aux 64 px du header et le panneau est coupé.
        On le monte donc dans `document.body`, tout en gardant le bouton dans
        le header. Le garde `document` rend le composant SSR-safe.
      */}
      {typeof document !== 'undefined'
        ? createPortal(
            <ReportProblemDialog
              open={open}
              onClose={() => setOpen(false)}
              role={role ?? user?.role ?? null}
            />,
            document.body,
          )
        : null}
    </>
  );
}
