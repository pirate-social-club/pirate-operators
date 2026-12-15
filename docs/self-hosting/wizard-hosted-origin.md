# Name-only setup and the application origin

The host can supply `Web2SetupInputs.hostedOrigin` to `createWeb2WizardRuntime`.
There is no default zone, provider, resolver or trusted key. The hosting operator
must supply the verifier and issuer adapters, pin their Ed25519 public keys,
identify the zone operator and arrange routing and TLS for the dedicated zone.
The Wizard performs no DNS or naming writes. An allocation receipt proves a
reservation. The registrar must still independently verify the running site.

## Paired setup

Read `supportedCommunityAddresses` from the Wizard state. An empty list means
only ordinary DNS is available. For ordinary HTTPS, omit `communityAddress` and
complete the existing DNS proof. For an enabled name type, add exactly one
`communityAddress` to the usual `prepare` request. Use `kind` of `ens` with a
normalized name ending in `.eth`, or `hns` with either a bare canonical TLD
(`<tld>`) or a single-level canonical child name (`<label>.<tld>`, excluding
`.eth` to avoid ENS confusion). Each Handshake label must satisfy
`canonicalTld`, and the total name cannot exceed the current 63-character app
label limit. The browser never supplies evidence, a zone or an origin.

The host verifier attests current control by the selected controller. It must
account for expiry, delegation, revocation and unavailable observations. For ENS
names and bare Handshake TLDs, the pinned namespace authority signs
`pirate.name-control/1` with exact fields `schema`, `communityAddress`,
`controller`, `active`, `operationId`, `nonce`, `observedAt` and `expiresAt`.
For dotted Handshake child names (`<label>.<tld>`), the pinned authority must
sign `pirate.hns-child-name-control/1` with those same fields plus an exact
`attestation` object: `{ method: "hns-dnssec-txt", dnssecValidated: true,
txtOwner: "_pirate-control.<name>", txtValue:
"pirate-hns-controller=<lowercase-controller>" }`. Legacy
`pirate.name-control/1` grants, missing or malformed attestations, unvalidated
DNSSEC, mere name resolution, parent-only TXT records and `._evm` records are
rejected with `name_control_not_confirmed`. The Wizard checks the signed
evidence digest and time window in Unix seconds.
The window cannot exceed the enrollment policy's `challengeSeconds`. An expired
proof needs a fresh check for the same binding before further preparation,
installation or redemption. This check confers no naming or listing rights.

Both signed records cover `hashJson(binding)` as their operation ID. The binding
includes the name and protocol, display label, controller, server publisher,
policy hash, persistent host ID, Directory installation and community IDs,
community key, zone and issuer public key digest. The zone issuer must verify
the proof and durably reserve one exclusive HTTPS hostname directly beneath
the configured zone. A repeated operation must return the same reservation,
including after a timeout or proof refresh. Never recycle the hostname.

The Wizard persists the verified binding before allocation and the signed
allocation before enrollment. After an interrupted request, reload state.
If `communityAddress` is retained and preparation is incomplete, use
`resume-prepare` with the current revision even if `selection` is still null.
Only `selection.origin` supplies the application origin. The controller's
enrollment challenge binds that origin and the same Directory installation
to the configuration and registration commitment. The registrar's existing
Web2 enrollment does not attest an ENS or Handshake attachment on chain.

Keep sign-in, the API, posting and host-only sessions on that one separate
hosted HTTPS origin. Handshake resolution and native TLS stay separate and are
not configured by the Wizard; there is no hardcoded `club.` prefix, and a
visitor arriving through a Handshake name, native ENS or an ENS gateway must
open the canonical hosted HTTPS app for authenticated actions. No sessions or
login proofs are transferred across origins. Name resolution, public ingress and
installed browser acceptance require separate qualification.

Run `node --test test/web2-hosted-origin.test.ts` for the offline Wizard flow
with simulated authorities and a local HTTP handler.

## Linux pairing and issuer recovery

For a named installation, compute the candidate HTTPS origin before signing
the Linux policy and ingress. Use the issuer public key, zone, host installation
ID and installation public key. Changing any of these inputs before provisioning
changes the address. Computing it does not reserve the hostname or publish DNS.
Keep the same signed origin across restarts. Require a separate recovery decision
if the host loses its installation key. Never reassign the original hostname.

The packaged CLI calls `runWeb2Service(configurationFile)` with ordinary DNS
only. Telegram selection is independent. For a dedicated named installation,
`deploy/linux/web2-hosted-service.ts` provides the named-mode Linux startup
entry point (`runHostedWeb2Service`, `launchHostedWeb2LocalInstallation`, and
`openHostedWeb2ServiceInputs`). It reads and verifies a private signed
installation registry (`pirate.web2-hosted-installation-registry/1`, mode `0600`
in a `0700` directory) against a pinned Ed25519 `registryTrust` anchor, checks
pairwise trust independence across the registry anchor and every `OriginScope`
anchor (`issuer`, `verifier`, `installation.trust`, and enabled namespace
authorities), verifies that each entry's `expectedOrigin` equals
`hostedInstallationOrigin(scope)`, and builds a fail-closed
`SelectWeb2HostedOrigin` callback via `createHostedOriginSelector` before
delegating to `runWeb2Service(configurationFile, selectHostedOrigin)`. Any
unknown installation ID, missing or drifted port trust/zone/kinds, or
unavailable dependency fails closed before acquiring host control. Keep each
name kind disabled until its authority is ready. Supply the same authenticated
registry on every restart.

The signed backend must export `createHostedWeb2BootstrapInputs`. It checks
the expected origin against the signed policy and parsed ingress before
opening host control. The Wizard checks it again on allocation and reopen.
An explicit named selection disables ordinary DNS for that installation.
There is no CLI, environment, boot JSON or browser switch for this callback.

Run `node --test test/web2-hosted-service-entry.test.ts` for the offline Linux
startup integration check covering registry verification, fail-closed
dependency boundaries, ordinary Web2 preservation, and restart consistency for
both ENS and HNS.

## Remaining infrastructure before live hosted naming

This entry point is offline-testable only and does not establish live readiness
or alter any sealed release image. The following infrastructure remains
required before live hosted naming can be qualified:

1. Live namespace observers. No live ENS or HNS observer exists in product
   source yet. Any future HNS test must verify the target TLD's live on-chain
   ownership, expiry, and resource record read-only through a synced `hsd` or
   `hnsd` reader before any mutation rather than relying on an inferred HIP-5
   record literal, and must never use or mutate `.pirate`.
2. Async remote custody and writer fencing. `OriginCheckpoints` and
   `ArchiveWitness` remain synchronous local simulations with no independent
   physical failure domain or external exclusive writer lease. Converting them
   to an async protocol backed by separately hosted linearizable storage with
   fencing tokens is required before live issuance.
3. Live issuer, installation signer, and ingress automation. A deployed issuer
   service, per-installation `prove` signer, dedicated hosting DNS zone, edge
   routing with `Host` enforcement, and public port 443 ACME TLS provisioning
   (serving `/.well-known/pirate-community.json` with `200`, `no-store`, no
   redirects, and no cached `Age`) remain out of scope for this offline entry
   point.
4. Origin revocation and suspension orchestration. As noted in
   `docs/self-hosting/hosted-origin/CUSTODY.md`, `services/hosted-origin-*`
   does not include controller transfer, suspension, or revocation workflows.
   Edge ingress teardown, matching DNS record removal with readback, and ledger
   tombstoning must be built as net-new operator control-plane scope.
5. Sealed release packaging and acceptance sequencing. Including this entry
   point in a deployed candidate requires a fresh reviewed release build and
   independent ENS and HNS acceptance runs. If Dance is included in the
   generation-1 `privatePracticeTemplate` and exercised during acceptance, the
   controller must call `POST /api/dance/songs/:postId` after first-song
   publication before Dance becomes visible.

The issuer needs a private ledger per zone and an independently retained
current checkpoint. Provision a fresh ledger only for a new zone. Serialize
writers through local commit, durable external comparison and readback.
An uncertain acknowledgement can leave the local ledger ahead of custody.
Stop and reconcile it independently. Do not reset the ledger or accept a
checkpoint from the backup. A lost reply after confirmed advancement can be
recovered by repeating the same operation.

Back up with the writer quiescent. Before admitting a restored copy, stop the
previous writer and verify the complete snapshot against independent custody.
A successful SQLite integrity check alone cannot detect an old backup.
Untracked ledgers require separate reconciliation. The local checkpoint
fixture does not provide production custody or exclude another writer.
