const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const {
  MAX_EMPLOYEE_ID_LENGTH,
  employeeIdReservationId,
  parseEmployeeId,
} = require('../lib/profile/employee-id.js');
const {
  buildNewUserProfile,
  parseProfileCreationInput,
} = require('../lib/profile/profile-creation.js');
const { planEmployeeIdIndex } = require('../lib/maintenance/employee-id-index.js');

const CALLER = { uid: 'caller-uid', role: null };
const ADMIN = { uid: 'admin-uid', role: 'admin' };
const ASSISTANT = { uid: 'assistant-uid', role: 'assistant' };

function errorOf(action) {
  try {
    action();
  } catch (error) {
    return error;
  }
  assert.fail('expected a ProfileCreationError');
}

describe('employee-id canonicalisation', () => {
  it('accepts the exact stored form and rejects surrounding whitespace', () => {
    assert.equal(parseEmployeeId('EMP-100'), 'EMP-100');
    assert.equal(parseEmployeeId('S15-ADMIN'), 'S15-ADMIN');
    assert.equal(parseEmployeeId('0000'), '0000');

    for (const bad of [' EMP-100', 'EMP-100 ', 'EMP 100\t']) {
      assert.equal(errorOf(() => parseEmployeeId(bad)).code, 'invalid-employee-id', bad);
    }
  });

  it('rejects non-strings, empty ids, control characters and over-long ids', () => {
    const cases = [undefined, null, 42, '', 'x'.repeat(MAX_EMPLOYEE_ID_LENGTH + 1), 'a\u0000b'];
    for (const value of cases) {
      assert.equal(errorOf(() => parseEmployeeId(value)).code, 'invalid-employee-id');
    }
  });

  it('keeps case-sensitivity explicit rather than inventing folding', () => {
    assert.notEqual(
      employeeIdReservationId('EMP-100'),
      employeeIdReservationId('emp-100'),
    );
  });

  it('derives a deterministic, path-safe reservation id', () => {
    const id = employeeIdReservationId('EMP/100 ?');
    assert.equal(id, employeeIdReservationId('EMP/100 ?'));
    assert.equal(/^[A-Za-z0-9_-]+$/.test(id), true, 'reservation ids must be safe document ids');
  });
});

describe('profile-creation decisions', () => {
  it('forces employee/pending for self-registration', () => {
    const command = parseProfileCreationInput(CALLER, { name: '  موظف  ', employeeId: 'EMP-1' });
    assert.deepEqual(command, {
      targetUid: 'caller-uid',
      name: 'موظف',
      employeeId: 'EMP-1',
      role: 'employee',
      status: 'pending',
    });
  });

  it('refuses a self-registration that asks for privilege', () => {
    for (const payload of [
      { name: 'x', employeeId: 'E-1', role: 'admin' },
      { name: 'x', employeeId: 'E-1', role: 'assistant' },
      { name: 'x', employeeId: 'E-1', status: 'approved' },
    ]) {
      assert.equal(
        errorOf(() => parseProfileCreationInput(CALLER, payload)).code,
        'self-registration-restricted',
      );
    }
  });

  it('allows a self payload that repeats the permitted defaults', () => {
    const command = parseProfileCreationInput(CALLER, {
      name: 'x', employeeId: 'E-1', role: 'employee', status: 'pending',
    });
    assert.equal(command.role, 'employee');
    assert.equal(command.status, 'pending');
  });

  it('refuses to provision another uid without an administrator role', () => {
    for (const caller of [CALLER, ASSISTANT]) {
      assert.equal(
        errorOf(() => parseProfileCreationInput(caller, {
          uid: 'someone-else', name: 'x', employeeId: 'E-2',
        })).code,
        'not-administrator',
      );
    }
  });

  it('lets an administrator provision another uid with an explicit role/status', () => {
    const command = parseProfileCreationInput(ADMIN, {
      uid: 'worker-1', name: 'مساعد', employeeId: 'E-3', role: 'assistant', status: 'approved',
    });
    assert.deepEqual(command, {
      targetUid: 'worker-1',
      name: 'مساعد',
      employeeId: 'E-3',
      role: 'assistant',
      status: 'approved',
    });
  });

  it('never lets an administrator escalate through the SELF path', () => {
    assert.equal(
      errorOf(() => parseProfileCreationInput(ADMIN, {
        name: 'x', employeeId: 'E-4', role: 'admin',
      })).code,
      'self-registration-restricted',
    );
  });

  it('rejects malformed payloads, unknown fields and malformed uids', () => {
    for (const payload of [
      null,
      [],
      { employeeId: 'E-1' },
      { name: 'x' },
      { name: 'x', employeeId: 'E-1', extra: true },
      { uid: 'bad uid', name: 'x', employeeId: 'E-1' },
      { name: 'x', employeeId: 'E-1', role: 'superuser' },
      { name: 'x', employeeId: 'E-1', status: 'approved', role: 'employee' },
    ]) {
      const error = errorOf(() => parseProfileCreationInput(ADMIN, payload));
      assert.ok(
        error.code === 'invalid-payload'
        || error.code === 'invalid-employee-id'
        || error.code === 'self-registration-restricted',
        `unexpected code ${error.code}`,
      );
    }
  });

  it('builds the fixed profile schema', () => {
    const command = parseProfileCreationInput(CALLER, { name: 'x', employeeId: 'E-5' });
    assert.deepEqual(buildNewUserProfile(command), {
      uid: 'caller-uid',
      name: 'x',
      employeeId: 'E-5',
      role: 'employee',
      status: 'pending',
      hasException: false,
    });
  });
});

describe('employee-id index planner (migration preflight)', () => {
  it('plans a reservation for every uniquely owned id', () => {
    const plan = planEmployeeIdIndex([
      { uid: 'u1', employeeId: 'E-1' },
      { uid: 'u2', employeeId: 'E-2' },
    ]);
    assert.deepEqual(plan.duplicates, []);
    assert.deepEqual(plan.invalid, []);
    assert.deepEqual(
      plan.reservations.map((entry) => [entry.employeeId, entry.uid]),
      [['E-1', 'u1'], ['E-2', 'u2']],
    );
  });

  it('reports EVERY conflicting uid for a duplicate and reserves nothing for it', () => {
    const plan = planEmployeeIdIndex([
      { uid: 'u2', employeeId: 'E-9' },
      { uid: 'u1', employeeId: 'E-9' },
      { uid: 'u3', employeeId: 'E-1' },
    ]);
    assert.deepEqual(plan.duplicates, [{ employeeId: 'E-9', uids: ['u1', 'u2'] }]);
    assert.deepEqual(plan.reservations.map((entry) => entry.employeeId), ['E-1']);
  });

  it('reports unusable stored ids instead of reserving them', () => {
    const plan = planEmployeeIdIndex([
      { uid: 'u1', employeeId: '' },
      { uid: 'u2', employeeId: ' E-2' },
      { uid: 'u3', employeeId: 77 },
      { uid: 'u4', employeeId: undefined },
    ]);
    assert.equal(plan.reservations.length, 0);
    assert.deepEqual(plan.invalid.map((entry) => entry.uid), ['u1', 'u2', 'u3', 'u4']);
  });

  it('is deterministic, so a backfill can be re-run idempotently', () => {
    const profiles = [{ uid: 'u1', employeeId: 'E-1' }];
    assert.deepEqual(planEmployeeIdIndex(profiles), planEmployeeIdIndex(profiles));
  });
});
