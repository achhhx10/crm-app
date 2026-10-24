import { describe, expect, it } from 'vitest';
import {
  ROLES,
  canAccessContact,
  canAccessUser,
  contactScope,
  isAdminUser,
  isSameTeam,
  normalizeRole,
  requireAdmin,
  requireRole,
  requireSelfOrAdmin,
  requireTeamScope,
} from '../../server/middleware/policy.js';

/**
 * F0.2 — couche de politiques centralisée.
 *
 * Fonctions pures : aucun accès base, aucun serveur HTTP. Ces tests fixent la
 * règle une fois pour toutes — les routes ne doivent plus la réécrire.
 */

function invoke(middleware: any, req: any) {
  const res: any = {
    statusCode: 0,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  let nextCalled = false;
  middleware(req, res, () => {
    nextCalled = true;
  });
  return { status: res.statusCode, body: res.body, nextCalled };
}

const agent = { userId: 7, role: 'agent', teamId: 1 };
const legacyAgent = { userId: 7, role: 'demarcheur', teamId: 1 };
const admin = { userId: 1, role: 'admin', teamId: null };

describe('F0.2 — rôles', () => {
  it('normalise le rôle historique « demarcheur » vers « agent »', () => {
    expect(ROLES).toEqual(['admin', 'agent', 'manager']);
    expect(normalizeRole('demarcheur')).toBe('agent');
    expect(normalizeRole('agent')).toBe('agent');
    expect(normalizeRole('manager')).toBe('manager');
    expect(normalizeRole('admin')).toBe('admin');
    expect(normalizeRole(undefined)).toBe('agent');
    expect(normalizeRole('valeur-inconnue')).toBe('agent');
  });

  it('requireRole accepte un jeton historique « demarcheur » pour le rôle agent', () => {
    const result = invoke(requireRole('agent'), {
      user: legacyAgent,
      params: {},
      body: {},
    });
    expect(result.nextCalled).toBe(true);
    expect(result.status).toBe(0);
  });

  it('requireAdmin refuse un agent, même historique', () => {
    for (const user of [agent, legacyAgent]) {
      const result = invoke(requireAdmin, { user, params: {}, body: {} });
      expect(result.status).toBe(403);
      expect(result.body).toEqual({ error: 'Accès interdit' });
    }
  });

  it('requireAdmin refuse une requête sans session', () => {
    const result = invoke(requireAdmin, { params: {}, body: {} });
    expect(result.status).toBe(401);
  });

  it('requireAdmin laisse passer un admin', () => {
    const result = invoke(requireAdmin, { user: admin, params: {}, body: {} });
    expect(result.nextCalled).toBe(true);
  });
});

describe('F0.2 — self ou admin', () => {
  const middleware = requireSelfOrAdmin('id');

  it('autorise l’utilisateur sur sa propre ligne', () => {
    const result = invoke(middleware, { user: agent, params: { id: '7' }, body: {} });
    expect(result.nextCalled).toBe(true);
  });

  it('refuse la ligne d’un pair', () => {
    const result = invoke(middleware, { user: agent, params: { id: '8' }, body: {} });
    expect(result.status).toBe(403);
  });

  it('autorise l’admin sur n’importe quelle ligne', () => {
    const result = invoke(middleware, { user: admin, params: { id: '8' }, body: {} });
    expect(result.nextCalled).toBe(true);
  });

  it('refuse un identifiant absent ou illisible sans fuite d’information', () => {
    const result = invoke(middleware, { user: agent, params: {}, body: {} });
    expect(result.status).toBe(403);
  });
});

describe('F0.2 — périmètre prospects et équipes', () => {
  it('un agent ne voit que le prospect qui lui est assigné', () => {
    expect(canAccessContact(agent, { assignedTo: 7 })).toBe(true);
    expect(canAccessContact(agent, { assignedTo: 8 })).toBe(false);
    expect(canAccessContact(agent, { assignedTo: null })).toBe(false);
    expect(canAccessContact(legacyAgent, { assignedTo: 7 })).toBe(true);
  });

  it('un admin voit tous les prospects, y compris la file partagée', () => {
    expect(canAccessContact(admin, { assignedTo: 8 })).toBe(true);
    expect(canAccessContact(admin, { assignedTo: null })).toBe(true);
  });

  it('canAccessUser applique self-or-admin', () => {
    expect(canAccessUser(agent, 7)).toBe(true);
    expect(canAccessUser(agent, 8)).toBe(false);
    expect(canAccessUser(admin, 8)).toBe(true);
    expect(canAccessUser(undefined, 7)).toBe(false);
  });

  it('isAdminUser ne confond pas un agent historique avec un admin', () => {
    expect(isAdminUser(admin)).toBe(true);
    expect(isAdminUser(agent)).toBe(false);
    expect(isAdminUser(legacyAgent)).toBe(false);
  });

  it('le périmètre équipe est réservé à ses membres (et aux admins)', () => {
    expect(isSameTeam(agent, 1)).toBe(true);
    expect(isSameTeam(agent, 2)).toBe(false);
    expect(isSameTeam(admin, 2)).toBe(true);

    expect(invoke(requireTeamScope('teamId'), { user: agent, params: { teamId: '1' }, body: {} }).nextCalled).toBe(true);
    expect(invoke(requireTeamScope('teamId'), { user: agent, params: { teamId: '2' }, body: {} }).status).toBe(403);
    expect(invoke(requireTeamScope('teamId'), { user: admin, params: { teamId: '2' }, body: {} }).nextCalled).toBe(true);
  });

  it('contactScope est un filtre SQL (et non une autorisation d’écriture)', () => {
    expect(contactScope(admin)).toBeTruthy();
    expect(contactScope(agent)).toBeTruthy();
  });
});
