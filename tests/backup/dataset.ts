/**
 * Canonical backup dataset + restore-integrity checker.
 *
 * WHY THIS FILE IS SHARED BY THE SEED AND THE VERIFY STEP
 * A backup test that writes its own fixture and then asserts a different one can
 * pass while losing data. The SAME builder produces the dataset that is written
 * before the export and the expectation that is compared after the import, so a
 * dropped field, a changed timestamp, a lost Arabic string or a missing document
 * is a failure instead of a surprise found during a real incident.
 *
 * The dataset deliberately covers every persistent business record the
 * application has today:
 *   users            profiles, roles, status, lastOrder* summary
 *   employee_ids     permanent uniqueness reservations (they outlive their profiles)
 *   medicines        stock, reservedStock, maxQuantity, legacy totals
 *   orders           order history, including a legacy Arabic-Indic monthYear
 *   order_requests   legacy request queue in both pending and processed states
 *   stock_logs       audit ledger: inward, outward and reservation movements
 *   orderSubmissions idempotency records written by the submitOrder callable
 *   settings/app     the single settings document
 *
 * `testClocks` is intentionally ABSENT: it is emulator-only state that must
 * never be restored into a real deployment.
 *
 * Nothing here touches a network or a Firebase project.
 */

import { employeeIdReservationId } from '../../functions/src/profile/employee-id';

/** Local-only password for the demo accounts (never a real credential). */
export const BACKUP_PASSWORD = 'Backup-Lab!2026';

export type BackupAccountKey = 'admin' | 'assistant' | 'employee' | 'pending';

export interface BackupAccount {
  readonly key: BackupAccountKey;
  readonly email: string;
  readonly name: string;
  readonly employeeId: string;
  readonly role: 'admin' | 'assistant' | 'employee';
  readonly status: 'pending' | 'approved' | 'rejected';
  readonly hasException: boolean;
}

/**
 * Four accounts, one per meaningful profile state. The pending account exists so
 * the restored dataset proves that a not-yet-approved employee survives a
 * restore: losing it would silently drop a person from the approval queue.
 */
export const BACKUP_ACCOUNTS: readonly BackupAccount[] = [
  {
    key: 'admin',
    email: 'backup.admin@drug-manager.demo',
    name: 'مدير النظام',
    employeeId: 'BACKUP-ADMIN-01',
    role: 'admin',
    status: 'approved',
    hasException: false,
  },
  {
    key: 'assistant',
    email: 'backup.assistant@drug-manager.demo',
    name: 'مساعد الصيدلية',
    employeeId: 'BACKUP-ASSIST-01',
    role: 'assistant',
    status: 'approved',
    hasException: false,
  },
  {
    key: 'employee',
    email: 'backup.employee@drug-manager.demo',
    name: 'صيدلاني',
    employeeId: 'BACKUP-EMP-01',
    role: 'employee',
    status: 'approved',
    hasException: false,
  },
  {
    key: 'pending',
    email: 'backup.pending@drug-manager.demo',
    name: 'قيد المراجعة',
    employeeId: 'BACKUP-EMP-02',
    role: 'employee',
    status: 'pending',
    hasException: false,
  },
];

/**
 * A reservation whose profile no longer exists.
 *
 * APPROVED BUSINESS RULE: deleting a user profile does NOT delete its
 * `employee_ids` reservation. An employee id stays reserved forever and must
 * never be re-issued, so `employee_ids/{hash}` deliberately outlives
 * `users/{uid}`. This entry makes the restore verification cover that state
 * instead of only the tidy one-to-one case.
 */
export const RETAINED_RESERVATION = Object.freeze({
  employeeId: 'BACKUP-EMP-RETIRED-01',
  uid: 'uid-retired-employee-2025',
});

/** One reservation per seeded account, plus the retained reservation above. */
export const EXPECTED_RESERVATION_COUNT = BACKUP_ACCOUNTS.length + 1;

export type UidMap = Readonly<Record<BackupAccountKey, string>>;

/** A document as read from, or written to, Firestore. */
export interface RestoreDocument {
  readonly path: string;
  readonly data: Readonly<Record<string, unknown>>;
}

/** Every collection the restore verification lists and compares. */
export const BACKUP_COLLECTIONS = [
  'users',
  'employee_ids',
  'medicines',
  'orders',
  'order_requests',
  'stock_logs',
  'orderSubmissions',
  'settings',
] as const;

export type BackupCollection = (typeof BACKUP_COLLECTIONS)[number];

const ORDER_DATE = new Date('2026-06-03T08:00:00.000Z');
const ORDER_DATE_LATER = new Date('2026-07-04T09:15:30.250Z');
const REQUEST_DATE = new Date('2026-06-03T07:55:00.000Z');
const REQUEST_DATE_LATER = new Date('2026-07-04T09:10:00.000Z');
const PROCESSED_AT = new Date('2026-06-03T08:00:05.000Z');
const RESERVATION_AT = new Date('2026-06-03T08:00:00.000Z');
const SUBMISSION_AT = new Date('2026-06-03T07:59:59.500Z');
const INWARD_DATE = new Date('2026-05-20T06:30:00.000Z');
const SEEDED_AT = new Date('2026-01-02T00:00:00.000Z');

/** The deterministically named callable idempotency document for one employee. */
export function submissionPath(employeeUid: string): string {
  return `orderSubmissions/${employeeUid}:backup-key-1`;
}

/**
 * Builds the complete expected dataset for the given auth UIDs.
 *
 * The UIDs come from the Auth emulator (and, after a restore, from the restored
 * Auth export), which is exactly why the documents are built from a map rather
 * than hard-coded ids: the verification must accept the SAME uids it seeded, and
 * a changed uid is itself a restore failure.
 */
export function buildExpectedDocuments(uids: UidMap): readonly RestoreDocument[] {
  const employeeProfile: Record<string, unknown> = {
    uid: uids.employee,
    name: 'صيدلاني',
    employeeId: 'BACKUP-EMP-01',
    role: 'employee',
    status: 'approved',
    hasException: false,
    lastOrderId: 'bk-order-1',
    lastOrderDate: ORDER_DATE,
    // Deliberately ASCII: the Windows layer writes ASCII and must not be
    // "normalised" by a restore.
    lastOrderMonthYear: '06-2026',
    lastOrderStatus: 'accepted',
    lastOrderIsException: false,
    pendingOrder: false,
  };

  return [
    // ------------------------------------------------------------------ users
    {
      path: `users/${uids.admin}`,
      data: {
        uid: uids.admin,
        name: 'مدير النظام',
        employeeId: 'BACKUP-ADMIN-01',
        role: 'admin',
        status: 'approved',
        hasException: false,
      },
    },
    {
      path: `users/${uids.assistant}`,
      data: {
        uid: uids.assistant,
        name: 'مساعد الصيدلية',
        employeeId: 'BACKUP-ASSIST-01',
        role: 'assistant',
        status: 'approved',
        hasException: false,
      },
    },
    { path: `users/${uids.employee}`, data: employeeProfile },
    {
      path: `users/${uids.pending}`,
      data: {
        uid: uids.pending,
        name: 'قيد المراجعة',
        employeeId: 'BACKUP-EMP-02',
        role: 'employee',
        status: 'pending',
        hasException: false,
      },
    },

    // ---------------------------------------------------------- employee_ids
    ...BACKUP_ACCOUNTS.map<RestoreDocument>((account) => ({
      path: `employee_ids/${employeeIdReservationId(account.employeeId)}`,
      data: {
        employeeId: account.employeeId,
        uid: uids[account.key],
        createdAt: SEEDED_AT,
      },
    })),
    // A reservation with NO profile: its employee left and the profile was
    // deleted, while the id remained permanently reserved.
    {
      path: `employee_ids/${employeeIdReservationId(RETAINED_RESERVATION.employeeId)}`,
      data: {
        employeeId: RETAINED_RESERVATION.employeeId,
        uid: RETAINED_RESERVATION.uid,
        createdAt: SEEDED_AT,
      },
    },

    // ------------------------------------------------------------- medicines
    {
      path: 'medicines/bk-med-1',
      data: {
        name: 'باراسيتامول 500 ملغ',
        maxQuantity: 6,
        stock: 34,
        reservedStock: 6,
        totalInward: 60,
        totalOutward: 20,
      },
    },
    {
      path: 'medicines/bk-med-2',
      data: {
        name: 'أموكسيسيلين 250 ملغ',
        maxQuantity: 3,
        stock: 0,
        reservedStock: 0,
        totalInward: 25,
        totalOutward: 25,
      },
    },

    // ---------------------------------------------------------------- orders
    {
      path: 'orders/bk-order-1',
      data: {
        id: 'bk-order-1',
        userId: uids.employee,
        userName: 'صيدلاني',
        items: [
          { medicineId: 'bk-med-1', medicineName: 'باراسيتامول 500 ملغ', quantity: 2 },
        ],
        date: ORDER_DATE,
        monthYear: '06-2026',
        status: 'accepted',
        isExceptionOrder: false,
        requestId: 'bk-req-1',
      },
    },
    {
      path: 'orders/bk-order-2',
      data: {
        id: 'bk-order-2',
        userId: uids.employee,
        userName: 'صيدلاني',
        items: [
          { medicineId: 'bk-med-2', medicineName: 'أموكسيسيلين 250 ملغ', quantity: 3 },
        ],
        date: ORDER_DATE_LATER,
        // Legacy Arabic-Indic month, kept byte-for-byte. A restore that
        // reformats it changes business meaning, so it must fail the comparison.
        monthYear: '٠٧-٢٠٢٦',
        status: 'pending',
        isExceptionOrder: true,
        requestId: null,
      },
    },

    // -------------------------------------------------------- order_requests
    {
      path: 'order_requests/bk-req-1',
      data: {
        uid: uids.employee,
        items: [
          { medicineId: 'bk-med-1', medicineName: 'باراسيتامول 500 ملغ', quantity: 2 },
        ],
        status: 'processed',
        requestDate: REQUEST_DATE,
        orderId: 'bk-order-1',
        processedBy: uids.admin,
        processedAt: PROCESSED_AT,
      },
    },
    {
      path: 'order_requests/bk-req-2',
      data: {
        uid: uids.employee,
        items: [
          { medicineId: 'bk-med-2', medicineName: 'أموكسيسيلين 250 ملغ', quantity: 3 },
        ],
        status: 'pending',
        requestDate: REQUEST_DATE_LATER,
      },
    },

    // ------------------------------------------------------------ stock_logs
    {
      path: 'stock_logs/bk-log-out-1',
      data: {
        uid: uids.employee,
        medicineId: 'bk-med-1',
        medicineName: 'باراسيتامول 500 ملغ',
        quantity: 2,
        type: 'outward',
        date: ORDER_DATE,
        userName: 'صيدلاني',
        requestId: 'bk-req-1',
        orderId: 'bk-order-1',
      },
    },
    {
      path: 'stock_logs/bk-log-in-1',
      data: {
        uid: uids.admin,
        medicineId: 'bk-med-2',
        medicineName: 'أموكسيسيلين 250 ملغ',
        quantity: 25,
        type: 'inward',
        date: INWARD_DATE,
        userName: 'استلام شحنة',
      },
    },
    {
      path: 'stock_logs/bk-log-res-1',
      data: {
        id: 'bk-log-res-1',
        medicineId: 'bk-med-1',
        medicineName: 'باراسيتامول 500 ملغ',
        quantity: 2,
        type: 'reservation',
        orderId: 'bk-order-1',
        line: 'bk-med-1',
        uid: uids.employee,
        actorType: 'employee',
        createdAt: RESERVATION_AT,
        action: 'submitOrder',
        idempotencyKey: 'backup-key-1',
        reason: 'pending order reservation',
        availableStockBefore: 36,
        availableStockAfter: 34,
        reservedStockBefore: 4,
        reservedStockAfter: 6,
        onHandBefore: 40,
        onHandAfter: 40,
        orderStatus: 'pending',
      },
    },

    // ------------------------------------------------------ orderSubmissions
    {
      path: submissionPath(uids.employee),
      data: {
        uid: uids.employee,
        payloadHash: 'sha256:0f4a0e2d9c1b7a6e5d4c3b2a1908172635445362718290a1b2c3d4e5f6071829',
        orderId: 'bk-order-1',
        status: 'pending',
        createdAt: SUBMISSION_AT,
      },
    },

    // -------------------------------------------------------------- settings
    {
      path: 'settings/app',
      data: {
        minDaysBetweenOrders: 15,
        maxDailyOrders: 50,
        allowFridayOrders: false,
        startTime: '06:00',
        endTime: '10:00',
        assistantId: 'BACKUP-ASSIST-01',
      },
    },
  ];
}

/** Fixed document counts a healthy restore must produce (per collection). */
export function expectedCollectionCounts(): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const collection of BACKUP_COLLECTIONS) {
    counts[collection] = 0;
  }
  counts['users'] = BACKUP_ACCOUNTS.length;
  counts['employee_ids'] = EXPECTED_RESERVATION_COUNT;
  counts['medicines'] = 2;
  counts['orders'] = 2;
  counts['order_requests'] = 2;
  counts['stock_logs'] = 3;
  counts['orderSubmissions'] = 1;
  counts['settings'] = 1;
  return counts;
}

// ----------------------------------------------------------------- comparison

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Readonly<Record<string, unknown>>;
}

/**
 * Normalises a timestamp string to millisecond precision WITHOUT discarding
 * sub-millisecond digits.
 *
 * Firestore returns `2026-06-03T08:00:00.000000Z` for a value the application
 * wrote from a JavaScript `Date` (`...08:00:00.000Z`). The two strings name the
 * same instant and must compare equal. Digits BEYOND milliseconds are preserved
 * when they are non-zero, so a restore that kept `...123Z` where `...123456Z` was
 * stored still fails instead of being rounded into agreement.
 */
export function normalizeTimestamp(iso: string): string {
  const match = /^(.*T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(iso);
  if (match === null) {
    return iso;
  }
  const whole = match[1] ?? '';
  const fraction = (match[2] ?? '').slice(1);
  const zone = match[3] ?? 'Z';
  const millis = `${fraction}000`.slice(0, 3);
  const beyondMillis = fraction.slice(3).replace(/0+$/u, '');
  return `${whole}.${millis}${beyondMillis}${zone}`;
}

/**
 * Normalises a document value for comparison.
 *
 * A `Date` (what the seed writes) and a `FirestoreTimestamp` (what a read
 * returns) are both reduced to the same RFC 3339 rendering, so the comparison
 * checks the INSTANT and its precision, not the representation. Key order is
 * sorted so object identity differences cannot mask a real field change.
 */
export function canonicalizeValue(value: unknown): unknown {
  if (value instanceof Date) {
    return normalizeTimestamp(value.toISOString());
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const record = asRecord(value);
  if (record === null) {
    return value;
  }
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === 'isoValue' && typeof record['isoValue'] === 'string') {
    return normalizeTimestamp(record['isoValue']);
  }
  const normalised: Record<string, unknown> = {};
  for (const key of keys.sort()) {
    normalised[key] = canonicalizeValue(record[key]);
  }
  return normalised;
}

export function canonicalizeDocument(
  data: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return canonicalizeValue(data) as Readonly<Record<string, unknown>>;
}

// ------------------------------------------------------------ integrity checks

// The checker itself lives in production code (electron/backup/restore-integrity.ts)
// so the rules exercised here are the SAME rules that gate a real restore. It is
// re-exported rather than duplicated: two copies would eventually disagree.
export { inspectRestoredData } from '../../electron/backup/restore-integrity';
export type { IntegrityReport } from '../../electron/backup/restore-integrity';
