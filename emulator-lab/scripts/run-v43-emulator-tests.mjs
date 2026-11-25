/**
 * Runs the V4.3 rules suite against the REAL local Firestore emulator.
 *
 * Usage: npm run build:node && npm run emulator:test:v43
 *
 * The suite asserts which rules file the emulator config loads (and its hash),
 * so a wrong config path cannot make every decision pass for the wrong reason.
 * The Phase 0 candidate, the deployed fixture and the two deployment rules files
 * are NOT touched or read as the ruleset under test.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  LAB_PROJECT_ID,
  assertLabIsInstalled,
  firebaseCliPath,
  labRoot,
  projectRoot,
} from './lab-paths.mjs';

const testFile = join(projectRoot, 'dist', 'tests', 'repositories', 'v4-3-rules-emulator.test.js');
const rulesPath = join(labRoot, 'candidates', 'firestore.rules.v4.3');
const configPath = join(labRoot, 'firebase.v4.3.json');

assertLabIsInstalled();

if (!existsSync(testFile)) {
  console.error(`[v4.3] the compiled test is missing: ${testFile}`);
  console.error('[v4.3] run "npm run build:node" first.');
  process.exit(1);
}

const digest = createHash('sha256').update(readFileSync(rulesPath)).digest('hex');
console.log('[v4.3] ================================================================');
console.log('[v4.3] V4.3 candidate rules, employee identity invariants');
console.log(`[v4.3] rules  : ${rulesPath}`);
console.log(`[v4.3] sha256 : ${digest}`);
console.log(`[v4.3] config : ${configPath}`);
console.log('[v4.3] ----------------------------------------------------------------');

const exitCode = await new Promise((resolve) => {
  const child = spawn(
    process.execPath,
    [
      firebaseCliPath,
      'emulators:exec',
      '--config',
      configPath,
      '--project',
      LAB_PROJECT_ID,
      '--only',
      'auth,firestore',
      `node --test "${testFile}"`,
    ],
    {
      stdio: 'inherit',
      cwd: projectRoot,
      env: {
        ...process.env,
        FIREBASE_PROJECT_ID: LAB_PROJECT_ID,
        DRUG_MANAGER_REQUIRE_FIRESTORE_EMULATOR: '1',
        V43_RULES_MODE: 'v4.3',
        V43_CONFIG_PATH: configPath,
      },
    },
  );
  child.on('exit', (code, signal) => resolve(signal === null ? (code ?? 1) : 1));
});

console.log(`[v4.3] exit code: ${exitCode}`);
process.exit(exitCode);
