# Operator `claimsEnabled` Route

This unmounted HTTP handler (`services/pirate-operator-claims-api.ts`) toggles
only the local member-claiming flag (`claimsEnabled`) for one enrolled
community TLD through the running claim server's serialized writer port.

On-chain `setSalesEnabled` changes are owned by the existing C2 write route
(`services/pirate-operator-write-api.ts`), which emits V5's `SalesEnabledSet`
event and already handles operation persistence, canonical receipt checks, and
resume.

## Endpoints

- `GET /api/pirate-names/operator/tlds/:tld/claims-enabled`
  Returns `claimsEnabled`, `salesEnabled` (`boolean | null`),
  `salesHeadAgreement` (`"agreed" | "heads_unsettled" | "unavailable"`),
  `pricingState` (`"paid" | "free_only" | "unknown"`), `version`
  (`row.updatedAtMs`), `enrollmentEpoch`, `existingClaimsPreserved: true`, and
  recent durable audit entries. `salesEnabled` is `null` unless `safe` and
  `latest` agree so callers never skip or repeat a C2 `setSalesEnabled` call
  blindly (even a duplicate `setSalesEnabled` call bumps `policyRevision`).
  The route never infers a pending instruction from a split between
  `claimsEnabled` and `salesEnabled`.
- `POST /api/pirate-names/operator/tlds/:tld/claims-enabled`
  Takes strict bounded JSON (`<= 16 KiB`, `application/json`):
  `{ "claimsEnabled": boolean, "reviewedVersion": number, "requestId"?: Hex }`.
  Rejects query strings (`400 invalid_request`).

All responses carry `Cache-Control: no-store`, `Vary: Cookie`, and
`X-Content-Type-Options: nosniff`.

## Authority, Origin, and Fail-Closed CSRF

The host injects `authenticate(request)`. Only an authenticated
`community_admin` or a `tld_delegate` whose `delegatedTlds` includes the
canonical TLD may call `GET` or `POST`. On-chain TLD controller or V5 operator
status alone grants no local access.

Every `POST` fails closed unless `Origin` strictly matches `trustedOrigin`,
`Sec-Fetch-Site` (when present) is `same-origin`, `auth.csrfVerified !== false`,
and when `options.verifyCsrf` is provided `(await options.verifyCsrf(request)) === true`
(otherwise `auth.csrfVerified === true`, else `403 csrf_failed`). Immediately
before calling `claimWriter`, the handler rechecks authorization via
`options.recheckAuthorization ?? options.authenticate`, re-verifies authority
`validUntil` freshness after audit reservation, and passes `notAfterUnixSec`
and `nowUnixSec` into `SerializedClaimsWriterPort.setClaimsEnabled` so the
serialized writer enforces the deadline right before mutating `pirate_v4_tlds`.

## Combined Changes vs Independent Local Stop

- Combined changes (C2-first): when paid sales must also change, the operator
  page runs C2 `setSalesEnabled` first (verifying `SalesEnabledSet`) and calls
  this `POST` route only after C2 confirms. Cancelling before signing C2
  writes nothing locally.
- Independent immediate local stop: `POST { "claimsEnabled": false, ... }` is
  always allowed immediately without reading the chain, even during RPC
  outages, authority pause, or authority lapse. It never mutates on-chain
  `salesEnabled` and always returns `existingClaimsPreserved: true`.
- Opening local claims: `POST { "claimsEnabled": true, ... }` requires verified
  `safe` and `latest` agreement on the namespace binding (`opened`, not paused,
  `issuanceEnabled`, `validUntil > now`, no active successor, authorized
  community scope) and live signer readiness (`verifySignerConfig`). It never
  mutates on-chain `salesEnabled`.

## Serialized Writer, Idempotency, and Audit

Scope `(communityId, chainId, registry, deploymentBlock)` is derived strictly
from server options (`parseSharedRegistrySourceV4`), rejecting chain `4326`
(`503 invalid_config`). The claims DB is opened read-only and verified via
`assertScopeMatches`. Local writes go strictly through the injected
`SerializedClaimsWriterPort`, which guards retirement, `enrollmentEpoch`, and
`expectedUpdatedAtMs` inside the same serialized write as the claim server's
in-memory routing state.

Unchanged requests (`row.claimsEnabled === desired`) short-circuit before Open
RPC checks, skipping `claimWriter` and audit insertion and returning `200` with
`changed: false`. Overlapping in-flight requests for the same `(scopeKey, requestId)`
are serialized in-process (`409 request_in_progress` for identical payloads,
`409 request_id_conflict` for conflicting payloads), while SQLite
`operator_claims_idempotency` stores only completed responses. Inside a
per-scope commit lock, `packages/community-names/operator-claims-audit.ts`
inserts a commit-scoped `outcome = 'pending'` audit row (with `expected_version`
and original `observed_sales_enabled`) strictly before calling `claimWriter`
(aborting `503` if locked). Both `GET` and `POST` reconcile orphaned pending
audits automatically: if `currentVersion > expected_version`, the audit is
promoted to `completed` with its original `observed_sales_enabled` and
completed idempotency response; otherwise the unapplied pending row is deleted.

## Verification

Run `node --test test/pirate-hns-operator-claims-enabled.test.ts` (or GitHub
Actions `draft.yml` lane `operator-claims-api`).
