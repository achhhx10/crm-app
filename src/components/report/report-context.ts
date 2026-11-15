import type { ReportContext } from '../../lib/api';

/**
 * Contexte automatique d'un signalement de problème.
 *
 * Il est construit à partir de ce que le navigateur sait déjà (URL, rôle,
 * version applicative, agent) pour que l'admin puisse reproduire sans
 * redemander « tu étais où ? ». La fonction est PURE dès qu'on lui passe ses
 * entrées : les tests n'ont pas besoin d'un DOM.
 */

export type ReportCategory = 'bug' | 'performance' | 'comprehension' | 'autre';

export const REPORT_CATEGORIES: Array<{ value: ReportCategory; label: string }> = [
  { value: 'bug', label: 'Bug' },
  { value: 'performance', label: 'Performance' },
  { value: 'comprehension', label: 'Compréhension' },
  { value: 'autre', label: 'Autre' },
];

/** Marqueur lisible ajouté en tête du message : l'admin voit la catégorie. */
export function reportCategoryLabel(category: ReportCategory): string {
  return REPORT_CATEGORIES.find((entry) => entry.value === category)?.label ?? 'Autre';
}

/** `[Bug] le bouton ne répond pas` — sans toucher au texte de l'utilisateur. */
export function composeReportMessage(category: ReportCategory, description: string): string {
  return `[${reportCategoryLabel(category)}] ${description.trim()}`;
}

export interface ReportContextInput {
  pathname?: string;
  search?: string;
  role?: string | null;
  appVersion?: string | null;
  documentTitle?: string | null;
  userAgent?: string | null;
  storage?: Pick<Storage, 'getItem'> | null;
}

const CONTACT_PATH = /^\/contacts\/(\d+)(?:\/|$)/;
const STORAGE_CALL_SESSION_KEY = 'crm_call_session_id';

function positiveInt(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Extrait le prospect courant : fiche `/contacts/:id`, ou `?contact=` utilisé
 * par le poste d'appel pour les liens profonds.
 */
export function contactIdFromLocation(pathname: string, search: string): number | null {
  const fromPath = CONTACT_PATH.exec(pathname);
  if (fromPath) return positiveInt(fromPath[1]);
  const params = new URLSearchParams(search.startsWith('?') ? search : `?${search}`);
  return positiveInt(params.get('contact') ?? params.get('contactId'));
}

/** Session d'appel : paramètre d'URL, puis clé locale si elle existe. */
export function callSessionIdFromLocation(
  search: string,
  storage: Pick<Storage, 'getItem'> | null = null,
): number | null {
  const params = new URLSearchParams(search.startsWith('?') ? search : `?${search}`);
  const fromUrl = positiveInt(params.get('callSession') ?? params.get('callSessionId'));
  if (fromUrl) return fromUrl;
  try {
    return positiveInt(storage?.getItem(STORAGE_CALL_SESSION_KEY) ?? null);
  } catch {
    return null;
  }
}

export function buildReportContext(input: ReportContextInput = {}): ReportContext {
  const pathname = input.pathname ?? '';
  const search = input.search ?? '';
  // Bornes IDENTIQUES au schéma serveur (`requestContextSchema.strict()`) :
  // un contexte trop long ferait échouer TOUT le signalement, pas seulement
  // le champ concerné.
  const page = `${pathname}${search}`.slice(0, 200) || '/';
  const appVersion = ((input.appVersion ?? '').trim()
    || (input.documentTitle ?? '').trim()
    || 'version inconnue').slice(0, 40);

  return {
    page,
    role: input.role ? input.role.slice(0, 40) : null,
    appVersion,
    contactId: contactIdFromLocation(pathname, search),
    callSessionId: callSessionIdFromLocation(search, input.storage ?? null),
    userAgent: (input.userAgent ?? '').trim().slice(0, 300) || null,
  };
}

/** Version applicative exposée par le build, sinon le titre du document. */
function appVersionFromEnv(): string | null {
  try {
    return (import.meta.env.VITE_APP_VERSION as string | undefined) ?? null;
  } catch {
    return null;
  }
}

/**
 * Contexte réel du navigateur. Appelé uniquement à l'ouverture du dialogue :
 * aucun accès aux globales pendant le rendu SSR.
 */
export function readReportContext(
  role: string | null,
  overrides: Partial<ReportContextInput> = {},
): ReportContext {
  if (typeof window === 'undefined') {
    return buildReportContext({ role, ...overrides });
  }
  return buildReportContext({
    pathname: window.location.pathname,
    search: window.location.search,
    role,
    appVersion: appVersionFromEnv(),
    documentTitle: typeof document !== 'undefined' ? document.title : null,
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : null,
    storage: typeof localStorage !== 'undefined' ? localStorage : null,
    ...overrides,
  });
}
