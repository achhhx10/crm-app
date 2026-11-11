import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * W12 — transport HTTP Brevo.
 *
 * Railway bloque le SMTP sortant (587/465/2525) : le drain de l'outbox doit
 * pouvoir envoyer par HTTPS sans charger nodemailer. Ces tests figent :
 * - le payload exact de `POST /v3/smtp/email` (sender/replyTo/htmlContent) ;
 * - le repli SMTP quand `BREVO_API_KEY` est absent ;
 * - la remontée des 4xx/5xx dans `lastError`, sans clé ni corps dans les logs ;
 * - le fait qu'aucune clé ou corps d'e-mail ne fuite dans une erreur.
 */

const state = vi.hoisted(() => ({
  pending: [] as Array<Record<string, any>>,
  updates: [] as Array<Record<string, any>>,
  fetchMock: vi.fn(),
  sendMail: vi.fn(),
  close: vi.fn(),
  createTransport: vi.fn(),
}));

vi.mock('../../server/db/index.js', () => {
  const select = () => ({
    from: () => ({
      where: () => ({
        orderBy: () => ({
          limit: async () => state.pending,
        }),
      }),
    }),
  });
  const update = () => ({
    set: (values: Record<string, any>) => ({
      where: async () => {
        state.updates.push(values);
      },
    }),
  });
  const db = {
    select: vi.fn(select),
    update: vi.fn(update),
    /**
     * Claim atomique (migration 0054) : la requête réelle fait
     * `UPDATE … RETURNING` ; ce faux rend le lot que le test a préparé.
     */
    execute: vi.fn(async () => ({ rows: state.pending })),
  };
  return {
    db,
    default: db,
    dbReady: Promise.resolve(),
    pool: { end: vi.fn(), on: vi.fn(), query: vi.fn(), connect: vi.fn() },
  };
});

vi.mock('nodemailer', () => ({
  default: { createTransport: state.createTransport },
}));

import { drainOutbox, parseSender, sendEmailViaBrevo } from '../../server/utils/digest.js';

const ENV_KEYS = [
  'BREVO_API_KEY',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
  'SMTP_REPLY_TO',
] as const;

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  state.pending = [];
  state.updates = [];
  state.fetchMock.mockReset();
  state.sendMail.mockReset().mockResolvedValue({ messageId: 'smtp-test' });
  state.close.mockReset();
  state.createTransport.mockReset().mockReturnValue({
    sendMail: state.sendMail,
    close: state.close,
  });
  vi.stubGlobal('fetch', state.fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

describe('parseSender', () => {
  it('extrait le nom et l’adresse de SMTP_FROM', () => {
    expect(parseSender('CRM Suisse <no-reply@crm.test>')).toEqual({
      name: 'CRM Suisse',
      email: 'no-reply@crm.test',
    });
    expect(parseSender('"CRM, Inc." <no-reply@crm.test>')).toEqual({
      name: 'CRM, Inc.',
      email: 'no-reply@crm.test',
    });
  });

  it('accepte une adresse nue et fournit un repli', () => {
    expect(parseSender('no-reply@crm.test')).toEqual({ email: 'no-reply@crm.test' });
    expect(parseSender(undefined)).toEqual({ email: 'crm@localhost' });
    expect(parseSender('   ')).toEqual({ email: 'crm@localhost' });
  });
});

describe('sendEmailViaBrevo', () => {
  it('poste le payload Brevo attendu avec sender et replyTo', async () => {
    process.env.BREVO_API_KEY = 'xkeysib-test-secret';
    process.env.SMTP_FROM = 'CRM Suisse <no-reply@crm.test>';
    process.env.SMTP_REPLY_TO = 'Support <support@crm.test>';
    state.fetchMock.mockResolvedValue(jsonResponse({ messageId: '<1@brevo>' }, 201));

    await sendEmailViaBrevo({
      toEmail: 'client@example.com',
      subject: 'Bienvenue',
      bodyHtml: '<p>Bonjour</p>',
    });

    expect(state.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = state.fetchMock.mock.calls[0];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      'api-key': 'xkeysib-test-secret',
      'content-type': 'application/json',
      accept: 'application/json',
    });
    expect(JSON.parse(init.body)).toEqual({
      sender: { name: 'CRM Suisse', email: 'no-reply@crm.test' },
      to: [{ email: 'client@example.com' }],
      subject: 'Bienvenue',
      htmlContent: '<p>Bonjour</p>',
      replyTo: { name: 'Support', email: 'support@crm.test' },
    });
  });

  it('omet replyTo et le nom quand ils ne sont pas configurés', async () => {
    process.env.BREVO_API_KEY = 'xkeysib-test-secret';
    process.env.SMTP_FROM = 'no-reply@crm.test';
    state.fetchMock.mockResolvedValue(jsonResponse({ messageId: '<2@brevo>' }, 201));

    await sendEmailViaBrevo({ toEmail: 'client@example.com', subject: 'Sujet', bodyHtml: '<p>x</p>' });

    const payload = JSON.parse(state.fetchMock.mock.calls[0][1].body);
    expect(payload.sender).toEqual({ email: 'no-reply@crm.test' });
    expect(payload).not.toHaveProperty('replyTo');
  });

  it('refuse d’appeler l’API sans clé', async () => {
    await expect(
      sendEmailViaBrevo({ toEmail: 'client@example.com', subject: 'Sujet', bodyHtml: '<p>x</p>' }),
    ).rejects.toThrow('BREVO_API_KEY absent');
    expect(state.fetchMock).not.toHaveBeenCalled();
  });
});

describe('drainOutbox — transport Brevo', () => {
  it('envoie chaque ligne via l’API et marque l’outbox sent', async () => {
    process.env.BREVO_API_KEY = 'xkeysib-test-secret';
    process.env.SMTP_FROM = 'CRM <no-reply@crm.test>';
    state.pending = [
      { id: 1, toEmail: 'a@example.com', subject: 'A', bodyHtml: '<p>A</p>', attempts: 0 },
      { id: 2, toEmail: 'b@example.com', subject: 'B', bodyHtml: '<p>B</p>', attempts: 2 },
    ];
    state.fetchMock
      .mockResolvedValueOnce(jsonResponse({ messageId: '<a@brevo>' }, 201))
      .mockResolvedValueOnce(jsonResponse({ messageId: '<b@brevo>' }, 201));

    await expect(drainOutbox()).resolves.toEqual({ sent: 2, pending: 0 });

    expect(state.fetchMock).toHaveBeenCalledTimes(2);
    expect(state.createTransport).not.toHaveBeenCalled();
    expect(state.updates).toHaveLength(2);
    expect(state.updates[0]).toMatchObject({ status: 'sent', attempts: 1, lastError: null });
    expect(state.updates[1]).toMatchObject({ status: 'sent', attempts: 3, lastError: null });
    expect(state.updates[0].sentAt).toBeInstanceOf(Date);
  });

  it.each([401, 500])('mappe une erreur Brevo %i dans lastError', async (status) => {
    process.env.BREVO_API_KEY = 'xkeysib-super-secret';
    process.env.SMTP_FROM = 'CRM <no-reply@crm.test>';
    state.pending = [
      { id: 7, toEmail: 'a@example.com', subject: 'A', bodyHtml: '<p>CORPS-SECRET</p>', attempts: 0 },
    ];
    state.fetchMock.mockResolvedValue(
      jsonResponse(
        {
          code: status === 401 ? 'unauthorized' : 'internal_error',
          message: status === 401 ? 'Bad key xkeysib-super-secret' : 'Internal error',
        },
        status,
      ),
    );

    await expect(drainOutbox()).resolves.toEqual({ sent: 0, pending: 1 });

    expect(state.updates).toHaveLength(1);
    expect(state.updates[0].status).toBe('pending');
    expect(state.updates[0].attempts).toBe(1);
    expect(state.updates[0].lastError).toContain(`Brevo HTTP ${status}`);
    expect(state.updates[0].lastError).not.toContain('xkeysib-super-secret');
    expect(state.updates[0].lastError).not.toContain('CORPS-SECRET');
  });

  it('passe une ligne en failed après six tentatives', async () => {
    process.env.BREVO_API_KEY = 'xkeysib-test-secret';
    state.pending = [
      { id: 9, toEmail: 'a@example.com', subject: 'A', bodyHtml: '<p>A</p>', attempts: 5 },
    ];
    state.fetchMock.mockResolvedValue(jsonResponse({ message: 'boom' }, 500));

    await drainOutbox();

    expect(state.updates[0]).toMatchObject({ attempts: 6, status: 'failed' });
  });
});

describe('drainOutbox — repli sans clé Brevo', () => {
  it('utilise nodemailer SMTP quand BREVO_API_KEY est absent', async () => {
    process.env.SMTP_HOST = 'smtp-relay.brevo.com';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_USER = 'smtp-user@crm.test';
    process.env.SMTP_PASS = 'smtp-password';
    process.env.SMTP_FROM = 'CRM <no-reply@crm.test>';
    state.pending = [
      { id: 3, toEmail: 'a@example.com', subject: 'A', bodyHtml: '<p>A</p>', attempts: 0 },
    ];

    await expect(drainOutbox()).resolves.toEqual({ sent: 1, pending: 0 });

    expect(state.fetchMock).not.toHaveBeenCalled();
    expect(state.createTransport).toHaveBeenCalledWith({
      host: 'smtp-relay.brevo.com',
      port: 587,
      secure: false,
      auth: { user: 'smtp-user@crm.test', pass: 'smtp-password' },
    });
    expect(state.sendMail).toHaveBeenCalledWith({
      from: 'CRM <no-reply@crm.test>',
      to: 'a@example.com',
      subject: 'A',
      html: '<p>A</p>',
    });
    expect(state.close).toHaveBeenCalled();
    expect(state.updates[0]).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('laisse pending avec une trace explicite quand aucun transport n’est configuré', async () => {
    state.pending = [
      { id: 4, toEmail: 'a@example.com', subject: 'A', bodyHtml: '<p>A</p>', attempts: 0 },
    ];

    await expect(drainOutbox()).resolves.toEqual({ sent: 0, pending: 1 });

    expect(state.fetchMock).not.toHaveBeenCalled();
    expect(state.createTransport).not.toHaveBeenCalled();
    expect(state.updates[0].lastError).toContain('BREVO_API_KEY');
    expect(state.updates[0].lastError).toContain('SMTP_HOST');
  });
});

describe('confidentialité', () => {
  it('ne journalise ni la clé API ni le corps HTML', async () => {
    process.env.BREVO_API_KEY = 'xkeysib-never-log-me';
    process.env.SMTP_FROM = 'CRM <no-reply@crm.test>';
    state.fetchMock.mockResolvedValue(
      jsonResponse({ message: 'refusé pour xkeysib-never-log-me' }, 401),
    );
    const spies = ['log', 'info', 'warn', 'error', 'debug'].map((method) =>
      vi.spyOn(console, method as 'log').mockImplementation(() => {}),
    );

    let error: unknown;
    try {
      await sendEmailViaBrevo({
        toEmail: 'client@example.com',
        subject: 'Sujet',
        bodyHtml: '<p>CORPS-JAMAIS-LOG</p>',
      });
    } catch (caught) {
      error = caught;
    }

    expect(String(error)).toContain('Brevo HTTP 401');
    expect(String(error)).not.toContain('xkeysib-never-log-me');
    expect(String(error)).not.toContain('CORPS-JAMAIS-LOG');
    for (const spy of spies) {
      const logged = spy.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
      expect(logged).not.toContain('xkeysib-never-log-me');
      expect(logged).not.toContain('CORPS-JAMAIS-LOG');
    }
  });
});
