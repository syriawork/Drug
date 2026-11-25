/**
 * Unit tests for the restore-integrity checker.
 *
 * WHY THESE EXIST
 * The emulator suite can only report "no problems" for the one dataset it
 * restores. That is not enough to trust the checker: a checker that never fails
 * proves nothing. These tests break the dataset in each way a real restore can go
 * wrong - a lost collection, an orphaned order, a reservation that disagrees with
 * its profile, a duplicated employee id, a negative stock, an idempotency record
 * pointing at a missing order - and require the checker to NAME the problem.
 *
 * Pure and network-free, so it runs with the ordinary unit suite.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BACKUP_ACCOUNTS,
  EXPECTED_RESERVATION_COUNT,
  RETAINED_RESERVATION,
  buildExpectedDocuments,
  canonicalizeDocument,
  expectedCollectionCounts,
  inspectRestoredData,
  type RestoreDocument,
  type UidMap,
} from './dataset';

const UIDS: UidMap = {
  admin: 'uid-admin-backup',
  assistant: 'uid-assistant-backup',
  employee: 'uid-employee-backup',
  pending: 'uid-pending-backup',
};

function healthy(): RestoreDocument[] {
  return buildExpectedDocuments(UIDS).map((document) => ({ ...document }));
}

function problemsOf(documents: readonly RestoreDocument[]): readonly string[] {
  return inspectRestoredData(documents).problems;
}

function without(documents: readonly RestoreDocument[], path: string): RestoreDocument[] {
  return documents.filter((document) => document.path !== path);
}

function replace(
  documents: readonly RestoreDocument[],
  path: string,
  data: Readonly<Record<string, unknown>>,
): RestoreDocument[] {
  return documents.map((document) => (document.path === path ? { path, data } : document));
}

describe('restore integrity checker', () => {
  it('accepts the canonical dataset it is built from', () => {
    const documents = healthy();
    const report = inspectRestoredData(documents);
    assert.deepEqual(report.problems, []);
    assert.deepEqual({ ...report.collectionCounts }, { ...expectedCollectionCounts() });
    assert.equal(documents.length, 4 + EXPECTED_RESERVATION_COUNT + 2 + 2 + 2 + 3 + 1 + 1);
  });

  it('accepts a retained reservation whose profile was deleted', () => {
    // The approved policy: deleting a profile never releases its employee id, so
    // the reservation outlives the user document.
    const documents = healthy();
    const retained = documents.find(
      (document) => document.path.startsWith('employee_ids/')
        && document.data['employeeId'] === RETAINED_RESERVATION.employeeId,
    );
    assert.ok(retained !== undefined, 'the retained reservation fixture is missing');

    const afterProfileDeletion = documents.filter(
      (document) => document.path !== `users/${UIDS.pending}`,
    );
    assert.ok(afterProfileDeletion.some((document) => document.path === retained.path));
    assert.deepEqual(
      problemsOf(afterProfileDeletion),
      [],
      'a reservation without a profile must be allowed (permanent retention)',
    );
  });

  it('fails a reservation linked to a different uid than the profile that owns the employeeId', () => {
    const documents = healthy();
    const reservation = documents.find(
      (document) => document.path.startsWith('employee_ids/')
        && document.data['employeeId'] === 'BACKUP-ADMIN-01',
    );
    assert.ok(reservation !== undefined, 'the admin reservation fixture is missing');
    const tampered = replace(documents, reservation.path, {
      ...reservation.data,
      uid: UIDS.employee,
    });
    const problems = problemsOf(tampered);
    assert.ok(
      problems.some(
        (problem) => problem.includes('does not match the profile(s) for employeeId BACKUP-ADMIN-01'),
      ),
      problems.join('\n'),
    );
  });

  it('detects a missing settings document', () => {
    const problems = problemsOf(without(healthy(), 'settings/app'));
    assert.ok(problems.some((problem) => problem.includes('settings/app is missing')), problems.join('\n'));
  });

  it('detects an order whose userId has no profile', () => {
    const documents = healthy();
    const order = documents.find((document) => document.path === 'orders/bk-order-1');
    assert.ok(order !== undefined);
    documents[documents.indexOf(order)] = {
      path: order.path,
      data: { ...order.data, userId: 'uid-does-not-exist' },
    };
    const problems = problemsOf(documents);
    assert.ok(
      problems.some((problem) => problem.includes('orders/bk-order-1: userId uid-does-not-exist')),
      problems.join('\n'),
    );
  });

  it('detects an order whose requestId no longer resolves', () => {
    const problems = problemsOf(without(healthy(), 'order_requests/bk-req-1'));
    assert.ok(
      problems.some((problem) => problem.includes('orders/bk-order-1: requestId bk-req-1')),
      problems.join('\n'),
    );
  });

  it('detects a processed request that lost its orderId', () => {
    const documents = replace(healthy(), 'order_requests/bk-req-1', {
      uid: UIDS.employee,
      items: [{ medicineId: 'bk-med-1', medicineName: 'باراسيتامول 500 ملغ', quantity: 2 }],
      status: 'processed',
      requestDate: new Date('2026-06-03T07:55:00.000Z'),
    });
    const problems = problemsOf(documents);
    assert.ok(
      problems.some((problem) => problem.includes('processed request has no orderId')),
      problems.join('\n'),
    );
  });

  it('detects an employee-id reservation that disagrees with its profile', () => {
    const documents = healthy();
    const employeeId = 'BACKUP-ADMIN-01';
    const reservation = documents.find(
      (document) => document.path.startsWith('employee_ids/') && document.data['employeeId'] === employeeId,
    );
    assert.ok(reservation !== undefined);
    documents[documents.indexOf(reservation)] = {
      path: reservation.path,
      data: { ...reservation.data, employeeId: 'BACKUP-ADMIN-99' },
    };
    const problems = problemsOf(documents);
    assert.ok(
      problems.some((problem) => problem.includes('employee_ids/') && problem.includes('not the hash of employeeId')),
      problems.join('\n'),
    );
  });

  it('detects a reservation whose uid already owns a different employee id', () => {
    const documents = healthy();
    const reservation = documents.find(
      (document) => document.path.startsWith('employee_ids/')
        && document.data['employeeId'] === 'BACKUP-EMP-RETIRED-01',
    );
    assert.ok(reservation !== undefined, 'the retained reservation fixture is missing');
    const tampered = replace(documents, reservation.path, {
      ...reservation.data,
      uid: UIDS.employee,
    });
    const problems = problemsOf(tampered);
    assert.ok(
      problems.some((problem) => problem.includes('belongs to a profile for employee id BACKUP-EMP-01')),
      problems.join('\n'),
    );
  });

  it('detects a profile whose employee id lost its reservation', () => {
    const documents = healthy().filter(
      (document) => !(document.path.startsWith('employee_ids/') && document.data['employeeId'] === 'BACKUP-EMP-01'),
    );
    const problems = problemsOf(documents);
    assert.ok(
      problems.some((problem) => problem.includes('users/uid-employee-backup') && problem.includes('no uniqueness reservation')),
      problems.join('\n'),
    );
  });

  it('detects the same employee id used by two profiles', () => {
    const documents = replace(healthy(), `users/${UIDS.pending}`, {
      uid: UIDS.pending,
      name: 'قيد المراجعة',
      employeeId: 'BACKUP-EMP-01',
      role: 'employee',
      status: 'pending',
      hasException: false,
    });
    const problems = problemsOf(documents);
    assert.ok(
      problems.some((problem) => problem.includes('employeeId BACKUP-EMP-01 is used by 2 profiles')),
      problems.join('\n'),
    );
  });

  it('detects a negative medicine stock', () => {
    const documents = healthy().map((document) =>
      document.path === 'medicines/bk-med-2'
        ? { path: document.path, data: { ...document.data, stock: -4 } }
        : document,
    );
    const problems = problemsOf(documents);
    assert.ok(
      problems.some((problem) => problem.includes('medicines/bk-med-2: stock is missing or negative')),
      problems.join('\n'),
    );
  });

  it('detects a stock movement whose medicine disappeared', () => {
    const documents = without(healthy(), 'medicines/bk-med-2');
    const problems = problemsOf(documents);
    assert.ok(
      problems.some((problem) => problem.includes('stock_logs/bk-log-in-1') && problem.includes('no medicine')),
      problems.join('\n'),
    );
  });

  it('detects an idempotency record pointing at a lost order', () => {
    const documents = without(healthy(), 'orders/bk-order-1');
    const problems = problemsOf(documents);
    assert.ok(
      problems.some((problem) => problem.includes('orderSubmissions/') && problem.includes('no matching order')),
      problems.join('\n'),
    );
  });

  it('treats a stored timestamp and its Date as the same instant', () => {
    const stored = canonicalizeDocument({ createdAt: { isoValue: '2026-06-03T08:00:00.000000Z' } });
    const seeded = canonicalizeDocument({ createdAt: new Date('2026-06-03T08:00:00.000Z') });
    assert.deepEqual(stored, seeded);
    assert.notDeepEqual(
      canonicalizeDocument({ createdAt: { isoValue: '2026-06-03T08:00:00.001Z' } }),
      seeded,
    );
  });

  it('does not round sub-millisecond precision into agreement', () => {
    const stored = canonicalizeDocument({ createdAt: { isoValue: '2026-06-03T08:00:00.123456Z' } });
    const truncated = canonicalizeDocument({ createdAt: new Date('2026-06-03T08:00:00.123Z') });
    assert.notDeepEqual(stored, truncated);
  });

  it('covers every account the backup defines', () => {
    assert.deepEqual(
      BACKUP_ACCOUNTS.map((account) => account.key),
      ['admin', 'assistant', 'employee', 'pending'],
    );
  });
});
