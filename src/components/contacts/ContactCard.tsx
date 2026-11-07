import React from 'react';
import { CalendarClock, MapPin, Phone, PhoneOff } from 'lucide-react';
import { Button } from '../ui/button';
import { FOCUS_RING } from '../ui/focus';
import { StageBadge, DncBadge } from '../ui/status-badges';
import { ProspectNameButton } from './ProspectDrawer';
import { callResultLabel } from '../../lib/vocabulary';
import { cn, formatDate } from '../../lib/utils';
import type { Contact } from '../../types';

export interface ContactCardProps {
  contact: Contact;
  selected: boolean;
  onToggleSelect: () => void;
  onOpen: () => void;
  /**
   * Admin uniquement : nom du propriétaire. Le portefeuille d'un agent est le
   * sien, répéter « Propriétaire : moi » à chaque carte n'apporte rien.
   */
  ownerLabel?: string | null;
  /** Menu d'actions de la ligne, construit par la page (mêmes actions qu'en table). */
  actions?: React.ReactNode;
}

/**
 * Carte prospect pour mobile (< md).
 *
 * La table de 1 190 px n'a pas sa place sur un téléphone. Cette carte garde
 * exactement les informations utiles à l'appel — nom, ville, étape, téléphone,
 * dernier appel, prochaine action — et expose « Appeler » comme action
 * principale, avec une cible d'au moins 44 px.
 *
 * Elle n'est pas une version « réduite » de la table : la sélection et le menu
 * d'actions sont les mêmes que sur desktop, pour ne retirer aucune capacité.
 */
export function ContactCard({
  contact,
  selected,
  onToggleSelect,
  onOpen,
  ownerLabel = null,
  actions,
}: ContactCardProps) {
  const phone = contact.phone?.trim() || null;
  const phoneHref = phone ? phone.replace(/\s+/g, '') : null;

  return (
    <article
      data-testid={`contact-card-${contact.id}`}
      className={cn(
        'rounded-lg border border-border bg-card p-3 text-card-foreground',
        selected && 'border-primary/60 bg-primary/5',
      )}
    >
      <div className="flex items-start gap-2">
        <label className="-m-2 flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-md">
          <input
            type="checkbox"
            checked={selected}
            onChange={onToggleSelect}
            aria-label={`Sélectionner ${contact.businessName}`}
            className="h-5 w-5 rounded border-input accent-primary"
          />
        </label>

        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <ProspectNameButton
                contact={contact}
                onOpen={onOpen}
                className="text-base"
              />
              {contact.contactName && (
                <p className="truncate text-sm text-muted-foreground">
                  {contact.contactName}
                </p>
              )}
              {ownerLabel && (
                <p className="truncate text-xs text-muted-foreground">
                  Propriétaire : {ownerLabel}
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {contact.dnc === 1 && (
                <DncBadge reason={contact.dncReason} />
              )}
              {actions}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground">
              <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{contact.city || 'Ville non renseignée'}</span>
            </span>
            <StageBadge stage={contact.stage} />
          </div>

          <dl className="grid grid-cols-2 gap-2 text-xs">
            <div className="min-w-0">
              <dt className="text-muted-foreground">Dernier appel</dt>
              <dd className="truncate font-medium text-foreground">
                {contact.lastCallAt ? (
                  <>
                    {formatDate(contact.lastCallAt)}
                    <span className="font-normal text-muted-foreground">
                      {' · '}
                      {contact.lastCallResult
                        ? callResultLabel(contact.lastCallResult)
                        : 'Appelé'}
                      {contact.callCount ? ` · ${contact.callCount}×` : ''}
                    </span>
                  </>
                ) : (
                  'Jamais appelé'
                )}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground">Prochaine action</dt>
              <dd className="flex items-center gap-1 font-medium text-foreground">
                <CalendarClock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {contact.nextStepAt
                    ? formatDate(contact.nextStepAt)
                    : contact.nextStep || 'Aucune relance'}
                </span>
              </dd>
              {contact.nextStep && contact.nextStepAt && (
                <dd className="truncate text-muted-foreground">{contact.nextStep}</dd>
              )}
            </div>
          </dl>

          <div className="flex flex-wrap items-center gap-2">
            {phone ? (
              <>
                <Button asChild size="sm" className="min-h-11">
                  <a
                    href={`tel:${phoneHref}`}
                    aria-label={`Appeler ${contact.businessName} au ${phone}`}
                  >
                    <Phone className="mr-1 h-4 w-4" aria-hidden="true" />
                    Appeler
                  </a>
                </Button>
                <a
                  href={`tel:${phoneHref}`}
                  className={cn(
                    'inline-flex min-h-11 items-center rounded-sm text-sm font-medium text-primary underline-offset-4 hover:underline',
                    FOCUS_RING,
                  )}
                >
                  {phone}
                </a>
              </>
            ) : (
              <span className="inline-flex min-h-11 items-center gap-1 text-xs text-muted-foreground">
                <PhoneOff className="h-3.5 w-3.5" aria-hidden="true" />
                Aucun numéro — impossible d’appeler depuis cet écran.
              </span>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}
