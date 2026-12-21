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
export interface LiveMediaTransport {
  readonly mode: "swarm";
  readonly playback: "direct-gateway";
  resume?(broadcast: LiveBroadcastView, revision: number, captureId: string): Promise<void>;
  accept(input: LiveTransportUpload): Promise<void>;
  /** `withinMs` can shorten the transport's own limit for a viewer's read. */
  readPlaylist(broadcast: LiveBroadcastView, withinMs?: number): Promise<Uint8Array | null>;
  readMedia(broadcast: LiveBroadcastView, path: string): Promise<Uint8Array | null>;
  status(broadcast: LiveBroadcastView): Promise<LivePublicationView>;
  journal?(broadcast: LiveBroadcastView): Promise<LivePublicationJournal>;
  /** True once a non-closing confirmed playlist references confirmed initialization and first contiguous media. */
  admissionReady?(broadcast: LiveBroadcastView): Promise<boolean>;
  drain(broadcast: LiveBroadcastView): Promise<void>;
  finalize(broadcast: LiveBroadcastView, captureId?: string): Promise<void>;
  recover(): Promise<void>;
  close(): void;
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
