import React, { useCallback, useEffect, useState } from 'react';
import { Compass, RotateCcw } from 'lucide-react';
import { api, type OnboardingOverviewRowView } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { onboardingStep } from '../../lib/onboardingSteps';

/**
 * Vue manager / admin de la prise en main.
 *
 * Volontairement dans Réglages pour cette première version : une seule carte
 * alimentée par `GET /api/onboarding/overview`, bornée au périmètre du manager
 * par le serveur. Les colonnes « Mon équipe » et « Équipe » pourront reprendre
 * la même donnée sans dupliquer la logique.
 */
export function OnboardingTeamCard() {
  const { canAccessAdmin, canAccessManager } = useAuth();
  const isAdmin = canAccessAdmin;
  const [rows, setRows] = useState<OnboardingOverviewRowView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async () => {
    if (!canAccessAdmin && !canAccessManager) return;
    try {
      const { users } = await api.onboarding.overview();
      setRows(users ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Vue indisponible');
    } finally {
      setLoading(false);
    }
  }, [canAccessAdmin, canAccessManager]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!canAccessAdmin && !canAccessManager) return null;

  const reset = async (row: OnboardingOverviewRowView) => {
    if (!isAdmin) return;
    if (!window.confirm(`Réinitialiser la prise en main de ${row.name} ? La progression sera perdue.`)) return;
    setBusyId(row.userId);
    try {
      await api.onboarding.reset(row.userId);
      await load();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section id="settings-onboarding-team" aria-labelledby="settings-onboarding-team-heading" className="space-y-4">
      <div>
        <h2 id="settings-onboarding-team-heading" className="text-lg font-semibold">
          Prise en main de l’équipe
        </h2>
        <p className="text-sm text-muted-foreground">
          {isAdmin ? 'Tous les agents.' : 'Les agents de votre périmètre.'} « Terminée » signifie
          que le cœur de la visite est fait ; les étapes recommandées restent optionnelles.
        </p>
      </div>

      {loading ? (
        <p className="text-sm text-muted-foreground">Chargement…</p>
      ) : error ? (
        <p role="alert" className="text-sm text-destructive">{error}</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">Aucun agent dans le périmètre.</p>
      ) : (
        <ul className="divide-y rounded-lg border border-border bg-card">
          {rows.map((row) => {
            const step = onboardingStep(row.currentStep);
            return (
              <li key={row.userId} className="flex flex-wrap items-center gap-3 p-3">
                <div className="min-w-[160px] flex-1">
                  <p className="text-sm font-medium">{row.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {row.status === 'not_started'
                      ? 'Pas encore commencée'
                      : row.status === 'completed'
                        ? 'Terminée'
                        : step?.title ?? 'En cours'}
                  </p>
                </div>
                <div className="w-40">
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>{row.completed} / {row.total}</span>
                    <span>{row.percent} %</span>
                  </div>
                  <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted">
                    <div className="h-full rounded-full bg-primary" style={{ width: `${row.percent}%` }} />
                  </div>
                </div>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => void reset(row)}
                    disabled={busyId === row.userId}
                    className="inline-flex min-h-8 items-center gap-1 rounded-md border border-border px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    {busyId === row.userId ? '…' : 'Réinitialiser'}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <Compass className="h-3.5 w-3.5" aria-hidden="true" />
        La progression est enregistrée côté serveur : elle survit au changement d’appareil.
      </p>
    </section>
  );
}
