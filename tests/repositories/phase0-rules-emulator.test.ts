/**
 * Phase 0 - the role split, proved against the REAL local Firebase emulators.
 *
 * WHAT THIS SUITE IS FOR
 * The frozen production snapshot from 2026-11-01
 * (`emulator-lab/fixtures/firestore.rules.deployed-2026-11-01`, hash `1fa3c607…`)
 * allowed an assistant to promote itself to `admin` with one PATCH. The project owner
 * supplied the current Cloud Console rules on 2026-11-28; those show the role split is
 * already present in production, so this historical suite does NOT assert current live
 * production behavior. It compares the frozen baseline and hardened candidate via
 * `emulator-lab/scripts/run-phase0-emulator-tests.mjs`:
 *
 *   PHASE0_RULES_MODE=deployed-baseline  the frozen 2026-11-01 text. The escalation is
 *                                        EXPECTED TO SUCCEED in this historical fixture.
 *   PHASE0_RULES_MODE=phase0             the hardened candidate. The same
 *                                        requests are EXPECTED TO BE DENIED.
 *
 * Every assertion therefore states BOTH verdicts. A run is green only when the ruleset
 * under test behaves exactly as its mode says it must, so "the baseline still allows
 * escalation" and "the candidate refuses it" are both checked facts, not assumptions.
 *
 * NOTHING IS MOCKED. Accounts are real Auth Emulator users; every rule-relevant request
 * is a real HTTP call to the real Firestore Emulator carrying a real Firebase ID token
 * obtained through the application's own auth layer. Fixtures are seeded with the
 * emulator's documented local owner bypass, which is never used for an assertion.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';

import { FirestoreTimestamp, SERVER_TIMESTAMP } from '../../electron/services/firestore-codec';
import { FirestoreRestError } from '../../electron/services/firestore-rest';
import {
  DEMO_PASSWORD,
  EmulatorHarness,
  type ActorSession,
  type SeedProfile,
  probeEmulators,
  readEmulatorEnvironment,
} from '../helpers/firestore-emulator-harness';

const projectRoot = join(__dirname, '..', '..', '..');

/** The frozen 2026-11-01 production snapshot: historical red baseline. IMMUTABLE. */
const deployedRulesPath = join(
  projectRoot,
  'emulator-lab',
  'fixtures',
  'firestore.rules.deployed-2026-11-01',
);
const deployedRulesSha256 = '1fa3c6076bba8da4f0e10138b9e61e62257943c3c689b01964f4eab402cdc63b';

/** The candidate: the historical snapshot plus the role split and profile-create allowlist. */
const phase0RulesPath = join(projectRoot, 'emulator-lab', 'candidates', 'firestore.rules.phase0');
const phase0RulesSha256 = '5d2c42178a52370bc87b752ff19b68021bbed9aa8ef614a7889dee0b753166d8';

/**
 * The two REAL deployment paths. `firebase deploy --only firestore:rules` reads
 * these files, not the candidate copy, so both clients must carry the identical
 * Phase 0 text.
 */
const desktopDeploymentRulesPath = join(projectRoot, 'emulator-lab', 'firestore.rules');
const androidDeploymentRulesPath =
  process.env['DRUG_MANAGER_ANDROID_RULES_PATH'] ??
  join('E:', 'programs and applications', 'mobile', 'drug', 'firestore.rules');

type Mode = 'deployed-baseline' | 'phase0' | 'invalid';
const rawMode = process.env['PHASE0_RULES_MODE'];
const MODE: Mode = rawMode === 'deployed-baseline' || rawMode === 'phase0' ? rawMode : 'invalid';

/**
 * The candidate IS the frozen historical text with exactly these edits applied - no other
 * character changed. Restating them here (rather than trusting the generated file)
 * makes the Phase 0 delta a test, not a claim: if anyone edits a
 * permission, a validation or a commented-out line in the candidate, this fails.
 */
const phase0Edits: readonly { readonly from: string; readonly to: string; readonly occurrences: number }[] = [
  {
    occurrences: 1,
    from: [
      '    function isAdmin() {',
      "      // Check if user has 'admin' or 'assistant' role in their user document",
      '      return isAuthenticated() &&',
      '             exists(/databases/$(database)/documents/users/$(request.auth.uid)) &&',
      "             (getUserData().role == 'admin' || getUserData().role == 'assistant');",
      '    }',
    ].join('\n'),
    to: [
      '    function hasUserDocument() {',
      '      return isAuthenticated() &&',
      '             exists(/databases/$(database)/documents/users/$(request.auth.uid));',
      '    }',
      '',
      '    // ADMINISTRATOR: user-account management only (Phase 0 role split).',
      '    function isAdmin() {',
      "      return hasUserDocument() && getUserData().role == 'admin';",
      '    }',
      '',
      '    // MANAGER: the operational workflows (inventory, orders, stock movements,',
      '    // order requests, settings) stay open to an assistant. This is NOT a',
      '    // user-administration capability.',
      '    function isManager() {',
      '      return hasUserDocument() &&',
      "             (getUserData().role == 'admin' || getUserData().role == 'assistant');",
      '    }',
    ].join('\n'),
  },
  {
    occurrences: 1,
    from: [
      '      allow create: if isOwner(userId) &&',
      '        request.resource.data.uid == request.auth.uid &&',
      "        request.resource.data.role == 'employee' &&",
      "        request.resource.data.status == 'pending' &&",
      '        request.resource.data.hasException == false;',
    ].join('\n'),
    to: [
      '      allow create: if isOwner(userId) &&',
      '        request.resource.data.keys().hasOnly([',
      "          'uid', 'name', 'employeeId', 'role', 'status', 'hasException'",
      '        ]) &&',
      '        request.resource.data.keys().hasAll([',
      "          'uid', 'name', 'employeeId', 'role', 'status', 'hasException'",
      '        ]) &&',
      '        request.resource.data.uid == request.auth.uid &&',
      '        request.resource.data.name is string &&',
      '        request.resource.data.name.size() > 0 &&',
      '        request.resource.data.name.size() <= 120 &&',
      '        request.resource.data.employeeId is string &&',
      '        request.resource.data.employeeId.size() > 0 &&',
      '        request.resource.data.employeeId.size() <= 64 &&',
      "        request.resource.data.role == 'employee' &&",
      "        request.resource.data.status == 'pending' &&",
      '        request.resource.data.hasException == false;',
    ].join('\n'),
  },
  {
    occurrences: 1,
    // The ONLY users-update change: the order processor's own summary write, which
    // an assistant performs today and must keep performing. It cannot touch a
    // user-management field and it cannot grant `hasException`.
    from: ['      allow update: if isAdmin() || (', '        isOwner(userId) &&'].join('\n'),
    to: [
      '      allow update: if isAdmin() ||',
      '        // ORDER PROCESSING (manager): the summary the processor owns.',
      '        // hasException may only be CONSUMED here; granting it stays admin-only.',
      '        (isManager() &&',
      '          request.resource.data.diff(resource.data).affectedKeys().hasOnly([',
      "            'hasException', 'lastOrderId', 'lastOrderDate', 'lastOrderMonthYear',",
      "            'lastOrderStatus', 'lastOrderIsException'",
      '          ]) &&',
      '          request.resource.data.diff(resource.data).affectedKeys().hasAny([',
      "            'hasException', 'lastOrderId', 'lastOrderDate', 'lastOrderMonthYear',",
      "            'lastOrderStatus', 'lastOrderIsException'",
      '          ]) &&',
      "          ((('uid' in resource.data) && request.resource.data.uid == resource.data.uid) ||",
      "            (!('uid' in resource.data) && !('uid' in request.resource.data))) &&",
      "          ((('employeeId' in resource.data) && request.resource.data.employeeId == resource.data.employeeId) ||",
      "            (!('employeeId' in resource.data) && !('employeeId' in request.resource.data))) &&",
      '          request.resource.data.role == resource.data.role &&',
      '          request.resource.data.status == resource.data.status &&',
      "          (!('hasException' in request.resource.data.diff(resource.data).affectedKeys()) ||",
      '            (request.resource.data.hasException == false &&',
      "             request.resource.data.diff(resource.data).affectedKeys().hasAny(['lastOrderId'])))",
      '        ) || (',
      '        isOwner(userId) &&',
    ].join('\n'),
  },
  {
    occurrences: 1,
    from: '      allow read: if isOwner(userId) || isAdmin();',
    to: '      allow read: if isOwner(userId) || isManager();',
  },
  {
    occurrences: 3,
    // medicines write, orders write, settings write
    from: '      allow write: if isAdmin();',
    to: '      allow write: if isManager();',
  },
  {
    occurrences: 1,
    from: '      allow read, write: if isAdmin();',
    to: '      allow read, write: if isManager();',
  },
  {
    occurrences: 1,
    from: '      allow update, delete: if isAdmin();',
    to: '      allow update, delete: if isManager();',
  },
  {
    occurrences: 1,
    from: '      allow read: if isAdmin() || (isAuthenticated() && resource.data.userId == request.auth.uid);',
    to: '      allow read: if isManager() || (isAuthenticated() && resource.data.userId == request.auth.uid);',
  },
  {
    occurrences: 1,
    from: '      allow read: if isAdmin() || (isAuthenticated() && resource.data.uid == request.auth.uid);',
    to: '      allow read: if isManager() || (isAuthenticated() && resource.data.uid == request.auth.uid);',
  },
];

/** `users` update keeps `isAdmin()` for account management; delete stays `isAdmin()`. */
const ADMIN_ONLY_ALLOW_LINES: readonly string[] = [
  '      allow update: if isAdmin() ||',
  '      allow delete: if isAdmin();',
];

function sha256OfFile(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function applyPhase0Edits(deployedText: string): string {
  let text = deployedText;
  for (const edit of phase0Edits) {
    const occurrences = countOf(text, edit.from);
    assert.equal(
      occurrences,
      edit.occurrences,
      `the Phase 0 edit must match ${edit.occurrences} time(s), found ${occurrences}: ${edit.from.split('\n')[0]}`,
    );
    text = text.split(edit.from).join(edit.to);
  }
  return text;
}

/** The six fields the order processor writes, exactly as `USER_SUMMARY_MASK` names them. */
const ORDER_SUMMARY_MASK: readonly string[] = [
  'hasException',
  'lastOrderId',
  'lastOrderDate',
  'lastOrderMonthYear',
  'lastOrderStatus',
  'lastOrderIsException',
];

type Verdict = 'allowed' | 'denied';

interface ExpectedVerdicts {
  /** What the frozen production text does. */
  readonly baseline: Verdict;
  /** What the Phase 0 candidate must do. */
  readonly phase0: Verdict;
}

const decisions: string[] = [];

describe('Phase 0 role split against the REAL Firestore Rules', async () => {
  if (MODE === 'invalid') {
    it('fails loudly: PHASE0_RULES_MODE must name the ruleset under test', () => {
      assert.fail(
        'PHASE0_RULES_MODE is unset or unknown. Run "npm run emulator:test:phase0", which runs this '
        + 'suite once against the frozen deployed rules and once against the Phase 0 candidate.',
      );
    });
    return;
  }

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

  // ------------------------------------------------------------ the rules file
  // Assert which file this run is meant to exercise, and that the config the
  // emulator was started with actually loads it. Without this, a wrong config
  // path would make every assertion below pass for the wrong reason.

  const rulesPath = MODE === 'deployed-baseline' ? deployedRulesPath : phase0RulesPath;
  const expectedHash = MODE === 'deployed-baseline' ? deployedRulesSha256 : phase0RulesSha256;
  const configPath = process.env['PHASE0_CONFIG_PATH'] ?? '';
  const loadedConfig = JSON.parse(readFileSync(configPath, 'utf8')) as { firestore?: { rules?: string } };
  const configuredRulesPath = resolve(dirname(configPath), loadedConfig.firestore?.rules ?? '');

  // ---------------------------------------------------------------- fixtures

  const adminUid = await harness.ensureAuthUser('admin.phase0@drug-manager.demo', DEMO_PASSWORD);
  const assistantUid = await harness.ensureAuthUser('assistant.phase0@drug-manager.demo', DEMO_PASSWORD);
  const employeeUid = await harness.ensureAuthUser('employee.phase0@drug-manager.demo', DEMO_PASSWORD);
  const pendingUid = await harness.ensureAuthUser('pending.phase0@drug-manager.demo', DEMO_PASSWORD);
  const targetUid = await harness.ensureAuthUser('target.phase0@drug-manager.demo', DEMO_PASSWORD);
  const adminProbeUid = await harness.ensureAuthUser('admin-probe.phase0@drug-manager.demo', DEMO_PASSWORD);
  const freshUid = await harness.ensureAuthUser('fresh.phase0@drug-manager.demo', DEMO_PASSWORD);

  const suiteDocuments: readonly string[] = [
    `users/${adminUid}`,
    `users/${assistantUid}`,
    `users/${employeeUid}`,
    `users/${pendingUid}`,
    `users/${targetUid}`,
    `users/${adminProbeUid}`,
    `users/${freshUid}`,
    'medicines/med-1',
    'medicines/med-phase0-created',
    'orders/order-of-employee',
    'orders/order-phase0-created',
    'stock_logs/log-1',
    'stock_logs/log-phase0-created',
    'settings/app',
    'order_requests/req-of-employee',
    'order_requests/req-phase0-valid',
    'order_requests/req-phase0-pending-attempt',
  ];

  /** A fixed profile set, so every run starts from the same state. */
  const seedTarget = async (overrides: Partial<SeedProfile> = {}): Promise<void> => {
    await harness.seedUserProfile({
      uid: targetUid,
      name: 'Target',
      employeeId: 'EMP-300',
      role: 'employee',
      status: 'pending',
      hasException: false,
      ...overrides,
    });
  };

  await harness.flush(suiteDocuments);
  await harness.seedUserProfile({
    uid: adminUid, name: 'Administrator', employeeId: 'EMP-000', role: 'admin', status: 'approved', hasException: false,
  });
  await harness.seedUserProfile({
    uid: assistantUid, name: 'Assistant', employeeId: 'EMP-001', role: 'assistant', status: 'approved', hasException: false,
  });
  await harness.seedUserProfile({
    uid: employeeUid, name: 'Employee', employeeId: 'EMP-100', role: 'employee', status: 'approved', hasException: false,
  });
  await harness.seedUserProfile({
    uid: pendingUid, name: 'Pending', employeeId: 'EMP-101', role: 'employee', status: 'pending', hasException: false,
  });
  await harness.seedUserProfile({
    uid: adminProbeUid, name: 'Second Administrator', employeeId: 'EMP-002', role: 'admin', status: 'approved', hasException: false,
  });
  await seedTarget();

  await harness.seedDocument('medicines/med-1', { name: 'Paracetamol', stock: 10, maxQuantity: 5, price: 2 });
  await harness.seedDocument('settings/app', {
    minDaysBetweenOrders: 15, allowFridayOrders: false, startTime: '06:00', endTime: '10:00',
  });
  await harness.seedDocument('stock_logs/log-1', { medicineId: 'med-1', quantity: 5, type: 'inward' });
  await harness.seedDocument('orders/order-of-employee', { userId: employeeUid, items: [], status: 'final' });
  await harness.seedDocument('order_requests/req-of-employee', {
    uid: employeeUid, items: [{ medicineId: 'med-1', quantity: 1 }], status: 'pending',
    requestDate: FirestoreTimestamp.fromDate(new Date('2026-06-01T08:00:00Z')),
  });

  const admin: ActorSession = await harness.openSession('admin.phase0@drug-manager.demo', DEMO_PASSWORD);
  const assistant: ActorSession = await harness.openSession('assistant.phase0@drug-manager.demo', DEMO_PASSWORD);
  const employee: ActorSession = await harness.openSession('employee.phase0@drug-manager.demo', DEMO_PASSWORD);
  const pending: ActorSession = await harness.openSession('pending.phase0@drug-manager.demo', DEMO_PASSWORD);
  const fresh: ActorSession = await harness.openSession('fresh.phase0@drug-manager.demo', DEMO_PASSWORD);

  // -------------------------------------------------------------- assertions

  async function verdictOf(operation: Promise<unknown>): Promise<Verdict> {
    try {
      await operation;
      return 'allowed';
    } catch (error: unknown) {
      if (error instanceof FirestoreRestError) {
        assert.equal(error.requestSent, true, 'the request must really have reached the emulator');
        if (error.httpStatus === 403 && error.reason === 'PERMISSION_DENIED') {
          return 'denied';
        }
      }
      throw error;
    }
  }

  /** A raw REST request with NO Authorization header. */
  async function anonymousVerdictOf(path: string, method: 'GET' | 'PATCH' | 'DELETE', body?: unknown): Promise<Verdict> {
    const response = await harness.rawRequest(path, { method, token: null, ...(body === undefined ? {} : { body }) });
    return verdictFromStatus(method, path, response.status, response.body, 'without a token');
  }

  /** A raw REST request with the actor's real Firebase ID token. */
  async function tokenVerdictOf(path: string, method: 'GET' | 'PATCH' | 'DELETE', token: string): Promise<Verdict> {
    const response = await harness.rawRequest(path, { method, token });
    return verdictFromStatus(method, path, response.status, response.body, 'with an ID token');
  }

  function verdictFromStatus(
    method: string,
    path: string,
    status: number,
    body: string,
    authentication: string,
  ): Verdict {
    if (status === 200) {
      return 'allowed';
    }
    if (status === 401 || status === 403) {
      return 'denied';
    }
    throw new Error(`${method} ${path} ${authentication} answered HTTP ${status}: ${body}`);
  }

  async function expectVerdict(
    label: string,
    operation: Promise<unknown>,
    expected: ExpectedVerdicts,
  ): Promise<Verdict> {
    const actual = await verdictOf(operation);
    assertVerdict(label, actual, expected);
    return actual;
  }

  async function expectRawVerdict(
    label: string,
    operation: Promise<Verdict>,
    expected: ExpectedVerdicts,
  ): Promise<Verdict> {
    const actual = await operation;
    assertVerdict(label, actual, expected);
    return actual;
  }

  function assertVerdict(label: string, actual: Verdict, expected: ExpectedVerdicts): void {
    const wanted = MODE === 'deployed-baseline' ? expected.baseline : expected.phase0;
    decisions.push(`${MODE.padEnd(17)} ${wanted.padEnd(7)} ${actual.padEnd(7)} ${label}`);
    assert.equal(
      actual,
      wanted,
      `${label}: under ${MODE} the rules answered "${actual}", expected "${wanted}"`,
    );
  }

  function patchUser(
    session: ActorSession,
    uid: string,
    data: Record<string, unknown>,
    mask: readonly string[],
  ): Promise<unknown> {
    return session.client.patchDocument(`users/${uid}`, data, { updateMaskPaths: [...mask] });
  }

  after(async () => {
    console.log(`\n[phase0] rule decisions - mode: ${MODE}`);
    for (const row of decisions) {
      console.log(`[phase0] ${row}`);
    }
    await harness.flush(suiteDocuments);
  });

  // ======================================================= the rules artifacts

  describe('the rulesets under test', () => {
    it('is the exact file the runner declared, and the config loads that file', () => {
      assert.notEqual(configPath, '', 'PHASE0_CONFIG_PATH must name the emulator config under test');
      assert.equal(sha256OfFile(rulesPath), expectedHash, `${rulesPath} is not the expected ruleset`);
      assert.equal(
        configuredRulesPath,
        resolve(rulesPath),
        `the emulator config loads ${configuredRulesPath}, not ${resolve(rulesPath)}`,
      );
      if (MODE === 'deployed-baseline') {
        assert.equal(readFileSync(rulesPath).length, 4423, 'the frozen deployed ruleset is 4 423 bytes');
      }
    });

    it('freezes the historical production snapshot byte-for-byte (the red baseline)', () => {
      assert.equal(sha256OfFile(deployedRulesPath), deployedRulesSha256);
      assert.notEqual(sha256OfFile(deployedRulesPath), phase0RulesSha256, 'the baseline must not become the candidate');
      const text = readFileSync(deployedRulesPath, 'utf8');
      assert.ok(
        text.includes("(getUserData().role == 'admin' || getUserData().role == 'assistant');"),
        'the deployed isAdmin() must still treat an assistant as an administrator',
      );
      assert.ok(
        text.includes('      allow update: if isAdmin() || ('),
        'the deployed users update must still be the unvalidated administrator branch',
      );
    });

    it('ships the identical Phase 0 text to both clients deployment paths', () => {
      const candidate = readFileSync(phase0RulesPath);
      assert.equal(sha256OfFile(phase0RulesPath), phase0RulesSha256, 'the authoritative candidate changed');

      assert.equal(
        sha256OfFile(desktopDeploymentRulesPath),
        phase0RulesSha256,
        `${desktopDeploymentRulesPath} must carry the Phase 0 text`,
      );
      assert.deepEqual(
        readFileSync(desktopDeploymentRulesPath),
        candidate,
        'the desktop deployment rules must be byte-identical to the candidate',
      );

      assert.ok(
        existsSync(androidDeploymentRulesPath),
        `the Android deployment rules file is missing: ${androidDeploymentRulesPath}`,
      );
      assert.equal(
        sha256OfFile(androidDeploymentRulesPath),
        phase0RulesSha256,
        `${androidDeploymentRulesPath} must carry the Phase 0 text`,
      );
      assert.deepEqual(
        readFileSync(androidDeploymentRulesPath),
        candidate,
        'the Android deployment rules must be byte-identical to the candidate',
      );
    });

    it('derives the candidate from the historical snapshot with exactly the documented edits', () => {
      // Compare on LF so the assertion is about CONTENT; line endings are checked
      // separately below, and the byte hashes pin the files themselves.
      const deployedText = readFileSync(deployedRulesPath, 'utf8').replace(/\r\n/g, '\n');
      const candidateText = readFileSync(phase0RulesPath, 'utf8').replace(/\r\n/g, '\n');
      assert.equal(
        candidateText,
        applyPhase0Edits(deployedText),
        'the Phase 0 candidate must add only the role split and profile-create allowlist',
      );
      assert.equal(sha256OfFile(phase0RulesPath), phase0RulesSha256);

      // Both files are CRLF throughout, so the only difference is the documented edit.
      const candidateRaw = readFileSync(phase0RulesPath, 'utf8');
      assert.equal(countOf(candidateRaw, '\r\n'), countOf(candidateRaw, '\n'), 'the candidate must be CRLF throughout');
    });

    it('keeps account management admin-only and points the eight operational checks at isManager()', () => {
      const candidate = readFileSync(phase0RulesPath, 'utf8');
      for (const line of ADMIN_ONLY_ALLOW_LINES) {
        assert.equal(countOf(candidate, line), 1, `expected exactly one "${line}"`);
      }
      // One definition, the eight documented operational call sites, and the
      // order-processing summary branch.
      assert.equal(
        countOf(candidate, 'isManager()'),
        10,
        'isManager() must be defined once and used nine times (eight operational checks plus the summary branch)',
      );
      // One definition, users update, users delete.
      assert.equal(countOf(candidate, 'isAdmin()'), 3, 'isAdmin() must be defined once and used twice');
      assert.ok(candidate.includes("      return hasUserDocument() && getUserData().role == 'admin';"));
    });
  });

  // ============================================ assistant account administration

  describe('assistant account administration (the Phase 0 decision)', () => {
    it('cannot promote itself to admin', async () => {
      await expectVerdict(
        'assistant PATCH users/{self} {role: admin}',
        patchUser(assistant, assistantUid, { role: 'admin' }, ['role']),
        { baseline: 'allowed', phase0: 'denied' },
      );

      const stored = await harness.readAsEmulatorOwner(`users/${assistantUid}`);
      if (MODE === 'deployed-baseline') {
        assert.equal(stored?.['role'], 'admin', 'the baseline write really changed the stored role');
      } else {
        assert.equal(stored?.['role'], 'assistant', 'a refused self-promotion must change nothing');
      }
      await harness.seedUserProfile({
        uid: assistantUid, name: 'Assistant', employeeId: 'EMP-001', role: 'assistant', status: 'approved', hasException: false,
      });
    });

    it('cannot change another account role', async () => {
      await seedTarget();
      await expectVerdict(
        'assistant PATCH users/{other} {role: admin}',
        patchUser(assistant, targetUid, { role: 'admin' }, ['role']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      if (MODE === 'phase0') {
        assert.equal((await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['role'], 'employee');
      }
      await seedTarget();
    });

    it('cannot approve or reject an account', async () => {
      await seedTarget();
      await expectVerdict(
        'assistant PATCH users/{other} {status: approved}',
        patchUser(assistant, targetUid, { status: 'approved' }, ['status']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      if (MODE === 'phase0') {
        assert.equal((await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['status'], 'pending');
      }
      await seedTarget();
    });

    it('cannot rename an account', async () => {
      await seedTarget();
      await expectVerdict(
        'assistant PATCH users/{other} {name}',
        patchUser(assistant, targetUid, { name: 'Renamed by assistant' }, ['name']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await seedTarget();
    });

    it('cannot rewrite an employee id', async () => {
      await seedTarget();
      await expectVerdict(
        'assistant PATCH users/{other} {employeeId}',
        patchUser(assistant, targetUid, { employeeId: 'EMP-999' }, ['employeeId']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await seedTarget();
    });

    it('cannot grant the single-order exception', async () => {
      await seedTarget();
      await expectVerdict(
        'assistant PATCH users/{other} {hasException: true}',
        patchUser(assistant, targetUid, { hasException: true }, ['hasException']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await seedTarget();
    });

    it('cannot delete another account', async () => {
      await seedTarget();
      await expectRawVerdict(
        'assistant DELETE users/{other}',
        tokenVerdictOf(`users/${targetUid}`, 'DELETE', assistant.idToken),
        { baseline: 'allowed', phase0: 'denied' },
      );
      const stored = await harness.readAsEmulatorOwner(`users/${targetUid}`);
      assert.equal(
        stored === null,
        MODE === 'deployed-baseline',
        'the profile must survive a refused delete and disappear after an allowed one',
      );
      await seedTarget();
    });

    it('cannot delete an administrator', async () => {
      await expectRawVerdict(
        'assistant DELETE users/{admin}',
        tokenVerdictOf(`users/${adminProbeUid}`, 'DELETE', assistant.idToken),
        { baseline: 'allowed', phase0: 'denied' },
      );
      assert.equal(
        (await harness.readAsEmulatorOwner(`users/${adminProbeUid}`)) === null,
        MODE === 'deployed-baseline',
        'an administrator profile must survive the refused delete',
      );
      await harness.seedUserProfile({
        uid: adminProbeUid, name: 'Second Administrator', employeeId: 'EMP-002', role: 'admin', status: 'approved', hasException: false,
      });
    });
  });

  // ================================================ administrator user management

  describe('administrator user management (must stay functional)', () => {
    it('can rename, approve, grant and revoke, and delete', async () => {
      await seedTarget();

      await expectVerdict(
        'admin PATCH users/{other} {name}',
        patchUser(admin, targetUid, { name: 'Renamed by admin' }, ['name']),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      await expectVerdict(
        'admin PATCH users/{other} {status: approved}',
        patchUser(admin, targetUid, { status: 'approved' }, ['status']),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      await expectVerdict(
        'admin PATCH users/{other} {role: assistant}',
        patchUser(admin, targetUid, { role: 'assistant' }, ['role']),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      await expectVerdict(
        'admin PATCH users/{other} {hasException: true}',
        patchUser(admin, targetUid, { hasException: true }, ['hasException']),
        { baseline: 'allowed', phase0: 'allowed' },
      );

      const stored = await harness.readAsEmulatorOwner(`users/${targetUid}`);
      assert.equal(stored?.['name'], 'Renamed by admin');
      assert.equal(stored?.['status'], 'approved');
      assert.equal(stored?.['role'], 'assistant');
      assert.equal(stored?.['hasException'], true);

      const deletion = await harness.rawRequest(`users/${targetUid}`, { method: 'DELETE', token: admin.idToken });
      assert.equal(deletion.status, 200, `an admin delete must stay permitted (HTTP ${deletion.status})`);
      assert.equal(await harness.readAsEmulatorOwner(`users/${targetUid}`), null);
      await seedTarget();
    });

    it('can read every profile', async () => {
      await expectVerdict(
        'admin GET users/{other}',
        admin.client.getDocument(`users/${targetUid}`),
        { baseline: 'allowed', phase0: 'allowed' },
      );
    });
  });

  // ================================================= assistant operational access

  describe('assistant operational access (must stay functional)', () => {
    it('reads the directory and the audit trail', async () => {
      await expectVerdict(
        'assistant GET users/{other}',
        assistant.client.getDocument(`users/${targetUid}`),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      await expectVerdict(
        'assistant GET stock_logs/{id}',
        assistant.client.getDocument('stock_logs/log-1'),
        { baseline: 'allowed', phase0: 'allowed' },
      );
    });

    it('writes inventory, orders, stock logs, settings and request processing', async () => {
      await expectVerdict(
        'assistant POST medicines',
        assistant.client.createDocument(
          'medicines',
          { name: 'Amoxicillin', stock: 4, maxQuantity: 2 },
          'med-phase0-created',
        ),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      await expectVerdict(
        'assistant PATCH medicines/{id} {stock}',
        assistant.client.patchDocument('medicines/med-1', { stock: 9 }, { updateMaskPaths: ['stock'] }),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      await expectVerdict(
        'assistant POST orders',
        assistant.client.createDocument(
          'orders',
          { userId: employeeUid, items: [], status: 'final' },
          'order-phase0-created',
        ),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      await expectVerdict(
        'assistant POST stock_logs',
        assistant.client.createDocument(
          'stock_logs',
          { medicineId: 'med-1', quantity: 1, type: 'outward' },
          'log-phase0-created',
        ),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      await expectVerdict(
        'assistant PATCH settings/app',
        assistant.client.patchDocument('settings/app', { allowFridayOrders: true }, { updateMaskPaths: ['allowFridayOrders'] }),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      await expectVerdict(
        'assistant PATCH order_requests/{id} {status}',
        assistant.client.patchDocument(
          'order_requests/req-of-employee',
          { status: 'processed', processedBy: assistantUid },
          { updateMaskPaths: ['status', 'processedBy'] },
        ),
        { baseline: 'allowed', phase0: 'allowed' },
      );
    });

    it('writes the order-processing summary on an employee profile (the required manager branch)', async () => {
      // The exception is CONSUMED by the order just processed, which is exactly what
      // the Windows processor writes: all six summary fields, with a NEW lastOrderId.
      await seedTarget({ hasException: true });
      const summary = (): Promise<unknown> => patchUser(assistant, targetUid, {
        hasException: false,
        lastOrderId: 'order-phase0-summary',
        lastOrderDate: FirestoreTimestamp.fromDate(new Date('2026-06-01T08:00:00Z')),
        lastOrderMonthYear: '06-2026',
        lastOrderStatus: 'pending',
        lastOrderIsException: false,
      }, ORDER_SUMMARY_MASK);

      await expectVerdict(
        'assistant PATCH users/{employee} order summary',
        summary(),
        { baseline: 'allowed', phase0: 'allowed' },
      );

      const stored = await harness.readAsEmulatorOwner(`users/${targetUid}`);
      assert.equal(stored?.['lastOrderId'], 'order-phase0-summary');
      assert.equal(stored?.['lastOrderStatus'], 'pending');
      assert.equal(stored?.['role'], 'employee', 'the summary write must not touch the role');
      assert.equal(stored?.['status'], 'pending', 'the summary write must not touch the status');
      await seedTarget();
    });

    it('cannot issue a no-op write through the summary branch', async () => {
      // `hasOnly` accepts an EMPTY diff, so without a "must change something" guard an
      // assistant could write a document unchanged. Stage 9's revoke path is exactly
      // that write when no exception is set.
      await seedTarget();
      await expectVerdict(
        'assistant PATCH users/{other} {hasException: false} with no change',
        patchUser(assistant, targetUid, { hasException: false }, ['hasException']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await seedTarget();
    });

    it('cannot grant or revoke the exception on its own (a user-management write)', async () => {
      await seedTarget({ hasException: true });
      await expectVerdict(
        'assistant PATCH users/{other} {hasException: false} alone',
        patchUser(assistant, targetUid, { hasException: false }, ['hasException']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      if (MODE === 'phase0') {
        assert.equal(
          (await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['hasException'],
          true,
          'a refused revoke must leave the exception in place',
        );
      }
      await seedTarget();
    });

    it('still cannot smuggle a user-management field or a granted exception into that summary write', async () => {
      await seedTarget();
      await expectVerdict(
        'assistant PATCH users/{employee} {lastOrderStatus, status: approved}',
        patchUser(assistant, targetUid, { lastOrderStatus: 'pending', status: 'approved' }, ['lastOrderStatus', 'status']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await seedTarget();
      await expectVerdict(
        'assistant PATCH users/{employee} {lastOrderStatus, hasException: true}',
        patchUser(assistant, targetUid, { lastOrderStatus: 'pending', hasException: true }, ['lastOrderStatus', 'hasException']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await seedTarget();
      await expectVerdict(
        'assistant PATCH users/{employee} {lastOrderId, role}',
        patchUser(assistant, targetUid, { lastOrderId: 'forged', role: 'admin' }, ['lastOrderId', 'role']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await seedTarget();
    });
  });

  // ================================================== employee / account limits

  describe('employee and unauthenticated restrictions (unchanged by Phase 0)', () => {
    it('lets an employee read only their own profile, order and request', async () => {
      await expectVerdict(
        'employee GET own users/{uid}',
        employee.client.getDocument(`users/${employeeUid}`),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      await expectVerdict(
        'employee GET own orders/{id}',
        employee.client.getDocument('orders/order-of-employee'),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      await expectVerdict(
        'employee GET own order_requests/{id}',
        employee.client.getDocument('order_requests/req-of-employee'),
        { baseline: 'allowed', phase0: 'allowed' },
      );
    });

    it('refuses an employee a foreign profile, the audit trail and every write', async () => {
      await expectVerdict(
        'employee GET foreign users/{uid}',
        employee.client.getDocument(`users/${targetUid}`),
        { baseline: 'denied', phase0: 'denied' },
      );
      await expectVerdict(
        'employee GET stock_logs/{id}',
        employee.client.getDocument('stock_logs/log-1'),
        { baseline: 'denied', phase0: 'denied' },
      );
      await expectVerdict(
        'employee PATCH own users/{uid} {role: admin}',
        patchUser(employee, employeeUid, { role: 'admin' }, ['role']),
        { baseline: 'denied', phase0: 'denied' },
      );
      await expectVerdict(
        'employee POST orders',
        employee.client.createDocument('orders', { userId: employeeUid, items: [], status: 'final' }, 'order-employee-attempt'),
        { baseline: 'denied', phase0: 'denied' },
      );
      await expectVerdict(
        'employee PATCH own order_requests/{id} {status}',
        employee.client.patchDocument('order_requests/req-of-employee', { status: 'approved' }, { updateMaskPaths: ['status'] }),
        { baseline: 'denied', phase0: 'denied' },
      );
    });

    it('allows only the exact pending employee profile shape for self-registration', async () => {
      await expectVerdict(
        'unprofiled account POST users/{self} employee/pending',
        fresh.client.createDocument(
          'users',
          { uid: freshUid, name: 'Fresh', employeeId: 'EMP-900', role: 'employee', status: 'pending', hasException: false },
          freshUid,
        ),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      const stored = await harness.readAsEmulatorOwner(`users/${freshUid}`);
      assert.equal(stored?.['role'], 'employee');
      assert.equal(stored?.['status'], 'pending');
      await harness.deleteDocument(`users/${freshUid}`);

      await expectVerdict(
        'unprofiled account POST users/{self} with an extra field',
        fresh.client.createDocument(
          'users',
          {
            uid: freshUid,
            name: 'Fresh',
            employeeId: 'EMP-900',
            role: 'employee',
            status: 'pending',
            hasException: false,
            isAdmin: true,
          },
          freshUid,
        ),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await harness.deleteDocument(`users/${freshUid}`);

      await expectVerdict(
        'unprofiled account POST users/{self} without employeeId',
        fresh.client.createDocument(
          'users',
          { uid: freshUid, name: 'Fresh', role: 'employee', status: 'pending', hasException: false },
          freshUid,
        ),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await harness.deleteDocument(`users/${freshUid}`);

      await expectVerdict(
        'unprofiled account POST users/{self} with an oversized name',
        fresh.client.createDocument(
          'users',
          {
            uid: freshUid,
            name: 'N'.repeat(121),
            employeeId: 'EMP-900',
            role: 'employee',
            status: 'pending',
            hasException: false,
          },
          freshUid,
        ),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await harness.deleteDocument(`users/${freshUid}`);

      await expectVerdict(
        'unprofiled account POST users/{self} with an oversized employeeId',
        fresh.client.createDocument(
          'users',
          {
            uid: freshUid,
            name: 'Fresh',
            employeeId: 'E'.repeat(65),
            role: 'employee',
            status: 'pending',
            hasException: false,
          },
          freshUid,
        ),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await harness.deleteDocument(`users/${freshUid}`);

      await expectVerdict(
        'unprofiled account POST users/{self} with a non-string name',
        fresh.client.createDocument(
          'users',
          {
            uid: freshUid,
            name: 7,
            employeeId: 'EMP-900',
            role: 'employee',
            status: 'pending',
            hasException: false,
          },
          freshUid,
        ),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await harness.deleteDocument(`users/${freshUid}`);
    });

    it('keeps the approved-only order-request submission rule', async () => {
      const submit = (session: ActorSession, requestId: string): Promise<unknown> => session.client.commitWrites([{
        relativePath: `order_requests/${requestId}`,
        data: {
          uid: session.uid,
          items: [{ medicineId: 'med-1', quantity: 1 }],
          status: 'pending',
          requestDate: SERVER_TIMESTAMP,
        },
        kind: 'create',
      }]);

      await expectVerdict(
        'approved employee POST order_requests',
        submit(employee, 'req-phase0-valid'),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      await expectVerdict(
        'pending account POST the same order_requests payload',
        submit(pending, 'req-phase0-pending-attempt'),
        { baseline: 'denied', phase0: 'denied' },
      );
    });

    it('refuses every unauthenticated users request', async () => {
      await expectRawVerdict(
        'anonymous GET users/{uid}',
        anonymousVerdictOf(`users/${targetUid}`, 'GET'),
        { baseline: 'denied', phase0: 'denied' },
      );
      await expectRawVerdict(
        'anonymous PATCH users/{uid} {status}',
        anonymousVerdictOf(`users/${targetUid}`, 'PATCH', {
          fields: { status: { stringValue: 'approved' } },
        }),
        { baseline: 'denied', phase0: 'denied' },
      );
      await expectRawVerdict(
        'anonymous DELETE users/{uid}',
        anonymousVerdictOf(`users/${targetUid}`, 'DELETE'),
        { baseline: 'denied', phase0: 'denied' },
      );
      assert.equal((await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['status'], 'pending');
    });
  });

  // ======================================== legacy profiles without uid / employeeId

  describe('legacy profiles without uid / employeeId (presence-tolerant summary guard)', () => {
    /**
     * A profile written before `uid` / `employeeId` were stored. The processor's masked
     * PATCH leaves absent keys absent, so the immutability guard must tolerate them -
     * without ever letting the summary write introduce either key.
     */
    const seedLegacyTarget = async (
      options: {
        readonly omitUid?: boolean;
        readonly omitEmployeeId?: boolean;
        readonly hasException?: boolean;
      } = {},
    ): Promise<void> => {
      const profile: Record<string, unknown> = {
        name: 'Legacy Target',
        role: 'employee',
        status: 'pending',
        hasException: options.hasException ?? false,
      };
      if (options.omitUid !== true) {
        profile['uid'] = targetUid;
      }
      if (options.omitEmployeeId !== true) {
        profile['employeeId'] = 'EMP-300';
      }
      await harness.seedDocument(`users/${targetUid}`, profile);
    };

    it('accepts the processing summary for a legacy profile missing uid', async () => {
      await seedLegacyTarget({ omitUid: true });
      await expectVerdict(
        'assistant PATCH legacy users/{no uid} {lastOrderId, lastOrderStatus}',
        patchUser(assistant, targetUid, { lastOrderId: 'order-legacy-1', lastOrderStatus: 'pending' }, [
          'lastOrderId',
          'lastOrderStatus',
        ]),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      const stored = await harness.readAsEmulatorOwner(`users/${targetUid}`);
      assert.equal(stored?.['lastOrderId'], 'order-legacy-1');
      assert.equal(stored?.['uid'], undefined, 'the summary write must not introduce uid');
      assert.equal(stored?.['employeeId'], 'EMP-300');
      await seedTarget();
    });

    it('accepts the processing summary for a legacy profile missing employeeId', async () => {
      await seedLegacyTarget({ omitEmployeeId: true });
      await expectVerdict(
        'assistant PATCH legacy users/{no employeeId} {lastOrderId, lastOrderStatus}',
        patchUser(assistant, targetUid, { lastOrderId: 'order-legacy-2', lastOrderStatus: 'pending' }, [
          'lastOrderId',
          'lastOrderStatus',
        ]),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      const stored = await harness.readAsEmulatorOwner(`users/${targetUid}`);
      assert.equal(stored?.['lastOrderId'], 'order-legacy-2');
      assert.equal(stored?.['employeeId'], undefined, 'the summary write must not introduce employeeId');
      assert.equal(stored?.['uid'], targetUid);
      await seedTarget();
    });

    it('accepts the processing summary for a legacy profile missing both keys', async () => {
      await seedLegacyTarget({ omitUid: true, omitEmployeeId: true });
      await expectVerdict(
        'assistant PATCH legacy users/{no uid, no employeeId} {lastOrderId, lastOrderStatus}',
        patchUser(assistant, targetUid, { lastOrderId: 'order-legacy-3', lastOrderStatus: 'pending' }, [
          'lastOrderId',
          'lastOrderStatus',
        ]),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      const stored = await harness.readAsEmulatorOwner(`users/${targetUid}`);
      assert.equal(stored?.['lastOrderId'], 'order-legacy-3');
      assert.equal(stored?.['uid'], undefined);
      assert.equal(stored?.['employeeId'], undefined);
      await seedTarget();
    });

    it('refuses to change an existing uid', async () => {
      await seedTarget();
      await expectVerdict(
        'assistant PATCH users/{other} {lastOrderId, uid: other}',
        patchUser(assistant, targetUid, { lastOrderId: 'order-legacy-4', uid: 'other-uid' }, ['lastOrderId', 'uid']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      if (MODE === 'phase0') {
        assert.equal((await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['uid'], targetUid);
      }
      await seedTarget();
    });

    it('refuses to change an existing employeeId', async () => {
      await seedTarget();
      await expectVerdict(
        'assistant PATCH users/{other} {lastOrderId, employeeId: EMP-999}',
        patchUser(assistant, targetUid, { lastOrderId: 'order-legacy-5', employeeId: 'EMP-999' }, [
          'lastOrderId',
          'employeeId',
        ]),
        { baseline: 'allowed', phase0: 'denied' },
      );
      if (MODE === 'phase0') {
        assert.equal((await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['employeeId'], 'EMP-300');
      }
      await seedTarget();
    });

    it('refuses to introduce a uid or employeeId that the legacy profile does not have', async () => {
      await seedLegacyTarget({ omitUid: true });
      await expectVerdict(
        'assistant PATCH legacy users/{no uid} {lastOrderId, uid}',
        patchUser(assistant, targetUid, { lastOrderId: 'order-legacy-6', uid: targetUid }, ['lastOrderId', 'uid']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      if (MODE === 'phase0') {
        assert.equal((await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['uid'], undefined);
      }
      await seedLegacyTarget({ omitEmployeeId: true });
      await expectVerdict(
        'assistant PATCH legacy users/{no employeeId} {lastOrderId, employeeId}',
        patchUser(assistant, targetUid, { lastOrderId: 'order-legacy-7', employeeId: 'EMP-999' }, [
          'lastOrderId',
          'employeeId',
        ]),
        { baseline: 'allowed', phase0: 'denied' },
      );
      if (MODE === 'phase0') {
        assert.equal((await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['employeeId'], undefined);
      }
      await seedTarget();
    });

    it('keeps role and status changes denied on a legacy profile', async () => {
      await seedLegacyTarget({ omitUid: true, omitEmployeeId: true });
      await expectVerdict(
        'assistant PATCH legacy users/{other} {lastOrderId, role: admin}',
        patchUser(assistant, targetUid, { lastOrderId: 'order-legacy-8', role: 'admin' }, ['lastOrderId', 'role']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await expectVerdict(
        'assistant PATCH legacy users/{other} {lastOrderId, status: approved}',
        patchUser(assistant, targetUid, { lastOrderId: 'order-legacy-9', status: 'approved' }, [
          'lastOrderId',
          'status',
        ]),
        { baseline: 'allowed', phase0: 'denied' },
      );
      const stored = await harness.readAsEmulatorOwner(`users/${targetUid}`);
      if (MODE === 'phase0') {
        assert.equal(stored?.['role'], 'employee');
        assert.equal(stored?.['status'], 'pending');
      }
      await seedTarget();
    });

    it('keeps the exception ungrantable on a legacy profile', async () => {
      await seedLegacyTarget({ omitUid: true, omitEmployeeId: true });
      await expectVerdict(
        'assistant PATCH legacy users/{other} {lastOrderId, hasException: true}',
        patchUser(assistant, targetUid, { lastOrderId: 'order-legacy-10', hasException: true }, [
          'lastOrderId',
          'hasException',
        ]),
        { baseline: 'allowed', phase0: 'denied' },
      );
      if (MODE === 'phase0') {
        assert.equal((await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['hasException'], false);
      }
      await seedTarget();
    });

    it('consumes an exception on a legacy profile only together with a new lastOrderId', async () => {
      await seedLegacyTarget({ omitUid: true, omitEmployeeId: true, hasException: true });
      await expectVerdict(
        'assistant PATCH legacy users/{other} {hasException: false} without a new lastOrderId',
        patchUser(assistant, targetUid, { hasException: false, lastOrderStatus: 'pending' }, [
          'hasException',
          'lastOrderStatus',
        ]),
        { baseline: 'allowed', phase0: 'denied' },
      );
      if (MODE === 'phase0') {
        assert.equal(
          (await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['hasException'],
          true,
          'a refused consumption must leave the exception in place',
        );
      }
      await expectVerdict(
        'assistant PATCH legacy users/{other} {hasException: false, lastOrderId}',
        patchUser(assistant, targetUid, { hasException: false, lastOrderId: 'order-legacy-11' }, [
          'hasException',
          'lastOrderId',
        ]),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      assert.equal((await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['hasException'], false);
      await seedTarget();
    });

    it('accepts the complete six-field processing update on a legacy profile', async () => {
      await seedLegacyTarget({ omitUid: true, omitEmployeeId: true, hasException: true });
      await expectVerdict(
        'assistant PATCH legacy users/{employee} order summary (all six fields)',
        patchUser(assistant, targetUid, {
          hasException: false,
          lastOrderId: 'order-legacy-12',
          lastOrderDate: FirestoreTimestamp.fromDate(new Date('2026-06-02T08:00:00Z')),
          lastOrderMonthYear: '06-2026',
          lastOrderStatus: 'pending',
          lastOrderIsException: false,
        }, ORDER_SUMMARY_MASK),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      const stored = await harness.readAsEmulatorOwner(`users/${targetUid}`);
      assert.equal(stored?.['lastOrderId'], 'order-legacy-12');
      assert.equal(stored?.['lastOrderMonthYear'], '06-2026');
      assert.equal(stored?.['hasException'], false);
      await seedTarget();
    });

    it('accepts the Android-compatible lastOrderStatus-only update on a legacy profile', async () => {
      await seedLegacyTarget({ omitEmployeeId: true });
      await expectVerdict(
        'assistant PATCH legacy users/{other} {lastOrderStatus}',
        patchUser(assistant, targetUid, { lastOrderStatus: 'completed' }, ['lastOrderStatus']),
        { baseline: 'allowed', phase0: 'allowed' },
      );
      assert.equal((await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['lastOrderStatus'], 'completed');
      await seedTarget();
    });

    it('still refuses an all-no-op summary write on a legacy profile', async () => {
      await seedLegacyTarget({ omitUid: true });
      await expectVerdict(
        'assistant PATCH legacy users/{other} {hasException: false} with no change',
        patchUser(assistant, targetUid, { hasException: false }, ['hasException']),
        { baseline: 'allowed', phase0: 'denied' },
      );
      await seedTarget();
    });
  });
});
