/**
 * Backup contract shared by the renderer and the Main process (TYPES ONLY).
 *
 * The renderer receives counts, states, ids and messages. It never receives a key,
 * a token, a raw document, a Firestore wire value or a stack trace.
 */

type BackupFailureCode =
  | 'AUTHORIZATION_DENIED'
  | 'VALIDATION_FAILED'
  | 'INFRASTRUCTURE_FAILURE'
  | 'CONFLICT'
  | 'INTERNAL_ERROR';

interface BackupOperationSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

interface BackupOperationFailure {
  readonly ok: false;
  readonly code: BackupFailureCode;
  /** Short, app-chosen explanation. */
  readonly message: string;
  /** Technical detail for the administrator (never a credential). */
  readonly detail: string;
}

type BackupOperationResult<T> = BackupOperationSuccess<T> | BackupOperationFailure;

interface BackupDestinationView {
  readonly id: 'primary' | 'secondary';
  readonly path: string;
  readonly state: 'available' | 'missing' | 'not_directory' | 'not_writable';
  readonly detail: string;
}

interface BackupItemView {
  readonly destinationId: 'primary' | 'secondary';
  readonly folderName: string;
  readonly folderPath: string;
  readonly backupId: string | null;
  readonly createdAt: string | null;
  readonly kind: string | null;
  readonly status: 'complete' | 'incomplete' | 'unreadable';
  readonly totalDocuments: number | null;
  readonly journalFileCount: number | null;
  readonly authIncluded: boolean;
  readonly consistencyGuarantee: string | null;
  readonly error: string | null;
}

interface BackupStatusView {
  readonly settings: {
    readonly primaryPath: string;
    readonly secondaryPath: string | null;
    readonly retentionCount: number;
    readonly automaticEnabled: boolean;
    readonly dailyHour: number;
    readonly authMetadataPath: string | null;
  };
  readonly destinations: readonly BackupDestinationView[];
  readonly key: {
    readonly configured: boolean;
    readonly keyId: string | null;
    readonly location: 'default' | 'custom';
  };
  readonly backups: readonly BackupItemView[];
  readonly lastCompleteBackupAt: string | null;
  readonly scheduler: {
    readonly running: boolean;
    readonly lastAutomaticError: string | null;
    readonly lastTick: string | null;
  };
  readonly restore: {
    readonly inProgress: boolean;
    readonly startedAt: string | null;
  };
  readonly journal: { readonly directory: string };
  readonly auth: { readonly configured: boolean; readonly path: string | null };
}

interface BackupRunView {
  readonly backupId: string;
  readonly createdAt: string;
  readonly status: 'complete' | 'incomplete';
  readonly destinations: readonly {
    readonly id: 'primary' | 'secondary';
    readonly path: string;
    readonly status: 'written' | 'unavailable' | 'failed';
    readonly detail: string;
  }[];
  readonly totalDocuments: number;
  readonly retentionDeleted: number;
  readonly warnings: readonly string[];
}

interface RestorePreviewView {
  readonly backupId: string;
  readonly createdAt: string;
  readonly destinationId: string;
  readonly folderPath: string;
  readonly documentCounts: Readonly<Record<string, number>>;
  readonly totalDocuments: number;
  readonly consistencyGuarantee: string;
  readonly consistencyMethod: string;
  readonly journalFileCount: number;
  readonly authAccountCount: number;
  readonly canRestore: boolean;
  readonly problems: readonly string[];
  readonly warnings: readonly string[];
  readonly integrityProblems: readonly string[];
  readonly confirmationToken: string;
}

interface RestoreReportView {
  readonly restoreId: string;
  readonly backupId: string;
  readonly status: 'completed' | 'partial' | 'failed';
  readonly startedAt: string;
  readonly completedAt: string;
  readonly created: number;
  readonly replaced: number;
  readonly unchanged: number;
  readonly conflicts: number;
  readonly failed: number;
  readonly perCollection: readonly {
    readonly name: string;
    readonly created: number;
    readonly replaced: number;
    readonly unchanged: number;
    readonly conflicts: number;
    readonly failed: number;
  }[];
  readonly problems: readonly { readonly path: string; readonly code: string; readonly detail: string }[];
  readonly verificationProblems: readonly string[];
  readonly protectiveBackupId: string | null;
  readonly protectiveBackupStatus: string | null;
  readonly reportPath: string;
  readonly warnings: readonly string[];
}

interface ConfigureBackupInput {
  readonly primaryPath?: string | null;
  readonly secondaryPath?: string | null;
  readonly retentionCount?: number | null;
  readonly automaticEnabled?: boolean | null;
  readonly dailyHour?: number | null;
  readonly authMetadataPath?: string | null;
  readonly keyFilePath?: string | null;
}

interface RestoreBackupInput {
  readonly backupId: string;
  readonly destinationId: 'primary' | 'secondary' | null;
  /** Must equal `backupId`; the administrator types it to confirm. */
  readonly confirmationToken: string;
  readonly overwriteExisting: boolean;
  readonly resume: boolean;
}

interface BackupReferenceInput {
  readonly backupId: string;
  readonly destinationId?: 'primary' | 'secondary' | null;
}
