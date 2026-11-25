/**
 * Backup / disaster-recovery qualification against the REAL local emulators.
 *
 * Usage: npm run emulator:test:backup
 *
 * WHAT IT PROVES, AND WHAT IT DOES NOT
 * It proves that a consistent Firestore + Auth emulator export can be imported
 * into a FRESH emulator and that every document, field, timestamp, Arabic string,
 * auth uid and cross-collection relationship comes back unchanged. It does NOT
 * prove that the production project has managed backups, PITR or a Cloud Storage
 * export bucket configured - those are owner actions described in
 * `docs/backup-and-disaster-recovery-runbook.md`.
 *
 * WHY TWO EMULATOR LIFECYCLES
 * An export can only be produced by a running emulator, and an import is only
 * consumed by a STARTING one. Seeding and restoring inside a single
 * `emulators:exec` would read back the same in-memory database and prove nothing.
 * So:
 *
 *   phase 1  emulators:exec --export-on-exit=<dir>   seed the canonical dataset,
 *                                                    then export on clean exit
 *   phase 2  emulators:exec --import=<dir>           start EMPTY, import the
 *                                                    export, verify everything
 *
 * Every artefact (export, file checksums, seed uid manifest) lands under
 * `emulator-lab/artifacts/backup/<stamp>/`, which is git-ignored.
 *
 * The project id must start with "demo-" (enforced by lab-paths.mjs), so this
 * can never address a real Firebase project.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import {
  AUTH_EMULATOR_HOST,
  FIRESTORE_EMULATOR_HOST,
  LAB_PROJECT_ID,
  assertLabIsInstalled,
  firebaseCliPath,
  labFirebaseConfigPath,
  labRoot,
  labRulesPath,
  projectRoot,
} from './lab-paths.mjs';

assertLabIsInstalled();

const seedScript = join(projectRoot, 'dist', 'tests', 'backup', 'backup-seed.js');
const verifyTest = join(projectRoot, 'dist', 'tests', 'backup', 'backup-restore-emulator.test.js');

for (const required of [seedScript, verifyTest]) {
  if (!existsSync(required)) {
    console.error(`[backup] the compiled backup artefact is missing: ${required}`);
    console.error('[backup] run "npm run build" first.');
    process.exit(1);
  }
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const evidenceRoot = join(labRoot, 'artifacts', 'backup', stamp);
const exportDir = join(evidenceRoot, 'export');
const uidManifestPath = join(evidenceRoot, 'seed-uids.json');
const fileManifestPath = join(evidenceRoot, 'export-manifest.json');

mkdirSync(evidenceRoot, { recursive: true });

console.log('[backup] project id        :', LAB_PROJECT_ID);
console.log('[backup] lab rules         :', labRulesPath);
console.log('[backup] emulators         :', `auth=${AUTH_EMULATOR_HOST} firestore=${FIRESTORE_EMULATOR_HOST}`);
console.log('[backup] evidence directory:', evidenceRoot);
console.log('[backup] export directory  :', exportDir);
console.log('[backup] ----------------------------------------------------------------');

/** Runs one emulator lifecycle around a single shell command. */
function runEmulators(scriptCommand, extraArguments, environment, label) {
  console.log(`[backup] ${label}`);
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
      ...extraArguments,
      scriptCommand,
    ],
    {
      cwd: projectRoot,
      stdio: 'inherit',
      env: {
        ...process.env,
        ...environment,
        METADATA_SERVER_DETECTION: 'none',
      },
    },
  );
  if (result.error) {
    throw result.error;
  }
  return result.status === null ? 1 : result.status;
}

function listFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// ------------------------------------------------------- phase 1: seed + export
const phaseOneStatus = runEmulators(
  `node "${seedScript}"`,
  [`--export-on-exit=${exportDir}`],
  {
    FIREBASE_PROJECT_ID: LAB_PROJECT_ID,
    BACKUP_UID_MANIFEST: uidManifestPath,
    DRUG_MANAGER_REQUIRE_FIRESTORE_EMULATOR: '1',
  },
  `phase 1: seed the dataset, then export on clean exit to ${exportDir}`,
);

if (phaseOneStatus !== 0) {
  console.error(`[backup] phase 1 failed with exit code ${phaseOneStatus}; no restore was attempted.`);
  process.exit(phaseOneStatus);
}

if (!existsSync(exportDir)) {
  console.error('[backup] the emulator reported success but produced no export directory.');
  process.exit(1);
}

const exportFiles = listFiles(exportDir);
if (exportFiles.length === 0) {
  console.error('[backup] the export directory is empty.');
  process.exit(1);
}
// The emulator writes `firebase-export-metadata.json` plus one directory per
// emulated service. Requiring all three proves this is a complete export of BOTH
// services the application depends on, not a Firestore-only partial copy.
const requiredExportArtefacts = [
  'firebase-export-metadata.json',
  join('firestore_export', 'firestore_export.overall_export_metadata'),
  join('auth_export', 'accounts.json'),
];
for (const artefact of requiredExportArtefacts) {
  if (!existsSync(join(exportDir, artefact))) {
    console.error(`[backup] the export is incomplete: missing ${artefact}`);
    process.exit(1);
  }
}

const exportedAuthAccounts = JSON.parse(
  readFileSync(join(exportDir, 'auth_export', 'accounts.json'), 'utf8'),
).users?.length ?? 0;
if (exportedAuthAccounts !== 4) {
  console.error(`[backup] the export contains ${exportedAuthAccounts} auth accounts, expected 4.`);
  process.exit(1);
}

const fileManifest = {
  generatedAt: new Date().toISOString(),
  projectId: LAB_PROJECT_ID,
  exportDirectory: exportDir,
  exportedAuthAccounts,
  files: exportFiles.map((path) => ({
    path: relative(exportDir, path).split('\\').join('/'),
    bytes: statSync(path).size,
    sha256: sha256(path),
  })),
};
writeFileSync(fileManifestPath, `${JSON.stringify(fileManifest, null, 2)}\n`, 'utf8');

const totalBytes = fileManifest.files.reduce((sum, file) => sum + file.bytes, 0);
console.log(`[backup] export verified: ${exportFiles.length} files, ${totalBytes} bytes`);
console.log('[backup] export checksums :', fileManifestPath);

if (!existsSync(uidManifestPath)) {
  console.error('[backup] the seed uid manifest was not written; the restore cannot prove uid stability.');
  process.exit(1);
}

console.log('[backup] ----------------------------------------------------------------');

// ------------------------------------------------------ phase 2: import + verify
const phaseTwoStatus = runEmulators(
  `node --test "${verifyTest}"`,
  [`--import=${exportDir}`],
  {
    FIREBASE_PROJECT_ID: LAB_PROJECT_ID,
    BACKUP_UID_MANIFEST: uidManifestPath,
    DRUG_MANAGER_REQUIRE_FIRESTORE_EMULATOR: '1',
  },
  `phase 2: start empty, import ${exportDir}, then verify the restored database`,
);

console.log('[backup] ----------------------------------------------------------------');
console.log(`[backup] phase 1 (seed + export)  : ${phaseOneStatus === 0 ? 'PASS' : `FAIL (${phaseOneStatus})`}`);
console.log(`[backup] phase 2 (import + verify): ${phaseTwoStatus === 0 ? 'PASS' : `FAIL (${phaseTwoStatus})`}`);
console.log('[backup] artefacts');
console.log(`[backup]   export    : ${exportDir}`);
console.log(`[backup]   checksums : ${fileManifestPath}`);
console.log(`[backup]   seed uids : ${uidManifestPath}`);
console.log('[backup] Reminder: this proves the emulator export/import path only.');
console.log('[backup] Production managed backups, PITR and bucket exports are owner actions (see the runbook).');

process.exit(phaseOneStatus === 0 && phaseTwoStatus === 0 ? 0 : 1);
