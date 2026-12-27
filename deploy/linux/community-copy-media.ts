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
  ingestSha256?: string;
}

// The upload handler limits each file to 16 MiB.
const MAX_PLAYLIST_BYTES = 16 * 1024 ** 2;

/** Capture playlists are cumulative. Keep only their segment count and initialization names. */
function playlistSummary(parts: Buffer[]) {
  const lines = Buffer.concat(parts).toString("utf8").split(/\r?\n/);
  if (lines.shift() !== "#EXTM3U") return;
  const maps = new Set<string>();
  let segments = 0, duration = false, ended = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (ended) return;
    if (line.startsWith("#EXT-X-MAP:")) {
      const path = /^#EXT-X-MAP:URI="(init(?:-r[1-9]\d*)?\.m4s)"/.exec(line)?.[1];
      if (!path || (!maps.size && path !== "init.m4s")) return;
      maps.add(path);
    } else if (line.startsWith("#EXTINF:")) {
      const seconds = Number(/^#EXTINF:([\d.]+),/.exec(line)?.[1]);
      if (duration || !(seconds > 0 && seconds <= 60)) return;
      duration = true;
    } else if (line === "#EXT-X-ENDLIST") ended = true;
    else if (!line.startsWith("#")) {
      if (!maps.size || !duration || line !== `segment-${segments + 1}.m4s`) return;
      segments++;
      duration = false;
    }
  }
  if (segments && !duration) return { maps, segments, ended };
}

/** The store may replace a key between rounds. Keep the facts by immutable
 * file ID, including which nonce was used for a profile version. */
export function measureBlob({ whole, object, nonce }: IndexedBlob) {
  const md5 = createHash("md5");
  const version = /^live\/[^/]+\/broadcast\/[^/]+\/swarm-version\//.test(object);
  const sha = whole && (version || !object.startsWith("live/")) ? createHash("sha256") : undefined;
  const playlist: Buffer[] | undefined = version && object.endsWith("/live.m3u8") ? [] : undefined;
  const profile = object.startsWith("profile-media/");
  if (profile && nonce) sha?.update(nonce);
  const image = profile || object.startsWith("song-artwork/");
  let size = 0, header = Buffer.alloc(0);
  return {
    update(part: Buffer) {
      size += part.length;
      md5.update(part);
      sha?.update(part);
      if (playlist && size <= MAX_PLAYLIST_BYTES) playlist.push(part);
      if (image && header.length < 12)
        header = Buffer.concat([header, part.subarray(0, 12 - header.length)]);
    },
    finish() {
      return { size, md5: md5.digest("hex"), sha256: sha?.digest("hex"), nonce, type: image ? artworkType(header) : undefined,
        playlist: playlist && size <= MAX_PLAYLIST_BYTES ? playlistSummary(playlist) : undefined };
    },
  };
}

export type CopiedBlob = ReturnType<ReturnType<typeof measureBlob>["finish"]>;
export type AcceptedMedia = Record<string, SQLOutputValue>;

export interface Replay {
  playlist?: string;
  closed: boolean;
  media: Set<string>;
}

export function playable(replay: Replay, playlist: CopiedBlob["playlist"]) {
  if (!playlist || (replay.closed && !playlist.ended)) return false;
  for (const path of playlist.maps) if (!replay.media.has(path)) return false;
  for (let i = 1; i <= playlist.segments; i++) if (!replay.media.has(`segment-${i}.m4s`)) return false;
  return true;
}

/** These are single writes. A part of a different upload cannot replace one. */
export function agrees(row: AcceptedMedia, index: IndexedBlob, sent: CopiedBlob) {
  const { size, md5 } = index;
  if (size <= 0 || sent.size !== size || sent.md5 !== md5) return false;
  switch (row.kind) {
    case "Live": return size === row.byte_length && sent.sha256 !== undefined &&
      index.ingestSha256 === row.sha256 && sent.sha256 === row.sha256;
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
