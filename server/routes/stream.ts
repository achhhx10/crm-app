import { Router, Response } from 'express';
import { and, asc, desc, eq, gt, isNull, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { activityEvents, users } from '../db/schema.js';
import { onActivityEvent, onEphemeral, onNotification, visibleToUser } from '../utils/events.js';
import { authMiddleware, AuthRequest } from '../middleware/auth.js';
import { verifyStreamToken } from '../utils/jwt.js';
import { decrementSseConnection, incrementSseConnection } from '../utils/sseMetrics.js';

/**
 * Flux temps réel (cahier des charges §7, §8).
 *
 * - GET /api/stream : SSE authentifié par jeton court (verifyStreamToken).
 *   Heartbeat `: ping` 25 s, `retry: 3000`, reprise par Last-Event-ID/cursor.
 * - GET /api/activity : repli polling (et chargement initial de la bannière),
 *   lecture cursor-paginée, jamais d'OFFSET.
 *
 * Le filtrage est fait AVANT émission : les cold bytes ne quittent jamais le
 * serveur vers un utilisateur qui n'a pas le droit de les lire.
 */
const router = Router();

const SECONDS_BETWEEN_PINGS = 25;

/** Condition de visibilité côté SQL (les admins voient tout). */
function visibilityCondition(role: string | undefined, userId: number): SQL | undefined {
  if (role === 'admin') return undefined;
  return or(
    eq(activityEvents.actorUserId, userId),
    isNull(activityEvents.visibleUserIds),
    sql`${userId}::int = ANY(${activityEvents.visibleUserIds})`,
  );
}

type StreamDiscriminator = {
  id: number;
  kind: string;
  actorUserId: number | null;
  actorName: string | null;
  contactId: number | null;
  dealId: number | null;
  summary: string;
  payload: Record<string, unknown>;
  visibleUserIds: number[] | null;
  createdAt: string;
};

function selectFields() {
  return {
    id: activityEvents.id,
    kind: activityEvents.kind,
    actorUserId: activityEvents.actorUserId,
    actorName: users.name,
    contactId: activityEvents.contactId,
    dealId: activityEvents.dealId,
    summary: activityEvents.summary,
    payload: activityEvents.payload,
    visibleUserIds: activityEvents.visibleUserIds,
    createdAt: activityEvents.createdAt,
  };
}

const serialize = (row: any): StreamDiscriminator => ({
  ...row,
  payload: (row.payload ?? {}) as Record<string, unknown>,
  visibleUserIds: row.visibleUserIds ?? null,
  createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString(),
});

router.get('/stream', async (req: AuthRequest, res: Response) => {
  try {
    const decoded = verifyStreamToken(String(req.query.t || ''));
    if (!decoded) {
      res.status(401).json({ error: 'Jeton de flux invalide' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // Compteur d'exploitation : incrémenté SEULEMENT une fois les en-têtes SSE
    // acceptés (une réponse 401/500 ne compte pas comme connexion ouverte).
    incrementSseConnection();
    let sseMetricsReleased = false;
    const releaseSseMetrics = () => {
      if (sseMetricsReleased) return;
      sseMetricsReleased = true;
      decrementSseConnection();
    };

    /**
     * Nettoyage unique, armé AVANT le premier `await` (le rejeu SQL ci-dessous).
     *
     * Pourquoi : si le client raccroche PENDANT ce `await`, `close` est émis
     * avant que les abonnements du bus ne soient posés. Un `req.on('close')`
     * installé après l'await ne se déclencherait plus jamais : les trois
     * listeners (`activity`, `notification`, `ephemeral`) resteraient attachés
     * au bus pour toute la vie du process — une fuite proportionnelle aux
     * déconnexions, qui finit par saturer `setMaxListeners`. Le drapeau
     * `closed` + `register()` couvrent aussi cette course.
     *
     * Le compteur SSE est libéré même si `close` puis `error` se succèdent
     * (booléen local + plancher à zéro du module). Aucun changement du
     * protocole SSE.
     */
    let closed = false;
    let ping: ReturnType<typeof setInterval> | null = null;
    const cleanups: Array<() => void> = [];
    const cleanup = () => {
      closed = true;
      releaseSseMetrics();
      while (cleanups.length > 0) {
        const off = cleanups.pop();
        try {
          off?.();
        } catch {
          /* un désabonnement ne doit jamais empêcher les autres */
        }
      }
      if (ping) {
        clearInterval(ping);
        ping = null;
      }
    };
    const register = (off: () => void) => {
      // Le client a raccroché pendant le rejeu : on se désabonne aussitôt.
      if (closed) {
        off();
        return;
      }
      cleanups.push(off);
    };
    req.once('close', cleanup);
    req.once('aborted', cleanup);
    // `res` couvre aussi une fermeture initiée par le serveur (backpressure).
    res.once('close', cleanup);
    res.once('error', cleanup);

    res.write('retry: 3000\n\n');

    const isAdmin = decoded.role === 'admin';
    const userId = decoded.userId;

    // Reprise après coupure : Last-Event-ID (reconnexion native) ou ?cursor=
    const lastId = Number(req.headers['last-event-id'] as string || (req.query as any).cursor || 0) || 0;

    const send = (e: StreamDiscriminator) => {
      if (closed || res.writableEnded) return;
      res.write(`id: ${e.id}\nevent: activity\ndata: ${JSON.stringify(e)}\n\n`);
    };

    if (lastId > 0) {
      // Rejoue (plafonné) ce qui s'est produit pendant la déconnexion.
      const conditions: SQL[] = [gt(activityEvents.id, lastId)];
      const vis = visibilityCondition(decoded.role, userId);
      if (vis) conditions.push(vis);
      const missed = await db
        .select(selectFields())
        .from(activityEvents)
        .leftJoin(users, eq(activityEvents.actorUserId, users.id))
        .where(and(...conditions))
        .orderBy(asc(activityEvents.id))
        .limit(50);
      // Déconnecté pendant la requête : inutile d'écrire ou de s'abonner.
      if (closed) return;
      missed.forEach((r) => send(serialize(r)));
    } else {
      res.write(`event: ready\ndata: {"cursor":0}\n\n`);
    }

    register(onActivityEvent((e) => {
      if (closed) return;
      if (!isAdmin && !visibleToUser(e, userId)) return;
      send(e as StreamDiscriminator);
      // Backpressure : client trop lent (buffer > 1 Mo) → coupure propre.
      if (res.writableLength > 1_000_000) {
        cleanup();
        res.end();
      }
    }));

    // Notifications in-app : routées vers le SEUL destinataire.
    register(onNotification((n) => {
      if (closed || n.userId !== userId) return;
      res.write(`event: notification\ndata: ${JSON.stringify(n)}\n\n`);
    }));

    // Événements éphémères du chat (frappe, accusés de lecture). AUCUN `id:`
    // n'est écrit : ils ne participent ni à Last-Event-ID ni au rejeu. Le
    // filtre est STRICT pour tout le monde, admins compris — on n'utilise
    // volontairement PAS `isAdmin` ici, contrairement aux événements persistés
    // où l'admin a un droit de supervision. `visibleUserIds` fait foi.
    register(onEphemeral((e) => {
      if (closed || !e.visibleUserIds.includes(userId)) return;
      const data = {
        kind: e.kind,
        actorUserId: e.actorUserId,
        payload: e.payload,
        createdAt: e.createdAt,
      };
      res.write(`event: ${e.kind}\ndata: ${JSON.stringify(data)}\n\n`);
    }));

    // Heartbeat 25 s : Railway ferme une réponse HTTP inactive après ~60 s et
    // impose une durée maximale de 15 min par requête. Un `: ping` toutes les
    // 25 s garde la connexion vivante et déclenche la détection des sockets
    // mortes bien avant ces limites, sans changer le protocole SSE.
    ping = setInterval(() => {
      if (closed || res.writableEnded) return;
      res.write(': ping\n\n');
    }, SECONDS_BETWEEN_PINGS * 1000);
  } catch (error: any) {
    console.error('Stream SSE error:', error?.message ?? error);
    if (!res.headersSent) res.status(500).json({ error: 'Erreur serveur' });
    else res.end();
  }
});

// Repli polling + chargement initial de la bannière « En direct ».
router.get('/activity', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
    const after = Number(req.query.after) || 0; // > 0 → lecture ascendante (curseur)

    const conditions: SQL[] = [];
    if (after > 0) conditions.push(gt(activityEvents.id, after));
    const vis = visibilityCondition(req.user!.role, req.user!.userId);
    if (vis) conditions.push(vis);

    const rows = await db
      .select(selectFields())
      .from(activityEvents)
      .leftJoin(users, eq(activityEvents.actorUserId, users.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(after > 0 ? asc(activityEvents.id) : desc(activityEvents.id))
      .limit(limit);

    const events = rows.map(serialize);
    res.json({
      events,
      cursor: events.length ? (after > 0 ? Number(events[events.length - 1].id) : Number(events[0].id)) : after,
    });
  } catch (error) {
    console.error('Activity error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;
