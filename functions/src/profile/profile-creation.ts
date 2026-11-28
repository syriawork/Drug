/**
 * Parsing and authorization for the trusted `createUserProfile` callable.
 *
 * Kept free of `firebase-functions` so the decisions below can be unit tested
 * without an emulator; `index.ts` owns the transaction and maps these errors onto
 * `HttpsError`.
 *
 * TWO LEGITIMATE WORKFLOWS, ONE OPERATION
 *   self-registration  - no `uid` in the payload (or `uid` equal to the caller).
 *                        role is forced to `employee`, status to `pending`.
 *   admin provisioning - an explicit `uid`, allowed ONLY to an `admin` caller.
 *                        role/status may be chosen, defaulting to
 *                        `employee`/`pending`.
 *
 * SELF-REGISTRATION CAN NEVER GRANT PRIVILEGE
 * A non-admin payload that mentions a privileged role or a non-pending status is
 * REFUSED (`self-registration-restricted`) rather than quietly downgraded: a
 * client that asked for `admin` must be told it did not get it.
 */

import { isDomainId } from '../domain/operations';
import { parseEmployeeId, ProfileCreationError } from './employee-id';

export type ProfileRole = 'admin' | 'assistant' | 'employee';
export type ProfileStatus = 'pending' | 'approved' | 'rejected';

export const PROFILE_ROLES: ReadonlySet<string> = new Set(['admin', 'assistant', 'employee']);
export const PROFILE_STATUSES: ReadonlySet<string> = new Set(['pending', 'approved', 'rejected']);

/** The exact key set a provisioning payload may carry. */
export const ALLOWED_REQUEST_KEYS: ReadonlySet<string> = new Set([
  'uid',
  'name',
  'employeeId',
  'role',
  'status',
]);

/** The display-name bounds the old create rule and the users screen already use. */
export const MAX_NAME_LENGTH = 120;

/** The caller as verified by the server, never by the payload. */
export interface CallerContext {
  readonly uid: string;
  /** `null` when the caller has no profile yet (the self-registration case). */
  readonly role: ProfileRole | null;
}

/** A validated provisioning command, ready for the transaction. */
export interface ProfileCreationCommand {
  readonly targetUid: string;
  readonly name: string;
  readonly employeeId: string;
  readonly role: ProfileRole;
  readonly status: ProfileStatus;
}

/** The stored document, matching `mapNewUserProfile` exactly. */
export interface NewUserProfileDocument {
  readonly uid: string;
  readonly name: string;
  readonly employeeId: string;
  readonly role: ProfileRole;
  readonly status: ProfileStatus;
  readonly hasException: false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ProfileCreationError('invalid-argument', 'invalid-payload', 'name must be a string.');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_NAME_LENGTH) {
    throw new ProfileCreationError(
      'invalid-argument',
      'invalid-payload',
      `name must be between 1 and ${MAX_NAME_LENGTH} characters.`,
    );
  }
  return trimmed;
}

function parseRole(value: unknown, fallback: ProfileRole): ProfileRole {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'string' || !PROFILE_ROLES.has(value)) {
    throw new ProfileCreationError('invalid-argument', 'invalid-payload', 'role is not a known role.');
  }
  return value as ProfileRole;
}

function parseStatus(value: unknown, fallback: ProfileStatus): ProfileStatus {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'string' || !PROFILE_STATUSES.has(value)) {
    throw new ProfileCreationError('invalid-argument', 'invalid-payload', 'status is not a known status.');
  }
  return value as ProfileStatus;
}

/**
 * Validates the payload and decides WHO may create WHAT.
 *
 * The target uid is derived from verified authentication unless the caller is an
 * administrator naming a uid explicitly; a client-supplied uid is never trusted
 * on its own.
 */
export function parseProfileCreationInput(
  caller: CallerContext,
  data: unknown,
): ProfileCreationCommand {
  if (!isPlainObject(data)) {
    throw new ProfileCreationError('invalid-argument', 'invalid-payload', 'A payload is required.');
  }
  for (const key of Object.keys(data)) {
    if (!ALLOWED_REQUEST_KEYS.has(key)) {
      throw new ProfileCreationError(
        'invalid-argument',
        'invalid-payload',
        `Unknown field: ${key}.`,
      );
    }
  }

  const name = parseName(data['name']);
  const employeeId = parseEmployeeId(data['employeeId']);

  const requestedUid = data['uid'];
  if (requestedUid !== undefined && !isDomainId(requestedUid)) {
    throw new ProfileCreationError('invalid-argument', 'invalid-payload', 'uid is malformed.');
  }

  const isSelf = requestedUid === undefined || requestedUid === caller.uid;
  const targetUid = isSelf ? caller.uid : (requestedUid as string);

  if (isSelf) {
    // Self-registration: the server owns role and status.
    const requestedRole = data['role'];
    const requestedStatus = data['status'];
    if (requestedRole !== undefined && requestedRole !== 'employee') {
      throw new ProfileCreationError(
        'invalid-argument',
        'self-registration-restricted',
        'Self-registration cannot choose a privileged role.',
      );
    }
    if (requestedStatus !== undefined && requestedStatus !== 'pending') {
      throw new ProfileCreationError(
        'invalid-argument',
        'self-registration-restricted',
        'Self-registration cannot choose a non-pending status.',
      );
    }
    return {
      targetUid,
      name,
      employeeId,
      role: 'employee',
      status: 'pending',
    };
  }

  // Administrator provisioning of ANOTHER account.
  if (caller.role !== 'admin') {
    throw new ProfileCreationError(
      'permission-denied',
      'not-administrator',
      'Only an administrator may provision another account.',
    );
  }

  return {
    targetUid,
    name,
    employeeId,
    role: parseRole(data['role'], 'employee'),
    status: parseStatus(data['status'], 'pending'),
  };
}

/** Builds the document the transaction will create, with the fixed schema. */
export function buildNewUserProfile(command: ProfileCreationCommand): NewUserProfileDocument {
  return {
    uid: command.targetUid,
    name: command.name,
    employeeId: command.employeeId,
    role: command.role,
    status: command.status,
    hasException: false,
  };
}
