import { TransactionNotFoundError, type Address } from "viem";
import { canonical, insist } from "../packages/community/common.ts";
import { verifiedPostsHead } from "../packages/community/post-chain.ts";
import { STORAGE_REPLACED } from "../packages/community/publication.ts";
import type { PostingPorts } from "../packages/community/publication-posting.ts";
import { publisherNonce } from "../packages/community/publisher-nonce.ts";
import type { VideoOperation } from "../packages/community-media/contracts.ts";
import type { IpfsTransport } from "../packages/community/ipfs.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { OUTDATED_SONG, postTables, receiptOf, settle, stored, type StoredPost, type StoredTransaction } from "./outdated-publisher-nonce.ts";
import { loseFiles, manifestReadable, postIdOf } from "./replaced-posts.ts";
import { filesGone, holdToken } from "./unread-files.ts";

/** Ends a song whose nonce another post took before the song was sent. */
export const NONCE_TAKEN = "publication_nonce_taken";

/** Ends a song that was never sent. Its fee hold is paid back only after that: the
 * other way round, a stop in between would let the song go out with its fee booked
 * as 0. Nothing is written if its own run has it again, or if its nonce is claimed. */
async function loseUnsent(post: StoredPost, tx: StoredTransaction, ports: PostingPorts, now: number) {
  const { db } = ports, guard = "files-lost-hold:" + post.operation_id,
    nonce = `publisher:6343:${tx.from.toLowerCase()}:nonce:${tx.nonce}`,
    ours = `EXISTS(SELECT 1 FROM publication_jobs WHERE job_id=? AND lease_token=? AND lease_until>? AND phase IN ('publication','uncertain'))
      AND NOT EXISTS(SELECT 1 FROM transaction_guards WHERE guard_id>=? AND guard_id<?)`,
    binds = [post.id, holdToken(post.id), now, nonce + ":", nonce + ";"];
  await loseFiles(post, ports, tx.hash, tx.nonce, now, async (end) => {
    try {
      await db.batch([
        db.prepare(`INSERT INTO transaction_guards(guard_id,valid) VALUES(?,CASE WHEN ${ours} THEN 1 ELSE 0 END)`).bind(guard, ...binds),
        ...end,
        db.prepare("DELETE FROM transaction_guards WHERE guard_id=?").bind(guard),
      ]);
    } catch (error) {
      insist(await db.withSession("first-primary").prepare(`SELECT CASE WHEN ${ours} THEN 1 ELSE 0 END AS held`)
        .bind(...binds).first<number>("held"), "publication_lease_lost", 409);
      throw error;
    }
  });
  await settle(post, tx, ports, 0n);
}

/** Two posts can be signed for one nonce, and the first to claim it keeps it.
 * The other was never sent and can never be: a song may be posted again by its
 * author, and a video of an earlier configuration ends. A video of the present
 * one is signed again in its own run. A song that has claimed no nonce yet, and
 * whose files are gone for good, ends as well: it is never sent. Reads only the
 * database unless there is one. */
export async function endUnsentPosts(
  ports: PostingPorts,
  clock = Date.now,
  filesLost: (jobId: string) => Promise<boolean> = async () => false,
  transport?: IpfsTransport,
) {
  const { client, config } = ports, { communityId, configurationRevision } = config,
    db = ports.db.withSession("first-primary"),
    posts = [...(await db
      .prepare(
        `SELECT 'song' AS kind,e.job_id AS id,e.operation_id,e.request_hash,e.prepared_json,e.request_json,
           e.status='failed' AS ended
         FROM external_operations e JOIN publication_jobs j ON j.job_id=e.job_id
         WHERE e.step='publication' AND (e.status IN ('running','uncertain') AND j.phase IN ('publication','uncertain')
             OR e.status='failed' AND e.error_code='${STORAGE_REPLACED}' AND EXISTS(SELECT 1 FROM spending_reservations r
               WHERE r.reservation_id=e.operation_id||':fee' AND r.asset='post_fee_wei' AND r.status='reserved'))
           AND json_extract(e.prepared_json,'$.replay.kind')='same_signed_transaction'
           AND json_extract(e.request_json,'$.publication.communityId')=?`,
      )
      .bind(communityId)
      .all<StoredPost & { request_json?: string; ended?: number }>()).results];
  if ((await postTables(ports)).has("community_media"))
    posts.push(...(await db
      .prepare(
        `SELECT 'video_create' AS kind,id,json_extract(body,'$.videoPost.operation.operation_id') AS operation_id,
           json_extract(body,'$.videoPost.operation.request_hash') AS request_hash,
           json_extract(body,'$.videoPost.operation.prepared_json') AS prepared_json
         FROM community_media WHERE community_id=? AND state='publishing'
           AND json_type(body,'$.videoPost.operation.prepared_json')='text'
           AND json_type(body,'$.videoPost.operation.retryAt') IS NOT 'null'
           AND json_extract(body,'$.videoPost.transactionHash') IS NULL
           AND json_extract(body,'$.videoPost.configurationRevision')<?`,
      )
      .bind(communityId, configurationRevision)
      .all<StoredPost>()).results);
  const errors: unknown[] = [];
  for (const post of posts)
    try {
      const tx = await stored(post, ports);
      // Only a guarded post claims its nonce before it is sent.
      if (!tx.guarded) continue;
      const owner = await publisherNonce(db, tx.from as Address, tx.nonce).owner();
      if (owner === tx.hash) continue;
      if (post.ended) {
        // The site stopped before its hold was paid back.
        await settle(post, tx, ports, 0n);
        continue;
      }
      const lost = !owner && post.kind === "song" && tx.revision === BigInt(configurationRevision) &&
        await filesLost(post.id) && await filesGone(ports.db, { communityId, postId: postIdOf({ request_json: post.request_json! }), jobId: post.id },
          await manifestReadable(ports.db, post.id, transport), clock());
      if (!owner && !lost) continue;
      if (lost) {
        // Its own run could still claim the nonce. With its lease, none does.
        const { meta } = await ports.db
          .prepare("UPDATE publication_jobs SET lease_token=?,lease_until=? WHERE job_id=? AND (lease_until<=? OR lease_token=?) AND phase IN ('publication','uncertain')")
          .bind(holdToken(post.id), clock() + 60_000, post.id, clock(), holdToken(post.id)).run();
        if (meta.changes !== 1 || await publisherNonce(db, tx.from as Address, tx.nonce).owner()) continue;
      }
      const head = await verifiedPostsHead(client, ports.profile, config);
      if (!lost && (await client.getTransactionCount({ address: tx.from, blockNumber: head })) <= tx.nonce) continue;
      // Any sight of it would contradict the claim.
      if (await receiptOf(ports, tx.hash)) continue;
      const seen = await client.getTransaction({ hash: tx.hash }).then(() => true, (error: unknown) => {
        if (error instanceof TransactionNotFoundError) return false;
        throw error;
      });
      if (seen) continue;
      if (lost) {
        await loseUnsent(post, tx, ports, clock());
        continue;
      }
      await settle(post, tx, ports, 0n);
      const now = clock();
      const code = tx.revision < BigInt(configurationRevision) ? OUTDATED_SONG : NONCE_TAKEN;
      if (post.kind === "song") {
        const result = canonical({ kind: "rejected", code, providerId: tx.hash, value: { transactionHash: tx.hash, cost: "0" } });
        await ports.db.batch([
          ports.db
            .prepare(
              `UPDATE external_operations SET status='failed',error_code=?,result_json=?,provider_id=?,completed_at=?
               WHERE operation_id=? AND status IN ('running','uncertain')`,
            )
            .bind(code, result, tx.hash, now, post.operation_id),
          ports.db
            .prepare(
              `UPDATE publication_jobs SET phase='failed',error_code=?,lease_token=NULL,lease_until=0,updated_at=?,revision=revision+1
               WHERE job_id=? AND phase IN ('publication','uncertain')
                 AND EXISTS(SELECT 1 FROM external_operations WHERE operation_id=? AND status='failed' AND error_code=?)`,
            )
            .bind(code, now, post.id, post.operation_id, code),
        ]);
      } else {
        const media = new MediaRepository(ports.db, communityId), record = await media.get(post.id),
          journal = record.videoPost;
        if (record.state !== "publishing" || journal?.operation?.operation_id !== post.operation_id || journal.transactionHash) continue;
        const unsent: VideoOperation & { retryAt: null } = { ...journal.operation, retryAt: null };
        await media.save(record, {
          state: "expired", erasePending: true, error: code, videoPost: { ...journal, operation: unsent },
        });
      }
      console.warn(JSON.stringify({ event: "publication_nonce_taken", kind: post.kind, id: post.id, transactionHash: tx.hash, nonce: tx.nonce }));
    } catch (error) {
      errors.push(error);
    }
  if (errors.length > 1) throw new AggregateError(errors, "unsent_posts_failed");
  if (errors.length) throw errors[0];
}
