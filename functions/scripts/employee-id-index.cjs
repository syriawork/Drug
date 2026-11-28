#!/usr/bin/env node
/**
 * Employee-id uniqueness index: PREFLIGHT / BACKFILL utility.
 *
 * READ-ONLY BY DEFAULT. It prints the plan and writes nothing unless `--apply`
 * is passed, and it NEVER resolves a conflict:
 *
 *   - a duplicated employeeId is reported with every conflicting uid and the
 *     command exits 2, even with `--apply` (the owner decides who keeps the id);
 *   - an existing reservation owned by a different uid is reported and the run
 *     exits 3 without overwriting it;
 *   - re-running after a successful backfill is a no-op (idempotent).
 *
 * SAFETY: refuses to run unless `FIRESTORE_EMULATOR_HOST` is set, or the operator
 * explicitly passes `--allow-non-emulator`. This repository must never point it
 * at production without the owner's authorization, and the task that added it
 * did not run it against any project.
 *
 * Usage:
 *   node functions/scripts/employee-id-index.cjs                 # dry run (emulator)
 *   node functions/scripts/employee-id-index.cjs --json          # machine-readable
 *   node functions/scripts/employee-id-index.cjs --apply         # create reservations
 *   node functions/scripts/employee-id-index.cjs --allow-non-emulator   # prod, explicit
 *
 * Exit codes: 0 ok/dry-run, 2 duplicates found, 3 reservation conflict, 4 usage.
 */
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

const { planEmployeeIdIndex } = require('../lib/maintenance/employee-id-index.js');
const {
  EMPLOYEE_IDS_COLLECTION,
  employeeIdReservationId,
} = require('../lib/profile/employee-id.js');

const args = new Set(process.argv.slice(2));
const apply = args.has('--apply');
const json = args.has('--json');
const allowNonEmulator = args.has('--allow-non-emulator');

function fail(code, message) {
  console.error(`[employee-id-index] ${message}`);
  process.exit(code);
}

if (apply && !json) {
  console.error('[employee-id-index] mode: APPLY (reservations are create-only)');
} else if (!json) {
  console.error('[employee-id-index] mode: DRY RUN (no writes)');
}

if (!process.env.FIRESTORE_EMULATOR_HOST && !allowNonEmulator) {
  fail(
    4,
    'refusing to run without FIRESTORE_EMULATOR_HOST. Pass --allow-non-emulator only '
    + 'when the owner has authorized this exact project, and prefer a backup first.',
  );
}

const projectId = process.env.FIREBASE_PROJECT_ID
  || process.env.GCLOUD_PROJECT
  || process.env.GOOGLE_CLOUD_PROJECT;
if (!projectId) {
  fail(4, 'set FIREBASE_PROJECT_ID (the emulator lab uses a demo-* id).');
}
if (!process.env.FIRESTORE_EMULATOR_HOST && projectId.startsWith('demo-')) {
  fail(4, 'a demo-* project id only exists locally; start the emulator or fix the project id.');
}

initializeApp({ projectId });
const firestore = getFirestore();

async function readProfiles() {
  const snapshot = await firestore.collection('users').get();
  return snapshot.docs.map((document) => ({
    uid: document.id,
    employeeId: (document.data() || {})['employeeId'],
  }));
}

async function reserveOne(employeeId, uid) {
  const reservationRef = firestore
    .collection(EMPLOYEE_IDS_COLLECTION)
    .doc(employeeIdReservationId(employeeId));
  const { FieldValue } = require('firebase-admin/firestore');
  return firestore.runTransaction(async (transaction) => {
    const existing = await transaction.get(reservationRef);
    if (existing.exists) {
      const data = existing.data() || {};
      if (data['uid'] === uid && data['employeeId'] === employeeId) {
        return 'already-reserved';
      }
      return `conflict:${String(data['uid'])}`;
    }
    transaction.create(reservationRef, {
      employeeId,
      uid,
      createdAt: FieldValue.serverTimestamp(),
      backfilled: true,
    });
    return 'created';
  });
}

async function main() {
  const profiles = await readProfiles();
  const plan = planEmployeeIdIndex(profiles);

  if (json) {
    console.log(JSON.stringify({
      profileCount: profiles.length,
      duplicates: plan.duplicates,
      invalid: plan.invalid,
      reservations: plan.reservations.map((entry) => ({
        employeeId: entry.employeeId,
        uid: entry.uid,
      })),
      applied: apply,
    }, null, 2));
  } else {
    console.log(`[employee-id-index] profiles scanned : ${profiles.length}`);
    console.log(`[employee-id-index] reservable ids   : ${plan.reservations.length}`);
    console.log(`[employee-id-index] duplicate ids    : ${plan.duplicates.length}`);
    console.log(`[employee-id-index] unusable profiles: ${plan.invalid.length}`);
    for (const duplicate of plan.duplicates) {
      console.log(
        `[employee-id-index] DUPLICATE employeeId ${JSON.stringify(duplicate.employeeId)}`
        + ` -> uids ${duplicate.uids.join(', ')}`,
      );
    }
    for (const entry of plan.invalid) {
      console.log(`[employee-id-index] UNUSABLE profile ${entry.uid}: ${entry.reason}`);
    }
  }

  if (plan.duplicates.length > 0) {
    fail(2, 'duplicate employee ids exist; resolve them before backfilling (nothing written).');
  }
  if (!apply) {
    return;
  }

  let conflicts = 0;
  for (const entry of plan.reservations) {
    const outcome = await reserveOne(entry.employeeId, entry.uid);
    if (outcome.startsWith('conflict')) {
      conflicts += 1;
      console.error(
        `[employee-id-index] CONFLICT ${JSON.stringify(entry.employeeId)} is already `
        + `reserved by ${outcome.slice('conflict:'.length)}; left untouched`,
      );
    } else if (!json) {
      console.log(`[employee-id-index] ${outcome} ${JSON.stringify(entry.employeeId)} -> ${entry.uid}`);
    }
  }
  if (conflicts > 0) {
    fail(3, `${conflicts} reservation conflict(s); nothing was overwritten.`);
  }
  console.log('[employee-id-index] backfill complete');
}

main().catch((error) => {
  console.error('[employee-id-index] failed:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
