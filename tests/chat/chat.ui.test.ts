import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CHAT_PAGE_TITLE, ChatDialog } from '../../src/pages/ChatPage';
import * as chatHook from '../../src/hooks/useChat';
import { NAV_MATRIX, pageTitleForPath } from '../../src/lib/permissions';

/**
 * VAGUE 3 — MESSAGERIE : correctifs d'interface.
 *
 * Le harnais du projet n'ouvre pas de navigateur (voir tests/ui) : le rendu
 * statique vérifie la structure aria et la présence de l'erreur DANS la
 * modale ; les comportements Escape / piège de focus / retour du focus sont
 * délégués à la primitive partagée `components/ui/dialog`, dont on verrouille
 * ici le contrat de source. Un test DOM complet demanderait jsdom, absent des
 * dépendances du projet.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(join(ROOT, relative), 'utf8');
const pageSource = read('src/pages/ChatPage.tsx');
const hookSource = read('src/hooks/useChat.ts');
const dialogPrimitiveSource = read('src/components/ui/dialog.tsx');
const sidebarSource = read('src/components/layout/Sidebar.tsx');
const headerSource = read('src/components/layout/Header.tsx');

const renderDialog = (error?: string | null) =>
  renderToStaticMarkup(
    React.createElement(
      ChatDialog,
      {
        title: 'Nouveau canal',
        description: 'Les agents ne voient que les membres choisis.',
        error,
        onClose: () => {},
      },
      React.createElement('form', null, React.createElement('p', null, 'Contenu de la modale')),
    ),
  );

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
  }
  return files;
}

describe('VAGUE 3 — l’erreur d’action est visible dans la modale', () => {
  it('affiche le message serveur dans un role=alert situé dans le panneau', () => {
    const markup = renderDialog('Un canal nommé « Partenariats » existe déjà.');

    const panel = markup.indexOf('role="dialog"');
    const alert = markup.indexOf('role="alert"');
    expect(panel).toBeGreaterThanOrEqual(0);
    expect(alert).toBeGreaterThan(panel);
    expect(markup.slice(alert)).toContain('Un canal nommé « Partenariats » existe déjà.');
  });

  it('reste persistante : pas de toast, pas de bouton de masquage', () => {
    const markup = renderDialog('Le serveur a refusé la mise à jour.');

    expect(markup).toContain('role="alert"');
    expect(markup).not.toContain('data-toast-type');
    expect(markup).not.toContain('Masquer l’erreur');
    expect(markup).not.toContain('aria-label="Masquer l\'erreur"');
  });

  it('n’affiche aucun role=alert sans erreur', () => {
    expect(renderDialog(null)).not.toContain('role="alert"');
  });

  it('rattache chaque erreur à la modale qui l’a déclenchée', () => {
    const scopes = [
      'new-direct',
      'new-channel',
      'rename',
      'archive',
      'edit',
      'delete',
      'members',
      'archived',
      'admin-directs',
      'leave',
      'leave-requests',
    ];
    for (const scope of scopes) {
      expect(pageSource).toContain(`modalError?.scope === '${scope}'`);
      // Le message n'est pas rendu dans la bannière de page : il est passé en
      // prop à la modale concernée, qui le place dans son propre panneau.
      expect(pageSource).toContain(
        `error={modalError?.scope === '${scope}' ? modalError.message : null}`,
      );
    }

    const wiredErrors =
      pageSource.match(/error=\{modalError\?\.scope === '[^']+' \? modalError\.message : null\}/g) ??
      [];
    expect(wiredErrors).toHaveLength(scopes.length);
  });

  it('ne route plus les erreurs d’action vers la bannière de page', () => {
    expect(pageSource).not.toContain('actionError');
    expect(pageSource).not.toContain('setActionError');
    // Les succès (demande de retrait, décision) peuvent utiliser le toast ;
    // une ERREUR d'action reste dans la modale qui l'a déclenchée.
    expect(pageSource).not.toMatch(/toast\([^;\n]*userFacingErrorMessage/);
  });

  it('conserve le message serveur tout en traduisant les pannes réseau', () => {
    // `userFacingErrorMessage` renvoie `err.message` pour une ApiError (donc le
    // texte métier du serveur) et normalise réseau / 429 / anglais navigateur.
    expect(pageSource).toContain('userFacingErrorMessage(err, fallback)');
    expect(pageSource).toContain('userFacingErrorMessage(err, \'Chargement des destinataires impossible\')');
  });

  it('ne laisse pas un chargement en vol effacer l’erreur d’action', () => {
    const start = pageSource.indexOf('const loadPeople');
    const end = pageSource.indexOf('const openNewDirect');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(pageSource.slice(start, end)).not.toContain('setModalError((current)');
  });
});

describe('VAGUE 3 — dialogue accessible (Escape, focus, nom)', () => {
  it('relie aria-labelledby au titre rendu dans le panneau', () => {
    const markup = renderDialog(null);

    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('aria-modal="true"');
    const labelledBy = /aria-labelledby="([^"]+)"/.exec(markup)?.[1];
    expect(labelledBy).toBeTruthy();
    expect(markup).toContain(`id="${labelledBy}"`);
    expect(markup).toContain('>Nouveau canal</h2>');
  });

  it('délègue à la primitive partagée : Escape, piège de focus, focus initial et retour', () => {
    expect(pageSource).toMatch(/from '\.\.\/components\/ui\/dialog'/);
    expect(pageSource).toContain('<Dialog open');

    // Contrat de la primitive : fermeture Escape, boucle Tab dans les deux
    // sens, focus initial dans le panneau et retour à l'élément ouvreur.
    expect(dialogPrimitiveSource).toContain("if (e.key === 'Escape' && open)");
    expect(dialogPrimitiveSource).toContain('onClose();');
    expect(dialogPrimitiveSource).toContain('openerRef.current = document.activeElement');
    expect(dialogPrimitiveSource).toContain('(first ?? panel).focus()');
    expect(dialogPrimitiveSource).toContain("e.key !== 'Tab'");
    expect(dialogPrimitiveSource).toContain('if (e.shiftKey)');
    expect(dialogPrimitiveSource).toContain('last.focus()');
    expect(dialogPrimitiveSource).toContain('first.focus()');
    expect(dialogPrimitiveSource).toContain('requestAnimationFrame');
    expect(dialogPrimitiveSource).toContain('openerRef.current?.focus?.()');
    expect(dialogPrimitiveSource).toContain('aria-labelledby');
    expect(dialogPrimitiveSource).toContain('aria-modal="true"');
  });

  it('n’utilise plus l’ancien dialogue local nommé par aria-label', () => {
    expect(pageSource).not.toContain('aria-label={title}');
    expect(pageSource).toContain('<DialogTitle');
  });

  it('laisse le focus initial et le retour du focus à la primitive partagée', () => {
    // `autoFocus` s'exécute avant l'effet du Dialog : la primitive mémoriserait
    // le champ (déjà focalisé) au lieu du bouton ouvreur, et le focus ne
    // reviendrait pas à la fermeture. C'est au Dialog de poser le focus.
    expect(pageSource).not.toContain('autoFocus');
  });
});

describe('VAGUE 3 — un seul nom : Messagerie', () => {
  it('aligne header, page et navigation', () => {
    expect(CHAT_PAGE_TITLE).toBe('Messagerie');
    expect(pageTitleForPath('/chat')).toBe('Messagerie');

    const navEntries = NAV_MATRIX.filter((entry) => entry.to === '/chat');
    expect(navEntries.length).toBeGreaterThanOrEqual(3);
    expect(new Set(navEntries.map((entry) => entry.label))).toEqual(new Set(['Messagerie']));

    expect(pageSource).toContain('{CHAT_PAGE_TITLE}');
    expect(pageSource).not.toMatch(/>\s*Chat\s*</);
  });

  it('header et sidebar lisent la même matrice, sans libellé Chat en dur', () => {
    expect(sidebarSource).toContain('{item.label}');
    expect(headerSource).toContain('pageTitleForPath(location.pathname)');
    expect(sidebarSource).not.toMatch(/>\s*Chat\s*</);
    expect(headerSource).not.toMatch(/>\s*Chat\s*</);
  });
});

describe('VAGUE 3 — code mort supprimé', () => {
  it('ne laisse ni ChannelList, ni CHAT_MESSAGE_EVENT, ni unreadTotal', () => {
    expect(existsSync(join(ROOT, 'src/components/chat/ChannelList.tsx'))).toBe(false);
    expect('CHAT_MESSAGE_EVENT' in chatHook).toBe(false);
    expect(hookSource).not.toContain('CHAT_MESSAGE_EVENT');
    expect(hookSource).not.toContain('unreadTotal');

    const importers = sourceFiles(join(ROOT, 'src'))
      .filter((file) => readFileSync(file, 'utf8').includes('ChannelList'))
      .map((file) => file.slice(ROOT.length));
    expect(importers).toEqual([]);
  });
});

describe('VAGUE 3 — le polling rafraîchit le fil actif', () => {
  it('utilise la même cadence de 30 s et recharge les messages du canal ouvert', () => {
    expect(chatHook.CHAT_POLL_INTERVAL_MS).toBe(30_000);
    expect(hookSource).toMatch(/if \(!activeChannelId \|\| connected\) return;/);
    expect(hookSource).toContain('}, CHAT_POLL_INTERVAL_MS);');
    expect(hookSource).toContain('loadTail(activeChannelId)');
    expect(hookSource).toContain('api.chat.markRead(activeChannelId)');
    // Le repli recharge aussi la liste des canaux (badges) : le libellé
    // « Actualisation périodique » ne promet rien de plus que ce qui tourne.
    expect(hookSource).toContain('setInterval(() => void loadChannels(true), 30_000)');
  });

  it('le libellé « Actualisation périodique » correspond au repli réel', () => {
    expect(pageSource).toMatch(
      /\{connected \? 'Temps réel actif' : 'Actualisation périodique'\}/,
    );
    // Un changement de canal pendant une requête ne doit pas marquer lu le fil
    // quitté (le badge resterait faux).
    expect(hookSource).toContain('activeChannelRef.current !== activeChannelId');
  });
});
