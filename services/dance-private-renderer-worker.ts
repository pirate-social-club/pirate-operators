import type {
  MediaRecord,
  PublishedMediaSong,
  RenditionFacts,
} from "../packages/community-media/contracts.ts";
import { communityMediaRender } from "../packages/community-media/processor-transport.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import {
  MAX_MEDIA_BYTES,
  readMediaBody,
  requireMedia,
} from "../packages/community-media/validation.ts";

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
  COMMUNITY_ID: string;
  /** Upstream host transcode endpoint (FFmpeg service or local qualification fixture). */
  RENDERER_UPSTREAM_URL: string;
}

interface SongManifestRow {
  manifest_json: string;
}

/**
 * Installed Linux Web2 private-Dance renderer Worker.
 *
 * Reached exclusively through `application`'s private `DANCE_PRIVATE_V2_RENDERER`
 * service binding (never mounted on a public socket). Re-verifies the processing
 * media claim and published song binding directly against D1 via `communityMediaRender`,
 * then delegates media transcoding to `RENDERER_UPSTREAM_URL` over the graph's
 * outbound egress policy and verifies the returned rendition digest and facts.
 */
export default {
  async fetch(
    request: Request,
    env: DancePrivateRendererEnv,
  ): Promise<Response> {
    const communityId = env.COMMUNITY_ID;
    const upstreamUrl = env.RENDERER_UPSTREAM_URL;
    const mediaRepo = new MediaRepository(env.DB, communityId);
    return communityMediaRender(
      request,
      {
        async render(
          source: Uint8Array,
          media: MediaRecord,
          song: PublishedMediaSong,
        ) {
          requireMedia(
            Boolean(upstreamUrl),
            "media_processor_unavailable",
            503,
          );
          const response = await fetch(upstreamUrl, {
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
          requireMedia(
            response.ok,
            "media_processing_failed",
            503,
          );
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
          Boolean(communityId && upstreamUrl && /^https?:\/\//.test(upstreamUrl)),
        current: async (requestedCommunityId, id) => {
          requireMedia(
            requestedCommunityId === communityId,
            "media_community_mismatch",
            403,
          );
          return mediaRepo.get(id);
        },
        song: async (requestedCommunityId, key, revision) => {
          requireMedia(
            requestedCommunityId === communityId,
            "media_community_mismatch",
            403,
          );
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
            media?: Array<{ role?: string; sha256?: string }>;
          };
          const audio = manifest.media?.find((item) => item.role === "audio");
          requireMedia(
            manifest.kind === "song" &&
              typeof audio?.sha256 === "string" &&
              /^0x[0-9a-fA-F]{64}$/.test(audio.sha256),
            "media_song_revision_changed",
            409,
          );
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
            audioSha256: audio!.sha256!.slice(2).toLowerCase(),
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
