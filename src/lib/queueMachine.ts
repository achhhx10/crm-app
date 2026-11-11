/**
 * CONTRAT UI DE LA MACHINE DE FILE.
 *
 * Le manifeste vit dans `server/domain/queue.machine.ts` ; ce module le
 * réexporte tel quel. Aucun composant ne doit redéclarer les statuts ou les
 * actions possibles : les boutons « Libérer / Passer » sont dérivés de
 * `allowedQueueItemEvents`, donc l'UI ne peut pas proposer une transition que
 * le serveur refusera en 409.
 */
export {
  QUEUE_ITEM_EFFECTS,
  QUEUE_ITEM_EVENTS,
  QUEUE_ITEM_EVENT_LABELS,
  QUEUE_ITEM_GUARDS,
  QUEUE_ITEM_STATES,
  QUEUE_ITEM_STATE_LABELS,
  QUEUE_ITEM_TRANSITIONS,
  QUEUE_MACHINE_MANIFEST,
  TERMINAL_QUEUE_ITEM_STATES,
  allowedQueueItemEvents,
  findQueueItemTransition,
  isQueueItemEvent,
  isQueueItemState,
  isTerminalQueueItemState,
  queueItemEventLabel,
  queueItemStateLabel,
  type QueueItemEffect,
  type QueueItemEvent,
  type QueueItemEventManifest,
  type QueueItemGuard,
  type QueueItemState,
  type QueueItemStateManifest,
  type QueueItemTransitionDefinition,
  type QueueItemTransitionManifest,
  type QueueMachineManifest,
  type TerminalQueueItemState,
} from '../../server/domain/queue.machine';

interface MachineErrorShape {
  status?: number;
  code?: string;
  message?: string;
  error?: string;
  payload?: Record<string, unknown> | null;
}

function errorCode(error: MachineErrorShape | null | undefined): string | null {
  if (!error) return null;
  if (typeof error.code === 'string' && error.code) return error.code;
  const payloadCode = error.payload?.code;
  return typeof payloadCode === 'string' && payloadCode ? payloadCode : null;
}

/**
 * Message FR actionnable d'un refus de transition de file. Chaque code stable
 * dit QUOI faire ; l'écran peut ensuite proposer l'action de reprise.
 */
export function queueErrorMessage(error: unknown, businessName?: string | null): string {
  const candidate = error as MachineErrorShape | null;
  const code = errorCode(candidate);
  const name = businessName ? `« ${businessName} »` : 'Cette fiche';
  const serverMessage =
    candidate?.message
    || candidate?.error
    || (typeof candidate?.payload?.error === 'string' ? candidate.payload.error : '');

  switch (code) {
    case 'claim_expired':
      return `Votre réservation de ${name} a expiré : elle est revenue dans la file. Réclamez-la pour continuer.`;
    case 'stale_state':
      return `${name} a changé d’état entre-temps. Rechargez la fiche avant de réessayer.`;
    case 'invalid_transition':
    case 'item_terminal':
      return `${name} est déjà terminée ou passée : cette action n’est plus possible.`;
    case 'idempotency_conflict':
      return `Cette action a déjà été enregistrée avec une autre intention. Rechargez ${name}.`;
    case 'session_active':
      return 'Une session d’appel est déjà en cours. Terminez-la ou annulez-la avant d’en démarrer une autre.';
    case 'active_call':
      return `Un appel est en cours sur ${name}. Terminez-le, ou demandez à un administrateur de forcer la réaffectation (le compte rendu sera conservé).`;
    case 'queue_item_not_claimed':
      return `Réclamez ${name} avant de démarrer l’appel.`;
    case 'not_owned':
    case 'not_found':
      return `${name} ne vous est plus accessible : rechargez la file.`;
    default:
      return serverMessage || `L’action sur ${name} a été refusée.`;
  }
}

/** Action de reprise UI associée au refus, ou `null`. */
export function queueRecoveryFor(error: unknown): 'claim' | 'reload' | null {
  const code = errorCode(error as MachineErrorShape | null);
  if (code === 'claim_expired' || code === 'queue_item_not_claimed') return 'claim';
  if (code === 'stale_state' || code === 'not_owned' || code === 'not_found') return 'reload';
  return null;
}
