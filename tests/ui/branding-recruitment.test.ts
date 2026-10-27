import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BrandLogo } from '../../src/components/brand/BrandLogo';
import { RecruitmentStatusBadge } from '../../src/components/recruitment/RecruitmentStatusBadge';

const projectRoot = process.cwd();
const read = (relative: string) => readFileSync(join(projectRoot, relative), 'utf8');

describe('marque Aigency', () => {
  it('sert les assets de marque, y compris une variante lisible en thème clair', () => {
    for (const asset of [
      'public/brand/aigency-logo-anime.svg',
      'public/brand/aigency-logo-anime-light.svg',
      'public/brand/aigency-mark.svg',
      'public/brand/aigency-star.svg',
      'public/brand/favicon.svg',
      'public/brand/favicon-32.png',
      'public/brand/apple-touch-icon.png',
      'public/brand/icon-192.png',
      'public/brand/icon-512.png',
    ]) {
      expect(existsSync(join(projectRoot, asset)), asset).toBe(true);
    }
  });

  it('rend le wordmark avec une source par thème et un mark indépendant', () => {
    const full = renderToStaticMarkup(React.createElement(BrandLogo, { variant: 'full' }));
    expect(full).toContain('/brand/aigency-logo-anime.svg');
    expect(full).toContain('/brand/aigency-logo-anime-light.svg');
    expect(full).toContain('alt="Aigency"');
    expect(full).toContain('dark:hidden');
    expect(full).toContain('dark:block');

    const mark = renderToStaticMarkup(React.createElement(BrandLogo, { variant: 'mark' }));
    expect(mark).toContain('/brand/aigency-mark.svg');
    expect(mark).not.toContain('aigency-logo-anime');
  });

  it('branche le favicon, l’icône PWA et le titre sur la marque', () => {
    const html = read('index.html');
    expect(html).toContain('/brand/favicon.svg');
    expect(html).toContain('/brand/apple-touch-icon.png');
    expect(html).toContain('<title>Aigency — Accès sécurisé</title>');
    expect(html).not.toContain('CRM Prospection');

    const manifest = JSON.parse(read('public/manifest.json'));
    expect(manifest.name).toBe('Aigency');
    expect(manifest.short_name).toBe('Aigency');
    expect(manifest.icons.map((icon: { src: string }) => icon.src)).toEqual([
      '/brand/icon-192.png',
      '/brand/icon-512.png',
    ]);
    expect(manifest.theme_color).toBe('#0B0C0E');
  });

  it('affiche la marque sur le login et dans la sidebar, sans ancien libellé', () => {
    const login = read('src/pages/LoginPage.tsx');
    expect(login).toContain('<BrandLogo variant="full"');
    expect(login).toContain('Accès sécurisé');
    expect(login).toContain('Accès sur invitation. Demandez votre accès.');
    expect(login).not.toContain('Connectez-vous à votre espace de travail.');
    expect(login).toContain('AccessRequestDialog');
    expect(login).not.toContain('Prospection</p>');
    expect(login).not.toContain('CRM commercial');
    expect(login).not.toContain('Reprendre la prospection.');

    const sidebar = read('src/components/layout/Sidebar.tsx');
    expect(sidebar).toContain('<BrandLogo');
    expect(sidebar).toContain('variant="full"');
    expect(sidebar).toContain('variant="mark"');
    expect(sidebar).not.toContain('>P</span>');
    expect(sidebar).not.toContain('Prospection');
  });
});

describe('formulaire public de demande d’accès', () => {
  it('demande nom, email, téléphone, ville, message et consentement', () => {
    const source = read('src/components/recruitment/AccessRequestDialog.tsx');
    for (const needle of [
      'access-name',
      'access-email',
      'access-phone',
      'access-city',
      'access-message',
      'access-consent',
      '12 mois',
      'api.recruitment.requestAccess',
      'website', // honeypot
    ]) {
      expect(source, needle).toContain(needle);
    }
  });

  it('ne révèle jamais les doublons d’email et garde un message générique', () => {
    const service = read('server/services/recruitment.ts');
    expect(service).toContain('if (await findUserByEmail(email)) return { ok: true };');
    expect(service).toContain('if (await findActiveCandidateByEmail(email)) return { ok: true };');
    // Le téléphone, lui, est validé explicitement : c'est le seul doublon que
    // l'utilisateur peut corriger dans le formulaire.
    expect(service).toContain("throw new RecruitmentError(409, 'phone_exists'");
  });
});

describe('parcours recrutement', () => {
  it('déclare les deux pages publiques hors de la garde privée', () => {
    const routes = read('src/routes/index.tsx');
    expect(routes).toContain('path="/invitation/:token"');
    expect(routes).toContain('path="/set-password/:token"');
    expect(routes.indexOf('/invitation/:token')).toBeLessThan(routes.indexOf('element={<PrivateRoute />}'));
    expect(routes.indexOf('/set-password/:token')).toBeLessThan(routes.indexOf('element={<PrivateRoute />}'));
  });

  it('met « Mes invitations » dans Ma journée, réservé aux N1', () => {
    const today = read('src/pages/TodayPage.tsx');
    expect(today).toContain('AgentInvitationsCard');
    expect(today).toContain('v2Certified === true');
    expect(today).toContain('training?.status.canCall === true');

    const card = read('src/components/recruitment/AgentInvitationsCard.tsx');
    expect(card).toContain('Mes invitations');
    expect(card).toContain('api.recruitment.invite');
    expect(card).toContain('api.recruitment.cancel');
    expect(card).toContain("invitation.status === 'invited'");
  });

  it('ajoute l’onglet Recrutement à l’espace admin', () => {
    const tabs = read('src/lib/tabParams.ts');
    expect(tabs).toContain("users: ['comptes', 'candidats', 'recrutement']");
    const users = read('src/pages/UsersPage.tsx');
    expect(users).toContain('RecruitmentPanel');
    expect(users).toContain('recrutement: \'Recrutement\'');
    expect(users).toContain("tab === 'recrutement'");

    const panel = read('src/components/admin/RecruitmentPanel.tsx');
    expect(panel).toContain('Nouvelles recrues');
    expect(panel).toContain('api.recruitment.approve');
    expect(panel).toContain('api.recruitment.reject');
    expect(panel).toContain('api.recruitment.link');
    expect(panel).toContain('Le compte ne sera créé qu’à son utilisation');
  });

  it('libelle tous les statuts sans laisser de statut brut', () => {
    const labels = [
      'Invitation envoyée',
      'Email confirmé',
      'À valider',
      'Approuvée',
      'Compte créé',
      'Refusée',
      'Expirée',
    ];
    for (const label of labels) {
      expect(renderToStaticMarkup(
        React.createElement(RecruitmentStatusBadge, {
          status: label === 'Invitation envoyée'
            ? 'invited'
            : label === 'Email confirmé'
              ? 'email_confirmed'
              : label === 'À valider'
                ? 'pending_admin'
                : label === 'Approuvée'
                  ? 'approved'
                  : label === 'Compte créé'
                    ? 'account_created'
                    : label === 'Refusée'
                      ? 'rejected'
                      : 'expired',
        }),
      )).toContain(label);
    }
  });
});
