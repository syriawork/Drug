/**
 * The Main-process write lock used during restoration.
 *
 * Restoration rewrites many documents; ordinary application writes running at the
 * same time would race it (a processed order could be overwritten by the restored
 * copy, or a stock movement could be written against a document that is about to be
 * replaced). The lock does not try to make remote writes transactional - it stops
 * THIS application from starting new business writes while a restore is running.
 *
 * It is checked at the IPC boundary (`createIpcHandlers`), which is the only path a
 * renderer has to a business write. A second application instance is already
 * prevented by the Stage 36A2A single-instance lock, and other clients (Android)
 * cannot be paused from here - that limitation is stated in the runbook, not hidden.
 */

export type MaintenanceReason = 'restore';

export interface MaintenanceState {
  readonly active: boolean;
  readonly reason: MaintenanceReason | null;
  readonly startedAt: string | null;
}

export class MaintenanceLockError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'MaintenanceLockError';
  }
}

export class MaintenanceLock {
  private token: string | null = null;
  private reason: MaintenanceReason | null = null;
  private startedAt: string | null = null;

  /** Acquires the lock; throws instead of queueing, so a caller never waits unknowingly. */
  public begin(reason: MaintenanceReason, now: Date = new Date()): string {
    if (this.token !== null) {
      throw new MaintenanceLockError('another maintenance operation is already running');
    }
    this.token = `${reason}-${now.getTime()}`;
    this.reason = reason;
    this.startedAt = now.toISOString();
    return this.token;
  }

  /** Releases the lock only for the token that owns it. */
  public end(token: string): void {
    if (this.token === token) {
      this.token = null;
      this.reason = null;
      this.startedAt = null;
    }
  }

  public isActive(): boolean {
    return this.token !== null;
  }

  public state(): MaintenanceState {
    return Object.freeze({
      active: this.token !== null,
      reason: this.reason,
      startedAt: this.startedAt,
    });
  }
}
