# Frozen rules fixtures

## `firestore.rules.deployed-2026-11-01`

**IMMUTABLE. Never edit this file.** It is the byte-for-byte text of the ruleset production
ran on 2026-11-01. It is retained as a historical red baseline; it is not the current production
ruleset.

| Property | Value |
|---|---|
| Release | `projects/drug-ordering-system/releases/cloud.firestore` |
| Ruleset | `projects/drug-ordering-system/rulesets/20f570d3-91fe-4440-9ddf-1895087f378f` |
| Released | 2026-11-01T09:25:08.420860Z |
| Bytes | 4 423 |
| Lines | 114 |
| SHA-256 | `1fa3c6076bba8da4f0e10138b9e61e62257943c3c689b01964f4eab402cdc63b` |
| CR removed | `846628924631a769816531aae59565d9a6b3af1c1fdc60f7b2f70fd542a43561` (equals Git `HEAD`) |

Provenance: retrieved from the Firebase Rules API during the read-only verification recorded in
[`docs/local-backup-production-access-verification.md`](../../docs/local-backup-production-access-verification.md).
The API text is CRLF; Git `HEAD` is the same content with CR removed. This file keeps the CRLF
form, so its hash is the deployment identifier `1fa3c607…`.

Because this historical baseline allowed the assistant escalation, a rule test that "must be
denied" is expected to be **denied under the candidate and allowed here**. A baseline run that
fails those expectations means the baseline was altered, not that the test is wrong.

Loaded only by `emulator-lab/firebase.deployed-baseline.json`; the normal lab configuration
(`emulator-lab/firebase.json`) is untouched and keeps using `emulator-lab/firestore.rules`.

`emulator-lab/firestore.rules` and the Android project's `firestore.rules` carry the Phase 0
candidate. The Firebase CLI reported successfully releasing that candidate on 2026-11-28; the
active release has not been read back through the Rules API.

## `firestore.rules.deployed-2026-11-28`

**PRE-DEPLOYMENT-CONSOLE-SNAPSHOT.** This text was pasted by the project owner from the Firebase
Console on 2026-11-28 and saved locally before Phase 0 was released. It shows the role split in the
displayed rules, but it was not retrieved byte-for-byte through the Firebase Rules API.

| Property | Value |
|---|---|
| Date copied | 2026-11-28 |
| Source | Project owner paste of Firebase Console text |
| Bytes | 6 230 |
| SHA-256 | `247135f671f53e09d3a34c3b6dc0f038f8865c9b5ff49b80cc6bae28de8f7fda` |

The file is excluded from the frozen `deployed-2026-11-01` baseline. It records the owner's
pre-deployment observation; it is not a verified copy of the active release or a byte-accurate
rollback artifact.
