// A post is confirmed one block below the newest one, minutes before a safe
// block has it. Until then the network can replace its block and leave it out.
// Its nonce stays its own for ever, so nobody else could post, and its author
// would read that it is published. The site sends the very same signed bytes
// again. Nothing here signs anything.
import {
  TransactionNotFoundError,
  parseTransaction,
  recoverTransactionAddress,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionSerializedLegacy,
} from "viem";
import { amount, canonical, insist, object, token } from "../packages/community/common.ts";
import { outdatedPosted } from "../packages/community/outdated-posted.ts";
import type { PostingPorts } from "../packages/community/publication-posting.ts";
import type { PublicationJob } from "../packages/community/publication-store.ts";
import { publisherNonce } from "../packages/community/publisher-nonce.ts";
import type { MediaRecord } from "../packages/community-media/contracts.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { terminal } from "../packages/community-media/validation.ts";
import {
  decideResend,
  heldFee,
  postTables,
  presentRevision,
  receiptOf,
  resendStored,
  stored,
  type StoredPost,
  type StoredTransaction,
} from "./outdated-publisher-nonce.ts";

/** Posts of an earlier configuration looked at in one run. */
const REFUSED_PER_RUN = 20;
/** Durable: this post was confirmed once and has to be sent again. */
const replacedMark = (hash: string) => `replaced-post:${hash}`;

/** How many transactions of a publisher a safe block has. It only grows, so a
 * post below it is never asked about again. Kept per database, in memory. */
const safeCounts = new WeakMap<D1Database, Map<string, number>>();
const knownSafe = (db: D1Database, publisher: string) =>
  safeCounts.get(db)?.get(publisher.toLowerCase());
async function readSafeCount(db: D1Database, client: PublicClient, publisher: Address) {
  const count = Math.max(
    await client.getTransactionCount({ address: publisher, blockTag: "safe" }),
    knownSafe(db, publisher) ?? 0,
  );
  if (!safeCounts.has(db)) safeCounts.set(db, new Map());
  safeCounts.get(db)!.set(publisher.toLowerCase(), count);
  return count;
}

/** Whether the chain has lost a post that this site recorded as confirmed.
 * Asks only until a safe block has it. A failed read is no answer. */
export async function postGone(db: D1Database, client: PublicClient, preparedPost: string) {
  const { replay } = JSON.parse(preparedPost) as {
    replay: { kind: string; signedTransaction: TransactionSerializedLegacy; transactionHash: Hex };
  };
  if (replay.kind !== "same_signed_transaction") return false;
  const { nonce } = parseTransaction(replay.signedTransaction),
    publisher = await recoverTransactionAddress({ serializedTransaction: replay.signedTransaction });
  if (nonce === undefined || nonce < (knownSafe(db, publisher) ?? 0)) return false;
  try {
    const receipt = await receiptOf({ client }, replay.transactionHash);
    if (!receipt || receipt.status === "reverted") return true;
    await readSafeCount(db, client, publisher);
  } catch {
    /* The record stands until the chain answers. */
  }
  return false;
}

/** Whether this post was confirmed once and is being sent again. */
export async function sentAgain(db: D1Database, preparedPost: string) {
  const { replay } = JSON.parse(preparedPost) as { replay: { transactionHash?: Hex } };
  return !!replay.transactionHash && marked(db, replay.transactionHash);
}
async function marked(db: D1Database, hash: Hex) {
  return !!(await db
    .withSession("first-primary")
    .prepare("SELECT 1 AS found FROM transaction_guards WHERE guard_id=?")
    .bind(replacedMark(hash))
    .first());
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
    .bind(prefix.length + 1, prefix, prefix.slice(0, -1) + ";")
    .first<number>("n");
}

type SongRow = StoredPost & { status: string } &
  Pick<PublicationJob, "phase" | "progress_json" | "revision" | "lease_until">;
type Found =
  | { post: StoredPost; confirmed: boolean; song: SongRow }
  | { post: StoredPost; confirmed: boolean; media: MediaRecord }
  | { post: StoredPost; confirmed: boolean };

/** The one record that keeps the signed post with this hash. */
async function postOf(ports: PostingPorts, hash: Hex): Promise<Found | null> {
  const { communityId } = ports.config,
    db = ports.db.withSession("first-primary"),
    present = await postTables(ports);
  const song = await db
    .prepare(
      `SELECT 'song' AS kind,e.job_id AS id,e.operation_id,e.request_hash,e.prepared_json,e.status,
         j.phase,j.progress_json,j.revision,j.lease_until
       FROM external_operations e JOIN publication_jobs j ON j.job_id=e.job_id
       WHERE e.step='publication' AND json_extract(e.prepared_json,'$.replay.transactionHash')=?`,
    )
    .bind(hash)
    .first<SongRow>();
  if (song) {
    const { kind, id, operation_id, request_hash, prepared_json } = song;
    return { post: { kind, id, operation_id, request_hash, prepared_json }, confirmed: song.status === "confirmed", song };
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
        create = row.kind === "video_create",
        { operation_id, request_hash, prepared_json } = (create ? journal.operation : journal.hide)!;
      return {
        post: { ...row, operation_id, request_hash, prepared_json },
        confirmed: create ? !!journal.transactionHash : !!journal.removed,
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
      return { post, confirmed: status === "latest" };
    }
  }
  return null;
}

/** The lost inclusion cost nothing, so its fee is held again until the next
 * receipt says what the post really cost. */
async function holdFeeAgain(post: StoredPost, ports: PostingPorts, tx: StoredTransaction) {
  const held = await heldFee(post, ports, tx.maximumFee);
  if (held?.status !== "settled") return;
  const { scope, period, asset } = held.key,
    id = post.operation_id + ":fee",
    row = await ports.db
      .withSession("first-primary")
      .prepare(
        `SELECT b.reserved,b.spent,b.version,r.amount,r.actual FROM spending_budgets b
         JOIN spending_reservations r ON r.scope=b.scope AND r.period=b.period AND r.asset=b.asset
         WHERE r.reservation_id=? AND r.status='settled' AND b.scope=? AND b.period=? AND b.asset=?`,
      )
      .bind(id, scope, period, asset)
      .first<{ reserved: string; spent: string; version: number; amount: string; actual: string }>();
  if (!row) return;
  insist(amount(row.spent) >= amount(row.actual), "budget_invariant_failed", 503);
  const guard = token();
  // Another change of this budget makes the guard fail; the next run repeats it.
  await ports.db.batch([
    ports.db
      .prepare(
        `INSERT INTO transaction_guards(guard_id,valid) VALUES(?,CASE WHEN
           EXISTS(SELECT 1 FROM spending_budgets WHERE scope=? AND period=? AND asset=? AND version=?) AND
           EXISTS(SELECT 1 FROM spending_reservations WHERE reservation_id=? AND scope=? AND period=? AND asset=? AND status='settled')
         THEN 1 ELSE 0 END)`,
      )
      .bind(guard, scope, period, asset, row.version, id, scope, period, asset),
    ports.db
      .prepare("UPDATE spending_budgets SET reserved=?,spent=?,version=version+1 WHERE scope=? AND period=? AND asset=?")
      .bind(
        (amount(row.reserved) + amount(row.amount)).toString(),
        (amount(row.spent) - amount(row.actual)).toString(),
        scope, period, asset,
      ),
    ports.db
      .prepare("UPDATE spending_reservations SET status='reserved',actual=NULL WHERE reservation_id=? AND scope=? AND period=? AND asset=?")
      .bind(id, scope, period, asset),
    ports.db.prepare("DELETE FROM transaction_guards WHERE guard_id=?").bind(guard),
  ]);
}

/** Opens the record of a confirmed post again, so that its author does not read
 * that it is published. Its own steps then confirm it from the new receipt, or
 * end it when the contract refuses it. False while somebody else works on it. */
async function reopen(found: Found, tx: StoredTransaction, ports: PostingPorts, outdated: boolean, now: number) {
  const { post } = found, { db } = ports;
  if ("song" in found) {
    const { phase, progress_json, revision, lease_until } = found.song;
    if (lease_until > now) return false;
    if (!["publication", "catalog_confirm", "uncertain", "published"].includes(phase)) return true;
    const { publication, catalog_confirm, receiptCheck, resumePhase, ...progress } = object(JSON.parse(progress_json));
    // Its catalogue entry is still open and already names this very post, with
    // the receipt it had. That step goes on by itself once the post is back.
    if (!outdated && (phase === "uncertain" ? resumePhase : phase) === "catalog_confirm") return true;
    await holdFeeAgain(post, ports, tx);
    const [opened] = await db.batch([
      db
        .prepare(
          `UPDATE publication_jobs SET phase='uncertain',error_code='external_result_uncertain',progress_json=?,
             due_at=?,lease_token=NULL,lease_until=0,updated_at=?,revision=revision+1
           WHERE job_id=? AND revision=? AND lease_until<=?
             AND EXISTS(SELECT 1 FROM external_operations WHERE operation_id=? AND status='confirmed')`,
        )
        .bind(canonical({ ...progress, resumePhase: "publication" }), now + 60_000, now, post.id, revision, now, post.operation_id),
      db
        .prepare(
          `UPDATE external_operations SET status='uncertain',error_code='external_result_uncertain',result_json=NULL,provider_id=NULL,completed_at=NULL
           WHERE operation_id=? AND status='confirmed'
             AND EXISTS(SELECT 1 FROM publication_jobs WHERE job_id=? AND revision=? AND phase='uncertain')`,
        )
        .bind(post.operation_id, post.id, revision + 1),
      // It may already say that a song of an earlier configuration is posted.
      db.prepare("DELETE FROM transaction_guards WHERE guard_id=?").bind(outdatedPosted(post.operation_id)),
    ]);
    return opened!.meta.changes === 1;
  }
  if ("media" in found) {
    const { media } = found, journal = media.videoPost!;
    await holdFeeAgain(post, ports, tx);
    await new MediaRepository(db, ports.config.communityId).save(media, {
      // A removal that has ended is taken up again by the sweep.
      ...(terminal(media) ? { erasePending: true } : { state: "publishing" as const }),
      videoPost: {
        ...journal,
        ...(terminal(media) ? { removed: false } : {}),
        ...(post.kind === "video_create" ? { transactionHash: undefined } : {}),
      },
    });
    return true;
  }
  // The next one frees the nonce of a Dance command of an earlier configuration.
  if (outdated)
    await db.prepare("UPDATE dance_outbox SET status='unknown' WHERE command_id=? AND status='latest'").bind(post.id).run();
  return true;
}

const say = (post: StoredPost, tx: StoredTransaction) =>
  console.warn(JSON.stringify({
    event: "publication_block_replaced", kind: post.kind, id: post.id, transactionHash: tx.hash, nonce: tx.nonce,
  }));

/** Finds a confirmed post that the network has lost, and sends it again until a
 * safe block has it. The lowest lost nonce comes first; the next one follows in
 * the next run. A site whose posts are all safe asks the chain nothing. */
export async function restoreReplacedPosts(
  ports: PostingPorts,
  { clock = Date.now, danceVerifier }: { clock?: () => number; danceVerifier?: Address } = {},
) {
  const { client, db, config } = ports, address = config.publisher,
    highest = await highestNonce(db, address), before = knownSafe(db, address);
  if (highest === null || highest < (before ?? 0)) return;
  const safe = await readSafeCount(db, client, address),
    open = await client.getTransactionCount({ address, blockTag: "latest" }),
    owner = (nonce: number) => publisherNonce(db.withSession("first-primary"), address, nonce).owner();
  let read: Awaited<ReturnType<typeof presentRevision>> | undefined;
  const current = async () => (read ??= await presentRevision(ports));

  // The network may take a post in again behind a new configuration. The
  // contract has refused it then, and its own steps end it by that receipt.
  for (let nonce = before ?? safe; nonce < Math.min(open, (before ?? safe) + REFUSED_PER_RUN); nonce++) {
    const hash = await owner(nonce), found = hash && await postOf(ports, hash);
    if (!found || !found.confirmed) continue;
    const tx = await stored(found.post, ports, danceVerifier);
    if (tx.revision >= BigInt(config.configurationRevision) || tx.revision >= (await current()).present) continue;
    const receipt = await receiptOf(ports, tx.hash);
    if (receipt?.status !== "reverted" || receipt.blockNumber > (await current()).head) continue;
    say(found.post, tx);
    await reopen(found, tx, ports, true, clock());
  }

  if (open > highest) return;
  const hash = await owner(open), found = hash && await postOf(ports, hash);
  // One that was never confirmed belongs to its ordinary run.
  if (!found || !(found.confirmed || await marked(db, hash))) return;
  const tx = await stored(found.post, ports, danceVerifier);
  if (tx.from !== address || await receiptOf(ports, tx.hash)) return;
  try {
    await client.getTransaction({ hash: tx.hash });
    return; // The network still has it and will take it in again.
  } catch (error) {
    if (!(error instanceof TransactionNotFoundError)) throw error;
  }
  const { head, present } = await current();
  // A node that lags behind proves nothing.
  if (tx.revision > present) return;
  const outdated = tx.revision < present;
  if (found.confirmed) {
    await db
      .prepare("INSERT INTO transaction_guards(guard_id,valid) VALUES(?,1) ON CONFLICT DO NOTHING")
      .bind(replacedMark(tx.hash))
      .run();
    say(found.post, tx);
    if (!(await reopen(found, tx, ports, outdated, clock()))) return;
  }
  // Open again, it is one of the posts that freeOutdatedNonce ends.
  if (outdated) return;
  const decide = (revision: bigint) => decideResend(tx, revision, ports, clock(), true),
    decision = await decide(present);
  if (decision.kind === "send")
    await resendStored(found.post, tx, ports, head, clock(), decision.reason, async () =>
      decide((await presentRevision(ports)).present), true);
}
