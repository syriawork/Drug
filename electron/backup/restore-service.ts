/**
 * Administrator-only restoration (Phase 4).
 *
 * THE RULES THIS SERVICE ENFORCES
 *  1. VERIFY FIRST. Nothing is written until the manifest MAC, file checksums,
 *     encryption, payload checksum, schema, collection counts and journal checksums
 *     all pass, and the backup is COMPLETE. A damaged or partial backup is refused.
 *  2. PROTECTIVE BACKUP. A backup of the current state is written BEFORE the first
 *     remote write. If it cannot be written, the restore does not start.
 *  3. NO DELETION. Restoration only creates or (with explicit confirmation)
 *     replaces listed documents. It never deletes a document, never clears a
 *     collection, and never runs a Firestore delete.
 *  4. NO SILENT OVERWRITE. A document that differs is a CONFLICT unless the caller
 *     confirmed `overwriteExisting`. A conflict is reported, not resolved.
 *  5. IDEMPOTENT. A second run finds identical documents and writes nothing, so an
 *     interrupted restore is resumed by running it again rather than by guessing
 *     where it stopped. Progress is recorded per collection on disk.
 *  6. VERIFY AFTERWARDS and write an auditable report outside the backup folder.
 *
 * WHAT IT DOES NOT DO
 *  - It does not restore Firebase Auth accounts. An Auth metadata export records
 *    identity; recreating accounts and passwords is a separate, manual operation.
 *  - It does not touch the local operation journal. That journal is per-workstation
 *    evidence; a restore must not rewind or duplicate it.
 *  - It never performs an automatic restore. Every call carries an explicit
 *    confirmation token equal to the backup id, and the IPC layer requires an
 *    administrator session.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { decodeFields, type FirestoreFields } from '../services/firestore-codec';
import { FirestoreRestError } from '../services/firestore-rest';
import {
  BACKUP_COLLECTIONS,
  IDENTITY_COLLECTIONS,
  isRestorableCollectionName,
  stableJson,
  type BackupCollection,
  type BackupDocument,
  type BackupManifest,
} from './backup-format';
import type { BackupKey } from './backup-crypto';
import { writeJsonFileAtomic } from './backup-files';
import { verifyBackupFolder, type BackupVerification } from './backup-service';
import { inspectRestoredData } from './restore-integrity';
import type { RestoreTarget } from './firestore-snapshot';

export type RestoreErrorCode =
  | 'BACKUP_INVALID'
  | 'BACKUP_INCOMPLETE'
  | 'RESTORE_CONFIRMATION_REQUIRED'
  | 'INTERRUPTED_RESTORE_EXISTS'
  | 'PROTECTIVE_BACKUP_FAILED'
  | 'SCHEMA_MISMATCH';

export class RestoreError extends Error {
  public readonly code: RestoreErrorCode;
  public readonly problems: readonly string[];

  public constructor(code: RestoreErrorCode, message: string, problems: readonly string[] = []) {
    super(message);
    this.name = 'RestoreError';
    this.code = code;
    this.problems = problems;
  }
}

export interface RestorePlan {
  readonly backupId: string;
  readonly createdAt: string;
  readonly destinationId: string;
  readonly folderPath: string;
  readonly manifest: BackupManifest;
  readonly documentCounts: Readonly<Record<string, number>>;
  readonly totalDocuments: number;
  readonly consistency: BackupManifest['consistency'];
  readonly journalFileCount: number;
  readonly authAccountCount: number;
  readonly problems: readonly string[];
  readonly warnings: readonly string[];
  readonly integrityProblems: readonly string[];
  /** True only when verification passed completely. */
  readonly canRestore: boolean;
  /** Exact text the administrator must type before writes are allowed. */
  readonly confirmationToken: string;
}

export interface RestoreDocumentProblem {
  readonly collection: BackupCollection;
  readonly path: string;
  readonly code: 'AUTHORIZATION_DENIED' | 'ALREADY_EXISTS' | 'INVALID' | 'CONFLICT' | 'WRITE_FAILED';
  readonly detail: string;
}

export interface RestoreCollectionResult {
  readonly name: BackupCollection;
  readonly created: number;
  readonly replaced: number;
  readonly unchanged: number;
  readonly conflicts: number;
  readonly failed: number;
}

export interface RestoreReport {
  readonly restoreId: string;
  readonly backupId: string;
  readonly destinationId: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly status: 'completed' | 'partial' | 'failed';
  readonly created: number;
  readonly replaced: number;
  readonly unchanged: number;
  readonly conflicts: number;
  readonly failed: number;
  readonly perCollection: readonly RestoreCollectionResult[];
  readonly problems: readonly RestoreDocumentProblem[];
  readonly verificationProblems: readonly string[];
  readonly protectiveBackupId: string | null;
  readonly protectiveBackupStatus: string | null;
  readonly reportPath: string;
  readonly warnings: readonly string[];
}

export interface RestoreProgressFile {
  readonly version: 1;
  readonly restoreId: string;
  readonly backupId: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly status: 'in-progress' | 'completed' | 'failed';
  readonly completedCollections: readonly string[];
}

export interface RestoreServiceOptions {
  readonly target: RestoreTarget;
  readonly stateDirectory: string;
  readonly reportDirectory: string;
  readonly now?: (() => Date) | undefined;
  readonly onDiagnostic?: ((message: string) => void) | undefined;
}

export function buildRestorePlan(
  verification: BackupVerification,
  destinationId: string,
  folderPath = '',
): RestorePlan {
  const { problems, warnings, integrityProblems, summary } = verification;
  const canRestore = problems.length === 0
    && summary.status === 'complete'
    && summary.status === verification.manifest.status;
  return Object.freeze({
    backupId: summary.backupId,
    createdAt: summary.createdAt,
    destinationId,
    folderPath,
    manifest: verification.manifest,
    documentCounts: summary.documentCounts,
    totalDocuments: summary.totalDocuments,
    consistency: summary.consistency,
    journalFileCount: summary.journalFileCount,
    authAccountCount: summary.authAccountCount,
    problems: Object.freeze([
      ...problems,
      ...(summary.status !== 'complete'
        ? ['This backup is incomplete; restoration is refused.']
        : []),
    ]),
    warnings,
    integrityProblems,
    canRestore,
    confirmationToken: summary.backupId,
  });
}

/** Verification used by both the preview and the restore itself. */
export async function planRestore(input: {
  readonly folderPath: string;
  readonly destinationId: string;
  readonly key: BackupKey;
  readonly schemaVersion?: number;
}): Promise<RestorePlan> {
  const verification = await verifyBackupFolder({
    folderPath: input.folderPath,
    key: input.key,
    ...(input.schemaVersion === undefined ? {} : { schemaVersion: input.schemaVersion }),
  });
  return buildRestorePlan(verification, input.destinationId, input.folderPath);
}

function rawFieldsOf(document: BackupDocument): FirestoreFields {
  return document.fields as FirestoreFields;
}

function failDetail(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

function classifyWriteError(error: unknown): RestoreDocumentProblem['code'] {
  if (error instanceof FirestoreRestError) {
    if (error.reason === 'PERMISSION_DENIED' || error.reason === 'UNAUTHENTICATED') {
      return 'AUTHORIZATION_DENIED';
    }
    if (error.reason === 'ALREADY_EXISTS') {
      return 'ALREADY_EXISTS';
    }
    if (error.reason === 'INVALID_ARGUMENT') {
      return 'INVALID';
    }
  }
  return 'WRITE_FAILED';
}

export class RestoreService {
  private readonly target: RestoreTarget;
  private readonly stateDirectory: string;
  private readonly reportDirectory: string;
  private readonly now: () => Date;
  private readonly onDiagnostic: ((message: string) => void) | undefined;

  public constructor(options: RestoreServiceOptions) {
    this.target = options.target;
    this.stateDirectory = options.stateDirectory;
    this.reportDirectory = options.reportDirectory;
    this.now = options.now ?? (() => new Date());
    this.onDiagnostic = options.onDiagnostic;
  }

  /**
   * Applies a verified backup.
   *
   * `createProtectiveBackup` is injected rather than imported so this service has
   * no idea how a backup is produced - and so a test can prove the order: no
   * remote write may happen before that call succeeds.
   */
  public async restore(input: {
    readonly folderPath: string;
    readonly destinationId: string;
    readonly backupId: string;
    readonly confirmationToken: string;
    readonly overwriteExisting: boolean;
    readonly key: BackupKey;
    readonly createProtectiveBackup: () => Promise<{ readonly backupId: string; readonly status: string }>;
    readonly resume?: boolean;
    readonly schemaVersion?: number;
  }): Promise<RestoreReport> {
    if (input.confirmationToken !== input.backupId) {
      throw new RestoreError(
        'RESTORE_CONFIRMATION_REQUIRED',
        'the confirmation token must equal the backup id exactly',
      );
    }

    const verification = await verifyBackupFolder({
      folderPath: input.folderPath,
      key: input.key,
      ...(input.schemaVersion === undefined ? {} : { schemaVersion: input.schemaVersion }),
    });
    const plan = buildRestorePlan(verification, input.destinationId, input.folderPath);
    if (plan.problems.length > 0) {
      throw new RestoreError(
        plan.manifest.status === 'complete' ? 'BACKUP_INVALID' : 'BACKUP_INCOMPLETE',
        plan.problems.join('; '),
        plan.problems,
      );
    }
    if (!plan.canRestore) {
      throw new RestoreError('BACKUP_INCOMPLETE', 'an incomplete backup cannot be restored');
    }

    const statePath = join(this.stateDirectory, `restore-${input.backupId}.json`);
    const existingState = await this.readProgress(statePath);
    if (existingState !== null && existingState.status === 'in-progress' && input.resume !== true) {
      throw new RestoreError(
        'INTERRUPTED_RESTORE_EXISTS',
        'a previous restore of this backup was interrupted; resume it explicitly',
      );
    }

    const startedAt = this.now().toISOString();
    const restoreId = `rs-${randomUUID().slice(0, 12)}`;
    const progress: RestoreProgressFile = {
      version: 1,
      restoreId,
      backupId: input.backupId,
      startedAt,
      updatedAt: startedAt,
      status: 'in-progress',
      completedCollections: [],
    };
    await writeJsonFileAtomic(statePath, progress);

    // Rule 2: protect the current state BEFORE a single remote write.
    let protective: { backupId: string; status: string };
    try {
      protective = await input.createProtectiveBackup();
    } catch (error: unknown) {
      await writeJsonFileAtomic(statePath, {
        ...progress,
        status: 'failed',
        updatedAt: this.now().toISOString(),
      } satisfies RestoreProgressFile);
      throw new RestoreError(
        'PROTECTIVE_BACKUP_FAILED',
        `the protective backup of the current state failed: ${failDetail(error)}`,
      );
    }

    const problems: RestoreDocumentProblem[] = [];
    const perCollection: RestoreCollectionResult[] = [];
    const warnings: string[] = [...verification.warnings];
    // Progress is AUDIT, not authority. A collection is NEVER skipped because a
    // previous run claimed it: idempotent comparison is what makes a resume safe,
    // including when the earlier process died before its progress file was flushed.
    const completed = new Set<string>();

    for (const collection of verification.payload.collections) {
      if (collection.status !== 'ok') {
        continue;
      }

      if (!isRestorableCollectionName(collection.name)) {
        // IDENTITY STATE IS NEVER RESTORED. The backup still records it (so the
        // file stays complete and compatible), but writing it back would let a
        // stale reservation claim an employee id a live profile now owns.
        warnings.push(
          `collection ${collection.name} is identity state and was NOT restored; `
          + 'reservations are re-created only by the trusted create-only backfill',
        );
        perCollection.push({
          name: collection.name,
          created: 0,
          replaced: 0,
          unchanged: collection.documents.length,
          conflicts: 0,
          failed: 0,
        });
        completed.add(collection.name);
        continue;
      }

      const result = await this.restoreCollection({
        collection: collection.name,
        documents: collection.documents,
        overwriteExisting: input.overwriteExisting,
        problems,
      });
      perCollection.push(result);
      completed.add(collection.name);
      await writeJsonFileAtomic(statePath, {
        ...progress,
        updatedAt: this.now().toISOString(),
        completedCollections: [...completed],
      } satisfies RestoreProgressFile);
    }

    // Rule 6: re-read what Firestore now holds and compare it with the backup.
    const verificationProblems = await this.verifyWrittenCollections(verification);

    const totals = perCollection.reduce(
      (accumulator, entry) => ({
        created: accumulator.created + entry.created,
        replaced: accumulator.replaced + entry.replaced,
        unchanged: accumulator.unchanged + entry.unchanged,
        conflicts: accumulator.conflicts + entry.conflicts,
        failed: accumulator.failed + entry.failed,
      }),
      { created: 0, replaced: 0, unchanged: 0, conflicts: 0, failed: 0 },
    );

    const status: RestoreReport['status'] = totals.failed > 0 || verificationProblems.length > 0
      ? 'partial'
      : totals.conflicts > 0
        ? 'partial'
        : 'completed';

    const completedAt = this.now().toISOString();
    const reportPath = join(
      this.reportDirectory,
      `restore-${completedAt.replace(/[:.]/g, '-')}-${restoreId}.json`,
    );

    const report: RestoreReport = {
      restoreId,
      backupId: input.backupId,
      destinationId: input.destinationId,
      startedAt,
      completedAt,
      status,
      ...totals,
      perCollection,
      problems,
      verificationProblems,
      protectiveBackupId: protective.backupId,
      protectiveBackupStatus: protective.status,
      reportPath,
      warnings,
    };
    await mkdir(this.reportDirectory, { recursive: true });
    await writeJsonFileAtomic(reportPath, report);
    await writeJsonFileAtomic(statePath, {
      ...progress,
      status: status === 'completed' ? 'completed' : 'failed',
      updatedAt: completedAt,
      completedCollections: [...completed],
    } satisfies RestoreProgressFile);

    return Object.freeze(report);
  }

  private async restoreCollection(input: {
    readonly collection: BackupCollection;
    readonly documents: readonly BackupDocument[];
    readonly overwriteExisting: boolean;
    readonly problems: RestoreDocumentProblem[];
  }): Promise<RestoreCollectionResult> {
    let current: Map<string, string>;
    let readDenied = false;
    try {
      const existing = await this.target.readCollection(input.collection);
      current = new Map(existing.map((document) => [document.relativePath, stableJson(document.fields)]));
    } catch (error: unknown) {
      if (classifyWriteError(error) === 'AUTHORIZATION_DENIED') {
        // Reading the collection is denied (this is the real situation for
        // `employee_ids` under the shipped rules). Creating missing documents can
        // still be attempted; an already-present document answers ALREADY_EXISTS,
        // which is recorded as a conflict and never overwritten silently.
        readDenied = true;
        current = new Map();
      } else {
        throw error;
      }
    }

    const writes: { readonly relativePath: string; readonly fields: FirestoreFields; readonly mode: 'create' | 'replace' }[] = [];
    let unchanged = 0;
    let conflicts = 0;

    for (const document of input.documents) {
      const incoming = stableJson(document.fields);
      const existing = current.get(document.path);
      if (existing !== undefined && existing === incoming) {
        unchanged += 1;
        continue;
      }
      if (existing !== undefined && !input.overwriteExisting) {
        conflicts += 1;
        input.problems.push({
          collection: input.collection,
          path: document.path,
          code: 'CONFLICT',
          detail: 'the document exists with different contents; overwrite was not confirmed',
        });
        continue;
      }
      writes.push({
        relativePath: document.path,
        fields: rawFieldsOf(document),
        mode: existing === undefined ? 'create' : 'replace',
      });
    }

    let created = 0;
    let replaced = 0;
    let failed = 0;

    if (writes.length > 0) {
      try {
        await this.target.writeDocuments(writes);
        for (const write of writes) {
          if (write.mode === 'create') {
            created += 1;
          } else {
            replaced += 1;
          }
        }
      } catch (error: unknown) {
        // A batched commit is all-or-nothing, so isolate the failure document by
        // document. This is slower but it leaves a precise, auditable outcome
        // instead of "some of the batch may have been written".
        this.onDiagnostic?.(`restore: batch write failed (${failDetail(error)}); retrying individually`);
        for (const write of writes) {
          try {
            await this.target.writeDocuments([write]);
            if (write.mode === 'create') {
              created += 1;
            } else {
              replaced += 1;
            }
          } catch (writeError: unknown) {
            failed += 1;
            input.problems.push({
              collection: input.collection,
              path: write.relativePath,
              code: classifyWriteError(writeError),
              detail: failDetail(writeError),
            });
          }
        }
      }
    }

    if (readDenied) {
      input.problems.push({
        collection: input.collection,
        path: input.collection,
        code: 'AUTHORIZATION_DENIED',
        detail: 'Firestore Rules deny reading this collection, so existing documents could not be compared',
      });
    }

    return {
      name: input.collection,
      created,
      replaced,
      unchanged,
      conflicts,
      failed,
    };
  }

  private async verifyWrittenCollections(verification: BackupVerification): Promise<readonly string[]> {
    const problems: string[] = [];
    const decoded: { path: string; data: Record<string, unknown> }[] = [];

    for (const collection of verification.payload.collections) {
      if (collection.status !== 'ok' || !isRestorableCollectionName(collection.name)) {
        continue;
      }
      let actual;
      try {
        actual = await this.target.readCollection(collection.name);
      } catch (error: unknown) {
        problems.push(`collection ${collection.name} could not be re-read: ${failDetail(error)}`);
        continue;
      }
      const byPath = new Map(actual.map((document) => [document.relativePath, stableJson(document.fields)]));
      for (const document of collection.documents) {
        const stored = byPath.get(document.path);
        if (stored === undefined) {
          problems.push(`${document.path} is missing after the restore`);
        } else if (stored !== stableJson(document.fields)) {
          problems.push(`${document.path} does not match the backup after the restore`);
        }
      }
      if (byPath.size !== collection.documents.length) {
        problems.push(
          `collection ${collection.name} holds ${byPath.size} document(s) after the restore, `
          + `the backup contains ${collection.documents.length}`,
        );
      }
    }

    // The integrity checker inspects the WHOLE backup, `employee_ids` included:
    // a profile's reservation must exist in the DATASET even though the restore
    // deliberately did not write that collection.
    for (const collection of verification.payload.collections) {
      if (collection.status !== 'ok') {
        continue;
      }
      for (const document of collection.documents) {
        try {
          decoded.push({
            path: document.path,
            data: { ...decodeFields(document.fields as FirestoreFields) },
          });
        } catch {
          // Already reported by the verifier as a decoding limitation.
        }
      }
    }
    const integrity = inspectRestoredData(decoded);
    problems.push(...integrity.problems);
    return Object.freeze(problems);
  }

  private async readProgress(path: string): Promise<RestoreProgressFile | null> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(text) as RestoreProgressFile;
      if (parsed.version !== 1 || typeof parsed.backupId !== 'string') {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }
}

/** Fixed, non-secret state directory names used by the IPC facade. */
export const RESTORE_STATE_DIRECTORY_NAME = '.restore-state';
export const RESTORE_REPORT_DIRECTORY_NAME = 'restore-reports';

export function restoreStatePath(stateRoot: string, backupId: string): string {
  return join(stateRoot, `restore-${backupId}.json`);
}

export function newRestoreNonce(): string {
  return randomBytes(8).toString('hex');
}

/**
 * The collections a client-driven restore may write: every backed-up collection
 * EXCEPT identity state (`employee_ids`). `users` is restored, because a profile
 * is account/business state; its employee-id reservation never is.
 */
export const RESTORABLE_COLLECTIONS: readonly BackupCollection[] = Object.freeze(
  BACKUP_COLLECTIONS.filter((name) => isRestorableCollectionName(name)),
);

/** The collections that are deliberately excluded from a restore. */
export const NON_RESTORABLE_COLLECTIONS = Object.freeze([
  ...IDENTITY_COLLECTIONS,
]) as readonly BackupCollection[];
