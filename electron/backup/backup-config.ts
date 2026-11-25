/**
 * Administrator-controlled local backup settings.
 *
 * WHAT IS STORED: paths, retention, schedule preference, and (optionally) the
 * location of the Auth metadata export. Nothing secret.
 *
 * WHAT IS NOT STORED: the encryption key, any token, any Firebase credential.
 * The key lives in its own file with its own path precisely so that copying or
 * handing over this configuration never hands over the ability to decrypt.
 */

import { readFile } from 'node:fs/promises';

import { writeJsonFileAtomic } from './backup-files';

const BACKUP_SETTINGS_VERSION = 1;

/** The approved retention floor: at least 30 daily backups are kept. */
export const MINIMUM_RETENTION_COUNT = 30;
export const DEFAULT_RETENTION_COUNT = 30;
export const MAXIMUM_RETENTION_COUNT = 400;

export class BackupSettingsError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'BackupSettingsError';
  }
}

export interface BackupSettings {
  readonly version: typeof BACKUP_SETTINGS_VERSION;
  /** Primary destination directory (may be created on first backup). */
  readonly primaryPath: string;
  /** Optional second destination, typically a removable drive. */
  readonly secondaryPath: string | null;
  readonly retentionCount: number;
  readonly automaticEnabled: boolean;
  /** Local hour (0-23) after which a missed daily backup runs. */
  readonly dailyHour: number;
  /** Optional manual Firebase Auth metadata export to include (sanitised file). */
  readonly authMetadataPath: string | null;
  /** Optional key file location, so the key can live outside the profile. */
  readonly keyFilePath: string | null;
}

export interface BackupSettingsDefaults {
  readonly primaryPath: string;
  readonly keyFilePath: string;
}

export function createDefaultBackupSettings(defaults: BackupSettingsDefaults): BackupSettings {
  return Object.freeze({
    version: BACKUP_SETTINGS_VERSION,
    primaryPath: defaults.primaryPath,
    secondaryPath: null,
    retentionCount: DEFAULT_RETENTION_COUNT,
    automaticEnabled: true,
    dailyHour: 2,
    authMetadataPath: null,
    keyFilePath: defaults.keyFilePath,
  });
}

function readNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BackupSettingsError(`${label} must be a non-empty string`);
  }
  return value;
}

/** Validates the settings object; every field is required once written. */
export function parseBackupSettings(value: unknown): BackupSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BackupSettingsError('the backup settings file is not an object');
  }
  const record = value as Record<string, unknown>;
  if (record['version'] !== BACKUP_SETTINGS_VERSION) {
    throw new BackupSettingsError('unsupported backup settings version');
  }
  const retention = record['retentionCount'];
  if (
    typeof retention !== 'number'
    || !Number.isInteger(retention)
    || retention < MINIMUM_RETENTION_COUNT
    || retention > MAXIMUM_RETENTION_COUNT
  ) {
    throw new BackupSettingsError(
      `retentionCount must be an integer between ${MINIMUM_RETENTION_COUNT} and ${MAXIMUM_RETENTION_COUNT}`,
    );
  }
  const dailyHour = record['dailyHour'];
  if (typeof dailyHour !== 'number' || !Number.isInteger(dailyHour) || dailyHour < 0 || dailyHour > 23) {
    throw new BackupSettingsError('dailyHour must be an integer between 0 and 23');
  }
  if (typeof record['automaticEnabled'] !== 'boolean') {
    throw new BackupSettingsError('automaticEnabled must be a boolean');
  }
  const optional = (field: string): string | null => {
    const candidate = record[field];
    if (candidate === null || candidate === undefined) {
      return null;
    }
    return readNonEmptyString(candidate, field);
  };

  return Object.freeze({
    version: BACKUP_SETTINGS_VERSION,
    primaryPath: readNonEmptyString(record['primaryPath'], 'primaryPath'),
    secondaryPath: optional('secondaryPath'),
    retentionCount: retention,
    automaticEnabled: record['automaticEnabled'],
    dailyHour,
    authMetadataPath: optional('authMetadataPath'),
    keyFilePath: optional('keyFilePath'),
  });
}

/** Applies an administrator update to an existing settings object. */
export function mergeBackupSettings(
  current: BackupSettings,
  update: {
    readonly primaryPath?: string | null;
    readonly secondaryPath?: string | null;
    readonly retentionCount?: number | null;
    readonly automaticEnabled?: boolean | null;
    readonly dailyHour?: number | null;
    readonly authMetadataPath?: string | null;
    readonly keyFilePath?: string | null;
  },
): BackupSettings {
  const candidate = {
    ...current,
    primaryPath: update.primaryPath === undefined || update.primaryPath === null
      ? current.primaryPath
      : update.primaryPath,
    secondaryPath: update.secondaryPath === undefined ? current.secondaryPath : update.secondaryPath,
    retentionCount: update.retentionCount === undefined || update.retentionCount === null
      ? current.retentionCount
      : update.retentionCount,
    automaticEnabled: update.automaticEnabled === undefined || update.automaticEnabled === null
      ? current.automaticEnabled
      : update.automaticEnabled,
    dailyHour: update.dailyHour === undefined || update.dailyHour === null
      ? current.dailyHour
      : update.dailyHour,
    authMetadataPath: update.authMetadataPath === undefined
      ? current.authMetadataPath
      : update.authMetadataPath,
    keyFilePath: update.keyFilePath === undefined ? current.keyFilePath : update.keyFilePath,
  };
  return parseBackupSettings(candidate);
}

/** Loads settings, falling back to defaults when the file does not exist yet. */
export async function loadBackupSettings(
  settingsPath: string,
  defaults: BackupSettingsDefaults,
): Promise<BackupSettings> {
  let text: string;
  try {
    text = await readFile(settingsPath, 'utf8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return createDefaultBackupSettings(defaults);
    }
    throw error;
  }
  return parseBackupSettings(JSON.parse(text) as unknown);
}

export async function saveBackupSettings(settingsPath: string, settings: BackupSettings): Promise<void> {
  await writeJsonFileAtomic(settingsPath, settings);
}
