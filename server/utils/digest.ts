import { hostname } from 'node:os';
import { and, count, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { notify } from './events.js';
import { activityEvents, alerts, emailOutbox, users } from '../db/schema.js';

/**
 * Digest quotidien + outbox e-mail (cahier des charges §5, P3).
 *
 * Règles :
 * - le digest est une FONCTION de la base (KPI réels, pas de valeurs figées) ;
 * - l'envoi ne part jamais depuis une route métier : on écrit dans l'outbox,
 *   un worker envoie avec backoff — l'API resteup même SMTP mort ;
 * - `dedupeKey` = un digest par jour : le job rejoué ne double pas l'envoi.
 */

const dayStart = () => sql`date_trunc('day', now())`;

/**
 * Rôles « agent » côté base (F0.2) : le digest compte les commerciaux, donc il
 * doit voir `agent` (canonique) ET `demarcheur` (lignes historiques). Filtrer
 * sur l'ancien libellé seul ramènerait « 0 commercial » après la migration.
 */
const AGENT_ROLES = ['agent', 'demarcheur'] as const;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));

interface DigestData {
  day: string;
  callsToday: number;
  rdvToday: number;
  newContacts: number;
  dealsSigned: number;
  revenue: number;
  openAlerts: number;
  openRequests: number;
  activeReps: number;
  lastEvents: Array<{ summary: string; actorName: string | null; createdAt: string }>;
}

async function gather(): Promise<DigestData> {
  const [kpi, alertsRow, requestsRow, repsRow, events] = await Promise.all([
    db.execute(sql`
      SELECT
        (SELECT count(*)::int FROM calls WHERE date >= ${dayStart()}) AS calls_today,
        (SELECT count(*)::int FROM calls WHERE date >= ${dayStart()} AND result = 'rdv_obtenu') AS rdv_today,
        (SELECT count(*)::int FROM contacts WHERE created_at >= ${dayStart()}) AS new_contacts,
        (SELECT count(*)::int FROM deals WHERE status = 'signe' AND signed_at >= ${dayStart()}) AS deals_signed,
        (SELECT COALESCE(sum(amount), 0) FROM deals WHERE status = 'signe' AND signed_at >= ${dayStart()}) AS revenue`),
    db.select({ value: count() }).from(alerts).where(eq(alerts.status, 'open')),
    db.execute(sql`SELECT count(*)::int AS n FROM admin_requests WHERE status = 'open'`),
    db.select({ value: count() }).from(users).where(inArray(users.role, [...AGENT_ROLES])),
    db.select({
      summary: activityEvents.summary,
      actorName: activityEvents.actorName,
      createdAt: activityEvents.createdAt,
    })
      .from(activityEvents)
      .where(gte(activityEvents.createdAt, new Date(Date.now() - 24 * 3600_000)))
      .orderBy(desc(activityEvents.createdAt))
      .limit(12),
  ]);

  const k = ((kpi as unknown as { rows?: any[] })?.rows?.[0]) ?? {};
  const reqCount = ((requestsRow as unknown as { rows?: any[] })?.rows?.[0]?.n) ?? 0;
  return {
    day: new Date().toISOString().slice(0, 10),
    callsToday: Number(k.calls_today ?? 0),
    rdvToday: Number(k.rdv_today ?? 0),
    newContacts: Number(k.new_contacts ?? 0),
    dealsSigned: Number(k.deals_signed ?? 0),
    revenue: Number(k.revenue ?? 0),
    openAlerts: Number(alertsRow[0]?.value ?? 0),
    openRequests: Number(reqCount),
    activeReps: Number(repsRow[0]?.value ?? 0),
    lastEvents: events.map((e) => ({
      summary: e.summary,
      actorName: e.actorName,
      createdAt: new Date(e.createdAt ?? Date.now()).toISOString(),
    })),
  };
}

export async function buildDigestHtml(): Promise<{ html: string; data: DigestData }> {
  const data = await gather();
  const stat = (label: string, value: string | number) =>
    `<tr><td style="padding:6px 12px;color:#64748b">${esc(label)}</td><td style="padding:6px 12px;font-weight:600;text-align:right">${esc(String(value))}</td></tr>`;

  const events = data.lastEvents
    .map((e) => `<li style="margin:4px 0">${new Date(e.createdAt).toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' })} — ${esc(e.actorName ?? 'Système')} : ${esc(e.summary)}</li>`)
    .join('');

  const html = `<!doctype html><html lang="fr"><body style="font-family:system-ui,sans-serif;color:#0f172a;background:#f8fafc;padding:24px">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden">
    <div style="padding:16px 20px;border-bottom:1px solid #e2e8f0"><strong style="font-size:16px">Compte rendu commercial — ${esc(data.day)}</strong></div>
    <table style="width:100%;border-collapse:collapse">${stat('Appels aujourd\'hui', data.callsToday)}${stat('RDV obtenus', data.rdvToday)}${stat('Nouveaux prospects', data.newContacts)}${stat('Contrats signés', data.dealsSigned)}${stat('CA signé', `${data.revenue} EUR`)}${stat('Alertes ouvertes', data.openAlerts)}${stat('Demandes en attente', data.openRequests)}${stat('Commerciaux', data.activeReps)}</table>
    <div style="padding:12px 20px;border-top:1px solid #e2e8f0"><strong style="font-size:14px">Dernières actions</strong><ul style="margin:8px 0 0;padding-left:18px;font-size:13px;color:#334155">${events || '<li>Aucune action enregistrée.</li>'}</ul></div>
  </div></body></html>`;
  return { html, data };
}

/**
 * Destinataires des emails d'alerte admin. `ADMIN_NOTIFY_EMAIL` (liste
 * séparée par virgules) REMPLACE les admins ; absente, un email par admin actif.
 */
export async function adminEmailRecipients(): Promise<string[]> {
  const configured = String(process.env.ADMIN_NOTIFY_EMAIL ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  if (configured.length > 0) return [...new Set(configured)];
  const admins = await db
    .select({ email: users.email })
    .from(users)
    .where(and(eq(users.role, 'admin'), isNull(users.disabledAt)));
  return [...new Set(admins.map((admin) => admin.email.trim().toLowerCase()))];
}

/** Écrit le digest dans l'outbox pour chaque destinataire (idempotent par jour). */
export async function queueDigest(userId: number): Promise<{ queued: number; dedupeKey: string }> {
  const { html } = await buildDigestHtml();
  const dedupeKey = `digest:${new Date().toISOString().slice(0, 10)}`;
  let queued = 0;
  for (const to of await adminEmailRecipients()) {
    const [row] = await db.insert(emailOutbox)
      .values({
        toEmail: to,
        subject: `Compte rendu commercial — ${new Date().toISOString().slice(0, 10)}`,
        bodyHtml: html,
        template: 'digest',
        dedupeKey: `${dedupeKey}:${to}`,
      })
      .onConflictDoNothing()
      .returning({ id: emailOutbox.id });
    if (row) queued += 1;
  }
  void userId;
  return { queued, dedupeKey };
}

/** Endpoint HTTP Brevo : Railway bloque les ports SMTP sortants (587/465/2525). */
const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';
const BREVO_TIMEOUT_MS = 15_000;

export interface OutboxEmail {
  toEmail: string;
  subject: string;
  bodyHtml: string;
}

/**
 * Parse `SMTP_FROM` / `SMTP_REPLY_TO` : `"Nom" <adresse>`, `Nom <adresse>` ou
 * adresse nue. Aucun secret n'entre ici : ce sont des en-têtes publics.
 */
export function parseSender(
  raw: string | null | undefined,
  fallback = 'crm@localhost',
): { name?: string; email: string } {
  const value = String(raw ?? '').trim();
  if (!value) return { email: fallback };
  const match = value.match(/^(.*?)\s*<([^<>]+)>\s*$/);
  if (!match) return { email: value };
  const name = match[1].trim().replace(/^"(.*)"$/, '$1').trim();
  const email = match[2].trim() || fallback;
  return name ? { name, email } : { email };
}

/**
 * Message d'échec Brevo : statut + champ `message` uniquement. Le corps de la
 * réponse (et a fortiori la clé API ou le HTML envoyé) n'est jamais recopié :
 * `lastError` finit dans l'admin, les logs et la sonde ops.
 */
async function brevoFailureMessage(response: Response, apiKey: string): Promise<string> {
  let detail = '';
  try {
    const body = (await response.json()) as { message?: unknown; code?: unknown };
    detail = String(body?.message ?? body?.code ?? '');
  } catch {
    // Corps non JSON : on ne le recopie pas, il peut refléter la requête.
  }
  detail = detail
    .replaceAll(apiKey, '[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 160);
  return detail ? `Brevo HTTP ${response.status}: ${detail}` : `Brevo HTTP ${response.status}`;
}

/** Envoie un message via l'API HTTP Brevo (HTTPS 443, jamais de SMTP). */
export async function sendEmailViaBrevo(message: OutboxEmail): Promise<void> {
  const apiKey = process.env.BREVO_API_KEY?.trim();
  if (!apiKey) throw new Error('BREVO_API_KEY absent');

  const payload: {
    sender: { name?: string; email: string };
    to: Array<{ email: string }>;
    subject: string;
    htmlContent: string;
    replyTo?: { name?: string; email: string };
  } = {
    sender: parseSender(process.env.SMTP_FROM || process.env.SMTP_USER),
    to: [{ email: message.toEmail }],
    subject: message.subject,
    htmlContent: message.bodyHtml,
  };
  const replyTo = process.env.SMTP_REPLY_TO?.trim();
  if (replyTo) payload.replyTo = parseSender(replyTo);

  let response: Response;
  try {
    response = await fetch(BREVO_API_URL, {
      method: 'POST',
      headers: {
        'api-key': apiKey,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(BREVO_TIMEOUT_MS),
    });
  } catch (err: any) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new Error(`Brevo timeout après ${BREVO_TIMEOUT_MS / 1000} s`);
    }
    const detail = String(err?.message ?? err).replaceAll(apiKey, '[REDACTED]').slice(0, 160);
    throw new Error(`Brevo injoignable: ${detail}`);
  }

  // 4xx/5xx : le message devient `lastError` (tronqué à 200 par le drain).
  if (!response.ok) throw new Error(await brevoFailureMessage(response, apiKey));
}

let draining = false;

/** Taille d'un lot de claim : le worker peut envoyer 10 e-mails par tick. */
const OUTBOX_BATCH_SIZE = 10;

/** Au-delà de ce nombre de tentatives, la ligne est `failed` (pas de boucle). */
const OUTBOX_MAX_ATTEMPTS = 6;

/** Plafond du backoff exponentiel : 1, 2, 4, 8, 8 min. */
const OUTBOX_BACKOFF_MAX_MINUTES = 8;

/**
 * Durée du bail d'une ligne claimée.
 *
 * Un envoi Brevo est borné à 15 s ; 10 lignes tiennent donc largement sous
 * 5 minutes. Passé ce délai sans libération, l'instance est considérée morte
 * et une autre peut reprendre la ligne (`claimOutboxBatch`).
 */
const OUTBOX_LEASE_SECONDS = 300;

/** Identité stable du process pour `email_outbox.locked_by`. */
function outboxInstanceId(): string {
  return process.env.OUTBOX_INSTANCE_ID?.trim() || `${hostname()}:${process.pid}`;
}

/** Délai avant nouvelle tentative : 1, 2, 4, 8 puis 8 minutes. */
function outboxBackoffMinutes(attempts: number): number {
  return Math.min(2 ** Math.max(0, attempts - 1), OUTBOX_BACKOFF_MAX_MINUTES);
}

interface ClaimedOutboxEmail {
  id: number;
  toEmail: string;
  subject: string;
  bodyHtml: string;
  attempts: number;
}

/**
 * Claim ATOMIQUE d'un lot de l'outbox.
 *
 * `FOR UPDATE SKIP LOCKED` + `UPDATE … RETURNING` en une seule requête : deux
 * instances qui drainent en même temps ne peuvent pas recevoir la même ligne.
 * La seconde saute les lignes déjà verrouillées par la première.
 *
 * Le bail (`claimed_at`, `locked_by`) est la propriété qui rend le claim
 * récupérable : une ligne claimée par une instance morte redevient candidate
 * dès que `claimed_at` dépasse `OUTBOX_LEASE_SECONDS`. `retry_after` écarte les
 * lignes en backoff sans les requêter en boucle.
 *
 * Exporté pour les tests de concurrence : `drainOutbox` est le seul appelant
 * applicatif.
 */
export async function claimOutboxBatch(
  instanceId: string = outboxInstanceId(),
  limit: number = OUTBOX_BATCH_SIZE,
  leaseSeconds: number = OUTBOX_LEASE_SECONDS,
): Promise<ClaimedOutboxEmail[]> {
  const result = await db.execute(sql`
    WITH due AS (
      SELECT id
        FROM email_outbox
       WHERE status = 'pending'
         AND (retry_after IS NULL OR retry_after <= now())
         AND (
           claimed_at IS NULL
           OR claimed_at <= now() - (${leaseSeconds}::int * interval '1 second')
         )
       ORDER BY created_at ASC, id ASC
       FOR UPDATE SKIP LOCKED
       LIMIT ${limit}
    )
    UPDATE email_outbox AS ob
       SET claimed_at = now(),
           locked_by = ${instanceId}
      FROM due
     WHERE ob.id = due.id
    RETURNING ob.id, ob.to_email, ob.subject, ob.body_html, ob.attempts
  `);
  const rows = (result as unknown as {
    rows?: Array<{
      id: number | string;
      to_email?: string;
      toEmail?: string;
      subject: string;
      body_html?: string;
      bodyHtml?: string;
      attempts: number | string | null;
    }>;
  })?.rows ?? [];
  return rows.map((row) => ({
    id: Number(row.id),
    toEmail: String(row.to_email ?? row.toEmail ?? ''),
    subject: String(row.subject ?? ''),
    bodyHtml: String(row.body_html ?? row.bodyHtml ?? ''),
    attempts: Number(row.attempts ?? 0),
  }));
}

/**
 * Worker d'envoi : drain de l'outbox avec claim atomique et backoff.
 *
 * Deux transports, un seul circuit de statut :
 * - `BREVO_API_KEY` défini → API HTTP Brevo (Railway bloque le SMTP sortant) ;
 * - sinon `SMTP_HOST` → nodemailer, comportement historique (dev/local).
 *
 * Sans aucun transport, les lignes restent 'pending' avec une trace explicite —
 * jamais d'exception, jamais de blocage. Ni la clé API ni le corps HTML ne sont
 * journalisés : `lastError` ne contient que le statut et le message Brevo.
 *
 * MULTI-INSTANCE : le verrou mémoire `draining` n'évite que les drains
 * concurrents DANS le même process. La sûreté réelle vient de
 * `claimOutboxBatch` : chaque ligne est réservée en base par `locked_by` et
 * n'est envoyée que par l'instance qui l'a claimée. Le bail expire, donc une
 * instance tuée en cours d'envoi ne bloque pas la file.
 *
 * BACKOFF : un échec pose `retry_after` à maintenant + 1/2/4/8 min (plafonné) ;
 * `attempts` compte les envois tentés et la 6e tentative échue passe la ligne
 * en `failed`, définitive.
 */
export async function drainOutbox(): Promise<{ sent: number; pending: number }> {
  if (draining) return { sent: 0, pending: 0 };
  draining = true;
  try {
    return await drainOutboxOnce();
  } finally {
    draining = false;
  }
}

async function drainOutboxOnce(): Promise<{ sent: number; pending: number }> {
  const instanceId = outboxInstanceId();
  const apiKey = process.env.BREVO_API_KEY?.trim();
  const host = process.env.SMTP_HOST?.trim();
  const pending = await claimOutboxBatch(instanceId);
  if (pending.length === 0) return { sent: 0, pending: 0 };

  // Une ligne est TOUJOURS libérée (claim + locked_by remis à NULL), que
  // l'envoi réussisse, échoue ou qu'aucun transport ne soit configuré. Sans
  // cela, une panne de configuration immobiliserait la file jusqu'à
  // l'expiration du bail.
  const release = async (row: ClaimedOutboxEmail, values: Record<string, unknown>) => {
    await db
      .update(emailOutbox)
      .set({ claimedAt: null, lockedBy: null, ...values })
      .where(and(eq(emailOutbox.id, row.id), eq(emailOutbox.lockedBy, instanceId)));
  };

  if (!apiKey && !host) {
    for (const row of pending) {
      await release(row, {
        lastError: 'E-mail non configuré (BREVO_API_KEY et SMTP_HOST absents)',
        // Re-testé dans une minute, pas à chaque tick de worker.
        retryAfter: new Date(Date.now() + 60_000),
      });
    }
    return { sent: 0, pending: pending.length };
  }

  // Import dynamique : nodemailer n'est chargé que si l'API Brevo n'est pas utilisée.
  let smtp: any = null;
  if (!apiKey) {
    const nodemailer = (await import('nodemailer')).default;
    smtp = nodemailer.createTransport({
      host,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === '1',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
  }

  let sent = 0;
  try {
    for (const row of pending) {
      try {
        // Un seul bloc de statut/erreur : seul le transport change par e-mail.
        if (apiKey) {
          await sendEmailViaBrevo(row);
        } else {
          await smtp.sendMail({
            from: process.env.SMTP_FROM || process.env.SMTP_USER || 'crm@localhost',
            to: row.toEmail,
            subject: row.subject,
            html: row.bodyHtml,
          });
        }
        await release(row, {
          status: 'sent',
          sentAt: new Date(),
          attempts: row.attempts + 1,
          lastError: null,
          retryAfter: null,
        });
        sent += 1;
      } catch (err: any) {
        const attempts = row.attempts + 1;
        // Backoff : 1, 2, 4, 8 min… puis «failed» pour ne pas boucler.
        const status = attempts >= OUTBOX_MAX_ATTEMPTS ? 'failed' : 'pending';
        await release(row, {
          attempts,
          status,
          lastError: String(err?.message ?? err).slice(0, 200),
          retryAfter:
            status === 'failed'
              ? null
              : new Date(Date.now() + outboxBackoffMinutes(attempts) * 60_000),
        });
      }
    }
  } finally {
    smtp?.close?.();
  }
  return { sent, pending: pending.length - sent };
}

/** Job quotidien : digest à 18 h (déclenché par le worker, idempotent). */
export async function maybeQueueDailyDigest(): Promise<void> {
  const now = new Date();
  if (now.getHours() !== 18) return;
  try {
    await queueDigest(0);
  } catch (err: any) {
    console.error('digest quotidien:', err?.message ?? err);
  }
}

/** Fenêtres de rappel : veille (20-24 h) et H-1 (30-90 min). */
const MEETING_REMINDER_WINDOWS: Array<{
  key: string;
  from: number;
  to: number;
  severity: 'info' | 'warn';
}> = [
  { key: 'veille', from: 20 * 3600_000, to: 24 * 3600_000, severity: 'info' },
  { key: 'H-1', from: 30 * 60_000, to: 90 * 60_000, severity: 'warn' },
];

export interface MeetingReminderTier {
  key: string;
  severity: 'info' | 'warn';
}

/**
 * Palier de rappel applicable à un rendez-vous, ou `null`.
 *
 * Fonction PURE : elle rend le comportement testable sans base (notamment une
 * valeur `at` absente ou invalide — héritage ou donnée corrompue — qui ne doit
 * jamais produire de rappel ni faire échouer le worker).
 */
export function resolveMeetingReminderTier(
  at: string | Date | null | undefined,
  now: number,
): MeetingReminderTier | null {
  if (at === null || at === undefined) return null;
  const timestamp = at instanceof Date ? at.getTime() : new Date(at).getTime();
  if (!Number.isFinite(timestamp)) return null;
  const delta = timestamp - now;
  for (const window of MEETING_REMINDER_WINDOWS) {
    if (delta >= window.from && delta <= window.to) {
      return { key: window.key, severity: window.severity };
    }
  }
  return null;
}

/** Rappels de rendez-vous (veille + 1 h), idempotents par RDV et par palier. */
export async function maybeRemindMeetings(): Promise<void> {
  try {
    const now = Date.now();
    // Fenêtre BORNÉE (24 h max), ordre DÉTERMINISTE (échéance puis id) et
    // plafond : sans cela, 100 RDV lointains pouvaient affamer les rappels
    // H-1, et deux RDV à la même heure sortaient dans un ordre arbitraire.
    // `m.at > now()` exclut aussi toute valeur NULL ou invalide.
    const upcoming = await db.execute(sql`
      SELECT m.id, m.at, m.user_id, c.business_name
      FROM meetings m JOIN contacts c ON c.id = m.contact_id
      WHERE m.status = 'planifie'
        AND c.archived_at IS NULL
        AND m.at > now()
        AND m.at <= now() + interval '24 hours'
      ORDER BY m.at ASC, m.id ASC
      LIMIT 100`);
    const rows = ((upcoming as unknown as { rows?: any[] })?.rows ?? []) as Array<{ id: number; at: string; user_id: number | null; business_name: string }>;
    for (const m of rows) {
      if (!m.user_id) continue;
      const tier = resolveMeetingReminderTier(m.at, now);
      if (!tier) continue;
      await notify({
        userId: m.user_id,
        kind: 'meeting.reminder',
        severity: tier.severity,
        title: tier.key === 'H-1' ? `RDV dans 1 h : ${m.business_name}` : `RDV demain : ${m.business_name}`,
        link: '/today',
        dedupeKey: `meeting.reminder:${m.id}:${tier.key}`,
      });
    }
  } catch (err: any) {
    console.error('rappels RDV:', err?.message ?? err);
  }
}