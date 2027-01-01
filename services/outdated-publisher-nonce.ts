import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  decodeAbiParameters,
  decodeFunctionData,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  type Abi,
  type AbiParameter,
  type Address,
  type Hex,
  type TransactionSerializedLegacy,
} from "viem";
import {
  amount,
  bytes32,
  canonical,
  CommunityError,
  hashJson,
  insist,
} from "../packages/community/common.ts";
import { canonicalReceiptTransaction } from "../packages/community/canonical-transaction.ts";
import { directoryAbi } from "../packages/community/directory-wire.ts";
import {
  observePublication,
  postsAbi,
  safeBlockHas,
  verifiedPostsHead,
  type FirstPublication,
} from "../packages/community/post-chain.ts";
import type { VideoOperation } from "../packages/community-media/contracts.ts";
import { MediaRepository, type MediaReservationFence } from "../packages/community-media/repository.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  confirmOperation,
  type ExternalOperation,
} from "../packages/community/publication-store.ts";
import { isPriorBudgetPeriod, ownerBudgetKey } from "../packages/release/owner-grant.ts";
import { settleBudget } from "../packages/community/budgets.ts";
import { outdatedPosted } from "../packages/community/outdated-posted.ts";
import { publisherNonce } from "../packages/community/publisher-nonce.ts";
import {
  resendDecision,
  type ResendDecision,
} from "../packages/community/resend-decision.ts";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";
import { danceCommand } from "../packages/dance-chain/v2/wire.ts";
import { dancePayloads } from "../packages/dance-chain/v2/wire-shapes.ts";
import { danceHold } from "./community-video-publication.ts";
import type { PostingPorts } from "../packages/community/publication-posting.ts";

/** Ends a song that was signed for an earlier configuration and never posted. */
export const OUTDATED_SONG = "publication_configuration_outdated";
/** The same bytes go out again after two to four minutes at the earliest. */
const RESEND_MS = 120_000;
/** One row for each hash and interval in which its bytes may go out. */
const RESENDS = "outdated-resend:";

/** Only the present interval and the one before it are ever read. */
const dropOldResends = (db: D1Database, now: number) =>
  db
    .prepare(
      `DELETE FROM transaction_guards WHERE guard_id>=?1 AND guard_id<?2
       AND CAST(substr(guard_id,?3) AS INTEGER)<?4`,
    )
    .bind(RESENDS, "outdated-resend;", RESENDS.length + "0x".length + 64 + ":".length + 1, Math.floor(now / RESEND_MS) - 1)
    .run();
/** Posts looked up on the chain in one run. The next run goes on after them. */
const POSTS_PER_RUN = 20;
/** Dance holds no fee. This is the bound its commands are signed under. */
const DANCE_MAXIMUM_FEE = 2_000_000_000_000_000n;

export interface StoredPost {
  kind: "song" | "video_create" | "video_hide" | "dance";
  /** The song's job, the video or the Dance command. */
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
  const present = await postTables(ports);
  const songs = await db
    .prepare(
      `SELECT 'song' AS kind,e.job_id AS id,e.operation_id,e.request_hash,e.prepared_json
       FROM external_operations e JOIN publication_jobs j ON j.job_id=e.job_id
       WHERE e.step='publication' AND e.status IN ('running','uncertain')
         AND j.phase IN ('publication','uncertain')
         AND json_extract(e.prepared_json,'$.replay.kind')='same_signed_transaction'
         AND json_extract(e.request_json,'$.publication.communityId')=?
         AND json_extract(e.request_json,'$.publication.configurationRevision')<?
       ORDER BY e.started_at`,
    )
    .bind(communityId, configurationRevision)
    .all<StoredPost>();
  // An explicit null proves that a video's bytes never reached the send. The
  // video's own steps end such a post, and it owns no nonce.
  const video = (key: "operation" | "hide", open: string) =>
    `SELECT 'video_${key === "hide" ? "hide" : "create"}' AS kind,id,
       json_extract(body,'$.videoPost.${key}.operation_id') AS operation_id,
       json_extract(body,'$.videoPost.${key}.request_hash') AS request_hash,
       json_extract(body,'$.videoPost.${key}.prepared_json') AS prepared_json
     FROM community_media WHERE community_id=?
       AND json_type(body,'$.videoPost.${key}.prepared_json')='text' AND ${open}
       AND json_extract(json_extract(body,'$.videoPost.${key}.prepared_json'),
         '$.replay.kind')='same_signed_transaction'
       AND json_type(body,'$.videoPost.${key}.retryAt') IS NOT 'null'
       AND json_extract(json_extract(body,'$.videoPost.${key}.request_json'),
         '$.publication.configurationRevision')<?`;
  const posts = [...songs.results];
  if (present.has("community_media")) {
    const videos = await db
      .prepare(
        `${video("operation", "json_extract(body,'$.videoPost.transactionHash') IS NULL AND json_extract(body,'$.videoPost.operation.revertedHash') IS NULL")}
         UNION ALL
         ${video("hide", "json_extract(body,'$.videoPost.removed') IS NOT 1 AND json_extract(body,'$.videoPost.kept') IS NULL")}`,
      )
      .bind(communityId, configurationRevision, communityId, configurationRevision)
      .all<StoredPost>();
    posts.push(...videos.results);
  }
  if (present.has("dance_transaction_attempts")) {
    // Only the signed bytes name the configuration of a Dance command.
    const commands = await db
      .prepare(
        `SELECT 'dance' AS kind,a.command_id AS id,a.command_id AS operation_id,'' AS request_hash,
           json_object('replay',json_object('signedTransaction',a.raw_transaction,'transactionHash',a.transaction_hash),
             'payload',json(b.payload_json)) AS prepared_json
         FROM dance_transaction_attempts a JOIN dance_outbox b ON b.command_id=a.command_id
         WHERE b.community_id=? AND b.kind='canonical_v2' AND b.status='unknown'`,
      )
      .bind(communityId)
      .all<StoredPost>();
    posts.push(...commands.results);
  }
  return posts;
}

/** A site without videos or Dance may not have their tables. */
/** A song can be posted and confirmed in the ordinary way and still have an open
 * catalogue entry when the configuration changes. Its author is told the same. */
async function markPostedSongs(ports: PostingPorts) {
  if (!(await postTables(ports)).has("publication_catalog_obligations")) return;
  const { communityId, configurationRevision } = ports.config;
  await ports.db
    .prepare(
      `INSERT INTO transaction_guards(guard_id,valid)
       SELECT ?||e.operation_id,1
       FROM external_operations e JOIN publication_catalog_obligations o ON o.job_id=e.job_id
       WHERE e.step='publication' AND e.status='confirmed' AND o.state<>'complete'
         AND json_extract(e.request_json,'$.publication.communityId')=?
         AND json_extract(e.request_json,'$.publication.configurationRevision')<?
       ON CONFLICT DO NOTHING`,
    )
    .bind(outdatedPosted(""), communityId, configurationRevision)
    .run();
}

export async function postTables(ports: Pick<PostingPorts, "db">) {
  const { results } = await ports.db
    .withSession("first-primary")
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('community_media','dance_transaction_attempts','publication_catalog_obligations')",
    )
    .all<{ name: string }>();
  return new Set(results.map((row) => row.name));
}

const DANCE_COMMANDS = ["bindIdentity", "setReference", "registerSubmission", "commitVerdict"] as const;

/** The configuration a Dance command was signed for. The command is encoded
 * again for the pinned contract and this community, and must be the same. */
function danceRevision(data: Hex, verifier: Address, from: Address, ports: PostingPorts) {
  const call = decodeFunctionData({ abi: danceVerdictsAbi as Abi, data });
  const name = DANCE_COMMANDS.find((known) => known === call.functionName);
  insist(name && call.args?.length === 3, "publication_signed_intent_changed", 503);
  const [id, , third] = call.args as [Hex, Hex, unknown];
  const parameter: AbiParameter = dancePayloads[name];
  const payload = (
    typeof third === "string" ? decodeAbiParameters([parameter], third as Hex)[0] : third
  ) as { expectedConfigurationRevision?: bigint; decision?: { expectedConfigurationRevision?: bigint } };
  const domain = { chainId: 6343n, verifier, communityId: ports.config.communityId };
  insist(
    danceCommand(domain, name, from, id, payload as never).data.toLowerCase() ===
      data.toLowerCase(),
    "publication_signed_intent_changed",
    503,
  );
  const revision =
    payload.expectedConfigurationRevision ?? payload.decision?.expectedConfigurationRevision;
  insist(typeof revision === "bigint", "publication_signed_intent_changed", 503);
  return revision;
}

export async function stored(post: StoredPost, ports: PostingPorts, danceVerifier?: Address) {
  const { replay, payload } = JSON.parse(post.prepared_json) as {
    replay: { signedTransaction: TransactionSerializedLegacy; transactionHash: Hex };
    payload: { maximumFee?: string; nonceGuard?: boolean; data?: string; verifier?: string };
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
      tx.to?.toLowerCase() ===
        (post.kind === "dance" ? danceVerifier?.toLowerCase() : ports.profile.address) &&
      (post.kind === "dance"
        ? post.id === hashJson(payload) &&
          payload.verifier === danceVerifier?.toLowerCase() &&
          payload.data === tx.data &&
          tx.gas * tx.gasPrice <= DANCE_MAXIMUM_FEE
        : tx.gas * tx.gasPrice === amount(payload.maximumFee)),
    "publication_signed_intent_changed",
    503,
  );
  const from = (
    await recoverTransactionAddress({ serializedTransaction: raw })
  ).toLowerCase() as Address;
  let revision: bigint;
  if (post.kind === "dance") revision = danceRevision(tx.data, danceVerifier!, from, ports);
  else {
    const call = decodeFunctionData({ abi: postsAbi, data: tx.data });
    insist(
      call.functionName === "publishRevision" &&
        call.args[0].toLowerCase() === ports.config.communityId,
      "publication_signed_intent_changed",
      503,
    );
    revision = call.args[3];
  }
  return {
    raw,
    hash,
    nonce: tx.nonce,
    gas: tx.gas,
    gasPrice: tx.gasPrice,
    data: tx.data,
    // From the signed bytes, not from the request beside them.
    revision,
    from,
    maximumFee: (tx.gas * tx.gasPrice).toString(),
    guarded: payload.nonceGuard === true,
  };
}

export async function receiptOf(ports: Pick<PostingPorts, "client">, hash: Hex) {
  try {
    return await ports.client.getTransactionReceipt({ hash });
  } catch (error) {
    if (error instanceof TransactionReceiptNotFoundError) return null;
    throw error;
  }
}

/** The hold stays in the window in which it was made, also after a renewal. */
export async function heldFee(post: StoredPost, ports: PostingPorts, maximumFee: string) {
  insist(ports.ownerGrant, "video_publisher_unavailable", 503);
  const current = ownerBudgetKey(ports.ownerGrant, "post_fee_wei");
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
  const [validFrom, expiresAt] = row.period.split("-").map(Number);
  insist(
    results.length === 1 &&
      row.scope === current.scope &&
      (row.period === current.period ||
        (Number.isSafeInteger(validFrom) &&
          Number.isSafeInteger(expiresAt) &&
          validFrom! > 0 &&
          row.period === `${validFrom}-${expiresAt}` &&
          isPriorBudgetPeriod({ validFrom: validFrom!, expiresAt: expiresAt! }, ports.ownerGrant))) &&
      row.request_hash === post.request_hash &&
      row.amount === maximumFee,
    "video_fee_reservation_conflict",
    409,
  );
  const { scope, period, asset, status } = row;
  return { key: { scope, period, asset }, status };
}

/** A removal that was signed anew is kept beside its successor. */
export const ARCHIVED_HIDE = `EXISTS(SELECT 1 FROM json_each(body,'$.videoPost.hideHistory') h WHERE json_extract(
  json_extract(h.value,'$.operation.prepared_json'),'$.replay.transactionHash')=?1)`;

/** Every signed post is kept in exactly one place. Anything else is refused. */
async function recordsOf(ports: PostingPorts, hash: Hex) {
  const present = await postTables(ports);
  const inMedia = (key: string) =>
    `(SELECT count(*) FROM community_media WHERE json_extract(
       json_extract(body,'$.videoPost.${key}.prepared_json'),'$.replay.transactionHash')=?1)`;
  return ports.db
    .withSession("first-primary")
    .prepare(
      `SELECT ${[
        `(SELECT count(*) FROM external_operations
           WHERE json_extract(prepared_json,'$.replay.transactionHash')=?1)`,
        ...(present.has("community_media") ? [inMedia("operation"), inMedia("hide"),
          `(SELECT count(*) FROM community_media WHERE ${ARCHIVED_HIDE})`] : []),
        ...(present.has("dance_transaction_attempts")
          ? ["(SELECT count(*) FROM dance_transaction_attempts WHERE transaction_hash=?1)"]
          : []),
      ].join("+")} AS n`,
    )
    .bind(hash)
    .first<number>("n");
}

export type StoredTransaction = Awaited<ReturnType<typeof stored>>;

/** How the transaction ended and what it cost. Absence proves nothing, so this
 * is null until a receipt at a confirmed block says so. A refusal needs a safe
 * block: until then the network can still take the same bytes in where they post,
 * and a post that had ended by then would be there without a record. */
export async function outcome(tx: StoredTransaction, ports: PostingPorts, head: bigint) {
  const receipt = await receiptOf(ports, tx.hash);
  if (!receipt || receipt.blockNumber > head) return null;
  if (receipt.status === "reverted" && !(await safeBlockHas(ports.client, receipt.blockNumber))) return null;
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
  return { refused: receipt.status === "reverted", cost };
}
type Outcome = NonNullable<Awaited<ReturnType<typeof outcome>>>;

const report = (event: string, post: StoredPost, tx: StoredTransaction, more: object = {}) =>
  console.warn(
    JSON.stringify({
      event,
      kind: post.kind,
      id: post.id,
      transactionHash: tx.hash,
      nonce: tx.nonce,
      ...more,
    }),
  );

export async function settle(post: StoredPost, tx: StoredTransaction, ports: PostingPorts, cost: bigint) {
  const held = await heldFee(post, ports, tx.maximumFee);
  if (held) await settleBudget(ports.db, post.operation_id + ":fee", [held.key], cost.toString());
}

/** Dance keeps no fee, so its real cost is only logged. */
async function closeDance(post: StoredPost, tx: StoredTransaction, ports: PostingPorts, end: Outcome) {
  const { meta } = await ports.db
    .prepare("UPDATE dance_outbox SET status=? WHERE command_id=? AND status='unknown'")
    .bind(end.refused ? "canceled" : "latest", post.id)
    .run();
  if (meta.changes === 1)
    report("dance_command_outdated", post, tx, { refused: end.refused, cost: end.cost.toString() });
}

/** Refused, a video that was still being published ends like one whose time ran
 * out, and the sweep clears its files. Posted, it no longer has a deadline, and
 * its own next step checks it and shows it. A hide has its own way to its end. */
async function closeVideo(
  post: StoredPost,
  tx: StoredTransaction,
  ports: PostingPorts,
  end: Outcome,
) {
  const media = new MediaRepository(ports.db, ports.config.communityId);
  const record = await media.get(post.id);
  const journal = record.videoPost;
  if (journal?.operation?.operation_id !== post.operation_id || journal.transactionHash) return;
  await settle(post, tx, ports, end.cost);
  if (!end.refused) {
    await media.save(record, {
      videoPost: { ...journal, transactionHash: tx.hash },
      ...(record.state === "publishing" ? { expiresAt: Number.MAX_SAFE_INTEGER } : {}),
    });
    report("publication_outdated_posted", post, tx);
  } else {
    const refused: VideoOperation & { revertedHash: Hex } = {
      ...journal.operation,
      revertedHash: tx.hash,
    };
    await media.save(record, {
      videoPost: { ...journal, operation: refused },
      ...(record.state === "publishing"
        ? { state: "expired" as const, erasePending: true, error: OUTDATED_SONG }
        : {}),
    });
  }
}

/** A song is not signed again: its author agreed under the old configuration.
 * It fails with its own code once its transaction can no longer post it. */
export async function closeSong(
  post: StoredPost,
  tx: StoredTransaction,
  ports: PostingPorts,
  end: Outcome,
  now: number,
  history: readonly CommunityConfig[],
): Promise<boolean> {
  const { cost } = end;
  if (!end.refused) {
    // It was posted after all, so it must never be offered for a second post.
    const row = await ports.db
      .withSession("first-primary")
      .prepare("SELECT * FROM external_operations WHERE operation_id=?")
      .bind(post.operation_id)
      .first<ExternalOperation>();
    const config = history.find((entry) => BigInt(entry.configurationRevision) === tx.revision);
    insist(row && config, "publication_configuration_missing", 503);
    const { publication } = JSON.parse(row.request_json) as { publication: FirstPublication };
    const value = await observePublication(
      ports.client,
      ports.profile,
      config,
      tx.hash,
      config.publisher,
      publication,
    );
    if (!value) return false;
    await settle(post, tx, ports, cost);
    await ports.db
      .prepare("INSERT INTO transaction_guards(guard_id,valid) VALUES(?,1) ON CONFLICT DO NOTHING")
      .bind(outdatedPosted(post.operation_id))
      .run();
    await confirmOperation(ports.db, row, value, tx.hash, now);
    report("publication_outdated_posted", post, tx);
    return true;
  }
  await settle(post, tx, ports, cost);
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
  return true;
}

/** The only place that sends the stored bytes of a post outside its ordinary
 * run. `resendDecision` says why they may go out again. This checks whether they
 * can: they own the open nonce, their fee is held, and the chain and the node
 * know nothing of them. Never signs, and never sends twice in one interval. */
export async function resendStored(
  post: StoredPost,
  tx: StoredTransaction,
  ports: PostingPorts,
  head: bigint,
  now: number,
  reason: string,
  /** Reads the facts anew, as the very last thing before the send. */
  decideAgain: () => Promise<ResendDecision>,
  /** They own the nonce, so they may have been included and paid for already.
   * A settled fee is not held twice. */
  owned = false,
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
  // A guarded post that stopped between its two writes owns no nonce yet. It
  // claims this one below, once nothing else can still stop the send.
  if (owner !== tx.hash && (owner || !tx.guarded)) return;
  insist((await recordsOf(ports, tx.hash)) === 1, "publication_nonce_record_ambiguous", 503);
  if (post.kind !== "dance") {
    const fee = await heldFee(post, ports, tx.maximumFee);
    if (fee?.status !== "reserved" && !(owned && fee?.status === "settled")) return;
  }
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
  // A claim can precede the first actual send. This also covers bytes that
  // would be refused under newer settings. Receipt reads and hides stay open.
  let dance: MediaReservationFence | undefined;
  if (post.kind === "video_create") {
    const media = await new MediaRepository(db, ports.config.communityId).get(post.id);
    if (media.requestId.startsWith("dance-release:")) {
      const { hold, fence } = await danceHold(db, ports.config.communityId, bytes32(media.requestId.split(":")[1]));
      if (hold) {
        insist(hold.accountId === media.accountId && hold.digest === "0x" + media.recordingSha256 &&
          (hold.releaseId === null || hold.releaseId === post.id), "community_return_dance_changed", 503);
      }
      if ((hold && !hold.granted) || (media.state !== "publishing" && media.state !== "ready")) {
        if (owner) report("publication_nonce_blocked", post, tx, { code: "dance_publication_withheld" });
        return;
      }
      dance = {
        sql: `EXISTS(SELECT 1 FROM community_media WHERE id=? AND community_id=? AND request_id=?
          AND revision=? AND state=? AND json_extract(body,'$.videoPost.operation.prepared_json')=?)
          AND ${fence.sql}`,
        values: [post.id, ports.config.communityId, media.requestId, media.revision, media.state, post.prepared_json, ...fence.values],
      };
    }
  }
  // Written before the send, so neither a restart nor a second worker
  // sends it again in the same interval.
  const mark = `${RESENDS}${tx.hash}:`;
  const slot = Math.floor(now / RESEND_MS);
  const claimed = await db
    .prepare(
      `INSERT INTO transaction_guards(guard_id,valid) SELECT ?,1
       WHERE NOT EXISTS(SELECT 1 FROM transaction_guards WHERE guard_id IN (?,?))`,
    )
    .bind(mark + slot, mark + slot, mark + (slot - 1))
    .run();
  if (claimed.meta.changes !== 1) return;
  // The interval stays used, so a refusal here hurries nothing.
  const decision = await decideAgain();
  if (decision.kind !== "send") {
    console.warn(JSON.stringify({
      event: "publication_bytes_kept",
      ...line,
      reason: decision.kind === "never" ? decision.code : decision.reason,
    }));
    return;
  }
  // Permission and the media revision can change during the last chain read.
  // Fence an interrupted first claim in the same transaction. A stale decision
  // fails the valid=1 constraint and cannot acquire the publisher's nonce.
  if (!owner) {
    const nonce = publisherNonce(db.withSession("first-primary"), address, tx.nonce);
    const claim = nonce.claim(tx.hash, "observe");
    if (dance) {
      try {
        await db.batch([
          db.prepare(`INSERT INTO transaction_guards(guard_id,valid) SELECT ?,0 WHERE NOT (${dance.sql})`)
            .bind(mark + slot + ":check", ...dance.values),
          claim,
        ]);
      } catch (error) {
        if (!await db.withSession("first-primary").prepare(`SELECT 1 WHERE ${dance.sql}`).bind(...dance.values).first()) return;
        throw error;
      }
    } else await claim.run();
    if ((await nonce.owner()) !== tx.hash) return;
  }
  // Serialize the final dispatch decision with removal, after every other await.
  if (dance) {
    const authorized = await db.prepare(`UPDATE transaction_guards SET valid=1 WHERE guard_id=? AND ${dance.sql}`)
      .bind(mark + slot, ...dance.values).run();
    if (authorized.meta.changes !== 1) return;
  }
  console.warn(JSON.stringify({ event: "publication_bytes_resent", ...line }));
  try {
    await client.sendRawTransaction({ serializedTransaction: tx.raw });
  } catch {
    /* The next run reads what became of this hash. */
  }
}

/** The confirmed head, and the configuration the Directory has there. */
export async function presentRevision({ client, profile, config }: PostingPorts) {
  const head = await verifiedPostsHead(client, profile, config);
  const community = await client.readContract({
    address: config.directory,
    abi: directoryAbi,
    functionName: "getCommunity",
    args: [config.communityId],
    blockNumber: head,
  });
  return { head, present: BigInt(community.configurationRevision) };
}

export async function decideResend(
  tx: StoredTransaction,
  present: bigint,
  ports: PostingPorts,
  now: number,
  claimed = false,
) {
  let permission: PostingPorts["ownerGrant"];
  try {
    // Checks the owner's signature and its window on the chain's state.
    insist(ports.beforeBroadcast, "owner_authorization_outside_window", 403);
    await ports.beforeBroadcast({} as ExternalOperation);
    permission = ports.ownerGrant;
  } catch (error) {
    if (!(error instanceof CommunityError && error.code === "owner_authorization_outside_window"))
      throw error;
  }
  return resendDecision({
    signedRevision: tx.revision,
    presentRevision: present,
    permission,
    now: Math.floor(now / 1000),
    claimed,
  });
}

/** A nonce belongs to one signed transaction for ever. If that one was lost and
 * the configuration then changed, nobody can post any more: it cannot succeed,
 * and nothing else may use its nonce. Sending the same bytes again lets the
 * contract refuse them, which uses the nonce up. Never signs anything. */
export async function freeOutdatedNonce(
  ports: PostingPorts,
  {
    clock = Date.now,
    history = async () => [],
    danceVerifier,
  }: {
    clock?: () => number;
    history?: () => Promise<readonly CommunityConfig[]>;
    /** The Dance contract this installation is pinned to. */
    danceVerifier?: Address;
  } = {},
) {
  const { client, config } = ports;
  const errors: unknown[] = [];
  const posts: { post: StoredPost; tx: StoredTransaction }[] = [];
  await markPostedSongs(ports).catch((error: unknown) => errors.push(error));
  await dropOldResends(ports.db, clock()).catch((error: unknown) => errors.push(error));
  for (const post of await outdatedPosts(ports)) {
    try {
      const tx = await stored(post, ports, danceVerifier);
      if (tx.revision < BigInt(config.configurationRevision)) posts.push({ post, tx });
    } catch (error) {
      errors.push(error);
    }
  }
  if (posts.length) {
    const read = () => presentRevision(ports);
    const decide = (tx: StoredTransaction, present: bigint) =>
      decideResend(tx, present, ports, clock());
    const { head, present } = await read();
    // The one that holds the open nonce comes first. The others take turns.
    const next = await client.getTransactionCount({ address: config.publisher, blockTag: "latest" });
    const first = posts.filter(({ tx }) => tx.nonce === next && tx.from === config.publisher);
    const others = posts.filter((entry) => !first.includes(entry));
    const start = others.length ? (Math.floor(clock() / 60_000) * POSTS_PER_RUN) % others.length : 0;
    const turn = [...others.slice(start), ...others.slice(0, start)].slice(0, POSTS_PER_RUN);
    for (const { post, tx } of [...first, ...turn]) {
      try {
        if (tx.revision >= present) continue;
        const end = post.kind === "video_hide" ? null : await outcome(tx, ports, head);
        if (end) {
          if (post.kind === "song") await closeSong(post, tx, ports, end, clock(), await history());
          else if (post.kind === "dance") await closeDance(post, tx, ports, end);
          else await closeVideo(post, tx, ports, end);
          continue;
        }
        const decision = await decide(tx, present);
        if (decision.kind === "send")
          await resendStored(post, tx, ports, head, clock(), decision.reason, async () =>
            decide(tx, (await read()).present));
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (errors.length > 1) throw new AggregateError(errors, "outdated_posts_failed");
  if (errors.length) throw errors[0];
}
