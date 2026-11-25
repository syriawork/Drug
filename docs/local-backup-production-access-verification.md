# Production Firestore rules and billing — read-only verification

Date: 2026-11-22
Type: **read-only verification**. No production document was read, no rule, function, application file,
configuration, IAM, billing setting or production resource was modified. Nothing was deployed,
committed or pushed. The only repository change is this document.
Prerequisite: decision 6 in [`local-backup-production-access-assessment.md`](./local-backup-production-access-assessment.md) §9 —
"compare the live Console rules with `emulator-lab/firestore.rules`, and confirm Spark/billing status".

**Headline result: production is NOT running the rules the assessment analysed.** The deployed ruleset is
the *committed* (Git `HEAD`) version, which differs from `emulator-lab/firestore.rules` in the working
tree by 107 insertions / 38 deletions. The backup/restore access gap the assessment describes still
exists and was reproduced against the deployed text, but two of its premises are wrong for production:
`users` create is **not** `false`, and profile creation is **not** server-only in production today.

---

## 1. Verdict summary

| Question | Answer |
|---|---|
| Deployed ruleset | `projects/drug-ordering-system/rulesets/20f570d3-91fe-4440-9ddf-1895087f378f` |
| Deployed via release | `projects/drug-ordering-system/releases/cloud.firestore`, `updateTime` **2026-11-01T09:25:08.420860Z** |
| Identical to Git `HEAD` version? | **Yes** — semantically identical, byte-different only by CRLF line endings (normalised SHA-256 matches) |
| Identical to working copy? | **No** — 107 insertions, 38 deletions; 14 behavioural differences (§4) |
| Billing | **Disabled.** `billingEnabled: false`, `billingAccountName: ""` (§6) |
| Denied query inside the read-only snapshot transaction | **Reproduced.** The denial does not abort the transaction; remaining collections stay readable at one `readTime` (§7) |
| Backup access gap under deployed rules | **Unchanged**: `employee_ids` and `orderSubmissions` reads denied (403, emulator-verified) |
| Restore access gap under deployed rules | **Unchanged**: four write operations denied (403, emulator-verified) |
| New production-only exposure found | Any authenticated user may create **their own** `users` document as `employee`/`pending` with an arbitrary `employeeId` |

---

## 2. Retrieval evidence

Retrieved with the project's isolated Firebase CLI (`emulator-lab/tools`, **firebase-tools 15.34.2**),
already logged in as `phmohammad84@gmail.com`. The CLI's refresh token was used **in memory** to mint an
OAuth access token for the two read-only Google APIs below; the token was never printed, logged or written
to disk, and no credential file was read or added.

| Step | Request | Response |
|---|---|---|
| Releases | `GET https://firebaserules.googleapis.com/v1/projects/drug-ordering-system/releases` | HTTP 200; exactly one release: `projects/drug-ordering-system/releases/cloud.firestore`, `rulesetName = projects/drug-ordering-system/rulesets/20f570d3-91fe-4440-9ddf-1895087f378f`, `createTime = 2026-04-28T07:28:32.153915Z`, `updateTime = 2026-11-01T09:25:08.420860Z` |
| Ruleset source | `GET https://firebaserules.googleapis.com/v1/projects/drug-ordering-system/rulesets/20f570d3-91fe-4440-9ddf-1895087f378f` | HTTP 200; `createTime = 2026-11-01T09:25:07.798879Z`; `metadata.services = ["cloud.firestore"]`; one source file named **`emulator-lab/firestore.rules`** |
| Billing | `GET https://cloudbilling.googleapis.com/v1/projects/drug-ordering-system/billingInfo` | HTTP 200; see §6 |

The live ruleset is a Firestore **release**, and the Firebase Rules API has no monotonic "version"
integer: the identifier is the ruleset UUID above, the deployment timestamp is the release `updateTime`,
and the ruleset's own `createTime` is one second earlier (ruleset created, then released).

Content fingerprints of the deployed file (114 text lines, 4 423 bytes):

| Artifact | SHA-256 |
|---|---|
| Deployed, as returned (CRLF) | `1fa3c6076bba8da4f0e10138b9e61e62257943c3c689b01964f4eab402cdc63b` |
| Deployed, CR removed | `846628924631a769816531aae59565d9a6b3af1c1fdc60f7b2f70fd542a43561` |
| Git `HEAD` (`3b877a3`, blob `3c60471`) | `846628924631a769816531aae59565d9a6b3af1c1fdc60f7b2f70fd542a43561` |
| Working copy (`emulator-lab/firestore.rules`, 183 lines, 8 142 bytes) | `544f9ac65829030b7cf82965b45c3e1bf88053eaad402ece239c2c8fc285bf89` |
| Working copy, CR removed | `0a1d9fc72e3affcdbab37889ce2872772bd8aac8c03263867e047de189748039` |

The mismatch is therefore **not** a line-ending artifact: stripping CR makes deployed and `HEAD` the same
file and leaves the working copy different.

### 2.1 Which local version production runs

- `firebase.json` still points `firestore.rules` at `emulator-lab/firestore.rules`, which is why the
  deployed ruleset stores that file name.
- The deployed text equals the version committed on **2026-10-12** (`3b877a3`, "Baseline: … approved rules
  candidate") and was released on **2026-11-01**.
- The working copy was modified on **2026-11-19** and `git status` shows it as ` M` (uncommitted). The
  107/38 delta below has never been deployed.

---

## 3. Deployed vs Git `HEAD`

Identical after normalising line endings: same helper functions, same six collection blocks (none for
`employee_ids`, none for `orderSubmissions`), same comments, same order. `diff` between `git show
HEAD:emulator-lab/firestore.rules` and the deployed text reports every line changed **only** because the
deployed copy has CRLF endings; with CR removed the SHA-256 values are equal (§2).

Practical consequence: the repository's *committed* rules are an accurate description of production; the
*working-tree* file is not. Everything the assessment cited from the working tree (lines 80–121, 123–125,
153–173) describes an undeployed candidate.

---

## 4. Deployed vs working copy — every behavioural difference

Deployed line numbers refer to the deployed/`HEAD` text; working-copy numbers to
`emulator-lab/firestore.rules`.

| # | Aspect | Deployed (production) | Working copy (uncommitted) | Effect |
|---|---|---|---|---|
| 1 | Helpers | `isAdmin()` = role `admin` **or** `assistant` (lines 19–24) | `hasUserDocument()` added; `isAdmin()` = `admin` only (26–31); new `isManager()` = `admin`+`assistant` (33–36) | Renames the operational meaning; changes who may administer users |
| 2 | `users` read | `isOwner \|\| isAdmin()` (39) | `isOwner \|\| isManager()` (82) | Same effective set |
| 3 | `users` create | Owner may create **their own** document with `role == 'employee'`, `status == 'pending'`, `hasException == false` (42–46) | **`allow create: if false`** (92) | Production permits self-service profile creation; candidate closes it. This is the single most important difference |
| 4 | `users` update | `isAdmin()` branch has **no field, role or status validation** (50–61); assistants included | `isAdmin()` **and** `role`+`status` present **and** both in fixed enums (98–114) | Production lets an admin *or assistant* rewrite any field of any profile, including promoting to `admin`, changing `employeeId`, or editing `lastOrder*` |
| 5 | `users` delete | `isAdmin()` (62) | `isAdmin()` (115) | Production lets an **assistant** delete accounts, including administrators |
| 6 | `employee_ids` | **No `match` block** → implicit deny | Explicit `allow read, write: if false` (123–125) | Behaviourally identical for clients; candidate documents the reservation index and its intent |
| 7 | `medicines` read | `isAuthenticated()` (68) | `isApproved() \|\| isAdmin()` (131) | Production lets `pending`/`rejected` accounts read the catalogue |
| 8 | `medicines` write | `isAdmin()` (71) | `isManager()` (134) | Same effective set |
| 9 | `orders` read/write | `isAdmin()` (77, 80) | `isManager()` (140, 143) | Same effective set |
| 10 | `stock_logs` read/write | `isAdmin()` (86) | `isManager()` (149) | Same effective set |
| 11 | `order_requests` read | `isAdmin()` (92) | `isManager()` (155) | Same effective set |
| 12 | `order_requests` create | `isApproved()` + `uid == auth.uid` + `status == 'pending'` + `items is list` + `keys().hasOnly([uid,items,status,requestDate])` (95–100) | Adds `keys().hasAll(...)`, `isOrderItemList(...)` per-line schema (1–5 lines, id regex, quantity bounds, optional `medicineName`) and **`requestDate == request.time`** (161–169) | Production accepts arbitrary item payloads and a **client-chosen `requestDate`**; it never binds the timestamp to the server clock |
| 13 | `order_requests` update/delete | `isAdmin()` (102) | `isManager()` (170) | Same effective set |
| 14 | `settings` read | `isAuthenticated()` (108) | `isApproved() \|\| isAdmin()` (177) | Production lets `pending`/`rejected` accounts read system settings |
| 15 | `orderSubmissions` | **No `match` block** | **No `match` block** | Denied in both — no difference |
| 16 | Line endings / size | CRLF, 4 423 bytes, 114 lines | LF, 8 142 bytes, 183 lines | Cosmetic for the rules engine; the content differs as listed |

---

## 5. What this means for the backup/restore assessment

### 5.1 Confirmed under the deployed rules

| Operation | Deployed rules | Evidence |
|---|---|---|
| Read `employee_ids` | **Denied** (no `match` block) | Rule text + emulator HTTP 403 `PERMISSION_DENIED` |
| Read `orderSubmissions` | **Denied** (no `match` block) | Rule text + emulator HTTP 403 |
| Create `users/{otherUid}` (restore a deleted profile as admin) | **Denied** — create requires `isOwner(userId)` | Rule text + emulator HTTP 403 |
| Create `employee_ids/{id}` | **Denied** | Rule text + emulator HTTP 403 |
| Create `orderSubmissions/{id}` | **Denied** | Rule text + emulator HTTP 403 |
| Create `order_requests/{id}` on behalf of another user | **Denied** — create requires `uid == auth.uid` | Rule text + emulator HTTP 403 |
| Overwrite an existing `users` document (explicit-overwrite restore path) | **Allowed** | Emulator: `ALLOWED` |

So the four write gaps and the two read gaps that the assessment reports are real against production,
not artefacts of the uncommitted candidate.

### 5.2 Two assessment premises that are wrong for production

1. **"`users` create is `false`; `createUserProfile` is the only profile-creation path."** False for the
   live project. The deployed rule (lines 42–46) lets *any authenticated user* create their own
   `users/{uid}` document as `employee`/`pending` with **any `employeeId`** and **any extra fields**
   (there is no `hasOnly`/`hasAll` on create). Emulator-verified: a brand-new account with no profile
   succeeded in creating its own pending employee profile; creating one with `role: 'admin'` was denied.
   Because no reservation is consulted, the global-uniqueness guarantee the working copy relies on is
   **not currently enforced in production**.
2. **"Admin update requires `role`/`status` to exist and be valid."** That is the working-copy rule
   (98–114). The deployed admin/assistant update branch (50–61) has no field constraint at all.

Two further consequences worth recording even though they are not backup features:

- The deployed `isAdmin()` includes `assistant`, so assistants can **delete accounts** and **rewrite any
  profile field**, including promoting themselves or others to `admin` (text-derived; not emulator-tested
  for the assistant role). The candidate narrows user administration to `admin`.
- `pending` and `rejected` accounts can read `medicines` and `settings` in production.

### 5.3 What does *not* change

- A backup taken by the packaged app against production is still `incomplete` (two collections
  inaccessible) and is therefore still refused by its own restore — the designed failure mode.
- A restore still cannot recreate a deleted profile, a reservation, an idempotency record, or a historical
  order request. The privileged recovery utility recommended in §6 of the assessment remains the only
  complete path, and remains compatible with Spark.
- The rules-only alternatives (A1/A2) are still insufficient for the same reasons (no hashing, no
  uniqueness query, no cross-document atomicity).

### 5.4 A restricted-but-real self-restore path that exists today

Because `users` create is open to the owner, an affected user *can* recreate **their own** deleted profile
— but only as `employee`/`pending`, with no role, status, `lastOrder*` or verified `employeeId`, and with
no `employee_ids` reservation written. That is not a faithful restore and it leaves the uniqueness index
inconsistent with the profile. It must not be presented as disaster recovery, and it is another argument
for keeping the recovery utility as the only sanctioned restore path.

---

## 6. Billing status (confirmed)

```
GET https://cloudbilling.googleapis.com/v1/projects/drug-ordering-system/billingInfo
HTTP 200
{
  "name": "projects/drug-ordering-system/billingInfo",
  "projectId": "drug-ordering-system",
  "billingAccountName": "",
  "billingEnabled": false
}
```

No billing account is linked, so the project is on the free **Spark** plan. Managed Firestore
export/import, scheduled backups and PITR therefore remain unavailable, exactly as the assessment states.
The request was a plain `GET`; the CLI's `checkBillingEnabled()` helper was deliberately **not** used
because it calls `serviceusage` `ensure()`, which can enable an API (a write). No billing or quota state
was altered, and no quota-usage figures were pulled.

---

## 7. Emulator reproduction — denied query inside the read-only snapshot transaction

### 7.1 Method

- A scratch Firebase config in the OS temp directory (never in the repository) loaded the **deployed rules
  file byte-for-byte** (4 423 bytes, `1fa3c607…`), with Auth on `127.0.0.1:9199` and Firestore on
  `127.0.0.1:8180`, project id `demo-rules-check` (a `demo-` id, so it cannot resolve to a real project).
- Started with the project's isolated CLI (`firebase emulators:exec … --only auth,firestore`).
- Fixtures were seeded with the emulator's documented local owner bypass (`Authorization: Bearer owner`),
  exactly as the repository's own harness does. **Every assertion** used a real Firebase ID token for a
  user whose profile is `role: admin, status: approved`, through the application's real
  `FirestoreRestClient` (`dist/electron/services/firestore-rest.js`).
- No production endpoint and no production credential was involved; no repository test was added or
  modified.

### 7.2 Read path (one read-only transaction, one transaction id)

| Order | Query in the same transaction | Result |
|---|---|---|
| 1 | `beginTransaction {readOnly:{}}` | OK |
| 2 | `medicines` | OK, 1 document, `readTime 2026-11-22T09:57:24.945218Z` |
| 3 | `employee_ids` | **403 `PERMISSION_DENIED`** |
| 4 | `users` (after the denial) | **OK**, 1 document, `readTime 2026-11-22T09:57:24.945218Z` |
| 5 | `orderSubmissions` | **403 `PERMISSION_DENIED`** |
| 6 | `stock_logs` (after the second denial) | **OK**, 1 document, `readTime 2026-11-22T09:57:24.945218Z` |
| 7 | `settings`, `order_requests`, `orders` | OK, 1 document each, same `readTime` |
| 8 | `rollback` | OK |

**Answer to the open question:** a `PERMISSION_DENIED` query does **not** poison or abort the read-only
transaction. The transaction stays usable, and every readable collection still returns the *same*
`readTime` — so the six readable collections are still a genuine single snapshot.

### 7.3 Application-level result

`FirestoreSnapshotSource.readSnapshot()` over the eight collections, same deployed rules and same admin
token:

```
method      : firestore-read-only-transaction
guarantee   : consistent-snapshot
readTime    : 2026-11-22T09:57:26.450186Z
users            ok            1 document
employee_ids     inaccessible  PERMISSION_DENIED
medicines        ok            1
orders           ok            1
order_requests   ok            1
stock_logs       ok            1
orderSubmissions inaccessible  PERMISSION_DENIED
settings         ok            1
diagnostics : []
```

The restore-relevant behaviour is exactly as designed: two collections flagged `inaccessible`, the
manifest becomes `incomplete`, and the app's own restore refuses that backup. No silent omission, no
`SNAPSHOT_FAILED`, no degraded "verified-stable-read" fallback.

### 7.4 Write path under the deployed rules (same emulator, real admin token)

| Attempt (through `commitRawWrites`, the restore path) | Result |
|---|---|
| `create users/probe-missing-other` (admin restoring another user) | **DENIED** 403 |
| `replace users/probe-existing-other` (explicit overwrite) | **ALLOWED** |
| `create employee_ids/probe-res-2` | **DENIED** 403 |
| `create orderSubmissions/probe-other:abc123` | **DENIED** 403 |
| `create order_requests/probe-historic-1` for another user | **DENIED** 403 |
| New account `create users/{ownUid}` as `employee`/`pending` | **ALLOWED** |
| Same account `create users/…` as `admin`/`approved` | **DENIED** 403 |
| Same (pending) account `create order_requests/…` with an old `requestDate` | **DENIED** 403 (`isApproved()`) |

The last row shows the request gap is enforced by *status* + *identity*, not by the timestamp: the deployed
create rule never compares `requestDate` to `request.time`, so an **approved** employee could still submit
a forged historical timestamp (text-derived; that exact case was not exercised). It does not change the
restore conclusion, because an administrator is never the owner of the request being restored.

---

## 8. Verification that could not be completed, and why

1. **`gcloud` is not installed** on this machine, so no Application Default Credentials path, no
   `gcloud beta billing projects describe`, and no `gcloud firestore` check was possible. Billing was
   verified through the Cloud Billing REST API with the Firebase CLI's own OAuth session, which is the
   same authoritative source (`billingEnabled` / `billingAccountName`), but it was not cross-checked
   against a second independent tool.
2. **No production documents were read**, by instruction. The live collection roster, document counts and
   whether `employee_ids` / `orderSubmissions` even contain documents remain unknown. Every conclusion
   here is about *authorization*, not about production data.
3. **Emulator ≠ production backend.** The Rules API text is authoritative for rules, and the emulator's
   behaviour (transaction not aborted by a denial) is the best safe evidence available, but the production
   Firestore server could in principle behave differently. If it aborted the transaction, the app would
   raise `SNAPSHOT_FAILED` instead of writing an `incomplete` backup — still a safe failure, only a
   different one.
4. **Deployment provenance was not investigated.** Which operator or tool released the ruleset on
   2026-11-01 was not determined; that needs Cloud Audit Logs, which is outside this read-only scope.
5. **No `firebase deploy --dry-run`** was run, deliberately: the CLI has no read-only "rules diff" command,
   and a deploy attempt is not acceptable here. Comparing against the ruleset the release points at is
   strictly stronger evidence anyway.
6. **Assistant-role behaviour** (delete/update/promote) is derived from rule text only; the emulator probe
   used an `admin` and an unapproved new account, not an `assistant`.
7. **The working-copy candidate remains unqualified.** The repository's emulator suites load the
   *working-copy* rules, so the existing green results say nothing about the deployed text — and the
   inverse is now also true: the deployed rules have never been exercised by the project's own suites.

---

## 9. Actions implied (none taken)

- Decision 6 in the assessment is now **answered**: live rules do **not** match the candidate, and billing
  is confirmed disabled.
- The assessment document itself needs a correction pass: its §2 table, its §1 evidence row and its §3
  premise describe `users` create as `false`, which is true only of the uncommitted candidate. Production
  currently allows owner self-creation. That correction was **not** made here, because this task limited
  the change to this file.
- The privileged recovery utility recommendation is unaffected and still the only complete DR path under
  Spark; if anything it is strengthened, because production additionally has no uniqueness reservation
  enforcement for client-created profiles.
- Whether to deploy the candidate rules is an owner decision and is explicitly out of scope: it is a
  production change, and this verification did not perform or request it.

---

## Appendix — reproducibility

Scratch inputs (all outside the repository, OS temp):

```text
firebase.json          rules -> firestore.rules, auth 127.0.0.1:9199,
                       firestore 127.0.0.1:8180, ui disabled, singleProjectMode
firestore.rules        byte-for-byte copy of the deployed ruleset (sha256 1fa3c607…)
probe.cjs              read path: beginTransaction -> 8 runQueryRaw -> rollback,
                       then FirestoreSnapshotSource.readSnapshot()
probe2.cjs             write path: commitRawWrites per operation, admin + new account
```

Run (from the project root):

```bash
firebase emulators:exec --config <temp>/firebase.json --project demo-rules-check \
  --only auth,firestore "node <temp>/probe.cjs"
```

Both probes exited `0`. The emulator was loaded with the deployed rules and logged no rules-compilation
error. Fixtures and the scratch config were temporary; nothing was written into the project.
