import { describe, expect, it } from 'vitest';
import { computeWidths, type WidthSpec } from '../../src/lib/tableWidths';

const specs: WidthSpec[] = [
  { key: 'phone', ratio: 120, min: 72 },
  { key: 'city', ratio: 100, min: 64 },
  { key: 'stage', ratio: 120, min: 80 },
  { key: 'assignedTo', ratio: 110, min: 80 },
  { key: 'suivi', ratio: 220, min: 110 },
];

const sum = (w: Record<string, number>) => Object.values(w).reduce((a, b) => a + b, 0);

describe('computeWidths', () => {
  it('remplit exactement la largeur disponible', () => {
    for (const available of [422, 686, 786, 1102, 1582]) {
      expect(sum(computeWidths(available, specs))).toBe(available);
    }
  });

  it('respecte les largeurs minimales quand la place le permet', () => {
    const widths = computeWidths(786, specs);
    for (const spec of specs) {
      expect(widths[spec.key]).toBeGreaterThanOrEqual(spec.min);
    }
  });

  it('ne déborde jamais, même quand les minimums ne tiennent pas', () => {
    const widths = computeWidths(300, specs);
    expect(sum(widths)).toBe(300);
    for (const value of Object.values(widths)) expect(value).toBeGreaterThanOrEqual(0);
  });

  it('répartit la place restante au prorata', () => {
    const widths = computeWidths(1582, specs);
    expect(widths.suivi).toBeGreaterThan(widths.city);
    expect(widths.phone).toBeGreaterThan(widths.city);
  });

  it('est déterministe et gère les cas limites', () => {
    expect(computeWidths(0, specs)).toEqual({
      phone: 0, city: 0, stage: 0, assignedTo: 0, suivi: 0,
    });
    expect(computeWidths(500, [])).toEqual({});
    expect(sum(computeWidths(1, specs))).toBe(1);
  });
});
