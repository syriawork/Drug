/**
 * The LOCAL administrator gate for backup and restore.
 *
 * WHY A LOCAL CHECK IS NEEDED AT ALL
 * Firestore Rules govern Firestore. Writing a backup file, choosing a directory and
 * reading a local journal are filesystem operations no rule can decide, so the
 * application must decide who may trigger them. This module answers exactly one
 * question - "is the signed-in user an approved administrator?" - and nothing else.
 *
 * WHAT IT DOES NOT DO
 *  - It does not grant any Firestore access. Every remote read/write still carries
 *    the user's own ID token and is still refused by rules if it is not allowed.
 *  - It does not cache a verdict across sign-outs: `AuthApplicationService` clears
 *    the profile on sign-out, and this gate re-reads the profile each time.
 *  - It does not treat `assistant` as an administrator. The owner decision keeps
 *    account administration - and therefore backup/restore - admin-only.
 */

import type { UserRole, UserStatus } from '../domain/values';

export interface BackupAdminSession {
  getSafeState(): { readonly authenticated: boolean; readonly uid: string | null };
}

export interface BackupAdminProfile {
  readonly role: UserRole;
  readonly status: UserStatus;
  readonly name?: string;
}

export interface BackupAdminProfileReader {
  getUser(uid: string): Promise<BackupAdminProfile | null>;
}

export type BackupAuthorizationCode = 'NOT_AUTHENTICATED' | 'NOT_ADMIN' | 'PROFILE_UNAVAILABLE';

export class BackupAuthorizationError extends Error {
  public readonly code: BackupAuthorizationCode;

  public constructor(code: BackupAuthorizationCode, message: string) {
    super(message);
    this.name = 'BackupAuthorizationError';
    this.code = code;
  }
}

export interface AuthorizedAdministrator {
  readonly uid: string;
  readonly name: string;
}

/**
 * Resolves the caller to an approved administrator, or throws.
 *
 * A profile that cannot be read fails CLOSED: a missing profile is not evidence of
 * administrator rights, and a network failure must not become a local grant.
 */
export async function requireBackupAdministrator(
  session: BackupAdminSession,
  profiles: BackupAdminProfileReader,
): Promise<AuthorizedAdministrator> {
  const state = session.getSafeState();
  if (!state.authenticated || state.uid === null || state.uid.trim().length === 0) {
    throw new BackupAuthorizationError('NOT_AUTHENTICATED', 'a signed-in session is required');
  }

  let profile: BackupAdminProfile | null;
  try {
    profile = await profiles.getUser(state.uid);
  } catch {
    throw new BackupAuthorizationError('PROFILE_UNAVAILABLE', 'the administrator profile could not be read');
  }
  if (profile === null) {
    throw new BackupAuthorizationError('PROFILE_UNAVAILABLE', 'no profile exists for the signed-in user');
  }
  if (profile.role !== 'admin' || profile.status !== 'approved') {
    throw new BackupAuthorizationError('NOT_ADMIN', 'backup and restore are restricted to an approved administrator');
  }
  return Object.freeze({ uid: state.uid, name: profile.name ?? '' });
}
