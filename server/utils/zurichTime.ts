import { sql, type SQL } from 'drizzle-orm';

/**
 * CONVENTION FUSEAU — « aujourd'hui » et « ce mois » = Europe/Zurich.
 *
 * Les colonnes de dates métier (`calls.date`, `deals.signed_at`,
 * `queue_items.updated_at`, `queue_claims.released_at`, …) sont des
 * `timestamp` SANS fuseau, écrites par l'application en UTC. Les comparer à
 * `date_trunc('day', now())` laisse PostgreSQL découper la journée selon le
 * fuseau de SESSION : à 00 h 30 à Zurich, une session UTC compte encore les
 * appels de la veille, tandis qu'une session Etc/GMT-1 (PGlite) décale la
 * borne dans l'autre sens. Le jour « glisse » donc autour de minuit.
 *
 * Une seule convention, appliquée par `services/queue.ts`, `supervision.ts`
 * (et déjà `kpis.ts` / `followUps.ts`) :
 *
 *   - la journée métier est le jour civil Europe/Zurich, été comme hiver ;
 *   - on tronque l'horloge lue en heure de Zurich ;
 *   - on réinterprète ce mur comme heure de Zurich, puis on le convertit en
 *     UTC naïf, format des colonnes `timestamp` :
 *
 *     ((date_trunc(unit, now() AT TIME ZONE 'Europe/Zurich')
 *         AT TIME ZONE 'Europe/Zurich') AT TIME ZONE 'UTC')
 *
 * Aucun calcul de jour en JavaScript : PostgreSQL gère les changements
 * d'heure (CET/CEST) et le résultat ne dépend ni du fuseau du process, ni de
 * celui de la session.
 */
function zurichTruncSql(unit: 'day' | 'month'): SQL {
  return sql`((date_trunc(${unit}, now() AT TIME ZONE 'Europe/Zurich') AT TIME ZONE 'Europe/Zurich') AT TIME ZONE 'UTC')`;
}

/** Minuit du jour civil Zurich, exprimé en `timestamp` UTC naïf. */
export const zurichDayStartSql: SQL = zurichTruncSql('day');

/** Premier instant du mois civil Zurich, exprimé en `timestamp` UTC naïf. */
export const zurichMonthStartSql: SQL = zurichTruncSql('month');
