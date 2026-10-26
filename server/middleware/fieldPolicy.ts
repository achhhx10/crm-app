import { and, eq, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { contacts } from '../db/schema.js';
import { isAdminUser, type PolicyUser } from './policy.js';

/**
 * POLITIQUE DE CHAMPS — P1.5 (privacy DTO agent)
 *
 * Un agent n'a pas besoin de tout le modèle `contacts` pour téléphoner : il a
 * besoin de savoir QUI appeler, COMMENT le joindre, OÙ il en est et QUAND le
 * rappeler. Le site est devenu une information de PITCH (proposer une refonte,
 * qualifier un prospect sans site) et le nom du contact ce qu'on demande dès
 * le décroché : ces champs sont donc ouverts au cockpit, en lecture comme en
 * correction. Le reste (source d'import, objet de la dernière objection,
 * historique complet, agrégats, données financières) n'est pas nécessaire à
 * l'appel et ne doit pas sortir de l'API agent.
 *
 * La règle est une LISTE BLANCHE, jamais une liste noire. Une colonne ajoutée
 * demain à `contacts` (un `deal_value`, un `created_by`, un cache de revenu…)
 * est donc exclue par défaut : il faut une décision explicite pour l'ouvrir.
 * Une liste noire aurait exactement le défaut inverse — elle oublie la
 * colonne que personne n'avait encore imaginée.
 *
 * L'ADMIN N'EST PAS PROJETÉ : ses routes existantes gardent leur payload
 * complet, octet pour octet. La projection ne s'applique qu'au rôle agent.
 */

/**
 * Champs strictement nécessaires à l'appel, dans l'ordre du contrat P1.5.
 *
 * `lastCallAt` et `nextStepAt` ne sont pas des colonnes de `contacts` : ils
 * sont enrichis par les routes de liste/détail à partir des appels DU MÊME
 * AGENT (jamais de ceux d'un pair). Ils sont présents ici pour que le
 * consommateur reçoive toujours la même forme, à `null` près.
 *
 * `nextStep` est le TEXTE de la prochaine action décidée par l'agent lors de
 * son dernier appel (« Relancer mardi », « Envoyer le devis »). C'est ce que
 * l'écran Prospects affiche dans la colonne « prochaine action » : sans le
 * texte, la colonne ne peut montrer qu'une date, et le rep doit ouvrir la
 * fiche pour savoir ce qu'il a promis. Comme `nextStepAt`, il vient des
 * appels de l'AGENT lui-même, jamais de ceux d'un pair.
 */
export const AGENT_CONTACT_FIELDS = [
  'id',
  'businessName',
  'contactName',
  'phone',
  'email',
  'city',
  'country',
  'activity',
  'googleRating',
  'googleReviews',
  'hasSite',
  'siteUrl',
  'siteStatus',
  'stage',
  'language',
  'notes',
  'assignedTo',
  'lastCallAt',
  'nextStepAt',
  'nextStep',
  'dnc',
] as const;

export type AgentContactField = (typeof AGENT_CONTACT_FIELDS)[number];
export type AgentContactProjection = Record<AgentContactField, unknown>;

/**
 * Champs financiers et techniques explicitement hors périmètre agent.
 *
 * Ils sont déjà exclus par la liste blanche ; cette constante existe pour que
 * la règle soit lisible et testable, et pour qu'un futur projeté « à la main »
 * puisse la réutiliser sans réinventer la liste. `createdBy` est inclus : un
 * agent n'a pas à savoir qui a créé la fiche (admin, import, autre agent).
 */
export const AGENT_FORBIDDEN_CONTACT_FIELDS = [
  'dealValue',
  'revenue',
  'amount',
  'dealsTotal',
  'totalRevenue',
  'createdBy',
  'created_by',
  'archivedBy',
  'archived_by',
  'placeId',
  'latitude',
  'longitude',
  'detailUrl',
] as const;

/** Un rôle/utilisateur est-il admin ? Accepte `req.user` ou un rôle brut. */
function isAdminActor(user: PolicyUser | string | null | undefined): boolean {
  if (typeof user === 'string') return user === 'admin';
  return isAdminUser(user ?? undefined);
}

/**
 * Projette un prospect vers la forme autorisée pour l'appelant.
 *
 * - admin (ou rôle `admin`) : la ligne est rendue TELLE QUELLE ;
 * - agent / rôle inconnu / absence d'utilisateur : liste blanche stricte.
 *
 * La fonction est pure : aucune requête, aucun accès DB. Les routes de liste
 * peuvent donc l'appliquer à une page entière sans N+1.
 */
export function projectContact<T extends Record<string, unknown>>(
  contact: T,
  user: PolicyUser | string | null | undefined,
): T | AgentContactProjection {
  if (isAdminActor(user)) return contact;

  const projected = {} as AgentContactProjection;
  for (const field of AGENT_CONTACT_FIELDS) {
    const value = contact?.[field];
    projected[field] = value === undefined ? null : value;
  }
  return projected;
}

/** Variante tableau, pour les routes de liste. */
export function projectContacts<T extends Record<string, unknown>>(
  rows: T[],
  user: PolicyUser | string | null | undefined,
): Array<T | AgentContactProjection> {
  return rows.map((row) => projectContact(row, user));
}

/**
 * L'agent peut-il accéder à CE prospect ?
 *
 * Deux chemins seulement, conformes au modèle P1.1 :
 *   1. le prospect lui est assigné (`contacts.assigned_to`) ;
 *   2. il en détient un claim de file ACTIF (non libéré, non expiré) — le
 *      claim peut exister avant que la réassignation du contact ne soit
 *      visible, et c'est le travail en cours qui fait foi.
 *
 * Un prospect assigné à un pair, ou resté dans la file partagée, n'est PAS
 * accessible. L'appelant doit répondre 404 et non 403 : un 403 confirmerait
 * l'existence de la fiche et permettrait d'énumérer le portefeuille des
 * autres agents. Le 404 est la même réponse que pour un identifiant qui
 * n'existe pas.
 */
export async function canAgentAccessContact(contactId: number, userId: number): Promise<boolean> {
  if (!Number.isInteger(contactId) || contactId <= 0) return false;
  if (!Number.isInteger(userId) || userId <= 0) return false;

  const rows = await db
    .select({ id: contacts.id })
    .from(contacts)
    .where(
      and(
        eq(contacts.id, contactId),
        or(
          eq(contacts.assignedTo, userId),
          // Claim actif : la jointure est écrite en SQL pour rester une seule
          // requête (pas de N+1) et pour que l'index partiel
          // `queue_claims_one_active` reste utilisable.
          sql`EXISTS (
            SELECT 1
            FROM queue_claims qc
            JOIN queue_items qi ON qi.id = qc.queue_item_id
            WHERE qi.contact_id = ${contactId}
              AND qc.user_id = ${userId}
              AND qc.released_at IS NULL
              AND qc.expires_at > NOW()
          )`,
        ),
      ),
    )
    .limit(1);

  return rows.length > 0;
}

/**
 * Variante consciente du rôle : l'admin accède à tout sans requête
 * supplémentaire (il n'a pas besoin d'un claim), l'agent passe par la règle
 * d'ownership/claim ci-dessus.
 */
export async function canAccessContact(
  user: PolicyUser | null | undefined,
  contactId: number,
): Promise<boolean> {
  if (!user) return false;
  if (isAdminUser(user)) return true;
  return canAgentAccessContact(contactId, user.userId);
}
