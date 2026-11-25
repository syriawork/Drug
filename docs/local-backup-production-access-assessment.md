# Local backup and restore — production Firestore access assessment

Date: 2026-11-22
Type: **read-only architecture assessment**. No rule, function, data or configuration change. The
initial version used no credential; the later verification pass used the already-authenticated Firebase
CLI read-only (Rules metadata + billing status only, no documents).
This correction pass changed only this document and created
[`production-firestore-security-remediation-plan.md`](./production-firestore-security-remediation-plan.md).
Companions: [`local-backup-production-access-verification.md`](./local-backup-production-access-verification.md),
[`production-firestore-security-remediation-plan.md`](./production-firestore-security-remediation-plan.md),
[`local-backup-implementation-report.md`](./local-backup-implementation-report.md),
[`backup-and-disaster-recovery-runbook.md`](./backup-and-disaster-recovery-runbook.md).

> ### Correction — 2026-11-22 (read-only verification)
>
> This document was written against `emulator-lab/firestore.rules` in the working tree. The live project
> does **not** run that file. The deployed ruleset
> `projects/drug-ordering-system/rulesets/20f570d3-91fe-4440-9ddf-1895087f378f` (released
> 2026-11-01T09:25:08Z) is the **committed `HEAD`** version, and the working-tree candidate has never
> been deployed. Three statements below are therefore corrected in place:
>
> 1. `users` create is **not** `false` in production; any authenticated user may create their own
>    profile as `employee`/`pending` with an arbitrary `employeeId` and arbitrary extra fields.
> 2. The admin update branch has **no** field/role/status validation in production, and it is open to
>    an assistant as well as an admin.
> 3. Profile creation is **not** server-only in production; `createUserProfile` exists in code but is
>    not deployed (function deployment requires Blaze, and billing is confirmed disabled).
>
> The access gaps this document analyses (reads of `employee_ids` and `orderSubmissions`, and four
> restore writes) are unchanged and were reproduced against the deployed text. See
> [`local-backup-production-access-verification.md`](./local-backup-production-access-verification.md)
> for provenance, hashes and emulator evidence, and
> [`production-firestore-security-remediation-plan.md`](./production-firestore-security-remediation-plan.md)
> for the security consequences and the proposed fix.

Readiness statement: **the local backup/restore implementation is sound, but it cannot be a complete
disaster-recovery mechanism for production while the desktop client is the only participant.**
Read access is missing for two collections and write access is missing for four operations. A rules-only
or read-only fix closes at most half of that gap; the recommendation in §6 is a separate,
owner-operated privileged recovery utility, and it requires explicit owner approval because it is the
one component that intentionally bypasses Firestore Rules.

---

## 1. Evidence basis and confidence

| Fact | Source | Confidence |
|---|---|---|
| **Deployed** rules: owner self-create `employee`/`pending` with no field allow-list; admin/assistant unconstrained `users` update; `employee_ids` and `orderSubmissions` have no match block; `order_requests` create without a timestamp binding | Deployed ruleset `20f570d3…378f`, retrieved through the Firebase Rules API (see the verification document §2) | High (authoritative text + emulator) |
| **Candidate** rules (undeployed): `users` create `false`; explicit `employee_ids` deny; admin-only account management; validated `order_requests` create | `emulator-lab/firestore.rules` (lines 80–121, 123–125, 153–173), uncommitted | High (text), but **not** what production enforces |
| `firebase.json` deploys that exact file; `.firebaserc` names project `drug-ordering-system` | `firebase.json`, `.firebaserc` | High |
| Cloud Functions are **not deployed** | `README.md`: "بلا Cloud Functions (غير منشورة)" | High, as documented by the project itself |
| Desktop reads/writes use the signed-in user's Firebase ID token, so Rules are the only boundary (no Admin SDK, no service account) | `package.json` description, `electron/services/firestore-rest.ts`, `electron/backup/backup-authorization.ts` | High |
| Backup marks a denied collection `inaccessible` and the backup `incomplete`; restore refuses an incomplete backup | `electron/backup/firestore-snapshot.ts`, `electron/backup/restore-service.ts`, report §2–3 | High |
| Restore writes are create-only unless overwrite is confirmed; batch then per-document fallback | `electron/services/firestore-rest.ts` (`commitRawWrites`, `currentDocument.exists:false`), `restore-service.ts` | High |

**Previously unverified, now resolved (2026-11-22):**

1. ~~Whether the live published rules match `emulator-lab/firestore.rules`.~~ **Resolved: they do not.**
   Production equals Git `HEAD` (CRLF-normalised SHA-256 `8466289…3561`), not the working copy
   (`0a1d9fc…8039`). See the verification document §2–4.
2. ~~Whether a denial inside the read-only transaction leaves it usable.~~ **Resolved by emulator
   reproduction against the deployed text:** the transaction stays usable, the remaining collections
   share one `readTime`, and the backup is reported `incomplete` with the two collections
   `inaccessible`. See the verification document §7.

**Still unverified:**

3. The live collection roster and document counts. No production data was read.
4. Whether `employee_ids` contains any reservation documents at all in production (the candidate's
   provisioning path has never run there). No production data was read.

---

## 2. Exactly what production rules deny (A)

Effective access for the only relevant caller, an **approved administrator signing in through the
desktop app**. Rules evaluate the Firebase ID token.

**Which text is described here.** Every row in this table is the **deployed** ruleset
`projects/drug-ordering-system/rulesets/20f570d3-91fe-4440-9ddf-1895087f378f` (released
2026-11-01), which is byte-identical to Git `HEAD` (`3b877a3`) and, as returned by the Rules API
(CRLF), hashes to `1fa3c607…`; a frozen copy lives at
`emulator-lab/fixtures/firestore.rules.deployed-2026-11-01`. That file has **no `isManager()`**: its
single `isAdmin()` accepts `admin` **or** `assistant`, and it has no match block for `employee_ids`
or `orderSubmissions`. The working-copy candidate
(`emulator-lab/firestore.rules`, `544f9ac…`, 107 insertions / 38 deletions, **never deployed**) is
named only where it is explicitly marked as the candidate, because its `isManager()`,
`create: if false`, explicit reservation deny and `requestDate == request.time` binding are **not**
enforced in production.

| Collection | Admin read | Admin create | Admin update | Admin delete | Consequence for backup/restore |
|---|---|---|---|---|---|
| `users` | allowed (`isOwner \|\| isAdmin()`, where `isAdmin()` also covers an assistant) | **denied for another user**; **allowed for the owner's own uid** as `employee`/`pending`, with any `employeeId` and arbitrary extra fields (deployed lines 42–46) | allowed with **no field, role or status validation**, and to an assistant as well as an admin (lines 50–61) | allowed (admin **and** assistant) | Backup reads fine. A deleted profile cannot be recreated **on another user's behalf**; the affected user can self-recreate only as `employee`/`pending`, which is not a faithful restore. An existing profile can be replaced through the explicit overwrite path — and, in production, rewritten field by field. |
| `employee_ids` | **denied** (no `match` block in the deployed ruleset → default deny) | **denied** | **denied** | **denied** | **Collection cannot be backed up**; restore cannot compare, create, or correct reservations. (The undeployed candidate adds an explicit `allow read, write: if false`; the decision is identical, only the documentation differs.) |
| `orderSubmissions` | **denied** (no `match` block → default deny) | **denied** | **denied** | **denied** | **Collection cannot be backed up**; restore cannot detect conflicts or restore idempotency records. |
| `order_requests` | allowed (`isAdmin()`) | **denied for an administrator** (deployed create requires `isApproved()` **and** `data.uid == request.auth.uid` **and** `status == 'pending'` **and** `items is list`, and allows only the keys `uid,items,status,requestDate` — there is **no** `requestDate == request.time` binding in the deployed text) | allowed (`isAdmin()`) | allowed | Backup reads fine. **Missing historical requests cannot be restored**: an admin is not the owner, so `data.uid == request.auth.uid` refuses the create. The deployed rule does accept a client-supplied or absent `requestDate`; the undeployed candidate adds `hasAll`, a per-item schema and the server-timestamp binding, which would block a restore for a second reason. |
| `medicines` | allowed | allowed | allowed | allowed | No gap. |
| `orders` | allowed | allowed | allowed | allowed | No gap (but see duplicate-order risk, §3). |
| `stock_logs` | allowed | allowed | allowed | allowed | No gap. |
| `settings` | allowed | allowed | allowed | allowed | No gap. |

Notes that matter for correctness, not just for permissions:

- **`order_requests` is a fourth write gap** that the earlier implementation report did not list. Any
  restored database missing a request document cannot be completed by the desktop app. This is a
  rules-derived finding (high confidence), not emulator-verified for the admin caller. The deployed
  text blocks it on ownership (`uid == request.auth.uid`), **not** on the timestamp; the timestamp
  requirement exists only in the undeployed candidate.
- **`users` writes are wider than this design assumed.** In production an administrator *and an
  assistant* may update any field of any profile with no validation, and may delete any profile. A
  restore that finds a missing profile still cannot recreate it for that user, but a restore that
  finds a *changed* profile can overwrite it — including `role`, `employeeId` and `lastOrder*`. That
  is acceptable only as disaster recovery, never as routine practice, and it is one of the findings
  in the remediation plan.
- **Self-creation is open in production and is not a restore path.** A user may create their own
  `employee`/`pending` profile with an arbitrary `employeeId`, which is how identity collisions can
  occur today; it does not restore a profile faithfully (role, status, `lastOrder*` and the
  reservation are all lost).
- **`employee_ids` is the uniqueness index, not a cache.** Rules deliberately hide it ("Clients must
  not be able to read who owns an id"). Its documents outlive their profiles by design.
- **Why `orderSubmissions` write access is a correctness requirement, not a convenience.** The
  `submitOrder` callable uses `orderSubmissions/{uid}:{hash}` as its idempotency record. Restoring
  `orders` while leaving `orderSubmissions` empty re-opens the door to a duplicate order from a
  client retry with the same idempotency key. A backup that cannot restore those records can produce
  duplicate inventory movements after recovery.
- **Deleting a reservation to "free" an id is never acceptable** (invariant 5). Any recovery path must
  be forbidden from doing it, including by hand.

---

## 3. Why Firestore Rules cannot close the write gap

This is the decisive technical point, and it is why "add a narrow admin rule" is not a complete
answer even if the no-rules-change invariant were set aside.

1. **Global uniqueness cannot be enforced by Rules.** Rules cannot query a collection by field, so no
   rule can prove that `users/{uid}.employeeId` is unique. That is why the working-copy candidate sets
   creation to `false` and why `createUserProfile` reserves the id inside a transaction. **Production
   does not have that protection today:** the deployed create rule still accepts an owner self-create
   with any `employeeId`, and no reservation is consulted. The duplicate-profile hole is currently
   open, which strengthens — not weakens — the case for a rules-only containment step followed by
   trusted provisioning.
2. **Reservation integrity cannot be enforced by Rules.** A reservation is valid only when
   `documentId == sha256(employeeId)`. Rules have no hashing function, so a rule cannot validate a
   restored reservation; it can only allow or deny the write as a whole.
3. **Restoring `users` + `employee_ids` must be atomic.** A crash between the two writes leaves either
   an orphan profile (its employee id can be taken by someone else) or a permanently blocked id with
   no profile. Rules cannot provide cross-document atomicity for client writes; only a transaction in
   trusted code can.
4. **Restoring reservations at all is a privileged, invariant-preserving act.** The operation must be
   able to create a reservation that no client can create, must refuse to rewrite an existing one, and
   must never delete one. A rule broad enough to allow this is broad enough to let any compromised
   admin session forge or erase the uniqueness history.
5. **Reads are a separate, smaller problem.** `allow read: if isAdmin()` on the two collections would
   close the backup gap with limited blast radius, but it would also hand every admin session the
   `employeeId ↔ uid` mapping that the current design deliberately withholds, and it does nothing for
   creates.

Conclusion: Rules can plausibly fix **backup reads** (at the cost of a deliberate secrecy property)
and **nothing else** that is currently broken. Any architecture that relies on rules changes is
therefore not a complete solution under requirement D.

---

## 4. Options considered (B) and how each scores (C)

Legend: ✅ meets, ⚠️ partial/conditional, ❌ fails.

| Criterion | A1. Narrow read-only rules | A2. Narrow read+write rules | B. Existing deployed Functions | C. Managed export/import (gcloud/Console) | D. Separate privileged recovery utility | E. Manual Console edits |
|---|---|---|---|---|---|---|
| Works on Spark, billing disabled | ✅ | ✅ | ❌ none deployed; deploying needs Blaze | ❌ export/import and backups require billing (Blaze) and a Cloud Storage bucket | ✅ Admin/OAuth data access is ordinary Firestore usage inside the free quota | ✅ Console writes bypass Rules |
| Preserves no-rules-change invariant | ❌ | ❌ | ✅ (but no function exists) | ✅ | ✅ | ✅ |
| Preserves no-function-deployment invariant | ✅ | ✅ | ❌ would need a new deployment | ✅ | ✅ | ✅ |
| No privileged credential in app/renderer | ✅ | ✅ | ✅ | ✅ (owner's own gcloud session, outside the app) | ✅ credential lives only in the separate tool | ✅ no credential |
| Complete backup (all 8 collections) | ✅ | ✅ | ❌ cannot be built without deploying | ✅ (but see billing) | ✅ | ❌ not automatable |
| Safe restore (all gaps) | ❌ | ❌ (uniqueness/atomicity unenforceable) | ❌ | ⚠️ destructive overwrite, no create-only or selective restore, no invariant checks | ✅ with explicit safeguards | ❌ error-prone, no atomicity, no audit |
| Preserves business invariants | ⚠️ weakens reservation secrecy | ❌ reopens uniqueness bypass | — | ❌ import overwrites, cannot protect reservations or pending requests | ✅ if implemented as specified in §6 | ⚠️ depends entirely on operator |
| Operational complexity for a non-technical admin | low | low | high (blocked) | high (gcloud, bucket, IAM) | **medium** (one-time gcloud login, then a wrapper) | high and risky |

### A1. Narrow admin-only read rule

Minimum change would be `match /employee_ids/{id} { allow read: if isAdmin(); }` and a new
`match /orderSubmissions/{id} { allow read: if isAdmin(); }`. Effect: backup becomes `complete`.
Restore still fails for `employee_ids`, `orderSubmissions`, `users` create and `order_requests`
create, so **requirement D is not met**. It also contradicts the explicit privacy rationale in the
rules file and violates invariant 1. Recommended only as a partial measure an owner could choose
later, never as the DR architecture.

### A2. Narrow read + write rules

Would have to allow admin create on `users`, create/update on `employee_ids`, and write on
`orderSubmissions`, plus create on `order_requests`. This cannot enforce the reservation hash, cannot
enforce employee-id uniqueness, cannot make two writes atomic, and would let a stolen admin session
rewrite or delete the uniqueness index. It trades the system's strongest data-integrity guarantee for
a permission bit. **Reject**, independent of invariant 1.

### B. Existing deployed Cloud Functions

The project's own README states Cloud Functions are not deployed, and the code contains only
`createUserProfile`, `submitOrder`, `authorizationProbe`, `setTestClock`, `clearTestClock` — no
administrative export or restore entry point. `createUserProfile` **refuses** a target whose
reservation already exists, so it structurally cannot restore a deleted profile whose reservation
survived; it also refuses an existing profile. `submitOrder` is a business operation, not a restore
primitive. Even if deployment were allowed: gen2 functions require Blaze, response size and timeout
limits make whole-database reads impractical, and a privileged callable would itself be a bypass path
invocable from any admin session. **Not viable and out of scope.**

### C. Firebase CLI, gcloud, Console import/export, managed backups

- `gcloud firestore export/import` requires billing enabled (Blaze) and a Cloud Storage bucket;
  Firebase documents this for both the managed export/import service and scheduled exports
  (<https://firebase.google.com/docs/firestore/manage-data/export-import>). Firestore backup/restore
  and PITR are explicitly outside the free quota
  (<https://firebase.google.com/docs/firestore/quotas>). **Incompatible with Spark.** The claim in
  `docs/production-migration-runbook.md` §5 that the Console offers a usable "Backups / Import and
  Export" path is misleading on this plan and should be corrected later (a documentation defect, not
  a code defect).
- The Firebase CLI has no native Firestore native-mode export/import command; it manages rules,
  indexes, functions and emulator data. `firebase emulators:export` is emulator-only.
- Managed import is also the wrong *shape*: it overwrites documents wholesale, cannot do a
  create-only restore, cannot preserve or validate the reservation index, cannot exclude pending
  requests, and gives no per-document report. Even on Blaze it would not satisfy the restore
  invariants.

### D. Separate trusted administrative recovery utility (recommended)

A small owner-operated program that runs **outside the packaged Electron application**, on the
administrator's computer, using the owner's own Google identity (Application Default Credentials via
`gcloud auth application-default login`, or a short-lived `gcloud auth print-access-token`) and the
Firestore REST API. Google OAuth credentials are not subject to Firestore Security Rules, so this
identity can read all eight collections and write the missing ones — without a service-account key
file, without changing rules, without deploying functions and without billing.

It is Spark-compatible because it performs ordinary document reads and writes within the free daily
quota (50,000 reads / 20,000 writes / 20,000 deletes per day, 1 GiB stored;
<https://firebase.google.com/docs/firestore/quotas>). It re-uses the already-qualified backup format,
AES-256-GCM envelope, manifest/HMAC, journal capture and integrity checker, so there is one file
format and one verification story. The packaged app remains unprivileged and unchanged.

Its cost is precisely its power: it bypasses Rules **by design**, so it must be treated as a
controlled administrative tool, not as an application feature.

### E. Manual Firebase Console edits

Console writes bypass Rules and need no credential beyond the owner's login, so it is a valid
*emergency* path for one document. It cannot produce or verify a backup, cannot restore the dataset,
cannot write `users` + `employee_ids` atomically, cannot set document IDs and field types reliably at
scale, and leaves no machine-verifiable report. **Emergency fallback only, not an architecture.**

---

## 5. Read access versus write access (D)

A solution is only complete if it covers both columns.

| Capability | Today (desktop app, admin ID token) | A1 read-only rules | D privileged utility |
|---|---|---|---|
| Backup `employee_ids` | ❌ denied | ✅ | ✅ |
| Backup `orderSubmissions` | ❌ denied | ✅ | ✅ |
| Restore/create `employee_ids` (hash-validated, never delete) | ❌ denied | ❌ | ✅ transactional |
| Restore/create `users` (deleted profile) | ❌ denied | ❌ | ✅ transactional with its reservation |
| Restore `orderSubmissions` (idempotency preserved) | ❌ denied | ❌ | ✅ |
| Restore missing `order_requests` (historical timestamps) | ❌ denied | ❌ | ✅ |
| Restore `orders` + `stock_logs` + `medicines` + `settings` | ✅ | ✅ | ✅ |
| Preserve permanent reservations | n/a (cannot write) | n/a | ✅ enforced by the tool |

Therefore: A1 alone is a **backup-only** fix. It must not be presented as disaster recovery.

---

## 6. Recommendation

**Adopt one authoritative disaster-recovery path: an owner-operated privileged recovery utility,
separate from the packaged desktop application, running on the administrator's computer with the
owner's own Google identity and no service-account private key. It performs the full backup and the
full restore of the eight collections using the existing encrypted backup format.**

### 6.1 Shape of the recommended architecture

```text
Administrator's PC
├─ Drug Manager (packaged Electron app)          unchanged, unprivileged
│    └─ Firestore REST + admin ID token          6 collections readable, 4 writes work
│    └─ local encrypted backups, scheduler, reports
└─ tools/recovery (separate, never packaged)     owner-operated, privileged
     ├─ credential: ADC / gcloud OAuth token      outside the app, revocable
     ├─ full snapshot: 8 collections              read-only transaction per run
     ├─ full restore: 8 collections               create-only by default, transactional pairs
     ├─ reuses: backup-format, backup-crypto, backup-files, journal capture, integrity checker
     └─ writes: manifest.json + firestore.enc     same on-disk format as the app
```

The utility should not be a second user interface bolted onto the app, and the app must not be able to
invoke or authenticate it. Its only interface is the encrypted backup folder and a JSON report.

### 6.2 Credential model (no key in the app)

| Option | Assessment |
|---|---|
| **ADC via `gcloud auth application-default login`** (recommended) | No key material; a refresh token in the operator's gcloud config, revocable with `gcloud auth revoke` or from the Google account. Supports unattended scheduled runs; still requires an interactive login if the token is revoked. |
| `gcloud auth print-access-token` per run | Shorter-lived, more manual; good for a first trial or an offline DR drill. |
| Service-account key file | **Not recommended.** No technical need, and it creates a long-lived, portable full-access secret. If ever used, it must live outside the project and the app and be rotated, but the default should be ADC. |
| Credential inside Electron Main / preload / renderer | **Excluded** by invariant 3, and unnecessary — this is exactly what the separate tool avoids. |

Least privilege: the identity needs `roles/datastore.user` (Firestore document read/write). It does
**not** need Owner, Editor, `roles/datastore.importExportAdmin`, or any Cloud Storage role. Only if the
Auth account list is later automated would `roles/firebaseauth.viewer` be added, and account
*creation* would need `roles/firebaseauth.admin` — recommend leaving Auth account recovery as a
manual Console step instead.

### 6.3 Behaviour the utility must implement to preserve the invariants

1. **Backup:** one read-only transaction across all eight collections, recording `readTime`;
   `verified-stable-read` fallback labelled honestly; no partial backup presented as complete.
2. **Restore preconditions:** verify encryption, manifest HMAC, checksums, schema and completeness;
   refuse incomplete or damaged backups; require the exact backup id as confirmation.
3. **Protective backup** of current state before any write; abort if it cannot be produced.
4. **Write users and their `employee_ids` reservation in one Firestore transaction**, create-only.
   Validate `sha256(employeeId) == reservationId`, `uid` consistency, and one reservation per
   employee id. An existing reservation is never rewritten or deleted; an existing profile is a
   conflict unless overwrite is explicitly confirmed.
5. **Never delete any document**, never touch `testClocks`, never modify the local operation journal.
6. **Create-only default**, per-document report, re-read verification, machine-readable result.
7. **Flag actionable state:** report pending `order_requests` and any restored `orders` whose
   `orderSubmissions` record is absent, because those re-open work or retry risk after recovery.
8. **No business-rule bypass in the packaged app.** `createUserProfile` stays the sole approved
   path for normal account provisioning; the utility is a separately justified, owner-approved
   *recovery* mechanism only (invariant 4's explicit exception), documented and access-controlled.
9. **Auth account recovery is separate and manual**: an Admin/Console recreation of the Firebase Auth
   user (same uid, new temporary password) must happen before the profile is restored, otherwise the
   restored profile is an orphan. Passwords are unrecoverable by design.

### 6.4 Why this and not the alternatives

It is the only option that (a) runs on Spark with billing disabled, (b) changes no rules and deploys
no functions, (c) keeps every privileged secret out of the application and renderer, (d) covers all
four write gaps, and (e) can enforce reservation integrity and atomic profile creation. Its weakness
is operational: it is a second tool, and the administrator must keep a Google identity and its
credential healthy.

The packaged app remains correct and useful: it is the routine backup and reporting tool for the six
collections it can see, and it must be documented as **not** sufficient for disaster recovery until
the utility exists. Backups produced by the app stay `incomplete` for production and are therefore
refused by its own restore — that is the right failure mode, not a bug to work around.

---

## 7. Impact on the current implementation (no changes made)

- `docs/local-backup-implementation-report.md` §7 is accurate about `employee_ids`,
  `orderSubmissions` and `users` create, but should also record the `order_requests` create gap and
  the duplicate-order risk of restoring `orders` without `orderSubmissions`.
- The deployed rules are not the candidate; §2, §3 and the appendix above have been corrected. The
  security consequences (assistant escalation, open self-creation, unvalidated profile updates) are
  assessed separately in [`production-firestore-security-remediation-plan.md`](./production-firestore-security-remediation-plan.md).
- `docs/backup-and-disaster-recovery-runbook.md` correctly limits readiness to a controlled internal
  trial; it should point at this assessment for the production path.
- The claim in `docs/production-migration-runbook.md` §5 that the Console "Backups / Import and
  Export" can be used should be corrected: those features require Blaze and Cloud Storage.
- No code, rule, function, data or configuration was changed by this assessment; nothing was
  committed or pushed.

---

## 8. Unavoidable limitations of the recommendation

1. **A privileged bypass exists.** Anyone who obtains the operator's Google session and the utility
   can read or rewrite the whole database, ignoring every rule. Mitigations: keep the tool out of the
   packaged app, restrict its folder with OS ACLs, no network listener, reviewable code, mandatory
   protective backup and report, and revoke ADC when not in use.
2. **Auth credentials cannot be backed up.** Deleted Auth accounts need manual recreation (same uid,
   temporary password) before profile restore; the optional sanitised Auth metadata does not change
   this.
3. **Logical restore, not point-in-time recovery.** Document-level `createTime`/`updateTime` are
   server-assigned on rewrite; only stored field values (including field timestamps) are reproduced.
   Deletions between backups are not recoverable.
4. **Spark quotas are shared with the app.** A very large restore can consume the 20,000 daily writes;
   a backup consumes one read per document. Schedule outside working hours and keep an eye on quota.
5. **Local copies only.** The second destination protects against one disk failing, not fire, theft or
   ransomware; off-site custody remains an owner decision.
6. **Two tools, one format.** Operational discipline is required: reports must state which tool
   produced a backup, and the app must never present an incomplete backup as restorable.
7. **Pending requests and conflicts are judgement calls.** The utility reports them; it must not
   silently "fix" business state.

---

## 9. Smallest owner decisions required

Each is a yes/no; nothing below authorises production writes.

1. **Approve the architecture:** a separate, non-packaged, owner-operated recovery utility with
   privileged Firestore access is the only production DR path under Spark. (Without this, the honest
   position is: no complete production DR exists.)
2. **Approve the credential mode:** ADC (`gcloud auth application-default login`) on the
   administrator's PC, with `roles/datastore.user`; no service-account key file, no credential in the
   app. (Fallback decision only if ADC is refused: a key file kept outside the project, rotated, and
   never shipped.)
3. **Name the operator identity and its custody:** which Google account, its 2-step verification, who
   can run the tool, where it is installed, and that at least two project owners exist.
4. **Approve the invariant-4 exception:** the utility may create `users` and its `employee_ids`
   reservation in one transaction **for disaster recovery only**; `createUserProfile` remains the only
   path for normal provisioning, and the utility may never delete or rewrite a reservation.
5. **Choose the operating cadence:** manual complete backup before risky changes plus a scheduled
   unattended run (ADC), or manual only; and whether the app's six-collection daily backup remains
   enabled as a secondary, clearly-labelled convenience copy.
6. **Authorise the read-only verification step:** compare the live Console rules with
   `emulator-lab/firestore.rules`, and confirm Spark/billing status, before any further planning. This
   is read-only and should be done first.

Optional, separate: correct `docs/production-migration-runbook.md` §5.

---

## 10. Verification plan for the recommendation (not executed)

Before the utility is trusted with production, and only after decisions 1–6:

1. Read-only confirmation that the live rules match the assessed text, and that the project is on
   Spark with billing disabled.
2. Emulator run with the same rules: prove that an owner-level OAuth identity reads all eight
   collections and that a Firebase-ID-token admin still cannot (the existing matrix already covers the
   latter).
3. On an **isolated copy** of the data, not production: full backup → verify → delete a profile and a
   reservation → restore → re-verify invariants and timestamps; time the restore and record RTO.
4. Negative tests: wrong key, edited manifest, edited ciphertext, incomplete backup, duplicate
   reservation, mismatched hash, interrupted restore, attempt to delete a reservation (must be
   impossible by construction).
5. Review the tool's allowlist: only the eight collections, no deletes, no `testClocks`, no journal
   writes.

Only after those pass should a controlled production trial be proposed, and any production write still
needs separate explicit owner authorisation.

---

## Appendix — rule excerpts

### Deployed (production), the only version that matters for access today

```text
function isAdmin() {
  return isAuthenticated() &&
         exists(/databases/$(database)/documents/users/$(request.auth.uid)) &&
         (getUserData().role == 'admin' || getUserData().role == 'assistant');   // assistant == admin
}

match /users/{userId} {
  allow read: if isOwner(userId) || isAdmin();
  allow create: if isOwner(userId) &&                    // ANY authenticated user, own uid only
    request.resource.data.uid == request.auth.uid &&
    request.resource.data.role == 'employee' &&
    request.resource.data.status == 'pending' &&
    request.resource.data.hasException == false;         // no field allow-list, no employeeId check
  allow update: if isAdmin() || ( ...owner: name/status only... );   // admin branch: NO validation
  allow delete: if isAdmin();
}

// no match block for employee_ids  → all clients denied
// no match block for orderSubmissions → all clients denied

match /order_requests/{requestId} {
  allow create: if isApproved() &&
    request.resource.data.uid == request.auth.uid &&
    request.resource.data.status == 'pending' &&
    request.resource.data.items is list &&
    request.resource.data.keys().hasOnly(['uid','items','status','requestDate']);
    // no hasAll, no per-item schema, no requestDate == request.time
}
```

### Candidate working copy (NOT deployed) — excerpts that produce the gap

```text
match /users/{userId} {
  allow read: if isOwner(userId) || isManager();
  allow create: if false;                       // server-only: createUserProfile
  allow update: if (isAdmin() && request.resource.data.keys().hasAll(['role','status']) && ...) || ...
  allow delete: if isAdmin();
}

match /employee_ids/{reservationId} {
  allow read, write: if false;                  // server-only reservation index
}

// no match block for orderSubmissions → all clients denied

match /order_requests/{requestId} {
  allow read: if isManager() || (isAuthenticated() && resource.data.uid == request.auth.uid);
  allow create: if isApproved() &&
    request.resource.data.uid == request.auth.uid &&
    request.resource.data.status == 'pending' &&
    request.resource.data.keys().hasAll(['uid','items','status','requestDate']) &&
    request.resource.data.keys().hasOnly(['uid','items','status','requestDate']) &&
    isOrderItemList(request.resource.data.items) &&
    request.resource.data.requestDate == request.time;
  allow update, delete: if isManager();
}
```
