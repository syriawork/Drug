# Local backup and restore — implementation report

Date: 2026-11-22
Scope: administrator-only local backup/restore for Drug Manager, on Firebase Spark, with no paid
services and no changes to security rules, authentication or business logic.
Companion operator document: [`backup-and-disaster-recovery-runbook.md`](./backup-and-disaster-recovery-runbook.md).

Readiness statement: **qualified for a controlled internal trial; not production-ready for disaster
recovery as a whole**, because the shipped Firestore rules deny the desktop client read access to
`employee_ids` and `orderSubmissions` (see §7). Nothing in this work was committed or pushed, and no
production data was read, written or changed.

---

## 1. Architecture

```text
Renderer (Backup panel)
  │  typed preload → IPC (8 channels)
Electron Main
  ├─ BackupFacade ............ admin gate, views, protective-backup callback, scheduler wiring
  │   ├─ BackupEngine ....... snapshot → encrypt → publish → verify → retention
  │   │   ├─ FirestoreSnapshotSource (read-only REST transaction, stable-read fallback)
  │   │   ├─ OperationJournalSource (byte-for-byte journal copy + checksums)
  │   │   └─ AuthMetadataSource (sanitised, separate encrypted file)
  │   ├─ RestoreService ..... verify → protective backup → write → re-read → report
  │   │   └─ FirestoreRestoreTarget (create-only by default, batch + per-document fallback)
  │   └─ BackupScheduler + MaintenanceLock
  └─ FirestoreRestClient (existing Stage 3 client; raw read/write + transaction methods added)
```

Layers and files under `electron/backup/`:

| File | Responsibility |
|---|---|
| `backup-format.ts` | Collection list, raw doc/payload/manifest types, stable JSON, SHA-256, strict parsers, `isManifestComplete` |
| `backup-crypto.ts` | Key generation/loading (mode 0600), AES-256-GCM envelope, manifest HMAC, key ids |
| `backup-files.ts` | Destination inspection/probe, exclusive folder publish, atomic JSON writes, backup listing |
| `backup-config.ts` | Settings schema (primary/secondary, retention 30–365, daily hour, automatic flag, Auth path, key path), merge + validation |
| `firestore-snapshot.ts` | `FirestoreSnapshotSource` and `FirestoreRestoreTarget` |
| `backup-service.ts` | `BackupEngine.createBackup`, `verifyBackupFolder`, `listBackups`, retention, summaries |
| `restore-service.ts` | Plan/preview, confirmation, protective ordering, progress, per-document fallback, report, post-restore verification |
| `backup-facade.ts` | Admin-gated public API, view mapping, scheduler, status diagnostics |
| `backup-authorization.ts` | Administrator-only gate (session + approved admin profile) |
| `backup-scheduler.ts` | Missed-daily evaluation and automatic run |
| `maintenance-lock.ts` | Blocks ordinary writes during backup/restore and serialises operations |
| `operation-journal-backup.ts` | Journal capture without modifying it |
| `auth-metadata.ts` | Refuses unsanitised exports; encrypts the sanitised file separately |
| `restore-integrity.ts` | Business-integrity checker over restored documents (moved here; `tests/backup/dataset.ts` re-exports it) |
| `index.ts` | Public exports |

Additions to existing code:

- `electron/services/firestore-rest.ts`: `RawFirestoreDocument`, `RawQueryResult`, `RawWriteRequest`,
  `beginTransaction({ readOnly })`, `runQueryRaw`, `batchGetRawDocuments`, `commitRawWrites`,
  `toRawDocument`. All additive; existing methods and masks are untouched.
- `electron/ipc/channels.ts`, `ipc/api.ts`, `preload.ts`, `ipc/handlers/backup-handlers.ts`,
  `main.ts`: 8 backup channels, directory picker, facade construction and scheduler start.
- `electron/ipc/handlers/application-handlers.ts`: write-block guard on the six ordinary write
  channels while the maintenance lock is held.
- `src/shared/backup-contract.d.ts`, `src/shared/ipc-contract.d.ts`; API version `0.4.0 → 0.5.0`.
- `src/renderer/index.html`, `renderer.ts`: Arabic backup/restore panel (status, destinations,
  settings, manual run, verify, preview, restore with confirmation, reports).
- `tests/backup/local-backup.test.ts`, `local-restore.test.ts`, `local-backup-emulator.test.ts`,
  `emulator-lab/scripts/run-local-backup-emulator-tests.mjs`, `package.json` scripts.

Data format choices (why the restore can preserve identity):

- Documents are stored as Firestore's raw wire `fields`, not as a re-typed JSON projection. Field
  types, absent fields, map/array nesting, nanosecond timestamps and Unicode therefore round-trip
  without a schema guess.
- Document ids are preserved verbatim (including `orderSubmissions` ids of the form
  `<uid>:<requestId>`), which keeps every relationship and every permanent reservation intact.
- The manifest is written last and lists per-collection counts/checksums, per-file sizes/SHA-256,
  journal checksums, the consistency method/readTime, key id, schema version, completion status and
  explicit consistency limits.

Security properties (verified by tests where marked):

- AES-256-GCM per file with a 32-byte random key, mode `0600`; AAD binds backup id, file kind and
  key id; manifest HMAC proves the manifest was not edited. Wrong key, edited header, edited
  ciphertext and edited manifest are all rejected (tests).
- No hardcoded key, key never inside a destination, never overwritten, never printed.
- No password hashes/salts/tokens in ordinary backups; an unsanitised Auth export is refused, not
  stripped (test). A sanitised export becomes a separate encrypted artefact.
- Administrator-only facade; ordinary writes blocked during restore; restore confirmation token
  must equal the backup id; restore never auto-starts and never deletes.
- Filesystem publishing is temp-dir + rename, exclusive names, so a crash cannot leave a folder
  that looks complete.

---

## 2. Backup behaviour

1. Admin check, maintenance lock, settings and key load.
2. Snapshot: one read-only transaction across all eight collections; rollback; record `readTime`.
   Fallback: two identical full reads, labelled `verified-stable-read` and explicitly **not** an
   atomic snapshot; divergence aborts.
3. Journal copy with checksums; optional sanitised Auth export.
4. Payload serialisation (stable JSON), SHA-256, encryption, manifest construction with HMAC.
5. Publish to primary, then secondary if configured; each destination reports `written` or a
   diagnosed failure (`missing`, `not_directory`, `not_writable`). Manifest is read back and parsed.
6. Retention on the primary (and secondary when written): complete, non-protective folders beyond
   the configured count, oldest first. Protective/incomplete/unreadable folders are never deleted.
7. Result carries backup id, status, per-destination outcomes, retention deletions, warnings and
   the manifest.

`status` is `complete` only if every cleared collection was read. A collection refused by rules is
recorded as `inaccessible` with its error code, and the backup is `incomplete`.

## 3. Restore behaviour

1. Verify manifest HMAC → schema → file checksums → decrypt → parse → collection/checksum
   consistency → business integrity.
2. Refuse a backup that is incomplete, cryptographically damaged or unparseable. Integrity findings
   are reported but do not block (they may predate the backup).
3. Require the exact backup id as confirmation token.
4. Take a protective backup of the current state; abort if it fails.
5. Hold the maintenance lock; write create-only (`exists:false`), batch first, per-document fallback.
   Existing differing documents are conflicts; replaced only with explicit overwrite.
6. Progress file per collection; resumed runs re-check every document (never skip a collection on
   the strength of a progress file), so resume is safe and idempotent.
7. Re-read the database, compare, write a JSON report (counts, per-document problems, verification
   problems, protective backup id, warnings). Never deletes, never touches the journal, never
   bypasses rules.

---

## 4. Verification executed

Environment: Windows, Node 24, project `drug-manager/`. Commands and results:

| Command | Result |
|---|---|
| `npx tsc -p tsconfig.json --noEmit` | PASS |
| `npm run build` (clean + node/renderer typecheck + both builds) | PASS |
| `node --test dist/tests/backup/local-backup.test.js` | 15/15 PASS |
| `node --test dist/tests/backup/local-restore.test.js` | 11/11 PASS |
| `node --test dist/tests/backup/backup-integrity.test.js` | 17/17 PASS |
| `node --test dist/tests/backup/backup-restore-emulator.test.js` | run via `npm run emulator:test:backup`, 6/6 PASS (earlier export/import rehearsal, unchanged) |
| `node --test dist/tests/firestore-rest.test.js` | 67/67 PASS |
| `npm run emulator:test:local-backup` | PASS (1/1) — real Firestore/Auth emulators, full backup→delete→restore→verify |

New local suites cover, among others: encrypted backup verifies and preserves raw types; wrong key
rejected; modified ciphertext rejected with a checksum error; inaccessible collection ⇒ `incomplete`;
missing settings reported by the integrity checker; unavailable second destination reported without
failing the primary; duplicate folder name refused; interrupted temp folder ignored; retention keeps
a protective backup and incomplete backups; unsanitised Auth export refused; sanitised Auth export
stored separately; journal copied byte-for-byte; non-admin refused; missing destination diagnosed
without a throw; restore fidelity (IDs, Arabic, timestamps, reservations); idempotency; conflict vs
explicit overwrite; protective-backup ordering and failure; incomplete restore refused; confirmation
token enforced; interrupted resume; per-document failure isolation; batch fallback; journal untouched.

Emulator evidence (full JSON in
`emulator-lab/artifacts/local-backup/2026-11-22T08-03-24-351Z/local-backup-evidence.json`):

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

The run also verified: 20 documents restored and re-read equal to the backup payload; second restore
`unchanged: 20`; retained reservation, Arabic-Indic `٠٧-٢٠٢٦`, exact timestamp
`2026-07-04T09:15:30.25` and the colon-bearing submission id preserved; journal directory unchanged.

Two real defects were exposed and fixed during that qualification:

1. `readTime` with Firestore's microsecond precision was rejected by the manifest parser, so the
   engine failed to read back its own manifest (`NO_DESTINATION_WRITTEN`). Manifest parsing now
   accepts 1–9 fractional digits for `readTime` while our own timestamps remain millisecond ISO.
2. The REST path validator accepted only `[A-Za-z0-9_-]`, so `orderSubmissions/<uid>:<requestId>`
   failed to restore (`WRITE_FAILED`). Validation now follows Firestore's document-id contract and
   URL segments are percent-encoded; regression assertions were added to
   `tests/firestore-rest.test.ts` and the emulator test.

A third defect was found in the restore logic itself: resume originally skipped collections listed
as complete in the progress file, which could lose data if the target had not actually persisted
them (or a stale state file survived). Resume now re-checks every collection; the progress file is
audit only.

---

## 5. Security review of the new surface

- IPC: all backup channels are admin-gated in Main; the renderer cannot choose an arbitrary backend
  path for restore — it names a listed backup plus its destination.
- Destinations are absolute, non-root, and probed by writing and removing a file (Windows removable
  media can report a stale mount as present).
- No secrets enter the renderer; the key never leaves Main and is not included in views.
- Reports and manifests contain counts, ids and hashes, never credential material.
- Restore writes are normal authenticated Firestore writes; the engine never uses an admin bypass
  in application code. The emulator test uses the emulator's documented local bypass only as a
  fixture, as the existing lab harness does.
- Journal copying is read-only; hashes are recorded; nothing is deleted or rotated.

---

## 6. Deliberate design decisions and trade-offs

- **Backup-specific result envelope** (`BackupOperationResult`) rather than the business
  `ApplicationResult` taxonomy: a failed backup needs a machine code, path and detail, not a fixed
  user-facing sentence.
- **Integrity warnings do not block restore**; cryptographic/completeness failures do. Pre-existing
  data problems would otherwise make every sound backup unrestorable.
- **Fallback reads are labelled**, never presented as atomic. A single transactional read is used
  whenever the server supports it.
- **Retention never deletes a protective or incomplete backup**; this can exceed the configured
  count, by design.
- **No key escrow / rotation** in this iteration: adding it would need an owner decision and a
  migration format. Documented as a limitation instead.

---

## 7. Known limitations and blockers

1. **Rules blocker (critical for production coverage).** The shipped rules deny `employee_ids`
   entirely and have no `orderSubmissions` rule. The desktop client therefore cannot read them;
   a production backup is `incomplete` and a restore of one is refused. Restore writes to
   `employee_ids` and `users` creation are likewise denied. The backup engine reports this
   correctly and does not work around it. Closing the gap needs an owner-approved, narrowly scoped
   read rule (a security-rule change, out of scope) or privileged credentials (contradicts the
   architecture).
2. **Key loss = data loss.** No escrow/rotation; an offline key copy is an owner action.
3. **No off-site copy.** The second destination protects against one disk, not fire/theft/ransomware.
4. **No backup while the app is closed**; the scheduler is in-process, not an OS service.
5. **RTO unmeasured.** The first controlled trial must time a restore and record it; the RPO with
   the default schedule is one day.
6. **`testClocks` excluded** by design.
7. **No monitoring/alerting** for missed backups or growing backup age.
8. **Production restore has not been attempted** and must not be without the owner's explicit
   approval and a protective backup.
9. **Restore cannot recover Auth passwords.** Only sanitised account metadata is stored, manually.

---

## 8. Recommendation

The local mechanism is implemented, encrypted, verified, tested and emulator-qualified, and is
suitable for a **controlled internal trial** on a non-production copy: one manual backup, verify,
one timed restore, review the report, then decide on retention/destinations. It is **not** a
complete disaster-recovery answer for the production database until the rules blocker is resolved
and an off-site copy and key-custody procedure exist.
