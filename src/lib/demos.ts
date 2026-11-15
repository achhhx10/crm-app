import type { DemoRequest, DemoRequestStatus, DemoTransitionEvent } from './api';

/**
 * Vocabulaire et règles d'affichage des demandes de démo.
 *
 * Une seule table sert l'agent (panneau du poste d'appel, badge de fiche) et
 * l'admin (carte de supervision, groupe « À faire »). Deux libellés différents
 * pour le même statut donneraient deux vérités à l'écran.
 */

export const DEMO_STATUS_LABELS: Record<DemoRequestStatus, string> = {
  requested: 'Demandée',
  preparing: 'En préparation',
  ready: 'Prête',
  done: 'Terminée',
  cancelled: 'Annulée',
};

/** Note proposée à l'agent — éditable avant envoi. */
export const DEFAULT_DEMO_NOTE = 'Le prospect veut un site internet — démo à préparer.';

export function demoStatusLabel(status: DemoRequestStatus | null | undefined): string {
  if (!status) return '—';
  return DEMO_STATUS_LABELS[status] ?? status;
}

/** Vrai tant que la démo n'est ni terminée ni annulée. */
export function isActiveDemoStatus(status: DemoRequestStatus | null | undefined): boolean {
  return status === 'requested' || status === 'preparing' || status === 'ready';
}

/** Une demande annulée ou terminée ne porte plus de badge sur la fiche. */
export function shouldShowDemoBadge(request: DemoRequest | null | undefined): boolean {
  return Boolean(request && request.status !== 'cancelled');
}

export interface DemoTransitionAction {
  event: DemoTransitionEvent;
  label: string;
  /** Statut attendu : envoyé comme `expectedFrom` pour éviter les courses. */
  from: DemoRequestStatus[];
  variant: 'default' | 'outline' | 'ghost' | 'destructive';
}

/**
 * Actions autorisées par statut — même machine que `server/domain/demo.machine.ts` :
 * linéaire `requested → preparing → ready → done`, avec `cancel` depuis tout
 * état actif. L'écran ne propose jamais un geste qui produirait un 409.
 */
export const DEMO_TRANSITION_ACTIONS: DemoTransitionAction[] = [
  { event: 'start', label: 'Prendre en charge', from: ['requested'], variant: 'default' },
  { event: 'ready', label: 'Prête', from: ['preparing'], variant: 'outline' },
  { event: 'done', label: 'Terminée', from: ['ready'], variant: 'outline' },
  { event: 'cancel', label: 'Annuler', from: ['requested', 'preparing', 'ready'], variant: 'ghost' },
];

export function demoActionsFor(status: DemoRequestStatus): DemoTransitionAction[] {
  return DEMO_TRANSITION_ACTIONS.filter((action) => action.from.includes(status));
}

/**
 * Âge lisible d'une demande : « à l'instant », « il y a 12 min »,
 * « il y a 3 h », « il y a 2 j ». Le calcul reste côté client mais ne sert
 * qu'à l'affichage — jamais à une décision.
 */
export function demoAge(createdAt: string, now: number = Date.now()): string {
  const created = new Date(createdAt).getTime();
  if (Number.isNaN(created)) return '';
  const diff = Math.max(0, now - created);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return 'à l’instant';
  if (minutes < 60) return `il y a ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `il y a ${hours} h`;
  const days = Math.floor(hours / 24);
  return `il y a ${days} j`;
}
