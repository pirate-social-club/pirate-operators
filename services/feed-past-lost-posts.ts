import type { PublicClient } from "viem";
import { CommunityError, object } from "../packages/community/common.ts";
import { fetchPublicIpfs } from "../packages/community/ipfs.ts";
import { filesLostGuard, indexStoppedGuard, postsWithoutFiles } from "../packages/community/lost-files.ts";
import { publicationEvent, verifiedPostsHead } from "../packages/community/post-chain.ts";
import type { PostingPorts } from "../packages/community/publication-posting.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";
import { syncPublicSongs, type PublicReadPorts } from "./community-public.ts";
import { outcome, settle, stored, type StoredPost } from "./outdated-publisher-nonce.ts";
import { loseFiles } from "./replaced-posts.ts";

/** What the pin service knows of a manifest. `lost`: it is not in the present
 * bucket, and the owner has recorded an earlier one as gone. `known`: this site
 * had stored it itself, so it is known to be lost and not only not to be here. */
export type ManifestLost = (uri: string, postedAt: number) => Promise<{ lost: boolean; known: boolean }>;

/** A song in one of these phases can still store its manifest in the new bucket. */
const STORES = new Set(["admission", "catalog_reserve", "pin_audio", "pin_lyrics", "registration", "pin_manifest", "publication", "uncertain"]);
const ENDED = new Set(["published", "failed"]);
/** Manifests read at a time. */
const READS = 8;

/** The song index stops at a post whose manifest it cannot read. If that file was
 * in a bucket that is recorded as gone, it can never be read, so the post is
 * marked and the index goes past it. Of a returned site, this also finds the posts
 * that the lost one made after the copy. Any other manifest is waited for. Asks
 * nothing unless a reader has found the index stopped. */
export async function passLostPosts(
  ports: PostingPorts,
  reads: PublicReadPorts,
  manifestLost: ManifestLost,
  clock = Date.now,
) {
  const { db, config } = ports, { communityId } = config,
    primary = db.withSession("first-primary"), stopped = indexStoppedGuard(communityId);
  if (!(await primary.prepare("SELECT 1 FROM transaction_guards WHERE guard_id=?").bind(stopped).first())) return;
  // The last page that the index asks for is the one that it cannot take.
  let page: Awaited<ReturnType<PublicClient["getLogs"]>> = [];
  const getLogs = async (...args: Parameters<PublicClient["getLogs"]>) => (page = await reads.client.getLogs(...args)),
    client = Object.create(reads.client, { getLogs: { value: getLogs, enumerable: true } }) as PublicClient;
  try {
    await syncPublicSongs(db, config, { ...reads, client });
    await db.prepare("DELETE FROM transaction_guards WHERE guard_id=?").bind(stopped).run();
    return;
  } catch (error) {
    if (!(error instanceof CommunityError)) throw error;
    if (error.code === "public_index_catching_up") return;
    if (error.code !== "public_ipfs_unavailable") throw error;
  }
  const marked = await postsWithoutFiles(db, communityId), lost: Post[] = [];
  for (const log of page as unknown as { args: Record<string, unknown>; transactionHash: string; blockNumber: bigint }[]) {
    if (log.args.kind !== 0) continue;
    const event = publicationEvent(log.args, reads.profile);
    if (marked.has(event.postId)) continue;
    const { timestamp } = await reads.client.getBlock({ blockNumber: log.blockNumber }),
      answer = await manifestLost(event.manifestURI, Number(timestamp));
    if (!answer.lost) continue;
    const job = await jobOf(primary, event.postId);
    if (!answer.known && job && STORES.has(job.phase) && [undefined, event.manifestURI].includes(manifestOf(job.progress_json))) continue;
    lost.push({ event, transactionHash: log.transactionHash, job });
  }
  for (let at = 0; at < lost.length; at += READS) {
    // Another gateway may still have it. Then it is shown like any other.
    const gone = (await Promise.all(lost.slice(at, at + READS).map(async (post) =>
      await fetchPublicIpfs(post.event.manifestURI, post.event.manifestSha256, 1024 * 1024, reads.transport)
        .then(() => [], () => [post])))).flat();
    for (const post of gone) await pass(post, ports, clock);
    if (gone.length) return; // The next run goes on.
  }
}

interface Post {
  event: ReturnType<typeof publicationEvent>;
  transactionHash: string;
  job: Awaited<ReturnType<typeof jobOf>>;
}

const jobOf = (db: Pick<D1Database, "prepare">, postId: string) => db
  .prepare(
    `SELECT j.job_id,j.phase,j.progress_json FROM publication_jobs j JOIN media_submissions s ON s.submission_id=j.submission_id
     WHERE s.post_id=?`,
  )
  .bind(postId)
  .first<{ job_id: string; phase: string; progress_json: string }>();

function manifestOf(progress: string) {
  const step = object(JSON.parse(progress)).pin_manifest;
  return step === undefined ? undefined : String(object(object(step).pin).uri);
}

async function pass({ event, transactionHash, job }: Post, ports: PostingPorts, clock: () => number) {
  const { db, client, config, profile } = ports;
  if (job && !ENDED.has(job.phase)) {
    const song = await db.withSession("first-primary")
      .prepare(
        `SELECT * FROM external_operations WHERE job_id=? AND step='publication'
         AND json_extract(prepared_json,'$.replay.transactionHash')=?`,
      )
      .bind(job.job_id, transactionHash)
      .first<ExternalOperation>();
    if (song) {
      // The copy knows its bytes. It is paid for, and its author may post it again.
      const { operation_id, request_hash, prepared_json } = song,
        post: StoredPost = { kind: "song", id: job.job_id, operation_id, request_hash, prepared_json: prepared_json! },
        tx = await stored(post, ports), result = await outcome(tx, ports, await verifiedPostsHead(client, profile, config));
      if (!result || result.refused) return;
      await settle(post, tx, ports, result.cost);
      await loseFiles(post, ports, tx.hash, tx.nonce, clock());
      return;
    }
  }
  await db.prepare("INSERT INTO transaction_guards(guard_id,valid) VALUES(?,1) ON CONFLICT DO NOTHING")
    .bind(filesLostGuard(config.communityId, event.postId)).run();
  console.warn(JSON.stringify({ event: "public_post_files_lost", postId: event.postId, transactionHash }));
}
