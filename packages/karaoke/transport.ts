// Independently adopted from api-next a5c63b8 packages/application/src/karaoke-runtime/transport.ts; imports changed and the unused event parsers removed.
import type { KaraokeRecognizedWord } from "../scoring/scoring.ts";

export const KARAOKE_TRANSPORT_PROTOCOL_VERSION = 1 as const;

export interface KaraokeTransportEnvelope {
  protocolVersion: typeof KARAOKE_TRANSPORT_PROTOCOL_VERSION;
  sessionId: string;
  attemptId: string;
  sequence: number;
}

export type KaraokeClientBinaryFrame = KaraokeTransportEnvelope & {
  type: "audio_chunk";
  chunkId: number;
  pcm16: ArrayBuffer;
  sampleRate: 16000;
  songStartMs: number;
  songEndMs: number;
};

export type KaraokeStreamingSttEvent = KaraokeTransportEnvelope &
  (
    | {
        type: "stt_partial";
        deliveredAtAudioMs: number;
        text: string;
        words: KaraokeRecognizedWord[];
      }
    | {
        type: "stt_final";
        deliveredAtAudioMs: number;
        text: string;
        words: KaraokeRecognizedWord[];
      }
  );

export type KaraokeTransportErrorCode =
  | "binary_invalid_sample_rate"
  | "binary_magic_mismatch"
  | "binary_odd_pcm_length"
  | "binary_oversized_frame"
  | "binary_truncated"
  | "binary_unknown_flags"
  | "binary_version_mismatch"
  | "invalid_event_payload"
  | "unsupported_protocol_version"
  | "session_identity_mismatch"
  | "non_monotonic_sequence"
  | "line_identity_mismatch"
  | "stt_adapter_start_failed"
  | "karaoke_scoring_disabled"
  | "session_not_recording"
  | "session_aborted";

export interface KaraokeTransportError {
  code: KaraokeTransportErrorCode;
  message: string;
  sequence?: number | undefined;
}
