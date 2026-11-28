/**
 * Trusted profile creation against the local Auth, Firestore, and Functions
 * emulators (owner decision: employeeId is globally unique).
 *
 * Every assertion below is a real HTTP call: the callable runs in the Functions
 * emulator, Firestore enforces the lab rules, and the Auth emulator issues the
 * ID tokens. Fixture writes/reads use the emulator's documented `Bearer owner`
 * bypass, which is local-only and never a security assertion.
 */
const assert = require('node:assert/strict');
const net = require('node:net');
const { after, before, describe, it } = require('node:test');

const { employeeIdReservationId } = require('../lib/profile/employee-id.js');

const API_KEY = 'demo-emulator-api-key';
const PASSWORD = 'Stage36Profile-Emulator-Only!2026';
const RUN_ID = `${Date.now()}-${process.pid}`;
const EMULATOR_REQUEST_TIMEOUT_MS = 60000;

const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST || '';
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST || '';
const functionsHost = process.env.FUNCTIONS_EMULATOR_HOST || '';
const eventarcHost = process.env.CLOUD_EVENTARC_EMULATOR_HOST || '';
const tasksHost = process.env.CLOUD_TASKS_EMULATOR_HOST || '';
const projectId = process.env.FIREBASE_PROJECT_ID || '';

const createdUids = [];
const createdReservationIds = new Set();

function assertLoopbackEndpoint(value, expectedPort, label) {
  const match = /^(127\.0\.0\.1|localhost|\[?::1\]?):(\d+)$/.exec(value);
  assert.ok(match, `${label} must use a loopback address`);
  assert.equal(Number(match[2]), expectedPort, `${label} must use its dedicated local port`);
}

async function assertListening(endpoint, label) {
  const [host, rawPort] = endpoint.replace(/^https?:\/\//, '').split(':');
  const port = Number(rawPort);
  await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    socket.setTimeout(3000);
    socket.once('connect', () => {
      socket.destroy();
      resolve();
    });
    socket.once('timeout', () => {
      socket.destroy();
      reject(new Error(`${label} did not accept a local connection`));
    });
    socket.once('error', () => reject(new Error(`${label} is unavailable at its loopback port`)));
  });
}

function authUrl(path) {
  return `http://${authHost}/identitytoolkit.googleapis.com/v1/${path}?key=${API_KEY}`;
}

function documentUrl(path) {
  return `http://${firestoreHost}/v1/projects/${projectId}/databases/(default)/documents/${path}`;
}

function callableUrl(name) {
  return `http://${functionsHost}/${projectId}/us-central1/${name}`;
}

async function requestJson(url, options = {}) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(EMULATOR_REQUEST_TIMEOUT_MS) });
}

async function createAuthUser(label) {
  const email = `stage36-${RUN_ID}-${label}@example.test`;
  const response = await requestJson(authUrl('accounts:signUp'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD, returnSecureToken: true }),
  });
  const body = await response.json();
  assert.equal(response.status, 200, 'Auth emulator did not create an isolated test user');
  createdUids.push(body.localId);
  return { uid: body.localId, idToken: body.idToken, email };
}

function encodedFields(profile) {
  const fields = {};
  for (const [key, value] of Object.entries(profile)) {
    fields[key] = typeof value === 'boolean' ? { booleanValue: value } : { stringValue: value };
  }
  return { fields };
}

async function ownerWrite(path, data) {
  const response = await requestJson(documentUrl(path), {
    method: 'PATCH',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify(encodedFields(data)),
  });
  assert.equal(response.status, 200, `fixture write failed for ${path}`);
}

async function ownerRead(path) {
  const response = await requestJson(documentUrl(path), {
    headers: { Authorization: 'Bearer owner' },
  });
  if (response.status === 404) {
    return null;
  }
  assert.equal(response.status, 200, `fixture read failed for ${path}`);
  const body = await response.json();
  const result = {};
  for (const [key, value] of Object.entries(body.fields || {})) {
    result[key] = value.stringValue ?? value.booleanValue ?? value.timestampValue ?? value;
  }
  return result;
}

async function ownerDelete(path) {
  await requestJson(documentUrl(path), { method: 'DELETE', headers: { Authorization: 'Bearer owner' } });
}

async function callCreate(user, data, authenticated = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (authenticated && user) {
    headers.Authorization = `Bearer ${user.idToken}`;
  }
  const response = await requestJson(callableUrl('createUserProfile'), {
    method: 'POST',
    headers,
    body: JSON.stringify({ data }),
  });
  const raw = await response.text();
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    assert.fail(`createUserProfile returned non-JSON HTTP ${response.status}`);
  }
  return { response, body };
}

async function expectCreated(user, data) {
  const { response, body } = await callCreate(user, data);
  assert.equal(response.status, 200, `expected success, got ${response.status} ${JSON.stringify(body)}`);
  createdReservationIds.add(employeeIdReservationId(data.employeeId));
  return body.result;
}

async function expectDenied(user, data, status, code) {
  const { response, body } = await callCreate(user, data);
  assert.notEqual(response.status, 200, `expected a refusal, got 200 ${JSON.stringify(body)}`);
  assert.equal(body.error?.status, status, `unexpected status for ${JSON.stringify(body.error)}`);
  assert.equal(body.error?.details?.code, code, `unexpected code for ${JSON.stringify(body.error)}`);
  assert.equal(JSON.stringify(body).includes(PASSWORD), false);
}

describe('createUserProfile on the local emulators', () => {
  let admin;
  let employee;
  let otherEmployee;

  before(async () => {
    assert.ok(projectId.startsWith('demo-'), 'test requires a demo-* project ID');
    assertLoopbackEndpoint(authHost, 9099, 'Auth emulator');
    assertLoopbackEndpoint(firestoreHost, 8080, 'Firestore emulator');
    assertLoopbackEndpoint(functionsHost, 5001, 'Functions emulator');
    assertLoopbackEndpoint(eventarcHost.replace(/^https?:\/\//, ''), 9299, 'Eventarc emulator');
    assertLoopbackEndpoint(tasksHost.replace(/^https?:\/\//, ''), 9499, 'Cloud Tasks emulator');
    await Promise.all([
      assertListening(authHost, 'Auth emulator'),
      assertListening(firestoreHost, 'Firestore emulator'),
      assertListening(functionsHost, 'Functions emulator'),
      assertListening(eventarcHost.replace(/^https?:\/\//, ''), 'Eventarc emulator'),
      assertListening(tasksHost.replace(/^https?:\/\//, ''), 'Cloud Tasks emulator'),
    ]);

    admin = await createAuthUser('admin');
    employee = await createAuthUser('employee');
    otherEmployee = await createAuthUser('other');

    await ownerWrite(`users/${admin.uid}`, {
      uid: admin.uid,
      name: 'مدير المنشأ',
      employeeId: `S36-${RUN_ID}-ADMIN`,
      role: 'admin',
      status: 'approved',
      hasException: false,
    });
    await ownerWrite(`users/${employee.uid}`, {
      uid: employee.uid,
      name: 'موظف قائم',
      employeeId: `S36-${RUN_ID}-EMP`,
      role: 'employee',
      status: 'approved',
      hasException: false,
    });
  });

  after(async () => {
    for (const uid of createdUids) {
      await ownerDelete(`users/${uid}`);
    }
    for (const reservationId of createdReservationIds) {
      await ownerDelete(`employee_ids/${reservationId}`);
    }
    // Fixture reservations created for ids that were never adopted.
    for (const suffix of ['ADMIN', 'EMP']) {
      await ownerDelete(`employee_ids/${employeeIdReservationId(`S36-${RUN_ID}-${suffix}`)}`);
    }
  });

  it('creates the first profile for an employeeId and reserves it atomically', async () => {
    const user = await createAuthUser('first');
    const employeeId = `S36-${RUN_ID}-FIRST`;

    const result = await expectCreated(user, { name: '  موظف جديد ', employeeId });

    assert.deepEqual(result, {
      uid: user.uid,
      employeeId,
      role: 'employee',
      status: 'pending',
    });

    const profile = await ownerRead(`users/${user.uid}`);
    assert.deepEqual(profile, {
      uid: user.uid,
      name: 'موظف جديد',
      employeeId,
      role: 'employee',
      status: 'pending',
      hasException: false,
    });

    const reservation = await ownerRead(`employee_ids/${employeeIdReservationId(employeeId)}`);
    assert.equal(reservation?.employeeId, employeeId);
    assert.equal(reservation?.uid, user.uid);
    assert.equal(typeof reservation?.createdAt, 'string', 'the reservation carries a server timestamp');
  });

  it('refuses the same employeeId for a second uid, and writes nothing', async () => {
    const owner = await createAuthUser('dup-owner');
    const rival = await createAuthUser('dup-rival');
    const employeeId = `S36-${RUN_ID}-DUP`;

    await expectCreated(owner, { name: 'المالك', employeeId });
    await expectDenied(rival, { name: 'منافس', employeeId }, 'ALREADY_EXISTS', 'employee-id-taken');

    assert.equal(await ownerRead(`users/${rival.uid}`), null, 'the refused attempt leaves no profile');
    const reservation = await ownerRead(`employee_ids/${employeeIdReservationId(employeeId)}`);
    assert.equal(reservation?.uid, owner.uid, 'the reservation still belongs to the first owner');
    assert.equal(await ownerRead(`users/${owner.uid}`) !== null, true);
  });

  it('lets exactly ONE of two concurrent attempts for one employeeId win', async () => {
    const left = await createAuthUser('race-left');
    const right = await createAuthUser('race-right');
    const employeeId = `S36-${RUN_ID}-RACE`;

    const results = await Promise.all([
      callCreate(left, { name: 'يسار', employeeId }),
      callCreate(right, { name: 'يمين', employeeId }),
    ]);

    const successes = results.filter((entry) => entry.response.status === 200);
    const refusals = results.filter((entry) => entry.response.status !== 200);
    assert.equal(successes.length, 1, `exactly one attempt must succeed (${JSON.stringify(results.map((r) => r.response.status))})`);
    assert.equal(refusals.length, 1);
    assert.equal(refusals[0].body.error?.details?.code, 'employee-id-taken');

    const winner = successes[0].body.result.uid;
    createdReservationIds.add(employeeIdReservationId(employeeId));
    const reservation = await ownerRead(`employee_ids/${employeeIdReservationId(employeeId)}`);
    assert.equal(reservation?.uid, winner);

    const loser = winner === left.uid ? right.uid : left.uid;
    assert.equal(await ownerRead(`users/${loser}`), null, 'the losing attempt leaves no profile');
  });

  it('refuses a conflicting second profile for the SAME uid', async () => {
    const user = await createAuthUser('twice');
    const firstId = `S36-${RUN_ID}-TWICE-A`;

    await expectCreated(user, { name: 'أول', employeeId: firstId });
    await expectDenied(user, { name: 'ثانٍ', employeeId: `S36-${RUN_ID}-TWICE-B` }, 'ALREADY_EXISTS', 'profile-exists');

    assert.equal(
      await ownerRead(`employee_ids/${employeeIdReservationId(`S36-${RUN_ID}-TWICE-B`)}`),
      null,
      'a refused second profile must not reserve its employee id',
    );
    assert.equal((await ownerRead(`users/${user.uid}`))?.employeeId, firstId);
  });

  it('never lets self-registration choose a privileged role or an approved status', async () => {
    const user = await createAuthUser('escalate');
    const employeeId = `S36-${RUN_ID}-ESCALATE`;

    await expectDenied(user, { name: 'x', employeeId, role: 'admin' }, 'INVALID_ARGUMENT', 'self-registration-restricted');
    await expectDenied(user, { name: 'x', employeeId, role: 'assistant' }, 'INVALID_ARGUMENT', 'self-registration-restricted');
    await expectDenied(user, { name: 'x', employeeId, status: 'approved' }, 'INVALID_ARGUMENT', 'self-registration-restricted');

    assert.equal(await ownerRead(`users/${user.uid}`), null);
    assert.equal(await ownerRead(`employee_ids/${employeeIdReservationId(employeeId)}`), null);
  });

  it('refuses malformed employee ids with a stable code', async () => {
    const user = await createAuthUser('malformed');
    for (const employeeId of ['', ' EMPTY-LEAD', 'TRAIL ', 'CTRL\u0000CHAR', 'x'.repeat(65), 42]) {
      await expectDenied(user, { name: 'x', employeeId }, 'INVALID_ARGUMENT', 'invalid-employee-id');
    }
    assert.equal(await ownerRead(`users/${user.uid}`), null);
  });

  it('refuses unauthenticated and non-admin provisioning', async () => {
    await expectDenied(null, { name: 'x', employeeId: `S36-${RUN_ID}-ANON` }, 'UNAUTHENTICATED', 'authentication-required');
    await expectDenied(
      employee,
      { uid: otherEmployee.uid, name: 'x', employeeId: `S36-${RUN_ID}-UNAUTHORIZED` },
      'PERMISSION_DENIED',
      'not-administrator',
    );
    assert.equal(await ownerRead(`users/${otherEmployee.uid}`), null);
  });

  it('lets an ADMIN provision another account with an explicit role and status', async () => {
    const target = await createAuthUser('provisioned');
    const employeeId = `S36-${RUN_ID}-PROVISIONED`;

    const result = await expectCreated(admin, {
      uid: target.uid,
      name: 'مساعد معتمد',
      employeeId,
      role: 'assistant',
      status: 'approved',
    });
    assert.deepEqual(result, {
      uid: target.uid,
      employeeId,
      role: 'assistant',
      status: 'approved',
    });

    const profile = await ownerRead(`users/${target.uid}`);
    assert.equal(profile?.role, 'assistant');
    assert.equal(profile?.status, 'approved');
    assert.equal(profile?.employeeId, employeeId);
    assert.equal((await ownerRead(`employee_ids/${employeeIdReservationId(employeeId)}`))?.uid, target.uid);
  });

  it('denies DIRECT client writes to profiles and reservations', async () => {
    // The bypass this whole change closes: a client POST that the old rules
    // accepted must now be refused, even with a perfectly shaped payload.
    const directCreate = await requestJson(`${documentUrl('users')}?documentId=${otherEmployee.uid}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherEmployee.idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          uid: { stringValue: otherEmployee.uid },
          name: { stringValue: 'مباشر' },
          employeeId: { stringValue: `S36-${RUN_ID}-DIRECT` },
          role: { stringValue: 'employee' },
          status: { stringValue: 'pending' },
          hasException: { booleanValue: false },
        },
      }),
    });
    assert.equal(directCreate.status, 403, 'a direct client profile create must be denied');
    assert.equal(await ownerRead(`users/${otherEmployee.uid}`), null);

    const reservationPath = `employee_ids/${employeeIdReservationId(`S36-${RUN_ID}-EMP`)}`;
    for (const method of ['GET', 'PATCH', 'DELETE']) {
      const response = await requestJson(documentUrl(reservationPath), {
        method,
        headers: { Authorization: `Bearer ${otherEmployee.idToken}`, 'Content-Type': 'application/json' },
        ...(method === 'PATCH'
          ? { body: JSON.stringify({ fields: { uid: { stringValue: otherEmployee.uid } } }) }
          : {}),
      });
      assert.equal(response.status, 403, `${method} ${reservationPath} must be denied`);
    }
    const reserveDirectly = await requestJson(`${documentUrl('employee_ids')}?documentId=${employeeIdReservationId('S36-DIRECT-RESERVE')}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherEmployee.idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { employeeId: { stringValue: 'S36-DIRECT-RESERVE' }, uid: { stringValue: otherEmployee.uid } } }),
    });
    assert.equal(reserveDirectly.status, 403, 'a direct reservation create must be denied');
  });

  it('keeps existing admin update/delete and owner-update behaviour correct', async () => {
    const subject = await createAuthUser('managed');
    const employeeId = `S36-${RUN_ID}-MANAGED`;
    await expectCreated(subject, { name: 'قبل', employeeId });

    // Owner may rename itself (name only), still via masked PATCH.
    const ownerPatchMasked = await requestJson(
      `${documentUrl(`users/${subject.uid}`)}?updateMask.fieldPaths=name`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${subject.idToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { name: { stringValue: 'بعد' } } }),
      },
    );
    assert.equal(ownerPatchMasked.status, 200);
    assert.equal((await ownerRead(`users/${subject.uid}`))?.name, 'بعد');

    // Admin approves.
    const approve = await requestJson(
      `${documentUrl(`users/${subject.uid}`)}?updateMask.fieldPaths=status`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${admin.idToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { status: { stringValue: 'approved' } } }),
      },
    );
    assert.equal(approve.status, 200);
    assert.equal((await ownerRead(`users/${subject.uid}`))?.status, 'approved');

    // Employee cannot delete; admin can.
    const employeeDelete = await requestJson(documentUrl(`users/${subject.uid}`), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${employee.idToken}` },
    });
    assert.equal(employeeDelete.status, 403);
    const adminDelete = await requestJson(documentUrl(`users/${subject.uid}`), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.idToken}` },
    });
    assert.equal(adminDelete.status, 200);
    assert.equal(await ownerRead(`users/${subject.uid}`), null);
  });
});
