import { describe, expect, it } from 'vitest';
import type { PaymentView } from '../../src/lib/api';
import {
  buildPaymentsCsv,
  computePaymentPeriod,
  paymentsCsvFilename,
} from '../../src/lib/payments';

const NOW = new Date(2026, 9, 25, 12, 0, 0); // 25 octobre 2026, heure locale

function expectedLocalIso(year: number, monthIndex: number, day: number, h = 0, m = 0, s = 0, ms = 0) {
  return new Date(year, monthIndex, day, h, m, s, ms).toISOString();
}

describe('période comptable des encaissements', () => {
  it('borne un mois, un trimestre et une année en heure locale', () => {
    expect(computePaymentPeriod({ mode: 'month', month: '2026-02', now: NOW })).toEqual({
      from: expectedLocalIso(2026, 1, 1),
      to: expectedLocalIso(2026, 1, 28, 23, 59, 59, 999),
      label: 'Février 2026',
    });

    expect(computePaymentPeriod({ mode: 'quarter', quarter: '4', year: '2026', now: NOW })).toEqual({
      from: expectedLocalIso(2026, 9, 1),
      to: expectedLocalIso(2026, 11, 31, 23, 59, 59, 999),
      label: 'T4 2026',
    });

    expect(computePaymentPeriod({ mode: 'year', year: '2025', now: NOW })).toEqual({
      from: expectedLocalIso(2025, 0, 1),
      to: expectedLocalIso(2025, 11, 31, 23, 59, 59, 999),
      label: '2025',
    });
  });

  it('accepte une période personnalisée et remet les bornes dans l’ordre', () => {
    const period = computePaymentPeriod({
      mode: 'custom',
      from: '2026-03-31',
      to: '2026-01-01',
      now: NOW,
    });
    expect(period.from).toBe(expectedLocalIso(2026, 0, 1));
    expect(period.to).toBe(expectedLocalIso(2026, 2, 31, 23, 59, 59, 999));
    expect(period.label).toBe('Du 01.01.2026 au 31.03.2026');
    expect(paymentsCsvFilename(period)).toBe('encaissements_2026-01-01_2026-03-31.csv');
  });

  it('retombe sur le mois courant si la saisie est invalide', () => {
    const period = computePaymentPeriod({ mode: 'month', month: 'nope', now: NOW });
    expect(period.from).toBe(expectedLocalIso(2026, 9, 1));
    expect(period.to).toBe(expectedLocalIso(2026, 9, 31, 23, 59, 59, 999));
    expect(period.label).toBe('Octobre 2026');
  });
});

const sample = (overrides: Partial<PaymentView> = {}): PaymentView => ({
  id: 1,
  dealId: 42,
  contactId: 7,
  contactName: 'Boulangerie; "du Lac"',
  amount: 1250.5,
  currency: 'EUR',
  method: 'virement',
  reference: 'VIR;001',
  receivedAt: new Date(2026, 0, 15, 12, 0, 0).toISOString(),
  status: 'verified',
  rejectionReason: null,
  verifiedAt: new Date(2026, 0, 16, 9, 30, 0).toISOString(),
  verifiedBy: 3,
  verifiedByName: 'Admin Test',
  notes: null,
  createdBy: 3,
  createdByName: 'Admin Test',
  createdAt: new Date(2026, 0, 15, 12, 0, 0).toISOString(),
  updatedAt: new Date(2026, 0, 16, 9, 30, 0).toISOString(),
  ...overrides,
});

describe('export CSV des encaissements filtrés', () => {
  it('écrit les colonnes demandées, en échappant les séparateurs', () => {
    const csv = buildPaymentsCsv([sample()]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    const [header, line] = csv.replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    expect(header).toBe(
      'Date;Affaire;Contact;Montant EUR HT;Moyen;Référence;Statut;Vérifié par;Date de vérification',
    );
    expect(line).toBe(
      '2026-01-15;Affaire #42;"Boulangerie; ""du Lac""";1250,50;virement;"VIR;001";Vérifié;Admin Test;2026-01-16',
    );
  });

  it('rend les statuts lisibles et laisse vides les champs absents', () => {
    const csv = buildPaymentsCsv([
      sample({
        id: 2,
        dealId: null,
        contactName: null,
        amount: 80,
        method: 'carte',
        reference: null,
        status: 'pending',
        verifiedAt: null,
        verifiedByName: null,
        receivedAt: new Date(2026, 4, 3, 12).toISOString(),
      }),
      sample({
        id: 3,
        status: 'rejected',
        rejectionReason: 'Doublon',
        verifiedAt: null,
        verifiedByName: null,
      }),
    ]);
    const lines = csv.replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    expect(lines[1]).toBe('2026-05-03;;;80,00;carte;;En attente;;');
    expect(lines[2]).toContain(';Rejeté;;');
    expect(lines[2]).not.toContain('Doublon'); // le motif n'est pas une colonne demandée
  });

  it('neutralise les formules à l’ouverture dans un tableur', () => {
    const csv = buildPaymentsCsv([
      sample({
        contactName: '=HYPERLINK("https://exemple.test")',
        reference: '+33600000000',
      }),
    ]);
    const line = csv.replace(/^\uFEFF/, '').trimEnd().split('\r\n')[1];
    expect(line).toContain('"\'=HYPERLINK(""https://exemple.test"")"');
    expect(line).toContain(";'+33600000000;");
  });
});
