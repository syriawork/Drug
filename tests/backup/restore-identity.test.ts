/**
 * Identity state and client-driven restore (V4.3).
 *
 * TWO FACTS ARE PINNED HERE
 *  1. `employee_ids` is still a BACKED-UP collection (the backup is complete and
 *     byte-compatible with existing archives) but is NEVER a restorable one: a
 *     restore may not write identity state, because a stale reservation could
 *     claim an employee id a live profile now owns.
 *  2. The integrity checker accepts a LEGACY profile whose `uid` and/or
 *     `employeeId` was never written, and still rejects a present-but-wrong
 *     value. Absence is legitimate; disagreement is damage.
 *
 * Pure and network-free.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BACKUP_COLLECTIONS,
  IDENTITY_COLLECTIONS,
  isRestorableCollectionName,
} from '../../electron/backup/backup-format';
import { inspectRestoredData, type RestoreDocument } from '../../electron/backup/restore-integrity';
import {
  NON_RESTORABLE_COLLECTIONS,
  RESTORABLE_COLLECTIONS,
} from '../../electron/backup/restore-service';
import { employeeIdReservationId } from '../../functions/src/profile/employee-id';

function healthy(extra: readonly RestoreDocument[] = []): RestoreDocument[] {
  return [
    { path: 'settings/app', data: { minDaysBetweenOrders: 15 } },
    ...extra,
  ];
}

function problemsOf(documents: readonly RestoreDocument[]): readonly string[] {
  return inspectRestoredData(documents).problems;
}

describe('restore allow-lists and identity state', () => {
  it('keeps employee_ids in a backup (format compatibility)', () => {
    assert.ok((BACKUP_COLLECTIONS as readonly string[]).includes('employee_ids'));
    assert.deepEqual([...IDENTITY_COLLECTIONS], ['employee_ids']);
  });

  it('excludes employee_ids from everything a restore may write', () => {
    assert.ok(!(RESTORABLE_COLLECTIONS as readonly string[]).includes('employee_ids'));
    assert.deepEqual([...NON_RESTORABLE_COLLECTIONS], ['employee_ids']);
    assert.equal(isRestorableCollectionName('employee_ids'), false);

    for (const name of ['users', 'medicines', 'orders', 'settings'] as const) {
      assert.ok(
        (RESTORABLE_COLLECTIONS as readonly string[]).includes(name),
        `${name} must stay restorable`,
      );
      assert.equal(isRestorableCollectionName(name), true);
    }
  });

  it('preserves the restorable order of the backup format', () => {
    assert.deepEqual(
      [...RESTORABLE_COLLECTIONS],
      (BACKUP_COLLECTIONS as readonly string[]).filter((name) => name !== 'employee_ids'),
    );
  });
});

describe('restore integrity with legacy identity fields', () => {
  it('accepts a legacy profile with no uid and no employeeId', () => {
    assert.deepEqual(
      problemsOf(healthy([{ path: 'users/legacy-1', data: { name: 'Legacy', role: 'employee', status: 'approved' } }])),
      [],
    );
  });

  it('accepts a legacy profile without employeeId even when other profiles hold reservations', () => {
    const employeeId = 'EMP-LEGACY-9';
    assert.deepEqual(
      problemsOf(healthy([
        { path: 'users/legacy-2', data: { uid: 'legacy-2', name: 'No id', role: 'employee', status: 'approved' } },
        { path: 'users/current-1', data: { uid: 'current-1', name: 'Current', employeeId, role: 'employee', status: 'approved' } },
        { path: `employee_ids/${employeeIdReservationId(employeeId)}`, data: { employeeId, uid: 'current-1' } },
      ])),
      [],
    );
  });

  it('still rejects a present uid that disagrees with the document id', () => {
    const problems = problemsOf(healthy([
      { path: 'users/wrong-uid', data: { uid: 'some-other-uid', name: 'x', role: 'employee', status: 'approved' } },
    ]));
    assert.ok(problems.some((problem) => problem.includes('does not match the document id')), problems.join('\n'));
  });

  it('still rejects a present but non-string uid or employeeId', () => {
    const problems = problemsOf(healthy([
      { path: 'users/non-string', data: { uid: 42, employeeId: false, name: 'x', role: 'employee', status: 'approved' } },
    ]));
    assert.ok(problems.some((problem) => problem.includes('does not match the document id')), problems.join('\n'));
    assert.ok(problems.some((problem) => problem.includes('is not a usable string')), problems.join('\n'));
  });

  it('still requires a reservation for a profile that HOLDS an employee id', () => {
    const problems = problemsOf(healthy([
      { path: 'users/owner-1', data: { uid: 'owner-1', name: 'x', employeeId: 'EMP-NO-RES', role: 'employee', status: 'approved' } },
    ]));
    assert.ok(
      problems.some((problem) => problem.includes('has no uniqueness reservation')),
      problems.join('\n'),
    );
  });

  it('accepts a hash reservation created by registration (profile + reservation pair)', () => {
    const employeeId = 'EMP-V43-PAIR';
    const reservationId = employeeIdReservationId(employeeId);
    assert.deepEqual(
      problemsOf(healthy([
        {
          path: `employee_ids/${reservationId}`,
          data: { employeeId, uid: 'paired-uid', createdAt: '2026-11-24T00:00:00.000Z' },
        },
        {
          path: 'users/paired-uid',
          data: { uid: 'paired-uid', name: 'Paired', employeeId, role: 'employee', status: 'pending', hasException: false },
        },
      ])),
      [],
    );
  });
});
