import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EMPTY_AUDIT_FILTERS,
  buildAuditQuery,
  buildRetentionQuery,
  fetchAuditPage,
  fetchRetentionPreview,
} from '../../src/components/compliance/auditClient';
import {
  ComplianceView,
  PURGE_CONFIRMATION,
  PurgeDialog,
  humanizeAuditAction,
  humanizeAuditEntity,
  humanizeAuditField,
  isPurgeConfirmed,
  normalizeRetentionDays,
  parseRetentionDraft,
} from '../../src/pages/admin/CompliancePage';
import { pilotageRedirect } from '../../src/pages/AdminPilotagePage';

/**
 * CONFORMITÉ — filtres, pagination curseur, rétention et purge confirmée.
 *
 * Le journal est lu par l'API réelle (`fetch` mocké) : on fige l'URL exacte
 * envoyée, puis le rendu SSR des contrôles. La purge n'est jamais déclenchée
 * par un `window.confirm` : le mot PURGER doit être saisi.
 */

const page = {
  audit: [
    {
      id: 12,
      entity: 'contacts',
      entityId: 7,
      action: 'update',
      actorUserId: 3,
      actorName: 'Admin Test',
      createdAt: '2026-10-24T10:00:00.000Z',
      changedFields: ['stage', 'notes'],
    },
  ],
  limit: 50,
  hasMore: true,
  nextCursor: '12',
  filters: {
    entity: 'contacts',
    entityId: null,
    action: 'update',
    actorUserId: 3,
    from: '2026-10-01T00:00:00.000Z',
    to: '2026-10-24T23:59:59.999Z',
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Conformité — client du journal', () => {
  it('construit une query string complète, sans paramètres vides', () => {
    const query = buildAuditQuery(
      {
        entity: ' contacts ',
        action: 'update',
        actorUserId: '3',
        from: '2026-10-01',
        to: '2026-10-24',
      },
      '42',
      25,
    );
    const params = new URLSearchParams(query);
    expect(params.get('entity')).toBe('contacts');
    expect(params.get('action')).toBe('update');
    expect(params.get('actorUserId')).toBe('3');
    expect(params.get('from')).toBe('2026-10-01');
    expect(params.get('to')).toBe('2026-10-24');
    expect(params.get('cursor')).toBe('42');
    expect(params.get('limit')).toBe('25');

    expect(buildAuditQuery(EMPTY_AUDIT_FILTERS, null, 50)).toBe('?limit=50');
  });

  it('lit une page d’audit avec le curseur et les filtres', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => page,
    }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchAuditPage(
      { entity: 'contacts', action: '', actorUserId: '', from: '', to: '' },
      '12',
      50,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = String((fetchMock.mock.calls[0] as unknown as [string])[0]);
    expect(url).toBe('/api/admin/audit?entity=contacts&cursor=12&limit=50');
    expect(result.nextCursor).toBe('12');
    expect(result.hasMore).toBe(true);
  });

  it('lit la rétention avec les jours configurés', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ events: 4, audit: 2, eventsDays: 120, auditDays: 730 }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchRetentionPreview({ eventsDays: 120, auditDays: 730 });
    const url = String((fetchMock.mock.calls[0] as unknown as [string])[0]);
    expect(url).toBe('/api/admin/retention/preview?eventsDays=120&auditDays=730');
    expect(result.eventsDays).toBe(120);

    expect(buildRetentionQuery()).toBe('');
  });
});

describe('Conformité — contrôles rendus', () => {
  const base = {
    loading: false,
    actionError: null,
    lastUpdated: '2026-10-24T12:30:00.000Z',
    exporting: null,
    busy: false,
    onRetry: () => {},
    onExport: () => {},
    onApplyFilters: () => {},
    onResetFilters: () => {},
    onPurgeRequest: () => {},
  };

  it('affiche les filtres, la rétention configurable et la pagination', () => {
    const html = renderToStaticMarkup(
      React.createElement(ComplianceView, {
        ...base,
        preview: { events: 4, audit: 2, eventsDays: 120, auditDays: 730 },
        auditPage: page,
        filters: {
          entity: 'contacts',
          action: 'update',
          actorUserId: '3',
          from: '2026-10-01',
          to: '2026-10-24',
        },
        actorOptions: [{ id: 3, name: 'Admin Test' }],
        pageIndex: 1,
        canPrevious: true,
        canNext: true,
        retentionDraft: { eventsDays: '120', auditDays: '730' },
      }),
    );

    expect(html).toContain('Filtres du journal');
    expect(html).toContain('Type d’entité');
    expect(html).toContain('value="contacts"');
    expect(html).toContain('value="3" selected');
    expect(html).toContain('value="2026-10-01"');
    expect(html).toContain('value="120"');
    expect(html).toContain('value="730"');
    expect(html).toContain('Page 2');
    expect(html).toContain('data-testid="audit-prev"');
    expect(html).toContain('data-testid="audit-next"');
    expect(html).toContain('4 événements et 2 entrées d’audit dépasseraient la période.');
    // Le vocabulaire suisse est LPD, pas LOPD.
    expect(html).toContain('LPD');
    expect(html).not.toContain('LOPD');
  });

  it('exige un aperçu à jour avant de purger une configuration modifiée', () => {
    const html = renderToStaticMarkup(
      React.createElement(ComplianceView, {
        ...base,
        preview: { events: 4, audit: 2, eventsDays: 120, auditDays: 730 },
        auditPage: page,
        filters: EMPTY_AUDIT_FILTERS,
        retentionDraft: { eventsDays: '90', auditDays: '365' },
      }),
    );
    expect(html).toContain('actualisez l’aperçu avant de purger');
    expect(html).toContain('data-testid="retention-dirty"');
  });

  it('conserve la panne explicite sans inventer 90/365 ni un journal vide', () => {
    const html = renderToStaticMarkup(
      React.createElement(ComplianceView, {
        ...base,
        preview: null,
        auditPage: null,
        error: 'Journal indisponible',
      }),
    );
    expect(html).toContain('Impossible de charger la conformité');
    expect(html).toContain('Journal indisponible');
    expect(html).not.toContain('90 j');
    expect(html).not.toContain('365 j');
  });
});

describe('Conformité — vocabulaire du journal', () => {
  it('traduit les codes d’action, de fiche et de champ en mots métier', () => {
    expect(humanizeAuditAction('update')).toBe('Modification');
    expect(humanizeAuditAction('retention.purge')).toBe('Purge des données');
    expect(humanizeAuditAction('stage_change')).toBe('Changement d’étape');
    expect(humanizeAuditEntity('contacts')).toBe('Prospects');
    expect(humanizeAuditEntity('deal')).toBe('Vente');
    expect(humanizeAuditEntity('retention')).toBe('Conservation');
    expect(humanizeAuditField('stage')).toBe('Étape');
    expect(humanizeAuditField('dnc')).toBe('Refus d’être contacté');
  });
});

describe('Conformité — ancienne URL de Pilotage', () => {
  it('redirige `?tab=conformite` vers la page dédiée', () => {
    expect(pilotageRedirect('?tab=conformite')).toBe('/admin/conformite');
    expect(pilotageRedirect('tab=conformite&from=2026-10-01')).toBe('/admin/conformite');
    expect(pilotageRedirect('?tab=qualite')).toBeNull();
    expect(pilotageRedirect('?tab=pilotage')).toBeNull();
    expect(pilotageRedirect('')).toBeNull();
  });
});

describe('Conformité — purge sous saisie explicite', () => {
  it('n’accepte que le mot exact PURGER', () => {
    expect(PURGE_CONFIRMATION).toBe('PURGER');
    expect(isPurgeConfirmed('PURGER')).toBe(true);
    expect(isPurgeConfirmed('  PURGER  ')).toBe(true);
    expect(isPurgeConfirmed('purger')).toBe(false);
    expect(isPurgeConfirmed('PURGE')).toBe(false);
  });

  it('valide les durées de rétention et le brouillon', () => {
    expect(normalizeRetentionDays('120')).toBe(120);
    expect(normalizeRetentionDays('0')).toBeNull();
    expect(normalizeRetentionDays('3651')).toBeNull();
    expect(normalizeRetentionDays('1.5')).toBeNull();
    expect(parseRetentionDraft({ eventsDays: '90', auditDays: '365' })).toEqual({
      eventsDays: 90,
      auditDays: 365,
    });
    expect(parseRetentionDraft({ eventsDays: '', auditDays: '365' })).toBeNull();
  });

  it('désactive la confirmation tant que le mot n’est pas saisi', () => {
    const props = {
      open: true,
      preview: { events: 4, audit: 2, eventsDays: 90, auditDays: 365 },
      days: { eventsDays: 90, auditDays: 365 },
      onPhraseChange: () => {},
      onConfirm: () => {},
      onClose: () => {},
      busy: false,
    };

    const invalid = renderToStaticMarkup(
      React.createElement(PurgeDialog, { ...props, phrase: 'purger' }),
    );
    const invalidButton = invalid.match(/<button[^>]*data-testid="retention-purge-confirm"[^>]*>/)?.[0];
    expect(invalidButton).toBeTruthy();
    expect(invalidButton).toMatch(/\sdisabled(?:=|\s|>)/);

    const valid = renderToStaticMarkup(
      React.createElement(PurgeDialog, { ...props, phrase: 'PURGER' }),
    );
    const validButton = valid.match(/<button[^>]*data-testid="retention-purge-confirm"[^>]*>/)?.[0];
    expect(validButton).toBeTruthy();
    expect(validButton).not.toMatch(/\sdisabled(?:=|\s|>)/);
  });
});
