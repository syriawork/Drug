/**
 * Phase 2 of the backup/restore qualification: verifies a RESTORED database.
 *
 * This suite never writes business data. It runs against emulators started with
 * `--import <export>`, i.e. against a database reconstructed from the export
 * phase produced, and it answers four questions:
 *
 *  1. Did every Auth account survive with its ORIGINAL uid? (A changed uid
 *     orphans orders, requests and stock movements.)
 *  2. Did every document survive with every field, including Arabic text,
 *     Arabic-Indic digits and exact timestamps?
 *  3. Do the cross-collection relationships still hold? A restore that keeps the
 *     counts but breaks `orders.requestId -> order_requests` would let a retried
 *     request create a second order.
 *  4. Is emulator-only state (`testClocks`) absent, so production is never
 *     handed test clocks?
 *
 * The expectation comes from `buildExpectedDocuments` - the same builder the
 * seed used - so this is a real round trip through the emulator's on-disk export
 * format, not a comparison against handwritten guesses.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  BACKUP_ACCOUNTS,
  BACKUP_COLLECTIONS,
  BACKUP_PASSWORD,
  buildExpectedDocuments,
  canonicalizeDocument,
  expectedCollectionCounts,
  inspectRestoredData,
  type BackupAccountKey,
  type RestoreDocument,
  type UidMap,
} from './dataset';
import { listCollectionDocuments } from './emulator-documents';
import {
  EmulatorHarness,
  probeEmulators,
  readEmulatorEnvironment,
  type ActorSession,
} from '../helpers/firestore-emulator-harness';

const ACCOUNT_KEYS: readonly BackupAccountKey[] = ['admin', 'assistant', 'employee', 'pending'];

function readSeedManifest(path: string): UidMap | null {
  if (path.length === 0) {
    return null;
  }
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<Record<BackupAccountKey, unknown>>;
  const uids: Partial<Record<BackupAccountKey, string>> = {};
  for (const key of ACCOUNT_KEYS) {
    const value = parsed[key];
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`the seed uid manifest has no usable uid for "${key}"`);
    }
    uids[key] = value;
  }
  return uids as UidMap;
}

describe('Firestore backup and restore on the REAL emulators', async () => {
  const environment = readEmulatorEnvironment();
  const availability = await probeEmulators(environment);

  if (!availability.available) {
    if (environment.requiresEmulator) {
      it('fails loudly because a live local emulator is required', () => {
        assert.fail(`the local Firebase emulators are required but unreachable: ${availability.detail}`);
      });
    } else {
      it('is skipped: no local emulator detected on this machine', (context) => {
        context.diagnostic(`emulators unreachable: ${availability.detail}`);
      });
    }
    return;
  }

  const harness = new EmulatorHarness(environment);
  const manifestPath = process.env['BACKUP_UID_MANIFEST'] ?? '';

  let seedUids: UidMap | null = null;
  let restoredUids: UidMap | null = null;
  let restoredDocuments: readonly RestoreDocument[] = [];
  let failure: string | null = null;

  try {
    seedUids = readSeedManifest(manifestPath);

    const sessions = new Map<BackupAccountKey, ActorSession>();
    for (const account of BACKUP_ACCOUNTS) {
      // Sign-in goes through the application's own auth layer, so this proves
      // the restored ACCOUNT is usable, not merely that a record exists.
      sessions.set(account.key, await harness.openSession(account.email, BACKUP_PASSWORD));
    }

    const uids: Record<BackupAccountKey, string> = {
      admin: sessions.get('admin')?.uid ?? '',
      assistant: sessions.get('assistant')?.uid ?? '',
      employee: sessions.get('employee')?.uid ?? '',
      pending: sessions.get('pending')?.uid ?? '',
    };
    restoredUids = uids;

    const documents: RestoreDocument[] = [];
    for (const collection of BACKUP_COLLECTIONS) {
      documents.push(...await listCollectionDocuments(harness, collection));
    }
    restoredDocuments = documents;
  } catch (error: unknown) {
    failure = error instanceof Error ? error.message : String(error);
  }

  if (failure !== null) {
    it('fails loudly because the restored database could not be read', () => {
      assert.fail(failure);
    });
    return;
  }

  const uids = restoredUids as UidMap;
  const expected = buildExpectedDocuments(uids);

  it('restores every account with the same auth uid it had before the backup', () => {
    assert.notEqual(seedUids, null, `BACKUP_UID_MANIFEST was not set (${manifestPath})`);
    const expectedUids = seedUids as UidMap;
    assert.deepEqual({ ...uids }, { ...expectedUids });
  });

  it('restores every document of every business collection', () => {
    const report = inspectRestoredData(restoredDocuments);
    assert.deepEqual(
      { ...report.collectionCounts },
      { ...expectedCollectionCounts() },
      'restored collection counts differ from the seeded dataset',
    );
    assert.equal(restoredDocuments.length, expected.length);
  });

  it('restores every field value, including Arabic text and exact timestamps', () => {
    const actual = new Map<string, unknown>();
    for (const document of restoredDocuments) {
      actual.set(document.path, canonicalizeDocument(document.data));
    }
    const wanted = new Map<string, unknown>();
    for (const document of expected) {
      wanted.set(document.path, canonicalizeDocument(document.data));
    }

    const missing = Array.from(wanted.keys()).filter((path) => !actual.has(path)).sort();
    const unexpected = Array.from(actual.keys()).filter((path) => !wanted.has(path)).sort();
    const changed = Array.from(wanted.keys())
      .filter((path) => actual.has(path))
      .filter((path) => JSON.stringify(actual.get(path)) !== JSON.stringify(wanted.get(path)))
      .sort();

    assert.deepEqual(missing, [], 'documents missing after the restore');
    assert.deepEqual(unexpected, [], 'documents present after the restore that were never backed up');
    assert.deepEqual(changed, [], 'documents whose stored value changed during backup/restore');
  });

  it('keeps the legacy Arabic-Indic monthYear byte-for-byte', () => {
    const order = restoredDocuments.find((document) => document.path === 'orders/bk-order-2');
    assert.ok(order !== undefined, 'orders/bk-order-2 was not restored');
    assert.equal(order.data['monthYear'], '٠٧-٢٠٢٦');
  });

  it('keeps every cross-collection relationship intact', () => {
    const report = inspectRestoredData(restoredDocuments);
    assert.deepEqual(report.problems, [], 'the restored database has broken relationships');
  });

  it('does not restore emulator-only state into the database', async () => {
    const clocks = await listCollectionDocuments(harness, 'testClocks');
    assert.deepEqual(clocks.map((document) => document.path), []);
  });
});
