import type { PublicClient } from "viem";
import { CommunityError } from "../packages/community/common.ts";
import { fetchPublicIpfs } from "../packages/community/ipfs.ts";
import { filesLostGuard, indexStoppedGuard, postsWithoutFiles } from "../packages/community/lost-files.ts";
import { publicationEvent, verifiedPostsHead } from "../packages/community/post-chain.ts";
import type { PostingPorts } from "../packages/community/publication-posting.ts";
import { STORAGE_REPLACED } from "../packages/community/publication.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";
import { syncPublicSongs, type PublicReadPorts } from "./community-public.ts";
import { outcome, settle, stored, type StoredPost } from "./outdated-publisher-nonce.ts";
import { loseFiles } from "./replaced-posts.ts";
import { filesGone, lookedJustNow } from "./unread-files.ts";

/** Whether a manifest is in no present bucket and was in one that the owner has
 * recorded as gone. Only the site's own pin service can tell. */
export type ManifestLost = (uri: string, postedAt: number) => Promise<boolean>;

const ENDED = new Set(["published", "failed"]);
/** Manifests read at a time. */
const READS = 8;

/** The song index stops at a post whose manifest it cannot read. If that file was
 * in a bucket that is recorded as gone, and two looks some minutes apart have
 * failed, the post is marked and the index goes past it. Of a returned site, this
 * also finds the posts that the lost one made after the copy. Any other manifest is
 * waited for. Asks nothing unless a reader has found the index stopped. */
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
    if (marked.has(event.postId) || await lookedJustNow(db, communityId, event.postId, clock())) continue;
    const { timestamp } = await reads.client.getBlock({ blockNumber: log.blockNumber }),
      { transactionHash } = log, stillLost = () => manifestLost(event.manifestURI, Number(timestamp));
    if (await stillLost()) lost.push({ event, transactionHash, stillLost, job: await jobOf(primary, event.postId) });
  }
  for (let at = 0; at < lost.length; at += READS) {
    // Another gateway may still have it. Then it is shown like any other.
    const looks = await Promise.all(lost.slice(at, at + READS).map(async (post) => ({
      post,
      readable: await fetchPublicIpfs(post.event.manifestURI, post.event.manifestSha256, 1024 * 1024, reads.transport).then(() => true, () => false),
    })));
    for (const { post, readable } of looks) {
      const song = { communityId, postId: post.event.postId, jobId: post.job?.job_id };
      if (!(await filesGone(db, song, readable, clock()))) continue;
      // Its own run may have stored the same file in the present bucket meanwhile.
      if (await post.stillLost()) await pass(post, ports, clock);
      else await filesGone(db, song, true, clock());
    }
    if (looks.some(({ readable }) => !readable)) return; // The next run goes on.
  }
}

interface Post {
  event: ReturnType<typeof publicationEvent>;
  transactionHash: string;
  stillLost: () => Promise<boolean>;
  job: Awaited<ReturnType<typeof jobOf>>;
}

const jobOf = (db: Pick<D1Database, "prepare">, postId: string) => db
  .prepare(
    `SELECT j.job_id,j.phase FROM publication_jobs j JOIN media_submissions s ON s.submission_id=j.submission_id
     WHERE s.post_id=?`,
  )
  .bind(postId)
  .first<{ job_id: string; phase: string }>();

async function pass({ event, transactionHash, job }: Post, ports: PostingPorts, clock: () => number) {
  const { db, client, config, profile } = ports,
    mark = db.prepare("INSERT INTO transaction_guards(guard_id,valid) VALUES(?,1) ON CONFLICT DO NOTHING")
      .bind(filesLostGuard(config.communityId, event.postId)),
    song = job && !ENDED.has(job.phase) ? await db.withSession("first-primary")
      .prepare("SELECT * FROM external_operations WHERE job_id=? AND step='publication' AND prepared_json IS NOT NULL")
      .bind(job.job_id)
      .first<ExternalOperation>() : null;
  if (job && song && JSON.parse(song.prepared_json!).replay?.transactionHash === transactionHash) {
    // The copy knows its bytes. It is paid for, and its author may post it again.
    const { operation_id, request_hash, prepared_json } = song,
      post: StoredPost = { kind: "song", id: job.job_id, operation_id, request_hash, prepared_json: prepared_json! },
      tx = await stored(post, ports), result = await outcome(tx, ports, await verifiedPostsHead(client, profile, config));
    if (!result || result.refused) return;
    await settle(post, tx, ports, result.cost);
    await loseFiles(post, ports, tx.hash, tx.nonce, clock());
    return;
  }
  // The lost site posted it, and the copy knows it as not signed. It cannot go on:
  // its post is taken. The reservation stays as it is, as for any posted song.
  const unsigned = job && !song && !ENDED.has(job.phase), now = clock();
  await db.batch([
    mark,
    ...(unsigned ? [
      db.prepare("UPDATE external_operations SET status='failed',error_code=?,completed_at=? WHERE job_id=? AND (step='catalog_reserve' OR status<>'confirmed')")
        .bind(STORAGE_REPLACED, now, job.job_id),
      db.prepare(
        `UPDATE publication_jobs SET phase='failed',error_code=?,lease_token=NULL,lease_until=0,updated_at=?,revision=revision+1
         WHERE job_id=? AND phase NOT IN ('published','failed')`,
      ).bind(STORAGE_REPLACED, now, job.job_id),
    ] : []),
  ]);
  console.warn(JSON.stringify({ event: "public_post_files_lost", postId: event.postId, transactionHash }));
}
