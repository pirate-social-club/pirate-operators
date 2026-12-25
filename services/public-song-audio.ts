import { CommunityError, insist } from "../packages/community/common.ts";
import { awaitingCatalog } from "../packages/community/confirmed-post.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { publicSongs, type PublicReadPorts } from "./community-public.ts";
import { reported, watched } from "./public-chain-watch.ts";
import { localSongs, retireOtherConfigurations, settledSongs } from "./public-result-local.ts";
import {
  PUBLIC_RESULT_MAX_MS,
  type PublicCheck,
  type PublicResultStore,
} from "./public-result-store.ts";
import { songChange } from "./song-changes.ts";

export type PublicSongRecord = Awaited<ReturnType<typeof publicSongs>>[number];

interface SongRowAnchor {
  readonly blockHash: string;
  readonly manifestSha256: string;
  readonly hadScanCursor: boolean;
}

interface KeptAudioSong extends SongRowAnchor {
  readonly config: CommunityConfig;
  /** The song rows of the community's own database this proof stood on. */
  readonly songs: string;
  /** When the chain verification for this proof began (never compounded past 90 s). */
  readonly verifiedAt: number;
  readonly record: PublicSongRecord;
}

export interface PublicSongAudioInput {
  store: PublicResultStore;
  db: D1Database;
  communityId: string;
  configuration: () => Promise<CommunityConfig>;
  reads: PublicReadPorts;
  background: (refresh: Promise<unknown>) => void;
}

export interface ProvedSongAudio {
  readonly config: CommunityConfig;
  readonly record: PublicSongRecord;
  readonly revalidate: () => Promise<void>;
}

const audioKey = (communityId: string, postId: string) =>
  `songaudio:${communityId}:${postId}`;

async function readScanCursor(db: D1Database, chainId: number, postsContract: string) {
  return db
    .withSession("first-primary")
    .prepare(
      "SELECT next_block FROM chain_scan_state WHERE chain_id=? AND contract_address=?",
    )
    .bind(chainId, postsContract)
    .first<{ next_block: string }>();
}

function scanCoversRecord(
  scanRow: { next_block: string } | null | undefined,
  hadScanCursor: boolean,
  blockNumber: string,
) {
  if (!scanRow) return !hadScanCursor;
  try {
    return BigInt(scanRow.next_block) > BigInt(blockNumber);
  } catch {
    return false;
  }
}

async function readSongAnchor(
  db: D1Database,
  config: CommunityConfig,
  record: PublicSongRecord,
): Promise<SongRowAnchor | undefined> {
  const session = db.withSession("first-primary");
  const [revRes, scanRes] = await session.batch([
    session
      .prepare(
        `SELECT revision,quarantined,transaction_hash,block_number,block_hash,manifest_sha256
         FROM public_post_revisions
         WHERE community_id=? AND post_id=? ORDER BY revision DESC LIMIT 1`,
      )
      .bind(config.communityId, record.post.postId),
    session
      .prepare(
        "SELECT next_block FROM chain_scan_state WHERE chain_id=? AND contract_address=?",
      )
      .bind(config.chainId, config.postsContract),
  ]);
  const row = revRes?.results[0] as
    | {
        revision: number;
        quarantined: number;
        transaction_hash: string;
        block_number: string;
        block_hash: string;
        manifest_sha256: string;
      }
    | undefined;
  const scanRow = scanRes?.results[0] as { next_block: string } | undefined;
  if (
    !row ||
    row.quarantined !== 0 ||
    row.revision !== record.post.revision ||
    row.transaction_hash !== record.transactionHash ||
    row.block_number !== record.blockNumber ||
    !scanCoversRecord(scanRow, Boolean(scanRow), record.blockNumber)
  ) {
    return undefined;
  }
  return {
    blockHash: row.block_hash,
    manifestSha256: row.manifest_sha256,
    hadScanCursor: Boolean(scanRow),
  };
}

/** Pre-warms audio proofs for published songs already proved by publicSongFeed
 * under the same check timestamp, so the first piece after a feed read or
 * scheduler tick needs zero chain calls. */
export async function keepAudioSongs(
  store: PublicResultStore,
  db: D1Database,
  config: CommunityConfig,
  songs: string,
  records: readonly PublicSongRecord[],
  verifiedAt: number,
) {
  if (!records.length) return;
  const session = db.withSession("first-primary");
  const [revRes, scanRes] = await session.batch([
    session
      .prepare(
        `SELECT r.post_id,r.revision,r.quarantined,r.transaction_hash,r.block_number,r.block_hash,r.manifest_sha256
         FROM public_post_revisions r
         WHERE r.community_id=? AND r.revision=(
           SELECT MAX(p.revision) FROM public_post_revisions p
           WHERE p.community_id=r.community_id AND p.post_id=r.post_id
         )`,
      )
      .bind(config.communityId),
    session
      .prepare(
        "SELECT next_block FROM chain_scan_state WHERE chain_id=? AND contract_address=?",
      )
      .bind(config.chainId, config.postsContract),
  ]);
  const rows = new Map(
    (
      (revRes?.results ?? []) as Array<{
        post_id: string;
        revision: number;
        quarantined: number;
        transaction_hash: string;
        block_number: string;
        block_hash: string;
        manifest_sha256: string;
      }>
    ).map((r) => [r.post_id, r]),
  );
  const scanRow = scanRes?.results[0] as { next_block: string } | undefined;
  const hadScanCursor = Boolean(scanRow);
  for (const record of records) {
    const row = rows.get(record.post.postId);
    if (
      !row ||
      row.quarantined !== 0 ||
      row.revision !== record.post.revision ||
      row.transaction_hash !== record.transactionHash ||
      row.block_number !== record.blockNumber ||
      !scanCoversRecord(scanRow, hadScanCursor, record.blockNumber)
    ) {
      continue;
    }
    const kept: KeptAudioSong = {
      config,
      songs,
      verifiedAt,
      blockHash: row.block_hash,
      manifestSha256: row.manifest_sha256,
      hadScanCursor,
      record,
    };
    store.put(audioKey(config.communityId, record.post.postId), kept, verifiedAt);
  }
}

/** Rechecks proof age and this song's local state on the primary D1 session
 * after opening R2 or before returning 304/416/HEAD/206/200, so withdrawal,
 * replacement, quarantine, reorg rewind, expiry, or early-catalogue failure
 * mid-request cancels the stream instead of leaking bytes or metadata. */
async function revalidateAudioSong(
  store: PublicResultStore,
  db: D1Database,
  kept: KeptAudioSong,
) {
  const age = store.now() - kept.verifiedAt;
  insist(age >= 0 && age <= PUBLIC_RESULT_MAX_MS, "public_audio_proof_expired", 503);
  const { config, record } = kept;
  const { postId, communityId, revision, schema, recognition } = record.post;
  const session = db.withSession("first-primary");
  const queries = [
    session
      .prepare("SELECT value FROM karaoke_state WHERE key=?")
      .bind(`publicSong:${communityId}:${postId}`),
    session
      .prepare(
        `SELECT revision,quarantined,transaction_hash,block_number,block_hash,manifest_sha256
         FROM public_post_revisions
         WHERE community_id=? AND post_id=? ORDER BY revision DESC LIMIT 1`,
      )
      .bind(communityId, postId),
    session
      .prepare(
        "SELECT next_block FROM chain_scan_state WHERE chain_id=? AND contract_address=?",
      )
      .bind(config.chainId, config.postsContract),
    ...(schema === "pirate.community-post/4" && recognition
      ? [
          session
            .prepare(
              `SELECT o.state FROM publication_catalog_obligations o
               JOIN publication_jobs j ON j.job_id=o.job_id
               JOIN media_submissions s ON s.submission_id=j.submission_id
               WHERE o.reservation_id=? AND o.intent_sha256=? AND s.post_id=?
                 AND json_extract(o.intent_json,'$.communityId')=?
                 AND ((o.state='complete' AND o.promotion_receipt_json IS NOT NULL AND j.phase='published')
                   OR (json_extract(o.intent_json,'$.configurationRevision')=? AND ${awaitingCatalog("j", "o")}))`,
            )
            .bind(
              recognition.reservationId,
              recognition.intentSha256,
              postId,
              communityId,
              config.configurationRevision,
            ),
        ]
      : []),
  ];
  const results = await session.batch(queries);
  const changeRow = results[0]?.results[0] as { value?: string } | undefined;
  if (changeRow?.value && (JSON.parse(changeRow.value) as { withdrawnAt?: number }).withdrawnAt) {
    throw new CommunityError("public_song_not_found", 404);
  }
  const revRow = results[1]?.results[0] as
    | {
        revision: number;
        quarantined: number;
        transaction_hash: string;
        block_number: string;
        block_hash: string;
        manifest_sha256: string;
      }
    | undefined;
  insist(
    revRow &&
      revRow.quarantined === 0 &&
      revRow.revision === revision &&
      revRow.transaction_hash === record.transactionHash &&
      revRow.block_number === record.blockNumber &&
      revRow.block_hash === kept.blockHash &&
      revRow.manifest_sha256 === kept.manifestSha256,
    "public_song_not_found",
    404,
  );
  const scanRow = results[2]?.results[0] as { next_block: string } | undefined;
  if (!scanCoversRecord(scanRow, kept.hadScanCursor, record.blockNumber)) {
    store.drop(audioKey(communityId, postId));
    throw new CommunityError("public_index_catching_up", 503);
  }
  if (schema === "pirate.community-post/4" && recognition) {
    insist(results[3]?.results[0], "public_song_not_found", 404);
  }
}

/** One song's chain proof and configuration for public audio GET/HEAD playback,
 * reused up to 90 s (15 s fresh before background refresh) under the same trust
 * boundary as publicClip. Uses a dedicated key so early-listed `posted` songs
 * never leak into `published`-only callers, and proves configuration + song
 * atomically inside one check so TTLs never compound past 90 s. Local operator
 * withdrawals, quarantines, reorg rewinds, and failed early-catalogue jobs refuse
 * immediately. */
export async function publicSongAudio(
  input: PublicSongAudioInput,
  postId: string,
): Promise<ProvedSongAudio> {
  const { store, db, communityId, reads } = input;
  // Immediate local refusal without touching the store or the chain.
  if ((await songChange(db, communityId, postId)).withdrawnAt) {
    throw new CommunityError("public_song_not_found", 404);
  }
  const key = audioKey(communityId, postId);
  const fits = async (entry: KeptAudioSong) => {
    const age = store.now() - entry.verifiedAt;
    if (age < 0 || age > PUBLIC_RESULT_MAX_MS) return false;
    if (entry.songs !== (await localSongs(db, communityId))) return false;
    const scanRow = await readScanCursor(db, entry.config.chainId, entry.config.postsContract);
    return scanCoversRecord(scanRow, entry.hadScanCursor, entry.record.blockNumber);
  };
  const held = store.peek<KeptAudioSong>(key);
  if (held && !(await fits(held))) {
    store.drop(key);
  }
  const prove = async (check: PublicCheck): Promise<KeptAudioSong> => {
    const config = await input.configuration();
    retireOtherConfigurations(store, config, check.startedAt);
    const { value: records, songs, settled } = await settledSongs(db, communityId, () =>
      watched(() => publicSongs(db, config, reads, postId, undefined, "posted")),
    );
    insist(records.length === 1, "public_song_not_found", 404);
    const record = records[0]!;
    const anchor = await readSongAnchor(db, config, record);
    insist(anchor, "public_song_not_found", 404);
    if (!settled) check.incomplete();
    return {
      config,
      songs,
      verifiedAt: check.startedAt,
      ...anchor,
      record,
    };
  };
  const ask = () =>
    store.read<KeptAudioSong>(key, prove, input.background).catch((error: unknown) => {
      throw reported(error);
    });
  for (let pass = 1; pass <= 2; pass++) {
    const found = await ask();
    if ((await songChange(db, communityId, postId)).withdrawnAt) {
      store.drop(key);
      throw new CommunityError("public_song_not_found", 404);
    }
    if (await fits(found)) {
      const cloned = structuredClone(found);
      return {
        config: cloned.config,
        record: cloned.record,
        revalidate: () => revalidateAudioSong(store, db, cloned),
      };
    }
    store.drop(key);
  }
  // Song rows changed twice concurrently: prove once unshared for this request.
  const startedAt = store.now();
  const config = await input.configuration();
  const records = await publicSongs(db, config, reads, postId, undefined, "posted");
  insist(records.length === 1, "public_song_not_found", 404);
  const record = records[0]!;
  const anchor = await readSongAnchor(db, config, record);
  insist(anchor, "public_song_not_found", 404);
  const own: KeptAudioSong = {
    config,
    songs: await localSongs(db, communityId),
    verifiedAt: startedAt,
    ...anchor,
    record,
  };
  return {
    config,
    record,
    revalidate: () => revalidateAudioSong(store, db, own),
  };
}
