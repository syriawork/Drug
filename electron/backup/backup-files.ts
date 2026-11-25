/**
 * Filesystem layer for local backups.
 *
 * THREE PROPERTIES ARE ENFORCED HERE, NOT ELSEWHERE
 *  1. NEVER OVERWRITE. A backup is written into a fresh temporary directory and
 *     published with a rename; the destination name is created exclusively. A
 *     name that already exists is an error, never a silent replacement.
 *  2. NEVER HALF-PUBLISH. The manifest is written LAST, after every payload file
 *     has been flushed and read back. A directory without a manifest is therefore
 *     an interrupted backup, not a usable one.
 *  3. REPORT AN UNAVAILABLE DESTINATION. A missing external drive is diagnosed
 *     with a state (`missing`, `not_directory`, `not_writable`) instead of an
 *     exception the UI would flatten into "backup failed".
 */

import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { isBackupFolderName, sha256Hex } from './backup-format';

export const MANIFEST_FILE_NAME = 'manifest.json';
export const FIRESTORE_FILE_NAME = 'firestore.enc';
export const AUTH_METADATA_FILE_NAME = 'auth-metadata.enc';
export const RESTORE_REPORT_DIRECTORY = 'restore-reports';
export const RESTORE_STATE_DIRECTORY = '.restore-state';

export type DestinationState = 'available' | 'missing' | 'not_directory' | 'not_writable';

export interface DestinationInspection {
  readonly state: DestinationState;
  readonly detail: string;
}

export class BackupFileError extends Error {
  public readonly code:
    | 'BACKUP_EXISTS'
    | 'BACKUP_NOT_WRITTEN'
    | 'UNSAFE_PATH'
    | 'DESTINATION_UNAVAILABLE'
    | 'MANIFEST_UNREADABLE'
    | 'FILE_MISSING'
    | 'FILE_CHECKSUM_MISMATCH'
    | 'BACKUP_NOT_FOUND';

  public constructor(code: BackupFileError['code'], message: string) {
    super(message);
    this.name = 'BackupFileError';
    this.code = code;
  }
}

/** Refuses a relative or root-level destination: a backup path is never inferred. */
export function assertAbsoluteDestination(path: string): string {
  if (path.trim().length === 0) {
    throw new BackupFileError('UNSAFE_PATH', 'the backup destination is empty');
  }
  if (!isAbsolute(path)) {
    throw new BackupFileError('UNSAFE_PATH', 'the backup destination must be an absolute path');
  }
  const resolved = resolve(path);
  if (resolved === dirname(resolved)) {
    throw new BackupFileError('UNSAFE_PATH', 'a drive root cannot be used as a backup destination');
  }
  return resolved;
}

/**
 * Checks a destination without changing it, unless `create` is requested.
 *
 * A probe file is written and removed to prove writability. That is the only
 * reliable check on Windows for a removable drive with a stale directory entry,
 * where a plain `stat` reports success for a volume that is no longer mounted.
 */
export async function inspectDestination(
  path: string,
  options: { readonly create?: boolean } = {},
): Promise<DestinationInspection> {
  let resolved: string;
  try {
    resolved = assertAbsoluteDestination(path);
  } catch (error: unknown) {
    return { state: 'not_directory', detail: error instanceof Error ? error.message : 'invalid path' };
  }

  let exists = true;
  try {
    const info = await stat(resolved);
    if (!info.isDirectory()) {
      return { state: 'not_directory', detail: 'the configured path is a file, not a directory' };
    }
  } catch {
    exists = false;
  }

  if (!exists) {
    if (options.create !== true) {
      return { state: 'missing', detail: 'the destination does not exist (is the drive connected?)' };
    }
    try {
      await mkdir(resolved, { recursive: true });
    } catch (error: unknown) {
      return {
        state: 'not_writable',
        detail: `the destination could not be created: ${error instanceof Error ? error.message : 'unknown error'}`,
      };
    }
  }

  const probePath = join(resolved, `.dmbk-probe-${randomBytes(4).toString('hex')}`);
  try {
    const handle = await open(probePath, 'wx', 0o600);
    try {
      await handle.writeFile('probe', 'utf8');
    } finally {
      await handle.close();
    }
    await rm(probePath, { force: true });
  } catch (error: unknown) {
    await rm(probePath, { force: true }).catch(() => undefined);
    return {
      state: 'not_writable',
      detail: `the destination is not writable: ${error instanceof Error ? error.message : 'unknown error'}`,
    };
  }

  try {
    await access(resolved, fsConstants.R_OK | fsConstants.W_OK);
  } catch {
    return { state: 'not_writable', detail: 'the destination is not readable and writable' };
  }

  return { state: 'available', detail: 'available' };
}

/** Lists backup folders in a destination, newest first. Never throws for a missing dir. */
export async function listBackupFolderNames(destinationPath: string): Promise<readonly string[]> {
  let entries;
  try {
    entries = await readdir(destinationPath, { withFileTypes: true });
  } catch {
    return Object.freeze([]);
  }
  return Object.freeze(
    entries
      .filter((entry) => entry.isDirectory() && isBackupFolderName(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => (left < right ? 1 : left > right ? -1 : 0)),
  );
}

export async function readManifestFile(manifestPath: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(manifestPath, 'utf8');
  } catch {
    throw new BackupFileError('MANIFEST_UNREADABLE', 'the backup manifest could not be read');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BackupFileError('MANIFEST_UNREADABLE', 'the backup manifest is not valid JSON');
  }
}

export interface PendingBackupFile {
  readonly name: string;
  readonly bytes: Buffer;
}

export interface WrittenBackupFolder {
  readonly folderPath: string;
  readonly folderName: string;
  readonly fileChecksums: Readonly<Record<string, string>>;
}

/**
 * Publishes a complete backup folder atomically.
 *
 * Order: every payload file, then `manifest.json`, each written with `wx` and
 * flushed; every file is read back and hashed before publication; only then is
 * the temporary directory renamed into place. An interruption at any point
 * leaves a `.tmp-*` directory that `listBackupFolderNames` ignores, so a half
 * backup can never be listed as restorable.
 */
export async function writeBackupFolder(input: {
  readonly destinationPath: string;
  readonly folderName: string;
  readonly files: readonly PendingBackupFile[];
  readonly manifest: Buffer;
}): Promise<WrittenBackupFolder> {
  if (!isBackupFolderName(input.folderName)) {
    throw new BackupFileError('UNSAFE_PATH', 'the backup folder name is not a generated name');
  }
  const destination = assertAbsoluteDestination(input.destinationPath);
  const finalPath = join(destination, input.folderName);
  const temporaryPath = join(destination, `.${input.folderName}.tmp-${randomBytes(4).toString('hex')}`);

  await mkdir(temporaryPath, { recursive: false });

  try {
    const checksums: Record<string, string> = {};
    const allFiles: PendingBackupFile[] = [
      ...input.files,
      { name: MANIFEST_FILE_NAME, bytes: input.manifest },
    ];
    for (const file of allFiles) {
      if (file.name.includes('/') || file.name.includes('\\') || file.name.startsWith('.')) {
        throw new BackupFileError('UNSAFE_PATH', 'a backup file name must be a plain file name');
      }
      const target = join(temporaryPath, file.name);
      const handle = await open(target, 'wx', 0o600);
      try {
        await handle.writeFile(file.bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const readBack = await readFile(target);
      if (sha256Hex(readBack) !== sha256Hex(file.bytes)) {
        throw new BackupFileError('BACKUP_NOT_WRITTEN', `the written file ${file.name} did not verify`);
      }
      checksums[file.name] = sha256Hex(readBack);
    }

    // The destination name is created by the rename itself. On Windows a rename
    // onto an existing directory fails; on POSIX a non-empty target fails too,
    // so an existing backup is never replaced.
    await rename(temporaryPath, finalPath);
    return Object.freeze({
      folderPath: finalPath,
      folderName: input.folderName,
      fileChecksums: Object.freeze(checksums),
    });
  } catch (error: unknown) {
    await rm(temporaryPath, { recursive: true, force: true }).catch(() => undefined);
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM') {
      // EPERM on Windows is what rename-over-existing returns; the safe reading
      // is "that name is taken", never "retry and replace it".
      throw new BackupFileError('BACKUP_EXISTS', 'a backup with this name already exists');
    }
    if (error instanceof BackupFileError) {
      throw error;
    }
    throw new BackupFileError(
      'BACKUP_NOT_WRITTEN',
      `the backup folder could not be published: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
  }
}

/** Removes one backup folder. Only called by retention, for an unprotected backup. */
export async function deleteBackupFolder(folderPath: string): Promise<void> {
  await rm(folderPath, { recursive: true, force: false });
}

/** Writes a small JSON artefact atomically (restore report / state). */
export async function writeJsonFileAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${randomBytes(4).toString('hex')}`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, path);
  } catch (error: unknown) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw new BackupFileError(
      'BACKUP_NOT_WRITTEN',
      `the report could not be written: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
  }
}
