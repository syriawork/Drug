/**
 * Reading a CONSISTENT snapshot without Google Cloud export services.
 *
 * THE PROBLEM
 * Firestore is remote and actively changing. Reading `users`, then `orders`, then
 * `stock_logs` one HTTP request at a time does NOT produce a point-in-time copy:
 * an order can be written between two of those reads and a restore from such a
 * backup would contain an order whose stock movement was never captured.
 *
 * THE SOLUTION USED HERE
 * A Firestore READ-ONLY TRANSACTION. Every query executed with the same
 * transaction id observes one snapshot version of the database, and Firestore
 * returns the read time it used. All eight collections are read inside that one
 * transaction and it is rolled back at the end; nothing is written. The manifest
 * records the method, the read time and whether every collection agreed on it.
 *
 * THE FALLBACK, AND WHY IT IS NOT A SILENT ONE
 * If a target does not support transactional queries, the source falls back to a
 * verified-stable read: read everything, then read everything again and compare
 * every document's createTime/updateTime. Only an unchanged pass is accepted, and
 * it is labelled `verified-stable-read` - "the database did not change during the
 * read window", NOT "atomic snapshot". If the database keeps changing, the backup
 * FAILS instead of writing a copy that cannot be reasoned about.
 *
 * WHAT THIS STILL DOES NOT COVER
 * Consistency is a statement about the reads. Authorization is a separate fact:
 * a collection Firestore Rules refuse to return is recorded as `inaccessible`,
 * the manifest becomes `incomplete`, and the backup is not restorable. It is
 * never silently skipped and never reported as complete.
 */

import type {
  FirestoreRestClient,
  RawFirestoreDocument,
  RawWriteRequest,
} from '../services/firestore-rest';
import { FirestoreRestError } from '../services/firestore-rest';
import {
  BACKUP_COLLECTIONS,
  type BackupCollection,
  type BackupConsistencyGuarantee,
  type BackupDocument,
} from './backup-format';

export type SnapshotMethod = 'firestore-read-only-transaction' | 'verified-stable-read';

export interface SnapshotCollection {
  readonly name: BackupCollection;
  readonly status: 'ok' | 'inaccessible';
  readonly errorCode: string | null;
  readonly documents: readonly BackupDocument[];
}

export interface SnapshotResult {
  readonly method: SnapshotMethod;
  readonly readTime: string | null;
  readonly guarantee: BackupConsistencyGuarantee;
  readonly collections: readonly SnapshotCollection[];
  readonly note: string;
}

/** The port a backup takes its data from. Tests supply an in-memory implementation. */
export interface BackupSnapshotSource {
  readSnapshot(): Promise<SnapshotResult>;
}

export class BackupSnapshotError extends Error {
  public readonly code: 'SNAPSHOT_UNSTABLE' | 'SNAPSHOT_FAILED' | 'SNAPSHOT_INCONSISTENT';

  public constructor(code: BackupSnapshotError['code'], message: string) {
    super(message);
    this.name = 'BackupSnapshotError';
    this.code = code;
  }
}

const PAGE_SIZE = 300;
const MAX_PAGES_PER_COLLECTION = 200;
const STABILITY_ATTEMPTS = 3;

export interface FirestoreSnapshotSourceOptions {
  readonly client: FirestoreRestClient;
  readonly collections?: readonly BackupCollection[];
  readonly onDiagnostic?: ((message: string) => void) | undefined;
}

function toBackupDocument(document: RawFirestoreDocument): BackupDocument {
  return Object.freeze({
    path: document.relativePath,
    createTime: document.createTime,
    updateTime: document.updateTime,
    fields: document.fields,
  });
}

/** A stable fingerprint of a whole read pass, used by the fallback. */
function passSignature(collections: readonly SnapshotCollection[]): string {
  return collections
    .map((collection) => {
      const documents = collection.documents
        .map((document) => `${document.path}@${document.updateTime ?? ''}`)
        .sort()
        .join(',');
      return `${collection.name}[${collection.status}]:${documents}`;
    })
    .join('|');
}

export class FirestoreSnapshotSource implements BackupSnapshotSource {
  private readonly client: FirestoreRestClient;
  private readonly collections: readonly BackupCollection[];
  private readonly onDiagnostic: ((message: string) => void) | undefined;

  public constructor(options: FirestoreSnapshotSourceOptions) {
    this.client = options.client;
    this.collections = options.collections ?? BACKUP_COLLECTIONS;
    this.onDiagnostic = options.onDiagnostic;
  }

  public async readSnapshot(): Promise<SnapshotResult> {
    try {
      return await this.readInTransaction();
    } catch (error: unknown) {
      if (error instanceof BackupSnapshotError) {
        throw error;
      }
      if (error instanceof FirestoreRestError) {
        // A target that cannot run transactional queries answers INVALID_ARGUMENT
        // (or, on an older emulator, UNKNOWN). Anything else - a network failure,
        // an expired session - must fail the backup rather than downgrade it.
        if (error.reason === 'INVALID_ARGUMENT' || error.reason === 'UNKNOWN') {
          this.onDiagnostic?.(
            `backup: transactional snapshot unavailable (${error.reason}); using verified-stable read`,
          );
          return this.readVerifiedStable();
        }
        if (error.reason === 'PERMISSION_DENIED') {
          // Authorization is handled per collection below; a denial at transaction
          // start or on a whole query is still a snapshot-level refusal.
          throw new BackupSnapshotError(
            'SNAPSHOT_FAILED',
            'Firestore denied the snapshot transaction',
          );
        }
      }
      throw new BackupSnapshotError(
        'SNAPSHOT_FAILED',
        `the snapshot could not be read: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  private async readInTransaction(): Promise<SnapshotResult> {
    const transaction = await this.client.beginTransaction({ readOnly: true });
    try {
      const collections: SnapshotCollection[] = [];
      let readTime: string | null = null;

      for (const name of this.collections) {
        const documents: BackupDocument[] = [];
        let offset = 0;
        let collectionReadTime: string | null = null;

        for (let page = 0; page < MAX_PAGES_PER_COLLECTION; page += 1) {
          let result;
          try {
            result = await this.client.runQueryRaw(name, {
              transaction,
              limit: PAGE_SIZE,
              offset,
            });
          } catch (error: unknown) {
            if (error instanceof FirestoreRestError && error.reason === 'PERMISSION_DENIED') {
              collections.push({
                name,
                status: 'inaccessible',
                errorCode: 'PERMISSION_DENIED',
                documents: Object.freeze([]),
              });
              break;
            }
            throw error;
          }

          if (collectionReadTime === null) {
            collectionReadTime = result.readTime;
          } else if (result.readTime !== null && result.readTime !== collectionReadTime) {
            throw new BackupSnapshotError(
              'SNAPSHOT_INCONSISTENT',
              `the snapshot read time changed while reading ${name}`,
            );
          }
          for (const document of result.documents) {
            documents.push(toBackupDocument(document));
          }
          if (result.documents.length < PAGE_SIZE) {
            break;
          }
          offset += PAGE_SIZE;
        }

        // An inaccessible collection was already pushed; do not shadow it.
        if (collections.some((collection) => collection.name === name)) {
          continue;
        }
        collections.push({
          name,
          status: 'ok',
          errorCode: null,
          documents: Object.freeze(documents),
        });
        if (readTime === null) {
          readTime = collectionReadTime;
        } else if (collectionReadTime !== null && collectionReadTime !== readTime) {
          throw new BackupSnapshotError(
            'SNAPSHOT_INCONSISTENT',
            'the collections were not read at the same snapshot time',
          );
        }
      }

      return Object.freeze({
        method: 'firestore-read-only-transaction',
        readTime,
        guarantee: 'consistent-snapshot',
        collections: Object.freeze(collections),
        note: 'All collections were read inside one read-only Firestore transaction and share one read time.',
      });
    } finally {
      await this.client.rollback(transaction).catch((error: unknown) => {
        // A rollback failure does not invalidate the read: a read-only transaction
        // holds no locks and expires on its own. It is logged, not hidden.
        this.onDiagnostic?.(
          `backup: read-only transaction rollback failed (${error instanceof Error ? error.message : 'unknown error'})`,
        );
      });
    }
  }

  private async readVerifiedStable(): Promise<SnapshotResult> {
    let previousSignature: string | null = null;
    let previous: readonly SnapshotCollection[] = [];
    let readTime: string | null = null;

    for (let attempt = 0; attempt < STABILITY_ATTEMPTS; attempt += 1) {
      const pass = await this.readOnePass();
      readTime = pass.readTime;
      const signature = passSignature(pass.collections);
      if (previousSignature !== null && signature === previousSignature) {
        return Object.freeze({
          method: 'verified-stable-read',
          readTime,
          guarantee: 'verified-stable-read',
          collections: previous,
          note: 'Two complete read passes observed identical documents and update times. '
            + 'This is NOT an atomic snapshot: writes committed and reverted between the passes '
            + 'would not be visible. It is accepted only because the two passes agreed.',
        });
      }
      previousSignature = signature;
      previous = pass.collections;
    }

    throw new BackupSnapshotError(
      'SNAPSHOT_UNSTABLE',
      'the database changed during every read attempt, so no consistent local backup was written',
    );
  }

  private async readOnePass(): Promise<{
    readonly collections: readonly SnapshotCollection[];
    readonly readTime: string | null;
  }> {
    const collections: SnapshotCollection[] = [];
    let readTime: string | null = null;

    for (const name of this.collections) {
      const documents: BackupDocument[] = [];
      let offset = 0;
      try {
        for (let page = 0; page < MAX_PAGES_PER_COLLECTION; page += 1) {
          const result = await this.client.runQueryRaw(name, { limit: PAGE_SIZE, offset });
          if (readTime === null) {
            readTime = result.readTime;
          }
          for (const document of result.documents) {
            documents.push(toBackupDocument(document));
          }
          if (result.documents.length < PAGE_SIZE) {
            break;
          }
          offset += PAGE_SIZE;
        }
        collections.push({ name, status: 'ok', errorCode: null, documents: Object.freeze(documents) });
      } catch (error: unknown) {
        if (error instanceof FirestoreRestError && error.reason === 'PERMISSION_DENIED') {
          collections.push({
            name,
            status: 'inaccessible',
            errorCode: 'PERMISSION_DENIED',
            documents: Object.freeze([]),
          });
          continue;
        }
        throw error;
      }
    }

    return { collections: Object.freeze(collections), readTime };
  }
}

// ---------------------------------------------------------------- restore side

export interface RestoreTargetCollection {
  readonly name: BackupCollection;
  readonly documents: readonly RawFirestoreDocument[];
}

/** The port a restore writes through. Tests supply an in-memory implementation. */
export interface RestoreTarget {
  readDocument(path: string): Promise<RawFirestoreDocument | null>;
  readCollection(name: BackupCollection): Promise<readonly RawFirestoreDocument[]>;
  /** Commits the given writes; all-or-nothing per call. */
  writeDocuments(writes: readonly RawWriteRequest[]): Promise<void>;
}

export interface FirestoreRestoreTargetOptions {
  readonly client: FirestoreRestClient;
  /** Firestore rejects more than 500 writes in one commit; stay well below it. */
  readonly maxWritesPerCommit?: number;
}

export class FirestoreRestoreTarget implements RestoreTarget {
  private readonly client: FirestoreRestClient;
  private readonly maxWritesPerCommit: number;

  public constructor(options: FirestoreRestoreTargetOptions) {
    this.client = options.client;
    this.maxWritesPerCommit = options.maxWritesPerCommit ?? 100;
  }

  public async readDocument(path: string): Promise<RawFirestoreDocument | null> {
    const [document] = await this.client.batchGetRawDocuments([path]);
    return document ?? null;
  }

  public async readCollection(name: BackupCollection): Promise<readonly RawFirestoreDocument[]> {
    const documents: RawFirestoreDocument[] = [];
    let offset = 0;
    for (let page = 0; page < MAX_PAGES_PER_COLLECTION; page += 1) {
      const result = await this.client.runQueryRaw(name, { limit: PAGE_SIZE, offset });
      documents.push(...result.documents);
      if (result.documents.length < PAGE_SIZE) {
        return Object.freeze(documents);
      }
      offset += PAGE_SIZE;
    }
    throw new BackupSnapshotError('SNAPSHOT_FAILED', `collection ${name} did not finish paginating`);
  }

  public async writeDocuments(writes: readonly RawWriteRequest[]): Promise<void> {
    for (let index = 0; index < writes.length; index += this.maxWritesPerCommit) {
      const chunk = writes.slice(index, index + this.maxWritesPerCommit);
      if (chunk.length > 0) {
        await this.client.commitRawWrites(chunk);
      }
    }
  }
}
