/**
 * CONTRAT UI DE LA MACHINE PROSPECT.
 *
 * Le manifeste vit dans `server/domain/contact.machine.ts` : ce module ne fait
 * que le réexporter pour le client. Aucun composant ne doit redéclarer la liste
 * des étapes ou une règle de terminalité — sinon l'UI et le serveur divergent.
 *
 * Vite bundle ce fichier pur (aucun import Node/base) ; c'est le même code que
 * celui exécuté par l'API.
 */
import {
  manualContactTargets,
  normalizeContactStage,
  type ContactStage,
} from '../../server/domain/contact.machine';

export {
  CONTACT_EVENTS,
  CONTACT_LIFECYCLE_STATES,
  CONTACT_MACHINE_MANIFEST,
  CONTACT_STAGES,
  CONTACT_STAGE_LABELS,
  CONTACT_STATES,
  CONTACT_TRANSITIONS,
  OPEN_CONTACT_STAGES,
  TERMINAL_CONTACT_STAGES,
  allowedContactTargets,
  contactStageLabel,
  contactStateLabel,
  findContactTransition,
  isContactStage,
  isContactState,
  isContactLifecycleState,
  isOpenContactStage,
  isTerminalContactStage,
  manualContactTargets,
  normalizeContactStage,
  type ContactEvent,
  type ContactLifecycleState,
  type ContactMachineManifest,
  type ContactStage,
  type ContactState,
  type ContactTargetOptions,
  type ContactTransitionDefinition,
} from '../../server/domain/contact.machine';

interface StageErrorShape {
  status?: number;
  code?: string;
  message?: string;
  payload?: Record<string, unknown> | null;
}

/**
 * Message FR d'un refus de transition. Jamais un « erreur inconnue » : chaque
 * code stable de la machine a une phrase qui dit QUOI faire.
 */
export function contactStageErrorMessage(
  error: unknown,
  businessName?: string | null,
): string {
  const candidate = error as StageErrorShape | null;
  const code = candidate?.code
    ?? (typeof candidate?.payload?.code === 'string' ? candidate.payload.code : null);
  const name = businessName ? `« ${businessName} »` : 'Ce prospect';
  const serverMessage = candidate?.message
    || (typeof candidate?.payload?.error === 'string' ? candidate.payload.error : '');

  switch (code) {
    case 'contact_merged':
      return `${name} a été fusionné avec un autre prospect : son étape ne peut plus être modifiée.`;
    case 'contact_anonymized':
      return `${name} a été anonymisé (RGPD) : son étape ne peut plus être modifiée.`;
    case 'system_only':
      return `${name} ne peut être marqué signé ou perdu que par la clôture d’une vente, dans Affaires.`;
    case 'stale_state':
      return `L’étape de ${name} a changé entre-temps. La fiche a été actualisée : vérifiez la nouvelle étape avant de réessayer.`;
    case 'invalid_transition': {
      const current = typeof candidate?.payload?.current === 'string'
        ? candidate.payload.current
        : null;
      if (current === 'signe' || current === 'perdu') {
        return `Étape finale : rouvrir ${name} n’est pas possible.`;
      }
      return serverMessage || `Cette étape n’est pas atteignable depuis l’étape actuelle de ${name}.`;
    }
    case 'idempotency_conflict':
      return `Cette action a déjà été appliquée avec une autre intention. Rechargez ${name} avant de réessayer.`;
    case 'invalid_target':
      return `L’étape demandée est inconnue : le changement de ${name} n’a pas été enregistré.`;
    case 'not_found':
      return `${name} n’existe plus : rechargez la liste des prospects.`;
    default:
      return serverMessage || `Le changement d’étape de ${name} a été refusé.`;
  }
}

/**
 * Options d'un sélecteur d'étape : l'étape actuelle + les cibles manuelles.
 * Une étape terminale n'a aucune cible : le sélecteur doit être désactivé.
 */
export function manualStageOptions(current: string | null | undefined): ContactStage[] {
  const normalized = normalizeContactStage(current);
  if (!normalized) return [];
  return [normalized, ...manualContactTargets(normalized)];
}
