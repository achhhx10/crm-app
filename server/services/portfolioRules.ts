/**
 * Règles de portefeuille — calculs purs, sans base de données.
 *
 * Ce module est volontairement séparé de `portfolio.ts` (qui importe Drizzle et
 * la connexion) pour que les bornes des règles soient testables sans
 * DATABASE_URL, et pour qu'un test de calcul ne puisse pas ouvrir un pool.
 */

export const PORTFOLIO_RULES = {
  /** Jours après la certification pour l'activation. */
  activationDays: 7,
  /** Fenêtre au-delà de laquelle R1 ne s'applique plus (certification ancienne). */
  activationWindowDays: 14,
  /** Appels minimum dans les 7 premiers jours. */
  activationMinCalls: 100,
  /** Appels minimum par semaine glissante (seuil de maintien). */
  weeklyMinCalls: 100,
  /** Appels conseillés par semaine (objectif affiché). */
  weeklyTargetCalls: 300,
  /** Échéance par défaut d'un lot. */
  batchDays: 30,
  /** Couverture minimale à l'échéance. */
  coverageTarget: 0.8,
  /** Jours ouvrés sans session avant avertissement. */
  silenceBusinessDays: 5,
  /** Jours sans aucune activité avant désassignation. */
  absenceDays: 7,
} as const;

/** Nombre de jours ouvrés (lundi-vendredi) entre deux dates, bornes incluses. */
export function businessDaysBetween(from: Date, to: Date): number {
  const start = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const end = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate()));
  if (end < start) return 0;
  let days = 0;
  for (const cursor = new Date(start); cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) days += 1;
  }
  return days;
}

/** Nombre de jours calendaires couverts par un congé, bornes incluses. */
export function leaveDayCount(startDate: string, endDate: string): number {
  const start = new Date(`${startDate}T00:00:00Z`).getTime();
  const end = new Date(`${endDate}T00:00:00Z`).getTime();
  return Math.max(0, Math.round((end - start) / 86_400_000) + 1);
}

export function coverageRatio(worked: number, total: number): number {
  if (total <= 0) return 1;
  return Math.max(0, Math.min(1, worked / total));
}
