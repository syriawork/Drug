/**
 * Daily automatic backup scheduling.
 *
 * DESIGN CONSTRAINTS
 *  - The application is a desktop app: it is closed at night, so "run at 02:00"
 *    cannot be the only trigger. The schedule is a DAILY DEADLINE: once the
 *    configured hour has passed, a backup is due if the last complete one is older
 *    than that deadline. Opening the app in the morning therefore catches up.
 *  - Only one backup runs at a time. A manual backup and the timer cannot overlap.
 *  - A failing backup is retried, but not in a tight loop: a minimum retry delay
 *    prevents a misconfigured destination from being probed every few seconds.
 *  - Nothing here writes to Firestore. It only asks the engine for a backup.
 *
 * The timing decision is a pure function so it is testable without timers.
 */

export function mostRecentDeadline(now: Date, dailyHour: number): Date {
  const deadline = new Date(now.getTime());
  deadline.setHours(dailyHour, 0, 0, 0);
  if (deadline.getTime() > now.getTime()) {
    deadline.setDate(deadline.getDate() - 1);
  }
  return deadline;
}

/**
 * True when a new automatic backup is due.
 *
 * A manual backup counts as a successful backup: the question is "do we have a
 * recent complete copy?", not "did the timer fire?".
 */
export function isDailyBackupDue(input: {
  readonly lastSuccessfulAt: Date | null;
  readonly now: Date;
  readonly dailyHour: number;
}): boolean {
  if (input.lastSuccessfulAt === null) {
    return true;
  }
  return input.lastSuccessfulAt.getTime() < mostRecentDeadline(input.now, input.dailyHour).getTime();
}

export interface BackupSchedulerOptions {
  readonly isEnabled: () => boolean;
  readonly dailyHour: () => number;
  readonly lastSuccessfulAt: () => Promise<Date | null>;
  readonly run: () => Promise<void>;
  readonly now?: (() => Date) | undefined;
  /** How often the deadline is checked. */
  readonly intervalMs?: number | undefined;
  /** Minimum gap between a failed attempt and the next retry. */
  readonly retryDelayMs?: number | undefined;
  readonly onDiagnostic?: ((message: string) => void) | undefined;
}

export type SchedulerTickOutcome = 'ran' | 'not_due' | 'disabled' | 'busy' | 'retry_delayed' | 'failed';

export class DailyBackupScheduler {
  private readonly options: BackupSchedulerOptions;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private lastAttemptAt: Date | null = null;

  public constructor(options: BackupSchedulerOptions) {
    this.options = options;
  }

  public start(): void {
    if (this.timer !== null) {
      return;
    }
    const interval = this.options.intervalMs ?? 15 * 60 * 1000;
    this.timer = setInterval(() => {
      void this.tick('timer');
    }, interval);
    // A timer must never keep the process alive on its own.
    this.timer.unref?.();
    void this.tick('startup');
  }

  public stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public isRunning(): boolean {
    return this.inFlight;
  }

  public async tick(trigger: 'startup' | 'timer' | 'manual'): Promise<SchedulerTickOutcome> {
    if (!this.options.isEnabled()) {
      return 'disabled';
    }
    if (this.inFlight) {
      return 'busy';
    }

    const now = (this.options.now ?? (() => new Date()))();
    const retryDelay = this.options.retryDelayMs ?? 30 * 60 * 1000;
    if (
      trigger !== 'manual'
      && this.lastAttemptAt !== null
      && now.getTime() - this.lastAttemptAt.getTime() < retryDelay
      && this.lastAttemptAt.getTime() >= mostRecentDeadline(now, this.options.dailyHour()).getTime()
    ) {
      return 'retry_delayed';
    }

    let lastSuccessful: Date | null;
    try {
      lastSuccessful = await this.options.lastSuccessfulAt();
    } catch (error: unknown) {
      this.options.onDiagnostic?.(
        `scheduler: could not read the last backup time: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return 'failed';
    }

    if (!isDailyBackupDue({ lastSuccessfulAt: lastSuccessful, now, dailyHour: this.options.dailyHour() })) {
      return 'not_due';
    }

    this.inFlight = true;
    this.lastAttemptAt = now;
    try {
      await this.options.run();
      return 'ran';
    } catch (error: unknown) {
      this.options.onDiagnostic?.(
        `scheduler: automatic backup failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return 'failed';
    } finally {
      this.inFlight = false;
    }
  }
}
