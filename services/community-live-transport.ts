import type { LiveBroadcastView, LivePublicationView } from "../packages/community/live.ts";

export interface LiveTransportUpload {
  readonly captureId?: string;
  /** New encoders overlap requests for a contiguous sequence of segments. */
  readonly orderedCapture?: boolean;
  readonly continuation?: import("./community-live-health.ts").LiveContinuation;
  readonly segmentTiming?: string;
  readonly broadcast: LiveBroadcastView;
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly contentType: string;
  /** Browser clock time when this finished media object became available for upload. */
  readonly captureCompletedAtMs?: number;
}
export interface LivePublicationJournalEvent {
  readonly sequence: number;
  readonly path: string;
  readonly kind: "media" | "playlist" | "master";
  readonly status: "pending" | "uploading" | "confirmed" | "failed" | "skipped";
  readonly byteLength: number;
  readonly captureCompletedAtMs?: number;
  readonly ingestSha256?: string;
  readonly receivedAtMs: number;
  readonly serviceReceivedAtMs: number;
  readonly confirmedAtMs?: number;
  readonly nodeAcknowledgedAtMs?: number;
  readonly attempts: number;
  readonly reference?: string;
  readonly feedIndex?: string;
  readonly payloadSha256?: string;
  readonly error?: string;
  readonly playlist?: {
    readonly mediaSegmentCount: number;
    readonly highestContiguousMediaSegment: number;
    readonly closing: boolean;
    readonly segmentDurations: readonly { readonly segment: number; readonly durationSeconds: number }[];
  };
}
export interface LivePublicationJournal {
  readonly mode: "swarm";
  readonly playback: "direct-gateway";
  readonly gatewayUrl: string;
  readonly feedOwner: string;
  readonly feedTopic: string;
  readonly events: readonly LivePublicationJournalEvent[];
}
/** Runs the read, or gives the bytes that another viewer's read of the same piece brought. */
export type SharePiece = (reference: string, read: () => Promise<Uint8Array>) => Promise<Uint8Array>;

export interface LiveMediaTransport {
  readonly mode: "swarm";
  readonly playback: "direct-gateway";
  resume?(broadcast: LiveBroadcastView, revision: number, captureId: string): Promise<void>;
  accept(input: LiveTransportUpload): Promise<void>;
  /** `withinMs` can shorten the transport's own limit for a viewer's read. */
  readPlaylist(broadcast: LiveBroadcastView, withinMs?: number, relative?: boolean): Promise<Uint8Array | null>;
  readMedia(broadcast: LiveBroadcastView, path: string, share?: SharePiece): Promise<Uint8Array | null>;
  status(broadcast: LiveBroadcastView): Promise<LivePublicationView>;
  journal?(broadcast: LiveBroadcastView): Promise<LivePublicationJournal>;
  /** True once a non-closing confirmed playlist references confirmed initialization and first contiguous media. */
  admissionReady?(broadcast: LiveBroadcastView): Promise<boolean>;
  drain(broadcast: LiveBroadcastView): Promise<void>;
  finalize(broadcast: LiveBroadcastView, captureId?: string): Promise<void>;
  recover(): Promise<void>;
  close(): void;
}
/** After feed verification, name only the pieces this broadcast already
 * serves. Never resolve a URL from the playlist or use a segment's position
 * as its filename. Resumed recordings can change initialization files. */
export function relativeLivePlaylist(verified: Uint8Array, gateway: string,
  rows: readonly Pick<LivePublicationJournalEvent, "kind" | "path" | "reference">[]) {
  // Match readMedia's last reference for each path.
  const latest = new Map<string, string>();
  for (const { kind, path, reference } of rows)
    if (kind === "media" && reference) latest.set(path, reference);
  const names = new Map<string, string>();
  for (const [name, reference] of latest)
    if (/^[0-9a-f]{64}$/.test(reference)) names.set(gateway + "/bzz/" + reference + "/", name);
  const lines = new TextDecoder().decode(verified).split("\n");
  for (const [i, line] of lines.entries()) {
    const text = line.trim();
    if (!text) continue;
    const map = /^#EXT-X-MAP:URI="([^"]+)"$/.exec(text);
    if (!map && text.startsWith("#")) {
      if (text.includes("URI=") || text.startsWith("#EXT-X-MAP:")) return null;
      continue;
    }
    const name = names.get(map ? map[1]! : text);
    if (!name || !(map ? /^init(?:-r[1-9]\d{0,8})?\.m4s$/ : /^segment-[1-9]\d{0,8}\.m4s$/).test(name)) return null;
    lines[i] = map ? '#EXT-X-MAP:URI="' + name + '"' : name;
  }
  return new TextEncoder().encode(lines.join("\n"));
}

export function localPublication(): LivePublicationView {
  return {
    mode: "local-service",
    playback: "service",
    pendingFiles: 0,
    activeUploads: 0,
    pendingPlaylistUpdates: 0,
    confirmedFiles: 0,
    confirmedPlaylistUpdates: 0,
    confirmedBytes: 0,
    failedFiles: 0,
  };
}
