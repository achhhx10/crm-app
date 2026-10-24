import type {
  QueuePreview,
  QueuePreviewLead,
  TrainingGateDetail,
  TrainingGateMissing,
  TrainingGatePayload,
} from '../../lib/api';

/**
 * ============================================================================
 * GATE DE FORMATION — CÔTÉ POSTE D'APPEL
 * ============================================================================
 *
 * Le serveur refuse `/api/queue/next` et `/api/calls/sessions/start` à un
 * agent sans certification N1 (403, `error: 'training_required'`). Le cockpit
 * ne se contente pas de constater le refus : il EXPLIQUE ce qui manque, propose
 * de reprendre le parcours, et montre — en LECTURE SEULE — ce qui attend
 * l'agent dans la file.
 *
 * POURQUOI UN MODULE À PART : ce module ne contient que de la LOGIQUE PURE
 * (classer une erreur, traduire « ce qui manque » en phrases). Les TYPES
 * viennent de `src/lib/api.ts` — le contrat partagé — et l'aperçu se charge
 * par `api.queue.preview()` : plus aucun appel réseau hors client d'API.
 */

export type { QueuePreview, QueuePreviewLead, TrainingGateDetail, TrainingGateMissing, TrainingGatePayload };

/** Code d'erreur STABLE du gate : c'est lui qu'on teste, pas le libellé. */
export const TRAINING_REQUIRED_ERROR = 'training_required';

/**
 * Le corps reçu est-il bien celui du gate de formation ?
 *
 * Un 403 peut aussi venir d'une autre règle (rôle, accès interdit). On ne
 * veut pas afficher « Formation requise » pour un refus de rôle.
 */
export function isTrainingRequiredPayload(payload: unknown): payload is TrainingGatePayload {
  if (!payload || typeof payload !== 'object') return false;
  const candidate = payload as Partial<TrainingGatePayload>;
  if (candidate.error !== TRAINING_REQUIRED_ERROR) return false;
  const missing = candidate.missing;
  return (
    typeof missing === 'object' &&
    missing !== null &&
    Array.isArray(missing.modules) &&
    Array.isArray(missing.quizzes) &&
    typeof missing.roleplays === 'number'
  );
}

/**
 * Phrases lisibles pour ce qui manque.
 *
 * On préfère les `labels` du serveur (déjà rédigés en français, et cohérents
 * avec la console de l'encadrant) ; les compteurs ne servent qu'à NOMMER le
 * volume quand aucun label n'est disponible.
 */
export function trainingMissingLines(payload: TrainingGatePayload | null): string[] {
  if (!payload) return [];
  if (payload.details && payload.details.length > 0) {
    return payload.details.map((detail) => detail.label);
  }
  const lines: string[] = [];
  const { modules, quizzes, roleplays } = payload.missing ?? { modules: [], quizzes: [], roleplays: 0 };
  if (modules.length > 0) {
    lines.push(
      modules.length === 1
        ? '1 module de formation à terminer'
        : `${modules.length} modules de formation à terminer`,
    );
  }
  if (quizzes.length > 0) {
    lines.push(
      quizzes.length === 1
        ? '1 quiz à réussir'
        : `${quizzes.length} quiz à réussir`,
    );
  }
  if (roleplays > 0) {
    lines.push(roleplays === 1 ? '1 jeu de rôle à publier' : `${roleplays} jeux de rôle à publier`);
  }
  return lines;
}

/**
 * Ce que le poste d'appel doit afficher face à une erreur.
 *
 * `training` : le gate a refusé l'accès au phoning (403 `training_required`)
 * — c'est un PARCOURS À REPRENDRE, pas une panne, et surtout pas un refus de
 * rôle. Le cockpit affiche « Formation requise ».
 * `forbidden` : un 403 qui vient d'une AUTRE règle (rôle, compte désactivé).
 * `error` : tout le reste.
 */
export type LeadErrorOutcome = 'training' | 'forbidden' | 'error';

export interface LeadErrorDecision {
  outcome: LeadErrorOutcome;
  payload: TrainingGatePayload | null;
}

/**
 * CLASSIFIE UNE ERREUR DE CHARGEMENT DE FICHE.
 *
 * Fonction PURE, pour que la décision soit testable sans navigateur ni
 * serveur : le poste d'appel ne doit JAMAIS confondre « il te manque une
 * certification » (on propose le parcours) et « accès interdit » (on
 * oriente vers l'encadrant).
 */
export function classifyLeadError(error: unknown): LeadErrorDecision {
  const status = (error as { status?: unknown })?.status;
  const payload = (error as { payload?: unknown })?.payload;
  if (status === 403 && isTrainingRequiredPayload(payload)) {
    return { outcome: 'training', payload };
  }
  if (status === 403) {
    return { outcome: 'forbidden', payload: null };
  }
  return { outcome: 'error', payload: null };
}
