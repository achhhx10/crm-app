import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { sanitizeAttachmentFilename } from '../../server/services/chat.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * Lot 2 — pièces jointes images, sur l'application Express RÉELLE + PGlite.
 *
 * Contrats figés :
 *   - le format est décidé par les OCTETS (magic bytes), jamais par le
 *     `Content-Type`/l'extension du client ;
 *   - l'accès (auth + canal + archivage) précède le parsing multipart ;
 *   - l'upload est orphelin tant qu'il n'est pas rattaché, lisible par son seul
 *     uploader ;
 *   - le rattachement au message est transactionnel (tout ou rien, 3 max) ;
 *   - les listes ne transportent que id/filename/mime/size, jamais `data` ;
 *   - le tombstone supprime physiquement octets et réactions ;
 *   - la route de service applique les en-têtes anti-sniff/anti-XSS.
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

const PASSWORD = 'chat-attachments-password';
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from([0x00, 0x00, 0x00, 0x0d]),
  Buffer.from('fake-png-payload'),
]);
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('fake-jpeg-payload'),
]);
const WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('fake-webp-payload'),
]);
const GIF = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.from([0x01, 0x00])]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const HTML = Buffer.from('<!doctype html><script>alert(1)</script>');

// Lot 4c — conteneurs audio produits par MediaRecorder. Seule la signature
// binaire compte : le client peut mentir sur son Content-Type.
const WEBM_AUDIO = Buffer.concat([
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
  Buffer.from('fake-webm-opus-payload'),
]);
const MP4_AUDIO = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypM4A ', 'ascii'),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from('fake-m4a-payload'),
]);
const OGG_AUDIO = Buffer.concat([
  Buffer.from('OggS', 'ascii'),
  Buffer.from([0x00, 0x02]),
  Buffer.from('fake-ogg-opus-payload'),
]);
// MPEG/MP3 : en-tête de trame valide pour un décodeur, mais aucun conteneur
// accepté par l'API (ni EBML, ni ftyp, ni OggS).
const MPEG_AUDIO = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.from('fake-mp3')]);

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
let daveId = 0;

let teamA = 0;
let teamB = 0;

let generalId = 0;
let teamAChannelId = 0;
let teamBChannelId = 0;

let archivedChannelId = 0;

const auth = (req: request.Test, token = aliceToken) =>
  req.set('Authorization', `Bearer ${token}`);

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

async function channelsOf(token: string) {
  const res = await auth(request(app).get('/api/chat/channels'), token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.channels as Array<{ id: number; slug: string }>;
}

function upload(
  token: string,
  channelId: number,
  data: Buffer,
  filename = 'photo.png',
  contentType = 'image/png',
) {
  return auth(request(app).post(`/api/chat/channels/${channelId}/attachments`), token).attach(
    'file',
    data,
    { filename, contentType },
  );
}

async function uploadOk(
  token: string,
  channelId: number,
  data: Buffer,
  filename?: string,
  contentType = 'image/png',
) {
  const res = await upload(token, channelId, data, filename, contentType);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.attachment as { id: number; filename: string; mime: string; size: number };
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

  const [a] = await db.insert(schema.teams).values({ name: 'Attachments Alpha' }).returning();
  const [b] = await db.insert(schema.teams).values({ name: 'Attachments Bêta' }).returning();
  teamA = a.id;
  teamB = b.id;

  adminId = await insertUser('Admin PJ', 'admin-pj@test.ch', 'admin', null);
  aliceId = await insertUser('Alice PJ', 'alice-pj@test.ch', 'agent', teamA);
  bobId = await insertUser('Bob PJ', 'bob-pj@test.ch', 'agent', teamA);
  carolId = await insertUser('Carol PJ', 'carol-pj@test.ch', 'agent', teamB);
  daveId = await insertUser('Dave PJ', 'dave-pj@test.ch', 'agent', null);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-pj@test.ch');
  aliceToken = await login('alice-pj@test.ch');
  bobToken = await login('bob-pj@test.ch');
  carolToken = await login('carol-pj@test.ch');
  daveToken = await login('dave-pj@test.ch');

  const channels = await channelsOf(adminToken);
  generalId = channels.find((channel) => channel.slug === 'general')!.id;
  teamAChannelId = channels.find((channel) => channel.slug === `team-${teamA}`)!.id;
  teamBChannelId = channels.find((channel) => channel.slug === `team-${teamB}`)!.id;

  const created = await auth(request(app).post('/api/admin/chat/channels'), adminToken).send({
    name: 'Uploads archivés',
    memberIds: [aliceId],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  archivedChannelId = created.body.channel.id;
  const archived = await auth(
    request(app).patch(`/api/admin/chat/channels/${archivedChannelId}`),
    adminToken,
  ).send({ archived: true });
  expect(archived.status, JSON.stringify(archived.body)).toBe(200);
});

afterAll(async () => {
  await pg?.close();
});

describe('Lot 2 — upload : auth, accès, archivage avant parsing', () => {
  it('refuse sans jeton (401), hors canal (403) et sur canal archivé (409)', async () => {
    const anonymous = await request(app)
      .post(`/api/chat/channels/${generalId}/attachments`)
      .attach('file', PNG, { filename: 'a.png', contentType: 'image/png' });
    expect(anonymous.status).toBe(401);

    // Carol (équipe B) n'a pas accès au canal de l'équipe A.
    const forbidden = await upload(carolToken, teamAChannelId, PNG);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    // Membre du canal custom mais canal archivé : upload refusé.
    const archived = await upload(aliceToken, archivedChannelId, PNG);
    expect(archived.status).toBe(409);
    expect(archived.body.code).toBe('channel_archived');

    // Aucun fichier n'a été inséré pour ces tentatives.
    const count = await pg.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_attachments',
    );
    expect(Number(count.rows[0].count)).toBe(0);
  });
});

describe('Lot 2 — upload : taille, signature binaire, nom', () => {
  it('accepte PNG, JPEG et WebP et renvoie uniquement les métadonnées', async () => {
    const png = await uploadOk(aliceToken, generalId, PNG, 'capture.png');
    expect(png).toEqual({
      id: expect.any(Number),
      filename: 'capture.png',
      mime: 'image/png',
      size: PNG.length,
    });
    expect(png).not.toHaveProperty('data');

    const jpeg = await uploadOk(aliceToken, generalId, JPEG, 'photo.jpg');
    expect(jpeg.mime).toBe('image/jpeg');

    const webp = await uploadOk(aliceToken, generalId, WEBP, 'image.webp');
    expect(webp.mime).toBe('image/webp');

    const rows = await db
      .select({ data: schema.chatAttachments.data, mime: schema.chatAttachments.mime })
      .from(schema.chatAttachments)
      .where(eq(schema.chatAttachments.id, png.id));
    expect(Buffer.from(rows[0].data).equals(PNG)).toBe(true);
    expect(rows[0].mime).toBe('image/png');
  });

  it('ne fait pas confiance au Content-Type ni à l’extension du client', async () => {
    // Octets PNG réels, mais client qui prétend HTML : c'est le sniff qui gagne.
    const res = await upload(aliceToken, generalId, PNG, 'attaque.html', 'text/html');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.attachment.mime).toBe('image/png');
  });

  it('refuse GIF, SVG et HTML par signature (415), même déguisés', async () => {
    for (const payload of [GIF, SVG, HTML]) {
      const res = await upload(aliceToken, generalId, payload, 'faux.png', 'image/png');
      expect(res.status, JSON.stringify(res.body)).toBe(415);
      expect(res.body.code).toBe('unsupported_attachment_type');
    }
  });

  it('refuse un fichier de plus de 2 Mio (413) et un fichier vide (400)', async () => {
    const tooBig = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);
    const big = await upload(aliceToken, generalId, tooBig, 'enorme.png');
    expect(big.status).toBe(413);
    expect(big.body.code).toBe('attachment_too_large');

    const empty = await upload(aliceToken, generalId, Buffer.alloc(0), 'vide.png');
    expect(empty.status).toBe(400);
  });

  it('nettoie le nom : basename, contrôles retirés, repli si vide', async () => {
    const traversal = await upload(aliceToken, generalId, PNG, '../../etc/pass word.png');
    expect(traversal.status, JSON.stringify(traversal.body)).toBe(201);
    expect(traversal.body.attachment.filename).toBe('pass word.png');

    // Les caractères de contrôle et un nom vide ne peuvent pas transiter dans
    // un en-tête multipart : on verrouille la fonction de nettoyage directement.
    expect(sanitizeAttachmentFilename('..\\..\\evil\u0000name.png', 'image/png')).toBe(
      'evilname.png',
    );
    expect(sanitizeAttachmentFilename(` ${'x'.repeat(200)}.png`, 'image/jpeg')).toHaveLength(
      120,
    );
    expect(sanitizeAttachmentFilename('///', 'image/png')).toBe('image.png');
    expect(sanitizeAttachmentFilename('', 'image/webp')).toBe('image.webp');
  });
});

describe('Lot 4c — notes vocales : signature binaire audio', () => {
  it('accepte WebM, MP4/M4A et OGG et stocke les octets sans les exposer', async () => {
    const webm = await uploadOk(
      aliceToken,
      generalId,
      WEBM_AUDIO,
      'note-vocale.webm',
      'audio/webm',
    );
    expect(webm).toEqual({
      id: expect.any(Number),
      filename: 'note-vocale.webm',
      mime: 'audio/webm',
      size: WEBM_AUDIO.length,
    });
    expect(webm).not.toHaveProperty('data');

    const mp4 = await uploadOk(aliceToken, generalId, MP4_AUDIO, 'note-vocale.m4a', 'audio/mp4');
    expect(mp4.mime).toBe('audio/mp4');

    const ogg = await uploadOk(aliceToken, generalId, OGG_AUDIO, 'note-vocale.ogg', 'audio/ogg');
    expect(ogg.mime).toBe('audio/ogg');

    const rows = await db
      .select({ data: schema.chatAttachments.data, mime: schema.chatAttachments.mime })
      .from(schema.chatAttachments)
      .where(eq(schema.chatAttachments.id, webm.id));
    expect(Buffer.from(rows[0].data).equals(WEBM_AUDIO)).toBe(true);
    expect(rows[0].mime).toBe('audio/webm');
  });

  it('refuse audio/mpeg (415) malgré un Content-Type et une extension crédibles', async () => {
    const res = await upload(aliceToken, generalId, MPEG_AUDIO, 'note.mp3', 'audio/mpeg');
    expect(res.status, JSON.stringify(res.body)).toBe(415);
    expect(res.body.code).toBe('unsupported_attachment_type');
  });

  it('applique la limite de 2 Mio aux notes vocales (413)', async () => {
    const tooBig = Buffer.concat([OGG_AUDIO, Buffer.alloc(2 * 1024 * 1024)]);
    const res = await upload(aliceToken, generalId, tooBig, 'note.ogg', 'audio/ogg');
    expect(res.status).toBe(413);
    expect(res.body.code).toBe('attachment_too_large');
  });
});

describe('Lot 2 — rattachement transactionnel au message', () => {
  it('accepte 1 à 3 pièces jointes et un corps vide seulement avec pièce jointe', async () => {
    const first = await uploadOk(aliceToken, generalId, PNG, 'un.png');
    const second = await uploadOk(aliceToken, generalId, JPEG, 'deux.jpg');
    const third = await uploadOk(aliceToken, generalId, WEBP, 'trois.webp');

    const sent = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ attachmentIds: [first.id, second.id, third.id] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.message.body).toBe('');
    expect(sent.body.message.attachments).toEqual([
      { id: first.id, filename: 'un.png', mime: 'image/png', size: first.size },
      { id: second.id, filename: 'deux.jpg', mime: 'image/jpeg', size: second.size },
      { id: third.id, filename: 'trois.webp', mime: 'image/webp', size: third.size },
    ]);
    expect(sent.body.message.attachments.every((entry: any) => !('data' in entry))).toBe(true);

    const rows = await db
      .select({ messageId: schema.chatAttachments.messageId })
      .from(schema.chatAttachments)
      .where(eq(schema.chatAttachments.id, first.id));
    expect(rows[0].messageId).toBe(sent.body.message.id);
  });

  it('refuse un corps vide sans pièce jointe (400 body_required)', async () => {
    const empty = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({});
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe('body_required');

    const blank = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: '   ' });
    expect(blank.status).toBe(400);
    expect(blank.body.code).toBe('body_required');
  });

  it('refuse plus de trois pièces jointes (400 too_many_attachments)', async () => {
    const ids: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      const item = await uploadOk(aliceToken, generalId, PNG, `plein-${index}.png`);
      ids.push(item.id);
    }
    const res = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: 'Trop', attachmentIds: ids });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('too_many_attachments');
  });

  it('refuse une pièce jointe d’un autre canal ou déjà rattachée', async () => {
    const generalAttachment = await uploadOk(aliceToken, generalId, PNG);
    const crossChannel = await auth(
      request(app).post(`/api/chat/channels/${teamAChannelId}/messages`),
      aliceToken,
    ).send({ body: 'Mauvais canal', attachmentIds: [generalAttachment.id] });
    expect(crossChannel.status).toBe(400);
    expect(crossChannel.body.code).toBe('invalid_attachment');

    const linked = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: 'Premier lien', attachmentIds: [generalAttachment.id] });
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);

    const replay = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: 'Deuxième lien', attachmentIds: [generalAttachment.id] });
    expect(replay.status).toBe(400);
    expect(replay.body.code).toBe('invalid_attachment');
  });

  it('refuse la pièce jointe d’un autre uploader (403) et un id inconnu (404)', async () => {
    const aliceAttachment = await uploadOk(aliceToken, generalId, PNG, 'a-alice.png');

    const mismatch = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      bobToken,
    ).send({ body: 'Vol de pièce jointe', attachmentIds: [aliceAttachment.id] });
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.code).toBe('attachment_forbidden');

    const unknown = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: 'Fantôme', attachmentIds: [999_999] });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('attachment_not_found');
  });

  it('rattache aussi les pièces jointes d’une réponse de fil', async () => {
    const root = await auth(
      request(app).post(`/api/chat/channels/${teamAChannelId}/messages`),
      aliceToken,
    ).send({ body: 'Racine du fil' });
    expect(root.status, JSON.stringify(root.body)).toBe(201);

    const attachment = await uploadOk(aliceToken, teamAChannelId, PNG, 'reponse.png');
    const reply = await auth(
      request(app).post(`/api/chat/channels/${teamAChannelId}/messages`),
      aliceToken,
    ).send({
      body: '',
      parentMessageId: root.body.message.id,
      attachmentIds: [attachment.id],
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    expect(reply.body.message.parentMessageId).toBe(root.body.message.id);
    expect(reply.body.message.attachments).toHaveLength(1);

    const page = await auth(
      request(app).get(`/api/chat/messages/${root.body.message.id}/replies`),
      aliceToken,
    );
    expect(page.status).toBe(200);
    expect(page.body.replies[0].attachments).toEqual([
      {
        id: attachment.id,
        filename: 'reponse.png',
        mime: 'image/png',
        size: attachment.size,
      },
    ]);
  });
});

describe('Lot 2 — listes : métadonnées seules, jamais data', () => {
  it('renvoie les métadonnées dans la page de messages sans octets', async () => {
    const root = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: 'Avec image' });
    const attachment = await uploadOk(aliceToken, generalId, PNG, 'liste.png');
    const linked = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: '', attachmentIds: [attachment.id] });
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);

    const page = await auth(
      request(app).get(`/api/chat/channels/${generalId}/messages?limit=100`),
      aliceToken,
    );
    expect(page.status).toBe(200);
    const found = page.body.messages.find(
      (message: any) => message.id === linked.body.message.id,
    );
    expect(found.attachments).toEqual([
      { id: attachment.id, filename: 'liste.png', mime: 'image/png', size: PNG.length },
    ]);
    expect(JSON.stringify(page.body)).not.toContain('"data"');
    expect(page.body.messages.every((message: any) => !('data' in message))).toBe(true);
    expect(root.status).toBe(201);
  });
});

describe('Lot 2 — service authentifié des octets', () => {
  it('sert les octets avec les en-têtes anti-sniff et sans cache', async () => {
    const attachment = await uploadOk(aliceToken, generalId, PNG, 'servie.png');
    const sent = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: '', attachmentIds: [attachment.id] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);

    const res = await auth(request(app).get(`/api/chat/attachments/${attachment.id}`), bobToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.headers['content-type']).toContain('image/png');
    expect(res.headers['content-length']).toBe(String(PNG.length));
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'");
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['content-disposition']).toContain('inline');
    expect(res.headers['content-disposition']).toContain('servie.png');
    expect(Buffer.from(res.body).equals(PNG)).toBe(true);
  });

  it('réserve un upload non rattaché à son uploader (404 pour les autres)', async () => {
    const orphan = await uploadOk(aliceToken, generalId, PNG, 'orpheline.png');

    const owner = await auth(request(app).get(`/api/chat/attachments/${orphan.id}`), aliceToken);
    expect(owner.status).toBe(200);

    const stranger = await auth(request(app).get(`/api/chat/attachments/${orphan.id}`), bobToken);
    expect(stranger.status).toBe(404);
    expect(stranger.body.code).toBe('attachment_not_found');

    // Même un admin non concerné n'a aucune raison de lire un upload orphelin.
    const admin = await auth(request(app).get(`/api/chat/attachments/${orphan.id}`), adminToken);
    expect(admin.status).toBe(404);
  });

  it('refuse la lecture d’un canal inter-équipes (403) et un id inconnu (404)', async () => {
    const attachment = await uploadOk(aliceToken, teamAChannelId, PNG, 'equipe-a.png');
    const sent = await auth(
      request(app).post(`/api/chat/channels/${teamAChannelId}/messages`),
      aliceToken,
    ).send({ body: '', attachmentIds: [attachment.id] });
    expect(sent.status).toBe(201);

    const forbidden = await auth(
      request(app).get(`/api/chat/attachments/${attachment.id}`),
      carolToken,
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('channel_forbidden');

    expect((await auth(request(app).get('/api/chat/attachments/999999'), aliceToken)).status).toBe(404);
    expect((await auth(request(app).get('/api/chat/attachments/abc'), aliceToken)).status).toBe(400);
  });
});

describe('Lot 2 — tombstone : octets et réactions supprimés', () => {
  it('supprime physiquement les pièces jointes et les réactions, garde le message', async () => {
    const attachment = await uploadOk(aliceToken, generalId, PNG, 'a-supprimer.png');
    const sent = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ attachmentIds: [attachment.id] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const messageId = sent.body.message.id as number;

    const reacted = await auth(
      request(app).post(`/api/chat/messages/${messageId}/reactions`),
      bobToken,
    ).send({ reaction: 'heart' });
    expect(reacted.status, JSON.stringify(reacted.body)).toBe(200);

    const deleted = await auth(
      request(app).delete(`/api/chat/messages/${messageId}`),
      aliceToken,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(deleted.body.message.deletedAt).toBeTruthy();
    expect(deleted.body.message.attachments).toEqual([]);

    const attachmentRows = await db
      .select({ id: schema.chatAttachments.id })
      .from(schema.chatAttachments)
      .where(eq(schema.chatAttachments.messageId, messageId));
    expect(attachmentRows).toHaveLength(0);

    const reactionRows = await db
      .select({ messageId: schema.chatMessageReactions.messageId })
      .from(schema.chatMessageReactions)
      .where(eq(schema.chatMessageReactions.messageId, messageId));
    expect(reactionRows).toHaveLength(0);

    const messageRows = await db
      .select({ id: schema.chatMessages.id, deletedAt: schema.chatMessages.deletedAt })
      .from(schema.chatMessages)
      .where(eq(schema.chatMessages.id, messageId));
    expect(messageRows).toHaveLength(1);
    expect(messageRows[0].deletedAt).toBeTruthy();

    const served = await auth(
      request(app).get(`/api/chat/attachments/${attachment.id}`),
      aliceToken,
    );
    expect(served.status).toBe(404);

    // Rejouer la suppression reste idempotent.
    const replay = await auth(
      request(app).delete(`/api/chat/messages/${messageId}`),
      aliceToken,
    );
    expect(replay.status).toBe(200);
  });
});

describe('Lot 2 — non-régression des canaux sans équipe', () => {
  it('Dave (général seulement) peut lire une pièce jointe du général', async () => {
    const attachment = await uploadOk(aliceToken, generalId, PNG, 'pour-dave.png');
    const sent = await auth(
      request(app).post(`/api/chat/channels/${generalId}/messages`),
      aliceToken,
    ).send({ body: 'Visible de tous', attachmentIds: [attachment.id] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);

    const res = await auth(request(app).get(`/api/chat/attachments/${attachment.id}`), daveToken);
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body).equals(PNG)).toBe(true);
  });
});
