import { sha256 } from "viem";
import { bytes32, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { StudyLine } from "../packages/study/contracts.ts";
import { studySourceLines } from "../packages/study/public-source.ts";
import type { TelegramPublicAudio } from "../packages/telegram/study-contracts.ts";
import {
  publicLyricManifest,
  publicSongs,
  type PublicReadPorts,
} from "./community-public.ts";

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
  const clip = await admitted(bucket, line!);
  insist(clip, "public_reference_unavailable", 404);
  return new Response(clip!.bytes, {
    headers: {
      "content-type": "audio/ogg",
      "content-length": String(clip!.byteLength),
      "cache-control": "public, max-age=31536000, immutable",
      etag: `"${clip!.sha256}"`,
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*",
    },
  });
}

export function telegramReferenceAudioPort(options: {
  bucket: R2Bucket;
  origin: string;
}): (line: StudyLine) => Promise<TelegramPublicAudio | null> {
  return async (line) => {
    const clip = await admitted(options.bucket, line);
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
