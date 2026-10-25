import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';

/**
 * CONVERSION PAR CAMPAGNE — P3.1
 *
 * Les KPI globaux (`/api/dashboard/*`, `services/kpis.ts`) répondent déjà à
 * « combien d'appels, de RDV et de contrats sur la période ». Ils ne disent pas
 * QUELLE campagne produit ces résultats : c'est le trou que comble ce module.
 *
 * Définitions (figées ici, une seule source de vérité) :
 *   leads            : lignes `queue_items` de la campagne, tous statuts
 *                      confondus (un lead travaillé reste un lead) ;
 *   calls            : appels `calls.campaign_id = campagne` dont `date` tombe
 *                      dans la période ;
 *   connected        : appels dont la disposition n'est ni `pas_decroche`, ni
 *                      `messagerie`, ni `numero_invalide`. C'est EXACTEMENT la
 *                      définition de `services/kpis.ts` : deux écrans ne
 *                      doivent pas afficher deux taux de décroché différents.
 *                      On ne se sert PAS de `call_sessions.connected_at`, car
 *                      l'historique importé/mobile n'a pas de session et
 *                      disparaîtrait du compteur ;
 *   rdv              : appels avec `result = 'rdv_obtenu'` dans la période ;
 *   deals / revenue  : affaires `signe` dont le contact appartient aux
 *                      `queue_items` de la campagne, `signed_at` dans la
 *                      période ;
 *   callToRdv        : rdv / calls ;
 *   rdvToDeal        : deals / rdv ;
 *   conversion       : deals / calls ;
 *   avgDurationSeconds : moyenne de `calls.duration` des appels DÉCROCHÉS
 *                      (durée nulle ou négative ignorée), arrondie.
 * Tous les taux sont bornés à [0, 1] et valent 0 quand le dénominateur est 0.
 *
 * `totals` est la somme des lignes affichées (et non un dédoublonnage global) :
 * la carte « totaux » doit correspondre au tableau juste en dessous. Un même
 * contact présent dans deux campagnes peut donc voir son deal compté dans les
 * deux lignes ET dans le total — c'est la lecture « performance par campagne »,
 * pas un chiffre d'affaires consolidé (qui vit dans `/api/dashboard/kpis`).
 *
 * Une SEULE requête SQL avec LATERAL : aucune boucle côté application, donc
 * aucun N+1 quand le nombre de campagnes grandit. Les campagnes vides restent
 * dans le résultat (LEFT JOIN LATERAL), sinon une campagne fraîchement créée
 * serait invisible et paraîtrait supprimée.
 */

export const MAX_CONVERSION_DAYS = 366;
const MS_PER_DAY = 86_400_000;

/** Dispositions qui ne correspondent pas à un interlocuteur humain. */
const NOT_CONNECTED_RESULTS = `('pas_decroche', 'messagerie', 'numero_invalide')`;

export interface ConversionPeriod {
  from: string;
  to: string;
}

export interface CampaignConversionRow {
  id: number;
  name: string;
  status: string;
  leads: number;
  calls: number;
  connected: number;
  rdv: number;
  deals: number;
  revenue: number;
  callToRdv: number;
  rdvToDeal: number;
  conversion: number;
  avgDurationSeconds: number;
}

export interface ConversionTotals {
  campaigns: number;
  leads: number;
  calls: number;
  connected: number;
  rdv: number;
  deals: number;
  revenue: number;
  callToRdv: number;
  rdvToDeal: number;
}

export interface ConversionReport {
  period: ConversionPeriod;
  totals: ConversionTotals;
  campaigns: CampaignConversionRow[];
}

/**
 * Taux borné à [0, 1]. Le clamp protège le contrat contre des données
 * historiques incohérentes (import) : un consommateur ne doit jamais avoir à
 * se demander si 1.4 signifie « 140 % » ou « bug ».
 */
export function safeRate(numerator: number, denominator: number): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return 0;
  return Math.min(1, Math.max(0, numerator / denominator));
}

function toInt(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function toNumber(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** `yyyy-mm-dd` est interprété comme un jour LOCAL, jamais comme un instant UTC. */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function parseBound(value: unknown, endOfDay: boolean): Date | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw === '') return null;

  if (DATE_ONLY.test(raw)) {
    const [year, month, day] = raw.split('-').map(Number);
    const date = new Date(year, month - 1, day);
    if (Number.isNaN(date.getTime())) return null;
    // Un `2026-02-31` deviendrait le 3 mars : on refuse la date inexistante
    // plutôt que de déplacer silencieusement la borne.
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
    if (endOfDay) date.setHours(23, 59, 59, 999);
    return date;
  }

  // ISO complet (`2026-01-01T08:00:00.000Z`, avec fuseau). Sans fuseau,
  // `new Date` applique la règle locale du process — acceptable ici puisque
  // le serveur et les bornes de reporting utilisent déjà l'heure locale.
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

function toLocalISODate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export type ResolvedPeriod =
  | { ok: true; from: Date; to: Date }
  | { ok: false; error: string };

/**
 * Résout `?from=&to=` en bornes réelles.
 *
 * Défaut : mois calendaire courant, comme le reste du reporting. `from` et
 * `to` sont inclusifs. Une borne invalide, un ordre inversé ou une période de
 * plus de 366 jours est une ERREUR 400 (et non un échange silencieux) : un
 * admin qui demande janvier→mars ne doit pas recevoir avril sans le savoir.
 */
export function resolveConversionPeriod(
  query: Record<string, unknown>,
  now = new Date(),
): ResolvedPeriod {
  const rawFrom = query.from;
  const rawTo = query.to;

  const from = rawFrom === undefined || rawFrom === ''
    ? new Date(now.getFullYear(), now.getMonth(), 1)
    : parseBound(rawFrom, false);
  if (!from) return { ok: false, error: 'from doit être une date ISO valide (YYYY-MM-DD)' };

  const to = rawTo === undefined || rawTo === ''
    ? now
    : parseBound(rawTo, true);
  if (!to) return { ok: false, error: 'to doit être une date ISO valide (YYYY-MM-DD)' };

  if (from.getTime() > to.getTime()) {
    return { ok: false, error: 'from doit être antérieur ou égal à to' };
  }

  const spanDays = (to.getTime() - from.getTime()) / MS_PER_DAY;
  if (spanDays > MAX_CONVERSION_DAYS) {
    return { ok: false, error: `La période ne peut pas dépasser ${MAX_CONVERSION_DAYS} jours` };
  }

  return { ok: true, from, to };
}

interface RawCampaignRow {
  id: number | string;
  name: string;
  status: string | null;
  leads: number | string | null;
  calls: number | string | null;
  connected: number | string | null;
  rdv: number | string | null;
  deals: number | string | null;
  revenue: number | string | null;
  avg_duration: number | string | null;
}

/**
 * Rapport campagne pour une période déjà validée.
 *
 * Une seule requête : `campaigns` × 3 LATERAL (file, appels, deals). Les
 * agrégats de deals passent par `queue_items` pour rattacher un contrat à la
 * campagne qui a produit le prospect, sans jointure qui multiplierait les
 * montants quand un contact est dans plusieurs campagnes.
 */
export async function getCampaignConversion(from: Date, to: Date): Promise<ConversionReport> {
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
    throw new Error('Période invalide');
  }

  const result = await db.execute(sql`
    WITH bounds AS (
      SELECT ${from}::timestamp AS from_at, ${to}::timestamp AS to_at
    )
    SELECT
      c.id,
      c.name,
      c.status,
      COALESCE(l.leads, 0)::int AS leads,
      COALESCE(k.calls, 0)::int AS calls,
      COALESCE(k.connected, 0)::int AS connected,
      COALESCE(k.rdv, 0)::int AS rdv,
      COALESCE(d.deals, 0)::int AS deals,
      COALESCE(d.revenue, 0)::float8 AS revenue,
      COALESCE(k.avg_duration, 0)::int AS avg_duration
    FROM campaigns c
    CROSS JOIN bounds b
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS leads
      FROM queue_items q
      WHERE q.campaign_id = c.id
    ) l ON true
    LEFT JOIN LATERAL (
      SELECT
        count(*)::int AS calls,
        count(*) FILTER (WHERE ca.result NOT IN ${sql.raw(NOT_CONNECTED_RESULTS)})::int AS connected,
        count(*) FILTER (WHERE ca.result = 'rdv_obtenu')::int AS rdv,
        round(avg(ca.duration) FILTER (
          WHERE ca.result NOT IN ${sql.raw(NOT_CONNECTED_RESULTS)}
            AND ca.duration IS NOT NULL
            AND ca.duration >= 0
        ))::int AS avg_duration
      FROM calls ca
      WHERE ca.campaign_id = c.id
        AND ca.date >= b.from_at
        AND ca.date <= b.to_at
    ) k ON true
    LEFT JOIN LATERAL (
      SELECT
        count(*)::int AS deals,
        COALESCE(sum(dd.amount), 0)::float8 AS revenue
      FROM deals dd
      WHERE dd.status = 'signe'
        AND dd.signed_at >= b.from_at
        AND dd.signed_at <= b.to_at
        AND dd.contact_id IN (
          SELECT q.contact_id FROM queue_items q WHERE q.campaign_id = c.id
        )
    ) d ON true
    ORDER BY c.name ASC, c.id ASC
  `);

  const rows = ((result as unknown as { rows?: RawCampaignRow[] })?.rows ?? []) as RawCampaignRow[];

  const campaigns: CampaignConversionRow[] = rows.map((row) => {
    const calls = toInt(row.calls);
    const connected = toInt(row.connected);
    const rdv = toInt(row.rdv);
    const deals = toInt(row.deals);
    return {
      id: toInt(row.id),
      name: String(row.name ?? ''),
      status: String(row.status ?? 'draft'),
      leads: toInt(row.leads),
      calls,
      connected,
      rdv,
      deals,
      revenue: toNumber(row.revenue),
      callToRdv: safeRate(rdv, calls),
      rdvToDeal: safeRate(deals, rdv),
      conversion: safeRate(deals, calls),
      avgDurationSeconds: Math.max(0, toInt(row.avg_duration)),
    };
  });

  const totals = campaigns.reduce<ConversionTotals>((acc, row) => {
    acc.leads += row.leads;
    acc.calls += row.calls;
    acc.connected += row.connected;
    acc.rdv += row.rdv;
    acc.deals += row.deals;
    acc.revenue += row.revenue;
    return acc;
  }, {
    campaigns: campaigns.length,
    leads: 0,
    calls: 0,
    connected: 0,
    rdv: 0,
    deals: 0,
    revenue: 0,
    callToRdv: 0,
    rdvToDeal: 0,
  });

  totals.revenue = Math.round(totals.revenue * 100) / 100;
  totals.callToRdv = safeRate(totals.rdv, totals.calls);
  totals.rdvToDeal = safeRate(totals.deals, totals.rdv);

  return {
    // Dates calendaires (pas des instants UTC) : l'écran affiche exactement le
    // jour demandé, quel que soit le fuseau du navigateur.
    period: { from: toLocalISODate(from), to: toLocalISODate(to) },
    totals,
    campaigns,
  };
}
