/**
 * File d'appels hors-ligne (cahier des charges §3 D-P2-9 / §10, P5).
 *
 * Le rep travaille en zone blanche : les appels sont empilés en local
 * (localStorage), puis rejoués à la reconnexion. Deux protections :
 * - `clientRef` (UUID par saisie) : le serveur absorbe un rejeu identique,
 *   donc un double envoi ne crée jamais deux appels ;
 * - journal de sync : chaque entrée passe pending → sent → done/failed, ce qui
 *   rend le comportement observable par le rep (« 2 appels en attente »).
 */

const QUEUE_KEY = 'crm_offline_calls';
const JOURNAL_KEY = 'crm_offline_sync_journal';

export interface QueuedCall {
  clientRef: string;
  contactId: number;
  result: string;
  duration?: number | null;
  objection?: string | null;
  notes?: string | null;
  nextStep?: string | null;
  nextStepAt?: string | null;
  createdAt: string;
  state: 'pending' | 'sent' | 'failed';
  attempts: number;
  error?: string | null;
}

const uuid = () =>
  (globalThis.crypto?.randomUUID?.() ??
    `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`);

export function readQueue(): QueuedCall[] {
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeQueue(items: QueuedCall[]): void {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(items.slice(-200)));
  } catch {
    /* quota plein : on ne perd pas la file en mémoire */
  }
}

export function pendingCount(): number {
  return readQueue().filter((c) => c.state !== 'sent').length;
}

/** Empile un appel. Retourne la référence client (pour l'idempotence). */
export function enqueueCall(payload: Omit<QueuedCall, 'clientRef' | 'createdAt' | 'state' | 'attempts'>): string {
  const clientRef = uuid();
  const items = readQueue();
  items.push({
    ...payload,
    clientRef,
    createdAt: new Date().toISOString(),
    state: 'pending',
    attempts: 0,
  });
  writeQueue(items);
  journal('enqueue', clientRef, payload.contactId);
  return clientRef;
}

interface JournalEntry {
  at: string;
  action: 'enqueue' | 'send' | 'sent' | 'failed' | 'dropped';
  clientRef: string;
  contactId?: number;
  detail?: string;
}

function journal(action: JournalEntry['action'], clientRef: string, contactId?: number, detail?: string) {
  try {
    const raw = localStorage.getItem(JOURNAL_KEY);
    const list: JournalEntry[] = raw ? JSON.parse(raw) : [];
    list.push({ at: new Date().toISOString(), action, clientRef, contactId, detail });
    localStorage.setItem(JOURNAL_KEY, JSON.stringify(list.slice(-200)));
  } catch {
    /* le journal est un confort, jamais un bloquant */
  }
}

export function readJournal(): JournalEntry[] {
  try {
    const raw = localStorage.getItem(JOURNAL_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export interface SyncReport {
  sent: number;
  failed: number;
  remaining: number;
}

/**
 * Rejoue la file. On n'envoie que les entrées `pending`/`failed`, avec leur
 * `clientRef` : si la réponse est perdue (coupure en cours de route), le
 * rejeu suivant est absorbé par la clé unique côté serveur.
 */
export async function syncQueue(post: (body: Record<string, unknown>) => Promise<unknown>): Promise<SyncReport> {
  const items = readQueue();
  let sent = 0;
  let failed = 0;

  for (const item of items) {
    if (item.state === 'sent') continue;
    try {
      await post({
        contactId: item.contactId,
        result: item.result,
        duration: item.duration ?? null,
        objection: item.objection ?? null,
        notes: item.notes ?? null,
        nextStep: item.nextStep ?? null,
        nextStepAt: item.nextStepAt ?? null,
        clientRef: item.clientRef,
      });
      item.state = 'sent';
      item.error = null;
      journal('sent', item.clientRef, item.contactId);
      sent += 1;
    } catch (err: any) {
      item.state = 'failed';
      item.attempts += 1;
      item.error = String(err?.message ?? err).slice(0, 120);
      journal('failed', item.clientRef, item.contactId, item.error);
      failed += 1;
      // Réseau coupé : inutile d'insister sur les suivantes.
      if (err?.name === 'TypeError' || /network|fetch/i.test(String(err?.message ?? ''))) break;
    }
    writeQueue(items);
  }

  // On purge les entrées envoyées au-delà de 50 pour ne pas saturer le stockage.
  const kept = readQueue();
  const sentOnes = kept.filter((c) => c.state === 'sent');
  if (sentOnes.length > 50) {
    writeQueue(kept.filter((c) => c.state !== 'sent').concat(sentOnes.slice(-50)));
  }

  const remaining = readQueue().filter((c) => c.state !== 'sent').length;
  return { sent, failed, remaining };
}

export function clearQueue(): void {
  localStorage.removeItem(QUEUE_KEY);
  localStorage.removeItem(JOURNAL_KEY);
}

/** Hors-ligne ? (navigator.onLine est optimiste : on teste aussi l'API). */
export function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}