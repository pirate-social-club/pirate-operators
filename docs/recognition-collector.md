# Recognition for an unreachable site

A managed package with a recognition policy has a mailbox and serves the
collector routes. The server of a site selected by its signed policy starts
collection from its permanent service. The launcher gives that boot the
service's socket. The application asks there before every exchange, and sends
only through its egress Worker, whose signed list has to name the recognition
origin. An application without the socket answers 404. No exchange has begun
then, and changes in the Wizard go on. Ordinary sites continue using their
configured HTTPS origin. A selected site must fail closed if its binding or
proof is missing. A name alone establishes no authority.

`test/web2-collector-packaged-song.test.ts` posts two songs through the bundled
application in workerd. `PIRATE_RELEASE_WORKERD` names the release's own file.
Without it the test uses the workerd of the test dependencies and says so.

## Delivery and recovery

A signed selection pins one installation, community, configuration digest,
site origin, publisher and recognition service origin and signer. The Worker
checks the service trust anchor, installation journal and current community
authority. It addresses one SQLite mailbox by the hash of that selection.
The recognition signer opens and cancels. The current publisher collects and
answers. Each action needs its own typed signature over a service challenge,
including the role, selection, precise action path and request metadata.
The mailbox consumes the nonce atomically within ten seconds. The existing
canonical request and response signatures are checked independently.

The site runs outbound collection alongside publication. It answers through
the local catalog handler at the configured origin. It never forwards a URL
from a question. Three concurrent polls leave room for a read during two
audio transfers. Each poll waits up to five seconds in the mailbox for a
hint, leaving time for fresh authority and lease checks before disclosure.
Empty waits require no Directory read. After admission, proof expiry or a
lost claim during verification returns 408 for collection only. A retry
obtains fresh configuration and proof. Temporary poll and pre-dispatch
read failures back off from 200 ms to 3.2 seconds. A refused poll, including
403 or 409, ends the group. A failed read abandons any unverified claim.

The mailbox returns its absolute lease deadline with the generation. The
site checks that deadline before dispatch, reservation and answer submission.
The service still enforces its own clock and generation. The three loops
share a record of dispatched questions until signed expiry. An answer
conflict cannot cause another dispatch of that question during this collector run.
Shutdown signals outstanding requests and discards late responses. A read
or reservation already in progress may finish independently of shutdown.

The mailbox limits outstanding challenges, admissions and idle waiters
separately to 64, 32 and eight per selection. The mailbox admits eight live requests, two of them audio,
and stores metadata only. The recipient verifies every byte against the
publisher receipt. A single upload can carry at most 25 MiB.

A lost collector can reclaim an unanswered question after its lease. After
delivery starts, interruption invalidates the transfer. A reconstructed object
discards live wires and keeps replay markers until signed expiry. Recovery
uses status or queue redelivery with a fresh question and the original spending
identity. There is no partial audio resume. Expired rows are removed on use.

## Before activation

The synthetic selection has no production issuer or install and update
contract. Establish authenticated named-site enrollment, current membership,
rotation and revocation first. Qualify the namespace identity, class migration,
resource limits, managed bundle pins and recovery for both fresh installs and
upgrades. Qualify the supervisor, polling cost, disconnects, signed expiry,
memory and live authority changes under load. Test the installed posting path
through published readback.

Publishing and moderation could later supply a transport to the same
`canonicalCommunityClient`. Each needs its own role and selection, admission
checks, budget and tests. Keep a reader free when a ready check calls status
and status needs another site read. Keep local pin-source access separate.
