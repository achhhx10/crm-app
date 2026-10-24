import React from 'react';
import { Hash, MessageSquare, Shield, Users } from 'lucide-react';
import { cn } from '../../lib/utils';
import type { ChatChannel } from '../../lib/api';
import { chatBadgeLabel } from './mentions';

/**
 * Liste des canaux accessibles.
 *
 * Le tri est fait par le serveur (général, équipes, admin) : l'interface ne le
 * réordonne pas, sinon un canal d'équipe pourrait passer devant le général
 * selon la locale du navigateur.
 */

const KIND_META: Record<ChatChannel['kind'], { label: string; icon: React.ComponentType<{ className?: string }> }> = {
  general: { label: 'Tous', icon: MessageSquare },
  team: { label: 'Équipe', icon: Users },
  admin: { label: 'Admin', icon: Shield },
  custom: { label: 'Travail', icon: Hash },
  direct: { label: 'Direct', icon: MessageSquare },
};

interface ChannelListProps {
  channels: ChatChannel[];
  activeId: number | null;
  loading: boolean;
  onSelect: (channelId: number) => void;
}

export function ChannelList({ channels, activeId, loading, onSelect }: ChannelListProps) {
  if (loading && channels.length === 0) {
    return (
      <div className="space-y-2 p-3" aria-busy="true" aria-label="Chargement des canaux">
        {[0, 1, 2].map((index) => (
          <div key={index} className="h-14 animate-pulse rounded-lg bg-muted" />
        ))}
      </div>
    );
  }

  if (channels.length === 0) {
    return (
      <p className="px-4 py-6 text-sm text-muted-foreground">
        Aucun canal accessible pour le moment.
      </p>
    );
  }

  return (
    <nav aria-label="Canaux du chat" className="min-h-0 flex-1 overflow-y-auto p-2">
      <ul className="space-y-1">
        {channels.map((channel) => {
          const meta = KIND_META[channel.kind] ?? KIND_META.general;
          const Icon = meta.icon;
          const active = channel.id === activeId;
          return (
            <li key={channel.id}>
              <button
                type="button"
                onClick={() => onSelect(channel.id)}
                aria-current={active ? 'page' : undefined}
                aria-label={`${channel.name}${channel.unread > 0 ? `, ${channel.unread} non lu${channel.unread > 1 ? 's' : ''}` : ''}`}
                className={cn(
                  'group flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left transition-colors',
                  active
                    ? 'bg-primary/10 text-foreground'
                    : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground',
                )}
              >
                <span
                  className={cn(
                    'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg',
                    active ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground',
                  )}
                  aria-hidden="true"
                >
                  <Icon className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="flex min-w-0 items-center gap-1 truncate text-sm font-medium">
                      <Hash className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden="true" />
                      <span className="truncate">{channel.name}</span>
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
                    <span className="uppercase tracking-wide">{meta.label}</span>
                    {channel.lastMessagePreview && (
                      <span className="truncate">{channel.lastMessagePreview}</span>
                    )}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
