import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  decodeFunctionData,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  type Hex,
  type TransactionSerializedLegacy,
} from "viem";
import {
  amount,
  bytes32,
  canonical,
  insist,
} from "../packages/community/common.ts";
import { canonicalReceiptTransaction } from "../packages/community/canonical-transaction.ts";
import { directoryAbi } from "../packages/community/directory-wire.ts";
import { postsAbi, verifiedPostsHead } from "../packages/community/post-chain.ts";
import { settleBudget } from "../packages/community/budgets.ts";
import { publisherNonce } from "../packages/community/publisher-nonce.ts";
import { resendDecision } from "../packages/community/resend-decision.ts";
import type { PostingPorts } from "../packages/community/publication-posting.ts";

/** Ends a song that was signed for an earlier configuration and never posted. */
export const OUTDATED_SONG = "publication_configuration_outdated";
const RESEND_MS = 120_000;

export interface StoredPost {
  kind: "song" | "video_create" | "video_hide";
  /** The song's job or the video. */
  id: string;
  operation_id: string;
  request_hash: string;
  prepared_json: string;
}

/** Posts that may have been sent under an earlier configuration and whose end
 * is not recorded. Reads only D1, so a run without one asks the chain nothing. */
async function outdatedPosts(ports: PostingPorts) {
  const { communityId, configurationRevision } = ports.config;
  const db = ports.db.withSession("first-primary");
  const songs = await db
    .prepare(
      `SELECT 'song' AS kind,e.job_id AS id,e.operation_id,e.request_hash,e.prepared_json
       FROM external_operations e JOIN publication_jobs j ON j.job_id=e.job_id
       WHERE e.step='publication' AND e.status IN ('running','uncertain')
         AND j.phase IN ('publication','uncertain')
         AND json_extract(e.prepared_json,'$.replay.kind')='same_signed_transaction'
         AND json_extract(e.request_json,'$.publication.communityId')=?
         AND json_extract(e.request_json,'$.publication.configurationRevision')<?
       ORDER BY e.started_at LIMIT 20`,
    )
    .bind(communityId, configurationRevision)
    .all<StoredPost>();
  const video = (key: "operation" | "hide", open: string) =>
    `SELECT 'video_${key === "hide" ? "hide" : "create"}' AS kind,id,
       json_extract(body,'$.videoPost.${key}.operation_id') AS operation_id,
       json_extract(body,'$.videoPost.${key}.request_hash') AS request_hash,
       json_extract(body,'$.videoPost.${key}.prepared_json') AS prepared_json
     FROM community_media WHERE community_id=?
       AND json_type(body,'$.videoPost.${key}')='object' AND ${open}
       AND json_extract(json_extract(body,'$.videoPost.${key}.request_json'),
         '$.publication.configurationRevision')<?`;
  const videos = await db
    .prepare(
      `${video("operation", "json_extract(body,'$.videoPost.transactionHash') IS NULL")}
       UNION ALL
       ${video("hide", "json_extract(body,'$.videoPost.removed') IS NOT 1")} LIMIT 20`,
    )
    .bind(communityId, configurationRevision, communityId, configurationRevision)
    .all<StoredPost>();
  return [...songs.results, ...videos.results];
}

export async function stored(post: StoredPost, ports: PostingPorts) {
  const { replay, payload } = JSON.parse(post.prepared_json) as {
    replay: { signedTransaction: TransactionSerializedLegacy; transactionHash: Hex };
    payload: { maximumFee: string; nonceGuard?: boolean };
  };
  const raw = replay.signedTransaction;
  const hash = bytes32(replay.transactionHash);
  const tx = parseTransaction(raw);
  insist(
    keccak256(raw) === hash &&
      tx.type === "legacy" &&
      Number(tx.chainId) === 6343 &&
      tx.nonce !== undefined &&
      tx.data !== undefined &&
      tx.gas !== undefined &&
      tx.gasPrice !== undefined &&
      (tx.value ?? 0n) === 0n &&
      tx.to?.toLowerCase() === ports.profile.address &&
      tx.gas * tx.gasPrice === amount(payload.maximumFee),
    "publication_signed_intent_changed",
    503,
  );
  const call = decodeFunctionData({ abi: postsAbi, data: tx.data });
  insist(
    call.functionName === "publishRevision" &&
      call.args[0].toLowerCase() === ports.config.communityId,
    "publication_signed_intent_changed",
    503,
  );
  return {
    raw,
    hash,
    nonce: tx.nonce,
    gas: tx.gas,
    gasPrice: tx.gasPrice,
    data: tx.data,
    // From the signed bytes, not from the request beside them.
    revision: call.args[3],
    from: (
      await recoverTransactionAddress({ serializedTransaction: raw })
    ).toLowerCase(),
    maximumFee: payload.maximumFee,
    guarded: payload.nonceGuard === true,
  };
}

async function receiptOf(ports: PostingPorts, hash: Hex) {
  try {
    return await ports.client.getTransactionReceipt({ hash });
  } catch (error) {
    if (error instanceof TransactionReceiptNotFoundError) return null;
    throw error;
  }
}

/** The hold stays in the window in which it was made, also after a renewal. */
async function heldFee(post: StoredPost, ports: PostingPorts, maximumFee: string) {
  const { results } = await ports.db
    .withSession("first-primary")
    .prepare(
      `SELECT scope,period,asset,request_hash,amount,status FROM spending_reservations
       WHERE reservation_id=? AND asset='post_fee_wei' LIMIT 2`,
    )
    .bind(post.operation_id + ":fee")
    .all<{
      scope: string;
      period: string;
      asset: string;
      request_hash: string;
      amount: string;
      status: string;
    }>();
  const [row] = results;
  if (!row) return null;
  insist(
    results.length === 1 &&
      row.request_hash === post.request_hash &&
      row.amount === maximumFee,
    "video_fee_reservation_conflict",
    409,
  );
  const { scope, period, asset, status } = row;
  return { key: { scope, period, asset }, status };
}

/** Every signed post is kept in exactly one place. Anything else is refused. */
async function recordsOf(ports: PostingPorts, hash: Hex) {
  return ports.db
    .withSession("first-primary")
    .prepare(
      `SELECT (SELECT count(*) FROM external_operations
           WHERE json_extract(prepared_json,'$.replay.transactionHash')=?1)
         +(SELECT count(*) FROM community_media
           WHERE json_extract(json_extract(body,'$.videoPost.operation.prepared_json'),'$.replay.transactionHash')=?1)
         +(SELECT count(*) FROM community_media
           WHERE json_extract(json_extract(body,'$.videoPost.hide.prepared_json'),'$.replay.transactionHash')=?1)
         +(SELECT count(*) FROM dance_transaction_attempts WHERE transaction_hash=?1) AS n`,
    )
    .bind(hash)
    .first<number>("n");
}

/** A song is not signed again: its author agreed under the old configuration.
 * It fails with its own code once its transaction can no longer post it. */
async function closeSong(
  post: StoredPost,
  tx: Awaited<ReturnType<typeof stored>>,
  ports: PostingPorts,
  head: bigint,
  now: number,
) {
  // Absence proves nothing. Only a receipt at a confirmed block ends a song.
  const receipt = await receiptOf(ports, tx.hash);
  if (!receipt || receipt.blockNumber > head || receipt.status !== "reverted") return;
  const { transaction } = await canonicalReceiptTransaction(ports.client, {
    hash: tx.hash,
    receipt,
    head,
  });
  const cost = receipt.gasUsed * receipt.effectiveGasPrice;
  insist(
    transaction.from.toLowerCase() === tx.from &&
      transaction.input === tx.data &&
      transaction.nonce === tx.nonce &&
      cost <= amount(tx.maximumFee),
    "publication_transaction_mismatch",
    503,
  );
  const held = await heldFee(post, ports, tx.maximumFee);
  if (held) await settleBudget(ports.db, post.operation_id + ":fee", [held.key], cost.toString());
  const result = canonical({
    kind: "rejected",
    code: OUTDATED_SONG,
    providerId: tx.hash,
    value: { transactionHash: tx.hash, cost: cost.toString() },
  });
  await ports.db.batch([
    ports.db
      .prepare(
        `UPDATE external_operations SET status='failed',error_code=?,result_json=?,provider_id=?,completed_at=?
         WHERE operation_id=? AND status IN ('running','uncertain')`,
      )
      .bind(OUTDATED_SONG, result, tx.hash, now, post.operation_id),
    ports.db
      .prepare(
        `UPDATE publication_jobs SET phase='failed',error_code=?,lease_token=NULL,lease_until=0,updated_at=?,revision=revision+1
         WHERE job_id=? AND phase IN ('publication','uncertain')
           AND EXISTS(SELECT 1 FROM external_operations WHERE operation_id=? AND status='failed' AND error_code=?)`,
      )
      .bind(OUTDATED_SONG, now, post.id, post.operation_id, OUTDATED_SONG),
  ]);
}

/** The only place that sends the stored bytes of a post outside its ordinary
 * run. `resendDecision` says why they may go out again. This checks whether they
 * can: they own the open nonce, their fee is held, and the chain and the node
 * know nothing of them. Never signs, and never sends twice in one interval. */
export async function resendStored(
  post: StoredPost,
  tx: Awaited<ReturnType<typeof stored>>,
  ports: PostingPorts,
  head: bigint,
  now: number,
  reason: string,
) {
  const { client, db } = ports;
  const address = ports.config.publisher;
  const [confirmed, latest, pending] = await Promise.all([
    client.getTransactionCount({ address, blockNumber: head }),
    client.getTransactionCount({ address, blockTag: "latest" }),
    client.getTransactionCount({ address, blockTag: "pending" }),
  ]);
  if (
    tx.from !== address ||
    confirmed !== tx.nonce ||
    latest !== tx.nonce ||
    pending !== tx.nonce
  )
    return;
  const owner = await publisherNonce(
    db.withSession("first-primary"),
    address,
    tx.nonce,
  ).owner();
  if (owner !== tx.hash) return;
  insist((await recordsOf(ports, tx.hash)) === 1, "publication_nonce_record_ambiguous", 503);
  if ((await heldFee(post, ports, tx.maximumFee))?.status !== "reserved") return;
  if (await receiptOf(ports, tx.hash)) return;
  try {
    await client.getTransaction({ hash: tx.hash });
    return; // The node still has it.
  } catch (error) {
    if (!(error instanceof TransactionNotFoundError)) throw error;
  }
  const line = {
    reason,
    kind: post.kind,
    id: post.id,
    transactionHash: tx.hash,
    nonce: tx.nonce,
  };
  const { baseFeePerGas } = await client.getBlock({ blockTag: "latest" });
  if (baseFeePerGas && baseFeePerGas > tx.gasPrice) {
    // A dearer transaction would need a second owner for this nonce.
    console.warn(JSON.stringify({
      event: "publication_nonce_blocked",
      code: "publication_nonce_fee_too_low",
      ...line,
      gasPrice: tx.gasPrice.toString(),
      baseFee: baseFeePerGas.toString(),
    }));
    return;
  }
  // Written before the send, so neither a restart nor a second worker
  // sends it again in the same interval.
  const mark = `outdated-resend:${tx.hash}:`;
  const slot = Math.floor(now / RESEND_MS);
  const claimed = await db
    .prepare(
      `INSERT INTO transaction_guards(guard_id,valid) SELECT ?,1
       WHERE NOT EXISTS(SELECT 1 FROM transaction_guards WHERE guard_id IN (?,?))`,
    )
    .bind(mark + slot, mark + slot, mark + (slot - 1))
    .run();
  if (claimed.meta.changes !== 1) return;
  console.warn(JSON.stringify({ event: "publication_bytes_resent", ...line }));
  try {
    await client.sendRawTransaction({ serializedTransaction: tx.raw });
  } catch {
    /* The next run reads what became of this hash. */
  }
}

/** A nonce belongs to one signed transaction for ever. If that one was lost and
 * the configuration then changed, nobody can post any more: it cannot succeed,
 * and nothing else may use its nonce. Sending the same bytes again lets the
 * contract refuse them, which uses the nonce up. Never signs anything. */
export async function freeOutdatedNonce(ports: PostingPorts, clock = Date.now) {
  const posts = await outdatedPosts(ports);
  if (!posts.length) return;
  const { client, config } = ports;
  const now = clock();
  const head = await verifiedPostsHead(client, ports.profile, config);
  const community = await client.readContract({
    address: config.directory,
    abi: directoryAbi,
    functionName: "getCommunity",
    args: [config.communityId],
    blockNumber: head,
  });
  const present = BigInt(community.configurationRevision);
  const errors: unknown[] = [];
  for (const post of posts) {
    try {
      const tx = await stored(post, ports);
      if (tx.revision >= present) continue;
      if (post.kind === "song") await closeSong(post, tx, ports, head, now);
      const decision = resendDecision({
        signedRevision: tx.revision,
        presentRevision: present,
        permission: ports.ownerGrant,
        now: Math.floor(now / 1000),
      });
      if (decision.kind === "send")
        await resendStored(post, tx, ports, head, now, decision.reason);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 1) throw new AggregateError(errors, "outdated_posts_failed");
  if (errors.length) throw errors[0];
}
