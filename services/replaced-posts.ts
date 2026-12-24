// A post is confirmed one block below the newest one, minutes before a safe
// block has it. Until then the network can replace its block: the post is lost,
// stands in another block, or comes back where the contract refuses it. Its
// nonce stays its own for ever, so a lost one would stop every later post.
//
// The records of a post are left as they are. The tick looks at every post by its
// nonce until a safe block has it, and how far it got is kept in the database.
// A lost post is sent again with the very same signed bytes, one that moved gets
// its new receipt, and one that is refused for good ends. Nothing here signs.
import {
  parseTransaction,
  recoverTransactionAddress,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type TransactionSerializedLegacy,
} from "viem";
import { amount, canonical, insist, object, token } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { outdatedPosted } from "../packages/community/outdated-posted.ts";
import { observePublication, type FirstPublication } from "../packages/community/post-chain.ts";
import type { PostingPorts } from "../packages/community/publication-posting.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";
import { publisherNonce } from "../packages/community/publisher-nonce.ts";
import type { MediaRecord, VideoOperation } from "../packages/community-media/contracts.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { terminal } from "../packages/community-media/validation.ts";
import {
  decideResend,
  heldFee,
  OUTDATED_SONG,
  outcome,
  postTables,
  presentRevision,
  receiptOf,
  resendStored,
  settle,
  stored,
  type StoredPost,
  type StoredTransaction,
} from "./outdated-publisher-nonce.ts";

/** Posts looked at in one run. The next run goes on after them. */
const POSTS_PER_RUN = 20;
/** This post is lost and is being sent again. Kept until it is back or ended. */
const LOST = "lost-post:";
/** How many posts of a publisher, counted by nonce, need no more looking after. */
const settledPrefix = (publisher: string) => `settled-posts:6343:${publisher.toLowerCase()}:`;
const settledId = (publisher: string, count: number) => settledPrefix(publisher) + String(count).padStart(16, "0");
/** The character after ":", so a key range covers one prefix. */
const after = (prefix: string) => prefix.slice(0, -1) + ";";

async function settledPosts(db: D1Database, publisher: string) {
  const prefix = settledPrefix(publisher), id = await db
    .withSession("first-primary")
    .prepare("SELECT max(guard_id) AS id FROM transaction_guards WHERE guard_id>=? AND guard_id<?")
    .bind(prefix, after(prefix))
    .first<string>("id");
  return id ? Number(id.slice(prefix.length)) : 0;
}

/** Whether the chain does not have a post that this site recorded as confirmed.
 * Asks only until the tick has settled it. A failed read is no answer. */
export async function postGone(db: D1Database, client: PublicClient, preparedPost: string) {
  const { replay } = JSON.parse(preparedPost) as {
    replay: { kind: string; signedTransaction: TransactionSerializedLegacy; transactionHash: Hex };
  };
  if (replay.kind !== "same_signed_transaction") return false;
  const { nonce } = parseTransaction(replay.signedTransaction),
    publisher = await recoverTransactionAddress({ serializedTransaction: replay.signedTransaction });
  if (nonce === undefined || nonce < (await settledPosts(db, publisher))) return false;
  try {
    return (await receiptOf({ client }, replay.transactionHash))?.status !== "success";
  } catch {
    return false; // The record stands until the chain answers.
  }
}

/** The highest nonce that a signed transaction of this publisher owns. */
async function highestNonce(db: D1Database, publisher: Address) {
  const prefix = `publisher:6343:${publisher.toLowerCase()}:nonce:`;
  return db
    .withSession("first-primary")
    .prepare(
      `SELECT max(CAST(substr(guard_id,?1,instr(substr(guard_id,?1),':')-1) AS INTEGER)) AS n
       FROM transaction_guards WHERE guard_id>=?2 AND guard_id<?3`,
    )
    .bind(prefix.length + 1, prefix, after(prefix))
    .first<number>("n");
}

/** `confirmed`: the site has recorded that the chain has it. `ended`: its
 * refusal is recorded, or its own steps take care of it. */
type Found = { post: StoredPost; confirmed: boolean; ended: boolean } & (
  | { song: ExternalOperation }
  | { media: MediaRecord }
  | { dance: string }
);

/** The one record that keeps the signed post with this hash. */
async function postOf(ports: PostingPorts, hash: Hex): Promise<Found | null> {
  const { communityId } = ports.config,
    db = ports.db.withSession("first-primary"),
    present = await postTables(ports);
  const song = await db
    .prepare("SELECT * FROM external_operations WHERE step='publication' AND json_extract(prepared_json,'$.replay.transactionHash')=?")
    .bind(hash)
    .first<ExternalOperation>();
  if (song) {
    const { job_id, operation_id, request_hash, prepared_json, status } = song;
    return {
      post: { kind: "song", id: job_id, operation_id, request_hash, prepared_json: prepared_json! },
      confirmed: status === "confirmed", ended: status === "failed", song,
    };
  }
  if (present.has("community_media")) {
    const holds = (key: string) =>
      `json_extract(json_extract(body,'$.videoPost.${key}.prepared_json'),'$.replay.transactionHash')=?1`;
    const row = await db
      .prepare(
        `SELECT id,CASE WHEN ${holds("operation")} THEN 'video_create' ELSE 'video_hide' END AS kind
         FROM community_media WHERE community_id=?2 AND (${holds("operation")} OR ${holds("hide")})`,
      )
      .bind(hash, communityId)
      .first<{ id: string; kind: "video_create" | "video_hide" }>();
    if (row) {
      const media = await new MediaRepository(ports.db, communityId).get(row.id),
        journal = media.videoPost!,
        create: (VideoOperation & { revertedHash?: string }) | undefined = journal.operation,
        isCreate = row.kind === "video_create",
        { operation_id, request_hash, prepared_json } = (isCreate ? create : journal.hide)!;
      return {
        post: { ...row, operation_id, request_hash, prepared_json },
        confirmed: isCreate ? !!journal.transactionHash : !!journal.removed,
        // A removal that is not finished is repeated by the video's own sweep.
        ended: isCreate ? !!create?.revertedHash : !journal.removed,
        media,
      };
    }
  }
  if (present.has("dance_transaction_attempts")) {
    const command = await db
      .prepare(
        `SELECT 'dance' AS kind,a.command_id AS id,a.command_id AS operation_id,'' AS request_hash,
           json_object('replay',json_object('signedTransaction',a.raw_transaction,'transactionHash',a.transaction_hash),
             'payload',json(b.payload_json)) AS prepared_json,b.status
         FROM dance_transaction_attempts a JOIN dance_outbox b ON b.command_id=a.command_id
         WHERE b.community_id=? AND b.kind='canonical_v2' AND a.transaction_hash=?`,
      )
      .bind(communityId, hash)
      .first<StoredPost & { status: string }>();
    if (command) {
      const { status, ...post } = command;
      return { post, confirmed: status === "latest", ended: status === "canceled", dance: status };
    }
  }
  return null;
}

/** The first inclusion cost nothing once it was replaced. The receipt that
 * counts says what the post cost, and the owner's limit counts it once. */
async function correctFee(post: StoredPost, tx: StoredTransaction, ports: PostingPorts, cost: bigint) {
  if (post.kind === "dance") return;
  const held = await heldFee(post, ports, tx.maximumFee);
  if (held?.status !== "settled") return;
  const { scope, period, asset } = held.key, id = post.operation_id + ":fee", keys = [scope, period, asset],
    row = await ports.db
      .withSession("first-primary")
      .prepare(
        `SELECT b.spent,b.version,r.actual FROM spending_budgets b
         JOIN spending_reservations r ON r.scope=b.scope AND r.period=b.period AND r.asset=b.asset
         WHERE r.reservation_id=? AND r.status='settled' AND b.scope=? AND b.period=? AND b.asset=?`,
      )
      .bind(id, ...keys)
      .first<{ spent: string; version: number; actual: string }>();
  insist(row, "reservation_missing", 409);
  if (amount(row.actual) === cost) return;
  insist(amount(row.spent) >= amount(row.actual), "budget_invariant_failed", 503);
  const guard = token();
  // Another change of this budget makes the guard fail; the next run repeats it.
  await ports.db.batch([
    ports.db
      .prepare(
        `INSERT INTO transaction_guards(guard_id,valid) VALUES(?,CASE WHEN
           EXISTS(SELECT 1 FROM spending_budgets WHERE scope=? AND period=? AND asset=? AND version=?) AND
           EXISTS(SELECT 1 FROM spending_reservations WHERE reservation_id=? AND scope=? AND period=? AND asset=? AND status='settled' AND actual=?)
         THEN 1 ELSE 0 END)`,
      )
      .bind(guard, ...keys, row.version, id, ...keys, row.actual),
    ports.db
      .prepare("UPDATE spending_budgets SET spent=?,version=version+1 WHERE scope=? AND period=? AND asset=?")
      .bind((amount(row.spent) - amount(row.actual) + cost).toString(), ...keys),
    ports.db
      .prepare("UPDATE spending_reservations SET actual=? WHERE reservation_id=? AND scope=? AND period=? AND asset=?")
      .bind(cost.toString(), id, ...keys),
    ports.db.prepare("DELETE FROM transaction_guards WHERE guard_id=?").bind(guard),
  ]);
}

/** A post in another block than its record says. Its own next steps compare the
 * record with the chain, so an open catalogue entry needs the new receipt. */
async function renewReceipt(
  { post, song }: Extract<Found, { song: unknown }>,
  tx: StoredTransaction,
  ports: PostingPorts,
  history: () => Promise<readonly CommunityConfig[]>,
) {
  const config = tx.revision === BigInt(ports.config.configurationRevision)
      ? ports.config
      : (await history()).find((entry) => BigInt(entry.configurationRevision) === tx.revision),
    { publication } = JSON.parse(song.request_json) as { publication: FirstPublication };
  insist(config, "publication_configuration_missing", 503);
  const value = await observePublication(ports.client, ports.profile, config, tx.hash, config.publisher, publication);
  insist(value, "publication_pending", 503);
  await ports.db
    .prepare("UPDATE external_operations SET result_json=? WHERE operation_id=? AND status='confirmed' AND result_json=?")
    .bind(canonical(value), post.operation_id, song.result_json)
    .run();
}

/** The contract has refused the post in a safe block, so it can never post
 * again. Its record ends, and its author may start again. */
async function end(found: Found, tx: StoredTransaction, ports: PostingPorts, cost: bigint, now: number) {
  const { post } = found, { db } = ports;
  await correctFee(post, tx, ports, cost);
  await settle(post, tx, ports, cost);
  if ("song" in found) {
    await db.batch([
      db
        .prepare(
          `UPDATE external_operations SET status='failed',error_code=?,result_json=?,provider_id=?,completed_at=?
           WHERE operation_id=? AND status IN ('running','uncertain','confirmed')`,
        )
        .bind(OUTDATED_SONG, canonical({ kind: "rejected", code: OUTDATED_SONG, providerId: tx.hash,
          value: { transactionHash: tx.hash, cost: cost.toString() } }), tx.hash, now, post.operation_id),
      db
        .prepare(
          `UPDATE external_operations SET status='failed',error_code=?,completed_at=?
           WHERE job_id=? AND step='catalog_confirm' AND status<>'confirmed'`,
        )
        .bind(OUTDATED_SONG, now, post.id),
      db
        .prepare(
          `UPDATE publication_jobs SET phase='failed',error_code=?,lease_token=NULL,lease_until=0,updated_at=?,revision=revision+1
           WHERE job_id=? AND phase<>'failed'`,
        )
        .bind(OUTDATED_SONG, now, post.id),
      // It may already say that a song of an earlier configuration is posted.
      db.prepare("DELETE FROM transaction_guards WHERE guard_id=?").bind(outdatedPosted(post.operation_id)),
    ]);
  } else if ("media" in found) {
    const { media } = found, journal = media.videoPost!, videos = new MediaRepository(db, ports.config.communityId);
    if (post.kind === "video_create") {
      const refused: VideoOperation & { revertedHash: Hex } = { ...journal.operation!, revertedHash: tx.hash };
      await videos.save(media, {
        // There is nothing left to remove. A removal that was sent keeps its
        // nonce, so it is looked after like one that is finished.
        videoPost: { ...journal, transactionHash: undefined, operation: refused, ...(journal.hide ? { removed: true } : {}) },
        ...(terminal(media) ? {} : { state: "expired" as const, erasePending: true, error: OUTDATED_SONG }),
      });
    } else if (journal.transactionHash) {
      // The video is still there. The sweep signs its removal anew.
      await videos.save(media, { videoPost: { ...journal, removed: false }, erasePending: true });
    }
  } else
    await db.prepare("UPDATE dance_outbox SET status='canceled' WHERE command_id=? AND status IN ('unknown','latest')").bind(post.id).run();
}

const say = (event: string, post: StoredPost, transactionHash: Hex, nonce: number) =>
  console.warn(JSON.stringify({ event, kind: post.kind, id: post.id, transactionHash, nonce }));

/** Brings every post that no safe block has yet to its end. The lowest lost
 * nonce is sent first, and the next one in a later run. A site whose posts are
 * all settled asks the chain nothing. */
export async function restoreReplacedPosts(
  ports: PostingPorts,
  { clock = Date.now, history = async () => [], danceVerifier }: {
    clock?: () => number;
    history?: () => Promise<readonly CommunityConfig[]>;
    danceVerifier?: Address;
  } = {},
) {
  const { client, db } = ports, address = ports.config.publisher,
    [highest, settled] = await Promise.all([highestNonce(db, address), settledPosts(db, address)]);
  if (highest === null || highest < settled) return;
  const { head, present } = await presentRevision(ports),
    [safe, open] = await Promise.all((["safe", "latest"] as const).map((blockTag) =>
      client.getTransactionCount({ address, blockTag }))) as [number, number],
    owner = (nonce: number) => publisherNonce(db.withSession("first-primary"), address, nonce).owner(),
    lost = new Set((await db.withSession("first-primary")
      .prepare("SELECT guard_id FROM transaction_guards WHERE guard_id>=? AND guard_id<?")
      .bind(LOST, after(LOST)).all<{ guard_id: string }>()).results.map((row) => row.guard_id.slice(LOST.length))),
    errors: unknown[] = [];

  /** True once nothing about this nonce is open. It is final below `safe`. */
  const look = async (nonce: number, final: boolean) => {
    const hash = await owner(nonce), found = hash && await postOf(ports, hash);
    if (!found || found.ended) return true;
    const receipt: TransactionReceipt | null = await receiptOf(ports, hash);
    if (!receipt || receipt.blockNumber > head) return false;
    const refused = receipt.status === "reverted";
    // The network could still take a refused post in again where it succeeds.
    if (refused && !final) return false;
    const { post, confirmed } = found,
      moved = "song" in found && confirmed &&
        object(JSON.parse(found.song.result_json!)).blockHash !== receipt.blockHash;
    if (refused || moved || lost.has(hash)) {
      const tx = await stored(post, ports, danceVerifier), result = await outcome(tx, ports, head);
      if (!result || result.refused !== refused) return false;
      if (refused) {
        await end(found, tx, ports, result.cost, clock());
        say("publication_refused", post, hash, nonce);
      } else {
        if (moved) await renewReceipt(found, tx, ports, history);
        if (confirmed) await correctFee(post, tx, ports, result.cost);
      }
      await db.prepare("DELETE FROM transaction_guards WHERE guard_id=?").bind(LOST + hash).run();
    }
    if (!refused && "dance" in found && !confirmed)
      await db.prepare("UPDATE dance_outbox SET status='latest' WHERE command_id=? AND status='unknown'").bind(post.id).run();
    return true;
  };
  let done = settled, unbroken = true;
  for (let nonce = settled; nonce < Math.min(open, settled + POSTS_PER_RUN); nonce++) {
    const final = nonce < safe, over = await look(nonce, final).catch((error: unknown) => {
      errors.push(error);
      return false;
    });
    unbroken &&= final && over;
    if (unbroken) done = nonce + 1;
  }
  if (done > settled) {
    const prefix = settledPrefix(address), id = settledId(address, done);
    await db.batch([
      db.prepare("INSERT INTO transaction_guards(guard_id,valid) VALUES(?,1) ON CONFLICT DO NOTHING").bind(id),
      db.prepare("DELETE FROM transaction_guards WHERE guard_id>=? AND guard_id<?").bind(prefix, id),
    ]);
  }

  // What the site has recorded as confirmed, and the chain has not.
  for (let nonce = open; nonce <= Math.min(highest, open + POSTS_PER_RUN); nonce++) {
    try {
      const hash = await owner(nonce), found = hash && await postOf(ports, hash);
      if (!found || found.ended || !(found.confirmed || "dance" in found) || await receiptOf(ports, hash)) continue;
      const { post } = found;
      if (found.confirmed && !lost.has(hash)) {
        await db.prepare("INSERT INTO transaction_guards(guard_id,valid) VALUES(?,1) ON CONFLICT DO NOTHING").bind(LOST + hash).run();
        say("publication_block_replaced", post, hash, nonce);
      }
      if (nonce !== open) continue;
      const tx = await stored(post, ports, danceVerifier),
        decide = (revision: bigint) => decideResend(tx, revision, ports, clock(), true),
        decision = await decide(present);
      if (decision.kind === "send")
        await resendStored(post, tx, ports, head, clock(), decision.reason, async () =>
          decide((await presentRevision(ports)).present), true);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 1) throw new AggregateError(errors, "replaced_posts_failed");
  if (errors.length) throw errors[0];
}
