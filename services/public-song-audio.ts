import { CommunityError, hashJson, insist } from "../packages/community/common.ts";
import { awaitingCatalog } from "../packages/community/confirmed-post.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { publicSongs, type PublicReadPorts } from "./community-public.ts";
import {
  authorityRefused,
  ChainUnreachable,
  reported,
  watched,
} from "./public-chain-watch.ts";
import {
  authorityCurrent,
  authorityGeneration,
  authoritySettledEpoch,
  beginSongAudioProof,
  clearSongAudioRefusal,
  invalidateSongAudio,
  observeConfiguration,
  retireSongAudio,
  songAudioCurrent,
  songAudioGeneration,
  songAudioKnownToken,
  songAudioRefused,
  songGenerationFromSnapshot,
  trackKnownSongAudio,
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
  /** True when proved against a provisional `latest` configuration before `safe`. */
  readonly provisional?: true;
  /** Settled observation epoch captured when a provisional proof began. */
  readonly settledEpoch?: number;
  /** Monotonic known-song LRU token captured for a provisional proof. */
  readonly knownToken?: number;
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
  /** Drops the kept proof and performs one fresh unshared chain check before
   * fetching or writing back a dropped or replaced local audio file. */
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

const isChainNotFoundError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  if (
    error.name === "TransactionReceiptNotFoundError" ||
    error.name === "BlockNotFoundError"
  ) {
    return true;
  }
  return (
    "cause" in error &&
    error.cause !== error &&
    isChainNotFoundError((error as { cause?: unknown }).cause)
  );
};

/** Observes transaction receipts and RPC transport failures during a live song
 * proof so anchor binding uses the proved blockHash and only genuine RPC
 * transport outages (never local decode/JSON errors or missing receipts) retain
 * a kept proof across the 15 s refresh boundary. */
export function observeProvedReceipts(
  reads: PublicReadPorts,
  onReceiptMissing?: () => void,
): {
  readonly reads: PublicReadPorts;
  readonly receipts: Map<string, ReceiptEvidence>;
  readonly rpcTransportFailed: () => boolean;
  readonly receiptMissing: () => boolean;
} {
  const receipts = new Map<string, ReceiptEvidence>();
  let transportFailed = false;
  let missingReceipt = false;
  const markReceiptMissing = () => {
    if (missingReceipt) return;
    missingReceipt = true;
    onReceiptMissing?.();
  };
  const noteRpcError = (error: unknown, isReceipt: boolean) => {
    if (isReceipt && isChainNotFoundError(error)) {
      markReceiptMissing();
    } else if (!authorityRefused(error) && !isChainNotFoundError(error)) {
      transportFailed = true;
    }
  };
  const client = new Proxy(reads.client, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver);
      if (typeof value !== "function") return value;
      if (name === "getTransactionReceipt") {
        return async (...args: unknown[]) => {
          let receipt:
            | {
                status?: string;
                transactionHash?: string;
                blockHash?: string;
                blockNumber?: bigint;
              }
            | null
            | undefined;
          try {
            receipt = (await Reflect.apply(value, target, args)) as
              | {
                  status?: string;
                  transactionHash?: string;
                  blockHash?: string;
                  blockNumber?: bigint;
                }
              | null
              | undefined;
          } catch (error) {
            noteRpcError(error, true);
            throw error;
          }
          if (!receipt) {
            markReceiptMissing();
          } else if (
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
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args);
        if (result instanceof Promise) {
          return result.catch((error: unknown) => {
            noteRpcError(error, false);
            throw error;
          });
        }
        return result;
      };
    },
  });
  return {
    reads: { ...reads, client },
    receipts,
    rpcTransportFailed: () => transportFailed,
    receiptMissing: () => missingReceipt,
  };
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

type LocalCheckResult = "ok" | "withdrawn" | "missing" | "changed" | "rewound";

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
  if (!revRow || revRow.quarantined !== 0) {
    return "missing";
  }
  if (
    revRow.revision !== revision ||
    revRow.transaction_hash !== record.transactionHash ||
    revRow.block_number !== record.blockNumber ||
    revRow.block_hash !== kept.blockHash ||
    revRow.manifest_sha256 !== kept.manifestSha256
  ) {
    return "changed";
  }
  const scanRow = results[2]?.results[0] as { next_block: string } | undefined;
  if (!scanCoversRecord(scanRow, record.blockNumber)) {
    return "rewound";
  }
  if (schema === "pirate.community-post/4" && recognition && !results[3]?.results[0]) {
    return "missing";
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

function isProofLive(store: PublicResultStore, kept: KeptAudioSong): boolean {
  const age = store.now() - kept.verifiedAt;
  if (age < 0 || age > PUBLIC_RESULT_MAX_MS) return false;
  const authorityOk = kept.provisional
    ? authorityGeneration(store, kept.config.communityId) === kept.authorityGeneration &&
      authoritySettledEpoch(store, kept.config.communityId) === kept.settledEpoch
    : authorityCurrent(store, kept.config, kept.authorityGeneration);
  if (!authorityOk) return false;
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
  if (
    kept.provisional &&
    songAudioKnownToken(store, kept.config.communityId, kept.record.post.postId) !== kept.knownToken
  ) {
    return false;
  }
  return true;
}

function isProofFreshAndCurrent(store: PublicResultStore, kept: KeptAudioSong): boolean {
  return !kept.provisional && isProofLive(store, kept);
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
    if (kept.provisional && songAudioKnownToken(store, communityId, postId) !== kept.knownToken) {
      throw new CommunityError("public_audio_proof_expired", 503);
    }
    insist(
      kept.provisional
        ? authorityGeneration(store, communityId) === kept.authorityGeneration &&
          authoritySettledEpoch(store, communityId) === kept.settledEpoch
        : authorityCurrent(store, kept.config, kept.authorityGeneration),
      "public_audio_proof_expired",
      503,
    );
  };
  assertFreshAndCurrent();
  const local = await verifyLocalAudioSong(db, kept);
  if (local === "withdrawn" || local === "missing") {
    retireSongAudio(store, communityId, postId, store.now());
    throw new CommunityError("public_song_not_found", 404);
  }
  if (local === "changed") {
    invalidateSongAudio(store, communityId, postId);
    throw new CommunityError("public_audio_proof_expired", 503);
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

  let provedResult: KeptAudioSong | undefined;
  const prove = async (check: PublicCheck): Promise<KeptAudioSong> => {
    const endActive = beginSongAudioProof(store, communityId, postId);
    let proofActive = true;
    try {
      const attemptStartedAt = input.attempt
        ? check.startedAt
        : Math.min(oldestStartedAt, check.startedAt);
      const beforeAuthGen = authorityGeneration(store, communityId);
      const beforeSettledEpoch = authoritySettledEpoch(store, communityId);
      const beforeSongGen = songAudioGeneration(store, communityId, postId);
      const attempt = input.attempt
        ? input.attempt()
        : { configuration: input.configuration, reads: input.reads };
      let config: CommunityConfig;
      let provisional: boolean;
      try {
        config = await attempt.configuration();
        provisional = (await attempt.reads.configurationProvisional?.()) === true;
      } catch (error) {
        if (!authorityRefused(error) && !isChainNotFoundError(error)) {
          throw new ChainUnreachable("chain_unreachable", { cause: error });
        }
        throw error;
      }
      let authGen = beforeAuthGen;
      if (provisional) {
        check.incomplete();
      } else {
        const observed = observeConfiguration(store, config, attemptStartedAt, beforeAuthGen);
        if (!observed.accepted) {
          check.incomplete();
          throw new AuthoritySupersededError();
        }
        authGen = observed.generation;
      }
      const stillValid = () => {
        const age = store.now() - attemptStartedAt;
        const authorityOk = provisional
          ? authorityGeneration(store, communityId) === authGen &&
            authoritySettledEpoch(store, communityId) === beforeSettledEpoch
          : authorityCurrent(store, config, authGen);
        return (
          age >= 0 &&
          age <= PUBLIC_RESULT_MAX_MS &&
          authorityOk &&
          songAudioCurrent(store, communityId, postId, beforeSongGen)
        );
      };
      check.guard?.(stillValid);
      const supersededByNewerProof = () => {
        const current = store.peek<KeptAudioSong>(key);
        return current !== undefined && current.verifiedAt > attemptStartedAt;
      };
      let missingInvalidated = false;
      const invalidateMissingReceipt = () => {
        if (missingInvalidated || provisional) return;
        missingInvalidated = true;
        if (!supersededByNewerProof() && stillValid()) {
          invalidateSongAudio(store, communityId, postId, proofActive);
        } else {
          check.incomplete();
        }
      };
      const { reads: observedReads, receipts, rpcTransportFailed, receiptMissing } =
        observeProvedReceipts(attempt.reads, invalidateMissingReceipt);
      let records: Awaited<ReturnType<typeof publicSongs>>;
      try {
        records = await watched(() =>
          publicSongs(db, config, observedReads, postId, undefined, "posted"),
        );
      } catch (error) {
        // Definite receipt absence takes priority over both outageError and
        // store.unreachable (e.g. when Promise.all rejects with a concurrent
        // RPC disconnect/timeout alongside TransactionReceiptNotFoundError).
        if (receiptMissing()) {
          invalidateMissingReceipt();
          if (error instanceof CommunityError) throw error;
          throw new CommunityError("public_post_provenance_unavailable", 503);
        }
        const outageError =
          error instanceof ChainUnreachable ||
          (error instanceof CommunityError &&
            (error.code === "posts_not_confirmed" ||
              error.code === "public_index_catching_up")) ||
          (rpcTransportFailed() &&
            ((!authorityRefused(error) && !isChainNotFoundError(error)) ||
              (error instanceof CommunityError &&
                error.code === "public_post_provenance_unavailable")));
        if (outageError) {
          throw error instanceof ChainUnreachable
            ? error
            : new ChainUnreachable("chain_unreachable", { cause: error });
        }
        const skipSongInvalidation =
          error instanceof CommunityError && error.code === "catalog_pending";
        const shouldInvalidate =
          !provisional &&
          !store.unreachable(error) &&
          !skipSongInvalidation &&
          (authorityRefused(error) || !rpcTransportFailed());
        if (shouldInvalidate) {
          if (!supersededByNewerProof() && stillValid()) {
            if (error instanceof CommunityError && error.status === 404) {
              retireSongAudio(store, communityId, postId, attemptStartedAt, true);
            } else {
              invalidateSongAudio(store, communityId, postId, true);
            }
          } else {
            check.incomplete();
          }
        }
        throw error;
      }
      if (records.length !== 1) {
        if (!provisional && !supersededByNewerProof() && stillValid()) {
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
      const knownToken = provisional ? trackKnownSongAudio(store, communityId, postId) : undefined;
      if (!provisional) clearSongAudioRefusal(store, communityId, postId);
      const result: KeptAudioSong = {
        config,
        authorityGeneration: authGen,
        songGeneration: beforeSongGen,
        verifiedAt: attemptStartedAt,
        ...(provisional
          ? { provisional: true as const, settledEpoch: beforeSettledEpoch, knownToken }
          : {}),
        blockHash: anchor.blockHash,
        manifestSha256: anchor.manifestSha256,
        record,
      };
      provedResult = result;
      return result;
    } finally {
      proofActive = false;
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

  const proveFreshUnshared = async (dropFirst = false): Promise<ProvedSongAudio> => {
    if (dropFirst) store.drop(key);
    const endUnsharedActive = beginSongAudioProof(store, communityId, postId);
    let proofActive = true;
    try {
      const attemptStartedAt =
        dropFirst || input.attempt
          ? store.now()
          : Math.min(oldestStartedAt, store.now());
      const beforeAuthGen = authorityGeneration(store, communityId);
      const beforeSettledEpoch = authoritySettledEpoch(store, communityId);
      const beforeSongGen = songAudioGeneration(store, communityId, postId);
      const attempt = input.attempt
        ? input.attempt()
        : { configuration: input.configuration, reads: input.reads };
      const config = await attempt.configuration();
      const provisional = (await attempt.reads.configurationProvisional?.()) === true;
      let authGen = beforeAuthGen;
      if (!provisional) {
        const observed = observeConfiguration(store, config, attemptStartedAt, beforeAuthGen);
        insist(observed.accepted, "public_audio_proof_expired", 503);
        authGen = observed.generation;
      }
      const stillValid = () => {
        const age = store.now() - attemptStartedAt;
        const authorityOk = provisional
          ? authorityGeneration(store, communityId) === authGen &&
            authoritySettledEpoch(store, communityId) === beforeSettledEpoch
          : authorityCurrent(store, config, authGen);
        return (
          age >= 0 &&
          age <= PUBLIC_RESULT_MAX_MS &&
          authorityOk &&
          songAudioCurrent(store, communityId, postId, beforeSongGen)
        );
      };
      const supersededByNewerProof = () => {
        const current = store.peek<KeptAudioSong>(key);
        return current !== undefined && current.verifiedAt > attemptStartedAt;
      };
      const mutateKnownSong = (mode: "invalidate" | "retire", selfActive: boolean) => {
        if (provisional || supersededByNewerProof() || !stillValid()) return;
        if (dropFirst) trackKnownSongAudio(store, communityId, postId);
        if (mode === "retire") {
          retireSongAudio(store, communityId, postId, attemptStartedAt, selfActive);
        } else {
          invalidateSongAudio(store, communityId, postId, selfActive);
        }
      };
      let missingInvalidated = false;
      const invalidateMissingReceipt = () => {
        if (missingInvalidated || provisional) return;
        missingInvalidated = true;
        mutateKnownSong("invalidate", proofActive);
      };
      const { reads: observedReads, receipts, rpcTransportFailed, receiptMissing } =
        observeProvedReceipts(attempt.reads, invalidateMissingReceipt);
      let records: Awaited<ReturnType<typeof publicSongs>>;
      try {
        records = await publicSongs(db, config, observedReads, postId, undefined, "posted");
      } catch (error) {
        if (receiptMissing()) {
          invalidateMissingReceipt();
          if (error instanceof CommunityError) throw error;
          throw new CommunityError("public_post_provenance_unavailable", 503);
        }
        const transientSongError =
          error instanceof CommunityError &&
          (error.code === "public_post_provenance_unavailable" ||
            error.code === "catalog_pending" ||
            error.code === "posts_not_confirmed" ||
            error.code === "public_index_catching_up");
        if (
          !provisional &&
          !store.unreachable(error) &&
          !transientSongError &&
          (authorityRefused(error) || !rpcTransportFailed())
        ) {
          mutateKnownSong(
            error instanceof CommunityError && error.status === 404 ? "retire" : "invalidate",
            true,
          );
        }
        throw error;
      }
      if (records.length !== 1) {
        mutateKnownSong("retire", true);
        throw new CommunityError("public_song_not_found", 404);
      }
      const record = records[0]!;
      const anchor = await readBoundSongAnchor(db, config, record, receipts);
      if (anchor.status === "rewound") {
        throw new CommunityError("public_index_catching_up", 503);
      }
      insist(anchor.status === "ok", "public_song_not_found", 404);
      const knownToken = provisional ? trackKnownSongAudio(store, communityId, postId) : undefined;
      const own: KeptAudioSong = {
        config,
        authorityGeneration: authGen,
        songGeneration: beforeSongGen,
        verifiedAt: attemptStartedAt,
        ...(provisional
          ? { provisional: true as const, settledEpoch: beforeSettledEpoch, knownToken }
          : {}),
        blockHash: anchor.blockHash,
        manifestSha256: anchor.manifestSha256,
        record,
      };
      insist(isProofLive(store, own), "public_audio_proof_expired", 503);
      if (!provisional) clearSongAudioRefusal(store, communityId, postId);
      return {
        config: own.config,
        record: own.record,
        revalidate: () => revalidateAudioSong(store, db, own),
        drop,
      };
    } finally {
      proofActive = false;
      endUnsharedActive();
    }
  };

  for (let pass = 1; pass <= 2; pass++) {
    provedResult = undefined;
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
        verifyFresh: () => proveFreshUnshared(true),
      };
    }
    if (!isProofLive(store, found)) {
      dropIfStale();
      continue;
    }
    const local = await verifyLocalAudioSong(db, found);
    if (local === "withdrawn") {
      retireSongAudio(store, communityId, postId, store.now());
      throw new CommunityError("public_song_not_found", 404);
    }
    if (local === "ok" && isProofLive(store, found)) {
      const cloned = structuredClone(found);
      return {
        config: cloned.config,
        record: cloned.record,
        revalidate: () => revalidateAudioSong(store, db, cloned),
        drop,
        ...(found !== provedResult
          ? { verifyFresh: () => proveFreshUnshared(true) }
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
  return proveFreshUnshared(false);
}
