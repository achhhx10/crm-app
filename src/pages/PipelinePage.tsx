import React, { useEffect, useState } from 'react';
import { api, type ContactMetrics } from '../lib/api';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { STAGES } from '../lib/utils';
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
  const { toast } = useToast();

  useEffect(() => {
    loadPipeline();
  }, [includeTerminal]);

  const loadPipeline = async () => {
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
    } catch (err) {
      console.error('Pipeline load error:', err);
      toast('Erreur : impossible de charger le pipeline', 'error');
    } finally {
      setLoading(false);
    }
  };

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
    } catch (err) {
      console.error('Erreur lors du déplacement:', err);
      setPipelineData(prev => {
        const next = { ...prev };
        next[targetStage] = (next[targetStage] || []).filter(c => c.id !== contactId);
        next[oldStage] = [...(next[oldStage] || []), draggedContact!];
        return next;
      });
    }
  };

  const handleMoveStage = async (contact: PipelineContact, newStage: string) => {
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
      toast(`Déplacé vers "${STAGES[newStage]?.label}"`, 'success');
    } catch (err) {
      toast('Erreur lors du déplacement', 'error');
      // Rollback
      setPipelineData(prev => {
        const next = { ...prev };
        next[newStage] = (next[newStage] || []).filter(c => c.id !== contact.id);
        next[oldStage] = [...(next[oldStage] || []), contact];
        return next;
      });
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <p className="text-muted-foreground">Chargement...</p>
      </div>
    );
  }

  // Nombre de CARTES chargées, utilisé uniquement pour expliquer le plafond
  // d'affichage. Les totaux viennent de `metrics` / `columnTotals`, jamais de
  // `total - visibleCount` : cette soustraction était la cause du faux
  // « 1805 signés ou perdus sont masqués ».
  const visibleCount = Object.values(pipelineData).reduce((sum, cols) => sum + cols.length, 0);
  const excluded = metrics?.exclusions.open;
  const hiddenColumns = COLUMNS_SHOWN.filter((s) => (pipelineData[s] || []).length === 0 && total > 0);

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
        <p className="text-sm text-muted-foreground">
          {visibleCount} affiché{visibleCount > 1 ? 's' : ''} sur {total} prospect{total > 1 ? 's' : ''}
        </p>
      </div>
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
      {loading ? (
        <p className="text-muted-foreground animate-pulse">Chargement du pipeline…</p>
      ) : visibleCount === 0 && hiddenColumns.length === 0 ? (
        <p className="text-sm text-muted-foreground">Aucun prospect à afficher.</p>
      ) : null}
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
                          const prevStageIndex = stageOrder.indexOf(stage) - 1;
                          const nextStageIndex = stageOrder.indexOf(stage) + 1;
                          const prevStage = prevStageIndex >= 0 ? stageOrder[prevStageIndex] : null;
                          const nextStage = nextStageIndex < stageOrder.length ? stageOrder[nextStageIndex] : null;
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
