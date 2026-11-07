import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CHAT_PAGE_TITLE, ChatDialog, FORWARD_MAX_TARGETS, buildChannelMenuItems, buildConversationMenuItems, channelNotifyLevel, chatChannelLink, chatReportErrorMessage, leaveBehaviorFor } from '../../src/pages/ChatPage';
import {
  MESSAGE_REACTIONS,
  MessageList,
  buildAuthorMenuItems,
  buildReactionChips,
  canForwardMessage,
  forwardedFromLabel,
  lastReplyLabel,
  replyCountLabel,
  threadUnreadLabel,
} from '../../src/components/chat/MessageList';
import {
  ACCEPTED_ATTACHMENT_EXTENSIONS,
  ACCEPTED_ATTACHMENT_TYPES,
  ACCEPTED_FILE_TYPES,
  ACCEPTED_IMAGE_TYPES,
  ChatComposerContext,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  MessageComposer,
  chatFileIconKind,
  detectChatAttachmentKind,
  shouldApplyInitialBody,
  validateChatAttachment,
} from '../../src/components/chat/MessageComposer';
import {
  AttachmentPreview,
  attachmentFileIconKind,
  attachmentPreviewKindFor,
  formatAttachmentSize,
} from '../../src/components/chat/AttachmentPreview';
import {
  ChatSearchResults,
  buildChatSearchSnippet,
  chatSearchAuthorLabel,
  chatSearchChannelLabel,
  highlightChatSearchSnippet,
} from '../../src/components/chat/ChatSearchPanel';
import {
  BookmarksPanel,
  bookmarkAuthorLabel,
  bookmarkChannelLabel,
  bookmarkCountLabel,
  bookmarkPreview,
} from '../../src/components/chat/BookmarksPanel';
import {
  PinnedBar,
  pinAuthorLabel,
  pinPreview,
  pinnedCountLabel,
} from '../../src/components/chat/PinnedBar';
import { ThreadPanel } from '../../src/components/chat/ThreadPanel';
import { TypingIndicator } from '../../src/components/chat/TypingIndicator';
import * as chatHook from '../../src/hooks/useChat';
import {
  TYPING_EXPIRY_MS,
  TYPING_SWEEP_INTERVAL_MS,
  TYPING_THROTTLE_MS,
  applyBookmarkFlag,
  bookmarkItemFromMessage,
  chatForwardErrorMessage,
  chatReadReceiptLabel,
  typingLabel,
} from '../../src/hooks/useChat';
import { DRAFT_DEBOUNCE_MS, chatDraftKey } from '../../src/hooks/useChatDraft';
import {
  ApiError,
  CHAT_FILE_DOWNLOAD_TIMEOUT,
  CHAT_FILE_MAX_BYTES,
  CHAT_FILE_MIME_TYPES,
  CHAT_IMAGE_MAX_BYTES,
  chatAttachmentErrorMessage,
} from '../../src/lib/api';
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
const threadPanelSource = read('src/components/chat/ThreadPanel.tsx');
const draftHookSource = read('src/hooks/useChatDraft.ts');
const attachmentPreviewSource = read('src/components/chat/AttachmentPreview.tsx');
const searchPanelSource = read('src/components/chat/ChatSearchPanel.tsx');
const typingIndicatorSource = read('src/components/chat/TypingIndicator.tsx');
const bookmarksPanelSource = read('src/components/chat/BookmarksPanel.tsx');
const pinnedBarSource = read('src/components/chat/PinnedBar.tsx');
const apiSource = read('src/lib/api.ts');
const chatPresenceSource = read('server/services/chatPresence.ts');
const chatServiceSource = read('server/services/chat.ts');
const chatRoutesSource = read('server/routes/chat.ts');
const eventsSource = read('server/utils/events.ts');
const liveEventsSource = read('src/hooks/useLiveEvents.ts');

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
      'hide',
      'edit',
      'delete',
      'members',
      'archived',
      'admin-directs',
      'leave',
      'leave-requests',
      'report',
      'forward',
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
    expect(scopes).toHaveLength(14);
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
    setNotifyLevel: noop,
    toggleArchive: noop,
    copyLink: noop,
    leave: noop,
  };
  const prefs = {
    pinned: false,
    muted: false,
    archived: false,
    notifyLevel: 'all' as const,
    pinnedAt: null,
    mutedAt: null,
    archivedAt: null,
  };

  it('expose toutes les actions attendues, y compris l’état coché', () => {
    const items = buildChannelMenuItems({
      label: 'Équipe',
      kind: 'team',
      prefs: { ...prefs, pinned: true, muted: true, notifyLevel: 'none' },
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
      'notify-all',
      'notify-mentions',
      'notify-none',
      'archive',
      'copy-link',
      'leave',
    ]);

    const pin = entries.find((item) => 'id' in item && item.id === 'pin');
    const mute = entries.find((item) => 'id' in item && item.id === 'mute');
    const none = entries.find((item) => 'id' in item && item.id === 'notify-none');
    const leave = entries.find((item) => 'id' in item && item.id === 'leave');
    expect(pin && 'checked' in pin ? pin.checked : null).toBe(true);
    expect(mute && 'checked' in mute ? mute.checked : null).toBe(true);
    expect(none && 'checked' in none ? none.checked : null).toBe(true);
    expect(leave && 'destructive' in leave ? leave.destructive : null).toBe(true);
  });

  it('rend les trois niveaux de notification comme des cases cochées exclusives', () => {
    for (const level of ['all', 'mentions', 'none'] as const) {
      const entries = buildChannelMenuItems({
        label: 'Équipe',
        kind: 'team',
        prefs: { ...prefs, muted: level === 'none', notifyLevel: level },
        unread: 0,
        canLeave: true,
        actions,
      }).filter((item) => item.type !== 'separator');

      const levels = entries.filter(
        (item) => 'id' in item && String(item.id).startsWith('notify-'),
      );
      expect(levels.map((item) => ('label' in item ? item.label : ''))).toEqual([
        'Toutes les notifications',
        'Mentions seulement',
        'Aucune notification',
      ]);
      expect(
        levels.filter((item) => 'checked' in item && item.checked).map((item) => ('id' in item ? item.id : '')),
      ).toEqual([`notify-${level}`]);
    }
  });

  it('replie l’ancien état muted sur le niveau none', () => {
    expect(channelNotifyLevel({ ...prefs, notifyLevel: undefined })).toBe('all');
    expect(channelNotifyLevel({ ...prefs, muted: true, notifyLevel: undefined })).toBe('none');
    expect(channelNotifyLevel({ ...prefs, muted: true, notifyLevel: 'mentions' })).toBe('mentions');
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
      'Remettre dans ma liste',
    );
    expect(leave && 'label' in leave ? leave.label : null).toBe(
      'Quitter la conversation',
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

  it('câble les niveaux sur le PATCH dédié, avec toast et sans alias muted', () => {
    expect(pageSource).toContain("id: 'notify-all'");
    expect(pageSource).toContain("id: 'notify-mentions'");
    expect(pageSource).toContain("id: 'notify-none'");
    expect(pageSource).toContain("onSelect: () => actions.setNotifyLevel('all')");
    expect(pageSource).toContain("onSelect: () => actions.setNotifyLevel('mentions')");
    expect(pageSource).toContain("onSelect: () => actions.setNotifyLevel('none')");
    expect(pageSource).toContain('setNotifyLevel: (level) => setNotifyLevel(channel, level)');
    expect(pageSource).toContain(
      'void applyChannelPrefs(channel, { notifyLevel: level }, successMessage)',
    );
    expect(pageSource).toContain('Toutes les notifications sont activées.');
    expect(pageSource).toContain('Notifications limitées aux mentions.');
    expect(pageSource).toContain('Notifications désactivées pour ce canal.');
    expect(pageSource).toContain("setChannelPrefs(leaveTarget.id, { notifyLevel: 'none' })");
    expect(pageSource).toContain(
      'data-notify-level={channelNotifyLevel(channel.prefs)}',
    );
    // Le raccourci mute reste branché sur le même niveau, sans envoyer l'alias
    // en même temps que notifyLevel.
    expect(pageSource).toContain(
      "setNotifyLevel(channel, channelNotifyLevel(channel.prefs) === 'none' ? 'all' : 'none')",
    );
  });

  it('expose notifyLevel dans le client API et les types de patch', () => {
    expect(apiSource).toContain("export type ChatNotifyLevel = 'all' | 'mentions' | 'none'");
    expect(apiSource).toContain('notifyLevel?: ChatNotifyLevel');
    expect(apiSource).toContain('export interface ChatChannelPrefsPatch');
    expect(apiSource).toContain('notifyLevel?: ChatNotifyLevel;');
  });

  it('documente le contrat serveur : enum, DTO, non-lu et mentions', () => {
    expect(chatRoutesSource).toContain('notifyLevel: z.enum(CHAT_NOTIFY_LEVELS).optional()');
    expect(chatRoutesSource).toContain(
      'value.notifyLevel !== undefined && value.muted !== undefined',
    );
    expect(chatServiceSource).toContain('notifyLevel: chatChannelPrefs.notifyLevel');
    expect(chatServiceSource).toContain(
      "channel.prefs.notifyLevel !== 'none'",
    );
    expect(chatServiceSource).toContain(
      "eq(chatChannelPrefs.notifyLevel, 'none')",
    );
    // all et mentions sont équivalents aujourd'hui : la seule notification
    // émise est la mention, et elle est explicitement documentée.
    expect(chatServiceSource).toContain('all` et `mentions` sont volontairement traités');
  });
});

describe('A5 — menu unique de la conversation', () => {
  const noop = () => {};
  const actions = {
    newMessage: noop,
    createChannel: noop,
    bookmarks: noop,
    pins: noop,
    refresh: noop,
    archive: noop,
    leave: noop,
    members: noop,
    rename: noop,
    leaveRequests: noop,
    archivedChannels: noop,
    adminDirects: noop,
    deleteChannel: noop,
  };
  const prefs = {
    pinned: false,
    muted: false,
    archived: false,
    notifyLevel: 'all' as const,
    pinnedAt: null,
    mutedAt: null,
    archivedAt: null,
  };

  it('regroupe créer, renommer, membres, quitter et archiver dans un seul menu', () => {
    const ids = buildConversationMenuItems({
      kind: 'custom',
      prefs,
      canLeave: true,
      isAdmin: true,
      canManage: true,
      actions,
    })
      .filter((item) => item.type !== 'separator')
      .map((item) => ('id' in item ? item.id : ''));

    expect(ids).toEqual(
      expect.arrayContaining([
        'new-message',
        'new-channel',
        'members',
        'rename',
        'leave',
        'archive',
        'delete-channel',
        'admin-directs',
      ]),
    );
    // Une seule suppression définitive, réservée au menu admin.
    expect(ids.filter((id) => id === 'delete-channel')).toHaveLength(1);
  });

  it('nomme les deux sorties sans jargon et garde la suppression définitive côté admin', () => {
    const agent = buildConversationMenuItems({
      kind: 'direct',
      prefs,
      canLeave: true,
      isAdmin: false,
      canManage: false,
      actions,
    });
    const archive = agent.find((item) => 'id' in item && item.id === 'archive');
    const leave = agent.find((item) => 'id' in item && item.id === 'leave');
    expect(archive && 'label' in archive ? archive.label : null).toBe('Supprimer de ma liste');
    expect(leave && 'label' in leave ? leave.label : null).toBe('Quitter la conversation');
    expect(agent.some((item) => 'id' in item && item.id === 'delete-channel')).toBe(false);

    expect(pageSource).toContain('buildConversationMenuItems({');
    expect(pageSource).toContain('kebabLabel="Ouvrir le menu de la conversation"');
    expect(pageSource).toContain('Supprimer de votre liste ?');
    expect(pageSource).toContain('Elle n’est pas supprimée');
  });

  it('parle d’informations, plus de métadonnées, dans l’écran admin', () => {
    expect(pageSource).toContain('Informations sur les messages directs');
    expect(pageSource).not.toContain('Métadonnées des messages directs');
    expect(pageSource).not.toContain('Messages directs — métadonnées');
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
    expect(behavior.confirmLabel).toBe('Quitter la conversation');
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
    // Le composeur du canal utilise l'id par défaut ; celui du panneau de fil
    // en reçoit un distinct pour éviter un doublon d'id quand les deux sont
    // visibles côte à côte sur desktop.
    expect(composerSource).toContain("composerId = 'chat-composer'");
    expect(composerSource).toContain('id={composerId}');
    expect(pageSource).toContain('<MessageComposer');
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

/**
 * Lot 2 — fils. Mêmes contraintes que le reste du harnais : pas de jsdom. On
 * verrouille les fonctions pures, le rendu statique du panneau (aria, actions,
 * absence de pièce jointe) et le câblage page → liste → hook → API.
 */
describe('Lot 2 — fils de discussion', () => {
  const rootMessage = {
    id: 10,
    channelId: 1,
    authorId: 2,
    authorName: 'Alice',
    body: 'Message racine du fil',
    mentions: [],
    createdAt: '2026-11-03T09:00:00.000Z',
    editedAt: null,
    deletedAt: null,
    deletedBy: null,
    parentMessageId: null,
    replyCount: 3,
    lastReplyAt: '2026-11-03T10:15:00.000Z',
    reactions: [],
  };

  const replyMessage = {
    ...rootMessage,
    id: 11,
    authorId: 3,
    authorName: 'Bob',
    body: 'Première réponse du fil',
    createdAt: '2026-11-03T10:15:00.000Z',
    parentMessageId: 10,
    replyCount: 0,
    lastReplyAt: null,
  };

  const renderThread = (overrides: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      React.createElement(ThreadPanel, {
        root: rootMessage,
        replies: [replyMessage],
        hasMore: false,
        loading: false,
        loadingOlder: false,
        sending: false,
        members: [],
        currentUserId: 2,
        channelName: 'Général',
        channelArchived: false,
        canModerate: false,
        busyMessageId: null,
        onLoadOlder: () => {},
        onSend: async () => {},
        onClose: () => {},
        onToggleReaction: () => {},
        ...overrides,
      } as any),
    );

  it('formate le compteur et le résumé de dernière réponse sans « 0 réponses »', () => {
    expect(replyCountLabel(0)).toBe('Aucune réponse');
    expect(replyCountLabel(1)).toBe('1 réponse');
    expect(replyCountLabel(3)).toBe('3 réponses');
    expect(replyCountLabel(Number.NaN)).toBe('Aucune réponse');
    expect(lastReplyLabel(null)).toBeNull();
    expect(lastReplyLabel('2026-11-03T10:15:00.000Z')).toContain('Dernière réponse');
  });

  it('rend le panneau accessible : titre, racine, réponses, fermeture et composeur dédié', () => {
    const markup = renderThread();

    expect(markup).toContain('aria-label="Fil de discussion"');
    expect(markup).toContain('>Fil de discussion</h2>');
    expect(markup).toContain('aria-label="Fermer le fil"');
    expect(markup).toContain('aria-label="Message d’origine"');
    expect(markup).toContain('Message racine du fil');
    expect(markup).toContain('Première réponse du fil');
    expect(markup).toContain('3 réponses');
    expect(markup).toContain('Répondre dans le fil…');
    expect(markup).toContain('id="chat-thread-composer"');
    expect(markup).toContain('Votre réponse dans le fil');
  });

  it('ne propose jamais l’action de fil sur une réponse ; les pièces jointes passent par le composeur', () => {
    const markup = renderThread();

    // Le libellé du placeholder contient « dans le fil » : on cible l'action.
    expect(markup).not.toContain('aria-label="Répondre dans un fil"');
    // Pas de provider dans ce rendu isolé : le trombone du composeur est absent.
    expect(markup).not.toContain('Paperclip');
    // Le panneau ne fetch jamais les octets lui-même : il réutilise
    // MessageComposer, qui hérite du contexte fourni par ChatPage.
    expect(threadPanelSource).not.toContain('AttachmentPreview');
    expect(threadPanelSource).not.toMatch(/<button[^>]*>\s*<button/);
    expect(messageListSource).not.toMatch(/<button[^>]*>\s*<button/);
    expect(threadPanelSource).toContain('<MessageComposer');

    // La liste de réponses reçoit le toggle de réaction mais PAS onOpenThread.
    expect(threadPanelSource).toContain('onToggleReaction={onToggleReaction}');
    expect(threadPanelSource).not.toMatch(/onOpenThread=/);
  });

  it('affiche un état vide et bloque le composeur quand la racine est supprimée', () => {
    const empty = renderThread({ replies: [] });
    expect(empty).toContain('Aucune réponse pour l’instant');

    const deleted = renderThread({
      root: {
        ...rootMessage,
        body: '',
        deletedAt: '2026-11-03T11:00:00.000Z',
        deletedBy: 1,
        replyCount: 0,
        lastReplyAt: null,
      },
    });
    expect(deleted).toContain('Message supprimé');
    expect(deleted).toContain('Ce message a été supprimé');
    expect(deleted).toMatch(/textarea[^>]*disabled/);
  });

  it('câble l’entrée de fil dans la liste des messages racines', () => {
    expect(messageListSource).toContain('onOpenThread?: (message: ChatMessage) => void');
    expect(messageListSource).toContain('aria-label="Répondre dans un fil"');
    expect(messageListSource).toContain('const isReply = message.parentMessageId !== null');
    expect(messageListSource).toContain('const canReply = !isReply');
    expect(messageListSource).toContain('replyCountLabel(replyCount)');
    expect(messageListSource).toContain('lastReplyLabel(message.lastReplyAt)');
    expect(messageListSource).toContain('onOpenThread(message)');
    // Un clic sur le résumé ouvre le même fil que le bouton d'action.
    expect(messageListSource).toContain('Ouvrir le fil');
  });

  it('garde 14 portées de modale et branche le panneau dans la page', () => {
    const scopes = [
      'new-direct',
      'new-channel',
      'rename',
      'archive',
      'hide',
      'edit',
      'delete',
      'members',
      'archived',
      'admin-directs',
      'leave',
      'leave-requests',
      'report',
      'forward',
    ];
    expect(scopes).toHaveLength(14);
    for (const scope of scopes) {
      expect(pageSource).toContain(`modalError?.scope === '${scope}'`);
    }

    expect(pageSource).toContain("searchParams.get('thread')");
    expect(pageSource).toContain("next.set('thread'");
    expect(pageSource).toContain("next.delete('thread')");
    expect(pageSource).toContain("mobileView === 'thread-panel'");
    expect(pageSource).toContain('<ThreadPanel');
    expect(pageSource).toContain('onOpenThread={handleOpenThread}');
    expect(pageSource).toContain('onSend={sendReply}');
    expect(pageSource).toContain('onClose={handleCloseThread}');
    expect(pageSource).toContain('loadOlderReplies');
    expect(pageSource).toContain('threadLoadingOlder');
  });

  it('expose le contrat de fil du hook et du client API', () => {
    expect(hookSource).toContain('const [threadRoot, setThreadRoot]');
    expect(hookSource).toContain('const [threadReplies, setThreadReplies]');
    expect(hookSource).toContain('const [threadHasMore, setThreadHasMore]');
    expect(hookSource).toContain('const [threadLoading, setThreadLoading]');
    expect(hookSource).toContain('const [threadSending, setThreadSending]');
    expect(hookSource).toContain('const openThread = useCallback');
    expect(hookSource).toContain('const closeThread = useCallback');
    expect(hookSource).toContain('const loadOlderReplies = useCallback');
    expect(hookSource).toContain('const sendReply = useCallback');
    expect(hookSource).toContain('api.chat.replies(rootId');
    expect(hookSource).toContain('parentMessageId: root.id');
    expect(hookSource).toContain('Number(event.payload?.parentMessageId) === activeThread.id');
    expect(hookSource).toContain('setThreadReplies((prev) => mergeMessages(prev, page.replies))');
    // Les réactions existantes ne sont pas court-circuitées par le fil.
    expect(hookSource).toContain("event.kind === 'chat.message.reaction'");
    expect(hookSource).toContain('loadThreadTail');

    expect(apiSource).toContain('export interface ChatMessageRepliesPage');
    expect(apiSource).toContain('replies: (messageId: number, params:');
    expect(apiSource).toContain('parentMessageId?: number');
    expect(apiSource).toContain('parentMessageId: number | null');
    expect(apiSource).toContain('replyCount: number');
    expect(apiSource).toContain('lastReplyAt: string | null');
  });
});

/**
 * Lot 2 — pièces jointes. Toujours pas de jsdom : validation pure,
 * rendu statique (états initiaux) et contrats de source pour le fetch
 * authentifié + la révocation des object URLs.
 */
describe('Lot 2 — composeur de pièces jointes', () => {
  const renderComposer = () =>
    renderToStaticMarkup(
      React.createElement(
        ChatComposerContext.Provider,
        { value: { uploadAttachment: async () => null } },
        React.createElement(MessageComposer, {
          members: [],
          onSend: async () => {},
          sending: false,
          channelName: 'Général',
        }),
      ),
    );

  it('expose les bornes serveur par type et valide taille / type avant réseau', () => {
    expect(MAX_ATTACHMENTS).toBe(3);
    expect(MAX_ATTACHMENT_BYTES).toBe(2 * 1024 * 1024);
    expect(MAX_IMAGE_BYTES).toBe(2 * 1024 * 1024);
    expect(MAX_FILE_BYTES).toBe(10 * 1024 * 1024);
    expect(CHAT_IMAGE_MAX_BYTES).toBe(MAX_IMAGE_BYTES);
    expect(CHAT_FILE_MAX_BYTES).toBe(MAX_FILE_BYTES);
    expect([...CHAT_FILE_MIME_TYPES]).toEqual(['application/pdf', 'application/zip']);
    expect([...ACCEPTED_IMAGE_TYPES]).toEqual(['image/jpeg', 'image/png', 'image/webp']);

    // Images : borne 2 Mio, MIME ou extension quand le navigateur ne sait pas.
    expect(validateChatAttachment({ name: 'a.png', type: 'image/png', size: 1024 })).toBeNull();
    expect(
      validateChatAttachment({ name: 'a.webp', type: '', size: 1024 }),
    ).toBeNull();
    expect(validateChatAttachment({ name: 'a.gif', type: 'image/gif', size: 10 })).toContain(
      'Format non supporté',
    );
    expect(
      validateChatAttachment({ name: 'a.png', type: 'image/png', size: MAX_ATTACHMENT_BYTES + 1 }),
    ).toContain('Image trop volumineuse');
    expect(
      validateChatAttachment({ name: 'a.png', type: 'image/png', size: 0 }),
    ).toContain('vide');

    // Documents : borne 10 Mio, PDF/ZIP/DOCX/XLSX.
    expect(
      validateChatAttachment({ name: 'contrat.pdf', type: 'application/pdf', size: MAX_FILE_BYTES }),
    ).toBeNull();
    expect(
      validateChatAttachment({
        name: 'contrat.pdf',
        type: 'application/pdf',
        size: MAX_FILE_BYTES + 1,
      }),
    ).toContain('10 Mio');
    expect(
      validateChatAttachment({ name: 'archive.zip', type: '', size: 5 * 1024 * 1024 }),
    ).toBeNull();
    expect(
      validateChatAttachment({
        name: 'offre.docx',
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: 1024,
      }),
    ).toBeNull();
    expect(
      validateChatAttachment({
        name: 'tarifs.xlsx',
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        size: 1024,
      }),
    ).toBeNull();

    // Audio : même borne que les images, erreur dédiée.
    expect(
      validateChatAttachment({ name: 'note.webm', type: 'audio/webm', size: MAX_IMAGE_BYTES + 1 }),
    ).toContain('Note vocale trop volumineuse');
  });

  it('classe chaque fichier en type métier, avec l’icône de chip associée', () => {
    expect(detectChatAttachmentKind({ name: 'a.png', type: 'image/png' })).toBe('image');
    expect(detectChatAttachmentKind({ name: 'a.webp', type: '' })).toBe('image');
    expect(detectChatAttachmentKind({ name: 'note.webm', type: 'audio/webm' })).toBe('audio');
    expect(detectChatAttachmentKind({ name: 'note.ogg', type: '' })).toBe('audio');
    expect(detectChatAttachmentKind({ name: 'contrat.pdf', type: 'application/pdf' })).toBe('file');
    expect(detectChatAttachmentKind({ name: 'archive.zip', type: '' })).toBe('file');
    expect(detectChatAttachmentKind({ name: 'offre.docx', type: '' })).toBe('file');
    expect(detectChatAttachmentKind({ name: 'tarifs.xlsx', type: '' })).toBe('file');
    expect(detectChatAttachmentKind({ name: 'a.gif', type: 'image/gif' })).toBeNull();
    expect(detectChatAttachmentKind({ name: 'a.exe', type: 'application/octet-stream' })).toBeNull();

    expect(chatFileIconKind('contrat.pdf')).toBe('pdf');
    expect(chatFileIconKind('archive.ZIP')).toBe('zip');
    expect(chatFileIconKind('offre.docx')).toBe('docx');
    expect(chatFileIconKind('tarifs.xlsx')).toBe('xlsx');
    expect(chatFileIconKind('scan.bin')).toBe('file');
    expect(attachmentFileIconKind('contrat.pdf')).toBe('pdf');
  });

  it('rend le trombone, l’input caché et tous les formats seulement avec un contexte', () => {
    const markup = renderComposer();
    expect(markup).toContain('aria-label="Joindre un fichier"');
    expect(markup).toContain('type="file"');
    expect(markup).toContain('multiple');
    expect(markup).toContain('image/jpeg');
    expect(markup).toContain('audio/webm');
    expect(markup).toContain('application/pdf');
    expect(markup).toContain('application/zip');
    expect(markup).toContain('wordprocessingml.document');
    expect(markup).toContain('spreadsheetml.sheet');
    expect(markup).toContain('.docx');
    expect(markup).toContain('.xlsx');
    expect(markup).toContain('aria-label="Choisir des fichiers à joindre"');
    expect(markup).not.toContain('role="progressbar"');
    // Le libellé ne promet plus seulement une image : un PDF de 10 Mio passe.
    expect(markup).not.toContain('aria-label="Joindre une image"');
    expect(ACCEPTED_ATTACHMENT_TYPES).toContain('application/pdf');
    expect(ACCEPTED_ATTACHMENT_EXTENSIONS).toContain('.pdf');

    // Sans provider (thread rendu isolé), aucun trombone : le composant ne
    // devine jamais le canal.
    const standalone = renderToStaticMarkup(
      React.createElement(MessageComposer, {
        members: [],
        onSend: async () => {},
        sending: false,
        channelName: 'Général',
      }),
    );
    expect(standalone).not.toContain('Paperclip');
    expect(standalone).not.toContain('type="file"');
  });

  it('verrouille aperçu local, progression, retry et révocation des object URLs', () => {
    expect(composerSource).toContain('URL.createObjectURL(file)');
    expect(composerSource).toContain('URL.revokeObjectURL(entry.previewUrl)');
    expect(composerSource).toContain("previewUrl: kind === 'file' ? undefined : URL.createObjectURL(file)");
    expect(composerSource).toContain('entry.previewUrl) URL.revokeObjectURL');
    expect(composerSource).toContain('role="progressbar"');
    expect(composerSource).toContain('aria-valuenow={entry.progress}');
    expect(composerSource).toContain('aria-valuemin={0}');
    expect(composerSource).toContain('aria-valuemax={100}');
    expect(composerSource).toContain('attachmentsRef.current');
    expect(composerSource).toContain('MAX_ATTACHMENTS');
    expect(composerSource).toContain('readyAttachments');
    expect(composerSource).toContain('attachmentIds.length > 0 ? attachmentIds : undefined');
    expect(composerSource).toContain('disabled={!canSend}');
    expect(composerSource).toContain('const uploading = attachments.some');
    // Une pièce jointe en cours d'envoi bloque le bouton Envoyer.
    expect(composerSource).toContain('sending || submitting || uploading');
    // L'aperçu reste local (object URL) : aucun octet dans le DTO.
    expect(composerSource).toContain('src={entry.previewUrl}');
    // Un échec se relance sans recréer le fichier ; le retrait reste possible.
    expect(composerSource).toContain('retryUpload');
    expect(composerSource).toContain('Réessayer l’envoi de');
  });

  it('rend un chip de fichier avec nom, taille et téléchargement seulement au clic', () => {
    expect(composerSource).toContain("entry.kind === 'file'");
    expect(composerSource).toContain('formatAttachmentSize(entry.file.size)');
    expect(composerSource).toContain('ChatFileChipIcon');
    expect(composerSource).toContain('Envoi du fichier impossible.');
    expect(composerSource).toContain("kind === 'file' ? undefined : URL.createObjectURL(file)");

    // Sans état préexistant, aucun chip fichier n'est rendu au SSR : on
    // verrouille le contrat de source, faute de DOM pour simuler un clic.
    const markup = renderComposer();
    expect(markup).not.toContain('data-attachment-kind="file"');
  });

  it('prévisualise les images par fetch authentifié, sans URL publique', () => {
    expect(apiSource).toContain('export async function uploadChatAttachment');
    expect(apiSource).toContain('export async function chatAttachmentBlob');
    expect(apiSource).toContain("formData.append('file', file, file.name)");
    expect(apiSource).toContain('uploadWithProgress<{ attachment: ChatAttachment }>');
    expect(apiSource).toContain('`/chat/channels/${channelId}/attachments`');
    expect(apiSource).toContain('/chat/attachments/${attachmentId}`');
    expect(apiSource).toContain('Authorization');
    expect(apiSource).toContain('return res.blob();');
    expect(apiSource).toContain('attachments: ChatAttachment[]');
    expect(apiSource).not.toContain('/api/chat/attachments/${attachmentId}');

    expect(attachmentPreviewSource).toContain('chatAttachmentBlob(attachment.id, kind)');
    expect(attachmentPreviewSource).toContain('URL.createObjectURL(blob)');
    expect(attachmentPreviewSource).toContain('URL.revokeObjectURL(objectUrl)');
    expect(attachmentPreviewSource).toContain('target="_blank"');
    expect(attachmentPreviewSource).toContain('rel="noopener noreferrer"');
    expect(attachmentPreviewSource).toContain('data-attachment-id={attachment.id}');
    expect(attachmentPreviewSource).toContain('Aperçu indisponible');
    expect(attachmentPreviewSource).toContain('aria-busy="true"');
    expect(attachmentPreviewSource).not.toContain('fetch(');
  });

  it('télécharge un document au clic, sans aspirer 10 Mio au montage', () => {
    expect(apiSource).toContain('export const CHAT_IMAGE_MAX_BYTES = 2 * 1024 * 1024;');
    expect(apiSource).toContain('export const CHAT_FILE_MAX_BYTES = 10 * 1024 * 1024;');
    expect(apiSource).toContain("export const CHAT_FILE_MIME_TYPES = ['application/pdf', 'application/zip']");
    expect(apiSource).toContain('export async function downloadChatAttachment');
    expect(apiSource).toContain('export const CHAT_FILE_DOWNLOAD_TIMEOUT');
    expect(apiSource).toContain("kind === 'file' ? CHAT_FILE_DOWNLOAD_TIMEOUT.ms : REQUEST_TIMEOUT.ms");
    expect(apiSource).toContain('anchor.download = attachment.filename');
    expect(apiSource).toContain('URL.revokeObjectURL(url)');

    // Le composant branche le fetch seulement après le clic pour un fichier.
    expect(attachmentPreviewSource).toContain("if (kind === 'file')");
    expect(attachmentPreviewSource).toContain('downloadChatAttachment({');
    expect(attachmentPreviewSource).toContain('await downloadChatAttachment');
    expect(attachmentPreviewSource).toContain('Téléchargement…');
    expect(attachmentPreviewSource).toContain('aria-busy={downloading}');
    expect(attachmentPreviewSource).toContain('aria-live="polite"');
    expect(attachmentPreviewSource).toContain('chatAttachmentErrorMessage(error');

    const fileMarkup = renderToStaticMarkup(
      React.createElement(AttachmentPreview, {
        attachment: {
          id: 7,
          filename: 'contrat.pdf',
          mime: 'application/pdf',
          size: 9 * 1024 * 1024,
          kind: 'file',
        },
      }),
    );
    expect(fileMarkup).toContain('data-attachment-kind="file"');
    expect(fileMarkup).toContain('contrat.pdf');
    expect(fileMarkup).toContain('9,0 Mo');
    expect(fileMarkup).toContain('aria-label="Télécharger contrat.pdf"');
    expect(fileMarkup).toContain('Télécharger');
    // Aucun aperçu média, aucun object URL avant le clic.
    expect(fileMarkup).not.toContain('<audio');
    expect(fileMarkup).not.toContain('<img');
    expect(fileMarkup).not.toContain('blob:');
  });

  it('mappe les refus de quota et de stockage en messages actionnables', () => {
    expect(
      chatAttachmentErrorMessage(
        new ApiError(429, 'Quota', { code: 'attachment_quota_exceeded' }, 60),
      ),
    ).toContain('Quota de pièces jointes atteint');
    expect(
      chatAttachmentErrorMessage(
        new ApiError(429, 'Quota', { code: 'attachment_quota_exceeded' }, 60),
      ),
    ).toContain('60 s');
    expect(
      chatAttachmentErrorMessage(
        new ApiError(503, 'Stockage', { code: 'attachment_storage_unavailable' }),
      ),
    ).toContain('momentanément indisponible');
    expect(
      chatAttachmentErrorMessage(new ApiError(404, 'Absente', { code: 'attachment_not_found' })),
    ).toContain('n’existe plus');
    expect(chatAttachmentErrorMessage(new ApiError(415, 'Format', { code: 'unsupported_attachment_type' }))).toContain(
      'Format non supporté',
    );
    expect(chatAttachmentErrorMessage(new Error('boom'), 'Repli')).toBe('boom');
    expect(chatAttachmentErrorMessage(null, 'Repli')).toBe('Repli');
    // Les codes sont bien ceux du serveur S2.
    expect(apiSource).toContain("case 'attachment_quota_exceeded'");
    expect(apiSource).toContain("case 'attachment_storage_unavailable'");
    expect(apiSource).toContain("case 'attachment_not_found'");
    expect(CHAT_FILE_DOWNLOAD_TIMEOUT.ms).toBeGreaterThan(15_000);
  });

  it('branche les métadonnées dans la liste sans jamais transporter data', () => {
    expect(messageListSource).toContain("from './AttachmentPreview'");
    expect(messageListSource).toContain('<AttachmentPreview');
    expect(messageListSource).toContain('(message.attachments ?? []).map');
    expect(messageListSource).toContain('aria-label="Pièces jointes"');
    expect(messageListSource).toContain('message.body.trim().length > 0');
    expect(apiSource).not.toContain('data: Buffer');
  });

  it('partage l’upload avec le panneau de fil via le contexte du canal actif', () => {
    expect(pageSource).toContain('uploadAttachment,');
    expect(pageSource).toContain('<ChatComposerContext.Provider value={composerContextValue}>');
    expect(pageSource).toContain('uploadAttachment(activeChannelId, file, onProgress)');
    expect(pageSource).toContain('Envoi de la pièce jointe impossible.');
    // Le panneau de fil réutilise MessageComposer : il hérite du provider.
    expect(threadPanelSource).toContain('<MessageComposer');
    expect(threadPanelSource).toContain("composerId=\"chat-thread-composer\"");
  });

  it('formate les tailles et calcule un aperçu « Pièce jointe » pour un corps vide', () => {
    expect(formatAttachmentSize(512)).toBe('512 o');
    expect(formatAttachmentSize(2048)).toBe('2,0 Ko');
    expect(formatAttachmentSize(2 * 1024 * 1024)).toBe('2,0 Mo');
    expect(chatHook.chatMessagePreview('')).toBe('Pièce jointe');
    expect(chatHook.chatMessagePreview('  Bonjour  ')).toBe('Bonjour');
  });
});

/**
 * Recherche chat — toujours sans jsdom : helpers purs, rendu statique de la
 * partie présentationnelle et contrat de source pour le panneau.
 */
describe('Recherche chat — panneau et aperçu', () => {
  const searchRoot = {
    id: 11,
    channelId: 1,
    channelSlug: 'general',
    channelName: 'Général',
    channelKind: 'general' as const,
    authorId: 2,
    authorName: 'Alice Alpha',
    body: 'Le dossier aiguille est prêt pour la revue.',
    createdAt: '2026-11-03T10:15:00.000Z',
    parentMessageId: null,
    isReply: false,
    rootMessageId: 11,
  };
  const searchReply = {
    ...searchRoot,
    id: 12,
    authorId: 3,
    authorName: 'Bob Alpha',
    body: 'Réponse aiguille dans le fil.',
    parentMessageId: 11,
    isReply: true,
  };

  const renderSearch = (props: Record<string, unknown>) =>
    renderToStaticMarkup(
      React.createElement(
        ChatSearchResults,
        {
          status: 'ready',
          results: [],
          hasMore: false,
          loadingMore: false,
          error: null,
          query: 'aiguille',
          onSelect: () => {},
          onRetry: () => {},
          onLoadMore: () => {},
          ...props,
        } as any,
      ),
    );

  it('tronque autour du premier mot et borne les ellipses', () => {
    const body = `${'x'.repeat(200)} aiguille ${'y'.repeat(200)}`;
    const snippet = buildChatSearchSnippet(body, 'aiguille', 80);

    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet).toContain('aiguille');
    expect(snippet.length).toBeLessThanOrEqual(82);
    expect(buildChatSearchSnippet('Texte court', 'court')).toBe('Texte court');
  });

  it('découpe le surlignage en segments React, sans injecter de HTML', () => {
    const source = 'a <script> aiguille</script>';
    const segments = highlightChatSearchSnippet(source, 'aiguille');

    expect(segments.map((segment) => segment.text).join('')).toBe(source);
    expect(segments).toContainEqual({ text: 'aiguille', match: true });
    expect(segments.filter((segment) => segment.match)).toHaveLength(1);
    expect(highlightChatSearchSnippet('', 'aiguille')).toEqual([{ text: '', match: false }]);
  });

  it('nomme le canal et l’auteur, y compris un compte supprimé', () => {
    expect(chatSearchChannelLabel(searchRoot)).toBe('# Général');
    expect(
      chatSearchChannelLabel({
        channelKind: 'direct',
        channelName: 'Alice Alpha et Bob Alpha',
      }),
    ).toBe('Direct · Alice Alpha et Bob Alpha');
    expect(chatSearchAuthorLabel(searchRoot)).toBe('Alice Alpha');
    expect(chatSearchAuthorLabel({ authorName: null })).toBe('Compte supprimé');
  });

  it('rend les états vide, chargement et erreur', () => {
    expect(renderSearch({ status: 'idle' })).toContain('Saisissez au moins 2 caractères');
    expect(renderSearch({ status: 'loading' })).toContain('Recherche en cours');
    const failed = renderSearch({ status: 'error', error: 'Le serveur ne répond pas.' });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('Le serveur ne répond pas.');
    expect(failed).toContain('Réessayer');
  });

  it('rend les résultats avec canal, auteur, extrait surligné et badge de réponse', () => {
    const markup = renderSearch({
      results: [searchReply, searchRoot],
      hasMore: true,
    });

    expect(markup).toContain('aria-label="Résultats de la recherche"');
    expect(markup).toContain('# Général');
    expect(markup).toContain('Alice Alpha');
    expect(markup).toContain('Bob Alpha');
    expect(markup).toContain('<mark');
    expect(markup).toContain('Réponse');
    expect(markup).toContain('Charger les résultats plus anciens');
  });

  it('câble le bouton, le debounce et l’ouverture du fil dans la page', () => {
    expect(pageSource).toContain('aria-label="Rechercher dans les messages"');
    expect(pageSource).toContain('<ChatSearchPanel');
    expect(pageSource).toContain('onSelect={handleSearchSelect}');
    expect(pageSource).toContain('selectChannel(result.channelId)');
    expect(pageSource).toContain('openThread(result.rootMessageId)');
    expect(pageSource).toContain("next.set('thread', String(result.rootMessageId))");
    expect(pageSource).toContain('setSearchOpen(false)');

    expect(searchPanelSource).toContain('createDebouncedTask');
    expect(searchPanelSource).toContain('SEARCH_DEBOUNCE_MS');
    expect(searchPanelSource).toContain('shouldSearch');
    expect(searchPanelSource).toContain('api.chat.search');
    expect(searchPanelSource).toContain('<Dialog');
    expect(searchPanelSource).toContain('onClose={onClose}');
    expect(searchPanelSource).toContain('aria-label="Fermer la recherche"');
    expect(searchPanelSource).not.toContain('dangerouslySetInnerHTML');

    expect(apiSource).toContain('export interface ChatSearchResult');
    expect(apiSource).toContain('search: (params: { q: string');
  });
});

/**
 * Lot 3 — brouillons. Sans jsdom : contrat de source pour les timers et les
 * appels API, fonction pure pour la règle « ne jamais écraser une frappe », et
 * rendu statique pour vérifier que le composeur reste utilisable.
 */
describe('Lot 3 — frappe et accusés de lecture', () => {
  it('formate la frappe : une, deux, puis N personnes', () => {
    expect(typingLabel([])).toBeNull();
    expect(typingLabel(['  '])).toBeNull();
    expect(typingLabel(['Alice'])).toBe('Alice écrit…');
    expect(typingLabel(['Alice', 'Bob'])).toBe('Alice et Bob écrivent…');
    expect(typingLabel(['Alice', 'Bob', 'Carol'])).toBe('3 personnes écrivent…');
    // Deux onglets d'une même personne ne comptent qu'une fois.
    expect(typingLabel(['Alice', 'Alice'])).toBe('Alice écrit…');
    expect(TYPING_EXPIRY_MS).toBe(3_000);
    expect(TYPING_SWEEP_INTERVAL_MS).toBe(1_000);
    expect(TYPING_THROTTLE_MS).toBe(2_500);
  });

  it('formate les accusés : « Lu » en direct, « Lu par N/M » en groupe', () => {
    expect(chatReadReceiptLabel(null)).toBeNull();
    expect(
      chatReadReceiptLabel({
        mode: 'direct',
        channelId: 1,
        messageId: 2,
        lastMessageAt: '2026-01-01T10:00:00.000Z',
        peer: { userId: 3, lastReadAt: null, hasRead: false },
      }),
    ).toBeNull();
    expect(
      chatReadReceiptLabel({
        mode: 'direct',
        channelId: 1,
        messageId: 2,
        lastMessageAt: '2026-01-01T10:00:00.000Z',
        peer: { userId: 3, lastReadAt: '2026-01-01T10:01:00.000Z', hasRead: true },
      }),
    ).toBe('Lu');
    expect(
      chatReadReceiptLabel({
        mode: 'group',
        channelId: 1,
        messageId: 2,
        readCount: 0,
        totalMembers: 3,
        lastMessageId: 2,
        lastMessageAt: '2026-01-01T10:00:00.000Z',
        lastReadAt: null,
      }),
    ).toBeNull();
    expect(
      chatReadReceiptLabel({
        mode: 'group',
        channelId: 1,
        messageId: 2,
        readCount: 2,
        totalMembers: 3,
        lastMessageId: 2,
        lastMessageAt: '2026-01-01T10:00:00.000Z',
        lastReadAt: '2026-01-01T10:01:00.000Z',
      }),
    ).toBe('Lu par 2/3');
    // Un compteur incohérent ne produit jamais « Lu par 4/3 ».
    expect(
      chatReadReceiptLabel({
        mode: 'group',
        channelId: 1,
        messageId: 2,
        readCount: 4,
        totalMembers: 3,
        lastMessageId: 2,
        lastMessageAt: '2026-01-01T10:00:00.000Z',
        lastReadAt: null,
      }),
    ).toBe('Lu par 3/3');
  });

  it('rend l’indicateur avec aria-live polite et sans libellé vide', () => {
    const empty = renderToStaticMarkup(
      React.createElement(TypingIndicator, { label: null }),
    );
    expect(empty).toContain('aria-live="polite"');
    expect(empty).toContain('role="status"');
    expect(empty).not.toContain('écrit');

    const markup = renderToStaticMarkup(
      React.createElement(TypingIndicator, { label: 'Alice écrit…' }),
    );
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain('Alice écrit…');
    expect(typingIndicatorSource).not.toContain('dangerouslySetInnerHTML');
    expect(typingIndicatorSource).not.toContain('body');
  });

  it('consomme les événements éphémères sans marquer lu', () => {
    expect(liveEventsSource).toContain("'chat.typing'");
    expect(liveEventsSource).toContain("'chat.read'");
    expect(hookSource).toContain('const { events, ephemeral, connected, ready }');
    expect(hookSource).toContain('ephemeralSeenRef');
    expect(hookSource).toContain('TYPING_EXPIRY_MS');
    expect(hookSource).toContain('TYPING_SWEEP_INTERVAL_MS');
    expect(hookSource).toContain('setInterval(');
    expect(hookSource).toContain('entry.channelId === activeChannelId');
    expect(hookSource).toContain('entry.threadRootId === activeThreadId');
    expect(hookSource).toContain('TYPING_THROTTLE_MS');
    expect(hookSource).toContain('typingThrottleRef');
    expect(hookSource).toContain('parentMessageId');
    expect(hookSource).toContain('api.chat.sendTyping');
    expect(hookSource).toContain('api.chat.receipts');
    expect(hookSource).toContain('loadReceipts');
    // Le bloc éphémère ne doit jamais appeler markRead : seule une lecture
    // réelle (ouverture, polling, SSE message) avance le curseur.
    const ephemeralStart = hookSource.indexOf('Flux éphémère : frappe et lecture.');
    const ephemeralEnd = hookSource.indexOf('const channelTypingUsers');
    expect(ephemeralStart).toBeGreaterThan(-1);
    expect(ephemeralEnd).toBeGreaterThan(ephemeralStart);
    expect(hookSource.slice(ephemeralStart, ephemeralEnd)).not.toContain('api.chat.markRead');
  });

  it('expose les routes et les contrats API de frappe / accusés', () => {
    expect(apiSource).toContain('sendTyping: (channelId: number');
    expect(apiSource).toContain('receipts: (channelId: number, messageId: number)');
    expect(apiSource).toContain('/chat/channels/${channelId}/typing');
    expect(apiSource).toContain('/chat/channels/${channelId}/receipts?messageId=');
    expect(apiSource).toContain("mode: 'direct'");
    expect(apiSource).toContain("mode: 'group'");
    expect(apiSource).toContain('ChatMessageReceipts');

    expect(chatRoutesSource).toContain("'/channels/:id/receipts'");
    expect(chatRoutesSource).toContain("'/channels/:id/typing'");
    expect(chatRoutesSource).toContain('limit: 240');
    expect(chatRoutesSource).toContain('res.status(204).end()');

    expect(chatPresenceSource).toContain('export async function signalTyping');
    expect(chatPresenceSource).toContain('export async function getChannelReceipts');
    expect(chatPresenceSource).toContain('channelMembers(channel)');
    expect(chatPresenceSource).toContain('inArray(');
    expect(chatPresenceSource).toContain('threadRootId');
    // Le payload de frappe ne porte jamais de corps.
    expect(chatPresenceSource).not.toContain('body:');
    expect(chatPresenceSource).not.toContain('draft');

    // chat.read : après l'UPSERT, et seulement direct/custom/team.
    const readStart = chatServiceSource.indexOf('export async function markChannelRead');
    const readEnd = chatServiceSource.indexOf('export interface UnreadSummary');
    const readBlock = chatServiceSource.slice(readStart, readEnd);
    expect(readBlock).toContain("channel.kind === 'direct'");
    expect(readBlock).toContain("channel.kind === 'custom'");
    expect(readBlock).toContain("channel.kind === 'team'");
    expect(readBlock).toContain("kind: 'chat.read'");
    expect(readBlock.indexOf('returning({ lastReadAt')).toBeLessThan(
      readBlock.indexOf("kind: 'chat.read'"),
    );
  });

  it('insère l’indicateur entre la liste et le composeur, dans le canal et le fil', () => {
    const listAt = pageSource.indexOf('<MessageList');
    const typingAt = pageSource.indexOf('<TypingIndicator label={channelTypingLabel}');
    const composerAt = pageSource.indexOf('<MessageComposer', typingAt);
    expect(listAt).toBeGreaterThan(-1);
    expect(typingAt).toBeGreaterThan(listAt);
    expect(composerAt).toBeGreaterThan(typingAt);
    expect(pageSource).toContain('onTyping={() => void sendTyping()}');
    expect(pageSource).toContain('readReceiptLabel={channelReadReceiptLabel}');
    expect(pageSource).toContain('typingLabel={threadTypingLabel}');
    expect(pageSource).toContain('readReceiptLabel={threadReadReceiptLabel}');
    expect(pageSource).toContain('onTyping={() => void sendTyping(threadRoot.id)}');

    expect(threadPanelSource).toContain('<TypingIndicator label={typingLabel} />');
    const threadMessagesAt = threadPanelSource.indexOf('<MessageList');
    const threadTypingAt = threadPanelSource.indexOf('<TypingIndicator');
    const threadComposerAt = threadPanelSource.indexOf('<MessageComposer', threadTypingAt);
    expect(threadTypingAt).toBeGreaterThan(threadMessagesAt);
    expect(threadComposerAt).toBeGreaterThan(threadTypingAt);
    expect(threadPanelSource).toContain('readReceiptLabel={readReceiptLabel}');
    expect(threadPanelSource).toContain('onTyping={onTyping}');
  });

  it('appelle onTyping à chaque changement et n’affiche l’accusé que sous la dernière bulle', () => {
    expect(composerSource).toContain('onTyping?: () => void');
    const changeStart = composerSource.indexOf('const handleChange =');
    const changeEnd = composerSource.indexOf('const handleSelect');
    const changeBlock = composerSource.slice(changeStart, changeEnd);
    expect(changeBlock).toContain('onTyping?.()');

    expect(messageListSource).toContain('readReceiptLabel?: string | null');
    expect(messageListSource).toContain('lastOwnMessageId');
    expect(messageListSource).toContain('message.id === lastOwnMessageId');
    expect(messageListSource).toContain('readReceiptLabel &&');
    expect(messageListSource).toContain('data-read-receipt');
  });

  it('laisse intacte la matrice des 14 portées de modale', () => {
    const scopes = [
      'new-direct',
      'new-channel',
      'rename',
      'archive',
      'hide',
      'edit',
      'delete',
      'members',
      'archived',
      'admin-directs',
      'leave',
      'leave-requests',
      'report',
      'forward',
    ];
    expect(scopes).toHaveLength(14);
    for (const scope of scopes) {
      expect(pageSource).toContain(`modalError?.scope === '${scope}'`);
    }
    const wired =
      pageSource.match(/error=\{modalError\?\.scope === '[^']+' \? modalError\.message : null\}/g) ??
      [];
    expect(wired).toHaveLength(scopes.length);
  });
});

describe('Lot 3 — brouillons de message', () => {
  it('expose le type et les trois opérations du client API', () => {
    expect(apiSource).toContain('export interface ChatDraft');
    expect(apiSource).toContain('updatedAt: string');
    expect(apiSource).toContain('getDraft: (channelId: number');
    expect(apiSource).toContain('putDraft: (channelId: number, body: string');
    expect(apiSource).toContain('deleteDraft: (channelId: number');
    expect(apiSource).toContain('`/chat/channels/${channelId}/draft');
    expect(apiSource).toContain("method: 'PUT'");
    expect(apiSource).toContain("method: 'DELETE'");
  });

  it('débounce à 800 ms, restaure au montage et sérialise PUT/DELETE', () => {
    expect(DRAFT_DEBOUNCE_MS).toBe(800);
    expect(draftHookSource).toContain('.getDraft(channelId, parent)');
    expect(draftHookSource).toContain('.putDraft(targetChannelId, body, targetParent)');
    expect(draftHookSource).toContain('.deleteDraft(channelId, parent)');
    expect(draftHookSource).toContain('clearTimeout(');
    expect(draftHookSource).toContain('setTimeout(');
    expect(draftHookSource).toContain('requestIdRef');
    expect(draftHookSource).toContain('keyRef.current !== contextKey');
    // Le blur puis l'envoi ne peuvent pas recréer un brouillon après le DELETE.
    expect(draftHookSource).toContain('queueRef');
    expect(draftHookSource).toContain('queueRef.current.then(task, task)');
    // Un GET lent ne remplace pas un texte déjà saisi.
    expect(draftHookSource).toContain('touchedRef.current');
    ExpectNoPiiLogs(draftHookSource);
  });

  it('cloisonne les clés canal / fil / utilisateur', () => {
    expect(chatDraftKey(7, 12, null)).toBe('7:12:root');
    expect(chatDraftKey(7, 12, undefined)).toBe('7:12:root');
    expect(chatDraftKey(7, 12, 34)).toBe('7:12:34');
    expect(chatDraftKey(7, 12, 34)).not.toBe(chatDraftKey(7, 12, 35));
    expect(chatDraftKey(7, 12, null)).not.toBe(chatDraftKey(8, 12, null));
    expect(chatDraftKey(null, 12, null)).toBeNull();
    expect(chatDraftKey(7, null, null)).toBeNull();
  });

  it('n’applique initialBody qu’avant la première frappe', () => {
    expect(shouldApplyInitialBody(false)).toBe(true);
    expect(shouldApplyInitialBody(true)).toBe(false);
    expect(composerSource).toContain('initialBody?: string');
    expect(composerSource).toContain('onDraftChange?: (body: string) => void');
    expect(composerSource).toContain('onDraftClear?: () => void | Promise<void>');
    expect(composerSource).toContain('const dirtyRef = useRef(false)');
    expect(composerSource).toContain('shouldApplyInitialBody(dirtyRef.current)');
    expect(composerSource).toContain('dirtyRef.current = true');
    expect(composerSource).toContain('dirtyRef.current = false');
    expect(composerSource).toContain('onDraftChange?.(next)');
    expect(composerSource).toContain('void onDraftClear?.()');
    expect(composerSource).toContain('onBlur={() => onDraftSave?.()}');
    // Le composeur HTML reste contrôlé et accessible.
    const markup = renderToStaticMarkup(
      React.createElement(MessageComposer, {
        members: [],
        onSend: async () => {},
        sending: false,
        channelName: 'Général',
        composerId: 'draft-composer',
        initialBody: 'Brouillon serveur',
      }),
    );
    expect(markup).toContain('id="draft-composer"');
    expect(markup).toContain('maxLength="2000"');
    expect(markup).not.toContain('dangerouslySetInnerHTML');
  });

  it('câble le brouillon du canal dans la page et celui du fil dans le panneau', () => {
    expect(pageSource).toContain('useChatDraft({');
    expect(pageSource).toContain('channelId: activeChannelId');
    expect(pageSource).toContain('initialBody={channelDraft.initialBody}');
    expect(pageSource).toContain('onDraftChange={channelDraft.onChange}');
    expect(pageSource).toContain('onDraftSave={() => void channelDraft.saveNow()}');
    expect(pageSource).toContain('onDraftClear={channelDraft.clear}');
    expect(pageSource).toContain('channelId={activeChannel.id}');

    expect(threadPanelSource).toContain('useChatDraft({');
    expect(threadPanelSource).toContain('parentMessageId: root.id');
    expect(threadPanelSource).toContain('initialBody={draft.initialBody}');
    expect(threadPanelSource).toContain('onDraftChange={draft.onChange}');
    expect(threadPanelSource).toContain('onDraftClear={draft.clear}');
  });

  it('laisse intacte la matrice des 14 portées de modale', () => {
    const scopes = [
      'new-direct',
      'new-channel',
      'rename',
      'archive',
      'hide',
      'edit',
      'delete',
      'members',
      'archived',
      'admin-directs',
      'leave',
      'leave-requests',
      'report',
      'forward',
    ];
    expect(scopes).toHaveLength(14);
    for (const scope of scopes) {
      expect(pageSource).toContain(`modalError?.scope === '${scope}'`);
    }
  });
});

/** Aucun corps de brouillon ne doit finir dans les logs ou le stockage local. */
function ExpectNoPiiLogs(source: string) {
  expect(source).not.toMatch(/console\.(log|info|warn|error|debug)/);
  expect(source).not.toContain('localStorage');
  expect(source).not.toContain('sessionStorage');
}

/**
 * Lot 4a — BADGES DE FIL NON LU.
 *
 * Toujours sans jsdom : rendu statique d'une racine et du panneau, puis
 * verrouillage des contrats de source qui relient le hook, l'API et la page.
 */
describe('Lot 4a — badges de fil non lu', () => {
  const rootMessage = {
    id: 41,
    channelId: 7,
    authorId: 2,
    authorName: 'Bob',
    body: 'Message racine du fil',
    mentions: [],
    createdAt: '2026-11-03T10:00:00.000Z',
    editedAt: null,
    deletedAt: null,
    deletedBy: null,
    parentMessageId: null,
    replyCount: 5,
    lastReplyAt: '2026-11-03T10:15:00.000Z',
    threadUnread: 3,
    reactions: [],
    attachments: [],
  };

  const renderRoots = (messages: unknown[]) =>
    renderToStaticMarkup(
      React.createElement(MessageList, {
        messages,
        members: [],
        currentUserId: 2,
        channelName: 'Général',
        loading: false,
        loadingOlder: false,
        hasMore: false,
        onLoadOlder: () => {},
        onOpenThread: () => {},
      } as any),
    );

  it('formate un libellé distinct du compteur de réponses', () => {
    expect(threadUnreadLabel(0)).toBe('Aucune réponse non lue');
    expect(threadUnreadLabel(1)).toBe('1 réponse non lue');
    expect(threadUnreadLabel(3)).toBe('3 réponses non lues');
    expect(threadUnreadLabel(Number.NaN)).toBe('Aucune réponse non lue');
    expect(threadUnreadLabel(3)).not.toBe(replyCountLabel(3));
  });

  it('affiche le badge de fil à côté du compteur de réponses', () => {
    const markup = renderRoots([rootMessage]);

    expect(markup).toContain('data-thread-unread="3"');
    expect(markup).toContain('aria-label="3 réponses non lues"');
    // Le compteur total du fil reste visible et indépendant du badge.
    expect(markup).toContain('5 réponses');
    expect(markup).toContain('Ouvrir le fil');
  });

  it('n’affiche aucun badge quand toutes les réponses sont lues', () => {
    const markup = renderRoots([{ ...rootMessage, threadUnread: 0 }]);
    expect(markup).not.toContain('data-thread-unread');
    expect(markup).not.toContain('réponse non lue');
    expect(markup).toContain('5 réponses');
  });

  it('affiche le non-lu et l’action de lecture dans l’en-tête du panneau', () => {
    const markup = renderToStaticMarkup(
      React.createElement(ThreadPanel, {
        root: { ...rootMessage, threadUnread: 2 },
        channelId: 7,
        replies: [],
        hasMore: false,
        loading: false,
        loadingOlder: false,
        sending: false,
        members: [],
        currentUserId: 2,
        channelName: 'Général',
        onLoadOlder: () => {},
        onSend: async () => {},
        onClose: () => {},
        onMarkThreadRead: () => {},
      } as any),
    );

    expect(markup).toContain('2 réponses non lues');
    expect(markup).toContain('aria-label="Marquer le fil comme lu"');
    expect(markup).toContain('Marquer comme lu');
    // Le compteur de réponses n'est pas remplacé par le badge.
    expect(markup).toContain('5 réponses');
  });

  it('câble openThread → markThreadRead sans marquer le canal lu', () => {
    expect(hookSource).toContain('const markThreadRead = useCallback');
    expect(hookSource).toContain('api.chat.markThreadRead(rootId)');
    expect(hookSource).toContain("threadUnread: 0");

    const start = hookSource.indexOf('const openThread = useCallback');
    const end = hookSource.indexOf('const closeThread', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const openBlock = hookSource.slice(start, end);
    expect(openBlock).toContain('void markThreadRead(rootId)');
    // Lire un fil ne doit jamais appeler le marquage lu du CANAL.
    expect(openBlock).not.toContain('markChannelRead');
    expect(openBlock).not.toContain('api.chat.markRead');

    expect(pageSource).toContain('markThreadRead');
    expect(pageSource).toContain('onMarkThreadRead={() => void markThreadRead(threadRoot.id)}');
    expect(threadPanelSource).toContain('onMarkThreadRead?: () => void');
    expect(threadPanelSource).toContain('root.threadUnread');
    expect(messageListSource).toContain('message.threadUnread');
    expect(messageListSource).toContain('data-thread-unread');
    expect(apiSource).toContain('export interface ChatThreadReadResult');
    expect(apiSource).toContain('markThreadRead: (rootId: number)');
    expect(apiSource).toContain('`/chat/messages/${rootId}/read`');
    expect(apiSource).toContain('threadUnread: number');
  });

  it('laisse intactes les 14 portées de modale de la page', () => {
    const scopes = [
      'new-direct',
      'new-channel',
      'rename',
      'archive',
      'hide',
      'edit',
      'delete',
      'members',
      'archived',
      'admin-directs',
      'leave',
      'leave-requests',
      'report',
      'forward',
    ];
    expect(scopes).toHaveLength(14);
    for (const scope of scopes) {
      expect(pageSource).toContain(`modalError?.scope === '${scope}'`);
      expect(pageSource).toContain(
        `error={modalError?.scope === '${scope}' ? modalError.message : null}`,
      );
    }
    const wired =
      pageSource.match(/error=\{modalError\?\.scope === '[^']+' \? modalError\.message : null\}/g) ??
      [];
    expect(wired).toHaveLength(scopes.length);
  });
});


/**
 * Lot 4a — SIGNETS PERSONNELS ET ÉPINGLES DE CANAL.
 *
 * Toujours sans jsdom : helpers purs, rendu statique des deux panneaux, puis
 * contrats de source qui relient MessageList → page → hook → API → routes →
 * événement SSE. Les deux nouveaux composants sont des panneaux inline, pas
 * des modales : les 13 portées de `ChatDialogScope` incluent désormais
 * `report` puis `forward`.
 */
describe('Lot 4a — signets et épingles UI', () => {
  const channel = {
    id: 7,
    slug: 'general',
    name: 'Général',
    kind: 'general' as const,
    teamId: null,
    createdBy: null,
    isArchived: false,
    directKey: null,
    createdAt: '2026-11-03T10:00:00.000Z',
    unread: 0,
    lastMessageAt: null,
    lastMessagePreview: null,
    members: [
      { id: 2, name: 'Alice', role: 'agent' },
      { id: 3, name: 'Bob', role: 'agent' },
    ],
    prefs: {
      pinned: false,
      muted: false,
      archived: false,
      notifyLevel: 'all' as const,
      pinnedAt: null,
      mutedAt: null,
      archivedAt: null,
    },
  };

  const message = {
    id: 41,
    channelId: 7,
    authorId: 2,
    authorName: 'Alice',
    body: 'Message à signer',
    mentions: [],
    createdAt: '2026-11-03T10:00:00.000Z',
    editedAt: null,
    deletedAt: null,
    deletedBy: null,
    parentMessageId: null,
    replyCount: 0,
    lastReplyAt: null,
    threadUnread: 0,
    reactions: [],
    attachments: [],
    bookmarked: true,
  };

  const bookmarks = [
    {
      messageId: 41,
      rootMessageId: 41,
      channel: {
        id: 7,
        slug: 'general',
        name: 'Général',
        kind: 'general',
        isArchived: false,
      },
      authorId: 2,
      authorName: 'Alice',
      body: 'Bonjour\nle monde',
      createdAt: '2026-11-03T10:00:00.000Z',
      editedAt: null,
      deleted: false,
      parentMessageId: null,
      bookmarkedAt: '2026-11-03T11:00:00.000Z',
    },
    {
      messageId: 42,
      rootMessageId: 40,
      channel: {
        id: 9,
        slug: 'dm-2-3',
        name: 'Alice – Bob',
        kind: 'direct',
        isArchived: false,
      },
      authorId: null,
      authorName: null,
      body: null,
      createdAt: '2026-11-03T09:00:00.000Z',
      editedAt: null,
      deleted: true,
      parentMessageId: 40,
      bookmarkedAt: '2026-11-03T11:05:00.000Z',
    },
  ];

  const pins = [
    {
      messageId: 51,
      channelId: 7,
      pinnedAt: '2026-11-03T11:10:00.000Z',
      pinnedBy: 2,
      pinnedByName: 'Alice',
      authorId: 3,
      authorName: 'Bob',
      body: 'Annonce\nimportante',
      createdAt: '2026-11-03T10:30:00.000Z',
      editedAt: null,
      parentMessageId: null,
    },
  ];

  it('formate les aperçus et libellés sans jamais exposer un tombstone', () => {
    expect(bookmarkPreview('Bonjour\nle monde', false)).toBe('Bonjour le monde');
    expect(bookmarkPreview(null, true)).toBe('Message supprimé');
    expect(bookmarkPreview('   ', false)).toBe('Message sans texte');
    expect(bookmarkPreview('x'.repeat(200), false).length).toBeLessThanOrEqual(150);
    expect(bookmarkAuthorLabel(null)).toBe('Auteur supprimé');
    expect(bookmarkAuthorLabel('  Alice ')).toBe('Alice');
    expect(bookmarkChannelLabel({ kind: 'general', name: 'Général' })).toBe('# Général');
    expect(bookmarkChannelLabel({ kind: 'direct', name: 'Alice – Bob' })).toBe(
      'Direct · Alice – Bob',
    );
    expect(bookmarkCountLabel(0)).toBe('Aucun signet');
    expect(bookmarkCountLabel(1)).toBe('1 signet');
    expect(bookmarkCountLabel(3)).toBe('3 signets');

    expect(pinPreview('Annonce\nimportante')).toBe('Annonce importante');
    expect(pinPreview('')).toBe('Message sans texte');
    expect(pinAuthorLabel(null)).toBe('Auteur supprimé');
    expect(pinnedCountLabel(0)).toBe('Aucun message épinglé');
    expect(pinnedCountLabel(1)).toBe('1 message épinglé');
    expect(pinnedCountLabel(2)).toBe('2 messages épinglés');
    expect(pinnedCountLabel(Number.NaN)).toBe('Aucun message épinglé');
  });

  it('rend le panneau des signets avec canal, auteur et marqueur supprimé', () => {
    const markup = renderToStaticMarkup(
      React.createElement(BookmarksPanel, {
        open: true,
        items: bookmarks,
        loading: false,
        hasMore: true,
        error: null,
        onClose: () => {},
        onLoadMore: () => {},
        onSelect: () => {},
        onRemove: () => {},
      } as any),
    );

    expect(markup).toContain('aria-label="Messages enregistrés"');
    expect(markup).toContain('data-bookmark-count="2"');
    expect(markup).toContain('2 signets · visibles de vous seul');
    expect(markup).toContain('# Général');
    expect(markup).toContain('Direct · Alice – Bob');
    expect(markup).toContain('Message supprimé');
    expect(markup).toContain('data-bookmark-deleted="true"');
    expect(markup).toContain('Charger plus de signets');
    expect(markup).toContain('Retirer le signet de');
    expect(markup).not.toContain('role="dialog"');
  });

  it('rend le bandeau d’épingles déplié avec compte, saut et désépinglage', () => {
    const markup = renderToStaticMarkup(
      React.createElement(PinnedBar, {
        pins,
        loading: false,
        expanded: true,
        onToggle: () => {},
        onJump: () => {},
        onUnpin: () => {},
      } as any),
    );

    expect(markup).toContain('aria-label="Messages épinglés"');
    expect(markup).toContain('data-pin-count="1"');
    expect(markup).toContain('1 message épinglé');
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain('Aller au message épinglé de Bob');
    expect(markup).toContain('Désépingler le message de Bob');
    expect(markup).toContain('Annonce importante');
    expect(markup).not.toContain('role="dialog"');
  });

  it('affiche les actions de signet et d’épingle avec un état aria-pressed', () => {
    const markup = renderToStaticMarkup(
      React.createElement(MessageList, {
        messages: [message],
        members: [],
        currentUserId: 3,
        channelName: 'Général',
        loading: false,
        loadingOlder: false,
        hasMore: false,
        onLoadOlder: () => {},
        onToggleBookmark: () => {},
        onTogglePin: () => {},
        pinnedMessageIds: new Set([message.id]),
        highlightMessageId: message.id,
      } as any),
    );

    expect(markup).toContain('aria-label="Retirer des signets"');
    expect(markup).toContain('aria-pressed="true"');
    expect(markup).toContain('aria-label="Désépingler le message"');
    expect(markup).toContain('data-highlighted="true"');
    expect(markup).toContain('data-message-id="41"');
  });

  it('bascule le drapeau sans altérer le corps et construit la racine du signet', () => {
    const flagged = applyBookmarkFlag(message as any, false);
    expect(flagged.bookmarked).toBe(false);
    expect(flagged.body).toBe(message.body);
    expect(flagged.reactions).toBe(message.reactions);

    const item = bookmarkItemFromMessage(message as any, channel as any, 3);
    expect(item.messageId).toBe(41);
    expect(item.rootMessageId).toBe(41);
    expect(item.body).toBe('Message à signer');
    expect(item.channel.name).toBe('Général');
    expect(item.deleted).toBe(false);
  });

  it('câble la page, le hook, l’API, les routes et l’événement SSE', () => {
    expect(pageSource).toContain('<BookmarksPanel');
    expect(pageSource).toContain('<PinnedBar');
    expect(pageSource).toContain('Messages épinglés');
    expect(pageSource).toContain('handlePinJump');
    expect(pageSource).toContain('handleBookmarkSelect');
    expect(pageSource).toContain('openBookmarks');
    expect(pageSource).toContain('onToggleBookmark={(message) => void toggleBookmark(message.id)}');

    expect(hookSource).toContain('const toggleBookmark = useCallback');
    expect(hookSource).toContain('const toggleMessagePin = useCallback');
    expect(hookSource).toContain('const loadBookmarks = useCallback');
    expect(hookSource).toContain('const loadPins = useCallback');
    expect(hookSource).toContain('api.chat.toggleBookmark(messageId)');
    expect(hookSource).toContain('api.chat.pin(channelId, messageId)');
    expect(hookSource).toContain('api.chat.unpin(channelId, messageId)');
    expect(hookSource).toContain("event.kind === 'chat.channel.pin'");

    expect(messageListSource).toContain('BookmarkCheck');
    expect(messageListSource).toContain('aria-pressed={bookmarked}');
    expect(messageListSource).toContain('aria-pressed={pinned}');
    expect(messageListSource).toContain("'Désépingler le message' : 'Épingler le message'");

    expect(bookmarksPanelSource).toContain('aria-label="Messages enregistrés"');
    expect(bookmarksPanelSource).not.toContain('role="dialog"');
    expect(pinnedBarSource).toContain('aria-label="Messages épinglés"');
    expect(pinnedBarSource).not.toContain('role="dialog"');

    expect(apiSource).toContain('export interface ChatBookmark');
    expect(apiSource).toContain('export interface ChatPinsResult');
    expect(apiSource).toContain('toggleBookmark: (messageId: number)');
    expect(apiSource).toContain('listBookmarks: (params:');
    expect(apiSource).toContain('/chat/bookmarks');
    expect(apiSource).toContain('/chat/channels/${channelId}/pins/${messageId}');

    expect(chatRoutesSource).toContain("'/bookmarks'");
    expect(chatRoutesSource).toContain("'/channels/:id/pins'");
    expect(chatRoutesSource).toContain("'/channels/:id/pins/:messageId'");
    expect(chatRoutesSource).toContain('pin_limit');
    expect(chatServiceSource).toContain('tx.delete(chatChannelPins)');
    expect(eventsSource).toContain("'chat.channel.pin'");
  });

  it('laisse exactement 14 portées de modale, dont report et forward', () => {
    const start = pageSource.indexOf('export type ChatDialogScope =');
    expect(start).toBeGreaterThan(-1);
    const end = pageSource.indexOf(';', start);
    const block = pageSource.slice(start, end);
    const values = [...block.matchAll(/'([^']+)'/g)].map((match) => match[1]);

    expect(values).toHaveLength(14);
    expect(values).toContain('report');
    expect(values).toContain('forward');
    expect(values).not.toContain('bookmarks');
    expect(values).not.toContain('pins');
    expect(pageSource.match(/error=\{modalError\?\.scope === '[^']+' \? modalError\.message : null\}/g)).toHaveLength(14);
  });
});

/**
 * Lot 4b — SIGNALEMENT D'UN MESSAGE.
 *
 * Même harnais que le reste : pas de jsdom. On verrouille l'action selon
 * l'auteur / le tombstone via un rendu statique, puis les contrats de source
 * du dialogue et du client API. Le corps du message ne doit jamais être
 * recopié dans le dialogue ni journalisé.
 */
describe('Lot 4b — signaler un message', () => {
  const message = {
    id: 71,
    channelId: 7,
    authorId: 3,
    authorName: 'Bob',
    body: 'Message à signaler',
    mentions: [],
    createdAt: '2026-11-03T10:00:00.000Z',
    editedAt: null,
    deletedAt: null,
    deletedBy: null,
    parentMessageId: null,
    replyCount: 0,
    lastReplyAt: null,
    threadUnread: 0,
    reactions: [],
    attachments: [],
  };

  const renderList = (messages: unknown[], overrides: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      React.createElement(MessageList, {
        messages,
        members: [],
        currentUserId: 2,
        channelName: 'Général',
        loading: false,
        loadingOlder: false,
        hasMore: false,
        onLoadOlder: () => {},
        onReport: () => {},
        ...overrides,
      } as any),
    );

  const renderThreadRoot = (root: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      React.createElement(ThreadPanel, {
        root,
        channelId: 7,
        replies: [],
        hasMore: false,
        loading: false,
        loadingOlder: false,
        sending: false,
        members: [],
        currentUserId: 2,
        channelName: 'Général',
        onLoadOlder: () => {},
        onSend: async () => {},
        onClose: () => {},
        onReport: () => {},
        ...overrides,
      } as any),
    );

  it('propose l’action sur un message d’un autre, jamais sur le sien ou un tombstone', () => {
    const other = renderList([message]);
    expect(other).toContain('aria-label="Signaler le message"');

    const own = renderList([{ ...message, authorId: 2 }]);
    expect(own).not.toContain('aria-label="Signaler le message"');

    const deleted = renderList([
      { ...message, body: '', deletedAt: '2026-11-03T11:00:00.000Z', deletedBy: 2 },
    ]);
    expect(deleted).not.toContain('aria-label="Signaler le message"');

    // Sans handler, aucune action n'est rendue : pas de bouton mort.
    const noHandler = renderList([message], { onReport: undefined });
    expect(noHandler).not.toContain('aria-label="Signaler le message"');

    expect(messageListSource).toContain('onReport?: (message: ChatMessage) => void');
    expect(messageListSource).toContain('const canReport = !own && !deleted && Boolean(onReport);');
    expect(messageListSource).toContain('onReport?.(message)');
    expect(messageListSource).toContain('Signaler le message');
    expect(messageListSource).not.toMatch(/<button[^>]*>\s*<button/);
  });

  it('propose aussi l’action sur la racine du fil et la relaie aux réponses', () => {
    const otherRoot = renderThreadRoot(message);
    expect(otherRoot).toContain('aria-label="Signaler le message"');
    expect(otherRoot).toContain('Signaler');

    const ownRoot = renderThreadRoot({ ...message, authorId: 2 });
    expect(ownRoot).not.toContain('aria-label="Signaler le message"');

    const deletedRoot = renderThreadRoot({
      ...message,
      body: '',
      deletedAt: '2026-11-03T11:00:00.000Z',
      deletedBy: 2,
    });
    expect(deletedRoot).not.toContain('aria-label="Signaler le message"');

    expect(threadPanelSource).toContain('onReport?: (message: ChatMessage) => void');
    expect(threadPanelSource).toContain('onReport={onReport}');
    expect(threadPanelSource).toContain('!deleted && (canForward || (!own && onReport))');
  });

  it('câble l’état, le dialogue (motif, note <= 500, compteur) et le toast de succès', () => {
    expect(pageSource).toContain('const [reportTarget, setReportTarget]');
    expect(pageSource).toContain('const [reportReason, setReportReason]');
    expect(pageSource).toContain('const [reportNote, setReportNote]');
    expect(pageSource).toContain('const [reportBusy, setReportBusy]');
    expect(pageSource).toContain('onReport={openReport}');
    expect(pageSource.match(/onReport=\{openReport\}/g)).toHaveLength(2);
    expect(pageSource).toContain('api.chat.reportMessage(reportTarget.id');
    expect(pageSource).toContain('reason: reportReason');
    expect(pageSource).toContain('note: note.length > 0 ? note : null');
    expect(pageSource).toContain("toast('Signalement envoyé à la modération.', 'success')");
    expect(pageSource).toContain("scope: 'report'");

    const start = pageSource.indexOf('{reportTarget && (');
    const end = pageSource.indexOf('{/* Dialogues — Membres', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const dialog = pageSource.slice(start, end);

    expect(dialog).toContain('title="Signaler ce message"');
    expect(dialog).toContain('id="report-reason"');
    expect(dialog).toContain('<option value="spam">Spam</option>');
    expect(dialog).toContain('<option value="harassment">Harcèlement</option>');
    expect(dialog).toContain('<option value="offensive">Contenu offensant</option>');
    expect(dialog).toContain('<option value="other">Autre</option>');
    expect(dialog).toContain('maxLength={500}');
    expect(dialog).toContain('{reportNote.length} / 500');
    expect(dialog).toContain('error={modalError?.scope === \'report\' ? modalError.message : null}');
    expect(dialog).toContain('Envoyer le signalement');

    // Le corps n'est jamais recopié dans le dialogue.
    expect(dialog).not.toContain('reportTarget.body');
    expect(dialog).not.toContain('{reportTarget.body}');
    expect(pageSource).not.toMatch(/console\.(log|info|warn|error|debug)/);

    expect(apiSource).toContain('reportMessage: (');
    expect(apiSource).toContain('export type ChatReportReason');
    expect(apiSource).toContain('`/chat/messages/${messageId}/report`');
  });

  it('traduit les refus métier du serveur en messages actionnables', () => {
    const apiError = (status: number, code: string) =>
      new ApiError(status, 'server message', { code });

    expect(chatReportErrorMessage(apiError(400, 'cannot_report_own'))).toContain(
      'propre message',
    );
    expect(chatReportErrorMessage(apiError(409, 'already_reported'))).toContain(
      'déjà signalé',
    );
    expect(chatReportErrorMessage(apiError(409, 'message_deleted'))).toContain(
      'supprimé',
    );
    expect(chatReportErrorMessage(apiError(403, 'channel_forbidden'))).toContain(
      'accès',
    );
    expect(chatReportErrorMessage(apiError(400, 'invalid_note'))).toContain('500');
    // Un code inconnu conserve le message serveur ; une panne réseau est traduite.
    expect(chatReportErrorMessage(apiError(409, 'unknown_code'))).toBe('server message');
    expect(chatReportErrorMessage(new TypeError('Failed to fetch'))).toContain(
      'connexion',
    );
  });
});

/**
 * Lot 4c — TRANSFÉRER UN MESSAGE.
 *
 * Toujours sans jsdom : helpers purs, rendu statique de la liste et du panneau
 * de fil, puis contrats de source page → hook → API → route. Aucun lien vers
 * le message source : un transfert depuis un direct ne doit jamais révéler son
 * canal d'origine. Le corps n'est recopié ni dans le dialogue ni dans un log.
 */
describe('Lot 4c — transférer un message', () => {
  const baseMessage = {
    id: 41,
    channelId: 7,
    authorId: 2,
    authorName: 'Alice',
    body: 'Texte à transférer',
    mentions: [],
    createdAt: '2026-11-03T10:00:00.000Z',
    editedAt: null,
    deletedAt: null,
    deletedBy: null,
    parentMessageId: null,
    replyCount: 0,
    lastReplyAt: null,
    threadUnread: 0,
    reactions: [],
    attachments: [],
    bookmarked: false,
    forwardedFromMessageId: null,
    forwardedFromAuthorId: null,
    forwardedFromAuthorName: null,
  };

  const renderMessage = (overrides: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      React.createElement(MessageList, {
        messages: [{ ...baseMessage, ...overrides }],
        members: [],
        currentUserId: 2,
        channelName: 'Général',
        loading: false,
        loadingOlder: false,
        hasMore: false,
        onLoadOlder: () => {},
        onForward: () => {},
      } as any),
    );

  const renderThreadRoot = (overrides: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      React.createElement(ThreadPanel, {
        root: { ...baseMessage, ...overrides },
        channelId: 7,
        replies: [],
        hasMore: false,
        loading: false,
        loadingOlder: false,
        sending: false,
        members: [],
        currentUserId: 2,
        channelName: 'Général',
        channelArchived: false,
        canModerate: false,
        busyMessageId: null,
        onLoadOlder: () => {},
        onSend: async () => {},
        onClose: () => {},
        onForward: () => {},
      } as any),
    );

  it('autorise uniquement un message vivant qui porte du texte', () => {
    expect(canForwardMessage({ body: '  Bonjour  ', deletedAt: null })).toBe(true);
    expect(canForwardMessage({ body: '   ', deletedAt: null })).toBe(false);
    expect(canForwardMessage({ body: 'Bonjour', deletedAt: '2026-11-03T11:00:00.000Z' })).toBe(
      false,
    );

    expect(
      forwardedFromLabel({
        forwardedFromMessageId: 12,
        forwardedFromAuthorName: 'Alice',
      }),
    ).toBe('Transféré de Alice');
    expect(
      forwardedFromLabel({ forwardedFromMessageId: null, forwardedFromAuthorName: 'Alice' }),
    ).toBeNull();
  });

  it('affiche le chip de provenance et l’action de transfert dans la liste', () => {
    const forwarded = renderMessage({
      forwardedFromMessageId: 12,
      forwardedFromAuthorId: 3,
      forwardedFromAuthorName: 'Bob',
    });

    expect(forwarded).toContain('Transféré de Bob');
    expect(forwarded).toContain('data-forwarded-from="12"');
    expect(forwarded).toContain('aria-label="Transférer le message"');
    // Aucun lien vers la source : la provenance est un texte, pas une ancre.
    expect(forwarded).not.toContain('<a ');

    // Pièce jointe seule (corps vide) : rien à copier, l'action est masquée.
    const attachmentOnly = renderMessage({ body: '' });
    expect(attachmentOnly).not.toContain('aria-label="Transférer le message"');

    // Tombstone : le message ne se transfère plus.
    const deleted = renderMessage({ deletedAt: '2026-11-03T11:00:00.000Z' });
    expect(deleted).not.toContain('aria-label="Transférer le message"');
    expect(deleted).not.toContain('Transféré de');
  });

  it('affiche le chip et l’action sur la racine du panneau de fil', () => {
    const forwarded = renderThreadRoot({
      forwardedFromMessageId: 12,
      forwardedFromAuthorName: 'Bob',
    });
    expect(forwarded).toContain('Transféré de Bob');
    expect(forwarded).toContain('data-forwarded-from="12"');
    expect(forwarded).toContain('aria-label="Transférer le message"');
    expect(forwarded).not.toContain('<a ');

    const attachmentOnly = renderThreadRoot({ body: '   ' });
    expect(attachmentOnly).not.toContain('aria-label="Transférer le message"');
  });

  it('branche le dialogue de transfert sans exposer le corps', () => {
    expect(FORWARD_MAX_TARGETS).toBe(5);

    const start = pageSource.indexOf('{(forwardTarget || forwardSuccess) && (');
    const end = pageSource.indexOf('{/* Dialogues — Membres', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const dialog = pageSource.slice(start, end);

    expect(dialog).toContain("title={forwardSuccess ? 'Message transféré' : 'Transférer ce message'}");
    expect(dialog).toContain("error={modalError?.scope === 'forward' ? modalError.message : null}");
    expect(dialog).toContain('Rechercher un canal');
    expect(dialog).toContain('data-forward-channel={channel.id}');
    expect(dialog).toContain('{forwardSelection.size} / {FORWARD_MAX_TARGETS} canaux sélectionnés');
    expect(dialog).toContain('disabled={atLimit}');
    expect(dialog).toContain('les pièces jointes ne sont pas transférées');
    expect(dialog).toContain('Transférer');
    // Le dialogue de confirmation ne recopie jamais le corps dans son markup.
    expect(dialog).not.toContain('forwardTarget.body');
    expect(pageSource).not.toMatch(/console\.(log|info|warn|error|debug)/);

    expect(pageSource).toContain("scope: 'forward'");
    expect(pageSource).toContain('onForward={openForward}');
    expect(pageSource.match(/onForward=\{openForward\}/g)).toHaveLength(2);
  });

  it('relie le hook, le client API et la route de transfert', () => {
    expect(hookSource).toContain('forwardMessage: (messageId: number, channelIds: number[])');
    expect(hookSource).toContain('api.chat.forwardMessage(messageId, channelIds)');
    expect(hookSource).toContain('export function chatForwardErrorMessage');
    expect(hookSource).toContain('loadChannels(true)');
    expect(hookSource).toContain('copies.some((copy) => copy.channelId === active)');

    expect(apiSource).toContain('forwardMessage: (messageId: number, channelIds: number[])');
    expect(apiSource).toContain('`/chat/messages/${messageId}/forward`');

    expect(chatRoutesSource).toContain("'/messages/:id/forward'");
    expect(chatRoutesSource).toContain('chatForwardLimiter');
    expect(chatRoutesSource).toContain('limit: 24');
    expect(chatRoutesSource).toContain("'invalid_forward'");
    expect(chatRoutesSource).toContain('too_many_forward_targets');
    expect(chatRoutesSource).toContain('forward_empty_body');

    expect(messageListSource).toContain('onForward?: (message: ChatMessage) => void');
    expect(messageListSource).toContain('data-forwarded-from');
    expect(messageListSource).toContain('canForwardMessage');
    expect(messageListSource).toContain('forwardedFromLabel');
    expect(threadPanelSource).toContain('onForward?: (message: ChatMessage) => void');
    expect(threadPanelSource).toContain('data-forwarded-from');
    expect(threadPanelSource).toContain('onForward={onForward}');

    const start = pageSource.indexOf('export type ChatDialogScope =');
    const end = pageSource.indexOf(';', start);
    const values = [...pageSource.slice(start, end).matchAll(/'([^']+)'/g)].map(
      (match) => match[1],
    );
    expect(values).toHaveLength(14);
    expect(values).toContain('forward');
  });

  it('traduit les refus du transfert en messages actionnables', () => {
    const apiError = (status: number, code: string) =>
      new ApiError(status, 'server message', { code });

    expect(chatForwardErrorMessage(apiError(400, 'invalid_forward'))).toContain(
      '1 et 5 canaux',
    );
    expect(chatForwardErrorMessage(apiError(400, 'too_many_forward_targets'))).toContain(
      'Cinq canaux',
    );
    expect(chatForwardErrorMessage(apiError(400, 'forward_empty_body'))).toContain(
      'pièces jointes',
    );
    expect(chatForwardErrorMessage(apiError(409, 'message_deleted'))).toContain(
      'supprimé',
    );
    expect(chatForwardErrorMessage(apiError(403, 'channel_forbidden'))).toContain(
      'accès',
    );
    expect(chatForwardErrorMessage(apiError(409, 'channel_archived'))).toContain(
      'archivé',
    );
    // Un code inconnu conserve le message serveur ; une panne réseau est traduite.
    expect(chatForwardErrorMessage(apiError(409, 'unknown_code'))).toBe('server message');
    expect(chatForwardErrorMessage(new TypeError('Failed to fetch'))).toContain(
      'connexion',
    );
  });
});
