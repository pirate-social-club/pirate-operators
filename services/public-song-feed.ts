import type { PublicClient } from "viem";
import { canonical, CommunityError } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { songArtworkUrl } from "../packages/community/song-artwork.ts";
import { publicSongViews, type PublicReadPorts } from "./community-public.ts";
import { isRegistrationAnchorFallbackAllowed } from "./community-registration-block.ts";
import { PublicResultStore } from "./public-result-store.ts";

/** The chain could not be asked. Nothing was refused. */
export class ChainUnreachable extends Error {}
export const chainUnreachable = (error: unknown) =>
  error instanceof ChainUnreachable || isRegistrationAnchorFallbackAllowed(error);

/** One per process, shared by its requests and its scheduler tick. */
export const createPublicResults = (
  now: () => number = Date.now,
  wait?: (ms: number) => Promise<void>,
) =>
  new PublicResultStore({
    now,
    unreachable: chainUnreachable,
    places: { playback: 8 },
    ...(wait ? { wait } : {}),
  });

interface SongFeed {
  readonly config: CommunityConfig;
  readonly posts: Awaited<ReturnType<typeof publicSongViews>>;
  /** The song rows of the community's own database these posts came from. */
  readonly local: string;
}

/** The songs of the public feed. What the chain proved may be reused; the
 * community's own rows and covers are read on every call, and any change to a
 * row ends the reuse at once. The answer is the same for every reader. */
export async function publicSongFeed(input: {
  store: PublicResultStore;
  db: D1Database;
  communityId: string;
  configuration: () => Promise<CommunityConfig>;
  reads: PublicReadPorts;
  background: (refresh: Promise<unknown>) => void;
}) {
  const { store, db, communityId } = input,
    key = `songs:${communityId}`;
  const held = store.peek<SongFeed>(key);
  if (held && held.local !== (await localSongs(db, communityId))) store.drop(key);
  const feed = await store.read<SongFeed>(
    key,
    async (check) => {
      const config = await input.configuration();
      if (check.held && canonical(check.held.config) !== canonical(config)) check.discard();
      const receipts = receiptWitness(input.reads);
      try {
        // Reading the feed brings the rows up to the chain, so a new song
        // changes them once. A second pass then proves the final ones.
        for (let pass = 1; ; pass++) {
          const before = await localSongs(db, communityId),
            // Covers are the community's own data and are added on every call.
            posts = await publicSongViews(db, config, { ...receipts.reads, artwork: undefined }),
            local = await localSongs(db, communityId);
          if (local === before) return { config, posts, local };
          if (pass === 2) {
            check.incomplete();
            return { config, posts, local };
          }
        }
      } catch (error) {
        throw receipts.explain(error);
      }
    },
    input.background,
  );
  // A feed without pictures is still a feed.
  const covers = feed.posts.length
    ? await input.reads.artwork?.posts().catch(() => undefined)
    : undefined;
  return {
    config: feed.config,
    posts: feed.posts.map((post) =>
      covers?.has(post.manifest.postId)
        ? { ...post, artworkUrl: songArtworkUrl(post.manifest.postId) }
        : post,
    ),
  };
}

/** Everything the community's own database says about which songs are public. */
async function localSongs(db: D1Database, communityId: string) {
  const session = db.withSession("first-primary");
  const { results: rows } = await session
    .prepare(
      `SELECT post_id,revision,quarantined,manifest_sha256,transaction_hash,block_hash,
        json_extract(manifest_json,'$.schema') AS schema
       FROM public_post_revisions WHERE community_id=? ORDER BY post_id,revision`,
    )
    .bind(communityId)
    .all<{ schema: string }>();
  // Only this kind of post waits for the catalogue's acknowledgement.
  const { results: acknowledged } = rows.some((row) => row.schema === "pirate.community-post/4")
    ? await session
        .prepare(
          `SELECT s.post_id,o.reservation_id,o.intent_sha256 FROM publication_catalog_obligations o
           JOIN publication_jobs j ON j.job_id=o.job_id
           JOIN media_submissions s ON s.submission_id=j.submission_id
           WHERE o.state='complete' AND o.promotion_receipt_json IS NOT NULL AND j.phase='published'
           AND json_extract(o.intent_json,'$.communityId')=? ORDER BY s.post_id,o.reservation_id`,
        )
        .bind(communityId)
        .all()
    : { results: [] };
  return JSON.stringify([rows, acknowledged]);
}

/** The post index reports a receipt it could not read as missing provenance.
 * This remembers whether the chain was out of reach for that very read. */
function receiptWitness(reads: PublicReadPorts) {
  let lost: unknown;
  const client = new Proxy(reads.client, {
    get(target, name) {
      const value = Reflect.get(target, name);
      if (name !== "getTransactionReceipt") return value;
      return async (...args: Parameters<PublicClient["getTransactionReceipt"]>) => {
        try {
          return await target.getTransactionReceipt(...args);
        } catch (error) {
          if (chainUnreachable(error)) lost = error;
          throw error;
        }
      };
    },
  });
  return {
    reads: { ...reads, client },
    explain: (error: unknown) =>
      lost !== undefined &&
      error instanceof CommunityError &&
      error.code === "public_post_provenance_unavailable"
        ? new ChainUnreachable("public_post_receipt_unreachable", { cause: lost })
        : error,
  };
}
