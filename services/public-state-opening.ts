import {
  BaseError,
  ContractFunctionRevertedError,
  keccak256,
  type Hex,
  type PublicClient,
} from "viem";
import { canonical, CommunityError, hashText, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  checkPostsDeployment,
  postsAbi,
  together,
  type PostsProfile,
} from "../packages/community/post-chain.ts";
import { directoryV3Abi, type Web2DirectoryProfile } from "../packages/community/web2-directory.ts";
import { validateWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import type { VideoHead } from "../packages/community-media/video-post.ts";
import {
  attachCheckedStateBucket,
  carryOver,
  CLIPS,
  fittingState,
  loadCheckedState,
  lookedSongs,
  type CheckedState,
  type SavedBlock,
} from "./public-checked-state.ts";
import { openClips } from "./public-clips.ts";
import { chainUnreachable } from "./public-chain-watch.ts";
import {
  allSongsRefused,
  isSongRefused,
  recordCommunitySongsRefusal,
  restoreSongRefusals,
} from "./public-result-local.ts";
import { PUBLIC_RESULT_OUTAGE_MAX_MS, type PublicResultStore } from "./public-result-store.ts";
import { newestIsYoung } from "./public-slow-chain.ts";
import { openSongs } from "./public-song-feed.ts";

/** The opening is given up after this long. The full check runs beside it. */
const LIMIT_MS = 5_000;
/** Round-1 chain reads must finish inside the opening deadline so a completely
 * silent connection can still open saved state before the 5 s limit expires. */
const ROUND1_LIMIT_MS = 3_500;

interface OpeningInput {
  store: PublicResultStore;
  db: D1Database;
  bucket: R2Bucket;
  client: PublicClient;
  directory: Web2DirectoryProfile;
  posts: PostsProfile;
  origin: string;
  /** The limit the full check puts on the chain's safe block. Here it holds for
   * the newest block, at which everything below is asked. */
  maxSafeBlockAgeSeconds: bigint;
  /** For the age of blocks. */
  now?: () => number;
  /** Whether an unreachable chain may open the saved state for outage reading. */
  allowOutage?: boolean;
}

/** Fills an empty store after a restart from the last saved state, if the chain
 * says that nothing in it has changed since. Never throws. Without a clear
 * answer nothing is filled, and everybody waits for the full check, as before.
 *
 * What it fills counts as half used up, so the first request for it starts that
 * full check behind its answer. */
export async function openCheckedState(input: OpeningInput): Promise<"opened" | "nothing"> {
  let timer: ReturnType<typeof setTimeout> | undefined,
    expired = false;
  const deadline = Date.now() + LIMIT_MS;
  const late = new Promise<"nothing">((done) => {
    timer = setTimeout(() => {
      expired = true;
      done("nothing");
    }, LIMIT_MS);
  });
  return input.store.opening(() =>
    Promise.race([
      open(input, input.store.now(), deadline, () => expired).catch(() => {
        console.error("public_checked_state_not_opened");
        return "nothing" as const;
      }),
      late,
    ]).finally(() => clearTimeout(timer)),
  );
}

/** Everything opened is as old as `at`, the start of the opening: older than any
 * check or refusal of this process. Once given up, it fills nothing any more. */
async function open(input: OpeningInput, at: number, deadline: number, expired: () => boolean) {
  const { store, db, bucket, directory, posts, origin } = input;
  attachCheckedStateBucket(store, directory.communityId, bucket);
  let corruptRefusal = false;
  const installed = (value: CommunityConfig) => {
      const config = validateWeb2Configuration(value, directory);
      insist(
        config.app.origin === origin && config.postsContract === posts.address,
        "community_configuration_changed",
        503,
      );
    },
    state = await loadCheckedState(bucket, directory.communityId, installed, () => {
      corruptRefusal = true;
    });
  if (corruptRefusal) {
    await recordCommunitySongsRefusal(store, directory.communityId, at, "saved_refusals_unreadable");
    return "nothing" as const;
  }
  if (!state?.looked || expired()) return "nothing" as const;
  if (state.refusedSongs?.length || state.allSongsRefusedAt !== undefined) {
    restoreSongRefusals(store, directory.communityId, state.refusedSongs ?? [], state.allSongsRefusedAt);
  }
  if (allSongsRefused(store, directory.communityId)) return "nothing" as const;
  // A node that lags could agree with a file from before the last revision.
  const { communityId, configurationRevision } = state.configuration.value,
    newer = await db
      .prepare("SELECT 1 FROM public_configurations WHERE community_id=? AND revision>? LIMIT 1")
      .bind(communityId, configurationRevision)
      .first();
  if (newer) return "nothing" as const;
  const forget = carryOver(store, state),
    { rows, local, songs, clips } = await fittingState(db, state),
    expected = new Map<string, Expected>();
  // The rows are the ones the saved proofs were made with.
  for (const row of (JSON.parse(local) as [SongRow[]])[0])
    if (row.revision >= (expected.get(row.post_id)?.revision ?? 0))
      expected.set(row.post_id, { revision: row.revision, sha256: row.manifest_sha256 });
  for (const { videoPost } of rows)
    if (videoPost) expected.set(videoPost.postId, { revision: 1, sha256: videoPost.manifest.sha256 });
  const shown = new Set(clips.map((clip) => clip.id)),
    asked = new Set([
      ...songs.map(({ view }) => view.manifest.postId),
      ...rows.flatMap(({ id, videoPost, publicSong }) =>
        shown.has(id) && videoPost && publicSong ? [videoPost.postId, publicSong.postId] : [],
      ),
    ]);
    let judge: Awaited<ReturnType<typeof changesSince>> | undefined;
    try {
      judge = await changesSince(input, state, expected, [...asked], deadline);
    } catch (error) {
      // Only open without live confirmation when the chain could not be reached
      // at all on the opening round, never on a refusal, reorg, lagging node,
      // or stale-block answer.
      if (
        input.allowOutage === false ||
        !(error instanceof ChainSilent) ||
        expired() ||
        !Number.isSafeInteger(state.savedAt) ||
        state.savedAt <= 0 ||
        at < state.savedAt ||
        at - state.savedAt > PUBLIC_RESULT_OUTAGE_MAX_MS
      )
        throw error;
    }
    const outageOpened = judge === undefined;
    const unchanged = (block: SavedBlock, ...postIds: string[]) =>
      outageOpened ? true : judge!(block, ...postIds) === "unchanged";
  const views = songs.filter(
      ({ view }) =>
        !isSongRefused(store, communityId, view.manifest.postId) &&
        unchanged(state.songs.block, view.manifest.postId),
    ),
    lookedSongSet = new Set(state.looked.songs),
    songsComplete =
      views.length > 0 &&
      views.length === state.songs.posts.filter(({ view }) => !isSongRefused(store, communityId, view.manifest.postId)).length &&
      lookedSongs(local).every((entry) => lookedSongSet.has(entry)),
    fitting = new Map(clips.map((clip) => [clip.id, clip])),
    savedClipIds = new Set(state.clips.map((clip) => clip.id)),
    lookedClipIds = new Set(state.looked.clips),
    page = rows.map((record) => {
      const clip = fitting.get(record.id),
        video = record.videoPost?.postId,
        song = record.publicSong?.postId;
      if (record.publicationConsent !== VIDEO_CONSENT || !video || !song || isSongRefused(store, communityId, song))
        return { record, refused: true as const };
      if (!clip)
        return !savedClipIds.has(record.id) && lookedClipIds.has(record.id)
          ? { record, refused: true as const }
          : { record };
      if (outageOpened) {
        if (at < clip.provedAt || at - clip.provedAt > PUBLIC_RESULT_OUTAGE_MAX_MS)
          return { record };
      } else {
        // By the clip's own block: it may be older than that of the songs.
        const verdict = judge!(clip.block, video, song);
        if (verdict !== "unchanged") {
          // A block this node does not have yet says nothing: check afresh, never hide.
          if (verdict === "changed") {
            forget(clip.id);
            return { record, refused: true as const };
          }
          return { record };
        }
      }
      const { title, artist, published, block, provedAt } = clip;
      return {
        record,
        proof: { title, ...(artist ? { artist } : {}), published, block: head(block) },
        provedAt,
      };
    }),
    clipsComplete = page.some(({ proof }) => proof) && page.every(({ proof, refused }) => proof || refused);
  // An empty or incomplete feed needs a real check.
  if (!views.length || (!songsComplete && !clipsComplete) || expired()) return "nothing" as const;
  const config = state.configuration.value;
  if (outageOpened) store.noteOutage();
  openSongs(
    store,
    { config, block: head(state.configuration.block) },
    songsComplete ? { posts: views.map(({ view }) => view), songs: local, block: head(state.songs.block) } : undefined,
    at,
    state.savedAt,
    outageOpened,
  );
  openClips(store, config, local, CLIPS, page, at, state.savedAt, outageOpened);
  return "opened" as const;
}

interface SongRow {
  readonly post_id: string;
  readonly revision: number;
  readonly manifest_sha256: string;
}
/** What the chain says of a post now if it is still the one that was proved. */
interface Expected {
  readonly revision: number;
  readonly sha256: string;
}

const head = (block: SavedBlock): VideoHead => ({
  blockNumber: BigInt(block.number),
  blockHash: block.hash,
});

/** Asks the chain in two rounds whether what a saved state proved is still so.
 * Throws unless the configuration is unchanged and the songs' block is still
 * there. Returns what is known of these posts and a given block.
 *
 * It reads state, not events: a node that lags behind could leave out events
 * in silence. Every publication, also one that hides a post, raises the
 * revision `getPost` returns, and the contract can neither delete nor block.
 * Owner, publisher, revoked publishers and address are in the configuration.
 * Listing, verification and name are not, and the full check refuses no public
 * page for them. What the community takes down itself is in its own database,
 * which every request reads.
 *
 * All state is asked for by the hash of one block, so a node without exactly
 * that block fails instead of answering for another. What no question can tell
 * is that the endpoint as a whole is behind. Then this is as old as the full
 * check would be, and no older than the same limit. */
class ChainSilent extends Error {}

async function changesSince(
  input: OpeningInput,
  state: CheckedState,
  expected: ReadonlyMap<string, Expected>,
  postIds: readonly string[],
  deadline: number,
) {
  const { client, directory, posts } = input,
    config = state.configuration.value,
    { communityId } = directory,
    { configuration, songs } = state;
  const round1Ms = Math.max(1, Math.min(ROUND1_LIMIT_MS, deadline - Date.now() - 500));
  let round1Timer: ReturnType<typeof setTimeout> | undefined;
  const round1Timeout = new Promise<never>((_, reject) => {
    round1Timer = setTimeout(() => reject(new ChainSilent("chain_silent")), round1Ms);
  });
  const bounded = <T>(work: Promise<T>): Promise<T> => Promise.race([work, round1Timeout]);
  const [chainIdResult, latestResult, safeResult] = await Promise.allSettled([
    bounded(client.getChainId()),
    bounded(client.getBlock({ blockTag: "latest" })),
    bounded(client.getBlock({ blockTag: "safe" })),
  ]).finally(() => clearTimeout(round1Timer));
  const seconds = BigInt(Math.floor((input.now ?? Date.now)() / 1000));
  // Individual replies take priority over silence so a wrong chain ID, stale
  // block, future safe block, or lagging node never opens saved state.
  if (chainIdResult.status === "fulfilled") {
    insist(chainIdResult.value === directory.chainId, "wrong_application_chain", 503);
  }
  if (latestResult.status === "fulfilled") {
    const latest = latestResult.value;
    insist(
      newestIsYoung(latest.timestamp, seconds, input.maxSafeBlockAgeSeconds),
      "community_authority_unavailable",
      503,
    );
    const through = latest.number - 1n;
    insist(
      BigInt(configuration.block.number) <= through && BigInt(songs.block.number) <= through,
      "public_checked_state_ahead",
      503,
    );
  }
  if (safeResult.status === "fulfilled") {
    insist(seconds >= safeResult.value.timestamp, "community_authority_unavailable", 503);
  }
  const failures = [chainIdResult, latestResult, safeResult].flatMap((result) =>
    result.status === "rejected" ? [result.reason as unknown] : [],
  );
  if (failures.length > 0) {
    const refusal = failures.find(
      (error) => error instanceof CommunityError || !chainUnreachable(error),
    );
    if (refusal !== undefined) throw refusal;
    throw new ChainSilent("chain_silent", { cause: failures[0] });
  }
  if (latestResult.status !== "fulfilled") throw new ChainSilent("chain_silent");
  const latest = latestResult.value;
  // One block back, as for every read of posts: not every node has the newest.
  const through = latest.number - 1n,
    at = { blockHash: latest.parentHash, requireCanonical: true } as const,
    known = (block: SavedBlock) => BigInt(block.number) <= through;
  const heights = [
    ...new Set(
      [configuration.block, songs.block, ...state.clips.map((clip) => clip.block)]
        .filter(known)
        .map((block) => block.number),
    ),
  ];
  const [newest, , code, hashes, community, current] = await together([
    client.getBlock({ blockNumber: through }),
    checkPostsDeployment(client, posts, config, through),
    client.getCode({ address: directory.directory, blockNumber: through }),
    together(heights.map((height) => client.getBlock({ blockNumber: BigInt(height) }))),
    client.readContract({
      address: directory.directory,
      abi: directoryV3Abi,
      functionName: "getCommunity",
      args: [communityId],
      ...at,
    }),
    together(
      postIds.map((postId) =>
        client
          .readContract({
            address: posts.address,
            abi: postsAbi,
            functionName: "getPost",
            args: [communityId, postId as Hex],
            ...at,
          })
          .catch((error: unknown) => {
            if (unknownPost(error)) return undefined;
            throw error;
          }),
      ),
    ),
  ]);
  insist(newest.hash === latest.parentHash, "public_head_changed", 503);
  insist(code && keccak256(code) === directory.directoryCodeHash, "directory_code_changed", 503);
  // Not the whole row: attaching a name changes other fields of it.
  insist(
    community.configurationRevision === BigInt(config.configurationRevision) &&
      community.configuration.sha256Digest === hashText(canonical(config)),
    "community_configuration_changed",
    503,
  );
  const hashOf = new Map(heights.map((height, index) => [height, hashes[index]!.hash])),
    intact = (block: SavedBlock) => hashOf.get(block.number) === block.hash;
  insist(intact(configuration.block) && intact(songs.block), "public_chain_reorganized", 503);
  const same = new Set(
    postIds.filter((id, index) => {
      const proved = expected.get(id),
        post = current[index];
      return (
        proved &&
        post &&
        post.revision === BigInt(proved.revision) &&
        post.manifestSha256 === proved.sha256
      );
    }),
  );
  return (block: SavedBlock, ...ids: string[]) =>
    !known(block)
      ? ("unknown" as const)
      : intact(block) && ids.every((id) => same.has(id))
        ? ("unchanged" as const)
        : ("changed" as const);
}

function unknownPost(error: unknown) {
  const reverted =
    error instanceof BaseError &&
    error.walk((cause) => cause instanceof ContractFunctionRevertedError);
  return reverted instanceof ContractFunctionRevertedError && reverted.data?.errorName === "UnknownPost";
}
