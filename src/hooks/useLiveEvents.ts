import { useEffect, useState } from 'react';
import { api, API_BASE, type LiveEvent } from '../lib/api';

/** Événements éphémères du chat (Lot 3) : jamais persistés, jamais rejoués. */
export type EphemeralLiveEventKind = 'chat.typing' | 'chat.read';

export interface EphemeralLiveEvent {
  kind: EphemeralLiveEventKind;
  actorUserId: number;
  payload: Record<string, unknown>;
  createdAt: string;
}

/**
 * Nombre d'événements éphémères conservés côté client. La frappe est un signal
 * de courte durée : au-delà, les plus anciens n'ont plus d'utilité et l'UI les
 * considère expirés (le serveur n'en rejoue aucun).
 */
const EPHEMERAL_KEEP = 50;

// ---------------------------------------------------------------------------
// Hub SSE — UN SEUL EventSource par onglet
// ---------------------------------------------------------------------------
//
// Avant ce hub, chaque consommateur ouvrait sa propre connexion :
// `NotificationBell` pour les notifications, puis chaque instance de
// `useLiveEvents` (fil d'activité, chat, cockpit admin). Sur une page avec la
// cloche du Header + le fil « En direct », cela faisait DEUX EventSource par
// onglet, soit 40 connexions pour 10 agents × 2 onglets — et 120 listeners sur
// le bus serveur (3 par connexion). Le hub ci-dessous possède la connexion
// unique de l'onglet et multiplexe les événements vers les abonnés.
//
// Il gère aussi ce qui était dupliqué dans chaque flux :
//   - obtention du jeton court (`POST /api/auth/stream-token`), une seule fois ;
//   - renouvellement AVANT expiration du jeton, sinon EventSource se
//     reconnecterait avec un jeton périmé et boucle sur des 401 ;
//   - quota serveur (429) : aucune tentative pendant la fenêtre, reprise
//     unique ensuite ;
//   - remplacement d'une connexion définitivement fermée par le navigateur.
//
// Les hooks conservent leur repli polling : `onConnected(false)` l'active,
// `onConnected(true)` l'arrête. Le protocole SSE côté serveur est inchangé.

export type LiveStreamEventName =
  | 'activity'
  | 'notification'
  | 'chat.typing'
  | 'chat.read'
  | 'demo.requested'
  | 'demo.updated';

const LIVE_STREAM_EVENTS: readonly LiveStreamEventName[] = [
  'activity',
  'notification',
  // Chat Lot 3 — signaux éphémères, sans `id:` SSE (aucun rejeu).
  'chat.typing',
  'chat.read',
  // Demandes de démo — poussées en éphémère vers les admins abonnés.
  'demo.requested',
  'demo.updated',
];

type LiveStreamHandler = (event: MessageEvent) => void;

export interface LiveStreamSubscription {
  events?: Partial<Record<LiveStreamEventName, LiveStreamHandler>>;
  /** Appelé à chaque changement d'état ; `false` ⇒ activer le repli polling. */
  onConnected?: (connected: boolean) => void;
}

const streamHandlers: Record<LiveStreamEventName, Set<LiveStreamHandler>> = {
  activity: new Set(),
  notification: new Set(),
  'chat.typing': new Set(),
  'chat.read': new Set(),
  'demo.requested': new Set(),
  'demo.updated': new Set(),
};
const connectionHandlers = new Set<(connected: boolean) => void>();

let streamSource: EventSource | null = null;
let streamConsumers = 0;
let streamOpen = false;
let streamOpening = false;
let streamRenewal: ReturnType<typeof setTimeout> | undefined;
let streamRetry: ReturnType<typeof setTimeout> | undefined;

function notifyConnection(connected: boolean): void {
  streamOpen = connected;
  for (const handler of connectionHandlers) {
    try {
      handler(connected);
    } catch {
      /* un abonné qui lève ne coupe pas le flux des autres */
    }
  }
}

function dispatchStreamEvent(name: LiveStreamEventName, event: Event): void {
  for (const handler of streamHandlers[name]) {
    try {
      handler(event as MessageEvent);
    } catch {
      /* charge utile illisible : ignorée sans casser le flux */
    }
  }
}

function retryDelayMs(): number {
  if (api.isRateLimited()) {
    return Math.max(5_000, api.rateLimitRemainingSeconds() * 1_000 + 1_000);
  }
  // Échec réseau/token : nouvel essai espacé, jamais en boucle immédiate.
  return 15_000;
}

function scheduleStreamRetry(): void {
  if (streamConsumers === 0 || streamRetry) return;
  streamRetry = setTimeout(() => {
    streamRetry = undefined;
    void openLiveStream();
  }, retryDelayMs());
}

function clearRetry(): void {
  if (streamRetry) {
    clearTimeout(streamRetry);
    streamRetry = undefined;
  }
}

function closeStreamSource(): void {
  if (streamRenewal) {
    clearTimeout(streamRenewal);
    streamRenewal = undefined;
  }
  const src = streamSource;
  streamSource = null;
  streamOpen = false;
  src?.close();
}

async function openLiveStream(): Promise<void> {
  if (streamOpening || streamSource || streamConsumers === 0) return;
  if (typeof EventSource === 'undefined') {
    // Environnement sans EventSource (SSR, test sans DOM) : repli polling.
    notifyConnection(false);
    return;
  }
  if (api.isRateLimited()) {
    notifyConnection(false);
    scheduleStreamRetry();
    return;
  }
  streamOpening = true;
  try {
    const { token, expiresIn } = await api.streamToken();
    // Tous les abonnés ont pu se démonter pendant l'attente du jeton.
    if (streamConsumers === 0) return;
    const src = new EventSource(`${API_BASE.replace(/\/$/, '')}/stream?t=${encodeURIComponent(token)}`);
    streamSource = src;
    clearRetry(); // une connexion fraîche remplace tout nouvel essai programmé
    for (const name of LIVE_STREAM_EVENTS) {
      src.addEventListener(name, (event) => dispatchStreamEvent(name, event));
    }
    src.onopen = () => notifyConnection(true);
    src.onerror = () => {
      // EventSource retente normalement tout seul : on signale seulement la
      // coupure pour que les hooks basculent en polling. S'il a définitivement
      // abandonné (401/CORS), on remplace la connexion après un délai.
      notifyConnection(false);
      if (src.readyState === 2 /* CLOSED */ && streamSource === src) {
        closeStreamSource();
        scheduleStreamRetry();
      }
    };
    // Renouvellement proactif : le TTL du jeton est court, une reconnexion
    // native après expiration partirait sur un 401.
    streamRenewal = setTimeout(() => {
      closeStreamSource();
      void openLiveStream();
    }, Math.max(30_000, (expiresIn - 120) * 1000));
  } catch {
    notifyConnection(false);
    scheduleStreamRetry();
  } finally {
    streamOpening = false;
  }
}

/**
 * Abonne un consommateur au flux SSE partagé de l'onglet. Retourne la fonction
 * de désabonnement ; la connexion n'est fermée qu'au départ du dernier
 * consommateur.
 */
export function subscribeLiveStream(subscription: LiveStreamSubscription): () => void {
  streamConsumers += 1;
  const entries = Object.entries(subscription.events ?? {}) as Array<
    [LiveStreamEventName, LiveStreamHandler | undefined]
  >;
  for (const [name, handler] of entries) {
    if (handler) streamHandlers[name].add(handler);
  }
  if (subscription.onConnected) {
    connectionHandlers.add(subscription.onConnected);
    // Abonné tardif : lui donner l'état courant, sans annoncer `false` pour ne
    // pas déclencher un polling inutile pendant la connexion initiale.
    if (streamOpen) subscription.onConnected(true);
  }
  void openLiveStream();

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    for (const [name, handler] of entries) {
      if (handler) streamHandlers[name].delete(handler);
    }
    if (subscription.onConnected) connectionHandlers.delete(subscription.onConnected);
    streamConsumers = Math.max(0, streamConsumers - 1);
    if (streamConsumers === 0) {
      clearRetry();
      closeStreamSource();
    }
  };
}

/**
 * Flux d'activité temps réel (cahier des charges §7, P0).
 *
 * - Source primaire : le flux SSE partagé (`subscribeLiveStream`), avec jeton
 *   court renouvelé avant expiration. Une seule connexion par onglet, même si
 *   plusieurs composants montent ce hook.
 * - Repli : /api/activity en polling 15 s quand le flux ne tient pas
 *   (proxy, mobile, onglet réveillé tard).
 * - Les événements sont dédupliqués par id : SSE + polling peuvent se croiser.
 * - Lot 3 : les événements éphémères `chat.typing` / `chat.read` sont exposés
 *   séparément (`ephemeral`) ; ils n'ont pas d'id et n'affectent jamais le
 *   curseur de reprise des événements persistés.
 */
export function useLiveEvents(keep = 30) {
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [ephemeral, setEphemeral] = useState<EphemeralLiveEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let stopped = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    let cursor = 0;

    const push = (incoming: LiveEvent[]) => {
      if (incoming.length === 0) return;
      setEvents((prev) => {
        const byId = new Map<number, LiveEvent>();
        for (const e of prev) byId.set(e.id, e);
        for (const e of incoming) byId.set(e.id, e);
        return [...byId.values()].sort((a, b) => b.id - a.id).slice(0, keep);
      });
      cursor = incoming.reduce((max, e) => Math.max(max, e.id), cursor);
    };

    // Éphémère : pas d'id, donc aucune déduplication ni mise à jour du
    // curseur. On borne simplement la liste pour éviter une croissance infinie.
    const pushEphemeral = (kind: EphemeralLiveEventKind) => (ev: Event) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data) as Partial<EphemeralLiveEvent>;
        if (typeof parsed.actorUserId !== 'number') return;
        const next: EphemeralLiveEvent = {
          kind,
          actorUserId: parsed.actorUserId,
          payload: (parsed.payload ?? {}) as Record<string, unknown>,
          createdAt:
            typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
        };
        setEphemeral((prev) => [...prev, next].slice(-EPHEMERAL_KEEP));
      } catch {
        /* charge utile illisible : ignorée sans casser le flux */
      }
    };

    const stopPolling = () => {
      if (poll) clearInterval(poll);
      poll = undefined;
    };

    const startPolling = () => {
      if (poll || stopped) return;
      poll = setInterval(() => {
        // Quota serveur (429) : le repli ne tire pas non plus. Sans ce garde,
        // le polling continuerait toutes les 15 s pendant la fenêtre et
        // entretiendrait le 429 (chaque appel serait refusé).
        if (api.isRateLimited()) {
          setConnected(false);
          return;
        }
        api
          .activity({ after: cursor, limit: 50 })
          .then((res) => {
            if (res.events?.length) push(res.events);
            setConnected(false);
          })
          .catch(() => setConnected(false));
      }, 15_000);
    };

    const off = subscribeLiveStream({
      events: {
        activity: (ev) => {
          if (stopped) return;
          try {
            const parsed = JSON.parse((ev as MessageEvent).data) as LiveEvent;
            push([parsed]);
          } catch {
            /* charge utile illisible : ignorée sans casser le flux */
          }
        },
        'chat.typing': pushEphemeral('chat.typing'),
        'chat.read': pushEphemeral('chat.read'),
      },
      onConnected: (isConnected) => {
        if (stopped) return;
        setConnected(isConnected);
        if (isConnected) stopPolling();
        else startPolling();
      },
    });

    // Chargement initial (derniers événements) + reprise de coupure.
    api
      .activity({ limit: keep })
      .then((res) => {
        if (stopped) return;
        push(res.events || []);
        setReady(true);
      })
      .catch(() => setReady(true));

    return () => {
      stopped = true;
      off();
      stopPolling();
    };
  }, [keep]);

  return { events, ephemeral, connected, ready };
}
