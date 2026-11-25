/**
 * Local backup engine tests (Phase 6).
 *
 * These are NOT emulator tests and do not claim to be: they exercise the real
 * filesystem, the real AES-256-GCM envelope, the real manifest, the real
 * retention policy and the real verification with an in-memory snapshot source.
 * The Firestore transport itself is covered by the emulator suite.
 *
 * Every test writes into a fresh OS temporary directory and removes nothing that
 * it did not create.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { encodeFields } from '../../electron/services/firestore-codec';
import {
  BACKUP_COLLECTIONS,
  type BackupDocument,
  type BackupJournalData,
} from '../../electron/backup/backup-format';
import { loadOrCreateBackupKey, BackupCryptoError } from '../../electron/backup/backup-crypto';
import { sha256Hex } from '../../electron/backup/backup-format';
import {
  BackupEngine,
  listBackups,
  verifyBackupFolder,
  type BackupDestination,
} from '../../electron/backup/backup-service';
import { BackupFacade, BackupFacadeError } from '../../electron/backup/backup-facade';
import { OperationJournalSource } from '../../electron/backup/operation-journal-backup';
import { requireBackupAdministrator, BackupAuthorizationError } from '../../electron/backup/backup-authorization';
import { inspectDestination, writeBackupFolder } from '../../electron/backup/backup-files';
import { MaintenanceLock } from '../../electron/backup/maintenance-lock';
import type {
  BackupSnapshotSource,
  SnapshotCollection,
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

const temporaryRoots: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dm-local-backup-'));
  temporaryRoots.push(directory);
  return directory;
}

after(async () => {
  // The OS temp directory is disposable, and these paths are unique per run.
  // Nothing outside them is touched.
  for (const directory of temporaryRoots) {
    await import('node:fs/promises').then(({ rm }) => rm(directory, { recursive: true, force: true }));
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

class MemorySnapshotSource implements BackupSnapshotSource {
  private readonly collections: readonly SnapshotCollection[];

  public constructor(collections?: readonly SnapshotCollection[]) {
    this.collections = collections ?? BACKUP_COLLECTIONS.map((name) => ({
      name,
      status: 'ok' as const,
      errorCode: null,
      documents: canonicalDocuments().filter((document) => document.path.startsWith(`${name}/`)),
    }));
  }

  public async readSnapshot(): Promise<SnapshotResult> {
    return {
      method: 'firestore-read-only-transaction',
      readTime: '2026-11-22T02:00:00.000Z',
      guarantee: 'consistent-snapshot',
      collections: this.collections,
      note: 'unit-test snapshot',
    };
  }
}

class MemoryJournalSource implements JournalSource {
  public constructor(private readonly data: BackupJournalData | null = null) {}

  public async readJournal(): Promise<JournalBackupResult> {
    const journalBytes = Buffer.from('journal-1\n');
    const data = this.data ?? {
      status: 'included' as const,
      files: [{
        name: `operation-${'a'.repeat(64)}.json`,
        bytes: journalBytes.length,
        sha256: sha256Hex(journalBytes),
        content: journalBytes.toString('base64'),
      }],
      note: 'test journal',
    };
    return {
      data,
      statusCounts: {
        prepared: 0,
        submission_unknown: 0,
        confirmed: 1,
        definitively_rejected: 0,
        identity_conflict: 0,
        corrupt: 0,
      },
    };
  }
}

function deterministicRandom(): (size: number) => Buffer {
  let counter = 0;
  return (size: number) => {
    counter += 1;
    return Buffer.alloc(size, counter % 251);
  };
}

function engineWith(options: {
  readonly snapshotSource?: BackupSnapshotSource;
  readonly journalSource?: JournalSource;
  readonly now?: () => Date;
  readonly randomBytes?: (size: number) => Buffer;
} = {}): BackupEngine {
  const now = options.now ?? (() => new Date('2026-11-22T02:00:00.000Z'));
  return new BackupEngine({
    snapshotSource: options.snapshotSource ?? new MemorySnapshotSource(),
    journalSource: options.journalSource ?? new MemoryJournalSource(),
    appVersion: '0.3.0-test',
    projectId: 'demo-drug-manager-stage3',
    databaseId: '(default)',
    now,
    randomBytes: options.randomBytes ?? deterministicRandom(),
  });
}

async function createBackup(input: {
  readonly root: string;
  readonly kind?: 'manual' | 'automatic' | 'protective';
  readonly destinations?: readonly BackupDestination[];
  readonly snapshotSource?: BackupSnapshotSource;
  readonly journalSource?: JournalSource;
  readonly now?: () => Date;
  readonly retentionCount?: number;
  readonly authMetadataPath?: string | null;
  readonly randomBytes?: (size: number) => Buffer;
}) {
  const keyPath = join(input.root, 'keys', 'backup-key.json');
  const engine = engineWith({
    ...(input.snapshotSource === undefined ? {} : { snapshotSource: input.snapshotSource }),
    ...(input.journalSource === undefined ? {} : { journalSource: input.journalSource }),
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.randomBytes === undefined ? {} : { randomBytes: input.randomBytes }),
  });
  const result = await engine.createBackup({
    kind: input.kind ?? 'manual',
    destinations: input.destinations ?? [{ id: 'primary', path: join(input.root, 'backups') }],
    keyFilePath: keyPath,
    authMetadataPath: input.authMetadataPath ?? null,
    retentionCount: input.retentionCount ?? 30,
  });
  return { result, keyPath };
}

describe('local backup: encryption, manifest and verification', () => {
  it('writes an encrypted, checksummed backup that verifies and preserves raw field types', async () => {
    const root = await temporaryDirectory();
    const { result, keyPath } = await createBackup({ root });
    assert.equal(result.status, 'complete');
    assert.equal(result.destinations[0]?.status, 'written');

    const folder = result.destinations[0]?.folderPath;
    assert.ok(folder);
    const files = await readdir(folder);
    assert.deepEqual(files.sort(), ['firestore.enc', 'manifest.json']);

    // The payload is genuinely encrypted: Arabic business strings must not appear
    // in the ciphertext or in the manifest.
    const encrypted = await readFile(join(folder, 'firestore.enc'));
    const manifestText = await readFile(join(folder, 'manifest.json'), 'utf8');
    assert.equal(encrypted.includes(Buffer.from('باراسيتامول', 'utf8')), false);
    assert.equal(manifestText.includes('باراسيتامول'), false);
    assert.equal(manifestText.includes('BACKUP-EMP-RETIRED-01'), false);

    const key = await loadOrCreateBackupKey(keyPath, {});
    const verification = await verifyBackupFolder({ folderPath: folder, key });
    assert.deepEqual(verification.problems, []);
    assert.deepEqual(verification.integrityProblems, []);
    assert.equal(verification.complete, true);
    assert.equal(verification.summary.totalDocuments, 20);
    assert.equal(verification.summary.documentCounts['employee_ids'], 5);
    assert.equal(verification.summary.consistency.guarantee, 'consistent-snapshot');
    assert.equal(verification.summary.journalFileCount, 1);

    // Raw wire values survive: the reservation and Arabic monthYear are present.
    const orders = verification.payload.collections.find((collection) => collection.name === 'orders');
    const legacy = orders?.documents.find((document) => document.path === 'orders/bk-order-2');
    assert.deepEqual(legacy?.fields['monthYear'], { stringValue: '٠٧-٢٠٢٦' });
    assert.deepEqual(legacy?.fields['date'], { timestampValue: '2026-07-04T09:15:30.250Z' });
  });

  it('refuses to verify with the wrong key', async () => {
    const root = await temporaryDirectory();
    const { result } = await createBackup({ root });
    const folder = result.destinations[0]?.folderPath;
    assert.ok(folder);

    const otherKey = await loadOrCreateBackupKey(join(root, 'other-key', 'key.json'), {});
    await assert.rejects(
      () => verifyBackupFolder({ folderPath: folder, key: otherKey }),
      (error: unknown) => error instanceof BackupCryptoError && error.code === 'WRONG_KEY_OR_TAMPERED',
    );
  });

  it('detects a modified ciphertext instead of trusting the manifest', async () => {
    const root = await temporaryDirectory();
    const { result, keyPath } = await createBackup({ root });
    const folder = result.destinations[0]?.folderPath;
    assert.ok(folder);
    const payloadPath = join(folder, 'firestore.enc');
    const bytes = await readFile(payloadPath);
    bytes[bytes.length - 5] = bytes[bytes.length - 5]! ^ 0xff;
    await writeFile(payloadPath, bytes);

    const key = await loadOrCreateBackupKey(keyPath, {});
    await assert.rejects(
      () => verifyBackupFolder({ folderPath: folder, key }),
      (error: unknown) => error instanceof Error && /SHA-256/u.test(error.message),
    );
  });

  it('records an unreadable collection as INCOMPLETE and does not claim a complete backup', async () => {
    const root = await temporaryDirectory();
    const documents = canonicalDocuments();
    const snapshot = new MemorySnapshotSource(BACKUP_COLLECTIONS.map((name) => ({
      name,
      status: name === 'employee_ids' ? 'inaccessible' as const : 'ok' as const,
      errorCode: name === 'employee_ids' ? 'PERMISSION_DENIED' : null,
      documents: name === 'employee_ids'
        ? []
        : documents.filter((document) => document.path.startsWith(`${name}/`)),
    })));

    const { result, keyPath } = await createBackup({ root, snapshotSource: snapshot });
    assert.equal(result.status, 'incomplete');
    assert.ok(result.warnings.some((warning) => warning.includes('employee_ids')));

    const folder = result.destinations[0]?.folderPath;
    assert.ok(folder);
    const key = await loadOrCreateBackupKey(keyPath, {});
    const verification = await verifyBackupFolder({ folderPath: folder, key });
    assert.equal(verification.manifest.status, 'incomplete');
    assert.ok(verification.warnings.some((warning) => warning.includes('INCOMPLETE')));
    assert.equal(verification.complete, false);
  });

  it('reports a missing settings document through the business-integrity checker', async () => {
    const root = await temporaryDirectory();
    const documents = canonicalDocuments()
      .filter((document) => document.path !== 'settings/app');
    const snapshot = new MemorySnapshotSource(BACKUP_COLLECTIONS.map((name) => ({
      name,
      status: 'ok' as const,
      errorCode: null,
      documents: documents.filter((document) => document.path.startsWith(`${name}/`)),
    })));
    const { result } = await createBackup({ root, snapshotSource: snapshot });
    const folder = result.destinations[0]?.folderPath;
    assert.ok(folder);
    const key = await loadOrCreateBackupKey(join(root, 'keys', 'backup-key.json'), {});
    const verification = await verifyBackupFolder({ folderPath: folder, key });
    assert.ok(verification.integrityProblems.some((problem) => problem.includes('settings/app is missing')));
  });

  it('reports an unavailable second destination without failing the primary backup', async () => {
    const root = await temporaryDirectory();
    const { result } = await createBackup({
      root,
      destinations: [
        { id: 'primary', path: join(root, 'backups') },
        { id: 'secondary', path: join(root, 'not-mounted', 'drive') },
      ],
    });
    assert.equal(result.status, 'complete');
    const secondary = result.destinations.find((destination) => destination.id === 'secondary');
    assert.equal(secondary?.status, 'unavailable');
    assert.ok(secondary?.detail.includes('does not exist'));
  });

  it('never publishes the same backup folder twice', async () => {
    const root = await temporaryDirectory();
    const destination = join(root, 'backups');
    const folderName = '2026-11-22T02-00-00-000Z_bk-0123456789ab';
    await (await import('node:fs/promises')).mkdir(destination, { recursive: true });
    await writeBackupFolder({
      destinationPath: destination,
      folderName,
      files: [{ name: 'firestore.enc', bytes: Buffer.from('one') }],
      manifest: Buffer.from('{}'),
    });
    await assert.rejects(
      () => writeBackupFolder({
        destinationPath: destination,
        folderName,
        files: [{ name: 'firestore.enc', bytes: Buffer.from('two') }],
        manifest: Buffer.from('{}'),
      }),
      (error: unknown) => error instanceof Error && /already exists/u.test(error.message),
    );
  });

  it('ignores an interrupted temporary backup folder', async () => {
    const root = await temporaryDirectory();
    const destination = join(root, 'backups');
    await (await import('node:fs/promises')).mkdir(
      join(destination, '.2026-11-22T02-00-00-000Z_bk-0123456789ab.tmp-deadbeef'),
      { recursive: true },
    );
    assert.deepEqual(await listBackups([{ id: 'primary', path: destination }]), []);
  });

  it('keeps a protective backup and incomplete backups while applying retention', async () => {
    const root = await temporaryDirectory();
    const keyPath = join(root, 'keys', 'backup-key.json');
    const destinations: readonly BackupDestination[] = [{ id: 'primary', path: join(root, 'backups') }];
    let tick = 0;
    const now = (): Date => new Date(Date.parse('2026-01-01T00:00:00.000Z') + tick++ * 60_000);
    const randomBytes = deterministicRandom();

    // 1 protective + 32 manual backups, retention 30: exactly the newest 30
    // complete non-protective backups survive, and the protective one is kept.
    await createBackup({ root, kind: 'protective', now, retentionCount: 30, randomBytes });
    for (let index = 0; index < 32; index += 1) {
      await createBackup({ root, now, retentionCount: 30, randomBytes });
    }

    const items = await listBackups(destinations);
    assert.equal(items.length, 31);
    const protective = items.filter((item) => item.manifest?.kind === 'protective');
    assert.equal(protective.length, 1);
    const complete = items.filter((item) => item.manifest?.status === 'complete' && item.manifest.kind !== 'protective');
    assert.equal(complete.length, 30);

    // The oldest two complete non-protective backups were removed; the protective
    // one survives even though it is the oldest folder overall.
    const key = await loadOrCreateBackupKey(keyPath, {});
    const verification = await verifyBackupFolder({ folderPath: protective[0]!.folderPath, key });
    assert.deepEqual(verification.problems, []);
  });

  it('rejects an unsanitised Auth export instead of storing password hashes', async () => {
    const root = await temporaryDirectory();
    const unsafe = join(root, 'auth-export.json');
    await writeFile(unsafe, JSON.stringify({
      users: [{ localId: UIDS.admin, email: 'admin@example.test', passwordHash: 'hash', salt: 'salt' }],
    }));
    await assert.rejects(
      () => createBackup({ root, authMetadataPath: unsafe }),
      (error: unknown) => error instanceof Error && /credential field/u.test(error.message),
    );
  });

  it('stores a sanitised Auth export as a separate encrypted artefact', async () => {
    const root = await temporaryDirectory();
    const safe = join(root, 'auth-metadata.json');
    await writeFile(safe, JSON.stringify({
      exportedAt: '2026-11-22T01:00:00.000Z',
      accounts: [{
        uid: UIDS.admin,
        email: 'admin@example.test',
        emailVerified: true,
        disabled: false,
        displayName: 'مدير النظام',
        providerIds: ['password'],
        createdAt: '2026-01-01T00:00:00.000Z',
        lastLoginAt: null,
      }],
    }));
    const { result } = await createBackup({ root, authMetadataPath: safe });
    const folder = result.destinations[0]?.folderPath;
    assert.ok(folder);
    assert.equal(result.manifest.auth.status, 'included');
    const files = await readdir(folder);
    assert.ok(files.includes('auth-metadata.enc'));
    const bytes = await readFile(join(folder, 'auth-metadata.enc'));
    assert.equal(bytes.includes(Buffer.from('admin@example.test', 'utf8')), false);

    const key = await loadOrCreateBackupKey(join(root, 'keys', 'backup-key.json'), {});
    const verification = await verifyBackupFolder({ folderPath: folder, key });
    assert.equal(verification.summary.authAccountCount, 1);
  });

  it('copies the real local operation journal without modifying it', async () => {
    const root = await temporaryDirectory();
    const journalDirectory = join(root, 'journal');
    await (await import('node:fs/promises')).mkdir(journalDirectory, { recursive: true });
    const recordName = `operation-${'c'.repeat(64)}.json`;
    const recordText = JSON.stringify({
      schemaVersion: 1,
      lifecycle: { status: 'confirmed' },
    });
    await writeFile(join(journalDirectory, recordName), recordText);
    await writeFile(join(journalDirectory, 'operation-inflight.tmp'), 'not-evidence');

    const source = new OperationJournalSource(journalDirectory);
    const { result } = await createBackup({ root, journalSource: source });
    assert.equal(result.manifest.journal.status, 'included');
    assert.equal(result.manifest.journal.fileCount, 1);

    const folder = result.destinations[0]?.folderPath;
    assert.ok(folder);
    const key = await loadOrCreateBackupKey(join(root, 'keys', 'backup-key.json'), {});
    const verification = await verifyBackupFolder({ folderPath: folder, key });
    const files = verification.payload.journal.files;
    assert.equal(files.length, 1);
    assert.equal(Buffer.from(files[0]!.content, 'base64').toString('utf8'), recordText);
    assert.equal(await readFile(join(journalDirectory, recordName), 'utf8'), recordText);
    assert.equal(await readFile(join(journalDirectory, 'operation-inflight.tmp'), 'utf8'), 'not-evidence');
  });
});

describe('local backup: authorization and destination diagnostics', () => {
  it('allows only an approved administrator', async () => {
    const session = (authenticated: boolean, uid: string | null) => ({
      getSafeState: () => ({ authenticated, uid }),
    });
    const profiles = {
      getUser: async (uid: string) => {
        if (uid === 'admin') {
          return { role: 'admin' as const, status: 'approved' as const, name: 'مدير' };
        }
        if (uid === 'assistant') {
          return { role: 'assistant' as const, status: 'approved' as const, name: 'مساعد' };
        }
        if (uid === 'pending') {
          return { role: 'admin' as const, status: 'pending' as const, name: 'معلق' };
        }
        return null;
      },
    };

    assert.deepEqual(
      await requireBackupAdministrator(session(true, 'admin'), profiles),
      { uid: 'admin', name: 'مدير' },
    );
    for (const uid of ['assistant', 'pending', 'unknown']) {
      await assert.rejects(
        () => requireBackupAdministrator(session(true, uid), profiles),
        (error: unknown) => error instanceof BackupAuthorizationError && error.code !== 'NOT_AUTHENTICATED',
      );
    }
    await assert.rejects(
      () => requireBackupAdministrator(session(false, null), profiles),
      (error: unknown) => error instanceof BackupAuthorizationError && error.code === 'NOT_AUTHENTICATED',
    );
    await assert.rejects(
      () => requireBackupAdministrator(session(true, 'admin'), {
        getUser: async () => { throw new Error('offline'); },
      }),
      (error: unknown) => error instanceof BackupAuthorizationError && error.code === 'PROFILE_UNAVAILABLE',
    );
  });

  it('refuses a backup from the facade when the caller is not an administrator', async () => {
    const root = await temporaryDirectory();
    const facade = new BackupFacade({
      settingsPath: join(root, 'settings.json'),
      workDirectory: join(root, 'work'),
      defaultPrimaryPath: join(root, 'backups'),
      defaultKeyFilePath: join(root, 'keys', 'key.json'),
      journalDirectory: join(root, 'journal'),
      appVersion: '0.3.0-test',
      projectId: 'demo',
      databaseId: '(default)',
      snapshotSource: new MemorySnapshotSource(),
      restoreTarget: {
        readDocument: async () => null,
        readCollection: async () => [],
        writeDocuments: async () => undefined,
      },
      session: { getSafeState: () => ({ authenticated: true, uid: 'assistant' }) },
      profiles: {
        getUser: async () => ({ role: 'assistant', status: 'approved' }),
      },
      maintenance: new MaintenanceLock(),
    });

    await assert.rejects(
      () => facade.runManualBackup(),
      (error: unknown) => error instanceof BackupFacadeError && error.kind === 'AUTHORIZATION_DENIED',
    );
    await     await assert.rejects(
      () => facade.getStatus(),
      (error: unknown) => error instanceof BackupFacadeError && error.kind === 'AUTHORIZATION_DENIED',
    );
  });

  it('diagnoses a missing destination without throwing', async () => {
    const root = await temporaryDirectory();
    const inspection = await inspectDestination(join(root, 'e-drive-not-connected'));
    assert.equal(inspection.state, 'missing');
    assert.ok(inspection.detail.includes('does not exist'));
  });
});
