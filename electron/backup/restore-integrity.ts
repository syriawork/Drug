/**
 * Business-integrity rules for a restored dataset (production code).
 *
 * This checker is shared by the emulator rehearsal and by the real restore
 * verifier. It lives in `electron/backup/` rather than in the tests because the
 * application must be able to run it on a customer's machine, where `tests/` is
 * not packaged. `tests/backup/dataset.ts` re-exports it so the existing suites
 * exercise the SAME rules that gate a real restore.
 *
 * APPROVED RESERVATION SEMANTICS
 * Deleting a profile does NOT delete its `employee_ids` reservation. A reservation
 * without a profile is therefore HEALTHY. What still fails:
 *  - a profile whose employeeId has no reservation;
 *  - a reservation whose id is not the hash of its employeeId;
 *  - a reservation whose uid belongs to a profile holding a DIFFERENT employee id;
 *  - a reservation whose uid differs from the profile that owns that employeeId;
 *  - duplicate reservations/profiles for one employee id;
 *  - malformed reservation documents.
 */

import { employeeIdReservationId } from '../../functions/src/profile/employee-id';

/** A document as restored, decoded into plain JavaScript data. */
export interface RestoreDocument {
  readonly path: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface IntegrityReport {
  readonly collectionCounts: Readonly<Record<string, number>>;
  /** Empty means healthy. Every entry names the document and the broken rule. */
  readonly problems: readonly string[];
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function inspectRestoredData(documents: readonly RestoreDocument[]): IntegrityReport {
  const problems: string[] = [];
  const collectionCounts: Record<string, number> = {};
  const byCollection = new Map<string, Map<string, Readonly<Record<string, unknown>>>>();

  const ordered = documents
    .slice()
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

  for (const document of ordered) {
    const segments = document.path.split('/');
    if (segments.length !== 2 || segments[0] === undefined || segments[1] === undefined) {
      problems.push(`invalid document path: ${document.path}`);
      continue;
    }
    const collection = segments[0];
    const id = segments[1];
    collectionCounts[collection] = (collectionCounts[collection] ?? 0) + 1;
    const existing = byCollection.get(collection) ?? new Map();
    existing.set(id, document.data);
    byCollection.set(collection, existing);
  }

  const collection = (name: string): Map<string, Readonly<Record<string, unknown>>> =>
    byCollection.get(name) ?? new Map();

  const users = collection('users');
  const reservations = collection('employee_ids');
  const medicines = collection('medicines');
  const orders = collection('orders');
  const requests = collection('order_requests');
  const stockLogs = collection('stock_logs');
  const submissions = collection('orderSubmissions');

  if (!byCollection.has('settings') || !collection('settings').has('app')) {
    problems.push('settings/app is missing');
  }

  // --- users ----------------------------------------------------------------
  const employeeIdOwners = new Map<string, string[]>();
  for (const [uid, profile] of Array.from(users.entries()).sort()) {
    // LEGACY PROFILES: `uid` and `employeeId` were not always written. An ABSENT
    // key is legitimate and stays absent; a PRESENT one must agree with the
    // document id (or, for employeeId, be a string). Only a present-but-wrong
    // value is damage - treating absence as damage would refuse a restore of a
    // dataset the application itself still has to serve.
    if ('uid' in profile && profile['uid'] !== uid) {
      problems.push(`users/${uid}: uid field ${JSON.stringify(profile['uid'])} does not match the document id`);
    }
    const employeeId = asString(profile['employeeId']);
    if (employeeId !== null) {
      const owners = employeeIdOwners.get(employeeId) ?? [];
      owners.push(uid);
      employeeIdOwners.set(employeeId, owners);
    } else if ('employeeId' in profile) {
      problems.push(`users/${uid}: employeeId field ${JSON.stringify(profile['employeeId'])} is not a usable string`);
    }
    const lastOrderId = profile['lastOrderId'];
    if (typeof lastOrderId === 'string' && lastOrderId.length > 0 && !orders.has(lastOrderId)) {
      problems.push(`users/${uid}: lastOrderId ${lastOrderId} has no matching orders document`);
    }
    if (profile['pendingOrder'] === true) {
      const pendingOrderId = asString(profile['pendingOrderId']);
      if (pendingOrderId === null || !orders.has(pendingOrderId)) {
        problems.push(`users/${uid}: pendingOrder is true but pendingOrderId does not resolve to an order`);
      }
    }
  }
  for (const [employeeId, owners] of Array.from(employeeIdOwners.entries()).sort()) {
    if (owners.length > 1) {
      problems.push(`employeeId ${employeeId} is used by ${owners.length} profiles: ${owners.join(', ')}`);
    }
  }

  // --- employee_ids ---------------------------------------------------------
  // A reservation is PERMANENT: a reservation with no matching profile is a
  // HEALTHY state, not damage and not something to "repair" by deleting it.
  const reservationByEmployeeId = new Map<string, { reservationId: string; uid: string }>();
  for (const [reservationId, reservation] of Array.from(reservations.entries()).sort()) {
    const employeeId = asString(reservation['employeeId']);
    const uid = asString(reservation['uid']);
    if (employeeId === null || uid === null) {
      problems.push(`employee_ids/${reservationId}: employeeId or uid is missing`);
      continue;
    }
    if (employeeIdReservationId(employeeId) !== reservationId) {
      problems.push(`employee_ids/${reservationId}: id is not the hash of employeeId ${employeeId}`);
    }

    const earlier = reservationByEmployeeId.get(employeeId);
    if (earlier !== undefined && earlier.reservationId !== reservationId) {
      problems.push(
        `employee_ids/${reservationId}: employeeId ${employeeId} is also reserved by ${earlier.reservationId} `
        + '(duplicate reservation or hash collision)',
      );
    } else {
      reservationByEmployeeId.set(employeeId, { reservationId, uid });
    }

    const reservationOwnerProfile = users.get(uid);
    if (reservationOwnerProfile !== undefined && reservationOwnerProfile['employeeId'] !== employeeId) {
      problems.push(
        `employee_ids/${reservationId}: uid ${uid} belongs to a profile for employee id `
        + `${String(reservationOwnerProfile['employeeId'])}, not ${employeeId}`,
      );
    }

    const profileUids = employeeIdOwners.get(employeeId) ?? [];
    if (profileUids.length > 0 && !profileUids.includes(uid)) {
      problems.push(
        `employee_ids/${reservationId}: uid ${uid} does not match the profile(s) `
        + `for employeeId ${employeeId}: ${profileUids.join(', ')}`,
      );
    }
    // No profile owns this employeeId: the reservation is RETAINED by policy.
  }
  for (const [uid, profile] of Array.from(users.entries()).sort()) {
    // A profile that HAS an employee id must have its hash reservation. A legacy
    // profile without one is not a reservation holder, so nothing is missing.
    const employeeId = asString(profile['employeeId']);
    if (employeeId !== null && !reservations.has(employeeIdReservationId(employeeId))) {
      problems.push(`users/${uid}: employeeId ${employeeId} has no uniqueness reservation`);
    }
  }

  // --- medicines ------------------------------------------------------------
  for (const [medicineId, medicine] of Array.from(medicines.entries()).sort()) {
    for (const field of ['reservedStock', 'totalInward', 'totalOutward'] as const) {
      const value = medicine[field];
      if (value !== undefined && asNumber(value) === null) {
        problems.push(`medicines/${medicineId}: ${field} is not a number`);
      }
    }
    const stock = asNumber(medicine['stock']);
    const reserved = asNumber(medicine['reservedStock'] ?? 0);
    const maxQuantity = asNumber(medicine['maxQuantity']);
    if (stock === null || stock < 0) {
      problems.push(`medicines/${medicineId}: stock is missing or negative`);
    }
    if (reserved !== null && reserved < 0) {
      problems.push(`medicines/${medicineId}: reservedStock is negative`);
    }
    if (maxQuantity === null || maxQuantity <= 0) {
      problems.push(`medicines/${medicineId}: maxQuantity is missing or not positive`);
    }
  }

  // --- orders ---------------------------------------------------------------
  for (const [orderId, order] of Array.from(orders.entries()).sort()) {
    const userId = asString(order['userId']);
    if (userId === null) {
      problems.push(`orders/${orderId}: userId is missing`);
    } else if (!users.has(userId)) {
      problems.push(`orders/${orderId}: userId ${userId} has no user profile`);
    }
    const requestId = order['requestId'];
    if (typeof requestId === 'string' && requestId.length > 0 && !requests.has(requestId)) {
      problems.push(`orders/${orderId}: requestId ${requestId} has no matching order_requests document`);
    }
  }

  // --- order_requests -------------------------------------------------------
  for (const [requestId, request] of Array.from(requests.entries()).sort()) {
    const uid = asString(request['uid']);
    if (uid === null) {
      problems.push(`order_requests/${requestId}: uid is missing`);
    } else if (!users.has(uid)) {
      problems.push(`order_requests/${requestId}: uid ${uid} has no user profile`);
    }
    const orderId = request['orderId'];
    if (typeof orderId === 'string' && orderId.length > 0 && !orders.has(orderId)) {
      problems.push(`order_requests/${requestId}: orderId ${orderId} has no matching orders document`);
    }
    if (request['status'] === 'processed' && asString(orderId) === null) {
      problems.push(`order_requests/${requestId}: processed request has no orderId`);
    }
  }

  // --- stock_logs -----------------------------------------------------------
  for (const [logId, log] of Array.from(stockLogs.entries()).sort()) {
    const medicineId = asString(log['medicineId']);
    if (medicineId === null) {
      problems.push(`stock_logs/${logId}: medicineId is missing`);
    } else if (!medicines.has(medicineId)) {
      problems.push(`stock_logs/${logId}: medicineId ${medicineId} has no medicine`);
    }
    const quantity = asNumber(log['quantity']);
    if (quantity === null || quantity <= 0) {
      problems.push(`stock_logs/${logId}: quantity must be a positive number`);
    }
    const type = asString(log['type']);
    if (type !== 'inward' && type !== 'outward' && type !== 'reservation') {
      problems.push(`stock_logs/${logId}: type ${String(log['type'])} is not a known movement`);
    }
    const orderId = log['orderId'];
    if (typeof orderId === 'string' && orderId.length > 0 && !orders.has(orderId)) {
      problems.push(`stock_logs/${logId}: orderId ${orderId} has no matching order`);
    }
  }

  // --- orderSubmissions -----------------------------------------------------
  for (const [submissionId, submission] of Array.from(submissions.entries()).sort()) {
    const uid = asString(submission['uid']);
    if (uid === null) {
      problems.push(`orderSubmissions/${submissionId}: uid is missing`);
    } else if (!users.has(uid)) {
      problems.push(`orderSubmissions/${submissionId}: uid ${uid} has no user profile`);
    }
    const orderId = submission['orderId'];
    if (typeof orderId === 'string' && orderId.length > 0 && !orders.has(orderId)) {
      problems.push(`orderSubmissions/${submissionId}: orderId ${orderId} has no matching order`);
    }
  }

  return { collectionCounts, problems };
}
