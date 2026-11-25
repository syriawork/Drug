/**
 * LOCAL backup/restore qualification against the real Firestore emulator.
 *
 * Usage: npm run emulator:test:local-backup
 *
 * It starts the lab emulators once and runs `local-backup-emulator.test.js`,
 * which seeds the canonical dataset, takes an encrypted local backup through the
 * application's own REST client, deletes every document, restores from the backup
 * and re-verifies all eight collections.
 *
 * Evidence (backup, reports and a small JSON summary) is written under
 * `emulator-lab/artifacts/local-backup/<stamp>/`, which is git-ignored.
 *
 * This is NOT production evidence. The emulator bypass used for fixture reads and
 * writes is a local test facility; the runbook records what production permissions
 * do and do not allow.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  LAB_PROJECT_ID,
  assertLabIsInstalled,
  firebaseCliPath,
  labFirebaseConfigPath,
  labRoot,
  projectRoot,
} from './lab-paths.mjs';

assertLabIsInstalled();

const testPath = join(projectRoot, 'dist', 'tests', 'backup', 'local-backup-emulator.test.js');
if (!existsSync(testPath)) {
  console.error(`[local-backup] the compiled test is missing: ${testPath}`);
  console.error('[local-backup] run "npm run build" first.');
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const evidenceRoot = join(labRoot, 'artifacts', 'local-backup', stamp);
mkdirSync(evidenceRoot, { recursive: true });

console.log('[local-backup] project id       :', LAB_PROJECT_ID);
console.log('[local-backup] evidence directory :', evidenceRoot);
console.log('[local-backup] ----------------------------------------------------------------');

const result = spawnSync(
  process.execPath,
  [
    firebaseCliPath,
    'emulators:exec',
    '--config',
    labFirebaseConfigPath,
    '--project',
    LAB_PROJECT_ID,
    '--only',
    'auth,firestore',
    `node --test "${testPath}"`,
  ],
  {
    cwd: projectRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      FIREBASE_PROJECT_ID: LAB_PROJECT_ID,
      DRUG_MANAGER_REQUIRE_FIRESTORE_EMULATOR: '1',
      BACKUP_LOCAL_EVIDENCE_DIR: evidenceRoot,
      METADATA_SERVER_DETECTION: 'none',
    },
  },
);

if (result.error) {
  console.error('[local-backup] the emulator command could not start:', result.error.message);
  process.exit(1);
}

const status = result.status === null ? 1 : result.status;
console.log('[local-backup] ----------------------------------------------------------------');
console.log(`[local-backup] result : ${status === 0 ? 'PASS' : `FAIL (${status})`}`);
console.log(`[local-backup] evidence: ${evidenceRoot}`);
console.log('[local-backup] Reminder: emulator evidence proves the mechanism, not production permissions.');
process.exit(status);
