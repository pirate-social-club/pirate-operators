import { sha256 } from "viem";
import {
  selectedTelegramReferenceAudio,
  selectedTelegramStudyPost,
} from "./telegram-selected-post-catalog.ts";
import {
  bytes32,
  insist,
  exact,
  object,
  hashJson,
  CommunityError,
} from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { StudyLine } from "../packages/study/contracts.ts";
import { studySourceLines } from "../packages/study/public-source.ts";
import type { TelegramPublicAudio } from "../packages/telegram/study-contracts.ts";
import {
  publicLyricManifest,
  publicSongs,
  type PublicReadPorts,
} from "./community-public.ts";

type SelectedPost = ReturnType<typeof selectedTelegramStudyPost>;
const invalid = "telegram_reference_bundle_invalid";
const maxBindingBytes = 1024 * 1024;

// The original selection pins clips stored in MEDIA. A bundle supplies the
// reviewed bytes too. Keep the two sources exclusive for the selected post.
export function telegramReferenceBundle(value: unknown, post: SelectedPost) {
  const row = object(value);
  if (row.schema === "pirate.telegram-reference-audio-selection/1") return null;
  exact(row, ["schema", "manifestSha256", "selection", "audio"]);
  const pins = selectedTelegramReferenceAudio(row.selection, post);
  const audio = row.audio;
  insist(
    row.schema === "pirate.telegram-reference-audio-bundle/1" &&
      row.manifestSha256 === post.manifestSha256 &&
      Array.isArray(audio) &&
      audio.length === pins.clips.length &&
      new TextEncoder().encode(JSON.stringify(row)).length <= maxBindingBytes,
    invalid,
    503,
  );
  const entries = new Map(
    pins.clips.map((pin, index) => {
      const encoded: unknown = audio[index];
      insist(typeof encoded === "string", invalid, 503);
      let raw: string;
      try {
        raw = atob(encoded);
      } catch {
        throw new CommunityError(invalid, 503);
      }
      insist(
        raw.length === pin.byteLength &&
          raw.length > 12 &&
          raw.startsWith("OggS") &&
          btoa(raw) === encoded,
        invalid,
        503,
      );
      const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
      insist(sha256(bytes) === pin.sha256, invalid, 503);
      return [pin.lineId, { ...pin, bytes }] as const;
    }),
  );
  return {
    selection: row.selection,
    read(line: StudyLine) {
      const entry = entries.get(bytes32(line.lineId));
      return entry &&
        entry.lineVersion === line.lineVersion &&
        line.postId === post.postId &&
        line.communityId === post.communityId &&
        line.chainId === post.chainId &&
        line.postsContract === post.postsContract &&
        line.lyricRevision === post.lyricRevision
        ? entry
        : null;
    },
  };
}

type ReferenceBindings = {
  TELEGRAM_SELECTED_POST_JSON?: string;
  TELEGRAM_REFERENCE_AUDIO_JSON?: string;
};

function parseBinding<T>(
  json: string,
  code: string,
  validate: (value: unknown) => T,
): T {
  try {
    insist(
      json.length <= maxBindingBytes &&
        new TextEncoder().encode(json).length <= maxBindingBytes,
      code,
      503,
    );
    return validate(JSON.parse(json));
  } catch {
    // The operator supplied this binding. Never expose parser details or
    // report a malformed server configuration as a client input error.
    throw new CommunityError(code, 503);
  }
}

type References = {
  selected: unknown;
  post: SelectedPost;
  pins?: unknown;
  bundle?: ReturnType<typeof telegramReferenceBundle>;
};

// Linux wraps env per request. Retain at most one verified pack per isolate,
// keyed by both complete bindings, never the request, env or publication proof.
let lastPack: {
  postJson: string;
  audioJson: string;
  references: References;
} | undefined;

export function telegramReferenceBindings(
  bindings: ReferenceBindings,
  requestedPostId?: string,
): References | null {
  const postJson = bindings.TELEGRAM_SELECTED_POST_JSON;
  const audioJson = bindings.TELEGRAM_REFERENCE_AUDIO_JSON;
  if (postJson === undefined) {
    insist(audioJson === undefined, "telegram_reference_binding_incomplete", 503);
    return null;
  }
  if (lastPack?.postJson === postJson && lastPack.audioJson === audioJson) {
    const { references } = lastPack;
    return requestedPostId && requestedPostId !== references.post.postId
      ? null
      : references;
  }
  const { selected, post } = parseBinding(
    postJson,
    "telegram_selected_post_invalid",
    (selected) => ({ selected, post: selectedTelegramStudyPost(selected) }),
  );
  if (requestedPostId && post.postId !== requestedPostId) return null;
  if (audioJson === undefined) return { selected, post };
  const references = parseBinding(audioJson, invalid, (audio) => {
    const bundle = telegramReferenceBundle(audio, post);
    if (!bundle) selectedTelegramReferenceAudio(audio, post);
    return { selected, post, pins: bundle?.selection ?? audio, bundle };
  });
  if (references.bundle) lastPack = { postJson, audioJson, references };
  return references;
}

export const publicReferenceAudioKey = (line: StudyLine) =>
  `study-reference/${line.postId}/${line.lineId}.ogg`;

function metadata(object: R2Object, line: StudyLine) {
  const value = object.customMetadata ?? {};
  return (
    value.communityid === line.communityId &&
    value.postid === line.postId &&
    value.lineid === line.lineId &&
    value.lineversion === String(line.lineVersion) &&
    value.lyricrevision === String(line.lyricRevision)
  );
}

async function admitted(bucket: R2Bucket, line: StudyLine) {
  const object = await bucket.get(publicReferenceAudioKey(line));
  if (!object || !metadata(object, line)) return null;
  const bytes = new Uint8Array(await object.arrayBuffer());
  insist(
    bytes.byteLength > 12 &&
      bytes.byteLength <= 1024 * 1024 &&
      new TextDecoder().decode(bytes.subarray(0, 4)) === "OggS",
    "public_reference_invalid",
    503,
  );
  return { bytes, sha256: sha256(bytes), byteLength: bytes.byteLength };
}

export async function publicReferenceAudioResource(
  request: Request,
  bucket: R2Bucket,
  db: D1Database,
  config: CommunityConfig,
  ports: PublicReadPorts,
  bindings: ReferenceBindings = {},
): Promise<Response | null> {
  const url = new URL(request.url),
    match =
      /^\/api\/public\/study-reference\/(0x[0-9a-f]{64})\/(0x[0-9a-f]{64})$/.exec(
        url.pathname,
      );
  if (!match) return null;
  insist(
    request.method === "GET" && url.search === "",
    "method_not_allowed",
    405,
  );
  const postId = bytes32(match[1]),
    lineId = bytes32(match[2]),
    [record] = await publicSongs(db, config, ports, postId),
    lyrics =
      record &&
      (await publicLyricManifest(
        record.post,
        ports.transport,
        ports.contentCache,
      )),
    line =
      lyrics &&
      studySourceLines(lyrics).lines.find(
        (entry) => entry.line.lineId === lineId,
      )?.line;
  insist(line, "public_reference_unavailable", 404);
  const references = telegramReferenceBindings(bindings, postId);
  const bundle = references?.bundle;
  if (bundle) {
    const { post } = references;
    insist(
      post.origin === url.origin &&
        post.communityId === config.communityId &&
        record.transactionHash === post.transactionHash &&
        hashJson(record.post) === post.manifestSha256 &&
        record.post.media.some(
          (m) => m.role === "lyrics" && m.sha256 === post.lyricsSha256,
        ) &&
        record.post.media.some(
          (m) => m.role === "audio" && m.sha256 === post.audioSha256,
        ),
      "public_reference_unavailable",
      404,
    );
  }
  const clip = bundle ? bundle.read(line) : await admitted(bucket, line);
  insist(clip, "public_reference_unavailable", 404);
  return new Response(clip!.bytes, {
    headers: {
      "content-type": "audio/ogg",
      "content-length": String(clip!.byteLength),
      "cache-control": bundle
        ? "no-store"
        : "public, max-age=31536000, immutable",
      etag: `"${clip!.sha256}"`,
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*",
    },
  });
}

export function telegramReferenceAudioPort(options: {
  bucket: R2Bucket;
  origin: string;
  bundle?: ReturnType<typeof telegramReferenceBundle>;
}): (line: StudyLine) => Promise<TelegramPublicAudio | null> {
  return async (line) => {
    const clip = options.bundle
      ? options.bundle.read(line)
      : await admitted(options.bucket, line);
    return clip
      ? {
          url:
            options.origin +
            `/api/public/study-reference/${line.postId}/${line.lineId}`,
          sha256: clip.sha256,
          byteLength: clip.byteLength,
          filename: "reference.ogg",
        }
      : null;
  };
}
