import React, { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  Hash,
  MessageSquare,
  RefreshCw,
  Shield,
  Users,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { ChannelList } from '../components/chat/ChannelList';
import { MessageComposer } from '../components/chat/MessageComposer';
import { MessageList } from '../components/chat/MessageList';
import { chatBadgeLabel } from '../components/chat/mentions';
import { useChat } from '../hooks/useChat';
import { useAuth } from '../lib/auth';
import type { ChatChannel } from '../lib/api';
import { cn } from '../lib/utils';

/**
 * Chat interne (P2.1).
 *
 * Le canal actif vient de l'URL (`/chat?channel=<id>`), pas d'un état local :
 * un lien de notification de mention ouvre donc exactement le bon canal, et un
 * rechargement ne perd pas la conversation. Si le paramètre est absent ou hors
 * périmètre, la page bascule sur le premier canal autorisé et réécrit l'URL.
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
};

function parseChannelId(value: string | null): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function ChatPage() {
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedId = parseChannelId(searchParams.get('channel'));
  // Le canal sélectionné est résolu APRÈS réception de la liste : un id présent
  // dans l'URL mais hors périmètre ne doit pas déclencher une requête de
  // messages avant qu'on sache qu'il est autorisé.
  const [activeChannelId, setActiveChannelId] = useState<number | null>(null);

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
    const next = new URLSearchParams(searchParams);
    next.set('channel', String(channelId));
    setSearchParams(next);
  };

  const kindMeta = activeChannel ? KIND_META[activeChannel.kind] ?? KIND_META.general : null;
  const ChannelIcon = kindMeta?.icon ?? Hash;

  const members = useMemo(() => activeChannel?.members ?? [], [activeChannel]);
  const unreadInOtherChannels = useMemo(
    () => channels.reduce((sum, channel) => sum + (channel.id === activeChannelId ? 0 : channel.unread), 0),
    [channels, activeChannelId],
  );

  if (loadingChannels && channels.length === 0) {
    return (
      <div className="flex h-[calc(100dvh-7rem)] items-center justify-center rounded-xl border bg-card">
        <div className="flex items-center gap-2 text-sm text-muted-foreground" aria-busy="true">
          <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" />
          Chargement des canaux…
        </div>
      </div>
    );
  }

  if (channels.length === 0) {
    return (
      <div className="flex h-[calc(100dvh-7rem)] flex-col items-center justify-center gap-2 rounded-xl border bg-card px-6 text-center">
        <MessageSquare className="h-9 w-9 text-muted-foreground/60" aria-hidden="true" />
        <p className="font-medium">Aucun canal accessible</p>
        <p className="max-w-md text-sm text-muted-foreground">
          Le canal général est créé automatiquement. Contactez un administrateur si vous pensez
          qu'il devrait être visible.
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-[calc(100dvh-7rem)] min-h-[30rem] overflow-hidden rounded-xl border bg-card shadow-card">
      {/* Rail des canaux — desktop */}
      <aside className="hidden w-72 shrink-0 flex-col border-r bg-muted/20 md:flex">
        <div className="border-b px-4 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold tracking-tight">Canaux</h2>
            {unreadInOtherChannels > 0 && (
              <span className="rounded-full bg-destructive px-2 py-0.5 text-[11px] font-semibold tabular-nums text-destructive-foreground">
                {chatBadgeLabel(unreadInOtherChannels)}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Coordination interne — aucune donnée client
          </p>
        </div>

        <ChannelList
          channels={channels}
          activeId={activeChannelId}
          loading={loadingChannels}
          onSelect={selectChannel}
        />

        <div
          className="mt-auto flex items-center gap-2 border-t px-3 py-2 text-[11px] text-muted-foreground"
          aria-live="polite"
        >
          {connected ? (
            <Wifi className="h-3.5 w-3.5 text-success" aria-hidden="true" />
          ) : (
            <WifiOff className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>{connected ? 'Temps réel actif' : 'Actualisation périodique'}</span>
        </div>
      </aside>

      {/* Conversation */}
      <section className="flex min-w-0 flex-1 flex-col" aria-label="Conversation">
        <div className="flex items-center gap-3 border-b px-4 py-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <ChannelIcon className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="flex min-w-0 items-center gap-1 text-sm font-semibold">
              <Hash className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden="true" />
              <span className="truncate">{activeChannel?.name ?? 'Canal'}</span>
            </h2>
            <p className="truncate text-[11px] text-muted-foreground">
              {kindMeta?.description ?? 'Choisissez un canal'}
              {activeChannel ? ` · ${activeChannel.members.length} membre${activeChannel.members.length > 1 ? 's' : ''}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void refresh()}
            aria-label="Actualiser la conversation"
            title="Actualiser"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
          >
            <RefreshCw className={cn('h-4 w-4', (loadingMessages || loadingChannels) && 'animate-spin')} />
          </button>
        </div>

        {/* Sélecteur mobile : le rail desktop est masqué sous `md`. */}
        <div className="border-b px-3 py-2 md:hidden">
          <label htmlFor="chat-channel-mobile" className="sr-only">
            Choisir un canal
          </label>
          <select
            id="chat-channel-mobile"
            value={activeChannelId ?? ''}
            onChange={(event) => {
              const id = Number(event.target.value);
              if (Number.isInteger(id) && id > 0) selectChannel(id);
            }}
            className="h-10 w-full rounded-md border border-input bg-background px-2 text-sm"
          >
            {channels.map((channel) => (
              <option key={channel.id} value={channel.id}>
                #{channel.name}
                {channel.unread > 0 ? ` (${channel.unread} non lu${channel.unread > 1 ? 's' : ''})` : ''}
              </option>
            ))}
          </select>
        </div>

        {error && (
          <div
            role="alert"
            className="flex items-center gap-2 border-b bg-destructive/10 px-3 py-2 text-xs text-destructive sm:px-4"
          >
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <p className="min-w-0 flex-1">{error}</p>
            <button
              type="button"
              onClick={() => void refresh()}
              className="shrink-0 rounded px-2 py-1 font-medium underline-offset-2 hover:underline"
            >
              Réessayer
            </button>
            <button
              type="button"
              onClick={clearError}
              aria-label="Masquer l'erreur"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded hover:bg-destructive/10"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        <MessageList
          messages={messages}
          members={members}
          currentUserId={user?.id ?? null}
          channelName={activeChannel?.name ?? ''}
          loading={loadingMessages}
          loadingOlder={loadingOlder}
          hasMore={hasMore}
          onLoadOlder={() => void loadOlder()}
        />

        <MessageComposer
          // La clé remet le composeur à zéro quand on change de canal : un
          // brouillon destiné à #équipe ne doit pas partir dans #général.
          key={activeChannelId ?? 'none'}
          members={members}
          channelName={activeChannel?.name ?? ''}
          sending={sending}
          disabled={!activeChannel}
          onSend={sendMessage}
        />
      </section>
    </div>
  );
}
