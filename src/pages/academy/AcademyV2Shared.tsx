import React from 'react';
import { AlertTriangle, CheckCircle2, Loader2, Lock, RotateCcw } from 'lucide-react';
import { Badge, type BadgeVariant } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/utils';

/**
 * PETITS BLOCS PARTAGÉS DE L'ACADÉMIE V2.
 *
 * Tout ce qui doit rester cohérent entre le catalogue, le module et l'examen
 * vit ici : barre de progression, badges de statut, bandeau d'erreur avec
 * « Réessayer », badge N1. Les composants sont PURS (props -> HTML) pour être
 * rendus sans navigateur dans les tests.
 */

/* ------------------------------------------------------------------ *
 * VOCABULAIRE
 * ------------------------------------------------------------------ */

export const V2_PROGRESS_LABELS: Record<string, string> = {
  not_started: 'Non commencé',
  in_progress: 'En cours',
  completed: 'Terminé',
};

export const V2_PROGRESS_VARIANTS: Record<string, BadgeVariant> = {
  not_started: 'outline',
  in_progress: 'info',
  completed: 'success',
};

export function progressLabel(status: string | null | undefined): string {
  return V2_PROGRESS_LABELS[status ?? 'not_started'] ?? status ?? 'Non commencé';
}

export function progressVariant(status: string | null | undefined): BadgeVariant {
  return V2_PROGRESS_VARIANTS[status ?? 'not_started'] ?? 'outline';
}

/** Nature d'une leçon, sans jargon. */
export const LESSON_KIND_LABELS: Record<string, string> = {
  lesson: 'Cours',
  exercise: 'Exercice',
  checklist: 'Checklist',
  workshop: 'Atelier',
  resource: 'Ressource',
};

/** Message d'erreur lisible, quelle que soit la forme de l'erreur. */
export function v2ErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return 'Une erreur est survenue. Réessayez dans un instant.';
}

/* ------------------------------------------------------------------ *
 * AFFICHAGE
 * ------------------------------------------------------------------ */

/** Barre de progression ; le pourcentage vient TOUJOURS du serveur. */
export function AcademyV2ProgressBar({
  percent,
  className,
  label,
}: {
  percent: number;
  className?: string;
  label?: string;
}) {
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  return (
    <div
      className={cn('h-2 w-full overflow-hidden rounded-full bg-muted', className)}
      role="progressbar"
      aria-valuenow={value}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label ?? `Progression : ${value} %`}
    >
      <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${value}%` }} />
    </div>
  );
}

/** Badge de statut de progression d'un module ou d'une leçon. */
export function AcademyV2StatusBadge({ status }: { status: string | null | undefined }) {
  return <Badge variant={progressVariant(status)}>{progressLabel(status)}</Badge>;
}

/**
 * Badge N1 de la navigation.
 *
 * Il ne dit « certifiée » que si le GATE accepte l'appel (`gateCanCall`) ET si
 * le parcours v2 est validé. Quand le gate refuse, le badge dit explicitement
 * « N1 à valider » : l'écran ne peut pas promettre un accès que le serveur
 * fermerait.
 */
export function AcademyV2N1Badge({
  certified,
  gateCanCall,
}: {
  certified: boolean;
  gateCanCall: boolean | null;
}) {
  if (gateCanCall === true && certified) {
    return (
      <Badge variant="success" data-testid="academy-n1-badge" aria-label="Niveau N1 — certification active">
        <CheckCircle2 className="mr-1 h-3 w-3" aria-hidden="true" />
        N1 · certifiée
      </Badge>
    );
  }
  if (gateCanCall === false) {
    return (
      <Badge variant="warning" data-testid="academy-n1-badge" aria-label="Niveau N1 — accès au phoning fermé">
        <Lock className="mr-1 h-3 w-3" aria-hidden="true" />
        N1 · à valider
      </Badge>
    );
  }
  return (
    <Badge variant="outline" data-testid="academy-n1-badge" aria-label="Niveau N1 — parcours en cours">
      N1 · en cours
    </Badge>
  );
}

/**
 * Bandeau d'erreur PERSISTANT, avec une action « Réessayer ».
 *
 * Il est rendu au-dessus du contenu déjà chargé : une erreur sur un
 * rafraîchissement ne doit jamais effacer ce que l'agent est en train de lire.
 */
export function AcademyV2ErrorBanner({
  message,
  onRetry,
  scope = 'load',
  className,
}: {
  message: string;
  onRetry?: () => void;
  scope?: string;
  className?: string;
}) {
  return (
    <div
      role="alert"
      data-testid={`academy-error-${scope}`}
      className={cn(
        'flex flex-wrap items-start gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm',
        className,
      )}
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="font-medium text-foreground">Le chargement a échoué</p>
        <p className="text-muted-foreground">{message}</p>
      </div>
      {onRetry && (
        <Button
          variant="outline"
          size="sm"
          onClick={onRetry}
          className="min-h-[44px]"
          data-testid={`academy-retry-${scope}`}
        >
          <RotateCcw className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          Réessayer
        </Button>
      )}
    </div>
  );
}

/** Chargement initial : des cartes grises, jamais un écran blanc. */
export function AcademyV2Loading({ label = 'Chargement du parcours…' }: { label?: string }) {
  return (
    <div className="space-y-4" data-testid="academy-loading" aria-busy="true">
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        {label}
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {[0, 1, 2, 3].map((index) => (
          <div key={index} className="h-36 animate-pulse rounded-lg border border-border/40 bg-muted/60" />
        ))}
      </div>
    </div>
  );
}

/** État vide EXPLICITE : un titre, une raison, une action. Jamais un blanc. */
export function AcademyV2EmptyState({
  title,
  description,
  onRetry,
  onOpenLegacy,
  testId,
}: {
  title: string;
  description: React.ReactNode;
  onRetry?: () => void;
  onOpenLegacy?: () => void;
  testId: string;
}) {
  return (
    <div
      className="rounded-lg border border-dashed border-border bg-muted/20 p-6 text-center"
      data-testid={testId}
    >
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
        <Lock className="h-5 w-5" aria-hidden="true" />
      </div>
      <h2 className="mt-3 text-base font-semibold">{title}</h2>
      <div className="mx-auto mt-1 max-w-prose text-sm text-muted-foreground">{description}</div>
      <div className="mt-4 flex flex-wrap justify-center gap-2">
        {onRetry && (
          <Button variant="outline" onClick={onRetry} className="min-h-[44px]">
            <RotateCcw className="mr-1 h-4 w-4" aria-hidden="true" />
            Réessayer
          </Button>
        )}
        {onOpenLegacy && (
          <Button onClick={onOpenLegacy} className="min-h-[44px]">
            Ouvrir le programme actuel
          </Button>
        )}
      </div>
    </div>
  );
}
