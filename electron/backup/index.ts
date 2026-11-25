/**
 * Public surface of the local backup feature.
 *
 * The Main process composes these modules; the renderer sees only the
 * `BackupFacade` views through the typed preload bridge.
 */

export {
  BACKUP_COLLECTIONS,
  BACKUP_SCHEMA_VERSION,
  EXCLUDED_COLLECTIONS,
  IDENTITY_COLLECTIONS,
  isRestorableCollectionName,
  BackupFormatError,
  type BackupCollection,
  type BackupDocument,
  type BackupManifest,
} from './backup-format';

export {
  BackupCryptoError,
  loadOrCreateBackupKey,
  parseBackupKeyFile,
  type BackupKey,
} from './backup-crypto';

export {
  BackupFileError,
  inspectDestination,
  type DestinationInspection,
} from './backup-files';

export {
  BackupSettingsError,
  DEFAULT_RETENTION_COUNT,
  MINIMUM_RETENTION_COUNT,
  loadBackupSettings,
  type BackupSettings,
} from './backup-config';

export {
  FirestoreSnapshotSource,
  FirestoreRestoreTarget,
  type BackupSnapshotSource,
  type RestoreTarget,
  type SnapshotResult,
} from './firestore-snapshot';

export { OperationJournalSource } from './operation-journal-backup';
export { readAuthMetadata, AuthMetadataError } from './auth-metadata';

export {
  BackupEngine,
  BackupError,
  listBackups,
  verifyBackupFolder,
  type BackupDestination,
  type BackupResult,
  type BackupVerification,
} from './backup-service';

export {
  RestoreError,
  RestoreService,
  planRestore,
  type RestorePlan,
  type RestoreReport,
} from './restore-service';

export { DailyBackupScheduler, isDailyBackupDue, mostRecentDeadline } from './backup-scheduler';
export { MaintenanceLock, MaintenanceLockError } from './maintenance-lock';

export {
  BackupFacade,
  BackupFacadeError,
  type BackupRunView,
  type BackupStatusView,
  type ConfigureBackupInput,
  type RestorePreviewView,
  type RestoreReportView,
} from './backup-facade';
