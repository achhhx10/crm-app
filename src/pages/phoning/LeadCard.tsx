import React from 'react';
import { Link } from 'react-router-dom';
import {
  Ban,
  Building2,
  CalendarClock,
  ExternalLink,
  History,
  MapPin,
  Phone,
  Search,
  SkipForward,
  StickyNote,
  Undo2,
  UserRound,
} from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card';
import { DncBadge, StageBadge } from '../../components/ui/status-badges';
import { formatDateTime } from '../../lib/utils';
import type { AgentCallContact, QueueCampaignBase, QueueItem } from '../../lib/api';
import { dispositionMeta } from './dispositions';
import type { CallPhase } from '../../hooks/useCallSession';

export interface CockpitLead {
  /** Sous-ensemble utile au poste : une fiche reprise n'a pas tout le payload admin. */
  item: Pick<QueueItem, 'id' | 'campaignId' | 'contactId' | 'attempts' | 'lastOutcome'>;
  contact: AgentCallContact;
  campaign: Pick<QueueCampaignBase, 'id' | 'name'>;
  /**
   * `portfolio` = prospect du portefeuille sans item de campagne. Les actions
   * « Passer »/« Libérer » ne s'appliquent pas : il n'y a aucune réservation
   * de file à rendre. Elles sont donc masquées, pas seulement désactivées.
   */
  origin?: 'queue' | 'portfolio';
}

function isDnc(contact: AgentCallContact): boolean {
  return contact.dnc === true || contact.dnc === 1;
}

/** `tel:` n'accepte que chiffres et « + » ; les espaces/points font échouer iOS. */
export function telHref(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const cleaned = phone.replace(/[^\d+]/g, '');
  return cleaned.length >= 6 ? `tel:${cleaned}` : null;
}

/** Recherche Google construite depuis les champs publics de la fiche agent. */
export function googleSearchUrl(contact: Pick<AgentCallContact, 'businessName' | 'city'>): string {
  const parts = [`"${contact.businessName}"`];
  if (contact.city) parts.push(contact.city);
  return `https://www.google.com/search?q=${encodeURIComponent(parts.join(' '))}`;
}

interface LeadCardProps {
  lead: CockpitLead;
  callPhase: CallPhase;
  busy: boolean;
  online: boolean;
  onStart: () => void;
  onSkip: () => void;
  onRelease: () => void;
}

/**
 * Fiche MINIMALE du prospect : de quoi téléphoner, rien de plus.
 *
 * Les champs affichés sont exactement la projection agent P1.5. Pas de site,
 * pas de source, pas de valeur d'affaire : l'agent n'en a pas besoin pour
 * appeler, et le serveur ne les envoie pas.
 */
export function LeadCard({ lead, callPhase, busy, online, onStart, onSkip, onRelease }: LeadCardProps) {
  const { contact, item, campaign } = lead;
  const dnc = isDnc(contact);
  const callActive = callPhase !== 'idle' && callPhase !== 'ended';
  const phoneHref = telHref(contact.phone);
  const canDial = Boolean(phoneHref) && !dnc && !callActive;
  const disabled = !online || busy || dnc || callActive;
  const lastOutcome = dispositionMeta(item.lastOutcome)?.label ?? item.lastOutcome ?? null;
  // `item.id = 0` signale une fiche de portefeuille (aucun item/claim réel).
  const queueBacked = item.id > 0;

  return (
    <Card className="overflow-hidden">
      <CardHeader className="gap-3 border-b bg-muted/20 p-5">
        <div className="flex flex-wrap items-center gap-2">
          <StageBadge stage={contact.stage} />
          {dnc && <DncBadge />}
          <Badge variant="outline" title="Campagne source">
            {campaign.name}
          </Badge>
          <span className="ml-auto text-xs text-muted-foreground">
            {item.attempts > 0 ? `Tentative ${item.attempts}` : 'Premier appel'}
          </span>
        </div>
        <div className="min-w-0">
          <CardTitle className="truncate text-2xl font-semibold tracking-tight">
            {contact.businessName}
          </CardTitle>
          <p className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
            {contact.city && (
              <span className="inline-flex items-center gap-1">
                <MapPin className="h-3.5 w-3.5" /> {contact.city}
              </span>
            )}
            {contact.activity && (
              <span className="inline-flex items-center gap-1">
                <Building2 className="h-3.5 w-3.5" /> {contact.activity}
              </span>
            )}
            {contact.googleRating != null && (
              <span className="inline-flex items-center gap-1">
                <StarIcon />
                {contact.googleRating.toFixed(1)}
                {contact.googleReviews != null && (
                  <span className="text-muted-foreground/70">({contact.googleReviews} avis)</span>
                )}
              </span>
            )}
          </p>
        </div>
      </CardHeader>

      <CardContent className="space-y-5 p-5">
        {dnc && (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
            <Ban className="mt-0.5 h-4 w-4 shrink-0" />
            <p>Ce prospect a demandé à ne plus être appelé. Aucun appel ne peut être démarré.</p>
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <InfoTile
            icon={Phone}
            label="Téléphone"
            value={contact.phone || 'Non renseigné'}
            mono
          />
          <InfoTile
            icon={History}
            label="Dernier appel"
            value={
              contact.lastCallAt
                ? formatDateTime(contact.lastCallAt)
                : lastOutcome
                  ? `Résultat : ${lastOutcome}`
                  : 'Jamais appelé'
            }
          />
          <InfoTile
            icon={CalendarClock}
            label="Prochaine action"
            value={contact.nextStepAt ? formatDateTime(contact.nextStepAt) : 'À définir'}
          />
          <InfoTile
            icon={UserRound}
            label="Contact"
            value={contact.email || 'Aucun email'}
          />
        </div>

        <div className="rounded-lg border bg-muted/25 p-3">
          <p className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            <StickyNote className="h-3.5 w-3.5" /> Notes
          </p>
          <p className="max-h-28 overflow-y-auto whitespace-pre-line text-sm text-foreground/90">
            {contact.notes?.trim() || 'Aucune note sur cette fiche.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {phoneHref ? (
            <a
              href={canDial ? phoneHref : undefined}
              aria-disabled={!canDial || undefined}
              className={
                canDial
                  ? 'inline-flex h-12 items-center justify-center gap-2 rounded-md border border-primary/30 bg-primary/10 px-5 text-base font-semibold text-primary transition-colors hover:bg-primary/20 sm:min-w-56'
                  : 'pointer-events-none inline-flex h-12 items-center justify-center gap-2 rounded-md bg-muted px-5 text-base font-medium text-muted-foreground opacity-60 sm:min-w-56'
              }
            >
              <Phone className="h-5 w-5" />
              {contact.phone || 'Numéro absent'}
            </a>
          ) : (
            <span className="inline-flex h-12 items-center gap-2 rounded-md bg-muted px-5 text-sm text-muted-foreground">
              <Phone className="h-4 w-4" /> Numéro absent
            </span>
          )}

          <Button
            type="button"
            size="lg"
            className="h-12 px-6 text-base"
            onClick={onStart}
            disabled={disabled || !phoneHref}
            title={!online ? 'Hors ligne — écriture désactivée' : undefined}
          >
            <Phone className="h-5 w-5" />
            Démarrer l’appel
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t pt-3 text-sm">
          <a
            href={googleSearchUrl(contact)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 text-muted-foreground transition-colors hover:text-foreground"
          >
            <Search className="h-4 w-4" /> Rechercher sur Google
            <ExternalLink className="h-3 w-3" />
          </a>
          <Link
            to={`/contacts/${contact.id}`}
            className="inline-flex items-center gap-1.5 text-muted-foreground transition-colors hover:text-foreground"
          >
            <ExternalLink className="h-3.5 w-3.5" /> Fiche complète
          </Link>

          <div className="ml-auto flex items-center gap-2">
            {queueBacked ? (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={onSkip}
                  disabled={!online || busy || callActive}
                  title="Passer cette fiche (S)"
                >
                  <SkipForward className="h-4 w-4" /> Passer <Kbd>S</Kbd>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={onRelease}
                  disabled={!online || busy || callActive}
                  title="Rendre la fiche à la file (R)"
                >
                  <Undo2 className="h-4 w-4" /> Libérer <Kbd>R</Kbd>
                </Button>
              </>
            ) : (
              <span className="text-xs text-muted-foreground">
                Prospect de votre portefeuille — aucune réservation de file à rendre.
              </span>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function InfoTile({
  icon: Icon,
  label,
  value,
  mono = false,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0 rounded-lg border p-3">
      <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Icon className="h-3.5 w-3.5" /> {label}
      </p>
      <p className={`mt-1 truncate text-sm font-medium ${mono ? 'tabular-nums' : ''}`} title={value}>
        {value}
      </p>
    </div>
  );
}

function StarIcon() {
  return (
    <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true" className="h-3.5 w-3.5 text-warning">
      <path d="M10 1.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L10 14.8l-5.2 2.8 1-5.8L1.5 7.7l5.9-.9L10 1.5z" />
    </svg>
  );
}

export function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="ml-1 rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px] font-semibold text-muted-foreground">
      {children}
    </kbd>
  );
}
