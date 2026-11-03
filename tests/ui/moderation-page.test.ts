import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import type { ChatReport, ChatReportCounts } from '../../src/lib/api';
import {
  DIRECT_PRIVACY_NOTICE,
  MAX_RESOLUTION_NOTE,
  MODERATION_EMPTY_TITLE,
  ModerationResolutionDialog,
  ModerationTombstoneDialog,
  ModerationView,
  filterReportsByReason,
  mergeReports,
  moderationReportHref,
  moderationTabLabel,
  moderationTabs,
  resolutionNoteError,
  safeMessagePreview,
  truncateNote,
  type ModerationReport,
} from '../../src/pages/admin/ModerationPage';
import { AdminModerationPage } from '../../src/pages/AdminModerationPage';

/**
 * LOT 4b — MODÉRATION.
 *
 * Le harnais n'ouvre pas de navigateur : la vue est rendue en SSR, les
 * décisions pures sont testées directement, et le contrat de confidentialité
 * des DM est verrouillé à la fois sur le markup et sur la source.
 */

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(join(projectRoot, relative), 'utf8');
const source = read('src/pages/admin/ModerationPage.tsx');

const render = (element: React.ReactElement) => renderToStaticMarkup(element);
const renderInRouter = (element: React.ReactElement) =>
  renderToStaticMarkup(React.createElement(MemoryRouter, null, element));

/** Les apostrophes sortent en `&#x27;` : on décode pour asserter le texte lu. */
const plain = (html: string) =>
  html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');

const COUNTS: ChatReportCounts = { pending: 3, resolved: 2, dismissed: 1 };

function makeReport(overrides: Partial<ChatReport> = {}): ModerationReport {
  return {
    id: 1,
    messageId: 10,
    channel: {
      id: 3,
      slug: 'moderation-equipe',
      name: 'Modération équipe',
      kind: 'custom',
      isArchived: false,
    },
    reporter: { id: 9, name: 'Alice Rapporteuse' },
    reason: 'spam',
    note: 'Le même lien est publié cinq fois.',
    status: 'pending',
    createdAt: '2026-11-02T10:00:00.000Z',
    resolvedAt: null,
    resolvedBy: null,
    resolutionNote: null,
    messageDeleted: false,
    messageAuthorName: 'Bob Auteur',
    messagePreview: 'Achetez maintenant',
    ...overrides,
  };
}

function makeDirect(overrides: Partial<ChatReport> = {}): ModerationReport {
  return makeReport({
    id: 2,
    messageId: 20,
    channel: {
      id: 7,
      slug: 'direct-alice-bob',
      name: 'Alice & Bob',
      kind: 'direct',
      isArchived: false,
    },
    reporter: { id: 9, name: 'Alice Rapporteuse' },
    reason: 'harassment',
    note: 'Message agressif.',
    messagePreview: 'CONTENU PRIVÉ QUI NE DOIT JAMAIS FUITER',
    messageAuthorName: 'Bob Auteur',
    ...overrides,
  });
}

function view(overrides: Partial<React.ComponentProps<typeof ModerationView>> = {}) {
  return React.createElement(ModerationView, {
    counts: COUNTS,
    activeTab: 'pending',
    reports: [],
    reason: 'all',
    loading: false,
    error: null,
    onRetry: () => undefined,
    ...overrides,
  });
}

describe('Lot 4b — compteurs, onglets et filtre de motif', () => {
  it('affiche les trois compteurs globaux et les onglets avec leurs totaux', () => {
    const html = plain(render(view()));

    expect(html).toContain('data-testid="moderation-count-pending"');
    expect(html).toContain('data-testid="moderation-count-resolved"');
    expect(html).toContain('data-testid="moderation-count-dismissed"');
    expect(html).toContain('En attente (3)');
    expect(html).toContain('Résolus (2)');
    expect(html).toContain('Rejetés (1)');
    expect(html).toContain('Tous (6)');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('id="moderation-tab-pending"');
    expect(html).toContain('aria-controls="moderation-panel-pending"');
  });

  it('les libellés d’onglet se dérivent des compteurs, sans valeur codée en dur', () => {
    expect(moderationTabLabel('pending', COUNTS)).toBe('En attente (3)');
    expect(moderationTabLabel('resolved', COUNTS)).toBe('Résolus (2)');
    expect(moderationTabLabel('dismissed', COUNTS)).toBe('Rejetés (1)');
    expect(moderationTabLabel('all', COUNTS)).toBe('Tous (6)');
    expect(moderationTabs(COUNTS).map((tab) => tab.id)).toEqual([
      'pending',
      'resolved',
      'dismissed',
      'all',
    ]);
  });

  it('propose le filtre de motif et le limite aux signalements chargés', () => {
    const html = plain(render(view()));
    expect(html).toContain('data-testid="moderation-reason-filter"');
    expect(html).toContain('Tous les motifs');
    expect(html).toContain('Spam');
    expect(html).toContain('Harcèlement');
    expect(html).toContain('Contenu offensant');
    expect(html).toContain('Filtre appliqué aux signalements chargés.');
  });

  it('filtre les lignes déjà chargées par motif', () => {
    const spam = makeReport();
    const harassment = makeReport({ id: 3, reason: 'harassment' });
    expect(filterReportsByReason([spam, harassment], 'all')).toHaveLength(2);
    expect(filterReportsByReason([spam, harassment], 'spam')).toEqual([spam]);
    expect(filterReportsByReason([spam, harassment], 'harassment')).toEqual([harassment]);
    expect(filterReportsByReason([spam, harassment], 'other')).toEqual([]);
  });
});

describe('Lot 4b — lignes de signalement', () => {
  it('rend canal, signalant, motif, note, statut, dates et auteur', () => {
    const html = plain(renderInRouter(view({ reports: [makeReport()] })));

    expect(html).toContain('Modération équipe');
    expect(html).toContain('Alice Rapporteuse');
    expect(html).toContain('Spam');
    expect(html).toContain('Le même lien est publié cinq fois.');
    expect(html).toContain('En attente');
    expect(html).toContain('Auteur : Bob Auteur');
    expect(html).toContain('Achetez maintenant');
    expect(html).toContain('data-testid="moderation-row-1"');
  });

  it('relie un canal de travail au chat, avec le fil quand la racine est connue', () => {
    const report = makeReport();
    expect(moderationReportHref(report)).toBe('/chat?channel=3');
    expect(moderationReportHref({ ...report, rootMessageId: 44 })).toBe(
      '/chat?channel=3&thread=44',
    );

    const plainLink = plain(renderInRouter(view({ reports: [report] })));
    expect(plainLink).toContain('href="/chat?channel=3"');

    const threadLink = plain(
      renderInRouter(view({ reports: [{ ...report, rootMessageId: 44 }] })),
    );
    expect(threadLink).toContain('href="/chat?channel=3&thread=44"');
  });

  it('tronque une note à 500 caractères, jamais plus', () => {
    const long = 'a'.repeat(MAX_RESOLUTION_NOTE + 40);
    const truncated = truncateNote(long);
    expect(truncated).not.toBeNull();
    expect(truncated!.length).toBe(MAX_RESOLUTION_NOTE);
    expect(truncated!.endsWith('…')).toBe(true);
    expect(truncateNote('court')).toBe('court');
    expect(truncateNote(null)).toBeNull();
  });

  it('ne duplique pas une ligne quand deux pages se chevauchent', () => {
    const first = makeReport();
    const second = makeReport({ id: 3 });
    expect(mergeReports([first], [second, first])).toEqual([first, second]);
  });
});

describe('Lot 4b — confidentialité des conversations directes', () => {
  it('un DM n’a ni lien ni aperçu, même si le DTO portait un corps', () => {
    const dm = makeDirect();
    expect(moderationReportHref(dm)).toBeNull();
    expect(safeMessagePreview(dm)).toBeNull();

    const html = plain(renderInRouter(view({ reports: [dm] })));
    expect(html).toContain(DIRECT_PRIVACY_NOTICE);
    expect(html).toContain('Alice & Bob');
    expect(html).not.toContain('CONTENU PRIVÉ QUI NE DOIT JAMAIS FUITER');
    expect(html).not.toContain('/chat?channel=');
    expect(html).not.toContain('moderation-channel-link-2');
  });

  it('n’affiche un aperçu que pour un canal non direct et un message actif', () => {
    const report = makeReport();
    expect(safeMessagePreview(report)).toBe('Achetez maintenant');
    expect(safeMessagePreview({ ...report, messageDeleted: true })).toBeNull();
    expect(safeMessagePreview(makeDirect({ messagePreview: null }))).toBeNull();
  });

  it('la source ne peut pas injecter de HTML ni contourner la règle directe', () => {
    expect(source).not.toContain('dangerouslySetInnerHTML');
    expect(source).toContain("report.channel.kind === 'direct'");
    expect(source).toContain(DIRECT_PRIVACY_NOTICE);
  });
});

describe('Lot 4b — décisions et modales', () => {
  it('la résolution demande une note <= 500 avec compteur et erreur role=alert', () => {
    const html = plain(
      render(
        React.createElement(ModerationResolutionDialog, {
          open: true,
          mode: 'resolve',
          report: makeReport(),
          note: 'Décision',
          error: 'Le serveur a refusé la décision.',
          busy: false,
          onNoteChange: () => undefined,
          onConfirm: () => undefined,
          onClose: () => undefined,
        }),
      ),
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('Résoudre le signalement');
    expect(html).toContain('8 / 500 caractères');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Le serveur a refusé la décision.');
    expect(html).toContain('Confirmer la résolution');
    expect(html.toLowerCase()).toContain('maxlength="500"');
  });

  it('le rejet explique qu’il ne touche pas au message', () => {
    const html = plain(
      render(
        React.createElement(ModerationResolutionDialog, {
          open: true,
          mode: 'dismiss',
          report: makeReport(),
          note: '',
          error: null,
          busy: false,
          onNoteChange: () => undefined,
          onConfirm: () => undefined,
          onClose: () => undefined,
        }),
      ),
    );

    expect(html).toContain('Rejeter le signalement');
    expect(html).toContain('seul le signalement est rejeté');
    expect(html).toContain('0 / 500 caractères');
  });

  it('une note hors limite est refusée avant l’appel réseau', () => {
    expect(resolutionNoteError('a'.repeat(MAX_RESOLUTION_NOTE))).toBeNull();
    expect(resolutionNoteError('a'.repeat(MAX_RESOLUTION_NOTE + 1))).toContain('500');
  });

  it('la suppression exige une confirmation destructive et irréversible', () => {
    const html = plain(
      render(
        React.createElement(ModerationTombstoneDialog, {
          open: true,
          report: makeReport(),
          note: '',
          error: null,
          busy: false,
          onNoteChange: () => undefined,
          onConfirm: () => undefined,
          onClose: () => undefined,
        }),
      ),
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('Supprimer le message signalé ?');
    expect(html).toContain('destructive');
    expect(html).toContain('irréversible');
    expect(html).toContain('Supprimer définitivement');
    expect(html).not.toContain('Achetez maintenant');
  });
});

describe('Lot 4b — états de chargement, vide, erreur et pagination', () => {
  it('affiche un état de chargement explicite au premier chargement', () => {
    const html = plain(render(view({ loading: true })));
    expect(html).toContain('data-testid="moderation-loading"');
    expect(html).toContain('Chargement des signalements…');
  });

  it('affiche un état vide, pas une erreur', () => {
    const html = plain(render(view({ reports: [], loading: false })));
    expect(html).toContain(MODERATION_EMPTY_TITLE);
    expect(html).toContain('La file est vide');
    expect(html).not.toContain('role="alert"');
  });

  it('affiche une erreur de page avec relance quand rien n’a pu être lu', () => {
    const html = plain(render(view({ error: 'Réseau indisponible', loading: false })));
    expect(html).toContain('role="alert"');
    expect(html).toContain('Impossible de charger les signalements');
    expect(html).toContain('Réseau indisponible');
    expect(html).toContain('Réessayer');
  });

  it('propose « Charger plus » seulement quand le curseur le permet', () => {
    const withMore = plain(renderInRouter(view({ reports: [makeReport()], hasMore: true })));
    expect(withMore).toContain('data-testid="moderation-load-more"');
    expect(withMore).toContain('Charger plus');

    const withoutMore = plain(renderInRouter(view({ reports: [makeReport()], hasMore: false })));
    expect(withoutMore).not.toContain('data-testid="moderation-load-more"');
  });
});

describe('Lot 4b — page et source', () => {
  it('la page canonique porte son titre et son test-id', () => {
    const pageSource = read('src/pages/AdminModerationPage.tsx');
    expect(pageSource).toContain('data-testid="admin-moderation"');
    expect(pageSource).toContain('<h1');
    expect(pageSource).toContain('Modération');
    // La page est un simple conteneur : elle ne charge aucune donnée elle-même.
    expect(typeof AdminModerationPage).toBe('function');
  });

  it('la source déclare le plafond de 500 et ne devine jamais une racine de fil', () => {
    expect(source).toContain('MAX_RESOLUTION_NOTE = 500');
    expect(source).toContain('rootMessageId');
    expect(source).toContain('Conversation privée');
  });
});
