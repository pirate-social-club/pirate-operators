import type { LiveBroadcastView, LivePublicationView } from "../packages/community/live.ts";

export interface LiveTransportUpload {
  readonly broadcast: LiveBroadcastView;
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly contentType: string;
}
export interface LiveMediaTransport {
  readonly mode: "swarm";
  readonly playback: "direct-gateway";
  accept(input: LiveTransportUpload): Promise<void>;
  readPlaylist(broadcast: LiveBroadcastView): Promise<Uint8Array | null>;
  readMedia(broadcast: LiveBroadcastView, path: string): Promise<Uint8Array | null>;
  status(broadcast: LiveBroadcastView): Promise<LivePublicationView>;
  drain(broadcast: LiveBroadcastView): Promise<void>;
  finalize(broadcast: LiveBroadcastView): Promise<void>;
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
