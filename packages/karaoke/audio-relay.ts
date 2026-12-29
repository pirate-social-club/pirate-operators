// Operator-side relay for one Karaoke take: learner audio frames in, the
// realtime provider's committed song-timed words out. The reconnect, buffer,
// commit-ack and seek rules follow api-next a5c63b8 karaoke-runtime
// session-host.ts and session.ts; see docs/archive/handoffs/karaoke-capture-handoff.md.
import type { KaraokeRecognizedWord } from "../scoring/scoring.ts";
import type {
  KaraokeStreamingSttAdapter,
  KaraokeSttAdapterMessage,
} from "./stt-adapter.ts";
import type { KaraokeClientBinaryFrame } from "./transport.ts";

export const MAX_RECONNECT_ATTEMPTS = 5;
export const RECONNECT_BACKOFF_BASE_MS = 250;
export const RECONNECT_BACKOFF_CAP_MS = 2_000;
export const MAX_RECONNECT_BUFFER_FRAMES = 600;
export const COMMIT_ACK_TIMEOUT_MS = 2_000;
export const TERMINAL_CALLBACK_TIMEOUT_MS = 2_000;
/** A seek drops recognized words ending after this much before the seek point. */
export const SEEK_WORD_TOLERANCE_MS = 300;
export const MAX_RETAINED_WORDS = 2_000;
/** Extra PCM audio allowed beyond the song length for completion grace. */
export const KARAOKE_MAX_AUDIO_OVERAGE_MS = 5_000;
/** Reserve over elapsed take time for slow lines, buffering and reconnects. */
export const KARAOKE_AUDIO_RATE_RESERVE_MS = 10_000;

export const reconnectBackoffMs = (attempt: number) =>
  Math.min(
    RECONNECT_BACKOFF_BASE_MS * 2 ** (attempt - 1),
    RECONNECT_BACKOFF_CAP_MS,
  );

export interface KaraokeRelayLine {
  lineId: string;
  startMs: number;
  endMs: number;
}
export interface KaraokeRelaySnapshot {
  words: KaraokeRecognizedWord[];
  failedLineIds: string[];
  forwardedWords: number;
  forwardedFailedLineIds: string[];
  lastSequence: number | null;
  /** Last received song-time boundary; absent in snapshots saved before this field. */
  lastAudioEndMs?: number;
  /** Resolved provider frontier; failed intervals remain in failedLineIds.
   * Absent in older snapshots, whose measurement coverage is unknown. */
  resolvedThroughMs?: number;
  /** Cumulative accepted PCM audio duration across this take, in ms. */
  sentAudioMs?: number;
  sttSequence: number;
  terminal: string | null;
}
export interface KaraokeAudioRateLimit {
  startedAtMs: number;
  nowMs: () => number;
  reserveMs?: number;
}
export interface KaraokeAudioRelayOptions {
  sessionId: string;
  attemptId: string;
  lines: readonly KaraokeRelayLine[];
  /** Null when the operator has no provider credential: a known failure. */
  createAdapter: (() => KaraokeStreamingSttAdapter) | null;
  restore?: KaraokeRelaySnapshot;
  persist?: (snapshot: KaraokeRelaySnapshot) => void;
  delay?: (ms: number) => Promise<void>;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Maximum cumulative PCM audio duration accepted for this take, in ms. */
  maxAudioMs?: number;
  /** Real-time pacing envelope relative to the take's start clock. */
  rateLimit?: KaraokeAudioRateLimit;
  /** Called once when the relay terminates with an error code. */
  onTerminal?: (code: string) => Promise<void> | void;
}
export class KaraokeAudioError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

interface PendingCommit {
  commitId: string;
  streamGeneration: string;
  frontierMs: number;
  timer: unknown;
  settled: () => void;
}

export class KaraokeAudioRelay {
  private readonly options: KaraokeAudioRelayOptions;
  private readonly lines: KaraokeRelayLine[];
  private adapter: KaraokeStreamingSttAdapter | null = null;
  private starting: Promise<boolean> | null = null;
  private pendingDone: Promise<void> = Promise.resolve();
  private reconnecting = false;
  private buffer: KaraokeClientBinaryFrame[] = [];
  private pending: PendingCommit | null = null;
  private requesting: Promise<boolean> | null = null;
  private readonly droppedCommits = new Set<string>();
  private coveredMs = 0;
  private submittedMs = 0;
  private closed = false;
  private terminalTask: Promise<void> | null = null;
  private state: KaraokeRelaySnapshot;
  private readonly delay: (ms: number) => Promise<void>;
  private cancelDelay: (() => void) | null = null;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly maxAudioMs: number | undefined;
  private readonly rateLimit:
    | { startedAtMs: number; nowMs: () => number; reserveMs: number }
    | undefined;

  constructor(options: KaraokeAudioRelayOptions) {
    this.options = options;
    this.lines = [...options.lines].sort((a, b) => a.endMs - b.endMs);
    this.maxAudioMs =
      options.maxAudioMs ??
      (this.lines.length > 0
        ? this.lines[this.lines.length - 1]!.endMs +
          KARAOKE_MAX_AUDIO_OVERAGE_MS
        : undefined);
    this.rateLimit = options.rateLimit
      ? {
          startedAtMs: options.rateLimit.startedAtMs,
          nowMs: options.rateLimit.nowMs,
          reserveMs:
            options.rateLimit.reserveMs ?? KARAOKE_AUDIO_RATE_RESERVE_MS,
        }
      : undefined;
    this.state = structuredClone(
      options.restore ?? {
        words: [],
        failedLineIds: [],
        forwardedWords: 0,
        forwardedFailedLineIds: [],
        lastSequence: null,
        sttSequence: 0,
        terminal: null,
      },
    );
    this.coveredMs = this.state.resolvedThroughMs ?? 0;
    this.submittedMs = this.state.lastAudioEndMs ?? this.coveredMs;
    if (options.restore && options.createAdapter !== null)
      // The old provider stream cannot acknowledge audio after a restart.
      // A new stream's later acknowledgement must not cover that lost tail.
      this.failRange(this.coveredMs, this.submittedMs, false);
    this.setTimer =
      options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimer =
      options.clearTimer ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.delay =
      options.delay ??
      ((ms) =>
        new Promise((resolve) => {
          const done = () => { this.cancelDelay = null; resolve(); };
          const timer = this.setTimer(done, ms);
          this.cancelDelay = () => { this.clearTimer(timer); done(); };
        }));
  }

  get terminal(): string | null {
    return this.state.terminal;
  }
  /** Audio covered by a settled provider commit, including measured silence. */
  get measuredThroughMs(): number {
    return this.coveredMs;
  }

  /** One learner audio frame, in sequence order across reconnects. */
  async audio(frame: KaraokeClientBinaryFrame): Promise<void> {
    if (
      this.state.lastSequence !== null &&
      frame.sequence <= this.state.lastSequence
    )
      throw new KaraokeAudioError("sequence_out_of_order");
    const frameAudioMs = (frame.pcm16.byteLength / 2 / frame.sampleRate) * 1_000;
    const nextSentAudioMs = (this.state.sentAudioMs ?? 0) + frameAudioMs;
    if (this.maxAudioMs !== undefined && nextSentAudioMs > this.maxAudioMs)
      throw new KaraokeAudioError("audio_duration_exceeded");
    if (this.rateLimit !== undefined) {
      const elapsedMs = Math.max(
        0,
        this.rateLimit.nowMs() - this.rateLimit.startedAtMs,
      );
      if (nextSentAudioMs > elapsedMs + this.rateLimit.reserveMs)
        throw new KaraokeAudioError("audio_rate_exceeded");
    }
    // With no received boundary, only the durable resolution frontier can be
    // trusted. A fresh stream must not turn an unknown legacy prefix into
    // measured audio merely by acknowledging later frames.
    const previousEnd = this.state.lastAudioEndMs ?? this.coveredMs;
    this.state.lastSequence = frame.sequence;
    this.state.lastAudioEndMs = frame.songEndMs;
    this.state.sentAudioMs = nextSentAudioMs;
    if (frame.songStartMs > previousEnd) {
      // A replacement socket can lose queued audio from its predecessor. A
      // later provider acknowledgement cannot measure that missing interval.
      this.failRange(previousEnd, frame.songStartMs, false);
      this.save();
    }
    if (this.closed || this.state.terminal !== null) return this.save();
    this.submittedMs = Math.max(this.submittedMs, frame.songEndMs);
    if (this.reconnecting) {
      // Buffered, not dropped, while the provider stream reconnects; oldest
      // frames go first on overflow and stay unmeasured, never silent.
      this.buffer.push(frame);
      if (this.buffer.length > MAX_RECONNECT_BUFFER_FRAMES) {
        const dropped = this.buffer.shift()!;
        this.failRange(dropped.songStartMs, dropped.songEndMs, false);
      }
      return this.save();
    }
    // The next connection must see every accepted sequence even while provider
    // startup or a commit is awaiting I/O. Persist before crossing that boundary.
    this.save();
    await this.ensureStarted();
    if (this.adapter === null || this.state.terminal !== null) {
      // The stream did not open, so nobody heard this frame. A later stream
      // must not count it as silence.
      if (!this.closed && this.state.terminal === null)
        this.failRange(frame.songStartMs, frame.songEndMs, false);
      return this.save();
    }
    await this.adapter.sendPcm16(frame);
    await this.requestCommitIfDue();
  }

  /** The learner paused; commit what has been heard so far. */
  async pause(): Promise<void> {
    if (this.adapter !== null && !this.reconnecting) await this.requestCommit();
  }

  /** A seek invalidates later words and any commit reaching past the seek point. */
  seek(songMs: number): void {
    if (!Number.isFinite(songMs) || songMs < 0)
      throw new KaraokeAudioError("invalid_seek");
    const keepUntil = songMs - SEEK_WORD_TOLERANCE_MS;
    const kept = (word: KaraokeRecognizedWord) => word.endMs <= keepUntil;
    // Forwarded words follow the same rule: the operator drops them from the
    // take too, so only words still counted stay within the retained limit.
    const forwarded = this.state.words
      .slice(0, this.state.forwardedWords)
      .filter(kept);
    const retained = this.state.words
      .slice(this.state.forwardedWords)
      .filter(kept);
    this.state.words = [...forwarded, ...retained];
    this.state.forwardedWords = forwarded.length;
    const reopened = new Set(
      this.lines.filter((l) => l.endMs > songMs).map((l) => l.lineId),
    );
    this.state.failedLineIds = this.state.failedLineIds.filter(
      (id) =>
        !reopened.has(id) || this.state.forwardedFailedLineIds.includes(id),
    );
    if (this.pending !== null && this.pending.frontierMs > songMs) {
      this.droppedCommits.add(this.pending.commitId);
      this.settlePending();
    }
    this.coveredMs = Math.min(this.coveredMs, songMs);
    this.submittedMs = songMs;
    // An explicit seek deliberately changes the audio cursor. It is distinct
    // from an unexplained gap between consecutive received frames.
    this.state.lastAudioEndMs = songMs;
    this.save();
  }

  /** Commits the remaining audio, waits for it and closes the provider stream. */
  async finish(): Promise<void> {
    if (this.adapter === null && this.state.terminal === null)
      // The provider stream is dead or reconnecting: audio sent or buffered
      // since the last acknowledgement was never measured.
      this.failRange(this.coveredMs, this.submittedMs, false);
    if (this.adapter !== null && this.state.terminal === null) {
      // Settle every commit in flight first, including one an acknowledgement
      // has just started: the adapter has one commit slot, and a refused final
      // commit would mark audio it is still measuring as unmeasured.
      for (
        let i = 0;
        i < 16 && (this.requesting !== null || this.pending !== null);
        i++
      ) {
        if (this.requesting !== null) await this.requesting.catch(() => false);
        else await this.waitForPending();
      }
      const committed = await this.requestCommit();
      if (committed) await this.waitForPending();
      else this.failRange(this.coveredMs, this.submittedMs, true);
    }
    await this.close();
  }

  /** True when words or failure marks have arrived since the last drain. */
  hasUndrained(): boolean {
    return (
      this.state.words.length > this.state.forwardedWords ||
      this.state.failedLineIds.some(
        (id) => !this.state.forwardedFailedLineIds.includes(id),
      )
    );
  }

  drain(): { words: KaraokeRecognizedWord[]; failedLineIds: string[] } {
    const words = this.state.words.slice(this.state.forwardedWords);
    const failedLineIds = this.state.failedLineIds.filter(
      (id) => !this.state.forwardedFailedLineIds.includes(id),
    );
    this.state.forwardedWords = this.state.words.length;
    this.state.forwardedFailedLineIds.push(...failedLineIds);
    this.save();
    return { words, failedLineIds };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cancelDelay?.();
    // A commit still unanswered, or audio buffered for a reconnect, will never
    // be measured: those lines are unmeasured, never silent.
    if (this.pending !== null)
      this.failRange(this.coveredMs, this.pending.frontierMs, false);
    if (this.reconnecting)
      this.failRange(this.coveredMs, this.submittedMs, false);
    this.settlePending();
    const adapter = this.adapter;
    this.adapter = null;
    await adapter?.close().catch(() => undefined);
    if (this.terminalTask !== null) {
      let timer: unknown;
      await Promise.race([
        this.terminalTask,
        new Promise<void>((resolve) => {
          timer = this.setTimer(resolve, TERMINAL_CALLBACK_TIMEOUT_MS);
        }),
      ]);
      if (timer !== undefined) this.clearTimer(timer);
    }
    this.save();
  }

  private ensureStarted(): Promise<boolean> {
    if (this.adapter !== null) return Promise.resolve(true);
    this.starting ??= this.start()
      .then((ok) => {
        if (!ok && !this.closed && this.state.terminal === null)
          void this.reconnect(MAX_RECONNECT_ATTEMPTS - 1);
        return ok;
      })
      .finally(() => {
        this.starting = null;
      });
    return this.starting;
  }

  private async start(): Promise<boolean> {
    if (this.options.createAdapter === null) {
      this.abort("speech_not_configured");
      return false;
    }
    const adapter = this.options.createAdapter();
    try {
      await adapter.start({
        sessionId: this.options.sessionId,
        attemptId: this.options.attemptId,
        initialSequence: this.state.sttSequence,
        onMessage: (message) => this.onProviderMessage(adapter, message),
        onUnexpectedClose: () => void this.reconnect(),
        onTerminalError: (code) => this.abort(`stt_${code}`),
      });
    } catch {
      await adapter.close().catch(() => undefined);
      return false;
    }
    if (this.closed) {
      await adapter.close().catch(() => undefined);
      return false;
    }
    this.adapter = adapter;
    return true;
  }

  private async reconnect(
    maxAttempts = MAX_RECONNECT_ATTEMPTS,
  ): Promise<void> {
    if (this.reconnecting || this.closed || this.state.terminal !== null)
      return;
    this.reconnecting = true;
    this.adapter = null;
    // Mark unconfirmed audio sent before the break before a new connection can
    // move coveredMs past it.
    if (this.pending !== null) this.orphanPending();
    if (this.submittedMs > this.coveredMs)
      this.failRange(this.coveredMs, this.submittedMs, false);
    this.save();
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        await this.delay(reconnectBackoffMs(attempt));
        if (this.closed || this.state.terminal !== null) return;
        if (await this.start()) {
          const fresh = this.adapter as KaraokeStreamingSttAdapter | null;
          while (this.buffer.length > 0 && fresh !== null) {
            const frame = this.buffer.shift()!;
            await fresh.sendPcm16(frame);
          }
          await this.requestCommitIfDue();
          return;
        }
        if (this.closed || this.state.terminal !== null) return;
      }
      this.abort("stt_reconnect_failed");
    } finally {
      this.reconnecting = false;
      this.buffer = [];
      this.save();
    }
  }

  private async onProviderMessage(
    adapter: KaraokeStreamingSttAdapter,
    message: KaraokeSttAdapterMessage,
  ): Promise<void> {
    this.state.sttSequence = Math.max(
      this.state.sttSequence,
      message.event.sequence,
    );
    if (message.event.type !== "stt_final") return this.save();
    if (message.commit && this.droppedCommits.has(message.commit.commitId))
      return this.save();
    const room = MAX_RETAINED_WORDS - this.state.words.length;
    this.state.words.push(...message.event.words.slice(0, Math.max(0, room)));
    const pending = this.pending;
    if (
      message.commit &&
      pending !== null &&
      message.commit.commitId === pending.commitId &&
      message.commit.streamGeneration === adapter.streamGeneration
    ) {
      this.coveredMs = Math.max(this.coveredMs, pending.frontierMs);
      this.settlePending();
      // Keep acknowledged coverage and words durable before another commit
      // can cross an I/O boundary or the Worker can restart.
      this.save();
      await this.requestCommitIfDue();
    }
    this.save();
  }

  private async requestCommitIfDue(): Promise<void> {
    const due = this.lines.some(
      (line) => line.endMs <= this.submittedMs && line.endMs > this.coveredMs,
    );
    if (due) await this.requestCommit();
  }

  /** One commit request at a time; a concurrent caller shares its outcome. */
  private requestCommit(): Promise<boolean> {
    if (this.requesting !== null) return this.requesting;
    const request = this.issueCommit();
    this.requesting = request;
    const clear = () => {
      if (this.requesting === request) this.requesting = null;
    };
    request.then(clear, clear);
    return request;
  }

  private async issueCommit(): Promise<boolean> {
    if (this.adapter === null || this.pending !== null)
      return this.pending !== null;
    const handle = await this.adapter.commit();
    if (handle === null) return false;
    let settled!: () => void;
    const done = new Promise<void>((resolve) => (settled = resolve));
    const pending: PendingCommit = {
      ...handle,
      settled,
      timer: this.setTimer(() => {
        if (this.pending === pending) this.orphanPending();
      }, COMMIT_ACK_TIMEOUT_MS),
    };
    this.pending = pending;
    this.pendingDone = done;
    return true;
  }

  private waitForPending(): Promise<void> {
    return this.pending === null ? Promise.resolve() : this.pendingDone;
  }

  /** A commit that will never be acknowledged: its audio was not measured. */
  private orphanPending(): void {
    const pending = this.pending;
    if (pending === null) return;
    this.droppedCommits.add(pending.commitId);
    this.failRange(this.coveredMs, pending.frontierMs, false);
    this.coveredMs = Math.max(this.coveredMs, pending.frontierMs);
    this.settlePending();
    this.save();
  }

  private settlePending(): void {
    const pending = this.pending;
    if (pending === null) return;
    this.pending = null;
    this.clearTimer(pending.timer);
    pending.settled();
  }

  /** Lines overlapping (fromMs, toMs] were not measured by the provider. */
  private failRange(fromMs: number, toMs: number, endedOnly: boolean): void {
    for (const line of this.lines) {
      const overlaps = endedOnly
        ? line.endMs > fromMs && line.endMs <= toMs
        : line.endMs > fromMs && line.startMs < toMs;
      if (overlaps && !this.state.failedLineIds.includes(line.lineId))
        this.state.failedLineIds.push(line.lineId);
    }
  }

  private abort(code: string): void {
    if (this.state.terminal !== null) return;
    this.state.terminal = code;
    // Everything not already measured is unmeasured, never a wrong answer.
    this.failRange(this.coveredMs, Number.POSITIVE_INFINITY, false);
    this.settlePending();
    const adapter = this.adapter;
    this.adapter = null;
    void adapter?.close().catch(() => undefined);
    this.save();
    if (this.options.onTerminal) {
      this.terminalTask = Promise.resolve()
        .then(() => this.options.onTerminal!(code))
        .catch(() => undefined);
    }
  }

  private save(): void {
    this.state.resolvedThroughMs = this.coveredMs;
    this.options.persist?.(structuredClone(this.state));
  }
}
