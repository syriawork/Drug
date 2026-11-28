/**
 * Employee-id canonicalisation and reservation keys.
 *
 * OWNER DECISION: an `employeeId` is GLOBALLY UNIQUE across employee profiles.
 * That can only be enforced where a transaction can read a shared document, i.e.
 * in a trusted server operation - Firestore Rules cannot query by field.
 *
 * WHY A HASHED RESERVATION DOCUMENT ID
 * An employee id is operator-entered text; Firestore document ids accept only a
 * subset of characters and a `/` would silently address a different path. The
 * reservation id is therefore `base64url(sha256(employeeId))`: deterministic, so
 * two attempts for the same id address the SAME document, and path-safe.
 *
 * NORMALISATION
 * The application has no case-folding or whitespace-collapsing convention for
 * employee ids anywhere (the old create rule only required "non-empty string,
 * at most 64 characters"), so none is invented here. The canonical form IS the
 * exact string, compared case-sensitively. What IS rejected is input that would
 * make two visually identical ids distinct (leading/trailing whitespace) and
 * control characters - rejected, never silently trimmed into a different id.
 */

import { createHash } from 'node:crypto';

/** Mirrors the length bound the Firestore Rules previously enforced. */
export const MAX_EMPLOYEE_ID_LENGTH = 64;

/** The collection that stores one reservation per employee id. */
export const EMPLOYEE_IDS_COLLECTION = 'employee_ids';

/** Stable machine-readable codes; they reach the caller in `HttpsError.details`. */
export type EmployeeIdErrorCode =
  | 'invalid-payload'
  | 'invalid-employee-id'
  | 'self-registration-restricted'
  | 'not-administrator'
  | 'profile-exists'
  | 'employee-id-taken'
  | 'authentication-required';

/** A failure classified by THIS module; `index.ts` maps it onto `HttpsError`. */
export class ProfileCreationError extends Error {
  public readonly code: EmployeeIdErrorCode;
  public readonly status:
    | 'invalid-argument'
    | 'permission-denied'
    | 'already-exists'
    | 'unauthenticated';

  public constructor(
    status: ProfileCreationError['status'],
    code: EmployeeIdErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ProfileCreationError';
    this.status = status;
    this.code = code;
  }
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

/**
 * Returns the canonical employee id, or throws.
 *
 * Deliberately does NOT trim: trimming would make "EMP-1 " and "EMP-1" the same
 * id without anyone documenting that rule, and would let a caller reserve a key
 * that the stored profile does not spell the same way.
 */
export function parseEmployeeId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ProfileCreationError(
      'invalid-argument',
      'invalid-employee-id',
      'employeeId must be a string.',
    );
  }
  if (value.length === 0 || value.length > MAX_EMPLOYEE_ID_LENGTH) {
    throw new ProfileCreationError(
      'invalid-argument',
      'invalid-employee-id',
      `employeeId must be between 1 and ${MAX_EMPLOYEE_ID_LENGTH} characters.`,
    );
  }
  if (value !== value.trim()) {
    throw new ProfileCreationError(
      'invalid-argument',
      'invalid-employee-id',
      'employeeId must not start or end with whitespace.',
    );
  }
  if (CONTROL_CHARACTERS.test(value)) {
    throw new ProfileCreationError(
      'invalid-argument',
      'invalid-employee-id',
      'employeeId must not contain control characters.',
    );
  }
  return value;
}

/** The deterministic reservation document id for one canonical employee id. */
export function employeeIdReservationId(employeeId: string): string {
  return createHash('sha256').update(employeeId, 'utf8').digest('base64url');
}
