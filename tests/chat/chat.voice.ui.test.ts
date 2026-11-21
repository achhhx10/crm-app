import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  VOICE_MIME_CANDIDATES,
  VOICE_NOTE_MAX_SECONDS,
  canRecordAudio,
  formatVoiceDuration,
  normalizeAudioMime,
  pickAudioMimeType,
  shouldAutoStop,
  voiceNoteFilename,
  voiceRecorderErrorMessage,
} from '../../src/components/chat/voiceNotes';
import {
  ChatComposerContext,
  MessageComposer,
} from '../../src/components/chat/MessageComposer';
import {
  AttachmentPreview,
  attachmentPreviewKind,
} from '../../src/components/chat/AttachmentPreview';

/**
 * Lot 4c — notes vocales : helpers purs, SSR et contrats de source.
 *
 * Le projet n'embarque pas jsdom. On vérifie donc :
 *   - les helpers (aucune API navigateur avant un clic) ;
 *   - le rendu statique initial (micro absent si MediaRecorder manque) ;
 *   - les invariants de source (getUserMedia dans le handler, timers, pistes) ;
 *   - la CSP et la Permissions-Policy réellement déployées.
 * Aucun test n'ouvre de vrai microphone : `getUserMedia` est toujours un spy.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(join(ROOT, relative), 'utf8');

const composerSource = read('src/components/chat/MessageComposer.tsx');
const previewSource = read('src/components/chat/AttachmentPreview.tsx');
const serverSource = read('server/index.ts');
const headersSource = read('public/_headers');

/** En-têtes Cloudflare Pages d'une section (`/*`, `/sw.js`…). */
function headersFor(source: string): Map<string, string> {
  const headers = new Map<string, string>();
  let active = false;
  for (const line of headersSource.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      active = line.trim() === source;
      continue;
    }
    if (!active) continue;
    const separator = line.indexOf(':');
    if (separator > 0) {
      headers.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
    }
  }
  return headers;
}

const renderComposer = () =>
  renderToStaticMarkup(
    React.createElement(
      ChatComposerContext.Provider,
      { value: { uploadAttachment: async () => null } },
      React.createElement(MessageComposer, {
        members: [],
        onSend: async () => {},
        sending: false,
        channelName: 'Général',
      }),
    ),
  );

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Lot 4c — helpers de note vocale', () => {
  it('fige la durée et l’ordre des conteneurs MediaRecorder', () => {
    expect(VOICE_NOTE_MAX_SECONDS).toBe(60);
    expect([...VOICE_MIME_CANDIDATES]).toEqual([
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
      'audio/ogg;codecs=opus',
      'audio/ogg',
    ]);
  });

  it('normalise le MIME en retirant codecs, espaces et casse', () => {
    expect(normalizeAudioMime('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(normalizeAudioMime(' AUDIO/MP4 ; codecs=mp4a.40.2 ')).toBe('audio/mp4');
    expect(normalizeAudioMime('audio/ogg')).toBe('audio/ogg');
    expect(normalizeAudioMime(null)).toBe('');
    expect(normalizeAudioMime(undefined)).toBe('');
    expect(normalizeAudioMime('')).toBe('');
  });

  it('choisit le premier format supporté, sans jamais lever', () => {
    const supports = (...types: string[]) => ({
      isTypeSupported: (mime: string) => types.includes(mime),
    });

    expect(pickAudioMimeType(null)).toBeNull();
    expect(pickAudioMimeType({})).toBeNull();
    expect(pickAudioMimeType(supports('audio/webm;codecs=opus'))).toBe(
      'audio/webm;codecs=opus',
    );
    expect(pickAudioMimeType(supports('audio/webm'))).toBe('audio/webm');
    expect(pickAudioMimeType(supports('audio/mp4'))).toBe('audio/mp4');
    expect(pickAudioMimeType(supports('audio/ogg'))).toBe('audio/ogg');
    expect(pickAudioMimeType(supports('audio/ogg;codecs=opus', 'audio/ogg'))).toBe(
      'audio/ogg;codecs=opus',
    );
    expect(pickAudioMimeType(supports('video/webm'))).toBeNull();
    expect(
      pickAudioMimeType({
        isTypeSupported: () => {
          throw new Error('boom');
        },
      }),
    ).toBeNull();
  });

  it('nomme le fichier selon le conteneur, avec un horodatage stable', () => {
    const at = new Date('2026-11-03T10:05:09Z');
    expect(voiceNoteFilename('audio/webm;codecs=opus', at)).toBe(
      'note-vocale-20261103-100509.webm',
    );
    expect(voiceNoteFilename('audio/mp4', at)).toBe('note-vocale-20261103-100509.m4a');
    expect(voiceNoteFilename('audio/ogg', at)).toBe('note-vocale-20261103-100509.ogg');
    expect(voiceNoteFilename(null, at)).toBe('note-vocale-20261103-100509.webm');
    expect(voiceNoteFilename('audio/webm', new Date(Number.NaN))).toMatch(
      /^note-vocale-\d{8}-\d{6}\.webm$/,
    );
  });

  it('formate la durée et déclenche l’arrêt à 60 s', () => {
    expect(formatVoiceDuration(0)).toBe('0:00');
    expect(formatVoiceDuration(9)).toBe('0:09');
    expect(formatVoiceDuration(59.9)).toBe('0:59');
    expect(formatVoiceDuration(60)).toBe('1:00');
    expect(formatVoiceDuration(65)).toBe('1:05');
    expect(formatVoiceDuration(-3)).toBe('0:00');
    expect(formatVoiceDuration(Number.NaN)).toBe('0:00');

    expect(shouldAutoStop(0)).toBe(false);
    expect(shouldAutoStop(59)).toBe(false);
    expect(shouldAutoStop(59.9)).toBe(false);
    expect(shouldAutoStop(60)).toBe(true);
    expect(shouldAutoStop(61)).toBe(true);
    expect(shouldAutoStop(Number.NaN)).toBe(false);
    expect(shouldAutoStop(30, 30)).toBe(true);
  });

  it('traduit les refus micro connus en messages actionnables', () => {
    const notAllowed = voiceRecorderErrorMessage({ name: 'NotAllowedError' });
    expect(notAllowed).toContain('refusé');
    expect(notAllowed).toContain('microphone');

    expect(voiceRecorderErrorMessage({ name: 'SecurityError' })).toContain('HTTPS');
    expect(voiceRecorderErrorMessage({ name: 'NotFoundError' })).toContain(
      'Aucun microphone',
    );
    expect(voiceRecorderErrorMessage({ name: 'NotReadableError' })).toContain(
      'déjà utilisé',
    );
    expect(voiceRecorderErrorMessage({ name: 'AbortError' })).toContain('interrompu');
    expect(voiceRecorderErrorMessage('NotAllowedError')).toContain('refusé');
    expect(voiceRecorderErrorMessage({ name: 'UnknownError' })).toContain('Impossible');
    expect(voiceRecorderErrorMessage(null)).toContain('Impossible');
    expect(voiceRecorderErrorMessage(new Error('boom'))).toContain('Impossible');
  });

  it('canRecordAudio est sûr en SSR et exige les deux APIs', () => {
    // Environnement Node : aucun MediaRecorder, aucun window.
    expect(canRecordAudio()).toBe(false);

    vi.stubGlobal('window', {});
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn() } });
    vi.stubGlobal('MediaRecorder', class {
      static isTypeSupported() {
        return true;
      }
    });
    expect(canRecordAudio()).toBe(true);

    vi.stubGlobal('navigator', {});
    expect(canRecordAudio()).toBe(false);

    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn() } });
    vi.stubGlobal('MediaRecorder', undefined);
    expect(canRecordAudio()).toBe(false);
  });
});

describe('Lot 4c — composeur : micro au clic seulement', () => {
  it('ne rend aucun micro en SSR quand MediaRecorder manque', () => {
    const markup = renderComposer();
    expect(markup).toContain('aria-label="Joindre un fichier"');
    expect(markup).toContain('application/pdf');
    expect(markup).toContain('image/jpeg');
    expect(markup).not.toContain('Enregistrer une note vocale');
    expect(markup).not.toContain('<audio');
  });

  it('rend le micro à côté du trombone quand l’API existe, sans demander la permission', () => {
    const getUserMedia = vi.fn();
    vi.stubGlobal('window', {});
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    vi.stubGlobal('MediaRecorder', class {
      static isTypeSupported() {
        return true;
      }
    });

    const markup = renderComposer();
    expect(markup).toContain('aria-label="Enregistrer une note vocale"');
    expect(markup).toContain('aria-label="Joindre un fichier"');
    expect(markup).toContain('Enregistrer une note vocale (1:00 max)');
    expect(markup).toContain('aria-pressed="false"');
    // Le rendu ne doit jamais déclencher getUserMedia : seule la permission au
    // clic est acceptable.
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('garde getUserMedia et MediaRecorder hors du scope module', () => {
    const moduleScope = composerSource.slice(
      0,
      composerSource.indexOf('export function MessageComposer'),
    );
    expect(moduleScope).not.toContain('getUserMedia');
    expect(moduleScope).not.toContain('new MediaRecorder');

    const start = composerSource.indexOf('async function startRecording');
    const end = composerSource.indexOf('function cancelRecording');
    const startBlock = composerSource.slice(start, end);
    expect(startBlock).toContain('navigator.mediaDevices.getUserMedia({ audio: true })');
    expect(startBlock).toContain('new MediaRecorder(stream, { mimeType })');
    expect(startBlock).toContain('recorder.start(250)');
    expect(startBlock).toContain('VOICE_NOTE_MAX_SECONDS * 1000');
  });

  it('borne l’enregistrement, coupe le micro et nettoie les ressources', () => {
    expect(composerSource).toContain("document.addEventListener('visibilitychange'");
    expect(composerSource).toContain('shouldAutoStop(elapsed)');
    expect(composerSource).toContain('track.stop()');
    expect(composerSource).toContain('clearRecordingTimers()');
    expect(composerSource).toContain('stopMediaStream()');
    expect(composerSource).toContain('formatVoiceDuration(elapsedSeconds)');
    expect(composerSource).toContain('Annuler l’enregistrement');
    expect(composerSource).toContain('VOICE_NOTE_MAX_SECONDS * 1000');
  });

  it('ajoute la note au même pipeline de pièces jointes avec progression', () => {
    expect(composerSource).toContain('kind: \'audio\'');
    expect(composerSource).toContain('entry.kind === \'audio\'');
    expect(composerSource).toContain('<audio');
    expect(composerSource).toContain('src={entry.previewUrl}');
    expect(composerSource).toContain('role="progressbar"');
    expect(composerSource).toContain('aria-valuenow={entry.progress}');
    expect(composerSource).toContain('uploadErrorMessage(entry)');
    expect(composerSource).toContain('Envoi de la note vocale impossible.');
    // Les contrôles image/audio restent branchés sur le même sélecteur.
    expect(composerSource).toContain('ACCEPTED_ATTACHMENT_TYPES');
    expect(composerSource).toContain('aria-label="Joindre un fichier"');
  });
});

describe('Lot 4c — lecture audio reçue', () => {
  it('classe une pièce jointe par MIME pour choisir son aperçu', () => {
    expect(attachmentPreviewKind('audio/webm')).toBe('audio');
    expect(attachmentPreviewKind('AUDIO/MP4')).toBe('audio');
    expect(attachmentPreviewKind('image/png')).toBe('image');
    expect(attachmentPreviewKind('application/pdf')).toBe('file');
    expect(attachmentPreviewKind('')).toBe('file');
    expect(attachmentPreviewKind(null)).toBe('file');
  });

  it('rend un lecteur <audio controls> et un téléchargement authentifié', () => {
    expect(previewSource).toContain('<audio');
    expect(previewSource).toContain('controls');
    expect(previewSource).toContain('preload="metadata"');
    expect(previewSource).toContain('download={attachment.filename}');
    expect(previewSource).toContain('Écouter ${label}');
    expect(previewSource).toContain('chatAttachmentBlob(attachment.id, kind)');
    expect(previewSource).toContain('URL.createObjectURL(blob)');
    expect(previewSource).toContain('URL.revokeObjectURL(objectUrl)');
    expect(previewSource).not.toContain("fetch('");

    // Le rendu statique d'une note vocale ne casse pas : l'état initial est le
    // squelette de chargement, le fetch n'ayant lieu qu'après montage.
    const markup = renderToStaticMarkup(
      React.createElement(AttachmentPreview, {
        attachment: {
          id: 42,
          filename: 'note-vocale.webm',
          mime: 'audio/webm',
          size: 2048,
        },
      }),
    );
    expect(markup).toContain('data-attachment-id="42"');
    expect(markup).toContain('Chargement');
  });
});

describe('Lot 4c — CSP et permission micro', () => {
  it('autorise les object URLs audio dans Helmet et dans Cloudflare', () => {
    expect(serverSource).toContain('mediaSrc: ["\'self\'", \'blob:\']');

    const globalHeaders = headersFor('/*');
    expect(globalHeaders.size).toBeGreaterThan(0);
    const csp = globalHeaders.get('Content-Security-Policy');
    expect(csp).toContain("media-src 'self' blob:");
    expect(csp).toContain("img-src 'self' data: blob: https:");
  });

  it('autorise le microphone same-origin sans ouvrir caméra ni géoloc', () => {
    const permissions = headersFor('/*').get('Permissions-Policy');
    expect(permissions).toBe('camera=(), microphone=(self), geolocation=()');
    expect(permissions).not.toContain('microphone=()');
  });
});
