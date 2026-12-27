/** A replacement can have a perfectly consistent storage index. Compare the
 * bytes that entered the stream with what the application accepted. */
import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { CATALOG_OWNER_POLICY_VERSION, UNREGISTERED_OWNER_POLICY_VERSION } from "../../packages/community/owner-policy.ts";
import { validLiveEndpointUrl } from "../../services/community-live-swarm.ts";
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

/** Summarize cumulative playlists without retaining all their bytes. */
function playlistSummary(parts: Buffer[]) {
  const text = Buffer.concat(parts).toString("utf8"), lines = text.split(/\r?\n/);
  let fixedBytes = Buffer.byteLength(text), links = 0;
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
      fixedBytes -= path.length;
      links++;
    } else if (line.startsWith("#EXTINF:")) {
      const seconds = Number(/^#EXTINF:([\d.]+),/.exec(line)?.[1]);
      if (duration || !(seconds > 0 && seconds <= 60)) return;
      duration = true;
    } else if (line === "#EXT-X-ENDLIST") ended = true;
    else if (!line.startsWith("#")) {
      if (!maps.size || !duration || line !== `segment-${segments + 1}.m4s`) return;
      segments++;
      fixedBytes -= Buffer.byteLength(raw.trimStart());
      links++;
      duration = false;
    }
  }
  if (segments && !duration) return { maps, segments, ended, fixedBytes, links };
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

// Owner submissions require both stems from the start. An older master may
// acquire attachments later. For the original policy look for a stem that
// was already sealed when the master was sealed.
export function missingStemRows(db: DatabaseSync) {
  const missing = db.prepare(`WITH slots(slot) AS (VALUES ('instrumental'), ('vocals'))
    SELECT s.submission_id, slots.slot FROM media_submissions s
    LEFT JOIN publication_jobs j USING(submission_id) CROSS JOIN slots
    WHERE s.upload_state='sealed' AND (
      json_extract(j.authority_json,'$.policy.version') IN (:owner,:catalog) OR
      CASE WHEN json_valid(s.metadata_json) THEN json_extract(s.metadata_json,'$.acceptedPolicy') IN (:owner,:catalog) END OR
      EXISTS (
        SELECT 1 FROM media_stems m WHERE m.submission_id=s.submission_id AND m.sealed_at<=s.sealed_at))
    AND NOT EXISTS (SELECT 1 FROM media_stems m WHERE m.submission_id=s.submission_id
      AND m.slot=slots.slot AND m.state='sealed')`);
  return missing.all({ owner: UNREGISTERED_OWNER_POLICY_VERSION, catalog: CATALOG_OWNER_POLICY_VERSION }).map(row => ({
    object: `stems/${row.submission_id}/${row.slot}`, reason: "the sealed song is missing its Karaoke stem record",
  }));
}

export interface Replay {
  playlist?: string;
  closed: boolean;
  media: Map<string, boolean>;
  final?: AcceptedMedia;
}

/** The installed viewer trims configuration and removes trailing slashes,
 * then compares the gateway in the journal verbatim. */
function savedGateway(value: SQLOutputValue) {
  return typeof value === "string" && value.length <= 2048 && value === value.trim() &&
    !/[\x00-\x1f\x7f]/.test(value) && !value.endsWith("/") &&
    validLiveEndpointUrl(value, { allowLoopbackHttp: false });
}

/** A sealed viewer reads only the final slot. Live and pending viewers can
 * still use the latest confirmed playlist without a final publication. */
export function replayEvent(replay: Replay, row: AcceptedMedia) {
  if (row.status !== "confirmed") return;
  if (row.part === "playlist" && row.path === "live.m3u8" && !replay.playlist) {
    if (replay.closed) {
      const final = replay.final;
      if (!final || row.sequence !== final.final_sequence || row.feed_index !== final.final_feed_index ||
          row.payload_sha256 !== final.final_payload_sha256 || !/^[0-9a-f]{16}$/.test(String(row.feed_index)) ||
          !/^[0-9a-f]{64}$/.test(String(row.payload_sha256)) || !/^[0-9a-f]{40}$/.test(String(final.feed_owner)) ||
          final.feed_topic !== createHash("sha256").update(`pirate-live/${row.community_id}/${row.broadcast_id}`).digest("hex") ||
          !savedGateway(final.gateway_url)) return;
    }
    replay.playlist = String(row.key);
  } else if (replay.playlist && row.part === "media") {
    const path = String(row.path);
    // Newest first. An older URL cannot replace a missing one in the published playlist.
    if (!replay.media.has(path)) replay.media.set(path, /^[0-9a-f]{64}$/.test(String(row.reference)));
  }
}

export function playable(replay: Replay, playlist: CopiedBlob["playlist"], feedAddress: string | undefined) {
  if (!playlist || replay.closed && (!playlist.ended || feedAddress !== "0x" + replay.final?.feed_owner)) return false;
  // Match the writer's 3,800-byte inline limit after rewriting. Recovery
  // can journal a pointer payload without saving the pointer on the event.
  const gateway = replay.final?.gateway_url ?? "";
  const linkBytes = Buffer.byteLength(gateway + "/bzz/") + 64 + 1;
  const pointed = replay.closed && playlist.fixedBytes + playlist.links * linkBytes > 3_800;
  const present = (path: string) => pointed ? replay.media.get(path) : replay.media.has(path);
  for (const path of playlist.maps) if (!present(path)) return false;
  for (let i = 1; i <= playlist.segments; i++) if (!present(`segment-${i}.m4s`)) return false;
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
