import type { PublicClient } from "viem";
import { canonical, CommunityError, hashJson, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { PublicSongView } from "../packages/community/application-api.ts";
import { awaitingCatalog } from "../packages/community/confirmed-post.ts";
import { songArtworkUrl } from "../packages/community/song-artwork.ts";
import {
  fetchPublicIpfs,
  readBoundedStream,
  type IpfsTransport,
  type PublicIpfsCache,
} from "../packages/community/ipfs.ts";
import {
  validateLyrics,
  type LyricManifest,
} from "../packages/community/lyric-manifest.ts";
import {
  pendingSongs,
  syncPublicPosts,
  indexedPublicPosts,
} from "../packages/community/post-index.ts";
import { proofsAtOnce } from "../packages/community/chain.ts";
import { together, type PostsProfile } from "../packages/community/post-chain.ts";
import type { VideoHead } from "../packages/community-media/video-post.ts";
import { studySourceLines } from "../packages/study/public-source.ts";
import { songChangeKey, songChanges } from "./song-changes.ts";
import { songPosts } from "./song-posts.ts";
import { decodeRefusal } from "./public-chain-watch.ts";
import {
  isRegistrationAnchorFallbackAllowed,
  postsIndexProfile,
} from "./community-registration-block.ts";
import {
  bucketOfPublicIpfsCache,
  fetchCachedPublicIpfs,
  publicIpfsCacheKey,
  VERIFIED_R2_TTL_MS,
  verifyPublicIpfsBytes,
  watchVerifiedR2Stream,
} from "./public-ipfs-cache.ts";

interface VerifiedR2Audio {
  readonly etag: string;
  readonly version?: string;
  readonly uri: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly verifiedAt: number;
}
const verifiedR2Audio = new WeakMap<R2Bucket, Map<string, VerifiedR2Audio>>();
const VERIFIED_R2_AUDIO_LIMIT = 512;

function bucketVerifiedAudio(bucket: R2Bucket) {
  let map = verifiedR2Audio.get(bucket);
  if (!map) {
    map = new Map();
    verifiedR2Audio.set(bucket, map);
  }
  return map;
}

function rememberVerifiedR2Audio(bucket: R2Bucket, key: string, entry: VerifiedR2Audio) {
  const map = bucketVerifiedAudio(bucket);
  map.delete(key);
  map.set(key, entry);
  while (map.size > VERIFIED_R2_AUDIO_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Ends a warm local R2 verification entry immediately when a file is dropped from disk. */
export function forgetVerifiedR2Audio(bucket: R2Bucket, key: string) {
  verifiedR2Audio.get(bucket)?.delete(key);
}

function etagMatches(header: string | null, etag: string) {
  if (!header) return false;
  return header
    .split(",")
    .map((value) => value.trim().replace(/^W\//, ""))
    .some((value) => value === "*" || value === etag);
}

export interface PublicReadPorts {
  client: PublicClient;
  profile: PostsProfile;
  /** Authenticated block where this community registered revision 1. Only
   * queried when chain_scan_state has no persisted cursor yet. */
  registrationBlock?: () => Promise<bigint | undefined>;
  transport?: IpfsTransport;
  contentCache?: PublicIpfsCache;
  now?: () => number;
  /** Keeps work alive after the answer, as waitUntil does. */
  background?: (work: Promise<unknown>) => void;
  configurationHistory?: () => Promise<readonly CommunityConfig[]>;
  /** The Directory block this request's configuration was read at. */
  configurationBlock?: () => Promise<VideoHead | undefined>;
  /** True when the configuration came from a provisional `latest` read before `safe`. */
  configurationProvisional?: () => Promise<boolean>;
  /** The .eth page that the grant in this request's configuration read names for sharing. */
  shareOrigin?: () => Promise<string | undefined>;
  manifestAvailable?: (hash: import("viem").Hex) => Promise<boolean>;
  /** The covers this community keeps for its songs. */
  artwork?: {
    posts(): Promise<ReadonlySet<string>>;
    read(
      communityId: string,
      postId: string,
    ): Promise<
      { bytes: Uint8Array<ArrayBuffer>; contentType: string; digest: string } | undefined
    >;
  };
}
/** Brings the saved index of published posts up to the confirmed chain. */
export async function syncPublicSongs(
  db: D1Database,
  config: CommunityConfig,
  ports: PublicReadPorts,
) {
  const history = [
    ...(ports.configurationHistory
      ? await ports.configurationHistory()
      : [config]),
  ];
  const sync = async () => {
    let indexProfile = ports.profile;
    if (ports.registrationBlock) {
      // Matches packages/community/post-index.ts scanKey ([6343, profile.address]).
      const existingCursor = await db
        .prepare(
          "SELECT next_block FROM chain_scan_state WHERE chain_id=? AND contract_address=?",
        )
        .bind(6343, ports.profile.address)
        .first<{ next_block: string }>();
      if (!existingCursor) {
        let anchor: bigint | undefined;
        try {
          anchor = await ports.registrationBlock();
        } catch (error) {
          // Protocol, integrity, and unclassified errors fail closed; only
          // positively identified availability or scan-budget failures fall back
          // to scanning from the unclamped Posts deployment block.
          if (!isRegistrationAnchorFallbackAllowed(error)) throw error;
        }
        indexProfile = postsIndexProfile(ports.profile, anchor);
      }
    }
    return syncPublicPosts(
      db,
      ports.client,
      indexProfile,
      history,
      config,
      ports.transport,
    ).catch(decodeRefusal("invalid_post_manifest"));
  };
  let scan = await sync();
  // No saved place was still on the chain: read again from the registration.
  if (scan.restarted) scan = await sync();
  insist(scan.caughtUp, "public_index_catching_up", 503);
  return { history, head: scan.head };
}
/** Which songs a caller takes. `posted` adds a song that is on the chain while its
 * catalogue entry is still open: people can see and hear it, and nothing is built
 * on it yet. It leaves again when its job was ended or the community's
 * configuration has moved on. An entry that is refused for good does neither:
 * docs/deferred/early-listing-limits.md. */
type SongScope = "published" | "posted";
/** The proved songs this site shows. A withdrawn song is not one of them. */
export async function publicSongs(
  ...[db, config, ...rest]: Parameters<typeof publishedSongs>
) {
  const records = await publishedSongs(db, config, ...rest);
  if (!records.length) return records;
  const changes = await songChanges(db, config.communityId);
  return records.filter(({ post }) => !changes.get(post.postId)?.withdrawnAt);
}
/** The same songs by title, for a reader that needs none of their files. */
export async function publicSongTitles(
  ...[db, config, ports, songs]: Parameters<typeof publishedSongs>
) {
  const records = await publicSongs(db, config, ports, songs),
    changes = records.length ? await songChanges(db, config.communityId) : undefined;
  return records.map(({ post }) => ({
    postId: post.postId,
    title: changes?.get(post.postId)?.title ?? post.title,
  }));
}
/** Every proved song, withdrawn ones too: for work that started before. */
export async function publishedSongs(
  db: D1Database,
  config: CommunityConfig,
  ports: PublicReadPorts,
  postId?: Parameters<typeof publicSongsAt>[3],
  snapshot?: VideoHead,
  scope: SongScope = "published",
) {
  return (await publicSongsAt(db, config, ports, postId, snapshot, false, scope)).records;
}
/** This height with its hash: the one the song index has just saved, or the
 * chain's when another check moved the index on. Missing it fails no answer. */
async function pinnedBlock(
  db: D1Database,
  { client, profile }: PublicReadPorts,
  blockNumber: bigint,
): Promise<VideoHead | undefined> {
  try {
    const row = await db
        .prepare(
          "SELECT checkpoint_hash FROM chain_scan_state WHERE chain_id=? AND contract_address=? AND next_block=?",
        )
        .bind(6343, profile.address, (blockNumber + 1n).toString())
        .first<{ checkpoint_hash: VideoHead["blockHash"] | null }>(),
      blockHash = row?.checkpoint_hash ?? (await client.getBlock({ blockNumber })).hash;
    return blockHash ? { blockNumber, blockHash } : undefined;
  } catch {
    return undefined;
  }
}
/** Whether this song's catalogue entry is still open in D1. Checked before
 * scanning the chain so waiting Study/media polls cost zero chain calls. */
async function songAwaitingCatalog(
  db: D1Database,
  communityId: string,
  configurationRevision: number,
  postId: string,
) {
  try {
    const row = await db
      .withSession("first-primary")
      .prepare(
        `SELECT 1 AS found FROM publication_catalog_obligations o
         JOIN publication_jobs j ON j.job_id=o.job_id
         JOIN media_submissions s ON s.submission_id=j.submission_id
         WHERE s.post_id=? AND json_extract(o.intent_json,'$.communityId')=?
         AND json_extract(o.intent_json,'$.configurationRevision')=?
         AND ${awaitingCatalog("j", "o")}
         AND NOT EXISTS(SELECT 1 FROM karaoke_state c
           WHERE c.key=${songChangeKey("?", "s.post_id")}
           AND json_extract(c.value,'$.withdrawnAt') IS NOT NULL)
         LIMIT 1`,
      )
      .bind(postId, communityId, configurationRevision, communityId)
      .first<{ found: number }>();
    return Boolean(row?.found);
  } catch (error) {
    if (error instanceof Error && /no such table/i.test(error.message))
      return false;
    throw error;
  }
}
/** The songs, and with `pin` the block they were proved at. */
async function publicSongsAt(
  db: D1Database,
  config: CommunityConfig,
  ports: PublicReadPorts,
  postId?: string | ((head: bigint) => Promise<readonly string[]>),
  snapshot?: VideoHead,
  pin = false,
  scope: SongScope = "published",
) {
  if (!snapshot && typeof postId === "string" && scope === "published") {
    insist(
      !(await songAwaitingCatalog(
        db,
        config.communityId,
        config.configurationRevision,
        postId,
      )),
      "catalog_pending",
      503,
    );
  }
  // The cursor can be ahead of the video snapshot. Never substitute its
  // newer Song revision for the one visible at the requested height.
  const { history, head: indexedThrough } = await syncPublicSongs(db, config, ports);
  const head = snapshot?.blockNumber ?? indexedThrough;
  if (snapshot) {
    insist(
      head >= ports.profile.deploymentBlock && head <= indexedThrough,
      "posts_not_confirmed",
      503,
    );
  }
  const indexed = (id?: string) =>
    indexedPublicPosts(db, ports.client, ports.profile, history, config, head, id).catch(
      decodeRefusal("invalid_post_manifest"),
    );
  // One lookup for each song. A list in post-index.ts would change the bytes of
  // a hosted Worker, which managed-configuration-delivery.ts pins.
  const chosen = async (ids: readonly string[]) => {
    const found: Awaited<ReturnType<typeof indexed>> = [],
      atOnce = proofsAtOnce(ports.client, 16);
    for (let at = 0; at < ids.length; at += atOnce)
      found.push(...(await together(ids.slice(at, at + atOnce).map((id) => indexed(id)))).flat());
    return found;
  };
  const only = typeof postId === "function" ? await postId(head) : postId;
  const sameSnapshot = async () => {
    if (!snapshot) return;
    const block = await ports.client.getBlock({ blockNumber: head });
    insist(block.hash === snapshot.blockHash, "video_head_changed", 503);
  };
  // Before the songs are read: if the chain reorganizes in between, this hash
  // is the one that no longer exists, and nothing proved here is used later.
  const block = pin ? await pinnedBlock(db, ports, head) : undefined;
  // Asked together. A replaced block is still the first reason to refuse.
  const [, records] = await together([
    sameSnapshot(),
    typeof only === "object" ? chosen(only) : indexed(only),
  ]);
  const visible:typeof records=[];
  // Shown while their catalogue entry is still open. Nothing is built on them.
  const waiting=new Set<string>();
  const v4Records=records.filter((record)=>record.post.schema==="pirate.community-post/4");
  const v4Acks=new Map<string,{state:string}|null>();
  if(v4Records.length>0) {
    const session=db.withSession("first-primary");
    const ackSql=`SELECT o.state FROM publication_catalog_obligations o
        JOIN publication_jobs j ON j.job_id=o.job_id JOIN media_submissions s ON s.submission_id=j.submission_id
        WHERE o.reservation_id=? AND o.intent_sha256=? AND s.post_id=? AND json_extract(o.intent_json,'$.communityId')=?
        AND ((o.state='complete' AND o.promotion_receipt_json IS NOT NULL AND j.phase='published')
          OR (?='posted' AND json_extract(o.intent_json,'$.configurationRevision')=? AND ${awaitingCatalog("j","o")}))`;
    const batched=await session.batch<{state:string}>(
      v4Records.map((record)=>{
        const r=record.post.recognition!;
        return session.prepare(ackSql).bind(
          r.reservationId,r.intentSha256,record.post.postId,record.post.communityId,scope,config.configurationRevision,
        );
      }),
    );
    v4Records.forEach((record,index)=>{
      v4Acks.set(record.post.postId,batched[index]?.results[0]??null);
    });
  }
  for(const record of records) {
    if(record.post.schema==="pirate.community-post/4") {
      const r=record.post.recognition;
      const ack=v4Acks.get(record.post.postId)??null;
      if(!ack) {
        // A song by its link: gone once its job was ended, because no later answer
        // can find it. Anything else may still be finished.
        if(typeof postId==="string") insist(scope==="posted" && await db.withSession("first-primary").prepare(`SELECT 1 AS found FROM publication_catalog_obligations o
          JOIN publication_jobs j ON j.job_id=o.job_id JOIN media_submissions s ON s.submission_id=j.submission_id
          WHERE o.reservation_id=? AND o.intent_sha256=? AND s.post_id=? AND j.phase='failed'`)
          .bind(r!.reservationId,r!.intentSha256,record.post.postId).first(),"catalog_pending",503);
        continue;
      }
      if(ack.state!=="complete") waiting.add(record.post.postId);
    }
    visible.push(record);
  }
  await sameSnapshot();
  return { records: visible, block, waiting };
}
type PublicPost = Awaited<ReturnType<typeof publicSongs>>[number]["post"];
/** A published post's pinned lyric manifest, bound to that exact post. */
export async function publicLyricManifest(
  post: PublicPost,
  transport?: IpfsTransport,
  cache?: PublicIpfsCache,
): Promise<LyricManifest | undefined> {
  const lyric = post.media.find((m) => m.role === "lyrics");
  if (!lyric) return undefined;
  const { bytes } = await fetchPublicIpfs(
      lyric.uri,
      lyric.sha256,
      lyric.byteLength,
      transport,
      cache,
    ),
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    manifest = validateLyrics(JSON.parse(decoded));
  insist(
    decoded === canonical(manifest) &&
      hashJson(manifest) === lyric.sha256 &&
      manifest.communityId === post.communityId &&
      manifest.postsContract === post.postsContract &&
      manifest.postId === post.postId &&
      manifest.chainId === post.chainId,
    "public_lyrics_binding_changed",
    503,
  );
  return manifest;
}
/** How long a whole list waits for its lyrics, whatever its length. */
const LYRICS_WAIT_MS = 5_000;
/** Lyrics files asked for at a time, over all lists of this process. */
const LYRICS_AT_ONCE = 16;
/** A list that has been silent this long was ended by the runtime, which runs
 * no cleanup then. Its files are no longer under way. */
const LIST_LOST_MS = 3_000;

interface LyricsList {
  alive: number;
  readonly underWay: Set<string>;
  /** It goes on after its answer. One list at a time does. */
  behind: boolean;
}
const lyricsLists = new Set<LyricsList>();
const otherLists = (own: LyricsList) => {
  for (const list of lyricsLists) {
    const silent = Date.now() - list.alive;
    // Below zero the clock was set back. A living list is back at its next beat.
    if (silent < 0 || silent > LIST_LOST_MS) lyricsLists.delete(list);
  }
  own.alive = Date.now();
  lyricsLists.add(own);
  return [...lyricsLists].filter((list) => list !== own);
};

/** The lyrics of these songs, in their order. One that cannot be read, or is
 * not there in time, is left out until the next check. With `background` the
 * reading goes on behind the answer, so that check finds the copy. */
export async function readableLyrics(
  posts: readonly PublicPost[],
  ports: PublicReadPorts,
) {
  const lyrics = new Array<LyricManifest | undefined>(posts.length).fill(undefined),
    send = ports.transport ?? ((request: Request) => fetch(request)),
    refused = new Set<string>();
  let late = false,
    timer: ReturnType<typeof setTimeout> | undefined;
  const read = async (index: number, transport: IpfsTransport) => {
    try {
      lyrics[index] = await publicLyricManifest(posts[index]!, transport, ports.contentCache);
      return true;
    } catch {
      return false; // Only this song is shown without them.
    }
  };
  const copiesOnly: IpfsTransport = async () => {
    throw new CommunityError("public_copy_missing", 503);
  };
  /** A gateway that has refused is over its limit: not again in this check. */
  const gateways: IpfsTransport = async (request) => {
    const { origin } = new URL(request.url);
    insist(!refused.has(origin), "public_gateway_refused", 503);
    const response = await send(request);
    if (response.status === 429) refused.add(origin);
    return response;
  };
  const readAll = async () => {
    // Copies first, so files that do not answer never keep these from a turn.
    const found = await Promise.all(posts.map((_, index) => read(index, copiesOnly))),
      missing = found.flatMap((there, index) => (there ? [] : [index]));
    if (!missing.length) return;
    const own: LyricsList = { alive: Date.now(), underWay: new Set(), behind: false },
      beat = setInterval(() => otherLists(own), 1_000);
    // It only says the list is alive, and must not keep a Node process so.
    (beat as { unref?: () => void }).unref?.();
    const goesOn = () =>
      !late || (own.behind ||= !!ports.background && !otherLists(own).some((list) => list.behind));
    const hasRoom = (file: string) => {
      const lists = [own, ...otherLists(own)];
      return (
        lists.reduce((sum, list) => sum + list.underWay.size, 0) < LYRICS_AT_ONCE &&
        !lists.some((list) => list.underWay.has(file))
      );
    };
    const inTurn = async () => {
      for (let index = missing.shift(); index !== undefined; index = missing.shift()) {
        const file = posts[index]!.postId;
        while (goesOn() && !hasRoom(file)) await new Promise((done) => setTimeout(done, 100));
        if (!goesOn()) return;
        own.underWay.add(file);
        await read(index, gateways);
        own.underWay.delete(file);
      }
    };
    try {
      await Promise.all(Array.from({ length: LYRICS_AT_ONCE }, inTurn));
    } finally {
      clearInterval(beat);
      lyricsLists.delete(own);
    }
  };
  const reading = readAll();
  ports.background?.(reading);
  await Promise.race([
    reading,
    new Promise<void>((done) => {
      timer = setTimeout(() => { late = true; done(); }, LYRICS_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  // A copy: a file that comes later must not change an answer already given.
  return [...lyrics];
}
export async function publicSongViews(
  db: D1Database,
  config: CommunityConfig,
  ports: PublicReadPorts,
  scope: SongScope = "published",
) {
  return (await publicSongViewsAt(db, config, ports, false, scope)).views;
}
/** The songs as the feed shows them, and with `pin` the block they were proved at. */
export async function publicSongViewsAt(
  db: D1Database,
  config: CommunityConfig,
  ports: PublicReadPorts,
  pin = false,
  scope: SongScope = "published",
  postId?: Parameters<typeof publicSongsAt>[3],
) {
  const { records: published, block, waiting } = await publicSongsAt(db, config, ports, postId, undefined, pin, scope),
    changes = published.length ? await songChanges(db, config.communityId) : undefined,
    records = published.filter(({ post }) => !changes?.get(post.postId)?.withdrawnAt),
    views: PublicSongView[] = [];
  // A feed without pictures is still a feed.
  const artwork = records.length
    ? await ports.artwork?.posts().catch(() => undefined)
    : undefined;
  const lyrics = await readableLyrics(records.map(({ post }) => post), ports);
  for (const [index, { post, transactionHash }] of records.entries()) {
    const lyricsText = lyrics[index]?.sourceText,
      artist = changes?.get(post.postId)?.artist,
      hasLyrics = post.media.some((media) => media.role === "lyrics"),
      canStudy = !hasLyrics
        ? false
        : lyrics[index]
          ? studySourceLines(lyrics[index]).lines.length >= 4
          : undefined;
    views.push({
      manifest: {
        schema: post.schema,
        postId: post.postId,
        authorId: post.authorId,
        title: changes?.get(post.postId)?.title ?? post.title,
        language: post.language,
        rating: post.rating,
        ...(post.publishedAt ? { publishedAt: post.publishedAt } : {}),
        ...(post.schema === "pirate.community-post/2" ||
        post.schema === "pirate.community-post/3" || post.schema === "pirate.community-post/4"
          ? {
              declarationSource: post.admission.declarationSource,
              automatedContent: post.admission.automatedContent,
            }
          : {}),
      },
      audioUrl: `/api/public/posts/${post.postId}/audio`,
      ...(artwork?.has(post.postId)
        ? { artworkUrl: songArtworkUrl(post.postId) }
        : {}),
      ...(artist ? { artist } : {}),
      postUrl: `/#song-${post.postId}`,
      transactionHash,
      ...(lyricsText !== undefined ? { lyricsText } : {}),
      practice: {
        chainId: post.chainId,
        postsContract: post.postsContract,
        ...(canStudy === false ? { study: false as const } : {}),
        ...(!waiting.has(post.postId) && canStudy && lyrics[index]
          ? { lyricRevision: lyrics[index].revision }
          : {}),
      },
    });
  }
  return { views, block, published: records.filter(({ post }) => !waiting.has(post.postId)) };
}
/** The songs behind this one, newest first and not yet proved: from the
 * community's own index, so asking whether there are any waits for no chain. */
export async function olderSongIds(
  db: D1Database,
  communityId: string,
  after: string,
  limit: number,
) {
  const latest = `latest AS (SELECT r.post_id,r.quarantined,CAST(r.block_number AS INTEGER) AS block,r.log_index
    FROM public_post_revisions r WHERE r.community_id=?1 AND r.revision=(SELECT MAX(p.revision)
      FROM public_post_revisions p WHERE p.community_id=?1 AND p.post_id=r.post_id))`;
  const { results } = await db
    .prepare(
      `WITH ${latest} SELECT s.post_id FROM latest s JOIN latest c ON c.post_id=?2
       WHERE s.quarantined=0 AND (s.block<c.block OR (s.block=c.block AND s.log_index<c.log_index))
       AND NOT EXISTS(SELECT 1 FROM karaoke_state k WHERE k.key=${songChangeKey("?1", "s.post_id")}
         AND json_extract(k.value,'$.withdrawnAt') IS NOT NULL)
       ORDER BY s.block DESC,s.log_index DESC LIMIT ?3`,
    )
    .bind(communityId, after, limit)
    .all<{ post_id: string }>();
  return results.map((row) => row.post_id);
}
/** One page of them. `next` is where the page after it starts, if there is one.
 * A song that may not be shown yet is left out when it is proved, so a page can
 * be short and still have a next one. */
export async function olderSongPage(
  db: D1Database,
  communityId: string,
  after: string,
  limit: number,
) {
  // While the index is read anew the mark can be missing. That is not the end.
  insist(
    await db.prepare("SELECT 1 FROM public_post_revisions WHERE community_id=? AND post_id=? LIMIT 1")
      .bind(communityId, after).first(),
    "public_index_catching_up",
    503,
  );
  const ids = await olderSongIds(db, communityId, after, limit + 1),
    page = ids.slice(0, limit);
  return { page, next: ids.length > limit ? page.at(-1)! : null };
}
/** Where a list of the newest songs ends, if songs stand behind it. It is asked
 * of the index and not of the list, because a list leaves out what it may not
 * show, and could be empty. The number is the limit in post-index.ts. */
export async function newestSongsEnd(db: D1Database, communityId: string) {
  const row = await db
    .prepare(
      `SELECT r.post_id FROM public_post_revisions r WHERE r.community_id=?1 AND r.revision=(SELECT MAX(p.revision)
         FROM public_post_revisions p WHERE p.community_id=?1 AND p.post_id=r.post_id)
       ORDER BY CAST(r.block_number AS INTEGER) DESC,r.log_index DESC LIMIT 1 OFFSET 99`,
    )
    .bind(communityId)
    .first<{ post_id: string }>();
  return row && (await olderSongIds(db, communityId, row.post_id, 1)).length ? row.post_id : null;
}
/** For the readers above: the songs with these keys, however old. They are
 * looked up once the index is up to date, so a song just posted is found too. */
export const songsByKey =
  (db: D1Database, config: CommunityConfig, songKeys: readonly string[]) =>
  async () => [...(await songPosts(db, config, songKeys)).values()];
/** Every song of one author at this height, newest first, not yet proved. */
async function indexedAuthorPosts(
  db: D1Database,
  communityId: string,
  authorId: string,
  head: bigint,
) {
  const { results } = await db
    .prepare(
      `SELECT r.post_id,r.transaction_hash FROM public_post_revisions r WHERE r.community_id=? AND r.author_id=? AND r.quarantined=0 AND CAST(r.block_number AS INTEGER)<=CAST(? AS INTEGER) AND r.revision=(SELECT MAX(p.revision) FROM public_post_revisions p WHERE p.community_id=r.community_id AND p.post_id=r.post_id AND CAST(p.block_number AS INTEGER)<=CAST(? AS INTEGER)) ORDER BY CAST(r.block_number AS INTEGER) DESC,r.log_index DESC`,
    )
    .bind(communityId, authorId, head.toString(), head.toString())
    .all<{ post_id: string; transaction_hash: string }>();
  return results.map((row) => ({
    postId: row.post_id,
    transactionHash: row.transaction_hash,
  }));
}
/** One author's songs, however old. `page` gets all of them that are shown here,
 * newest first, and picks the ones to prove. */
export async function publicAuthorSongs(
  db: D1Database,
  config: CommunityConfig,
  ports: PublicReadPorts,
  authorId: string,
  page: (
    songs: Awaited<ReturnType<typeof indexedAuthorPosts>>,
  ) => Promise<readonly string[]>,
) {
  const { views } = await publicSongViewsAt(db, config, ports, false, "posted", async (head) => {
    const songs = await indexedAuthorPosts(db, config.communityId, authorId, head),
      changes = await songChanges(db, config.communityId);
    return page(songs.filter((song) => !changes.get(song.postId)?.withdrawnAt));
  });
  return views;
}
export async function publicSongResource(
  request: Request,
  db: D1Database,
  config: CommunityConfig,
  ports: PublicReadPorts,
  provedAudio?: {
    readonly config?: CommunityConfig;
    readonly record: Awaited<ReturnType<typeof publicSongs>>[number];
    readonly revalidate: () => Promise<void>;
    readonly drop?: () => void;
    readonly verifyFresh?: () => Promise<{
      readonly config: CommunityConfig;
      readonly record: Awaited<ReturnType<typeof publicSongs>>[number];
      readonly revalidate: () => Promise<void>;
      readonly drop?: () => void;
    }>;
  },
) {
  const url = new URL(request.url),
    match = /^\/api\/public\/posts\/(0x[0-9a-f]{64})(?:\/(audio|proof|artwork))?$/.exec(
      url.pathname,
    );
  if (!match) return null;
  insist(
    (request.method === "GET" || request.method === "HEAD") && !url.search,
    "method_not_allowed",
    405,
  );
  // One song as the feed shows it. The feed lists only the newest, and a link
  // to an older one must still find it.
  if (!match[2]) {
    const { views } = await publicSongViewsAt(db, config, ports, false, "posted", match[1]);
    insist(views.length === 1, "public_song_not_found", 404);
    return Response.json(views[0], {
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "access-control-allow-origin": "*",
      },
    });
  }
  let record: Awaited<ReturnType<typeof publicSongs>>[number];
  if (provedAudio) {
    record = provedAudio.record;
  } else {
    const records = await publicSongs(db, config, ports, match[1], undefined, "posted");
    insist(records.length === 1, "public_song_not_found", 404);
    record = records[0]!;
  }
  const headers = new Headers({
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*",
    });
  if (match[2] === "proof") {
    await provedAudio?.revalidate();
    return Response.json(
      { schema: "pirate.community-publication-proof/1", ...record },
      { headers },
    );
  }
  if (match[2] === "artwork") {
    const artwork = await ports.artwork?.read(
      record.post.communityId,
      record.post.postId,
    );
    await provedAudio?.revalidate();
    insist(artwork, "artwork_not_found", 404);
    const etag = `"${artwork.digest}"`;
    headers.set("content-type", artwork.contentType);
    headers.set("content-security-policy", "default-src 'none'; sandbox");
    headers.set("etag", etag);
    if (etagMatches(request.headers.get("if-none-match"), etag)) {
      headers.delete("content-type");
      return new Response(null, { status: 304, headers });
    }
    headers.set("content-length", String(artwork.bytes.length));
    return new Response(request.method === "HEAD" ? null : artwork.bytes, {
      headers,
    });
  }
  const audio = record.post.media.find((m) => m.role === "audio")!;
  const audioEtag = `"${audio.sha256}"`;
  headers.set("content-type", "audio/mpeg");
  headers.set("accept-ranges", "bytes");
  headers.set("etag", audioEtag);
  if (etagMatches(request.headers.get("if-none-match"), audioEtag)) {
    await provedAudio?.revalidate();
    headers.delete("content-type");
    return new Response(null, { status: 304, headers });
  }
  const condition = request.headers.get("if-range");
  // A range of another version is answered with the whole of this one.
  const range =
    condition && condition !== audioEtag ? null : request.headers.get("range");
  let start = 0;
  let end = audio.byteLength - 1;
  let partial = false;
  if (range) {
    const parts = /^bytes=(\d*)-(\d*)$/.exec(range);
    const invalidRange = async () => {
      await provedAudio?.revalidate();
      headers.set("content-range", `bytes */${audio.byteLength}`);
      return new Response(null, { status: 416, headers });
    };
    if (!parts || (!parts[1] && !parts[2])) return invalidRange();
    start = parts[1]
      ? Number(parts[1])
      : Math.max(0, audio.byteLength - Number(parts[2]));
    end = parts[1]
      ? parts[2]
        ? Math.min(Number(parts[2]), audio.byteLength - 1)
        : audio.byteLength - 1
      : audio.byteLength - 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start > end ||
      start >= audio.byteLength ||
      (!parts[1] && Number(parts[2]) === 0)
    ) {
      return invalidRange();
    }
    partial = true;
    headers.set("content-range", `bytes ${start}-${end}/${audio.byteLength}`);
  }
  const expectedBytes = end - start + 1;
  headers.set("content-length", String(expectedBytes));
  const r2 = bucketOfPublicIpfsCache(ports.contentCache);
  const cacheKey = r2 ? publicIpfsCacheKey(audio.uri, audio.sha256) : undefined;
  const now = ports.now ?? Date.now;
  if (r2 && cacheKey) {
    const nowMs = now();
    const known = bucketVerifiedAudio(r2).get(cacheKey);
    if (
      known &&
      known.uri === audio.uri &&
      known.sha256 === audio.sha256 &&
      known.byteLength === audio.byteLength &&
      nowMs >= known.verifiedAt &&
      nowMs - known.verifiedAt < VERIFIED_R2_TTL_MS
    ) {
      let warmResult:
        | { readonly kind: "head" }
        | { readonly kind: "stream"; readonly body: ReadableStream<Uint8Array> }
        | undefined;
      try {
        if (request.method === "HEAD") {
          const head = await r2.head(cacheKey);
          if (
            head &&
            head.etag === known.etag &&
            head.version === known.version &&
            head.size === audio.byteLength
          ) {
            warmResult = { kind: "head" };
          }
        } else {
          const object = await r2.get(cacheKey, {
            range: { offset: start, length: expectedBytes },
          });
          if (object) {
            if (
              object.etag === known.etag &&
              object.version === known.version &&
              object.size === audio.byteLength
            ) {
              warmResult = {
                kind: "stream",
                body: watchVerifiedR2Stream(
                  object.body,
                  expectedBytes,
                  () => {
                    const currentEntry = bucketVerifiedAudio(r2).get(cacheKey);
                    if (currentEntry === known) bucketVerifiedAudio(r2).delete(cacheKey);
                    provedAudio?.drop?.();
                  },
                ),
              };
            } else {
              await object.body.cancel().catch(() => {});
            }
          }
        }
      } catch {
        // Fall through to verified IPFS fetch when local storage errors on a warm lookup.
      }
      if (warmResult) {
        try {
          await provedAudio?.revalidate();
        } catch (error) {
          if (warmResult.kind === "stream") {
            await warmResult.body.cancel().catch(() => {});
          }
          throw error;
        }
        if (warmResult.kind === "head") {
          return new Response(null, { status: partial ? 206 : 200, headers });
        }
        return new Response(warmResult.body as unknown as BodyInit, {
          status: partial ? 206 : 200,
          headers,
        });
      }
      bucketVerifiedAudio(r2).delete(cacheKey);
    } else if (known) {
      bucketVerifiedAudio(r2).delete(cacheKey);
    }
  }
  let activeRevalidate = provedAudio?.revalidate;
  if (provedAudio?.verifyFresh && r2 && cacheKey) {
    let localBytes: Uint8Array<ArrayBuffer> | undefined;
    let localEtag: string | undefined;
    let localVersion: string | undefined;
    let localMatched = false;
    try {
      const stored = await r2.get(cacheKey);
      if (stored) {
        if (stored.size > audio.byteLength) {
          await stored.body.cancel();
        } else {
          const candidate = await readBoundedStream(stored.body, audio.byteLength);
          await verifyPublicIpfsBytes(
            audio.uri,
            audio.sha256,
            audio.byteLength,
            candidate,
          );
          if (candidate.length === audio.byteLength) {
            localBytes = candidate;
            localEtag = stored.etag;
            localVersion = stored.version;
            localMatched = stored.size === audio.byteLength;
          }
        }
      }
    } catch {
      localBytes = undefined;
    }
    if (localBytes) {
      if (localMatched && localEtag) {
        rememberVerifiedR2Audio(r2, cacheKey, {
          etag: localEtag,
          version: localVersion,
          uri: audio.uri,
          sha256: audio.sha256,
          byteLength: audio.byteLength,
          verifiedAt: now(),
        });
      }
      await activeRevalidate?.();
      if (!partial) {
        return new Response(request.method === "HEAD" ? null : localBytes, { headers });
      }
      return new Response(
        request.method === "HEAD" ? null : localBytes.slice(start, end + 1),
        { status: 206, headers },
      );
    }
    // The local file was dropped or replaced/corrupted on disk: end the kept
    // proof's use and take one fresh look at the chain before fetching or writing back.
    forgetVerifiedR2Audio(r2, cacheKey);
    const fresh = await provedAudio.verifyFresh();
    const freshAudio = fresh.record.post.media.find((m) => m.role === "audio")!;
    if (
      freshAudio.uri !== audio.uri ||
      freshAudio.sha256 !== audio.sha256 ||
      freshAudio.byteLength !== audio.byteLength
    ) {
      return publicSongResource(request, db, fresh.config, ports, {
        config: fresh.config,
        record: fresh.record,
        revalidate: fresh.revalidate,
        drop: fresh.drop,
      });
    }
    activeRevalidate = fresh.revalidate;
  }
  let readEtag: string | undefined;
  let readVersion: string | undefined;
  let readMatched = false;
  let wroteBack = false;
  const localAudioLabel = "r2:verified-public-audio";
  const observedCache: PublicIpfsCache | undefined =
    r2 && cacheKey && ports.contentCache
      ? {
          label: localAudioLabel,
          async read(uri, digest, maximum) {
            if (uri !== audio.uri || digest !== audio.sha256) {
              return ports.contentCache!.read(uri, digest, maximum);
            }
            const stored = await r2.get(cacheKey);
            if (!stored) return undefined;
            if (stored.size > maximum) {
              await stored.body.cancel();
              insist(false, "ipfs_content_too_large", 503);
            }
            readEtag = stored.etag;
            readVersion = stored.version;
            readMatched = stored.size === audio.byteLength;
            return readBoundedStream(stored.body, maximum);
          },
          async write(uri, digest, data) {
            await ports.contentCache!.write(uri, digest, data);
            wroteBack = true;
          },
        }
      : ports.contentCache;
  const { bytes, gateway } = await fetchCachedPublicIpfs(
    audio.uri,
    audio.sha256,
    audio.byteLength,
    ports.transport,
    observedCache,
    Infinity,
    r2,
    { waitUntil: ports.background },
  );
  insist(bytes.length === audio.byteLength, "public_audio_length_changed", 503);
  if (r2 && cacheKey && gateway === localAudioLabel && readMatched && readEtag) {
    rememberVerifiedR2Audio(r2, cacheKey, {
      etag: readEtag,
      version: readVersion,
      uri: audio.uri,
      sha256: audio.sha256,
      byteLength: audio.byteLength,
      verifiedAt: now(),
    });
  }
  try {
    await activeRevalidate?.();
  } catch (error) {
    if (wroteBack && r2 && cacheKey) {
      forgetVerifiedR2Audio(r2, cacheKey);
      await r2.delete(cacheKey).catch(() => {});
      forgetVerifiedR2Audio(r2, cacheKey);
    }
    throw error;
  }
  if (!partial) {
    return new Response(request.method === "HEAD" ? null : bytes, { headers });
  }
  return new Response(
    request.method === "HEAD" ? null : bytes.slice(start, end + 1),
    { status: 206, headers },
  );
}
export type FirstSongPublicCheck = "ready" | "empty" | "unavailable";

export async function checkFirstSongPublic(
  db: D1Database,
  config: CommunityConfig,
  ports: PublicReadPorts,
): Promise<FirstSongPublicCheck> {
  try {
    // A withdrawn song still proves that publishing works.
    const songs = await publishedSongs(db, config, ports);
    if (!songs.length) return await pendingSongs(db, config.communityId).first() ? "unavailable" : "empty";
    for (const { post } of songs)
      await publicLyricManifest(post, ports.transport, ports.contentCache);
    const audio = songs[0]!.post.media.find((m) => m.role === "audio")!;
    const { bytes } = await fetchPublicIpfs(
      audio.uri,
      audio.sha256,
      audio.byteLength,
      ports.transport,
      ports.contentCache,
    );
    return bytes.length === audio.byteLength ? "ready" : "unavailable";
  } catch {
    return "unavailable";
  }
}

export async function firstSongPublicReady(
  db: D1Database,
  config: CommunityConfig,
  ports: PublicReadPorts,
) {
  return (await checkFirstSongPublic(db, config, ports)) === "ready";
}
