import { CommunityError, hashJson, insist } from "../packages/community/common.ts";
import { awaitingCatalog } from "../packages/community/confirmed-post.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { publicSongs, type PublicReadPorts } from "./community-public.ts";
import { authorityRefused, reported, watched } from "./public-chain-watch.ts";
import {
  authorityCurrent,
  authorityGeneration,
  beginSongAudioProof,
  clearSongAudioRefusal,
  observeConfiguration,
  retireSongAudio,
  songAudioCurrent,
  songAudioGeneration,
  songAudioRefused,
  songGenerationFromSnapshot,
  type SongGenerationSnapshot,
} from "./public-result-local.ts";
import {
  PUBLIC_RESULT_MAX_MS,
  type PublicCheck,
  type PublicResultStore,
} from "./public-result-store.ts";
import { songChange } from "./song-changes.ts";

export type PublicSongRecord = Awaited<ReturnType<typeof publicSongs>>[number];

/** On-chain receipt evidence captured directly from the proof that verified a song. */
export interface ReceiptEvidence {
  readonly blockHash: string;
  readonly blockNumber: string;
}

interface SongRowAnchor {
  readonly blockHash: string;
  readonly manifestSha256: string;
}

interface KeptAudioSong extends SongRowAnchor {
  readonly config: CommunityConfig;
  /** Authority generation when this proof's configuration was observed. */
  readonly authorityGeneration: number;
  /** Per-song invalidation generation when this proof began. */
  readonly songGeneration: number;
  /** When the chain verification for this proof began (never compounded past 90 s). */
  readonly verifiedAt: number;
  readonly record: PublicSongRecord;
}

export interface PublicSongAudioAttempt {
  readonly configuration: () => Promise<CommunityConfig>;
  readonly reads: PublicReadPorts;
}

export interface PublicSongAudioInput {
  store: PublicResultStore;
  db: D1Database;
  communityId: string;
  configuration: () => Promise<CommunityConfig>;
  reads: PublicReadPorts;
  /** Builds a fresh unmemoized configuration+reads snapshot for each proof
   * attempt so retries never re-stamp a memoized Directory history. */
  attempt?: () => PublicSongAudioAttempt;
  background: (refresh: Promise<unknown>) => void;
}

export interface ProvedSongAudio {
  readonly config: CommunityConfig;
  readonly record: PublicSongRecord;
  readonly revalidate: () => Promise<void>;
  /** Ends reuse of this song's kept proof in the shared store. */
  readonly drop?: () => void;
  /** Replaces a pre-existing kept proof with one fresh shared chain check and
   * keeps that proof before fetching or writing back a dropped or replaced local
   * audio file. */
  readonly verifyFresh?: () => Promise<ProvedSongAudio>;
}

/** Internal signal that authority or song validity was superseded while a check ran. */
class AuthoritySupersededError extends Error {}

const audioKey = (communityId: string, postId: string) =>
  `songaudio:${communityId}:${postId}`;

/** Drops a song's kept audio proof from the shared store (for example when its
 * local cached file is dropped or replaced) without marking the song refused. */
export function dropSongAudio(
  store: PublicResultStore,
  communityId: string,
  postId: string,
) {
  store.drop(audioKey(communityId, postId));
}

/** Matches packages/community/post-index.ts scanKey ([6343, profile.address]). */
const POSTS_SCAN_CHAIN_ID = 6343;

/** Observes transaction receipts read during a live song proof so the anchor
 * step binds to the exact proved blockHash instead of trusting a later D1 read. */
export function observeProvedReceipts(reads: PublicReadPorts): {
  readonly reads: PublicReadPorts;
  readonly receipts: Map<string, ReceiptEvidence>;
} {
  const receipts = new Map<string, ReceiptEvidence>();
  const client = new Proxy(reads.client, {
    get(target, name, receiver) {
      if (name === "getTransactionReceipt") {
        const read = Reflect.get(target, name, receiver);
        if (typeof read !== "function") return read;
        return async (...args: unknown[]) => {
          const receipt = (await Reflect.apply(read, target, args)) as
            | {
                status?: string;
                transactionHash?: string;
                blockHash?: string;
                blockNumber?: bigint;
              }
            | null
            | undefined;
          if (
            receipt &&
            receipt.status === "success" &&
            typeof receipt.transactionHash === "string" &&
            typeof receipt.blockHash === "string" &&
            typeof receipt.blockNumber === "bigint"
          ) {
            receipts.set(receipt.transactionHash.toLowerCase(), {
              blockHash: receipt.blockHash,
              blockNumber: receipt.blockNumber.toString(),
            });
          }
          return receipt;
        };
      }
      const value = Reflect.get(target, name, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { reads: { ...reads, client }, receipts };
}

/** Indexed production proofs always require a covering chain_scan_state cursor.
 * A missing or rewound cursor refuses pending re-verification. */
function scanCoversRecord(
  scanRow: { next_block: string } | null | undefined,
  blockNumber: string,
): boolean {
  if (!scanRow) return false;
  try {
    return BigInt(scanRow.next_block) > BigInt(blockNumber);
  } catch {
    return false;
  }
}

type LocalCheckResult = "ok" | "withdrawn" | "missing_or_changed" | "rewound";

/** Single-song O(1) primary D1 batch checking withdrawal, exact post revision
 * anchor, covering chain scan cursor, and v4 catalogue obligation state. */
async function verifyLocalAudioSong(
  db: D1Database,
  kept: Pick<KeptAudioSong, "config" | "record" | "blockHash" | "manifestSha256">,
): Promise<LocalCheckResult> {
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
      .bind(POSTS_SCAN_CHAIN_ID, config.postsContract),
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
  if (
    changeRow?.value &&
    (JSON.parse(changeRow.value) as { withdrawnAt?: number }).withdrawnAt
  ) {
    return "withdrawn";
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
  if (
    !revRow ||
    revRow.quarantined !== 0 ||
    revRow.revision !== revision ||
    revRow.transaction_hash !== record.transactionHash ||
    revRow.block_number !== record.blockNumber ||
    revRow.block_hash !== kept.blockHash ||
    revRow.manifest_sha256 !== kept.manifestSha256
  ) {
    return "missing_or_changed";
  }
  const scanRow = results[2]?.results[0] as { next_block: string } | undefined;
  if (!scanCoversRecord(scanRow, record.blockNumber)) {
    return "rewound";
  }
  if (schema === "pirate.community-post/4" && recognition && !results[3]?.results[0]) {
    return "missing_or_changed";
  }
  return "ok";
}

async function readBoundSongAnchor(
  db: D1Database,
  config: CommunityConfig,
  record: PublicSongRecord,
  receipts: ReadonlyMap<string, ReceiptEvidence>,
): Promise<
  | ({ readonly status: "ok" } & SongRowAnchor)
  | { readonly status: "rewound" | "missing_or_changed" }
> {
  const evidence = receipts.get(record.transactionHash.toLowerCase());
  if (!evidence || evidence.blockNumber !== record.blockNumber) {
    return { status: "missing_or_changed" };
  }
  const manifestSha256 = hashJson(record.post);
  const local = await verifyLocalAudioSong(db, {
    config,
    record,
    blockHash: evidence.blockHash,
    manifestSha256,
  });
  if (local === "rewound") return { status: "rewound" };
  if (local !== "ok") return { status: "missing_or_changed" };
  return {
    status: "ok",
    blockHash: evidence.blockHash,
    manifestSha256,
  };
}

function isProofFreshAndCurrent(store: PublicResultStore, kept: KeptAudioSong): boolean {
  const age = store.now() - kept.verifiedAt;
  if (age < 0 || age > PUBLIC_RESULT_MAX_MS) return false;
  if (!authorityCurrent(store, kept.config, kept.authorityGeneration)) return false;
  if (
    !songAudioCurrent(
      store,
      kept.config.communityId,
      kept.record.post.postId,
      kept.songGeneration,
    )
  ) {
    return false;
  }
  return true;
}

/** Pre-warms audio proofs for published songs already proved by publicSongFeed
 * under the same check timestamp and authority generation, requiring a covering
 * cursor and receipt-bound block hashes so delayed feed work can never restore
 * a superseded or rewound song. */
export async function keepAudioSongs(
  store: PublicResultStore,
  db: D1Database,
  config: CommunityConfig,
  records: readonly PublicSongRecord[],
  verifiedAt: number,
  authorityGen: number,
  receipts: ReadonlyMap<string, ReceiptEvidence>,
  beforeSongGens: SongGenerationSnapshot,
) {
  if (!records.length || !authorityCurrent(store, config, authorityGen)) return;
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
      .bind(POSTS_SCAN_CHAIN_ID, config.postsContract),
  ]);
  const age = store.now() - verifiedAt;
  if (age < 0 || age > PUBLIC_RESULT_MAX_MS) return;
  if (!authorityCurrent(store, config, authorityGen)) return;
  const scanRow = scanRes?.results[0] as { next_block: string } | undefined;
  if (!scanRow) return;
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
  for (const record of records) {
    if (!authorityCurrent(store, config, authorityGen)) return;
    const postId = record.post.postId;
    const beforeSongGen = songGenerationFromSnapshot(beforeSongGens, postId);
    if (!songAudioCurrent(store, config.communityId, postId, beforeSongGen)) continue;
    const evidence = receipts.get(record.transactionHash.toLowerCase());
    if (!evidence || evidence.blockNumber !== record.blockNumber) continue;
    const manifestSha256 = hashJson(record.post);
    const row = rows.get(postId);
    if (
      !row ||
      row.quarantined !== 0 ||
      row.revision !== record.post.revision ||
      row.transaction_hash !== record.transactionHash ||
      row.block_number !== record.blockNumber ||
      row.block_hash !== evidence.blockHash ||
      row.manifest_sha256 !== manifestSha256 ||
      !scanCoversRecord(scanRow, record.blockNumber)
    ) {
      continue;
    }
    const kept: KeptAudioSong = {
      config,
      authorityGeneration: authorityGen,
      songGeneration: beforeSongGen,
      verifiedAt,
      blockHash: evidence.blockHash,
      manifestSha256,
      record,
    };
    if (!isProofFreshAndCurrent(store, kept)) continue;
    clearSongAudioRefusal(store, config.communityId, postId);
    store.put(audioKey(config.communityId, postId), kept, verifiedAt);
  }
}

/** Rechecks proof age, authority/song generation, and this song's local state
 * on the primary D1 session after opening R2 or before returning 304/416/HEAD/
 * 206/200, then checks clock rollback, expiry, and generation again AFTER the
 * final D1 await so nothing stale can cross 90,000 ms or survive an invalidation. */
async function revalidateAudioSong(
  store: PublicResultStore,
  db: D1Database,
  kept: KeptAudioSong,
) {
  const { communityId, postId } = kept.record.post;
  const assertFreshAndCurrent = () => {
    const age = store.now() - kept.verifiedAt;
    insist(age >= 0 && age <= PUBLIC_RESULT_MAX_MS, "public_audio_proof_expired", 503);
    if (!songAudioCurrent(store, communityId, postId, kept.songGeneration)) {
      if (songAudioRefused(store, communityId, postId)) {
        throw new CommunityError("public_song_not_found", 404);
      }
      throw new CommunityError("public_audio_proof_expired", 503);
    }
    insist(
      authorityCurrent(store, kept.config, kept.authorityGeneration),
      "public_audio_proof_expired",
      503,
    );
  };
  assertFreshAndCurrent();
  const local = await verifyLocalAudioSong(db, kept);
  if (local === "withdrawn" || local === "missing_or_changed") {
    retireSongAudio(store, communityId, postId, store.now());
    throw new CommunityError("public_song_not_found", 404);
  }
  if (local === "rewound") {
    store.drop(audioKey(communityId, postId));
    throw new CommunityError("public_index_catching_up", 503);
  }
  // Final synchronous gate AFTER the last D1 await (zero awaits before Response).
  assertFreshAndCurrent();
}

/** One song's chain proof and configuration for public audio GET/HEAD playback,
 * reused up to 90 s (15 s fresh before background refresh) under the same trust
 * boundary as publicClip. Uses a dedicated key so early-listed `posted` songs
 * never leak into `published`-only callers, proves configuration + song
 * atomically with fresh unmemoized attempts, binds anchors directly to the
 * proved receipt/manifest and covering scan cursor, and checks per-community
 * and per-song invalidation generations before storing, seeding, and serving. */
export async function publicSongAudio(
  input: PublicSongAudioInput,
  postId: string,
): Promise<ProvedSongAudio> {
  const { store, db, communityId } = input;
  const key = audioKey(communityId, postId);
  const oldestStartedAt = store.now();

  const held = store.peek<KeptAudioSong>(key);
  let checkedHeld: KeptAudioSong | undefined;
  if (held) {
    if (!isProofFreshAndCurrent(store, held)) {
      store.drop(key);
    } else {
      const local = await verifyLocalAudioSong(db, held);
      if (local === "withdrawn") {
        retireSongAudio(store, communityId, postId, store.now());
        throw new CommunityError("public_song_not_found", 404);
      }
      if (local === "ok" && isProofFreshAndCurrent(store, held)) {
        checkedHeld = held;
      } else {
        store.drop(key);
      }
    }
  } else if ((await songChange(db, communityId, postId)).withdrawnAt) {
    // Immediate local refusal without touching the chain on a cold miss.
    retireSongAudio(store, communityId, postId, store.now());
    throw new CommunityError("public_song_not_found", 404);
  }

  let provedInThisRequest = false;
  const prove = async (check: PublicCheck): Promise<KeptAudioSong> => {
    provedInThisRequest = true;
    const endActive = beginSongAudioProof(store, communityId, postId);
    try {
      const attemptStartedAt = input.attempt
        ? check.startedAt
        : Math.min(oldestStartedAt, check.startedAt);
      const beforeAuthGen = authorityGeneration(store, communityId);
      const beforeSongGen = songAudioGeneration(store, communityId, postId);
      const attempt = input.attempt
        ? input.attempt()
        : { configuration: input.configuration, reads: input.reads };
      const config = await attempt.configuration();
      const observed = observeConfiguration(store, config, attemptStartedAt, beforeAuthGen);
      if (!observed.accepted) {
        check.incomplete();
        throw new AuthoritySupersededError();
      }
      const authGen = observed.generation;
      const stillValid = () => {
        const age = store.now() - attemptStartedAt;
        return (
          age >= 0 &&
          age <= PUBLIC_RESULT_MAX_MS &&
          authorityCurrent(store, config, authGen) &&
          songAudioCurrent(store, communityId, postId, beforeSongGen)
        );
      };
      check.guard?.(stillValid);
      const { reads: observedReads, receipts } = observeProvedReceipts(attempt.reads);
      let records: Awaited<ReturnType<typeof publicSongs>>;
      try {
        records = await watched(() =>
          publicSongs(db, config, observedReads, postId, undefined, "posted"),
        );
      } catch (error) {
        const transientSongError =
          error instanceof CommunityError &&
          (error.code === "public_post_provenance_unavailable" ||
            error.code === "catalog_pending" ||
            error.code === "posts_not_confirmed" ||
            error.code === "public_index_catching_up");
        if (!store.unreachable(error) && authorityRefused(error) && !transientSongError) {
          if (stillValid()) {
            retireSongAudio(store, communityId, postId, attemptStartedAt, true);
          } else {
            check.incomplete();
          }
        }
        throw error;
      }
      if (records.length !== 1) {
        if (stillValid()) {
          retireSongAudio(store, communityId, postId, attemptStartedAt, true);
        } else {
          check.incomplete();
        }
        throw new CommunityError("public_song_not_found", 404);
      }
      const record = records[0]!;
      const anchor = await readBoundSongAnchor(db, config, record, receipts);
      if (anchor.status === "rewound") {
        check.incomplete();
        throw new CommunityError("public_index_catching_up", 503);
      }
      if (anchor.status !== "ok") {
        check.incomplete();
        throw new CommunityError("public_song_not_found", 404);
      }
      if (!stillValid()) {
        check.incomplete();
        throw new AuthoritySupersededError();
      }
      clearSongAudioRefusal(store, communityId, postId);
      return {
        config,
        authorityGeneration: authGen,
        songGeneration: beforeSongGen,
        verifiedAt: attemptStartedAt,
        blockHash: anchor.blockHash,
        manifestSha256: anchor.manifestSha256,
        record,
      };
    } finally {
      endActive();
    }
  };

  const ask = () =>
    store.read<KeptAudioSong>(key, prove, input.background).catch((error: unknown) => {
      throw reported(error);
    });

  const dropIfStale = () => {
    const currentEntry = store.peek<KeptAudioSong>(key);
    if (currentEntry && !isProofFreshAndCurrent(store, currentEntry)) {
      store.drop(key);
    }
  };

  const drop = () => {
    store.drop(key);
  };

  const proveFreshUnshared = async (): Promise<ProvedSongAudio> => {
    const endUnsharedActive = beginSongAudioProof(store, communityId, postId);
    try {
      const attemptStartedAt = input.attempt
        ? store.now()
        : Math.min(oldestStartedAt, store.now());
      const beforeAuthGen = authorityGeneration(store, communityId);
      const beforeSongGen = songAudioGeneration(store, communityId, postId);
      const attempt = input.attempt
        ? input.attempt()
        : { configuration: input.configuration, reads: input.reads };
      const config = await attempt.configuration();
      const observed = observeConfiguration(store, config, attemptStartedAt, beforeAuthGen);
      insist(observed.accepted, "public_audio_proof_expired", 503);
      const authGen = observed.generation;
      const { reads: observedReads, receipts } = observeProvedReceipts(attempt.reads);
      let records: Awaited<ReturnType<typeof publicSongs>>;
      try {
        records = await publicSongs(db, config, observedReads, postId, undefined, "posted");
      } catch (error) {
        const transientSongError =
          error instanceof CommunityError &&
          (error.code === "public_post_provenance_unavailable" ||
            error.code === "catalog_pending" ||
            error.code === "posts_not_confirmed" ||
            error.code === "public_index_catching_up");
        if (!store.unreachable(error) && authorityRefused(error) && !transientSongError) {
          retireSongAudio(store, communityId, postId, attemptStartedAt, true);
        }
        throw error;
      }
      if (records.length !== 1) {
        retireSongAudio(store, communityId, postId, attemptStartedAt, true);
        throw new CommunityError("public_song_not_found", 404);
      }
      const record = records[0]!;
      const anchor = await readBoundSongAnchor(db, config, record, receipts);
      if (anchor.status === "rewound") {
        throw new CommunityError("public_index_catching_up", 503);
      }
      insist(anchor.status === "ok", "public_song_not_found", 404);
      const own: KeptAudioSong = {
        config,
        authorityGeneration: authGen,
        songGeneration: beforeSongGen,
        verifiedAt: attemptStartedAt,
        blockHash: anchor.blockHash,
        manifestSha256: anchor.manifestSha256,
        record,
      };
      insist(isProofFreshAndCurrent(store, own), "public_audio_proof_expired", 503);
      clearSongAudioRefusal(store, communityId, postId);
      return {
        config: own.config,
        record: own.record,
        revalidate: () => revalidateAudioSong(store, db, own),
        drop,
      };
    } finally {
      endUnsharedActive();
    }
  };

  /** Replaces a pre-existing kept proof with one fresh shared chain check whose
   * verified proof is kept in `store` so concurrent listeners share it and the
   * next seek needs zero chain reads. */
  const verifyFresh = async (expected: KeptAudioSong): Promise<ProvedSongAudio> => {
    const current = store.peek<KeptAudioSong>(key);
    if (current && (current === expected || current.verifiedAt < oldestStartedAt)) {
      store.drop(key);
    }
    for (let pass = 1; pass <= 2; pass++) {
      let found: KeptAudioSong;
      try {
        found = await ask();
      } catch (error) {
        if (error instanceof AuthoritySupersededError) {
          dropIfStale();
          continue;
        }
        throw error;
      }
      if (!isProofFreshAndCurrent(store, found)) {
        dropIfStale();
        continue;
      }
      const local = await verifyLocalAudioSong(db, found);
      if (local === "withdrawn") {
        retireSongAudio(store, communityId, postId, store.now());
        throw new CommunityError("public_song_not_found", 404);
      }
      if (local === "ok" && isProofFreshAndCurrent(store, found)) {
        const cloned = structuredClone(found);
        return {
          config: cloned.config,
          record: cloned.record,
          revalidate: () => revalidateAudioSong(store, db, cloned),
          drop,
        };
      }
      if (store.peek<KeptAudioSong>(key) === found) {
        store.drop(key);
      } else {
        dropIfStale();
      }
    }
    return proveFreshUnshared();
  };

  for (let pass = 1; pass <= 2; pass++) {
    provedInThisRequest = false;
    const preExisting = store.peek<KeptAudioSong>(key);
    let found: KeptAudioSong;
    try {
      found = await ask();
    } catch (error) {
      if (error instanceof AuthoritySupersededError) {
        dropIfStale();
        continue;
      }
      throw error;
    }
    // Fast path: warm hit already validated against primary D1 right before store.read.
    if (found === checkedHeld && isProofFreshAndCurrent(store, found)) {
      const cloned = structuredClone(found);
      return {
        config: cloned.config,
        record: cloned.record,
        revalidate: () => revalidateAudioSong(store, db, cloned),
        drop,
        verifyFresh: () => verifyFresh(found),
      };
    }
    if (!isProofFreshAndCurrent(store, found)) {
      dropIfStale();
      continue;
    }
    const local = await verifyLocalAudioSong(db, found);
    if (local === "withdrawn") {
      retireSongAudio(store, communityId, postId, store.now());
      throw new CommunityError("public_song_not_found", 404);
    }
    if (local === "ok" && isProofFreshAndCurrent(store, found)) {
      const cloned = structuredClone(found);
      return {
        config: cloned.config,
        record: cloned.record,
        revalidate: () => revalidateAudioSong(store, db, cloned),
        drop,
        ...(!provedInThisRequest && found === preExisting
          ? { verifyFresh: () => verifyFresh(found) }
          : {}),
      };
    }
    if (store.peek<KeptAudioSong>(key) === found) {
      store.drop(key);
    } else {
      dropIfStale();
    }
  }

  // Concurrent changes or supersessions twice: prove once unshared with a fresh attempt.
  return proveFreshUnshared();
}
