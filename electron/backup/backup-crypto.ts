/**
 * Backup encryption: AES-256-GCM from Node's own `crypto` (an established,
 * authenticated algorithm - not a home-grown construction).
 *
 * WHY AUTHENTICATED ENCRYPTION
 * A backup must be private AND tamper-evident. GCM gives both: the ciphertext
 * cannot be read without the key, and any modified byte (or modified envelope
 * header, because it is authenticated as additional data) fails the tag instead
 * of decrypting to plausible-looking garbage.
 *
 * WHERE THE KEY LIVES
 * - A 32-byte random key in its own JSON file, created with mode 0600 and never
 *   written inside a backup directory. The backup manifest contains only the key
 *   id, so a copied backup folder does not carry its own decryption key.
 * - The path is configurable (including outside the profile directory), so the
 *   operator can keep the key on a separate device or password manager.
 * - There is NO default key, no key in source, and no key derived from a
 *   password (a weak passphrase would silently weaken every backup).
 *
 * WHAT THIS DOES NOT DO
 * On Windows the file mode is advisory. Full-disk encryption and an ACL-restricted
 * key directory remain the operator's responsibility; the runbook says so.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { sha256Hex } from './backup-format';

const KEY_FILE_VERSION = 1;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const ENVELOPE_MAGIC = Buffer.from('DMBK1', 'ascii');
const KEY_ID_PATTERN = /^bk1-[0-9a-f]{16}$/;
const ALGORITHM = 'aes-256-gcm';

export type BackupCryptoErrorCode =
  | 'KEY_MISSING'
  | 'KEY_INVALID'
  | 'KEY_INSIDE_BACKUP'
  | 'ENVELOPE_CORRUPT'
  | 'WRONG_KEY_OR_TAMPERED'
  | 'BACKUP_ID_MISMATCH';

export class BackupCryptoError extends Error {
  public readonly code: BackupCryptoErrorCode;

  public constructor(code: BackupCryptoErrorCode, message: string) {
    super(message);
    this.name = 'BackupCryptoError';
    this.code = code;
  }
}

export interface BackupKey {
  readonly keyId: string;
  readonly key: Buffer;
  readonly createdAt: string;
}

export interface BackupKeyFileContents {
  readonly version: 1;
  readonly keyId: string;
  /** Base64 of 32 random bytes. The only secret in this module. */
  readonly key: string;
  readonly createdAt: string;
}

export type BackupFileKind = 'firestore' | 'auth-metadata';

export interface EncryptedBackupFile {
  readonly bytes: Buffer;
  readonly ivBase64: string;
  readonly sha256: string;
  readonly keyId: string;
}

export interface DecryptOptions {
  readonly key: BackupKey;
  readonly backupId: string;
  readonly fileKind: BackupFileKind;
}

function keyIdFor(key: Buffer): string {
  return `bk1-${sha256Hex(key).slice(0, 16)}`;
}

/** Parses and validates a key file. Throws instead of guessing. */
export function parseBackupKeyFile(raw: unknown): BackupKey {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new BackupCryptoError('KEY_INVALID', 'the backup key file is not a JSON object');
  }
  const record = raw as Record<string, unknown>;
  if (record['version'] !== KEY_FILE_VERSION) {
    throw new BackupCryptoError('KEY_INVALID', 'unsupported backup key file version');
  }
  const keyId = record['keyId'];
  const encoded = record['key'];
  const createdAt = record['createdAt'];
  if (typeof keyId !== 'string' || !KEY_ID_PATTERN.test(keyId)) {
    throw new BackupCryptoError('KEY_INVALID', 'the backup key id is malformed');
  }
  if (typeof encoded !== 'string') {
    throw new BackupCryptoError('KEY_INVALID', 'the backup key material is missing');
  }
  if (typeof createdAt !== 'string' || createdAt.length === 0) {
    throw new BackupCryptoError('KEY_INVALID', 'the backup key creation time is missing');
  }

  const key = Buffer.from(encoded, 'base64');
  if (key.length !== KEY_BYTES) {
    throw new BackupCryptoError('KEY_INVALID', `the backup key must be ${KEY_BYTES} bytes`);
  }
  // The id is derived, not asserted: a key file whose id does not match its
  // material would make the manifest's key id meaningless.
  if (keyIdFor(key) !== keyId) {
    throw new BackupCryptoError('KEY_INVALID', 'the backup key id does not match its material');
  }

  return Object.freeze({ keyId, key, createdAt });
}

function assertKeyOutsideBackupDirectory(keyFilePath: string, backupDirectories: readonly string[]): void {
  const normalise = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/u, '').toLowerCase();
  const keyPath = normalise(keyFilePath);
  for (const directory of backupDirectories) {
    const root = normalise(directory);
    if (root.length === 0) {
      continue;
    }
    if (keyPath === root || keyPath.startsWith(`${root}/`)) {
      throw new BackupCryptoError(
        'KEY_INSIDE_BACKUP',
        'the backup key must not be stored inside a backup directory',
      );
    }
  }
}

/**
 * Loads the existing key file, or creates a new one.
 *
 * Creation is exclusive (`wx`): two concurrent first runs cannot each believe
 * they created the key and then encrypt with different material - the second
 * one reads the file the first wrote, or fails. Overwriting an existing key is
 * never an option, because doing so would make every earlier backup unreadable.
 */
export async function loadOrCreateBackupKey(
  keyFilePath: string,
  options: { readonly backupDirectories?: readonly string[]; readonly now?: () => Date } = {},
): Promise<BackupKey> {
  if (keyFilePath.trim().length === 0) {
    throw new BackupCryptoError('KEY_MISSING', 'no backup key file path is configured');
  }
  assertKeyOutsideBackupDirectory(keyFilePath, options.backupDirectories ?? []);

  try {
    const text = await readFile(keyFilePath, 'utf8');
    return parseBackupKeyFile(JSON.parse(text) as unknown);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw error;
    }
  }

  const key = randomBytes(KEY_BYTES);
  const contents: BackupKeyFileContents = {
    version: KEY_FILE_VERSION,
    keyId: keyIdFor(key),
    key: key.toString('base64'),
    createdAt: (options.now?.() ?? new Date()).toISOString(),
  };

  await mkdir(dirname(keyFilePath), { recursive: true, mode: 0o700 });
  const handle = await open(keyFilePath, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(contents, null, 2), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await chmod(keyFilePath, 0o600);
  } catch {
    // Windows does not implement POSIX modes; the runbook documents the ACL and
    // full-disk-encryption requirement instead of pretending this succeeded.
  }

  return parseBackupKeyFile(contents);
}

function envelopeAad(backupId: string, fileKind: BackupFileKind, keyId: string): Buffer {
  return Buffer.from(`dmbk1:${backupId}:${fileKind}:${keyId}`, 'utf8');
}

/** Encrypts one payload into a self-describing envelope (no secret in it). */
export function encryptBackupFile(
  plaintext: Buffer,
  options: { readonly key: BackupKey; readonly backupId: string; readonly fileKind: BackupFileKind },
): EncryptedBackupFile {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, options.key.key, iv, { authTagLength: AUTH_TAG_BYTES });
  cipher.setAAD(envelopeAad(options.backupId, options.fileKind, options.key.keyId));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const header = Buffer.from(JSON.stringify({
    formatVersion: 1,
    backupId: options.backupId,
    fileKind: options.fileKind,
    keyId: options.key.keyId,
    algorithm: ALGORITHM,
    ivBase64: iv.toString('base64'),
  }), 'utf8');

  const prefix = Buffer.alloc(ENVELOPE_MAGIC.length + 4);
  ENVELOPE_MAGIC.copy(prefix, 0);
  prefix.writeUInt32BE(header.length, ENVELOPE_MAGIC.length);

  const bytes = Buffer.concat([prefix, header, ciphertext, cipher.getAuthTag()]);
  return Object.freeze({
    bytes,
    ivBase64: iv.toString('base64'),
    sha256: sha256Hex(bytes),
    keyId: options.key.keyId,
  });
}

interface EnvelopeHeader {
  readonly formatVersion: 1;
  readonly backupId: string;
  readonly fileKind: BackupFileKind;
  readonly keyId: string;
  readonly algorithm: string;
  readonly ivBase64: string;
}

function readEnvelopeHeader(bytes: Buffer): { header: EnvelopeHeader; bodyOffset: number } {
  const minimum = ENVELOPE_MAGIC.length + 4 + AUTH_TAG_BYTES;
  if (bytes.length < minimum) {
    throw new BackupCryptoError('ENVELOPE_CORRUPT', 'the encrypted backup file is truncated');
  }
  if (!bytes.subarray(0, ENVELOPE_MAGIC.length).equals(ENVELOPE_MAGIC)) {
    throw new BackupCryptoError('ENVELOPE_CORRUPT', 'the encrypted backup file has no recognised header');
  }
  const headerLength = bytes.readUInt32BE(ENVELOPE_MAGIC.length);
  const bodyOffset = ENVELOPE_MAGIC.length + 4 + headerLength;
  if (headerLength === 0 || bodyOffset + AUTH_TAG_BYTES > bytes.length) {
    throw new BackupCryptoError('ENVELOPE_CORRUPT', 'the encrypted backup header is invalid');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.subarray(ENVELOPE_MAGIC.length + 4, bodyOffset).toString('utf8'));
  } catch {
    throw new BackupCryptoError('ENVELOPE_CORRUPT', 'the encrypted backup header is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new BackupCryptoError('ENVELOPE_CORRUPT', 'the encrypted backup header has an invalid shape');
  }
  const record = parsed as Record<string, unknown>;
  if (
    record['formatVersion'] !== 1
    || (record['fileKind'] !== 'firestore' && record['fileKind'] !== 'auth-metadata')
    || typeof record['backupId'] !== 'string'
    || typeof record['keyId'] !== 'string'
    || typeof record['ivBase64'] !== 'string'
    || record['algorithm'] !== ALGORITHM
  ) {
    throw new BackupCryptoError('ENVELOPE_CORRUPT', 'the encrypted backup header is incomplete');
  }
  return {
    header: {
      formatVersion: 1,
      backupId: record['backupId'],
      fileKind: record['fileKind'],
      keyId: record['keyId'],
      algorithm: ALGORITHM,
      ivBase64: record['ivBase64'],
    },
    bodyOffset,
  };
}

/**
 * Decrypts and authenticates one envelope.
 *
 * A wrong key and a tampered file are the SAME failure by design: GCM cannot tell
 * them apart, and claiming otherwise would be a guess. The error code says so.
 */
export function decryptBackupFile(bytes: Buffer, options: DecryptOptions): Buffer {
  const { header, bodyOffset } = readEnvelopeHeader(bytes);
  if (header.backupId !== options.backupId) {
    throw new BackupCryptoError('BACKUP_ID_MISMATCH', 'the encrypted file belongs to a different backup');
  }
  if (header.fileKind !== options.fileKind) {
    throw new BackupCryptoError('ENVELOPE_CORRUPT', 'the encrypted file has the wrong purpose');
  }
  if (header.keyId !== options.key.keyId) {
    throw new BackupCryptoError(
      'WRONG_KEY_OR_TAMPERED',
      'the backup was encrypted with a different key than the configured one',
    );
  }

  const iv = Buffer.from(header.ivBase64, 'base64');
  if (iv.length !== IV_BYTES) {
    throw new BackupCryptoError('ENVELOPE_CORRUPT', 'the encrypted backup IV is invalid');
  }
  const ciphertext = bytes.subarray(bodyOffset, bytes.length - AUTH_TAG_BYTES);
  const authTag = bytes.subarray(bytes.length - AUTH_TAG_BYTES);

  let decipher;
  try {
    decipher = createDecipheriv(ALGORITHM, options.key.key, iv, { authTagLength: AUTH_TAG_BYTES });
    decipher.setAAD(envelopeAad(options.backupId, options.fileKind, header.keyId));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new BackupCryptoError(
      'WRONG_KEY_OR_TAMPERED',
      'the backup could not be authenticated: the key is wrong or the file was modified',
    );
  }
}

/** HMAC-SHA256 over the canonical manifest body. */
export function manifestMac(key: BackupKey, canonicalManifest: string): string {
  return createHmac('sha256', key.key).update(canonicalManifest, 'utf8').digest('hex');
}

export function manifestMacMatches(key: BackupKey, canonicalManifest: string, expectedHex: string): boolean {
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = Buffer.from(manifestMac(key, canonicalManifest), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
