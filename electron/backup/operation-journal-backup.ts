/**
 * Local operation-journal capture (Phase 5).
 *
 * WHAT IS COPIED
 * The final `operation-<sha256>.json` records and any `.corrupt` quarantine files,
 * BYTE FOR BYTE, with their own SHA-256 in the manifest. The journal itself is
 * owned by `OperationJournal`; this module only reads its directory.
 *
 * WHAT IS NEVER DONE
 *  - No record is deleted, renamed, compacted, rewritten or re-validated into a
 *    new shape. The append-only evidence stays evidence.
 *  - Lifecycle statuses (`prepared`, `submission_unknown`, `confirmed`,
 *    `definitively_rejected`, `identity_conflict`, `corrupt`) are counted for the
 *    report but never changed.
 *  - A `.tmp` file is NOT copied: a temporary record is an in-flight write whose
 *    meaning is decided by the journal's own crash-recovery rules. Copying it
 *    would present an uncommitted state as evidence.
 *  - The journal is workstation-local and is NOT restored over a live journal.
 *    Restore never touches it (see restore-service.ts).
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { sha256Hex, type BackupJournalData, type BackupJournalFile } from './backup-format';

const RECORD_FILE_PATTERN = /^operation-[a-f0-9]{64}\.json$/;
const QUARANTINE_FILE_PATTERN = /^quarantine-[0-9a-f-]{36}-.+\.corrupt$/;

const JOURNAL_STATUSES = [
  'prepared',
  'submission_unknown',
  'confirmed',
  'definitively_rejected',
  'identity_conflict',
  'corrupt',
] as const;

export type JournalStatusCounts = Readonly<Record<(typeof JOURNAL_STATUSES)[number], number>>;

export interface JournalBackupResult {
  readonly data: BackupJournalData;
  readonly statusCounts: JournalStatusCounts;
}

export interface JournalSource {
  readJournal(): Promise<JournalBackupResult>;
}

function emptyCounts(): Record<(typeof JOURNAL_STATUSES)[number], number> {
  return {
    prepared: 0,
    submission_unknown: 0,
    confirmed: 0,
    definitively_rejected: 0,
    identity_conflict: 0,
    corrupt: 0,
  };
}

/**
 * Counts lifecycle states without trusting the file.
 *
 * A record that cannot be parsed counts as `corrupt` in the REPORT only; its bytes
 * are still preserved in the backup, because the journal's own recovery may need
 * them. Counting is evidence, not a repair.
 */
export function summariseJournal(files: readonly BackupJournalFile[]): {
  readonly statusCounts: JournalStatusCounts;
  readonly unreadable: number;
} {
  const counts = emptyCounts();
  let unreadable = 0;
  for (const file of files) {
    if (!RECORD_FILE_PATTERN.test(file.name)) {
      continue;
    }
    try {
      const text = Buffer.from(file.content, 'base64').toString('utf8');
      const parsed = JSON.parse(text) as unknown;
      const lifecycle = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)['lifecycle']
        : null;
      const status = typeof lifecycle === 'object' && lifecycle !== null && !Array.isArray(lifecycle)
        ? (lifecycle as Record<string, unknown>)['status']
        : null;
      if (typeof status === 'string' && (JOURNAL_STATUSES as readonly string[]).includes(status)) {
        counts[status as (typeof JOURNAL_STATUSES)[number]] += 1;
      } else {
        unreadable += 1;
      }
    } catch {
      unreadable += 1;
    }
  }
  return { statusCounts: Object.freeze(counts), unreadable };
}

export class OperationJournalSource implements JournalSource {
  private readonly directory: string;

  public constructor(directory: string) {
    this.directory = directory;
  }

  public async readJournal(): Promise<JournalBackupResult> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          data: Object.freeze({
            status: 'not_included',
            files: Object.freeze([]),
            note: 'No local operation journal exists at the configured location on this workstation.',
          }),
          statusCounts: Object.freeze(emptyCounts()),
        };
      }
      return {
        data: Object.freeze({
          status: 'failed',
          files: Object.freeze([]),
          note: 'The local operation journal could not be read.',
        }),
        statusCounts: Object.freeze(emptyCounts()),
      };
    }

    const included = names
      .filter((name) => RECORD_FILE_PATTERN.test(name) || QUARANTINE_FILE_PATTERN.test(name))
      .sort();

    const files: BackupJournalFile[] = [];
    for (const name of included) {
      try {
        const bytes = await readFile(join(this.directory, name));
        files.push(Object.freeze({
          name,
          bytes: bytes.length,
          sha256: sha256Hex(bytes),
          content: bytes.toString('base64'),
        }));
      } catch {
        return {
          data: Object.freeze({
            status: 'failed',
            files: Object.freeze([]),
            note: `The local operation journal record ${name} could not be read.`,
          }),
          statusCounts: Object.freeze(emptyCounts()),
        };
      }
    }

    const summary = summariseJournal(files);
    return {
      data: Object.freeze({
        status: 'included',
        files: Object.freeze(files),
        note: `${files.length} journal file(s) copied byte for byte; counts: `
          + `${JOURNAL_STATUSES.map((status) => `${status}=${summary.statusCounts[status]}`).join(', ')}`
          + (summary.unreadable > 0 ? `, unreadable=${summary.unreadable}` : ''),
      }),
      statusCounts: summary.statusCounts,
    };
  }
}
