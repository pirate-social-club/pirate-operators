# Shared Central Testnet Stack

This folder contains the single-stage Alchemy deployment definition, four
Cloudflare Workers, one private Node installation verifier, and deterministic
database migrations for multi-community ordinary-domain songs-only hosting on
MegaETH testnet (chain `6343`, registrar revision `10`, total limit `1,000,000`,
expiry ceiling `2112969986`). Mainnet stays closed in `central/network.ts`
(sourced from `packages/community/web2-network-profile.ts`).

## Components

1. `Registration` Worker (`central/worker.ts`): public stage domain, serves
   `GET /install/v1/<sourceHead>`, `POST /readiness`, `POST /prepare`,
   `POST /redeem`, `POST /status`, `POST /primary-recheck`, `POST /settings`,
   `POST /initial-topup`, `POST /v1/site-evidence/{login,logout}`,
   `POST /v1/site-evidence`, `POST /v1/host-settings`,
   `POST /v1/publishing-grants/{offer,deliver}`, and the `scheduled` live
   availability refresh across all five dependencies.
2. Private Node Verifier (`central/installation-verifier/server.ts`): single
   stage-wide private Node process bound ONLY behind the Cloudflare VPC Service
   Binding (`INSTALLATION_VERIFIER`, no public domain/route). Preserves full
   Node TLS 1.3 leaf X.509 certificate verification (`getPeerX509Certificate`),
   `remoteAddress` pinning, public IPv4 validation, and HMAC request/answer
   authentication for both `pirate.installation-observation-request/1` and
   `pirate.site-observation-request/1`.
3. `SigningPage` Worker (`central/publishing/signing-worker.ts`): isolated
   public stage domain, static `ASSETS` only, zero DB/R2/Queue/secret bindings.
4. `Publishing` Worker (`central/publishing/worker.ts`): public stage domain,
   DB-backed per-community scoping on `fetch`, `queue`, and `scheduled`, no
   `OPENAI_API_KEY`, requires `FILEBASE_IPFS_TOKEN` and
   `MODERATION_SIGNER_PRIVATE_KEY`.
5. `Recognition` Worker (`central/recognition/worker.ts`): public stage domain,
   one signed `SharedRecognitionServicePolicy`, dynamic community lookup from
   `ADMISSION_DB` on `fetch`, `queue`, and `scheduled`, direct HTTPS collectors
   for ordinary domains (plus `Mailbox` DO export).

Five D1 databases (`registrar`, `communities`, `availability`, `publishing`,
`recognition`), one private R2 bucket (`media`), and two queues with consumers
(`publishing-jobs`, `recognition-jobs`) are declared in `central/stack/alchemy.run.ts`.
Committed migrations live in `central/migrations/` and
`central/stack/migrations/{registrar,availability,publishing,recognition}` and
are deterministically prepared/verified by `node central/stack/prepare-deploy.ts`.

## Offline Proof

From the repo root with Node 24, Anvil 1.9, `TMPDIR` set, and offline npm cache:

```sh
../../../bin/heavy-job bash central/offline.sh
```

The script type-checks all four `central/` TypeScript projects, verifies
committed migration parity, bundles and boots all four Cloudflare Workers in
local `workerd` (via `Miniflare` + `esbuild`), boots the private Node verifier
with real local TLS 1.3 leaf-certificate verification, and runs the full unit
and end-to-end offline test suite (`proof.tap`).
