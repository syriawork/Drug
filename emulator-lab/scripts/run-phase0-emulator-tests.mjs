/**
 * Runs the Phase 0 rules suite TWICE against the REAL local emulators:
 *
 *   1. the frozen production ruleset  -> the red baseline (assistant escalation succeeds)
 *   2. the Phase 0 candidate          -> the fix (the same request is denied)
 *
 * and then runs the existing Stage 9 user-management suite against the candidate, because
 * that suite already encodes the owner decision this phase implements: an assistant is
 * refused every administrative user write.
 *
 * Usage: npm run build:node && npm run emulator:test:phase0
 *
 * Each run starts its own `firebase emulators:exec` and shuts it down afterwards, so the
 * shared ports 8080/9099 are never bound twice. No production project is involved: the
 * project id is a "demo-" id and the only rules files read are inside this repository.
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
  usersRulesTestFile,
} from './lab-paths.mjs';

const phase0TestFile = join(projectRoot, 'dist', 'tests', 'repositories', 'phase0-rules-emulator.test.js');

const deployedRulesPath = join(labRoot, 'fixtures', 'firestore.rules.deployed-2026-11-01');
const phase0RulesPath = join(labRoot, 'candidates', 'firestore.rules.phase0');
const deployedConfigPath = join(labRoot, 'firebase.deployed-baseline.json');
const phase0ConfigPath = join(labRoot, 'firebase.phase0.json');

assertLabIsInstalled();

for (const required of [phase0TestFile, usersRulesTestFile]) {
  if (!existsSync(required)) {
    console.error(`[phase0] the compiled test is missing: ${required}`);
    console.error('[phase0] run "npm run build:node" first.');
    process.exit(1);
  }
}

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * The three runs, in order. `expected` documents what a healthy run looks like; the
 * baseline run is expected to EXIT 0 as well, because its assertions demand the
 * vulnerability, so any green baseline is proof the finding is real rather than a
 * partially-fixed ruleset.
 */
const runs = [
  {
    label: 'RED BASELINE  deployed ruleset, assistant escalation must succeed',
    mode: 'deployed-baseline',
    configPath: deployedConfigPath,
    rulesPath: deployedRulesPath,
    testFile: phase0TestFile,
  },
  {
    label: 'GREEN         Phase 0 candidate, the same requests must be denied',
    mode: 'phase0',
    configPath: phase0ConfigPath,
    rulesPath: phase0RulesPath,
    testFile: phase0TestFile,
  },
  {
    label: 'STAGE 9       existing user-management suite on the Phase 0 candidate',
    mode: 'phase0',
    configPath: phase0ConfigPath,
    rulesPath: phase0RulesPath,
    testFile: usersRulesTestFile,
  },
];

function run({ configPath, rulesPath, testFile, mode }) {
  return new Promise((resolve) => {
    const command = `node --test "${testFile}"`;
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
        command,
      ],
      {
        stdio: 'inherit',
        cwd: projectRoot,
        env: {
          ...process.env,
          FIREBASE_PROJECT_ID: LAB_PROJECT_ID,
          DRUG_MANAGER_REQUIRE_FIRESTORE_EMULATOR: '1',
          PHASE0_RULES_MODE: mode,
          PHASE0_CONFIG_PATH: configPath,
        },
      },
    );
    child.on('exit', (code, signal) => resolve(signal === null ? (code ?? 1) : 1));
  });
}

const failures = [];

for (const item of runs) {
  console.log('[phase0] ================================================================');
  console.log(`[phase0] ${item.label}`);
  console.log(`[phase0] rules  : ${item.rulesPath}`);
  console.log(`[phase0] sha256 : ${sha256(item.rulesPath)}`);
  console.log(`[phase0] config : ${item.configPath}`);
  console.log(`[phase0] test   : ${item.testFile}`);
  console.log('[phase0] ----------------------------------------------------------------');

  const exitCode = await run(item);
  console.log(`[phase0] exit code: ${exitCode}`);
  if (exitCode !== 0) {
    failures.push(item.label);
  }
}

console.log('[phase0] ================================================================');
if (failures.length > 0) {
  console.error('[phase0] FAILED:');
  for (const failure of failures) {
    console.error(`[phase0]   - ${failure}`);
  }
  process.exit(1);
}
console.log('[phase0] all runs passed');
console.log('[phase0]   deployed baseline: assistant account administration still ALLOWED (finding reproduced)');
console.log('[phase0]   phase 0 candidate: assistant account administration DENIED, operations and admin unchanged');
