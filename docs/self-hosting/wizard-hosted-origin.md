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
