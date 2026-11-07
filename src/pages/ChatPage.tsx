import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  AtSign,
  Bell,
  BellOff,
  Bookmark,
  CheckCheck,
  Eye,
  Hash,
  Link2,
  LogOut,
  MessageSquare,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Shield,
  UserMinus,
  Users,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { MessageComposer, ChatComposerContext } from '../components/chat/MessageComposer';
import { BookmarksPanel } from '../components/chat/BookmarksPanel';
import { MessageList } from '../components/chat/MessageList';
import { PinnedBar } from '../components/chat/PinnedBar';
import { ThreadPanel } from '../components/chat/ThreadPanel';
import { TypingIndicator } from '../components/chat/TypingIndicator';
import { ChatSearchPanel } from '../components/chat/ChatSearchPanel';
import { chatBadgeLabel, type MentionCandidate } from '../components/chat/mentions';
import { ContextMenu, type ContextMenuItem } from '../components/ui/context-menu';
import { Button } from '../components/ui/button';
import { Dialog, DialogTitle } from '../components/ui/dialog';
import { FOCUS_RING } from '../components/ui/focus';
import { chatForwardErrorMessage, chatReadReceiptLabel, useChat } from '../hooks/useChat';
import { useChatDraft } from '../hooks/useChatDraft';
import { useAuth } from '../lib/auth';
import { useToast } from '../components/ui/toast';
import {
  api,
  ApiError,
  userFacingErrorMessage,
  type ChatAdminDirectMetadata,
  type ChatBookmark,
  type ChatChannel,
  type ChatChannelPrefs,
  type ChatChannelPrefsPatch,
  type ChatChannelRef,
  type ChatMessage,
  type ChatNotifyLevel,
  type ChatPerson,
  type ChatPin,
  type ChatReportReason,
  type ChatSearchResult,
} from '../lib/api';
import { cn } from '../lib/utils';

/**
 * Chat interne (P2.1, étendu V2 Lot 4).
 *
 * DEUX ESPACES DANS UNE SEULE PAGE :
 *   - « Canaux » : général, équipes, canaux de travail custom, administration ;
 *   - « Messages directs » : conversations 1:1 privées. L'admin ne voit ici que
 *     SES propres fils ; les métadonnées des autres passent par un écran dédié
 *     qui ne contient jamais le corps d'un message.
 *
 * Le canal actif vient de l'URL (`/chat?channel=<id>`), pas d'un état local :
 * un lien de notification de mention ouvre donc exactement le bon canal, et un
 * rechargement ne perd pas la conversation. Si le paramètre est absent ou hors
 * périmètre, la page bascule sur le premier canal autorisé et réécrit l'URL.
 *
 * MOBILE : une seule colonne. La liste est affichée d'abord, puis le fil avec
 * un bouton retour. Sur desktop les deux colonnes restent visibles.
 *
 * Aucune donnée financière n'apparaît ici : le chat est un espace de
 * coordination, pas un écran de pilotage.
 */

const KIND_META: Record<
  ChatChannel['kind'],
  { label: string; description: string; icon: React.ComponentType<{ className?: string }> }
> = {
  general: {
    label: 'Tous',
    description: 'Tous les collaborateurs authentifiés',
    icon: MessageSquare,
  },
  team: {
    label: 'Équipe',
    description: 'Membres de votre équipe et administrateurs',
    icon: Users,
  },
  admin: {
    label: 'Admin',
    description: 'Administrateurs uniquement',
    icon: Shield,
  },
  custom: {
    label: 'Travail',
    description: 'Canal de travail — membres choisis par un administrateur',
    icon: Hash,
  },
  direct: {
    label: 'Direct',
    description: 'Conversation privée entre deux personnes',
    icon: MessageSquare,
  },
};

function parseChannelId(value: string | null): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean).slice(0, 2);
  const letters = parts.map((part) => part.charAt(0).toUpperCase()).join('');
  return letters || '?';
}

function roleLabel(role: string): string {
  return role === 'admin' ? 'Admin' : 'Agent';
}

function directPeerName(channel: ChatChannel, currentUserId: number | null | undefined): string {
  if (!currentUserId) return channel.name;
  const others = channel.members.filter((member) => member.id !== currentUserId);
  if (others.length === 0) return channel.name;
  return others.map((member) => member.name).join(', ');
}

/**
 * Sémantique de sortie selon le type de canal.
 *
 * Fonction pure : l'interface ne décide jamais de son propre chef qu'un canal
 * « obligatoire » peut être quitté. Les trois familles ont trois réponses :
 *  - `custom` : retrait immédiat de la membership (dernier membre → archivage) ;
 *  - `direct` : masquage personnel, réapparition à la prochaine activité ;
 *  - `general` / `team` / `admin` : non quittable, on propose sourdine/masquage.
 */
export type LeaveBehavior = {
  leavable: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  warning?: string;
  explanation?: string;
};

export function leaveBehaviorFor(
  kind: ChatChannel['kind'],
  options: { lastMember?: boolean } = {},
): LeaveBehavior {
  if (kind === 'custom') {
    return {
      leavable: true,
      title: 'Quitter ce canal ?',
      description:
        'Vous ne recevrez plus ses messages et il disparaîtra de votre liste. L’historique reste conservé pour les autres membres.',
      confirmLabel: 'Quitter le canal',
      warning: options.lastMember
        ? 'Vous êtes le dernier membre : le canal sera archivé et devra être restauré par un administrateur.'
        : undefined,
    };
  }
  if (kind === 'direct') {
    return {
      leavable: true,
      title: 'Quitter cette conversation ?',
      description:
        'Elle disparaît de votre liste. Vous pouvez la retrouver via « Afficher les archivés » ; elle réapparaîtra aussi à la prochaine activité. Pour un simple rangement, utilisez plutôt « Supprimer de ma liste ».',
      confirmLabel: 'Quitter la conversation',
    };
  }
  return {
    leavable: false,
    title: 'Ce canal est obligatoire',
    description:
      'Les canaux général, équipe et admin ne peuvent pas être quittés. Vous pouvez les mettre en sourdine ou les supprimer de votre liste.',
    explanation:
      'La sourdine coupe les notifications et le badge de non-lu. « Supprimer de ma liste » retire le canal de votre liste sans supprimer votre accès.',
  };
}

/** Lien profond partageable vers un canal (origine injectée pour rester pur). */
export function chatChannelLink(channelId: number, origin: string): string {
  return `${origin}/chat?channel=${channelId}`;
}

/**
 * Niveau effectif d'un canal, avec repli sur l'alias legacy `muted`.
 *
 * Une réponse antérieure à 0039 (ou l'état optimiste de `useChat`, qui ne
 * connaît pas encore `notifyLevel`) n'a que `muted` : `true` signifie `none`.
 */
export function channelNotifyLevel(prefs: ChatChannelPrefs): ChatNotifyLevel {
  if (prefs.notifyLevel) return prefs.notifyLevel;
  return prefs.muted ? 'none' : 'all';
}

/**
 * Traduit les refus métier du signalement en messages actionnables.
 *
 * Le serveur renvoie déjà un message français ; ce mapping garantit qu'un
 * refus connu garde un libellé stable même si le texte serveur change, et
 * retombe sur `userFacingErrorMessage` pour les pannes réseau / 429.
 */
export function chatReportErrorMessage(
  error: unknown,
  fallback = 'Signalement impossible. Réessayez.',
): string {
  if (error instanceof ApiError) {
    const known: Record<string, string> = {
      cannot_report_own: 'Vous ne pouvez pas signaler votre propre message.',
      already_reported: 'Vous avez déjà signalé ce message.',
      message_deleted: 'Ce message a été supprimé : il ne peut plus être signalé.',
      channel_forbidden: 'Vous n’avez pas accès à ce canal.',
      message_not_found: 'Ce message n’existe plus.',
      invalid_note: 'La note ne peut pas dépasser 500 caractères.',
      invalid_report: 'Le motif du signalement est invalide.',
    };
    const mapped = known[error.code];
    if (mapped) return mapped;
  }
  return userFacingErrorMessage(error, fallback);
}

export interface ChannelMenuActions {
  open: () => void;
  markRead: () => void;
  markUnread: () => void;
  togglePin: () => void;
  toggleMute: () => void;
  toggleArchive: () => void;
  /** Choisit explicitement un niveau (radio « Toutes / Mentions / Aucune »). */
  setNotifyLevel: (level: ChatNotifyLevel) => void;
  copyLink: () => void;
  leave: () => void;
  /** Déplie le bandeau des messages épinglés du canal. */
  showPins?: () => void;
}

/**
 * Construit les entrées du menu d'un canal. Exportée pour verrouiller par test
 * les libellés, l'état coché (épinglé / muet) et l'action destructive.
 */
export function buildChannelMenuItems(args: {
  label: string;
  kind: ChatChannel['kind'];
  prefs: ChatChannelPrefs;
  unread: number;
  /**
   * L'utilisateur peut-il réellement quitter ce canal ?
   *
   * Un agent non-admin peut toujours ouvrir la sortie : les canaux
   * general/team/admin affichent alors le dialogue explicatif (sourdine /
   * masquage), custom/direct quittent pour de vrai. Un admin ne peut quitter
   * que les canaux custom/direct dont il est membre explicite — sinon le
   * serveur répond 409 not_member. On omet l'entrée plutôt que de la laisser
   * échouer.
   */
  canLeave: boolean;
  actions: ChannelMenuActions;
}): ContextMenuItem[] {
  const { kind, prefs, unread, actions, canLeave } = args;
  const notifyLevel = channelNotifyLevel(prefs);
  const archivedLabel = prefs.archived ? 'Remettre dans ma liste' : 'Supprimer de ma liste';
  return [
    {
      id: 'open',
      label: 'Ouvrir la conversation',
      icon: <MessageSquare className="h-4 w-4" />,
      onSelect: actions.open,
    },
    {
      id: 'mark-read',
      label: 'Marquer comme lu',
      icon: <CheckCheck className="h-4 w-4" />,
      disabled: unread <= 0,
      onSelect: actions.markRead,
    },
    {
      id: 'mark-unread',
      label: 'Marquer comme non lu',
      icon: <Eye className="h-4 w-4" />,
      onSelect: actions.markUnread,
    },
    ...(actions.showPins
      ? [
          {
            id: 'pins',
            label: 'Messages épinglés',
            icon: <Pin className="h-4 w-4" />,
            onSelect: actions.showPins,
          } satisfies ContextMenuItem,
        ]
      : []),
    { type: 'separator' },
    {
      id: 'pin',
      label: prefs.pinned ? 'Désépingler' : 'Épingler',
      icon: prefs.pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />,
      checked: prefs.pinned,
      onSelect: actions.togglePin,
    },
    {
      // Raccourci historique conservé : même cible que le niveau `none`, mais
      // sans imposer de connaître les trois niveaux. Le libellé reste lisible
      // par les tests et les lecteurs d'écran.
      id: 'mute',
      label: notifyLevel === 'none' ? 'Réactiver les notifications' : 'Mettre en sourdine',
      icon: notifyLevel === 'none' ? <Bell className="h-4 w-4" /> : <BellOff className="h-4 w-4" />,
      checked: notifyLevel === 'none',
      onSelect: actions.toggleMute,
    },
    { type: 'separator' },
    {
      id: 'notify-all',
      label: 'Toutes les notifications',
      icon: <Bell className="h-4 w-4" />,
      checked: notifyLevel === 'all',
      onSelect: () => actions.setNotifyLevel('all'),
    },
    {
      id: 'notify-mentions',
      label: 'Mentions seulement',
      icon: <AtSign className="h-4 w-4" />,
      checked: notifyLevel === 'mentions',
      onSelect: () => actions.setNotifyLevel('mentions'),
    },
    {
      id: 'notify-none',
      label: 'Aucune notification',
      icon: <BellOff className="h-4 w-4" />,
      checked: notifyLevel === 'none',
      onSelect: () => actions.setNotifyLevel('none'),
    },
    {
      id: 'archive',
      label: archivedLabel,
      icon: <Archive className="h-4 w-4" />,
      checked: prefs.archived,
      onSelect: actions.toggleArchive,
    },
    { type: 'separator' },
    {
      id: 'copy-link',
      label: 'Copier le lien',
      icon: <Link2 className="h-4 w-4" />,
      onSelect: actions.copyLink,
    },
    ...(canLeave
      ? [
          {
            id: 'leave',
            label: kind === 'direct' ? 'Quitter la conversation' : 'Quitter le canal',
            icon: <LogOut className="h-4 w-4" />,
            destructive: true,
            onSelect: actions.leave,
          } satisfies ContextMenuItem,
        ]
      : []),
  ];
}

/**
 * Menu unique de l'en-tête d'une conversation.
 *
 * Les actions de gestion du canal (créer, renommer, membres, quitter,
 * archiver) sont regroupées ici : la barre d'en-tête ne garde que la
 * recherche, « Nouveau message » et ce menu. Les outils d'administration
 * (demandes de retrait, canaux archivés, informations sur les messages
 * directs, suppression réservée aux admins) restent dans la même liste pour
 * éviter une seconde barre d'icônes.
 */
export interface ConversationMenuActions {
  newMessage: () => void;
  createChannel: () => void;
  bookmarks: () => void;
  pins: () => void;
  refresh: () => void;
  archive: () => void;
  leave: () => void;
  members: () => void;
  rename: () => void;
  leaveRequests: () => void;
  archivedChannels: () => void;
  adminDirects: () => void;
  deleteChannel: () => void;
}

export function buildConversationMenuItems(args: {
  kind: ChatChannel['kind'];
  prefs: ChatChannelPrefs;
  canLeave: boolean;
  isAdmin: boolean;
  canManage: boolean;
  actions: ConversationMenuActions;
}): ContextMenuItem[] {
  const { kind, prefs, canLeave, isAdmin, canManage, actions } = args;
  const items: ContextMenuItem[] = [
    {
      id: 'new-message',
      label: 'Nouveau message',
      icon: <Plus className="h-4 w-4" />,
      onSelect: actions.newMessage,
    },
    ...(isAdmin
      ? [
          {
            id: 'new-channel',
            label: 'Créer un canal',
            icon: <Plus className="h-4 w-4" />,
            onSelect: actions.createChannel,
          } satisfies ContextMenuItem,
        ]
      : []),
    { type: 'separator' },
    {
      id: 'bookmarks',
      label: 'Messages enregistrés',
      icon: <Bookmark className="h-4 w-4" />,
      onSelect: actions.bookmarks,
    },
    {
      id: 'pins',
      label: 'Messages épinglés',
      icon: <Pin className="h-4 w-4" />,
      onSelect: actions.pins,
    },
    {
      id: 'refresh',
      label: 'Actualiser la conversation',
      icon: <RefreshCw className="h-4 w-4" />,
      onSelect: actions.refresh,
    },
    { type: 'separator' },
    {
      id: 'archive',
      label: prefs.archived ? 'Remettre dans ma liste' : 'Supprimer de ma liste',
      icon: <Archive className="h-4 w-4" />,
      checked: prefs.archived,
      onSelect: actions.archive,
    },
    ...(canLeave
      ? [
          {
            id: 'leave',
            label: kind === 'direct' ? 'Quitter la conversation' : 'Quitter le canal',
            icon: <LogOut className="h-4 w-4" />,
            destructive: true,
            onSelect: actions.leave,
          } satisfies ContextMenuItem,
        ]
      : []),
  ];

  if (isAdmin) {
    items.push(
      { type: 'separator' },
      {
        id: 'members',
        label: 'Gérer les membres',
        icon: <Users className="h-4 w-4" />,
        disabled: !canManage,
        onSelect: actions.members,
      },
      {
        id: 'rename',
        label: 'Renommer le canal',
        icon: <Pencil className="h-4 w-4" />,
        disabled: !canManage,
        onSelect: actions.rename,
      },
      {
        id: 'leave-requests',
        label: 'Demandes de retrait',
        icon: <UserMinus className="h-4 w-4" />,
        onSelect: actions.leaveRequests,
      },
      {
        id: 'archived-channels',
        label: 'Canaux archivés',
        icon: <Archive className="h-4 w-4" />,
        onSelect: actions.archivedChannels,
      },
      {
        id: 'admin-directs',
        label: 'Informations sur les messages directs',
        icon: <Shield className="h-4 w-4" />,
        onSelect: actions.adminDirects,
      },
    );
  }

  if (isAdmin && canManage) {
    items.push(
      { type: 'separator' },
      {
        id: 'delete-channel',
        label: 'Supprimer le canal (admin)…',
        icon: <AlertTriangle className="h-4 w-4" />,
        destructive: true,
        onSelect: actions.deleteChannel,
      },
    );
  }

  return items;
}

const dateTimeFormatter = new Intl.DateTimeFormat('fr-FR', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function formatDateTime(value: string | null): string {
  if (!value) return 'Aucune activité';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Aucune activité' : dateTimeFormatter.format(date);
}

/**
 * Nom unique de l'écran, partagé par le header (matrice de navigation), la
 * page et les tests. « Chat » n'est plus un libellé visible.
 */
export const CHAT_PAGE_TITLE = 'Messagerie';

/**
 * Nombre maximal de canaux cibles d'un transfert (Lot 4c). Le serveur applique
 * la même borne ; l'interface désactive les cases au-delà pour éviter un 400.
 */
export const FORWARD_MAX_TARGETS = 5;

/** Modale concernée par une erreur d'action — jamais la bannière de page. */
export type ChatDialogScope =
  | 'new-direct'
  | 'new-channel'
  | 'rename'
  | 'archive'
  | 'hide'
  | 'edit'
  | 'delete'
  | 'members'
  | 'archived'
  | 'admin-directs'
  | 'leave'
  | 'leave-requests'
  | 'report'
  | 'forward';

export interface ChatDialogProps {
  title: string;
  description?: string;
  /** Message serveur de l'action en cours, affiché DANS la modale et persistant. */
  error?: string | null;
  onClose: () => void;
  children: React.ReactNode;
}

/**
 * Enveloppe des modales de la messagerie.
 *
 * Elle réutilise la primitive partagée `components/ui/dialog` : Escape, piège
 * de focus, focus initial, retour du focus à l'ouvreur et `aria-labelledby`
 * (relié au `DialogTitle`) viennent de là, sans dupliquer cette logique. Seul
 * l'habillage (en-tête compact, corps scrollable) reste propre au chat.
 *
 * L'erreur d'action est rendue ici, dans le panneau, donc au-dessus du voile
 * `z-50` : elle ne peut plus être masquée par la modale elle-même.
 */
export function ChatDialog({ title, description, error, onClose, children }: ChatDialogProps) {
  const errorRef = useRef<HTMLDivElement>(null);

  // Une erreur arrive après une action, parfois alors que la liste est
  // défilée : on la ramène dans la zone visible plutôt que de la laisser
  // hors écran dans un panneau pourtant ouvert.
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);

  return (
    <Dialog open onClose={onClose} className="max-w-md">
      <div className="-mx-6 -mt-6 mb-4 flex items-start gap-3 border-b bg-card px-4 py-3 pr-12">
        <div className="min-w-0 flex-1">
          <DialogTitle className="text-sm font-semibold">{title}</DialogTitle>
          {description && <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>}
        </div>
      </div>
      {error && (
        <div
          ref={errorRef}
          role="alert"
          className="mb-4 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">{error}</p>
        </div>
      )}
      <div className="-mx-6 -mb-6 px-4 pb-4">{children}</div>
      {/* Placé après le corps dans le DOM pour que le premier élément focusable
          de la modale soit le champ/contrôle principal, pas la croix. La
          position absolue le garde visuellement dans l'en-tête. */}
      <button
        type="button"
        onClick={onClose}
        aria-label="Fermer"
        className={cn(
          'absolute right-3 top-3 flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground',
          FOCUS_RING,
        )}
      >
        <X className="h-4 w-4" />
      </button>
    </Dialog>
  );
}

export function ChatPage() {
  const { user, role } = useAuth();
  const { toast } = useToast();
  const navigate = useNavigate();
  const isAdmin = role === 'admin';
  // Identité courante : utilisée par les composants (bulles, brouillons,
  // accusés) et lue AVANT les hooks dérivés, jamais après.
  const currentUserId = user?.id ?? null;
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedId = parseChannelId(searchParams.get('channel'));
  // Lien profond de fil optionnel : résolu contre les racines déjà chargées
  // du canal (aucun endpoint « liste des fils » n'est inventé).
  const requestedThreadId = parseChannelId(searchParams.get('thread'));
  // Le canal sélectionné est résolu APRÈS réception de la liste : un id présent
  // dans l'URL mais hors périmètre ne doit pas déclencher une requête de
  // messages avant qu'on sache qu'il est autorisé.
  const [activeChannelId, setActiveChannelId] = useState<number | null>(null);
  // Un résultat de recherche peut viser un canal archivé ou masqué, absent de
  // la liste tant que la vue « archivés » n'est pas chargée. On le sélectionne
  // quand même au lieu de retomber sur le premier canal visible.
  const [forcedChannelId, setForcedChannelId] = useState<number | null>(null);
  // Mobile uniquement : la liste, le fil du canal et le panneau de fil ne sont
  // jamais affichés ensemble.
  const [mobileView, setMobileView] = useState<'list' | 'thread' | 'thread-panel'>(
    requestedThreadId ? 'thread-panel' : requestedId ? 'thread' : 'list',
  );
  // Un lien profond n'est tenté qu'une fois par identifiant : un fil
  // inaccessible ne doit pas boucler sur `openThread`.
  const deepLinkThreadRef = useRef<number | null>(null);

  const {
    channels,
    activeChannel,
    messages,
    hasMore,
    loadingChannels,
    loadingMessages,
    loadingOlder,
    sending,
    error,
    connected,
    sendMessage,
    forwardMessage,
    uploadAttachment,
    toggleReaction,
    bookmarks,
    bookmarksHasMore,
    bookmarksLoading,
    loadBookmarks,
    toggleBookmark,
    pins,
    pinsLoading,
    loadPins,
    toggleMessagePin,
    loadOlder,
    refresh,
    clearError,
    includeArchived,
    setIncludeArchived,
    setChannelPrefs,
    leaveChannel,
    markChannelUnread,
    markChannelRead,
    threadRoot,
    threadReplies,
    threadHasMore,
    threadLoading,
    threadLoadingOlder,
    threadSending,
    openThread,
    markThreadRead,
    closeThread,
    loadOlderReplies,
    sendReply,
    typingLabel: channelTypingLabel,
    threadTypingLabel,
    sendTyping,
    receipts,
    loadReceipts,
  } = useChat(activeChannelId);

  // Dernière bulle de l'appelant : seule porteuse d'un accusé de lecture. On
  // cherche dans les messages du canal ET dans les réponses du fil ouvert (deux
  // contextes distincts, deux libellés). Fonction purement dérivée : aucun état
  // supplémentaire n'est nécessaire.
  const lastOwnChannelMessage = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (
        message.authorId !== null &&
        message.authorId === currentUserId &&
        message.deletedAt === null
      ) {
        return message;
      }
    }
    return null;
  }, [messages, currentUserId]);

  const lastOwnThreadReply = useMemo(() => {
    for (let index = threadReplies.length - 1; index >= 0; index -= 1) {
      const message = threadReplies[index];
      if (
        message.authorId !== null &&
        message.authorId === currentUserId &&
        message.deletedAt === null
      ) {
        return message;
      }
    }
    return null;
  }, [threadReplies, currentUserId]);

  useEffect(() => {
    if (!activeChannelId || !lastOwnChannelMessage) return;
    void loadReceipts(lastOwnChannelMessage.id);
  }, [activeChannelId, lastOwnChannelMessage?.id, loadReceipts]);

  useEffect(() => {
    if (!activeChannelId || !threadRoot || !lastOwnThreadReply) return;
    void loadReceipts(lastOwnThreadReply.id);
  }, [activeChannelId, threadRoot?.id, lastOwnThreadReply?.id, loadReceipts]);

  const channelReadReceiptLabel = lastOwnChannelMessage
    ? chatReadReceiptLabel(receipts[lastOwnChannelMessage.id])
    : null;
  const threadReadReceiptLabel = lastOwnThreadReply
    ? chatReadReceiptLabel(receipts[lastOwnThreadReply.id])
    : null;

  // Erreur d'action rattachée à UNE modale : elle s'affiche dans le panneau
  // concerné (au-dessus du voile z-50), pas dans la bannière de page cachée.
  const [modalError, setModalError] = useState<{ scope: ChatDialogScope; message: string } | null>(
    null,
  );
  const [busyAction, setBusyAction] = useState(false);

  const [searchOpen, setSearchOpen] = useState(false);
  // Signets : panneau latéral (pas une modale). Épingles : bandeau replié par
  // défaut, déplié par le menu du canal ou par l'en-tête de la conversation.
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [pinsExpanded, setPinsExpanded] = useState(false);
  const [pinnedJumpId, setPinnedJumpId] = useState<number | null>(null);

  const [people, setPeople] = useState<ChatPerson[]>([]);
  const [peopleLoading, setPeopleLoading] = useState(false);
  const [newDirectOpen, setNewDirectOpen] = useState(false);
  const [newChannelOpen, setNewChannelOpen] = useState(false);
  const [newChannelName, setNewChannelName] = useState('');
  const [newChannelMembers, setNewChannelMembers] = useState<Set<number>>(new Set());

  const [renameTarget, setRenameTarget] = useState<ChatChannel | null>(null);
  const [renameName, setRenameName] = useState('');
  const [archiveTarget, setArchiveTarget] = useState<ChatChannel | null>(null);

  // Cycle de vie des messages : édition par l'auteur, suppression logique.
  const [editTarget, setEditTarget] = useState<ChatMessage | null>(null);
  const [editBody, setEditBody] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<ChatMessage | null>(null);
  const [busyMessageId, setBusyMessageId] = useState<number | null>(null);

  // Signalement (Lot 4b) : motif fermé + note optionnelle. Le corps du message
  // n'est jamais recopié dans l'état ni envoyé au serveur.
  const [reportTarget, setReportTarget] = useState<ChatMessage | null>(null);
  const [reportReason, setReportReason] = useState<ChatReportReason>('spam');
  const [reportNote, setReportNote] = useState('');
  const [reportBusy, setReportBusy] = useState(false);

  // Transfert (Lot 4c) : 1 à 5 canaux, recherche locale, aucun corps recopié
  // dans un journal. La sélection est un Set d'ids de canaux accessibles et
  // non archivés ; le serveur revalide chaque cible avant d'écrire.
  const [forwardTarget, setForwardTarget] = useState<ChatMessage | null>(null);
  const [forwardSelection, setForwardSelection] = useState<Set<number>>(new Set());
  const [forwardSearch, setForwardSearch] = useState('');
  const [forwardBusy, setForwardBusy] = useState(false);
  // Après succès : liens vers les canaux cibles (le toast seul ne suffit pas à
  // naviguer). Le dialogue reste ouvert tant que l'appelant ne le ferme pas.
  const [forwardSuccess, setForwardSuccess] = useState<ChatChannel[] | null>(null);

  // Membres d'un canal custom : l'admin remplace la liste explicite.
  const [membersTarget, setMembersTarget] = useState<ChatChannel | null>(null);
  const [membersSelection, setMembersSelection] = useState<Set<number>>(new Set());

  const [adminDirectsOpen, setAdminDirectsOpen] = useState(false);
  const [adminDirects, setAdminDirects] = useState<ChatAdminDirectMetadata[]>([]);
  const [adminDirectsLoading, setAdminDirectsLoading] = useState(false);

  // Restauration : les canaux archivés sont invisibles dans la navigation,
  // cette liste admin est la seule porte de retour.
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [archivedChannels, setArchivedChannels] = useState<ChatChannelRef[]>([]);
  const [archivedLoading, setArchivedLoading] = useState(false);
  const [leaveTarget, setLeaveTarget] = useState<ChatChannel | null>(null);
  const [leaveBusy, setLeaveBusy] = useState(false);
  /** « Supprimer de ma liste » : masquage personnel, réversible et expliqué. */
  const [hideTarget, setHideTarget] = useState<ChatChannel | null>(null);
  const [hideBusy, setHideBusy] = useState(false);
  const [leaveRequestsOpen, setLeaveRequestsOpen] = useState(false);
  const [leaveRequests, setLeaveRequests] = useState<Array<{ id: number; channelId: number; channelName: string; userId: number; userName: string; createdAt: string }>>([]);
  const [leaveRequestsLoading, setLeaveRequestsLoading] = useState(false);
  const [decidingLeave, setDecidingLeave] = useState<number | null>(null);

  // Paramètre absent, invalide, ou canal d'une autre équipe : on sélectionne le
  // premier canal autorisé et on réécrit l'URL pour qu'un rechargement tombe au
  // même endroit. `replace` évite d'empiler l'historique.
  useEffect(() => {
    if (loadingChannels || channels.length === 0) return;
    const visible = channels.filter((channel) => !channel.prefs.archived && !channel.isArchived);
    const nextId =
      requestedId &&
      (channels.some((channel) => channel.id === requestedId) || requestedId === forcedChannelId)
        ? requestedId
        : (visible[0] ?? channels[0]).id;
    setActiveChannelId(nextId);
    if (requestedId === nextId) return;
    const next = new URLSearchParams(searchParams);
    next.set('channel', String(nextId));
    setSearchParams(next, { replace: true });
  }, [channels, forcedChannelId, loadingChannels, requestedId, searchParams, setSearchParams]);

  const selectChannel = (channelId: number) => {
    setForcedChannelId(null);
    closeThread();
    setPinsExpanded(false);
    setActiveChannelId(channelId);
    setMobileView('thread');
    const next = new URLSearchParams(searchParams);
    next.set('channel', String(channelId));
    // Le fil appartenait au canal précédent : le lien profond ne doit pas
    // rouvrir un fil homonyme par hasard.
    next.delete('thread');
    setSearchParams(next);
  };

  /**
   * Clic sur un résultat de recherche : le canal devient actif. Une réponse
   * ouvre en plus son fil ; `openThread` charge la racine côté serveur, donc
   * elle n'a pas besoin d'être déjà présente dans la page de messages. L'URL
   * porte `channel` + `thread` pour que le lien reste partageable.
   */
  const handleSearchSelect = (result: ChatSearchResult) => {
    setSearchOpen(false);
    const knownChannel = channels.some((channel) => channel.id === result.channelId);
    selectChannel(result.channelId);
    setForcedChannelId(result.channelId);
    // Canal archivé / masqué : la liste par défaut ne le contient pas encore.
    if (!knownChannel) setIncludeArchived(true);
    if (!result.isReply) return;

    deepLinkThreadRef.current = result.rootMessageId;
    setMobileView('thread-panel');
    const next = new URLSearchParams(searchParams);
    next.set('channel', String(result.channelId));
    next.set('thread', String(result.rootMessageId));
    setSearchParams(next);
    void openThread(result.rootMessageId);
  };

  /**
   * Ouvre un fil par identifiant de racine. Utilisé par la liste, la recherche
   * et les sauts depuis les signets/épingles (la racine peut être hors page :
   * `GET /messages/:id/replies` la charge sans dépendre du fil affiché).
   */
  const openThreadById = (rootId: number) => {
    deepLinkThreadRef.current = rootId;
    setMobileView('thread-panel');
    const next = new URLSearchParams(searchParams);
    next.set('thread', String(rootId));
    setSearchParams(next);
    void openThread(rootId);
  };

  /** Ouvre le fil d'une racine et reflète l'état dans l'URL (partageable). */
  const handleOpenThread = (message: ChatMessage) => {
    openThreadById(message.id);
  };

  /** Signets : ouvre le panneau et rafraîchit la première page. */
  const openBookmarks = () => {
    setBookmarksOpen(true);
    void loadBookmarks(true);
  };

  /**
   * Clic sur un signet : sélectionne son canal puis ouvre le fil de
   * `rootMessageId` (racine ou parent d'une réponse). Un canal archivé/masqué
   * est forcé dans la liste, comme pour un résultat de recherche.
   */
  const handleBookmarkSelect = (item: ChatBookmark) => {
    const knownChannel = channels.some((channel) => channel.id === item.channel.id);
    selectChannel(item.channel.id);
    if (!knownChannel) {
      setForcedChannelId(item.channel.id);
      setIncludeArchived(true);
    }
    setBookmarksOpen(false);
    openThreadById(item.rootMessageId);
  };

  /**
   * Saut vers une épingle. Si la racine est déjà dans la page courante, on la
   * met en évidence et on la fait défiler ; sinon on ouvre son fil, qui la
   * charge depuis le serveur.
   */
  const handlePinJump = (pin: ChatPin) => {
    const present = messages.some((message) => message.id === pin.messageId);
    if (!present) {
      openThreadById(pin.messageId);
      return;
    }
    setPinnedJumpId(pin.messageId);
    setPinsExpanded(false);
    if (typeof document !== 'undefined') {
      const node = document.querySelector(`[data-message-id="${pin.messageId}"]`);
      node?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      window.setTimeout(() => setPinnedJumpId((current) => (current === pin.messageId ? null : current)), 2_500);
    }
  };

  const handleCloseThread = () => {
    closeThread();
    setMobileView('thread');
    const next = new URLSearchParams(searchParams);
    next.delete('thread');
    setSearchParams(next, { replace: true });
  };

  /**
   * Lien profond `?thread=<rootId>` : on n'ouvre le panneau que si la racine
   * est effectivement dans la page de messages déjà chargée. Un fil ancien
   * (hors page) est ignoré plutôt que deviné via une route qui n'existe pas.
   */
  useEffect(() => {
    if (!requestedThreadId || loadingMessages) return;
    if (threadRoot?.id === requestedThreadId) return;
    if (deepLinkThreadRef.current === requestedThreadId) return;
    const root = messages.find(
      (message) => message.id === requestedThreadId && message.parentMessageId === null,
    );
    if (!root) return;
    deepLinkThreadRef.current = requestedThreadId;
    setMobileView('thread-panel');
    void openThread(requestedThreadId);
  }, [requestedThreadId, loadingMessages, messages, threadRoot, openThread]);

  const setDialogError = (scope: ChatDialogScope, err: unknown, fallback: string) => {
    // `userFacingErrorMessage` conserve le message métier renvoyé par le
    // serveur (ApiError) tout en traduisant les pannes réseau / 429 : aucune
    // chaîne anglaise de navigateur ne doit apparaître dans la modale.
    setModalError({ scope, message: userFacingErrorMessage(err, fallback) });
  };

  const loadPeople = useCallback(async (scope: ChatDialogScope) => {
    setPeopleLoading(true);
    try {
      const result = await api.chat.people();
      setPeople(result.people || []);
      // Ne PAS effacer `modalError` ici : une action (création, ajout de
      // membres) peut échouer pendant que cette requête est encore en vol.
      // Effacer au succès du chargement masquerait l'erreur serveur de
      // l'action, qui doit rester visible dans la modale. Les ouvertures de
      // modale remettent déjà l'erreur à zéro avant de charger.
    } catch (err) {
      setModalError({
        scope,
        message: userFacingErrorMessage(err, 'Chargement des destinataires impossible'),
      });
    } finally {
      setPeopleLoading(false);
    }
  }, []);

  const openNewDirect = () => {
    setModalError(null);
    setNewDirectOpen(true);
    void loadPeople('new-direct');
  };

  const openNewChannel = () => {
    setModalError(null);
    setNewChannelName('');
    setNewChannelMembers(new Set());
    setNewChannelOpen(true);
    void loadPeople('new-channel');
  };

  const openRename = (channel: ChatChannel) => {
    setModalError(null);
    setRenameTarget(channel);
    setRenameName(channel.name);
  };

  const openEdit = (message: ChatMessage) => {
    setModalError(null);
    setEditTarget(message);
    setEditBody(message.body);
  };

  const openDelete = (message: ChatMessage) => {
    setModalError(null);
    setDeleteTarget(message);
  };

  const openReport = (message: ChatMessage) => {
    setModalError(null);
    setReportTarget(message);
    setReportReason('spam');
    setReportNote('');
  };

  const openForward = (message: ChatMessage) => {
    setModalError(null);
    setForwardSelection(new Set());
    setForwardSearch('');
    setForwardSuccess(null);
    setForwardTarget(message);
  };

  const toggleForwardChannel = (channelId: number) => {
    setForwardSelection((previous) => {
      const next = new Set(previous);
      if (next.has(channelId)) {
        next.delete(channelId);
      } else if (next.size < FORWARD_MAX_TARGETS) {
        next.add(channelId);
      }
      return next;
    });
  };

  const openArchive = (channel: ChatChannel) => {
    setModalError(null);
    setArchiveTarget(channel);
  };

  const openMembers = (channel: ChatChannel) => {
    setModalError(null);
    setMembersTarget(channel);
    setMembersSelection(new Set(channel.members.map((member) => member.id)));
    if (people.length === 0) void loadPeople('members');
  };

  const toggleMember = (personId: number) => {
    setMembersSelection((previous) => {
      const next = new Set(previous);
      if (next.has(personId)) next.delete(personId);
      else next.add(personId);
      return next;
    });
  };

  const saveEdit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editTarget || busyMessageId !== null) return;
    const body = editBody.trim();
    if (!body || body === editTarget.body) {
      setEditTarget(null);
      return;
    }
    setBusyMessageId(editTarget.id);
    setModalError(null);
    try {
      await api.chat.editMessage(editTarget.id, body);
      setEditTarget(null);
      await refresh();
    } catch (err) {
      setDialogError('edit', err, 'Modification impossible');
    } finally {
      setBusyMessageId(null);
    }
  };

  const deleteMessage = async () => {
    if (!deleteTarget || busyMessageId !== null) return;
    setBusyMessageId(deleteTarget.id);
    setModalError(null);
    try {
      await api.chat.deleteMessage(deleteTarget.id);
      setDeleteTarget(null);
      await refresh();
    } catch (err) {
      setDialogError('delete', err, 'Suppression impossible');
    } finally {
      setBusyMessageId(null);
    }
  };

  const submitReport = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!reportTarget || reportBusy) return;
    const note = reportNote.trim();
    setReportBusy(true);
    setModalError(null);
    try {
      await api.chat.reportMessage(reportTarget.id, {
        reason: reportReason,
        note: note.length > 0 ? note : null,
      });
      setReportTarget(null);
      toast('Signalement envoyé à la modération.', 'success');
    } catch (err) {
      setModalError({
        scope: 'report',
        message: chatReportErrorMessage(err, 'Signalement impossible'),
      });
    } finally {
      setReportBusy(false);
    }
  };

  /**
   * Confirme le transfert. La sélection est convertie en ids AVANT l'appel :
   * le serveur reste l'autorité (déduplication, accès, archivage, transaction
   * tout-ou-rien). Le corps du message n'est jamais journalisé côté client.
   */
  const submitForward = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!forwardTarget || forwardBusy) return;
    const channelIds = [...forwardSelection];
    if (channelIds.length === 0) {
      setModalError({ scope: 'forward', message: 'Choisissez au moins un canal.' });
      return;
    }
    if (channelIds.length > FORWARD_MAX_TARGETS) {
      setModalError({
        scope: 'forward',
        message: `Cinq canaux maximum par transfert.`,
      });
      return;
    }
    setForwardBusy(true);
    setModalError(null);
    try {
      await forwardMessage(forwardTarget.id, channelIds);
      const targets = channelIds
        .map((id) => channels.find((channel) => channel.id === id))
        .filter((channel): channel is ChatChannel => Boolean(channel));
      const names = targets.map((channel) =>
        channel.kind === 'direct'
          ? directPeerName(channel, currentUserId)
          : channel.name,
      );
      setForwardTarget(null);
      setForwardSuccess(targets);
      toast(
        names.length > 0
          ? `Message transféré dans ${names.join(', ')}.`
          : 'Message transféré.',
        'success',
      );
    } catch (err) {
      setModalError({
        scope: 'forward',
        message: chatForwardErrorMessage(err, 'Transfert impossible'),
      });
    } finally {
      setForwardBusy(false);
    }
  };

  const saveMembers = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!membersTarget || busyAction) return;
    setBusyAction(true);
    setModalError(null);
    try {
      await api.chat.admin.setChannelMembers(membersTarget.id, [...membersSelection]);
      await refresh();
      setMembersTarget(null);
    } catch (err) {
      setDialogError('members', err, 'Mise à jour des membres impossible');
    } finally {
      setBusyAction(false);
    }
  };

  const openAdminDirects = () => {
    setModalError(null);
    setAdminDirectsOpen(true);
    setAdminDirectsLoading(true);
    void api.chat.admin
      .directs()
      .then((result) => {
        setAdminDirects(result.directs || []);
        setModalError((current) => (current?.scope === 'admin-directs' ? null : current));
      })
      .catch((err) => {
        setDialogError('admin-directs', err, 'Chargement des informations impossible');
      })
      .finally(() => setAdminDirectsLoading(false));
  };

  /**
   * Sortie immédiate (C3). L'ancienne demande d'approbation admin n'est plus
   * l'entrée principale : le serveur applique la sémantique du type de canal.
   * Un canal obligatoire n'arrive jamais ici (le dialogue ne propose alors que
   * sourdine/masquage), donc `CHANNEL_NOT_LEAVABLE` reste un filet de sécurité.
   */
  const confirmLeave = async () => {
    if (!leaveTarget || leaveBusy) return;
    setLeaveBusy(true);
    setModalError(null);
    const target = leaveTarget;
    const res = await leaveChannel(target.id);
    if (!res) {
      setModalError({
        scope: 'leave',
        message: 'Impossible de quitter ce canal. Vérifiez votre connexion puis réessayez.',
      });
      setLeaveBusy(false);
      return;
    }
    if (res.kind === 'direct' || res.hidden) {
      toast(
        'Conversation masquée. Elle réapparaîtra à la prochaine activité ou via « Nouveau message ».',
        'success',
      );
    } else if (res.channelArchived) {
      toast('Vous avez quitté le canal. Dernier membre : le canal est archivé.', 'success');
    } else {
      toast('Vous avez quitté le canal.', 'success');
    }
    setLeaveTarget(null);
    setLeaveBusy(false);
  };

  const applyChannelPrefs = async (
    channel: ChatChannel,
    patch: ChatChannelPrefsPatch,
    successMessage: string,
  ) => {
    const prefs = await setChannelPrefs(channel.id, patch);
    if (!prefs) {
      toast('Réglage impossible. Réessayez.', 'error');
      return;
    }
    toast(successMessage, 'success');
  };

  const togglePin = (channel: ChatChannel) =>
    void applyChannelPrefs(
      channel,
      { pinned: !channel.prefs.pinned },
      channel.prefs.pinned ? 'Canal désépinglé.' : 'Canal épinglé.',
    );

  /**
   * Les trois niveaux passent par le même PATCH. Aucun envoi de `muted` en
   * parallèle : le serveur refuse les deux clés ensemble.
   */
  const setNotifyLevel = (channel: ChatChannel, level: ChatNotifyLevel) => {
    const successMessage =
      level === 'all'
        ? 'Toutes les notifications sont activées.'
        : level === 'mentions'
          ? 'Notifications limitées aux mentions.'
          : 'Notifications désactivées pour ce canal.';
    void applyChannelPrefs(channel, { notifyLevel: level }, successMessage);
  };

  /** Raccourci « sourdine » : bascule entre `none` et `all`. */
  const toggleMute = (channel: ChatChannel) =>
    setNotifyLevel(channel, channelNotifyLevel(channel.prefs) === 'none' ? 'all' : 'none');

  /**
   * Masquage personnel : toujours expliqué avant application. Il ne supprime
   * ni le canal ni son historique — seul l'admin peut retirer un canal pour
   * tout le monde depuis le menu de gestion.
   */
  const toggleArchive = (channel: ChatChannel) => {
    setModalError(null);
    setHideTarget(channel);
  };

  const confirmHide = async () => {
    if (!hideTarget || hideBusy) return;
    const channel = hideTarget;
    const hiding = !channel.prefs.archived;
    setHideBusy(true);
    const prefs = await setChannelPrefs(channel.id, { archived: hiding });
    if (!prefs) {
      setModalError({ scope: 'hide', message: 'Suppression de votre liste impossible. Réessayez.' });
      setHideBusy(false);
      return;
    }
    toast(
      hiding
        ? 'Conversation supprimée de votre liste. Vous pouvez la retrouver via « Afficher les archivés ».'
        : 'Conversation remise dans votre liste.',
      'success',
    );
    setHideTarget(null);
    setHideBusy(false);
  };

  const muteFromLeaveDialog = async () => {
    if (!leaveTarget) return;
    const prefs = await setChannelPrefs(leaveTarget.id, { notifyLevel: 'none' });
    if (!prefs) {
      toast('Mise en sourdine impossible. Réessayez.', 'error');
      return;
    }
    toast('Canal mis en sourdine.', 'success');
    setLeaveTarget(null);
  };

  const archiveFromLeaveDialog = async () => {
    if (!leaveTarget) return;
    const prefs = await setChannelPrefs(leaveTarget.id, { archived: true });
    if (!prefs) {
      toast('Suppression de votre liste impossible. Réessayez.', 'error');
      return;
    }
    toast('Conversation supprimée de votre liste.', 'success');
    setLeaveTarget(null);
  };

  const markRead = async (channel: ChatChannel) => {
    await markChannelRead(channel.id);
    toast('Canal marqué comme lu.', 'success');
  };

  const markUnread = async (channel: ChatChannel) => {
    const res = await markChannelUnread(channel.id);
    if (!res) {
      toast('Marquage non lu impossible. Réessayez.', 'error');
      return;
    }
    toast('Canal marqué comme non lu.', 'success');
  };

  const copyChannelLink = async (channel: ChatChannel) => {
    const link = chatChannelLink(channel.id, window.location.origin);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(link);
        toast('Lien copié dans le presse-papiers.', 'success');
        return;
      }
    } catch {
      /* repli ci-dessous : presse-papiers refusé ou indisponible */
    }
    const field = document.createElement('textarea');
    field.value = link;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.appendChild(field);
    field.select();
    try {
      const copied = document.execCommand('copy');
      toast(copied ? 'Lien copié dans le presse-papiers.' : link, copied ? 'success' : 'info');
    } catch {
      toast(link, 'info');
    } finally {
      field.remove();
    }
  };

  // Mention depuis le menu d'un auteur : on insère dans le composeur existant
  // via la setter native, sans réimplémenter son état contrôlé.
  const mentionAuthor = (member: MentionCandidate) => {
    const composer = document.getElementById('chat-composer') as HTMLTextAreaElement | null;
    if (!composer) return;
    const current = composer.value;
    const prefix = current.length > 0 && !current.endsWith(' ') ? `${current} ` : current;
    const next = `${prefix}@${member.name} `;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    setter?.call(composer, next);
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    composer.focus();
    requestAnimationFrame(() => composer.setSelectionRange(next.length, next.length));
  };

  const directWithAuthor = async (member: MentionCandidate) => {
    try {
      const result = await api.chat.direct(member.id);
      await refresh();
      selectChannel(result.channel.id);
      toast(`Conversation ouverte avec ${member.name}.`, 'success');
    } catch (err) {
      const message = userFacingErrorMessage(err, 'Ouverture de la conversation impossible');
      toast(message, 'error');
    }
  };

  const viewAuthorProfile = (member: MentionCandidate) => {
    navigate(`/admin/agents/${member.id}`);
  };

  const openLeaveRequests = () => {
    setLeaveRequestsOpen(true);
    setLeaveRequestsLoading(true);
    setModalError(null);
    api.chat.admin
      .leaveRequests()
      .then((result) => setLeaveRequests(result.requests ?? []))
      .catch((error) => setModalError({ scope: 'leave-requests', message: userFacingErrorMessage(error, 'Chargement impossible') }))
      .finally(() => setLeaveRequestsLoading(false));
  };

  const decideLeave = async (id: number, approve: boolean) => {
    if (decidingLeave !== null) return;
    setDecidingLeave(id);
    try {
      await api.chat.admin.decideLeaveRequest(id, approve);
      setLeaveRequests((rows) => rows.filter((row) => row.id !== id));
      toast(approve ? 'Agent retiré du fil.' : 'Demande refusée.', 'success');
    } catch (error) {
      setModalError({ scope: 'leave-requests', message: userFacingErrorMessage(error, 'Décision impossible') });
    } finally {
      setDecidingLeave(null);
    }
  };

  const openArchived = () => {
    setModalError(null);
    setArchivedOpen(true);
    setArchivedLoading(true);
    void api.chat.admin
      .archivedChannels()
      .then((result) => {
        setArchivedChannels(result.channels || []);
        setModalError((current) => (current?.scope === 'archived' ? null : current));
      })
      .catch((err) => {
        setDialogError('archived', err, 'Chargement des canaux archivés impossible');
      })
      .finally(() => setArchivedLoading(false));
  };

  const restoreChannel = async (channel: ChatChannelRef) => {
    setBusyAction(true);
    setModalError(null);
    try {
      await api.chat.admin.updateChannel(channel.id, { archived: false });
      setArchivedChannels((current) => current.filter((item) => item.id !== channel.id));
      await refresh();
    } catch (err) {
      setDialogError('archived', err, 'Restauration impossible');
    } finally {
      setBusyAction(false);
    }
  };

  const startDirect = async (person: ChatPerson) => {
    setBusyAction(true);
    setModalError(null);
    try {
      const result = await api.chat.direct(person.id);
      await refresh();
      setNewDirectOpen(false);
      selectChannel(result.channel.id);
    } catch (err) {
      setDialogError('new-direct', err, 'Ouverture de la conversation impossible');
    } finally {
      setBusyAction(false);
    }
  };

  const createChannel = async (event: React.FormEvent) => {
    event.preventDefault();
    const name = newChannelName.trim();
    if (!name || busyAction) return;
    setBusyAction(true);
    setModalError(null);
    try {
      const result = await api.chat.admin.createChannel({
        name,
        memberIds: [...newChannelMembers],
      });
      await refresh();
      setNewChannelOpen(false);
      selectChannel(result.channel.id);
    } catch (err) {
      setDialogError('new-channel', err, 'Création du canal impossible');
    } finally {
      setBusyAction(false);
    }
  };

  const renameChannel = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!renameTarget || busyAction) return;
    const name = renameName.trim();
    if (!name || name === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    setBusyAction(true);
    setModalError(null);
    try {
      await api.chat.admin.updateChannel(renameTarget.id, { name });
      await refresh();
      setRenameTarget(null);
    } catch (err) {
      setDialogError('rename', err, 'Renommage impossible');
    } finally {
      setBusyAction(false);
    }
  };

  const archiveChannel = async () => {
    if (!archiveTarget || busyAction) return;
    setBusyAction(true);
    setModalError(null);
    try {
      await api.chat.admin.updateChannel(archiveTarget.id, { archived: true });
      await refresh();
      setArchiveTarget(null);
    } catch (err) {
      setDialogError('archive', err, 'Archivage impossible');
    } finally {
      setBusyAction(false);
    }
  };

  const toggleNewChannelMember = (personId: number) => {
    setNewChannelMembers((previous) => {
      const next = new Set(previous);
      if (next.has(personId)) next.delete(personId);
      else next.add(personId);
      return next;
    });
  };

  const isHiddenChannel = useCallback(
    (channel: ChatChannel) => channel.prefs.archived || channel.isArchived,
    [],
  );
  const channelSection = useMemo(
    () => channels.filter((channel) => channel.kind !== 'direct' && !isHiddenChannel(channel)),
    [channels, isHiddenChannel],
  );
  const directSection = useMemo(
    () =>
      channels
        .filter((channel) => channel.kind === 'direct' && !isHiddenChannel(channel))
        .sort((a, b) => {
          // Les épinglés d'abord (le serveur renvoie déjà cet ordre, on le
          // conserve), puis l'activité la plus récente.
          if (a.prefs.pinned !== b.prefs.pinned) return a.prefs.pinned ? -1 : 1;
          const aDate = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
          const bDate = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
          return bDate - aDate;
        }),
    [channels, isHiddenChannel],
  );
  const archivedSection = useMemo(
    () => (includeArchived ? channels.filter(isHiddenChannel) : []),
    [channels, includeArchived, isHiddenChannel],
  );
  const unreadInSection = (section: ChatChannel[]) =>
    section.reduce(
      (sum, channel) => sum + (channel.prefs.muted ? 0 : Number(channel.unread) || 0),
      0,
    );
  const unreadChannels = useMemo(() => unreadInSection(channelSection), [channelSection]);
  const unreadDirects = useMemo(() => unreadInSection(directSection), [directSection]);

  // Brouillon du composeur de canal. Le changement de `activeChannelId`
  // annule le timer et recharge le brouillon du nouveau canal : aucun texte ne
  // fuit d'une conversation à l'autre.
  const channelDraft = useChatDraft({
    userId: currentUserId,
    channelId: activeChannelId,
    parentMessageId: null,
  });
  const activeIsDirect = activeChannel?.kind === 'direct';
  const activeDisplayName = activeChannel
    ? activeIsDirect
      ? directPeerName(activeChannel, currentUserId)
      : activeChannel.name
    : '';
  // Destinations de transfert : canaux accessibles NON archivés, filtrés par
  // la recherche locale. Un direct est nommé par son pair, jamais par son slug
  // interne. Les canaux masqués pour l'appelant restent accessibles et donc
  // proposés ; l'archivage global, lui, interdit toute écriture.
  const forwardCandidates = useMemo(() => {
    const query = forwardSearch.trim().toLowerCase();
    return channels
      .filter((channel) => !channel.isArchived)
      .map((channel) => ({
        channel,
        label:
          channel.kind === 'direct'
            ? directPeerName(channel, currentUserId)
            : channel.name,
      }))
      .filter(
        ({ channel, label }) =>
          query.length === 0 ||
          label.toLowerCase().includes(query) ||
          channel.slug.toLowerCase().includes(query),
      );
  }, [channels, currentUserId, forwardSearch]);
  const kindMeta = activeChannel ? KIND_META[activeChannel.kind] ?? KIND_META.general : null;
  const ChannelIcon = kindMeta?.icon ?? Hash;
  const members = useMemo(() => activeChannel?.members ?? [], [activeChannel]);
  const pinnedIds = useMemo(
    () => new Set<number>(pins.map((pin) => pin.messageId)),
    [pins],
  );
  const visibleError = error;

  /**
   * Contexte partagé par le composeur du canal ET celui du panneau de fil :
   * tous deux uploadent vers le canal actif sans connaître son identifiant.
   * Un échec est déjà exposé par le hook (bannière) ; le toast donne un retour
   * immédiat au moment du geste.
   */
  const composerUpload = useCallback(
    async (file: File, onProgress?: (percent: number) => void) => {
      if (!activeChannelId) return null;
      const attachment = await uploadAttachment(activeChannelId, file, onProgress);
      if (!attachment) toast('Envoi de la pièce jointe impossible.', 'error');
      return attachment;
    },
    [activeChannelId, uploadAttachment, toast],
  );
  const composerContextValue = useMemo(
    () => (activeChannelId ? { uploadAttachment: composerUpload } : null),
    [activeChannelId, composerUpload],
  );
  // Panneau de fil : visible sur desktop dès qu'une racine est chargée, et sur
  // mobile uniquement quand `mobileView` l'a explicitement demandé.
  const threadPanelVisible =
    threadRoot !== null || (threadLoading && mobileView === 'thread-panel');

  // Un admin n'est membre explicite que s'il figure dans channel.members :
  // sur un custom implicite, « Quitter » produirait un 409 not_member.
  const activeCanLeave = activeChannel
    ? isAdmin
      ? (activeChannel.kind === 'custom' || activeChannel.kind === 'direct') &&
        Boolean(currentUserId) &&
        activeChannel.members.some((member) => member.id === currentUserId)
      : true
    : false;
  const activeCanManage = Boolean(isAdmin && activeChannel?.kind === 'custom');
  const conversationMenuItems: ContextMenuItem[] = activeChannel
    ? buildConversationMenuItems({
        kind: activeChannel.kind,
        prefs: activeChannel.prefs,
        canLeave: activeCanLeave,
        isAdmin,
        canManage: activeCanManage,
        actions: {
          newMessage: openNewDirect,
          createChannel: openNewChannel,
          bookmarks: openBookmarks,
          pins: () => {
            const next = !pinsExpanded;
            setPinsExpanded(next);
            if (next) void loadPins(activeChannel.id);
          },
          refresh: () => void refresh(),
          archive: () => {
            setModalError(null);
            setHideTarget(activeChannel);
          },
          leave: () => {
            setModalError(null);
            setLeaveTarget(activeChannel);
          },
          members: () => openMembers(activeChannel),
          rename: () => openRename(activeChannel),
          leaveRequests: openLeaveRequests,
          archivedChannels: openArchived,
          adminDirects: openAdminDirects,
          deleteChannel: () => openArchive(activeChannel),
        },
      })
    : [];

  const clearErrors = () => {
    setModalError(null);
    clearError();
  };

  const renderChannelItem = (channel: ChatChannel, direct: boolean) => {
    const active = channel.id === activeChannelId;
    const meta = KIND_META[channel.kind] ?? KIND_META.general;
    const Icon = meta.icon;
    const label = direct ? directPeerName(channel, currentUserId) : channel.name;
    const hidden = isHiddenChannel(channel);
    // Un admin n'est membre explicite que s'il figure dans channel.members :
    // sur un custom implicite, « Quitter » produirait un 409 not_member.
    const canLeave = isAdmin
      ? (channel.kind === 'custom' || channel.kind === 'direct') &&
        Boolean(currentUserId) &&
        channel.members.some((member) => member.id === currentUserId)
      : true;
    const menuItems = buildChannelMenuItems({
      label,
      kind: channel.kind,
      prefs: channel.prefs,
      unread: channel.unread,
      canLeave,
      actions: {
        open: () => selectChannel(channel.id),
        markRead: () => void markRead(channel),
        markUnread: () => void markUnread(channel),
        togglePin: () => togglePin(channel),
        toggleMute: () => toggleMute(channel),
        setNotifyLevel: (level) => setNotifyLevel(channel, level),
        toggleArchive: () => toggleArchive(channel),
        copyLink: () => void copyChannelLink(channel),
        showPins: () => {
          if (channel.id !== activeChannelId) selectChannel(channel.id);
          setPinsExpanded(true);
          void loadPins(channel.id);
        },
        leave: () => {
          setModalError(null);
          setLeaveTarget(channel);
        },
      },
    });
    return (
      <li key={channel.id} data-channel-id={channel.id} data-pinned={channel.prefs.pinned || undefined} data-muted={channel.prefs.muted || undefined} data-notify-level={channelNotifyLevel(channel.prefs)} data-archived={hidden || undefined}>
        <ContextMenu
          label={`Actions pour ${label}`}
          items={menuItems}
          kebabLabel={`Actions pour ${label}`}
          className="w-full"
        >
          <button
            type="button"
            onClick={() => selectChannel(channel.id)}
            aria-current={active ? 'page' : undefined}
            aria-label={`${label}${channel.unread > 0 ? `, ${channel.unread} non lu${channel.unread > 1 ? 's' : ''}` : ''}${channel.prefs.muted ? ', en sourdine' : ''}${hidden ? ', archivé' : ''}`}
            className={cn(
              'group flex min-h-11 flex-1 items-start gap-3 rounded-lg px-3 py-2.5 text-left transition-colors',
              FOCUS_RING,
              hidden && 'opacity-70',
              active
                ? 'bg-primary/10 text-foreground'
                : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground',
            )}
          >
            {direct ? (
              <span
                className={cn(
                  'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold',
                  active ? 'bg-primary/20 text-primary' : 'bg-muted text-muted-foreground',
                )}
                aria-hidden="true"
              >
                {initials(label)}
              </span>
            ) : (
              <span
                className={cn(
                  'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg',
                  active ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground',
                )}
                aria-hidden="true"
              >
                <Icon className="h-4 w-4" />
              </span>
            )}
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2">
                <span className="flex min-w-0 items-center gap-1 truncate text-sm font-medium">
                  {!direct && <Hash className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden="true" />}
                  <span className="truncate">{label}</span>
                </span>
                {channel.prefs.pinned && (
                  <Pin
                    className="h-3 w-3 shrink-0 text-primary"
                    aria-label="Épinglé"
                  />
                )}
                {channel.prefs.muted && (
                  <BellOff
                    className="h-3 w-3 shrink-0 text-muted-foreground"
                    aria-label="En sourdine"
                  />
                )}
                {hidden && (
                  <Archive
                    className="h-3 w-3 shrink-0 text-muted-foreground"
                    aria-label={channel.isArchived ? 'Canal archivé' : 'Masqué pour vous'}
                  />
                )}
                {channel.unread > 0 && (
                  <span
                    className={cn(
                      'ml-auto rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums',
                      channel.prefs.muted
                        ? 'bg-muted text-muted-foreground'
                        : 'bg-destructive text-destructive-foreground',
                    )}
                    aria-hidden="true"
                  >
                    {chatBadgeLabel(channel.unread)}
                  </span>
                )}
              </span>
              <span className="mt-0.5 flex items-center gap-2 text-[11px] text-muted-foreground">
                <span className="uppercase tracking-wide">
                  {direct ? 'Direct' : meta.label}
                  {channel.prefs.muted ? ' · sourdine' : ''}
                  {hidden ? ' · archivé' : ''}
                </span>
                {channel.lastMessagePreview && <span className="truncate">{channel.lastMessagePreview}</span>}
              </span>
            </span>
          </button>
        </ContextMenu>
      </li>
    );
  };

  return (
    <div className="flex h-[calc(100dvh-7rem)] min-h-[30rem] overflow-hidden rounded-xl border bg-card shadow-card">
      {/* Rail des canaux — desktop, et liste mobile quand aucun fil n'est ouvert. */}
      <aside
        className={cn(
          'w-full shrink-0 flex-col border-r bg-muted/20 md:flex md:w-72',
          mobileView === 'thread' ? 'hidden' : 'flex',
        )}
      >
        <div className="border-b px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold tracking-tight">{CHAT_PAGE_TITLE}</h2>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                Coordination interne — aucune donnée client
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={openNewDirect}
                aria-label="Nouveau message"
                title="Nouveau message"
                className={cn(
                  'inline-flex h-11 w-11 items-center justify-center rounded-md border border-input bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground',
                  FOCUS_RING,
                )}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {loadingChannels && channels.length === 0 ? (
            <div className="space-y-2 p-1" aria-busy="true" aria-label="Chargement des canaux">
              {[0, 1, 2].map((index) => (
                <div key={index} className="h-14 animate-pulse rounded-lg bg-muted" />
              ))}
            </div>
          ) : (
            <>
              <section aria-labelledby="chat-channels-heading">
                <div className="flex items-center justify-between px-2 py-1.5">
                  <h3
                    id="chat-channels-heading"
                    className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"
                  >
                    Canaux
                  </h3>
                  {unreadChannels > 0 && (
                    <span className="rounded-full bg-destructive px-2 py-0.5 text-[10px] font-semibold tabular-nums text-destructive-foreground">
                      {chatBadgeLabel(unreadChannels)}
                    </span>
                  )}
                </div>
                {channelSection.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-muted-foreground">Aucun canal accessible.</p>
                ) : (
                  <ul className="space-y-1">{channelSection.map((channel) => renderChannelItem(channel, false))}</ul>
                )}
              </section>

              <section aria-labelledby="chat-directs-heading" className="mt-3">
                <div className="flex items-center justify-between px-2 py-1.5">
                  <h3
                    id="chat-directs-heading"
                    className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"
                  >
                    Messages directs
                  </h3>
                  {unreadDirects > 0 && (
                    <span className="rounded-full bg-destructive px-2 py-0.5 text-[10px] font-semibold tabular-nums text-destructive-foreground">
                      {chatBadgeLabel(unreadDirects)}
                    </span>
                  )}
                </div>
                {directSection.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-muted-foreground">
                    Aucune conversation privée. Utilisez « Message » pour en ouvrir une.
                  </p>
                ) : (
                  <ul className="space-y-1">{directSection.map((channel) => renderChannelItem(channel, true))}</ul>
                )}
              </section>

              {includeArchived && (
                <section aria-labelledby="chat-archived-heading" className="mt-3">
                  <div className="flex items-center justify-between px-2 py-1.5">
                    <h3
                      id="chat-archived-heading"
                      className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"
                    >
                      Archivés et masqués
                    </h3>
                    <span className="text-[10px] tabular-nums text-muted-foreground">
                      {archivedSection.length}
                    </span>
                  </div>
                  {archivedSection.length === 0 ? (
                    <p className="px-3 py-2 text-xs text-muted-foreground">
                      Aucun canal archivé ou masqué.
                    </p>
                  ) : (
                    <ul className="space-y-1">
                      {archivedSection.map((channel) =>
                        renderChannelItem(channel, channel.kind === 'direct'),
                      )}
                    </ul>
                  )}
                  <p className="px-3 pb-1 pt-2 text-[10px] text-muted-foreground">
                    Utilisez le menu d’un canal pour le réafficher.
                  </p>
                </section>
              )}
            </>
          )}
        </div>

        <div className="border-t px-3 py-2">
          <button
            type="button"
            onClick={() => setIncludeArchived(!includeArchived)}
            aria-pressed={includeArchived}
            className={cn(
              'mb-2 flex min-h-11 w-full items-center gap-2 rounded-md border border-input px-2 py-1.5 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground',
              FOCUS_RING,
            )}
          >
            <Archive className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {includeArchived ? 'Masquer les archivés' : 'Afficher les archivés'}
          </button>
          <p className="mb-2 px-1 text-[10px] leading-snug text-muted-foreground">
            {isAdmin
              ? 'La gestion des canaux et les outils d’administration sont dans le menu de la conversation.'
              : 'Les actions de la conversation sont dans le menu.'}
          </p>
          <div className="flex items-center gap-2 text-[11px] text-muted-foreground" aria-live="polite">
            {connected ? (
              <Wifi className="h-3.5 w-3.5 text-success" aria-hidden="true" />
            ) : (
              <WifiOff className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{connected ? 'Temps réel actif' : 'Actualisation périodique'}</span>
          </div>
        </div>
      </aside>

      {/* Conversation */}
      <section
        className={cn(
          'relative min-w-0 flex-1 flex-col',
          mobileView === 'list' ? 'hidden md:flex' : 'flex',
        )}
        aria-label="Conversation"
      >
        <div className="flex items-center gap-3 border-b px-4 py-3">
          <button
            type="button"
            onClick={() => setMobileView('list')}
            aria-label="Revenir à la liste des conversations"
            className={cn(
              'flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground md:hidden',
              FOCUS_RING,
            )}
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          {activeChannel ? (
            <>
              {activeIsDirect ? (
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary">
                  {initials(activeDisplayName)}
                </span>
              ) : (
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <ChannelIcon className="h-4 w-4" aria-hidden="true" />
                </span>
              )}
              <div className="min-w-0 flex-1">
                <h2 className="flex min-w-0 items-center gap-1 text-sm font-semibold">
                  {!activeIsDirect && (
                    <Hash className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden="true" />
                  )}
                  <span className="truncate">{activeDisplayName}</span>
                </h2>
                <p className="truncate text-[11px] text-muted-foreground">
                  {kindMeta?.description ?? 'Choisissez un canal'}
                  {activeIsDirect
                    ? ` · ${activeChannel.members.length} participant${activeChannel.members.length > 1 ? 's' : ''}`
                    : activeChannel
                      ? ` · ${activeChannel.members.length} membre${activeChannel.members.length > 1 ? 's' : ''}`
                      : ''}
                </p>
              </div>
              {/* Une seule action par zone : recherche, nouveau message, menu.
                  Tout le reste (signets, épingles, actualisation, gestion du
                  canal, sorties, outils admin) vit dans ce menu. */}
              <button
                type="button"
                onClick={() => setSearchOpen(true)}
                aria-label="Rechercher dans les messages"
                title="Rechercher dans les messages"
                className={cn(
                  'flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground',
                  FOCUS_RING,
                )}
              >
                <Search className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={openNewDirect}
                aria-label="Nouveau message"
                title="Nouveau message"
                className={cn(
                  'flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground',
                  FOCUS_RING,
                )}
              >
                <Plus className="h-4 w-4" />
              </button>
              <ContextMenu
                label="Actions de la conversation"
                items={conversationMenuItems}
                kebabLabel="Ouvrir le menu de la conversation"
                className="shrink-0"
              >
                <span className="sr-only">Actions de la conversation</span>
              </ContextMenu>
            </>
          ) : (
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold">Choisissez une conversation</h2>
              <p className="text-[11px] text-muted-foreground">
                Sélectionnez un canal ou un message direct dans la liste.
              </p>
            </div>
          )}
        </div>

        {visibleError && (
          <div
            role="alert"
            className="flex items-center gap-2 border-b bg-destructive/10 px-3 py-2 text-xs text-destructive sm:px-4"
          >
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <p className="min-w-0 flex-1">{visibleError}</p>
            <button
              type="button"
              onClick={() => void refresh()}
              className={cn(
                'min-h-11 shrink-0 rounded px-2 font-medium underline-offset-2 hover:underline',
                FOCUS_RING,
              )}
            >
              Réessayer
            </button>
            <button
              type="button"
              onClick={clearErrors}
              aria-label="Masquer l'erreur"
              className={cn(
                'flex h-11 w-11 shrink-0 items-center justify-center rounded hover:bg-destructive/10',
                FOCUS_RING,
              )}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {activeChannel ? (
          <ChatComposerContext.Provider value={composerContextValue}>
            <div className="flex min-h-0 flex-1">
              <div
                className={cn(
                  'flex min-w-0 flex-1 flex-col',
                  threadPanelVisible && mobileView === 'thread-panel' && 'hidden md:flex',
                )}
              >
              <PinnedBar
                pins={pins}
                loading={pinsLoading}
                expanded={pinsExpanded}
                onToggle={() => {
                  const next = !pinsExpanded;
                  setPinsExpanded(next);
                  if (next) void loadPins(activeChannel.id);
                }}
                onJump={handlePinJump}
                onUnpin={
                  activeChannel.isArchived
                    ? undefined
                    : (pin) => void toggleMessagePin(pin.messageId)
                }
              />
              <MessageList
                messages={messages}
                members={members}
                currentUserId={currentUserId}
                channelName={activeDisplayName}
                loading={loadingMessages}
                loadingOlder={loadingOlder}
                hasMore={hasMore}
                onLoadOlder={() => void loadOlder()}
                canModerate={isAdmin}
                busyMessageId={busyMessageId}
                onEdit={openEdit}
                onDelete={openDelete}
                onToggleReaction={toggleReaction}
                onToggleBookmark={(message) => void toggleBookmark(message.id)}
                onTogglePin={(message) => void toggleMessagePin(message.id)}
                pinnedMessageIds={pinnedIds}
                highlightMessageId={pinnedJumpId}
                onOpenThread={handleOpenThread}
                onMentionAuthor={mentionAuthor}
                onDirectAuthor={(member) => void directWithAuthor(member)}
                onReport={openReport}
                onForward={openForward}
                onViewProfile={isAdmin ? viewAuthorProfile : undefined}
                readReceiptLabel={channelReadReceiptLabel}
              />

              <TypingIndicator label={channelTypingLabel} />

              <MessageComposer
                // La clé remet le composeur à zéro quand on change de canal : un
                // brouillon destiné à #équipe ne doit pas partir dans #général.
                key={activeChannelId ?? 'none'}
                members={members}
                channelName={activeDisplayName}
                sending={sending}
                disabled={!activeChannel || activeChannel.isArchived}
                onSend={sendMessage}
                initialBody={channelDraft.initialBody}
                onDraftChange={channelDraft.onChange}
                onDraftSave={() => void channelDraft.saveNow()}
                onDraftClear={channelDraft.clear}
                onTyping={() => void sendTyping()}
              />
            </div>

            {threadPanelVisible && (
              <div
                className={cn(
                  'min-h-0 w-full flex-col md:w-80 lg:w-96',
                  mobileView === 'thread-panel' ? 'flex' : 'hidden md:flex',
                )}
              >
                {threadRoot ? (
                  <ThreadPanel
                    root={threadRoot}
                    channelId={activeChannel.id}
                    replies={threadReplies}
                    hasMore={threadHasMore}
                    loading={threadLoading}
                    loadingOlder={threadLoadingOlder}
                    sending={threadSending}
                    members={members}
                    currentUserId={currentUserId}
                    channelName={activeDisplayName}
                    channelArchived={activeChannel.isArchived}
                    canModerate={isAdmin}
                    busyMessageId={busyMessageId}
                    onLoadOlder={() => void loadOlderReplies()}
                    onSend={sendReply}
                    onClose={handleCloseThread}
                    onEdit={openEdit}
                    onDelete={openDelete}
                    onToggleReaction={toggleReaction}
                    onReport={openReport}
                    onForward={openForward}
                    typingLabel={threadTypingLabel}
                    readReceiptLabel={threadReadReceiptLabel}
                    onMarkThreadRead={() => void markThreadRead(threadRoot.id)}
                    onTyping={() => void sendTyping(threadRoot.id)}
                  />
                ) : (
                  <div
                    className="flex flex-1 items-center justify-center gap-2 p-6 text-sm text-muted-foreground"
                    aria-busy="true"
                    aria-label="Chargement du fil"
                  >
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-muted-foreground" />
                    Chargement du fil…
                  </div>
                )}
              </div>
            )}
            </div>
          </ChatComposerContext.Provider>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <MessageSquare className="h-9 w-9 text-muted-foreground/60" aria-hidden="true" />
            <p className="font-medium">Aucune conversation sélectionnée</p>
            <p className="max-w-md text-sm text-muted-foreground">
              Le canal général est créé automatiquement. Contactez un administrateur si vous pensez
              qu'un canal devrait être visible.
            </p>
            {isAdmin && (
              <Button onClick={openNewChannel} className="mt-2">
                <Plus className="mr-2 h-4 w-4" aria-hidden="true" />
                Créer un canal
              </Button>
            )}
          </div>
        )}

        <BookmarksPanel
          open={bookmarksOpen}
          items={bookmarks}
          loading={bookmarksLoading}
          hasMore={bookmarksHasMore}
          error={error}
          onClose={() => setBookmarksOpen(false)}
          onLoadMore={() => void loadBookmarks(false)}
          onSelect={handleBookmarkSelect}
          onRemove={(item) => void toggleBookmark(item.messageId)}
        />
      </section>

      {/* Dialogues — Nouveau message direct */}
      {newDirectOpen && (
        <ChatDialog
          title="Nouveau message"
          description="Choisissez une personne. La conversation restera privée entre vous deux."
          error={modalError?.scope === 'new-direct' ? modalError.message : null}
          onClose={() => setNewDirectOpen(false)}
        >
          {peopleLoading ? (
            <div className="space-y-2" aria-busy="true">
              {[0, 1, 2].map((index) => (
                <div key={index} className="h-12 animate-pulse rounded-lg bg-muted" />
              ))}
            </div>
          ) : people.length === 0 && modalError?.scope !== 'new-direct' ? (
            <p className="text-sm text-muted-foreground">Aucun destinataire actif disponible.</p>
          ) : (
            <ul className="space-y-1">
              {people.map((person) => (
                <li key={person.id}>
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void startDirect(person)}
                    className={cn(
                      'flex min-h-11 w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left text-sm transition-colors hover:bg-muted disabled:opacity-60',
                      FOCUS_RING,
                    )}
                  >
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary">
                      {initials(person.name)}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{person.name}</span>
                    <span className="shrink-0 text-[11px] uppercase tracking-wide text-muted-foreground">
                      {roleLabel(person.role)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </ChatDialog>
      )}

      {/* Dialogues — Nouveau canal custom (admin) */}
      {newChannelOpen && (
        <ChatDialog
          title="Nouveau canal"
          description="Les administrateurs y accèdent toujours ; les agents ne voient que les membres choisis."
          error={modalError?.scope === 'new-channel' ? modalError.message : null}
          onClose={() => setNewChannelOpen(false)}
        >
          <form onSubmit={(event) => void createChannel(event)} className="space-y-4">
            <div>
              <label htmlFor="new-channel-name" className="mb-1 block text-xs font-medium">
                Nom du canal
              </label>
              <input
                id="new-channel-name"
                value={newChannelName}
                onChange={(event) => setNewChannelName(event.target.value)}
                maxLength={80}
                placeholder="Ex. Partenariats Suisse"
                className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>

            <fieldset>
              <legend className="mb-1 block text-xs font-medium">Membres</legend>
              {peopleLoading ? (
                <div className="space-y-2" aria-busy="true">
                  {[0, 1, 2].map((index) => (
                    <div key={index} className="h-10 animate-pulse rounded-lg bg-muted" />
                  ))}
                </div>
              ) : people.length === 0 && modalError?.scope !== 'new-channel' ? (
                <p className="text-sm text-muted-foreground">Aucun membre actif disponible.</p>
              ) : (
                <ul className="max-h-64 space-y-1 overflow-y-auto rounded-lg border p-1">
                  {people.map((person) => (
                    <li key={person.id}>
                      <label className="flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5 text-sm hover:bg-muted">
                        <input
                          type="checkbox"
                          checked={newChannelMembers.has(person.id)}
                          onChange={() => toggleNewChannelMember(person.id)}
                          className="h-4 w-4 rounded border-input"
                        />
                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
                          {initials(person.name)}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{person.name}</span>
                        <span className="shrink-0 text-[11px] uppercase tracking-wide text-muted-foreground">
                          {roleLabel(person.role)}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
            </fieldset>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setNewChannelOpen(false)}
                className={`min-h-11 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground ${FOCUS_RING}`}
              >
                Annuler
              </button>
              <button
                type="submit"
                disabled={busyAction || newChannelName.trim().length === 0}
                className={`min-h-11 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 ${FOCUS_RING}`}
              >
                Créer le canal
              </button>
            </div>
          </form>
        </ChatDialog>
      )}

      {/* Dialogues — Renommer un canal custom */}
      {renameTarget && (
        <ChatDialog
          title="Renommer le canal"
          error={modalError?.scope === 'rename' ? modalError.message : null}
          onClose={() => setRenameTarget(null)}
        >
          <form onSubmit={(event) => void renameChannel(event)} className="space-y-4">
            <div>
              <label htmlFor="rename-channel" className="mb-1 block text-xs font-medium">
                Nouveau nom
              </label>
              <input
                id="rename-channel"
                value={renameName}
                onChange={(event) => setRenameName(event.target.value)}
                maxLength={80}
                className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className={`min-h-11 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground ${FOCUS_RING}`}
              >
                Annuler
              </button>
              <button
                type="submit"
                disabled={busyAction || renameName.trim().length === 0}
                className={`min-h-11 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 ${FOCUS_RING}`}
              >
                Renommer
              </button>
            </div>
          </form>
        </ChatDialog>
      )}

      {/* Dialogue — Supprimer de ma liste (masquage personnel réversible) */}
      {hideTarget && (
        <ChatDialog
          title={hideTarget.prefs.archived ? 'Remettre dans votre liste ?' : 'Supprimer de votre liste ?'}
          description={
            hideTarget.prefs.archived
              ? 'La conversation réapparaîtra dans la liste des canaux et messages directs, à sa place habituelle.'
              : 'La conversation ne s’affichera plus dans votre liste. Elle n’est pas supprimée : retrouvez-la via « Afficher les archivés », et elle réapparaîtra si quelqu’un vous écrit.'
          }
          error={modalError?.scope === 'hide' ? modalError.message : null}
          onClose={() => setHideTarget(null)}
        >
          <p className="mb-4 text-sm">
            {hideTarget.kind === 'direct' ? 'Conversation avec' : 'Canal'}{' '}
            <span className="font-medium">
              {hideTarget.kind === 'direct'
                ? directPeerName(hideTarget, currentUserId)
                : `#${hideTarget.name}`}
            </span>
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setHideTarget(null)}
              className={`min-h-11 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground ${FOCUS_RING}`}
            >
              Annuler
            </button>
            <button
              type="button"
              disabled={hideBusy}
              onClick={() => void confirmHide()}
              className={`min-h-11 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 ${FOCUS_RING}`}
            >
              {hideBusy
                ? 'Enregistrement…'
                : hideTarget.prefs.archived
                  ? 'Remettre dans ma liste'
                  : 'Supprimer de ma liste'}
            </button>
          </div>
        </ChatDialog>
      )}

      {/* Dialogue — Quitter un canal / une conversation */}
      {leaveTarget && (() => {
        const lastMember =
          leaveTarget.kind === 'custom' &&
          leaveTarget.members.filter((member) => member.id !== currentUserId).length === 0;
        const behavior = leaveBehaviorFor(leaveTarget.kind, { lastMember });
        return (
          <ChatDialog
            title={behavior.title}
            description={behavior.description}
            error={modalError?.scope === 'leave' ? modalError.message : null}
            onClose={() => setLeaveTarget(null)}
          >
            <p className="mb-3 text-sm">
              {leaveTarget.kind === 'direct' ? 'Conversation avec' : 'Canal'}{' '}
              <span className="font-medium">
                {leaveTarget.kind === 'direct'
                  ? directPeerName(leaveTarget, currentUserId)
                  : `#${leaveTarget.name}`}
              </span>
            </p>
            {behavior.warning && (
              <p
                role="status"
                className="mb-4 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1">{behavior.warning}</span>
              </p>
            )}
            {behavior.explanation && (
              <p className="mb-4 text-xs text-muted-foreground">{behavior.explanation}</p>
            )}
            {behavior.leavable ? (
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setLeaveTarget(null)}
                  className={`min-h-11 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground ${FOCUS_RING}`}
                >
                  Annuler
                </button>
                <button
                  type="button"
                  disabled={leaveBusy}
                  onClick={() => void confirmLeave()}
                  className={`min-h-11 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 ${FOCUS_RING}`}
                >
                  {behavior.confirmLabel ?? 'Confirmer'}
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setLeaveTarget(null)}
                  className={`min-h-11 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground ${FOCUS_RING}`}
                >
                  Annuler
                </button>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => void muteFromLeaveDialog()}
                  className={`min-h-11 rounded-md border border-input px-3 text-sm font-medium hover:bg-accent hover:text-accent-foreground disabled:opacity-50 ${FOCUS_RING}`}
                >
                  Mettre en sourdine
                </button>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => void archiveFromLeaveDialog()}
                  className={`min-h-11 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 ${FOCUS_RING}`}
                >
                  Supprimer de ma liste
                </button>
              </div>
            )}
          </ChatDialog>
        );
      })()}

      {leaveRequestsOpen && (
        <ChatDialog
          title="Demandes de retrait"
          description="Seuls les fils que vous avez créés apparaissent ici. L’agent reste membre jusqu’à votre décision."
          error={modalError?.scope === 'leave-requests' ? modalError.message : null}
          onClose={() => setLeaveRequestsOpen(false)}
        >
          {leaveRequestsLoading ? (
            <p className="text-sm text-muted-foreground">Chargement…</p>
          ) : leaveRequests.length === 0 ? (
            <p className="text-sm text-muted-foreground">Aucune demande en attente.</p>
          ) : (
            <ul className="space-y-2">
              {leaveRequests.map((request) => (
                <li key={request.id} className="rounded-md border p-2 text-sm">
                  <p className="font-medium">{request.userName} · #{request.channelName}</p>
                  <p className="text-xs text-muted-foreground">
                    Demande du {new Date(request.createdAt).toLocaleString('fr-CH')}
                  </p>
                  <div className="mt-2 flex gap-2">
                    <button
                      type="button"
                      disabled={decidingLeave !== null}
                      onClick={() => void decideLeave(request.id, true)}
                      className="min-h-11 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground disabled:opacity-50"
                    >
                      Retirer l’agent
                    </button>
                    <button
                      type="button"
                      disabled={decidingLeave !== null}
                      onClick={() => void decideLeave(request.id, false)}
                      className="min-h-11 rounded-md border px-3 text-xs font-medium disabled:opacity-50"
                    >
                      Refuser
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </ChatDialog>
      )}

      {archiveTarget && (
        <ChatDialog
          title="Supprimer ce canal pour tout le monde ?"
          description="Le canal sera archivé : il disparaîtra de la liste de tous ses membres. Son historique reste conservé et lisible. Aucun message n’est supprimé et un administrateur peut restaurer le canal."
          error={modalError?.scope === 'archive' ? modalError.message : null}
          onClose={() => setArchiveTarget(null)}
        >
          <p className="mb-4 text-sm">
            Canal : <span className="font-medium">#{archiveTarget.name}</span>
          </p>
          <p className="mb-4 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
            Cette action concerne tous les membres. Pour un simple rangement personnel, utilisez
            « Supprimer de ma liste ».
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setArchiveTarget(null)}
              className={`min-h-11 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground ${FOCUS_RING}`}
            >
              Annuler
            </button>
            <button
              type="button"
              disabled={busyAction}
              onClick={() => void archiveChannel()}
              className={`min-h-11 rounded-md bg-destructive px-3 text-sm font-medium text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50 ${FOCUS_RING}`}
            >
              Archiver le canal
            </button>
          </div>
        </ChatDialog>
      )}

      {/* Dialogues — Modifier un message (auteur uniquement) */}
      {editTarget && (
        <ChatDialog
          title="Modifier le message"
          description="Le message portera la mention « modifié ». Seul son auteur peut le réécrire."
          error={modalError?.scope === 'edit' ? modalError.message : null}
          onClose={() => setEditTarget(null)}
        >
          <form onSubmit={(event) => void saveEdit(event)} className="space-y-4">
            <textarea
              value={editBody}
              onChange={(event) => setEditBody(event.target.value)}
              maxLength={2000}
              rows={5}
              aria-label="Nouveau texte du message"
              className="w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <p className="text-right text-[11px] text-muted-foreground">{editBody.length} / 2000</p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditTarget(null)}
                className={`min-h-11 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground ${FOCUS_RING}`}
              >
                Annuler
              </button>
              <button
                type="submit"
                disabled={busyMessageId !== null || editBody.trim().length === 0}
                className={`min-h-11 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 ${FOCUS_RING}`}
              >
                Enregistrer
              </button>
            </div>
          </form>
        </ChatDialog>
      )}

      {/* Dialogues — Supprimer un message (tombstone) */}
      {deleteTarget && (
        <ChatDialog
          title="Supprimer ce message ?"
          description="Le message restera visible sous la forme « Message supprimé ». Son contenu ne sera plus affiché, mais l'action est auditée."
          error={modalError?.scope === 'delete' ? modalError.message : null}
          onClose={() => setDeleteTarget(null)}
        >
          <p className="mb-4 whitespace-pre-wrap rounded-md bg-muted px-3 py-2 text-sm">
            {deleteTarget.body}
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setDeleteTarget(null)}
              className={`min-h-11 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground ${FOCUS_RING}`}
            >
              Annuler
            </button>
            <button
              type="button"
              disabled={busyMessageId !== null}
              onClick={() => void deleteMessage()}
              className={`min-h-11 rounded-md bg-destructive px-3 text-sm font-medium text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50 ${FOCUS_RING}`}
            >
              Supprimer
            </button>
          </div>
        </ChatDialog>
      )}

      {/* Dialogues — Signaler un message (Lot 4b) */}
      {reportTarget && (
        <ChatDialog
          title="Signaler ce message"
          description="Le message sera transmis à la modération. Son contenu n’est jamais recopié dans le signalement."
          error={modalError?.scope === 'report' ? modalError.message : null}
          onClose={() => setReportTarget(null)}
        >
          <form onSubmit={(event) => void submitReport(event)} className="space-y-4">
            <div>
              <label htmlFor="report-reason" className="mb-1 block text-xs font-medium">
                Motif
              </label>
              <select
                id="report-reason"
                value={reportReason}
                onChange={(event) => setReportReason(event.target.value as ChatReportReason)}
                className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="spam">Spam</option>
                <option value="harassment">Harcèlement</option>
                <option value="offensive">Contenu offensant</option>
                <option value="other">Autre</option>
              </select>
            </div>
            <div>
              <label htmlFor="report-note" className="mb-1 block text-xs font-medium">
                Note (facultatif)
              </label>
              <textarea
                id="report-note"
                value={reportNote}
                onChange={(event) => setReportNote(event.target.value)}
                maxLength={500}
                rows={4}
                aria-describedby="report-note-counter"
                placeholder="Précisez le problème si utile."
                className="w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <p
                id="report-note-counter"
                className="mt-1 text-right text-[11px] text-muted-foreground"
              >
                {reportNote.length} / 500
              </p>
            </div>
            <p className="text-xs text-muted-foreground">
              La note est réservée aux modérateurs. Le corps du message n’est pas joint au
              signalement.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setReportTarget(null)}
                className={`min-h-11 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground ${FOCUS_RING}`}
              >
                Annuler
              </button>
              <button
                type="submit"
                disabled={reportBusy}
                className={`min-h-11 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 ${FOCUS_RING}`}
              >
                {reportBusy ? 'Envoi…' : 'Envoyer le signalement'}
              </button>
            </div>
          </form>
        </ChatDialog>
      )}

      {/* Dialogues — Transférer un message (Lot 4c) */}
      {(forwardTarget || forwardSuccess) && (
        <ChatDialog
          title={forwardSuccess ? 'Message transféré' : 'Transférer ce message'}
          description={
            forwardSuccess
              ? 'Les copies sont disponibles dans les canaux suivants.'
              : 'Choisissez de 1 à 5 canaux. Seul le texte est copié : les pièces jointes ne sont pas transférées.'
          }
          error={modalError?.scope === 'forward' ? modalError.message : null}
          onClose={() => {
            setForwardTarget(null);
            setForwardSuccess(null);
          }}
        >
          {forwardSuccess ? (
            <div className="space-y-3">
              <p role="status" className="text-sm">
                Message transféré dans {forwardSuccess.length} canal
                {forwardSuccess.length > 1 ? 'x' : ''}.
              </p>
              <ul aria-label="Canaux destinataires" className="space-y-1">
                {forwardSuccess.map((channel) => (
                  <li key={channel.id}>
                    <button
                      type="button"
                      onClick={() => {
                        selectChannel(channel.id);
                        setForwardSuccess(null);
                      }}
                      className={`flex min-h-11 w-full items-center gap-2 rounded-md border border-input px-3 text-left text-sm hover:bg-accent hover:text-accent-foreground ${FOCUS_RING}`}
                    >
                      <Hash className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">
                        {channel.kind === 'direct'
                          ? directPeerName(channel, currentUserId)
                          : channel.name}
                      </span>
                      <span className="text-[11px] text-muted-foreground">
                        {(KIND_META[channel.kind] ?? KIND_META.general).label}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setForwardSuccess(null)}
                  className={`min-h-11 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground ${FOCUS_RING}`}
                >
                  Fermer
                </button>
              </div>
            </div>
          ) : forwardTarget ? (
            <form onSubmit={(event) => void submitForward(event)} className="space-y-4">
              <p className="text-sm">
                Message de{' '}
                <span className="font-medium">
                  {forwardTarget.authorName?.trim() || 'auteur supprimé'}
                </span>
                . Le texte sera recopié sans mention ni fil.
              </p>
              {(forwardTarget.attachments ?? []).length > 0 && (
                <p className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                  Attention : les pièces jointes ne sont pas transférées.
                </p>
              )}
              <div>
                <label htmlFor="forward-search" className="mb-1 block text-xs font-medium">
                  Rechercher un canal
                </label>
                <input
                  id="forward-search"
                  type="search"
                  value={forwardSearch}
                  onChange={(event) => setForwardSearch(event.target.value)}
                  placeholder="Nom du canal ou de la personne"
                  className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
              <div>
                <p className="mb-1 text-xs font-medium" id="forward-channel-list-label">
                  Canaux de destination
                </p>
                {forwardCandidates.length === 0 ? (
                  <p className="rounded-md border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
                    Aucun canal accessible ne correspond à cette recherche.
                  </p>
                ) : (
                  <ul
                    aria-labelledby="forward-channel-list-label"
                    className="max-h-64 space-y-1 overflow-y-auto rounded-md border p-1"
                  >
                    {forwardCandidates.map(({ channel, label }) => {
                      const checked = forwardSelection.has(channel.id);
                      const atLimit = !checked && forwardSelection.size >= FORWARD_MAX_TARGETS;
                      return (
                        <li key={channel.id}>
                          <label
                            className={cn(
                              'flex min-h-10 cursor-pointer items-center gap-2 rounded px-2 text-sm',
                              atLimit
                                ? 'cursor-not-allowed opacity-50'
                                : 'hover:bg-accent hover:text-accent-foreground',
                            )}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={atLimit}
                              onChange={() => toggleForwardChannel(channel.id)}
                              data-forward-channel={channel.id}
                              className="h-4 w-4 shrink-0"
                            />
                            <span className="min-w-0 flex-1 truncate">{label}</span>
                            <span className="shrink-0 text-[11px] text-muted-foreground">
                              {(KIND_META[channel.kind] ?? KIND_META.general).label}
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
              <p className="text-right text-[11px] text-muted-foreground">
                {forwardSelection.size} / {FORWARD_MAX_TARGETS} canaux sélectionnés
              </p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setForwardTarget(null)}
                  className={`min-h-11 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground ${FOCUS_RING}`}
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  disabled={forwardBusy || forwardSelection.size === 0}
                  className={`min-h-11 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 ${FOCUS_RING}`}
                >
                  {forwardBusy ? 'Transfert…' : 'Transférer'}
                </button>
              </div>
            </form>
          ) : null}
        </ChatDialog>
      )}

      {/* Dialogues — Membres d'un canal custom */}
      {membersTarget && (
        <ChatDialog
          title="Membres du canal"
          description="Les administrateurs accèdent toujours au canal. Les agents ne voient que les personnes cochées."
          error={modalError?.scope === 'members' ? modalError.message : null}
          onClose={() => setMembersTarget(null)}
        >
          <form onSubmit={(event) => void saveMembers(event)} className="space-y-4">
            <p className="text-sm">
              Canal : <span className="font-medium">#{membersTarget.name}</span>
            </p>
            {peopleLoading ? (
              <div className="space-y-2" aria-busy="true">
                {[0, 1, 2].map((index) => (
                  <div key={index} className="h-10 animate-pulse rounded-lg bg-muted" />
                ))}
              </div>
            ) : people.length === 0 && modalError?.scope !== 'members' ? (
              <p className="text-sm text-muted-foreground">Aucun membre actif disponible.</p>
            ) : (
              <ul className="max-h-64 space-y-1 overflow-y-auto rounded-lg border p-1">
                {people.map((person) => (
                  <li key={person.id}>
                    <label className="flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5 text-sm hover:bg-muted">
                      <input
                        type="checkbox"
                        checked={membersSelection.has(person.id)}
                        onChange={() => toggleMember(person.id)}
                        className="h-4 w-4 rounded border-input"
                      />
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
                        {initials(person.name)}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{person.name}</span>
                      <span className="shrink-0 text-[11px] uppercase tracking-wide text-muted-foreground">
                        {roleLabel(person.role)}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setMembersTarget(null)}
                className={`min-h-11 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground ${FOCUS_RING}`}
              >
                Annuler
              </button>
              <button
                type="submit"
                disabled={busyAction}
                className={`min-h-11 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 ${FOCUS_RING}`}
              >
                Enregistrer les membres
              </button>
            </div>
          </form>
        </ChatDialog>
      )}

      {/* Dialogues — Restaurer un canal custom archivé */}
      {archivedOpen && (
        <ChatDialog
          title="Canaux archivés"
          description="Un canal restauré réapparaît dans la navigation de ses membres. Son historique est intact."
          error={modalError?.scope === 'archived' ? modalError.message : null}
          onClose={() => setArchivedOpen(false)}
        >
          {archivedLoading ? (
            <div className="space-y-2" aria-busy="true">
              {[0, 1, 2].map((index) => (
                <div key={index} className="h-12 animate-pulse rounded-lg bg-muted" />
              ))}
            </div>
          ) : archivedChannels.length === 0 && modalError?.scope !== 'archived' ? (
            <p className="text-sm text-muted-foreground">Aucun canal archivé.</p>
          ) : (
            <ul className="space-y-1">
              {archivedChannels.map((channel) => (
                <li
                  key={channel.id}
                  className="flex items-center gap-3 rounded-lg border px-3 py-2 text-sm"
                >
                  <Hash className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate font-medium">{channel.name}</span>
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void restoreChannel(channel)}
                    className={`min-h-11 shrink-0 rounded-md border border-input px-2 text-xs font-medium hover:bg-accent hover:text-accent-foreground disabled:opacity-50 ${FOCUS_RING}`}
                  >
                    Restaurer
                  </button>
                </li>
              ))}
            </ul>
          )}
        </ChatDialog>
      )}

      {/* Dialogues — Informations admin des fils directs (jamais de contenu) */}
      {adminDirectsOpen && (
        <ChatDialog
          title="Informations sur les messages directs"
          description="Participants, volume et dernière activité. Le contenu des conversations n'est jamais exposé ici."
          error={modalError?.scope === 'admin-directs' ? modalError.message : null}
          onClose={() => setAdminDirectsOpen(false)}
        >
          {adminDirectsLoading ? (
            <div className="space-y-2" aria-busy="true">
              {[0, 1, 2].map((index) => (
                <div key={index} className="h-12 animate-pulse rounded-lg bg-muted" />
              ))}
            </div>
          ) : adminDirects.length === 0 && modalError?.scope !== 'admin-directs' ? (
            <p className="text-sm text-muted-foreground">Aucun message direct pour le moment.</p>
          ) : (
            <ul className="divide-y rounded-lg border">
              {adminDirects.map((direct) => (
                <li key={direct.channelId} className="px-3 py-2.5 text-sm">
                  <p className="font-medium">
                    {direct.participants.map((participant) => participant.name).join(' · ') ||
                      'Participants indisponibles'}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {direct.messageCount} message{direct.messageCount > 1 ? 's' : ''} ·{' '}
                    {formatDateTime(direct.lastMessageAt)}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </ChatDialog>
      )}

      <ChatSearchPanel
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onSelect={handleSearchSelect}
        channels={channels.map((channel) => ({
          id: channel.id,
          name: channel.name,
          kind: channel.kind,
          isArchived: channel.isArchived,
        }))}
        currentUser={
          user && typeof user.id === 'number' && user.name
            ? { id: user.id, name: user.name }
            : null
        }
      />
    </div>
  );
}
