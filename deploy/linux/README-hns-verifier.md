# Registrar Handshake verifier (disabled)

This is a registration read, separate from startup trust. The example unit
has no installation target. No Worker selects this mode. The machine and
independent secondary validator operator are still open decisions.

## Admission

Use one dedicated Linux network namespace or isolated host for the connector
and verifier. Permit only the tunnel connector identity to open connections
to the configured loopback ports. Deny other local callers by host policy.
Publish no ports, tunnel ingress rules or public DNS routes. Limit egress to
the approved validators, authorities, TLS peers and necessary infrastructure.
Require a synchronized clock, with at most one second of relative skew.

For each site, a future reviewed Alchemy configuration needs one HTTPS-only
[Workers VPC Service](https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/)
through the outbound tunnel to its own loopback port. Require full origin
verification, the correct server CA and SNI, TLS 1.3, and a dedicated client
certificate. The client CA must issue only to that service. Only the registrar
Worker may have the bindings. Restrict and audit binding and tunnel privileges.
The certificate identifies the service, including every Worker that can bind
it. Verify this beta feature and the isolation policy before any selection.

In this mode supply `registrarInstallationTransport` as the runtime's
`readInstallation` for the complete set of trusted enrollment decisions.
Each row needs the enrollment ID and exact HTTPS origin. Only an explicit
`web2` row uses ordinary fetch. An `hns-primary` row also needs its private
service binding, HTTPS endpoint ending in `/check` with the verifier's TLS
name, and both exchange keys. Derive decisions from approved enrollment
state. Never infer a kind from a suffix or accept caller-provided routes.
Keep this selector installed on configuration loss, with an empty table.
The existing default runtime is for ordinary installations only.

## One process

Use Node 24 and the matching source and dependencies in a read-only release
directory. Give the dedicated service user a private directory (0700) and
a single owned configuration file (0600, at most 1 MiB). The example JSON
contains unusable placeholders. Stage the complete file privately from
Infisical. Never store populated files in source control. Optional site
fields are `ipv6`, a single `candidateLeafPem` for a private leaf, and
`maxHeaderAgeSeconds` (default 7200). Confirm pins, addresses, all authority
names and ports independently. Use distinct synced validator hosts, operators
and credentials, with HTTPS for remote RPC.

Use one to eight exact primaries and at most eight authorities per site.
Each listener has 16 connections, four authentication slots, two active
checks and 1,024 retained IDs. All listeners together allow three active
checks. A single busy site leaves room for another. Multiple busy sites can
fill the machine. Busy, source disagreement, name missing and unavailable
are refusal diagnostics only. An authoritative negative DNS reply can report
a missing name. It provides no proof of absence or permission to register.
Never log exchanges, secrets, network targets or raw errors.

## Changes

Use independent random 32-byte request and answer keys per site. Deliver
only its matching pair to the registrar's managed secrets. Keep client keys
in the private service configuration at Cloudflare and server keys on Linux.
No registration or community signing key belongs here.

Pause new checks and drain all sites before changing the file. Stage a new
pair on both sides, or a new dedicated client CA and matching service
certificate, or the renewed server chain and key with matching Worker trust.
Change validator credentials with their operator. Validate the full file
and restart the single process. All ID tables reset. An unexpired repeat
performs a fresh read. No answers persist. Verify a new challenge for each
site before reopening and retire superseded material. On compromise isolate
and revoke immediately. On mismatch stay closed. Site certificate changes
also require separately reviewed matching TLSA and pin changes.
