import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { applyTrainingContent } from '../../server/services/trainingContent.js';
import {
  CertificationDetail,
  EMPTY_TRAINING_AGENT_FILTERS,
  GrantCertificationForm,
  RevokeCertificationForm,
  TrainingAgentsTable,
  TrainingAgentsToolbar,
  TrainingAgentStatusCell,
  filterTrainingAgents,
} from '../../src/pages/AdminTrainingPage';
import type { TrainingAdminAgentRow } from '../../src/lib/api';

/**
 * ============================================================================
 * P0-4b — CONTRÔLE ADMIN TOTAL SUR LA CERTIFICATION N1
 * ============================================================================
 *
 * Le propriétaire doit pouvoir :
 *   - certifier N'IMPORTE QUEL compte agent actif, même non éligible, par
 *     dérogation (`admin_override`) avec un motif obligatoire ;
 *   - retirer la certification de n'importe qui, avec un motif obligatoire ;
 *   - constater l'effet IMMÉDIAT sur `canCall` ;
 *   - retrouver tous les comptes agent (y compris désactivés) par nom/email.
 *
 * Ce que ces tests verrouillent :
 *   - une dérogation ouvre le phoning d'un agent qui n'a AUCUN parcours ;
 *   - une révocation ferme le phoning immédiatement, sans attendre le TTL du
 *     cache du gate ;
 *   - un motif de moins de 5 caractères est refusé des deux côtés ;
 *   - un compte désactivé, un rôle non agent et une auto-action sont refusés ;
 *   - un agent non admin reçoit 403 ;
 *   - chaque décision est AUDITÉE avec son motif ;
 *   - l'écran admin rend le motif obligatoire et expose l'expiration.
 *
 * L'application Express réelle tourne contre PGlite : aucun accès réseau.
 */
const state = vi.hoisted(() => ({ db: undefined as any }));

vi.mock('../../server/db/index.js', () => {
  const lazyDb: any = new Proxy(
    {},
    {
      get(_target, prop) {
        const real = state.db;
        if (!real) throw new Error('test database not initialised');
        const value = (real as any)[prop];
        return typeof value === 'function' ? value.bind(real) : value;
      },
    },
  );
  return {
    db: lazyDb,
    dbReady: Promise.resolve(),
    pool: { end: vi.fn(), on: vi.fn(), query: vi.fn(), connect: vi.fn() },
    default: lazyDb,
  };
});

const PASSWORD = 'certification-control-password';

let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let adminToken = '';
/** Agent sans parcours : ni module, ni quiz, ni jeu de rôle. */
let agentId = 0;
let agentToken = '';
/** Agent réservé aux refus de validation (motif, compte désactivé…). */
let untouchedAgentId = 0;
/** Compte désactivé : aucune décision de certification ne doit passer. */
let disabledAgentId = 0;
/** Manager : rôle non agent, refusé. */
let managerId = 0;

const auth = (req: request.Test, token: string) => req.set('Authorization', `Bearer ${token}`);

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token as string;
}

async function insertUser(
  name: string,
  email: string,
  role: string,
  options: { disabled?: boolean } = {},
): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({
      name,
      email,
      password: await hashPassword(PASSWORD),
      role,
      ...(options.disabled ? { disabledAt: new Date() } : {}),
    })
    .returning();
  return row.id as number;
}

async function auditRows(): Promise<Array<{ action: string; after: any }>> {
  const result = await db.execute(sql`
    SELECT action, after
      FROM audit_log
     WHERE entity = 'training_certification'
     ORDER BY id
  `);
  return ((result.rows ?? []) as Array<{ action: string; after: any }>).map((row) => ({
    action: row.action,
    after: typeof row.after === 'string' ? JSON.parse(row.after) : row.after,
  }));
}

async function activeCertificationCount(userId: number): Promise<number> {
  const result = await db.execute(sql`
    SELECT COUNT(*)::int AS count
      FROM training_certifications
     WHERE user_id = ${userId} AND level = 'N1' AND status = 'active'
  `);
  return Number((result.rows as Array<{ count: number }>)?.[0]?.count ?? 0);
}

function agentRow(overview: any, userId: number): TrainingAdminAgentRow {
  const row = overview.agents.find((agent: TrainingAdminAgentRow) => agent.userId === userId);
  expect(row, `agent ${userId} absent de l’aperçu`).toBeDefined();
  return row;
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (sqlText: string, params?: readonly unknown[]) =>
        pg.query(sqlText, params === undefined ? undefined : [...params]) as never,
      exec: (sqlText: string) => pg.exec(sqlText),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  state.db = db;

  await applyTrainingContent(db);

  adminId = await insertUser('Admin Certif', 'admin-certif@test.ch', 'admin');
  agentId = await insertUser('Agent Pilote', 'pilot-agent@test.ch', 'agent');
  untouchedAgentId = await insertUser('Agent Intact', 'untouched-agent@test.ch', 'agent');
  disabledAgentId = await insertUser('Agent Désactivé', 'disabled-agent@test.ch', 'agent', {
    disabled: true,
  });
  managerId = await insertUser('Manager Refusé', 'manager-certif@test.ch', 'manager');

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-certif@test.ch');
  agentToken = await login('pilot-agent@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

/* ======================================================================== *
 * OCTROI PAR DÉROGATION — N'IMPORTE QUEL AGENT ACTIF
 * ======================================================================== */

describe('Certification — dérogation admin', () => {
  it('un agent sans parcours ne peut pas appeler avant la dérogation', async () => {
    const me = await auth(request(app).get('/api/training/me'), agentToken);
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect(me.body.status.eligible).toBe(false);
    expect(me.body.status.certified).toBe(false);
    expect(me.body.status.canCall).toBe(false);
    expect(me.body.certifications).toHaveLength(0);
  });

  it('l’admin certifie un agent NON ÉLIGIBLE par admin_override avec motif', async () => {
    const res = await auth(request(app).post('/api/admin/training/certifications'), adminToken).send({
      action: 'grant',
      userId: agentId,
      source: 'admin_override',
      reason: 'Pilote terrain — décision de la direction',
    });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.action).toBe('grant');
    expect(res.body.certification).toMatchObject({
      level: 'N1',
      source: 'admin_override',
      status: 'active',
      grantedBy: adminId,
    });
    // L'effet est renvoyé PAR le serveur : l'admin n'a pas à le déduire.
    expect(res.body.canCall).toBe(true);

    const me = await auth(request(app).get('/api/training/me'), agentToken);
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect(me.body.status.certified).toBe(true);
    expect(me.body.status.canCall).toBe(true);
    expect(me.body.status.certification.source).toBe('admin_override');
    expect(me.body.certifications).toHaveLength(1);
  });

  it('la dérogation est AUDITÉE avec son motif', async () => {
    const rows = await auditRows();
    const grant = rows.find((row) => row.action === 'grant_override');
    expect(grant).toBeDefined();
    expect(grant!.after).toMatchObject({
      userId: agentId,
      level: 'N1',
      source: 'admin_override',
      reason: 'Pilote terrain — décision de la direction',
      canCall: true,
    });
    // Le service écrit aussi sa trace générique `grant`.
    expect(rows.some((row) => row.action === 'grant')).toBe(true);
  });
});

/* ======================================================================== *
 * RETRAIT — EFFET IMMÉDIAT SUR canCall
 * ======================================================================== */

describe('Certification — retrait immédiat', () => {
  it('une révocation ferme canCall immédiatement, cache du gate compris', async () => {
    // On chauffe le cache du gate : /training/me évalue le gate et le met en
    // cache pour 5 secondes. La révocation doit invalider ce cache.
    const before = await auth(request(app).get('/api/training/me'), agentToken);
    expect(before.body.status.canCall).toBe(true);
    expect(before.body.gate.allowed).toBe(true);

    const revoked = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({
      action: 'revoke',
      userId: agentId,
      reason: 'Retrait pour contrôle qualité',
    });

    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    expect(revoked.body.action).toBe('revoke');
    expect(revoked.body.certification).toMatchObject({
      status: 'revoked',
      revokeReason: 'Retrait pour contrôle qualité',
    });
    expect(revoked.body.canCall).toBe(false);

    // Immédiatement après, sans attendre les 5 s : le droit d'appeler est
    // fermé, dans /training/me ET dans le gate.
    const after = await auth(request(app).get('/api/training/me'), agentToken);
    expect(after.status, JSON.stringify(after.body)).toBe(200);
    expect(after.body.status.certified).toBe(false);
    expect(after.body.status.canCall).toBe(false);
    expect(after.body.gate.allowed).toBe(false);
    expect(after.body.status.missing.map((item: any) => item.code)).toContain(
      'certification_revoked',
    );

    // Le gate réel refuse la prise de fiche.
    const gate = await auth(request(app).get('/api/queue/next'), agentToken);
    expect(gate.status).toBe(403);
    expect(gate.body.error).toBe('training_required');

    expect(await activeCertificationCount(agentId)).toBe(0);
  });

  it('le retrait est AUDITÉ avec son motif', async () => {
    const rows = await auditRows();
    const revoke = rows.find((row) => row.action === 'revoke');
    expect(revoke).toBeDefined();
    expect(revoke!.after).toMatchObject({
      userId: agentId,
      status: 'revoked',
      reason: 'Retrait pour contrôle qualité',
    });
  });
});

/* ======================================================================== *
 * GARDE-FOUS
 * ======================================================================== */

describe('Certification — garde-fous', () => {
  it('un motif de dérogation est obligatoire (5 caractères minimum)', async () => {
    const missing = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({ action: 'grant', userId: untouchedAgentId, source: 'admin_override' });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('reason_required');
    expect(missing.body.error).toContain('motif de dérogation');

    const tooShort = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({ action: 'grant', userId: untouchedAgentId, source: 'admin_override', reason: 'abcd' });
    expect(tooShort.status).toBe(400);
    expect(tooShort.body.code).toBe('reason_required');

    // Rien n'a été écrit.
    expect(await activeCertificationCount(untouchedAgentId)).toBe(0);
  });

  it('un motif de révocation est obligatoire (5 caractères minimum)', async () => {
    const missing = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({ action: 'revoke', userId: untouchedAgentId });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('reason_required');
    expect(missing.body.error).toContain('motif de révocation');

    const tooShort = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({ action: 'revoke', userId: untouchedAgentId, reason: 'abcd' });
    expect(tooShort.status).toBe(400);
    expect(tooShort.body.code).toBe('reason_required');
  });

  it('un compte désactivé est refusé, même avec un motif valable', async () => {
    const grant = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({
      action: 'grant',
      userId: disabledAgentId,
      source: 'admin_override',
      reason: 'Tentative sur un compte fermé',
    });
    expect(grant.status).toBe(409);
    expect(grant.body.code).toBe('account_disabled');

    const revoke = await auth(
      request(app).post('/api/admin/training/certifications'),
      adminToken,
    ).send({
      action: 'revoke',
      userId: disabledAgentId,
      reason: 'Tentative de retrait sur un compte fermé',
    });
    expect(revoke.status).toBe(409);
    expect(revoke.body.code).toBe('account_disabled');
  });

  it('un rôle non agent est refusé', async () => {
    const res = await auth(request(app).post('/api/admin/training/certifications'), adminToken).send({
      action: 'grant',
      userId: managerId,
      source: 'admin_override',
      reason: 'Un manager n’est pas un agent de phoning',
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('not_agent_account');
  });

  it('un compte inexistant est refusé (404)', async () => {
    const res = await auth(request(app).post('/api/admin/training/certifications'), adminToken).send({
      action: 'grant',
      userId: 999_999,
      source: 'admin_override',
      reason: 'Compte qui n’existe pas',
    });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('account_not_found');
  });

  it('l’admin ne peut pas modifier sa propre certification', async () => {
    const res = await auth(request(app).post('/api/admin/training/certifications'), adminToken).send({
      action: 'grant',
      userId: adminId,
      source: 'admin_override',
      reason: 'Auto-certification interdite',
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('self_action_forbidden');
  });

  it('un agent non admin reçoit 403 sur l’octroi comme sur le retrait', async () => {
    const grant = await auth(
      request(app).post('/api/admin/training/certifications'),
      agentToken,
    ).send({
      action: 'grant',
      userId: agentId,
      source: 'admin_override',
      reason: 'Je veux me certifier moi-même',
    });
    expect(grant.status).toBe(403);

    const revoke = await auth(
      request(app).post('/api/admin/training/certifications'),
      agentToken,
    ).send({ action: 'revoke', userId: agentId, reason: 'Je retire ma certification' });
    expect(revoke.status).toBe(403);
  });
});

/* ======================================================================== *
 * ÉCRAN ADMIN — RECHERCHE, STATUT, MOTIF, EXPIRATION
 * ======================================================================== */

describe('Console admin — recherche et rendu', () => {
  it('recherche TOUS les comptes agent, y compris désactivés et non éligibles', async () => {
    const res = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const rows = res.body.agents as TrainingAdminAgentRow[];
    expect(rows.some((row) => row.userId === disabledAgentId && row.disabled)).toBe(true);

    const disabled = filterTrainingAgents(rows, {
      ...EMPTY_TRAINING_AGENT_FILTERS,
      query: 'desactive',
    });
    expect(disabled.map((row) => row.userId)).toContain(disabledAgentId);

    const byEmail = filterTrainingAgents(rows, {
      ...EMPTY_TRAINING_AGENT_FILTERS,
      query: 'untouched-agent@',
    });
    expect(byEmail).toHaveLength(1);
    expect(byEmail[0].userId).toBe(untouchedAgentId);
    expect(byEmail[0].certified).toBe(false);
  });

  it('l’écran expose le statut N1, la source et la date d’expiration', async () => {
    const res = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    const row = agentRow(res.body, untouchedAgentId);

    const status = renderToStaticMarkup(
      createElement(TrainingAgentStatusCell, { row }),
    );
    expect(status).toContain('Non certifié');

    const withExpiry: TrainingAdminAgentRow = {
      ...row,
      certified: true,
      capabilities: [...row.capabilities],
      certification: {
        id: 999,
        level: 'N1',
        source: 'admin_override',
        status: 'active',
        score: null,
        issuedAt: '2026-11-01T10:00:00.000Z',
        expiresAt: '2026-12-31T12:00:00.000Z',
        grantedBy: adminId,
        revokedAt: null,
        revokeReason: null,
        contentVersion: 'fr-v1',
        capabilities: [...row.capabilities],
        isComplete: true,
      },
    };

    const detail = renderToStaticMarkup(createElement(CertificationDetail, { row: withExpiry }));
    expect(detail).toContain('Dérogation administrateur');
    expect(detail).toContain('Active');
    expect(detail).toContain('Expire le');
    expect(detail).toContain('31.12.2026');
    // Une certification sans expiration le dit explicitement.
    const noExpiry = renderToStaticMarkup(
      createElement(CertificationDetail, {
        row: {
          ...withExpiry,
          certification: { ...withExpiry.certification!, expiresAt: null },
        },
      }),
    );
    expect(noExpiry).toContain('Sans expiration');
  });

  it('le tableau rend le compte désactivé et le statut N1 sans confondre les états', async () => {
    const res = await auth(request(app).get('/api/admin/training/overview'), adminToken);
    const rows = [
      agentRow(res.body, untouchedAgentId),
      agentRow(res.body, disabledAgentId),
    ];

    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/admin/formation'] },
        createElement(TrainingAgentsTable, {
          rows,
          expandedUserId: null,
          onToggle: () => {},
          onGrant: () => {},
          onGrantPartial: () => {},
          onGrantOverride: () => {},
          onRevoke: () => {},
        }),
      ),
    );

    expect(html).toContain('Compte désactivé');
    expect(html).toContain(`training-agent-row-${disabledAgentId}`);
    expect(html).toContain('Non certifié');
  });

  it('le formulaire de dérogation exige un motif AVANT d’envoyer', () => {
    const html = renderToStaticMarkup(
      createElement(GrantCertificationForm, {
        agentName: 'Agent Pilote',
        initialCapabilities: [],
        mode: 'admin_override',
        busy: false,
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );

    expect(html).toContain('data-testid="override-form"');
    expect(html).toContain('Certifier Agent Pilote par dérogation');
    expect(html).toContain('Motif de la dérogation');
    expect(html).toContain('5 caractères minimum');
    // Le bouton est désactivé tant que le motif est vide.
    expect(html).toMatch(/type="submit"[^>]*disabled/);
  });

  it('le retrait exige lui aussi un motif de 5 caractères', () => {
    const html = renderToStaticMarkup(
      createElement(RevokeCertificationForm, {
        agentName: 'Agent Pilote',
        busy: false,
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    expect(html).toContain('Retirer la certification de Agent Pilote');
    expect(html).toContain('minLength="5"');
    expect(html).toMatch(/type="submit"[^>]*disabled/);
  });

  it('la barre de recherche annonce la recherche sur tous les comptes', () => {
    const html = renderToStaticMarkup(
      createElement(TrainingAgentsToolbar, {
        filters: EMPTY_TRAINING_AGENT_FILTERS,
        onChange: () => {},
        resultCount: 0,
        totalCount: 0,
      }),
    );
    expect(html).toContain('Rechercher un agent');
    expect(html).toContain('Nom ou email');
  });
});
