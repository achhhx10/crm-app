import React from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Ban,
  Building2,
  CalendarClock,
  ExternalLink,
  History,
  Lightbulb,
  MapPin,
  Phone,
  Search,
  SkipForward,
  Undo2,
  UserRound,
} from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card';
import { DncBadge, StageBadge } from '../../components/ui/status-badges';
import { cn, formatDateTime } from '../../lib/utils';
import type { AgentCallContact, DemoRequest, LeadReasoning, QueueCampaignBase, QueueItem } from '../../lib/api';
import { allowedQueueItemEvents } from '../../lib/queueMachine';
import { dispositionMeta } from './dispositions';
import { demoStatusLabel } from '../../lib/demos';import type { CallPhase } from '../../hooks/useCallSession';
import { ContactEnrichmentPanel } from './ContactEnrichmentPanel';

export interface CockpitLead {
  /** Sous-ensemble utile au poste : une fiche reprise n'a pas tout le payload admin. */
  item: Pick<QueueItem, 'id' | 'campaignId' | 'contactId' | 'attempts' | 'lastOutcome' | 'status' | 'claimExpiresAt'>;
  contact: AgentCallContact;
  campaign: Pick<QueueCampaignBase, 'id' | 'name'>;
  /**
   * `portfolio` = prospect du portefeuille sans item de campagne. Les actions
   * « Passer »/« Libérer » ne s'appliquent pas : il n'y a aucune réservation
   * de file à rendre. Elles sont donc masquées, pas seulement désactivées.
   */
  origin?: 'queue' | 'portfolio';
  /** Explication serveur de la priorité. */
  reasoning?: LeadReasoning;
}

function isDnc(contact: AgentCallContact): boolean {
  return contact.dnc === true || contact.dnc === 1;
}

/**
 * Teinte très légère de l'en-tête de fiche selon l'étape. Elle donne un repère
 * immédiat sans transformer la fiche en panneau coloré : le badge reste la
 * source lisible de l'étape.
 */
const STAGE_SURFACE: Record<string, { header: string; edge: string }> = {
  identifie: { header: 'bg-stage-1/30', edge: '!border-t-stage-1' },
  contacte: { header: 'bg-stage-2/30', edge: '!border-t-stage-2' },
  interesse: { header: 'bg-stage-3/30', edge: '!border-t-stage-3' },
  rdv_programme: { header: 'bg-stage-4/30', edge: '!border-t-stage-4' },
  proposition_envoyee: { header: 'bg-stage-5/30', edge: '!border-t-stage-5' },
  signe: { header: 'bg-stage-6/30', edge: '!border-t-stage-6' },
  perdu: { header: 'bg-stage-7/30', edge: '!border-t-stage-7' },
};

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
  /** Le claim affiché est dépassé : on propose « Réclamer », pas « Appeler ». */
  claimExpired?: boolean;
  onStart: () => void;
  onSkip: () => void;
  onRelease: () => void;
  onRecoverClaim?: () => void;
  /** Remonte la nouvelle coordonnée principale après promotion. */
  onPrimaryChange?: (kind: 'phone' | 'email', value: string) => void;
  /** Nombre estimé de fiches encore disponibles après celle-ci. */
  queueRemaining?: number | null;
  /**
   * Demande de démo du prospect. Tant qu'elle n'est pas annulée, la fiche
   * porte le badge « Démo demandée » : l'agent qui rappelle le prospect le
   * voit immédiatement.
   */
  demoRequest?: DemoRequest | null;
}

/**
 * Fiche MINIMALE du prospect : de quoi téléphoner, rien de plus.
 *
 * Les champs affichés sont exactement la projection agent P1.5. Pas de site,
 * pas de source, pas de valeur d'affaire : l'agent n'en a pas besoin pour
 * appeler, et le serveur ne les envoie pas.
 */
export function LeadCard({
  lead,
  callPhase,
  busy,
  online,
  claimExpired = false,
  onStart,
  onSkip,
  onRelease,
  onRecoverClaim,
  onPrimaryChange,
  queueRemaining = null,
  demoRequest = null,
}: LeadCardProps) {
  const navigate = useNavigate();
  const { contact, item, campaign, reasoning } = lead;
  const dnc = isDnc(contact);
  const callActive = callPhase !== 'idle' && callPhase !== 'ended';
  const enrichmentEnabled = callPhase === 'in_call' || callPhase === 'wrap_up' || callPhase === 'ending';
  const phoneHref = telHref(contact.phone);
  const disabled = !online || busy || dnc || callActive || !phoneHref;
  const lastOutcome = dispositionMeta(item.lastOutcome)?.label ?? item.lastOutcome ?? null;
  // `item.id = 0` signale une fiche de portefeuille (aucun item/claim réel).
  const queueBacked = item.id > 0;
  // Les actions sont DÉRIVÉES du manifeste : jamais un bouton qui mènera à 409.
  const itemEvents = queueBacked ? allowedQueueItemEvents(item.status) : [];
  const canSkip = itemEvents.includes('skip');
  const canRelease = itemEvents.includes('release');
  const skipDisabled = !online || busy || callActive || (queueBacked && !canSkip);
  const releaseDisabled = !online || busy || callActive || !canRelease;
  const stageSurface = (contact.stage ? STAGE_SURFACE[contact.stage] : null) ?? STAGE_SURFACE.identifie;

  return (
    <Card
      className={cn('overflow-hidden border-t-2', stageSurface.edge)}
      data-testid="lead-card"
    >
      <CardHeader className={cn('gap-3 border-b p-5', stageSurface.header)}>
        <div className="flex flex-wrap items-center gap-2">
          <StageBadge stage={contact.stage} />
          {dnc && <DncBadge />}
          <Badge variant="outline" title="Campagne source">
            {campaign.name}
          </Badge>
          {demoRequest && demoRequest.status !== 'cancelled' && (
            <Badge
              variant="info"
              data-testid="lead-demo-badge"
              title={`${demoStatusLabel(demoRequest.status)} · ${demoRequest.note}`}
            >
              Démo demandée
            </Badge>
          )}
          {queueRemaining !== null && (
            <Badge variant="outline" title="Fiches encore disponibles dans votre file">
              {queueRemaining >= 100 ? '100+' : queueRemaining} restante
              {queueRemaining > 1 ? 's' : ''}
            </Badge>
          )}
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
        {reasoning && (
          <section
            data-testid="lead-reasoning"
            className="rounded-lg border border-primary/25 bg-primary/5 p-3"
          >
            <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-primary">
              <Lightbulb className="h-3.5 w-3.5" aria-hidden="true" />
              Pourquoi ce prospect
            </p>
            <p className="mt-1 text-sm font-semibold">{reasoning.primary}</p>
            {reasoning.details.length > 0 && (
              <ul className="mt-1.5 space-y-0.5 text-xs text-muted-foreground">
                {reasoning.details.map((detail) => (
                  <li key={detail} className="flex gap-1.5">
                    <span aria-hidden="true">·</span>
                    <span>{detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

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
            value={
              <span className="block min-w-0">
                <span className="block truncate">{contact.contactName || 'Nom non renseigné'}</span>
                <span className="block truncate text-xs font-normal text-muted-foreground">
                  {contact.email || 'Aucun email'}
                </span>
              </span>
            }
          />
        </div>

        <ContactEnrichmentPanel
          contact={contact}
          enabled={enrichmentEnabled}
          onPrimaryChange={onPrimaryChange ?? (() => undefined)}
        />

        {/* UN SEUL CTA : il démarre la session ET compose le numéro. L'ancien
            écran séparait `tel:` de « Démarrer l'appel », ce qui permettait
            d'appeler sans chrono ou de démarrer sans composer. Sur mobile, le
            même geste vit dans la barre collée en bas de l'écran. */}
        <div className="hidden md:block">
          {claimExpired && !callActive ? (
            <div className="space-y-2">
              <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
                <Undo2 className="mt-0.5 h-4 w-4 shrink-0" />
                <p>Votre réservation a expiré. La fiche est revenue dans la file : réclamez-la pour rappeler.</p>
              </div>
              <Button
                type="button"
                size="lg"
                variant="outline"
                className="min-h-[48px] w-full gap-2 px-6 text-base sm:w-auto sm:min-w-64"
                onClick={onRecoverClaim}
                disabled={!online || busy}
                data-testid="lead-recover-claim"
              >
                <Undo2 className="h-5 w-5" /> Réclamer la fiche
              </Button>
            </div>
          ) : (
            <>
              <Button
                type="button"
                size="lg"
                className="min-h-[48px] w-full gap-2 px-6 text-base sm:w-auto sm:min-w-64"
                onClick={onStart}
                disabled={disabled}
                data-testid="lead-call"
                title={
                  !online
                    ? 'Hors ligne — écriture désactivée'
                    : dnc
                      ? 'Ce prospect a demandé à ne plus être appelé'
                      : !phoneHref
                        ? 'Aucun numéro composable'
                        : 'Démarre la session puis compose le numéro'
                }
              >
                <Phone className="h-5 w-5" />
                {callActive
                  ? 'Appel en cours'
                  : phoneHref
                    ? `Appeler · ${contact.phone}`
                    : 'Numéro absent'}
              </Button>
              {!callActive && phoneHref && !dnc && online && (
                <p className="mt-1.5 text-xs text-muted-foreground">
                  Démarre le chrono puis ouvre le composeur téléphonique.
                </p>
              )}
            </>
          )}
        </div>

        {/* Actions visibles : plus rien d'opérationnel n'est caché dans un
            menu. Passer et libérer restent soumis au manifeste (canSkip /
            canRelease) et sont désactivés pendant un appel. Les deux actions
            secondaires restent disponibles sans quitter la fiche. */}
        <div
          className="flex flex-wrap items-center gap-2 border-t pt-3"
          data-testid="lead-actions"
        >
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="gap-2"
            onClick={onSkip}
            disabled={skipDisabled}
            title={
              queueBacked
                ? 'Passer cette fiche et en charger une autre (S)'
                : 'Passer au prospect suivant de votre portefeuille (S)'
            }
            aria-keyshortcuts="S"
            data-testid="lead-skip"
          >
            <SkipForward className="h-4 w-4" aria-hidden="true" />
            {queueBacked ? 'Passer la fiche' : 'Prospect suivant'}
          </Button>
          {queueBacked && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="gap-2"
              onClick={onRelease}
              disabled={releaseDisabled}
              title="Libérer cette fiche pour la remettre dans la file (R)"
              aria-keyshortcuts="R"
              data-testid="lead-release"
            >
              <Undo2 className="h-4 w-4" aria-hidden="true" />
              Libérer la fiche
            </Button>
          )}
          <span className="hidden h-5 w-px bg-border sm:block" aria-hidden="true" />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="gap-2"
            onClick={() => navigate(`/contacts/${contact.id}`)}
            data-testid="lead-open"
          >
            <ExternalLink className="h-4 w-4" aria-hidden="true" />
            Ouvrir la fiche complète
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="gap-2"
            onClick={() => window.open(googleSearchUrl(contact), '_blank', 'noopener,noreferrer')}
            data-testid="lead-google"
          >
            <Search className="h-4 w-4" aria-hidden="true" />
            Rechercher sur Google
          </Button>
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
  action,
  title,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: React.ReactNode;
  mono?: boolean;
  action?: React.ReactNode;
  title?: string;
}) {
  return (
    <div className="min-w-0 rounded-lg border p-3">
      <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Icon className="h-3.5 w-3.5" /> {label}
      </p>
      <p className={`mt-1 min-w-0 text-sm font-medium ${mono ? 'tabular-nums' : ''}`} title={title}>
        {value}
      </p>
      {action && <div className="mt-1.5">{action}</div>}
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
