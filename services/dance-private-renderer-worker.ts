import type { Hex } from "viem";
import { hashJson, MAX_AUDIO_BYTES } from "../packages/community/common.ts";
import type { IndexedPost } from "../packages/community/post-index.ts";
import { validatePost } from "../packages/community/post-manifest.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { ipfsUri } from "../packages/community/manifest-core.ts";
import type {
  MediaRecord,
  PublishedMediaSong,
  RenditionFacts,
} from "../packages/community-media/contracts.ts";
import { communityMediaRender } from "../packages/community-media/processor-transport.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import {
  MAX_MEDIA_BYTES,
  MediaError,
  readMediaBody,
  requireMedia,
  SONG_CLIP_POLICY,
  validateIntent,
} from "../packages/community-media/validation.ts";
import { ipfsNotBeforeKey, noteMediaNotBefore } from "./media-cache-state.ts";
import { publicIpfsCache } from "./public-ipfs-cache.ts";

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new Uint8Array(bytes),
  );
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface DancePrivateRendererEnv {
  DB: D1Database;
  /** Optional community R2 media bucket for loading locally cached song audio first. */
  MEDIA?: R2Bucket;
  COMMUNITY_ID: string;
  /** Private workerd service binding to the host Unix-socket community-dance-renderer. */
  COMMUNITY_DANCE_RENDERER_SERVICE?: Pick<Fetcher, "fetch">;
  /** Fixture-only upstream transcode endpoint (refused on live graphs). */
  RENDERER_UPSTREAM_URL?: string;
}

interface SongManifestRow {
  manifest_json: string;
}

/** The application checks chain authority before and after processing. Rebind
 * its measured song to the current indexed manifest without a Dance selection. */
async function ordinarySong(db: D1Database, record: Readonly<MediaRecord>) {
  const binding = record.publicSong;
  requireMedia(binding, "media_song_not_found", 404);
  // The primary key is (community_id, post_id, revision). Take the head
  // before checking quarantine so a revoked successor cannot expose old audio.
  const row = await db.prepare(
    `SELECT * FROM public_post_revisions WHERE community_id=? AND post_id=?
     ORDER BY revision DESC LIMIT 1`,
  ).bind(record.communityId, binding.postId).first<IndexedPost>();
  requireMedia(row, "media_song_not_found", 404);
  requireMedia(
    row.revision === record.songRevision && row.quarantined === 0 &&
      row.manifest_sha256 === binding.manifestSha256 &&
      record.mediaPolicyVersion === SONG_CLIP_POLICY.version,
    "media_song_revision_changed",
    409,
  );
  let post: ReturnType<typeof validatePost>;
  try {
    // Validates the single audio role, digest and canonical IPFS URI together.
    post = validatePost(JSON.parse(row.manifest_json));
  } catch {
    throw new MediaError("media_song_revision_changed", 409);
  }
  const audio = post.media.find(item => item.role === "audio")!;
  requireMedia(
    post.chainId === 6343 &&
      post.communityId === record.communityId &&
      post.postId === binding.postId &&
      post.revision === record.songRevision &&
      post.authorId === row.author_id &&
      post.configurationRevision === row.configuration_revision &&
      hashJson(post) === binding.manifestSha256 &&
      songKeyOf({
        chainId: post.chainId, posts: post.postsContract,
        communityId: post.communityId, postId: post.postId,
      }) === record.songKey &&
      audio.sha256 === `0x${record.audioSha256}`,
    "media_song_revision_changed",
    409,
  );
  const song: PublishedMediaSong = {
    communityId: post.communityId,
    songKey: record.songKey,
    songRevision: post.revision,
    audioSha256: audio.sha256.slice(2),
    durationSamples: binding.durationSamples,
    title: post.title,
  };
  validateIntent({ ...record, bytes: record.sourceBytes }, song, SONG_CLIP_POLICY);
  return { song, audioUri: audio.uri };
}

function concatFrames(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/**
 * Installed Linux Web2 private-Dance renderer Worker.
 *
 * Reached exclusively through `application`'s private `DANCE_PRIVATE_V2_RENDERER`
 * service binding (never mounted on a public socket). Re-verifies the processing
 * media claim and published song binding directly against D1 via `communityMediaRender`,
 * then delegates media transcoding to the host-side `COMMUNITY_DANCE_RENDERER_SERVICE`
 * over its private mode-0600 Unix socket with `globalOutbound="deny"` (never through
 * global `fetch` or egress on live graphs) and verifies the returned rendition digest
 * and facts.
 */
export default {
  async fetch(
    request: Request,
    env: DancePrivateRendererEnv,
  ): Promise<Response> {
    const communityId = env.COMMUNITY_ID;
    const hostService = env.COMMUNITY_DANCE_RENDERER_SERVICE;
    const upstreamUrl = env.RENDERER_UPSTREAM_URL;
    const hasHostService = Boolean(hostService);
    const hasFixtureUpstream = Boolean(
      upstreamUrl && /^https?:\/\//.test(upstreamUrl),
    );
    const mediaRepo = new MediaRepository(env.DB, communityId);
    const audioUris = new Map<string, string>();
    const audioKey = (songKey: string, songRevision: number, audioSha256: string) =>
      `${songKey}:${songRevision}:${audioSha256}`;

    return communityMediaRender(
      request,
      {
        async render(
          source: Uint8Array,
          media: MediaRecord,
          song: PublishedMediaSong,
        ) {
          let response: Response;
          if (hasHostService && hostService) {
            const audioUri = audioUris.get(
              audioKey(song.songKey, song.songRevision, song.audioSha256),
            );
            requireMedia(Boolean(audioUri), "media_song_not_found", 404);
            await noteMediaNotBefore(
              env.DB,
              ipfsNotBeforeKey(
                song.communityId,
                audioUri!,
                `0x${song.audioSha256}` as Hex,
              ),
              Date.now(),
            );

            // Prefer the host's verified sha256 cache; if absent, attach the
            // community's local R2 public-ipfs copy before falling back to IPFS.
            let attachedAudio: Uint8Array | null = null;
            if (env.MEDIA) {
              let hostCached = false;
              try {
                const head = await hostService.fetch(
                  `https://community-dance-renderer.internal/audio/${song.audioSha256}`,
                  { method: "HEAD" },
                );
                hostCached = head.ok;
              } catch {
                // The host is away and nothing has begun.
                throw new MediaError("media_renderer_unreachable", 503);
              }
              if (!hostCached) {
                try {
                  const localCopy = await publicIpfsCache(env.MEDIA).read(
                    audioUri!,
                    `0x${song.audioSha256}` as Hex,
                    MAX_AUDIO_BYTES,
                  );
                  if (
                    localCopy &&
                    localCopy.byteLength > 0 &&
                    (await sha256Hex(localCopy)) === song.audioSha256
                  ) {
                    attachedAudio = localCopy;
                  }
                } catch {
                  /* Host service falls back to bounded fetchPublicIpfs. */
                }
              }
            }

            const metadata = new TextEncoder().encode(
              JSON.stringify({
                media,
                song,
                audioUri,
                ...(attachedAudio
                  ? { audioBytesLength: attachedAudio.byteLength }
                  : {}),
              }),
            );
            requireMedia(
              metadata.byteLength <= 8192 && source.byteLength <= MAX_MEDIA_BYTES,
              "media_processor_request_invalid",
              400,
            );
            const header = new Uint8Array(4);
            new DataView(header.buffer).setUint32(0, metadata.byteLength);
            const payload = concatFrames([
              header,
              metadata,
              ...(attachedAudio ? [attachedAudio] : []),
              source,
            ]);
            try {
              response = await hostService.fetch(
                "https://community-dance-renderer.internal/render",
                {
                  method: "POST",
                  headers: {
                    "content-type": "application/vnd.pirate.media-render-v1",
                  },
                  body: new Uint8Array(payload),
                },
              );
            } catch {
              throw new MediaError("media_renderer_interrupted", 503);
            }
          } else {
            requireMedia(
              hasFixtureUpstream && Boolean(upstreamUrl),
              "media_processor_unavailable",
              503,
            );
            response = await fetch(upstreamUrl!, {
              method: "POST",
              headers: {
                "content-type": "video/webm",
                "x-media-render-context": JSON.stringify({
                  mediaId: media.id,
                  communityId: media.communityId,
                  songKey: song.songKey,
                  songRevision: song.songRevision,
                  durationSamples: media.durationSamples,
                  audioSha256: song.audioSha256,
                }),
              },
              body: new Uint8Array(source),
            });
          }

          if (!response.ok) {
            const payload = (await response.json().catch(() => ({}))) as {
              error?: string;
            };
            const code =
              payload.error && /^media_[a-z_]+$/.test(payload.error)
                ? payload.error
                : "media_processing_failed";
            throw new MediaError(code, response.status || 503);
          }

          const encodedFacts = response.headers.get("x-media-facts");
          requireMedia(
            Boolean(encodedFacts) && encodedFacts!.length <= 8192,
            "media_rendition_invalid",
            422,
          );
          const facts = JSON.parse(encodedFacts!) as RenditionFacts;
          const bytes = await readMediaBody(
            { body: response.body },
            MAX_MEDIA_BYTES,
          );
          const actualSha = await sha256Hex(bytes);
          requireMedia(
            bytes.byteLength > 0 &&
              bytes.byteLength === facts.bytes &&
              actualSha === facts.sha256,
            "media_rendition_invalid",
            422,
          );
          return { bytes, facts };
        },
      },
      {
        authorize: async () =>
          Boolean(
            communityId &&
              ((hasHostService && !upstreamUrl) ||
                (!hasHostService && hasFixtureUpstream)),
          ),
        current: async (requestedCommunityId, id) => {
          requireMedia(
            requestedCommunityId === communityId,
            "media_community_mismatch",
            403,
          );
          return mediaRepo.get(id);
        },
        song: async (requestedCommunityId, key, revision, record) => {
          requireMedia(
            requestedCommunityId === communityId,
            "media_community_mismatch",
            403,
          );
          if (record.purpose === "public-feed" && (record.danceIntent ?? "none") === "none") {
            const { song, audioUri } = await ordinarySong(env.DB, record);
            audioUris.set(audioKey(key, revision, song.audioSha256), audioUri);
            return song;
          }
          const mapping = await env.DB.prepare(
            "SELECT post_id FROM dance_host_song_keys WHERE community_id=? AND song_key=?",
          )
            .bind(communityId, key)
            .first<{ post_id: string }>();
          requireMedia(Boolean(mapping?.post_id), "media_song_not_found", 404);
          const post = await env.DB.prepare(
            "SELECT manifest_json FROM public_post_revisions WHERE community_id=? AND post_id=? AND revision=?",
          )
            .bind(communityId, mapping!.post_id, revision)
            .first<SongManifestRow>();
          requireMedia(Boolean(post?.manifest_json), "media_song_not_found", 404);
          const manifest = JSON.parse(post!.manifest_json) as {
            kind?: string;
            title?: string;
            media?: Array<{ role?: string; sha256?: string; uri?: string }>;
          };
          const audio = manifest.media?.find((item) => item.role === "audio");
          requireMedia(
            manifest.kind === "song" &&
              typeof audio?.sha256 === "string" &&
              /^0x[0-9a-fA-F]{64}$/.test(audio.sha256),
            "media_song_revision_changed",
            409,
          );
          const normalizedAudioSha = audio!.sha256!.slice(2).toLowerCase();
          if (typeof audio?.uri === "string" && audio.uri.length > 0) {
            try {
              audioUris.set(
                audioKey(key, revision, normalizedAudioSha),
                ipfsUri(audio.uri),
              );
            } catch {
              /* Invalid URI fails closed in render() on live host service path. */
            }
          }
          const probeRow = await env.DB.prepare(
            "SELECT samples FROM dance_host_audio_probes WHERE community_id=? AND audio_sha256=? LIMIT 1",
          )
            .bind(communityId, audio!.sha256!.toLowerCase())
            .first<{ samples: number }>();
          requireMedia(
            typeof probeRow?.samples === "number" && probeRow.samples > 0,
            "media_song_not_found",
            404,
          );
          return {
            communityId,
            songKey: key,
            songRevision: revision,
            audioSha256: normalizedAudioSha,
            durationSamples: probeRow!.samples,
            title:
              typeof manifest.title === "string" && manifest.title.length > 0
                ? manifest.title
                : "Community Song",
          };
        },
        now: () => Date.now(),
      },
    );
  },
};
