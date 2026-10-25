import {
  API_BASE,
  ApiError,
  ApiNetworkError,
  ApiTimeoutError,
  REQUEST_TIMEOUT,
  getSessionToken,
  isAbortError,
} from '../../lib/api';

/**
 * Client local du journal d'audit et de la rétention.
 *
 * Pourquoi pas `src/lib/api.ts` ? Il est volontairement hors périmètre de
 * cette vague : ses helpers existants (`auditLog`, `retentionPreview`)
 * n'exposent ni l'acteur, ni la période, ni le curseur, ni les jours de
 * rétention. On consomme donc les MÊMES routes documentées (`/admin/audit`,
 * `/admin/retention/preview`) depuis ce module, sans modifier le client
 * partagé. Les erreurs sont normalisées comme les siennes (`ApiError`,
 * `ApiTimeoutError`, `ApiNetworkError`) pour que `userFacingErrorMessage`
 * garde un seul vocabulaire.
 */

export const AUDIT_PAGE_LIMIT = 50;

export interface AuditFilters {
  entity: string;
  action: string;
  actorUserId: string;
  /** `YYYY-MM-DD` (les bornes sont interprétées côté serveur, en UTC). */
  from: string;
  to: string;
}

export const EMPTY_AUDIT_FILTERS: AuditFilters = {
  entity: '',
  action: '',
  actorUserId: '',
  from: '',
  to: '',
};

export interface AuditRow {
  id: number;
  entity: string;
  entityId: number | null;
  action: string;
  actorUserId: number | null;
  actorName: string | null;
  createdAt: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  changedFields?: string[];
}

export interface AuditPage {
  audit: AuditRow[];
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
  filters: {
    entity: string | null;
    entityId: number | null;
    action: string | null;
    actorUserId: number | null;
    from: string | null;
    to: string | null;
  };
}

export interface RetentionPreview {
  events: number;
  audit: number;
  eventsDays: number;
  auditDays: number;
}

export interface RetentionDays {
  eventsDays?: number;
  auditDays?: number;
}

/** Construit la query string EXACTE envoyée à `/admin/audit` (testable sans réseau). */
export function buildAuditQuery(
  filters: AuditFilters,
  cursor: string | null = null,
  limit: number = AUDIT_PAGE_LIMIT,
): string {
  const params = new URLSearchParams();
  const entity = filters.entity.trim();
  const action = filters.action.trim();
  const actor = filters.actorUserId.trim();
  if (entity) params.set('entity', entity);
  if (action) params.set('action', action);
  if (actor) params.set('actorUserId', actor);
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (cursor) params.set('cursor', cursor);
  params.set('limit', String(limit));
  const query = params.toString();
  return query ? `?${query}` : '';
}

/** Query string de l'aperçu de rétention (jours explicites ou défauts serveur). */
export function buildRetentionQuery(days: RetentionDays = {}): string {
  const params = new URLSearchParams();
  if (days.eventsDays !== undefined) params.set('eventsDays', String(days.eventsDays));
  if (days.auditDays !== undefined) params.set('auditDays', String(days.auditDays));
  const query = params.toString();
  return query ? `?${query}` : '';
}

async function getJson<T>(endpoint: string): Promise<T> {
  const token = getSessionToken();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT.ms);
  try {
    const response = await fetch(`${API_BASE.replace(/\/$/, '')}${endpoint}`, {
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      let payload: Record<string, unknown> | null = null;
      try {
        payload = (await response.json()) as Record<string, unknown>;
      } catch {
        /* réponse non JSON : le statut suffit */
      }
      const message =
        typeof payload?.error === 'string' ? payload.error : `Erreur ${response.status}`;
      const retryAfterHeader = response.headers.get('Retry-After');
      const retryAfter = retryAfterHeader === null ? null : Number(retryAfterHeader);
      throw new ApiError(
        response.status,
        message,
        payload,
        retryAfter !== null && Number.isFinite(retryAfter) ? Math.max(0, Math.ceil(retryAfter)) : null,
      );
    }

    return (await response.json()) as T;
  } catch (error) {
    if (isAbortError(error)) throw new ApiTimeoutError();
    if (error instanceof ApiError) throw error;
    if (error instanceof TypeError) throw new ApiNetworkError();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function fetchAuditPage(
  filters: AuditFilters,
  cursor: string | null = null,
  limit: number = AUDIT_PAGE_LIMIT,
): Promise<AuditPage> {
  return getJson<AuditPage>(`/admin/audit${buildAuditQuery(filters, cursor, limit)}`);
}

export function fetchRetentionPreview(days: RetentionDays = {}): Promise<RetentionPreview> {
  return getJson<RetentionPreview>(`/admin/retention/preview${buildRetentionQuery(days)}`);
}
