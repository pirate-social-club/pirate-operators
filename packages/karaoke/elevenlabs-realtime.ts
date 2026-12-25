// Independently adopted from api-next a5c63b8 packages/platform-cf/src/elevenlabs-karaoke-stt.ts; see docs/archive/handoffs/karaoke-capture-handoff.md.
import { SPEECH_UNSENT_HEADER } from "../alignment/speech-proxy.ts";
import {
  elevenLabsKeyProblem,
  readElevenLabsRefusal,
  type ElevenLabsRefusal,
} from "../speech/elevenlabs-refusal.ts";
import type { KaraokeRecognizedWord } from "../scoring/scoring.ts";
import type {
  KaraokeStreamingSttAdapter,
  KaraokeSttAdapterMessage,
  KaraokeSttCommitAck,
} from "./stt-adapter.ts";
import type {
  KaraokeClientBinaryFrame,
  KaraokeStreamingSttEvent,
} from "./transport.ts";

const DEFAULT_URL = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
const DEFAULT_MODEL = "scribe_v2_realtime";
export const elevenLabsSpeechProviderPolicy = (): Readonly<{
  enableLogging: boolean;
  providerRetention: "not_stored" | "stored";
}> => ({ enableLogging: true, providerRetention: "stored" });
const TOKEN_PATH = "/v1/single-use-token/realtime_scribe";
const CONFIRMED_TOKEN_REFUSALS = new Set([400, 401, 402, 403, 413, 415, 422, 429]);
/** A refusal is known from its status; its reason is worth a short wait. */
const REFUSAL_DETAIL_MS = 500;

/** Why ElevenLabs refused a stream, for operators; members are told only that
 * singing is unavailable. No response body, token or credential is retained.
 * Created only when ElevenLabs answered with a refusal and opened no stream. */
export class KaraokeTokenRefusal extends Error {
  readonly evidence: {
    schema: "pirate.karaoke-token-refusal/1";
    phase: "token-mint" | "upgrade";
    providerStreamOpened: false;
  } & ElevenLabsRefusal;
  constructor(
    refusal: ElevenLabsRefusal,
    phase: "token-mint" | "upgrade" = "token-mint",
  ) {
    super(
      phase === "upgrade"
        ? `elevenlabs_stt_upgrade_failed_${refusal.httpStatus}`
        : `elevenlabs_stt_token_mint_failed_${refusal.httpStatus}`,
    );
    this.evidence = {
      schema: "pirate.karaoke-token-refusal/1",
      phase,
      ...refusal,
      providerStreamOpened: false,
    };
  }
}
const SAFE_COMMIT_FLOOR_MS = 400;
const COMMIT_DRAIN_TIMEOUT_MS = 1_500;
const SEGMENT_RETENTION_MS = 120_000;
const RETRYABLE_ERRORS = new Set([
  "rate_limited",
  "queue_overflow",
  "resource_exhausted",
]);
const PROVIDER_ERRORS = new Set([
  "auth_error",
  "quota_exceeded",
  "rate_limited",
  "queue_overflow",
  "resource_exhausted",
  "session_time_limit_exceeded",
  "input_error",
  "error",
]);

type SocketMessage = Readonly<{ data: string | ArrayBuffer }>;
export interface KaraokeSttSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "message",
    listener: (event: SocketMessage) => void,
  ): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

export type KaraokeSttSocketConnect = (input: {
  readonly url: string;
  readonly apiKey: string;
}) => Promise<KaraokeSttSocket>;

export const makeElevenLabsKaraokeSocketConnect = (
  fetchRequest: typeof fetch,
  options: {
    readonly tokenTimeoutMs?: number;
    readonly upgradeTimeoutMs?: number;
    readonly tokenFetch?: typeof fetch;
  } = {},
): KaraokeSttSocketConnect => {
  const tokenTimeoutMs = options.tokenTimeoutMs ?? 20_000;
  if (!Number.isSafeInteger(tokenTimeoutMs) || tokenTimeoutMs < 1 || tokenTimeoutMs > 20_000)
    throw new Error("elevenlabs_stt_token_bound_invalid");
  const upgradeTimeoutMs = options.upgradeTimeoutMs ?? tokenTimeoutMs;
  if (!Number.isSafeInteger(upgradeTimeoutMs) || upgradeTimeoutMs < 1 || upgradeTimeoutMs > 20_000)
    throw new Error("elevenlabs_stt_upgrade_bound_invalid");
  return async (input) => {
    const upgradeUrl = input.url
      .replace(/^wss:/iu, "https:")
      .replace(/^ws:/iu, "http:");
    const controller = new AbortController();
    const timeoutError = new Error("elevenlabs_stt_token_timeout");
    const deadline = performance.now() + tokenTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tokenResponse: Response | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(timeoutError);
        reject(timeoutError);
      }, tokenTimeoutMs);
    });
    const timely = () => {
      if (controller.signal.aborted || performance.now() >= deadline)
        throw timeoutError;
    };
    let token: string;
    try {
      const mint = (
        options.tokenFetch
          ? options.tokenFetch(new URL(TOKEN_PATH, upgradeUrl), {
              method: "POST",
              signal: controller.signal,
            })
          : fetchRequest(new URL(TOKEN_PATH, upgradeUrl), {
              method: "POST",
              headers: { "xi-api-key": input.apiKey },
              signal: controller.signal,
            })
      ).then((response) => {
        if (controller.signal.aborted) {
          try {
            void response.body?.cancel().catch(() => undefined);
          } catch {}
          throw timeoutError;
        }
        return response;
      });
      tokenResponse = await Promise.race([mint, expired]);
      timely();
      if (!tokenResponse.ok) {
        // The host's speech service, and only it, may say that nothing was sent.
        if (
          CONFIRMED_TOKEN_REFUSALS.has(tokenResponse.status) ||
          (options.tokenFetch &&
            tokenResponse.headers.get(SPEECH_UNSENT_HEADER) === "true")
        )
          throw new KaraokeTokenRefusal(
            await readElevenLabsRefusal(
              tokenResponse,
              AbortSignal.timeout(Math.min(REFUSAL_DETAIL_MS, tokenTimeoutMs)),
            ),
          );
        throw new Error(
          "elevenlabs_stt_token_mint_failed_" + tokenResponse.status,
        );
      }
      if (!tokenResponse.body) throw new Error("elevenlabs_stt_token_missing");
      reader = tokenResponse.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const part = await Promise.race([reader.read(), expired]);
        timely();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 65_536)
          throw new Error("elevenlabs_stt_token_body_too_large");
        chunks.push(part.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      let document: unknown;
      try {
        document = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
      } catch {
        throw new Error("elevenlabs_stt_token_malformed");
      }
      if (
        typeof document !== "object" ||
        document === null ||
        Array.isArray(document)
      )
        throw new Error("elevenlabs_stt_token_missing");
      const value = (document as { readonly token?: unknown }).token;
      if (typeof value !== "string" || value.trim() === "")
        throw new Error("elevenlabs_stt_token_missing");
      token = value;
      timely();
    } finally {
      clearTimeout(timer);
      controller.abort();
      // Cleanup must not await a stalled stream cancellation.
      try {
        void (reader ? reader.cancel() : tokenResponse?.body?.cancel())?.catch(
          () => undefined,
        );
      } catch {}
      try {
        reader?.releaseLock();
      } catch {}
    }
    const websocketUrl = new URL(upgradeUrl);
    websocketUrl.searchParams.set("token", token);
    const up = new AbortController();
    const upTimeout = new Error("elevenlabs_stt_upgrade_timeout");
    const upDeadline = performance.now() + upgradeTimeoutMs;
    let upTimer: ReturnType<typeof setTimeout> | undefined;
    type UpgradeResponse = Response & { readonly webSocket?: (WebSocket & { accept(): void }) | null };
    const discard = (res: UpgradeResponse) => {
      try { void res.body?.cancel().catch(() => undefined); } catch {}
      try { res.webSocket?.close?.(); } catch {}
    };
    let response: UpgradeResponse;
    try {
      const expiredUpgrade = new Promise<never>((_, reject) => {
        upTimer = setTimeout(() => { up.abort(upTimeout); reject(upTimeout); }, upgradeTimeoutMs);
      });
      const attempt = fetchRequest(websocketUrl, { headers: { Upgrade: "websocket" }, signal: up.signal }).then((res) => {
        const upgraded = res as UpgradeResponse;
        if (up.signal.aborted) {
          discard(upgraded);
          throw upTimeout;
        }
        return upgraded;
      });
      response = await Promise.race([attempt, expiredUpgrade]);
      if (up.signal.aborted || performance.now() >= upDeadline) {
        discard(response);
        throw upTimeout;
      }
    } catch (error) {
      up.abort();
      throw error;
    } finally {
      clearTimeout(upTimer);
    }
    if (!response.webSocket) {
      if (CONFIRMED_TOKEN_REFUSALS.has(response.status))
        throw new KaraokeTokenRefusal(
          await readElevenLabsRefusal(response, AbortSignal.timeout(Math.min(REFUSAL_DETAIL_MS, upgradeTimeoutMs))),
          "upgrade",
        );
      try { void response.body?.cancel().catch(() => undefined); } catch {}
      throw new Error("elevenlabs_stt_upgrade_failed_" + response.status);
    }
    response.webSocket.accept();
    return response.webSocket as unknown as KaraokeSttSocket;
  };
};

export const connectElevenLabsKaraokeSocket =
  makeElevenLabsKaraokeSocketConnect(fetch);

type Segment = Readonly<{
  streamStartMs: number;
  streamEndMs: number;
  songStartMs: number;
  songEndMs: number;
}>;

const finite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const string = (value: unknown): string =>
  typeof value === "string" ? value : "";
const base64 = (buffer: ArrayBuffer): string => {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
};

class SttEmitter {
  private sequence: number;
  private audioMs = 0;

  private readonly sessionId: string;
  private readonly attemptId: string;
  private readonly emit: (message: KaraokeSttAdapterMessage) => Promise<void>;

  // Parameter properties expanded for Node's strip-only TypeScript; behavior unchanged.
  constructor(
    sessionId: string,
    attemptId: string,
    initialSequence: number,
    emit: (message: KaraokeSttAdapterMessage) => Promise<void>,
  ) {
    this.sessionId = sessionId;
    this.attemptId = attemptId;
    this.emit = emit;
    this.sequence = initialSequence;
  }

  noteAudio(ms: number): void {
    this.audioMs = Math.max(this.audioMs, ms);
  }

  async send(
    type: "stt_partial" | "stt_final",
    transcript: string,
    words: KaraokeRecognizedWord[],
    commit?: KaraokeSttCommitAck,
  ): Promise<void> {
    this.sequence += 1;
    const event: KaraokeStreamingSttEvent = {
      protocolVersion: 1,
      sessionId: this.sessionId,
      attemptId: this.attemptId,
      sequence: this.sequence,
      deliveredAtAudioMs: this.audioMs,
      type,
      text: transcript,
      words,
    };
    await this.emit(commit === undefined ? { event } : { event, commit });
  }
}

export interface ElevenLabsKaraokeSttOptions {
  readonly apiKey: string;
  readonly enableLogging?: boolean;
  readonly model?: string;
  readonly websocketUrl?: string;
  readonly connect?: KaraokeSttSocketConnect;
  readonly onProviderRetentionChanged?: (
    retention: "not_stored" | "stored",
  ) => void;
}

export class ElevenLabsKaraokeSttAdapter implements KaraokeStreamingSttAdapter {
  streamGeneration: string | null = null;
  private socket: KaraokeSttSocket | null = null;
  private emitter: SttEmitter | null = null;
  private segments: Segment[] = [];
  private streamCursorMs = 0;
  private uncommittedBytes = 0;
  private submittedSongFrontierMs = 0;
  private inFlight: { commitId: string; frontierMs: number } | null = null;
  private closed = false;
  private closing = false;
  private sampleRate = 16_000;
  private onUnexpectedClose: (() => void) | null = null;
  private onTerminalError: ((code: string) => void) | null = null;
  private drain: (() => void) | null = null;
  private inbound = Promise.resolve();

  private readonly options: ElevenLabsKaraokeSttOptions;

  // Parameter property expanded for Node's strip-only TypeScript; behavior unchanged.
  constructor(options: ElevenLabsKaraokeSttOptions) {
    this.options = options;
  }

  async start(
    input: Parameters<KaraokeStreamingSttAdapter["start"]>[0],
  ): Promise<void> {
    this.closed = false;
    this.closing = false;
    this.segments = [];
    this.streamCursorMs = 0;
    this.uncommittedBytes = 0;
    this.submittedSongFrontierMs = 0;
    this.inFlight = null;
    this.streamGeneration = crypto.randomUUID();
    this.onUnexpectedClose = input.onUnexpectedClose ?? null;
    this.onTerminalError = input.onTerminalError ?? null;
    this.emitter = new SttEmitter(
      input.sessionId,
      input.attemptId,
      input.initialSequence,
      input.onMessage,
    );
    const url = new URL(this.options.websocketUrl ?? DEFAULT_URL);
    url.searchParams.set("model_id", this.options.model ?? DEFAULT_MODEL);
    url.searchParams.set("audio_format", "pcm_16000");
    url.searchParams.set("include_timestamps", "true");
    url.searchParams.set("commit_strategy", "manual");
    url.searchParams.set(
      "enable_logging",
      String(this.options.enableLogging !== false),
    );
    let socket: KaraokeSttSocket;
    try {
      socket = await (
        this.options.connect ?? connectElevenLabsKaraokeSocket
      )({
        url: url.toString(),
        apiKey: this.options.apiKey,
      });
    } catch (error) {
      if (
        error instanceof KaraokeTokenRefusal &&
        elevenLabsKeyProblem(error.evidence) !== undefined
      )
        input.onTerminalError?.("reconnect_failed");
      throw error;
    }
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      this.inbound = this.inbound
        .then(() => this.handleMessage(event.data))
        .catch(() => undefined);
    });
    socket.addEventListener("close", () => this.socketDropped());
    socket.addEventListener("error", () => this.socketDropped());
  }

  async sendPcm16(frame: KaraokeClientBinaryFrame): Promise<void> {
    this.sampleRate = frame.sampleRate;
    const durationMs = (frame.pcm16.byteLength / 2 / frame.sampleRate) * 1_000;
    const streamStartMs = this.streamCursorMs;
    this.streamCursorMs += durationMs;
    this.segments.push({
      streamStartMs,
      streamEndMs: this.streamCursorMs,
      songStartMs: frame.songStartMs,
      songEndMs: frame.songEndMs,
    });
    const cutoff = this.streamCursorMs - SEGMENT_RETENTION_MS;
    this.segments = this.segments.filter(
      (segment) => segment.streamEndMs >= cutoff,
    );
    this.uncommittedBytes += frame.pcm16.byteLength;
    this.submittedSongFrontierMs = Math.max(
      this.submittedSongFrontierMs,
      frame.songEndMs,
    );
    this.emitter?.noteAudio(frame.songEndMs);
    this.socket?.send(
      JSON.stringify({
        message_type: "input_audio_chunk",
        audio_base_64: base64(frame.pcm16),
        sample_rate: frame.sampleRate,
      }),
    );
  }

  async commit(): Promise<{
    commitId: string;
    streamGeneration: string;
    frontierMs: number;
  } | null> {
    if (
      this.socket === null ||
      this.closed ||
      this.inFlight !== null ||
      this.streamGeneration === null ||
      (this.uncommittedBytes / 2 / this.sampleRate) * 1_000 <
        SAFE_COMMIT_FLOOR_MS
    ) {
      return null;
    }
    const result = {
      commitId: crypto.randomUUID(),
      streamGeneration: this.streamGeneration,
      frontierMs: this.submittedSongFrontierMs,
    };
    this.inFlight = result;
    this.uncommittedBytes = 0;
    this.socket.send(
      JSON.stringify({
        message_type: "input_audio_chunk",
        audio_base_64: "",
        sample_rate: this.sampleRate,
        commit: true,
      }),
    );
    return result;
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.inFlight !== null && !this.closed) {
      await new Promise<void>((resolve) => {
        this.drain = resolve;
        setTimeout(resolve, COMMIT_DRAIN_TIMEOUT_MS);
      });
    }
    const socket = this.socket;
    this.markClosed();
    this.socket = null;
    this.emitter = null;
    this.streamGeneration = null;
    socket?.close(1000, "karaoke_session_ended");
  }

  private socketDropped(): void {
    if (this.closing || this.closed) return;
    const notify = this.onUnexpectedClose;
    this.markClosed();
    notify?.();
  }

  private markClosed(): void {
    this.closed = true;
    this.drain?.();
    this.drain = null;
  }

  private async handleMessage(data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== "string" || this.emitter === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return;
    const message = parsed as Record<string, unknown>;
    const type = string(message.message_type) || string(message.type);
    if (type === "warning") {
      const warning = `${string(message.warning)} ${string(message.message)}`;
      if (
        this.options.enableLogging !== false ||
        !/zero[ _-]?retention|enable_logging\s*=\s*false/iu.test(warning)
      ) {
        return;
      }
      this.options.onProviderRetentionChanged?.("stored");
      return;
    }
    if (PROVIDER_ERRORS.has(type)) {
      if (RETRYABLE_ERRORS.has(type)) this.socketDropped();
      else this.terminate(type);
      return;
    }
    const transcript = string(message.text) || string(message.transcript);
    if (type === "partial_transcript") {
      if (transcript !== "")
        await this.emitter.send("stt_partial", transcript, []);
      return;
    }
    if (type !== "committed_transcript_with_timestamps") return;
    const inFlight = this.inFlight;
    this.inFlight = null;
    const commit =
      inFlight === null || this.streamGeneration === null
        ? undefined
        : {
            commitId: inFlight.commitId,
            coverageMs: inFlight.frontierMs,
            streamGeneration: this.streamGeneration,
          };
    await this.emitter.send(
      "stt_final",
      transcript,
      this.mapWords(message.words),
      commit,
    );
    this.drain?.();
    this.drain = null;
  }

  private terminate(code: string): void {
    const socket = this.socket;
    this.markClosed();
    this.socket = null;
    socket?.close(1008, code);
    this.onTerminalError?.(code);
  }

  private mapWords(raw: unknown): KaraokeRecognizedWord[] {
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((value) => {
      if (typeof value !== "object" || value === null || Array.isArray(value))
        return [];
      const word = value as Record<string, unknown>;
      if (word.type === "spacing") return [];
      const token = (string(word.text) || string(word.word)).trim();
      const start = finite(word.start) ?? finite(word.start_time);
      const end = finite(word.end) ?? finite(word.end_time);
      if (token === "" || start === null || end === null) return [];
      const direct = finite(word.confidence);
      const logprob = finite(word.logprob);
      const confidence =
        direct === null && logprob === null
          ? null
          : Math.max(0, Math.min(1, direct ?? Math.exp(logprob ?? 0)));
      const startMs = this.songTime(start, "start");
      const endMs = this.songTime(end, "end");
      if (endMs < startMs) return [];
      return [
        {
          text: token,
          startMs,
          endMs,
          confidence,
          final: true,
          source: "stt" as const,
        },
      ];
    });
  }

  private songTime(seconds: number, endpoint: "start" | "end"): number {
    const streamMs = seconds * 1_000;
    const segment =
      [...this.segments]
        .reverse()
        .find((candidate) =>
          endpoint === "end"
            ? streamMs > candidate.streamStartMs
            : streamMs >= candidate.streamStartMs,
        ) ?? this.segments[0];
    if (segment === undefined) return Math.round(streamMs);
    const durationMs = segment.streamEndMs - segment.streamStartMs;
    const fraction =
      durationMs > 0 ? (streamMs - segment.streamStartMs) / durationMs : 0;
    return Math.round(
      segment.songStartMs +
        fraction * (segment.songEndMs - segment.songStartMs),
    );
  }
}

export class FakeKaraokeSttAdapter implements KaraokeStreamingSttAdapter {
  streamGeneration: string | null = null;
  readonly frames: KaraokeClientBinaryFrame[] = [];
  private onMessage:
    | ((message: KaraokeSttAdapterMessage) => Promise<void>)
    | null = null;

  async start(
    input: Parameters<KaraokeStreamingSttAdapter["start"]>[0],
  ): Promise<void> {
    this.streamGeneration = crypto.randomUUID();
    this.onMessage = input.onMessage;
  }
  async sendPcm16(frame: KaraokeClientBinaryFrame): Promise<void> {
    this.frames.push(frame);
  }
  async commit(): Promise<null> {
    return null;
  }
  async close(): Promise<void> {
    this.streamGeneration = null;
  }
  async emit(message: KaraokeSttAdapterMessage): Promise<void> {
    await this.onMessage?.(message);
  }
}
