import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CHAT_PAGE_TITLE, ChatDialog, buildChannelMenuItems, chatChannelLink, leaveBehaviorFor } from '../../src/pages/ChatPage';
import {
  MESSAGE_REACTIONS,
  buildAuthorMenuItems,
  buildReactionChips,
} from '../../src/components/chat/MessageList';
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
const composerSource = read('src/components/chat/MessageComposer.tsx');
const messageListSource = read('src/components/chat/MessageList.tsx');
const apiSource = read('src/lib/api.ts');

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

describe('C4 — menu de canal', () => {
  const noop = () => {};
  const actions = {
    open: noop,
    markRead: noop,
    markUnread: noop,
    togglePin: noop,
    toggleMute: noop,
    toggleArchive: noop,
    copyLink: noop,
    leave: noop,
  };
  const prefs = {
    pinned: false,
    muted: false,
    archived: false,
    pinnedAt: null,
    mutedAt: null,
    archivedAt: null,
  };

  it('expose toutes les actions attendues, y compris l’état coché', () => {
    const items = buildChannelMenuItems({
      label: 'Équipe',
      kind: 'team',
      prefs: { ...prefs, pinned: true, muted: true },
      unread: 3,
      canLeave: true,
      actions,
    });
    const entries = items.filter((item) => item.type !== 'separator');
    expect(entries.map((item) => ('id' in item ? item.id : ''))).toEqual([
      'open',
      'mark-read',
      'mark-unread',
      'pin',
      'mute',
      'archive',
      'copy-link',
      'leave',
    ]);

    const pin = entries.find((item) => 'id' in item && item.id === 'pin');
    const mute = entries.find((item) => 'id' in item && item.id === 'mute');
    const leave = entries.find((item) => 'id' in item && item.id === 'leave');
    expect(pin && 'checked' in pin ? pin.checked : null).toBe(true);
    expect(mute && 'checked' in mute ? mute.checked : null).toBe(true);
    expect(leave && 'destructive' in leave ? leave.destructive : null).toBe(true);
  });

  it('désactive « marquer comme lu » sans non-lu et adapte les libellés direct', () => {
    const items = buildChannelMenuItems({
      label: 'Fatou',
      kind: 'direct',
      prefs: { ...prefs, archived: true },
      unread: 0,
      canLeave: true,
      actions,
    });
    const read = items.find((item) => 'id' in item && item.id === 'mark-read');
    const archive = items.find((item) => 'id' in item && item.id === 'archive');
    const leave = items.find((item) => 'id' in item && item.id === 'leave');
    expect(read && 'disabled' in read ? read.disabled : null).toBe(true);
    expect(archive && 'label' in archive ? archive.label : null).toBe(
      'Réafficher la conversation',
    );
    expect(leave && 'label' in leave ? leave.label : null).toBe(
      'Quitter la conversation…',
    );
  });

  it('omet « Quitter » quand le serveur refuserait (admin hors membres explicites)', () => {
    // Admin sur un custom implicite : le serveur répond 409 not_member.
    const adminImplicit = buildChannelMenuItems({
      label: 'Projet',
      kind: 'custom',
      prefs,
      unread: 0,
      canLeave: false,
      actions,
    });
    const implicitIds = adminImplicit
      .filter((item) => item.type !== 'separator')
      .map((item) => ('id' in item ? item.id : ''));
    expect(implicitIds).not.toContain('leave');
    // Les alternatives sourdine / archivage restent disponibles.
    expect(implicitIds).toEqual(expect.arrayContaining(['mute', 'archive']));

    // Agent non-admin : la sortie reste proposée sur tous les types de canal.
    for (const kind of ['general', 'team', 'admin', 'custom', 'direct'] as const) {
      const agentItems = buildChannelMenuItems({
        label: 'Canal',
        kind,
        prefs,
        unread: 0,
        canLeave: true,
        actions,
      });
      expect(
        agentItems.some((item) => 'id' in item && item.id === 'leave'),
        `leave présent pour ${kind} côté agent`,
      ).toBe(true);
    }

    // Le calcul côté page exige une membership explicite pour un admin.
    expect(pageSource).toContain('const canLeave = isAdmin');
    expect(pageSource).toContain('channel.members.some((member) => member.id === currentUserId)');
    expect(pageSource).toContain('canLeave,');
  });

  it('branche le menu sur chaque ligne et garde un kebab tactile', () => {
    expect(pageSource).toContain("from '../components/ui/context-menu'");
    expect(pageSource).toContain('buildChannelMenuItems({');
    expect(pageSource).toContain('kebabLabel={`Actions pour ${label}`}');
    // La ligne est un bouton frère du kebab, pas un bouton imbriqué.
    expect(pageSource).toContain('<ContextMenu');
    expect(pageSource).not.toContain('<button type="button" onClick={() => selectChannel');
  });

  it('construit le lien profond partageable', () => {
    expect(chatChannelLink(42, 'https://crm.example')).toBe(
      'https://crm.example/chat?channel=42',
    );
    expect(pageSource).toContain('chatChannelLink(channel.id, window.location.origin)');
  });
});

describe('C4 — matrice de sortie selon le type de canal', () => {
  it('custom : sortie immédiate, avertissement si dernier membre', () => {
    const behavior = leaveBehaviorFor('custom', { lastMember: true });
    expect(behavior.leavable).toBe(true);
    expect(behavior.confirmLabel).toBe('Quitter le canal');
    expect(behavior.warning).toContain('dernier membre');
  });

  it('direct : masquage personnel avec politique de réapparition', () => {
    const behavior = leaveBehaviorFor('direct');
    expect(behavior.leavable).toBe(true);
    expect(behavior.description).toContain('réapparaîtra');
    expect(behavior.confirmLabel).toBe('Masquer la conversation');
  });

  it('general/team/admin : non quittable, alternative sourdine/masquage', () => {
    for (const kind of ['general', 'team', 'admin'] as const) {
      const behavior = leaveBehaviorFor(kind);
      expect(behavior.leavable).toBe(false);
      expect(behavior.explanation).toContain('sourdine');
    }
  });

  it('le dialogue de sortie est branché sur la matrice', () => {
    expect(pageSource).toContain('leaveBehaviorFor(leaveTarget.kind');
    expect(pageSource).toContain('confirmLeave');
    expect(pageSource).not.toContain('api.chat.requestLeave');
    expect(pageSource).not.toContain('Envoyer la demande');
  });
});

describe('C4 — vue archivés et préférences visibles', () => {
  it('bascule includeArchived et rend une section dédiée', () => {
    expect(pageSource).toContain('aria-pressed={includeArchived}');
    expect(pageSource).toContain('setIncludeArchived(!includeArchived)');
    expect(pageSource).toContain('Afficher les archivés');
    expect(pageSource).toContain('chat-archived-heading');
    expect(pageSource).toContain('data-pinned={channel.prefs.pinned || undefined}');
    expect(pageSource).toContain('data-muted={channel.prefs.muted || undefined}');
    expect(pageSource).toContain('data-archived={hidden || undefined}');
  });

  it('exclut les canaux en sourdine du compteur local de section', () => {
    expect(pageSource).toContain('channel.prefs.muted ? 0 : Number(channel.unread) || 0');
  });
});

describe('C4 — menu du nom d’auteur', () => {
  const actions = { direct: () => {}, mention: () => {}, profile: () => {} };

  it('n’expose que les actions disponibles', () => {
    const items = buildAuthorMenuItems({
      name: 'Fatou',
      canDirect: true,
      canMention: true,
      canViewProfile: false,
      actions,
    });
    expect(items.map((item) => ('id' in item ? item.id : '')).filter(Boolean)).toEqual([
      'direct',
      'mention',
    ]);
    expect(items.some((item) => 'label' in item && String(item.label).includes('e-mail'))).toBe(
      false,
    );
  });

  it('ajoute le profil seulement quand la route existe (admin)', () => {
    const items = buildAuthorMenuItems({
      name: 'Fatou',
      canDirect: false,
      canMention: false,
      canViewProfile: true,
      actions,
    });
    expect(items).toHaveLength(1);
    expect(items[0] && 'id' in items[0] ? items[0].id : null).toBe('profile');
    expect(pageSource).toContain('onViewProfile={isAdmin ? viewAuthorProfile : undefined}');
    expect(pageSource).toContain('/admin/agents/');
  });

  it('conserve un handoff réel : le composeur expose #chat-composer', () => {
    // L'action « Mentionner » ne doit pas être morte : la cible DOM existe.
    expect(composerSource).toContain('id="chat-composer"');
    expect(composerSource).toContain('<textarea');
    expect(pageSource).toContain("document.getElementById('chat-composer')");
    expect(pageSource).toContain('HTMLTextAreaElement.prototype');
  });

  it('ouvre le menu au clic/tactile sans kebab permanent', () => {
    const messageListSource = read('src/components/chat/MessageList.tsx');
    expect(messageListSource).toContain('openAuthorMenu');
    expect(messageListSource).toContain("new MouseEvent('contextmenu'");
    expect(messageListSource).toContain('<ContextMenu');
    expect(messageListSource).toContain('kebab={false}');
    expect(messageListSource).not.toContain('Copier l’e-mail');
  });
});

/**
 * Lot 2 — réactions. Le harnais n'ouvre pas de navigateur : on teste les
 * fonctions pures (jeu d'emojis, chips, bascule optimiste) et les contrats de
 * source (aria, câblage page → liste → hook → API).
 */
describe('Lot 2 — réactions dans le fil', () => {
  const baseMessage = {
    id: 42,
    channelId: 1,
    authorId: 2,
    authorName: 'Alice',
    body: 'Coucou',
    mentions: [],
    createdAt: '2026-11-03T10:00:00.000Z',
    editedAt: null,
    deletedAt: null,
    deletedBy: null,
    reactions: [],
  };

  it('expose exactement les six codes et emojis autorisés', () => {
    expect(MESSAGE_REACTIONS.map((entry) => entry.code)).toEqual([
      'thumbs_up',
      'heart',
      'laugh',
      'tada',
      'eyes',
      'check',
    ]);
    expect(MESSAGE_REACTIONS.map((entry) => entry.emoji)).toEqual([
      '👍',
      '❤️',
      '😂',
      '🎉',
      '👀',
      '✅',
    ]);
    expect(new Set(MESSAGE_REACTIONS.map((entry) => entry.code)).size).toBe(6);
  });

  it('buildReactionChips garde l’ordre fixe et ignore codes inconnus / compteurs nuls', () => {
    const chips = buildReactionChips([
      { reaction: 'check', count: 2, reactedByMe: false },
      { reaction: 'thumbs_up', count: 3, reactedByMe: true },
      { reaction: 'eyes', count: 0, reactedByMe: false },
      { reaction: 'unknown' as any, count: 9, reactedByMe: true },
    ]);

    expect(chips.map((chip) => chip.code)).toEqual(['thumbs_up', 'check']);
    expect(chips[0]).toMatchObject({
      emoji: '👍',
      label: 'J’aime',
      count: 3,
      reactedByMe: true,
    });
    expect(buildReactionChips(undefined)).toEqual([]);
    expect(buildReactionChips(null)).toEqual([]);
  });

  it('applyReactionToggle ajoute, incrémente, décrémente et retire', () => {
    const added = chatHook.applyReactionToggle(baseMessage, 'heart');
    expect(added.reactions).toEqual([{ reaction: 'heart', count: 1, reactedByMe: true }]);

    const withOthers = {
      ...baseMessage,
      reactions: [{ reaction: 'heart', count: 2, reactedByMe: false }],
    };
    expect(chatHook.applyReactionToggle(withOthers, 'heart').reactions).toEqual([
      { reaction: 'heart', count: 3, reactedByMe: true },
    ]);

    const mine = {
      ...baseMessage,
      reactions: [{ reaction: 'heart', count: 2, reactedByMe: true }],
    };
    expect(chatHook.applyReactionToggle(mine, 'heart').reactions).toEqual([
      { reaction: 'heart', count: 1, reactedByMe: false },
    ]);

    const onlyMine = {
      ...baseMessage,
      reactions: [{ reaction: 'heart', count: 1, reactedByMe: true }],
    };
    expect(chatHook.applyReactionToggle(onlyMine, 'heart').reactions).toEqual([]);
  });

  it('branche le sélecteur, les chips et le toggle sans bouton imbriqué', () => {
    // Sélecteur : icône, libellé, état ARIA et fermeture par Échap.
    expect(messageListSource).toContain('SmilePlus');
    expect(messageListSource).toContain('aria-label="Réagir au message"');
    expect(messageListSource).toContain('aria-haspopup="true"');
    expect(messageListSource).toContain('aria-pressed={active}');
    expect(messageListSource).toContain('role="group"');
    expect(messageListSource).toContain('aria-label="Choisir une réaction"');

    // Chips agrégées sous la bulle : compteur, état personnel et aria-pressed.
    expect(messageListSource).toContain('buildReactionChips(message.reactions)');
    expect(messageListSource).toContain('aria-pressed={chip.reactedByMe}');
    expect(messageListSource).toContain('{chip.count}');
    expect(messageListSource).not.toMatch(/<button[^>]*>\s*<button/);

    // La barre d'actions reste accessible au focus et au tactile.
    expect(messageListSource).toContain('focus-within:opacity-100');

    // Page → liste → hook → client API.
    expect(pageSource).toContain('toggleReaction,');
    expect(pageSource).toContain('onToggleReaction={toggleReaction}');
    expect(hookSource).toContain('api.chat.toggleReaction');
    expect(hookSource).toContain('applyReactionToggle');
    expect(hookSource).toContain('snapshot.reactions ?? []');
    expect(hookSource).toContain("event.kind === 'chat.message.reaction'");
    expect(hookSource).toContain('loadTail(activeChannelId)');
    expect(apiSource).toContain('toggleReaction: (messageId: number, reaction: ChatReactionCode)');
    expect(apiSource).toContain('reactions: ChatReaction[]');
  });
});
