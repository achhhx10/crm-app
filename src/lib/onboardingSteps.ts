import type { OnboardingStepKey } from './api';

/**
 * PRISE EN MAIN — définition pure des étapes.
 *
 * Une étape = une route, une ou plusieurs ancres `data-tour`, une consigne qui
 * dit exactement où cliquer, et un mode de validation. L'orchestrateur ne
 * connaît que ce contrat : ajouter une étape ne le modifie pas.
 *
 * `route` sert à savoir si l'étape est affichable sur la page courante.
 * `href` est la destination utilisée quand l'orchestrateur doit naviguer
 * lui-même (étapes sans clic de navigation).
 * `actionSelectors` sont les éléments dont le clic valide l'étape ; le premier
 * visible reçoit le spotlight.
 */
export type OnboardingStepDef = {
  key: OnboardingStepKey;
  title: string;
  where: string;
  action: string;
  why: string;
  hint: string;
  route: string;
  href: string;
  anchors?: string[];
  actionSelectors?: string[];
  validation: 'welcome' | 'click' | 'event';
  eventKey?: string;
  blocking: boolean;
};

export const ONBOARDING_STEPS: readonly OnboardingStepDef[] = [
  {
    key: 'welcome',
    title: 'Bienvenue dans votre espace',
    where: 'Vous êtes sur Ma journée.',
    action: 'Cliquez sur « Commencer ».',
    why: 'En 10 minutes, on vous montre où tout se trouve et comment faire votre première journée. Vous pouvez mettre en pause : la visite reprendra où vous l’avez laissée.',
    hint: 'La visite commence par votre espace de travail.',
    route: '/today',
    href: '/today',
    validation: 'welcome',
    blocking: true,
  },
  {
    key: 'workspace',
    title: 'Votre espace de travail',
    where: 'La barre latérale, à gauche (ou la barre d’onglets sur téléphone).',
    action: 'Cliquez sur « Ma journée ».',
    why: 'Agir : Ma journée, Prospection, Relances & suivi. Vendre : Mes prospects, Ventes. Apprendre : Formation. Équipe : Messagerie.',
    hint: 'Ma journée est la première entrée du groupe Agir.',
    route: '/today',
    href: '/today',
    anchors: ['[data-tour="nav"]', '[data-tour="mobile-nav"]'],
    actionSelectors: ['[data-tour="nav-today"]', '[data-tour="mobile-nav-today"]'],
    validation: 'click',
    blocking: true,
  },
  {
    key: 'today',
    title: 'Votre priorité du jour',
    where: 'La carte Priorité du jour, en haut de Ma journée.',
    action: 'Cliquez sur « Appeler ».',
    why: 'Le chiffre est le nombre de fiches à traiter aujourd’hui. Appeler ouvre le poste avec la première fiche. La carte Mon lot rappelle vos 30 jours, votre couverture et vos appels de la semaine.',
    hint: 'Le bouton Appeler est dans la carte Priorité, pas dans le menu.',
    route: '/today',
    href: '/phoning',
    anchors: ['[data-tour="today-priority-call"]'],
    actionSelectors: ['[data-tour="today-priority-call"]'],
    validation: 'click',
    blocking: true,
  },
  {
    key: 'phoning',
    title: 'Le poste d’appel — démonstration',
    where: 'La fiche à gauche, le script au centre, le compte rendu à droite.',
    action: 'Cliquez sur « Démarrer l’appel de démonstration ».',
    why: 'Même disposition que le poste réel, mais aucun numéro n’est composé et aucune statistique n’est créée. Prenez le temps de lire le script et les objections.',
    hint: 'Le bouton de démonstration est sous la fiche du prospect.',
    route: '/onboarding/demo',
    href: '/onboarding/demo',
    anchors: ['[data-tour="demo-start"]'],
    actionSelectors: ['[data-tour="demo-start"]'],
    validation: 'click',
    blocking: true,
  },
  {
    key: 'phoning-report',
    title: 'Le compte rendu',
    where: 'La carte « Résultat & suite », à droite du poste de démonstration.',
    action: 'Choisissez un résultat, écrivez une note, fixez la date, puis cliquez sur « Enregistrer le compte rendu ».',
    why: 'C’est le geste le plus important de la prospection : il met la fiche à jour, crée la prochaine action et alimente le suivi. En démonstration, il ne touche aucune donnée réelle.',
    hint: 'Le formulaire s’ouvre après « Terminer l’appel ».',
    route: '/onboarding/demo',
    href: '/onboarding/demo',
    anchors: ['[data-tour="demo-disposition"]'],
    validation: 'event',
    eventKey: 'demo-report-saved',
    blocking: true,
  },
  {
    key: 'contacts',
    title: 'Trouver un prospect',
    where: 'La barre de contrôle de Mes prospects : recherche, vue, étape, filtres.',
    action: 'Cliquez sur « Tous ».',
    why: 'La recherche va vite pour un nom. « À appeler » garde les fiches du jour, « Tous » montre tout le portefeuille. Le bouton Filtres ouvre les critères avancés : ville, site, langue, avis.',
    hint: '« À appeler » et « Tous » sont les deux boutons au milieu de la barre.',
    route: '/contacts',
    href: '/contacts',
    anchors: ['[data-tour="contacts-toolbar"]'],
    actionSelectors: ['[data-tour="contacts-view-all"]'],
    validation: 'click',
    blocking: true,
  },
  {
    key: 'contacts-table',
    title: 'Lire la liste',
    where: 'La dernière colonne du tableau des prospects.',
    action: 'Cliquez sur le chevron d’actions en bout de ligne.',
    why: 'Les colonnes sont toujours les mêmes : Prospect, Téléphone, Ville, Étape, Propriétaire, Suivi, Actions. Le menu de ligne permet d’appeler, d’ouvrir la fiche ou de masquer sans quitter la liste.',
    hint: 'Le bouton d’actions est le chevron tout à droite de la ligne.',
    route: '/contacts',
    href: '/contacts',
    anchors: ['[data-tour="contact-row-menu"]'],
    actionSelectors: ['[data-tour="contact-row-menu"]'],
    validation: 'click',
    blocking: true,
  },
  {
    key: 'prospect-drawer',
    title: 'Ouvrir la fiche prospect',
    where: 'Le menu d’actions de la ligne.',
    action: 'Ouvrez le menu puis cliquez sur « Ouvrir le panneau prospect ».',
    why: 'La fiche s’ouvre sans quitter la liste. On y retrouve l’historique, les coordonnées, la prochaine action et les notes.',
    hint: 'Le chevron ouvre le menu ; l’entrée « Ouvrir le panneau prospect » ouvre la fiche.',
    route: '/contacts',
    href: '/contacts',
    // Le conteneur du menu n'existe qu'une fois le menu ouvert : l'ancre doit
    // être le chevron lui-même, sinon l'étape ne peut jamais se résoudre.
    anchors: ['[data-tour="contact-row-menu"]'],
    validation: 'event',
    eventKey: 'prospect-drawer-open',
    blocking: false,
  },
  {
    key: 'prospect-tabs',
    title: 'Les onglets de la fiche',
    where: 'Le haut du panneau prospect.',
    action: 'Cliquez sur l’onglet « Activité ».',
    why: 'Vue d’ensemble pour la prochaine action, Activité pour l’historique des appels, Notes pour le contexte, Coaching pour les retours.',
    hint: 'Les onglets sont en haut du panneau, sous le nom du prospect.',
    route: '/contacts',
    href: '/contacts',
    anchors: ['[data-tour="prospect-tabs"]'],
    actionSelectors: ['[data-tour="prospect-tabs"]'],
    validation: 'click',
    blocking: true,
  },
  {
    key: 'portfolio-rules',
    title: 'Les règles du portefeuille',
    where: 'La page Règles de portefeuille, accessible depuis la carte Mon lot.',
    action: 'Répondez aux trois questions du quiz.',
    why: 'Six règles décident de votre lot : 30 jours, 80 % de couverture, 100 appels par semaine, 300 conseillés, les congés qui gèlent les compteurs, la désassignation des fiches non travaillées.',
    hint: 'Le quiz est en bas de la page, après les six règles.',
    route: '/regles-portefeuille',
    href: '/regles-portefeuille',
    anchors: ['[data-tour="rules-quiz"]'],
    validation: 'event',
    eventKey: 'rules-quiz-passed',
    blocking: true,
  },
  {
    key: 'followups',
    title: 'Les relances',
    where: 'Le menu Agir, puis Relances & suivi.',
    action: 'Cliquez sur « Reporter », puis sur « Demain », sur une relance.',
    why: 'Les relances dues sont regroupées ici. Reporter décale la prochaine action sans ouvrir la fiche.',
    hint: 'La liste des relances est au-dessus, avec un bouton Reporter par ligne.',
    route: '/followups',
    href: '/followups',
    anchors: ['[data-tour="followup-postpone"]'],
    actionSelectors: ['[data-tour="followup-postpone"]'],
    validation: 'event',
    eventKey: 'followup-postponed',
    blocking: false,
  },
  {
    key: 'deals',
    title: 'Les ventes',
    where: 'Le menu Vendre, puis Ventes.',
    action: 'Cliquez sur le crayon « Modifier » de la première affaire.',
    why: 'Une affaire regroupe le montant, l’étape et la signature. Une fiche prospect peut devenir une affaire ; le suivi commercial vit ici.',
    hint: 'Les affaires sont les cartes du tableau, au centre de l’écran.',
    route: '/affaires',
    href: '/affaires',
    anchors: ['[data-tour="deal-open"]'],
    actionSelectors: ['[data-tour="deal-open"]'],
    validation: 'event',
    eventKey: 'deal-open',
    blocking: false,
  },
  {
    key: 'chat',
    title: 'La messagerie',
    where: 'Le menu Équipe, puis Messagerie.',
    action: 'Envoyez un message dans la conversation.',
    why: 'La messagerie sert aux échanges d’équipe. Un message peut être signalé à la modération ; une opportunité se remonte depuis la fiche prospect.',
    hint: 'La zone de saisie est en bas de la conversation.',
    route: '/chat',
    href: '/chat',
    // Sur téléphone la messagerie s'ouvre sur la liste des canaux ; le
    // composeur n'existe qu'une fois une conversation ouverte.
    anchors: ['[data-tour="chat-composer"]', '[data-tour="chat-channels"]'],
    actionSelectors: ['[data-tour="chat-composer"]'],
    validation: 'event',
    eventKey: 'chat-message-sent',
    blocking: false,
  },
] as const;

export const ONBOARDING_TOTAL = ONBOARDING_STEPS.length;

export function onboardingStep(key: string): OnboardingStepDef | undefined {
  return ONBOARDING_STEPS.find((step) => step.key === key);
}

export function nextOnboardingStep(key: string): OnboardingStepDef | undefined {
  const index = ONBOARDING_STEPS.findIndex((step) => step.key === key);
  return index >= 0 ? ONBOARDING_STEPS[index + 1] : undefined;
}

export function onboardingStepNumber(key: string): number {
  const index = ONBOARDING_STEPS.findIndex((step) => step.key === key);
  return index >= 0 ? index + 1 : 0;
}
