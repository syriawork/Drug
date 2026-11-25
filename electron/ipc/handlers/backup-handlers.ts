/**
 * IPC handlers for local backup and restore.
 *
 * A DELIBERATELY DIFFERENT RESULT ENVELOPE
 * The business operations answer with `ApplicationResult`, whose failure arm is a
 * code and a FIXED sentence. Backup needs to say more than that: which destination
 * was unavailable, that the encryption key is missing, that a manifest checksum
 * failed. Those are local facts the administrator must act on, not server errors.
 * So backup answers with `BackupOperationResult<T>`: a stable code, a short
 * human-readable message and a technical detail that never contains a token.
 *
 * WHO MAY CALL
 * The facade re-checks an approved administrator on EVERY operation. These handlers
 * do not decide anything; they validate the payload SHAPE (so a malformed object
 * cannot reach a filesystem operation) and translate a facade failure into the
 * result envelope. Nothing here can throw across the bridge.
 */

import type { BackupFacade } from '../../backup/backup-facade';
import { BackupFacadeError } from '../../backup/backup-facade';
import { IPC_CHANNELS } from '../channels';

export type BackupHandler = (event: unknown, payload: unknown) => Promise<BackupOperationResult<unknown>>;

export interface BackupHandlerOptions {
  readonly facade: BackupFacade;
  readonly onDiagnostic?: ((message: string) => void) | undefined;
}

function failure(
  code: BackupFailureCode,
  message: string,
  detail: string,
): BackupOperationFailure {
  return { ok: false, code, message, detail };
}

function success<T>(value: T): BackupOperationSuccess<T> {
  return { ok: true, value };
}

function classify(error: unknown, onDiagnostic?: ((message: string) => void) | undefined): BackupOperationFailure {
  if (error instanceof BackupFacadeError) {
    onDiagnostic?.(`backup: ${error.detail}: ${error.message}`);
    return failure(error.kind, error.message, error.detail);
  }
  onDiagnostic?.(`backup: unclassified failure: ${error instanceof Error ? error.message : 'unknown'}`);
  return failure('INTERNAL_ERROR', 'the backup operation failed', 'UNCLASSIFIED');
}

/** Wraps an operation so it always resolves with a value. */
function guard<T>(
  operation: (payload: unknown) => Promise<T>,
  onDiagnostic?: ((message: string) => void) | undefined,
): BackupHandler {
  return async (_event: unknown, payload: unknown): Promise<BackupOperationResult<unknown>> => {
    try {
      return success(await operation(payload));
    } catch (error: unknown) {
      return classify(error, onDiagnostic);
    }
  };
}

function asRecord(payload: unknown): Record<string, unknown> | null {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null;
}

/** Exactly one string field named `backupId`, optionally a destination id. */
function readBackupReference(payload: unknown): { backupId: string; destinationId: string | null } | null {
  const record = asRecord(payload);
  if (record === null) {
    return null;
  }
  const keys = Object.keys(record);
  if (keys.some((key) => key !== 'backupId' && key !== 'destinationId')) {
    return null;
  }
  const backupId = record['backupId'];
  const destinationId = record['destinationId'];
  if (typeof backupId !== 'string' || backupId.length === 0 || backupId.length > 128) {
    return null;
  }
  if (destinationId !== null && destinationId !== undefined && destinationId !== 'primary' && destinationId !== 'secondary') {
    return null;
  }
  return { backupId, destinationId: destinationId ?? null };
}

/** Reads the restore payload with an exact key allowlist. */
function readRestoreRequest(payload: unknown): {
  backupId: string;
  destinationId: string | null;
  confirmationToken: string;
  overwriteExisting: boolean;
  resume: boolean;
} | null {
  const record = asRecord(payload);
  if (record === null) {
    return null;
  }
  const allowed = new Set(['backupId', 'destinationId', 'confirmationToken', 'overwriteExisting', 'resume']);
  if (Object.keys(record).some((key) => !allowed.has(key))) {
    return null;
  }
  const reference = readBackupReference({
    backupId: record['backupId'],
    destinationId: record['destinationId'],
  });
  if (reference === null) {
    return null;
  }
  const confirmationToken = record['confirmationToken'];
  if (typeof confirmationToken !== 'string' || confirmationToken.length > 128) {
    return null;
  }
  const overwriteExisting = record['overwriteExisting'];
  const resume = record['resume'];
  if (typeof overwriteExisting !== 'boolean' || typeof resume !== 'boolean') {
    return null;
  }
  return {
    backupId: reference.backupId,
    destinationId: reference.destinationId,
    confirmationToken,
    overwriteExisting,
    resume,
  };
}

function readConfigurePayload(payload: unknown): Record<string, unknown> | null {
  const record = asRecord(payload);
  if (record === null) {
    return null;
  }
  const allowed = new Set([
    'primaryPath',
    'secondaryPath',
    'retentionCount',
    'automaticEnabled',
    'dailyHour',
    'authMetadataPath',
    'keyFilePath',
  ]);
  if (Object.keys(record).some((key) => !allowed.has(key))) {
    return null;
  }
  return record;
}

export function createBackupHandlers(options: BackupHandlerOptions): Readonly<Record<string, BackupHandler>> {
  const { facade } = options;
  const onDiagnostic = options.onDiagnostic;

  return Object.freeze({
    [IPC_CHANNELS.backupStatus]: guard(async () => facade.getStatus(), onDiagnostic),
    [IPC_CHANNELS.backupConfigure]: guard(async (payload: unknown) => {
      const update = readConfigurePayload(payload);
      if (update === null) {
        throw new BackupFacadeError('VALIDATION_FAILED', 'the configuration request is not valid', 'INVALID_PAYLOAD');
      }
      return facade.configure(update);
    }, onDiagnostic),
    [IPC_CHANNELS.backupRun]: guard(async () => facade.runManualBackup(), onDiagnostic),
    // Verification and preview are the same strict check; the UI labels it
    // "verify" before a restore and "preview" when choosing what to restore.
    [IPC_CHANNELS.backupVerify]: guard(async (payload: unknown) => {
      const reference = readBackupReference(payload);
      if (reference === null) {
        throw new BackupFacadeError('VALIDATION_FAILED', 'the backup reference is not valid', 'INVALID_PAYLOAD');
      }
      return facade.previewRestore(reference.backupId, reference.destinationId);
    }, onDiagnostic),
    [IPC_CHANNELS.backupRestorePreview]: guard(async (payload: unknown) => {
      const reference = readBackupReference(payload);
      if (reference === null) {
        throw new BackupFacadeError('VALIDATION_FAILED', 'the backup reference is not valid', 'INVALID_PAYLOAD');
      }
      return facade.previewRestore(reference.backupId, reference.destinationId);
    }, onDiagnostic),
    [IPC_CHANNELS.backupRestore]: guard(async (payload: unknown) => {
      const request = readRestoreRequest(payload);
      if (request === null) {
        throw new BackupFacadeError('VALIDATION_FAILED', 'the restore request is not valid', 'INVALID_PAYLOAD');
      }
      return facade.restore(request);
    }, onDiagnostic),
    [IPC_CHANNELS.backupEvaluateSchedule]: guard(async () => facade.evaluateSchedule(), onDiagnostic),
  });
}

export type BackupFailureCode =
  | 'AUTHORIZATION_DENIED'
  | 'VALIDATION_FAILED'
  | 'INFRASTRUCTURE_FAILURE'
  | 'CONFLICT'
  | 'INTERNAL_ERROR';
