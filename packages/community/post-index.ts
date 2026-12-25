import { decodeEventLog, type Hex, type PublicClient } from "viem";
import { canonical, CommunityError, insist, token } from "./common.ts";
import { filesLostGuard, postsWithoutFiles, unreadPrefix, unresolvedKey } from "./lost-files.ts";
import { proofsAtOnce } from "./chain.ts";
import type { CommunityConfig } from "./config-manifest.ts";
import { fetchPublicIpfs, type IpfsTransport } from "./ipfs.ts";
import {
  checkPostsDeployment,
  confirmedPostsHeight,
  postsAbi,
  publicationEvent,
  together,
  type PostsProfile,
} from "./post-chain.ts";
import {
  quarantined,
  validatePostForEvent,
  type PublicationEvent,
} from "./post-manifest.ts";

interface Cursor {
  next_block: string;
  checkpoint_hash: string | null;
  /** The next_block of the earlier place, if one is saved. */
  earlier: string | null;
}
export interface IndexedPost {
  community_id: Hex;
  post_id: Hex;
  revision: number;
  author_id: Hex;
  configuration_revision: number;
  manifest_uri: string;
  manifest_sha256: Hex;
  manifest_json: string;
  block_number: string;
  block_hash: Hex;
  transaction_hash: Hex;
  log_index: number;
  quarantined: number;
}
const scanKey = (profile: PostsProfile) => [6343, profile.address];
/** A second saved place, 1,000 to 11,000 blocks behind the first, to go back to
 * when the chain has replaced the first. No reader asks for this key. */
const earlierKey = (profile: PostsProfile) => [6343, `${profile.address}:earlier`];
const EARLIER_BLOCKS = 1_000n,
  EARLIER_RENEWED = 10_000n;
const loadCursor = (db: D1Database, profile: PostsProfile) =>
  db
    .prepare(
      "SELECT next_block,checkpoint_hash,(SELECT next_block FROM chain_scan_state WHERE chain_id=? AND contract_address=?) AS earlier FROM chain_scan_state WHERE chain_id=? AND contract_address=?",
    )
    .bind(...earlierKey(profile), ...scanKey(profile))
    .first<Cursor>();
const savePlace = (
  db: D1Database,
  key: (string | number)[],
  block: bigint,
  hash: string,
) =>
  db
    .prepare(
      "INSERT INTO chain_scan_state(chain_id,contract_address,next_block,checkpoint_hash) VALUES(?,?,?,?) ON CONFLICT(chain_id,contract_address) DO UPDATE SET next_block=excluded.next_block,checkpoint_hash=excluded.checkpoint_hash",
    )
    .bind(...key, (block + 1n).toString(), hash);
/** Writes all of it if the cursor is still this one, and otherwise nothing. */
async function writeFrom(
  db: D1Database,
  profile: PostsProfile,
  cursor: Cursor | null,
  writes: D1PreparedStatement[],
) {
  const guard = token(),
    condition = cursor
      ? "EXISTS(SELECT 1 FROM chain_scan_state WHERE chain_id=? AND contract_address=? AND next_block=? AND checkpoint_hash IS ?)"
      : "NOT EXISTS(SELECT 1 FROM chain_scan_state WHERE chain_id=? AND contract_address=?)",
    args = cursor
      ? [...scanKey(profile), cursor.next_block, cursor.checkpoint_hash]
      : scanKey(profile);
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO transaction_guards(guard_id,valid) VALUES(?,CASE WHEN ${condition} THEN 1 ELSE 0 END)`,
        )
        .bind(guard, ...args),
      ...writes,
      db.prepare("DELETE FROM transaction_guards WHERE guard_id=?").bind(guard),
    ]);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("CHECK constraint failed: valid = 1")
    )
      return false;
    throw error;
  }
}
const onChain = async (client: PublicClient, block: bigint, hash: string) =>
  (await client.getBlock({ blockNumber: block })).hash === hash;
const cursorOnChain = async (client: PublicClient, cursor: Cursor | null) =>
  !cursor?.checkpoint_hash ||
  onChain(client, BigInt(cursor.next_block) - 1n, cursor.checkpoint_hash);

/** Moves a cursor whose block was replaced back to the newest place that is
 * still on the chain: the block of an indexed song, or the earlier place.
 * Everything up to such a block is unchanged, so only what follows is read
 * again. Song rows stay until their blocks are: deleting them here would show an
 * older revision of a song meanwhile. Null when no place is left, and then the
 * index begins again. */
async function placeOnChain(
  db: D1Database,
  client: PublicClient,
  profile: PostsProfile,
  communityId: Hex,
  cursor: Cursor | null,
): Promise<Cursor | null> {
  for (let attempt = 0; cursor && attempt < 4; attempt++) {
    const { results } = await db
      .prepare(
        `SELECT DISTINCT CAST(block_number AS INTEGER) AS block,block_hash AS hash FROM public_post_revisions WHERE community_id IN (?,?) AND CAST(block_number AS INTEGER)<CAST(? AS INTEGER)
         UNION SELECT CAST(next_block AS INTEGER)-1,checkpoint_hash FROM chain_scan_state WHERE chain_id=? AND contract_address=? ORDER BY 1`,
      )
      .bind(communityId, unresolvedKey(communityId), cursor.next_block, ...earlierKey(profile))
      .all<{ block: number; hash: string }>();
    // A block that is on the chain has all earlier ones below it.
    let good = 0;
    for (let bad = results.length; good < bad; ) {
      const middle = (good + bad) >> 1,
        { block, hash } = results[middle]!;
      if (await onChain(client, BigInt(block), hash)) good = middle + 1;
      else bad = middle;
    }
    const place = results[good - 1],
      next = place ? (BigInt(place.block) + 1n).toString() : "0",
      moved = await writeFrom(db, profile, cursor, [
        place
          ? savePlace(db, scanKey(profile), BigInt(place.block), place.hash)
          : db
              .prepare(
                "DELETE FROM chain_scan_state WHERE chain_id=? AND contract_address=?",
              )
              .bind(...scanKey(profile)),
        // An earlier place on the replaced side is none.
        db
          .prepare(
            "DELETE FROM chain_scan_state WHERE chain_id=? AND contract_address=? AND CAST(next_block AS INTEGER)>CAST(? AS INTEGER)",
          )
          .bind(...earlierKey(profile), next),
      ]);
    if (moved)
      console.warn(
        JSON.stringify({
          event: "public_song_index_moved_back",
          fromBlock: (BigInt(cursor.next_block) - 1n).toString(),
          // Null: it begins again.
          toBlock: place ? String(place.block) : null,
        }),
      );
    // When it was not moved, another reader was first.
    cursor = await loadCursor(db, profile);
    if (moved || (await cursorOnChain(client, cursor))) return cursor;
  }
  insist(!cursor, "public_index_progress_changed", 503);
  return null;
}
export const eventFor = (
  row: IndexedPost,
  profile: PostsProfile,
): PublicationEvent => ({
  chainId: 6343,
  postsContract: profile.address,
  communityId: row.community_id,
  postId: row.post_id,
  authorId: row.author_id,
  kind: 0,
  revision: row.revision,
  configurationRevision: row.configuration_revision,
  manifestURI: row.manifest_uri,
  manifestSha256: row.manifest_sha256,
});

// Hidden like a revoked revision, but distinguishable from its JSON null.
// Keep the whole event so historical readers and the next retry can find it.
export const UNRESOLVED = '{"unresolved":true}';

/** Only the current revision can return to the feed. Loss guards belong
 * to the original publication job, never to later revisions. */
export const pendingSongs = (db: D1Database, id: string, retryBefore?: number) =>
  db.withSession("first-primary").prepare(`SELECT ${retryBefore === undefined ? "1" : "p.*"} FROM public_post_revisions p
    WHERE community_id=?1 AND manifest_json=?2 AND (revision>1 OR NOT EXISTS(
      SELECT 1 FROM transaction_guards WHERE guard_id=?3||p.post_id))
    AND NOT EXISTS(SELECT 1 FROM public_post_revisions r WHERE r.community_id IN (?1,?4)
      AND r.post_id=p.post_id AND r.revision>p.revision)
    ${retryBefore === undefined ? "LIMIT 1" : `AND (revision>1 OR NOT EXISTS(
      SELECT 1 FROM transaction_guards WHERE guard_id>=?5||p.post_id||':' AND guard_id<?5||p.post_id||';'
      AND CAST(substr(guard_id,length(?5||p.post_id)+2) AS INTEGER)>?6))
      ORDER BY random() LIMIT 8`}`)
    .bind(unresolvedKey(id), UNRESOLVED, filesLostGuard(id, ""), id,
      ...(retryBefore === undefined ? [] : [unreadPrefix(id), retryBefore]));

/** After a recovery or rewind, restore each revision no longer hidden by
 * a later unreadable one. This runs in the transaction that removed the gap. */
export const revealSongs = (db: D1Database, communityId: string) =>
  db.prepare(`UPDATE public_post_revisions AS r SET community_id=?1 WHERE community_id=?2
    AND manifest_json<>?3 AND NOT EXISTS(SELECT 1 FROM public_post_revisions p
    WHERE p.community_id=?2 AND p.post_id=r.post_id AND p.revision>r.revision AND p.manifest_json=?3)`)
    .bind(communityId, unresolvedKey(communityId), UNRESOLVED);

/** Only scans shorten gateway waits. A retry gets the entire sequence. */
export async function readSongManifest(event: PublicationEvent, config: CommunityConfig,
  transport?: IpfsTransport, deadline?: number) {
  const document = await fetchPublicIpfs(event.manifestURI, event.manifestSha256, 1024 * 1024, transport, undefined, deadline)
    .catch((error: unknown) => {
      if (!(error instanceof CommunityError && error.code === "public_ipfs_unavailable")) throw error;
    });
  if (!document) return undefined;
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(document.bytes));
  return canonical(validatePostForEvent(value, event, config));
}

/** Songs saved in one step, unless a single block holds more. */
const SONGS_AT_ONCE = 100;
/** Bounded, restartable public index. A cursor moves atomically with validated
 * content or a hidden event. If the saved block was replaced, the index returns to
 * a place that is still there. `restarted` says that none was: the saved cursor
 * is gone, and the caller begins again from the first block it needs. */
export async function syncPublicPosts(
  db: D1Database,
  client: PublicClient,
  profile: PostsProfile,
  history: CommunityConfig[],
  current: CommunityConfig,
  transport?: IpfsTransport,
) {
  const head = await confirmedPostsHeight(client, profile, current);
  const restarted = { caughtUp: false, restarted: true, head };
  let cursor = await loadCursor(db, profile);
  // The log search waits: it must start at a place that is on the chain. And
  // only the right contract's chain may move the saved place. The head's hash is
  // read before any search: while it stays, so does every block below it.
  let [, kept, newest] = await together([
    checkPostsDeployment(client, profile, current, head),
    cursorOnChain(client, cursor),
    // Without new blocks there is nothing to compare it with.
    cursor && BigInt(cursor.next_block) > head
      ? undefined
      : client.getBlock({ blockNumber: head }),
  ]);
  if (!kept) {
    cursor = await placeOnChain(db, client, profile, current.communityId, cursor);
    if (!cursor) return restarted;
  }
  let from = cursor ? BigInt(cursor.next_block) : profile.deploymentBlock;
  let deadline = Infinity;
  scan: for (let page = 0; page < 8 && from <= head; page++) {
    if (Date.now() >= deadline) break;
    newest ??= await client.getBlock({ blockNumber: head });
    let to = from + 9999n < head ? from + 9999n : head;
    let [logs, checkpoint] = await together([
      client.getLogs({
        address: profile.address,
        event: postsAbi[3],
        args: { communityId: current.communityId },
        fromBlock: from,
        toBlock: to,
        strict: true,
      }),
      to === head ? newest : client.getBlock({ blockNumber: to }),
    ]);
    // Video revisions share the contract but never enter the song index.
    let songs = logs.filter((log) => log.args.kind === 0);
    if (songs.length > SONGS_AT_ONCE) {
      // The cursor names a block, so a part ends with one. A single block
      // that holds more is taken whole.
      const next = songs[SONGS_AT_ONCE]!.blockNumber;
      to = next > songs[0]!.blockNumber ? next - 1n : next;
      songs = songs.filter((log) => log.blockNumber <= to);
      checkpoint = await client.getBlock({ blockNumber: to });
    }
    const writes: D1PreparedStatement[] = [];
    const lost = songs.length ? await postsWithoutFiles(db, current.communityId) : undefined;
    let lastBlock: bigint | undefined;
    for (const log of songs) {
      // Finish a block once started. Leave untried blocks for the next scan.
      if (log.blockNumber !== lastBlock && Date.now() >= deadline) {
        if (log.blockNumber === from) break scan;
        to = log.blockNumber - 1n;
        checkpoint = await client.getBlock({ blockNumber: to });
        break;
      }
      lastBlock = log.blockNumber;
      const publication = publicationEvent(log.args, profile),
        config = history.find(
          (c) => c.configurationRevision === publication.configurationRevision,
        );
      insist(config, "publication_configuration_missing", 503);
      const block = await client.getBlock({ blockNumber: log.blockNumber });
      insist(block.hash === log.blockHash, "public_post_block_changed", 503);
      const revoked = quarantined(
        publication,
        log.blockNumber,
        history,
        current,
      );
      if (deadline === Infinity) deadline = Date.now() + 12_000;
      const manifest = publication.revision === 1 && lost?.has(publication.postId) ? UNRESOLVED
        : revoked ? "null" : await readSongManifest(publication, config, transport, Date.now() + 5_000) ?? UNRESOLVED;
      // The old fork may have this revision on a later page under the other key.
      writes.push(db.prepare("DELETE FROM public_post_revisions WHERE community_id=? AND post_id=? AND revision=?")
        .bind(unresolvedKey(current.communityId), publication.postId, publication.revision),
        db
          .prepare(
            `INSERT INTO public_post_revisions(community_id,post_id,revision,author_id,configuration_revision,manifest_uri,manifest_sha256,manifest_json,block_number,block_hash,transaction_hash,log_index,quarantined)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(community_id,post_id,revision) DO UPDATE SET author_id=excluded.author_id,configuration_revision=excluded.configuration_revision,manifest_uri=excluded.manifest_uri,manifest_sha256=excluded.manifest_sha256,manifest_json=excluded.manifest_json,block_number=excluded.block_number,block_hash=excluded.block_hash,transaction_hash=excluded.transaction_hash,log_index=excluded.log_index,quarantined=excluded.quarantined`,
          )
          .bind(
            publication.communityId,
            publication.postId,
            publication.revision,
            publication.authorId,
            publication.configurationRevision,
            publication.manifestURI,
            publication.manifestSha256,
            manifest,
            log.blockNumber.toString(),
            log.blockHash,
            log.transactionHash,
            log.logIndex,
            revoked || manifest === UNRESOLVED ? 1 : 0,
          ),
      );
      if (manifest === UNRESOLVED) writes.push(db.prepare(
        "UPDATE public_post_revisions SET community_id=? WHERE community_id=? AND post_id=? AND revision<=?",
      ).bind(unresolvedKey(current.communityId), current.communityId, publication.postId, publication.revision));
    }
    writes.unshift(db.prepare(`DELETE FROM public_post_revisions WHERE community_id IN (?,?)
      AND CAST(block_number AS INTEGER) BETWEEN CAST(? AS INTEGER) AND CAST(? AS INTEGER)`)
      .bind(current.communityId, unresolvedKey(current.communityId), from.toString(), to.toString()));
    writes.push(revealSongs(db, current.communityId));
    insist(
      checkpoint.hash && newest.hash,
      "public_index_block_unavailable",
      503,
    );
    writes.push(savePlace(db, scanKey(profile), to, checkpoint.hash));
    let earlier = cursor?.earlier ?? null;
    const behind = from - 1n - EARLIER_BLOCKS;
    if (
      cursor &&
      behind - BigInt(earlier ?? profile.deploymentBlock) >= EARLIER_RENEWED
    ) {
      // Below a cursor that was just found on the chain, so it was read before.
      const { hash } = await client.getBlock({ blockNumber: behind });
      insist(hash, "public_index_block_unavailable", 503);
      writes.push(savePlace(db, earlierKey(profile), behind, hash));
      earlier = (behind + 1n).toString();
    }
    // Both once more. If the saved block or one of this page was replaced
    // meanwhile, its new songs may not be among these, and the new checkpoint
    // would hide that for good.
    const unchanged = await together([
      cursorOnChain(client, cursor),
      onChain(client, head, newest.hash),
    ]);
    if (
      unchanged.includes(false) ||
      !(await writeFrom(db, profile, cursor, writes))
    ) {
      // Or another reader moved the cursor first, forward or back.
      cursor = await loadCursor(db, profile);
      insist(
        !cursor || cursor.checkpoint_hash,
        "public_index_progress_changed",
        503,
      );
      [kept, newest] = await together([
        cursorOnChain(client, cursor),
        client.getBlock({ blockNumber: head }),
      ]);
      if (!kept)
        cursor = await placeOnChain(db, client, profile, current.communityId, cursor);
      if (!cursor) return restarted;
      from = BigInt(cursor.next_block);
      continue;
    }
    cursor = {
      next_block: (to + 1n).toString(),
      checkpoint_hash: checkpoint.hash,
      earlier,
    };
    from = to + 1n;
  }
  const saved = await loadCursor(db, profile);
  return {
    caughtUp: !!saved && BigInt(saved.next_block) > head,
    restarted: false,
    head,
  };
}
/** Songs a batching client proves at once. Each needs three chain reads. */
const SONG_PROOFS = 16;
/** Cached bytes remain tied to the current confirmed contract state and their
 * canonical block. Private accounts and processing jobs are not feed sources. */
export async function indexedPublicPosts(
  db: D1Database,
  client: PublicClient,
  profile: PostsProfile,
  history: CommunityConfig[],
  current: CommunityConfig,
  head: bigint,
  postId?: string,
) {
  const query = `SELECT r.* FROM public_post_revisions r WHERE r.community_id=? AND CAST(r.block_number AS INTEGER)<=CAST(? AS INTEGER) ${postId ? "AND r.post_id=?" : ""} AND r.revision=(SELECT MAX(p.revision) FROM public_post_revisions p WHERE p.community_id=r.community_id AND p.post_id=r.post_id AND CAST(p.block_number AS INTEGER)<=CAST(? AS INTEGER)) ORDER BY CAST(r.block_number AS INTEGER) DESC,r.log_index DESC LIMIT 100`;
  const rows = await db
      .prepare(query)
      .bind(
        current.communityId,
        head.toString(),
        ...(postId ? [postId] : []),
        head.toString(),
      )
      .all<IndexedPost>();
  const prove = async (row: IndexedPost) => {
    const event = eventFor(row, profile);
    if (quarantined(event, BigInt(row.block_number), history, current))
      return [];
    const [onchain, block, receipt] = await Promise.all([
      client.readContract({
        address: profile.address,
        abi: postsAbi,
        functionName: "getPost",
        args: [current.communityId, row.post_id],
        blockNumber: head,
      }),
      client.getBlock({ blockNumber: BigInt(row.block_number) }),
      client.getTransactionReceipt({ hash: row.transaction_hash }).catch(() => {
        insist(false, "public_post_provenance_unavailable", 503);
      }),
    ]);
    insist(
      block.hash === row.block_hash &&
        onchain.authorId === row.author_id &&
        onchain.kind === 0 &&
        onchain.revision === BigInt(row.revision) &&
        onchain.configurationRevision === BigInt(row.configuration_revision) &&
        onchain.manifestSha256 === row.manifest_sha256 &&
        onchain.manifestURI === row.manifest_uri,
      "public_post_state_changed",
      503,
    );
    insist(receipt, "public_post_provenance_unavailable", 503);
    const log = receipt.logs.find(
      (log) =>
        log.logIndex === row.log_index &&
        log.address.toLowerCase() === profile.address,
    );
    insist(
      receipt.status === "success" &&
        receipt.transactionHash === row.transaction_hash &&
        receipt.blockHash === row.block_hash &&
        receipt.blockNumber === BigInt(row.block_number) &&
        log &&
        log.transactionHash === row.transaction_hash &&
        log.blockHash === row.block_hash &&
        log.blockNumber === BigInt(row.block_number),
      "public_post_provenance_changed",
      503,
    );
    const decoded = publicationEvent(
      decodeEventLog({
        abi: postsAbi,
        eventName: "PostRevisionPublished",
        topics: log.topics,
        data: log.data,
        strict: true,
      }).args,
      profile,
    );
    insist(
      canonical(decoded) === canonical(event),
      "public_post_provenance_changed",
      503,
    );
    const config = history.find(
      (c) => c.configurationRevision === row.configuration_revision,
    );
    insist(config, "publication_configuration_missing", 503);
    return [{
      post: validatePostForEvent(JSON.parse(row.manifest_json), event, config),
      transactionHash: row.transaction_hash,
      blockNumber: row.block_number,
    }];
  };
  const result: Awaited<ReturnType<typeof prove>> = [];
  const songProofs = proofsAtOnce(client, SONG_PROOFS);
  for (let at = 0; at < rows.results.length; at += songProofs)
    result.push(
      ...(await together(
        rows.results.slice(at, at + songProofs).map(prove),
      )).flat(),
    );
  return result;
}
