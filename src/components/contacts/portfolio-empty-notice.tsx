import React from 'react';
import { Inbox, RefreshCw, RotateCcw, ShieldQuestion } from 'lucide-react';
import { Card, CardContent } from '../ui/card';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { SHARED_QUEUE_RULE, VISIBILITY_RULE_REP } from '../../lib/api';
import { cn } from '../../lib/utils';

interface PortfolioEmptyNoticeProps {
  /**
   * Un filtre est actif. Le vide vient alors de la COMBINAISON de filtres, pas
   * du portefeuille : les deux cas ne doivent pas se lire pareil, sinon on
   * annonce « vous n'avez rien » à quelqu'un qui en a.
   */
  filtered?: boolean;
  /**
   * Le lecteur est administrateur. L'admin voit TOUS les portefeuilles et la
   * file partagée : son cas vide n'est jamais « on ne vous a rien donné ».
   */
  isAdmin?: boolean;
  /** Proposé seulement quand `filtered` : remet la vue à zéro. */
  onResetFilters?: () => void;
  /** Toujours disponible : relance le chargement sans changer les filtres. */
  onRefresh?: () => void;
  className?: string;
}

/**
 * Le portefeuille vide d'un rep — cas normal, pas une panne.
 *
 * L'écran ne doit ni laisser une page blanche, ni écrire « aucun prospect
 * trouvé », qui se lit comme un prospect manquant. Un rep sans portefeuille est
 * un cas de départ attendu : la règle dit qu'il ne voit QUE ce qui lui est
 * affecté, donc « rien » est une situation régulière tant que l'administrateur
 * ne lui a rien confié.
 *
 * Le message dit donc CE QUI MANQUE et QUI PEUT LE DONNER. Il ne dit rien de
 * la file partagée : la nommer n'apporterait rien au rep et le pousserait à
 * chercher une porte d'entrée qui n'existe pas. La règle est rappelée par
 * `VISIBILITY_RULE_REP`, qui promet exactement ce que l'écran montre.
 */
export function PortfolioEmptyNotice({
  filtered = false,
  isAdmin = false,
  onResetFilters,
  onRefresh,
  className,
}: PortfolioEmptyNoticeProps) {
  const title = filtered
    ? 'Aucun prospect ne correspond à ces filtres'
    : isAdmin
      ? 'Aucun prospect actif dans la base'
      : 'Aucun prospect ne vous est encore attribué';

  const body = filtered
    ? isAdmin
      ? 'Aucun prospect ne correspond à cette combinaison de filtres. Retirez-les pour revoir tous les portefeuilles et la file partagée.'
      : 'Votre portefeuille n’est peut-être pas vide : c’est la combinaison de filtres qui ne rend rien.'
    : isAdmin
      ? 'La base ne contient aucun prospect actif. Importez un fichier pour commencer à travailler.'
      : 'C’est un cas de départ normal : beaucoup de reps n’ont pas encore reçu de prospects. Demandez à votre administrateur de vous en confier — il le fait depuis la page Prospects, avec le menu « Affecter un lot ».';

  return (
    <Card className={cn('border-dashed', className)}>
      <CardContent className="p-0">
        <EmptyState
          icon={Inbox}
          title={title}
          description={body}
          className="border-0"
          action={
            filtered && onResetFilters ? (
              <Button type="button" variant="outline" size="sm" onClick={onResetFilters}>
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                Retirer tous les filtres
              </Button>
            ) : onRefresh ? (
              <Button type="button" variant="outline" size="sm" onClick={onRefresh}>
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Actualiser la liste
              </Button>
            ) : undefined
          }
        >
          <p className="flex max-w-xl items-start gap-2 rounded-md border border-dashed px-3 py-2 text-left text-xs text-muted-foreground">
            <ShieldQuestion className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
            <span>{isAdmin ? SHARED_QUEUE_RULE : VISIBILITY_RULE_REP}</span>
          </p>
        </EmptyState>
      </CardContent>
    </Card>
  );
}
