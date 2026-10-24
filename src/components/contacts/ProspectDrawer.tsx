import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  Archive,
  CalendarClock,
  ChevronRight,
  Edit,
  Eye,
  EyeOff,
  ExternalLink,
  Loader2,
  MapPin,
  MessageSquare,
  Phone,
  Sparkles,
  Target,
  X,
} from 'lucide-react';
import { api, type ContactDossier } from '../../lib/api';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import { StageBadge, DncBadge } from '../ui/status-badges';
import { CALL_RESULTS, OBJECTIONS, cn, formatDate, formatDateTime, formatDuration } from '../../lib/utils';
import type { Contact } from '../../types';

export type ProspectDrawerTab = 'overview' | 'activity' | 'notes' | 'coaching';

export const PROSPECT_DRAWER_TABS: Array<{ id: ProspectDrawerTab; label: string }> = [
  { id: 'overview', label: "Vue d'ensemble" },
  { id: 'activity', label: 'Activité' },
  { id: 'notes', label: 'Notes' },
  { id: 'coaching', label: 'Coaching' },
];

export interface ProspectDrawerProps {
  open: boolean;
  /** Prospect cliqué dans la liste : sert d'identité minimale avant le dossier. */
  contact: Contact | null;
  isAdmin: boolean;
  /**
   * Dossier déjà chargé (tests de rendu SSR, prévisualisation). En production,
   * le panneau charge `GET /contacts/:id/dossier` à l'ouverture.
   */
  initialDossier?: ContactDossier | null;
  initialTab?: ProspectDrawerTab;
  /** Incrémenté par la page après une modification pour recharger le dossier. */
  refreshToken?: number;
  onClose: () => void;
  onEdit: (contact: Contact) => void;
  /** `hidden` est l'état ACTUEL : true → rétablir, false → masquer. */
  onToggleHidden: (contact: Contact, hidden: boolean) => Promise<void> | void;
  onArchive: (contact: Contact) => void;
}

/**
 * Bouton de NOM d'un prospect dans la liste.
 *
 * Extrait et exporté pour être rendu en SSR : le clic est la seule façon
 * d'ouvrir le panneau, donc le nom doit être un vrai bouton (accessible au
 * clavier), pas un `<span>` avec un gestionnaire de souris.
 */
export function ProspectNameButton({
  contact,
  onOpen,
  className = '',
}: {
  contact: Pick<Contact, 'id' | 'businessName'>;
  onOpen: (contact: Contact) => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={() => onOpen(contact as Contact)}
      aria-label={`Ouvrir le dossier de ${contact.businessName}`}
      title={`Ouvrir le dossier de ${contact.businessName}`}
      className={cn(
        'min-w-0 truncate rounded-sm text-left font-medium text-foreground underline-offset-4 hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
        className,
      )}
    >
      {contact.businessName}
    </button>
  );
}

function DetailRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 min-w-0 text-sm text-foreground">{children}</dd>
    </div>
  );
}

function EmptyLine({ children }: { children: React.ReactNode }) {
  return <p className="rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground">{children}</p>;
}

/**
 * PANNEAU LATÉRAL « VUE PROSPECT » (Lot 3).
 *
 * Le clic sur le nom ouvre ce panneau à droite (feuille plein écran sur
 * mobile). Il montre l'essentiel pour téléphoner — identité, téléphone, étape,
 * dernier appel, prochaine action, campagne — puis les onglets Activité,
 * Notes et Coaching. Les actions « Modifier », « Masquer/Rétablir », « Voir la
 * fiche complète » et « Archiver » (admin) vivent ici, au même endroit.
 *
 * Le composant ne décide rien du masquage : il appelle `onToggleHidden`, et
 * c'est la page qui parle au serveur. Le masquage reste une préférence de vue
 * par utilisateur, jamais une modification du prospect.
 */
export function ProspectDrawer({
  open,
  contact,
  isAdmin,
  initialDossier = null,
  initialTab = 'overview',
  refreshToken = 0,
  onClose,
  onEdit,
  onToggleHidden,
  onArchive,
}: ProspectDrawerProps) {
  const [tab, setTab] = useState<ProspectDrawerTab>(initialTab);
  const [dossier, setDossier] = useState<ContactDossier | null>(initialDossier);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionPending, setActionPending] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const contactId = contact?.id ?? null;

  // Ouverture / changement de prospect : repartir de l'onglet demandé et du
  // dossier fourni (le cas échéant), puis charger la vérité serveur.
  useEffect(() => {
    if (!open || contactId === null) return;
    setTab(initialTab);
    setDossier(initialDossier ?? null);
    setError(null);
  }, [open, contactId, initialTab, initialDossier]);

  useEffect(() => {
    if (!open || contactId === null || initialDossier) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api.contacts
      .dossier(contactId)
      .then((data) => {
        if (!cancelled) setDossier(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Dossier indisponible');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, contactId, refreshToken, initialDossier]);

  // Échap ferme, corps non défilable derrière, focus au bouton Fermer.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey, true);
    document.body.style.overflow = 'hidden';
    const raf = requestAnimationFrame(() => closeRef.current?.focus());
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.body.style.overflow = '';
      cancelAnimationFrame(raf);
    };
  }, [open, onClose]);

  const visible = dossier?.contact ?? contact;
  if (!open || !visible) return null;

  const hidden = dossier?.hidden === true;
  const campaign = dossier?.campaign ?? null;
  const calls = dossier?.calls ?? [];
  const notes = dossier?.notes ?? [];
  const briefs = dossier?.briefs ?? [];
  const reviews = dossier?.coaching.reviews ?? [];
  const objections = dossier?.coaching.objections ?? [];

  const handleToggleHidden = async () => {
    if (actionPending) return;
    setActionPending(true);
    try {
      await onToggleHidden(visible, hidden);
    } finally {
      setActionPending(false);
    }
  };

  return (
    <AnimatePresence>
      <motion.div
        className="fixed inset-0 z-50"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.15 }}
      >
        <motion.div
          className="absolute inset-0 bg-foreground/30 backdrop-blur-sm"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
        />
        <motion.aside
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="prospect-drawer-title"
          className="absolute inset-0 flex h-full flex-col border-l border-border bg-card text-card-foreground shadow-2xl sm:inset-y-0 sm:left-auto sm:right-0 sm:w-[min(560px,100vw)]"
          initial={{ x: '100%' }}
          animate={{ x: 0 }}
          exit={{ x: '100%' }}
          transition={{ type: 'spring', stiffness: 320, damping: 34 }}
        >
          {/* En-tête : identité minimale + fermeture */}
          <div className="flex items-start gap-3 border-b px-4 py-3 sm:px-5">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Vue prospect</p>
              <h2 id="prospect-drawer-title" className="truncate text-lg font-semibold" title={visible.businessName}>
                {visible.businessName}
              </h2>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {visible.city && (
                  <span className="inline-flex items-center gap-1">
                    <MapPin className="h-3 w-3" aria-hidden="true" /> {visible.city} · {visible.country ?? 'CH'}
                  </span>
                )}
                <StageBadge stage={visible.stage} />
                {visible.dnc === 1 && <DncBadge reason={visible.dncReason} />}
                {hidden && <Badge variant="secondary">Masqué pour moi</Badge>}
              </div>
            </div>
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              aria-label="Fermer le panneau prospect"
              className="inline-flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Actions utiles, toujours visibles sous l'en-tête */}
          <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5 sm:px-5">
            {/* Appeler OUVRE LE POSTE sur ce prospect : le tiroir ne compose pas
                lui-même, il remet l'agent dans le flux qui démarre le chrono.
                Lien stylé en bouton (jamais un <button> imbriqué dans un <a>). */}
            <Button asChild size="sm" className="min-h-[44px]">
              <Link to={`/phoning?contact=${visible.id}`} data-testid="prospect-drawer-call">
                <Phone className="mr-1 h-4 w-4" aria-hidden="true" /> Appeler
              </Link>
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => onEdit(visible)}>
              <Edit className="mr-1 h-3.5 w-3.5" /> Modifier
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleToggleHidden}
              disabled={actionPending}
            >
              {hidden ? (
                <>
                  <Eye className="mr-1 h-3.5 w-3.5" /> Rétablir
                </>
              ) : (
                <>
                  <EyeOff className="mr-1 h-3.5 w-3.5" /> Masquer
                </>
              )}
            </Button>
            <Link
              to={`/contacts/${visible.id}`}
              className="inline-flex h-8 items-center rounded-md border border-input bg-background px-3 text-xs font-medium transition-colors hover:bg-muted"
            >
              <ExternalLink className="mr-1 h-3.5 w-3.5" /> Voir la fiche complète
            </Link>
            {isAdmin && (
              <Button type="button" size="sm" variant="ghost" onClick={() => onArchive(visible)}>
                <Archive className="mr-1 h-3.5 w-3.5" /> Archiver
              </Button>
            )}
          </div>

          {/* Onglets */}
          <div role="tablist" aria-label="Sections du prospect" className="flex overflow-x-auto border-b px-2">
            {PROSPECT_DRAWER_TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={`prospect-tab-${item.id}`}
                aria-selected={tab === item.id}
                aria-controls={`prospect-panel-${item.id}`}
                onClick={() => setTab(item.id)}
                className={cn(
                  'whitespace-nowrap border-b-2 px-3 py-2.5 text-sm font-medium transition-colors',
                  tab === item.id
                    ? 'border-primary text-foreground'
                    : 'border-transparent text-muted-foreground hover:text-foreground',
                )}
              >
                {item.label}
              </button>
            ))}
          </div>

          {/* Contenu */}
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
            {loading && !dossier && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> Chargement du dossier…
              </div>
            )}
            {error && (
              <div role="alert" className="mb-3 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {error}
              </div>
            )}

            {tab === 'overview' && (
              <section
                role="tabpanel"
                id="prospect-panel-overview"
                aria-labelledby="prospect-tab-overview"
                className="space-y-5"
              >
                <dl className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">
                  <DetailRow label="Téléphone">
                    {visible.phone ? (
                      <a className="inline-flex items-center gap-1 text-primary hover:underline" href={`tel:${visible.phone}`}>
                        <Phone className="h-3.5 w-3.5" aria-hidden="true" /> {visible.phone}
                      </a>
                    ) : (
                      <span className="text-muted-foreground">Aucun numéro</span>
                    )}
                  </DetailRow>
                  <DetailRow label="Ville / pays">
                    {visible.city
                      ? `${visible.city} · ${visible.country ?? 'CH'}`
                      : <span className="text-muted-foreground">Ville non renseignée</span>}
                  </DetailRow>
                  <DetailRow label="Étape">
                    <StageBadge stage={visible.stage} />
                  </DetailRow>
                  <DetailRow label="Activité">
                    {visible.activity || <span className="text-muted-foreground">Non renseignée</span>}
                  </DetailRow>
                  <DetailRow label="Dernier appel">
                    {visible.lastCallAt ? (
                      <span>
                        {formatDate(visible.lastCallAt)}
                        {visible.lastCallResult ? ` · ${CALL_RESULTS[visible.lastCallResult] || visible.lastCallResult}` : ''}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">Jamais appelé</span>
                    )}
                  </DetailRow>
                  <DetailRow label="Prochaine action">
                    {visible.nextStepAt || visible.nextStep ? (
                      <span className="flex flex-col gap-0.5">
                        {visible.nextStepAt && (
                          <span className="inline-flex items-center gap-1 font-medium">
                            <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" /> {formatDate(visible.nextStepAt)}
                          </span>
                        )}
                        {visible.nextStep && <span>{visible.nextStep}</span>}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">Aucune relance planifiée</span>
                    )}
                  </DetailRow>
                </dl>

                <div>
                  <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold">
                    <Target className="h-4 w-4" aria-hidden="true" /> Campagne
                  </h3>
                  {campaign ? (
                    <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
                      <span className="font-medium">{campaign.name}</span>
                      <Badge variant="secondary">{campaign.status}</Badge>
                    </div>
                  ) : (
                    <EmptyLine>Ce prospect n'est dans aucune campagne active.</EmptyLine>
                  )}
                </div>

                {visible.email && (
                  <DetailRow label="Email">
                    <a className="text-primary hover:underline" href={`mailto:${visible.email}`}>{visible.email}</a>
                  </DetailRow>
                )}
              </section>
            )}

            {tab === 'activity' && (
              <section
                role="tabpanel"
                id="prospect-panel-activity"
                aria-labelledby="prospect-tab-activity"
                className="space-y-5"
              >
                {briefs.length > 0 && (
                  <div>
                    <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold">
                      <Sparkles className="h-4 w-4" aria-hidden="true" /> Briefs récents
                    </h3>
                    <ul className="space-y-2">
                      {briefs.map((brief) => (
                        <li key={brief.id} className="rounded-md border bg-muted/20 px-3 py-2">
                          <p className="text-sm font-medium">{brief.title}</p>
                          {brief.body && <p className="mt-0.5 whitespace-pre-line text-sm text-muted-foreground">{brief.body}</p>}
                          <p className="mt-1 text-xs text-muted-foreground">{formatDateTime(brief.createdAt)}</p>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div>
                  <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold">
                    <Phone className="h-4 w-4" aria-hidden="true" /> Appels récents
                  </h3>
                  {calls.length === 0 ? (
                    <EmptyLine>Aucun appel enregistré sur ce prospect.</EmptyLine>
                  ) : (
                    <ul className="space-y-2">
                      {calls.map((call) => (
                        <li key={call.id} className="rounded-md border px-3 py-2 text-sm">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium">{formatDateTime(call.date)}</span>
                            <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                              <Badge variant="secondary">{CALL_RESULTS[call.result || ''] || call.result || 'Résultat inconnu'}</Badge>
                              {call.duration !== null && <span>{formatDuration(call.duration)}</span>}
                              {call.userName && <span>{call.userName}</span>}
                            </span>
                          </div>
                          {call.notes && <p className="mt-1 whitespace-pre-line text-muted-foreground">{call.notes}</p>}
                          {(call.nextStep || call.nextStepAt) && (
                            <p className="mt-1 text-xs text-muted-foreground">
                              Suite : {call.nextStepAt ? formatDate(call.nextStepAt) : ''} {call.nextStep || ''}
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            )}

            {tab === 'notes' && (
              <section
                role="tabpanel"
                id="prospect-panel-notes"
                aria-labelledby="prospect-tab-notes"
                className="space-y-5"
              >
                <div>
                  <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold">
                    <MessageSquare className="h-4 w-4" aria-hidden="true" /> Note du prospect
                  </h3>
                  {visible.notes ? (
                    <p className="whitespace-pre-line rounded-md border bg-muted/20 px-3 py-2 text-sm">{visible.notes}</p>
                  ) : (
                    <EmptyLine>Aucune note sur la fiche.</EmptyLine>
                  )}
                </div>
                <div>
                  <h3 className="mb-2 text-sm font-semibold">Notes internes partagées</h3>
                  {notes.length === 0 ? (
                    <EmptyLine>Aucune note de suivi.</EmptyLine>
                  ) : (
                    <ul className="space-y-2">
                      {notes.map((note) => (
                        <li key={note.id} className="rounded-md border px-3 py-2 text-sm">
                          <p className="whitespace-pre-line">{note.body}</p>
                          <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                            <span>{note.authorName || 'Auteur inconnu'}</span>
                            <span>· {formatDateTime(note.createdAt)}</span>
                            {note.tags?.map((tag) => <Badge key={tag} variant="outline">{tag}</Badge>)}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            )}

            {tab === 'coaching' && (
              <section
                role="tabpanel"
                id="prospect-panel-coaching"
                aria-labelledby="prospect-tab-coaching"
                className="space-y-5"
              >
                <div>
                  <h3 className="mb-2 text-sm font-semibold">Revues d'appel publiées</h3>
                  {reviews.length === 0 ? (
                    <EmptyLine>Aucune revue publiée sur ce prospect.</EmptyLine>
                  ) : (
                    <ul className="space-y-2">
                      {reviews.map((review) => (
                        <li key={review.id} className="rounded-md border px-3 py-2 text-sm">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium">Note {review.score}/5</span>
                            <span className="text-xs text-muted-foreground">{formatDateTime(review.publishedAt || review.createdAt)}</span>
                          </div>
                          {review.strengths && (
                            <p className="mt-1"><span className="text-muted-foreground">Points forts :</span> {review.strengths}</p>
                          )}
                          {review.improvements && (
                            <p className="mt-1"><span className="text-muted-foreground">Axes d'amélioration :</span> {review.improvements}</p>
                          )}
                          {review.tags && review.tags.length > 0 && (
                            <p className="mt-1 flex flex-wrap gap-1">
                              {review.tags.map((tag) => <Badge key={tag} variant="outline">{tag}</Badge>)}
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div>
                  <h3 className="mb-2 text-sm font-semibold">Axes d'objection</h3>
                  {objections.length === 0 ? (
                    <EmptyLine>Aucune objection enregistrée.</EmptyLine>
                  ) : (
                    <ul className="space-y-1.5">
                      {objections.map((axis) => (
                        <li key={axis.objection} className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
                          <span className="inline-flex min-w-0 items-center gap-1.5">
                            <ChevronRight className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" aria-hidden="true" />
                            <span className="truncate">{OBJECTIONS[axis.objection] || axis.objection}</span>
                          </span>
                          <Badge variant="secondary">{axis.occurrences}×</Badge>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            )}
          </div>
        </motion.aside>
      </motion.div>
    </AnimatePresence>
  );
}
