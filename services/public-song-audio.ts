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
  beginSongAudioProof,
  clearSongAudioRefusal,
  invalidateSongAudio,
  isSongRefused,
  observeConfiguration,
  recordSongRefusal,
  retireSongAudio,
  songAudioCurrent,
  songAudioGeneration,
  songAudioRefused,
  songGenerationFromSnapshot,
  songRefusalSeq,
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
  /** Restoration attempt id when proved after a missing/corrupted local file. */
  readonly restorationId?: number;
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
  readonly stale?: true;
  readonly revalidate: () => Promise<void>;
  /** Ends reuse of this song's kept proof in the shared store. */
  readonly drop?: () => void;
  /** Re-verifies on-chain, sharing and keeping the fresh proof in the store
   * before fetching or writing back a dropped or replaced local audio file. */
  readonly verifyFresh?: () => Promise<ProvedSongAudio>;
}

/** Internal signal that authority or song validity was superseded while a check ran. */
class AuthoritySupersededError extends Error {}

const audioKey = (communityId: string, postId: string) =>
  `songaudio:${communityId}:${postId}`;

interface ActiveRestoration {
  readonly id: number;
  readonly mediaKey: string;
  readonly authorityGeneration: number;
  readonly songGeneration: number;
}

let nextRestorationId = 0;
const activeRestorations = new WeakMap<PublicResultStore, Map<string, ActiveRestoration>>();

const audioMediaKey = (record: PublicSongRecord): string => {
  const audio = record.post.media.find((m) => m.role === "audio");
  return audio ? `${audio.uri}\0${audio.sha256}\0${audio.byteLength}` : "";
};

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

const isChainNotFoundError = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === "TransactionReceiptNotFoundError" ||
    error.name === "BlockNotFoundError" ||
    ("cause" in error &&
      error.cause !== error &&
      isChainNotFoundError((error as { cause?: unknown }).cause)));

/** Observes transaction receipts and RPC transport failures during a live song
 * proof so anchor binding uses the proved blockHash and only genuine RPC
 * transport outages (never local decode/JSON errors or missing receipts) retain
 * a kept proof across the 15 s refresh boundary. */
export function observeProvedReceipts(reads: PublicReadPorts): {
  readonly reads: PublicReadPorts;
  readonly receipts: Map<string, ReceiptEvidence>;
  readonly sawPerSongRead: () => boolean;
  readonly rpcTransportFailed: () => boolean;
} {
  const receipts = new Map<string, ReceiptEvidence>();
  let perSongRead = false;
  let transportFailed = false;
  const client = new Proxy(reads.client, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (name === "getTransactionReceipt" || name === "readContract") perSongRead = true;
        const result: unknown = Reflect.apply(value, target, args);
        if (!(result instanceof Promise)) return result;
        return result.then(
          (resolved) => {
            if (name === "getTransactionReceipt" && resolved && typeof resolved === "object") {
              const r = resolved as {
                status?: string;
                transactionHash?: string;
                blockHash?: string;
                blockNumber?: bigint;
              };
              if (
                r.status === "success" &&
                typeof r.transactionHash === "string" &&
                typeof r.blockHash === "string" &&
                typeof r.blockNumber === "bigint"
              ) {
                receipts.set(r.transactionHash.toLowerCase(), {
                  blockHash: r.blockHash,
                  blockNumber: r.blockNumber.toString(),
                });
              }
            }
            return resolved;
          },
          (error: unknown) => {
            if (!authorityRefused(error) && !isChainNotFoundError(error)) {
              transportFailed = true;
            }
            throw error;
          },
        );
      };
    },
  });
  return {
    reads: { ...reads, client },
    receipts,
    sawPerSongRead: () => perSongRead,
    rpcTransportFailed: () => transportFailed,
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
  if (age < 0 || age > store.maxAge(true)) return false;
  if (isSongRefused(store, kept.config.communityId, kept.record.post.postId)) return false;
  const authorityOk = kept.provisional
    ? authorityGeneration(store, kept.config.communityId) === kept.authorityGeneration
    : authorityCurrent(store, kept.config, kept.authorityGeneration);
  if (!authorityOk) return false;
  return songAudioCurrent(
    store,
    kept.config.communityId,
    kept.record.post.postId,
    kept.songGeneration,
  );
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
    if (activeRestorations.get(store)?.has(audioKey(config.communityId, postId))) continue;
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
    insist(age >= 0 && age <= store.maxAge(true), "public_audio_proof_expired", 503);
    if (isSongRefused(store, communityId, postId)) {
      throw new CommunityError("public_song_not_found", 404);
    }
    if (!songAudioCurrent(store, communityId, postId, kept.songGeneration)) {
      if (songAudioRefused(store, communityId, postId)) {
        throw new CommunityError("public_song_not_found", 404);
      }
      throw new CommunityError("public_audio_proof_expired", 503);
    }
    insist(
      kept.provisional
        ? authorityGeneration(store, communityId) === kept.authorityGeneration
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

  const held = store.peekOutage<KeptAudioSong>(key)?.value;
  const entryRepair = !held ? activeRestorations.get(store)?.get(key) : undefined;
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
      } else if (store.peekOutage<KeptAudioSong>(key)?.value === held) {
        store.drop(key);
      }
    }
  } else if ((await songChange(db, communityId, postId)).withdrawnAt) {
    // Immediate local refusal without touching the chain on a cold miss.
    retireSongAudio(store, communityId, postId, store.now());
    throw new CommunityError("public_song_not_found", 404);
  }

  let provedResult: KeptAudioSong | undefined;
  const prove = async (
    check: PublicCheck,
    restorationId?: number,
    joinSongGen?: number,
  ): Promise<KeptAudioSong> => {
    const endActive = beginSongAudioProof(store, communityId, postId);
    try {
      const effectiveRestorationId =
        restorationId ?? activeRestorations.get(store)?.get(key)?.id;
      if (
        joinSongGen !== undefined &&
        !songAudioCurrent(store, communityId, postId, joinSongGen) &&
        songAudioRefused(store, communityId, postId)
      ) {
        check.incomplete();
        throw new CommunityError("public_song_not_found", 404);
      }
      const attemptStartedAt = input.attempt
        ? check.startedAt
        : Math.min(oldestStartedAt, check.startedAt);
      const beforeAuthGen = authorityGeneration(store, communityId);
      const beforeSongGen = songAudioGeneration(store, communityId, postId);
      const startedSeq = songRefusalSeq(store, communityId);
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
        if (check.current?.() === false) {
          check.incomplete();
          throw new AuthoritySupersededError();
        }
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
          ? authorityGeneration(store, communityId) === authGen
          : authorityCurrent(store, config, authGen);
        return (
          check.current?.() !== false &&
          age >= 0 &&
          age <= PUBLIC_RESULT_MAX_MS &&
          authorityOk &&
          songAudioCurrent(store, communityId, postId, beforeSongGen) &&
          !isSongRefused(store, communityId, postId, startedSeq)
        );
      };
      check.guard?.(stillValid);
      const { reads: observedReads, receipts, rpcTransportFailed } = observeProvedReceipts(
        attempt.reads,
      );
      let records: Awaited<ReturnType<typeof publicSongs>>;
      try {
        records = await watched(() =>
          publicSongs(db, config, observedReads, postId, undefined, "posted"),
        );
      } catch (error) {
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
        const skipInvalidation =
          error instanceof CommunityError && error.code === "catalog_pending";
        if (
          !provisional &&
          !store.unreachable(error) &&
          !skipInvalidation &&
          (authorityRefused(error) || !rpcTransportFailed())
        ) {
          if (stillValid()) {
            if (error instanceof CommunityError && error.status === 404) {
              await recordSongRefusal(store, communityId, postId, attemptStartedAt, error.code, {
                selfActiveAudio: true,
              });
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
        if (!provisional && stillValid()) {
          await recordSongRefusal(
            store,
            communityId,
            postId,
            attemptStartedAt,
            "public_song_not_found",
            { selfActiveAudio: true },
          );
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
      if (!provisional) clearSongAudioRefusal(store, communityId, postId, startedSeq);
      const result: KeptAudioSong = {
        config,
        authorityGeneration: authGen,
        songGeneration: beforeSongGen,
        verifiedAt: attemptStartedAt,
        ...(provisional ? { provisional: true as const } : {}),
        ...(effectiveRestorationId !== undefined
          ? { restorationId: effectiveRestorationId }
          : {}),
        blockHash: anchor.blockHash,
        manifestSha256: anchor.manifestSha256,
        record,
      };
      provedResult = result;
      return result;
    } finally {
      endActive();
    }
  };

  let stale = false;
  const ask = (restorationId?: number, joinSongGen?: number) =>
    store
      .read<KeptAudioSong>(key, (c) => prove(c, restorationId, joinSongGen), input.background, {
        outage: true,
        onStale: () => { stale = true; },
      })
      .catch((error: unknown) => {
        throw reported(error);
      });

  const dropIfStale = () => {
    const current = store.peekOutage<KeptAudioSong>(key)?.value;
    if (current && !isProofFreshAndCurrent(store, current)) store.drop(key);
  };

  const dropFound = (found: KeptAudioSong) => {
    if (store.peekOutage<KeptAudioSong>(key)?.value === found) store.drop(key);
    else dropIfStale();
  };

  const makeProved = (kept: KeptAudioSong, rawForRefresh?: KeptAudioSong): ProvedSongAudio => {
    const cloned = structuredClone(kept);
    const isStale = stale || store.now() - kept.verifiedAt > PUBLIC_RESULT_MAX_MS;
    return {
      config: cloned.config,
      record: cloned.record,
      ...(isStale ? { stale: true as const } : {}),
      revalidate: () => revalidateAudioSong(store, db, cloned),
      drop: () => dropFound(kept),
      ...(rawForRefresh ? { verifyFresh: () => verifyFreshShared(rawForRefresh) } : {}),
    };
  };

  const proveFreshUnshared = async (restorationId?: number): Promise<ProvedSongAudio> => {
    let own: KeptAudioSong;
    try {
      own = await prove({ startedAt: store.now(), incomplete() {} }, restorationId);
    } catch (error) {
      if (error instanceof AuthoritySupersededError) {
        throw new CommunityError("public_audio_proof_expired", 503);
      }
      throw reported(error);
    }
    insist(isProofLive(store, own), "public_audio_proof_expired", 503);
    return makeProved(own);
  };

  const verifyFreshShared = async (stale: KeptAudioSong): Promise<ProvedSongAudio> => {
    const mediaKey = audioMediaKey(stale.record);
    let map = activeRestorations.get(store);
    const existing = map?.get(key);
    if (
      existing &&
      store.peek<KeptAudioSong>(key)?.restorationId !== existing.id &&
      stale.restorationId !== existing.id &&
      existing.mediaKey === mediaKey &&
      existing.authorityGeneration === stale.authorityGeneration &&
      existing.songGeneration === stale.songGeneration
    ) {
      return readShared(false, existing.id, stale.songGeneration);
    }
    const restoration: ActiveRestoration = {
      id: ++nextRestorationId,
      mediaKey,
      authorityGeneration: stale.authorityGeneration,
      songGeneration: stale.songGeneration,
    };
    if (!map) activeRestorations.set(store, (map = new Map()));
    map.set(key, restoration);
    store.drop(key);
    try {
      return await readShared(false, restoration.id);
    } finally {
      if (map.get(key) === restoration) {
        map.delete(key);
        if (!map.size) activeRestorations.delete(store);
      }
    }
  };

  const readShared = async (
    allowVerifyFresh: boolean,
    minRestorationId?: number,
    joinSongGen?: number,
  ): Promise<ProvedSongAudio> => {
    for (let pass = 1; pass <= 2; pass++) {
      provedResult = undefined;
      let found: KeptAudioSong;
      try {
        found = await ask(minRestorationId, joinSongGen);
      } catch (error) {
        if (error instanceof AuthoritySupersededError) {
          dropIfStale();
          continue;
        }
        throw error;
      }
      if (
        allowVerifyFresh &&
        minRestorationId === undefined &&
        found === checkedHeld &&
        isProofFreshAndCurrent(store, found)
      ) {
        return makeProved(found, found);
      }
      if (
        (minRestorationId !== undefined && (found.restorationId ?? 0) < minRestorationId) ||
        !isProofLive(store, found)
      ) {
        dropFound(found);
        continue;
      }
      const local = await verifyLocalAudioSong(db, found);
      if (local === "withdrawn") {
        retireSongAudio(store, communityId, postId, store.now());
        throw new CommunityError("public_song_not_found", 404);
      }
      if (local === "ok" && isProofLive(store, found)) {
        return makeProved(found, allowVerifyFresh && found !== provedResult ? found : undefined);
      }
      dropFound(found);
    }
    return proveFreshUnshared(minRestorationId);
  };

  const repair =
    entryRepair ??
    (!store.peek<KeptAudioSong>(key) ? activeRestorations.get(store)?.get(key) : undefined);
  return repair
    ? readShared(false, repair.id, repair.songGeneration)
    : readShared(true);
}
