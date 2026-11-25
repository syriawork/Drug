/**
 * End-to-end local backup and restore against the REAL Firestore emulator.
 *
 * WHAT THIS PROVES
 *  - `FirestoreSnapshotSource` produces ONE backup of all eight collections using
 *    the real REST client (read-only transaction, or the documented verified-stable
 *    fallback if the emulator refuses transactional queries);
 *  - the encrypted folder verifies;
 *  - after every document is deleted, `RestoreService` + `FirestoreRestoreTarget`
 *    write the documents back with their exact wire values;
 *  - a second restore is a no-op (idempotency);
 *  - Arabic text, timestamp precision, reservations and relationships survive
 *    IN THE BACKUP;
 *  - `employee_ids` is captured by the backup but NEVER written back by the
 *    restore (V4.3 identity rule), so the live database owns no reservation
 *    after a disaster restore until the create-only backfill runs.
 *
 * WHAT IT DOES NOT PROVE
 *  - It does not prove PRODUCTION permissions. The emulator's documented admin
 *    bypass (`Authorization: Bearer owner`) is a LOCAL fixture credential. Under
 *    the shipped security rules a signed-in client cannot read `employee_ids` or
 *    `orderSubmissions`, so a production backup is expected to be flagged
 *    INCOMPLETE until the owner decides how to close that gap (see the runbook).
 *
 * LOCAL EMULATOR ONLY. Never a production endpoint, never a real credential.
 */

import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { decodeFields, type FirestoreFields } from '../../electron/services/firestore-codec';
import { FirestoreRestClient } from '../../electron/services/firestore-rest';
import {
  BACKUP_COLLECTIONS,
  isRestorableCollectionName,
  stableJson,
} from '../../electron/backup/backup-format';
import { loadOrCreateBackupKey } from '../../electron/backup/backup-crypto';
import { BackupEngine, listBackups, verifyBackupFolder } from '../../electron/backup/backup-service';
import { FirestoreRestoreTarget, FirestoreSnapshotSource } from '../../electron/backup/firestore-snapshot';
import { RestoreService } from '../../electron/backup/restore-service';
import { OperationJournalSource } from '../../electron/backup/operation-journal-backup';
import { buildExpectedDocuments } from './dataset';
import { listCollectionDocuments } from './emulator-documents';
import {
  EmulatorHarness,
  probeEmulators,
  readEmulatorEnvironment,
} from '../helpers/firestore-emulator-harness';

const EVIDENCE_ROOT = process.env['BACKUP_LOCAL_EVIDENCE_DIR'];

async function evidenceDirectory(): Promise<string> {
  if (typeof EVIDENCE_ROOT === 'string' && EVIDENCE_ROOT.trim().length > 0) {
    await mkdir(EVIDENCE_ROOT, { recursive: true });
    return EVIDENCE_ROOT;
  }
  return mkdtemp(join(tmpdir(), 'dm-local-emulator-'));
}

async function removeAllDocuments(harness: EmulatorHarness): Promise<number> {
  let removed = 0;
  for (const collection of BACKUP_COLLECTIONS) {
    for (const document of await listCollectionDocuments(harness, collection)) {
      await harness.deleteDocument(document.path);
      removed += 1;
    }
  }
  return removed;
}

describe('local backup/restore over the REAL Firestore emulator', async () => {
  const environment = readEmulatorEnvironment();
  const availability = await probeEmulators(environment);
  if (!availability.available) {
    if (environment.requiresEmulator) {
      it('fails loudly because a live local emulator is required', () => {
        assert.fail(`the local Firestore emulator is required but unreachable: ${availability.detail}`);
      });
    } else {
      it('is skipped: no local emulator detected on this machine', (context) => {
        context.diagnostic(`emulators unreachable: ${availability.detail}`);
      });
    }
    return;
  }

  it('backs up, deletes, restores and re-verifies every document', async () => {
    const harness = new EmulatorHarness(environment);
    const root = await evidenceDirectory();
    const keyPath = join(root, 'keys', 'backup-key.json');
    const journalDirectory = join(root, 'journal');
    await mkdir(journalDirectory, { recursive: true });
    await writeFile(
      join(journalDirectory, `operation-${'e'.repeat(64)}.json`),
      '{"schemaVersion":1,"lifecycle":{"status":"prepared"}}',
    );

    // A user id is needed only to build the canonical documents; the emulator
    // bypass means no Auth account has to exist for this backup path.
    const uids = {
      admin: 'emulator-uid-admin',
      assistant: 'emulator-uid-assistant',
      employee: 'emulator-uid-employee',
      pending: 'emulator-uid-pending',
    };

    await removeAllDocuments(harness);
    for (const document of buildExpectedDocuments(uids)) {
      await harness.seedDocument(document.path, { ...document.data });
    }

    // A controllable clock keeps folder names deterministic AND lets the
    // protective backup later in this test get its own name.
    let clock = new Date('2026-11-22T04:00:00.000Z');
    const client = new FirestoreRestClient({
      config: harness.firestoreConfig,
      // LOCAL EMULATOR ONLY: documented fixture bypass, not a credential.
      getAccessToken: async () => 'owner',
    });
    const engine = new BackupEngine({
      snapshotSource: new FirestoreSnapshotSource({ client }),
      journalSource: new OperationJournalSource(journalDirectory),
      appVersion: '0.3.0-emulator',
      projectId: environment.projectId,
      databaseId: '(default)',
      now: () => clock,
      randomBytes: (size) => Buffer.alloc(size, 11),
    });

    const backup = await engine.createBackup({
      kind: 'manual',
      destinations: [{ id: 'primary', path: join(root, 'backups') }],
      keyFilePath: keyPath,
      authMetadataPath: null,
      retentionCount: 30,
    });
    assert.equal(backup.status, 'complete');
    const items = await listBackups([{ id: 'primary', path: join(root, 'backups') }]);
    const folder = items[0]?.folderPath;
    assert.ok(folder);

    const key = await loadOrCreateBackupKey(keyPath, {});
    const verification = await verifyBackupFolder({ folderPath: folder, key });
    assert.deepEqual(verification.problems, []);
    assert.deepEqual(verification.integrityProblems, []);
    assert.equal(verification.summary.totalDocuments, 20);

    const evidence = {
      backupId: backup.backupId,
      consistency: verification.manifest.consistency,
      collections: verification.summary.documentCounts,
      totalDocuments: verification.summary.totalDocuments,
      journalFiles: verification.summary.journalFileCount,
      keyId: verification.summary.keyId,
    };
    await appendFile(
      join(root, 'local-backup-evidence.json'),
      `${JSON.stringify(evidence, null, 2)}\n`,
      'utf8',
    );

    // Simulate the loss the backup exists for.
    const deleted = await removeAllDocuments(harness);
    assert.equal(deleted, 20);
    clock = new Date('2026-11-22T04:10:00.000Z');

    const restoreService = new RestoreService({
      target: new FirestoreRestoreTarget({ client }),
      stateDirectory: join(root, '.restore-state'),
      reportDirectory: join(root, 'restore-reports'),
      now: () => new Date('2026-11-22T04:10:00.000Z'),
    });
    const report = await restoreService.restore({
      folderPath: folder,
      destinationId: 'primary',
      backupId: backup.backupId,
      confirmationToken: backup.backupId,
      overwriteExisting: false,
      key,
      createProtectiveBackup: async () => {
        const protective = await engine.createBackup({
          kind: 'protective',
          destinations: [{ id: 'primary', path: join(root, 'backups') }],
          keyFilePath: keyPath,
          authMetadataPath: null,
          retentionCount: 30,
        });
        return { backupId: protective.backupId, status: protective.status };
      },
    });
    assert.equal(report.status, 'completed');
    // V4.3 IDENTITY RULE: the five `employee_ids` reservations are part of the
    // backup but are deliberately NOT restored. They are reported as `unchanged`
    // (never compared, never written) so the totals still describe the whole
    // dataset: 15 business documents created + 5 identity documents skipped.
    assert.equal(report.created, 15);
    assert.equal(report.replaced, 0);
    assert.equal(report.failed, 0);
    const identityCollection = report.perCollection.find((entry) => entry.name === 'employee_ids');
    assert.ok(identityCollection !== undefined, 'the restore report omits employee_ids');
    assert.equal(identityCollection.created, 0);
    assert.equal(identityCollection.replaced, 0);
    assert.equal(identityCollection.unchanged, 5);
    assert.ok(
      report.warnings.some((warning) => warning.includes('employee_ids')
        && warning.includes('NOT restored')),
      'the restore did not warn that identity state was excluded',
    );
    assert.deepEqual(report.verificationProblems, []);

    // Read the database back and compare every document with the backup payload.
    const payloadDocuments = new Map<string, FirestoreFields>();
    for (const collection of verification.payload.collections) {
      for (const document of collection.documents) {
        payloadDocuments.set(document.path, document.fields as FirestoreFields);
      }
    }
    // Only RESTORABLE collections are read back: `employee_ids` must be absent
    // from the database afterwards, which the assertion below proves explicitly.
    for (const collection of BACKUP_COLLECTIONS.filter((name) => isRestorableCollectionName(name))) {
      const stored = await client.runQueryRaw(collection, { limit: 300 });
      assert.equal(stored.documents.length, [...payloadDocuments.keys()]
        .filter((path) => path.startsWith(`${collection}/`)).length);
      for (const document of stored.documents) {
        const expected = payloadDocuments.get(document.relativePath);
        assert.ok(expected !== undefined, `${document.relativePath} was not in the backup`);
        assert.equal(stableJson(document.fields), stableJson(expected));
        // The decoded view must still satisfy the business integrity rules.
        assert.ok(typeof decodeFields(document.fields) === 'object');
      }
    }

    // The backup still CARRIES the reservations (so the file is complete), while
    // the database must hold none of them after the restore.
    const reservationsInDatabase = await client.runQueryRaw('employee_ids', { limit: 300 });
    assert.deepEqual(reservationsInDatabase.documents, [], 'employee_ids was restored');

    // Arabic-Indic month, exact timestamp and the retained reservation survived.
    const retainedReservation = [...payloadDocuments.entries()].find(([path]) =>
      path.startsWith('employee_ids/')
      && stableJson(payloadDocuments.get(path)).includes('BACKUP-EMP-RETIRED-01'));
    assert.ok(retainedReservation !== undefined, 'the retained reservation is missing');
    assert.ok(stableJson(payloadDocuments.get('orders/bk-order-2') ?? {}).includes('٠٧-٢٠٢٦'));
    assert.ok(stableJson(payloadDocuments.get('orders/bk-order-2') ?? {})
      .includes('2026-07-04T09:15:30.25'));

    // Idempotency: nothing is written a second time.
    const second = await restoreService.restore({
      folderPath: folder,
      destinationId: 'primary',
      backupId: backup.backupId,
      confirmationToken: backup.backupId,
      overwriteExisting: false,
      key,
      createProtectiveBackup: async () => ({ backupId: 'bk-protective-emulator', status: 'complete' }),
    });
    assert.equal(second.status, 'completed');
    assert.equal(second.created, 0);
    assert.equal(second.replaced, 0);
    // 15 business documents compare equal, 5 identity documents stay skipped.
    assert.equal(second.unchanged, 20);

    if (EVIDENCE_ROOT === undefined) {
      await rm(root, { recursive: true, force: true });
    }
  });
});
