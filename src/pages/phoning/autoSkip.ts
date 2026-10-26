import type { AgentCallContact } from '../../lib/api';
import { telHref } from './LeadCard';

/**
 * Motif pour lequel une fiche ne doit PAS être présentée à l'agent.
 *
 * L'opposition prime sur le numéro : une fiche DNC ne doit jamais être appelée,
 * même si son téléphone est valide. `telHref` réutilise exactement la règle du
 * bouton d'appel (chiffres et « + », au moins 6 caractères), pour qu'une fiche
 * « appelable » dans l'interface ne soit pas auto-écartée, et inversement.
 */
export type AutoSkipReason = 'dnc' | 'missing_phone';

export function autoSkipReason(
  contact: Pick<AgentCallContact, 'phone' | 'dnc'>,
): AutoSkipReason | null {
  if (contact.dnc === true || Number(contact.dnc) === 1) return 'dnc';
  if (!telHref(contact.phone)) return 'missing_phone';
  return null;
}
