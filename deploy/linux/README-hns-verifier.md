# Registrar Handshake verifier

This is a registration read, separate from startup trust. The default package
omits the primary table, so nothing uses the verifier until a registrar has a
route to it. Run it on a machine that serves no community site, because its
keys must stay out of reach of every site it checks. Two validators under one
operator protect against a faulty or lagging node, not against that operator.

## Admission

Use one dedicated Linux network namespace or isolated host for the connector
and verifier. Permit only the tunnel connector identity to open connections
to the configured loopback ports. Deny other local callers by host policy.
On a machine whose packet rules must stay as they are, other local accounts
can open a connection, but the client certificate and the request key still
refuse them. Accept that only where every local account has one operator.
Publish no ports, tunnel ingress rules or public DNS routes. Limit egress to
the approved validators, authorities, TLS peers and necessary infrastructure.
Require a synchronized clock, with at most one second of relative skew.

For each site, the reviewed Alchemy configuration binds one existing HTTPS-only
[Workers VPC Service](https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/)
through the outbound tunnel to its own loopback port. Require full origin
verification, the correct server CA and SNI, TLS 1.3, and a dedicated client
certificate. The client CA must issue only to that service. Only the registrar
Worker may have the bindings. Restrict and audit binding and tunnel privileges.
The certificate identifies the service, including every Worker that can bind
it. Verify this beta feature and the isolation policy before any selection.

The optional enrollment package field `primary` contains `keyId`, the
registrar approval public key `spki` in base64 DER and one to eight `routes`.
Each route gives the canonical HTTPS `origin`, the verifier's HTTPS `endpoint`
ending in `/check`, its unique `binding` starting with `HNS_` and the VPC
`serviceId`. The locked provider cannot configure both certificate references.
Set them when creating the private service with `cf workers-vpc services create`
and read them back with `cf workers-vpc services get` before binding it.
Keep `HOSTED_PRIMARY_KEYS` in hosted enrollment custody. Its JSON contains
`privateKey` in base64 PKCS8 DER and `routes` keyed by binding, each with
the independent hex `requestKey` and `answerKey`. This approval key is
separate from all chain keys and never enters the verifier.

For a site enabling private practice, include a reviewed `practice` object
on its route with `learningRecords` and `learningRecordsRuntimeHash` from
the activation template, both in lowercase hex with a `0x` prefix. Without
those pins the registrar refuses new revision 2 approvals. Enrollment still
requires revision 1. A recheck verifies the original registration and the
safe successor, then challenges the publisher against that exact revision.

A missing approval secret leaves ordinary enrollment and saved replies
available. Restoring access to the encrypted deployment state is required
to remove the registrar key. Removal preserves the recorded approval binding
even if the value in custody has changed. Rotate it in a separate update.

The Wizard sends `hostnameMode` set to `hns-primary` for primary preparation
and redemption. A missing route stops preparation. The registrar records
the selection in the preparation digest, so even a retry without that field
cannot switch a prepared primary to ordinary HTTPS. Ordinary sites keep
their original digest. Never infer the selection from a hostname suffix.

Before changing routes, compare the proposed package with the independently
reviewed list of enrolled and installed primaries. Keep that list in
`primary.installations` across outages. A route alone permits preparation
before the enrollment ID exists. It cannot authorize registration or a new
approval. Each installation entry needs the following fields.

- Use the Wizard's exact `origin`, `communityId`, `installationId` and
  `enrollmentId`. Each must be unique across the list.
- Set `routeHash` to the 0x-prefixed SHA-256 of the canonical JSON object
  containing just the reviewed `origin`, `endpoint`, `binding` and `serviceId`.
  Review private practice separately.
- Set `previousSequence` to zero for first approval or the current approval
  sequence for a recheck. Use the intended `hostFingerprint`, `ipv4`, null
  `ipv6` and leaf public key digest `spkiSha256`. Both fingerprints are
  64 lowercase hex digits without a prefix.

Package validation rejects a missing or changed route for a listed
installation. A running registrar refuses new checks for that site while
keeping saved approvals and unrelated ordinary HTTPS sites available.
A move needs a new review of placement and the sequence it replaces.
The site still compares the approval with its own placement on restart.

The registrar still requires the exact installation, fresh publisher proof
and controller commitment for the enrollment. The verifier authenticates
the connected addresses and leaf SPKI digest together with the exact reply
bytes. The current registration profile accepts IPv4 only. Its optional
second migration retains the checked commitment and signed approvals.
Preserve that history during upgrades and key rotation. Release the successor
public pin to sites before switching the registrar, and keep the old public
pin while any saved approval still uses it.

## One process

Use Node 24 and the matching source and dependencies in a read-only release
directory. Give the dedicated service user a private directory (0700) and
a single owned configuration file (0600, at most 1 MiB). The example JSON
contains unusable placeholders. The next section makes the file for one site. Never store populated files in source control. Optional site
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

## Settings for one site

Put these files into the private directory, each 0600 and owned by the
service user, then run the program there as that user with `--settings` and
the directory.

- `server.pem` and `server.key`, the listener's certificate and key.
- `client-ca.pem`, the one authority that issued the registrar's certificate.
- `keys.json` with `requestKey` and `answerKey`.
- `machine.json` with the loopback `port` and the two validators, `primary`
  and `secondary`, each with `nodeUrl` and `credential`.
- `site.json` with `hnsRecords`, the two lines setup prints, unchanged, and
  `authorities`, every name server of the parent record as `ns`, `host`
  and `port`.
- `leaf.pem`, the site's public certificate from setup's key folder.

Only the last two depend on the site, and setup's identities step makes what
they contain. The program refuses records that name another host or digest
than the certificate, applies the service's own rules, and only then replaces
`service.json`. The former file stays as `service.previous.json`. A refusal
names the file at fault and changes nothing. Restart the service afterwards.

The unit expects a Node 24 binary named `node`, the bundled program
`verifier.mjs` and `v4-registry-artifact.json` in `/opt/registrar-verifier`.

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
