import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import { Button } from '../../src/components/ui/button';
import { EmptyState } from '../../src/components/ui/empty-state';
import { ErrorState } from '../../src/components/ui/error-state';
import { PageHeader } from '../../src/components/ui/page-header';
import { Textarea } from '../../src/components/ui/textarea';
import { ToastProvider } from '../../src/components/ui/toast';
import { CampaignFormDialog } from '../../src/components/queue/CampaignFormDialog';
import { AffairesListView } from '../../src/pages/AffairesPage';
import { CampaignsPage } from '../../src/pages/admin/CampaignsPage';
import { RoleplayPublishConfirmation } from '../../src/pages/AdminTrainingPage';
import type { TrainingRoleplay } from '../../src/lib/api';

const render = (element: React.ReactElement) => renderToStaticMarkup(element);

const plain = (html: string) =>
  html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');

const roleplay: TrainingRoleplay = {
  id: 7,
  userId: 3,
  moduleId: 1,
  moduleTitle: 'Découverte',
  scenario: 'Un prospect demande un devis.',
  script: 'Bonjour…',
  status: 'pending',
  score: null,
  feedback: null,
  createdAt: '2026-10-20T10:00:00.000Z',
  publishedAt: null,
  agent: { id: 3, name: 'Camille Rep' },
} as TrainingRoleplay;

describe('Textarea', () => {
  it('renders a textarea with variant and size classes', () => {
    const markup = render(
      React.createElement(Textarea, { id: 'notes', variant: 'error', size: 'lg', placeholder: 'Notes' }),
    );
    expect(markup).toContain('data-slot="textarea"');
    expect(markup).toContain('border-destructive');
    expect(markup).toContain('text-base');
    expect(markup).toContain('placeholder="Notes"');
  });

  it('exposes aria-invalid and merges aria-describedby with description and error ids', () => {
    const markup = render(
      React.createElement(Textarea, {
        id: 'notes',
        description: 'Aide',
        error: 'Champ obligatoire',
        'aria-describedby': 'external-hint',
      }),
    );
    expect(markup).toContain('aria-invalid="true"');
    expect(markup).toContain('external-hint notes-description notes-error');
    expect(markup).toContain('id="notes-description"');
    expect(markup).toContain('id="notes-error"');
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('Champ obligatoire');
  });

  it('respects an explicit aria-invalid="false" when not invalid', () => {
    const markup = render(
      React.createElement(Textarea, { id: 'notes', 'aria-invalid': false }),
    );
    expect(markup).toContain('aria-invalid="false"');
  });
});

describe('PageHeader', () => {
  it('renders one h1, subtitle, actions and an accessible breadcrumb', () => {
    const markup = plain(
      render(
        React.createElement(PageHeader, {
          title: 'Catalogue',
          subtitle: 'Offres utilisables dans les devis.',
          actions: React.createElement(Button, null, 'Nouvelle offre'),
          breadcrumbs: [
            { label: 'Admin', href: '/admin/pilotage' },
            { label: 'Catalogue' },
          ],
        }),
      ),
    );
    expect(markup).toContain('data-slot="page-header"');
    expect(markup.match(/<h1/g)).toHaveLength(1);
    expect(markup).toContain('>Catalogue</h1>');
    expect(markup).toContain('Offres utilisables dans les devis.');
    expect(markup).toContain('Nouvelle offre');
    expect(markup).toContain('aria-label="Fil d’Ariane"');
    expect(markup).toContain('aria-current="page"');
  });
});

describe('EmptyState', () => {
  it('renders icon, title, description, action and role=status', () => {
    const markup = plain(
      render(
        React.createElement(
          EmptyState,
          {
            title: 'Aucune campagne',
            description: 'Créez-en une pour commencer.',
            action: React.createElement(Button, null, 'Nouvelle campagne'),
          },
        ),
      ),
    );
    expect(markup).toContain('data-slot="empty-state"');
    expect(markup).toContain('role="status"');
    expect(markup).toContain('<h2');
    expect(markup).toContain('Aucune campagne');
    expect(markup).toContain('Créez-en une pour commencer.');
    expect(markup).toContain('Nouvelle campagne');
  });
});

describe('ErrorState', () => {
  it('affiche un message clair et un bouton « Réessayer » quand onRetry est fourni', () => {
    const markup = plain(
      render(
        React.createElement(ErrorState, {
          title: 'Impossible de charger votre journée',
          description: 'Vérifiez votre connexion puis réessayez.',
          onRetry: () => undefined,
        }),
      ),
    );
    expect(markup).toContain('data-slot="error-state"');
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('Impossible de charger votre journée');
    expect(markup).toContain('Vérifiez votre connexion puis réessayez.');
    expect(markup).toContain('Réessayer');
  });

  it('ne propose aucun bouton quand il n’y a rien à relancer', () => {
    const markup = render(React.createElement(ErrorState, { title: 'Panne' }));
    expect(markup).not.toContain('Réessayer');
  });
});

describe('Button loading', () => {
  it('adds a spinner, aria-busy, disables the button and keeps the label', () => {
    const markup = render(
      React.createElement(Button, { loading: true, type: 'submit' }, 'Enregistrer'),
    );
    expect(markup).toContain('data-loading="true"');
    expect(markup).toContain('aria-busy="true"');
    expect(markup).toContain('disabled');
    expect(markup).toContain('animate-spin');
    expect(markup).toContain('Enregistrer');
  });

  it('does not mark an idle button as busy', () => {
    const markup = render(React.createElement(Button, null, 'Enregistrer'));
    expect(markup).not.toContain('aria-busy');
    expect(markup).not.toContain('animate-spin');
  });
});

describe('Écrans migrés', () => {
  it('CampaignFormDialog uses the shared Textarea', () => {
    const markup = render(
      React.createElement(CampaignFormDialog, {
        open: true,
        initial: null,
        teams: [],
        onClose: () => {},
        onSaved: () => {},
      }),
    );
    expect(markup).toContain('data-slot="textarea"');
    expect(markup).toContain('Objectif, source des prospects, consignes d’appel…');
  });

  it('AffairesListView uses EmptyState when there is no deal', () => {
    const markup = plain(
      render(
        React.createElement(
          MemoryRouter,
          null,
          React.createElement(AffairesListView, {
            deals: [],
            owners: [],
            isAdmin: false,
            sort: 'createdAt',
            direction: 'desc',
            onSort: () => {},
            onStatusChange: () => {},
            onEdit: () => {},
            onDelete: () => {},
            onLines: () => {},
            emptyMessage: 'Aucune vente pour le moment.',
          }),
        ),
      ),
    );
    expect(markup).toContain('data-slot="empty-state"');
    expect(markup).toContain('Aucune vente pour le moment.');
  });

  it('CampaignsPage uses the shared PageHeader', () => {
    const markup = plain(
      render(
        React.createElement(
          MemoryRouter,
          null,
          React.createElement(
            ToastProvider,
            null,
            React.createElement(CampaignsPage),
          ),
        ),
      ),
    );
    expect(markup).toContain('data-slot="page-header"');
    expect(markup.match(/<h1/g)).toHaveLength(1);
    expect(markup).not.toContain('Campagnes & scripts');
    expect(markup).toContain('Campagnes</h1>');
    expect(markup).toContain('Nouvelle campagne');
  });

  it('RoleplayPublishConfirmation uses the Button loading state', () => {
    const markup = render(
      React.createElement(RoleplayPublishConfirmation, {
        roleplay,
        busy: true,
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    expect(markup).toContain('aria-busy="true"');
    expect(markup).toContain('data-loading="true"');
    expect(markup).toContain('Confirmer et publier');
    expect(markup).toMatch(/data-loading="true" disabled=""/);
  });
});
