import { describe, expect, it } from 'vitest';
import {
  BACKUP_MAX_AGE_MS,
  BACKUP_RUNNING_TTL_MS,
  isBackupScheduleEnabled,
  shouldRunScheduledBackup,
} from '../../server/workers/backup.js';

const NOW = new Date('2026-11-04T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const hoursAgo = (hours: number): Date => new Date(NOW.getTime() - hours * HOUR_MS);

describe('shouldRunScheduledBackup', () => {
  it('démarre quand aucune sauvegarde réussie n’existe', () => {
    expect(shouldRunScheduledBackup(null, null, NOW, true)).toBe(true);
    expect(shouldRunScheduledBackup(undefined, undefined, NOW, true)).toBe(true);
  });

  it('ne démarre pas quand la dernière réussite est fraîche', () => {
    expect(shouldRunScheduledBackup(hoursAgo(1), null, NOW, true)).toBe(false);
    expect(shouldRunScheduledBackup(hoursAgo(23), null, NOW, true)).toBe(false);
  });

  it('démarre quand la dernière réussite a plus de 24 h', () => {
    expect(shouldRunScheduledBackup(hoursAgo(25), null, NOW, true)).toBe(true);
    expect(shouldRunScheduledBackup(hoursAgo(72), null, NOW, true)).toBe(true);
  });

  it('ne démarre pas à exactement 24 h (seuil strict)', () => {
    const exactly = new Date(NOW.getTime() - BACKUP_MAX_AGE_MS);
    expect(shouldRunScheduledBackup(exactly, null, NOW, true)).toBe(false);
  });

  it('ne démarre pas si une sauvegarde tourne depuis moins de 2 h', () => {
    expect(shouldRunScheduledBackup(hoursAgo(30), hoursAgo(0.5), NOW, true)).toBe(false);
    expect(shouldRunScheduledBackup(null, hoursAgo(1.5), NOW, true)).toBe(false);
  });

  it('démarre si la ligne « running » est périmée (plus de 2 h)', () => {
    const staleRunning = new Date(NOW.getTime() - BACKUP_RUNNING_TTL_MS - 1);
    expect(shouldRunScheduledBackup(hoursAgo(30), staleRunning, NOW, true)).toBe(true);
    expect(shouldRunScheduledBackup(null, hoursAgo(3), NOW, true)).toBe(true);
  });

  it('accepte les dates ISO sérialisées', () => {
    expect(shouldRunScheduledBackup(hoursAgo(30).toISOString(), null, NOW, true)).toBe(true);
    expect(shouldRunScheduledBackup(hoursAgo(2).toISOString(), null, NOW, true)).toBe(false);
  });

  it('ne démarre jamais quand le planificateur est désactivé', () => {
    expect(shouldRunScheduledBackup(null, null, NOW, false)).toBe(false);
    expect(shouldRunScheduledBackup(hoursAgo(96), null, NOW, false)).toBe(false);
  });
});

describe('isBackupScheduleEnabled', () => {
  const base = {
    NODE_ENV: 'production',
    BACKUP_S3_ENDPOINT: 'https://s3.example.test',
    BACKUP_S3_BUCKET: 'crm-backups',
    BACKUP_ENCRYPTION_KEY: 'cle-de-test',
  };

  it('est actif quand les trois variables hors site sont présentes', () => {
    expect(isBackupScheduleEnabled(base)).toBe(true);
  });

  it('exige l’endpoint, le bucket et la clé de chiffrement', () => {
    expect(isBackupScheduleEnabled({ ...base, BACKUP_S3_ENDPOINT: '  ' })).toBe(false);
    expect(isBackupScheduleEnabled({ ...base, BACKUP_S3_BUCKET: undefined })).toBe(false);
    expect(isBackupScheduleEnabled({ ...base, BACKUP_ENCRYPTION_KEY: '' })).toBe(false);
  });

  it('est inactif en environnement de test', () => {
    expect(isBackupScheduleEnabled({ ...base, NODE_ENV: 'test' })).toBe(false);
    expect(isBackupScheduleEnabled({ ...base, NODE_ENV: 'TEST' })).toBe(false);
  });

  it('est inactif avec BACKUP_SCHEDULE_ENABLED=false', () => {
    expect(isBackupScheduleEnabled({ ...base, BACKUP_SCHEDULE_ENABLED: 'false' })).toBe(false);
    expect(isBackupScheduleEnabled({ ...base, BACKUP_SCHEDULE_ENABLED: ' FALSE ' })).toBe(false);
  });

  it('accepte les autres valeurs de BACKUP_SCHEDULE_ENABLED', () => {
    expect(isBackupScheduleEnabled({ ...base, BACKUP_SCHEDULE_ENABLED: 'true' })).toBe(true);
    expect(isBackupScheduleEnabled({ ...base, BACKUP_SCHEDULE_ENABLED: '0' })).toBe(true);
  });
});
