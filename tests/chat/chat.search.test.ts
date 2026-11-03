import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { readFileSync } from 'node:fs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * Recherche dans la messagerie — application Express réelle + PGlite.
 *
 * Ce que ces tests figent :
 *   - le périmètre : un message direct reste invisible aux non-participants,
 *     même pour un admin ; un canal d'équipe ou admin reste fermé aux autres ;
 *   - les tombstones ne sortent jamais, les réponses de fil sont incluses ;
 *   - la pagination `before`, les bornes `q`/`limit` et l'échappement LIKE
 *     (`%`, `_`, `\`) ;
 *   - le quota de la route (120 / 15 min / IP + utilisateur).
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

const PASSWORD = 'chat-search-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let aliceToken = '';
let bobToken = '';
let carolToken = '';
let daveToken = '';

let adminId = 0;
let aliceId = 0;
let bobId = 0;
let carolId = 0;

let teamA = 0;
let teamB = 0;

let generalId = 0;
let adminChannelId = 0;
let teamAChannelId = 0;
let directAliceBobId = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string, teamId: number | null) {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role, teamId })
    .returning();
  return row.id as number;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

async function channelIdsOf(token: string) {
  const res = await auth(request(app).get('/api/chat/channels'), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.channels as Array<{ id: number; slug: string; name: string; kind: string }>;
}

async function insertMessage(
  channelId: number,
  authorId: number,
  body: string,
  parentMessageId: number | null = null,
): Promise<number> {
  const [row] = await db
    .insert(schema.chatMessages)
    .values({ channelId, authorId, body, parentMessageId })
    .returning({ id: schema.chatMessages.id });
  return row.id as number;
}

async function insertMessages(
  channelId: number,
  authorId: number,
  bodies: string[],
): Promise<number[]> {
  return Promise.all(bodies.map((body) => insertMessage(channelId, authorId, body)));
}

async function insertMessageAt(
  channelId: number,
  authorId: number,
  body: string,
  createdAt: Date,
): Promise<number> {
  const [row] = await db
    .insert(schema.chatMessages)
    .values({ channelId, authorId, body, createdAt })
    .returning({ id: schema.chatMessages.id });
  return row.id as number;
}

interface SearchBody {
  results: Array<{
    id: number;
    channelId: number;
    channelSlug: string;
    channelName: string;
    channelKind: string;
    authorId: number | null;
    authorName: string | null;
    body: string;
    createdAt: string;
    parentMessageId: number | null;
    isReply: boolean;
    rootMessageId: number;
  }>;
  hasMore: boolean;
}

async function searchOf(
  token: string,
  q: string,
  extra: {
    before?: number;
    limit?: number;
    channelId?: number;
    authorId?: number;
    from?: string;
    to?: string;
  } = {},
): Promise<SearchBody> {
  const res = await auth(request(app).get('/api/chat/search').query({ q, ...extra }), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as SearchBody;
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (sql: string, params?: readonly unknown[]) =>
        pg.query(sql, params === undefined ? undefined : [...params]) as never,
      exec: (sql: string) => pg.exec(sql),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  state.db = db;

  const [a] = await db.insert(schema.teams).values({ name: 'Équipe Alpha' }).returning();
  const [b] = await db.insert(schema.teams).values({ name: 'Équipe Bêta' }).returning();
  teamA = a.id;
  teamB = b.id;

  adminId = await insertUser('Admin Chat', 'admin-search@test.ch', 'admin', null);
  aliceId = await insertUser('Alice Alpha', 'alice-search@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob Alpha', 'bob-search@test.ch', 'agent', null);
  carolId = await insertUser('Carol Bêta', 'carol-search@test.ch', 'agent', teamB);
  await insertUser('Dave Sans Équipe', 'dave-search@test.ch', 'agent', null);

  await db.insert(schema.teamMembers).values([
    { teamId: teamA, userId: aliceId },
    { teamId: teamA, userId: bobId },
    { teamId: teamB, userId: carolId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-search@test.ch');
  aliceToken = await login('alice-search@test.ch');
  bobToken = await login('bob-search@test.ch');
  carolToken = await login('carol-search@test.ch');
  daveToken = await login('dave-search@test.ch');

  // `ensureChannelsFor` crée le général, l'admin et les canaux d'équipe.
  const adminChannels = await channelIdsOf(adminToken);
  generalId = adminChannels.find((channel) => channel.slug === 'general')!.id;
  adminChannelId = adminChannels.find((channel) => channel.slug === 'admin')!.id;
  teamAChannelId = adminChannels.find((channel) => channel.slug === `team-${teamA}`)!.id;

  const direct = await auth(
    request(app).post('/api/chat/direct'),
    aliceToken,
  ).send({ userId: bobId });
  expect(direct.status, JSON.stringify(direct.body)).toBe(201);
  directAliceBobId = direct.body.channel.id;
});

afterAll(async () => {
  await pg?.close();
});

describe('Recherche chat — validation et DTO', () => {
  it('exige un jeton et une requête de 2 à 100 caractères', async () => {
    const anonymous = await request(app).get('/api/chat/search').query({ q: 'bonjour' });
    expect(anonymous.status).toBe(401);

    for (const query of [
      {},
      { q: '' },
      { q: 'a' },
      { q: '  a  ' },
      { q: 'x'.repeat(101) },
      { q: 'bonjour', limit: '0' },
      { q: 'bonjour', limit: '51' },
      { q: 'bonjour', before: 'abc' },
      { q: 'bonjour', before: '-4' },
    ]) {
      const res = await auth(request(app).get('/api/chat/search').query(query), aliceToken);
      expect(res.status, JSON.stringify({ query, body: res.body })).toBe(400);
      expect(res.body.code).toBe('invalid_query');
    }
  });

  it('renvoie le DTO complet et trime la requête', async () => {
    const messageId = await insertMessage(
      generalId,
      aliceId,
      'searchbasicneedle premier message du général',
    );

    const page = await searchOf(aliceToken, '  searchbasicneedle  ');

    expect(page.hasMore).toBe(false);
    expect(page.results).toHaveLength(1);
    expect(page.results[0]).toMatchObject({
      id: messageId,
      channelId: generalId,
      channelSlug: 'general',
      channelName: 'Général',
      channelKind: 'general',
      authorId: aliceId,
      authorName: 'Alice Alpha',
      body: 'searchbasicneedle premier message du général',
      parentMessageId: null,
      isReply: false,
      rootMessageId: messageId,
    });
    expect(typeof page.results[0].createdAt).toBe('string');
    expect(Number.isNaN(new Date(page.results[0].createdAt).getTime())).toBe(false);
  });
});

describe('Recherche chat — périmètre d’accès', () => {
  it('ne révèle jamais un message direct à un non-participant, admin compris', async () => {
    await insertMessage(directAliceBobId, aliceId, 'dmsearchneedle secret entre Alice et Bob');

    expect((await searchOf(aliceToken, 'dmsearchneedle')).results).toHaveLength(1);
    expect((await searchOf(bobToken, 'dmsearchneedle')).results).toHaveLength(1);

    expect((await searchOf(carolToken, 'dmsearchneedle')).results).toEqual([]);
    expect((await searchOf(adminToken, 'dmsearchneedle')).results).toEqual([]);
  });

  it('cloisonne les canaux d’équipe', async () => {
    await insertMessage(teamAChannelId, aliceId, 'teamsearchneedle réservé à Alpha');

    expect((await searchOf(aliceToken, 'teamsearchneedle')).results).toHaveLength(1);
    expect((await searchOf(bobToken, 'teamsearchneedle')).results).toHaveLength(1);
    expect((await searchOf(adminToken, 'teamsearchneedle')).results).toHaveLength(1);
    expect((await searchOf(carolToken, 'teamsearchneedle')).results).toEqual([]);
  });

  it('réserve le canal admin aux administrateurs', async () => {
    await insertMessage(adminChannelId, adminId, 'adminsearchneedle décision interne');

    expect((await searchOf(adminToken, 'adminsearchneedle')).results).toHaveLength(1);
    expect((await searchOf(aliceToken, 'adminsearchneedle')).results).toEqual([]);
    expect((await searchOf(bobToken, 'adminsearchneedle')).results).toEqual([]);
    expect((await searchOf(carolToken, 'adminsearchneedle')).results).toEqual([]);
  });
});

describe('Recherche chat — tombstones, fils et pagination', () => {
  it('exclut les messages supprimés logiquement', async () => {
    const messageId = await insertMessage(
      generalId,
      aliceId,
      'tombstonesearchneedle ne doit pas ressortir',
    );
    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${messageId}`),
      aliceToken,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

    expect((await searchOf(aliceToken, 'tombstonesearchneedle')).results).toEqual([]);
    expect((await searchOf(bobToken, 'tombstonesearchneedle')).results).toEqual([]);
  });

  it('inclut les réponses avec isReply et rootMessageId', async () => {
    const rootId = await insertMessage(
      generalId,
      aliceId,
      'threadsearchneedle racine du fil',
    );
    const replyId = await insertMessage(
      generalId,
      bobId,
      'threadsearchneedle réponse du fil',
      rootId,
    );

    const page = await searchOf(aliceToken, 'threadsearchneedle');

    expect(page.results.map((result) => result.id)).toEqual([replyId, rootId]);
    const [reply, root] = page.results;
    expect(reply).toMatchObject({
      parentMessageId: rootId,
      isReply: true,
      rootMessageId: rootId,
      authorName: 'Bob Alpha',
    });
    expect(root).toMatchObject({
      parentMessageId: null,
      isReply: false,
      rootMessageId: rootId,
    });
  });

  it('pagine par id décroissant avec before et applique la limite par défaut', async () => {
    const ids = await insertMessages(
      generalId,
      aliceId,
      Array.from({ length: 5 }, (_, index) => `paginationsearchneedle ${index + 1}`),
    );

    const first = await searchOf(aliceToken, 'paginationsearchneedle', { limit: 2 });
    expect(first.results.map((result) => result.id)).toEqual([ids[4], ids[3]]);
    expect(first.hasMore).toBe(true);

    const second = await searchOf(aliceToken, 'paginationsearchneedle', {
      limit: 2,
      before: first.results[1].id,
    });
    expect(second.results.map((result) => result.id)).toEqual([ids[2], ids[1]]);
    expect(second.hasMore).toBe(true);

    const third = await searchOf(aliceToken, 'paginationsearchneedle', {
      limit: 2,
      before: second.results[1].id,
    });
    expect(third.results.map((result) => result.id)).toEqual([ids[0]]);
    expect(third.hasMore).toBe(false);

    const seen = new Set([
      ...first.results.map((result) => result.id),
      ...second.results.map((result) => result.id),
      ...third.results.map((result) => result.id),
    ]);
    expect(seen.size).toBe(5);

    await insertMessages(
      generalId,
      aliceId,
      Array.from({ length: 25 }, (_, index) => `defaultlimitsearchneedle ${index + 1}`),
    );
    const defaultPage = await searchOf(aliceToken, 'defaultlimitsearchneedle');
    expect(defaultPage.results).toHaveLength(20);
    expect(defaultPage.hasMore).toBe(true);
  });
});

describe('Recherche chat — filtres avancés', () => {
  it('restreint par canal accessible et refuse un canal hors périmètre', async () => {
    const generalMessage = await insertMessage(
      generalId,
      aliceId,
      'channelfilterneedle message général',
    );
    const teamMessage = await insertMessage(
      teamAChannelId,
      aliceId,
      'channelfilterneedle message équipe',
    );
    const directMessage = await insertMessage(
      directAliceBobId,
      aliceId,
      'channelfilterneedle message direct',
    );

    const all = await searchOf(aliceToken, 'channelfilterneedle');
    expect(all.results.map((result) => result.id)).toEqual([
      directMessage,
      teamMessage,
      generalMessage,
    ]);

    expect(
      (await searchOf(aliceToken, 'channelfilterneedle', { channelId: generalId })).results.map(
        (result) => result.id,
      ),
    ).toEqual([generalMessage]);
    expect(
      (await searchOf(aliceToken, 'channelfilterneedle', { channelId: teamAChannelId })).results.map(
        (result) => result.id,
      ),
    ).toEqual([teamMessage]);
    expect(
      (await searchOf(aliceToken, 'channelfilterneedle', { channelId: directAliceBobId })).results.map(
        (result) => result.id,
      ),
    ).toEqual([directMessage]);

    // L'admin n'est pas participant du direct : le filtre ne contourne pas
    // `listChannels` et renvoie le refus d'accès au canal.
    const adminDirect = await auth(
      request(app).get('/api/chat/search').query({ q: 'channelfilterneedle', channelId: directAliceBobId }),
      adminToken,
    );
    expect(adminDirect.status).toBe(403);
    expect(adminDirect.body.code).toBe('channel_forbidden');

    const carolTeam = await auth(
      request(app).get('/api/chat/search').query({ q: 'channelfilterneedle', channelId: teamAChannelId }),
      carolToken,
    );
    expect(carolTeam.status).toBe(403);
    expect(carolTeam.body.code).toBe('channel_forbidden');
  });

  it('restreint par auteur sans élargir le périmètre', async () => {
    const aliceMessage = await insertMessage(
      generalId,
      aliceId,
      'authorfilterneedle par Alice',
    );
    const bobMessage = await insertMessage(generalId, bobId, 'authorfilterneedle par Bob');
    const aliceTeamMessage = await insertMessage(
      teamAChannelId,
      aliceId,
      'authorfilterneedle équipe Alice',
    );

    expect(
      (await searchOf(aliceToken, 'authorfilterneedle', { authorId: aliceId })).results.map(
        (result) => result.id,
      ),
    ).toEqual([aliceTeamMessage, aliceMessage]);
    expect(
      (await searchOf(aliceToken, 'authorfilterneedle', { authorId: bobId })).results.map(
        (result) => result.id,
      ),
    ).toEqual([bobMessage]);
    expect(
      (await searchOf(aliceToken, 'authorfilterneedle', { authorId: 9_999_999 })).results,
    ).toEqual([]);

    // Carol voit le général mais pas le canal d'équipe Alpha, même en ciblant
    // son auteure : le filtre auteur ne contourne pas le périmètre des canaux.
    expect(
      (await searchOf(carolToken, 'authorfilterneedle', { authorId: aliceId })).results.map(
        (result) => result.id,
      ),
    ).toEqual([aliceMessage]);
  });

  it('borne les dates côté serveur, bornes incluses, sans décalage JS', async () => {
    const before = await insertMessageAt(
      generalId,
      aliceId,
      'datefilterneedle avant',
      new Date('2026-01-14T12:00:00.000Z'),
    );
    const start = await insertMessageAt(
      generalId,
      aliceId,
      'datefilterneedle début',
      new Date('2026-01-15T08:00:00.000Z'),
    );
    const end = await insertMessageAt(
      generalId,
      aliceId,
      'datefilterneedle fin',
      new Date('2026-01-15T20:00:00.000Z'),
    );
    const after = await insertMessageAt(
      generalId,
      aliceId,
      'datefilterneedle après',
      new Date('2026-01-16T12:00:00.000Z'),
    );

    const day = await searchOf(aliceToken, 'datefilterneedle', {
      from: '2026-01-15',
      to: '2026-01-15',
    });
    expect(day.results.map((result) => result.id)).toEqual([end, start]);

    const fromOnly = await searchOf(aliceToken, 'datefilterneedle', { from: '2026-01-15' });
    expect(fromOnly.results.map((result) => result.id)).toEqual([after, end, start]);

    const toOnly = await searchOf(aliceToken, 'datefilterneedle', { to: '2026-01-15' });
    expect(toOnly.results.map((result) => result.id)).toEqual([end, start, before]);

    const combined = await searchOf(aliceToken, 'datefilterneedle', {
      channelId: generalId,
      authorId: aliceId,
      from: '2026-01-15',
      to: '2026-01-16',
    });
    expect(combined.results.map((result) => result.id)).toEqual([after, end, start]);
  });

  it('rejette une plage inversée (invalid_date_range) et les filtres mal typés', async () => {
    const reversed = await auth(
      request(app).get('/api/chat/search').query({
        q: 'bonjour',
        from: '2026-02-01',
        to: '2026-01-01',
      }),
      aliceToken,
    );
    expect(reversed.status).toBe(400);
    expect(reversed.body.code).toBe('invalid_date_range');

    for (const query of [
      { q: 'bonjour', from: '2026-1-05' },
      { q: 'bonjour', to: '15/01/2026' },
      // Format correct mais date inexistante : refusée avant `::date`.
      { q: 'bonjour', from: '2026-02-30' },
      { q: 'bonjour', channelId: 'abc' },
      { q: 'bonjour', channelId: '0' },
      { q: 'bonjour', authorId: '-2' },
      { q: 'bonjour', authorId: '1.5' },
    ]) {
      const res = await auth(request(app).get('/api/chat/search').query(query), aliceToken);
      expect(res.status, JSON.stringify({ query, body: res.body })).toBe(400);
      expect(res.body.code).toBe('invalid_query');
    }
  });

  it('rejoue les filtres à chaque page de pagination', async () => {
    const kept = await insertMessages(
      generalId,
      aliceId,
      Array.from({ length: 5 }, (_, index) => `filterpaginationneedle ${index + 1}`),
    );
    // Même terme, autres canaux/auteurs : ils ne doivent jamais apparaître.
    await insertMessage(teamAChannelId, aliceId, 'filterpaginationneedle équipe');
    await insertMessage(generalId, bobId, 'filterpaginationneedle Bob');

    const first = await searchOf(aliceToken, 'filterpaginationneedle', {
      channelId: generalId,
      authorId: aliceId,
      limit: 2,
    });
    expect(first.results.map((result) => result.id)).toEqual([kept[4], kept[3]]);
    expect(first.hasMore).toBe(true);

    const second = await searchOf(aliceToken, 'filterpaginationneedle', {
      channelId: generalId,
      authorId: aliceId,
      limit: 2,
      before: first.results[1].id,
    });
    expect(second.results.map((result) => result.id)).toEqual([kept[2], kept[1]]);
    expect(second.hasMore).toBe(true);

    const third = await searchOf(aliceToken, 'filterpaginationneedle', {
      channelId: generalId,
      authorId: aliceId,
      limit: 2,
      before: second.results[1].id,
    });
    expect(third.results.map((result) => result.id)).toEqual([kept[0]]);
    expect(third.hasMore).toBe(false);
  });
});

describe('Recherche chat — échappement LIKE', () => {
  it('traite %, _ et \\ comme des caractères littéraux', async () => {
    await insertMessages(generalId, aliceId, [
      'percentsearchneedle 100% réel',
      'percentsearchneedle 100X autre',
      'underscoresearchneedle under_score',
      'underscoresearchneedle underXscore',
      'backslashsearchneedle path\\to\\file',
    ]);

    const percent = await searchOf(aliceToken, 'percentsearchneedle 100%');
    expect(percent.results.map((result) => result.body)).toEqual([
      'percentsearchneedle 100% réel',
    ]);

    const underscore = await searchOf(aliceToken, 'underscoresearchneedle under_score');
    expect(underscore.results.map((result) => result.body)).toEqual([
      'underscoresearchneedle under_score',
    ]);

    const backslash = await searchOf(aliceToken, 'backslashsearchneedle path\\to\\file');
    expect(backslash.results.map((result) => result.body)).toEqual([
      'backslashsearchneedle path\\to\\file',
    ]);
  });
});

describe('Recherche chat — quota de la route', () => {
  it('répond 429 après 120 recherches sur la fenêtre (IP + utilisateur)', async () => {
    // `q` invalide : le limiteur s'exécute AVANT la validation, donc chaque
    // appel consomme bien une unité sans toucher la base.
    for (let index = 0; index < 120; index += 1) {
      const res = await auth(request(app).get('/api/chat/search').query({ q: 'x' }), daveToken);
      expect(res.status, `appel ${index + 1}`).toBe(400);
    }

    const blocked = await auth(request(app).get('/api/chat/search').query({ q: 'x' }), daveToken);
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('rate_limited');
    expect(blocked.body.scope).toBe('route');
  });
});

describe('Recherche chat — contrat de l’interface', () => {
  const panelSource = readFileSync(
    new URL('../../src/components/chat/ChatSearchPanel.tsx', import.meta.url),
    'utf8',
  );

  it('expose canal, auteur, dates, reset et rejoue les filtres en pagination', () => {
    expect(panelSource).toContain('Filtrer par canal');
    expect(panelSource).toContain('Filtrer par auteur');
    expect(panelSource).toContain('Date de début');
    expect(panelSource).toContain('Date de fin');
    expect(panelSource).toContain('Réinitialiser les filtres');
    // `handleLoadMore` doit renvoyer les filtres courants, pas seulement `before`.
    expect(panelSource).toMatch(/\.\.\.currentFilters\(\),/);
    // Un changement de filtre vide les résultats de l'ancien filtre.
    expect(panelSource).toContain('lastFilterKeyRef.current !== filterKey');
  });
});
