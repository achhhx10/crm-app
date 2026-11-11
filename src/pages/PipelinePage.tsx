/**
 * ANCIEN KANBAN D'ÉTAPES — VOLONTAIREMENT NON ROUTÉ (Vague 2).
 *
 * Ce composant affichait les ÉTAPES DE PROSPECTION (`contacts.stage`) dans
 * sept colonnes, sans aucun montant. Il faisait doublon avec l'écran unique
 * `/affaires` (les deals) et laissait croire que le pipeline commercial était
 * un second portefeuille.
 *
 * Décision produit :
 *   - `/affaires` est le seul écran commercial (montants, statuts, signatures) ;
 *   - le suivi par étape de prospection reste sur la fiche Prospect, où le
 *     champ `stage` est déjà éditable ;
 *   - `/pipeline` redirige vers `/affaires` (signets conservés) ;
 *   - le composant et ses contrats purs restent dans le dépôt : la logique de
 *     déplacement et les messages d'erreur documentent un comportement encore
 *     utile (drag-and-drop, rollback), et le supprimer sans raison effacerait
 *     cette référence.
 *
 * Aucune route ne doit le monter : `routes/agent.tsx` pointe sur
 * `AffairesRedirect` pour `/pipeline`.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { api, ApiError, isTimeoutError, type ContactMetrics } from '../lib/api';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { ErrorState } from '../components/ui/error-state';
import { STAGES } from '../lib/utils';
import {
  OPEN_CONTACT_STAGES,
  allowedContactTargets,
  contactStageErrorMessage,
  isContactStage,
} from '../lib/contactMachine';
import { Link } from 'react-router-dom';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useToast } from '../components/ui/toast';

interface PipelineContact {
  id: number;
  businessName: string;
  contactName: string | null;
  stage: string | null;
  phone: string | null;
}

const stageOrder = ['identifie', 'contacte', 'interesse', 'rdv_programme', 'proposition_envoyee', 'signe', 'perdu'];
const TERMINAL_STAGES = ['signe', 'perdu'];
const COLUMNS_SHOWN = ['identifie', 'contacte', 'interesse', 'rdv_programme', 'proposition_envoyee'];
const MAX_CARDS_PER_COLUMN = 50;

/* ------------------------------------------------------------------ *
 * Erreurs — contrats purs, testables sans DOM
 * ------------------------------------------------------------------ */

/** Un échec de chargement ne doit jamais se lire « Aucun prospect ». */
export function pipelineLoadErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) {
      return 'Trop de requêtes : patientez quelques secondes avant de réessayer.';
    }
    if (error.status >= 500) {
      return 'Le serveur a rencontré une erreur. Le dernier tableau chargé reste affiché.';
    }
    const serverMessage = typeof error.payload?.error === 'string' ? error.payload.error : '';
    return serverMessage || `Le chargement du pipeline a échoué (HTTP ${error.status}).`;
  }
  if (isTimeoutError(error)) {
    return 'Le serveur n’a pas répondu à temps. Vérifiez votre connexion puis réessayez.';
  }
  if (error instanceof TypeError) {
    return 'Connexion au serveur impossible. Vérifiez votre réseau puis réessayez.';
  }
  return error instanceof Error && error.message
    ? error.message
    : 'Le chargement du pipeline a échoué.';
}

export type PipelineViewState = 'loading' | 'error' | 'empty' | 'board';

/**
 * L'ERREUR prime sur le VIDE. Des cartes déjà chargées restent affichées : le
 * bandeau s'ajoute au tableau au lieu de le remplacer.
 */
export function pipelineViewState(
  loading: boolean,
  cardCount: number,
  error: string | null,
): PipelineViewState {
  if (cardCount > 0) return 'board';
  if (error) return 'error';
  if (loading) return 'loading';
  return 'empty';
}

/** Message explicite d'un déplacement refusé (drop ou flèche), avec le nom du prospect. */
export function pipelineMoveErrorMessage(
  businessName: string,
  targetStage: string,
  error: unknown,
): string {
  const target = STAGES[targetStage]?.label ?? targetStage;
  const cause = error instanceof TypeError
    ? 'connexion au serveur impossible'
    : isTimeoutError(error)
      ? 'le serveur n’a pas répondu à temps'
      : error instanceof ApiError && error.status === 429
        ? 'trop de requêtes'
        : error instanceof ApiError && (error.status === 403 || error.status === 409)
          ? contactStageErrorMessage(error, businessName)
          : error instanceof ApiError && error.status >= 500
            ? 'erreur serveur'
            : 'le serveur a refusé la modification';
  return `« ${businessName} » n’a pas pu être déplacé vers « ${target} » : ${cause}. Il a été remis à sa place.`;
}

/** Heure du dernier chargement réussi, pour dater un bandeau d'échec. */
export function pipelineUpdatedLabel(timestamp: number | null): string | null {
  if (!timestamp) return null;
  try {
    return new Date(timestamp).toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return null;
  }
}

export function PipelinePage() {
  const [pipelineData, setPipelineData] = useState<Record<string, PipelineContact[]>>({});
  const [columnTotals, setColumnTotals] = useState<number[]>(stageOrder.map(() => 0));
  const [loading, setLoading] = useState(true);
  const [draggedContact, setDraggedContact] = useState<PipelineContact | null>(null);
  const [dragOverStage, setDragOverStage] = useState<string | null>(null);
  const [includeTerminal, setIncludeTerminal] = useState(false);
  const [total, setTotal] = useState(0);
  /**
   * Contrat serveur : totaux complets + raisons d'exclusion. Sert à écrire un
   * message vrai. Le nombre de cartes chargées n'entre JAMAIS dans un total :
   * le serveur plafonne à 50 cartes par colonne, pas les compteurs.
   */
  const [metrics, setMetrics] = useState<ContactMetrics | null>(null);
  /** Échec du dernier chargement : bandeau persistant, jamais un faux « vide ». */
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Échec d'un déplacement : message explicite + reprise. */
  const [actionError, setActionError] = useState<string | null>(null);
  const [moveRetry, setMoveRetry] = useState<{ contact: PipelineContact; stage: string } | null>(null);
  const [lastLoadedAt, setLastLoadedAt] = useState<number | null>(null);
  const { toast } = useToast();

  const loadPipeline = useCallback(async () => {
    setLoading(true);
    try {
      // Buckets are computed server-side (counts + card sample per column), so
      // the board no longer fetches every contact to regroup them locally.
      const { buckets, total: matched, metrics: contract } = await api.contacts.pipeline(includeTerminal);
      const grouped: Record<string, PipelineContact[]> = {};
      stageOrder.forEach((s) => { grouped[s] = buckets[s]?.cards || []; });
      setPipelineData(grouped);
      setColumnTotals(stageOrder.map((s) => buckets[s]?.total || 0));
      setTotal(matched || 0);
      setMetrics(contract);
      setLoadError(null);
      setLastLoadedAt(Date.now());
    } catch (err) {
      // Avant : `console.error` + toast, puis l'écran affichait « Aucun
      // prospect à afficher ». Une panne serveur se lisait comme un pipeline
      // vide. Les cartes déjà chargées restent affichées.
      setLoadError(pipelineLoadErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [includeTerminal]);

  useEffect(() => {
    void loadPipeline();
  }, [loadPipeline]);


  const handleDragStart = (e: React.DragEvent, contact: PipelineContact) => {
    setDraggedContact(contact);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(contact.id));
  };

  const handleDragEnd = () => {
    setDraggedContact(null);
    setDragOverStage(null);
  };

  const handleDragOver = (e: React.DragEvent, stage: string) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDragOverStage(stage);
  };

  const handleDragLeave = () => {
    setDragOverStage(null);
  };

  const handleDrop = async (e: React.DragEvent, targetStage: string) => {
    e.preventDefault();
    setDragOverStage(null);

    if (!draggedContact || draggedContact.stage === targetStage) {
      setDraggedContact(null);
      return;
    }

    // Le manifeste est la seule autorité : une colonne terminale affichée en
    // lecture (`includeTerminal`) n'est jamais une cible de glissement.
    if (!isContactStage(targetStage) || !allowedContactTargets(draggedContact.stage).includes(targetStage)) {
      setDraggedContact(null);
      setActionError(contactStageErrorMessage({ code: 'system_only' }, draggedContact.businessName));
      return;
    }

    const oldStage = draggedContact.stage || 'identifie';
    const contactId = draggedContact.id;

    setPipelineData(prev => {
      const next = { ...prev };
      next[oldStage] = (next[oldStage] || []).filter(c => c.id !== contactId);
      next[targetStage] = [...(next[targetStage] || []), { ...draggedContact, stage: targetStage }];
      return next;
    });

    setDraggedContact(null);

    try {
      await api.contacts.update(contactId, { stage: targetStage });
      setActionError(null);
      setMoveRetry(null);
    } catch (err) {
      setPipelineData(prev => {
        const next = { ...prev };
        next[targetStage] = (next[targetStage] || []).filter(c => c.id !== contactId);
        next[oldStage] = [...(next[oldStage] || []), draggedContact!];
        return next;
      });
      const message = pipelineMoveErrorMessage(draggedContact.businessName, targetStage, err);
      setActionError(message);
      setMoveRetry({ contact: { ...draggedContact, stage: oldStage }, stage: targetStage });
      toast(message, 'error');
      if (err instanceof ApiError && err.status === 409) void loadPipeline();
    }
  };

  const handleMoveStage = async (contact: PipelineContact, newStage: string) => {
    if (!isContactStage(newStage) || !allowedContactTargets(contact.stage).includes(newStage)) {
      setActionError(contactStageErrorMessage({ code: 'system_only' }, contact.businessName));
      return;
    }
    const oldStage = contact.stage || 'identifie';

    // Optimistic update
    setPipelineData(prev => {
      const next = { ...prev };
      next[oldStage] = (next[oldStage] || []).filter(c => c.id !== contact.id);
      next[newStage] = [...(next[newStage] || []), { ...contact, stage: newStage }];
      return next;
    });

    try {
      await api.contacts.update(contact.id, { stage: newStage });
      setActionError(null);
      setMoveRetry(null);
      toast(`Déplacé vers "${STAGES[newStage]?.label}"`, 'success');
    } catch (err) {
      const message = pipelineMoveErrorMessage(contact.businessName, newStage, err);
      setActionError(message);
      setMoveRetry({ contact: { ...contact, stage: oldStage }, stage: newStage });
      toast(message, 'error');
      if (err instanceof ApiError && err.status === 409) void loadPipeline();
      // Rollback
      setPipelineData(prev => {
        const next = { ...prev };
        next[newStage] = (next[newStage] || []).filter(c => c.id !== contact.id);
        next[oldStage] = [...(next[oldStage] || []), contact];
        return next;
      });
    }
  };

  // Nombre de CARTES chargées, utilisé uniquement pour expliquer le plafond
  // d'affichage. Les totaux viennent de `metrics` / `columnTotals`, jamais de
  // `total - visibleCount` : cette soustraction était la cause du faux
  // « 1805 signés ou perdus sont masqués ».
  const visibleCount = Object.values(pipelineData).reduce((sum, cols) => sum + cols.length, 0);
  const excluded = metrics?.exclusions.open;
  const hiddenColumns = COLUMNS_SHOWN.filter((s) => (pipelineData[s] || []).length === 0 && total > 0);
  const viewState = pipelineViewState(loading, visibleCount, loadError);
  const updatedAt = pipelineUpdatedLabel(lastLoadedAt);

  if (viewState === 'loading') {
    return (
      <div className="flex items-center justify-center h-64">
        <p className="text-muted-foreground">Chargement...</p>
      </div>
    );
  }

  // Aucune donnée ET une erreur : page d'erreur avec reprise. Surtout pas
  // « Aucun prospect à afficher », qui accuserait le portefeuille.
  if (viewState === 'error') {
    return (
      <div className="space-y-6">
        <ErrorState
          title="Impossible de charger le pipeline"
          description={`${loadError ?? 'Le pipeline n’a pas pu être chargé.'}${
            updatedAt ? ` Dernière mise à jour réussie à ${updatedAt}.` : ''
          }`}
          onRetry={() => void loadPipeline()}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex min-h-[44px] items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={includeTerminal}
            onChange={(e) => setIncludeTerminal(e.target.checked)}
            className="h-4 w-4 rounded border-input"
          />
          Inclure les prospects signés et perdus
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm text-muted-foreground">
            {visibleCount} affiché{visibleCount > 1 ? 's' : ''} sur {total} prospect{total > 1 ? 's' : ''}
          </p>
          {/* L'écran unique des affaires remplace `/deals` : même lien
              contextuel, cible à jour si ce composant était remonté un jour. */}
          <Button asChild variant="outline" size="sm">
            <Link to="/affaires">Voir les affaires</Link>
          </Button>
        </div>
      </div>

      {/* Un rafraîchissement raté conserve les cartes déjà affichées : le
          bandeau daté s'ajoute au tableau. */}
      {loadError && viewState === 'board' && (
        <ErrorState
          variant="inline"
          title="Impossible d’actualiser le pipeline"
          description={`${loadError}${
            updatedAt ? ` Dernière mise à jour réussie à ${updatedAt}.` : ''
          }`}
          onRetry={() => void loadPipeline()}
        />
      )}

      {actionError && (
        <ErrorState
          variant="inline"
          title="Déplacement non enregistré"
          description={actionError}
          onRetry={moveRetry ? () => {
            const retry = moveRetry;
            setMoveRetry(null);
            setActionError(null);
            void handleMoveStage(retry.contact, retry.stage);
          } : undefined}
          retryLabel="Réessayer le déplacement"
        />
      )}

      {!includeTerminal && excluded && (excluded.terminal + excluded.dnc + excluded.missingPhone) > 0 && (
        <p className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
          Le tableau affiche {total.toLocaleString('fr-CH')} prospect{total > 1 ? 's' : ''} joignable
          {total > 1 ? 's' : ''} et hors DNC, sur les cinq étapes ouvertes. Exclus du tableau :{' '}
          {excluded.terminal.toLocaleString('fr-CH')} signé{excluded.terminal > 1 ? 's' : ''} ou perdu
          {excluded.terminal > 1 ? 's' : ''}, {excluded.dnc.toLocaleString('fr-CH')} DNC et{' '}
          {excluded.missingPhone.toLocaleString('fr-CH')} sans téléphone. Le portefeuille complet compte{' '}
          {(metrics?.totals.portfolio ?? 0).toLocaleString('fr-CH')} prospect
          {(metrics?.totals.portfolio ?? 0) > 1 ? 's' : ''}.
        </p>
      )}
      {includeTerminal && metrics && (metrics.totals.dnc > 0 || metrics.totals.missingPhone > 0) && (
        <p className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
          Étapes terminales incluses. Restent hors du tableau :{' '}
          {metrics.totals.dnc.toLocaleString('fr-CH')} prospect{metrics.totals.dnc > 1 ? 's' : ''} DNC et{' '}
          {metrics.totals.missingPhone.toLocaleString('fr-CH')} sans téléphone (toutes étapes confondues).
        </p>
      )}
      {total > visibleCount && (
        <p className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
          {visibleCount.toLocaleString('fr-CH')} carte{visibleCount > 1 ? 's' : ''} chargée
          {visibleCount > 1 ? 's' : ''} sur {total.toLocaleString('fr-CH')} prospect{total > 1 ? 's' : ''}
          {' '}(au plus 50 par colonne). Les badges de colonne affichent le total complet ; la page
          Prospects permet de parcourir la liste entière.
        </p>
      )}
      {viewState === 'empty' && hiddenColumns.length === 0 && (
        <p className="text-sm text-muted-foreground">Aucun prospect à afficher.</p>
      )}
      <div className="flex gap-4 overflow-x-auto pb-4">
        {stageOrder.map((stage) => {
          if (!includeTerminal && TERMINAL_STAGES.includes(stage)) return null;
          const stageInfo = STAGES[stage];
          const contacts = pipelineData[stage] || [];
          const isDragOver = dragOverStage === stage;
          const columnTotal = columnTotals[stageOrder.indexOf(stage)] ?? contacts.length;

          return (
            <div key={stage} className="min-w-[280px] flex-shrink-0">
              <Card
                className={`h-full transition-colors ${
                  isDragOver ? 'border-primary border-2 bg-primary/5' : ''
                }`}
                onDragOver={(e) => handleDragOver(e, stage)}
                onDragLeave={handleDragLeave}
                onDrop={(e) => handleDrop(e, stage)}
              >
                <CardHeader className="pb-3">
                  <div className="flex items-center justify-between">
                    <CardTitle className="text-sm font-medium">
                      {stageInfo?.label || stage}
                    </CardTitle>
                    <Badge variant="secondary">{columnTotal}</Badge>
                  </div>
                </CardHeader>
                <CardContent className="pt-0">
                  <div className="space-y-2 max-h-[500px] overflow-y-auto">
                    {contacts.slice(0, MAX_CARDS_PER_COLUMN).map((contact) => (
                      <Link
                        key={contact.id}
                        to={`/contacts/${contact.id}`}
                        draggable
                        onDragStart={(e) => handleDragStart(e, contact)}
                        onDragEnd={handleDragEnd}
                        className={`block p-3 rounded-lg border bg-background transition-all duration-200 hover:-translate-y-0.5 hover:shadow-card-hover cursor-grab active:cursor-grabbing dark:hover:shadow-card-dark-hover ${
                          draggedContact?.id === contact.id ? 'dragging' : ''
                        }`}
                      >
                        <p className="text-sm font-medium">{contact.businessName}</p>
                        {contact.contactName && (
                          <p className="text-xs text-muted-foreground mt-1">{contact.contactName}</p>
                        )}
                        {contact.phone && (
                          <p className="text-xs text-muted-foreground">{contact.phone}</p>
                        )}
                        {(() => {
                          const openIndex = OPEN_CONTACT_STAGES.indexOf(stage as any);
                          const prevStage = openIndex > 0 ? OPEN_CONTACT_STAGES[openIndex - 1] : null;
                          const nextStage = openIndex >= 0 && openIndex < OPEN_CONTACT_STAGES.length - 1
                            ? OPEN_CONTACT_STAGES[openIndex + 1]
                            : null;
                          return (
                            <div className="flex items-center gap-1 mt-2">
                              {prevStage && (
                                <button
                                  onClick={(e) => { e.preventDefault(); e.stopPropagation(); handleMoveStage(contact, prevStage); }}
                                  className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded bg-muted text-xs transition-colors hover:bg-muted/80 active:scale-[0.98]"
                                  title={`Déplacer vers ${STAGES[prevStage]?.label}`}
                                  aria-label={`Déplacer vers ${STAGES[prevStage]?.label}`}
                                >
                                  <ChevronLeft className="h-3 w-3" />
                                </button>
                              )}
                              {nextStage && (
                                <button
                                  onClick={(e) => { e.preventDefault(); e.stopPropagation(); handleMoveStage(contact, nextStage); }}
                                  className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded bg-muted text-xs transition-colors hover:bg-muted/80 active:scale-[0.98]"
                                  title={`Déplacer vers ${STAGES[nextStage]?.label}`}
                                  aria-label={`Déplacer vers ${STAGES[nextStage]?.label}`}
                                >
                                  <ChevronRight className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          );
                        })()}
                      </Link>
                    ))}
                    {contacts.length === 0 && (
                      <p className="text-xs text-muted-foreground text-center py-4">
                        Aucun prospect
                      </p>
                    )}
                    {columnTotal > MAX_CARDS_PER_COLUMN && (
                      <Link
                        to="/contacts"
                        className="block rounded-lg border border-dashed border-border px-3 py-2 text-center text-xs text-muted-foreground hover:bg-muted"
                      >
                        + {columnTotal - MAX_CARDS_PER_COLUMN} autre{columnTotal - MAX_CARDS_PER_COLUMN > 1 ? 's' : ''}
                        {' '}dans cette étape — voir dans Prospects
                      </Link>
                    )}
                  </div>
                </CardContent>
              </Card>
            </div>
          );
        })}
      </div>
    </div>
  );
}
