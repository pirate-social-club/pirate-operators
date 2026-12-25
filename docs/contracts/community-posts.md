# Community posts

`CommunityPostsV1` records the songs and videos that communities publish. A record names the community, the post, its author and its kind, and has the IPFS address and SHA-256 of a manifest, which is the file that describes the post. The contract holds no media. One contract serves all communities, and it asks the [community directory](community-directory.md) on every call.

This page says who may publish and what a manifest contains. The source is [`CommunityPostsV1.sol`](../../contracts/community/CommunityPostsV1.sol), and [`ICommunityPostsV1.sol`](../../contracts/interfaces/community/ICommunityPostsV1.sol) lists its functions and events. The [record of shared contracts](../self-hosting/shared-contracts.md) has the address in use.

## Publishing a revision

`publishRevision` stores a revision of a post and emits `PostRevisionPublished`. The contract accepts it only if all of this holds:

- The caller is the community's current publisher.
- `configurationRevision` is the community's current configuration revision.
- `expectedRevision` is the current revision of the post, or 0 for a new post. The stored revision is one higher.
- An existing post keeps its author and its kind.
- The post ID, the author ID and the digest are not zero, and the reference has [the accepted form](community-directory.md#configuration).

`getPost` returns the newest revision, and the events keep all of them. Nothing can be deleted. Whether the directory lists or has verified the community makes no difference.

The publisher is trusted. The contract cannot tell whether the author asked for a post, whether anybody checked the content, or whether the file exists. Whoever has the publisher's key can also put a new revision over any post of the community.

## Identities

| ID | What it is |
| --- | --- |
| `postId` | A random value for a song. For a video it is the SHA-256 of the canonical JSON of `schema` (`pirate.video-id/1`), `communityId` and `mediaId` |
| `authorId` | A random value that a member gets with the account. Only the database of the community knows which account it belongs to |
| Song key | `keccak256(abi.encode(chainId, postsContract, communityId, postId))`. Study, Karaoke, Dance and Rewards name a song by it. It is the same for every revision |

An author ID does not make its author anonymous. The content, its time and other public records can show who it is. The contract for Dance results, for example, records the member's wallet.

## Song manifest

A manifest is canonical JSON, with sorted keys and no spaces. `validatePost` in `packages/community/post-manifest.ts` accepts exactly the fields of each schema. An installed community writes `pirate.community-post/4`.

| Field | Content |
| --- | --- |
| `chainId`, `postsContract`, `communityId`, `postId`, `authorId`, `revision`, `configurationRevision` | The same as in the record on the chain |
| `kind` | `song`, which is `0` on the chain |
| `publishedAt` | Unix time in seconds, set by the service. The order of posts comes from the chain |
| `title`, `language`, `rating` | At most 200 characters; a language tag or `und`; `general` or `adult`. The owner declares them |
| `media` | `audio`, an MP3 of at most 25 MiB, and `lyrics`, a JSON file of at most 1 MiB. Each has `role`, `uri`, `sha256`, `byteLength` and `mediaType` |
| `admission` | The version and digest of the publishing policy, the decision `publish`, the rating, and the digest of the request to the service that checks songs. It also says that the owner declared the content and that no automatic review took place |
| `registration` | Always the status `absent` with the reason `deferred_for_launch`: the song has no registration on another network |
| `terms` | `revision` 1, and `allowsDerivatives`, which says whether videos may be posted to this song |
| `recognition` | The service that checked the song, and the IDs of that check |

The lyrics file has the schema `pirate.song-lyrics/1`. It holds the whole text and every line that is not empty. Each line has an ID of its own, also when its words are repeated.

Readers also accept `pirate.community-post/1` to `/3`, which belong to earlier publishing policies. A post is valid only with the schema that fits the policy in its own configuration revision.

### Cover and later changes

The manifest makes no claim about a cover: `coverDisplayed` is `false`. The site keeps the cover itself. The owner can add one JPEG, PNG or WebP image of at most 2 MiB until the song is submitted, and it cannot change afterwards. The site serves it at `/api/public/posts/<postId>/artwork` as long as it shows the song. It is not on IPFS, so another site does not have it.

A song has one revision on the chain. The owner can change its title and artist on the site, or withdraw it there. Those changes are in the site's database (`services/song-changes.ts`). The chain, the manifest and the files on IPFS stay as they are.

## Video manifest

A video has kind `1` on the chain and a manifest with schema `pirate.community-video/1`, of at most 16 KiB. Its fields are built by `videoManifest` in `packages/community-media/video-post.ts`. Revision 1 publishes the video:

| Field | Content |
| --- | --- |
| `chainId`, `postsContract`, `communityId`, `postId`, `authorId`, `configurationRevision`, `kind`, `revision` | The same as in the record on the chain |
| `visibility` | `public` |
| `video` | `uri`, `sha256`, `byteLength` of at most 32 MiB, and `mediaType`, which is `video/mp4` |
| `song` | `postId`, `manifestSha256`, `revision` and `audioSha256` of the song, and the part that is heard: `startSample` and `durationSamples` at a `sampleRate` of 48000 |
| `clip` | `song` for 3 to 15 seconds of a song, `routine` for 6 to 15 seconds of a new choreography, `performance` for 6 to 30 seconds of a dance |
| `referenceId` | The choreography. A `routine` always has one, a `performance` may have one, and for `song` it is `null` |

Revision 2 withdraws the video. Its manifest has the fields of the first row, now with revision 2, and `visibility` `hidden`, and nothing else. A withdrawn video cannot be shown again.

A withdrawal ends the display. It cannot take back copies that others hold, and the events on the chain remain.

## What a reader checks

The site finds its songs in the events of the contract, and its videos in its own records. It checks each of them on the chain: the transaction succeeded, its block is still part of the chain, and `getPost` returns the same revision. The manifest must have the SHA-256 from the event and exactly the fields of its schema, and its identity must be the one in the event. The site gives the result for a song at `/api/public/posts/<postId>/proof`.

Only the newest revision of a post counts. The site never falls back to an older one.

A song with schema `pirate.community-post/4` is shown only if the site's own database has the check that `recognition` names. A song that somebody else posted with the publisher's key therefore does not appear on the site, but the contract cannot stop other programs from showing it.

If the site cannot read or accept the manifest of one of its songs, the whole feed answers with an error until it can. It goes past such a song only if the file was in a storage bucket that is recorded as gone.

A video is withheld if its song has changed: another revision, manifest or audio file, a part outside the song, or `allowsDerivatives` being `false`.

## Posts of a revoked publisher

A configuration can [revoke an earlier publisher](community-directory.md#revoking-a-publisher) from a certain block on. The event of a post does not name its publisher. A reader finds the publisher in the configuration revision that the event names.

Every post event of a revoked publisher in this community is quarantined if its block is `fromBlock` or later. That includes posts made before the revocation was written, and good posts among the bad ones. `"0"` covers everything that the publisher ever posted. If the newest revision of a post is quarantined, the post is withheld.

The contract knows nothing of this, and a reader that ignores the list shows the posts. Other communities with the same publisher are not affected, and results and prizes that were already given stay.

A new publisher could repair such a post with a next revision under the same post ID, author and kind. No program here does that, and an installed community accepts no new publisher yet. The guide says what to do [if somebody else may have the publisher's key](../BARE-SERVER-GUIDE.md#if-somebody-else-may-have-the-publishers-key).
