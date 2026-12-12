import { decodeEventLog, type Hex } from "viem";
import {
  bytes32,
  canonical,
  exact,
  insist,
  integer,
  object,
} from "../community/common.ts";
import type { CommunityConfig } from "../community/config-manifest.ts";
import { fetchPublicIpfs } from "../community/ipfs.ts";
import { ipfsUri } from "../community/manifest-core.ts";
import {
  observePublication,
  postsAbi,
  publicationEvent,
  verifiedPostsHead,
} from "../community/post-chain.ts";
import { quarantined } from "../community/post-manifest.ts";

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

interface IndexedLog {
  address: string;
  transactionHash: Hex;
  blockHash: Hex;
  blockNumber: bigint;
  logIndex: number;
  removed?: boolean;
}

/** Consume a PostRevisionPublished log from Goldsky or the local confirmed
 * receipt. A removed, superseded or quarantined row cannot restore visibility.
 * Read directory history through the same eligible view as public songs. */
export async function goldskyVideo(
  log: IndexedLog,
  config: CommunityConfig,
  reads: PublicReadPorts,
  resolveSong: CommunityMediaPorts["song"],
) {
  if (log.removed || log.address.toLowerCase() !== reads.profile.address)
    return null;
  const { client, profile } = reads;
  const head = await verifiedPostsHead(client, profile, config);
  if (log.blockNumber > head || log.blockNumber < profile.deploymentBlock)
    return null;
  const receipt = await client.getTransactionReceipt({
    hash: log.transactionHash,
  });
  const source = receipt.logs.find(
    (x) =>
      x.logIndex === log.logIndex &&
      x.address.toLowerCase() === profile.address,
  );
  if (
    !source ||
    receipt.blockHash !== log.blockHash ||
    receipt.blockNumber !== log.blockNumber
  )
    return null;
  const args = decodeEventLog({
    abi: postsAbi,
    eventName: "PostRevisionPublished",
    topics: source.topics,
    data: source.data,
    strict: true,
  }).args;
  if (
    args.kind !== 1 ||
    args.communityId !== config.communityId ||
    args.revision !== 1n
  )
    return null;
  const event = publicationEvent(args, profile, 1);
  const history = reads.configurationHistory
    ? [...(await reads.configurationHistory())]
    : [config];
  if (quarantined(event, log.blockNumber, history, config)) return null;
  const issued = history.find(
    (c) =>
      c.configurationRevision === event.configurationRevision &&
      c.communityId === event.communityId,
  )!;
  const observed = await observePublication(
    client,
    profile,
    issued,
    log.transactionHash,
    issued.publisher,
    { ...event, videoRevision: 1 },
  );
  if (!observed || observed.blockHash !== log.blockHash) return null;
  const current = await client.readContract({
    address: profile.address,
    abi: postsAbi,
    functionName: "getPost",
    args: [event.communityId, event.postId],
    blockNumber: head,
  });
  if (
    current.kind !== 1 ||
    current.authorId !== event.authorId ||
    current.revision !== 1n ||
    current.configurationRevision !== args.configurationRevision ||
    current.manifestURI !== event.manifestURI ||
    current.manifestSha256 !== event.manifestSha256
  )
    return null;
  const { bytes } = await fetchPublicIpfs(
    event.manifestURI,
    event.manifestSha256,
    16384,
    reads.transport,
  );
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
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
  ipfsUri(video.uri);
  bytes32(video.sha256);
  integer(video.byteLength, 1, MAX_MEDIA_BYTES);
  bytes32(song.postId);
  bytes32(song.manifestSha256);
  bytes32(song.audioSha256);
  integer(song.revision, 1, Number.MAX_SAFE_INTEGER);
  integer(song.startSample, 0, Number.MAX_SAFE_INTEGER);
  insist(
    body.clip === "song" ||
      body.clip === "routine" ||
      body.clip === "performance",
    "video_manifest_invalid",
    503,
  );
  const policy =
    body.clip === "song"
      ? SONG_CLIP_POLICY
      : body.clip === "routine"
        ? NEW_CHOREOGRAPHY_CLIP_POLICY
        : DANCE_PRIVATE_MEDIA_POLICY;
  const duration = integer(
    song.durationSamples,
    policy.minSamples,
    policy.maxSamples,
  );
  if (body.clip === "routine")
    insist(
      duration % 48 === 0 && bytes32(body.referenceId),
      "video_manifest_invalid",
      503,
    );
  if (body.clip === "song")
    insist(body.referenceId === null, "video_manifest_invalid", 503);
  if (body.referenceId !== null) bytes32(body.referenceId);
  const key = songKeyOf({
    chainId: 6343,
    communityId: config.communityId,
    posts: config.postsContract,
    postId: bytes32(song.postId),
  });
  const revision = integer(song.revision, 1, Number.MAX_SAFE_INTEGER);
  const verified = await resolveSong(key, revision);
  insist(
    verified.communityId === config.communityId &&
      verified.songKey === key &&
      verified.songRevision === revision &&
      verified.publication?.postId === song.postId &&
      verified.publication?.manifestSha256 === song.manifestSha256 &&
      "0x" + verified.audioSha256 === song.audioSha256 &&
      verified.allowsDerivatives !== false &&
      integer(song.startSample, 0, Number.MAX_SAFE_INTEGER) + duration <=
        verified.durationSamples,
    "video_song_changed",
    503,
  );
  const normalized = {
    ...identity,
    schema: "pirate.community-video/1",
    visibility: "public",
    video,
    song,
    clip: body.clip,
    referenceId: body.referenceId,
  };
  insist(
    video.mediaType === "video/mp4" &&
      song.sampleRate === 48000 &&
      canonical(normalized) === text,
    "video_manifest_invalid",
    503,
  );
  return normalized;
}

export async function verifiedVideo(
  record: MediaRecord,
  config: CommunityConfig,
  reads: PublicReadPorts,
  resolveSong: CommunityMediaPorts["song"],
) {
  const journal = record.videoPost;
  insist(
    journal?.transactionHash && !journal.removed,
    "video_post_missing",
    503,
  );
  const receipt = await reads.client.getTransactionReceipt({
    hash: journal.transactionHash,
  });
  const log = receipt.logs.find(
    (x) => x.address.toLowerCase() === config.postsContract,
  );
  insist(log, "video_log_missing", 503);
  const indexed = await goldskyVideo(log, config, reads, resolveSong);
  insist(
    indexed &&
      canonical(indexed) ===
        canonical(videoManifest(record, config, journal)) &&
      journal.video.byteLength === record.rendition?.bytes &&
      journal.video.sha256 === "0x" + record.rendition.sha256,
    "video_post_unavailable",
    503,
  );
  return journal.video;
}
