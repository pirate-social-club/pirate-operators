# MegaETH aggregate feed

Current delivery decision, November 14: the [Web2 release plan](../self-hosting/checkpoint-1-pilot-delivery-20261114.md)
supersedes HNS-required registration/discovery and combined login/publication
consent below. Web2 and HNS communities share the same on-chain identities and
publication/discovery rules. The first-song profile disables learning-results;
consent redesign starts now before Dance integration. Directory, listing and
indexer changes remain implementation work; historical source/deployment claims
below are not acceptance of the new design.

Launch applicability, November 8: new owner songs use pirate.community-post/3
under policy pirate-owner-curated/2026-11-08/1. Its registration object states
status absent with reason deferred_for_launch and carries no asset or
transaction fields. Readers accept /1, /2 and /3; /1 and /2 keep strict
confirmed-receipt validation. Recovery and the old/new reader order are in
[owner-only MegaETH song publication](../megaeth-song-publication.md).
Video posts support withdrawal through a hidden revision 2. General hide
and restore for other post kinds remain deferred. Withdrawal leaves public
chain history and any retained IPFS copies intact.

Yes: directory and post events can drive a community feed and a Pirate
aggregate feed. Goldsky is the proposed event-indexing service. The feed is
a rebuildable read model over canonical publications and verified public
manifests; it is not another ownership or eligibility authority.

## Public video replay

`readVideoRevisions` in [video-post.ts](../../packages/community-media/video-post.ts)
accepts a batch of normalized event locations, the current eligible Directory
configuration, public read ports and a verified song resolver. It returns a
head and one result per input in delivery order. A location identifies the
Posts address, block number and hash, transaction hash and log index. Use
the raw log key below for deduplication and rollback. Treat event arguments
from the stream as hints only.

Pass a `VideoHead` as the optional fifth argument to reuse the same block
number and hash across readers. By default the reader pins the block before
the sampled tip. The height must be a bigint at or after deployment and
strictly below the tip. Unconfirmed pins return `retry` with no head. A hash
mismatch before deployment reads or after hydration returns `reorg` for the
entire batch with no head.

The reader checks chain 6343, the Posts deployment, runtime and Directory,
then checks each confirmed location against its canonical block and successful
receipt. Exactly one receipt log must have that index and agree on provenance.
The decoded Video event must agree with `getPost` at the pinned height. This
works for batched calls through a publisher contract. The outer transaction
sender and calldata play no role.

Supply authenticated configuration history and current eligibility for the
same snapshot. Reconstruct each eligible source song from its verified post
and audio bytes, measuring sample count at 48 kHz. The resolver receives
the song key, revision and pinned head. It must reject stale or ineligible
songs. The reader checks the returned identity, manifest and audio digests,
derivative permission and sample bounds. Ordinary clips allow 3–15 seconds,
routines 6–15 and performances 6–30. Routine and performance durations must
be multiples of 48 samples (one millisecond). Changed or unsupported song
audio suppresses the video. Verify the MP4 digest and byte length separately
before playback. Manifest cache hits still require CID, size and digest
verification. If no gateway or cache yields verified bytes, the IPFS reader
reports unavailability even for mismatched bytes. Retry retrieval.
When the receipt and current post agree but verified bytes violate the schema,
withhold older public content and links for that post. Record the event and
`video_manifest_invalid` without recording a hide.

| Result | Projection action |
| --- | --- |
| `upsert` | Store the verified public video by post identity and retain its event location. |
| `hidden` | Remove the public row and its links. Retain the authenticated revision even if older content still resolves. |
| `ignore` | Leave the projection alone. The input is unrelated or a removal hint still points at a canonical block. |
| `retry` | Keep the location pending. A recently mined log needs another block. Missing receipts, policy or content need a fresh read. |
| `removed` | The canonical block hash differs. Invalidate evidence for that orphaned location and replay affected history. A removal hint alone cannot delete a post. |
| `reorg` | Discard the batch and restart from a verified canonical checkpoint. |
| `invalid` | Isolate a bad location, event, provenance or post mismatch. Leave visibility unchanged. |
| `suppressed` | Withhold a quarantined, superseded, unsupported, malformed or song-ineligible revision. Retain its reason and re-evaluate when authority changes. |

A missing head cannot advance a checkpoint. Persist or retry pending work
before advancing past it. Withhold stale content while a current revision
is unresolved. Never delete a newer trusted row just because an older
revision was redelivered. Re-evaluate eligibility, revocations and song
changes even without new Video logs. See the [video recovery limits](community-posts.md#video-revisions-and-recovery).

Pass a performance and the current verified public rows to
`matchVideoRoutine`. A unique routine must share its non-null reference,
chain, Posts address, community, song post, revision, manifest and audio
digests, sample rate, start and duration. Identical deliveries count once.
Conflicting matches produce no link, even if they share a post ID.
Hiding a routine leaves an independently eligible performance visible.
The association is publisher-declared. It proves no private Dance verdict.

`goldskyVideo` remains the single-location public-row interface. Use the typed
results for incremental replay. Journal verification uses one receipt for
selection and validation. Confirmation lag (`posts_not_confirmed`), chain
changes (`video_chain_reorganized`) and transient read failures return
distinct 503 errors. Reserve `video_post_unavailable` for definitive failures
such as supersession or a mismatch with the retained rendition.

The offline scenarios in `test/video-replay.test.ts` use simulated chain
reads and local content.
The publication example in `test/community-video-publication.test.ts` starts
the performance at the released-copy queue boundary. Hosted ingestion,
durable checkpoints, rollback, eligibility refresh and link invalidation
remain integration work.

## Current service choices

The [Goldsky MegaETH documentation](https://docs.goldsky.com/chains/megaeth)
lists Turbo and Subgraphs for both mainnet and testnet. These identifiers
belong to different products:

| Network         | Chain ID | Subgraph network     | Turbo chain slug     |
| --------------- | -------- | -------------------- | -------------------- |
| MegaETH mainnet | 4326     | `megaeth-mainnet`    | `megaeth_mainnet`    |
| MegaETH testnet | 6343     | `megaeth-testnet-v2` | `megaeth_testnet_v2` |

Use testnet for the admitted implementation. Mainnet support is documentation,
not deployment authority. Partner sponsorship requires approval; no free usage
is assumed. That chain page does not provide MegaETH Edge RPC or Compose, so
this design depends on neither. Recheck service support at deployment time.

Turbo can stream into a supported database sink, with a feed API and a separate
manifest-hydration worker. Select and pin the actual MegaETH dataset/version
and deployment start block after contracts exist. Do not invent a dataset name
by appending an event to the chain slug. The example PostgreSQL sink does not
establish a native D1 sink; community D1 and the aggregate read store have
different jobs. The exact aggregate sink is an implementation choice to verify.

A subgraph can instead expose the indexed entities through GraphQL. Deploy it
from a local schema/mappings or start from the contract ABI with Goldsky's
instant-subgraph option. Subgraphs need not wait for a later migration; Turbo
first and a subgraph later is a choice, not a requirement to run two indexers.
ABI-only generation exposes raw events but does not implement the full product
projection, metadata validation or visibility rules described below.

## Event and entity requirements

Directory events identify a community and registry, every config revision and
URI/hash, namespace verification and expiry, and each listing revision. Post
events include communityId, postId, scoped authorId, kind, post revision,
configuration revision and manifest URI/hash. Both proposed interfaces expose
these fields without fetching transaction sender as the author. For compromise
recovery, retain the publisher for each configuration revision as well; it is
not emitted as a field of the post event.

Retain raw logs keyed by chainId, contract address, blockHash, transactionHash
and logIndex. Retain block number, transaction index and canonicality so order
is deterministic. Build current state by canonical event order; never by the
service-declared publishedAt field. Post revisions use a separate logical key
`(chainId, postsContract, communityId, postId, revision)` and can be replaced
when a reorg changes canonical history. Deduplicate delivery without discarding
the evidence needed to undo an orphaned event.

The projection stores Community, ConfigurationRevision, NamespaceVerification,
ListingRevision, Post and PostRevision entities, plus hydration status. Query
per explicit community ID independently of listing; Pirate aggregate discovery
includes only currently discoverable communities. Unverified claims must not
appear as verified TLD communities. The HTTPS-first testnet milestone may pass
through the direct community feed while Pirate's directory and aggregate feed
omit it. Show publication completion separately from "Pirate discovery pending
HNS verification"; an indexed event or reachable HTTPS site cannot satisfy that
gate. Do not add an off-chain aggregate allowlist that silently bypasses V1's
discovery predicate. Use a stable cursor
containing canonical ordering keys and post identity; define a snapshot height
and restart behavior if a reorg invalidates the cursor. Expose provisional versus
confirmed ingestion status and a last-processed block, not a false finality claim.

Namespace freshness must also be evaluated at query time or through expiry jobs:
an unexpired record can become expired without emitting another event. Reorgs,
config changes, expiry and delisting update feed visibility. Historical post
records remain available as history rather than being mistaken for active
directory entries. A canonical emergency delisting must invalidate directory,
aggregate-feed and cached discovery results; a later NamespaceVerified event
cannot restore the listing bit. Record and test index/cache suppression delay
against the [security budget](namespace-verifier-authority.md#evidence-age-as-a-security-bound).
Stale chain/index state must not be presented as current discoverability, and
cached discovery responses must respect expiry as well as delisting. These
rules do not disable the community's independent publication/feed path.
Apply Video withdrawals as described above. Future withdrawal or restoration
for other kinds will need corresponding projection rules.

## Publisher-recovery projection

Implement the [publisher recovery rule](community-posts.md#publisher-compromise-and-recovery)
for community feeds, aggregate feeds and direct post pages. Goldsky's raw events
or an ABI-generated subgraph alone do not apply it. Store PublisherRevocation
records scoped by chain, directory, community, post deployment and publisher,
with inclusive fromBlock and the authorizing config revision. Keep chain latest
revision distinct from displayed trusted revision and expose quarantine status.

After each canonical configuration event, validate its manifest/hash and the
cumulative revocation rules before exposing that community's post projection.
If the new config body is missing, unsupported or invalid, show recovery/policy
pending and withhold normal post content; do not serve a stale policy as current.
Resolve the publisher through each post's historical configuration revision,
classify the event, then hydrate only trusted post manifests. Audit tooling may
retain flagged references but must not auto-play quarantined content.

Recompute affected posts and invalidate page/feed/media caches when an incident
is added, including pages previously hydrated under the older policy. Further
configs must carry the existing entries unchanged; removal or narrowing fails
validation. Rebuild from canonical config and post history after a reorg,
rolling back orphaned events and their policy changes. Re-evaluate inclusive
block heights on that canonical history. A block cutoff is not a forensic
identity of a transaction; if reorgs or incident evidence make the safe boundary
uncertain, the controller must add a more conservative cutoff (including "0").
Expose confirmation/rollback state rather than treating an orphaned rotation as
completed recovery. A missing historical manifest prevents a trusted replay;
retain and replicate these public config bodies, not just their current URI.

The [configuration publication lifecycle](community-directory.md#configuration-publication-lifecycle)
requires pinning and verified consumer-path retrieval before each config-changing
transaction, with a fresh check before transfer acceptance. This also applies to
routine publisher rotations or contract-address additions. Preflight reduces
avoidable feed outages; it does not allow a reader to skip validation or serve
stale policy when a previously available body disappears.

Two independent feed reducers must agree at the same canonical head, current
policy revision and confirmation policy on quarantined revisions and displayed
content. Test duplicate/out-of-order delivery, a revocation published long after
a forged edit, rotation and publication in the same block, a later config trying
to drop a rule, missing config bodies, a reorg removing the incident or a forged
post, and a new publisher restoring currentRevision+1. This is required feed
acceptance, not implemented indexer behavior in the current contract PR.

## Manifest hydration

Decode only logs from the pinned deployment addresses and expected ABI/network.
Fetch the referenced immutable manifest, cap response bytes and processing time,
verify its SHA-256 and schema, and compare chain/community/post/author/revision
fields with the event. Apply current display policy, including rating and cover
withholding. Missing content remains pending/unavailable; it is not replaced by
unverified JSON from a community endpoint.

Treat manifests as untrusted input. Resolve `ipfs://` through configured gateways,
not arbitrary URLs into internal networks. Reject unsupported schemes, redirects
outside the configured policy, oversized bodies and executable markup. Preserve
content hashes and escaped display text. No private admission capability is
ever an aggregate metadata URL. A compatible IPFS resolver can replace Filebase
for retrieval without changing the on-chain reference.

The on-chain publisher is trusted for its admission assertion. Goldsky does not
prove the media passed a real provider check. Pirate may apply stricter aggregate
display policy without changing the community's records. Future prize funding
likewise requires its own eligibility policy, regardless of directory listing.

## Acceptance before a live feed

The separate [LearningRecords draft](learning-records.md) adds public assessment,
completion, eligibility and prospective policy-activation events for streak
boards. Discover its and OperatorPayments' addresses through directory config,
retaining address history. Keep board qualification separate from Pirate-funded
drawing eligibility. Local song boards use stable publication tuples, with
external registrations
only as policy-controlled cross-community grouping references. The proposed
Dance clock uses the first final owner decision's canonical block time; late
reviews do not take their upload period. Public history plus referenced
policies must be sufficient
to rebuild a board without a private API. Its two-independent-reducer acceptance
at an identical head/evaluation time is required later; a working post feed
does not establish that acceptance.

Replay from the deployment blocks into an empty read store and reproduce the
same state. Exercise duplicate delivery, missed ranges, out-of-order arrivals,
reorg rollback, expired namespace evidence without a new block event, listing
changes, config/publisher rotation and multiple post revisions. Verify manifest
tampering is withheld, unavailable content retries without corrupting state,
pagination is stable and one admitted song plays in its community after reload.

No Goldsky pipeline or subgraph is deployed by this slice. The interfaces are
not deployed addresses, and there is no honest working pipeline YAML until its
source dataset/version, start blocks, ABI and sink have been selected and tested.
