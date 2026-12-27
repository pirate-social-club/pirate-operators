import {
  decodeEventLog,
  type Hex,
  type TransactionReceipt,
} from "viem";
import {
  bytes32,
  canonical,
  CommunityError,
  exact,
  insist,
  integer,
  object,
} from "../community/common.ts";
import { isBlockHash, isEarlyReceipt } from "../community/canonical-transaction.ts";
import type { CommunityConfig } from "../community/config-manifest.ts";
import { fetchPublicIpfs } from "../community/ipfs.ts";
import { ipfsUri } from "../community/manifest-core.ts";
import {
  checkPostsDeployment,
  postsAbi,
  publicationEvent,
  together,
} from "../community/post-chain.ts";
import {
  quarantined,
  type PublicationEvent,
} from "../community/post-manifest.ts";

import type { PublicReadPorts } from "../../services/community-public.ts";
import type { MediaRecord, VideoJournal } from "./contracts.ts";
import type { CommunityMediaPorts } from "../../services/community-media-ports.ts";
import { songKeyOf } from "../protocol/records.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../dance/contracts.ts";
import { danceReferenceIdForMedia } from "./choreography.ts";
import {
  MAX_MEDIA_BYTES,
  NEW_CHOREOGRAPHY_CLIP_POLICY,
  SONG_CLIP_POLICY,
} from "./validation.ts";

export function videoManifest(
  record: MediaRecord,
  config: CommunityConfig,
  journal: Pick<
    VideoJournal,
    "postId" | "authorId" | "configurationRevision" | "video"
  >,
  hidden = false,
) {
  const identity = {
    schema: "pirate.community-video/1",
    chainId: 6343,
    postsContract: config.postsContract,
    communityId: record.communityId,
    postId: journal.postId,
    authorId: journal.authorId,
    configurationRevision: hidden
      ? config.configurationRevision
      : journal.configurationRevision,
    kind: 1,
  };
  if (hidden) return { ...identity, revision: 2, visibility: "hidden" };
  const song = record.publicSong;
  insist(song, "video_song_missing", 409);
  return {
    ...identity,
    revision: 1,
    visibility: "public",
    video: journal.video,
    song: {
      postId: bytes32(song.postId),
      manifestSha256: bytes32(song.manifestSha256),
      revision: record.songRevision,
      audioSha256: bytes32("0x" + record.audioSha256),
      startSample: record.startSample,
      durationSamples: record.durationSamples,
      sampleRate: 48000,
    },
    clip: record.performance
      ? "performance"
      : record.danceIntent === "new_choreography"
        ? "routine"
        : "song",
    referenceId:
      record.danceIntent === "new_choreography"
        ? danceReferenceIdForMedia({
            communityId: record.communityId,
            songKey: record.songKey,
            resourceId: record.id,
          })
        : (record.performance?.referenceId ?? null),
  };
}

export interface IndexedLog {
  address: string;
  transactionHash: Hex;
  blockHash: Hex;
  blockNumber: bigint;
  logIndex: number;
  removed?: boolean;
}

export interface VideoHead {
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
}

type ResolveSong = (
  key: string,
  revision: number,
  head: VideoHead,
) => ReturnType<CommunityMediaPorts["song"]>;

export type PublicVideo = ReturnType<typeof parsePublicVideo>;
export type VideoReplayResult =
  | { kind: "upsert"; event: PublicationEvent; video: PublicVideo }
  | { kind: "hidden"; event: PublicationEvent }
  | { kind: "ignore" }
  | { kind: "removed"; canonicalHash: Hex }
  | { kind: "reorg" }
  | { kind: "retry" | "invalid"; reason: string; event?: PublicationEvent }
  | {
      kind: "suppressed";
      reason:
        | "quarantined"
        | "superseded"
        | "unsupported_revision"
        | "video_manifest_invalid"
        | "video_song_changed";
      event: PublicationEvent;
    };

function parsePublicVideo(text: string, event: PublicationEvent) {
  const body = object(JSON.parse(text));
  const { manifestURI, manifestSha256, ...identity } = event;
  const video = object(body.video),
    song = object(body.song);
  exact(video, ["uri", "byteLength", "sha256", "mediaType"]);
  exact(song, [
    "postId",
    "manifestSha256",
    "revision",
    "audioSha256",
    "startSample",
    "durationSamples",
    "sampleRate",
  ]);
  const clip = body.clip;
  insist(
    (clip === "song" || clip === "routine" || clip === "performance") &&
      video.mediaType === "video/mp4" &&
      song.sampleRate === 48000,
    "video_manifest_invalid",
    503,
  );
  const policy =
    clip === "song"
      ? SONG_CLIP_POLICY
      : clip === "routine"
        ? NEW_CHOREOGRAPHY_CLIP_POLICY
        : DANCE_PRIVATE_MEDIA_POLICY;
  const durationSamples = integer(
    song.durationSamples,
    policy.minSamples,
    policy.maxSamples,
  );
  const referenceId =
    body.referenceId === null ? null : bytes32(body.referenceId);
  insist(
    (clip === "song" || durationSamples % 48 === 0) &&
      (clip !== "routine" || referenceId !== null) &&
      (clip !== "song" || referenceId === null),
    "video_manifest_invalid",
    503,
  );
  const normalized = {
    ...identity,
    schema: "pirate.community-video/1",
    visibility: "public",
    video: {
      uri: ipfsUri(video.uri),
      byteLength: integer(video.byteLength, 1, MAX_MEDIA_BYTES),
      sha256: bytes32(video.sha256),
      mediaType: video.mediaType,
    },
    song: {
      postId: bytes32(song.postId),
      manifestSha256: bytes32(song.manifestSha256),
      revision: integer(song.revision, 1, Number.MAX_SAFE_INTEGER),
      audioSha256: bytes32(song.audioSha256),
      startSample: integer(song.startSample, 0, Number.MAX_SAFE_INTEGER),
      durationSamples,
      sampleRate: song.sampleRate,
    },
    clip,
    referenceId,
  } as const;
  insist(canonical(normalized) === text, "video_manifest_invalid", 503);
  return normalized;
}

/** Identical deliveries of a current verified row count as one match. */
export function matchVideoRoutine(
  performance: PublicVideo,
  rows: readonly PublicVideo[],
) {
  if (performance.clip !== "performance" || performance.referenceId === null)
    return null;
  const matches = rows.filter(
    (row) =>
      row.clip === "routine" &&
      row.referenceId === performance.referenceId &&
      row.chainId === performance.chainId &&
      row.postsContract === performance.postsContract &&
      row.communityId === performance.communityId &&
      row.song.postId === performance.song.postId &&
      row.song.revision === performance.song.revision &&
      row.song.manifestSha256 === performance.song.manifestSha256 &&
      row.song.audioSha256 === performance.song.audioSha256 &&
      row.song.sampleRate === performance.song.sampleRate &&
      row.song.startSample === performance.song.startSample &&
      row.song.durationSamples === performance.song.durationSamples,
  );
  const [first, ...others] = matches;
  if (!first) return null;
  if (!others.length) return first;
  const body = canonical(first);
  return others.every((row) => canonical(row) === body) ? first : null;
}

async function hydrateVideo(
  event: PublicationEvent,
  reads: PublicReadPorts,
  head: VideoHead,
  resolveSong: ResolveSong,
): Promise<VideoReplayResult> {
  const { manifestURI, manifestSha256, ...identity } = event;
  const { bytes } = await fetchPublicIpfs(
    manifestURI,
    manifestSha256,
    16384,
    reads.transport,
    reads.contentCache,
  );
  let video: PublicVideo;
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    if (event.revision === 2) {
      const hidden = {
        ...identity,
        schema: "pirate.community-video/1",
        visibility: "hidden",
      };
      insist(canonical(hidden) === text, "video_manifest_invalid", 503);
      return { kind: "hidden", event };
    }
    video = parsePublicVideo(text, event);
  } catch {
    return { kind: "suppressed", reason: "video_manifest_invalid", event };
  }
  const { song } = video;
  const key = songKeyOf({
    chainId: event.chainId,
    communityId: event.communityId,
    posts: event.postsContract,
    postId: song.postId,
  });
  const verified = await resolveSong(key, song.revision, head).catch(
    (error) => {
      if (
        error instanceof CommunityError &&
        (error.code === "dance_song_revision_changed" ||
          error.code === "dance_song_not_found" ||
          error.code === "dance_song_audio_changed" ||
          error.code === "dance_song_audio_unsupported")
      )
        return null;
      throw error;
    },
  );
  if (
    !verified ||
    verified.communityId !== event.communityId ||
    verified.songKey !== key ||
    verified.songRevision !== song.revision ||
    verified.publication?.postId !== song.postId ||
    verified.publication.manifestSha256 !== song.manifestSha256 ||
    "0x" + verified.audioSha256 !== song.audioSha256 ||
    verified.allowsDerivatives === false ||
    !Number.isSafeInteger(verified.durationSamples) ||
    song.startSample > verified.durationSamples - song.durationSamples
  )
    return { kind: "suppressed", reason: "video_song_changed", event };
  return { kind: "upsert", video, event };
}

async function blockHash({ client }: PublicReadPorts, blockNumber: bigint) {
  const block = await client.getBlock({ blockNumber });
  insist(
    block.number === undefined || block.number === blockNumber,
    "video_block_unavailable",
    503,
  );
  return bytes32(block.hash);
}

/** Pins one confirmed block so videos of the same song on one page read it at the same head. */
export async function pinVideoHead(
  reads: PublicReadPorts,
  config: CommunityConfig,
): Promise<VideoHead> {
  const { client, profile } = reads;
  const tip = await client.getBlockNumber({ cacheTime: 0 });
  insist(typeof tip === "bigint", "video_block_unavailable", 503);
  const blockNumber = tip - 1n;
  insist(
    config.chainId === 6343 && profile.address === config.postsContract,
    "wrong_posts_profile",
    503,
  );
  insist(
    blockNumber >= profile.deploymentBlock && blockNumber < tip,
    "posts_not_confirmed",
    503,
  );
  const hash = await blockHash(reads, blockNumber);
  return Object.freeze({ blockNumber, blockHash: hash });
}

// Pin the hash before reading deployment state so the final check also
// covers runtime and Directory verification at this height.
async function pinHead<T>(
  reads: PublicReadPorts,
  config: CommunityConfig,
  requested: VideoHead | undefined,
  /** Reads that wait only for the pinned hash. */
  alongside: (head: VideoHead) => Promise<T>,
): Promise<{ head: VideoHead; alongside: T } | null> {
  const { client, profile } = reads;
  const pin = requested === undefined ? undefined : { ...requested };
  const [, tip] = await together([
    client.getChainId().then((chainId) =>
      insist(
        chainId === 6343 &&
          config.chainId === 6343 &&
          profile.address === config.postsContract,
        "wrong_posts_profile",
        503,
      ),
    ),
    client.getBlockNumber({ cacheTime: 0 }),
  ]);
  insist(typeof tip === "bigint", "video_block_unavailable", 503);
  const blockNumber = pin ? pin.blockNumber : tip - 1n;
  insist(typeof blockNumber === "bigint", "invalid_block", 503);
  insist(
    blockNumber >= profile.deploymentBlock && blockNumber < tip,
    "posts_not_confirmed",
    503,
  );
  const hash = await blockHash(reads, blockNumber);
  if (pin && hash !== bytes32(pin.blockHash)) return null;
  const head = Object.freeze({ blockNumber, blockHash: hash });
  const [, also] = await together([
    checkPostsDeployment(client, profile, config, blockNumber),
    alongside(head),
  ]);
  return { head, alongside: also };
}

// The lease handler can only turn our own definitive publication outcomes
// into a 410. Never forward these codes from a failed dependency read.
export function isVideoPostUnavailable(code: string) {
  return (
    code === "video_post_missing" ||
    code === "video_post_unavailable" ||
    code === "video_song_changed" ||
    code === "video_manifest_invalid"
  );
}

function retry(error: unknown, event?: PublicationEvent): VideoReplayResult {
  return {
    kind: "retry",
    reason:
      error instanceof CommunityError && !isVideoPostUnavailable(error.code)
        ? error.code
        : "video_read_unavailable",
    event,
  };
}

function decodePublication(source: {
  topics: [Hex, ...Hex[]] | [];
  data: Hex;
}) {
  insist(source.topics.length === 4, "video_event_invalid", 503);
  return decodeEventLog({
    abi: postsAbi,
    eventName: "PostRevisionPublished",
    topics: source.topics,
    data: source.data,
    strict: true,
  }).args;
}

async function readRevision(
  log: IndexedLog,
  config: CommunityConfig,
  reads: PublicReadPorts,
  history: CommunityConfig[],
  head: VideoHead,
  resolveSong: ResolveSong,
  journal?: { receipt: TransactionReceipt; postId: Hex },
): Promise<VideoReplayResult> {
  const { client, profile } = reads;
  const readPost = (communityId: Hex, postId: Hex) =>
    client.readContract({
      address: profile.address,
      abi: postsAbi,
      functionName: "getPost",
      args: [communityId, postId],
      blockNumber: head.blockNumber,
    });
  let event: PublicationEvent | undefined;
  try {
    insist(typeof log.blockNumber === "bigint", "invalid_block");
    if (
      log.address.toLowerCase() !== profile.address ||
      log.blockNumber < profile.deploymentBlock
    )
      return { kind: "ignore" };
    bytes32(log.transactionHash);
    bytes32(log.blockHash);
    integer(log.logIndex, 0, Number.MAX_SAFE_INTEGER);
  } catch {
    return { kind: "invalid", reason: "video_location_invalid" };
  }
  if (log.blockNumber > head.blockNumber)
    return { kind: "retry", reason: "posts_not_confirmed" };
  try {
    // Asked together, judged in the same order as before: the block first.
    const canonicalRead = blockHash(reads, log.blockNumber),
      receiptRead = journal
        ? Promise.resolve(journal.receipt)
        : client.getTransactionReceipt({ hash: log.transactionHash }),
      postRead = journal && readPost(config.communityId, journal.postId);
    await Promise.allSettled([canonicalRead, receiptRead, postRead]);
    const canonicalHash = await canonicalRead;
    // An answer from before the block was closed is not a removal.
    const early = { kind: "retry", reason: "posts_not_confirmed" } as const;
    if (!isBlockHash(canonicalHash) || !isBlockHash(log.blockHash)) return early;
    if (canonicalHash !== log.blockHash)
      return { kind: "removed", canonicalHash };
    if (log.removed) return { kind: "ignore" };
    const receipt = await receiptRead;
    if (isEarlyReceipt(receipt)) return early;
    const matches = receipt.logs.filter((x) => x.logIndex === log.logIndex);
    const source = matches[0];
    if (
      receipt.status !== "success" ||
      receipt.transactionHash !== log.transactionHash ||
      receipt.blockHash !== log.blockHash ||
      receipt.blockNumber !== log.blockNumber ||
      matches.length !== 1 ||
      !source ||
      source.removed ||
      source.address.toLowerCase() !== profile.address ||
      source.transactionHash !== log.transactionHash ||
      source.blockHash !== log.blockHash ||
      source.blockNumber !== log.blockNumber
    )
      return { kind: "invalid", reason: "video_provenance_invalid" };
    try {
      const args = decodePublication(source);
      if (args.kind !== 1 || args.communityId !== config.communityId)
        return { kind: "ignore" };
      event = publicationEvent(args, profile, 1);
    } catch {
      return { kind: "invalid", reason: "video_event_invalid" };
    }
    const { communityId, configurationRevision } = event;
    const issued = history.filter(
      (c) =>
        c.communityId === communityId &&
        c.configurationRevision === configurationRevision,
    );
    insist(
      issued.length === 1 && issued[0]!.directory === config.directory,
      "publication_configuration_missing",
      503,
    );
    if (quarantined(event, log.blockNumber, history, config))
      return { kind: "suppressed", reason: "quarantined", event };
    const current = await (event.postId === journal?.postId && postRead
      ? postRead
      : readPost(event.communityId, event.postId));
    if (current.revision > BigInt(event.revision))
      return { kind: "suppressed", reason: "superseded", event };
    if (
      current.kind !== 1 ||
      current.authorId !== event.authorId ||
      current.revision !== BigInt(event.revision) ||
      current.configurationRevision !== BigInt(event.configurationRevision) ||
      current.manifestURI !== event.manifestURI ||
      current.manifestSha256 !== event.manifestSha256
    )
      return { kind: "invalid", reason: "video_post_mismatch", event };
    if (event.revision !== 1 && event.revision !== 2)
      return { kind: "suppressed", reason: "unsupported_revision", event };
    return await hydrateVideo(event, reads, head, resolveSong);
  } catch (error) {
    return retry(error, event);
  }
}

type JournalLocation = { transactionHash: Hex; postId: Hex };

function journalLog(
  receipt: TransactionReceipt,
  config: CommunityConfig,
  journal: JournalLocation,
) {
  const matches = receipt.logs.filter((log) => {
    if (log.address.toLowerCase() !== config.postsContract) return false;
    try {
      const args = decodePublication(log);
      return (
        args.kind === 1 &&
        args.revision === 1n &&
        args.communityId === config.communityId &&
        args.postId === journal.postId
      );
    } catch {
      return false;
    }
  });
  const log = matches[0];
  insist(
    matches.length === 1 &&
      log &&
      receipt.transactionHash === journal.transactionHash &&
      log.transactionHash === journal.transactionHash,
    "video_log_missing",
    503,
  );
  return log;
}

/** The song a record names, asked for as soon as the block is pinned. */
interface ExpectedSong {
  key: string;
  revision: number;
  /** Set only when the song itself was the reason a video was refused. */
  refusal?: { error: unknown };
}

async function readBatch(
  inputs: readonly ({ log: IndexedLog } | JournalLocation)[],
  config: CommunityConfig,
  reads: PublicReadPorts,
  resolveSong: ResolveSong,
  pin?: VideoHead,
  expected?: ExpectedSong,
): Promise<{ head: VideoHead | null; results: VideoReplayResult[] }> {
  const reorg = () => ({
    head: null,
    results: inputs.map(() => ({ kind: "reorg" as const })),
  });
  let early: ReturnType<ResolveSong> | undefined;
  // The song counts only where the proved post asks for it, so a video that is
  // refused for its own reason keeps that reason.
  const songOfPost: ResolveSong = async (key, revision, head) => {
    const named = key === expected?.key && revision === expected.revision;
    try {
      return await (named && early ? early : resolveSong(key, revision, head));
    } catch (error) {
      if (expected) expected.refusal = { error };
      throw error;
    }
  };
  try {
    const pinned = await pinHead(reads, config, pin, (head) => {
      if (expected) {
        early = (async () => resolveSong(expected.key, expected.revision, head))();
        early.catch(() => {});
      }
      return together(
        inputs.map((input) =>
          "log" in input
            ? undefined
            : reads.client.getTransactionReceipt({
                hash: input.transactionHash,
              }),
        ),
      );
    });
    if (!pinned) return reorg();
    const { head, alongside: receipts } = pinned;
    const history = reads.configurationHistory
      ? [...(await reads.configurationHistory())]
      : [config];
    const results: VideoReplayResult[] = [];
    for (const [index, input] of inputs.entries()) {
      const receipt = receipts[index];
      const log =
        "log" in input ? input.log : journalLog(receipt!, config, input);
      results.push(
        await readRevision(
          log,
          config,
          reads,
          history,
          head,
          songOfPost,
          "log" in input ? undefined : { receipt: receipt!, postId: input.postId },
        ),
      );
    }
    if ((await blockHash(reads, head.blockNumber)) !== head.blockHash)
      return reorg();
    return { head, results };
  } catch (error) {
    if (expected) expected.refusal = undefined;
    return { head: null, results: inputs.map(() => retry(error)) };
  } finally {
    // No read or index write of this check outlives it.
    await Promise.allSettled([early]);
  }
}

/** One result per supplied location, in input order. No cursor is advanced. */
export function readVideoRevisions(
  logs: readonly IndexedLog[],
  config: CommunityConfig,
  reads: PublicReadPorts,
  resolveSong: ResolveSong,
  pin?: VideoHead,
) {
  return readBatch(
    logs.map((log) => ({ log })),
    config,
    reads,
    resolveSong,
    pin,
  );
}

/** Legacy public-row interface. Incremental projections need the typed results. */
export async function goldskyVideo(
  log: IndexedLog,
  config: CommunityConfig,
  reads: PublicReadPorts,
  resolveSong: CommunityMediaPorts["song"],
) {
  if (log.removed || log.address.toLowerCase() !== reads.profile.address)
    return null;
  const { results } = await readVideoRevisions(
    [log],
    config,
    reads,
    resolveSong,
  );
  const result = results[0]!;
  if (result.kind === "upsert") return result.video;
  if (result.kind === "suppressed" && result.reason === "video_song_changed")
    throw new CommunityError(result.reason, 503);
  if (
    ((result.kind === "retry" && result.reason !== "posts_not_confirmed") ||
      (result.kind === "suppressed" &&
        result.reason === "video_manifest_invalid")) &&
    (!result.event || result.event.revision === 1)
  )
    throw new CommunityError(result.reason, 503);
  return null;
}

/** Proves a record's published video and its song, and names the block this was
 * proved at. When the song was the reason to refuse, the error carries the
 * song's own error as its cause. */
export async function verifiedVideoAt(
  record: MediaRecord,
  config: CommunityConfig,
  reads: PublicReadPorts,
  resolveSong: CommunityMediaPorts["song"],
  pin?: VideoHead,
) {
  const journal = record.videoPost;
  insist(
    journal?.transactionHash && !journal.removed && !journal.kept,
    "video_post_missing",
    503,
  );
  const expected: ExpectedSong = {
    key: record.songKey,
    revision: record.songRevision,
  };
  const { head, results } = await readBatch(
    [{ transactionHash: journal.transactionHash, postId: journal.postId }],
    config,
    reads,
    resolveSong,
    pin,
    expected,
  );
  const result = results[0]!;
  const refused = (reason: string) => {
    const error = new CommunityError(reason, 503);
    if (expected.refusal) error.cause = expected.refusal.error;
    return error;
  };
  if (result.kind === "retry" || result.kind === "invalid")
    throw refused(result.reason);
  if (result.kind === "reorg" || result.kind === "removed")
    throw new CommunityError("video_chain_reorganized", 503);
  if (result.kind === "ignore")
    throw new CommunityError("video_log_missing", 503);
  if (
    result.kind === "suppressed" &&
    (result.reason === "video_song_changed" ||
      result.reason === "video_manifest_invalid")
  )
    throw refused(result.reason);
  insist(
    head &&
      result.kind === "upsert" &&
      canonical(result.video) ===
        canonical(videoManifest(record, config, journal)) &&
      journal.video.byteLength === record.rendition?.bytes &&
      journal.video.sha256 === "0x" + record.rendition.sha256,
    "video_post_unavailable",
    503,
  );
  return { video: journal.video, head };
}
export async function verifiedVideo(...args: Parameters<typeof verifiedVideoAt>) {
  return (await verifiedVideoAt(...args)).video;
}
