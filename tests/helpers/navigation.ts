/**
 * Constantes de STRUCTURE de la navigation, partagées par les tests.
 *
 * L'audit F2 a ramené les 16 entrées admin à trois groupes. Ces valeurs sont
 * figées ICI plutôt que répétées dans chaque fichier : ajouter/retirer une
 * entrée ou renommer un groupe ne doit casser qu'un seul endroit.
 */
export const ADMIN_NAV_ENTRY_COUNT = 18;

/** Ordre d'affichage des groupes admin (celui de la première entrée). */
export const ADMIN_NAV_SECTIONS = [
  'Piloter',
  'Équipe & formation',
  'Système',
] as const;
