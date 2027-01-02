# Anonymous installation availability

This handler is unmounted. It cannot open enrollment. There are no release
approvals, live observations or fallback fixtures in the service.

Mount `fetchInstallAvailability(request, input)` on the shared Worker's
`/install/v1/` path after network and hosted configuration validation. Keep
`POST /readiness` for saved enrollments. Use the configured runtime's policy
and Unix clock, the testnet environment and two private inputs.

1. Build `approved` from independently reviewed, currently supported VPS
   bootstrap releases. Key each entry by its full lowercase Git commit and
   keep its verified `sourceHead` and `files["service-interface.json"]`.
   Reject conflicting entries before constructing the map. Withdraw approvals
   promptly. The supported digest pins the exact v1 bytes, including the
   newline, from `deploy/linux/web2-service-interface.ts` in the VPS release.
2. Supply `readEvidence` as a local read from an authenticated producer.
   This producer and its trusted delivery mechanism are still needed. Never
   populate either input from an HTTP caller, an installer, a test fixture
   or a release declaration alone. The handler validates the snapshot's
   contents. The binding must establish its origin and integrity.

Publish one complete snapshot for the active configuration and service
origin. Use the schema and fields in [availability.ts](availability.ts).
Measure the chain and deployed interface. Check open enrollment for new
communities, usable signing, publishing and recognition independently.
Calculate whole available slots after commitments and limits. Use the
oldest contributing observation and the earliest deadline in Unix seconds,
including the registrar cutoff. Incoming observations accepted during
collection (`central/availability-route/route.ts`) must be strictly newer
than 60 seconds (`observedAt >= time - 59`). Published snapshots expire at
`PUBLISHED_AVAILABILITY_MAX_AGE_SECONDS` (90 seconds, shared by both
`/install/v1/<sourceHead>` and `/v1/host-settings`) or at any earlier
`validUntil` or registrar cutoff, so an ordinary 60-second scheduled tick
with a multi-second live probe does not close healthy routes at the minute
boundary while a missed tick still fails closed by second 90. Site evidence,
login, and transaction deadlines are not lengthened. Invalidate on any
outage or deployment change. Do not refresh timestamps by rereading cached
results. No probe, key access, reservation or quota charge belongs in the
GET.

Call before download and again before setup. Recheck actual admission and
capacity at enrollment. A successful response promises no slot.

## Offline check

With the repository dependencies installed, run `node_modules/.bin/tsc -p central/availability`
and `node --test central/availability/availability.test.ts`. Set
`INSTALL_BOOTSTRAP` to a reviewed local `installer/bootstrap.py` for the
additional parser check. Only the curl transport is simulated. No network
or real release approval is needed.
