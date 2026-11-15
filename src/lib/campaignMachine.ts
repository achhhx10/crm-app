/**
 * CONTRAT UI DE LA MACHINE DE CAMPAGNE.
 *
 * La matrice vit dans `server/domain/campaign.machine.ts` ; ce module la
 * réexporte pour que le formulaire ne propose jamais une transition que le
 * serveur refusera en 409 (même pattern que `queueMachine.ts`).
 */
export {
  CAMPAIGN_EVENTS,
  CAMPAIGN_EVENT_LABELS,
  CAMPAIGN_INITIAL_STATES,
  CAMPAIGN_STATES,
  CAMPAIGN_STATE_LABELS,
  CAMPAIGN_TRANSITIONS,
  TERMINAL_CAMPAIGN_STATES,
  allowedCampaignEvents,
  allowedCampaignTargets,
  campaignStateLabel,
  findCampaignTransition,
  findCampaignTransitionTo,
  isCampaignInitialState,
  isCampaignState,
  isTerminalCampaignState,
  type CampaignEvent,
  type CampaignInitialState,
  type CampaignState,
  type CampaignTransitionDefinition,
  type TerminalCampaignState,
} from '../../server/domain/campaign.machine';
