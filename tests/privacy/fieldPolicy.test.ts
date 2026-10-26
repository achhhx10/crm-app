import { describe, expect, it, vi } from 'vitest';
import {
  AGENT_CONTACT_FIELDS,
  AGENT_FORBIDDEN_CONTACT_FIELDS,
  projectContact,
  projectContacts,
} from '../../server/middleware/fieldPolicy.js';

/**
 * Tests unitaires de la projection : aucune base, aucun serveur. On vérifie la
 * liste blanche (forme stable, champs sensibles absents) et le fait que
 * l'admin garde l'objet complet.
 */
vi.mock('../../server/db/index.js', () => ({
  db: {},
  dbReady: Promise.resolve(),
  pool: { end: vi.fn(), on: vi.fn(), query: vi.fn(), connect: vi.fn() },
  default: {},
}));

const fullContact = {
  id: 42,
  businessName: 'Boulangerie du Coin',
  contactName: 'Marie',
  phone: '+41221234567',
  email: 'marie@example.test',
  city: 'Lausanne',
  activity: 'boulangerie',
  googleRating: 4.6,
  googleReviews: 120,
  hasSite: 'pas_de_site',
  siteUrl: null,
  siteStatus: 'pas_de_site',
  source: 'google_maps',
  stage: 'contacte',
  language: 'fr',
  notes: 'Rappeler lundi',
  objection: 'Trop cher',
  assignedTo: 7,
  lastCallAt: '2026-10-19T10:00:00.000Z',
  nextStepAt: '2026-10-21T09:00:00.000Z',
  dnc: 0,
  dncReason: null,
  archivedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  // Champs financiers / techniques qui ne doivent jamais sortir côté agent.
  dealValue: 12_000,
  revenue: 9_000,
  createdBy: 1,
};

describe('fieldPolicy — projection agent', () => {
  it('ne conserve que les champs de la liste blanche', () => {
    const projected = projectContact(fullContact, { userId: 7, role: 'agent' });
    expect(Object.keys(projected).sort()).toEqual([...AGENT_CONTACT_FIELDS].sort());
    expect(projected.businessName).toBe('Boulangerie du Coin');
    expect(projected.lastCallAt).toBe(fullContact.lastCallAt);
    expect(projected.nextStepAt).toBe(fullContact.nextStepAt);
  });

  it('exclut explicitement les champs financiers et de création', () => {
    const projected = projectContact(fullContact, { userId: 7, role: 'agent' }) as Record<string, unknown>;
    for (const field of AGENT_FORBIDDEN_CONTACT_FIELDS) {
      expect(projected, `champ interdit : ${field}`).not.toHaveProperty(field);
    }
    for (const field of ['source', 'objection', 'createdAt']) {
      expect(projected, `champ hors périmètre : ${field}`).not.toHaveProperty(field);
    }
    // Ouverts pour le pitch et la capture rapide du cockpit.
    expect(projected).toHaveProperty('contactName');
    expect(projected).toHaveProperty('hasSite');
    expect(projected).toHaveProperty('siteUrl');
  });

  it('normalise en null les champs d’enrichissement absents', () => {
    const projected = projectContact({ id: 1, businessName: 'Sans appel' }, { userId: 7, role: 'agent' });
    expect(projected.lastCallAt).toBeNull();
    expect(projected.nextStepAt).toBeNull();
  });

  it('rend l’objet complet à un admin ou au rôle brut admin', () => {
    const asUser = projectContact(fullContact, { userId: 1, role: 'admin' });
    expect(asUser).toBe(fullContact);

    const asRole = projectContact(fullContact, 'admin');
    expect(asRole).toBe(fullContact);
  });

  it('traite tout rôle inconnu comme agent', () => {
    const projected = projectContact(fullContact, { userId: 7, role: 'demarcheur' }) as Record<string, unknown>;
    expect(projected).not.toHaveProperty('dealValue');
    expect(Object.keys(projected).sort()).toEqual([...AGENT_CONTACT_FIELDS].sort());
  });

  it('projette une page entière sans muter les lignes', () => {
    const rows = [fullContact, { ...fullContact, id: 43 }];
    const projected = projectContacts(rows, { userId: 7, role: 'agent' });
    expect(projected).toHaveLength(2);
    expect(rows[0]).toBe(fullContact); // entrée intacte
    expect(projected[0]).not.toBe(fullContact);
    expect(projected[1]).toHaveProperty('id', 43);
  });
});
