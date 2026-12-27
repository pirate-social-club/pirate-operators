/** A replacement can have a perfectly consistent storage index. Compare the
 * bytes that entered the stream with what the application accepted. */
import { createHash } from "node:crypto";
import type { SQLOutputValue } from "node:sqlite";
import { artworkType, MAX_ARTWORK_BYTES } from "../../packages/community/artwork-image.ts";
import { limits, mediaPath, type Slot } from "../../packages/community-profile/validation.ts";

export interface IndexedBlob {
  object: string;
  size: number;
  md5: string;
  whole: boolean;
  nonce?: string;
  sha256?: string;
}

/** The store may replace a key between rounds. Keep the facts by immutable
 * file ID, including which nonce was used for a profile version. */
export function measureBlob({ whole, object, nonce }: IndexedBlob) {
  const md5 = createHash("md5");
  const sha = whole && !object.startsWith("live/") ? createHash("sha256") : undefined;
  const profile = object.startsWith("profile-media/");
  if (profile && nonce) sha?.update(nonce);
  const image = profile || object.startsWith("song-artwork/");
  let size = 0, header = Buffer.alloc(0);
  return {
    update(part: Buffer) {
      size += part.length;
      md5.update(part);
      sha?.update(part);
      if (image && header.length < 12)
        header = Buffer.concat([header, part.subarray(0, 12 - header.length)]);
    },
    finish() {
      return { size, md5: md5.digest("hex"), sha256: sha?.digest("hex"), nonce, type: image ? artworkType(header) : undefined };
    },
  };
}

export type CopiedBlob = ReturnType<ReturnType<typeof measureBlob>["finish"]>;
export type AcceptedMedia = Record<string, SQLOutputValue>;

/** These are single writes. A part of a different upload cannot replace one. */
export function agrees(row: AcceptedMedia, index: IndexedBlob, sent: CopiedBlob) {
  const { size, md5 } = index;
  if (size <= 0 || sent.size !== size || sent.md5 !== md5) return false;
  switch (row.kind) {
    case "audio": return size === row.audio_bytes && md5 === row.object_etag &&
      sent.sha256 !== undefined && index.sha256 === row.sha256 && "0x" + sent.sha256 === row.sha256;
    case "Karaoke stem": return size === row.byte_length && md5 === row.object_etag &&
      Number.isSafeInteger(row.duration_ms) && Number(row.duration_ms) > 0 &&
      index.sha256 === row.sha256 && "0x" + sent.sha256 === row.sha256;
    case "song cover": return size <= MAX_ARTWORK_BYTES && !!sent.type && "0x" + sent.sha256 === row.sha256;
    case "profile image": {
      const match = mediaPath.exec(String(row.ref));
      if (!match || !index.nonce || !/^[0-9a-f]{64}$/.test(index.nonce) || index.nonce !== sent.nonce) return false;
      const [width, height] = limits[match[2] as Slot];
      return size <= (width * 4 + 1) * height + 65536 && sent.type === "image/png" && sent.sha256 === match[3];
    }
    case "video source":
    case "rendered video": return size === row.bytes && sent.sha256 === row.sha256;
    default: return false;
  }
}
