import { createHash, randomBytes } from 'node:crypto';
import { and, count, desc, eq, gte, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  emailOutbox,
  recruitmentCandidates,
  recruitmentTokens,
  users,
  type RecruitmentCandidate,
} from '../db/schema.js';
import { hashPassword } from '../utils/password.js';
import { audit } from '../utils/audit.js';
import { notifyAdmins } from '../utils/events.js';
import { drainOutbox } from '../utils/digest.js';
import { zurichDayStartSql } from '../utils/zurichTime.js';

export const RECRUITMENT_DAILY_QUOTA = 5;
export const CONFIRM_TOKEN_HOURS = 24 * 7;
export const PASSWORD_TOKEN_HOURS = 24;

/**
 * Délais d'expiration des demandes en attente de décision admin.
 *
 * Une demande `pending_admin` sans décision depuis 30 jours est morte : la
 * garder ouverte bloquerait l'email et le téléphone (index partiels actifs) et
 * laisserait croire à la recrue que sa candidature est encore étudiée.
 */
export const PENDING_ADMIN_EXPIRY_DAYS = 30;

/**
 * Une approbation non consommée expire elle aussi après 30 jours — SAUF si un
 * lien de mot de passe actif a moins de 24 h (l'admin vient de le renvoyer).
 * Sans cette exception, une demande approuvée depuis longtemps expirerait
 * entre la génération du lien et son utilisation.
 */
export const APPROVED_EXPIRY_DAYS = 30;

export type RecruitmentStatus =
  | 'invited'
  | 'email_confirmed'
  | 'pending_admin'
  | 'approved'
  | 'account_created'
  | 'rejected'
  | 'expired';

export class RecruitmentError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RecruitmentError';
  }
}

export interface RecruitmentPublicInfo {
  emailMasked: string;
  status: RecruitmentStatus;
  name: string | null;
  phone: string | null;
  city: string | null;
}

export interface RecruitmentCandidateView {
  id: number;
  email: string;
  name: string | null;
  phone: string | null;
  city: string | null;
  source: 'agent' | 'public';
  status: RecruitmentStatus;
  invitedBy: number | null;
  invitedByName: string | null;
  createdAt: string;
  confirmedAt: string | null;
  decidedAt: string | null;
  adminNote: string | null;
}

function publicBaseUrl(): string {
  const raw =
    process.env.PUBLIC_APP_URL
    || process.env.CORS_ORIGIN?.split(',')[0]
    || 'https://app-aigency.pages.dev';
  return raw.trim().replace(/\/+$/, '');
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function normalizePhone(phone: string): string {
  return phone.replace(/[^\d+]/g, '');
}

function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  const visible = local.slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(2, local.length - 2))}@${domain}`;
}

function tokenPair(): { raw: string; hash: string } {
  const raw = randomBytes(32).toString('hex');
  return { raw, hash: createHash('sha256').update(raw).digest('hex') };
}

/** Violation d'unicité PostgreSQL (23505), y compris depuis PGlite. */
function isUniqueViolation(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && (error as { code?: unknown }).code === '23505',
  );
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

async function enqueueEmail(input: {
  to: string;
  subject: string;
  html: string;
  template: string;
  dedupeKey: string;
}): Promise<void> {
  await db
    .insert(emailOutbox)
    .values({
      toEmail: input.to,
      subject: input.subject,
      bodyHtml: input.html,
      template: input.template,
      dedupeKey: input.dedupeKey,
    })
    .onConflictDoNothing();
}

/**
 * Drain immédiat de l'outbox après un enqueue recrutement.
 *
 * Sans lui, l'e-mail attend le tick du worker (toutes les 5 min) : une recrue
 * qui vient de soumettre sa demande ou de recevoir son lien de mot de passe
 * croit que rien n'est arrivé. Best effort : un transport lent ou mort ne doit
 * jamais faire échouer la réponse HTTP — la ligne reste `pending` et le worker
 * la reprendra. En test, on ne draine pas : un `.env` local ne doit pas envoyer
 * de vrais e-mails pendant la suite.
 */
function flushOutbox(context: string): void {
  if (process.env.NODE_ENV === 'test') return;
  void drainOutbox().catch((err) => {
    console.error(`recruitment — drain outbox impossible (${context}) :`, err?.message ?? err);
  });
}

/**
 * Destinataires des emails d'alerte admin. `ADMIN_NOTIFY_EMAIL` (liste
 * séparée par virgules) REMPLACE les admins : c'est la boîte de diffusion
 * choisie, indépendante des comptes de connexion. Absente, un email par admin.
 */
async function adminEmailRecipients(): Promise<string[]> {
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

/** Même email pour chaque destinataire, dédupliqué par adresse. */
async function enqueueAdminEmail(input: {
  subject: string;
  html: string;
  template: string;
  dedupeKey: string;
}): Promise<void> {
  for (const to of await adminEmailRecipients()) {
    await enqueueEmail({
      to,
      subject: input.subject,
      html: input.html,
      template: input.template,
      dedupeKey: `${input.dedupeKey}:${to}`,
    });
  }
}

async function createToken(
  candidateId: number,
  purpose: 'confirm_email' | 'set_password',
  hours: number,
  executor: any = db,
): Promise<string> {
  const token = tokenPair();
  await executor.insert(recruitmentTokens).values({
    candidateId,
    purpose,
    tokenHash: token.hash,
    expiresAt: new Date(Date.now() + hours * 3_600_000),
  });
  return token.raw;
}

function confirmUrl(raw: string): string {
  return `${publicBaseUrl()}/invitation/${raw}`;
}

function setPasswordUrl(raw: string): string {
  return `${publicBaseUrl()}/set-password/${raw}`;
}

async function findActiveCandidateByEmail(emailNormalized: string, executor: any = db) {
  return (
    await executor
      .select()
      .from(recruitmentCandidates)
      .where(
        and(
          eq(recruitmentCandidates.emailNormalized, emailNormalized),
          sql`${recruitmentCandidates.status} NOT IN ('rejected', 'expired')`,
        ),
      )
      .limit(1)
  )[0] ?? null;
}

async function findUserByEmail(emailNormalized: string, executor: any = db) {
  return (
    await executor
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.email}) = ${emailNormalized}`)
      .limit(1)
  )[0] ?? null;
}

export async function createAgentInvitation(
  userId: number,
  emailRaw: string,
): Promise<{ candidate: RecruitmentCandidate; emailQueued: boolean; replayed: boolean }> {
  const email = normalizeEmail(emailRaw);
  if (!email) throw new RecruitmentError(400, 'invalid_email', 'Email requis');
  // Une invitation non confirmée depuis 7 jours ne doit pas bloquer une
  // réinvitation : on aligne le statut avant de chercher un doublon actif.
  await expireStaleInvitations();

  /**
   * Verrou sur la ligne de l'agent : deux invitations simultanées du même
   * agent ne peuvent pas lire le même compteur puis dépasser le quota de 5.
   * Le verrou ne concerne QUE cet agent, jamais les autres.
   */
  const outcome = await db.transaction(async (tx) => {
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for('update');

    if (await findUserByEmail(email, tx)) {
      throw new RecruitmentError(409, 'account_exists', 'Un compte existe déjà avec cet email');
    }
    const existing = await findActiveCandidateByEmail(email, tx);
    if (existing) {
      // Un agent ne doit pas apprendre qu'un pair a déjà invité cette adresse :
      // il obtient un refus générique, jamais la fiche de l'autre agent.
      if (existing.invitedBy !== userId) {
        throw new RecruitmentError(
          409,
          'invitation_exists',
          'Une invitation est déjà en cours pour cet email',
        );
      }
      return { candidate: existing, raw: null as string | null, replayed: true };
    }

    const [quota] = await tx
      .select({ value: count() })
      .from(recruitmentCandidates)
      .where(
        and(
          eq(recruitmentCandidates.invitedBy, userId),
          gte(recruitmentCandidates.createdAt, zurichDayStartSql),
        ),
      );
    if (Number(quota?.value ?? 0) >= RECRUITMENT_DAILY_QUOTA) {
      throw new RecruitmentError(
        429,
        'daily_quota',
        `Quota atteint : ${RECRUITMENT_DAILY_QUOTA} invitations par jour.`,
      );
    }

    const [candidate] = await tx
      .insert(recruitmentCandidates)
      .values({
        email,
        emailNormalized: email,
        source: 'agent',
        invitedBy: userId,
        status: 'invited',
      })
      .returning();

    const raw = await createToken(candidate.id, 'confirm_email', CONFIRM_TOKEN_HOURS, tx);
    return { candidate, raw, replayed: false };
  });

  if (outcome.replayed || !outcome.raw) {
    return { candidate: outcome.candidate, emailQueued: false, replayed: true };
  }

  const link = confirmUrl(outcome.raw);
  await enqueueEmail({
    to: email,
    subject: 'Rejoignez l’équipe de prospection Aigency',
    template: 'recruitment_invite',
    dedupeKey: `recruitment-invite:${outcome.candidate.id}:${outcome.raw.slice(0, 8)}`,
    html: `
      <p>Bonjour,</p>
      <p>Vous avez été invité(e) à rejoindre l’équipe de prospection Aigency.</p>
      <p><a href="${link}">Confirmer mon intérêt et compléter mes informations</a></p>
      <p>Ce lien est personnel, à usage unique, et expire dans 7 jours.</p>
      <p>Si vous n’êtes pas à l’origine de cette demande, ignorez simplement cet email.</p>
    `,
  });
  flushOutbox('invite');
  return { candidate: outcome.candidate, emailQueued: true, replayed: false };
}

export async function requestPublicAccess(input: {
  name: string;
  email: string;
  phone: string;
  city: string;
  message?: string | null;
  consent: boolean;
}): Promise<{ ok: true }> {
  if (!input.consent) {
    throw new RecruitmentError(400, 'consent_required', 'Le consentement est requis');
  }
  const email = normalizeEmail(input.email);
  const phone = normalizePhone(input.phone);
  if (!email || phone.length < 6) {
    throw new RecruitmentError(400, 'invalid_identity', 'Email et téléphone valides requis');
  }
  await expireStaleInvitations();
  // Réponse générique : on ne révèle jamais l'existence d'un compte ou d'une
  // invitation. Un doublon ne crée donc aucune nouvelle ligne.
  if (await findUserByEmail(email)) return { ok: true };
  if (await findActiveCandidateByEmail(email)) return { ok: true };

  // Le téléphone est unique parmi les demandes actives. On le vérifie AVANT
  // l'insertion pour renvoyer un 409 métier au lieu d'une violation d'index
  // transformée en 500.
  const [phoneDuplicate] = await db
    .select({ id: recruitmentCandidates.id })
    .from(recruitmentCandidates)
    .where(
      and(
        eq(recruitmentCandidates.phoneNormalized, phone),
        sql`${recruitmentCandidates.status} NOT IN ('rejected', 'expired')`,
      ),
    )
    .limit(1);
  if (phoneDuplicate) {
    throw new RecruitmentError(409, 'phone_exists', 'Ce numéro est déjà associé à une demande');
  }

  let candidate: RecruitmentCandidate;
  try {
    [candidate] = await db
      .insert(recruitmentCandidates)
      .values({
        email,
        emailNormalized: email,
        name: input.name.trim(),
        phone: input.phone.trim(),
        phoneNormalized: phone,
        city: input.city.trim(),
        message: input.message?.trim() || null,
        source: 'public',
        status: 'pending_admin',
        consentAt: new Date(),
        confirmedAt: new Date(),
      })
      .returning();
  } catch (error) {
    // Course entre deux soumissions : l'index partiel tranche. On retombe sur
    // la même réponse générique que la pré-vérification, jamais sur un 500.
    if (isUniqueViolation(error)) {
      if (await findActiveCandidateByEmail(email)) return { ok: true };
      throw new RecruitmentError(409, 'phone_exists', 'Ce numéro est déjà associé à une demande');
    }
    throw error;
  }

  // Accusé de réception : sans lui, le demandeur n'a aucun signe que sa
  // demande est arrivée (l'admin, lui, reçoit une notification in-app).
  await enqueueEmail({
    to: candidate.email,
    subject: 'Votre demande d’accès Aigency a bien été reçue',
    template: 'recruitment_request_received',
    dedupeKey: `recruitment-received:${candidate.id}`,
    html: `
      <p>Bonjour ${escapeHtml(candidate.name ?? '')},</p>
      <p>Votre demande d’accès à l’espace Aigency a bien été reçue.</p>
      <p>L’équipe l’examine et vous recevrez un email dès qu’elle sera validée.</p>
      <p>Si vous n’êtes pas à l’origine de cette demande, ignorez simplement cet email.</p>
    `,
  });
  await notifyAdmins({
    kind: 'recruitment.request',
    title: 'Nouvelle demande d’accès',
    body: `${candidate.name ?? candidate.email} souhaite rejoindre l’équipe de prospection.`,
    link: '/users?tab=recrutement',
    dedupeKey: `recruitment-public:${candidate.id}`,
  });
  await enqueueAdminEmail({
    subject: `Nouvelle demande d’accès — ${candidate.name ?? candidate.email}`,
    template: 'admin_access_request',
    dedupeKey: `recruitment-request-admin:${candidate.id}`,
    html: `
      <p>${escapeHtml(candidate.name ?? candidate.email)} souhaite rejoindre l’équipe de prospection.</p>
      <ul>
        <li>Email : ${escapeHtml(candidate.email)}</li>
        <li>Téléphone : ${escapeHtml(candidate.phone ?? '')}</li>
        <li>Ville : ${escapeHtml(candidate.city ?? '')}</li>
      </ul>
      ${candidate.message ? `<p>Message : ${escapeHtml(candidate.message)}</p>` : ''}
      <p><a href="${publicBaseUrl()}/users?tab=recrutement">Traiter la demande</a></p>
    `,
  });
  flushOutbox('request-access');
  return { ok: true };
}

async function tokenCandidate(
  tokenHash: string,
  purpose: 'confirm_email' | 'set_password',
  executor: any = db,
  lock = false,
) {
  let query: any = executor
    .select({ token: recruitmentTokens, candidate: recruitmentCandidates })
    .from(recruitmentTokens)
    .innerJoin(
      recruitmentCandidates,
      eq(recruitmentCandidates.id, recruitmentTokens.candidateId),
    )
    .where(
      and(
        eq(recruitmentTokens.tokenHash, tokenHash),
        eq(recruitmentTokens.purpose, purpose),
        isNull(recruitmentTokens.usedAt),
        sql`${recruitmentTokens.expiresAt} > NOW()`,
      ),
    )
    .limit(1);
  // Dans une transaction de consommation, le verrou sérialise deux
  // soumissions concurrentes du MÊME lien. Hors transaction (lecture d'aperçu),
  // il n'apporterait rien.
  if (lock) query = query.for('update');
  return (await query)[0] ?? null;
}

export async function getInvitationInfo(tokenRaw: string): Promise<RecruitmentPublicInfo> {
  const hash = createHash('sha256').update(tokenRaw).digest('hex');
  const row = await tokenCandidate(hash, 'confirm_email');
  if (!row) {
    throw new RecruitmentError(404, 'invitation_invalid', 'Invitation invalide ou expirée');
  }
  return {
    emailMasked: maskEmail(row.candidate.email),
    status: row.candidate.status as RecruitmentStatus,
    name: row.candidate.name,
    phone: row.candidate.phone,
    city: row.candidate.city,
  };
}

export async function confirmInvitation(
  tokenRaw: string,
  input: { name: string; phone: string; city: string; consent: boolean },
): Promise<{ ok: true; status: RecruitmentStatus }> {
  if (!input.consent) {
    throw new RecruitmentError(400, 'consent_required', 'Le consentement est requis');
  }
  const hash = createHash('sha256').update(tokenRaw).digest('hex');
  const outcome = await db.transaction(async (tx) => {
    const row = await tokenCandidate(hash, 'confirm_email', tx, true);
    if (!row) {
      throw new RecruitmentError(404, 'invitation_invalid', 'Invitation invalide ou expirée');
    }
    const candidate = row.candidate;
    if (candidate.status === 'account_created' || candidate.status === 'rejected') {
      throw new RecruitmentError(409, 'invitation_closed', 'Cette invitation n’est plus active');
    }
    const phone = normalizePhone(input.phone);
    if (input.name.trim().length < 2 || phone.length < 6 || input.city.trim().length < 2) {
      throw new RecruitmentError(400, 'invalid_identity', 'Nom, téléphone et ville requis');
    }
    const [duplicate] = await tx
      .select({ id: recruitmentCandidates.id })
      .from(recruitmentCandidates)
      .where(
        and(
          eq(recruitmentCandidates.phoneNormalized, phone),
          ne(recruitmentCandidates.id, candidate.id),
          sql`${recruitmentCandidates.status} NOT IN ('rejected', 'expired')`,
        ),
      )
      .limit(1);
    if (duplicate) {
      throw new RecruitmentError(409, 'phone_exists', 'Ce numéro est déjà associé à une demande');
    }
    const [updated] = await tx
      .update(recruitmentCandidates)
      .set({
        name: input.name.trim(),
        phone: input.phone.trim(),
        phoneNormalized: phone,
        city: input.city.trim(),
        status: 'pending_admin',
        consentAt: new Date(),
        confirmedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(recruitmentCandidates.id, candidate.id))
      .returning();
    await tx
      .update(recruitmentTokens)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(recruitmentTokens.candidateId, candidate.id),
          eq(recruitmentTokens.purpose, 'confirm_email'),
          isNull(recruitmentTokens.usedAt),
        ),
      );
    return updated;
  });

  await notifyAdmins({
    kind: 'recruitment.request',
    title: 'Recrue confirmée',
    body: `${outcome.name ?? outcome.email} a confirmé son intérêt et attend votre décision.`,
    link: '/users?tab=recrutement',
    dedupeKey: `recruitment-confirmed:${outcome.id}`,
  });
  return { ok: true, status: 'pending_admin' };
}

/**
 * Aligne les statuts morts à la lecture, sans job nocturne.
 *
 *   - invitation non confirmée : 7 jours (le token porte déjà cette échéance) ;
 *   - demande confirmée sans décision admin : 30 jours d'inactivité ;
 *   - approbation non consommée : 30 jours, SAUF lien de mot de passe actif de
 *     moins de 24 h — le lien vivant prime sur l'ancienneté de la décision.
 *
 * Toute demande expirée voit ses tokens invalidés dans la même requête : un
 * lien encore valide ne doit jamais rouvrir une demande morte.
 */
export async function expireStaleInvitations(): Promise<void> {
  await db.execute(sql`
    WITH stale AS (
      UPDATE recruitment_candidates c
         SET status = 'expired', updated_at = NOW()
       WHERE (
           (c.status IN ('invited', 'email_confirmed')
             AND c.created_at < NOW() - INTERVAL '7 days')
        OR (c.status = 'pending_admin'
             AND COALESCE(c.confirmed_at, c.updated_at, c.created_at)
                 < NOW() - INTERVAL '30 days')
        OR (c.status = 'approved'
             AND COALESCE(c.decided_at, c.updated_at, c.created_at)
                 < NOW() - INTERVAL '30 days'
             AND NOT EXISTS (
               SELECT 1
                 FROM recruitment_tokens t
                WHERE t.candidate_id = c.id
                  AND t.purpose = 'set_password'
                  AND t.used_at IS NULL
                  AND t.expires_at > NOW()
                  AND t.created_at > NOW() - INTERVAL '24 hours'
             ))
       )
       RETURNING c.id
    )
    UPDATE recruitment_tokens t
       SET used_at = NOW()
     WHERE t.used_at IS NULL
       AND t.candidate_id IN (SELECT id FROM stale)
  `);
}

export async function agentInvitationOverview(
  userId: number,
): Promise<{ invitations: RecruitmentCandidateView[]; quota: { limit: number; usedToday: number } }> {
  await expireStaleInvitations();
  const [quota] = await db
    .select({ value: count() })
    .from(recruitmentCandidates)
    .where(
      and(
        eq(recruitmentCandidates.invitedBy, userId),
        gte(recruitmentCandidates.createdAt, zurichDayStartSql),
      ),
    );
  return {
    invitations: await listAgentInvitations(userId),
    quota: {
      limit: RECRUITMENT_DAILY_QUOTA,
      usedToday: Number(quota?.value ?? 0),
    },
  };
}

export async function listAgentInvitations(userId: number): Promise<RecruitmentCandidateView[]> {
  const rows = await db
    .select({
      id: recruitmentCandidates.id,
      email: recruitmentCandidates.email,
      name: recruitmentCandidates.name,
      phone: recruitmentCandidates.phone,
      city: recruitmentCandidates.city,
      source: recruitmentCandidates.source,
      status: recruitmentCandidates.status,
      invitedBy: recruitmentCandidates.invitedBy,
      invitedByName: users.name,
      createdAt: recruitmentCandidates.createdAt,
      confirmedAt: recruitmentCandidates.confirmedAt,
      decidedAt: recruitmentCandidates.decidedAt,
    })
    .from(recruitmentCandidates)
    .leftJoin(users, eq(users.id, recruitmentCandidates.invitedBy))
    .where(eq(recruitmentCandidates.invitedBy, userId))
    .orderBy(desc(recruitmentCandidates.createdAt))
    // La carte agent montre les plus récentes ; l'historique complet reste
    // consultable côté admin. Sans borne, un agent à 5 invitations/jour
    // afficherait des centaines de lignes.
    .limit(20);
  return rows.map((row) => ({
    ...row,
    source: row.source as 'agent' | 'public',
    status: row.status as RecruitmentStatus,
    createdAt: row.createdAt.toISOString(),
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    // La note interne de l'admin ne regarde pas l'agent qui a invité.
    adminNote: null,
  }));
}

export async function cancelAgentInvitation(userId: number, id: number): Promise<void> {
  const [candidate] = await db
    .select()
    .from(recruitmentCandidates)
    .where(and(eq(recruitmentCandidates.id, id), eq(recruitmentCandidates.invitedBy, userId)))
    .limit(1);
  if (!candidate) throw new RecruitmentError(404, 'candidate_not_found', 'Invitation introuvable');
  // L'agent peut annuler tant que la recrue n'a pas confirmé. Après
  // confirmation, seule la décision admin (approuver / refuser) tranche.
  if (candidate.status !== 'invited') {
    throw new RecruitmentError(409, 'not_cancellable', 'Cette invitation ne peut plus être annulée');
  }
  await db.transaction(async (tx) => {
    await tx
      .update(recruitmentCandidates)
      .set({
        status: 'rejected',
        adminNote: 'Annulée par l’agent',
        decidedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(recruitmentCandidates.id, id));
    await tx
      .update(recruitmentTokens)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(recruitmentTokens.candidateId, id),
          isNull(recruitmentTokens.usedAt),
        ),
      );
  });
}

export async function listAdminCandidates(status?: string | null): Promise<RecruitmentCandidateView[]> {
  await expireStaleInvitations();
  const conditions = [];
  if (status && status !== 'all') {
    conditions.push(eq(recruitmentCandidates.status, status));
  }
  const rows = await db
    .select({
      id: recruitmentCandidates.id,
      email: recruitmentCandidates.email,
      name: recruitmentCandidates.name,
      phone: recruitmentCandidates.phone,
      city: recruitmentCandidates.city,
      source: recruitmentCandidates.source,
      status: recruitmentCandidates.status,
      invitedBy: recruitmentCandidates.invitedBy,
      invitedByName: users.name,
      createdAt: recruitmentCandidates.createdAt,
      confirmedAt: recruitmentCandidates.confirmedAt,
      decidedAt: recruitmentCandidates.decidedAt,
      adminNote: recruitmentCandidates.adminNote,
    })
    .from(recruitmentCandidates)
    .leftJoin(users, eq(users.id, recruitmentCandidates.invitedBy))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(recruitmentCandidates.createdAt));
  return rows.map((row) => ({
    ...row,
    source: row.source as 'agent' | 'public',
    status: row.status as RecruitmentStatus,
    createdAt: row.createdAt.toISOString(),
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    decidedAt: row.decidedAt?.toISOString() ?? null,
  }));
}

/**
 * Décision admin — machine à états explicite.
 *
 * APPROUVER n'est possible que depuis `pending_admin` : une invitation encore
 * `invited`/`email_confirmed` n'a ni nom, ni téléphone, ni consentement. Une
 * approbation déjà faite est idempotente (aucun nouvel email).
 *
 * REFUSER est possible avant toute création de compte : `invited`,
 * `email_confirmed`, `pending_admin`, et `approved` tant qu'aucun compte n'a
 * été créé. Depuis `approved`, le refus exige EN PLUS que `converted_user_id`
 * soit NULL et qu'aucun utilisateur ne porte déjà cet email ; sinon le compte
 * existerait sans demande rattachée. Un refus révoque toujours les tokens
 * ouverts et laisse une trace d'audit.
 *
 * TERMINAUX : `rejected` et `expired` ne se rejouent pas ; `account_created`
 * refuse toute décision (le compte est la preuve que le flux est terminé).
 */
export async function decideCandidate(
  adminId: number,
  id: number,
  approve: boolean,
  note?: string | null,
): Promise<{ candidate: RecruitmentCandidate; setPasswordLink: string | null; emailQueued: boolean }> {
  let before: {
    status: RecruitmentStatus;
    convertedUserId: number | null;
    decidedBy: number | null;
    decidedAt: string | null;
  } | null = null;
  let changed = false;

  const outcome = await db.transaction(async (tx) => {
    const [candidate] = await tx
      .select()
      .from(recruitmentCandidates)
      .where(eq(recruitmentCandidates.id, id))
      .for('update');
    if (!candidate) throw new RecruitmentError(404, 'candidate_not_found', 'Demande introuvable');

    before = {
      status: candidate.status as RecruitmentStatus,
      convertedUserId: candidate.convertedUserId,
      decidedBy: candidate.decidedBy,
      decidedAt: candidate.decidedAt?.toISOString() ?? null,
    };

    // Aucun retour en arrière possible une fois le compte créé.
    if (candidate.status === 'account_created') {
      throw new RecruitmentError(409, 'already_created', 'Le compte est déjà créé');
    }

    if (approve) {
      // Double clic sur « approuver » : même réponse, aucun second email.
      if (candidate.status === 'approved') {
        return { candidate, token: null as string | null };
      }
      if (candidate.status === 'rejected') {
        throw new RecruitmentError(409, 'already_rejected', 'Cette demande a déjà été refusée');
      }
      if (candidate.status === 'expired') {
        throw new RecruitmentError(409, 'candidate_expired', 'Cette demande a expiré');
      }
      // On n'approuve jamais une invitation que la recrue n'a pas confirmée :
      // cela créerait un compte sans nom, téléphone ni consentement.
      if (candidate.status !== 'pending_admin') {
        throw new RecruitmentError(
          409,
          'not_ready',
          'La recrue doit d’abord confirmer ses informations',
        );
      }
    } else {
      if (candidate.status === 'rejected') {
        throw new RecruitmentError(409, 'already_rejected', 'Cette demande a déjà été refusée');
      }
      if (candidate.status === 'expired') {
        throw new RecruitmentError(409, 'candidate_expired', 'Cette demande a expiré');
      }
      // Rejet après approbation : uniquement si AUCUN compte n'a été créé.
      if (candidate.status === 'approved') {
        if (candidate.convertedUserId !== null) {
          throw new RecruitmentError(409, 'already_created', 'Le compte est déjà créé');
        }
        if (await findUserByEmail(candidate.emailNormalized, tx)) {
          throw new RecruitmentError(
            409,
            'account_exists',
            'Un compte existe déjà avec cet email',
          );
        }
      }
    }

    const status = approve ? 'approved' : 'rejected';
    const [updated] = await tx
      .update(recruitmentCandidates)
      .set({
        status,
        decidedBy: adminId,
        decidedAt: new Date(),
        adminNote: note?.trim() || null,
        updatedAt: new Date(),
      })
      .where(eq(recruitmentCandidates.id, id))
      .returning();
    // Toute décision invalide les liens encore ouverts. Une approbation émet
    // ensuite UN seul lien de mot de passe ; un refus n'en émet aucun.
    await tx
      .update(recruitmentTokens)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(recruitmentTokens.candidateId, updated.id),
          isNull(recruitmentTokens.usedAt),
        ),
      );
    changed = true;
    if (!approve) return { candidate: updated, token: null as string | null };
    const raw = await createToken(updated.id, 'set_password', PASSWORD_TOKEN_HOURS, tx);
    return { candidate: updated, token: raw };
  });

  if (changed && before) {
    await audit({
      entity: 'recruitment_candidate',
      entityId: outcome.candidate.id,
      action: approve ? 'approve' : 'reject',
      actorUserId: adminId,
      before,
      after: {
        status: outcome.candidate.status,
        convertedUserId: outcome.candidate.convertedUserId,
        decidedBy: outcome.candidate.decidedBy,
        adminNote: outcome.candidate.adminNote,
      },
    });
  }

  let emailQueued = false;
  let link: string | null = null;
  if (approve && outcome.token) {
    link = setPasswordUrl(outcome.token);
    await enqueueEmail({
      to: outcome.candidate.email,
      subject: 'Votre accès à l’équipe de prospection Aigency',
      template: 'recruitment_set_password',
      dedupeKey: `recruitment-password:${outcome.candidate.id}:${outcome.token.slice(0, 8)}`,
      html: `
        <p>Bonjour ${escapeHtml(outcome.candidate.name ?? '')},</p>
        <p>Votre demande a été approuvée. Définissez votre mot de passe pour activer votre compte :</p>
        <p><a href="${link}">Définir mon mot de passe</a></p>
        <p>Ce lien est personnel, à usage unique, et expire dans 24 heures.</p>
      `,
    });
    emailQueued = true;
  } else if (!approve && changed) {
    await enqueueEmail({
      to: outcome.candidate.email,
      subject: 'Votre demande d’accès Aigency',
      template: 'recruitment_rejected',
      dedupeKey: `recruitment-rejected:${outcome.candidate.id}`,
      html: `<p>Bonjour,</p><p>Votre demande n’a pas été retenue pour le moment. Vous pouvez contacter l’administrateur pour plus d’informations.</p>`,
    });
    emailQueued = true;
  }
  if (emailQueued) flushOutbox(approve ? 'approve' : 'reject');
  return { candidate: outcome.candidate, setPasswordLink: link, emailQueued };
}

export async function getCandidateLink(
  id: number,
): Promise<{ link: string; purpose: 'confirm_email' | 'set_password' }> {
  const [candidate] = await db
    .select()
    .from(recruitmentCandidates)
    .where(eq(recruitmentCandidates.id, id))
    .limit(1);
  if (!candidate) throw new RecruitmentError(404, 'candidate_not_found', 'Demande introuvable');
  if (candidate.status === 'invited') {
    // Le lien déjà envoyé par email reste valide : l'admin peut en générer un
    // second pour le transmettre à la main, sans casser le premier.
    const raw = await createToken(candidate.id, 'confirm_email', CONFIRM_TOKEN_HOURS);
    return { link: confirmUrl(raw), purpose: 'confirm_email' };
  }
  if (candidate.status === 'approved') {
    // Même logique pour le lien de mot de passe : chaque lien est à usage
    // unique, mais plusieurs liens peuvent coexister jusqu'à leur expiration.
    const raw = await createToken(candidate.id, 'set_password', PASSWORD_TOKEN_HOURS);
    return { link: setPasswordUrl(raw), purpose: 'set_password' };
  }
  throw new RecruitmentError(409, 'no_link', 'Aucun lien actif pour cette demande');
}

export async function getSetPasswordInfo(tokenRaw: string): Promise<{ emailMasked: string; name: string | null }> {
  const hash = createHash('sha256').update(tokenRaw).digest('hex');
  const row = await tokenCandidate(hash, 'set_password');
  if (!row || row.candidate.status !== 'approved') {
    throw new RecruitmentError(404, 'token_invalid', 'Lien invalide ou expiré');
  }
  return {
    emailMasked: maskEmail(row.candidate.email),
    name: row.candidate.name,
  };
}

export async function setPassword(
  tokenRaw: string,
  password: string,
): Promise<{ userId: number; email: string }> {
  if (password.length < 8) {
    throw new RecruitmentError(400, 'weak_password', 'Le mot de passe doit contenir au moins 8 caractères');
  }
  const hash = createHash('sha256').update(tokenRaw).digest('hex');
  const created = await db.transaction(async (tx) => {
    const row = await tokenCandidate(hash, 'set_password', tx, true);
    if (!row || row.candidate.status !== 'approved') {
      throw new RecruitmentError(404, 'token_invalid', 'Lien invalide ou expiré');
    }
    const [existing] = await tx
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.email}) = ${row.candidate.emailNormalized}`)
      .limit(1);
    if (existing) {
      throw new RecruitmentError(409, 'account_exists', 'Un compte existe déjà avec cet email');
    }
    const [user] = await tx
      .insert(users)
      .values({
        name: row.candidate.name ?? row.candidate.email,
        email: row.candidate.email,
        password: await hashPassword(password),
        role: 'agent',
        country: 'CH',
      })
      .returning({ id: users.id, email: users.email });
    await tx
      .update(recruitmentCandidates)
      .set({
        status: 'account_created',
        convertedUserId: user.id,
        updatedAt: new Date(),
      })
      .where(eq(recruitmentCandidates.id, row.candidate.id));
    await tx
      .update(recruitmentTokens)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(recruitmentTokens.candidateId, row.candidate.id),
          eq(recruitmentTokens.purpose, 'set_password'),
          isNull(recruitmentTokens.usedAt),
        ),
      );
    return {
      userId: user.id,
      email: user.email,
      candidateId: row.candidate.id,
      name: row.candidate.name ?? user.email,
    };
  });

  // Seul moment où le compte existe réellement : l'admin doit le savoir.
  await notifyAdmins({
    kind: 'recruitment.account_created',
    title: 'Nouveau compte agent',
    body: `${created.name} (${created.email}) a activé son compte.`,
    link: '/users?tab=recrutement',
    dedupeKey: `recruitment-account-created:${created.candidateId}`,
  });
  await enqueueAdminEmail({
    subject: `Nouveau compte agent — ${created.name}`,
    template: 'admin_account_created',
    dedupeKey: `recruitment-account-created:${created.candidateId}`,
    html: `
      <p>Un nouveau compte agent vient d’être activé.</p>
      <ul>
        <li>Nom : ${escapeHtml(created.name)}</li>
        <li>Email : ${escapeHtml(created.email)}</li>
      </ul>
      <p><a href="${publicBaseUrl()}/users?tab=recrutement">Voir l’équipe</a></p>
    `,
  });
  flushOutbox('account-created');
  await audit({
    entity: 'user',
    entityId: created.userId,
    action: 'create',
    after: { email: created.email, role: 'agent', source: 'recruitment' },
  });

  return { userId: created.userId, email: created.email };
}
