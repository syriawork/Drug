/**
 * Local restoration tests (Phase 6).
 *
 * A real encrypted backup folder is produced by the engine, verified, and applied
 * to an in-memory RestoreTarget. That target is deliberately dumb: it records the
 * exact Firestore wire `fields` it is given, so a test can prove that IDs,
 * relationships, Arabic text and timestamp precision survive a restore instead of
 * being "normalised".
 *
 * No production database is involved. Destructive restoration is never tested
 * against anything that is not an in-memory map or the local emulator.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, describe, it } from 'node:test';

import { encodeFields, type FirestoreFields } from '../../electron/services/firestore-codec';
import { FirestoreRestError } from '../../electron/services/firestore-rest';
import {
  BACKUP_COLLECTIONS,
  stableJson,
  type BackupDocument,
} from '../../electron/backup/backup-format';
import { loadOrCreateBackupKey } from '../../electron/backup/backup-crypto';
import { BackupEngine, listBackups } from '../../electron/backup/backup-service';
import { writeJsonFileAtomic } from '../../electron/backup/backup-files';
import {
  buildRestorePlan,
  RestoreError,
  RestoreService,
} from '../../electron/backup/restore-service';
import type {
  BackupSnapshotSource,
  RestoreTarget,
  SnapshotResult,
} from '../../electron/backup/firestore-snapshot';
import type { JournalSource, JournalBackupResult } from '../../electron/backup/operation-journal-backup';
import { buildExpectedDocuments, type UidMap } from './dataset';

const UIDS: UidMap = {
  admin: 'uid-admin-backup',
  assistant: 'uid-assistant-backup',
  employee: 'uid-employee-backup',
  pending: 'uid-pending-backup',
};

const roots: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dm-local-restore-'));
  roots.push(directory);
  return directory;
}

after(async () => {
  for (const directory of roots) {
    await rm(directory, { recursive: true, force: true });
  }
});

function rawDocument(path: string, data: Record<string, unknown>): BackupDocument {
  return {
    path,
    createTime: '2026-01-01T00:00:00.000Z',
    updateTime: '2026-01-01T00:00:00.000Z',
    fields: encodeFields(data),
  };
}

function canonicalDocuments(): readonly BackupDocument[] {
  return buildExpectedDocuments(UIDS).map((document) => rawDocument(document.path, { ...document.data }));
}

class StaticSnapshot implements BackupSnapshotSource {
  public constructor(private readonly documents: readonly BackupDocument[]) {}

  public async readSnapshot(): Promise<SnapshotResult> {
    return {
      method: 'firestore-read-only-transaction',
      readTime: '2026-11-22T02:00:00.000Z',
      guarantee: 'consistent-snapshot',
      collections: BACKUP_COLLECTIONS.map((name) => ({
        name,
        status: 'ok' as const,
        errorCode: null,
        documents: this.documents.filter((document) => document.path.startsWith(`${name}/`)),
      })),
      note: 'test snapshot',
    };
  }
}

class StaticJournal implements JournalSource {
  public async readJournal(): Promise<JournalBackupResult> {
    return {
      data: { status: 'included', files: [], note: 'no journal files in this fixture' },
      statusCounts: {
        prepared: 0,
        submission_unknown: 0,
        confirmed: 0,
        definitively_rejected: 0,
        identity_conflict: 0,
        corrupt: 0,
      },
    };
  }
}

class MemoryRestoreTarget implements RestoreTarget {
  public readonly documents = new Map<string, FirestoreFields>();
  public writes = 0;
  public readonly failPaths = new Set<string>();
  /** Fails the whole batch once, proving the per-document fallback path. */
  public failNextBatch = false;

  public async readDocument(path: string,): Promise<{
    name: string;
    relativePath: string;
    createTime: string | null;
    updateTime: string | null;
    fields: FirestoreFields;
  } | null> {
    const fields = this.documents.get(path);
    return fields === undefined
      ? null
      : { name: path, relativePath: path, createTime: null, updateTime: null, fields };
  }

  public async readCollection(name: string): Promise<readonly {
    name: string;
    relativePath: string;
    createTime: string | null;
    updateTime: string | null;
    fields: FirestoreFields;
  }[]> {
    return [...this.documents.entries()]
      .filter(([path]) => path.startsWith(`${name}/`))
      .map(([path, fields]) => ({
        name: path,
        relativePath: path,
        createTime: null,
        updateTime: null,
        fields,
      }));
  }

  public async writeDocuments(writes: readonly {
    readonly relativePath: string;
    readonly fields: FirestoreFields;
    readonly mode: 'create' | 'replace';
  }[]): Promise<void> {
    if (this.failNextBatch) {
      this.failNextBatch = false;
      throw new FirestoreRestError({
        reason: 'NETWORK',
        httpStatus: 0,
        requestSent: true,
        message: 'simulated batch failure',
      });
    }
    if (writes.some((write) => this.failPaths.has(write.relativePath))) {
      throw new FirestoreRestError({
        reason: 'PERMISSION_DENIED',
        httpStatus: 403,
        requestSent: true,
        message: 'simulated denial',
      });
    }
    for (const write of writes) {
      this.documents.set(write.relativePath, write.fields);
      this.writes += 1;
    }
  }
}

interface BuiltBackup {
  readonly root: string;
  readonly folderPath: string;
  readonly backupId: string;
  readonly key: Awaited<ReturnType<typeof loadOrCreateBackupKey>>;
  readonly documents: readonly BackupDocument[];
}

async function buildBackup(options: { readonly documents?: readonly BackupDocument[] } = {}): Promise<BuiltBackup> {
  const root = await temporaryDirectory();
  const documents = options.documents ?? canonicalDocuments();
  const keyPath = join(root, 'keys', 'backup-key.json');
  const engine = new BackupEngine({
    snapshotSource: new StaticSnapshot(documents),
    journalSource: new StaticJournal(),
    appVersion: '0.3.0-test',
    projectId: 'demo-drug-manager-stage3',
    databaseId: '(default)',
    now: () => new Date('2026-11-22T02:00:00.000Z'),
    randomBytes: (size) => Buffer.alloc(size, 7),
  });
  const result = await engine.createBackup({
    kind: 'manual',
    destinations: [{ id: 'primary', path: join(root, 'backups') }],
    keyFilePath: keyPath,
    authMetadataPath: null,
    retentionCount: 30,
  });
  const items = await listBackups([{ id: 'primary', path: join(root, 'backups') }]);
  const item = items.find((candidate) => candidate.manifest?.backupId === result.backupId);
  assert.ok(item !== undefined);
  const key = await loadOrCreateBackupKey(keyPath, {});
  return {
    root,
    folderPath: item.folderPath,
    backupId: result.backupId,
    key,
    documents,
  };
}

function restoreService(options: {
  readonly root: string;
  readonly target: RestoreTarget;
  readonly now?: () => Date;
}): RestoreService {
  let tick = 0;
  return new RestoreService({
    target: options.target,
    stateDirectory: join(options.root, '.restore-state'),
    reportDirectory: join(options.root, 'restore-reports'),
    now: options.now ?? (() => new Date(Date.parse('2026-11-22T03:00:00.000Z') + tick++ * 1000)),
  });
}

async function restoreBackup(input: {
  readonly built: BuiltBackup;
  readonly target: MemoryRestoreTarget;
  readonly overwriteExisting?: boolean;
  readonly resume?: boolean;
  readonly token?: string;
  readonly createProtectiveBackup?: () => Promise<{ backupId: string; status: string }>;
  readonly now?: () => Date;
}) {
  const service = restoreService({ root: input.built.root, target: input.target, ...(input.now === undefined ? {} : { now: input.now }) });
  return service.restore({
    folderPath: input.built.folderPath,
    destinationId: 'primary',
    backupId: input.built.backupId,
    confirmationToken: input.token ?? input.built.backupId,
    overwriteExisting: input.overwriteExisting ?? false,
    key: input.built.key,
    resume: input.resume ?? false,
    createProtectiveBackup: input.createProtectiveBackup
      ?? (async () => ({ backupId: 'bk-protective-test', status: 'complete' })),
  });
}

function identityDocumentCount(built: Awaited<ReturnType<typeof buildBackup>>): number {
  return built.documents.filter((document) => document.path.startsWith('employee_ids/')).length;
}

function restorableDocumentCount(built: Awaited<ReturnType<typeof buildBackup>>): number {
  return built.documents.length - identityDocumentCount(built);
}

describe('local restore: verification, safety and fidelity', () => {
  it('restores every document with IDs, Arabic text, timestamps and reservations intact', async () => {
    const built = await buildBackup();
    const target = new MemoryRestoreTarget();
    let writesAtProtectiveBackup = -1;

    const report = await restoreBackup({
      built,
      target,
      createProtectiveBackup: async () => {
        writesAtProtectiveBackup = target.writes;
        return { backupId: 'bk-protective-test', status: 'complete' };
      },
    });

    // Rule 2: the protective backup happened BEFORE any remote write.
    assert.equal(writesAtProtectiveBackup, 0);
    assert.equal(report.status, 'completed');
    // `employee_ids` is IDENTITY state: backed up, never restored.
    assert.equal(report.created, restorableDocumentCount(built));
    assert.equal(report.replaced, 0);
    assert.equal(report.unchanged, identityDocumentCount(built));
    assert.equal(report.failed, 0);
    assert.equal(report.conflicts, 0);
    assert.equal(target.documents.size, restorableDocumentCount(built));

    for (const document of built.documents) {
      if (document.path.startsWith('employee_ids/')) {
        continue;
      }
      const stored = target.documents.get(document.path);
      assert.ok(stored !== undefined, `${document.path} is missing`);
      assert.equal(stableJson(stored), stableJson(document.fields), `${document.path} differs`);
    }

    // A retained reservation with no profile is NOT re-created into live Firestore:
    // a stale reservation could claim an employee id a live profile now owns.
    const retained = [...target.documents.keys()].some((path) => path.startsWith('employee_ids/')
      && stableJson(target.documents.get(path)!).includes('BACKUP-EMP-RETIRED-01'));
    assert.equal(retained, false);
    assert.ok(
      report.warnings.some((warning) => warning.includes('employee_ids') && warning.includes('NOT restored')),
      'the report must say identity state was skipped',
    );

    // Arabic-Indic monthYear and the exact timestamp survive byte for byte.
    const legacy = target.documents.get('orders/bk-order-2');
    assert.deepEqual(legacy?.['monthYear'], { stringValue: '٠٧-٢٠٢٦' });
    assert.deepEqual(legacy?.['date'], { timestampValue: '2026-07-04T09:15:30.250Z' });

    // The auditable report exists outside the backup folder.
    const written = JSON.parse(await readFile(report.reportPath, 'utf8')) as {
      restoreId: string;
      created: number;
    };
    assert.equal(written.restoreId, report.restoreId);
    assert.equal(written.created, restorableDocumentCount(built));
  });

  it('is idempotent: a second run writes nothing', async () => {
    const built = await buildBackup();
    const target = new MemoryRestoreTarget();
    await restoreBackup({ built, target });
    const writesAfterFirst = target.writes;

    const second = await restoreBackup({ built, target });
    assert.equal(second.status, 'completed');
    assert.equal(second.created, 0);
    assert.equal(second.replaced, 0);
    assert.equal(second.unchanged, built.documents.length);
    assert.equal(target.writes, writesAfterFirst);
  });

  it('reports a differing document as a CONFLICT and does not overwrite without confirmation', async () => {
    const built = await buildBackup();
    const target = new MemoryRestoreTarget();
    const conflictingPath = 'medicines/bk-med-1';
    target.documents.set(conflictingPath, encodeFields({ name: 'نسخة أحدث', stock: 1, maxQuantity: 1 }));

    const report = await restoreBackup({ built, target, overwriteExisting: false });
    assert.equal(report.status, 'partial');
    assert.ok(report.conflicts >= 1);
    assert.ok(report.problems.some((problem) => problem.path === conflictingPath && problem.code === 'CONFLICT'));
    assert.deepEqual(target.documents.get(conflictingPath), encodeFields({ name: 'نسخة أحدث', stock: 1, maxQuantity: 1 }));
  });

  it('replaces a differing document only when overwrite is explicitly confirmed', async () => {
    const built = await buildBackup();
    const target = new MemoryRestoreTarget();
    const conflictingPath = 'medicines/bk-med-1';
    target.documents.set(conflictingPath, encodeFields({ name: 'نسخة أحدث', stock: 1, maxQuantity: 1 }));

    const report = await restoreBackup({ built, target, overwriteExisting: true });
    assert.equal(report.status, 'completed');
    assert.equal(report.replaced, 1);
    const expected = built.documents.find((document) => document.path === conflictingPath);
    assert.deepEqual(target.documents.get(conflictingPath), expected?.fields);
  });

  it('refuses to start when the protective backup fails', async () => {
    const built = await buildBackup();
    const target = new MemoryRestoreTarget();
    await assert.rejects(
      () => restoreBackup({
        built,
        target,
        createProtectiveBackup: async () => { throw new Error('disk full'); },
      }),
      (error: unknown) => error instanceof RestoreError && error.code === 'PROTECTIVE_BACKUP_FAILED',
    );
    assert.equal(target.writes, 0);
  });

  it('refuses an incomplete backup', async () => {
    const incomplete = await buildBackupWithInaccessibleCollection();
    const target = new MemoryRestoreTarget();
    await assert.rejects(
      () => restoreBackup({ built: incomplete, target }),
      (error: unknown) => error instanceof RestoreError && error.code === 'BACKUP_INCOMPLETE',
    );
    assert.equal(target.writes, 0);
  });

  it('requires the exact confirmation token before touching the database', async () => {
    const built = await buildBackup();
    const target = new MemoryRestoreTarget();
    await assert.rejects(
      () => restoreBackup({ built, target, token: 'bk-wrong-token' }),
      (error: unknown) => error instanceof RestoreError && error.code === 'RESTORE_CONFIRMATION_REQUIRED',
    );
    assert.equal(target.writes, 0);
  });

  it('refuses to continue an interrupted restore unless resuming is explicit', async () => {
    const built = await buildBackup();
    const target = new MemoryRestoreTarget();
    await mkdir(join(built.root, '.restore-state'), { recursive: true });
    await writeJsonFileAtomic(join(built.root, '.restore-state', `restore-${built.backupId}.json`), {
      version: 1,
      restoreId: 'rs-interrupted',
      backupId: built.backupId,
      startedAt: '2026-11-22T02:30:00.000Z',
      updatedAt: '2026-11-22T02:31:00.000Z',
      status: 'in-progress',
      completedCollections: ['users'],
    });

    await assert.rejects(
      () => restoreBackup({ built, target }),
      (error: unknown) => error instanceof RestoreError && error.code === 'INTERRUPTED_RESTORE_EXISTS',
    );
    assert.equal(target.writes, 0);

    const resumed = await restoreBackup({ built, target, resume: true });
    assert.equal(resumed.status, 'completed');
    assert.equal(target.documents.size, restorableDocumentCount(built));
  });

  it('records a per-document failure and still restores the rest', async () => {
    const built = await buildBackup();
    const target = new MemoryRestoreTarget();
    target.failPaths.add('orders/bk-order-1');

    const report = await restoreBackup({ built, target });
    assert.equal(report.status, 'partial');
    assert.equal(report.failed, 1);
    assert.ok(report.problems.some((problem) => problem.path === 'orders/bk-order-1'
      && problem.code === 'AUTHORIZATION_DENIED'));
    assert.equal(target.documents.has('orders/bk-order-1'), false);
    assert.equal(target.documents.has('orders/bk-order-2'), true);
  });

  it('falls back to individual writes when a batch commit fails', async () => {
    const built = await buildBackup();
    const target = new MemoryRestoreTarget();
    target.failNextBatch = true;

    const report = await restoreBackup({ built, target });
    assert.equal(report.failed, 0);
    assert.equal(target.documents.size, restorableDocumentCount(built));
  });

  it('does not touch the local operation journal', async () => {
    const built = await buildBackup();
    const journalDirectory = join(built.root, 'journal');
    await mkdir(journalDirectory, { recursive: true });
    const record = join(journalDirectory, `operation-${'d'.repeat(64)}.json`);
    await writeFile(record, '{"schemaVersion":1}');

    await restoreBackup({ built, target: new MemoryRestoreTarget() });

    assert.deepEqual(await readdir(journalDirectory), [basename(record)]);
    assert.equal(await readFile(record, 'utf8'), '{"schemaVersion":1}');
  });
});

/** Builds a backup whose `employee_ids` collection the rules denied. */
async function buildBackupWithInaccessibleCollection(): Promise<BuiltBackup> {
  const root = await temporaryDirectory();
  const documents = canonicalDocuments();
  const keyPath = join(root, 'keys', 'backup-key.json');
  const engine = new BackupEngine({
    snapshotSource: {
      readSnapshot: async (): Promise<SnapshotResult> => ({
        method: 'firestore-read-only-transaction',
        readTime: '2026-11-22T02:00:00.000Z',
        guarantee: 'consistent-snapshot',
        collections: BACKUP_COLLECTIONS.map((name) => ({
          name,
          status: name === 'employee_ids' ? 'inaccessible' as const : 'ok' as const,
          errorCode: name === 'employee_ids' ? 'PERMISSION_DENIED' : null,
          documents: name === 'employee_ids'
            ? []
            : documents.filter((document) => document.path.startsWith(`${name}/`)),
        })),
        note: 'denied collection fixture',
      }),
    },
    journalSource: new StaticJournal(),
    appVersion: '0.3.0-test',
    projectId: 'demo-drug-manager-stage3',
    databaseId: '(default)',
    now: () => new Date('2026-11-22T02:00:00.000Z'),
    randomBytes: (size) => Buffer.alloc(size, 9),
  });
  const result = await engine.createBackup({
    kind: 'manual',
    destinations: [{ id: 'primary', path: join(root, 'backups') }],
    keyFilePath: keyPath,
    authMetadataPath: null,
    retentionCount: 30,
  });
  const items = await listBackups([{ id: 'primary', path: join(root, 'backups') }]);
  const item = items.find((candidate) => candidate.manifest?.backupId === result.backupId);
  assert.ok(item !== undefined);
  const key = await loadOrCreateBackupKey(keyPath, {});
  const plan = buildRestorePlan(
    await (await import('../../electron/backup/backup-service')).verifyBackupFolder({
      folderPath: item.folderPath,
      key,
    }),
    'primary',
    item.folderPath,
  );
  assert.equal(plan.canRestore, false);
  return { root, folderPath: item.folderPath, backupId: result.backupId, key, documents: [] };
}
