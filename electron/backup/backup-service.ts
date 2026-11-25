/**
 * The local backup engine.
 *
 * RESPONSIBILITIES
 *  1. take ONE consistent read of the business collections;
 *  2. copy the local operation journal byte for byte;
 *  3. take an OPTIONAL, already-sanitised Auth metadata file as a separate artefact;
 *  4. encrypt, checksum, authenticate and publish a backup folder atomically;
 *  5. prune expired backups under a policy that cannot delete a protective,
 *     incomplete or unreadable backup;
 *  6. verify any backup folder strictly enough to refuse a damaged one.
 *
 * RESPONSIBILITIES IT DOES NOT HAVE
 *  - It never writes to Firestore. Reading is the whole remote footprint.
 *  - It never deletes a backup as part of creating one, except the retention
 *    policy below, and never a backup it did not fully verify as complete.
 *  - It never decides whether the caller is an administrator. That is
 *    `backup-authorization.ts`, at the IPC edge.
 */

import { createHash, randomBytes as nodeRandomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { decodeFields, type FirestoreFields } from '../services/firestore-codec';
import { readAuthMetadata, AuthMetadataError } from './auth-metadata';
import {
  BACKUP_COLLECTIONS,
  BACKUP_SCHEMA_VERSION,
  BackupFormatError,
  backupFolderName,
  collectionChecksum,
  createBackupId,
  isManifestComplete,
  manifestMacInput,
  parseManifest,
  parsePayload,
  payloadChecksum,
  stableJson,
  type BackupCollection,
  type BackupCollectionData,
  type BackupCollectionEntry,
  type BackupDocument,
  type BackupFileEntry,
  type BackupKind,
  type BackupManifest,
  type BackupPayload,
} from './backup-format';
import {
  decryptBackupFile,
  encryptBackupFile,
  loadOrCreateBackupKey,
  manifestMac,
  manifestMacMatches,
  BackupCryptoError,
  type BackupKey,
} from './backup-crypto';
import {
  AUTH_METADATA_FILE_NAME,
  BackupFileError,
  FIRESTORE_FILE_NAME,
  MANIFEST_FILE_NAME,
  deleteBackupFolder,
  inspectDestination,
  listBackupFolderNames,
  readManifestFile,
  writeBackupFolder,
  type DestinationInspection,
} from './backup-files';
import type { BackupSnapshotSource, SnapshotResult } from './firestore-snapshot';
import { inspectRestoredData } from './restore-integrity';
import type { JournalSource } from './operation-journal-backup';

export type BackupDestinationId = 'primary' | 'secondary';

export interface BackupDestination {
  readonly id: BackupDestinationId;
  readonly path: string;
}

export type BackupDestinationOutcomeStatus = 'written' | 'unavailable' | 'failed';

export interface BackupDestinationOutcome {
  readonly id: BackupDestinationId;
  readonly path: string;
  readonly status: BackupDestinationOutcomeStatus;
  readonly detail: string;
  readonly folderPath: string | null;
  readonly folderName: string | null;
}

export interface CreateBackupOptions {
  readonly kind: BackupKind;
  readonly destinations: readonly BackupDestination[];
  readonly keyFilePath: string;
  readonly authMetadataPath: string | null;
  readonly retentionCount: number;
  readonly createdAt?: Date | undefined;
}

export interface BackupResult {
  readonly backupId: string;
  readonly createdAt: string;
  /** `complete` only when every required collection AND the journal were read. */
  readonly status: 'complete' | 'incomplete';
  readonly destinations: readonly BackupDestinationOutcome[];
  readonly manifest: BackupManifest;
  readonly retentionDeleted: readonly string[];
  readonly warnings: readonly string[];
}

export class BackupError extends Error {
  public readonly code:
    | 'PRIMARY_DESTINATION_UNAVAILABLE'
    | 'NO_DESTINATION_WRITTEN'
    | 'AUTH_METADATA_REJECTED'
    | 'INVALID_SETTINGS';

  public constructor(code: BackupError['code'], message: string) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

export interface BackupEngineOptions {
  readonly snapshotSource: BackupSnapshotSource;
  readonly journalSource: JournalSource;
  readonly appVersion: string;
  readonly projectId: string;
  readonly databaseId: string;
  readonly schemaVersion?: number;
  readonly now?: (() => Date) | undefined;
  readonly randomBytes?: ((size: number) => Buffer) | undefined;
  readonly onDiagnostic?: ((message: string) => void) | undefined;
}

function documentBytes(documents: readonly BackupDocument[]): number {
  return Buffer.byteLength(stableJson(documents), 'utf8');
}

function collectionEntry(collection: BackupCollectionData): BackupCollectionEntry {
  return {
    name: collection.name,
    status: collection.status,
    documentCount: collection.documents.length,
    bytes: documentBytes(collection.documents),
    sha256: collection.status === 'ok' ? collectionChecksum(collection.documents) : null,
    errorCode: collection.errorCode,
  };
}

function isKnownCollection(name: string): name is BackupCollection {
  return (BACKUP_COLLECTIONS as readonly string[]).includes(name);
}

/** Encrypts and writes one finished payload to one destination. */
async function publishToDestination(input: {
  readonly destination: BackupDestination;
  readonly folderName: string;
  readonly createdAt: string;
  readonly backupId: string;
  readonly key: BackupKey;
  readonly payloadBytes: Buffer;
  readonly authBytes: Buffer | null;
  readonly manifest: BackupManifest;
  readonly create: boolean;
}): Promise<BackupDestinationOutcome> {
  const inspection: DestinationInspection = await inspectDestination(input.destination.path, {
    create: input.create,
  });
  if (inspection.state !== 'available') {
    return {
      id: input.destination.id,
      path: input.destination.path,
      status: 'unavailable',
      detail: inspection.detail,
      folderPath: null,
      folderName: null,
    };
  }

  const firestoreFile = encryptBackupFile(input.payloadBytes, {
    key: input.key,
    backupId: input.backupId,
    fileKind: 'firestore',
  });
  const authFile = input.authBytes === null
    ? null
    : encryptBackupFile(input.authBytes, {
      key: input.key,
      backupId: input.backupId,
      fileKind: 'auth-metadata',
    });

  const manifestFiles: BackupFileEntry[] = [
    {
      name: FIRESTORE_FILE_NAME,
      purpose: 'firestore',
      bytes: firestoreFile.bytes.length,
      sha256: firestoreFile.sha256,
      encryption: { algorithm: 'aes-256-gcm', keyId: input.key.keyId, ivBase64: firestoreFile.ivBase64 },
    },
  ];
  if (authFile !== null) {
    manifestFiles.push({
      name: AUTH_METADATA_FILE_NAME,
      purpose: 'auth-metadata',
      bytes: authFile.bytes.length,
      sha256: authFile.sha256,
      encryption: { algorithm: 'aes-256-gcm', keyId: input.key.keyId, ivBase64: authFile.ivBase64 },
    });
  }

  // The manifest was built before encryption so it could record the payload
  // checksum; the encrypted file entries (size, checksum, IV) are only known now.
  const completed: BackupManifest = {
    ...input.manifest,
    completedAt: input.createdAt,
    files: manifestFiles,
  };
  const withMac: BackupManifest = {
    ...completed,
    integrity: { payloadSha256: completed.integrity.payloadSha256, manifestMac: manifestMac(input.key, manifestMacInput(completed)) },
  };

  try {
    const written = await writeBackupFolder({
      destinationPath: input.destination.path,
      folderName: input.folderName,
      files: [
        { name: FIRESTORE_FILE_NAME, bytes: firestoreFile.bytes },
        ...(authFile === null ? [] : [{ name: AUTH_METADATA_FILE_NAME, bytes: authFile.bytes }]),
      ],
      manifest: Buffer.from(`${JSON.stringify(withMac, null, 2)}\n`, 'utf8'),
    });
    // Cross-check what landed on disk against what the manifest claims BEFORE the
    // caller is told the backup succeeded.
    for (const file of manifestFiles) {
      if (written.fileChecksums[file.name] !== file.sha256) {
        throw new BackupFileError('FILE_CHECKSUM_MISMATCH', `the written ${file.name} did not match its checksum`);
      }
    }
    return {
      id: input.destination.id,
      path: input.destination.path,
      status: 'written',
      detail: 'backup written and verified on disk',
      folderPath: written.folderPath,
      folderName: written.folderName,
    };
  } catch (error: unknown) {
    return {
      id: input.destination.id,
      path: input.destination.path,
      status: 'failed',
      detail: error instanceof Error ? error.message : 'the backup could not be written',
      folderPath: null,
      folderName: null,
    };
  }
}

export class BackupEngine {
  private readonly snapshotSource: BackupSnapshotSource;
  private readonly journalSource: JournalSource;
  private readonly appVersion: string;
  private readonly projectId: string;
  private readonly databaseId: string;
  private readonly schemaVersion: number;
  private readonly now: () => Date;
  private readonly randomBytes: (size: number) => Buffer;
  private readonly onDiagnostic: ((message: string) => void) | undefined;

  public constructor(options: BackupEngineOptions) {
    this.snapshotSource = options.snapshotSource;
    this.journalSource = options.journalSource;
    this.appVersion = options.appVersion;
    this.projectId = options.projectId;
    this.databaseId = options.databaseId;
    this.schemaVersion = options.schemaVersion ?? BACKUP_SCHEMA_VERSION;
    this.now = options.now ?? (() => new Date());
    this.randomBytes = options.randomBytes ?? nodeRandomBytes;
    this.onDiagnostic = options.onDiagnostic;
  }

  /**
   * Creates one backup. Throws only when the backup could not be written at all;
   * an incomplete read is written WITH its true status so the operator can see
   * what happened instead of the failure disappearing.
   */
  public async createBackup(options: CreateBackupOptions): Promise<BackupResult> {
    if (options.destinations.length === 0) {
      throw new BackupError('NO_DESTINATION_WRITTEN', 'no backup destination is configured');
    }
    if (options.retentionCount < 1) {
      throw new BackupError('INVALID_SETTINGS', 'retention must keep at least one backup');
    }

    const createdAt = (options.createdAt ?? this.now()).toISOString();
    const backupId = createBackupId(this.randomBytes);
    const folderName = backupFolderName(createdAt, backupId);

    const key = await loadOrCreateBackupKey(options.keyFilePath, {
      backupDirectories: options.destinations.map((destination) => destination.path),
      now: this.now,
    });

    let snapshot: SnapshotResult;
    try {
      snapshot = await this.snapshotSource.readSnapshot();
    } catch (error: unknown) {
      this.onDiagnostic?.(`backup: snapshot failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      throw error;
    }

    const journal = await this.journalSource.readJournal();

    let authBytes: Buffer | null = null;
    let authNote = '';
    let authStatus: 'included' | 'not_included' = 'not_included';
    try {
      const auth = await readAuthMetadata(options.authMetadataPath);
      authNote = auth.note;
      authStatus = auth.status;
      authBytes = auth.bytes;
    } catch (error: unknown) {
      if (error instanceof AuthMetadataError) {
        throw new BackupError('AUTH_METADATA_REJECTED', error.message);
      }
      throw error;
    }

    const warnings: string[] = [];
    const inaccessible = snapshot.collections.filter((collection) => collection.status !== 'ok');
    if (inaccessible.length > 0) {
      warnings.push(
        `Firestore Rules denied or failed ${inaccessible.length} collection(s): `
        + `${inaccessible.map((collection) => collection.name).join(', ')}. `
        + 'This backup is INCOMPLETE and cannot be used for restoration.',
      );
    }
    if (journal.data.status !== 'included') {
      warnings.push(`The local operation journal was not captured (${journal.data.status}): ${journal.data.note}`);
    }

    const payload: BackupPayload = {
      formatVersion: 1,
      backupId,
      createdAt,
      projectId: this.projectId,
      databaseId: this.databaseId,
      schemaVersion: this.schemaVersion,
      collections: snapshot.collections.map((collection) => ({
        name: collection.name,
        status: collection.status,
        errorCode: collection.errorCode,
        documents: collection.documents,
      })),
      journal: journal.data,
    };

    const status = inaccessible.length === 0 && journal.data.status !== 'failed'
      ? 'complete'
      : 'incomplete';

    const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const payloadSha = payloadChecksum(payload);

    const baseManifest: BackupManifest = {
      manifestVersion: 1,
      backupId,
      createdAt,
      completedAt: createdAt,
      kind: options.kind,
      status,
      appVersion: this.appVersion,
      schemaVersion: this.schemaVersion,
      projectId: this.projectId,
      databaseId: this.databaseId,
      consistency: {
        method: snapshot.method,
        readTime: snapshot.readTime,
        guarantee: snapshot.guarantee,
        note: snapshot.note,
      },
      collections: snapshot.collections.map(collectionEntry),
      files: [],
      journal: {
        status: journal.data.status,
        fileCount: journal.data.files.length,
        bytes: journal.data.files.reduce((total, file) => total + file.bytes, 0),
        sha256: journal.data.files.length === 0 ? null : journalChecksum(journal.data.files),
        note: journal.data.note,
      },
      auth: { status: authStatus, note: authNote },
      key: { keyId: key.keyId, algorithm: 'aes-256-gcm' },
      integrity: { payloadSha256: payloadSha, manifestMac: '0'.repeat(64) },
    };

    const destinations: BackupDestinationOutcome[] = [];
    let primaryManifest: BackupManifest | null = null;
    let retentionDeleted: readonly string[] = [];

    for (const destination of options.destinations) {
      const outcome = await publishToDestination({
        destination,
        folderName,
        createdAt: this.now().toISOString(),
        backupId,
        key,
        payloadBytes,
        authBytes,
        manifest: baseManifest,
        create: destination.id === 'primary',
      });
      destinations.push(outcome);
      if (outcome.status === 'written' && destination.id === 'primary') {
        try {
          const written = parseManifest(await readManifestFile(join(outcome.folderPath ?? '', MANIFEST_FILE_NAME)));
          primaryManifest = written;
        } catch {
          primaryManifest = null;
        }
        retentionDeleted = await this.pruneRetention({
          destinationPath: destination.path,
          retentionCount: options.retentionCount,
          currentBackupId: backupId,
          key,
        });
      }
    }

    const primary = destinations.find((outcome) => outcome.id === 'primary');
    if (primary === undefined || primary.status !== 'written') {
      const detail = primary?.detail ?? 'no primary destination is configured';
      throw new BackupError(
        'PRIMARY_DESTINATION_UNAVAILABLE',
        `the primary backup destination was not written: ${detail}`,
      );
    }
    if (primaryManifest === null) {
      throw new BackupError('NO_DESTINATION_WRITTEN', 'the published manifest could not be read back');
    }

    return Object.freeze({
      backupId,
      createdAt,
      status,
      destinations: Object.freeze(destinations),
      manifest: primaryManifest,
      retentionDeleted: Object.freeze(retentionDeleted),
      warnings: Object.freeze(warnings),
    });
  }

  /**
   * Retention policy.
   *
   * Protected by construction:
   *  - `protective` backups (taken immediately before a restore) are never deleted;
   *  - `incomplete` backups are never deleted (they may be the only record of a
   *    partially readable state, and deleting evidence is not retention);
   *  - an unreadable manifest is never deleted (it cannot be proven to be expired);
   *  - the backup just written is always excluded.
   *
   * Only COMPLETE manual/automatic backups beyond the configured count are removed,
   * oldest first, and only in the destination being written.
   */
  private async pruneRetention(input: {
    readonly destinationPath: string;
    readonly retentionCount: number;
    readonly currentBackupId: string;
    readonly key: BackupKey;
  }): Promise<readonly string[]> {
    const folderNames = await listBackupFolderNames(input.destinationPath);
    const prunable: string[] = [];
    for (const folderName of folderNames) {
      const folderPath = join(input.destinationPath, folderName);
      try {
        const manifest = parseManifest(await readManifestFile(join(folderPath, MANIFEST_FILE_NAME)));
        if (manifest.backupId === input.currentBackupId) {
          continue;
        }
        if (manifest.kind === 'protective' || manifest.status !== 'complete') {
          continue;
        }
        if (!manifestMacMatches(input.key, manifestMacInput(manifest), manifest.integrity.manifestMac)) {
          continue;
        }
        prunable.push(folderName);
      } catch {
        // Unreadable or malformed: leave it for the operator.
      }
    }

    // The backup just written is excluded from `prunable`, but it DOES count
    // toward the retention target, so it is added back when computing the excess.
    const excess = prunable.length + 1 - input.retentionCount;
    if (excess <= 0) {
      return Object.freeze([]);
    }
    // `prunable` is newest-first (folder names sort by timestamp descending).
    const toDelete = prunable.slice(prunable.length - excess);
    const deleted: string[] = [];
    for (const folderName of toDelete) {
      try {
        await deleteBackupFolder(join(input.destinationPath, folderName));
        deleted.push(folderName);
      } catch (error: unknown) {
        this.onDiagnostic?.(
          `backup: retention could not delete ${folderName}: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
    }
    return Object.freeze(deleted);
  }
}

/** Checksum over the journal files (name + bytes), independent of the payload JSON. */
function journalChecksum(files: readonly { readonly name: string; readonly sha256: string }[]): string {
  return collectionChecksum(files.map((file) => ({
    path: `journal/${file.name}`,
    createTime: null,
    updateTime: null,
    fields: { sha256: file.sha256 },
  })));
}

// ------------------------------------------------------------------ listing

export interface BackupListItem {
  readonly destinationId: BackupDestinationId;
  readonly folderName: string;
  readonly folderPath: string;
  readonly manifest: BackupManifest | null;
  readonly error: string | null;
}

export async function listBackups(
  destinations: readonly BackupDestination[],
): Promise<readonly BackupListItem[]> {
  const items: BackupListItem[] = [];
  for (const destination of destinations) {
    for (const folderName of await listBackupFolderNames(destination.path)) {
      const folderPath = join(destination.path, folderName);
      try {
        const manifest = parseManifest(await readManifestFile(join(folderPath, MANIFEST_FILE_NAME)));
        items.push({ destinationId: destination.id, folderName, folderPath, manifest, error: null });
      } catch (error: unknown) {
        items.push({
          destinationId: destination.id,
          folderName,
          folderPath,
          manifest: null,
          error: error instanceof Error ? error.message : 'the manifest is unreadable',
        });
      }
    }
  }
  return Object.freeze(items.sort((left, right) => (left.folderName < right.folderName ? 1 : -1)));
}

// --------------------------------------------------------------- verification

export interface BackupSummary {
  readonly backupId: string;
  readonly createdAt: string;
  readonly kind: BackupKind;
  readonly status: 'complete' | 'incomplete';
  readonly documentCounts: Readonly<Record<string, number>>;
  readonly totalDocuments: number;
  readonly consistency: BackupManifest['consistency'];
  readonly journalFileCount: number;
  readonly authAccountCount: number;
  readonly keyId: string;
}

export interface BackupVerification {
  readonly manifest: BackupManifest;
  readonly payload: BackupPayload;
  readonly summary: BackupSummary;
  /** Fatal: the backup must not be restored. */
  readonly problems: readonly string[];
  /** Non-fatal limitations the operator must see. */
  readonly warnings: readonly string[];
  /** Business-relationship problems found by the shared integrity checker. */
  readonly integrityProblems: readonly string[];
  readonly complete: boolean;
}

function decodeDocument(document: BackupDocument): Record<string, unknown> {
  return { ...decodeFields(document.fields as FirestoreFields) };
}

/**
 * Verifies a backup folder.
 *
 * This is the gate before any restore: manifest MAC, file sizes, file checksums,
 * decryption, payload checksum, schema, document counts, journal checksums, Auth
 * record count, and finally the same business-integrity rules the emulator
 * rehearsal uses. A backup that fails any of these is not offered for restore.
 */
export async function verifyBackupFolder(input: {
  readonly folderPath: string;
  readonly key: BackupKey;
  readonly schemaVersion?: number;
}): Promise<BackupVerification> {
  const problems: string[] = [];
  const warnings: string[] = [];

  const manifest = parseManifest(await readManifestFile(join(input.folderPath, MANIFEST_FILE_NAME)));
  if (manifest.key.keyId !== input.key.keyId) {
    throw new BackupCryptoError(
      'WRONG_KEY_OR_TAMPERED',
      'the backup was encrypted with a different key than the configured one',
    );
  }
  if (!manifestMacMatches(input.key, manifestMacInput(manifest), manifest.integrity.manifestMac)) {
    // A modified manifest is fatal: its counts and checksums cannot be trusted,
    // so there is no point pretending to verify the files against it.
    throw new BackupFormatError('the manifest authentication code does not match (the manifest was modified)');
  }

  const payloadFile = manifest.files.find((file) => file.purpose === 'firestore');
  if (payloadFile === undefined) {
    problems.push('the manifest lists no Firestore payload file');
    throw new BackupFormatError(problems.join('; '));
  }

  const fileBytes = new Map<string, Buffer>();
  for (const file of manifest.files) {
    let bytes: Buffer;
    try {
      bytes = await readFile(join(input.folderPath, file.name));
    } catch {
      problems.push(`the payload file ${file.name} is missing`);
      continue;
    }
    fileBytes.set(file.name, bytes);
    if (bytes.length !== file.bytes) {
      problems.push(`the payload file ${file.name} has ${bytes.length} bytes, expected ${file.bytes}`);
    }
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== file.sha256) {
      problems.push(`the payload file ${file.name} failed its SHA-256 check`);
    }
  }

  if (problems.length > 0) {
    // Missing/short/modified files are refused BEFORE decryption, so the operator
    // gets the checksum failure instead of a generic authentication error.
    throw new BackupFormatError(problems.join('; '));
  }
  const payloadBytes = fileBytes.get(payloadFile.name);
  if (payloadBytes === undefined) {
    throw new BackupFormatError('the Firestore payload is missing');
  }

  let payload: BackupPayload;
  try {
    const plaintext = decryptBackupFile(payloadBytes, {
      key: input.key,
      backupId: manifest.backupId,
      fileKind: 'firestore',
    });
    payload = parsePayload(JSON.parse(plaintext.toString('utf8')) as unknown, manifest.backupId);
  } catch (error: unknown) {
    if (error instanceof BackupCryptoError) {
      throw error;
    }
    throw new BackupFormatError(
      `the Firestore payload could not be read: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
  }

  if (payloadChecksum(payload) !== manifest.integrity.payloadSha256) {
    problems.push('the decrypted payload does not match the checksum recorded in the manifest');
  }
  const expectedSchema = input.schemaVersion ?? BACKUP_SCHEMA_VERSION;
  if (manifest.schemaVersion !== expectedSchema || payload.schemaVersion !== expectedSchema) {
    problems.push(
      `the backup schema version (${manifest.schemaVersion}) is not the supported version (${expectedSchema})`,
    );
  }

  // Every required collection must be present exactly once, and the payload and
  // manifest must agree about its size and checksum.
  const seen = new Set<string>();
  for (const collection of payload.collections) {
    if (!isKnownCollection(collection.name)) {
      problems.push(`the payload contains an unknown collection: ${collection.name}`);
      continue;
    }
    if (seen.has(collection.name)) {
      problems.push(`the payload contains ${collection.name} twice`);
    }
    seen.add(collection.name);
    const entry = manifest.collections.find((candidate) => candidate.name === collection.name);
    if (entry === undefined) {
      problems.push(`the manifest has no entry for collection ${collection.name}`);
      continue;
    }
    if (entry.documentCount !== collection.documents.length) {
      problems.push(
        `collection ${collection.name} has ${collection.documents.length} document(s), `
        + `the manifest recorded ${entry.documentCount}`,
      );
    }
    if (entry.status === 'ok') {
      if (collection.status !== 'ok') {
        problems.push(`collection ${collection.name} is marked unreadable in the payload`);
      } else if (entry.sha256 !== collectionChecksum(collection.documents)) {
        problems.push(`collection ${collection.name} failed its checksum`);
      }
    } else if (collection.status !== 'inaccessible') {
      problems.push(`collection ${collection.name} was recorded as unreadable but the payload has data`);
    }
  }
  for (const name of BACKUP_COLLECTIONS) {
    if (!seen.has(name)) {
      problems.push(`the payload is missing the required collection ${name}`);
    }
  }
  if (!isManifestComplete(manifest) || payload.collections.some((collection) => collection.status !== 'ok')) {
    warnings.push(
      'This backup is INCOMPLETE: at least one collection was not readable. It cannot be restored by this application.',
    );
  }

  // Journal: every copied record must still match the checksum in the payload.
  for (const file of payload.journal.files) {
    const bytes = Buffer.from(file.content, 'base64');
    if (bytes.length !== file.bytes) {
      problems.push(`the journal record ${file.name} has an unexpected size`);
    }
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== file.sha256) {
      problems.push(`the journal record ${file.name} failed its checksum`);
    }
  }
  if (payload.journal.status === 'failed') {
    warnings.push('The local operation journal could not be captured in this backup.');
  }

  let authAccountCount = 0;
  const authFile = manifest.files.find((file) => file.purpose === 'auth-metadata');
  if (authFile !== undefined) {
    const authBytes = fileBytes.get(authFile.name);
    if (authBytes === undefined) {
      problems.push('the Auth metadata file is missing');
    } else {
      try {
        const plaintext = decryptBackupFile(authBytes, {
          key: input.key,
          backupId: manifest.backupId,
          fileKind: 'auth-metadata',
        });
        const parsed = JSON.parse(plaintext.toString('utf8')) as { accounts?: unknown };
        authAccountCount = Array.isArray(parsed.accounts) ? parsed.accounts.length : 0;
      } catch {
        problems.push('the Auth metadata file could not be decrypted or parsed');
      }
    }
  }

  const integrityProblems: string[] = [];
  const decodedDocuments: { path: string; data: Record<string, unknown> }[] = [];
  for (const collection of payload.collections) {
    if (collection.status !== 'ok') {
      continue;
    }
    for (const document of collection.documents) {
      try {
        decodedDocuments.push({ path: document.path, data: decodeDocument(document) });
      } catch {
        warnings.push(
          `document ${document.path} contains a value type the integrity checker cannot decode; `
          + 'its raw backup is still valid, but it was excluded from the relationship check',
        );
      }
    }
  }
  // The shared checker is the same one the emulator rehearsal uses, so the rules
  // cannot drift between "restore drill" and "real restore".
  const report = inspectRestoredData(decodedDocuments);
  integrityProblems.push(...report.problems);

  const documentCounts: Record<string, number> = {};
  for (const collection of payload.collections) {
    documentCounts[collection.name] = collection.documents.length;
  }
  const totalDocuments = Object.values(documentCounts).reduce((total, count) => total + count, 0);

  return Object.freeze({
    manifest,
    payload,
    summary: Object.freeze({
      backupId: manifest.backupId,
      createdAt: manifest.createdAt,
      kind: manifest.kind,
      status: manifest.status,
      documentCounts: Object.freeze(documentCounts),
      totalDocuments,
      consistency: manifest.consistency,
      journalFileCount: payload.journal.files.length,
      authAccountCount,
      keyId: manifest.key.keyId,
    }),
    problems: Object.freeze(problems),
    warnings: Object.freeze(warnings),
    integrityProblems: Object.freeze(integrityProblems),
    complete: problems.length === 0 && manifest.status === 'complete',
  });
}

/** Reads a manifest for display without decrypting anything. */
export async function readBackupManifest(folderPath: string): Promise<BackupManifest> {
  return parseManifest(await readManifestFile(join(folderPath, MANIFEST_FILE_NAME)));
}

export { readAuthMetadata };
