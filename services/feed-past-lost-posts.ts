import { insist } from "../packages/community/common.ts";
import { filesLostGuard, indexStoppedGuard, unresolvedKey } from "../packages/community/lost-files.ts";
import { together, verifiedPostsHead } from "../packages/community/post-chain.ts";
import { eventFor, readSongManifest, revealSongs, UNRESOLVED, type IndexedPost } from "../packages/community/post-index.ts";
import { quarantined } from "../packages/community/post-manifest.ts";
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

/** Retry a bounded sample, so a permanently missing file cannot starve the
 * others. Only the owner-authorized pass may decide that a bucket is gone. */
export async function passLostPosts(
  { db, config }: Pick<PostingPorts, "db" | "config">,
  reads: PublicReadPorts,
  loss?: { posting: PostingPorts; manifestLost: ManifestLost },
  clock = Date.now,
) {
  const { communityId } = config, primary = db.withSession("first-primary"),
    stopped = indexStoppedGuard(communityId), // A stop saved by the previous release.
    pending = primary.prepare(`SELECT * FROM public_post_revisions p WHERE community_id=? AND manifest_json=?
      AND NOT EXISTS(SELECT 1 FROM transaction_guards WHERE guard_id=?||p.post_id) ORDER BY random() LIMIT ${READS}`)
      .bind(unresolvedKey(communityId), UNRESOLVED, filesLostGuard(communityId, ""));
  const legacy = await primary.prepare("SELECT 1 FROM transaction_guards WHERE guard_id=?").bind(stopped).first();
  if (!legacy && !(await pending.first())) return;
  // Reconcile a replaced checkpoint before trusting any saved event.
  const { history, head } = await syncPublicSongs(db, config, reads);
  if (legacy) await db.prepare("DELETE FROM transaction_guards WHERE guard_id=?").bind(stopped).run();
  const { results } = await pending.all<IndexedPost>();
  await together(results.map(async (row) => {
    const event = eventFor({ ...row, community_id: communityId }, reads.profile), { postId } = event, blockNumber = BigInt(row.block_number);
    if (blockNumber > head || quarantined(event, blockNumber, history, config)) return;
    const issued = history.find(c => c.configurationRevision === event.configurationRevision)!;
    const manifest = await readSongManifest(event, issued, reads.transport);
    const block = await reads.client.getBlock({ blockNumber });
    insist(block.hash === row.block_hash, "public_post_block_changed", 503);
    const job = await jobOf(primary, postId), song = { communityId, postId, jobId: job?.job_id };
    if (manifest !== undefined) {
      await filesGone(db, song, true, clock());
      if (manifest !== UNRESOLVED) await db.batch([db.prepare(
        `UPDATE public_post_revisions SET manifest_json=?,quarantined=0 WHERE community_id=? AND post_id=?
         AND revision=? AND block_hash=? AND transaction_hash=? AND manifest_json=?
         AND NOT EXISTS(SELECT 1 FROM transaction_guards WHERE guard_id=?)`,
      ).bind(manifest, unresolvedKey(communityId), postId, row.revision, row.block_hash, row.transaction_hash,
        UNRESOLVED, filesLostGuard(communityId, postId)), revealSongs(db, communityId)]);
      return;
    }
    if (!loss || await lookedJustNow(db, communityId, postId, clock())) return;
    // The loss mark covers a whole post. An older revision must not end it.
    if (await primary.prepare("SELECT 1 FROM public_post_revisions WHERE community_id IN (?,?) AND post_id=? AND revision>?")
      .bind(communityId, unresolvedKey(communityId), postId, row.revision).first()) return;
    const stillLost = () => loss.manifestLost(event.manifestURI, Number(block.timestamp));
    if (!(await stillLost()) || !(await filesGone(db, song, false, clock()))) return;
    // The site's own run may have stored the file again during the second look.
    if (await stillLost()) await pass({ event, transactionHash: row.transaction_hash, job }, loss.posting, clock);
    else await filesGone(db, song, true, clock());
  }));
}

interface Post {
  event: ReturnType<typeof eventFor>;
  transactionHash: string;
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
