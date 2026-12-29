# Operator `claimsEnabled` Route

This unmounted HTTP handler (`services/pirate-operator-claims-api.ts`) manages
local member claiming (`claimsEnabled`) for one enrolled community TLD while
coordinating cleanly with on-chain V5 `salesEnabled` (C2) and the running claim
server's serialized writer port.

## Endpoints

- `GET /api/pirate-names/operator/tlds/:tld/claims-enabled`
  Returns current `claimsEnabled`, live on-chain `salesEnabled` (or `null` when
  chain reads are unavailable), `pricingState` (`"paid" | "free_only" | "unknown"`),
  `existingClaimsPreserved: true`, any active pending operation, and recent
  durable audit entries.
- `POST /api/pirate-names/operator/tlds/:tld/claims-enabled`
  Starts, replays, or resumes a `claimsEnabled` transition.

All responses carry `Cache-Control: no-store`, `Vary: Cookie`, and
`X-Content-Type-Options: nosniff`. Query strings are rejected with
`400 invalid_request`. `POST` bodies are strictly bounded to 16 KiB of
`application/json`.

## Authority, Origin, and CSRF

The host injects `authenticate(request)`. Only an authenticated
`community_admin` or a `tld_delegate` whose `delegatedTlds` includes the
canonical TLD may call `GET` or `POST`. On-chain controller or V5 operator
status alone grants no local access.

Every `POST` fails closed unless:

1. `Origin` strictly matches the configured `trustedOrigin`.
2. `Sec-Fetch-Site`, if present, is `same-origin`.
3. Either `auth.csrfVerified === true` or `options.verifyCsrf(request) === true`.

Before mutating local claim state, the handler rechecks authorization using
`options.recheckAuthorization ?? options.authenticate`.

## Scope, Serialized Writer, and Coordination Rules

Scope `(communityId, chainId, registry, deploymentBlock)` is derived strictly
from server options (`parseSharedRegistrySourceV4`); chain `4326` is rejected
(`503 invalid_config`). The claims database is opened read-only and verified
against the server scope (`assertScopeMatches`). Missing TLDs return `404`,
retired TLDs return `409 tld_retired`, enrollment epoch mismatches return
`409 enrollment_changed`, and local version mismatches return
`409 version_changed`.

Local `claimsEnabled` changes are never applied by raw SQL against
`pirate_v4_tlds`. The handler commits strictly through the injected
`SerializedClaimsWriterPort`, which guards retirement, `enrollmentEpoch`, and
`expectedUpdatedAtMs` inside the same serialized write as the running claim
server's in-memory TLD routing state.

- Emergency local-only stop (`desiredClaimsEnabled: false, localOnly: true`):
  Allowed during RPC outages, authority pause, or lapse. Disables local claims
  immediately and writes a `local_only_stop` audit entry.
- Combined stop (`desiredClaimsEnabled: false, localOnly: false`):
  If on-chain `salesEnabled` is active, persists an `awaiting_sales_tx`
  operation requiring a canonical C2 `setSalesEnabled(namespaceId, false)`
  transaction from V5's current operator before disabling local claims.
  Cancelling before signing writes nothing locally.
- Free-only open (`desiredClaimsEnabled: true, reopenSales: false`):
  Requires verified `safe`/`latest` agreement on the reviewed binding
  (`opened`, not paused, `issuanceEnabled`, `validUntil > now`, no active
  successor, authorized community scope) and live signer readiness
  (`verifySignerConfig`). Requires no on-chain transaction.
- Combined open (`desiredClaimsEnabled: true, reopenSales: true`):
  Requires the same open preconditions, `pricingState === "paid"` (`unknown`
  returns `409 pricing_refresh_required`; `free_only` returns
  `409 no_paid_pricing_configured`), and explicit `confirmReopenSales: true`
  (`400 confirmation_required` otherwise). When `salesEnabled` is false,
  verifies C2 `setSalesEnabled(namespaceId, true)` at `safe` and `latest`
  before committing `claimsEnabled = true`.

## Persistence, Resume, and Durable Audit

`packages/community-names/operator-claims-store.ts` uses a dedicated SQLite
database (refusing to install tables into an existing claims or policy DB) with
three `STRICT` tables:

- `operator_claims_operation`: scoped by `(scope_key, request_id)` with
  immutable payload hash, optimistic concurrency `version`, bounded
  deduplicated `pendingTxHashes` (max 8), and verified C2 `salesProof`.
- `operator_claims_tx_claim`: `PRIMARY KEY (chain_id, tx_hash)` preventing two
  operations from claiming the same C2 receipt (`409 tx_already_claimed`).
- `operator_claims_audit`: append-only durable audit recorded once per
  completed transition.

Lagging `safe` heads classify proofs as `unverified` and return
`200 waiting / heads_unsettled` without dropping confirmed proofs or releasing
transaction claims. If `salesCompleted` is durably true and the local
`claimWriter` fails, the handler returns `partial_completion`
(`salesCompleted: true, claimsCompleted: false`) so server-side resume retries
only the local write with no second on-chain signature.

## Verification

Run `node --test test/pirate-hns-operator-claims-enabled.test.ts` (or GitHub
Actions `draft.yml` lane `operator-claims-api`).
