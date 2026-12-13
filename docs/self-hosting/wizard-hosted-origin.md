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
normalized name ending in `.eth`, or `hns` with a bare canonical TLD. The
current app label limit is 63 characters. The browser never supplies evidence,
a zone or an origin.

The host verifier attests current control by the selected controller. It must
account for expiry, delegation, revocation and unavailable observations. The
Wizard checks the signed evidence digest and time window in Unix seconds.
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

Keep sign-in, the API, posting and host-only sessions on that one HTTPS origin.
A visitor arriving through `club.<tld>`, native ENS or an ENS gateway must open
the canonical HTTPS app for authenticated actions. No sessions or login proofs
are transferred across origins. Name resolution, public ingress and installed
browser acceptance require separate qualification.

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
a trusted server in the verified service process can call
`runWeb2Service(configurationFile, selectHostedOrigin)`. The callback only
looks up preconfigured ports by host installation ID. Return the issuer,
verifier and `expectedOrigin` from `hostedInstallationOrigin(scope)` for that
installation. Throw on an unknown host. Keep each name kind disabled until
its authority is ready. Supply the same selection on restart.

The signed backend must export `createHostedWeb2BootstrapInputs`. It checks
the expected origin against the signed policy and parsed ingress before
opening host control. The Wizard checks it again on allocation and reopen.
An explicit named selection disables ordinary DNS for that installation.
There is no CLI, environment, boot JSON or browser switch for this callback.

The server composition still needs an authenticated installation registry,
independent authority pins, installation proof, current registry observations,
issuer custody and an operator for routing and TLS. The offline tests use
simulated registry observations and custody. They do not qualify the installed
service, public routing or certificate issuance.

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
