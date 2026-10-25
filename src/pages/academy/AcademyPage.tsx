import React from 'react';
import { AcademyV2Page } from './AcademyV2Page';

/**
 * POINT D'ENTRÉE DE L'ACADÉMIE.
 *
 * Depuis l'intégration du pack Prospection Academy v1.0.0, `/training` monte
 * l'interface V2 : catalogue multi-locale, leçons, quiz à tirage, réponses
 * ouvertes, cas décisionnels, simulations et examens A/B.
 *
 * Le parcours historique reste accessible — il n'est ni supprimé ni remplacé
 * silencieusement — via « Programme actuel » tant que la V2 n'est pas publiée
 * pour la locale de l'agent. Ses composants restent exportés ici pour les
 * tests existants (`tests/e2e/training.spec.ts`) : leur contrat d'écran n'a
 * pas changé.
 */
export {
  AcademyCatalogView,
  AcademyModuleView,
  CertificationStateCard,
  LessonList,
  ModuleStatusBadge,
  QuizPanel,
  QuizResultPanel,
  RoleplayPanel,
  TrainingModuleCard,
  TrainingProgressBar,
  TrainingRequiredBanner,
  LegacyAcademyPage,
  type RoleplaySubmitInput,
} from './LegacyAcademyPage';

export function AcademyPage() {
  return <AcademyV2Page />;
}
