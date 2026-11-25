/**
 * Local backup format (v1).
 *
 * ONE BACKUP = ONE ENCRYPTED PAYLOAD + ONE PLAINTEXT MANIFEST
 *
 * Why the manifest is not encrypted: the operator has to be able to see WHICH
 * backups exist, WHEN they were taken and whether they verified BEFORE typing an
 * encryption key. It therefore contains no business data and no secret - only
 * counts, sizes, checksums, timestamps, key id and consistency facts. It is
 * authenticated with an HMAC so a modified manifest is detected rather than
 * trusted.
 *
 * Why documents are stored in their Firestore WIRE representation: a decoded
 * value loses type information (`integerValue: "3"` and `doubleValue: 3` both
 * decode to the number 3, and a Firestore timestamp keeps more precision than a
 * JavaScript `Date`). A backup that silently changes a field's type is not a
 * backup. The payload therefore keeps `fields` exactly as the server returned
 * them and a restore writes those same bytes back.
 *
 * NOTHING HERE TOUCHES DISK, THE NETWORK OR ELECTRON, so the format rules are
 * unit-testable without a running emulator.
 */

import { createHash } from 'node:crypto';

/** Collections that constitute a complete business backup, in a fixed order. */
export const BACKUP_COLLECTIONS = [
  'users',
  'employee_ids',
  'medicines',
  'orders',
  'order_requests',
  'stock_logs',
  'orderSubmissions',
  'settings',
] as const;

export type BackupCollection = (typeof BACKUP_COLLECTIONS)[number];

/**
 * IDENTITY state: backed up (so a disaster is fully recorded and the file layout
 * stays compatible) but NEVER written by a restore.
 *
 * An `employee_ids` document is a permanent uniqueness reservation. Re-creating
 * one from a backup would let a restored, stale reservation claim an employee id
 * that a LIVE profile now legitimately owns, and a restore is a client-driven
 * operation that must not rewrite identity state at all. The reservation is
 * therefore restored only by the trusted, create-only backfill path.
 */
export const IDENTITY_COLLECTIONS = ['employee_ids'] as const;

export type IdentityCollection = (typeof IDENTITY_COLLECTIONS)[number];

/**
 * Emulator-only state that must never enter a backup, and therefore can never be
 * restored into a real deployment.
 */
export const EXCLUDED_COLLECTIONS = ['testClocks'] as const;

export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_MANIFEST_VERSION = 1;
export const BACKUP_SCHEMA_VERSION = 1;

export type BackupKind = 'manual' | 'automatic' | 'protective';
export type BackupStatus = 'complete' | 'incomplete';
export type BackupCollectionStatus = 'ok' | 'inaccessible';
export type BackupConsistencyGuarantee = 'consistent-snapshot' | 'verified-stable-read';

export class BackupFormatError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'BackupFormatError';
  }
}

/** One document exactly as Firestore stored it (raw `fields` map preserved). */
export interface BackupDocument {
  readonly path: string;
  readonly createTime: string | null;
  readonly updateTime: string | null;
  /** The Firestore REST `fields` map, unchanged. */
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface BackupCollectionData {
  readonly name: BackupCollection;
  readonly status: BackupCollectionStatus;
  /** Null when the collection could not be read at all. */
  readonly errorCode: string | null;
  readonly documents: readonly BackupDocument[];
}

export interface BackupJournalFile {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
  /** Base64 of the EXACT file bytes; the journal is never reinterpreted. */
  readonly content: string;
}

export interface BackupJournalData {
  readonly status: 'included' | 'not_included' | 'failed';
  readonly files: readonly BackupJournalFile[];
  readonly note: string;
}

export interface BackupPayload {
  readonly formatVersion: typeof BACKUP_FORMAT_VERSION;
  readonly backupId: string;
  readonly createdAt: string;
  readonly projectId: string;
  readonly databaseId: string;
  readonly schemaVersion: number;
  readonly collections: readonly BackupCollectionData[];
  readonly journal: BackupJournalData;
}

export interface BackupFileEntry {
  readonly name: string;
  readonly purpose: 'firestore' | 'auth-metadata';
  readonly bytes: number;
  readonly sha256: string;
  readonly encryption: {
    readonly algorithm: 'aes-256-gcm';
    readonly keyId: string;
    readonly ivBase64: string;
  };
}

export interface BackupCollectionEntry {
  readonly name: BackupCollection;
  readonly status: BackupCollectionStatus;
  readonly documentCount: number;
  readonly bytes: number;
  /** SHA-256 of the canonical document list; null when unreadable. */
  readonly sha256: string | null;
  readonly errorCode: string | null;
}

export interface BackupManifest {
  readonly manifestVersion: typeof BACKUP_MANIFEST_VERSION;
  readonly backupId: string;
  readonly createdAt: string;
  readonly completedAt: string;
  readonly kind: BackupKind;
  readonly status: BackupStatus;
  readonly appVersion: string;
  readonly schemaVersion: number;
  readonly projectId: string;
  readonly databaseId: string;
  readonly consistency: {
    readonly method: 'firestore-read-only-transaction' | 'verified-stable-read';
    readonly readTime: string | null;
    readonly guarantee: BackupConsistencyGuarantee;
    readonly note: string;
  };
  readonly collections: readonly BackupCollectionEntry[];
  readonly files: readonly BackupFileEntry[];
  readonly journal: {
    readonly status: 'included' | 'not_included' | 'failed';
    readonly fileCount: number;
    readonly bytes: number;
    readonly sha256: string | null;
    readonly note: string;
  };
  readonly auth: {
    readonly status: 'included' | 'not_included';
    readonly note: string;
  };
  readonly key: {
    readonly keyId: string;
    readonly algorithm: 'aes-256-gcm';
  };
  readonly integrity: {
    readonly payloadSha256: string;
    readonly manifestMac: string;
  };
}

const BACKUP_ID_PATTERN = /^bk-[0-9a-f]{12}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/**
 * Firestore reports `readTime` with up to nanosecond precision, e.g.
 * `2026-11-22T07:56:09.465962Z`. Treating that as invalid made the engine reject
 * its OWN freshly written manifest (a real defect the emulator run exposed), so
 * read times accept any fractional precision while still requiring UTC.
 */
const FIRESTORE_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const FOLDER_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_bk-[0-9a-f]{12}$/;

export function isBackupId(value: unknown): value is string {
  return typeof value === 'string' && BACKUP_ID_PATTERN.test(value);
}

export function isBackupFolderName(value: unknown): value is string {
  return typeof value === 'string' && FOLDER_PATTERN.test(value);
}

/** `2026-11-22T09-30-00-000Z_bk-0123456789ab` - sortable and unique per second. */
export function backupFolderName(createdAtIso: string, backupId: string): string {
  if (!isBackupId(backupId)) {
    throw new BackupFormatError(`invalid backup id: ${String(backupId)}`);
  }
  const stamp = createdAtIso.replace(/[:.]/g, '-');
  const folder = `${stamp}_${backupId}`;
  if (!isBackupFolderName(folder)) {
    throw new BackupFormatError('invalid backup timestamp');
  }
  return folder;
}

export function createBackupId(randomBytes: (size: number) => Buffer): string {
  return `bk-${randomBytes(6).toString('hex')}`;
}

/** Deterministic JSON: object keys sorted at every depth, arrays in order. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const fields = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`);
    return `{${fields.join(',')}}`;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new BackupFormatError('value cannot be serialized');
  }
  return serialized;
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Canonical checksum of one collection's documents (path + raw fields). */
export function collectionChecksum(documents: readonly BackupDocument[]): string {
  const canonical = documents
    .map((document) => ({ path: document.path, fields: document.fields }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return sha256Hex(stableJson(canonical));
}

export function payloadChecksum(payload: BackupPayload): string {
  return sha256Hex(stableJson(payload));
}

function fail(message: string): never {
  throw new BackupFormatError(message);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(`${label} must be a non-empty string`);
  }
  return value;
}

function asInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail(`${label} must be a non-negative integer`);
  }
  return value;
}

function asArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    fail(`${label} must be an array`);
  }
  return value;
}

function readCollectionName(value: unknown, label: string): BackupCollection {
  if (typeof value !== 'string' || !(BACKUP_COLLECTIONS as readonly string[]).includes(value)) {
    fail(`${label} is not a backed-up collection`);
  }
  return value as BackupCollection;
}

function readBackupKind(value: unknown): BackupKind {
  if (value !== 'manual' && value !== 'automatic' && value !== 'protective') {
    fail('kind must be manual, automatic or protective');
  }
  return value;
}

/**
 * Validates a manifest read back from disk (or from an attacker).
 *
 * A manifest is treated as UNTRUSTED input: every field is checked, unknown
 * shapes are rejected, and the caller then verifies the MAC, the file sizes, the
 * file checksums and the payload checksum. Parsing alone never proves a backup.
 */
export function parseManifest(value: unknown): BackupManifest {
  const record = asRecord(value, 'manifest');
  if (record['manifestVersion'] !== BACKUP_MANIFEST_VERSION) {
    fail(`unsupported manifest version: ${String(record['manifestVersion'])}`);
  }
  const backupId = asString(record['backupId'], 'backupId');
  if (!isBackupId(backupId)) {
    fail('backupId has an unexpected shape');
  }
  const createdAt = asString(record['createdAt'], 'createdAt');
  const completedAt = asString(record['completedAt'], 'completedAt');
  if (!ISO_PATTERN.test(createdAt) || !ISO_PATTERN.test(completedAt)) {
    fail('timestamps must be UTC ISO-8601 with milliseconds');
  }
  const status = record['status'];
  if (status !== 'complete' && status !== 'incomplete') {
    fail('status must be complete or incomplete');
  }
  const consistency = asRecord(record['consistency'], 'consistency');
  const method = consistency['method'];
  if (method !== 'firestore-read-only-transaction' && method !== 'verified-stable-read') {
    fail('consistency.method is not supported');
  }
  const guarantee = consistency['guarantee'];
  if (guarantee !== 'consistent-snapshot' && guarantee !== 'verified-stable-read') {
    fail('consistency.guarantee is not supported');
  }
  const readTime = consistency['readTime'];
  if (readTime !== null && (typeof readTime !== 'string' || !FIRESTORE_TIMESTAMP_PATTERN.test(readTime))) {
    fail('consistency.readTime must be null or a UTC timestamp');
  }
  const note = asString(consistency['note'], 'consistency.note');

  const collections = asArray(record['collections'], 'collections').map((entry, index) => {
    const item = asRecord(entry, `collections[${index}]`);
    const name = readCollectionName(item['name'], `collections[${index}].name`);
    const collectionStatus = item['status'];
    if (collectionStatus !== 'ok' && collectionStatus !== 'inaccessible') {
      fail(`collections[${index}].status is invalid`);
    }
    const checksum = item['sha256'];
    if (checksum !== null && (typeof checksum !== 'string' || !SHA256_PATTERN.test(checksum))) {
      fail(`collections[${index}].sha256 is invalid`);
    }
    const errorCode = item['errorCode'];
    if (errorCode !== null && typeof errorCode !== 'string') {
      fail(`collections[${index}].errorCode is invalid`);
    }
    return {
      name,
      status: collectionStatus,
      documentCount: asInteger(item['documentCount'], `collections[${index}].documentCount`),
      bytes: asInteger(item['bytes'], `collections[${index}].bytes`),
      sha256: checksum,
      errorCode,
    } as BackupCollectionEntry;
  });
  const seenCollections = new Set<string>();
  for (const entry of collections) {
    if (seenCollections.has(entry.name)) {
      fail(`collection ${entry.name} appears twice`);
    }
    seenCollections.add(entry.name);
  }

  const files = asArray(record['files'], 'files').map((entry, index) => {
    const item = asRecord(entry, `files[${index}]`);
    const purpose = item['purpose'];
    if (purpose !== 'firestore' && purpose !== 'auth-metadata') {
      fail(`files[${index}].purpose is invalid`);
    }
    const checksum = asString(item['sha256'], `files[${index}].sha256`);
    if (!SHA256_PATTERN.test(checksum)) {
      fail(`files[${index}].sha256 is invalid`);
    }
    const encryption = asRecord(item['encryption'], `files[${index}].encryption`);
    if (encryption['algorithm'] !== 'aes-256-gcm') {
      fail(`files[${index}].encryption.algorithm is not supported`);
    }
    return {
      name: asString(item['name'], `files[${index}].name`),
      purpose,
      bytes: asInteger(item['bytes'], `files[${index}].bytes`),
      sha256: checksum,
      encryption: {
        algorithm: 'aes-256-gcm' as const,
        keyId: asString(encryption['keyId'], `files[${index}].encryption.keyId`),
        ivBase64: asString(encryption['ivBase64'], `files[${index}].encryption.ivBase64`),
      },
    } as BackupFileEntry;
  });

  const journal = asRecord(record['journal'], 'journal');
  const journalStatus = journal['status'];
  if (journalStatus !== 'included' && journalStatus !== 'not_included' && journalStatus !== 'failed') {
    fail('journal.status is invalid');
  }
  const journalChecksum = journal['sha256'];
  if (journalChecksum !== null && (typeof journalChecksum !== 'string' || !SHA256_PATTERN.test(journalChecksum))) {
    fail('journal.sha256 is invalid');
  }

  const auth = asRecord(record['auth'], 'auth');
  if (auth['status'] !== 'included' && auth['status'] !== 'not_included') {
    fail('auth.status is invalid');
  }

  const key = asRecord(record['key'], 'key');
  if (key['algorithm'] !== 'aes-256-gcm') {
    fail('key.algorithm is not supported');
  }
  const integrity = asRecord(record['integrity'], 'integrity');
  const payloadSha256 = asString(integrity['payloadSha256'], 'integrity.payloadSha256');
  const manifestMac = asString(integrity['manifestMac'], 'integrity.manifestMac');
  if (!SHA256_PATTERN.test(payloadSha256) || !SHA256_PATTERN.test(manifestMac)) {
    fail('integrity checksums are invalid');
  }

  return {
    manifestVersion: BACKUP_MANIFEST_VERSION,
    backupId,
    createdAt,
    completedAt,
    kind: readBackupKind(record['kind']),
    status,
    appVersion: asString(record['appVersion'], 'appVersion'),
    schemaVersion: asInteger(record['schemaVersion'], 'schemaVersion'),
    projectId: asString(record['projectId'], 'projectId'),
    databaseId: asString(record['databaseId'], 'databaseId'),
    consistency: { method, readTime, guarantee, note },
    collections,
    files,
    journal: {
      status: journalStatus,
      fileCount: asInteger(journal['fileCount'], 'journal.fileCount'),
      bytes: asInteger(journal['bytes'], 'journal.bytes'),
      sha256: journalChecksum,
      note: asString(journal['note'], 'journal.note'),
    },
    auth: { status: auth['status'], note: asString(auth['note'], 'auth.note') },
    key: { keyId: asString(key['keyId'], 'key.keyId'), algorithm: 'aes-256-gcm' },
    integrity: { payloadSha256, manifestMac },
  };
}

/** The MAC covers every manifest field except the MAC itself. */
export function manifestMacInput(manifest: BackupManifest): string {
  const withoutMac: Record<string, unknown> = {
    ...manifest,
    integrity: { payloadSha256: manifest.integrity.payloadSha256 },
  };
  return stableJson(withoutMac);
}

export function isCompleteCollection(
  entry: BackupCollectionEntry,
): entry is BackupCollectionEntry & { status: 'ok'; sha256: string } {
  return entry.status === 'ok' && entry.sha256 !== null;
}

/** True only when every required collection was read successfully. */
/** True only when the collection is business state a restore may write. */
export function isRestorableCollectionName(name: BackupCollection): boolean {
  return !(IDENTITY_COLLECTIONS as readonly string[]).includes(name);
}

export function isManifestComplete(manifest: BackupManifest): boolean {
  return manifest.status === 'complete'
    && manifest.collections.length === BACKUP_COLLECTIONS.length
    && manifest.collections.every(isCompleteCollection);
}

export function asBackupDocument(value: unknown): BackupDocument {
  const record = asRecord(value, 'document');
  const path = asString(record['path'], 'document.path');
  if (path.split('/').length !== 2) {
    fail(`document path must be collection/id: ${path}`);
  }
  const fields = record['fields'];
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) {
    fail(`document ${path} has no fields object`);
  }
  const createTime = record['createTime'];
  const updateTime = record['updateTime'];
  for (const [label, candidate] of [['createTime', createTime], ['updateTime', updateTime]] as const) {
    if (candidate !== null && typeof candidate !== 'string') {
      fail(`document ${path} has an invalid ${label}`);
    }
  }
  return {
    path,
    createTime: createTime as string | null,
    updateTime: updateTime as string | null,
    fields: fields as Record<string, unknown>,
  };
}

export function parsePayload(value: unknown, expectedBackupId: string): BackupPayload {
  const record = asRecord(value, 'payload');
  if (record['formatVersion'] !== BACKUP_FORMAT_VERSION) {
    fail('unsupported payload format version');
  }
  if (record['backupId'] !== expectedBackupId) {
    fail('the payload belongs to a different backup');
  }
  const collections = asArray(record['collections'], 'payload.collections').map((entry, index) => {
    const item = asRecord(entry, `payload.collections[${index}]`);
    const name = readCollectionName(item['name'], `payload.collections[${index}].name`);
    const status = item['status'];
    if (status !== 'ok' && status !== 'inaccessible') {
      fail(`payload.collections[${index}].status is invalid`);
    }
    const errorCode = item['errorCode'];
    if (errorCode !== null && typeof errorCode !== 'string') {
      fail(`payload.collections[${index}].errorCode is invalid`);
    }
    return {
      name,
      status,
      errorCode,
      documents: asArray(item['documents'], `payload.collections[${index}].documents`)
        .map(asBackupDocument),
    } as BackupCollectionData;
  });

  const journal = asRecord(record['journal'], 'payload.journal');
  const journalStatus = journal['status'];
  if (journalStatus !== 'included' && journalStatus !== 'not_included' && journalStatus !== 'failed') {
    fail('payload.journal.status is invalid');
  }
  const files = asArray(journal['files'], 'payload.journal.files').map((entry, index) => {
    const item = asRecord(entry, `payload.journal.files[${index}]`);
    const checksum = asString(item['sha256'], `payload.journal.files[${index}].sha256`);
    if (!SHA256_PATTERN.test(checksum)) {
      fail(`payload.journal.files[${index}].sha256 is invalid`);
    }
    return {
      name: asString(item['name'], `payload.journal.files[${index}].name`),
      bytes: asInteger(item['bytes'], `payload.journal.files[${index}].bytes`),
      sha256: checksum,
      content: asString(item['content'], `payload.journal.files[${index}].content`),
    } as BackupJournalFile;
  });

  return {
    formatVersion: BACKUP_FORMAT_VERSION,
    backupId: expectedBackupId,
    createdAt: asString(record['createdAt'], 'payload.createdAt'),
    projectId: asString(record['projectId'], 'payload.projectId'),
    databaseId: asString(record['databaseId'], 'payload.databaseId'),
    schemaVersion: asInteger(record['schemaVersion'], 'payload.schemaVersion'),
    collections,
    journal: {
      status: journalStatus,
      files,
      note: asString(journal['note'], 'payload.journal.note'),
    },
  };
}
