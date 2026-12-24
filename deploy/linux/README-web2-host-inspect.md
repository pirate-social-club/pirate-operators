# Read-only Linux Web2 host and publication inspection

Inspect an installed Linux Web2 host and an optional publication job without acquiring leases, opening original SQLite databases through SQLite, contacting providers, or mutating any file.

## Usage

Run as the installation operator with an absolute canonical path to the installed `web2-local-installation.json`. Clear ambient Node loader variables before invoking:

```sh
env -u NODE_PATH -u NODE_OPTIONS "$RELEASE/toolchain/node" \
  --import "$RELEASE/toolchain/node_modules/tsx/dist/loader.mjs" \
  "$RELEASE/source/deploy/linux/web2-host-inspect-cli.ts" \
  "$SERVICE" --job "$JOB_ID"
```

Or directly on Node 24+ in a source checkout (omit `--job "$JOB_ID"` for host-only inspection, or add `--chain-read` for explicit read-only RPC verification):

```sh
env -u NODE_PATH -u NODE_OPTIONS node \
  deploy/linux/web2-host-inspect-cli.ts \
  /absolute/path/to/web2-local-installation.json --job "$JOB_ID"
```

Exit `0` emits a single allowlisted JSON report on stdout. Exit `1` emits a sanitized JSON refusal (`ok: false`, `code`, `stage`, `field`, `explanation`) with no stack traces, line numbers, or secrets. Exit `2` emits the full JSON report when `--baseline` detects one or more continuity differences (`continuityDiff.matched === false`).

## What is inspected

- Configuration and identity chain: `web2-local-installation.json` -> `web2-runtime-profile.json` -> `service-secrets/backend.json` -> signed `bindingPolicy`, `web2-original.json`, `currentAdmissionFile`, `web2-publishing-activation.json`, and `web2-private-practice-activation.json`.
- Leases and process lifetimes: `active-web2-service.json`, `service-boot-*/active-operation.json`, `maintenance-guard.json`, and recorded `hostWriters` checked against `/proc/<pid>/stat` and `/proc/<pid>/ns/*` (`alive`, `dead`, or `uncertain`).
- Optional names: `names.hnsRedirect` and `names.ensMirror` are `null` when not selected. Otherwise `status` is `enabled`, `disabled`, `unknown` or `not_running` for the service that runs now. A disabled or unknown one has a fixed `reason` and a line in `explanations`. `enabled` for the mirror means that it opened at the start. It does not prove a later renewal.
- Application restarts: the service that runs now starts its application container again when that stops by itself. It notices within seconds, but the checks and the start of the application follow, so expect an outage of about a minute until it has been measured on a server. Each further attempt waits longer. After five attempts without a healthy hour in between it waits 10 minutes. A healthy hour or a restart of the service makes the pause short again. Only the last three automatic starts keep their records and command output, so a crash loop does not fill the disk. `application.restarts` counts this since the service started, and `application.lastStop` has the time, the exit code and whether memory ran out. `application.status` is `restarting` while it is down, `stopped_by_hand` after `docker stop`, `activation_unfinished` while an activation has not finished and the service therefore starts nothing, and `no_open_stop` otherwise. `failure` is the last reason why a start was refused. The journal has the same as `web2-app-stopped`, `web2-app-started` and `web2-app-restart-failed`. For maintenance, stop the web unit before the container.
- A service unit with `CAP_NET_BIND_SERVICE` shows `uncertain` under `leases`, because Linux hides its namespaces from other processes of the same user. This is normal. Do not give the inspector more rights. The names then come from the records of the service, for as long as its lock is held and its process is present. `unknown` means that those records are missing or that the process cannot be matched. `not_running` means that the lock was released or that the service or its ingress has ended.
- Host journals: `web2-upgrade-journal.json`, `web2-restore-journal.json`, `web2-upgrade-completed.json`, `web2-initialize-receipt.json`, `web2-wizard-original.json`, `web2-wizard-initialized.json`, and `wizardDirectory/community-pin-journal/pin-journal.sqlite`.
- Queue state: `stateRoots.jobs` workerd SQLite tables (`_cf_KV` keys `identity`, `stats`, `m:*`, `t:*`, `d:*` and `_cf_ALARM`) inspected via private copies only, without reading or emitting message bodies.
- Owner windows: `web2-publishing-activation.json` grant window, `pin-journal.sqlite` `owner_budget_windows`, and optional Dance owner context expiry.
- Removals of public videos: `publicRemovals.pending` counts videos that were withdrawn or revoked, whose files, pins or post are not all gone yet. `null` means unknown, never zero. Require `pending` to be `0` before a configuration change.
- Posted songs that do not show: `unlistedPosts.count` counts songs whose post was confirmed on the chain at least 15 minutes ago and that the community does not list yet. `oldestConfirmedAt` is the oldest such time. `null` as the count means unknown, never zero. Their authors read "Posted". Do not post them again. A song posted under an earlier configuration stays in this count for as long as its catalogue entry cannot be finished. Use `--job <id>` for one song.
- Publication correlation (`--job <id>`): separates `configurationRevision`, `publicationRevision` (from catalog `intent_json` or publication result), and `jobRowRevision` (`publication_jobs.revision` row counter); derives the step sequence from the job's own captured policy (`jobSteps`); correlates `external_operations`, `external_operation_reconciliations`, `publication_catalog_obligations`, and `pin-journal.sqlite`; reports lease/due times and explains refusals or holds by `stage` and `field`.

## Read-only and fail-closed guarantees

- Original SQLite databases are never opened through SQLite. Each `.sqlite` main file and optional `-wal` is read via `O_RDONLY | O_NOFOLLOW` into a private mode `0700` temporary directory, verified for `dev`/`ino`/`size`/`mtimeNs`/`ctimeNs` stability before and after copying, checked for absence of a non-empty `-journal`, opened only on the copy with `PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;` and `PRAGMA integrity_check(1)`, and removed immediately after reading.
- Private JSON records and their parent directories must be canonical, non-symlink, user-owned, and mode `0600`/`0700` (no group/other bits). Workerd/SQLite files inside mode `0700` protected directories must be canonical, non-symlink, single-link (`nlink === 1`), user-owned, and non-world-writable (accommodating workerd default umask inside `0700` roots while failing closed on links or insecure directories).
- Outputs are strictly allowlisted. Backend secrets (`rpcTransportUrl` credentials, `keyAuthenticationFile`, `keyAgent`), `lease_token`, `signedTransaction` raw bytes, queue message bodies, lyrics, and raw provider receipts are never emitted.

The Web2 launcher starts workerd with umask `0077` during initialization and serving. This protects new queue and database directories. Existing directories retain their original permissions. If inspection reports `insecure_file_or_directory` for `stateRoots.jobs` or `stateRoots.database`, check the root and nested directories against the signed paths and service UID. Inspection never changes permissions. Correct only individually verified directories under host administration and repeat the read-only check.

## First song readiness

Ordinary `GET /health` starts a background check when due and returns without waiting for public song reads. After idle, use `GET /health?firstSong=wait` to wait up to 15 seconds for the song check started by that request. A probe arriving during another request's check shares the result on a later read. It starts no additional work.

`firstSong` is `ready` only after verification of the public index, lyrics and audio. The result expires 60 seconds from the start of the check. An observed publication invalidates it immediately in the current worker. A periodic check can start after 30 seconds while the earlier result remains valid. `firstSongRefreshing` reports work in progress in either case.

When `firstSong` is `not_ready`, use `firstSongCheck` to interpret the result. `checking` means a check is underway. `unchecked` means there is no current result or active check. `empty` means the confirmed public index has no visible songs. `unavailable` means verification could not finish successfully. Empty and failed checks back off for ten seconds. Read health again after a pending check completes. A health probe never requests another publication.

## Offline default vs explicit `--chain-read`

- Offline by default: no network or RPC traffic occurs. `installation.installEnrollmentSafeBlock` reports the install-time snapshot recorded in `web2-original.json` and is never substituted for a live safe head. A first plan signed on inclusion has no such snapshot: that field is `null`, and `installation.installEnrollmentIncludedBlock` reports the recorded block. It was not safe when it was recorded. `safeHead.status` is `offline_not_checked`.
- Local publication receipts persisted by `packages/community/post-chain.ts` store `transactionHash`, `blockHash`, `blockNumber`, `postId`, and `revision`, not `transactionIndex`. Offline inspection therefore reports `receiptSlot.status: "offline_not_verified"` and `transactionIndexPresent: false`, never equating `chain_receipt_json` presence with verified block-slot inclusion.
- Passing `--chain-read` opts into strictly read-only JSON-RPC calls against only the installed `service-secrets/backend.json` `rpcTransportUrl` (no arbitrary CLI RPC flag, no redirects, 5s timeout, 4 MiB response cap): `eth_chainId` (must equal `6343`), `eth_getBlockByNumber("safe", false)`, and for a job with a retained public transaction hash, `eth_getTransactionReceipt` and `eth_getBlockByNumber(receipt.blockNumber, true)` to verify canonical block-slot inclusion (`transactionIndex`, hash uniqueness, and block hash consistency).

## Continuity snapshot and baseline diff (`--continuity`, `--baseline`)

Host inspection remains offline by default and sends no HTTP requests to the community origin unless `--continuity` or `--baseline <absolute-path>` is passed. When enabled, the inspector sends bounded `GET` requests with `redirect: "manual"` strictly to the signed canonical HTTPS `policy.origin`. No arbitrary URL flags are accepted.

Public continuity checks `/api/public/community`, `/api/feed`, and one selected sample post. When comparing against `--baseline`, the inspector preserves the baseline sample `postId` across feed reorders or new additions, and `--sample-post <bytes32>` selects an explicit post ID that must be present. For the sample post, it verifies stable fields on `/api/public/posts/<id>/proof` and reads `Range: bytes=0-1023` on `/api/public/posts/<id>/audio`, requiring HTTP `206`, `Content-Type: audio/mpeg`, and a `Content-Range` matching proof byte length. Short audio files are clipped to their actual length and verified against the proof SHA-256. Normal public `GET` requests can refresh the application's public post index server-side. Empty feeds record `feed.status: "empty"`, while outages, redirects, or invalid responses fail closed with exit `1`.

Capture agent-owned pre-upgrade and post-upgrade snapshots as user-owned mode `0600` files inside a mode `0700` directory because `--baseline` enforces private-file checks before parsing.

```sh
mkdir -m 0700 -p /var/lib/pirate/continuity
(umask 077 && env -u NODE_PATH -u NODE_OPTIONS node \
  deploy/linux/web2-host-inspect-cli.ts \
  /absolute/path/to/web2-local-installation.json --continuity \
  > /var/lib/pirate/continuity/pre-upgrade.json)

env -u NODE_PATH -u NODE_OPTIONS node \
  deploy/linux/web2-host-inspect-cli.ts \
  /absolute/path/to/web2-local-installation.json \
  --baseline /var/lib/pirate/continuity/pre-upgrade.json
```

Optional authenticated continuity checks `/api/session` and `/api/profile/owner` only when opted into via `--auth-session-stdin` or library `authenticatedTransport`. On the CLI, stdin must be an anonymous pipe (terminals, regular files, and named FIFOs are refused) carrying a single runtime JSON object with exact fields `expectedOrigin` and `sessionToken`. The inspector verifies `expectedOrigin` against the signed canonical origin before issuing any network request, never reads browser cookies or token files, refuses CORS headers on private responses, and emits only hashed `authorId`, `accountId`, wallet, and stable profile digests.

Guest, expired, or missing runtime sessions record `authenticated.status: "sign_in_pending"`. Any `sign_in_pending` state on either side of a baseline comparison reports a difference and never matches silently. Exit `0` means a clean snapshot or matched baseline diff, exit `1` means a refusal or outage, and exit `2` means continuity drift.

## Deliberate limits

- Never mutates state, reclaims locks, resumes jobs, resubmits transactions, or contacts storage/moderation/key-agent providers.
- Does not invoke Docker or inspect container runtimes; process lifetime checks cover host `/proc` identities recorded in host lease and writer files only.
- Under active SQLite writes or a hot rollback `-journal`, snapshot copy fails closed with `unstable_sqlite_snapshot`; retry once the write settles. A database that does not fit into the temporary directory with its `-wal` and 16 MiB to spare is refused before the copy (`sqlite_snapshot_too_large`).
- Does not hash every file in the immutable signed release tree during inspection; it verifies the Ed25519 signatures and execution path bindings on the signed records.
