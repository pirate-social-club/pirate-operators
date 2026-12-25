import type { Hex } from "viem";
import { MAX_AUDIO_BYTES } from "../../packages/community/common.ts";
import {
  fetchPublicIpfs,
  publicGateways,
  type IpfsTransport,
} from "../../packages/community/ipfs.ts";
import { ipfsUri } from "../../packages/community/manifest-core.ts";
import type {
  MediaRecord,
  PublishedMediaSong,
  RenditionFacts,
} from "../../packages/community-media/contracts.ts";
import {
  DEFAULT_RENDER_TIMEOUT_MS,
  FFmpegMediaProcessor,
} from "../../packages/community-media/ffmpeg.ts";
import {
  MAX_MEDIA_BYTES,
  MediaError,
  requireMedia,
  sha256,
} from "../../packages/community-media/validation.ts";
import { privateDirectory } from "./backend-state.ts";
import {
  createHostVerifiedAudioCache,
  type HostVerifiedAudioCache,
  type PinnedFfmpegObservation,
} from "./community-dance-renderer-ffmpeg.ts";

export {
  createHostVerifiedAudioCache,
  DanceRendererSlowStart,
  parseFfmpegVersionLine,
  PINNED_FFMPEG_MAJOR,
  PINNED_FFMPEG_MINOR,
  purgeDirectoryContents,
  REQUIRED_FFMPEG_ENCODERS,
  verifyPinnedFfmpegTools,
  type HostVerifiedAudioCache,
  type PinnedFfmpegObservation,
} from "./community-dance-renderer-ffmpeg.ts";

export const DEFAULT_AUDIO_IPFS_TIMEOUT_MS = 15_000;
export const MAX_RENDER_METADATA_BYTES = 8192;
export const MAX_DANCE_RENDER_REQUEST_BYTES =
  MAX_MEDIA_BYTES + MAX_AUDIO_BYTES + MAX_RENDER_METADATA_BYTES + 4;

const DIGEST_HEX_RE = /^[0-9a-f]{64}$/;
const NO_STORE = { "cache-control": "no-store" } as const;

function boundedGatewayTransport(
  gateways: readonly string[],
  timeoutMs: number,
  send: IpfsTransport = (request) => fetch(request, { redirect: "manual" }),
): IpfsTransport {
  const configured = gateways.length > 0 ? gateways : publicGateways;
  return (request: Request) => {
    const url = new URL(request.url);
    const index = publicGateways.indexOf(
      url.origin as (typeof publicGateways)[number],
    );
    const gateway =
      index >= 0
        ? configured[index % configured.length]!
        : configured[0]!;
    const targetUrl = new URL(url.pathname, gateway);
    const perGatewayMs =
      targetUrl.origin === "https://gateway.pinata.cloud"
        ? Math.min(2_000, timeoutMs)
        : timeoutMs;
    const timeout = AbortSignal.timeout(perGatewayMs);
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeout])
      : timeout;
    return send(
      new Request(targetUrl, {
        method: request.method,
        signal,
        redirect: "manual",
      }),
    );
  };
}

export interface CommunityDanceRendererServiceInputs {
  tempRoot: string;
  ffmpeg: PinnedFfmpegObservation;
  audioCache?: HostVerifiedAudioCache;
  audioCacheDir?: string;
  mediaObjectsDir?: string;
  canPruneAudioFile?: (audioSha256: string, size: number) => Promise<boolean>;
  ipfsGateways?: readonly string[];
  ipfsTransport?: IpfsTransport;
  ipfsTimeoutMs?: number;
  renderTimeoutMs?: number;
  /** Optional test/host hook to load song audio before falling back to IPFS. */
  loadLocalSong?: (
    song: PublishedMediaSong,
    audioUri: string,
  ) => Promise<Uint8Array | null>;
  /** Optional processor override for failure tests; defaults to FFmpegMediaProcessor. */
  renderWithProcessor?: (
    source: Uint8Array,
    media: MediaRecord,
    song: PublishedMediaSong,
    loadSong: (song: PublishedMediaSong) => Promise<Uint8Array>,
    signal: AbortSignal,
  ) => Promise<{ bytes: Uint8Array; facts: RenditionFacts }>;
}

interface DanceRenderEnvelope {
  media: MediaRecord;
  song: PublishedMediaSong;
  audioUri: string;
  audioBytesLength?: number;
}

/** Host-side Dance FFmpeg renderer HTTP handler bound over a mode-0600 Unix socket.
 * Enforces single-render-at-a-time concurrency, hard wall-clock render timeout,
 * capture-policy max input size (MAX_MEDIA_BYTES), host-first verified song audio
 * caching, and private temp directory cleanup. */
export function communityDanceRendererService(
  input: CommunityDanceRendererServiceInputs,
) {
  const renderTimeoutMs = input.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
  const ipfsTimeoutMs = input.ipfsTimeoutMs ?? DEFAULT_AUDIO_IPFS_TIMEOUT_MS;
  const audioCache =
    input.audioCache ??
    createHostVerifiedAudioCache({
      directory: input.audioCacheDir,
      mediaObjectsDir: input.mediaObjectsDir,
      canPruneFile: input.canPruneAudioFile,
    });
  const fallbackTransport = boundedGatewayTransport(
    input.ipfsGateways ?? publicGateways,
    ipfsTimeoutMs,
    input.ipfsTransport,
  );

  let activeRenders = 0;
  let activeController: AbortController | null = null;
  let totalCompleted = 0;
  let totalBusyRefusals = 0;

  async function resolveSongAudio(
    song: PublishedMediaSong,
    audioUri: string,
    attachedAudio: Uint8Array | null,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    const expectedSha = song.audioSha256;
    requireMedia(DIGEST_HEX_RE.test(expectedSha), "media_song_audio_mismatch", 422);

    // 1. Host verified sha256 cache (memory + private disk).
    const cached = await audioCache.read(expectedSha);
    if (cached) return cached;

    // 2. Local copy supplied from the community's own media store (R2 public-ipfs cache).
    if (attachedAudio && attachedAudio.byteLength > 0) {
      requireMedia(
        attachedAudio.byteLength <= MAX_AUDIO_BYTES &&
          (await sha256(attachedAudio)) === expectedSha,
        "media_song_audio_mismatch",
        422,
      );
      await audioCache.write(expectedSha, attachedAudio);
      return attachedAudio;
    }

    // 3. Optional local host song reader.
    if (input.loadLocalSong) {
      const local = await input.loadLocalSong(song, audioUri);
      if (local && local.byteLength > 0) {
        requireMedia(
          local.byteLength <= MAX_AUDIO_BYTES &&
            (await sha256(local)) === expectedSha,
          "media_song_audio_mismatch",
          422,
        );
        await audioCache.write(expectedSha, local);
        return local;
      }
    }

    // 4. Bounded fallback to public IPFS gateways only when no local copy exists.
    try {
      const validUri = ipfsUri(audioUri);
      const fetched = await fetchPublicIpfs(
        validUri,
        `0x${expectedSha}` as Hex,
        MAX_AUDIO_BYTES,
        (req) =>
          fallbackTransport(
            new Request(req, {
              signal: req.signal ? AbortSignal.any([req.signal, signal]) : signal,
              redirect: "manual",
            }),
          ),
      );
      await audioCache.write(expectedSha, fetched.bytes);
      return fetched.bytes;
    } catch (error) {
      if (error instanceof MediaError) throw error;
      throw new MediaError("media_song_audio_unavailable", 503);
    }
  }

  async function dispatch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json(
        {
          ok: true,
          ffmpeg: input.ffmpeg,
          busy: activeRenders > 0,
          activeRenders,
          maxConcurrent: 1,
          maxInputBytes: MAX_MEDIA_BYTES,
          renderTimeoutMs,
          totalCompleted,
          totalBusyRefusals,
        },
        { status: 200, headers: NO_STORE },
      );
    }

    const audioMatch = /^\/audio\/([0-9a-f]{64})$/.exec(url.pathname);
    if (request.method === "HEAD" && audioMatch) {
      const present = await audioCache.has(audioMatch[1]!);
      return new Response(null, {
        status: present ? 200 : 404,
        headers: NO_STORE,
      });
    }

    if (request.method !== "POST" || url.pathname !== "/render") {
      return Response.json(
        { error: "media_not_found" },
        { status: 404, headers: NO_STORE },
      );
    }

    let body: Uint8Array;
    try {
      const buf = new Uint8Array(await request.arrayBuffer());
      requireMedia(
        buf.byteLength <= MAX_DANCE_RENDER_REQUEST_BYTES,
        "media_too_large",
        413,
      );
      body = buf;
    } catch (error) {
      const known = error instanceof MediaError;
      return Response.json(
        { error: known ? error.code : "media_too_large" },
        { status: known ? error.status : 413, headers: NO_STORE },
      );
    }

    let envelope: DanceRenderEnvelope;
    let attachedAudio: Uint8Array | null = null;
    let source: Uint8Array;
    try {
      requireMedia(body.byteLength >= 4, "media_processor_request_invalid", 400);
      const metaLen = new DataView(body.buffer, body.byteOffset, 4).getUint32(0);
      requireMedia(
        metaLen > 0 &&
          metaLen <= MAX_RENDER_METADATA_BYTES &&
          body.byteLength > 4 + metaLen,
        "media_processor_request_invalid",
        400,
      );
      try {
        envelope = JSON.parse(
          new TextDecoder().decode(body.subarray(4, 4 + metaLen)),
        ) as DanceRenderEnvelope;
      } catch {
        throw new MediaError("media_processor_request_invalid", 400);
      }
      requireMedia(
        envelope &&
          typeof envelope === "object" &&
          envelope.media &&
          typeof envelope.media === "object" &&
          envelope.song &&
          typeof envelope.song === "object" &&
          typeof envelope.audioUri === "string",
        "media_processor_request_invalid",
        400,
      );
      try {
        ipfsUri(envelope.audioUri);
      } catch {
        throw new MediaError("media_processor_request_invalid", 400);
      }
      const audioLen = envelope.audioBytesLength ?? 0;
      requireMedia(
        Number.isSafeInteger(audioLen) &&
          audioLen >= 0 &&
          audioLen <= MAX_AUDIO_BYTES &&
          4 + metaLen + audioLen < body.byteLength,
        audioLen > MAX_AUDIO_BYTES
          ? "media_too_large"
          : "media_processor_request_invalid",
        audioLen > MAX_AUDIO_BYTES ? 413 : 400,
      );
      if (audioLen > 0) {
        attachedAudio = body.subarray(4 + metaLen, 4 + metaLen + audioLen);
      }
      source = body.subarray(4 + metaLen + audioLen);
      requireMedia(source.byteLength > 0, "media_processor_request_invalid", 400);
      requireMedia(source.byteLength <= MAX_MEDIA_BYTES, "media_too_large", 413);
      requireMedia(
        DIGEST_HEX_RE.test(envelope.media.recordingSha256) &&
          DIGEST_HEX_RE.test(envelope.media.audioSha256) &&
          envelope.song.audioSha256 === envelope.media.audioSha256 &&
          envelope.song.communityId === envelope.media.communityId &&
          envelope.song.songKey === envelope.media.songKey &&
          envelope.song.songRevision === envelope.media.songRevision,
        "media_processor_request_invalid",
        400,
      );
    } catch (error) {
      const known = error instanceof MediaError;
      return Response.json(
        { error: known ? error.code : "media_processor_request_invalid" },
        { status: known ? error.status : 400, headers: NO_STORE },
      );
    }

    if (activeRenders >= 1) {
      totalBusyRefusals++;
      return Response.json(
        { error: "media_processor_busy" },
        { status: 503, headers: { ...NO_STORE, "retry-after": "2" } },
      );
    }

    activeRenders = 1;
    const controller = new AbortController();
    activeController = controller;
    try {
      await privateDirectory(input.tempRoot);
      const loadSong = (song: PublishedMediaSong) =>
        resolveSongAudio(song, envelope.audioUri, attachedAudio, controller.signal);

      const rendered = input.renderWithProcessor
        ? await input.renderWithProcessor(
            source,
            envelope.media,
            envelope.song,
            loadSong,
            controller.signal,
          )
        : await new FFmpegMediaProcessor({
            tempRoot: input.tempRoot,
            loadSong,
            ffmpeg: input.ffmpeg.ffmpegPath,
            ffprobe: input.ffmpeg.ffprobePath,
            renderTimeoutMs,
          }).render(source, envelope.media, envelope.song, {
            signal: controller.signal,
          });

      totalCompleted++;
      return new Response(new Uint8Array(rendered.bytes), {
        status: 200,
        headers: {
          "content-type": "video/mp4",
          "x-media-facts": JSON.stringify(rendered.facts),
          ...NO_STORE,
        },
      });
    } catch (error) {
      const known = error instanceof MediaError;
      const code = known ? error.code : "media_processing_failed";
      const status = known ? error.status : 503;
      return Response.json({ error: code }, { status, headers: NO_STORE });
    } finally {
      activeRenders = 0;
      if (activeController === controller) activeController = null;
    }
  }

  return {
    dispatch,
    abortActive() {
      activeController?.abort(new MediaError("media_renderer_interrupted", 503));
    },
    status() {
      return {
        busy: activeRenders > 0,
        activeRenders,
        totalCompleted,
        totalBusyRefusals,
      };
    },
  };
}
