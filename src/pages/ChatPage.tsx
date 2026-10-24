import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Hash,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  Shield,
  Users,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { MessageComposer } from '../components/chat/MessageComposer';
import { MessageList } from '../components/chat/MessageList';
import { chatBadgeLabel } from '../components/chat/mentions';
import { useChat } from '../hooks/useChat';
import { useAuth } from '../lib/auth';
import {
  api,
  type ChatAdminDirectMetadata,
  type ChatChannel,
  type ChatChannelRef,
  type ChatMessage,
  type ChatPerson,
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

const dateTimeFormatter = new Intl.DateTimeFormat('fr-FR', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function formatDateTime(value: string | null): string {
  if (!value) return 'Aucune activité';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Aucune activité' : dateTimeFormatter.format(date);
}

interface DialogProps {
  title: string;
  description?: string;
  onClose: () => void;
  children: React.ReactNode;
}

function Dialog({ title, description, onClose, children }: DialogProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="flex max-h-[85dvh] w-full max-w-md flex-col overflow-hidden rounded-xl border bg-card shadow-xl"
      >
        <div className="flex items-start gap-3 border-b px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold">{title}</h2>
            {description && <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fermer"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
      </div>
    </div>
  );
}

export function ChatPage() {
  const { user, role } = useAuth();
  const isAdmin = role === 'admin';
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedId = parseChannelId(searchParams.get('channel'));
  // Le canal sélectionné est résolu APRÈS réception de la liste : un id présent
  // dans l'URL mais hors périmètre ne doit pas déclencher une requête de
  // messages avant qu'on sache qu'il est autorisé.
  const [activeChannelId, setActiveChannelId] = useState<number | null>(null);
  // Mobile uniquement : la liste et le fil ne sont jamais affichés ensemble.
  const [mobileView, setMobileView] = useState<'list' | 'thread'>(requestedId ? 'thread' : 'list');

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
    loadOlder,
    refresh,
    clearError,
  } = useChat(activeChannelId);

  const [actionError, setActionError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);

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

  // Paramètre absent, invalide, ou canal d'une autre équipe : on sélectionne le
  // premier canal autorisé et on réécrit l'URL pour qu'un rechargement tombe au
  // même endroit. `replace` évite d'empiler l'historique.
  useEffect(() => {
    if (loadingChannels || channels.length === 0) return;
    const nextId =
      requestedId && channels.some((channel) => channel.id === requestedId)
        ? requestedId
        : channels[0].id;
    setActiveChannelId(nextId);
    if (requestedId === nextId) return;
    const next = new URLSearchParams(searchParams);
    next.set('channel', String(nextId));
    setSearchParams(next, { replace: true });
  }, [channels, loadingChannels, requestedId, searchParams, setSearchParams]);

  const selectChannel = (channelId: number) => {
    setActiveChannelId(channelId);
    setMobileView('thread');
    const next = new URLSearchParams(searchParams);
    next.set('channel', String(channelId));
    setSearchParams(next);
  };

  const loadPeople = useCallback(async () => {
    setPeopleLoading(true);
    try {
      const result = await api.chat.people();
      setPeople(result.people || []);
      setActionError(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Chargement des destinataires impossible');
    } finally {
      setPeopleLoading(false);
    }
  }, []);

  const openNewDirect = () => {
    setNewDirectOpen(true);
    void loadPeople();
  };

  const openNewChannel = () => {
    setNewChannelName('');
    setNewChannelMembers(new Set());
    setNewChannelOpen(true);
    void loadPeople();
  };

  const openRename = (channel: ChatChannel) => {
    setRenameTarget(channel);
    setRenameName(channel.name);
  };

  const openEdit = (message: ChatMessage) => {
    setEditTarget(message);
    setEditBody(message.body);
  };

  const openMembers = (channel: ChatChannel) => {
    setMembersTarget(channel);
    setMembersSelection(new Set(channel.members.map((member) => member.id)));
    setActionError(null);
    if (people.length === 0) void loadPeople();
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
    setActionError(null);
    try {
      await api.chat.editMessage(editTarget.id, body);
      setEditTarget(null);
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Modification impossible');
    } finally {
      setBusyMessageId(null);
    }
  };

  const deleteMessage = async () => {
    if (!deleteTarget || busyMessageId !== null) return;
    setBusyMessageId(deleteTarget.id);
    setActionError(null);
    try {
      await api.chat.deleteMessage(deleteTarget.id);
      setDeleteTarget(null);
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Suppression impossible');
    } finally {
      setBusyMessageId(null);
    }
  };

  const saveMembers = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!membersTarget || busyAction) return;
    setBusyAction(true);
    setActionError(null);
    try {
      await api.chat.admin.setChannelMembers(membersTarget.id, [...membersSelection]);
      await refresh();
      setMembersTarget(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Mise à jour des membres impossible');
    } finally {
      setBusyAction(false);
    }
  };

  const openAdminDirects = () => {
    setAdminDirectsOpen(true);
    setAdminDirectsLoading(true);
    void api.chat.admin
      .directs()
      .then((result) => {
        setAdminDirects(result.directs || []);
        setActionError(null);
      })
      .catch((err) => {
        setActionError(err instanceof Error ? err.message : 'Chargement des métadonnées impossible');
      })
      .finally(() => setAdminDirectsLoading(false));
  };

  const openArchived = () => {
    setArchivedOpen(true);
    setArchivedLoading(true);
    void api.chat.admin
      .archivedChannels()
      .then((result) => {
        setArchivedChannels(result.channels || []);
        setActionError(null);
      })
      .catch((err) => {
        setActionError(err instanceof Error ? err.message : 'Chargement des canaux archivés impossible');
      })
      .finally(() => setArchivedLoading(false));
  };

  const restoreChannel = async (channel: ChatChannelRef) => {
    setBusyAction(true);
    setActionError(null);
    try {
      await api.chat.admin.updateChannel(channel.id, { archived: false });
      setArchivedChannels((current) => current.filter((item) => item.id !== channel.id));
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Restauration impossible');
    } finally {
      setBusyAction(false);
    }
  };

  const startDirect = async (person: ChatPerson) => {
    setBusyAction(true);
    setActionError(null);
    try {
      const result = await api.chat.direct(person.id);
      await refresh();
      setNewDirectOpen(false);
      selectChannel(result.channel.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Ouverture de la conversation impossible');
    } finally {
      setBusyAction(false);
    }
  };

  const createChannel = async (event: React.FormEvent) => {
    event.preventDefault();
    const name = newChannelName.trim();
    if (!name || busyAction) return;
    setBusyAction(true);
    setActionError(null);
    try {
      const result = await api.chat.admin.createChannel({
        name,
        memberIds: [...newChannelMembers],
      });
      await refresh();
      setNewChannelOpen(false);
      selectChannel(result.channel.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Création du canal impossible');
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
    setActionError(null);
    try {
      await api.chat.admin.updateChannel(renameTarget.id, { name });
      await refresh();
      setRenameTarget(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Renommage impossible');
    } finally {
      setBusyAction(false);
    }
  };

  const archiveChannel = async () => {
    if (!archiveTarget || busyAction) return;
    setBusyAction(true);
    setActionError(null);
    try {
      await api.chat.admin.updateChannel(archiveTarget.id, { archived: true });
      await refresh();
      setArchiveTarget(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Archivage impossible');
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

  const channelSection = useMemo(
    () => channels.filter((channel) => channel.kind !== 'direct'),
    [channels],
  );
  const directSection = useMemo(
    () =>
      channels
        .filter((channel) => channel.kind === 'direct')
        .sort((a, b) => {
          const aDate = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
          const bDate = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
          return bDate - aDate;
        }),
    [channels],
  );
  const unreadChannels = useMemo(
    () => channelSection.reduce((sum, channel) => sum + (Number(channel.unread) || 0), 0),
    [channelSection],
  );
  const unreadDirects = useMemo(
    () => directSection.reduce((sum, channel) => sum + (Number(channel.unread) || 0), 0),
    [directSection],
  );

  const currentUserId = user?.id ?? null;
  const activeIsDirect = activeChannel?.kind === 'direct';
  const activeDisplayName = activeChannel
    ? activeIsDirect
      ? directPeerName(activeChannel, currentUserId)
      : activeChannel.name
    : '';
  const kindMeta = activeChannel ? KIND_META[activeChannel.kind] ?? KIND_META.general : null;
  const ChannelIcon = kindMeta?.icon ?? Hash;
  const members = useMemo(() => activeChannel?.members ?? [], [activeChannel]);
  const visibleError = actionError ?? error;

  const clearErrors = () => {
    setActionError(null);
    clearError();
  };

  const renderChannelItem = (channel: ChatChannel, direct: boolean) => {
    const active = channel.id === activeChannelId;
    const meta = KIND_META[channel.kind] ?? KIND_META.general;
    const Icon = meta.icon;
    const label = direct ? directPeerName(channel, currentUserId) : channel.name;
    return (
      <li key={channel.id}>
        <button
          type="button"
          onClick={() => selectChannel(channel.id)}
          aria-current={active ? 'page' : undefined}
          aria-label={`${label}${channel.unread > 0 ? `, ${channel.unread} non lu${channel.unread > 1 ? 's' : ''}` : ''}`}
          className={cn(
            'group flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left transition-colors',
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
              {channel.unread > 0 && (
                <span
                  className="ml-auto rounded-full bg-destructive px-2 py-0.5 text-[11px] font-semibold tabular-nums text-destructive-foreground"
                  aria-hidden="true"
                >
                  {chatBadgeLabel(channel.unread)}
                </span>
              )}
            </span>
            <span className="mt-0.5 flex items-center gap-2 text-[11px] text-muted-foreground">
              <span className="uppercase tracking-wide">{direct ? 'Direct' : meta.label}</span>
              {channel.lastMessagePreview && <span className="truncate">{channel.lastMessagePreview}</span>}
            </span>
          </span>
        </button>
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
              <h2 className="text-sm font-semibold tracking-tight">Messagerie</h2>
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
                className="inline-flex h-8 items-center gap-1 rounded-md border border-input bg-background px-2 text-[11px] font-medium transition-colors hover:bg-accent hover:text-accent-foreground"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                Message
              </button>
              {isAdmin && (
                <button
                  type="button"
                  onClick={openNewChannel}
                  aria-label="Nouveau canal"
                  title="Nouveau canal"
                  className="inline-flex h-8 items-center gap-1 rounded-md border border-input bg-background px-2 text-[11px] font-medium transition-colors hover:bg-accent hover:text-accent-foreground"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  Canal
                </button>
              )}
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
            </>
          )}
        </div>

        <div className="border-t px-3 py-2">
          {isAdmin && (
            <div className="mb-2 space-y-1">
              <button
                type="button"
                onClick={openAdminDirects}
                className="w-full rounded-md border border-input px-2 py-1.5 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
              >
                Métadonnées des messages directs
              </button>
              <button
                type="button"
                onClick={openArchived}
                className="w-full rounded-md border border-input px-2 py-1.5 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
              >
                Canaux archivés
              </button>
            </div>
          )}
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
          'min-w-0 flex-1 flex-col',
          mobileView === 'list' ? 'hidden md:flex' : 'flex',
        )}
        aria-label="Conversation"
      >
        <div className="flex items-center gap-3 border-b px-4 py-3">
          <button
            type="button"
            onClick={() => setMobileView('list')}
            aria-label="Revenir à la liste des conversations"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground md:hidden"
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
              {isAdmin && activeChannel.kind === 'custom' && (
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => openMembers(activeChannel)}
                    aria-label="Gérer les membres du canal"
                    title="Membres"
                    className="flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
                  >
                    <Users className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => openRename(activeChannel)}
                    aria-label="Renommer le canal"
                    title="Renommer"
                    className="flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
                  >
                    <Pencil className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setArchiveTarget(activeChannel)}
                    aria-label="Archiver le canal"
                    title="Archiver — l’historique reste lisible"
                    className="flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
                  >
                    <Archive className="h-4 w-4" />
                  </button>
                </div>
              )}
              <button
                type="button"
                onClick={() => void refresh()}
                aria-label="Actualiser la conversation"
                title="Actualiser"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
              >
                <RefreshCw className={cn('h-4 w-4', (loadingMessages || loadingChannels) && 'animate-spin')} />
              </button>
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
              className="shrink-0 rounded px-2 py-1 font-medium underline-offset-2 hover:underline"
            >
              Réessayer
            </button>
            <button
              type="button"
              onClick={clearErrors}
              aria-label="Masquer l'erreur"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded hover:bg-destructive/10"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {activeChannel ? (
          <>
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
              onDelete={setDeleteTarget}
            />

            <MessageComposer
              // La clé remet le composeur à zéro quand on change de canal : un
              // brouillon destiné à #équipe ne doit pas partir dans #général.
              key={activeChannelId ?? 'none'}
              members={members}
              channelName={activeDisplayName}
              sending={sending}
              disabled={!activeChannel || activeChannel.isArchived}
              onSend={sendMessage}
            />
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <MessageSquare className="h-9 w-9 text-muted-foreground/60" aria-hidden="true" />
            <p className="font-medium">Aucune conversation sélectionnée</p>
            <p className="max-w-md text-sm text-muted-foreground">
              Le canal général est créé automatiquement. Contactez un administrateur si vous pensez
              qu'un canal devrait être visible.
            </p>
          </div>
        )}
      </section>

      {/* Dialogues — Nouveau message direct */}
      {newDirectOpen && (
        <Dialog
          title="Nouveau message"
          description="Choisissez une personne. La conversation restera privée entre vous deux."
          onClose={() => setNewDirectOpen(false)}
        >
          {peopleLoading ? (
            <div className="space-y-2" aria-busy="true">
              {[0, 1, 2].map((index) => (
                <div key={index} className="h-12 animate-pulse rounded-lg bg-muted" />
              ))}
            </div>
          ) : people.length === 0 ? (
            <p className="text-sm text-muted-foreground">Aucun destinataire actif disponible.</p>
          ) : (
            <ul className="space-y-1">
              {people.map((person) => (
                <li key={person.id}>
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void startDirect(person)}
                    className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left text-sm transition-colors hover:bg-muted disabled:opacity-60"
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
        </Dialog>
      )}

      {/* Dialogues — Nouveau canal custom (admin) */}
      {newChannelOpen && (
        <Dialog
          title="Nouveau canal"
          description="Les administrateurs y accèdent toujours ; les agents ne voient que les membres choisis."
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
                autoFocus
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
              ) : people.length === 0 ? (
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
                className="h-9 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground"
              >
                Annuler
              </button>
              <button
                type="submit"
                disabled={busyAction || newChannelName.trim().length === 0}
                className="h-9 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                Créer le canal
              </button>
            </div>
          </form>
        </Dialog>
      )}

      {/* Dialogues — Renommer un canal custom */}
      {renameTarget && (
        <Dialog title="Renommer le canal" onClose={() => setRenameTarget(null)}>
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
                autoFocus
                className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="h-9 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground"
              >
                Annuler
              </button>
              <button
                type="submit"
                disabled={busyAction || renameName.trim().length === 0}
                className="h-9 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                Renommer
              </button>
            </div>
          </form>
        </Dialog>
      )}

      {/* Dialogues — Archiver un canal custom */}
      {archiveTarget && (
        <Dialog
          title="Archiver ce canal ?"
          description="Il disparaîtra de la liste, mais son historique restera lisible par ses membres. Aucun message n'est supprimé."
          onClose={() => setArchiveTarget(null)}
        >
          <p className="mb-4 text-sm">
            Canal : <span className="font-medium">#{archiveTarget.name}</span>
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setArchiveTarget(null)}
              className="h-9 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground"
            >
              Annuler
            </button>
            <button
              type="button"
              disabled={busyAction}
              onClick={() => void archiveChannel()}
              className="h-9 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              Archiver
            </button>
          </div>
        </Dialog>
      )}

      {/* Dialogues — Modifier un message (auteur uniquement) */}
      {editTarget && (
        <Dialog
          title="Modifier le message"
          description="Le message portera la mention « modifié ». Seul son auteur peut le réécrire."
          onClose={() => setEditTarget(null)}
        >
          <form onSubmit={(event) => void saveEdit(event)} className="space-y-4">
            <textarea
              value={editBody}
              onChange={(event) => setEditBody(event.target.value)}
              maxLength={2000}
              rows={5}
              autoFocus
              aria-label="Nouveau texte du message"
              className="w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <p className="text-right text-[11px] text-muted-foreground">{editBody.length} / 2000</p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditTarget(null)}
                className="h-9 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground"
              >
                Annuler
              </button>
              <button
                type="submit"
                disabled={busyMessageId !== null || editBody.trim().length === 0}
                className="h-9 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                Enregistrer
              </button>
            </div>
          </form>
        </Dialog>
      )}

      {/* Dialogues — Supprimer un message (tombstone) */}
      {deleteTarget && (
        <Dialog
          title="Supprimer ce message ?"
          description="Le message restera visible sous la forme « Message supprimé ». Son contenu ne sera plus affiché, mais l'action est auditée."
          onClose={() => setDeleteTarget(null)}
        >
          <p className="mb-4 whitespace-pre-wrap rounded-md bg-muted px-3 py-2 text-sm">
            {deleteTarget.body}
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setDeleteTarget(null)}
              className="h-9 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground"
            >
              Annuler
            </button>
            <button
              type="button"
              disabled={busyMessageId !== null}
              onClick={() => void deleteMessage()}
              className="h-9 rounded-md bg-destructive px-3 text-sm font-medium text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
            >
              Supprimer
            </button>
          </div>
        </Dialog>
      )}

      {/* Dialogues — Membres d'un canal custom */}
      {membersTarget && (
        <Dialog
          title="Membres du canal"
          description="Les administrateurs accèdent toujours au canal. Les agents ne voient que les personnes cochées."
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
            ) : people.length === 0 ? (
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
                className="h-9 rounded-md border border-input px-3 text-sm hover:bg-accent hover:text-accent-foreground"
              >
                Annuler
              </button>
              <button
                type="submit"
                disabled={busyAction}
                className="h-9 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                Enregistrer les membres
              </button>
            </div>
          </form>
        </Dialog>
      )}

      {/* Dialogues — Restaurer un canal custom archivé */}
      {archivedOpen && (
        <Dialog
          title="Canaux archivés"
          description="Un canal restauré réapparaît dans la navigation de ses membres. Son historique est intact."
          onClose={() => setArchivedOpen(false)}
        >
          {archivedLoading ? (
            <div className="space-y-2" aria-busy="true">
              {[0, 1, 2].map((index) => (
                <div key={index} className="h-12 animate-pulse rounded-lg bg-muted" />
              ))}
            </div>
          ) : archivedChannels.length === 0 ? (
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
                    className="shrink-0 rounded-md border border-input px-2 py-1 text-xs font-medium hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
                  >
                    Restaurer
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Dialog>
      )}

      {/* Dialogues — Métadonnées admin des fils directs (jamais de contenu) */}
      {adminDirectsOpen && (
        <Dialog
          title="Messages directs — métadonnées"
          description="Participants, volume et dernière activité. Le contenu des conversations n'est jamais exposé ici."
          onClose={() => setAdminDirectsOpen(false)}
        >
          {adminDirectsLoading ? (
            <div className="space-y-2" aria-busy="true">
              {[0, 1, 2].map((index) => (
                <div key={index} className="h-12 animate-pulse rounded-lg bg-muted" />
              ))}
            </div>
          ) : adminDirects.length === 0 ? (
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
        </Dialog>
      )}
    </div>
  );
}
