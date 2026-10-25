import type { PaymentView } from './api';

/**
 * Helpers purs de l'écran Encaissements : période comptable et export CSV.
 * Aucune dépendance DOM/React → testables en Node.
 */

export type PaymentPeriodMode = 'month' | 'quarter' | 'year' | 'custom';

export interface PaymentPeriodInput {
  mode: PaymentPeriodMode;
  /** `YYYY-MM` (input type=month). */
  month?: string;
  /** `YYYY`. */
  year?: string;
  /** `1`..`4`. */
  quarter?: string;
  /** `YYYY-MM-DD` (input type=date). */
  from?: string;
  /** `YYYY-MM-DD` (input type=date). */
  to?: string;
  /** Injectable pour les tests ; défaut = maintenant. */
  now?: Date;
}

export interface PaymentPeriodRange {
  /** ISO datetime, borne incluse. */
  from: string;
  /** ISO datetime, borne incluse. */
  to: string;
  /** Libellé humain affiché au-dessus des totaux. */
  label: string;
}

const MONTHS = [
  'Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin',
  'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre',
];

function parseDateOnly(value: string | undefined): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year
    || date.getMonth() !== month - 1
    || date.getDate() !== day
  ) {
    return null;
  }
  return date;
}

function frenchDate(date: Date): string {
  return `${String(date.getDate()).padStart(2, '0')}.${String(date.getMonth() + 1).padStart(2, '0')}.${date.getFullYear()}`;
}

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
}

function endOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
}

/**
 * Convertit le choix UI (mois/trimestre/année/personnalisé) en bornes ISO.
 * Toute valeur invalide retombe sur le mois courant : l'écran ne peut pas
 * afficher un cumul historique « par accident ».
 */
export function computePaymentPeriod(input: PaymentPeriodInput): PaymentPeriodRange {
  const now = input.now ?? new Date();
  const fallbackYear = now.getFullYear();
  const fallbackMonth = now.getMonth();

  if (input.mode === 'custom') {
    let from = parseDateOnly(input.from);
    let to = parseDateOnly(input.to);
    if (!from || !to) {
      from = new Date(fallbackYear, fallbackMonth, 1);
      to = new Date(fallbackYear, fallbackMonth + 1, 0);
    }
    if (from.getTime() > to.getTime()) {
      const swap = from;
      from = to;
      to = swap;
    }
    return {
      from: startOfDay(from).toISOString(),
      to: endOfDay(to).toISOString(),
      label: `Du ${frenchDate(from)} au ${frenchDate(to)}`,
    };
  }

  if (input.mode === 'year') {
    const parsedYear = Number(input.year);
    const year = Number.isInteger(parsedYear) && parsedYear >= 1970 && parsedYear <= 9999
      ? parsedYear
      : fallbackYear;
    return {
      from: new Date(year, 0, 1, 0, 0, 0, 0).toISOString(),
      to: new Date(year, 11, 31, 23, 59, 59, 999).toISOString(),
      label: String(year),
    };
  }

  if (input.mode === 'quarter') {
    const parsedYear = Number(input.year);
    const year = Number.isInteger(parsedYear) && parsedYear >= 1970 && parsedYear <= 9999
      ? parsedYear
      : fallbackYear;
    const parsedQuarter = Number(input.quarter);
    const quarter = Number.isInteger(parsedQuarter) && parsedQuarter >= 1 && parsedQuarter <= 4
      ? parsedQuarter
      : Math.floor(fallbackMonth / 3) + 1;
    const startMonth = (quarter - 1) * 3;
    return {
      from: new Date(year, startMonth, 1, 0, 0, 0, 0).toISOString(),
      to: new Date(year, startMonth + 3, 0, 23, 59, 59, 999).toISOString(),
      label: `T${quarter} ${year}`,
    };
  }

  const match = /^(\d{4})-(\d{2})$/.exec(input.month ?? '');
  const parsedYear = match ? Number(match[1]) : fallbackYear;
  const parsedMonth = match ? Number(match[2]) - 1 : fallbackMonth;
  const year = Number.isInteger(parsedYear) && parsedYear >= 1970 && parsedYear <= 9999
    ? parsedYear
    : fallbackYear;
  const month = Number.isInteger(parsedMonth) && parsedMonth >= 0 && parsedMonth <= 11
    ? parsedMonth
    : fallbackMonth;
  return {
    from: new Date(year, month, 1, 0, 0, 0, 0).toISOString(),
    to: new Date(year, month + 1, 0, 23, 59, 59, 999).toISOString(),
    label: `${MONTHS[month]} ${year}`,
  };
}

const STATUS_LABELS: Record<PaymentView['status'], string> = {
  pending: 'En attente',
  verified: 'Vérifié',
  rejected: 'Rejeté',
};

function csvCell(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? '' : String(value);
  // Neutralise les formules à l'ouverture dans un tableur (convention du
  // projet : export import/conformité), puis échappe séparateur, guillemets
  // et retours ligne.
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[";\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function localIsoDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function csvDate(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : localIsoDate(date);
}

function csvAmount(value: number): string {
  return value.toFixed(2).replace('.', ',');
}

/**
 * CSV des lignes FILTRÉES (pas un export du cumul historique).
 * Colonnes demandées : date, affaire, contact, montant, moyen, référence,
 * statut, vérifié par, date de vérification.
 */
export function buildPaymentsCsv(payments: PaymentView[]): string {
  const header = [
    'Date',
    'Affaire',
    'Contact',
    'Montant EUR HT',
    'Moyen',
    'Référence',
    'Statut',
    'Vérifié par',
    'Date de vérification',
  ];
  const lines = payments.map((payment) => [
    csvDate(payment.receivedAt),
    payment.dealId === null ? '' : `Affaire #${payment.dealId}`,
    payment.contactName ?? '',
    csvAmount(payment.amount),
    payment.method,
    payment.reference ?? '',
    STATUS_LABELS[payment.status],
    payment.verifiedByName ?? '',
    csvDate(payment.verifiedAt),
  ].map(csvCell).join(';'));
  return `\uFEFF${[header.map(csvCell).join(';'), ...lines].join('\r\n')}\r\n`;
}

export function paymentsCsvFilename(period: PaymentPeriodRange): string {
  return `encaissements_${localIsoDate(new Date(period.from))}_${localIsoDate(new Date(period.to))}.csv`;
}
