/**
 * PURE planning for the employee-id uniqueness index (migration / preflight).
 *
 * This module NEVER writes and never picks a winner. It answers one question:
 * given the profiles that already exist, which `employee_ids/{reservationId}`
 * documents can be created safely, and which employee ids are ALREADY DUPLICATED
 * and therefore need the owner's decision?
 *
 * The executable wrapper is `functions/scripts/employee-id-index.cjs`; it is
 * report-only by default and refuses to apply anything while a duplicate exists.
 */

import { employeeIdReservationId, MAX_EMPLOYEE_ID_LENGTH } from '../profile/employee-id';

export interface ExistingProfile {
  readonly uid: string;
  readonly employeeId: unknown;
}

export interface PlannedReservation {
  readonly employeeId: string;
  readonly uid: string;
  readonly reservationId: string;
}

export interface DuplicateEmployeeId {
  readonly employeeId: string;
  readonly uids: readonly string[];
}

export interface InvalidProfile {
  readonly uid: string;
  readonly reason: string;
}

export interface EmployeeIdIndexPlan {
  /** Ids owned by exactly one profile; safe to reserve. */
  readonly reservations: readonly PlannedReservation[];
  /** Ids owned by more than one profile; reported, never resolved here. */
  readonly duplicates: readonly DuplicateEmployeeId[];
  /** Profiles whose stored employeeId is unusable. */
  readonly invalid: readonly InvalidProfile[];
}

function isUsableEmployeeId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_EMPLOYEE_ID_LENGTH
    && value === value.trim()
    // eslint-disable-next-line no-control-regex
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

/**
 * Builds a deterministic plan. Profiles whose id is missing or unusable are
 * reported separately and excluded from reservations; duplicates are reported in
 * full (every conflicting uid) and never collapsed to a single owner.
 */
export function planEmployeeIdIndex(
  profiles: readonly ExistingProfile[],
): EmployeeIdIndexPlan {
  const byEmployeeId = new Map<string, string[]>();
  const invalid: InvalidProfile[] = [];

  for (const profile of profiles) {
    if (typeof profile.uid !== 'string' || profile.uid.length === 0) {
      invalid.push({ uid: String(profile.uid), reason: 'missing profile uid' });
      continue;
    }
    if (!isUsableEmployeeId(profile.employeeId)) {
      invalid.push({ uid: profile.uid, reason: 'employeeId is missing or not usable' });
      continue;
    }
    const owners = byEmployeeId.get(profile.employeeId) ?? [];
    owners.push(profile.uid);
    byEmployeeId.set(profile.employeeId, owners);
  }

  const reservations: PlannedReservation[] = [];
  const duplicates: DuplicateEmployeeId[] = [];

  for (const employeeId of Array.from(byEmployeeId.keys()).sort()) {
    const uids = (byEmployeeId.get(employeeId) ?? []).slice().sort();
    if (uids.length === 1) {
      reservations.push({
        employeeId,
        uid: uids[0] as string,
        reservationId: employeeIdReservationId(employeeId),
      });
    } else {
      duplicates.push({ employeeId, uids: Object.freeze(uids) });
    }
  }

  return Object.freeze({
    reservations: Object.freeze(reservations),
    duplicates: Object.freeze(duplicates),
    invalid: Object.freeze(invalid),
  });
}
