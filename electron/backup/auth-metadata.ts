/**
 * Firebase Authentication metadata backup (Phase 3).
 *
 * THE HARD PART IS NOT COPYING IT - IT IS NOT COPYING THE SECRETS
 * `firebase auth:export --format=json` writes account metadata AND `passwordHash`
 * + `salt` for every password account. Those hashes are credential material: they
 * must never enter a Firestore backup, an ordinary `.json` on a workstation, or a
 * file that is shared with a backup drive.
 *
 * This application has no Admin SDK and no service-account credential by design,
 * so it CANNOT list Auth users itself, and it does not pretend to. What it does:
 *  - validate a metadata-only export produced by the documented manual procedure
 *    (see `scripts/sanitize-auth-metadata.mjs`, which strips the hash/salt fields
 *    and refuses to write in place);
 *  - REFUSE any file that still contains credential-shaped fields, rather than
 *    silently dropping them from a file that already exists in an unsafe place;
 *  - keep the file SEPARATE from the Firestore payload, encrypted with the same
 *    key but written as its own artefact, so a Firestore-only restore never needs
 *    it and an Auth import never has to parse business data.
 *
 * UIDs ARE PRESERVED, NOT REASSIGNED. Every `users/{uid}` document is keyed by the
 * Auth uid, so an Auth record without its original uid is worse than useless. A
 * metadata export can help an operator recreate accounts, but importing it does
 * NOT recreate passwords: users must reset them. The runbook states this.
 */

import { readFile } from 'node:fs/promises';

import { sha256Hex } from './backup-format';

/** Fields that must never be present in an accepted metadata export. */
const FORBIDDEN_FIELDS = [
  'passwordHash',
  'salt',
  'passwordSalt',
  'idToken',
  'refreshToken',
  'accessToken',
  'customToken',
  'sessionCookie',
] as const;

export interface AuthMetadataAccount {
  readonly uid: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly disabled: boolean;
  readonly displayName: string | null;
  readonly providerIds: readonly string[];
  /** ISO-8601 when known. */
  readonly createdAt: string | null;
  readonly lastLoginAt: string | null;
}

export interface AuthMetadataExport {
  readonly exportedAt: string | null;
  readonly accounts: readonly AuthMetadataAccount[];
  readonly sourceSha256: string;
}

/** Result of reading an optional Auth metadata file. */
export interface AuthMetadataReadResult {
  readonly status: 'included' | 'not_included';
  readonly note: string;
  readonly filePath: string | null;
  readonly bytes: Buffer | null;
  readonly export: AuthMetadataExport | null;
  readonly sha256: string | null;
}

export class AuthMetadataError extends Error {
  public readonly code: 'UNSAFE_EXPORT' | 'INVALID_EXPORT' | 'UNREADABLE';

  public constructor(code: AuthMetadataError['code'], message: string) {
    super(message);
    this.name = 'AuthMetadataError';
    this.code = code;
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AuthMetadataError('INVALID_EXPORT', `${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

function isoFromMillis(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return null;
  }
  const millis = Number(value);
  if (!Number.isFinite(millis) || millis <= 0) {
    return null;
  }
  return new Date(millis).toISOString();
}

function rejectCredentialFields(record: Record<string, unknown>, label: string): void {
  for (const field of FORBIDDEN_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(record, field)) {
      throw new AuthMetadataError(
        'UNSAFE_EXPORT',
        `${label} contains the credential field "${field}"; a metadata export must be sanitised before it is stored`,
      );
    }
  }
}

/**
 * Validates and normalises a sanitised export.
 *
 * Accepts the Firebase CLI shape (`{users: [{localId, ...}]}`) and the already
 * normalised shape (`{accounts: [{uid, ...}]}`), so the same function validates
 * what the sanitiser wrote and what a future tool might write.
 */
export function parseAuthMetadataExport(value: unknown): {
  readonly exportedAt: string | null;
  readonly accounts: readonly AuthMetadataAccount[];
} {
  const root = asRecord(value, 'the Auth metadata export');
  rejectCredentialFields(root, 'the Auth metadata export');

  const rawAccounts = Array.isArray(root['accounts'])
    ? root['accounts']
    : Array.isArray(root['users'])
      ? root['users']
      : null;
  if (rawAccounts === null) {
    throw new AuthMetadataError('INVALID_EXPORT', 'the Auth metadata export has no accounts array');
  }

  const accounts: AuthMetadataAccount[] = [];
  const seenUids = new Set<string>();
  for (const [index, entry] of rawAccounts.entries()) {
    const record = asRecord(entry, `accounts[${index}]`);
    rejectCredentialFields(record, `accounts[${index}]`);
    const uid = record['uid'] ?? record['localId'];
    if (typeof uid !== 'string' || uid.trim().length === 0) {
      throw new AuthMetadataError('INVALID_EXPORT', `accounts[${index}] has no uid/localId`);
    }
    if (seenUids.has(uid)) {
      throw new AuthMetadataError('INVALID_EXPORT', `accounts[${index}] repeats uid ${uid}`);
    }
    seenUids.add(uid);

    const email = record['email'];
    if (typeof email !== 'string') {
      throw new AuthMetadataError('INVALID_EXPORT', `accounts[${index}] has no email`);
    }
    const displayName = record['displayName'];
    if (displayName !== null && displayName !== undefined && typeof displayName !== 'string') {
      throw new AuthMetadataError('INVALID_EXPORT', `accounts[${index}].displayName is invalid`);
    }
    const providers = record['providerIds'];
    if (providers !== undefined && (!Array.isArray(providers) || providers.some((item) => typeof item !== 'string'))) {
      throw new AuthMetadataError('INVALID_EXPORT', `accounts[${index}].providerIds is invalid`);
    }

    accounts.push(Object.freeze({
      uid,
      email,
      emailVerified: record['emailVerified'] === true,
      disabled: record['disabled'] === true,
      displayName: typeof displayName === 'string' ? displayName : null,
      providerIds: Object.freeze((providers as readonly string[] | undefined) ?? []),
      createdAt: typeof record['createdAt'] === 'string' && record['createdAt'].includes('T')
        ? record['createdAt']
        : isoFromMillis(record['createdAt'] ?? record['created']),
      lastLoginAt: typeof record['lastLoginAt'] === 'string' && record['lastLoginAt'].includes('T')
        ? record['lastLoginAt']
        : isoFromMillis(record['lastLoginAt'] ?? record['lastLogin']),
    }));
  }

  const exportedAt = typeof root['exportedAt'] === 'string' ? root['exportedAt'] : null;
  return { exportedAt, accounts: Object.freeze(accounts) };
}

export function serializeAuthMetadataExport(value: unknown): Buffer {
  const parsed = parseAuthMetadataExport(value);
  return Buffer.from(`${JSON.stringify({ version: 1, ...parsed }, null, 2)}\n`, 'utf8');
}

/** Reads the optional metadata file. Never accepts an unsanitised export. */
export async function readAuthMetadata(filePath: string | null): Promise<AuthMetadataReadResult> {
  if (filePath === null || filePath.trim().length === 0) {
    return {
      status: 'not_included',
      note: 'No Firebase Auth metadata export is configured. Auth accounts are NOT covered by this '
        + 'backup; follow the manual export procedure in the runbook and select the sanitised file.',
      filePath: null,
      bytes: null,
      export: null,
      sha256: null,
    };
  }

  let bytes: Buffer;
  try {
    bytes = await readFile(filePath);
  } catch {
    throw new AuthMetadataError('UNREADABLE', 'the configured Auth metadata export could not be read');
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new AuthMetadataError('INVALID_EXPORT', 'the Auth metadata export is not valid JSON');
  }
  const parsed = parseAuthMetadataExport(parsedJson);

  return {
    status: 'included',
    note: `${parsed.accounts.length} Auth account record(s) included as a SEPARATE encrypted file; `
      + 'no password hash, salt or token is present. Passwords cannot be restored and must be reset.',
    filePath,
    bytes,
    export: Object.freeze({ exportedAt: parsed.exportedAt, accounts: parsed.accounts, sourceSha256: sha256Hex(bytes) }),
    sha256: sha256Hex(bytes),
  };
}
