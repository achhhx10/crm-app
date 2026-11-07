import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  CHAT_NOTIFY_DEFAULT_HELP,
  CHAT_NOTIFY_DEFAULT_OPTIONS,
  normalizeChatNotifyDefault,
  settingsChatNotifyErrorMessage,
} from '../../src/pages/SettingsPage';
import { ApiError } from '../../src/lib/api';

/**
 * Lot 4b — réglage global des notifications chat.
 *
 * Pas de jsdom dans ce dépôt : on verrouille les helpers purs (repli de la
 * valeur, options, copie, erreurs) et les contrats de source qui relient le
 * sélecteur à `/auth/me` puis à `PUT /me/preferences`.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(ROOT, 'src/pages/SettingsPage.tsx'), 'utf8');

describe('A5 — réglages en trois sections', () => {
  const source = readFileSync(new URL('../../src/pages/SettingsPage.tsx', import.meta.url), 'utf8');

  it('ordonne Mon compte, Sécurité puis Notifications', () => {
    const account = source.indexOf('settings-account-heading');
    const security = source.indexOf('settings-security-heading');
    const notifications = source.indexOf('settings-notifications-heading');
    expect(account).toBeGreaterThan(-1);
    expect(security).toBeGreaterThan(account);
    expect(notifications).toBeGreaterThan(security);
  });

  it('rend un skeleton et un succès explicite, sans jargon TOTP', () => {
    expect(source).toContain('<Skeleton');
    expect(source).toContain('Profil enregistré.');
    expect(source).toContain('Mot de passe modifié.');
    expect(source).toContain('Préférence de notifications enregistrée.');
    expect(source).not.toContain('TOTP');
    expect(source).toContain('Désactiver la double authentification');
  });
});

describe('réglages — notifications chat globales', () => {
  it('charge le défaut depuis /auth/me avec repli all', () => {
    expect(source).toContain('api.auth.me()');
    expect(source).toContain('normalizeChatNotifyDefault(data.chatNotifyDefault)');

    expect(normalizeChatNotifyDefault(undefined)).toBe('all');
    expect(normalizeChatNotifyDefault(null)).toBe('all');
    expect(normalizeChatNotifyDefault('bogus')).toBe('all');
    expect(normalizeChatNotifyDefault('all')).toBe('all');
    expect(normalizeChatNotifyDefault('mentions')).toBe('mentions');
    expect(normalizeChatNotifyDefault('none')).toBe('none');
  });

  it('propose exactement Toutes / Mentions / Aucune', () => {
    expect(CHAT_NOTIFY_DEFAULT_OPTIONS.map((option) => option.value)).toEqual([
      'all',
      'mentions',
      'none',
    ]);
    expect(CHAT_NOTIFY_DEFAULT_OPTIONS.map((option) => option.label)).toEqual([
      'Toutes',
      'Mentions',
      'Aucune',
    ]);
    expect(source).toContain('CHAT_NOTIFY_DEFAULT_OPTIONS.map');
    expect(source).toContain('id="settings-chat-notify"');
  });

  it('explique que le réglage par canal gagne et que seules les mentions notifient aujourd’hui', () => {
    expect(CHAT_NOTIFY_DEFAULT_HELP).toContain('préférence personnalisée');
    expect(CHAT_NOTIFY_DEFAULT_HELP).toContain('reste prioritaire');
    expect(CHAT_NOTIFY_DEFAULT_HELP).toContain(
      'seules les notifications de mention sont envoyées',
    );
    expect(source).toContain('{CHAT_NOTIFY_DEFAULT_HELP}');
  });

  it('enregistre par PUT /me/preferences sans userId et rafraîchit la session locale', () => {
    expect(source).toContain('api.me.updatePreferences({ chatNotifyDefault: value })');
    expect(source).toContain('normalizeChatNotifyDefault(updated.chatNotifyDefault)');
    expect(source).toContain('syncStoredUser({ chatNotifyDefault: saved })');
    expect(source).toContain(
      "toast('Préférence de notifications enregistrée', 'success')",
    );
    // Route strictement personnelle : aucun identifiant dans le corps.
    const start = source.indexOf('api.me.updatePreferences');
    const end = source.indexOf('})', start);
    expect(source.slice(start, end)).not.toContain('userId');
  });

  it('valide la valeur et restaure la préférence précédente en cas d’échec', () => {
    expect(settingsChatNotifyErrorMessage(new ApiError(400, 'invalid'))).toContain(
      'invalide',
    );
    expect(settingsChatNotifyErrorMessage(new ApiError(429, 'slow'))).toContain(
      'Trop de requêtes',
    );
    expect(settingsChatNotifyErrorMessage(new ApiError(500, 'boom'))).toContain(
      'serveur',
    );
    expect(settingsChatNotifyErrorMessage(new TypeError('Failed to fetch'))).toContain(
      'Connexion',
    );
    expect(settingsChatNotifyErrorMessage(new Error('panne locale'))).toBe('panne locale');

    expect(source).toContain('const previous = chatNotifyDefault;');
    expect(source).toContain('setChatNotifyDefault(previous);');
    expect(source).toContain('setNotifyError(settingsChatNotifyErrorMessage(error));');
    expect(source).toContain('disabled={savingNotify}');
  });

  it('ne journalise jamais la préférence', () => {
    const start = source.indexOf('const changeChatNotifyDefault');
    const end = source.indexOf('const saveName', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end);
    expect(block).not.toMatch(/console\.(log|info|warn|error|debug)/);
    expect(block).not.toContain('localStorage.setItem');
  });
});
