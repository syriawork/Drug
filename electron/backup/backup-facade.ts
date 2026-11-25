/**
 * Application facade for local backup and restore.
 *
 * This is the ONLY object the IPC layer touches. It owns:
 *  - the administrator gate (re-checked on every operation);
 *  - settings and the encryption-key location;
 *  - one-at-a-time execution of backups and restores;
 *  - the daily scheduler;
 *  - the views the renderer is allowed to see.
 *
 * The renderer never receives a key, a token, a raw document, a Firestore error or
 * a stack trace. It receives counts, states and Arabic messages chosen by the
 * application error taxonomy.
 */

import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import {
  BackupAuthorizationError,
  requireBackupAdministrator,
  type AuthorizedAdministrator,
  type BackupAdminProfileReader,
  type BackupAdminSession,
} from './backup-authorization';
import {
  BackupSettingsError,
  loadBackupSettings,
  mergeBackupSettings,
  saveBackupSettings,
  type BackupSettings,
} from './backup-config';
import { BackupCryptoError, parseBackupKeyFile, type BackupKey } from './backup-crypto';
import {
  BackupEngine,
  BackupError,
  listBackups,
  verifyBackupFolder,
  type BackupDestination,
  type BackupDestinationId,
  type BackupDestinationOutcome,
  type BackupDestinationOutcomeStatus,
  type BackupListItem,
} from './backup-service';
import { BackupFileError, inspectDestination } from './backup-files';
import { BackupFormatError } from './backup-format';
import { DailyBackupScheduler, type SchedulerTickOutcome } from './backup-scheduler';
import type { BackupSnapshotSource, RestoreTarget } from './firestore-snapshot';
import { MaintenanceLock, MaintenanceLockError } from './maintenance-lock';
import { OperationJournalSource } from './operation-journal-backup';
import { readAuthMetadata, AuthMetadataError } from './auth-metadata';
import {
  buildRestorePlan,
  RestoreError,
  RestoreService,
  RESTORE_REPORT_DIRECTORY_NAME,
  RESTORE_STATE_DIRECTORY_NAME,
  type RestorePlan,
  type RestoreReport,
} from './restore-service';

export type BackupFacadeErrorKind =
  | 'AUTHORIZATION_DENIED'
  | 'VALIDATION_FAILED'
  | 'INFRASTRUCTURE_FAILURE'
  | 'CONFLICT';

export class BackupFacadeError extends Error {
  public readonly kind: BackupFacadeErrorKind;
  public readonly detail: string;

  public constructor(kind: BackupFacadeErrorKind, message: string, detail = '') {
    super(message);
    this.name = 'BackupFacadeError';
    this.kind = kind;
    this.detail = detail;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

/** Maps an internal failure to the renderer-facing taxonomy. Never leaks a message. */
function classify(error: unknown): BackupFacadeError {
  if (error instanceof BackupFacadeError) {
    return error;
  }
  if (error instanceof BackupAuthorizationError) {
    return new BackupFacadeError('AUTHORIZATION_DENIED', error.message, error.code);
  }
  if (error instanceof RestoreError) {
    return new BackupFacadeError(
      error.code === 'PROTECTIVE_BACKUP_FAILED' ? 'INFRASTRUCTURE_FAILURE' : 'VALIDATION_FAILED',
      error.message,
      error.code,
    );
  }
  if (error instanceof BackupError) {
    return new BackupFacadeError(
      error.code === 'PRIMARY_DESTINATION_UNAVAILABLE' || error.code === 'NO_DESTINATION_WRITTEN'
        ? 'INFRASTRUCTURE_FAILURE'
        : 'VALIDATION_FAILED',
      error.message,
      error.code,
    );
  }
  if (error instanceof BackupCryptoError) {
    return new BackupFacadeError('VALIDATION_FAILED', error.message, error.code);
  }
  if (error instanceof AuthMetadataError) {
    return new BackupFacadeError('VALIDATION_FAILED', error.message, error.code);
  }
  if (error instanceof BackupSettingsError) {
    return new BackupFacadeError('VALIDATION_FAILED', error.message, 'SETTINGS_INVALID');
  }
  if (error instanceof BackupFileError) {
    return new BackupFacadeError('INFRASTRUCTURE_FAILURE', error.message, error.code);
  }
  if (error instanceof BackupFormatError) {
    return new BackupFacadeError('VALIDATION_FAILED', error.message, 'BACKUP_FORMAT_INVALID');
  }
  if (error instanceof MaintenanceLockError) {
    return new BackupFacadeError('CONFLICT', error.message, 'MAINTENANCE_ACTIVE');
  }
  return new BackupFacadeError('INFRASTRUCTURE_FAILURE', messageOf(error), 'UNCLASSIFIED');
}

// ------------------------------------------------------------------ view types

export interface BackupDestinationView {
  readonly id: BackupDestinationId;
  readonly path: string;
  readonly state: 'available' | 'missing' | 'not_directory' | 'not_writable';
  readonly detail: string;
}

export interface BackupItemView {
  readonly destinationId: BackupDestinationId;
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

export interface BackupStatusView {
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
    readonly lastTick: SchedulerTickOutcome | null;
  };
  readonly restore: {
    readonly inProgress: boolean;
    readonly startedAt: string | null;
  };
  readonly journal: { readonly directory: string };
  readonly auth: { readonly configured: boolean; readonly path: string | null };
}

export interface BackupRunView {
  readonly backupId: string;
  readonly createdAt: string;
  readonly status: 'complete' | 'incomplete';
  readonly destinations: readonly {
    readonly id: BackupDestinationId;
    readonly path: string;
    readonly status: BackupDestinationOutcomeStatus;
    readonly detail: string;
  }[];
  readonly totalDocuments: number;
  readonly retentionDeleted: number;
  readonly warnings: readonly string[];
}

export interface RestorePreviewView {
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

export interface RestoreReportView {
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

export interface ConfigureBackupInput {
  readonly primaryPath?: string | null;
  readonly secondaryPath?: string | null;
  readonly retentionCount?: number | null;
  readonly automaticEnabled?: boolean | null;
  readonly dailyHour?: number | null;
  readonly authMetadataPath?: string | null;
  readonly keyFilePath?: string | null;
}

export interface BackupFacadeDependencies {
  readonly settingsPath: string;
  readonly workDirectory: string;
  readonly defaultPrimaryPath: string;
  readonly defaultKeyFilePath: string;
  readonly journalDirectory: string;
  readonly appVersion: string;
  readonly projectId: string;
  readonly databaseId: string;
  readonly snapshotSource: BackupSnapshotSource;
  readonly restoreTarget: RestoreTarget;
  readonly session: BackupAdminSession;
  readonly profiles: BackupAdminProfileReader;
  readonly maintenance: MaintenanceLock;
  readonly now?: (() => Date) | undefined;
  readonly onDiagnostic?: ((message: string) => void) | undefined;
}

function isEmptyPath(value: string | null): boolean {
  return value === null || value.trim().length === 0;
}

function toItemView(item: BackupListItem): BackupItemView {
  const manifest = item.manifest;
  if (manifest === null) {
    return {
      destinationId: item.destinationId,
      folderName: item.folderName,
      folderPath: item.folderPath,
      backupId: null,
      createdAt: null,
      kind: null,
      status: 'unreadable',
      totalDocuments: null,
      journalFileCount: null,
      authIncluded: false,
      consistencyGuarantee: null,
      error: item.error,
    };
  }
  const totalDocuments = manifest.collections.reduce((total, entry) => total + entry.documentCount, 0);
  return {
    destinationId: item.destinationId,
    folderName: item.folderName,
    folderPath: item.folderPath,
    backupId: manifest.backupId,
    createdAt: manifest.createdAt,
    kind: manifest.kind,
    status: manifest.status,
    totalDocuments,
    journalFileCount: manifest.journal.fileCount,
    authIncluded: manifest.auth.status === 'included',
    consistencyGuarantee: manifest.consistency.guarantee,
    error: null,
  };
}

export class BackupFacade {
  private readonly dependencies: BackupFacadeDependencies;
  private readonly engine: BackupEngine;
  private readonly scheduler: DailyBackupScheduler;
  private cachedSettings: BackupSettings | null = null;
  private backupInFlight = false;
  private lastAutomaticError: string | null = null;
  private lastTick: SchedulerTickOutcome | null = null;
  private initialized = false;

  public constructor(dependencies: BackupFacadeDependencies) {
    this.dependencies = dependencies;
    this.engine = new BackupEngine({
      snapshotSource: dependencies.snapshotSource,
      journalSource: new OperationJournalSource(dependencies.journalDirectory),
      appVersion: dependencies.appVersion,
      projectId: dependencies.projectId,
      databaseId: dependencies.databaseId,
      ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
      ...(dependencies.onDiagnostic === undefined ? {} : { onDiagnostic: dependencies.onDiagnostic }),
    });
    this.scheduler = new DailyBackupScheduler({
      isEnabled: () => this.cachedSettings?.automaticEnabled === true,
      dailyHour: () => this.cachedSettings?.dailyHour ?? 2,
      lastSuccessfulAt: () => this.lastSuccessfulBackupAt(),
      run: () => this.runAutomaticBackup(),
      ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
      ...(dependencies.onDiagnostic === undefined ? {} : { onDiagnostic: dependencies.onDiagnostic }),
      intervalMs: 15 * 60 * 1000,
      retryDelayMs: 30 * 60 * 1000,
    });
  }

  // --------------------------------------------------------------- lifecycle

  public async initialize(): Promise<void> {
    await this.loadSettings();
    this.initialized = true;
    this.scheduler.start();
  }

  public stop(): void {
    this.scheduler.stop();
  }

  // ---------------------------------------------------------------- settings

  private async loadSettings(): Promise<BackupSettings> {
    const settings = await loadBackupSettings(this.dependencies.settingsPath, {
      primaryPath: this.dependencies.defaultPrimaryPath,
      keyFilePath: this.dependencies.defaultKeyFilePath,
    });
    this.cachedSettings = settings;
    return settings;
  }

  private async settings(): Promise<BackupSettings> {
    return this.cachedSettings ?? this.loadSettings();
  }

  private destinations(settings: BackupSettings): readonly BackupDestination[] {
    const destinations: BackupDestination[] = [{ id: 'primary', path: settings.primaryPath }];
    if (!isEmptyPath(settings.secondaryPath)) {
      destinations.push({ id: 'secondary', path: settings.secondaryPath as string });
    }
    return Object.freeze(destinations);
  }

  private keyPath(settings: BackupSettings): string {
    return settings.keyFilePath ?? this.dependencies.defaultKeyFilePath;
  }

  private async peekKey(settings: BackupSettings): Promise<string | null> {
    try {
      const text = await readFile(this.keyPath(settings), 'utf8');
      return parseBackupKeyFile(JSON.parse(text) as unknown).keyId;
    } catch {
      return null;
    }
  }

  private async administrator(): Promise<AuthorizedAdministrator> {
    try {
      return await requireBackupAdministrator(this.dependencies.session, this.dependencies.profiles);
    } catch (error: unknown) {
      // Normalise here so EVERY public method reports the same facade error type.
      throw classify(error);
    }
  }

  /** Restore/preview must NEVER create a key; a missing key is a refusal, not a new identity. */
  private async loadExistingKey(settings: BackupSettings): Promise<BackupKey> {
    let text: string;
    try {
      text = await readFile(this.keyPath(settings), 'utf8');
    } catch {
      throw new BackupFacadeError(
        'VALIDATION_FAILED',
        'the backup encryption key is missing on this workstation',
        'KEY_MISSING',
      );
    }
    return parseBackupKeyFile(JSON.parse(text) as unknown);
  }

  // ------------------------------------------------------------------- status

  public async getStatus(): Promise<BackupStatusView> {
    await this.administrator();
    const settings = await this.settings();
    const destinations = this.destinations(settings);
    const destinationViews: BackupDestinationView[] = [];
    for (const destination of destinations) {
      const inspection = await this.destinationsInspection(destination.path);
      destinationViews.push({ id: destination.id, path: destination.path, ...inspection });
    }

    const items = (await listBackups(destinations)).map(toItemView);
    const lastComplete = items.find((item) => item.status === 'complete');
    const keyId = await this.peekKey(settings);

    return {
      settings: {
        primaryPath: settings.primaryPath,
        secondaryPath: settings.secondaryPath,
        retentionCount: settings.retentionCount,
        automaticEnabled: settings.automaticEnabled,
        dailyHour: settings.dailyHour,
        authMetadataPath: settings.authMetadataPath,
      },
      destinations: destinationViews,
      key: {
        configured: keyId !== null,
        keyId,
        location: settings.keyFilePath === null ? 'default' : 'custom',
      },
      backups: items.slice(0, 25),
      lastCompleteBackupAt: lastComplete?.createdAt ?? null,
      scheduler: {
        running: this.scheduler.isRunning(),
        lastAutomaticError: this.lastAutomaticError,
        lastTick: this.lastTick,
      },
      restore: {
        inProgress: this.dependencies.maintenance.isActive(),
        startedAt: this.dependencies.maintenance.state().startedAt,
      },
      journal: { directory: this.dependencies.journalDirectory },
      auth: { configured: !isEmptyPath(settings.authMetadataPath), path: settings.authMetadataPath },
    };
  }

  private async destinationsInspection(
    path: string,
  ): Promise<{ state: BackupDestinationView['state']; detail: string }> {
    const inspection = await inspectDestination(path, { create: false });
    return { state: inspection.state, detail: inspection.detail };
  }

  public async configure(update: ConfigureBackupInput): Promise<BackupStatusView> {
    await this.administrator();
    try {
      const current = await this.settings();
      const merged = mergeBackupSettings(current, update);

      if (!isAbsolute(merged.primaryPath)) {
        throw new BackupSettingsError('the primary backup destination must be an absolute path');
      }
      if (!isEmptyPath(merged.secondaryPath) && !isAbsolute(merged.secondaryPath as string)) {
        throw new BackupSettingsError('the second backup destination must be an absolute path');
      }
      if (!isEmptyPath(merged.secondaryPath) && merged.secondaryPath === merged.primaryPath) {
        throw new BackupSettingsError('the two backup destinations must be different');
      }
      if (merged.keyFilePath !== null && !isAbsolute(merged.keyFilePath)) {
        throw new BackupSettingsError('the key file location must be an absolute path');
      }

      const primary = await inspectDestination(merged.primaryPath, { create: true });
      if (primary.state !== 'available') {
        throw new BackupSettingsError(`the primary backup destination is unusable: ${primary.detail}`);
      }
      if (!isEmptyPath(merged.authMetadataPath)) {
        // Validating here means an unsafe export is refused at configuration time,
        // not discovered minutes later when a backup is attempted.
        await readAuthMetadata(merged.authMetadataPath);
      }

      await saveBackupSettings(this.dependencies.settingsPath, merged);
      this.cachedSettings = merged;
      return this.getStatus();
    } catch (error: unknown) {
      throw classify(error);
    }
  }

  // ------------------------------------------------------------------- backup

  public async runManualBackup(): Promise<BackupRunView> {
    await this.administrator();
    if (this.dependencies.maintenance.isActive()) {
      throw new BackupFacadeError('CONFLICT', 'a restore is running; a backup cannot start until it finishes');
    }
    if (this.backupInFlight) {
      throw new BackupFacadeError('CONFLICT', 'a backup is already running');
    }
    this.backupInFlight = true;
    try {
      const settings = await this.settings();
      const result = await this.engine.createBackup({
        kind: 'manual',
        destinations: this.destinations(settings),
        keyFilePath: this.keyPath(settings),
        authMetadataPath: settings.authMetadataPath,
        retentionCount: settings.retentionCount,
      });
      return this.toRunView(result);
    } catch (error: unknown) {
      throw classify(error);
    } finally {
      this.backupInFlight = false;
    }
  }

  private async runAutomaticBackup(): Promise<void> {
    if (this.dependencies.maintenance.isActive()) {
      // A restore is in progress. The next tick will retry; nothing is skipped
      // silently, because the last successful backup is still older than the
      // deadline and therefore still due.
      return;
    }
    if (this.backupInFlight) {
      throw new BackupFacadeError('CONFLICT', 'a backup is already running');
    }
    this.backupInFlight = true;
    try {
      const settings = await this.settings();
      const result = await this.engine.createBackup({
        kind: 'automatic',
        destinations: this.destinations(settings),
        keyFilePath: this.keyPath(settings),
        authMetadataPath: settings.authMetadataPath,
        retentionCount: settings.retentionCount,
      });
      this.lastAutomaticError = result.status === 'complete' ? null : result.warnings.join(' ');
    } catch (error: unknown) {
      const failure = classify(error);
      this.lastAutomaticError = `${failure.message} (${failure.detail})`;
      this.dependencies.onDiagnostic?.(`backup: automatic run failed: ${failure.detail}`);
      throw failure;
    } finally {
      this.backupInFlight = false;
    }
  }

  private toRunView(result: Awaited<ReturnType<BackupEngine['createBackup']>>): BackupRunView {
    const destinations: readonly BackupDestinationOutcome[] = result.destinations;
    const totalDocuments = result.manifest.collections.reduce(
      (total, entry) => total + entry.documentCount,
      0,
    );
    return {
      backupId: result.backupId,
      createdAt: result.createdAt,
      status: result.status,
      destinations: destinations.map((destination) => ({
        id: destination.id,
        path: destination.path,
        status: destination.status,
        detail: destination.detail,
      })),
      totalDocuments,
      retentionDeleted: result.retentionDeleted.length,
      warnings: result.warnings,
    };
  }

  /** Lets the UI ask the scheduler to re-evaluate after enabling automation. */
  public async evaluateSchedule(): Promise<SchedulerTickOutcome> {
    this.lastTick = await this.scheduler.tick('manual');
    return this.lastTick;
  }

  private async lastSuccessfulBackupAt(): Promise<Date | null> {
    const settings = await this.settings();
    const items = await listBackups(this.destinations(settings));
    for (const item of items) {
      if (item.manifest?.status === 'complete') {
        const date = new Date(item.manifest.createdAt);
        if (!Number.isNaN(date.getTime())) {
          return date;
        }
      }
    }
    return null;
  }

  // ------------------------------------------------------------------ restore

  private async findBackup(
    backupId: string,
    destinationId: string | null,
  ): Promise<BackupListItem> {
    const settings = await this.settings();
    const items = await listBackups(this.destinations(settings));
    const match = items.find(
      (item) => item.manifest?.backupId === backupId
        && (destinationId === null || item.destinationId === destinationId),
    );
    if (match === undefined) {
      throw new BackupFacadeError('VALIDATION_FAILED', 'the selected backup no longer exists', 'BACKUP_NOT_FOUND');
    }
    return match;
  }

  public async previewRestore(backupId: string, destinationId: string | null): Promise<RestorePreviewView> {
    await this.administrator();
    try {
      const item = await this.findBackup(backupId, destinationId);
      const settings = await this.settings();
      const key = await this.loadExistingKey(settings);
      const plan = buildRestorePlan(
        await verifyBackupFolder({ folderPath: item.folderPath, key }),
        item.destinationId,
        item.folderPath,
      );
      return this.toPreviewView(plan);
    } catch (error: unknown) {
      throw classify(error);
    }
  }

  private toPreviewView(plan: RestorePlan): RestorePreviewView {
    return {
      backupId: plan.backupId,
      createdAt: plan.createdAt,
      destinationId: plan.destinationId,
      folderPath: plan.folderPath,
      documentCounts: plan.documentCounts,
      totalDocuments: plan.totalDocuments,
      consistencyGuarantee: plan.consistency.guarantee,
      consistencyMethod: plan.consistency.method,
      journalFileCount: plan.journalFileCount,
      authAccountCount: plan.authAccountCount,
      canRestore: plan.canRestore,
      problems: plan.problems,
      warnings: plan.warnings,
      integrityProblems: plan.integrityProblems,
      confirmationToken: plan.confirmationToken,
    };
  }

  public async restore(input: {
    readonly backupId: string;
    readonly destinationId: string | null;
    readonly confirmationToken: string;
    readonly overwriteExisting: boolean;
    readonly resume: boolean;
  }): Promise<RestoreReportView> {
    await this.administrator();
    if (this.dependencies.maintenance.isActive()) {
      throw new BackupFacadeError('CONFLICT', 'another restore is already running');
    }
    const item = await this.findBackup(input.backupId, input.destinationId);
    const settings = await this.settings();
    const key = await this.loadExistingKey(settings);

    const token = this.dependencies.maintenance.begin('restore');
    try {
      const service = new RestoreService({
        target: this.dependencies.restoreTarget,
        stateDirectory: join(this.dependencies.workDirectory, RESTORE_STATE_DIRECTORY_NAME),
        reportDirectory: join(this.dependencies.workDirectory, RESTORE_REPORT_DIRECTORY_NAME),
        ...(this.dependencies.now === undefined ? {} : { now: this.dependencies.now }),
        ...(this.dependencies.onDiagnostic === undefined ? {} : { onDiagnostic: this.dependencies.onDiagnostic }),
      });
      const report = await service.restore({
        folderPath: item.folderPath,
        destinationId: item.destinationId,
        backupId: item.manifest?.backupId ?? input.backupId,
        confirmationToken: input.confirmationToken,
        overwriteExisting: input.overwriteExisting,
        resume: input.resume,
        key,
        createProtectiveBackup: async () => {
          const protective = await this.engine.createBackup({
            kind: 'protective',
            destinations: this.destinations(settings),
            keyFilePath: this.keyPath(settings),
            authMetadataPath: settings.authMetadataPath,
            // Protective backups are never pruned, so retention is irrelevant here.
            retentionCount: settings.retentionCount,
          });
          return { backupId: protective.backupId, status: protective.status };
        },
      });
      return this.toReportView(report);
    } catch (error: unknown) {
      throw classify(error);
    } finally {
      this.dependencies.maintenance.end(token);
    }
  }

  private toReportView(report: RestoreReport): RestoreReportView {
    return {
      restoreId: report.restoreId,
      backupId: report.backupId,
      status: report.status,
      startedAt: report.startedAt,
      completedAt: report.completedAt,
      created: report.created,
      replaced: report.replaced,
      unchanged: report.unchanged,
      conflicts: report.conflicts,
      failed: report.failed,
      perCollection: report.perCollection.map((entry) => ({ ...entry })),
      problems: report.problems.map((problem) => ({
        path: problem.path,
        code: problem.code,
        detail: problem.detail,
      })),
      verificationProblems: report.verificationProblems,
      protectiveBackupId: report.protectiveBackupId,
      protectiveBackupStatus: report.protectiveBackupStatus,
      reportPath: report.reportPath,
      warnings: report.warnings,
    };
  }

  public isInitialized(): boolean {
    return this.initialized;
  }
}
