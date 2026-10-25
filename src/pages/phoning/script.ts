/**
 * SCRIPT CONTEXTUEL DU POSTE D'APPEL.
 *
 * Volontairement court : l'agent lit l'ouverture, reconnaît l'objection, et
 * repart sur une action concrète. Un script de 40 lignes ne se lit pas en
 * appel ; ces trois objections sont celles que le terrain rencontre le plus.
 */

export interface ScriptObjection {
  id: string;
  label: string;
  reply: string;
}

export const SCRIPT_OBJECTIONS: ScriptObjection[] = [
  {
    id: 'pas_de_temps',
    label: '« Je n’ai pas le temps »',
    reply:
      'Je comprends, je serai très bref : deux questions, et si ce n’est pas pertinent je ne vous rappelle plus. Vous êtes bien ouvert en ce moment ?',
  },
  {
    id: 'deja_equipe',
    label: '« On a déjà quelqu’un »',
    reply:
      'Très bien. La plupart de nos clients avaient aussi un prestataire : nous venons justement comparer sur un point précis, sans engagement. Je peux vous montrer en 10 minutes ce qui se fait aujourd’hui ?',
  },
  {
    id: 'trop_cher',
    label: '« C’est trop cher »',
    reply:
      'C’est le bon sujet à mettre sur la table. Le prix dépend surtout de ce que vous voulez couvrir : je vous propose de regarder ensemble ce qui rapporte vraiment, plutôt qu’une offre standard.',
  },
];

/**
 * Ouverture générique contextualisée : nom, ville et activité évitent le
 * « je vous appelle pour votre site » qui fait raccrocher.
 */
export function buildOpener(contact: {
  businessName?: string | null;
  city?: string | null;
  activity?: string | null;
}): string {
  const name = contact.businessName?.trim() || 'Bonjour';
  const city = contact.city?.trim();
  const activity = contact.activity?.trim();
  const place = city ? ` à ${city}` : '';
  const business = activity ? ` dans le secteur ${activity}` : '';

  return `Bonjour, je suis bien chez ${name}${place} ? Je vous appelle au sujet de votre visibilité${business}. J’ai deux minutes pour vous poser deux questions, et je vous dis franchement si je peux aider — ou pas.`;
}

/**
 * Rappel de la prochaine action. Au moment du compte rendu, la date n'est pas
 * encore saisie : le texte doit pousser à la fixer, pas inventer une échéance.
 */
export function buildNextActionReminder(nextStepAt: string | null | undefined): string {
  if (nextStepAt) {
    return `Suite déjà planifiée. Vérifiez-la avant d’enregistrer : une date passée ne relancera personne.`;
  }
  return `Avant de raccrocher : notez QUI fait QUOI et QUAND. Une promesse sans date est une promesse perdue.`;
}
