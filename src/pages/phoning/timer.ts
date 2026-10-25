/**
 * CHRONO DU POSTE D'APPEL — fonctions pures, sans DOM ni horloge implicite.
 *
 * Le serveur est le seul juge de la durée facturée (`duration_seconds`). Ce
 * module ne calcule qu'un AFFICHAGE : il part des horodatages de la session
 * (`started_at`, `connected_at`) et d'un `now` fourni par l'appelant. Passer
 * `now` en argument rend le chrono testable sans faux minuteur, et empêche un
 * composant de « dériver » silencieusement de l'horloge serveur.
 */

export interface TimerSession {
  state: string;
  startedAt: string | null;
  connectedAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
}

/** Au-delà de deux heures, un appel est presque toujours un oubli de raccrocher. */
export const TIMER_ANOMALY_SECONDS = 2 * 60 * 60;

/**
 * Lit un horodatage serveur.
 *
 * Les dates arrivent en ISO depuis Express. Une valeur illisible renvoie `null`
 * plutôt que `NaN` : un `NaN` se propagerait dans le chrono et afficherait
 * « NaN:NaN » sans que rien ne signale la vraie cause.
 */
export function toTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Secondes écoulées depuis l'ancre pertinente :
 *   - `in_call` / `wrap_up` : depuis le décrochage (temps de conversation) ;
 *   - `dialing` / `idle`   : depuis le démarrage (temps de sonnerie) ;
 *   - `ended`              : durée figée par le serveur, sinon la dernière ancre.
 *
 * Le résultat est borné à zéro : une horloge cliente en retard sur le serveur
 * ne doit pas afficher un compteur négatif.
 */
export function elapsedSeconds(session: TimerSession | null | undefined, nowMs: number): number {
  if (!session) return 0;

  if (session.state === 'ended') {
    if (typeof session.durationSeconds === 'number' && Number.isFinite(session.durationSeconds)) {
      return Math.max(0, Math.floor(session.durationSeconds));
    }
    const ended = toTimestamp(session.endedAt);
    const began = toTimestamp(session.connectedAt) ?? toTimestamp(session.startedAt);
    if (ended !== null && began !== null) return Math.max(0, Math.floor((ended - began) / 1000));
    return 0;
  }

  const anchor =
    session.state === 'in_call' || session.state === 'wrap_up'
      ? (toTimestamp(session.connectedAt) ?? toTimestamp(session.startedAt))
      : toTimestamp(session.startedAt);

  if (anchor === null) return 0;
  return Math.max(0, Math.floor((nowMs - anchor) / 1000));
}

/**
 * `mm:ss`, minutes non plafonnées à 99.
 *
 * Un appel de 2 h 05 affiche `125:00` : c'est laid mais vrai. Tronquer à
 * `05:00` ou basculer en `hh:mm:ss` changerait le format sous les yeux de
 * l'agent en pleine conversation. La durée anormale est signalée séparément.
 */
export function formatElapsed(seconds: number | null | undefined): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds as number)) : 0;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

/** Une durée strictement supérieure à 2 h est une anomalie à signaler. */
export function isAnomalousDuration(seconds: number | null | undefined): boolean {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > TIMER_ANOMALY_SECONDS;
}

/** Libellé français du chrono selon l'étape de l'appel. */
export function timerLabel(state: string | null | undefined): string {
  if (state === 'in_call') return 'Conversation';
  if (state === 'wrap_up') return 'Conversation';
  if (state === 'dialing') return 'Sonnerie';
  if (state === 'ended') return 'Durée';
  return 'Prêt';
}
