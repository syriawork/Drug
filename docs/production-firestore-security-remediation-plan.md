# Production Firestore security — remediation plan

Date: 2026-11-22
Type: **read-only security assessment and remediation plan.** No Firestore rule, Function, application
file, IAM, billing or project setting was modified; nothing was deployed, committed or pushed; no
production business document or user record was read. The only repository changes are this document and
the correction block added to `local-backup-production-access-assessment.md`.
Evidence basis: [`local-backup-production-access-verification.md`](./local-backup-production-access-verification.md)
(live ruleset retrieved through the Firebase Rules API; hashes; emulator reproduction of the read and
write matrix).
Companions: [`local-backup-production-access-assessment.md`](./local-backup-production-access-assessment.md),
[`production-migration-runbook.md`](./production-migration-runbook.md),
[`domain-data-architecture.md`](./domain-data-architecture.md).

**Highest-risk finding: the deployed `isAdmin()` treats `assistant` as an administrator, and the
deployed `users` update rule has no field validation. Any assistant can promote itself to `admin` with
one HTTP PATCH, then delete or rewrite every account — including the last administrator.**

---

## 1. What production actually runs

| Item | Value |
|---|---|
| Release | `projects/drug-ordering-system/releases/cloud.firestore` |
| Ruleset | `projects/drug-ordering-system/rulesets/20f570d3-91fe-4440-9ddf-1895087f378f` |
| Released | 2026-11-01T09:25:08.420860Z |
| Matches Git `HEAD` | Yes (CRLF-normalised SHA-256 `8466289…3561`) |
| Matches working copy | **No** (working copy `0a1d9fc…8039`, 107 insertions / 38 deletions) |
| Billing | Disabled (Spark), `billingAccountName: ""` |

Two consequences frame everything below:

1. **The working copy is a candidate, not a description of production.** Its security decisions —
   admin-only account management, server-only profile creation, validated payloads — are **not
   enforced**.
2. **Cloud Functions cannot be deployed on Spark.** Firebase documents that deployment requires Blaze,
   and this project's billing is confirmed disabled. So `createUserProfile` — the "approved" creation
   path that the candidate rules assume — **does not exist in production and cannot be deployed
   without a billing change**. Any remediation that simply sets `allow create: if false` would make
   employee registration impossible. This constraint is what makes the plan staged.

---

## 2. A — Deployed rule paths, operation by operation

Deployed lines refer to the live ruleset (`HEAD` text); the working copy is cited only for comparison.

### 2.1 Helpers (lines 5–34)

```text
isAuthenticated() = request.auth != null
getUserData()     = get(users/$(request.auth.uid)).data
isAdmin()         = authenticated && users/{uid} exists && role in ('admin','assistant')   // ← line 19–24
isApproved()      = authenticated && users/{uid} exists && status == 'approved'
isOwner(userId)   = authenticated && request.auth.uid == userId
```

`isAdmin()` is the single most damaging definition in the file: it collapses the two roles for **every**
rule that uses it, including user administration and deletion.

### 2.2 `users/{userId}` (lines 37–63)

| Operation | Predicate | Constraints |
|---|---|---|
| read | `isOwner(userId) \|\| isAdmin()` | none; an assistant/admin reads every profile, an owner reads their own (including while `pending`/`rejected`) |
| create | `isOwner(userId) && data.uid == auth.uid && role == 'employee' && status == 'pending' && hasException == false` | **no key allow-list, no `name`/`employeeId` type or length check, no reservation lookup** |
| update | `isAdmin()` **OR** owner branch | admin branch: **no field, role, status or immutability constraint** — `role`, `uid`, `employeeId`, `lastOrder*`, `hasException` are all writable, by an assistant too. Owner branch: `affectedKeys ⊆ {name,status}`, `role`/`employeeId`/`uid` unchanged, `status` unchanged or `rejected → pending` |
| delete | `isAdmin()` | **assistant included**; any profile, including other administrators |

### 2.3 `employee_ids/{reservationId}` — **no match block**

Implicit deny for every client. The collection is invisible to the app, including the backup reader
(hence the `incomplete` backup). Nothing in production writes reservations, because the function that
would is not deployed.

### 2.4 `orderSubmissions/{id}` — **no match block**

Implicit deny. Same consequence: not readable by the backup, not restorable. Written only by the
undeployed `submitOrder` callable.

### 2.5 `medicines/{medicineId}` (lines 66–72)

| Operation | Predicate | Constraints |
|---|---|---|
| read | `isAuthenticated()` | **any** signed-in account, including `pending` and `rejected` |
| write | `isAdmin()` (admin **or assistant**) | **none** — no field allow-list, no non-negative check, no requirement that a `stock_logs` row accompanies a stock change |

### 2.6 `orders/{orderId}` (lines 75–81)

| Operation | Predicate | Constraints |
|---|---|---|
| read | `isAdmin()` **or** `isAuthenticated() && resource.data.userId == auth.uid` | own orders readable even while `pending`/`rejected` |
| write | `isAdmin()` (admin or assistant) | **none** — create/update/delete any order, any `userId`, any `items`, any `status`; the audit-trail coupling to `stock_logs` is a client convention, not a rule |

### 2.7 `stock_logs/{logId}` (lines 84–87)

`allow read, write: if isAdmin()` — an assistant can **read, create, update and delete** audit rows.
The Windows client only ever creates them (`mapNewStockLogWrite`, `mapNewInboundStockLogWrite`; no
update/delete path), so the mutability is unused by the app and is purely an exposure.

### 2.8 `order_requests/{requestId}` (lines 90–103)

| Operation | Predicate | Constraints |
|---|---|---|
| read | `isAdmin()` **or** owner (`resource.data.uid`) | managers read all; an employee reads their own |
| create | `isApproved() && data.uid == auth.uid && status == 'pending' && items is list && keys().hasOnly([uid,items,status,requestDate])` | **no `hasAll`**, **no per-item schema**, **no `requestDate == request.time`** → client-chosen timestamp, arbitrary item shapes, omitted `requestDate` |
| update, delete | `isAdmin()` (admin or assistant) | **none** — an assistant can rewrite a request's `uid`, `items`, `status`, or delete it |

### 2.9 `settings/{docId}` (lines 106–112)

| Operation | Predicate | Constraints |
|---|---|---|
| read | `isAuthenticated()` | any signed-in account, including `pending`/`rejected` |
| write | `isAdmin()` (admin or assistant) | **none** — any document id, any fields; `minDaysBetweenOrders = 0`, `allowFridayOrders = true`, arbitrary time windows are all permitted |

---

## 3. B — Effective capability matrix

Actors: **U** unauthenticated · **P** authenticated with no profile or `status != approved` ·
**E** approved employee · **A** assistant (approved) · **D** administrator (approved).

| Collection | Operation | U | P | E | A | D |
|---|---|---|---|---|---|---|
| `users` | read own | ✗ | ✓ | ✓ | ✓ | ✓ |
| | read all | ✗ | ✗ | ✗ | ✓ | ✓ |
| | create own (`employee`/`pending`, arbitrary `employeeId`, extra fields) | ✗ | ✓ | ✓ (only if no document yet) | ✓ (if none) | ✓ (if none) |
| | create for another uid | ✗ | ✗ | ✗ | ✗ | ✗ |
| | update own | ✗ | ✓ `name`,`status` only (`rejected→pending` allowed) | same | same | same (owner branch) |
| | update anyone (any field, incl. `role`,`uid`,`employeeId`,`lastOrder*`,`hasException`) | ✗ | ✗ | ✗ | **✓** | **✓** |
| | delete anyone | ✗ | ✗ | ✗ | **✓** | **✓** |
| `employee_ids` | any | ✗ | ✗ | ✗ | ✗ | ✗ |
| `orderSubmissions` | any | ✗ | ✗ | ✗ | ✗ | ✗ |
| `medicines` | read | ✗ | **✓** | ✓ | ✓ | ✓ |
| | create/update/delete (no field constraints) | ✗ | ✗ | ✗ | ✓ | ✓ |
| `orders` | read own | ✗ | **✓** | ✓ | ✓ | ✓ |
| | read all / write / delete | ✗ | ✗ | ✗ | ✓ | ✓ |
| `stock_logs` | read/create/update/delete | ✗ | ✗ | ✗ | ✓ | ✓ |
| `order_requests` | read own | ✗ | **✓** | ✓ | ✓ | ✓ |
| | create own (`pending`, any payload shape/timestamp) | ✗ | ✗ | ✓ | ✓ | ✓ |
| | update/delete any | ✗ | ✗ | ✗ | ✓ | ✓ |
| `settings` | read | ✗ | **✓** | ✓ | ✓ | ✓ |
| | write any document/field | ✗ | ✗ | ✗ | ✓ | ✓ |

Bold ✓ marks a capability that the project's approved architecture does **not** intend for that role
(see §5). Note that `P` is not harmless: a merely authenticated, never-approved account can read the
catalogue, settings and its own orders, and can create a profile.

---

## 4. C — Abuse scenarios

Each scenario is reachable with an ordinary Firebase ID token and plain Firestore REST calls; none
requires a modified client, a stolen password, or Console access.

### C1 — **Assistant → administrator escalation** (severity: critical)

Precondition: one assistant account (an operational role, presumably held by more staff than `admin`).

```http
PATCH /v1/projects/…/documents/users/{assistantUid}?updateMask.fieldPaths=role
{ "fields": { "role": { "stringValue": "admin" } } }
```

The deployed admin branch of `users` update accepts it: `isAdmin()` is true for an assistant, and there
is no field or value validation. One request converts an operational role into full account
administration. From there the attacker can promote a colluding account, demote or delete every real
administrator, and rewrite `employeeId` on any profile.

Impact: complete loss of the account/role boundary; the "assistant is operational only" owner decision
is unenforced. This is the highest-risk issue in the deployment.

### C2 — Assistant deletes or alters accounts (severity: high)

`DELETE users/{adminUid}` succeeds for an assistant. Deleting all administrators locks the organisation
out of every administrative workflow until Console recovery. Rewriting `employeeId` on a profile
detaches an employee from their identity mapping; rewriting `status` approves an unvetted account or
rejects a legitimate one; rewriting `hasException` grants unlimited ordering outside the cadence rules.

### C3 — Employee-id collision and impersonation (severity: high)

Any authenticated account may create `users/{uid}` with **any** `employeeId`; nothing consults
`employee_ids` (which is empty of client-visible meaning because the provisioning function is not
deployed). Two accounts can therefore hold the same `employeeId`, and an attacker can pre-empt a
legitimate employee's id before that employee registers.

Why it matters even though the app keys on `uid`: printed reports, the admin directory, the Android
admin screen and the employee-facing identity all display `employeeId`/`name`, and the connection
between a stock movement's `uid` and a human being is made through that profile. A collision makes
actor attribution ambiguous in the audit trail, and after deletion a "re-registered" profile inherits
the previous operator's identity in reports. It also permanently poisons any later reservation
migration: `employee_ids` cannot be built safely while duplicates exist (the repository's own
`planEmployeeIdIndex` refuses to proceed while duplicates are present).

### C4 — Self-created profile with forged summary fields (severity: medium-high)

The create rule has no key allow-list, so the payload may include `lastOrderId`, `lastOrderDate`,
`lastOrderMonthYear`, `lastOrderStatus`, `lastOrderIsException`, `pendingOrder`,
`pendingOrderId` and any other field. `hasException`, `role` and `status` are pinned by the rule, but
the *order summary* is not, and the desktop's eligibility logic
(`electron/domain/eligibility.ts`) reads exactly those fields to decide whether an order is allowed
(`lastOrderStatus == 'pending'`, `lastOrderMonthYear == current month`, `lastOrderDate` interval).

Consequences: a forged summary can suppress the "you already ordered this month" / "pending order"
checks for a colluding approved account, or produce a profile whose state contradicts `orders`. It can
also inject fields the mapper ignores today but a future version might trust. Because the profile must
still be approved by an administrator, this is an integrity and audit problem rather than an immediate
privilege grant.

### C5 — Audit-trail erasure (severity: high)

`stock_logs` is writable — including **delete** — by an assistant, and no rule ties a `medicines.stock`
change to a log row. An assistant can adjust stock directly, or delete the movement that recorded a
previous adjustment, leaving `medicines.stock` and the audit trail inconsistent with no trace. The
desktop client never updates or deletes a stock log, so this capability is pure exposure.

### C6 — Inventory and order falsification (severity: high, pre-existing)

`medicines`, `orders` and `settings` accept arbitrary writes from an assistant or admin: negative or
inflated stock, orders created or reassigned to any `userId`, statuses moved without the corresponding
stock movement, `minDaysBetweenOrders` set to 0, `allowFridayOrders` enabled. This is inherent to the
current client-authoritative design (the `submitOrder`/`createUserProfile` callables are not deployed),
so rules can only reduce it, not eliminate it: business invariants such as "an accepted order has one
outward stock log" are not expressible without reading another document per write (and Rules `get()` on
the write path is limited and would not cover list/aggregate logic).

### C7 — Forged order requests (severity: medium)

An approved employee can submit `order_requests` with a client-chosen `requestDate`, arbitrary `items`
(including objects that are not medicine lines, or oversized lists), or no `requestDate` at all. The
first fakes the operational timeline; the second can break the admin request list (the mapper expects a
timestamp and known item shape), which is a low-cost denial of service against processing; the third
creates documents the UI cannot render.

### C8 — Unapproved accounts read operational data (severity: low-medium)

`medicines` and `settings` are readable by `pending` and `rejected` accounts, contrary to decision D1
encoded in the working copy and in the Stage 3 suite. This is catalogue and scheduling disclosure, not
personal data.

### C9 — Delegation/creation ambiguity (severity: low)

`users` create permits a `pending` account to create itself repeatedly only while the document is
absent. Combined with C2 (assistant deletes a profile), a deleted user can immediately re-create a
profile with a *different* `employeeId`, silently detaching from their history.

---

## 5. D — Comparison with `HEAD`, the working copy, and approved decisions

### 5.1 `HEAD` — identical to production

The deployed ruleset is the committed file. So the repository's *committed* state is the vulnerability,
and the working copy is the (unreviewed, undeployed) fix. Neither the runbook nor the assessment may
continue to describe production as if the candidate were live.

### 5.2 Working copy — the intended fix, not yet deployed

| Decision encoded in the working copy / code / tests | Enforced in production? |
|---|---|
| Account administration (create/rename/approve/reject/role/delete) is `admin` only; an assistant is a manager for operations only (`users-rules-emulator.test.ts`, `functions/src/auth/authorization.ts`) | **No** — `isAdmin()` includes assistant |
| `role`/`status` values are enumerated; admin update has structural checks | **No** — no validation |
| Profile creation is server-only, and `employeeId` uniqueness is reserved transactionally (`createUserProfile`, `employee_id` hashing) | **No** — client self-create is open; function not deployed |
| Employee ids are permanently reserved and never deleted | **No** — `employee_ids` is unreachable and unwritten |
| Approved accounts only may read catalogue/settings (D1) | **No** |
| `order_requests` create is schema-validated with a server timestamp (D4) | **No** |
| `employee_ids` / `orderSubmissions` are server-only | **Yes** (implicitly, by absence) |

The working copy also has gaps of its own that this plan must not inherit:

- its admin branch still allows changing `uid` and `employeeId` (only the *owner* branch freezes them),
  and still allows writing `lastOrder*`;
- it does not add an explicit `orderSubmissions` block either;
- its `employee_ids` deny is explicit but behaviourally identical to production's absence.

### 5.3 Declared authority conflict (must be resolved before deploying)

`docs/domain-data-architecture.md` §0.1 names `mobile/drug/firestore.rules` as the **ultimate
authority** ("A1") with SHA-256 `1FA3C607…DC63B` — which is precisely the deployed ruleset. Two
consequences:

1. The working copy has silently diverged from the declared authority; the repository test
   `uses a lab rules file that is byte-identical to the authoritative Android rules` compares the two
   files and cannot pass while they differ.
2. The Android client (outside this workspace, not inspected) currently operates under the *deployed*
   semantics. Changing `isAdmin()` semantics or the create rule is a **cross-client security change**,
   not a desktop-only fix. Its registration screen must keep working (see Phase 1/2 below), and its
   assistant screens must not depend on user-administration capabilities.

### 5.4 Billing constraint

`createUserProfile` cannot be deployed while the project is on Spark. Therefore "self-registration only
through the approved callable" is not deployable today; the plan offers a hardened interim and a
Spark-compatible way to reach the target.

---

## 6. E — Smallest safe remediation

### 6.1 Invariants the rules must satisfy after remediation

1. Only `admin` may create/rename/approve/reject/delete accounts or change `role`/`status`/`hasException`.
2. An `assistant` keeps every operational capability it has today (inventory, orders, request
   processing, settings, stock movements) and gains/loses nothing else.
3. `uid` and `employeeId` are immutable for every client, including an administrator.
4. A profile's stored field set is exactly the known schema; nothing outside it can be created.
5. `employee_ids` and `orderSubmissions` remain unreachable by clients.
6. Existing inventory, order and journal behaviour is unchanged, except that the Firestore audit trail
   becomes append-only.
7. No rule may require a deployed Cloud Function to keep the application working.

### 6.2 Phase 0 — immediate containment (~10 lines, no schema change)

Deploy only the role split. This changes **no** capability except assistant account administration, so
it cannot break inventory, orders, requests, settings or either client's operational screens —
**with one required addition found during implementation.** `users` update also carries the order
processor's own summary write (`order-processing-transaction.updateUserSummary`, `USER_SUMMARY_MASK`),
which an assistant performs today. Keeping that rule admin-only would break order processing, so
Phase 0 includes the summary-only manager branch from §6.3 (six `lastOrder*`/`hasException` fields,
`role`/`status`/`uid`/`employeeId` immutable, `hasException` clearable but never grantable). That
branch is not a user-management capability. Implemented and proved in
`emulator-lab/candidates/firestore.rules.phase0` and
`tests/repositories/phase0-rules-emulator.test.ts`; see the Phase 0 preparation report.

```text
function hasUserDocument() {
  return isAuthenticated() &&
         exists(/databases/$(database)/documents/users/$(request.auth.uid));
}

// User administration only.
function isAdmin() {
  return hasUserDocument() && getUserData().role == 'admin';
}

// Operational workflows: inventory, orders, requests, stock, settings.
function isManager() {
  return hasUserDocument() &&
         (getUserData().role == 'admin' || getUserData().role == 'assistant');
}
```

Then replace `isAdmin()` with `isManager()` **only** where it means "operational manager":
`users` read (line 39), `medicines` write (71), `orders` read/write (77, 80), `stock_logs` (86),
`order_requests` read and update/delete (92, 102), `settings` write (111).
`users` **update (50)** and **delete (62)** keep `isAdmin()` — and now that means administrator only.

Effect: C1 and C2 are closed. C3–C9 remain.

### 6.3 Phase 1 — account-write hardening and payload validation

Replace the `users` block with the following shape (the only structural change in the whole plan):

```text
match /users/{userId} {
  allow read: if isOwner(userId) || isManager();

  // Self-registration stays OPEN on Spark (no callable), but with an exact schema.
  allow create: if isAuthenticated() &&
    request.auth.uid == userId &&
    request.resource.data.keys().hasOnly(
      ['uid','name','employeeId','role','status','hasException']) &&
    request.resource.data.keys().hasAll(['uid','name','employeeId','role','status']) &&
    request.resource.data.uid == request.auth.uid &&
    request.resource.data.role == 'employee' &&
    request.resource.data.status == 'pending' &&
    (!('hasException' in request.resource.data) || request.resource.data.hasException == false) &&
    request.resource.data.name is string &&
    request.resource.data.name.size() > 0 &&
    request.resource.data.name.size() <= 120 &&
    request.resource.data.employeeId is string &&
    request.resource.data.employeeId.size() > 0 &&
    request.resource.data.employeeId.size() <= 64 &&
    request.resource.data.employeeId.matches('^\\S(.*\\S)?$');   // no edge whitespace

  // ADMINISTRATION: only account fields, only admin, only valid values.
  // uid and employeeId are immutable for everyone; lastOrder* is not writable here.
  allow update: if (isAdmin() &&
      request.resource.data.diff(resource.data).affectedKeys()
        .hasOnly(['name','role','status','hasException']) &&
      request.resource.data.uid == resource.data.uid &&
      request.resource.data.employeeId == resource.data.employeeId &&
      request.resource.data.role in ['admin','assistant','employee'] &&
      request.resource.data.status in ['pending','approved','rejected'] &&
      request.resource.data.hasException is bool &&
      request.resource.data.name is string &&
      request.resource.data.name.size() > 0 &&
      request.resource.data.name.size() <= 120
    )
    // ORDER PROCESSING (admin or assistant): the summary the processor owns.
    // hasException may only be CONSUMED here; granting it stays admin-only.
    || (isManager() &&
      request.resource.data.diff(resource.data).affectedKeys().hasOnly(
        ['hasException','lastOrderId','lastOrderDate','lastOrderMonthYear',
         'lastOrderStatus','lastOrderIsException']) &&
      request.resource.data.uid == resource.data.uid &&
      request.resource.data.employeeId == resource.data.employeeId &&
      request.resource.data.role == resource.data.role &&
      request.resource.data.status == resource.data.status &&
      (!('hasException' in request.resource.data.diff(resource.data).affectedKeys())
        || request.resource.data.hasException == false || isAdmin())
    )
    // SELF-SERVICE: an employee may still edit only name/status.
    || (isOwner(userId) &&
      request.resource.data.diff(resource.data).affectedKeys().hasOnly(['name','status']) &&
      request.resource.data.role == resource.data.role &&
      request.resource.data.employeeId == resource.data.employeeId &&
      request.resource.data.uid == resource.data.uid &&
      request.resource.data.name is string &&
      request.resource.data.name.size() > 0 &&
      request.resource.data.name.size() <= 120 &&
      (request.resource.data.status == resource.data.status ||
       (resource.data.status == 'rejected' && request.resource.data.status == 'pending'))
    );

  allow delete: if isAdmin();
}
```

Why the second (manager) branch exists: the Windows order processor writes
`hasException`/`lastOrder*` on the employee's profile **from the client** inside its processing
transaction (`order-processing-transaction.updateUserSummary`, `USER_SUMMARY_MASK`). Without that
branch, processing an order as an assistant would fail — the change would break the business flow.
It deliberately cannot touch `role`, `status`, `uid` or `employeeId`, and it cannot grant
`hasException` (only clear it).

Add explicit server-only blocks (behaviour unchanged; removes ambiguity for future readers and tests):

```text
match /employee_ids/{reservationId} { allow read, write: if false; }
match /orderSubmissions/{submissionId} { allow read, write: if false; }
```

Harden the two payload rules to the working-copy standard (add `isOrderItem`/`isOrderItemList` helpers
from `emulator-lab/firestore.rules` lines 47–78):

```text
match /order_requests/{requestId} {
  allow read: if isManager() || (isAuthenticated() && resource.data.uid == request.auth.uid);
  allow create: if isApproved() &&
    request.resource.data.uid == request.auth.uid &&
    request.resource.data.status == 'pending' &&
    request.resource.data.keys().hasAll(['uid','items','status','requestDate']) &&
    request.resource.data.keys().hasOnly(['uid','items','status','requestDate']) &&
    isOrderItemList(request.resource.data.items) &&
    request.resource.data.requestDate == request.time;
  allow update, delete: if isManager();   // processing
}
```

Restore the approved D1 read restriction:

```text
match /medicines/{medicineId} {
  allow read: if isApproved() || isAdmin();
  allow write: if isManager();
}
match /settings/{docId} {
  allow read: if isApproved() || isAdmin();
  allow write: if isManager();
}
```

### 6.4 Phase 1b — make the Firestore audit trail append-only (recommended)

The desktop client never updates or deletes a stock log (verified: only
`mapNewStockLogWrite`/`mapNewInboundStockLogWrite` exist), so this costs nothing operationally:

```text
match /stock_logs/{logId} {
  allow read: if isManager();
  allow create: if isManager();
  allow update, delete: if false;
}
```

Caveat to verify before deploying: confirm the Android client also never updates/deletes a stock log.
If it does, keep `delete: if isAdmin()` as the soft variant instead. Console/Admin SDK writes still
bypass this, so emergency correction remains possible.

### 6.5 Phase 2 — trusted provisioning (target, blocked on billing)

```text
match /users/{userId} { allow create: if false; }   // plus Phase 1 update/delete rules
```

`createUserProfile` then becomes the only creation path: one transaction that reads
`users/{targetUid}` and `employee_ids/{sha256(employeeId)}`, refuses either existing document, and
creates both. That is the only design that makes employee-id uniqueness atomic, and it is already
implemented and unit/emulator-tested in this repository.

**It cannot be deployed on Spark.** Two owner options:

| Option | Effect | Cost |
|---|---|---|
| **P2a. Enable Blaze and deploy `createUserProfile`** | Full target: server-only creation, atomic reservation, admin provisioning | Billing account + a model change (the project has deliberately stayed on Spark); functions deployment and monitoring |
| **P2b. Keep Spark; provision through Console / the privileged recovery tool** | `create: false` becomes safe because an administrator creates `users/{uid}` + `employee_ids/{hash}` out-of-band (Console bypasses rules; the recovery utility already needs the same privilege model) | Every new employee needs an administrator action; no self-service; needs a written procedure and a duplicate check before creating |

P2b is the honest Spark-compatible route and fits the DR assessment's recommendation (one privileged,
owner-operated tool rather than a second app feature). It must be an explicit owner decision, because
it removes employee self-registration — a workflow change, not a security tweak.

**Do not deploy `create: false` before one of these exists.** On Spark with no callable and no
provisioning procedure, it would lock every new employee out.

### 6.6 What this plan deliberately does NOT change

- **Inventory and order arithmetic.** Rules cannot express "an accepted order has exactly one outward
  stock log" or "stock == the sum of movements" without reading arbitrary documents per write. Phase 1
  leaves `medicines`/`orders` writes at manager level, so C6 remains. Closing it needs trusted
  server-side code (Blaze) — an architecture decision, not a rules patch.
- **Assistant order-summary writes.** The processing flow needs them (C4's forgery vector through
  `lastOrder*` therefore remains, but only for an account that can already alter orders and stock).
- **Last-administrator lockout.** Rules cannot count documents. Mitigation is operational: at least two
  administrators, and Console recovery access (`production-migration-runbook.md` §3).
- **`orderSubmissions` / `employee_ids` access for backup.** Unchanged: still denied, so the backup gap
  and the privileged-recovery recommendation stand.
- **Role of `settings` document id.** Still any id; the app uses `settings/app` only. Tightening to a
  fixed id is a separate, low-value change.

---

## 7. F — Required emulator tests

Run each case twice: against a **frozen copy of the deployed ruleset** (must fail) and against the
candidate (must pass). The frozen copy is what proves the finding and prevents a silent regression; it
should live beside the lab rules, e.g. `emulator-lab/fixtures/firestore.rules.deployed-2026-11-01`
(hash `1fa3c607…`), loaded by a second scratch config so the existing suite keeps using the candidate.

### 7.1 Denied — red on deployed, green on candidate

| # | Actor | Operation | Expected |
|---|---|---|---|
| 1 | assistant | `PATCH users/{self} {role:'admin'}` | 403 |
| 2 | assistant | `PATCH users/{other} {role:'admin'}` | 403 |
| 3 | assistant | `PATCH users/{other} {status:'approved'}` | 403 |
| 4 | assistant | `PATCH users/{other} {employeeId:'X'}` | 403 |
| 5 | assistant | `PATCH users/{other} {hasException:true}` | 403 |
| 6 | assistant | `DELETE users/{other}` | 403 |
| 7 | assistant | `DELETE users/{admin}` | 403 |
| 8 | admin | `PATCH users/{other} {employeeId:'X'}` | 403 |
| 9 | admin | `PATCH users/{other} {uid:'ghost'}` | 403 |
| 10 | admin | `PATCH users/{other} {lastOrderMonthYear:'01-2020'}` | 403 |
| 11 | admin | `PATCH users/{other} {role:'superuser'}` | 403 |
| 12 | employee | `PATCH users/{other} {role:'admin'}` | 403 |
| 13 | any | create own profile with `lastOrderId`/extra field | 403 |
| 14 | any | create own profile with `employeeId:''` or >64 chars | 403 |
| 15 | any | create own profile with `role:'admin'` / `status:'approved'` | 403 |
| 16 | any | create profile for a foreign `uid` | 403 |
| 17 | any | read/write `employee_ids/{any}` (get, create, update, delete) | 403 |
| 18 | any | read/write `orderSubmissions/{any}` | 403 |
| 19 | approved employee | create `order_requests` with `requestDate` in the past | 403 |
| 20 | approved employee | create `order_requests` with empty/6-line/negative-quantity items | 403 |
| 21 | approved employee | create `order_requests` missing `requestDate` or with an extra key | 403 |
| 22 | pending/rejected | read `medicines`, `settings` | 403 |
| 23 | assistant | `update`/`delete` a `stock_logs` row (Phase 1b) | 403 |
| 24 | assistant | `PATCH users/{other} {status:...}` while also writing `lastOrder*` | 403 |

### 7.2 Allowed — must stay green (regression guards)

| # | Actor | Operation | Expected |
|---|---|---|---|
| 25 | assistant | read all `users`; create/update/delete `medicines`; write `orders`; `settings/app`; create `stock_logs`; update `order_requests` | 200 |
| 26 | assistant | update an employee's `lastOrder*` **and** clear `hasException` (order processing summary) | 200 |
| 27 | admin | change `role` (`employee↔assistant↔admin`), `status`, `hasException`, `name` | 200 |
| 28 | admin | delete a user | 200 |
| 29 | employee | update own `name`; move `rejected → pending` | 200 |
| 30 | employee | read own profile, own orders, own requests | 200 |
| 31 | any authenticated | create own profile with exactly the five/six allowed keys and a valid `employeeId` (Phase 1; must become 403 in Phase 2) | 200 → 403 |
| 32 | approved employee | create a valid `order_requests` document with `SERVER_TIMESTAMP` | 200 |
| 33 | admin/assistant | process an order end-to-end (order update, medicine stock, stock_log create, user summary) | 200 |

### 7.3 Existing suites that must still pass

`npm run emulator:test:stage9` (user administration), `npm run emulator:test` (Stage 3 matrix),
`npm run emulator:test:stage16` (request submission), `npm run emulator:test:stage14/15` (stock logs and
inbound stock), `npm run test:backup:local` (backup still flags the two denied collections as
`inaccessible`).

Two suites need attention:

- `uses a lab rules file that is byte-identical to the authoritative Android rules` will fail unless
  `mobile/drug/firestore.rules` is updated to the same text — a required, deliberate cross-client step
  (§5.3).
- Any assertion that an assistant may write `users` (if one exists outside the users suite) must be
  deleted, not weakened: it encodes the vulnerability.

---

## 8. G — Severity ranking and immediate action

| Rank | Finding | Severity | Exploit cost | Notes |
|---|---|---|---|---|
| 1 | Assistant → admin self-promotion (C1) | **Critical** | one PATCH | Turns an operational account into full account control |
| 2 | Assistant delete/alter any account, incl. admins (C2) | **High** | one DELETE/PATCH | Lockout; identity/status tampering |
| 3 | Open self-create with arbitrary `employeeId` (C3) | **High** | one POST | Collisions, impersonation, poisons the reservation index |
| 4 | Audit-trail mutation/deletion (C5) | **High** | one PATCH/DELETE | Stock changes without trace |
| 5 | Unconstrained admin update incl. `uid`/`employeeId`/`hasException` (C2) | **High** | one PATCH | Identity and cadence bypass |
| 6 | Inventory/order/settings writes without field or coupling checks (C6) | **High** (pre-existing) | one PATCH | Not closable by rules alone |
| 7 | Self-created forged `lastOrder*` (C4) | Medium-high | one POST | Requires later approval |
| 8 | Forged/malformed `order_requests` (C7) | Medium | one POST | Timeline forgery; request-list DoS |
| 9 | Pending/rejected read catalogue/settings (C8) | Low-medium | read | Disclosure only |
| 10 | Implicit denies not documented; no `orderSubmissions` block (C9) | Low | — | Defence-in-depth/clarity |

### Is immediate production containment advisable?

**Yes — deploy Phase 0 specifically, not the whole plan, and not Phase 1 yet.**

Reasons:

- Phase 0 is ~10 lines and changes exactly one capability: assistant account administration. Nothing
  in the desktop client relies on it (the users screen is administrator-only; the Stage 9 suite already
  asserts assistants are refused), so the regression surface is minimal.
- It closes the only *critical* finding, which requires nothing more than an assistant login.
- It is a rules-only deployment: no billing, no functions, no data migration, no client update, and it
  is reversible in under a minute by redeploying the saved ruleset.
- Phase 1 is larger (create/update semantics, read restrictions, request schema) and touches both
  clients' contract; it needs the emulator matrix, the mobile-rule sync and an owner decision on the
  registration path before it can be scheduled.

If the owner is not ready to deploy at all, the minimum compensating controls are: audit
`users` for `role == 'admin'` documents that should not be administrators, remove assistant accounts
from staff who do not need them, ensure at least two Google accounts retain Console access, and treat
any assistant as administrator-equivalent for trust purposes until Phase 0 lands.

---

## 9. Rollout and rollback

### 9.1 Preconditions (all read-only or local)

1. Freeze artifacts: the deployed ruleset text (hash `1fa3c607…`), the candidate text and its hash,
   recorded in the change log.
2. Emulator proof: red baseline on the frozen deployed rules and green on the candidate for §7.1/§7.2.
3. Confirm at least two `users` documents with `role == 'admin'` and valid `status` (Console read; no
   documents copied into the repo).
4. Confirm the Android client's registration payload keys and its stock-log behaviour (§5.3, §6.4).
5. Confirm `settings/app` and `users` documents contain only known fields; a legacy invalid `role`
   would make the new admin branch unusable for that document until corrected in Console.
6. Written owner approval for the specific phase; publication of rules is a production change.

### 9.2 Deployment (not performed here)

1. Deploy the reviewed file (`firebase deploy --only firestore:rules --project drug-ordering-system`)
   or paste the same text in Console → Firestore → Rules.
2. Record the new ruleset id and release `updateTime` from the Rules API as the audit identifier.
3. Smoke, in this order: admin sign-in and users screen; assistant sign-in and inventory/orders;
   employee sign-in and own history; create an order request; process one order (this exercises the
   manager summary branch); save settings; record inbound stock; run a backup (still expected
   `incomplete` — unchanged).
4. Watch for a 403 spike in the first hour; a legitimate 403 means a rule is stricter than the client.

### 9.3 Rollback

- Rules are versioned and immutable: redeploy the saved deployed text (hash `1fa3c607…`) or use
  Console → Rules history to restore the previous ruleset. No data migration is involved, because none
  of these rules change stored documents.
- Rolling back Phase 0/1 restores the escalation path; record it as an incident, not a routine revert.
- Phase 2 (`create: false`) is the only phase whose rollback has a user-visible effect: reverting
  re-opens self-registration; it never deletes or rewrites a profile or reservation.

### 9.4 Post-deployment audit (read-only, owner-run)

- `users`: duplicate `employeeId`; `role`/`status` outside the enums; `uid` ≠ document id; unexpected
  administrators; profiles with `lastOrder*` inconsistent with `orders`.
- `stock_logs`: gaps against `medicines.stock`/`orders`; rows that no longer match an order.
- `order_requests`: `requestDate` far from any plausible submission window; malformed `items`.
- Authentication ↔ `users`: Auth accounts with no profile, and profiles with no Auth account.

---

## 10. Owner decisions required

1. **Approve Phase 0 deployment now** (role split only). Recommended; it is the containment step.
2. **Approve Phase 1 scope**, in particular: keeping hardened self-registration open on Spark; making
   `uid`/`employeeId` immutable for administrators; restricting catalogue/settings reads to approved
   accounts; validating `order_requests`.
3. **Choose the registration path (Phase 2):** Blaze + `createUserProfile`, or Spark + administrator
   provisioning via Console/the recovery utility. Until then, hardened self-registration must stay.
4. **Approve Phase 1b (append-only `stock_logs`)** after the Android check.
5. **Accept the residual risk** that assistant order processing can still rewrite `lastOrder*`, and that
   inventory/order arithmetic remains client-authoritative until trusted server code exists.
6. **Sync the mobile rules file** so the authority declaration and the byte-identical test remain true.

---

## 11. Residual risk after Phase 0 + Phase 1 (+1b)

- A compromised assistant can still falsify inventory, orders and order summaries; it can no longer
  touch accounts (C6, C4 remain).
- Employee-id uniqueness is only advisory until Phase 2; duplicates must be prevented by approval-time
  checks and audited.
- No rule prevents deleting the last administrator (§6.6); Console recovery is the only path.
- Backups remain `incomplete` and restores remain impossible for four write operations until the
  privileged recovery utility exists.
- The client remains the business-logic authority (no deployed functions), so rules are a coarse
  boundary: they can stop privilege escalation and account tampering, not business-logic forgery.

---

## Appendix — exact first change (Phase 0)

Current deployed text (lines 6–34 helpers, 39/50/62/71/77/80/86/92/102/111 usages):

```text
function isAdmin() {
  return isAuthenticated() &&
         exists(/databases/$(database)/documents/users/$(request.auth.uid)) &&
         (getUserData().role == 'admin' || getUserData().role == 'assistant');
}
```

Proposed replacement:

```text
function hasUserDocument() {
  return isAuthenticated() &&
         exists(/databases/$(database)/documents/users/$(request.auth.uid));
}

function isAdmin() {
  return hasUserDocument() && getUserData().role == 'admin';
}

function isManager() {
  return hasUserDocument() &&
         (getUserData().role == 'admin' || getUserData().role == 'assistant');
}
```

and the eight call-site substitutions listed in §6.2, **plus** the summary-only manager branch in
`users` update described in §6.2. Nothing else changes in Phase 0 — `users` create, all payload rules,
all read rules, the `users` delete rule and `stock_logs` stay exactly as deployed.
