// A nonce belongs to one signed post for ever, and that post may be lost at any
// time before a safe block has it: never taken in, or taken in by a block that
// the network then replaced. Every later post would wait behind it for good.
//
// The tick asks the chain about each claimed nonce until a safe block is past
// it: does it have this post, or nothing? With nothing at the open nonce, the
// very same signed bytes go out again. The claim and the chain decide that, and
// never the post's record, which only holds the bytes. What the chain then has
// is written to the record. A refused post ends once a safe block has the
// refusal, and not before. Nothing here signs.
//
// A song whose manifest cannot be read waits, and its nonce with it. If its
// bucket is recorded as lost, the song ends after two failed looks some
// minutes apart. Its hidden post can then go out to use up the nonce.
import {
  parseTransaction,
  recoverTransactionAddress,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionSerializedLegacy,
} from "viem";
import { amount, canonical, CommunityError, insist, object, token } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { fetchPublicIpfs, type IpfsTransport, type PinIntent } from "../packages/community/ipfs.ts";
import { filesLostGuard, postsWithoutFiles } from "../packages/community/lost-files.ts";
import { STORAGE_REPLACED } from "../packages/community/publication.ts";
import { outdatedPosted } from "../packages/community/outdated-posted.ts";
import { observePublication, type FirstPublication } from "../packages/community/post-chain.ts";
import type { PostingPorts } from "../packages/community/publication-posting.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";
import { publisherNonce } from "../packages/community/publisher-nonce.ts";
import type { MediaRecord, VideoOperation } from "../packages/community-media/contracts.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { terminal } from "../packages/community-media/validation.ts";
import { ownerBudgetKey } from "../packages/release/owner-grant.ts";
import {
  ARCHIVED_HIDE,
  closeSong,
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
import { filesGone } from "./unread-files.ts";

/** Posts looked at in one run. The next run goes on after them. */
const POSTS_PER_RUN = 20;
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

/** `confirmed`: the site has recorded that the chain has it. `ended`: its end is
 * recorded. Neither says what the chain has now. */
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
         FROM community_media WHERE community_id=?2 AND (${holds("operation")} OR ${holds("hide")} OR ${ARCHIVED_HIDE})`,
      )
      .bind(hash, communityId)
      .first<{ id: string; kind: "video_create" | "video_hide" }>();
    if (row) {
      const media = await new MediaRepository(ports.db, communityId).get(row.id),
        journal = media.videoPost!,
        create: (VideoOperation & { revertedHash?: string }) | undefined = journal.operation,
        isCreate = row.kind === "video_create",
        archived = isCreate ? undefined : journal.hideHistory?.find(({ operation }) =>
          JSON.parse(operation.prepared_json).replay.transactionHash === hash),
        { operation_id, request_hash, prepared_json } = (isCreate ? create : archived?.operation ?? journal.hide)!;
      return {
        post: { ...row, operation_id, request_hash, prepared_json },
        confirmed: isCreate ? !!journal.transactionHash : !archived && !!(journal.removed || journal.kept),
        ended: isCreate ? !!create?.revertedHash : !!archived,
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
        videoPost: { ...journal, transactionHash: undefined, operation: refused, ...(journal.hide && !journal.kept ? { removed: true } : {}) },
        ...(terminal(media) ? {} : { state: "expired" as const, erasePending: true, error: OUTDATED_SONG }),
      });
    } else if (journal.transactionHash) {
      // The video is still there. The sweep signs its removal anew.
      await videos.save(media, { videoPost: { ...journal, kept: undefined, removed: false }, erasePending: true });
    }
  }
}

const say = (event: string, post: StoredPost, transactionHash: Hex, nonce: number) =>
  console.warn(JSON.stringify({ event, kind: post.kind, id: post.id, transactionHash, nonce }));

/** Whether the song index will be able to read the post. The song itself may be
 * slow to load, or missing for a while: that holds up only its own page. */
export async function manifestReadable(db: D1Database, jobId: string, transport: IpfsTransport = fetch, deadline = Infinity) {
  const progress = object(JSON.parse((await db.withSession("first-primary")
      .prepare("SELECT progress_json FROM publication_jobs WHERE job_id=?").bind(jobId).first<string>("progress_json"))!)),
    { uri, sha256, byteLength } = object(object(progress.pin_manifest).pin) as unknown as PinIntent;
  try {
    await fetchPublicIpfs(uri, sha256, byteLength, transport, undefined, deadline);
    return true;
  } catch (error) {
    // A shortened look is never evidence of permanent loss.
    if (Date.now() >= deadline || !(error instanceof CommunityError && error.code === "public_ipfs_unavailable")) throw error;
    return false;
  }
}

export const postIdOf = (song: Pick<ExternalOperation, "request_json">) =>
  (JSON.parse(song.request_json) as { publication: FirstPublication }).publication.postId;

/** The files of this song are gone for good. Its author may post it again, and
 * its post, which can still go out or is there already, is never shown. `write`
 * makes this one write under a condition. */
export async function loseFiles(
  post: StoredPost, ports: PostingPorts, transactionHash: Hex, nonce: number, now: number,
  write: (statements: D1PreparedStatement[]) => Promise<unknown> = (statements) => ports.db.batch(statements),
) {
  const { db } = ports, { communityId } = ports.config, code = STORAGE_REPLACED,
    postId = await db.prepare("SELECT json_extract(request_json,'$.publication.postId') AS id FROM external_operations WHERE operation_id=?")
      .bind(post.operation_id).first<string>("id");
  insist(postId, "publication_nonce_record_missing", 503);
  await write([
    db.prepare("INSERT INTO transaction_guards(guard_id,valid) VALUES(?,1) ON CONFLICT DO NOTHING")
      .bind(filesLostGuard(communityId, postId)),
    db
      .prepare(
        `UPDATE external_operations SET status='failed',error_code=?,result_json=?,provider_id=?,completed_at=?
         WHERE operation_id=? AND status IN ('running','uncertain','confirmed')`,
      )
      .bind(code, canonical({ kind: "rejected", code, providerId: transactionHash, value: { transactionHash } }),
        transactionHash, now, post.operation_id),
    db
      .prepare(
        `UPDATE external_operations SET status='failed',error_code=?,completed_at=?
         WHERE job_id=? AND step='catalog_confirm' AND status<>'confirmed'`,
      )
      .bind(code, now, post.id),
    db
      .prepare(
        `UPDATE publication_jobs SET phase='failed',error_code=?,lease_token=NULL,lease_until=0,updated_at=?,revision=revision+1
         WHERE job_id=? AND phase<>'failed'`,
      )
      .bind(code, now, post.id),
    db.prepare("DELETE FROM transaction_guards WHERE guard_id=?").bind(outdatedPosted(post.operation_id)),
  ]);
  say("publication_files_lost", post, transactionHash, nonce);
}

/** Goes through the claimed nonces that no safe block is past yet. A site whose
 * posts are all settled asks the chain nothing. */
export async function restoreReplacedPosts(
  ports: PostingPorts,
  { clock = Date.now, history = async () => [], danceVerifier, transport, filesLost = async () => false, onFeeBlocked }: {
    clock?: () => number;
    history?: () => Promise<readonly CommunityConfig[]>;
    danceVerifier?: Address;
    transport?: IpfsTransport;
    /** Whether a file of this song was in a bucket that is recorded as lost. */
    filesLost?: (jobId: string) => Promise<boolean>;
    onFeeBlocked?: () => void;
  } = {},
) {
  const { client, db } = ports, address = ports.config.publisher,
    [highest, settled] = await Promise.all([highestNonce(db, address), settledPosts(db, address)]);
  if (highest === null || highest < settled) return;
  const { head, present } = await presentRevision(ports),
    [safe, open] = await Promise.all((["safe", "latest"] as const).map((blockTag) =>
      client.getTransactionCount({ address, blockTag }))) as [number, number],
    owner = (nonce: number) => publisherNonce(db.withSession("first-primary"), address, nonce).owner(),
    errors: unknown[] = [],
    marked = async (song: ExternalOperation) =>
      (await postsWithoutFiles(db, ports.config.communityId)).has(postIdOf(song)),
    gone = (song: ExternalOperation, readable: boolean) =>
      filesGone(db, { communityId: ports.config.communityId, postId: postIdOf(song), jobId: song.job_id }, readable, clock()),
    indexed = async (song: ExternalOperation) =>
      await db.prepare("SELECT 1 FROM public_post_revisions WHERE community_id=? AND post_id=?")
        .bind(ports.config.communityId, postIdOf(song)).first() !== null;

  /** The chain has used this nonce. Writes what became of its post, and is true
   * once nothing about it is open. It is final below the safe nonce. */
  const record = async (nonce: number, final: boolean) => {
    const hash = await owner(nonce), found = hash && await postOf(ports, hash);
    if (!found) return true;
    const without = "song" in found && await marked(found.song);
    if (final && found.ended && !without) return true;
    const receipt = await receiptOf(ports, hash);
    if (!receipt || receipt.blockNumber > head) return false;
    if (without) {
      // Only its fee is still open.
      const tx = await stored(found.post, ports), result = await outcome(tx, ports, head);
      if (!result) return false;
      await correctFee(found.post, tx, ports, result.cost);
      await settle(found.post, tx, ports, result.cost);
      return true;
    }
    const { post, confirmed, ended } = found, refused = receipt.status === "reverted";
    // Sent before the site was lost, and not known to the copy it returned from.
    // The index has no readable manifest yet. Another gateway may still have it.
    if ("song" in found && !ended && !refused && !(await indexed(found.song)) &&
      (await stored(post, ports)).revision === BigInt(ports.config.configurationRevision) && await filesLost(post.id)) {
      const readable = await manifestReadable(db, post.id, transport, deadline);
      if (await gone(found.song, readable)) await loseFiles(post, ports, hash, nonce, clock());
      if (!readable) return false;
    }
    // The network could still take a refused post in again where it succeeds.
    if (refused && !final) return false;
    if ("dance" in found) {
      const { meta } = await db.prepare("UPDATE dance_outbox SET status=?1 WHERE command_id=?2 AND status IN ('unknown','latest') AND status<>?1")
        .bind(refused ? "canceled" : "latest", post.id).run();
      if (refused && meta.changes) say("publication_refused", post, hash, nonce);
      return true;
    }
    if (!refused && ended) return true;
    const cost = receipt.gasUsed * receipt.effectiveGasPrice,
      fee = await db.withSession("first-primary")
        .prepare("SELECT period,status,actual FROM spending_reservations WHERE reservation_id=? AND asset='post_fee_wei'")
        .bind(post.operation_id + ":fee").first<{ period: string; status: string; actual: string | null }>(),
      moved = "song" in found && confirmed && object(JSON.parse(found.song.result_json!)).blockHash !== receipt.blockHash,
      // A song that was accepted before the owner renewed the permission. Its
      // own run refuses the new window, so what the chain has is written here.
      renewed = "song" in found && !confirmed && !!fee && !!ports.ownerGrant &&
        fee.period !== ownerBudgetKey(ports.ownerGrant, "post_fee_wei").period,
      charged = fee?.status === "settled" && fee.actual !== cost.toString(),
      // The video's own sweep archives a refused removal and signs the next one.
      // It settles this cost too, and cannot while another one stands there.
      sweeps = refused && post.kind === "video_hide" && !confirmed;
    if ((sweeps || (!refused && !moved && !renewed)) && !charged) return true;
    const tx = await stored(post, ports), result = await outcome(tx, ports, head);
    if (!result || result.refused !== refused) return false;
    if (sweeps) {
      await correctFee(post, tx, ports, result.cost);
      return true;
    }
    if (refused) {
      await end(found, tx, ports, result.cost, clock());
      say("publication_refused", post, hash, nonce);
      return true;
    }
    if (charged) await correctFee(post, tx, ports, result.cost);
    if (moved) await renewReceipt(found, tx, ports, history);
    // A node that lags behind may not have it a moment later.
    return !renewed || closeSong(post, tx, ports, result, clock(), [...await history(), ports.config]);
  };
  const deadline = Date.now() + 40_000;
  let done = settled, unbroken = true;
  for (let nonce = settled; nonce < Math.min(open, settled + POSTS_PER_RUN); nonce++) {
    const final = nonce < safe, over = await record(nonce, final).catch((error: unknown) => {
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

  // Only the post at the open nonce can be taken in. The next one follows it.
  try {
    const hash = open <= highest ? await owner(open) : undefined;
    if (hash && !(await receiptOf(ports, hash))) {
      const found = await postOf(ports, hash);
      insist(found, "publication_nonce_record_missing", 503);
      const tx = await stored(found.post, ports, danceVerifier),
        decide = (revision: bigint) => decideResend(tx, revision, ports, clock(), true),
        decision = await decide(present);
      // One of an earlier configuration is refused, so it never reaches the index.
      let ready = true;
      if (decision.kind === "send" && "song" in found && tx.revision === present && !(await marked(found.song))) {
        ready = await manifestReadable(db, found.post.id, transport);
        const given = !ready && await filesLost(found.post.id);
        if ((ready || given) && await gone(found.song, ready)) {
          await loseFiles(found.post, ports, hash, open, clock());
          ready = true; // Nobody is shown it, and it frees its nonce.
        } else if (!ready) say("publication_files_unreadable", found.post, hash, open);
      }
      if (decision.kind === "send" && ready)
        await resendStored(found.post, tx, ports, head, clock(), decision.reason, async () => {
          const again = await decide((await presentRevision(ports)).present);
          // For another reason it has to be looked at from the beginning.
          return again.kind === "send" && again.reason !== decision.reason
            ? { kind: "wait", reason: "configuration_behind" } : again;
        }, true, onFeeBlocked);
    }
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 1) throw new AggregateError(errors, "replaced_posts_failed");
  if (errors.length) throw errors[0];
}
