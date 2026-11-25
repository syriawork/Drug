# Frozen rules fixtures

## `firestore.rules.deployed-2026-11-01`

**IMMUTABLE. Never edit this file.** It is the byte-for-byte text of the ruleset production
actually runs, kept so every rules change can be proved against a red baseline instead of an
assumption.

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

Because this baseline is what production enforces, a rule test that "must be denied" is expected
to be **denied under the candidate and allowed here**. A baseline run that fails those
expectations means the baseline was altered, not that the test is wrong.

Loaded only by `emulator-lab/firebase.deployed-baseline.json`; the normal lab configuration
(`emulator-lab/firebase.json`) is untouched and keeps using `emulator-lab/firestore.rules`.

As of the Phase 0 cross-client deployment candidate, `emulator-lab/firestore.rules` and the
Android project's `firestore.rules` both carry the Phase 0 text (SHA-256 `247135f6…`), and this
baseline fixture is unchanged.
