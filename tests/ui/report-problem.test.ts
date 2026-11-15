import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ToastProvider } from '../../src/components/ui/toast';
import { ReportProblemDialog } from '../../src/components/report/ReportProblemDialog';
import {
  REPORT_CATEGORIES,
  buildReportContext,
  callSessionIdFromLocation,
  composeReportMessage,
  contactIdFromLocation,
} from '../../src/components/report/report-context';

/**
 * SIGNALER UN PROBLÈME — le bouton vit dans l'en-tête, le dialogue joint le
 * contexte technique sans le faire saisir. Le harnais n'a pas de navigateur :
 * le contexte est injecté, le HTML est rendu en SSR, et le câblage de
 * l'en-tête est verrouillé par lecture de source (comme les autres specs UI).
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(`${ROOT}${relative}`, 'utf8');

const context = buildReportContext({
  pathname: '/phoning',
  search: '?contact=42&callSession=9',
  role: 'agent',
  appVersion: '1.0.0-test',
  documentTitle: 'CRM',
  userAgent: 'Mozilla/5.0 (TestBrowser)',
});

const renderDialog = (open = true) =>
  renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(
        ToastProvider,
        null,
        React.createElement(ReportProblemDialog, {
          open,
          onClose: () => {},
          role: 'agent',
          context,
        }),
      ),
    ),
  );

describe('Signalement — contexte automatique', () => {
  it('lit le prospect dans la fiche ou le lien profond', () => {
    expect(contactIdFromLocation('/contacts/123', '')).toBe(123);
    expect(contactIdFromLocation('/phoning', '?contact=42')).toBe(42);
    expect(contactIdFromLocation('/phoning', '?contactId=7')).toBe(7);
    expect(contactIdFromLocation('/today', '')).toBeNull();
    expect(contactIdFromLocation('/contacts/abc', '')).toBeNull();
  });

  it('lit la session d’appel dans l’URL, sinon dans le stockage', () => {
    expect(callSessionIdFromLocation('?callSession=9')).toBe(9);
    expect(callSessionIdFromLocation('?callSessionId=10')).toBe(10);
    const storage = { getItem: (key: string) => (key === 'crm_call_session_id' ? '11' : null) };
    expect(callSessionIdFromLocation('', storage)).toBe(11);
    expect(callSessionIdFromLocation('', null)).toBeNull();
  });

  it('compose un contexte complet et retombe sur le titre du document', () => {
    expect(context.page).toBe('/phoning?contact=42&callSession=9');
    expect(context.role).toBe('agent');
    expect(context.appVersion).toBe('1.0.0-test');
    expect(context.contactId).toBe(42);
    expect(context.callSessionId).toBe(9);
    expect(context.userAgent).toContain('TestBrowser');

    const fallback = buildReportContext({ documentTitle: 'Mon CRM' });
    expect(fallback.appVersion).toBe('Mon CRM');
    expect(fallback.page).toBe('/');
  });

  it('préfixe le message avec la catégorie, sans altérer le texte', () => {
    expect(composeReportMessage('bug', '  le bouton casse  ')).toBe('[Bug] le bouton casse');
    expect(composeReportMessage('performance', 'lent')).toBe('[Performance] lent');
  });
});

describe('Signalement — dialogue', () => {
  it('fermé, ne rend rien', () => {
    const html = renderDialog(false);
    expect(html).not.toContain('Signaler un problème');
  });

  it('nomme les catégories et exige une description', () => {
    const html = renderDialog();

    expect(html).toContain('Signaler un problème');
    expect(html).toContain('id="report-category"');
    for (const category of REPORT_CATEGORIES) {
      expect(html).toContain(category.label);
    }
    expect(html).toContain('Description');
    expect(html).toContain('Envoyer le signalement');
  });

  it('affiche le contexte qui partira (page, rôle, version, agent, prospect)', () => {
    const html = renderDialog();

    expect(html).toContain('data-testid="report-context"');
    expect(html).toContain('/phoning?contact=42&amp;callSession=9');
    expect(html).toContain('agent');
    expect(html).toContain('1.0.0-test');
    expect(html).toContain('TestBrowser');
    expect(html).toContain('#42');
    expect(html).toContain('#9');
  });
});

describe('Signalement — câblage de l’en-tête', () => {
  const headerSource = read('src/components/layout/Header.tsx');
  const bellSource = read('src/components/NotificationBell.tsx');
  const buttonSource = read('src/components/report/ReportProblemButton.tsx');

  it('le bouton est monté dans les actions, à côté de la recherche', () => {
    expect(headerSource).toContain("import { ReportProblemButton } from '../report/ReportProblemButton'");
    expect(headerSource).toContain('<ReportProblemButton />');
    expect(headerSource).toContain('<SearchTrigger onClick={onSearch} />');
  });

  it('le bouton est 44 × 44, nommé et ouvre le dialogue', () => {
    expect(buttonSource).toContain('inline-flex h-11 w-11 items-center justify-center');
    expect(buttonSource).toContain('title="Signaler un problème"');
    expect(buttonSource).toContain('aria-label="Signaler un problème"');
    expect(buttonSource).toContain('<LifeBuoy');
    expect(buttonSource).toContain('<ReportProblemDialog');
  });

  it('la cloche est centrée dans un carré de 44 px', () => {
    expect(bellSource).toContain('inline-flex h-11 w-11 items-center justify-center');
    expect(bellSource).toContain('absolute -right-0.5 -top-0.5');
  });

  it('l’admin lit un libellé de motif, pas le code brut', () => {
    const liveSource = read('src/pages/AdminLivePage.tsx');
    expect(liveSource).toContain('reasonLabel(r.reasonCode)');
    expect(liveSource).toContain("r.reasonCode === 'bug_report'");
    expect(liveSource).toContain('r.context?.page');
  });

  it('la palette propose aussi « Signaler un problème »', () => {
    const paletteSource = read('src/components/search/CommandPalette.tsx');
    expect(paletteSource).toContain('action:report-problem');
    expect(paletteSource).toContain("new CustomEvent('crm:report-problem')");
    expect(buttonSource).toContain("window.addEventListener('crm:report-problem'");
  });
});
