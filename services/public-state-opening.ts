import { keccak256, type Hex, type PublicClient } from "viem";
import { insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { directoryAbi } from "../packages/community/directory-wire.ts";
import {
  checkPostsDeployment,
  postsAbi,
  together,
  type PostsProfile,
} from "../packages/community/post-chain.ts";
import type { Web2DirectoryProfile } from "../packages/community/web2-directory.ts";
import { validateWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import type { VideoHead } from "../packages/community-media/video-post.ts";
import {
  carryOver,
  CLIPS,
  fittingState,
  loadCheckedState,
  type CheckedState,
  type SavedBlock,
} from "./public-checked-state.ts";
import { openClips } from "./public-clips.ts";
import type { PublicResultStore } from "./public-result-store.ts";
import { openSongs } from "./public-song-feed.ts";

/** One event search covers this many blocks, as the song index has it, and an
 * entry whose block lies further back than all searches together is not used. */
const SEARCH_BLOCKS = 10_000n;
const SEARCHES = 8n;
/** The full check does not wait longer than this for the opening. */
const LIMIT_MS = 5_000;

interface OpeningInput {
  store: PublicResultStore;
  db: D1Database;
  bucket: R2Bucket;
  client: PublicClient;
  directory: Web2DirectoryProfile;
  posts: PostsProfile;
  origin: string;
  /** The same limit the full check puts on the chain's safe block. */
  maxSafeBlockAgeSeconds: bigint;
  /** For the age of blocks. */
  now?: () => number;
}

/** Fills an empty store after a restart from the last saved state, if the chain
 * says that nothing in it has changed since. Never throws. Without a clear
 * answer nothing is filled, and everybody waits for the full check, as before.
 *
 * What it fills counts as half used up, so the first request for it starts that
 * full check behind its answer. */
export async function openCheckedState(input: OpeningInput): Promise<"opened" | "nothing"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"nothing">((done) => {
    timer = setTimeout(() => done("nothing"), LIMIT_MS);
  });
  return input.store.opening(() =>
    Promise.race([
      open(input).catch(() => {
        console.error("public_checked_state_not_opened");
        return "nothing" as const;
      }),
      late,
    ]).finally(() => clearTimeout(timer)),
  );
}

async function open(input: OpeningInput) {
  const { store, db, bucket, directory, posts, origin } = input,
    installed = (value: CommunityConfig) => {
      const config = validateWeb2Configuration(value, directory);
      insist(
        config.app.origin === origin && config.postsContract === posts.address,
        "community_configuration_changed",
        503,
      );
    },
    state = await loadCheckedState(bucket, directory.communityId, installed);
  if (!state) return "nothing" as const;
  const forget = carryOver(store, state),
    { rows, local, songs, clips } = await fittingState(db, state),
    // Everything opened is as old as this moment, not as its saved proof.
    at = store.now(),
    unchanged = await changesSince(input, state);
  const views = songs.filter(({ view }) => unchanged(state.songs.block, view.manifest.postId)),
    fitting = new Map(clips.map((clip) => [clip.id, clip])),
    page = rows.map((record) => {
      const clip = fitting.get(record.id),
        video = record.videoPost?.postId,
        song = record.publicSong?.postId;
      if (!clip || !video || !song) return { record };
      // From the clip's own block: it may be older than that of the songs.
      if (!unchanged(clip.block, video, song)) {
        forget(clip.id);
        return { record };
      }
      const { title, published, block } = clip;
      return { record, proof: { title, published, block: head(block) } };
    });
  // No song left of several says nothing about the community having none.
  if (!views.length && state.songs.posts.length) return "nothing" as const;
  const config = state.configuration.value;
  openSongs(
    store,
    { config, block: head(state.configuration.block) },
    { posts: views.map(({ view }) => view), songs: local, block: head(state.songs.block) },
    at,
  );
  openClips(store, config, local, CLIPS, page, at);
  return "opened" as const;
}

const head = (block: SavedBlock): VideoHead => ({
  blockNumber: BigInt(block.number),
  blockHash: block.hash,
});

/** Asks the chain in two rounds what has changed since the blocks of a saved
 * state. Throws unless the configuration is unchanged and the songs' block is
 * still there. Returns whether these posts are unchanged since a given block. */
async function changesSince(input: OpeningInput, state: CheckedState) {
  const { client, directory, posts } = input,
    config = state.configuration.value,
    { communityId } = directory;
  const [chainId, latest, safe] = await together([
      client.getChainId(),
      client.getBlock({ blockTag: "latest" }),
      client.getBlock({ blockTag: "safe" }),
    ]),
    seconds = BigInt(Math.floor((input.now ?? Date.now)() / 1000)),
    young = (block: { timestamp: bigint }) =>
      seconds - block.timestamp <= input.maxSafeBlockAgeSeconds;
  insist(chainId === directory.chainId, "wrong_application_chain", 503);
  insist(
    young(latest) && young(safe) && seconds >= safe.timestamp,
    "community_authority_unavailable",
    503,
  );
  // One block back, as for every read of posts: not every node has the newest.
  const through = latest.number - 1n,
    reachable = (block: SavedBlock) =>
      BigInt(block.number) <= through &&
      through - BigInt(block.number) <= SEARCH_BLOCKS * SEARCHES,
    { configuration, songs } = state;
  insist(
    reachable(configuration.block) && reachable(songs.block),
    "public_checked_state_too_old",
    503,
  );
  const blocks = [configuration.block, songs.block, ...state.clips.map((clip) => clip.block)].filter(reachable),
    heights = [...new Set(blocks.map((block) => block.number))],
    lowest = [songs.block, ...state.clips.map((clip) => clip.block)]
      .filter(reachable)
      .map((block) => BigInt(block.number))
      .reduce((low, height) => (height < low ? height : low));
  const [newest, , code, hashes, published, configured] = await together([
    client.getBlock({ blockNumber: through }),
    checkPostsDeployment(client, posts, config, through),
    client.getCode({ address: directory.directory, blockNumber: through }),
    together(heights.map((height) => client.getBlock({ blockNumber: BigInt(height) }))),
    together(
      searches(lowest + 1n, through).map((range) =>
        client.getLogs({
          address: posts.address,
          event: postsAbi[3],
          args: { communityId },
          ...range,
        }),
      ),
    ),
    // Listing and verification have events of their own, which the full check
    // does not refuse a public page for either. Owner, publisher and address
    // change only together with a configuration.
    together(
      searches(BigInt(configuration.block.number) + 1n, through).map((range) =>
        client.getLogs({
          address: directory.directory,
          event: directoryAbi[1],
          args: { communityId },
          ...range,
        }),
      ),
    ),
  ]);
  // Both rounds must be about one chain, also when two nodes answered them.
  insist(newest.hash === latest.parentHash, "public_head_changed", 503);
  insist(code && keccak256(code) === directory.directoryCodeHash, "directory_code_changed", 503);
  insist(configured.flat().length === 0, "community_configuration_changed", 503);
  const hashOf = new Map(heights.map((height, index) => [height, hashes[index]!.hash])),
    intact = (block: SavedBlock) => hashOf.get(block.number) === block.hash;
  insist(intact(configuration.block) && intact(songs.block), "public_chain_reorganized", 503);
  const changed = new Map<Hex, bigint>();
  for (const { args, blockNumber } of published.flat()) {
    // An event that cannot be read may be about any of them.
    insist(args.postId && blockNumber !== null, "unsupported_post_event", 503);
    if ((changed.get(args.postId) ?? -1n) < blockNumber) changed.set(args.postId, blockNumber);
  }
  return (block: SavedBlock, ...postIds: string[]) =>
    intact(block) &&
    postIds.every((id) => (changed.get(id as Hex) ?? -1n) <= BigInt(block.number));
}

function searches(from: bigint, through: bigint) {
  const ranges: { fromBlock: bigint; toBlock: bigint }[] = [];
  for (let fromBlock = from; fromBlock <= through; fromBlock += SEARCH_BLOCKS) {
    const end = fromBlock + SEARCH_BLOCKS - 1n;
    ranges.push({ fromBlock, toBlock: end < through ? end : through });
  }
  return ranges;
}
