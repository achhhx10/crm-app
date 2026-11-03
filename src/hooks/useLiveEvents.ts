import { useEffect, useRef, useState } from 'react';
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

/**
 * Flux d'activité temps réel (cahier des charges §7, P0).
 *
 * - Source primaire : SSE /api/stream avec jeton court (renouvelé avant
 *   expiration, EventSource ne.refresh pas ses en-têtes).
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
  const esRef = useRef<EventSource | null>(null);

  useEffect(() => {
    let stopped = false;
    let renewal: ReturnType<typeof setTimeout> | undefined;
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

    // Chargement initial (derniers événements) + reprise de coupure.
    api
      .activity({ limit: keep })
      .then((res) => {
        if (stopped) return;
        push(res.events || []);
        setReady(true);
      })
      .catch(() => setReady(true));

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

    const open = async () => {
      if (stopped) return;
      // Pas de jeton de flux pendant la pause : le POST serait refusé et
      // relancerait un cycle de reconnexion inutile. On reprend le flux à la
      // fin de la fenêtre (une seule tentative, pas de boucle).
      if (api.isRateLimited()) {
        setConnected(false);
        startPolling();
        renewal = setTimeout(() => {
          void open();
        }, Math.max(5_000, api.rateLimitRemainingSeconds() * 1_000 + 1_000));
        return;
      }
      try {
        const { token, expiresIn } = await api.streamToken();
        if (stopped) return;
        stopPolling();
        const src = new EventSource(`${API_BASE.replace(/\/$/, '')}/stream?t=${encodeURIComponent(token)}`);
        esRef.current = src;
        src.addEventListener('activity', (ev) => {
          try {
            const parsed = JSON.parse((ev as MessageEvent).data) as LiveEvent;
            push([parsed]);
            setConnected(true);
          } catch {
            /* charge utile illisible : ignorée sans casser le flux */
          }
        });
        // Lot 3 — signal de frappe et accusé de lecture. Ces événements n'ont
        // volontairement pas d'`id:` SSE : aucun rejeu, aucun impact sur cursor.
        src.addEventListener('chat.typing', pushEphemeral('chat.typing'));
        src.addEventListener('chat.read', pushEphemeral('chat.read'));
        src.onopen = () => setConnected(true);
        src.onerror = () => {
          // EventSource retente tout seul : on bascule seulement le badge et
          // on arme le polling si le flux ne remonte pas.
          setConnected(false);
          startPolling();
        };
        // Renouvellement proactif du jeton (10 min de TTL) : on ferme et rouvre
        // avant expiration, sinon la reconnexion automatique échouerait en 401.
        renewal = setTimeout(() => {
          src.close();
          esRef.current = null;
          open();
        }, Math.max(30_000, (expiresIn - 120) * 1000));
      } catch {
        setConnected(false);
        startPolling();
        // Jeton de flux refusé par le quota : on retentera UNE fois à la fin
        // de la fenêtre, jamais en boucle immédiate.
        if (!stopped && api.isRateLimited()) {
          renewal = setTimeout(() => {
            void open();
          }, Math.max(5_000, api.rateLimitRemainingSeconds() * 1_000 + 1_000));
        }
      }
    };

    open();

    return () => {
      stopped = true;
      if (renewal) clearTimeout(renewal);
      stopPolling();
      esRef.current?.close();
      esRef.current = null;
    };
  }, [keep]);

  return { events, ephemeral, connected, ready };
}