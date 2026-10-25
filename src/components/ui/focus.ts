/**
 * Traitement de focus UNIQUE de l'application.
 *
 * Boutons, liens de navigation et onglets partagent exactement le même
 * indicateur : anneau de 2 px sur le token `--ring`, avec un décalage sur le
 * fond de page. Un seul style évite qu'un onglet « maison » perde son focus
 * clavier au milieu d'un écran.
 */
export const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background';
