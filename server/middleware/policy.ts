import { NextFunction, Response } from 'express';
import { eq, sql, type SQL } from 'drizzle-orm';
import { contacts } from '../db/schema.js';
import type { AuthRequest } from './auth.js';

/**
 * COUCHE DE POLITIQUES — F0.2
 *
 * Un seul endroit décide QUI a le droit de faire QUOI. Avant, chaque routeur
 * réécrivait `req.user.role === 'admin'` et sa propre variante d'ownership :
 * trois copies suffisent pour que l'une d'elles oublie un cas et ouvre une
 * porte. Les routeurs doivent maintenant appeler ces helpers, jamais rejouer
 * la règle.
 *
 * RÈGLE PRODUIT :
 *   admin → voit et administre tout ;
 *   agent → uniquement SES prospects (contacts.assigned_to = lui) et SES
 *           propres données. Un prospect de la file partagée n'est pas lisible
 *           par un agent (décision client déjà appliquée par
 *           utils/ownership.ts) ; un prospect d'un pair ne l'est pas non plus.
 *
 * COMPATIBILITÉ : les jetons émis avant F0.2 portent `role: 'demarcheur'`.
 * `normalizeRole` les lit comme `agent`, donc `requireRole('agent')` continue
 * de les accepter et `isAdminUser` ne les confond jamais avec un admin.
 */
export const ROLES = ['admin', 'agent', 'manager'] as const;
export type Role = (typeof ROLES)[number];

export interface PolicyUser {
  userId: number;
  role?: string | null;
  /** Équipe principale, chargée par authMiddleware (jamais dans le JWT). */
  teamId?: number | null;
}

/** Toute valeur qui n'est pas explicitement `admin` est un agent. */
export function normalizeRole(role: unknown): Role {
  if (role === 'admin') return 'admin';
  if (role === 'manager') return 'manager';
  return 'agent';
}

/** L'admin est le seul rôle global. Aucun alias historique ne l'élargit. */
export function isAdminUser(user: PolicyUser | undefined | null): boolean {
  return user?.role === 'admin';
}

/** Manager métier : scope département/pays, jamais les réglages globaux. */
export function isManagerUser(user: PolicyUser | undefined | null): boolean {
  return user?.role === 'manager';
}

function refuse(res: Response, status: 401 | 403): void {
  if (status === 401) {
    res.status(401).json({ error: 'Token manquant' });
    return;
  }
  res.status(403).json({ error: 'Accès interdit' });
}

/** Réservé aux administrateurs. Suppose `authMiddleware` déjà passé. */
export function requireAdmin(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    refuse(res, 401);
    return;
  }
  if (!isAdminUser(req.user)) {
    refuse(res, 403);
    return;
  }
  next();
}

/** Réservé aux managers (le scope est vérifié par les routes/services). */
export function requireManager(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    refuse(res, 401);
    return;
  }
  if (!isManagerUser(req.user)) {
    refuse(res, 403);
    return;
  }
  next();
}

/** Admin ou manager : utilisé par les routes à périmètre délégué. */
export function requireManagerOrAdmin(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    refuse(res, 401);
    return;
  }
  if (!isAdminUser(req.user) && !isManagerUser(req.user)) {
    refuse(res, 403);
    return;
  }
  next();
}

/**
 * Exige l'un des rôles donnés.
 *
 * `requireRole('agent')` accepte donc les jetons historiques `demarcheur`
 * (normalisation), et `requireRole('admin')` reste strict.
 */
export function requireRole(...roles: Array<Role | string>) {
  const allowed = new Set(roles.map((role) => normalizeRole(role)));
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      refuse(res, 401);
      return;
    }
    if (!allowed.has(normalizeRole(req.user.role))) {
      refuse(res, 403);
      return;
    }
    next();
  };
}

/**
 * Autorise l'utilisateur sur sa propre ressource, ou un admin sur toute
 * ressource. Le paramètre est lu dans `req.params` puis `req.body` (les routes
 * `PUT /me` n'ont pas d'identifiant d'URL).
 *
 * Un identifiant absent ou illisible renvoie 403 (et non 400) : on ne dit pas
 * à un agent si la ressource existe.
 */
export function requireSelfOrAdmin(param = 'id') {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      refuse(res, 401);
      return;
    }
    if (isAdminUser(req.user)) {
      next();
      return;
    }
    const raw = req.params?.[param] ?? (req.body as Record<string, unknown> | undefined)?.[param];
    const targetId = Number(raw);
    if (Number.isInteger(targetId) && targetId > 0 && targetId === req.user.userId) {
      next();
      return;
    }
    refuse(res, 403);
  };
}

/** Règle de lecture d'un prospect (même sémantique que utils/ownership.ts). */
export function canAccessContact(
  user: PolicyUser | undefined | null,
  contact: { assignedTo: number | null },
): boolean {
  if (isAdminUser(user)) return true;
  return Boolean(user) && contact.assignedTo === user!.userId;
}

/** Règle d'accès à une ligne `users` : soi-même ou admin. */
export function canAccessUser(user: PolicyUser | undefined | null, targetUserId: number): boolean {
  if (isAdminUser(user)) return true;
  return Boolean(user) && user!.userId === targetUserId;
}

/** Un admin voit toutes les équipes ; un agent seulement la sienne. */
export function isSameTeam(user: PolicyUser | undefined | null, teamId: number | null | undefined): boolean {
  if (isAdminUser(user)) return true;
  if (!user || user.teamId === null || user.teamId === undefined) return false;
  if (teamId === null || teamId === undefined) return false;
  return Number(user.teamId) === Number(teamId);
}

/** Middleware de périmètre équipe (paramètre d'URL ou champ de corps). */
export function requireTeamScope(param = 'teamId') {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      refuse(res, 401);
      return;
    }
    const raw = req.params?.[param] ?? (req.body as Record<string, unknown> | undefined)?.[param];
    const teamId = Number(raw);
    if (isSameTeam(req.user, Number.isFinite(teamId) ? teamId : null)) {
      next();
      return;
    }
    refuse(res, 403);
  };
}

/**
 * Filtre SQL de LISTE pour `contacts` : l'admin n'a aucun filtre, l'agent est
 * limité à ses assignations. C'est un filtre de LECTURE — l'écriture reste
 * décidée par `canWriteContact` (utils/ownership.ts), qui gèle aussi les
 * prospects archivés.
 */
export function contactScope(user: PolicyUser | undefined | null): SQL {
  if (isAdminUser(user)) return sql`1=1`;
  if (!user) return sql`1=0`;
  return eq(contacts.assignedTo, user.userId) as SQL;
}

/** Alias sémantique pour les routeurs qui parlent de « team scope ». */
export const canAccessTeam = isSameTeam;
