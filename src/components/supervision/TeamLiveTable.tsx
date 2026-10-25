import type { ReactNode } from 'react';
import { CalendarClock, ListChecks, PhoneCall, Users } from 'lucide-react';
import type { TeamLiveMember } from '../../lib/api';
import { cn } from '../../lib/utils';
import { Badge } from '../ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import { LiveTimer } from './LiveTimer';

/**
 * Tableau « Équipe en direct ».
 *
 * Desktop : tableau dense, une ligne par commercial.
 * Mobile : cartes empilées, mêmes informations, aucune colonne coupée.
 * Le composant est purement présentationnel — aucune requête, aucun accès au
 * rôle : la page qui le monte est déjà protégée côté serveur ET côté route.
 */

const timeFmt = new Intl.DateTimeFormat('fr-CH', { hour: '2-digit', minute: '2-digit' });
const shortTimeFmt = new Intl.DateTimeFormat('fr-CH', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

const PRESENCE_STYLE: Record<TeamLiveMember['presence']['status'], { label: string; dot: string; text: string }> = {
  online: { label: 'En ligne', dot: 'bg-success', text: 'text-success' },
  pause: { label: 'Pause', dot: 'bg-warning', text: 'text-warning' },
  off: { label: 'Hors ligne', dot: 'bg-muted-foreground/50', text: 'text-muted-foreground' },
};

export function presenceLabel(status: TeamLiveMember['presence']['status']): string {
  return PRESENCE_STYLE[status].label;
}

function PresenceDot({ member }: { member: TeamLiveMember }) {
  const style = PRESENCE_STYLE[member.presence.status];
  return (
    <span className="inline-flex items-center gap-1.5" title={member.presence.note ?? undefined}>
      <span
        className={cn('h-2.5 w-2.5 shrink-0 rounded-full', style.dot, member.presence.stale && 'opacity-40')}
        data-testid={`presence-dot-${member.userId}`}
        aria-hidden="true"
      />
      <span className={cn('text-sm font-medium', style.text)}>{style.label}</span>
      {member.presence.stale && <span className="text-[10px] uppercase tracking-wide text-muted-foreground">estimée</span>}
    </span>
  );
}

/** Prospect affiché dans une cellule « appel en cours », cliquable si la page le permet. */
export interface LiveContactTarget {
  contactId: number;
  contactName: string | null;
}

function CurrentState({
  member,
  renderContact,
}: {
  member: TeamLiveMember;
  renderContact?: (contact: LiveContactTarget) => ReactNode;
}) {
  const call = member.currentCall;
  if (call) {
    const since = call.connectedAt ?? call.startedAt;
    const name = call.contactName ?? 'Prospect inconnu';
    return (
      <div className="space-y-0.5" data-testid={`current-state-${member.userId}`}>
        <div className="flex items-center gap-1.5 text-sm font-medium text-success">
          <PhoneCall className="h-3.5 w-3.5" aria-hidden="true" />
          Appel en cours
          <LiveTimer since={since} />
        </div>
        <p className="text-xs text-muted-foreground">
          {renderContact
            ? renderContact({ contactId: call.contactId, contactName: call.contactName })
            : name}
          {call.campaignName ? ` · ${call.campaignName}` : ''}
        </p>
      </div>
    );
  }

  if (member.presence.status === 'pause') {
    return <span className="text-sm text-warning" data-testid={`current-state-${member.userId}`}>Pause</span>;
  }
  if (member.presence.status === 'online') {
    return <span className="text-sm text-success" data-testid={`current-state-${member.userId}`}>Disponible</span>;
  }
  return <span className="text-sm text-muted-foreground" data-testid={`current-state-${member.userId}`}>Hors ligne</span>;
}

function CurrentQueue({ member }: { member: TeamLiveMember }) {
  const queue = member.currentQueue;
  if (!queue) return <span className="text-sm text-muted-foreground">—</span>;
  return (
    <div className="space-y-0.5" data-testid={`current-queue-${member.userId}`}>
      <p className="text-sm">{queue.contactName ?? `Prospect #${queue.contactId}`}</p>
      <p className="text-xs text-muted-foreground">
        {queue.campaignName ?? 'Sans campagne'} · expire {timeFmt.format(new Date(queue.expiresAt))}
      </p>
    </div>
  );
}

function LastActivity({ member }: { member: TeamLiveMember }) {
  if (!member.lastActivityAt) return <span className="text-xs text-muted-foreground">Aucune activité enregistrée</span>;
  return (
    <span className="text-xs text-muted-foreground">
      dernière action {shortTimeFmt.format(new Date(member.lastActivityAt))}
    </span>
  );
}

function DueFollowUps({ member, className }: { member: TeamLiveMember; className?: string }) {
  if (member.dueFollowUps <= 0) {
    return (
      <span className={cn('text-muted-foreground', className)} data-testid={`due-followups-${member.userId}`}>—</span>
    );
  }
  return (
    <span
      className={cn('inline-flex items-center gap-1 text-destructive', className)}
      data-testid={`due-followups-${member.userId}`}
    >
      <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
      {member.dueFollowUps}
    </span>
  );
}

function conversionLabel(rate: number): string {
  return `${Math.round(Math.max(0, Math.min(1, rate)) * 100)} %`;
}

export interface TeamLiveTableProps {
  members: TeamLiveMember[];
  emptyMessage?: string;
  /**
   * Action de ligne (ex. « Voir en lecture seule »). Le tableau reste
   * présentationnel : il ne décide jamais de la destination ni des droits,
   * il rend simplement ce que la page lui confie.
   */
  renderAction?: (member: TeamLiveMember) => ReactNode;
  /**
   * Rend le prospect de l'appel en cours cliquable. Le composant ne connaît
   * ni le routeur ni les droits : la page fournit le lien.
   */
  renderContact?: (contact: LiveContactTarget) => ReactNode;
}

export function TeamLiveTable({
  members,
  emptyMessage = "Aucun commercial avec le rôle « agent ». Créez-les dans Utilisateurs.",
  renderAction,
  renderContact,
}: TeamLiveTableProps) {
  return (
    <>
      {/* Mobile : une carte par commercial, lisible sans défilement horizontal. */}
      <div className="space-y-3 p-4 md:hidden">
        {members.map((member) => (
          <article key={member.userId} className="rounded-lg border border-border p-3" data-testid={`team-live-card-${member.userId}`}>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate font-medium">{member.name}</p>
                <LastActivity member={member} />
              </div>
              <PresenceDot member={member} />
            </div>
            {member.presence.note && <p className="mt-1 text-xs italic text-muted-foreground">« {member.presence.note} »</p>}
            <div className="mt-3 space-y-2">
              <CurrentState member={member} renderContact={renderContact} />
              <div>
                <p className="text-[10px] uppercase tracking-wide text-muted-foreground">File en cours</p>
                <CurrentQueue member={member} />
              </div>
            </div>
            <dl className="mt-3 grid grid-cols-3 gap-2 border-t border-border pt-2 text-center text-xs">
              <div>
                <dt className="text-muted-foreground">Appels</dt>
                <dd className="font-medium tabular-nums">{member.callsToday}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">RDV</dt>
                <dd className="font-medium tabular-nums">{member.rdvToday}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Conversion</dt>
                <dd className="font-medium tabular-nums" data-testid={`conversion-${member.userId}`}>
                  {conversionLabel(member.conversionRate)}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Relances</dt>
                <dd className="font-medium tabular-nums">
                  <DueFollowUps member={member} />
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Devis</dt>
                <dd className="font-medium tabular-nums">{member.dealsOpen}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">CA mois</dt>
                <dd className="font-medium tabular-nums">{member.revenue.toLocaleString('fr-CH')} EUR</dd>
              </div>
            </dl>
            {renderAction && (
              <div className="mt-3 flex justify-end border-t border-border pt-2">
                {renderAction(member)}
              </div>
            )}
          </article>
        ))}
        {members.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">{emptyMessage}</p>}
      </div>

      {/* Desktop : tableau détaillé. */}
      <Table
        caption="Équipe en direct : présence, file en cours et indicateurs du jour par commercial."
        density="compact"
        containerClassName="hidden md:block"
        className="text-sm"
      >
        <TableHeader className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
          <TableRow>
            <TableHead className="px-6 py-2 font-medium">Commercial</TableHead>
            <TableHead className="px-3 py-2 font-medium">Présence</TableHead>
            <TableHead className="px-3 py-2 font-medium">État actuel</TableHead>
            <TableHead className="px-3 py-2 font-medium">File en cours</TableHead>
            <TableHead className="px-3 py-2 text-right font-medium">Appels</TableHead>
            <TableHead className="px-3 py-2 text-right font-medium">RDV</TableHead>
            <TableHead className="px-3 py-2 text-right font-medium">Conv.</TableHead>
            <TableHead className="px-3 py-2 text-right font-medium">Relances</TableHead>
            <TableHead className="px-3 py-2 text-right font-medium">Devis</TableHead>
            <TableHead className="px-3 py-2 text-right font-medium">Signés (mois)</TableHead>
            <TableHead className="px-6 py-2 text-right font-medium">CA mois</TableHead>
            {renderAction && <TableHead className="px-6 py-2 text-right font-medium">Vue agent</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody className="divide-y">
          {members.map((member) => (
            <TableRow key={member.userId} data-testid={`team-live-row-${member.userId}`}>
              <TableCell className="px-6 py-2.5">
                <span className="font-medium">{member.name}</span>
                <span className="block">
                  <LastActivity member={member} />
                </span>
              </TableCell>
              <TableCell className="px-3 py-2.5">
                <PresenceDot member={member} />
                {member.presence.note && (
                  <span className="block max-w-[180px] truncate text-xs italic text-muted-foreground" title={member.presence.note}>
                    « {member.presence.note} »
                  </span>
                )}
              </TableCell>
              <TableCell className="px-3 py-2.5">
                <CurrentState member={member} renderContact={renderContact} />
              </TableCell>
              <TableCell className="px-3 py-2.5">
                <CurrentQueue member={member} />
              </TableCell>
              <TableCell className="px-3 py-2.5 text-right tabular-nums">{member.callsToday}</TableCell>
              <TableCell className="px-3 py-2.5 text-right tabular-nums">{member.rdvToday}</TableCell>
              <TableCell className="px-3 py-2.5 text-right tabular-nums" data-testid={`conversion-${member.userId}`}>
                {conversionLabel(member.conversionRate)}
              </TableCell>
              <TableCell className="px-3 py-2.5 text-right tabular-nums">
                <DueFollowUps member={member} />
              </TableCell>
              <TableCell className="px-3 py-2.5 text-right tabular-nums">{member.dealsOpen}</TableCell>
              <TableCell className="px-3 py-2.5 text-right tabular-nums">{member.dealsSigned}</TableCell>
              <TableCell className="px-6 py-2.5 text-right tabular-nums">
                {member.revenue.toLocaleString('fr-CH')} EUR
              </TableCell>
              {renderAction && (
                <TableCell className="px-6 py-2.5 text-right">{renderAction(member)}</TableCell>
              )}
            </TableRow>
          ))}
          {members.length === 0 && (
            <TableRow>
              <TableCell colSpan={renderAction ? 12 : 11} className="px-6 py-6 text-center text-muted-foreground">
                {emptyMessage}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </>
  );
}

/**
 * Bandeau de synthèse (compteurs d'équipe). Séparé du tableau pour que la page
 * puisse le placer au-dessus sans dupliquer les calculs.
 */
export function TeamLiveTotals({ members }: { members: TeamLiveMember[] }) {
  const totals = members.reduce(
    (acc, member) => ({
      calls: acc.calls + member.callsToday,
      rdv: acc.rdv + member.rdvToday,
      due: acc.due + member.dueFollowUps,
      online: acc.online + (member.presence.status === 'online' && !member.currentCall ? 1 : 0),
      calling: acc.calling + (member.currentCall ? 1 : 0),
    }),
    { calls: 0, rdv: 0, due: 0, online: 0, calling: 0 },
  );

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-1">
        <Users className="h-3.5 w-3.5" aria-hidden="true" /> {members.length} commercial{members.length > 1 ? 's' : ''}
      </span>
      <span className="inline-flex items-center gap-1">
        <PhoneCall className="h-3.5 w-3.5" aria-hidden="true" /> {totals.calling} en appel · {totals.online} disponible{totals.online > 1 ? 's' : ''}
      </span>
      <span className="inline-flex items-center gap-1">
        <ListChecks className="h-3.5 w-3.5" aria-hidden="true" /> {totals.due} relance{totals.due > 1 ? 's' : ''} due{totals.due > 1 ? 's' : ''}
      </span>
      <Badge variant="secondary">{totals.calls} appels · {totals.rdv} RDV aujourd&apos;hui</Badge>
    </div>
  );
}
