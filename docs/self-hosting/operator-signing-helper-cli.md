# Isolated Operator Signing-Helper CLI

This runbook documents `harness/operator-signing-helper-cli.ts`, the standalone operator CLI for packaging, deploying, and verifying an isolated `operator-signing-only` Cloudflare Worker using stock `apps/managed-moderation/alchemy.run.ts`.

The `operator-signing-only` profile deploys a single `Cloudflare.Worker("SigningHelper")` bound strictly to `MANAGED_PUBLISHING_PROFILE="operator-signing-only"`, `OPERATOR_SIGNING_PROFILE_JSON`, and the static `operator-signing/` assets closure. It creates no D1 databases, no R2 buckets, no Queues, no cron schedules, and no signing keys, and it never touches the legacy `pirate-managed-firstsong-20261105` stack.

## Private Request Config (`0600`)

Prepare an operator-owned `0600` JSON file outside Git repositories with exact keys:

| Field | Requirement |
| --- | --- |
| `identity` | Fresh stack identity validated by `managedFreshStackIdentity` with `packageProfile: "operator-signing-only"`, `state.store: "pirate-encrypted-local"`, `state.stack === prefix`, and a 32-byte `0x`-hex `planId`. |
| `assets` | `OperatorSigningBuildInputs` (`directory`, `manifestPath`, `manifestSha256`, `entryKey`, `htmlFile`, `origin`, `contentSecurityPolicy`) pinned to the release assets closure. |
| `directory` | Canonical absolute `0700` directory owned by the operator. `package` refuses a pre-existing `deployment/` subdirectory. |
| `journal` | Separate canonical absolute `0700` directory disjoint from `directory`. Stores durable pre-dispatch intent and completion records. |
| `target` | `{ accountId, projectId }` where `accountId` is a 32-char lowercase hex Cloudflare account ID and `projectId` is the Infisical staging project UUID. |
| `openerOrigin` | Loopback origin `http://127.0.0.1:<port>` used by `verifyOperatorSigningHelperPreflight` to validate `/operator-signing` framing and HTML digest. |

## Actions

### 1. Package (Offline)

```bash
node --import tsx harness/operator-signing-helper-cli.ts \
  --action package \
  --config /abs/private/request.json
```

Runs `managedSigningHelperPackage` and `writeManagedSigningHelperPackage` completely offline with zero Infisical or Cloudflare calls. Prints a non-secret JSON summary containing `profileHash`, `packageDigest`, `closureSha256`, `bundleSha256`, `prefix`, `planId`, `origin`, `assetCount`, and `directory`. Record `profileHash` as `--expected-profile` before proceeding.

### 2. Deploy (Fresh Creation Only — No Update In Place)

```bash
node --import tsx harness/operator-signing-helper-cli.ts \
  --action deploy \
  --config /abs/private/request.json \
  --expected-profile 0x<64-hex-profile-hash>
```

The deploy command enforces fail-closed gates in strict order:

1. Re-verifies `deployment/managed-web2-package.json`, `deployment/worker/worker.mjs`, and every file under `deployment/operator-signing/` against `--expected-profile` before any credential read.
2. Refuses automatic retry if a prior `signing-helper-intent-<hash>.json` already exists in `journal`, and refuses if `.alchemy/state/<prefix>/managed/SigningHelper.json` already exists.
3. Reads staging `/runner` `CLOUDFLARE_API_TOKEN` via `runnerCloudflareToken` (verified against `/accounts/<accountId>/tokens/verify`) and reads staging `/runner` `PIRATE_WIZARD_STATE_PASSWORD` strictly to encrypt/unseal Alchemy local state. Never uses `cf`, shell fallbacks, or dashboard pastes, and never prints credential values.
4. Enforces prior absence before creation: `GET /accounts/<accountId>/workers/scripts/<prefix>` must return HTTP 404 (HTTP 200 is refused with `operator_signing_worker_already_exists`), and `GET <origin>/operator-signing/manifest.json` must return an unredirected HTTP 404 (`status === 404 && !redirected`) or explicit DNS NXDOMAIN (`ENOTFOUND`; any other network, TLS, or timeout error fails closed with `operator_signing_prior_origin_check_failed`, and any other HTTP status fails closed with `operator_signing_origin_already_responds`).
5. Writes a durable `0600` pre-dispatch intent file (`O_CREAT|O_EXCL|O_NOFOLLOW`, `fsync` file and directory) in `journal` before invoking stock Alchemy (`stdio: "ignore"`, 600 s timeout with `SIGKILL`) with a scrubbed environment (`MANAGED_SERVICE_PACKAGE_PROFILE=operator-signing-only`, `MANAGED_WEB2_PREFIX`, `MANAGED_WEB2_PLAN_ID`, `MANAGED_WEB2_PACKAGE_DIGEST`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `PIRATE_WIZARD_STATE_PASSWORD`, `ALCHEMY_HOME`, `HOME`, `PATH`, `TMPDIR`, `CI=true`, `NO_COLOR=1`, `BROWSER=false`, `DO_NOT_TRACK=1`).
6. On uncertain Alchemy exit, signal, or timeout, preserves the durable intent file and exits with `operator_signing_deploy_uncertain_preserve_intent` without retrying. Never edit or remove an intent file manually.
7. After Alchemy exits 0, unseals and verifies `.alchemy/state/<prefix>/managed/__stack_output__.json` and `SigningHelper.json` requiring created-only state (`worker.status === "created"` strictly; `"updated"` is refused), `profile === "operator-signing-only"`, `planId`, `workerName === prefix`, `accountId`, `origin`, and exact `SigningHelper` env bindings, then runs `verifyOperatorSigningHelperPreflight` against `<origin>/operator-signing/manifest.json` and `<origin>/operator-signing?openerOrigin=<openerOrigin>` with exact `closureSha256` and zero `/health` requests.

### 3. Verify (Read-Only Check and Uncertain-Deploy Recovery)

```bash
node --import tsx harness/operator-signing-helper-cli.ts \
  --action verify \
  --config /abs/private/request.json \
  --expected-profile 0x<64-hex-profile-hash>
```

Verifies the local packaged closure against `--expected-profile`, unseals and checks encrypted Alchemy state readback (requiring `worker.status === "created"`), and runs `verifyOperatorSigningHelperPreflight` with `openerOrigin` against the exact `closureSha256` with zero `/health` requests and zero Alchemy invocations.

Use `--action verify` to recover after an uncertain `deploy` exit:

- If `signing-helper-intent-<hash>.json` exists and `signing-helper-complete-<hash>.json` does not exist, `verify` writes `signing-helper-complete-<hash>.json` (pinned to the intent SHA-256) only after all three proofs pass, and returns `completeFile`.
- If `verify` fails at any step, it writes nothing and leaves the intent file untouched. Never edit or remove an intent file manually, and never retry `deploy` in place; start over with a fresh identity (new `prefix` and new `planId`).
- When `signing-helper-complete-<hash>.json` already exists or no intent file exists, `verify` writes nothing and remains strictly read-only.
