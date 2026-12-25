/** Server-owned canonical Dance song projection. The ordinary verified public
 * post reader and pinned audio bytes are the only publication authority; no
 * browser field, readiness flag, cached feed row or selected capture supplies
 * the song facts. The supported audio shape is an exact MP3 frame stream.
 * Dance places everything on a clock of 48,000 samples a second, whatever rate
 * the file itself uses; the renderer cuts by time and resamples. */
import { sha256, type Hex } from "viem";
import { canonical, bytes32, hashJson, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { fetchPublicIpfs, readBoundedStream, type PublicIpfsCache } from "../packages/community/ipfs.ts";
import type { DanceCanonicalSource } from "../packages/dance-chain/reader.ts";
import type { CanonicalVideoSongFacts } from "../packages/community-media/contracts.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { readMp3Probe } from "../packages/moderation/mp3-windows.ts";
import { publicSongs, publishedSongs, type PublicReadPorts } from "./community-public.ts";
import { songChange, type SongChange } from "./song-changes.ts";
import { songPosts } from "./song-posts.ts";
import type { CommunityMediaPorts } from "./community-media-ports.ts";

const MAXIMUM_SONG_DURATION_MS = 15 * 60_000;

export async function probeDanceSongAudio(
  bytes: Uint8Array,
  signal: AbortSignal = AbortSignal.timeout(10_000),
): Promise<{ sampleRate: 48000; samples: number; receiptBytes: string }> {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice());
      controller.close();
    },
  });
  const probe = await readMp3Probe(stream, MAXIMUM_SONG_DURATION_MS, signal);
  insist(
    probe.container === "mp3" && probe.mimeType === "audio/mpeg" &&
      probe.tracks.length === 1 && probe.tracks[0]!.kind === "audio" &&
      probe.tracks[0]!.codec === "mp3" &&
      Number.isSafeInteger(probe.tracks[0]!.sampleRateHz) && probe.tracks[0]!.sampleRateHz > 0 &&
      Number.isSafeInteger(probe.durationMs) && probe.durationMs > 0,
    "dance_song_audio_unsupported",
    422,
  );
  // Layer III frames hold 1152 samples in MPEG-1 (32 kHz and up) and 576 below.
  // The probe rounds the duration to a millisecond, always far less than half a
  // frame, so the nearest whole number of frames is the exact count.
  const rate = probe.tracks[0]!.sampleRateHz,
    samplesPerFrame = rate >= 32_000 ? 1152 : 576,
    frames = Math.round((probe.durationMs * rate) / (samplesPerFrame * 1_000)),
    samples = Number(
      (BigInt(frames) * BigInt(samplesPerFrame) * 48_000n) / BigInt(rate),
    );
  insist(Number.isSafeInteger(samples) && samples > 0, "dance_song_audio_unsupported", 422);
  // Saved selections are bound to the hash of this receipt, so the 48 kHz form
  // must never change.
  const receipt = canonical({
    ...(rate === 48_000
      ? { schema: "pirate.dance-song-audio-probe/1" }
      : {
          schema: "pirate.dance-song-audio-probe/2",
          sourceSampleRateHz: rate,
        }),
    audioSha256: sha256(bytes),
    container: probe.container,
    mimeType: probe.mimeType,
    sampleRateHz: 48_000,
    durationMs: probe.durationMs,
    frames,
    samples,
    bitrateBps: probe.tracks[0]!.bitrateBps,
    bitrateMode: probe.tracks[0]!.bitrateMode,
  });
  return { sampleRate: 48_000, samples, receiptBytes: receipt };
}

export interface DancePublishedSongProjectionInput {
  db: D1Database;
  config: CommunityConfig;
  source?: DanceCanonicalSource;
  reads: PublicReadPorts;
  currentConfiguration(): Promise<CommunityConfig>;
  probe?: typeof probeDanceSongAudio;
}
/** Song facts for a page. Whoever posts proves the song itself again. */
export interface DanceShownSongInput extends DancePublishedSongProjectionInput {
  /** The published song as it was proved a moment ago. */
  provedSong?: (postId: string) => ReturnType<typeof publicSongs>;
}

import { bucketOfPublicIpfsCache, publicIpfsCacheKey } from "./public-ipfs-cache.ts";

interface VerifiedSongAudioProbe {
  readonly etag: string;
  readonly version?: string;
  readonly uri: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly measured: Awaited<ReturnType<typeof probeDanceSongAudio>>;
}
const verifiedSongAudioProbes = new WeakMap<R2Bucket, Map<string, VerifiedSongAudioProbe>>();
const VERIFIED_SONG_PROBE_LIMIT = 128;

function bucketSongProbes(bucket: R2Bucket) {
  let map = verifiedSongAudioProbes.get(bucket);
  if (!map) {
    map = new Map();
    verifiedSongAudioProbes.set(bucket, map);
  }
  return map;
}

function rememberSongProbe(bucket: R2Bucket, key: string, entry: VerifiedSongAudioProbe) {
  const map = bucketSongProbes(bucket);
  map.delete(key);
  map.set(key, entry);
  while (map.size > VERIFIED_SONG_PROBE_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function validatedProjectionScope(input: DancePublishedSongProjectionInput) {
  const config = structuredClone(input.config),
    source = input.source ? structuredClone(input.source) : undefined;
  insist(
    config.schema === "pirate.community-config/4" &&
      config.chainId === 6343 &&
      input.reads.profile.address === config.postsContract &&
      (!source ||
        (source.domain.chainId === 6343n &&
          config.communityId === source.domain.communityId &&
          config.directory === source.pin.directory &&
          config.postsContract === source.pin.posts &&
          config.learningRecords === source.pin.v4 &&
          config.publisher === source.pin.fixedPublisher &&
          input.reads.profile.runtimeCodeHash === source.pin.postsRuntimeHash)),
    "dance_song_projection_source_changed",
    503,
  );
  const probe = input.probe ?? probeDanceSongAudio;
  async function verifiedSongs(
    songs: typeof publicSongs,
    postId?: string,
    head?: import("../packages/community-media/video-post.ts").VideoHead,
  ) {
    const fresh = await input.currentConfiguration();
    insist(
      canonical(fresh) === canonical(config),
      "dance_song_configuration_changed",
      503,
    );
    const cached = input.reads.configurationHistory ? [...await input.reads.configurationHistory()] : [];
    insist(
      !cached.some((row) => row.configurationRevision === fresh.configurationRevision &&
        canonical(row) !== canonical(fresh)),
      "dance_song_configuration_changed",
      503,
    );
    const history = cached.some((row) => canonical(row) === canonical(fresh))
      ? cached
      : [...cached, fresh];
    const reads: PublicReadPorts = {
      ...input.reads,
      configurationHistory: async () => history,
    };
    return songs(input.db, fresh, reads, postId, head);
  }
  async function measurePost(post: Awaited<ReturnType<typeof publicSongs>>[number]["post"]) {
    insist(
      post.chainId === config.chainId &&
        post.postsContract === config.postsContract && post.communityId === config.communityId &&
        post.kind === "song",
      "dance_song_revision_changed",
      409,
    );
    const audio = post.media.filter((row) => row.role === "audio");
    insist(audio.length === 1, "dance_song_audio_changed", 409);
    const reference = audio[0]!;
    const r2 = !input.probe ? bucketOfPublicIpfsCache(input.reads.contentCache) : undefined;
    const cacheKey = r2 ? publicIpfsCacheKey(reference.uri, reference.sha256) : undefined;
    let measured: Awaited<ReturnType<typeof probeDanceSongAudio>> | undefined;
    if (r2 && cacheKey) {
      const known = bucketSongProbes(r2).get(cacheKey);
      if (
        known &&
        known.uri === reference.uri &&
        known.sha256 === reference.sha256 &&
        known.byteLength === reference.byteLength
      ) {
        const head = await r2.head(cacheKey).catch(() => null);
        if (
          head &&
          head.etag === known.etag &&
          head.version === known.version &&
          head.size === reference.byteLength
        ) {
          measured = known.measured;
        } else {
          bucketSongProbes(r2).delete(cacheKey);
        }
      }
    }
    if (!measured) {
      let readEtag: string | undefined;
      let readVersion: string | undefined;
      let readMatched = false;
      const localDanceAudioLabel = "r2:verified-dance-song-audio";
      const observedCache: PublicIpfsCache | undefined =
        r2 && cacheKey && input.reads.contentCache
          ? {
              label: localDanceAudioLabel,
              async read(uri, digest, maximum) {
                if (uri !== reference.uri || digest !== reference.sha256) {
                  return input.reads.contentCache!.read(uri, digest, maximum);
                }
                const stored = await r2.get(cacheKey);
                if (!stored) return undefined;
                if (stored.size > maximum) {
                  await stored.body.cancel();
                  insist(false, "ipfs_content_too_large", 503);
                }
                readEtag = stored.etag;
                readVersion = stored.version;
                readMatched = stored.size === reference.byteLength;
                return readBoundedStream(stored.body, maximum);
              },
              write: (uri, digest, data) =>
                input.reads.contentCache!.write(uri, digest, data),
            }
          : input.reads.contentCache;
      const { bytes, gateway } = await fetchPublicIpfs(
        reference.uri,
        reference.sha256,
        reference.byteLength,
        input.reads.transport,
        observedCache,
      );
      insist(bytes.byteLength === reference.byteLength, "dance_song_audio_changed", 409);
      measured = await probe(bytes.slice());
      if (
        r2 &&
        cacheKey &&
        gateway === localDanceAudioLabel &&
        readMatched &&
        readEtag
      ) {
        rememberSongProbe(r2, cacheKey, {
          etag: readEtag,
          version: readVersion,
          uri: reference.uri,
          sha256: reference.sha256,
          byteLength: reference.byteLength,
          measured,
        });
      }
    }
    insist(
      measured.sampleRate === 48_000 && measured.samples > 0 &&
        typeof measured.receiptBytes === "string" && measured.receiptBytes.length <= 128 * 1024,
      "dance_song_audio_unsupported",
      422,
    );
    const key = songKeyOf({
      chainId: config.chainId,
      posts: config.postsContract,
      communityId: config.communityId,
      postId: post.postId,
    });
    return {
      communityId: config.communityId,
      songKey: key,
      songRevision: post.revision,
      audioSha256: reference.sha256.slice(2),
      durationSamples: measured.samples,
      title: post.title,
      ...(post.terms !== undefined ? { allowsDerivatives: post.terms.allowsDerivatives } : {}),
    };
  }
  return { config, source, verifiedSongs, measurePost };
}

/** What the community shows of a song in place of its signed post. */
const corrected = ({ title, artist }: SongChange) => ({
  ...(title ? { title } : {}),
  ...(artist ? { artist } : {}),
});

/** Exact song facts for the existing media capability/reservation port. This
 * rereads the fresh authenticated configuration and verified Posts proof on
 * every use; the public history cache may supply older revisions, but never
 * substitutes for the current fresh configuration. */
export function createDancePublishedSongProjection(
  input: DancePublishedSongProjectionInput,
): CommunityMediaPorts["song"] {
  const { config, verifiedSongs, measurePost } = validatedProjectionScope(input);
  return async (songKey, songRevision, head) => {
    bytes32(songKey);
    insist(Number.isSafeInteger(songRevision) && songRevision > 0, "dance_song_revision_changed", 409);
    // A recording made before its song was withdrawn can still be finished and
    // reviewed. The mark keeps it from the public and refuses a new one.
    // Without a post the index may be behind, and the list brings it up to date.
    const postId = (await songPosts(input.db, config, [songKey])).get(songKey);
    const records = await verifiedSongs(publishedSongs, postId, head);
    const matches = records.filter(({ post }) =>
      songKeyOf({
        chainId: config.chainId,
        posts: config.postsContract,
        communityId: config.communityId,
        postId: post.postId,
      }) === songKey,
    );
    insist(matches.length === 1, "dance_song_not_found", 404);
    const post = matches[0]!.post;
    insist(post.revision === songRevision, "dance_song_revision_changed", 409);
    const change = await songChange(input.db, config.communityId, post.postId);
    return {
      ...await measurePost(post),
      ...corrected(change),
      ...(change.withdrawnAt ? { withdrawn: true as const } : {}),
      publication: { postId: post.postId, manifestSha256: hashJson(post) },
    };
  };
}

/** PostId-indexed canonical video song facts over the same verified public post
 * and audio probe authority used at reservation and render time. */
export function createDancePublishedSongFactsByPostId(
  input: DanceShownSongInput,
): NonNullable<CommunityMediaPorts["songByPostId"]> {
  const { config, verifiedSongs, measurePost } = validatedProjectionScope(input);
  return async (postId): Promise<CanonicalVideoSongFacts> => {
    bytes32(postId);
    const records = await (input.provedSong?.(postId) ?? verifiedSongs(publicSongs, postId));
    insist(records.length === 1, "dance_song_not_found", 404);
    const post = records[0]!.post;
    const base = await measurePost(post);
    return {
      version: "pirate.community-video-song-facts/1",
      ...base,
      ...corrected(await songChange(input.db, config.communityId, post.postId)),
      postId: post.postId,
      postRevision: post.revision,
      audioRevision: post.revision,
    };
  };
}
