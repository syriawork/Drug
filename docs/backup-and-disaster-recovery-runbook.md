# Backup and disaster recovery runbook (Drug Manager, local strategy)

Status: **implemented and emulator-qualified; approved for a controlled internal trial only.**
Last revised: 2026-11-22.

This runbook replaces the earlier managed/Firebase-Blaze strategy. The owner's decision is
recorded here and must not be silently reversed:

- The project stays on the **Firebase Spark** plan. No paid Firebase or Google Cloud service
  (PITR, scheduled exports, Cloud Storage buckets, Cloud Functions) may be enabled.
- Backups are taken by the **administrator's Electron application** and stored **locally**, on the
  primary folder and optionally on a second destination such as an external drive.
- Backups and restores are **administrator-only**, manual or scheduled, and a restore is always a
  deliberate, confirmed administrator action.
- Security rules, authentication and business rules are unchanged.

A local backup is a copy of the database's documents, not a managed Firestore snapshot. The
consistency guarantee is described in §4 and is recorded inside every manifest so it can be
audited later.

---

## 1. What is in a backup

All eight application collections, in Firestore's raw wire format (`fields`), so field *types*,
nanosecond timestamps, Arabic text and empty/absent fields survive:

| Collection | Contents |
|---|---|
| `users` | Profiles, roles, approval status, exception flags |
| `employee_ids` | Permanent employee-ID reservations (never deletable business state) |
| `medicines` | Medicine catalogue and stock levels |
| `orders` | Orders and history |
| `order_requests` | Requests raised by employees |
| `stock_logs` | Append-only stock movements |
| `orderSubmissions` | Submission records (document id is `<uid>:<requestId>`) |
| `settings` | Application settings, including permanent counters |

Also captured:

- **The local operation journal** (`<userData>/operations`, append-only JSON records). It is copied
  byte-for-byte with per-file SHA-256 checksums into the manifest. The journal itself is never
  modified, pruned or rotated by the backup engine.
- **Optional Auth metadata**, only as a separately encrypted file and only from an
  already-sanitised export (§7). Password hashes, salts, tokens and provider secrets are refused,
  never silently stripped.

Deliberately excluded: `testClocks` (a test-only collection). Auth *credentials* are never in the
Firestore backup.

### Backup folder layout

```text
<destination>/<UTC timestamp>_bk-<12 hex>/
  manifest.json          # written LAST: counts, sizes, checksums, consistency, status
  firestore.enc          # AES-256-GCM envelope around the raw document payload
  auth-metadata.enc      # only when a sanitised Auth export was supplied
```

A folder without `manifest.json` is an interrupted backup and is never offered for restore.
Folders are created exclusively: an existing name is an error, never an overwrite.

---

## 2. Where things live on the administrator's computer

| Item | Default path |
|---|---|
| Settings | `<userData>/backup/settings.json` |
| Work directory / staging | `<userData>/backup` |
| Restore progress | `<userData>/backup/.restore-state` |
| Restore reports | `<userData>/backup/restore-reports` |
| Encryption key | `<userData>/backup-key/backup-key.json` |
| Default primary destination | `<Documents>/Drug Manager Backups` |

`<userData>` is Electron's per-user application data directory. The key and the settings are
**not** inside a backup destination. Both the primary and the optional secondary destination are
chosen in the application's Backup panel; a path is stored only after it is confirmed writable.

Settings fields: `primaryPath`, `secondaryPath` (nullable), `retentionCount` (30–365, default 30),
`automaticEnabled`, `dailyHour` (0–23, default 02:00 local), `authMetadataPath` (nullable),
`keyFilePath` (nullable; null means the default key location).

---

## 3. Encryption and key custody

- Every payload file is encrypted with **AES-256-GCM**. The 32-byte key is generated with the
  operating system's CSPRNG on first use, written with mode `0600`, and never hardcoded.
- Each file envelope contains a magic marker, a JSON header (key id, backup id, file kind, nonce,
  byte counts) and the GCM authentication tag. The header is **authenticated as additional data**,
  so a file cannot be moved to another backup or relabelled without detection.
- The manifest carries an **HMAC-SHA256** over its contents. A modified manifest is fatal, not a
  warning: its counts and checksums could no longer be trusted.
- The key is **not** stored beside the backups. Losing the key makes every backup unreadable; there
  is no recovery path. The administrator must keep an offline copy of the key somewhere separate
  from the drives that hold the backups (for example a password manager entry or a sealed envelope
  in a different location). This is an owner action, not something the application can do for you.
- The key id (`bk1-…`) is recorded in every manifest so a restore with the wrong key fails with a
  clear message rather than a generic error.

---

## 4. Consistency: what the backup actually guarantees

Every backup records `consistency.method`, `consistency.guarantee`, `consistency.readTime` and a
human-readable note in `manifest.json`.

1. **Preferred: one read-only Firestore transaction.**
   The engine starts a read-only transaction, reads all eight collections through it and rolls it
   back. All documents therefore come from one point in time, and `readTime` is Firestore's own
   read timestamp (microsecond precision). `guarantee` is `consistent-snapshot`.
2. **Fallback: verified-stable read.**
   If the target (for example an older emulator) cannot serve transactional queries, the engine
   reads every collection twice and accepts the result only if both passes are byte-identical.
   `method` is then `verified-stable-read`, `guarantee` is `verified-stable-read`, and the manifest
   says explicitly that this is **not** an atomic snapshot.
3. **Unstable data aborts the backup.** If the two fallback passes differ, no backup folder is
   published and the run fails. The engine never labels a fallback run as a consistent snapshot.

Even the transactional path is a point-in-time database read, not a filesystem snapshot: writes
that arrive after `readTime` are not in the backup, and that is correct. What the backup cannot
provide is a guarantee about a multi-collection *write* that was in flight in the application at
that instant; the operation journal copy (§1) is what lets an operator see local operations that
were mid-flight.

The emulator qualification recorded `method: firestore-read-only-transaction` with a single
`readTime`, i.e. the preferred path was exercised against a real Firestore server implementation.

---

## 5. Daily operation

### Automatic backup

- The scheduler runs inside the Electron main process. Shortly after start-up, and then hourly, it
  asks: has a **complete non-protective** backup already been written on/after today's `dailyHour`?
  If not, and the hour has passed, it runs one automatic backup.
- Only one backup operation can run at a time (a maintenance lock). A manual restore or backup
  blocks the scheduler, and vice versa.
- If the computer was off at the scheduled hour, the backup runs after the next start once the hour
  has passed. **No backup happens while the application is closed**; this is a local scheduler, not
  an operating-system service.
- An automatic run writes to the primary destination and then, when configured and reachable, to
  the secondary destination. An unavailable second destination is reported in the result and in
  the manifest; it does not invalidate a successful primary backup.

### Manual backup

Backup panel → **نسخ احتياطي الآن** (Back up now). The panel shows the destination states, the last
backup, the retention count and the verification result. The same operation is available through
the administrator-only IPC channel `drug-manager:backup:run`.

### Retention

- Minimum 30, maximum 365, configured in the panel. Default 30.
- After a successful primary write, only **complete, non-protective** backups beyond the retention
  count are deleted, oldest first, in that destination.
- Protective backups (taken automatically before a restore), incomplete backups and folders that
  cannot be read are **never** deleted by retention. A retention failure is reported, never fatal
  to the backup that was just written.
- Each destination has its own retention. The secondary copy is pruned on the same rule when it is
  written.

### Second destination

Set `secondaryPath` to an external drive. A backup is written to both destinations. If the drive is
missing or read-only, the result reports `secondary` as unavailable with a clear reason while the
primary stays valid. The application never silently pretends the second copy exists.

---

## 6. Verification and restore

### 6.1 Verify a backup (read-only)

Backup panel → verify, or `drug-manager:backup:verify`. Verification:

1. reads and authenticates the manifest (HMAC), refuses an unsupported schema;
2. checks that every file named in the manifest exists and matches its SHA-256;
3. decrypts the payload with the configured key (wrong key → explicit "wrong key or modified"
   error, never a partial restore);
4. parses every collection and cross-checks counts and checksums;
5. runs the business-integrity checker over the restored view (missing settings, orphaned orders,
   broken request links, reservations, duplicate employee ids, negative stock, phantom movements,
   lost idempotency targets);
6. reports collection counts, total bytes, journal file count, key id and any problems.

Integrity findings are **reported separately from cryptographic validity**. A pre-existing data
problem in the source database must not make a cryptographically sound backup unusable, so it is
shown as a warning in the preview; an incomplete or damaged backup is refused.

### 6.2 Preview

The preview shows: backup id, creation time, consistency method and readTime, counts per
collection, the protective-backup requirement, and every integrity/warning message. Restore cannot
start from the preview alone.

### 6.3 Restore (never automatic)

1. The administrator selects a backup and confirms with the **exact backup id** as the confirmation
   token. A wrong token touches nothing.
2. The service first writes a **protective backup of the current state**. If that protective backup
   fails, the restore does not start. The protective backup's id is recorded in the report.
3. The maintenance lock blocks ordinary application writes for the duration of the restore.
4. Writes are **create-only by default** (`exists:false`). A document that already exists differs:
   it is reported as a **conflict** and is only replaced when the administrator explicitly chose
   overwrite. A restore never deletes a document that is absent from the backup.
5. Documents are written in batches; if a batch fails, the engine falls back to individual writes
   so one bad document cannot prevent the rest from being restored.
6. Progress is recorded per collection in `.restore-state`; a re-run after a crash or interruption
   re-checks every document instead of trusting the previous progress file. A re-run is therefore
   idempotent: already-correct documents are counted as `unchanged`.
7. After writing, the service re-reads the database and checks that every backed-up document is
   present with the expected content, then writes a JSON **report** to `restore-reports/` with
   created/replaced/unchanged/conflict/failed counts, per-document problems, verification problems,
   protective backup id and warnings.

The restore never deletes production data, never touches the local operation journal, and never
bypasses Firestore security rules: every write is an ordinary authenticated REST write by the
signed-in administrator.

### 6.4 If a restore is interrupted

Run the same restore again with the same backup and confirmation token. Existing documents that
already match are `unchanged`; missing ones are created; conflicts are reported again. Nothing is
deleted. Read the previous report in `restore-reports/` before deciding.

### 6.5 Post-restore checks (mandatory)

1. The report status must be `completed`, with `verificationProblems` empty.
2. Confirm the protective backup listed in the report exists and verifies.
3. Spot-check the counts against §1 and the expected dataset.
4. Open the application and confirm settings, counters and the permanent employee-ID reservations
   are present.
5. Re-run verification on the backup used, and keep the report with the incident notes.

---

## 7. Auth metadata (manual, separate, optional)

Firebase Auth password material cannot be exported by a Spark project, and must never be placed in
an ordinary backup. If account metadata is needed for recovery, the administrator performs a
manual export with the Firebase CLI **on a trusted machine**, then removes every credential field
before selecting the file in the Backup panel:

```bash
firebase auth:export auth-export.json --project <project-id>
# Sanitise: remove passwordHash, salt, passwordHashVersion, providerUserInfo[].rawId,
# tokens, refresh tokens, and any secret. Keep uid, email, displayName, disabled,
# emailVerified, customClaims, metadata. The result must contain accounts only.
```

The application **refuses** a file that still contains any of those fields; it does not strip them
silently. A sanitised file is stored as `auth-metadata.enc`, encrypted with the same
backup key but authenticated separately from `firestore.enc` and listed as its own manifest entry.
Restoring Auth metadata is **not automated**: the sanitised file is a recovery aid for recreating
accounts, not a credential restore.

---

## 8. Failure handling

| Symptom | Meaning | Action |
|---|---|---|
| `WRONG_KEY_OR_TAMPERED` | Key mismatch, or the file/header was modified | Try the key that matches the manifest's `keyId`; do not restore from this copy |
| Manifest authentication failure | `manifest.json` was modified | Refuse the backup; use another copy |
| SHA-256 mismatch on a file | File truncated/modified after writing | Refuse; use the second destination if it verifies |
| `status: incomplete` | A collection could not be read (permissions/network) | Backup is retained but cannot be restored; fix access and take a new one |
| `secondary: missing / not_writable` | External drive unavailable | Reconnect, verify the path, run a new backup; primary is still valid |
| Restore `partial` | Some documents failed (permissions, validation) | Read each problem in the report; fix the cause; re-run the same restore (idempotent) |
| Restore refused: confirmation token | Token does not equal the backup id | Re-enter the exact id shown in the preview |
| Restore refused: protective backup failed | Current state could not be secured | Fix the destination/key and retry; do not force |
| Interrupted restore | Process stopped mid-way | Re-run the same restore; progress is advisory, verification is authoritative |

---

## 9. What was actually executed (evidence)

All commands were run in `drug-manager/` on 2026-11-22, with the build that this document
describes. `npm run build` = clean, node typecheck, renderer typecheck, node build, renderer build.

| Command | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npm run build` | PASS |
| `node --test dist/tests/backup/local-backup.test.js` | 15/15 PASS |
| `node --test dist/tests/backup/local-restore.test.js` | 11/11 PASS |
| `node --test dist/tests/backup/backup-integrity.test.js` | 17/17 PASS |
| `node --test dist/tests/firestore-rest.test.js` | 67/67 PASS |
| `npm run emulator:test:local-backup` | PASS (1/1) against real Firestore/Auth emulators |

The emulator run (`emulator-lab/scripts/run-local-backup-emulator-tests.mjs`) seeds the canonical
20-document dataset through the emulator's local admin bypass, takes an encrypted local backup via
the application's own REST client, **deletes all 20 documents**, restores from the backup and
re-checks every field. Recorded evidence
(`emulator-lab/artifacts/local-backup/<stamp>/local-backup-evidence.json`):

```json
{
  "backupId": "bk-0b0b0b0b0b0b",
  "consistency": {
    "method": "firestore-read-only-transaction",
    "readTime": "2026-11-22T08:03:49.743830Z",
    "guarantee": "consistent-snapshot"
  },
  "collections": { "users": 4, "employee_ids": 5, "medicines": 2, "orders": 2,
                    "order_requests": 2, "stock_logs": 3, "orderSubmissions": 1, "settings": 1 },
  "totalDocuments": 20,
  "journalFiles": 1
}
```

The same run asserted: encrypted folder verifies with no problems and no integrity problems;
restore creates 20 documents and verifies them; a second restore reports `unchanged: 20` and writes
nothing; the retained reservation (`BACKUP-EMP-RETIRED-01`), Arabic-Indic `٠٧-٢٠٢٦`, the exact
timestamp `2026-07-04T09:15:30.25` and the colon-bearing submission id are preserved.

**Two real defects were found by this run and fixed**, which is why it is part of the evidence:

1. Firestore returns `readTime` with microsecond precision; the manifest parser accepted only
   milliseconds, so the engine rejected its own freshly written manifest. Parsing now accepts
   Firestore precision.
2. The REST client's path validator rejected `:` in document ids, so an `orderSubmissions`
   document (`<uid>:<requestId>`) failed to restore. Validation now follows Firestore's document-id
   contract (Unicode and `:` allowed; `/`, whitespace, URL metacharacters, `.`, `..` and `__...__`
   rejected) and URL segments are percent-encoded.

The earlier **export/import rehearsal** (`npm run emulator:test:backup`, 6/6 assertions) remains
valid evidence for a different mechanism: a complete Firestore+Auth export/import round-trip. It is
not the local backup engine and is not a substitute for §5–§6.

**What the evidence does not prove:** production permissions, production data volume, restore
duration (RTO), behaviour on a real external drive, or durability against theft/fire. No production
backup has been taken and no production restore has been attempted.

---

## 10. Known limitations and blockers (must be read before pilot use)

1. **Security rules deny the desktop client the reads two collections need.** The shipped rules
   deny all reads/writes on `employee_ids` (`allow read, write: if false`) and contain no rule at
   all for `orderSubmissions` (default deny). Consequently a backup on the real project marks both
   collections `inaccessible`, the backup is `incomplete`, and the restore path refuses an
   incomplete backup. This is a **security-control gap**, not a backup bug; the backup engine
   correctly refuses to pretend it has data it cannot read.
   Closing it requires an owner decision between (a) a narrowly scoped rules read for the approved
   administrator (a security-rule change, explicitly out of scope here) and (b) running the backup
   with privileged credentials (contradicts the current architecture). Until then, a production
   backup is only a partial copy and must not be treated as disaster recovery for those two
   collections.
2. **Restore writes are also rules-denied for those collections**, and for creating `users`
   documents. The emulator test uses the local admin bypass; production restore reports each such
   document as `AUTHORIZATION_DENIED` rather than bypassing rules.
3. **The encryption key is a single point of failure.** Losing it loses every backup; there is no
   key rotation or escrow. Keeping an offline copy is an owner action.
4. **No off-site durability.** Two local folders protect against one disk failing, not against
   fire, theft, ransomware or a lost laptop. Moving the second copy off-site is an owner decision.
5. **No backup while the application is closed**, and no OS service/watchdog. A machine that is
   never started after `dailyHour` produces no backup.
6. **RPO is one day** with the default schedule; **RTO is unmeasured** — the first controlled trial
   must time a restore and record it.
7. **`testClocks` is excluded** by design; no test data can be recovered from a backup.
8. **Integrity findings do not block a restore.** They are shown, and the operator decides. This is
   deliberate (pre-existing business problems must not make a sound backup unusable) but means the
   preview must actually be read.
9. **No monitoring/alerting** for missed backups or growing backup age beyond what the panel shows.

---

## 11. Owner actions before the controlled trial

1. Decide how to close the `employee_ids` / `orderSubmissions` access gap (item 1 above), or accept
   that those two collections are not covered in production.
2. Choose the primary destination and, if available, an external drive; set retention (≥30).
3. Store a copy of the backup key offline, separately from the backups.
4. Run one manual backup, verify it, then perform one restore of a **non-production** copy in a
   controlled window and record the duration and the report path.
5. Decide whether Auth metadata is needed; if so, perform and sanitise the manual export (§7).
6. Review the limitations in §10 and record which are accepted for the trial.
