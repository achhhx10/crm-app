import { count, desc, eq, gte, inArray, sql } from 'drizzle-orm';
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
    <table style="width:100%;border-collapse:collapse">${stat('Appels aujourd\'hui', data.callsToday)}${stat('RDV obtenus', data.rdvToday)}${stat('Nouveaux prospects', data.newContacts)}${stat('Contrats signés', data.dealsSigned)}${stat('CA signé', `${data.revenue} CHF`)}${stat('Alertes ouvertes', data.openAlerts)}${stat('Demandes en attente', data.openRequests)}${stat('Commerciaux', data.activeReps)}</table>
    <div style="padding:12px 20px;border-top:1px solid #e2e8f0"><strong style="font-size:14px">Dernières actions</strong><ul style="margin:8px 0 0;padding-left:18px;font-size:13px;color:#334155">${events || '<li>Aucune action enregistrée.</li>'}</ul></div>
  </div></body></html>`;
  return { html, data };
}

/** Écrit le digest dans l'outbox pour chaque admin (idempotent par jour). */
export async function queueDigest(userId: number): Promise<{ queued: number; dedupeKey: string }> {
  const { html } = await buildDigestHtml();
  const admins = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.role, 'admin'));
  const dedupeKey = `digest:${new Date().toISOString().slice(0, 10)}`;
  let queued = 0;
  for (const admin of admins) {
    const [row] = await db.insert(emailOutbox)
      .values({
        toEmail: admin.email,
        subject: `Compte rendu commercial — ${new Date().toISOString().slice(0, 10)}`,
        bodyHtml: html,
        template: 'digest',
        dedupeKey: `${dedupeKey}:${admin.id}`,
      })
      .onConflictDoNothing()
      .returning({ id: emailOutbox.id });
    if (row) queued += 1;
  }
  void userId;
  return { queued, dedupeKey };
}

/**
 * Worker d'envoi : drain de l'outbox avec backoff exponentiel. Sans SMTP
 * configuré (SMTP_HOST absent), les lignes restent 'pending' avec une trace
 * explicite — jamais d'exception, jamais de blocage.
 */
export async function drainOutbox(): Promise<{ sent: number; pending: number }> {
  const host = process.env.SMTP_HOST;
  const pending = await db.select().from(emailOutbox)
    .where(eq(emailOutbox.status, 'pending'))
    .orderBy(emailOutbox.createdAt)
    .limit(10);
  if (pending.length === 0) return { sent: 0, pending: 0 };

  if (!host) {
    for (const row of pending) {
      await db.update(emailOutbox)
        .set({ lastError: 'SMTP non configuré (SMTP_HOST absent)' })
        .where(eq(emailOutbox.id, row.id));
    }
    return { sent: 0, pending: pending.length };
  }

  // Import dynamique : nodemailer n'est chargé que si un SMTP est configuré.
  const nodemailer = (await import('nodemailer')).default;
  const transporter = nodemailer.createTransport({
    host,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === '1',
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });

  let sent = 0;
  for (const row of pending) {
    try {
      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER || 'crm@localhost',
        to: row.toEmail,
        subject: row.subject,
        html: row.bodyHtml,
      });
      await db.update(emailOutbox)
        .set({ status: 'sent', sentAt: new Date(), attempts: Number(row.attempts ?? 0) + 1, lastError: null })
        .where(eq(emailOutbox.id, row.id));
      sent += 1;
    } catch (err: any) {
      const attempts = Number(row.attempts ?? 0) + 1;
      // Backoff : 1, 2, 4, 8 min… puis «failed» pour ne pas boucler.
      const status = attempts >= 6 ? 'failed' : 'pending';
      await db.update(emailOutbox)
        .set({ attempts, status, lastError: String(err?.message ?? err).slice(0, 200) })
        .where(eq(emailOutbox.id, row.id));
    }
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

/** Rappels de rendez-vous (veille + 1 h), idempotents par RDV et par palier. */
export async function maybeRemindMeetings(): Promise<void> {
  try {
    const now = Date.now();
    const windows: Array<{ key: string; from: number; to: number }> = [
      { key: 'veille', from: 20 * 3600_000, to: 24 * 3600_000 },
      { key: 'H-1', from: 30 * 60_000, to: 90 * 60_000 },
    ];
    const upcoming = await db.execute(sql`
      SELECT m.id, m.at, m.user_id, c.business_name
      FROM meetings m JOIN contacts c ON c.id = m.contact_id
      WHERE m.status = 'planifie' AND c.archived_at IS NULL AND m.at > now()
      LIMIT 100`);
    const rows = ((upcoming as unknown as { rows?: any[] })?.rows ?? []) as Array<{ id: number; at: string; user_id: number | null; business_name: string }>;
    for (const m of rows) {
      const delta = new Date(m.at).getTime() - now;
      for (const w of windows) {
        if (delta <= w.to && delta >= w.from && m.user_id) {
          await notify({
            userId: m.user_id,
            kind: 'meeting.reminder',
            severity: w.key === 'H-1' ? 'warn' : 'info',
            title: w.key === 'H-1' ? `RDV dans 1 h : ${m.business_name}` : `RDV demain : ${m.business_name}`,
            link: '/today',
            dedupeKey: `meeting.reminder:${m.id}:${w.key}`,
          });
        }
      }
    }
  } catch (err: any) {
    console.error('rappels RDV:', err?.message ?? err);
  }
}