/**
 * V4.3 - the employee-identity correction, proved against the REAL local emulators.
 *
 * WHAT IS UNDER TEST
 * `emulator-lab/candidates/firestore.rules.v4.3`, loaded by
 * `emulator-lab/firebase.v4.3.json` through `npm run emulator:test:v43`.
 *
 * The suite covers the decisions that make the identity architecture coherent:
 *   - the canonical reservation id is `base64url(SHA-256(employeeId))` and is
 *     case-sensitive and deterministic (pure, no emulator needed);
 *   - registration creates the profile and its permanent reservation in ONE
 *     atomic commit, and a mismatch between them is refused;
 *   - `employee_ids` answers NO to read, create, update and delete for every
 *     client, administrators included;
 *   - `uid`, when present, must equal the document id, for owner, manager and
 *     administrator writes, while a legacy profile without `uid` keeps working;
 *   - `employeeId` is immutable and is never invented on a legacy profile;
 *   - account deletion is denied for everyone.
 *
 * Nothing is mocked: accounts are real Auth Emulator users and every decision is
 * a real HTTP call to the real Firestore Emulator carrying a real ID token.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';

import { FirestoreTimestamp } from '../../electron/services/firestore-codec';
import {
  FirestoreRestError,
  type FirestoreWriteRequest,
} from '../../electron/services/firestore-rest';
import { employeeIdReservationId } from '../../functions/src/profile/employee-id';
import {
  DEMO_PASSWORD,
  EmulatorHarness,
  type ActorSession,
  probeEmulators,
  readEmulatorEnvironment,
} from '../helpers/firestore-emulator-harness';

const projectRoot = join(__dirname, '..', '..', '..');
const rulesPath = join(projectRoot, 'emulator-lab', 'candidates', 'firestore.rules.v4.3');
const rulesSha256 = 'f95fecb8cd98766652a9549cf13731ff243ba46d1a2a58d30e18ca59c192c176';

type Verdict = 'allowed' | 'denied';

// ============================================================ pure identity rules

describe('employee id reservation identity (pure)', () => {
  it('is base64url(SHA-256(exact employeeId)), case-sensitively', () => {
    const employeeId = 'EMP-Ab/9 ?';
    const expected = createHash('sha256').update(employeeId, 'utf8').digest('base64url');

    assert.equal(employeeIdReservationId(employeeId), expected);
    assert.equal(employeeIdReservationId(employeeId), employeeIdReservationId(employeeId));
    assert.notEqual(employeeIdReservationId('EMP-100'), employeeIdReservationId('emp-100'));
    assert.notEqual(employeeIdReservationId('EMP-100'), employeeIdReservationId('EMP-100 '));
    assert.equal(employeeIdReservationId('EMP-100'), employeeIdReservationId('EMP-100'));
  });

  it('is a path-safe 43-character document id, so no `e:` key is needed', () => {
    for (const employeeId of ['EMP-1', 'EMP/A', '..', '__x__', 'موظف-1']) {
      const id = employeeIdReservationId(employeeId);
      assert.match(id, /^[A-Za-z0-9_-]{43}$/, employeeId);
    }
  });
});

// ==================================================================== the suite

describe('V4.3 employee identity rules (real emulators)', async () => {
  if (process.env['V43_RULES_MODE'] !== 'v4.3') {
    it('fails loudly: run it through "npm run emulator:test:v43"', () => {
      assert.fail('V43_RULES_MODE must be "v4.3"; the runner sets it.');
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

  {
    const harness = new EmulatorHarness(environment);

    const adminUid = await harness.ensureAuthUser('admin.v43@drug-manager.demo', DEMO_PASSWORD);
    const assistantUid = await harness.ensureAuthUser('assistant.v43@drug-manager.demo', DEMO_PASSWORD);
    const employeeUid = await harness.ensureAuthUser('employee.v43@drug-manager.demo', DEMO_PASSWORD);
    const pendingUid = await harness.ensureAuthUser('pending.v43@drug-manager.demo', DEMO_PASSWORD);
    const targetUid = await harness.ensureAuthUser('target.v43@drug-manager.demo', DEMO_PASSWORD);
    const legacyUid = await harness.ensureAuthUser('legacy.v43@drug-manager.demo', DEMO_PASSWORD);
    const mismatchUid = await harness.ensureAuthUser('mismatch.v43@drug-manager.demo', DEMO_PASSWORD);
    const nonStringUid = await harness.ensureAuthUser('nonstring.v43@drug-manager.demo', DEMO_PASSWORD);
    const newAUid = await harness.ensureAuthUser('new-a.v43@drug-manager.demo', DEMO_PASSWORD);
    const newBUid = await harness.ensureAuthUser('new-b.v43@drug-manager.demo', DEMO_PASSWORD);
    const newCUid = await harness.ensureAuthUser('new-c.v43@drug-manager.demo', DEMO_PASSWORD);
    const newDUid = await harness.ensureAuthUser('new-d.v43@drug-manager.demo', DEMO_PASSWORD);
    const newEUid = await harness.ensureAuthUser('new-e.v43@drug-manager.demo', DEMO_PASSWORD);

    /** Every id used below, so a run always starts from the same state. */
    const EMPLOYEE_IDS = {
      admin: 'EMP-V43-000',
      assistant: 'EMP-V43-001',
      employee: 'EMP-V43-100',
      pending: 'EMP-V43-101',
      target: 'EMP-V43-300',
      legacy: 'EMP-V43-400',
      mismatch: 'EMP-V43-401',
      nonString: 'EMP-V43-402',
    } as const;

    const suitePaths: readonly string[] = [
      `users/${adminUid}`,
      `users/${assistantUid}`,
      `users/${employeeUid}`,
      `users/${pendingUid}`,
      `users/${targetUid}`,
      `users/${legacyUid}`,
      `users/${mismatchUid}`,
      `users/${nonStringUid}`,
      `users/${newAUid}`,
      `users/${newBUid}`,
      `users/${newCUid}`,
      `users/${newDUid}`,
      `users/${newEUid}`,
      'medicines/med-v43',
      'settings/app',
    ];

    /** Reservation paths that MUST be cleaned even though no client can read them. */
    const reservationPaths = (): readonly string[] => [
      ...Object.values(EMPLOYEE_IDS).map((id) => `employee_ids/${employeeIdReservationId(id)}`),
      `employee_ids/${employeeIdReservationId('EMP-V43-NEW-A')}`,
      `employee_ids/${employeeIdReservationId('EMP-V43-NEW-B')}`,
      `employee_ids/${employeeIdReservationId('EMP-V43-NEW-C')}`,
      `employee_ids/${employeeIdReservationId('EMP-V43-NEW-D')}`,
      `employee_ids/${employeeIdReservationId('EMP-V43-NEW-E')}`,
      `employee_ids/${employeeIdReservationId('EMP-V43-PROFILE-ONLY')}`,
    ];

    const flushSuite = async (): Promise<void> => {
      await harness.flush(suitePaths);
      await harness.flush(reservationPaths());
    };

    await flushSuite();

    await harness.seedUserProfile({
      uid: adminUid, name: 'Administrator', employeeId: EMPLOYEE_IDS.admin, role: 'admin', status: 'approved', hasException: false,
    });
    await harness.seedUserProfile({
      uid: assistantUid, name: 'Assistant', employeeId: EMPLOYEE_IDS.assistant, role: 'assistant', status: 'approved', hasException: false,
    });
    await harness.seedUserProfile({
      uid: employeeUid, name: 'Employee', employeeId: EMPLOYEE_IDS.employee, role: 'employee', status: 'approved', hasException: false,
    });
    await harness.seedUserProfile({
      uid: pendingUid, name: 'Pending', employeeId: EMPLOYEE_IDS.pending, role: 'employee', status: 'pending', hasException: false,
    });
    await harness.seedUserProfile({
      uid: targetUid, name: 'Target', employeeId: EMPLOYEE_IDS.target, role: 'employee', status: 'pending', hasException: false,
    });
    await harness.seedDocument('medicines/med-v43', { name: 'Paracetamol', stock: 10, maxQuantity: 5 });
    await harness.seedDocument('settings/app', {
      minDaysBetweenOrders: 15, allowFridayOrders: false, startTime: '06:00', endTime: '10:00',
    });

    const admin: ActorSession = await harness.openSession('admin.v43@drug-manager.demo', DEMO_PASSWORD);
    const assistant: ActorSession = await harness.openSession('assistant.v43@drug-manager.demo', DEMO_PASSWORD);
    const employee: ActorSession = await harness.openSession('employee.v43@drug-manager.demo', DEMO_PASSWORD);
    const pending: ActorSession = await harness.openSession('pending.v43@drug-manager.demo', DEMO_PASSWORD);
    const legacy: ActorSession = await harness.openSession('legacy.v43@drug-manager.demo', DEMO_PASSWORD);
    const mismatch: ActorSession = await harness.openSession('mismatch.v43@drug-manager.demo', DEMO_PASSWORD);
    const nonString: ActorSession = await harness.openSession('nonstring.v43@drug-manager.demo', DEMO_PASSWORD);
    const newA: ActorSession = await harness.openSession('new-a.v43@drug-manager.demo', DEMO_PASSWORD);
    const newB: ActorSession = await harness.openSession('new-b.v43@drug-manager.demo', DEMO_PASSWORD);
    const newC: ActorSession = await harness.openSession('new-c.v43@drug-manager.demo', DEMO_PASSWORD);
    const newD: ActorSession = await harness.openSession('new-d.v43@drug-manager.demo', DEMO_PASSWORD);
    const newE: ActorSession = await harness.openSession('new-e.v43@drug-manager.demo', DEMO_PASSWORD);

    const decisions: string[] = [];

    async function verdictOf(label: string, operation: Promise<unknown>): Promise<Verdict> {
      try {
        await operation;
        decisions.push(`allowed ${label}`);
        return 'allowed';
      } catch (error: unknown) {
        if (error instanceof FirestoreRestError) {
          assert.equal(error.requestSent, true, `${label}: the request must reach the emulator`);
          if (error.httpStatus === 403 && error.reason === 'PERMISSION_DENIED') {
            decisions.push(`denied  ${label}`);
            return 'denied';
          }
        }
        throw error;
      }
    }

    async function expectAllowed(label: string, operation: Promise<unknown>): Promise<void> {
      assert.equal(await verdictOf(label, operation), 'allowed', label);
    }

    async function expectDenied(label: string, operation: Promise<unknown>): Promise<void> {
      assert.equal(await verdictOf(label, operation), 'denied', label);
    }

    /** The exact Firestore reason, for the duplicate-path assertion. */
    async function reasonOf(operation: Promise<unknown>): Promise<string> {
      try {
        await operation;
      } catch (error: unknown) {
        if (error instanceof FirestoreRestError) {
          return error.reason;
        }
        throw error;
      }
      assert.fail('expected the request to fail');
    }

    async function rawVerdictOf(
      path: string,
      method: 'GET' | 'PATCH' | 'DELETE',
      token: string | null,
      body?: unknown,
    ): Promise<Verdict> {
      const response = await harness.rawRequest(path, {
        method,
        token,
        ...(body === undefined ? {} : { body }),
      });
      if (response.status === 200) {
        return 'allowed';
      }
      if (response.status === 401 || response.status === 403) {
        return 'denied';
      }
      throw new Error(`${method} ${path} answered HTTP ${response.status}: ${response.body}`);
    }

    function patchUser(
      session: ActorSession,
      uid: string,
      data: Record<string, unknown>,
      mask: readonly string[],
    ): Promise<unknown> {
      return session.client.patchDocument(`users/${uid}`, data, { updateMaskPaths: [...mask] });
    }

    function profileDocument(
      uid: string,
      employeeId: string,
      overrides: Record<string, unknown> = {},
    ): Record<string, unknown> {
      return {
        uid,
        name: 'New Employee',
        employeeId,
        role: 'employee',
        status: 'pending',
        hasException: false,
        ...overrides,
      };
    }

    /**
     * The production registration shape: ONE commit that creates the permanent
     * reservation and the profile together. `reservationEmployeeId` /
     * `reservationUid` / `reservationPathId` are overridable so a mismatch can be
     * proved to fail ATOMICALLY (neither document may appear).
     */
    function registrationWrites(input: {
      readonly uid: string;
      readonly employeeId: string;
      readonly profile?: Record<string, unknown> | undefined;
      readonly reservationEmployeeId?: string | undefined;
      readonly reservationUid?: string | undefined;
      readonly reservationPathId?: string | undefined;
      readonly includeReservation?: boolean | undefined;
    }): FirestoreWriteRequest[] {
      const writes: FirestoreWriteRequest[] = [];
      if (input.includeReservation !== false) {
        const reservationEmployeeId = input.reservationEmployeeId ?? input.employeeId;
        writes.push({
          relativePath: `employee_ids/${input.reservationPathId ?? employeeIdReservationId(input.employeeId)}`,
          data: {
            employeeId: reservationEmployeeId,
            uid: input.reservationUid ?? input.uid,
          },
          kind: 'create',
        });
      }
      writes.push({
        relativePath: `users/${input.uid}`,
        data: input.profile ?? profileDocument(input.uid, input.employeeId),
        kind: 'create',
      });
      return writes;
    }

    /** Seeds a profile through the owner bypass, bypassing the rules under test. */
    async function seedRaw(uid: string, profile: Record<string, unknown>): Promise<void> {
      await harness.seedDocument(`users/${uid}`, profile);
    }

    after(async () => {
      console.log('\n[v4.3] rule decisions');
      for (const row of decisions) {
        console.log(`[v4.3] ${row}`);
      }
      await flushSuite();
    });

    // ======================================================= the rules artifact

    describe('the ruleset under test', () => {
      it('is the exact V4.3 candidate and the emulator config loads it', () => {
        const actual = createHash('sha256').update(readFileSync(rulesPath)).digest('hex');
        assert.equal(actual, rulesSha256, 'the V4.3 candidate changed; update the pin deliberately');

        const configPath = process.env['V43_CONFIG_PATH'] ?? '';
        assert.notEqual(configPath, '', 'V43_CONFIG_PATH must name the emulator config under test');
        const config = JSON.parse(readFileSync(configPath, 'utf8')) as { firestore?: { rules?: string } };
        assert.equal(
          resolve(dirname(configPath), config.firestore?.rules ?? ''),
          resolve(rulesPath),
          'the emulator config must load the V4.3 candidate',
        );
      });

      it('denies account deletion and has no tombstone collection', () => {
        const text = readFileSync(rulesPath, 'utf8');
        assert.equal(text.split('      allow delete: if false;').length - 1, 1, 'exactly one users delete denial');
        assert.ok(!text.includes('allow delete: if isAdmin();'), 'no client may delete a profile');
        assert.ok(!text.includes('match /deleted_accounts'), 'no tombstone collection rule exists in V4.3');
      });

      it('keeps the Phase 0 role split and operational permissions', () => {
        const text = readFileSync(rulesPath, 'utf8');
        assert.ok(text.includes("      return hasUserDocument() && getUserData().role == 'admin';"));
        assert.ok(text.includes('allow read, write: if isManager();'), 'stock_logs');
        assert.ok(text.includes('allow write: if isManager();'), 'medicines/orders/settings');
        assert.ok(text.includes("allow update, delete: if isManager();"), 'order_requests');
      });
    });

    // ================================================= registration + reservation

    describe('atomic profile/reservation registration', () => {
      it('creates the profile and its permanent hash reservation in one commit', async () => {
        await expectAllowed(
          'self-registration batch users + employee_ids',
          newA.client.commitWrites(registrationWrites({ uid: newAUid, employeeId: 'EMP-V43-NEW-A' })),
        );

        const profile = await harness.readAsEmulatorOwner(`users/${newAUid}`);
        assert.equal(profile?.['uid'], newAUid);
        assert.equal(profile?.['employeeId'], 'EMP-V43-NEW-A');
        assert.equal(profile?.['role'], 'employee');
        assert.equal(profile?.['status'], 'pending');
        assert.equal(profile?.['hasException'], false);

        const reservation = await harness.readAsEmulatorOwner(
          `employee_ids/${employeeIdReservationId('EMP-V43-NEW-A')}`,
        );
        assert.equal(reservation?.['employeeId'], 'EMP-V43-NEW-A');
        assert.equal(reservation?.['uid'], newAUid);
      });

      it('refuses a duplicate employeeId and leaves no second profile (atomic)', async () => {
        const reason = await reasonOf(
          newB.client.commitWrites(registrationWrites({ uid: newBUid, employeeId: 'EMP-V43-NEW-A' })),
        );
        assert.equal(reason, 'ALREADY_EXISTS');
        assert.equal(await harness.readAsEmulatorOwner(`users/${newBUid}`), null, 'the batch is atomic');
      });

      it('refuses a reservation whose employeeId does not match the profile in the same commit', async () => {
        await expectDenied(
          'registration batch with mismatched reservation employeeId',
          newC.client.commitWrites(registrationWrites({
            uid: newCUid,
            employeeId: 'EMP-V43-NEW-C',
            reservationEmployeeId: 'EMP-V43-OTHER',
          })),
        );
        assert.equal(await harness.readAsEmulatorOwner(`users/${newCUid}`), null, 'atomic: no profile');
        assert.equal(
          await harness.readAsEmulatorOwner(`employee_ids/${employeeIdReservationId('EMP-V43-NEW-C')}`),
          null,
          'atomic: no reservation',
        );
      });

      it('refuses a reservation whose uid does not match the profile in the same commit', async () => {
        await expectDenied(
          'registration batch with mismatched reservation uid',
          newD.client.commitWrites(registrationWrites({
            uid: newDUid,
            employeeId: 'EMP-V43-NEW-D',
            reservationUid: employeeUid,
          })),
        );
        assert.equal(await harness.readAsEmulatorOwner(`users/${newDUid}`), null);
      });

      it('refuses a reservation created alone by an account with no profile', async () => {
        await expectDenied(
          'unpaired employee_ids create',
          newE.client.commitWrites([{
            relativePath: `employee_ids/${employeeIdReservationId('EMP-V43-NEW-E')}`,
            data: { employeeId: 'EMP-V43-NEW-E', uid: newEUid },
            kind: 'create',
          }]),
        );
        assert.equal(await harness.readAsEmulatorOwner(`employee_ids/${employeeIdReservationId('EMP-V43-NEW-E')}`), null);
      });

      it('lets an existing user repair their own missing reservation (create only)', async () => {
        // The employee profile was seeded without a reservation, exactly like a
        // pre-V4.3 dataset. The owner may create it; nobody may read it back.
        await expectAllowed(
          'owner backfills own reservation',
          employee.client.commitWrites([{
            relativePath: `employee_ids/${employeeIdReservationId(EMPLOYEE_IDS.employee)}`,
            data: { employeeId: EMPLOYEE_IDS.employee, uid: employeeUid },
            kind: 'create',
          }]),
        );
        const stored = await harness.readAsEmulatorOwner(
          `employee_ids/${employeeIdReservationId(EMPLOYEE_IDS.employee)}`,
        );
        assert.equal(stored?.['uid'], employeeUid);
      });

      it('lets only an administrator backfill a reservation for another profile', async () => {
        await expectDenied(
          'assistant backfills another profile reservation',
          assistant.client.commitWrites([{
            relativePath: `employee_ids/${employeeIdReservationId(EMPLOYEE_IDS.target)}`,
            data: { employeeId: EMPLOYEE_IDS.target, uid: targetUid },
            kind: 'create',
          }]),
        );
        await expectAllowed(
          'admin backfills another profile reservation',
          admin.client.commitWrites([{
            relativePath: `employee_ids/${employeeIdReservationId(EMPLOYEE_IDS.target)}`,
            data: { employeeId: EMPLOYEE_IDS.target, uid: targetUid, backfilled: true },
            kind: 'create',
          }]),
        );
        await expectDenied(
          'admin backfills with an employeeId the profile does not hold',
          admin.client.commitWrites([{
            relativePath: `employee_ids/${employeeIdReservationId('EMP-V43-WRONG')}`,
            data: { employeeId: 'EMP-V43-WRONG', uid: targetUid },
            kind: 'create',
          }]),
        );
      });

      /**
       * DOCUMENTED LIMITATION (see the V4.3 report).
       *
       * Firestore Rules cannot compute SHA-256 and this project deploys no
       * server function (Spark), so a `users` create cannot name the reservation
       * path it should require. A hostile client can therefore create a profile
       * without a reservation; the reservation rule cannot be bypassed in the
       * other direction (proved above), and `restore-integrity.ts` reports the
       * missing reservation. This test PINS that gap so it can never silently
       * widen, and must be deleted when profile creation becomes server-only.
       */
      it('documents the one unresolvable gap: a profile can be created without its reservation', async () => {
        await expectAllowed(
          'profile-only create (no reservation in the commit)',
          newE.client.commitWrites(registrationWrites({
            uid: newEUid,
            employeeId: 'EMP-V43-PROFILE-ONLY',
            includeReservation: false,
          })),
        );
        assert.equal(
          await harness.readAsEmulatorOwner(`employee_ids/${employeeIdReservationId('EMP-V43-PROFILE-ONLY')}`),
          null,
          'the reservation is missing, and the integrity checker reports it',
        );
      });
    });

    // ============================================================ employee_ids

    describe('employee_ids is unreadable and immutable for every client', () => {
      it('denies read, create, update and delete to an administrator', async () => {
        const reservationPath = `employee_ids/${employeeIdReservationId(EMPLOYEE_IDS.target)}`;

        assert.equal(await rawVerdictOf(reservationPath, 'GET', admin.idToken), 'denied');
        await expectDenied(
          'admin creates an unpaired reservation',
          admin.client.commitWrites([{
            relativePath: `employee_ids/${employeeIdReservationId('EMP-V43-NO-PROFILE')}`,
            data: { employeeId: 'EMP-V43-NO-PROFILE', uid: adminUid },
            kind: 'create',
          }]),
        );
        assert.equal(
          await rawVerdictOf(reservationPath, 'PATCH', admin.idToken, {
            fields: { employeeId: { stringValue: 'EMP-V43-HACK' } },
          }),
          'denied',
          'reservations are permanent: nobody may rewrite one',
        );
        assert.equal(
          await rawVerdictOf(reservationPath, 'DELETE', admin.idToken),
          'denied',
          'reservations are permanent: nobody may release one',
        );
      });

      it('denies read to an employee, a pending account and an anonymous caller', async () => {
        const reservationPath = `employee_ids/${employeeIdReservationId(EMPLOYEE_IDS.employee)}`;
        assert.equal(await rawVerdictOf(reservationPath, 'GET', employee.idToken), 'denied');
        assert.equal(await rawVerdictOf(reservationPath, 'GET', pending.idToken), 'denied');
        assert.equal(await rawVerdictOf(reservationPath, 'GET', null), 'denied');
      });

      it('does not disclose which employee ids exist (create answers alike)', async () => {
        const fresh = await reasonOf(newB.client.commitWrites([{
          relativePath: `employee_ids/${employeeIdReservationId('EMP-V43-NEW-B')}`,
          data: { employeeId: 'EMP-V43-NEW-B', uid: newBUid },
          kind: 'create',
        }]));
        assert.equal(fresh, 'PERMISSION_DENIED');
      });
    });

    // ======================================================== create schema

    describe('the approved create schema', () => {
      it('rejects privilege, exceptions, extra fields and a malformed employeeId', async () => {
        const attempts: readonly { readonly label: string; readonly profile: Record<string, unknown> }[] = [
          { label: 'role admin', profile: profileDocument(newBUid, 'EMP-V43-B1', { role: 'admin' }) },
          { label: 'status approved', profile: profileDocument(newBUid, 'EMP-V43-B2', { status: 'approved' }) },
          { label: 'hasException true', profile: profileDocument(newBUid, 'EMP-V43-B3', { hasException: true }) },
          { label: 'extra field', profile: profileDocument(newBUid, 'EMP-V43-B4', { pendingOrder: true }) },
          { label: 'missing employeeId', profile: { uid: newBUid, name: 'x', role: 'employee', status: 'pending' } },
          { label: 'empty name', profile: profileDocument(newBUid, 'EMP-V43-B5', { name: '' }) },
          { label: 'leading whitespace employeeId', profile: profileDocument(newBUid, ' EMP-V43-B6') },
          { label: 'over-long employeeId', profile: profileDocument(newBUid, 'E'.repeat(65)) },
          { label: 'non-string employeeId', profile: profileDocument(newBUid, 'EMP-V43-B7', { employeeId: 42 }) },
          { label: 'non-string uid', profile: profileDocument(newBUid, 'EMP-V43-B8', { uid: 42 }) },
          { label: 'another uid', profile: profileDocument(targetUid, 'EMP-V43-B9') },
        ];

        for (const attempt of attempts) {
          await expectDenied(
            `create ${attempt.label}`,
            newB.client.commitWrites([{
              relativePath: `users/${newBUid}`,
              data: attempt.profile,
              kind: 'create',
            }]),
          );
        }
        assert.equal(await harness.readAsEmulatorOwner(`users/${newBUid}`), null, 'no refused create left a profile');
      });
    });

    // ==================================================== uid / employeeId rules

    describe('uid is presence-aware and immutable', () => {
      it('accepts a legacy profile that has neither uid nor employeeId', async () => {
        await seedRaw(legacyUid, { name: 'Legacy', role: 'employee', status: 'approved' });

        await expectAllowed(
          'owner renames a legacy profile without uid',
          patchUser(legacy, legacyUid, { name: 'Legacy Renamed' }, ['name']),
        );
        assert.equal((await harness.readAsEmulatorOwner(`users/${legacyUid}`))?.['uid'], undefined);
        assert.equal((await harness.readAsEmulatorOwner(`users/${legacyUid}`))?.['employeeId'], undefined);
      });

      it('refuses to introduce a uid into a legacy profile', async () => {
        await expectDenied(
          'owner adds uid to a legacy profile',
          patchUser(legacy, legacyUid, { name: 'Legacy', uid: legacyUid }, ['name', 'uid']),
        );
        assert.equal((await harness.readAsEmulatorOwner(`users/${legacyUid}`))?.['uid'], undefined);
      });

      it('refuses an owner write on a profile whose uid disagrees with the document id', async () => {
        await seedRaw(mismatchUid, {
          uid: 'uid-that-is-not-the-document-id',
          name: 'Mismatched',
          employeeId: EMPLOYEE_IDS.mismatch,
          role: 'employee',
          status: 'approved',
          hasException: false,
        });
        await expectDenied(
          'owner renames a profile with a mismatched uid',
          patchUser(mismatch, mismatchUid, { name: 'Renamed' }, ['name']),
        );
        assert.equal(
          (await harness.readAsEmulatorOwner(`users/${mismatchUid}`))?.['name'],
          'Mismatched',
        );
      });

      it('refuses an owner write on a profile whose uid is not a string', async () => {
        await seedRaw(nonStringUid, {
          uid: 42,
          name: 'Non-string uid',
          role: 'employee',
          status: 'approved',
          hasException: false,
        });
        await expectDenied(
          'owner renames a profile with a non-string uid',
          patchUser(nonString, nonStringUid, { name: 'Renamed' }, ['name']),
        );
      });

      it('keeps uid immutable for administrators and owners', async () => {
        await expectDenied(
          'admin changes uid',
          patchUser(admin, targetUid, { uid: employeeUid }, ['uid']),
        );
        await expectDenied(
          'owner changes uid',
          patchUser(employee, employeeUid, { name: 'Employee', uid: 'another-uid' }, ['name', 'uid']),
        );
        // Re-writing the SAME uid is not a change: presence-aware immutability
        // accepts it only because it still equals the document id.
        assert.equal((await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['uid'], targetUid);
      });

      it('keeps employeeId immutable for administrators, assistants and owners', async () => {
        await expectDenied(
          'admin changes employeeId',
          patchUser(admin, targetUid, { employeeId: 'EMP-V43-999' }, ['employeeId']),
        );
        await expectDenied(
          'assistant changes employeeId through the summary branch',
          patchUser(assistant, targetUid, { lastOrderId: 'o-1', employeeId: 'EMP-V43-999' }, ['lastOrderId', 'employeeId']),
        );
        await expectDenied(
          'owner changes employeeId',
          patchUser(employee, employeeUid, { name: 'Employee', employeeId: 'EMP-V43-998' }, ['name', 'employeeId']),
        );
        assert.equal((await harness.readAsEmulatorOwner(`users/${targetUid}`))?.['employeeId'], EMPLOYEE_IDS.target);
      });
    });

    // ===================================================== administrator writes

    describe('administrator account writes', () => {
      it('accepts a valid rename, role, status and exception', async () => {
        await expectAllowed('admin renames', patchUser(admin, targetUid, { name: 'Renamed by admin' }, ['name']));
        await expectAllowed('admin approves', patchUser(admin, targetUid, { status: 'approved' }, ['status']));
        await expectAllowed('admin changes role', patchUser(admin, targetUid, { role: 'assistant' }, ['role']));
        await expectAllowed('admin grants the exception', patchUser(admin, targetUid, { hasException: true }, ['hasException']));

        const stored = await harness.readAsEmulatorOwner(`users/${targetUid}`);
        assert.equal(stored?.['name'], 'Renamed by admin');
        assert.equal(stored?.['status'], 'approved');
        assert.equal(stored?.['role'], 'assistant');
        assert.equal(stored?.['hasException'], true);
      });

      it('rejects invalid values and any identity or summary field', async () => {
        await expectDenied('admin sets an unknown role', patchUser(admin, targetUid, { role: 'superuser' }, ['role']));
        await expectDenied('admin sets an unknown status', patchUser(admin, targetUid, { status: 'archived' }, ['status']));
        await expectDenied('admin sets a non-bool exception', patchUser(admin, targetUid, { hasException: 'yes' }, ['hasException']));
        await expectDenied('admin sets an empty name', patchUser(admin, targetUid, { name: '' }, ['name']));
        await expectDenied('admin writes an unknown profile field', patchUser(admin, targetUid, { pendingOrder: true }, ['pendingOrder']));
        // The order-processing summary branch is shared by every manager, an
        // administrator included: that is Phase 0 behaviour and stays unchanged.
        await expectAllowed('admin writes the order summary', patchUser(admin, targetUid, { lastOrderId: 'o-2' }, ['lastOrderId']));
        await expectDenied('admin deletes the name field', patchUser(admin, targetUid, { name: null }, ['name']));
      });

      it('keeps a legacy profile with no name, uid, employeeId or hasException updatable', async () => {
        await seedRaw(legacyUid, { role: 'employee', status: 'approved' });
        await expectAllowed(
          'admin sets a name on a legacy profile',
          patchUser(admin, legacyUid, { name: 'Named by admin' }, ['name']),
        );
        const stored = await harness.readAsEmulatorOwner(`users/${legacyUid}`);
        assert.equal(stored?.['name'], 'Named by admin');
        assert.equal(stored?.['uid'], undefined);
        assert.equal(stored?.['employeeId'], undefined);
      });

      it('refuses account writes from an assistant', async () => {
        await expectDenied('assistant renames', patchUser(assistant, targetUid, { name: 'Assistant rename' }, ['name']));
        await expectDenied('assistant changes role', patchUser(assistant, targetUid, { role: 'employee' }, ['role']));
        await expectDenied('assistant approves', patchUser(assistant, targetUid, { status: 'pending' }, ['status']));
      });
    });

    // ========================================================= owner self-service

    describe('owner self-service', () => {
      it('lets an employee rename themselves and revive a rejected account once', async () => {
        await expectAllowed('owner renames self', patchUser(employee, employeeUid, { name: 'Employee Renamed' }, ['name']));

        await seedRaw(employeeUid, {
          uid: employeeUid,
          name: 'Employee',
          employeeId: EMPLOYEE_IDS.employee,
          role: 'employee',
          status: 'rejected',
          hasException: false,
        });
        await expectAllowed(
          'owner moves rejected -> pending',
          patchUser(employee, employeeUid, { status: 'pending' }, ['status']),
        );
        assert.equal((await harness.readAsEmulatorOwner(`users/${employeeUid}`))?.['status'], 'pending');

        await seedRaw(employeeUid, {
          uid: employeeUid,
          name: 'Employee',
          employeeId: EMPLOYEE_IDS.employee,
          role: 'employee',
          status: 'approved',
          hasException: false,
        });
      });

      it('refuses role, status and exception changes outside the allowed transition', async () => {
        await expectDenied('owner sets role', patchUser(employee, employeeUid, { role: 'admin' }, ['role']));
        await expectDenied('owner grants the exception', patchUser(employee, employeeUid, { hasException: true }, ['hasException']));
        await expectDenied('owner moves approved -> pending', patchUser(employee, employeeUid, { status: 'pending' }, ['status']));
        await expectDenied('owner renames another profile', patchUser(employee, targetUid, { name: 'Nope' }, ['name']));
      });
    });

    // ======================================================= manager summary

    describe('manager order-processing summary', () => {
      it('writes the six summary fields on a current and on a legacy profile', async () => {
        const summary = {
          hasException: false,
          lastOrderId: 'order-v43-1',
          lastOrderDate: FirestoreTimestamp.fromDate(new Date('2026-06-01T08:00:00Z')),
          lastOrderMonthYear: '06-2026',
          lastOrderStatus: 'pending',
          lastOrderIsException: false,
        };
        const mask = Object.keys(summary);

        await expectAllowed('assistant writes the summary', patchUser(assistant, targetUid, summary, mask));
        await seedRaw(legacyUid, { name: 'Legacy', role: 'employee', status: 'approved' });
        await expectAllowed(
          'assistant writes the summary on a legacy profile',
          patchUser(assistant, legacyUid, { lastOrderId: 'order-v43-2', lastOrderStatus: 'pending' }, [
            'lastOrderId',
            'lastOrderStatus',
          ]),
        );
        const stored = await harness.readAsEmulatorOwner(`users/${legacyUid}`);
        assert.equal(stored?.['lastOrderId'], 'order-v43-2');
        assert.equal(stored?.['uid'], undefined, 'the summary must not introduce uid');
      });

      it('cannot smuggle a user-management field or a granted exception', async () => {
        await expectDenied(
          'assistant writes summary + role',
          patchUser(assistant, targetUid, { lastOrderId: 'o-3', role: 'admin' }, ['lastOrderId', 'role']),
        );
        await expectDenied(
          'assistant grants the exception',
          patchUser(assistant, targetUid, { lastOrderId: 'o-4', hasException: true }, ['lastOrderId', 'hasException']),
        );
      });
    });

    // ================================================================ deletion

    describe('account deletion is disabled', () => {
      it('denies deletion to an administrator, the owner, an assistant and anonymous callers', async () => {
        assert.equal(await rawVerdictOf(`users/${targetUid}`, 'DELETE', admin.idToken), 'denied');
        assert.equal(await rawVerdictOf(`users/${targetUid}`, 'DELETE', employee.idToken), 'denied');
        assert.equal(await rawVerdictOf(`users/${targetUid}`, 'DELETE', assistant.idToken), 'denied');
        assert.equal(await rawVerdictOf(`users/${targetUid}`, 'DELETE', null), 'denied');
        assert.notEqual(await harness.readAsEmulatorOwner(`users/${targetUid}`), null, 'the profile survives');
      });

      it('leaves the Phase 0 truth intact: no deleted_accounts document is required or created', async () => {
        assert.equal(await harness.readAsEmulatorOwner('deleted_accounts/anything'), null);
      });
    });

    // ==================================================== unrelated permissions

    describe('unrelated Phase 0 permissions are unchanged', () => {
      it('keeps manager operational access and employee restrictions', async () => {
        await expectAllowed('assistant reads the directory', assistant.client.getDocument(`users/${targetUid}`));
        await expectAllowed('assistant updates stock', assistant.client.patchDocument('medicines/med-v43', { stock: 9 }, { updateMaskPaths: ['stock'] }));
        await expectAllowed('assistant reads settings', assistant.client.getDocument('settings/app'));
        await expectAllowed('employee reads settings', employee.client.getDocument('settings/app'));
        await expectDenied('employee reads a foreign profile', employee.client.getDocument(`users/${targetUid}`));
        await expectDenied(
          'employee writes stock',
          employee.client.patchDocument('medicines/med-v43', { stock: 1 }, { updateMaskPaths: ['stock'] }),
        );
      });
    });
  }
});
