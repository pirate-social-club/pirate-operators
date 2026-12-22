/** Per-step timing for one song or video post, written to the job log as one
 * JSON line. Fixed names, identifiers and durations only: never a title, an
 * account, a wallet, a URL, a signature or a provider message. */
export interface PostTimingEvent {
  event: "community_post_timing";
  kind: "song" | "video";
  /** Publication job for a song, media record for a video. */
  id: string;
  step: string;
  /** Phase or state the run left behind, or "threw". */
  outcome: string;
  code: string | null;
  revision: number;
  /** Since the author sealed the post. */
  sincePostMs: number | null;
  /** Since the last durable write before this run: queue delay or cron wait. */
  waitedMs: number | null;
  elapsedMs: number;
  stages: Record<string, number>;
  /** Seconds to the next requested wake; null leaves it to the minute cron. */
  nextWakeSeconds: number | null;
}
export type PostTimingSink = (event: PostTimingEvent) => void;

const code = (value: unknown) =>
  typeof value === "string" && /^[a-z0-9_]{1,100}$/.test(value) ? value : null;

/** The code of a fault raised by this repository; anything else stays unnamed. */
export function timingCode(error: unknown): string {
  if (!(error instanceof Error)) return "unknown_error";
  return (
    code((error as { code?: unknown }).code) ??
    code(error.message) ??
    "unknown_error"
  );
}

/** Wall-clock stages of one run. Stages that overlap each keep their own time. */
export class StageTimes {
  readonly started: number;
  readonly stages: Record<string, number> = {};
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
    this.started = now();
  }
  async measure<T>(name: string, work: () => Promise<T>): Promise<T> {
    const from = this.now();
    try {
      return await work();
    } finally {
      this.stages[name] =
        (this.stages[name] ?? 0) + Math.max(0, this.now() - from);
    }
  }
  elapsed() {
    return Math.max(0, this.now() - this.started);
  }
}

/** Diagnostics never change what happens to a post. */
export function reportPostTiming(
  sink: PostTimingSink | undefined,
  build: () => PostTimingEvent,
) {
  try {
    const event = build();
    if (sink) sink(event);
    else console.info(JSON.stringify(event));
  } catch {
    /* A lost log line is never a lost post. */
  }
}
