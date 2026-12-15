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
- Host journals: `web2-upgrade-journal.json`, `web2-restore-journal.json`, `web2-upgrade-completed.json`, `web2-initialize-receipt.json`, `web2-wizard-original.json`, `web2-wizard-initialized.json`, and `wizardDirectory/community-pin-journal/pin-journal.sqlite`.
- Queue state: `stateRoots.jobs` workerd SQLite tables (`_cf_KV` keys `identity`, `stats`, `m:*`, `t:*`, `d:*` and `_cf_ALARM`) inspected via private copies only, without reading or emitting message bodies.
- Owner windows: `web2-publishing-activation.json` grant window, `pin-journal.sqlite` `owner_budget_windows`, and optional Dance owner context expiry.
- Publication correlation (`--job <id>`): separates `configurationRevision`, `publicationRevision` (from catalog `intent_json` or publication result), and `jobRowRevision` (`publication_jobs.revision` row counter); derives the step sequence from the job's own captured policy (`jobSteps`); correlates `external_operations`, `external_operation_reconciliations`, `publication_catalog_obligations`, and `pin-journal.sqlite`; reports lease/due times and explains refusals or holds by `stage` and `field`.

## Read-only and fail-closed guarantees

- Original SQLite databases are never opened through SQLite. Each `.sqlite` main file and optional `-wal` is read via `O_RDONLY | O_NOFOLLOW` into a private mode `0700` temporary directory, verified for `dev`/`ino`/`size`/`mtimeNs`/`ctimeNs` stability before and after copying, checked for absence of a non-empty `-journal`, opened only on the copy with `PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;` and `PRAGMA integrity_check(1)`, and removed immediately after reading.
- Private JSON records and their parent directories must be canonical, non-symlink, user-owned, and mode `0600`/`0700` (no group/other bits). Workerd/SQLite files inside mode `0700` protected directories must be canonical, non-symlink, single-link (`nlink === 1`), user-owned, and non-world-writable (accommodating workerd default umask inside `0700` roots while failing closed on links or insecure directories).
- Outputs are strictly allowlisted. Backend secrets (`rpcTransportUrl` credentials, `keyAuthenticationFile`, `keyAgent`), `lease_token`, `signedTransaction` raw bytes, queue message bodies, lyrics, and raw provider receipts are never emitted.

## Offline default vs explicit `--chain-read`

- Offline by default: no network or RPC traffic occurs. `installation.installEnrollmentSafeBlock` reports the install-time snapshot recorded in `web2-original.json` and is never substituted for a live safe head. `safeHead.status` is `offline_not_checked`.
- Local publication receipts persisted by `packages/community/post-chain.ts` store `transactionHash`, `blockHash`, `blockNumber`, `postId`, and `revision`, not `transactionIndex`. Offline inspection therefore reports `receiptSlot.status: "offline_not_verified"` and `transactionIndexPresent: false`, never equating `chain_receipt_json` presence with verified block-slot inclusion.
- Passing `--chain-read` opts into strictly read-only JSON-RPC calls against only the installed `service-secrets/backend.json` `rpcTransportUrl` (no arbitrary CLI RPC flag, no redirects, 5s timeout, 4 MiB response cap): `eth_chainId` (must equal `6343`), `eth_getBlockByNumber("safe", false)`, and for a job with a retained public transaction hash, `eth_getTransactionReceipt` and `eth_getBlockByNumber(receipt.blockNumber, true)` to verify canonical block-slot inclusion (`transactionIndex`, hash uniqueness, and block hash consistency).

## Continuity snapshot and baseline diff (`--continuity`, `--baseline`)

Host inspection remains offline by default and sends no HTTP requests to the community origin unless `--continuity` or `--baseline <absolute-path>` is passed. When enabled, the inspector issues bounded `GET` requests (`redirect: "manual"`, 10-second timeout, bounded body) strictly to the signed canonical HTTPS `policy.origin` with no arbitrary URL flags: `/api/public/community`, `/api/feed`, and for the selected sample post (preserved by `postId` from `--baseline` across feed reorders or additions, or set via `--sample-post <bytes32>`), `/api/public/posts/<id>/proof` (verified on stable fields: `postId`, `communityId`, `authorId`, `transactionHash`, `blockNumber`, and `audio` role, URI, SHA-256, and byte length) and `/api/public/posts/<id>/audio` (`Range: bytes=0-1023`, verified `206` with `Content-Range` matching proof byte length, clipped when audio is shorter than 1024 bytes, and full-file SHA-256 checked when all bytes fit in the range). Normal public `GET` requests to `/api/feed` or `/api/public/posts/...` can refresh the application's public post index server-side. Empty feeds (`200` with `posts: []`) are recorded as `feed.status: "empty"`, whereas origin outages, redirects, or invalid responses fail closed with exit `1`.

Capture baseline snapshots as user-owned mode `0600` files inside a mode `0700` directory, since `--baseline` enforces private-file checks before parsing:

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

Optional runtime-only authenticated continuity (`/api/session` and `/api/profile/owner`) is opted into with `--auth-session-stdin` (or library `authenticatedTransport`), supplying one JSON object `{"expectedOrigin":"https://...","sessionToken":"<64-hex>"}` on stdin. The inspector never reads browser cookies, session files, or token files, refuses any `expectedOrigin` mismatch against the signed canonical origin before issuing requests, refuses CORS headers on private responses, and emits only hashed `authorId`, `accountId`, wallet (`mossAddress`), and stable profile digests. Guest, expired (`401`/`403` at either endpoint), or missing runtime sessions are recorded as `authenticated.status: "sign_in_pending"`; when a baseline had `authenticated.status: "verified"`, a post-upgrade `sign_in_pending` or unrequested check produces `continuityDiff.matched: false` and exits `2`. Exit `0` indicates a clean snapshot or matched baseline diff, exit `1` indicates a refusal or outage, and exit `2` indicates continuity drift.

## Deliberate limits

- Never mutates state, reclaims locks, resumes jobs, resubmits transactions, or contacts storage/moderation/key-agent providers.
- Does not invoke Docker or inspect container runtimes; process lifetime checks cover host `/proc` identities recorded in host lease and writer files only.
- Under active SQLite writes or a hot rollback `-journal`, snapshot copy fails closed with `unstable_sqlite_snapshot`; retry once the write settles. Each copied SQLite file or `-wal` is capped at 512 MiB (`sqlite_snapshot_too_large`).
- Does not hash every file in the immutable signed release tree during inspection; it verifies the Ed25519 signatures and execution path bindings on the signed records.
