/**
 * Phase 1 of the backup/restore qualification: writes the canonical dataset.
 *
 * This file is NOT a test. It runs inside `firebase emulators:exec`, and the
 * runner exports the emulators when this process exits, which is what produces
 * the backup being tested. Keeping the seed separate from the export is what
 * makes the export a real emulator export rather than a copy the test made.
 *
 * The auth UID manifest it writes is the only artefact the restore phase trusts
 * from phase 1: after the import the restore must show the SAME uids, because a
 * changed uid orphans every `orders.userId`, `order_requests.uid` and
 * `stock_logs.uid` that references it.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  BACKUP_ACCOUNTS,
  BACKUP_COLLECTIONS,
  BACKUP_PASSWORD,
  buildExpectedDocuments,
  type BackupAccountKey,
} from './dataset';
import { listCollectionDocuments } from './emulator-documents';
import {
  EmulatorHarness,
  probeEmulators,
  readEmulatorEnvironment,
} from '../helpers/firestore-emulator-harness';

async function removeExistingDocuments(harness: EmulatorHarness): Promise<number> {
  let removed = 0;
  for (const collection of BACKUP_COLLECTIONS) {
    for (const document of await listCollectionDocuments(harness, collection)) {
      await harness.deleteDocument(document.path);
      removed += 1;
    }
  }
  return removed;
}

async function main(): Promise<void> {
  const environment = readEmulatorEnvironment();
  const availability = await probeEmulators(environment);
  if (!availability.available) {
    throw new Error(`the local emulators are unreachable: ${availability.detail}`);
  }

  const harness = new EmulatorHarness(environment);

  const uids: Record<BackupAccountKey, string> = {
    admin: '',
    assistant: '',
    employee: '',
    pending: '',
  };
  for (const account of BACKUP_ACCOUNTS) {
    uids[account.key] = await harness.ensureAuthUser(account.email, BACKUP_PASSWORD);
  }

  const removed = await removeExistingDocuments(harness);

  const documents = buildExpectedDocuments(uids);
  for (const document of documents) {
    await harness.seedDocument(document.path, { ...document.data });
  }

  const manifestPath = process.env['BACKUP_UID_MANIFEST'] ?? '';
  if (manifestPath.length > 0) {
    await mkdir(dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, `${JSON.stringify(uids, null, 2)}\n`, 'utf8');
  }

  const counts = new Map<string, number>();
  for (const document of documents) {
    const collection = document.path.slice(0, document.path.indexOf('/'));
    counts.set(collection, (counts.get(collection) ?? 0) + 1);
  }

  console.log('[backup-seed] project      : ' + environment.projectId);
  console.log('[backup-seed] firestore    : ' + environment.firestoreHost);
  console.log('[backup-seed] auth accounts: ' + BACKUP_ACCOUNTS.length);
  console.log(`[backup-seed] removed stale documents: ${removed}`);
  for (const collection of BACKUP_COLLECTIONS) {
    console.log(`[backup-seed] ${collection.padEnd(17)}: ${counts.get(collection) ?? 0}`);
  }
  console.log(`[backup-seed] dataset written: ${documents.length} documents`);
}

void main().catch((error: unknown) => {
  console.error('[backup-seed] FAILED:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
