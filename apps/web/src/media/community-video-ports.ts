import { memberFetch, publicService } from "../live/member-service.ts";
import type {
  CanonicalVideoSongFacts,
  PublishedMediaSong,
} from "../../../../packages/community-media/contracts.ts";
import { postingRefusal, type MediaClient } from "./client.ts";
import type { MediaAttemptStorage } from "./media-attempt.ts";
import type { VideoComposerPorts } from "./video-flow.ts";
import type { CommunityOwner } from "./community-contracts.ts";
import { fileHash, SONG_BYTES } from "./community-contracts.ts";
import { CommunityPortError, jsonWrite, type CommunityHttp } from "./community-http.ts";
import { ServiceRefusal } from "./reference/src/service-refusal.ts";
import type {
  SongSourceRead,
  SongSourceReader,
  SongSourceRequest,
} from "./reference/src/features/posts/post-composer/song-excerpt-source.ts";
import type {
  SongIntervalPreflight,
  SongIntervalPreflightResponse,
} from "./reference/src/features/posts/video-submission/song-reference.ts";

export type { CanonicalVideoSongFacts, PublishedMediaSong };
interface Proof {
  schema: string;
  transactionHash: string;
  post: {
    communityId: string;
    postId: string;
    authorId: string;
    revision: number;
    media: { role: string; sha256: string; byteLength: number }[];
  };
}
export function createCommunityVideoPorts(options: {
  owner: CommunityOwner;
  http: CommunityHttp;
  media: MediaClient;
  storage: MediaAttemptStorage;
  canonicalFacts?: (
    postId: string,
    signal?: AbortSignal,
  ) => Promise<CanonicalVideoSongFacts>;
  preflight?: SongIntervalPreflight;
  transport?: typeof fetch;
}): { ports: VideoComposerPorts; hold: string } {
  const { owner, http } = options;
  /** The songs that the open picker already has. */
  const picked = new Set<string>();
  const feedSong = (postId: string) => {
    owner.assert();
    if (!/^0x[0-9a-f]{64}$/.test(postId))
      throw new Error("A canonical published Post ID is required.");
    const post = owner.current.feed.posts.filter(
      (value) => value.manifest.postId === postId,
    );
    if (post.length !== 1)
      throw new Error("The published song is unavailable in this community.");
    return post[0];
  };
  const feedSnapshot = (postId: string) => {
    const post = feedSong(postId);
    return {
      authorId: post.manifest.authorId,
      transactionHash: post.transactionHash,
      title: post.manifest.title,
    };
  };
  const assertSameFeedSong = (
    postId: string,
    expected: { authorId: string; transactionHash: string; title: string },
  ) => {
    const current = feedSnapshot(postId);
    if (
      current.authorId !== expected.authorId ||
      current.transactionHash !== expected.transactionHash ||
      current.title !== expected.title
    )
      throw new Error("Canonical audio proof changed.");
  };
  const proof = async (postId: string, signal?: AbortSignal) => {
    const expected = feedSnapshot(postId);
    const result = await http<Proof>(
      `/api/public/posts/${postId}/proof`,
      {},
      signal,
    );
    const audio = result.post.media.filter((value) => value.role === "audio");
    if (
      result.schema !== "pirate.community-publication-proof/1" ||
      result.post.communityId !== owner.communityId ||
      result.post.postId !== postId ||
      result.post.authorId !== expected.authorId ||
      result.transactionHash !== expected.transactionHash ||
      !Number.isSafeInteger(result.post.revision) ||
      audio.length !== 1 ||
      !/^0x[0-9a-f]{64}$/.test(audio[0].sha256) ||
      !Number.isSafeInteger(audio[0].byteLength) ||
      audio[0].byteLength <= 0 ||
      audio[0].byteLength > SONG_BYTES
    )
      throw new Error("Canonical audio proof changed.");
    owner.assert();
    return { proof: result, audio: audio[0], song: expected };
  };
  const bufferVerifiedGuideBytes = async (
    postId: string,
    audio: Proof["post"]["media"][number],
    signal: AbortSignal,
  ) => {
    owner.assert();
    signal.throwIfAborted();
    const read = publicService ? (path: string, init: RequestInit) => memberFetch(path, init, options.transport)
      : options.transport ?? fetch;
    const response = await read(
      `/api/public/posts/${postId}/audio`,
      {
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([
          owner.signal,
          signal,
          AbortSignal.timeout(30000),
        ]),
      },
    );
    if (!response.ok || !response.body)
      throw new Error("Canonical guide audio is unavailable.");
    const bytes = new Uint8Array(audio.byteLength),
      stream = response.body.getReader();
    let length = 0;
    try {
      for (;;) {
        const part = await stream.read();
        if (part.done) break;
        if (length + part.value.byteLength > bytes.length)
          throw new Error("Guide audio exceeded canonical size.");
        bytes.set(part.value, length);
        length += part.value.byteLength;
      }
    } finally {
      await stream.cancel().catch(() => {});
      stream.releaseLock();
    }
    if (
      length !== bytes.length ||
      (await fileHash(new Blob([bytes]))) !== audio.sha256
    )
      throw new Error("Guide audio digest changed.");
    owner.assert();
    signal.throwIfAborted();
    return new Blob([bytes], { type: "audio/mpeg" });
  };
  const facts = async (postId: string, signal?: AbortSignal) => {
    feedSong(postId);
    // Ask /api/media/songs first so catalog_pending replies from D1 without
    // requesting uncached /proof on every waiting poll.
    const value = options.canonicalFacts
      ? await options.canonicalFacts(postId, signal)
      : await http<CanonicalVideoSongFacts>(
          `/api/media/songs/${postId}`,
          {},
          signal,
        );
    const published = await proof(postId, signal);
    if (
      value.version !== "pirate.community-video-song-facts/1" ||
      value.communityId !== owner.communityId ||
      value.postId !== postId ||
      value.postRevision !== published.proof.post.revision ||
      value.audioSha256 !== published.audio.sha256.slice(2) ||
      value.title !== published.song.title ||
      !Number.isSafeInteger(value.durationSamples) ||
      value.durationSamples <= 0 ||
      !Number.isSafeInteger(value.audioRevision) ||
      value.audioRevision < 1 ||
      !Number.isSafeInteger(value.songRevision) ||
      value.songRevision < 1 ||
      !value.songKey
    )
      throw new Error("Canonical media song binding changed.");
    owner.assert();
    return value;
  };
  const reader: SongSourceReader = async (request, signal) => {
    if (request.kind !== "post")
      throw new Error("This community resolves canonical Post IDs only.");
    const published = await proof(request.postId, signal);
    return {
      postId: request.postId,
      title: published.song.title,
      audioUrl: new URL(
        `/api/public/posts/${request.postId}/audio`,
        owner.current.community.origin,
      ).href,
    };
  };
  const readMobileSong = async (
    request: SongSourceRequest,
    signal: AbortSignal,
  ): Promise<SongSourceRead> => {
    if (request.kind !== "post")
      throw new Error("This community resolves canonical Post IDs only.");
    if (
      request.communityId !== undefined &&
      request.communityId !== owner.communityId
    )
      throw new Error("Song source scope changed.");
    signal.throwIfAborted();
    const postId = request.postId;
    const expected = feedSnapshot(postId);
    const published = await proof(postId, signal);
    const audioUrl = new URL(
      `/api/public/posts/${postId}/audio`,
      owner.current.community.origin,
    ).href;
    signal.throwIfAborted();
    if (!audioUrl.startsWith("https:")) {
      assertSameFeedSong(postId, expected);
      return {
        postId,
        title: expected.title,
        audioUrl,
      };
    }
    assertSameFeedSong(postId, expected);
    const blob = await bufferVerifiedGuideBytes(postId, published.audio, signal);
    assertSameFeedSong(postId, expected);
    const url = URL.createObjectURL(blob);
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        signal.removeEventListener("abort", release);
        owner.signal.removeEventListener("abort", release);
        URL.revokeObjectURL(url);
      }
    };
    try {
      owner.assert();
      signal.throwIfAborted();
      assertSameFeedSong(postId, expected);
      signal.addEventListener("abort", release, { once: true });
      owner.signal.addEventListener("abort", release, { once: true });
    } catch (error) {
      release();
      throw error;
    }
    return {
      postId,
      title: expected.title,
      audioUrl: url,
      readBytes: async (reading) => {
        owner.assert();
        signal.throwIfAborted();
        reading.throwIfAborted();
        return blob;
      },
    };
  };
  return {
    hold: "Public video rights are denied; canonical media timing and processor selection remain separate producer gates.",
    ports: {
      storage: options.storage,
      currentAuthor: () => owner.current.owner.authorId,
      songReader: reader,
      readMobileSong,
      songPicker: async (communityId, cursor) => {
        owner.assert();
        if (communityId !== owner.communityId)
          throw new Error("Song picker scope changed.");
        // A linked song stands last in the feed, so older ones can come before
        // it: what is new is what this picker has not had.
        if (cursor === null) picked.clear();
        else if (owner.current.feed.posts.every((song) => picked.has(song.manifest.postId))) {
          const more = await owner.current.olderSongs?.();
          owner.assert();
          if (!more && owner.current.feed.older)
            throw new Error("More songs couldn’t load.");
        }
        const { posts, older } = owner.current.feed,
          fresh = posts.filter((song) => !picked.has(song.manifest.postId));
        for (const song of fresh) picked.add(song.manifest.postId);
        return {
          nextCursor: older ? String(picked.size) : null,
          songs: fresh.map((song) => ({
            postId: song.manifest.postId,
            title: song.manifest.title,
            artist: song.artist ?? "",
            artworkSrc: null,
          })),
        };
      },
      songPreflight: async (request, signal) => {
        owner.assert();
        if (request.path.communityId !== owner.communityId)
          throw new ServiceRefusal(
            403,
            "media_public_posting_not_permitted",
            false,
            { reason_code: "capability_unavailable" },
          );
        let song: CanonicalVideoSongFacts;
        try {
          song = await facts(request.body.song_post_id, signal);
        } catch (error) {
          if (
            error instanceof CommunityPortError &&
            error.code === "catalog_pending"
          )
            return {
              state: "measuring",
              song_post_id: request.body.song_post_id,
              retry_after_ms: 5_000,
            };
          throw error;
        }
        const capability = await options.media.capability(
          song.songKey,
          song.songRevision,
          signal,
        );
        if (!capability.publicPosting.allowed) {
          const code = postingRefusal(capability.publicPosting.reason);
          throw new ServiceRefusal(403, code, false, {
            reason_code:
              code === "derivative_video_blocked"
                ? code
                : code === "song_withdrawn"
                  ? "song_not_found"
                  : "capability_unavailable",
          });
        }
        const interval = request.body.interval;
        const minSamples =
          (request.body as { dance_intent?: unknown }).dance_intent ===
          "new_choreography"
            ? 6 * 48000
            : 3 * 48000;
        if (
          interval &&
          (interval.clip_start_samples < 0 ||
            interval.clip_duration_samples < minSamples ||
            interval.clip_duration_samples > 15 * 48000 ||
            interval.clip_start_samples + interval.clip_duration_samples >
              song.durationSamples)
        )
          throw new ServiceRefusal(400, "invalid_interval", false, {
            reason_code: "invalid_interval",
          });
        let answer: SongIntervalPreflightResponse;
        if (options.preflight) {
          answer = await options.preflight(request, signal);
        } else {
          try {
            answer = await http<SongIntervalPreflightResponse>(
              `/api/media/songs/${request.body.song_post_id}/preflight`,
              jsonWrite(request.body, publicService ? { "x-pirate-song-revision": String(song.songRevision) } : undefined),
              signal,
            );
          } catch (error) {
            if (error instanceof CommunityPortError) {
              if (error.code === "catalog_pending")
                return {
                  state: "measuring",
                  song_post_id: request.body.song_post_id,
                  retry_after_ms: 5_000,
                };
              if (error.code === "derivative_video_blocked")
                throw new ServiceRefusal(403, "derivative_video_blocked", false, {
                  reason_code: "derivative_video_blocked",
                });
              if (error.status >= 500)
                throw new ServiceRefusal(error.status, error.code, true);
              throw new ServiceRefusal(error.status, error.code, false, {
                reason_code: "capability_unavailable",
              });
            }
            throw error;
          }
        }
        if (
          answer.song_post_id !== song.postId ||
          (answer.state === "ready" &&
            (answer.audio_revision !== song.audioRevision ||
              answer.canonical_duration_samples !== song.durationSamples))
        )
          throw new Error("Canonical preflight changed audio identity.");
        return answer;
      },
      resolveSong: async (selection, signal) => {
        const song = await facts(selection.songPostId, signal);
        if (song.audioRevision !== selection.audioRevision)
          throw new Error("Selected song audio changed.");
        return {
          version: "pirate.video-song-resolution/1",
          sourcePostId: song.postId,
          audioRevision: song.audioRevision,
          song,
        };
      },
      prepareGuideSource: async (postId, signal) => {
        const published = await proof(postId, signal);
        const blob = await bufferVerifiedGuideBytes(postId, published.audio, signal);
        const url = URL.createObjectURL(blob);
        let released = false;
        return {
          url,
          blob,
          release() {
            if (!released) {
              released = true;
              URL.revokeObjectURL(url);
            }
          },
        };
      },
    },
  };
}
