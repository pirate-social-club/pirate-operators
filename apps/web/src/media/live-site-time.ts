/** How far the site's clock is ahead of `performance.now()`: at least, at most. */
type Ahead = readonly [least: number, most: number];

/** Maximum difference from the server clock before pre-payment warns and waits. */
export const DEVICE_CLOCK_SKEW_MS = 30_000;
/** Drift between `Date.now()` and `performance.now()` beyond which sleep or a
 * clock adjustment occurred and the previous clock judgement no longer holds. */
const WALL_DRIFT_MS = 5_000;

export function parseHttpDate(date: string | null | undefined): number | undefined {
  if (!date) return undefined;
  const at = Date.parse(date);
  return Number.isFinite(at) ? at : undefined;
}

/**
 * Remaining lifetime in milliseconds from a server answer. Prefers an explicit
 * relative duration; otherwise compares the server's absolute timestamp against
 * the server's own clock (`Date` header), falling back to `Date.now()` only
 * when neither is present.
 */
export function remainingDurationMs(
  relativeMs: number | undefined,
  untilMs: number | undefined,
  serverNowMs?: number,
): number | undefined {
  if (typeof relativeMs === "number" && Number.isSafeInteger(relativeMs))
    return Math.max(0, relativeMs);
  if (typeof untilMs === "number" && Number.isSafeInteger(untilMs)) {
    const base = serverNowMs ?? Date.now();
    return Math.max(0, untilMs - base);
  }
  return undefined;
}

/** Fixed Live sign-in end on the device wall clock, independent of rolling renewal. */
export const liveSessionWallEnd = new WeakMap<object, number>();

const anchoredDeadlines = new WeakMap<object, number>();

/** Associates an object returned from the server with a monotonic `performance.now()` deadline. */
export function rememberDeadline(target: object, deadlineMono: number): void {
  anchoredDeadlines.set(target, deadlineMono);
}

export function rememberedDeadline(target: object | null | undefined): number | undefined {
  return target ? anchoredDeadlines.get(target) : undefined;
}

/** Monotonic `performance.now()` deadline for a server object, reusing its anchored deadline if set. */
export function deadlineFrom(
  target: object | null | undefined,
  relativeMs?: number,
  untilMs?: number,
  serverNowMs?: number,
): number | undefined {
  const existing = rememberedDeadline(target);
  if (existing !== undefined) return existing;
  const remaining = remainingDurationMs(relativeMs, untilMs, serverNowMs);
  return remaining === undefined ? undefined : performance.now() + remaining;
}

/** Remaining milliseconds until a server object's monotonic deadline (may be <= 0 once elapsed). */
export function remainingFrom(
  target: object | null | undefined,
  relativeMs?: number,
  untilMs?: number,
  serverNowMs?: number,
): number | undefined {
  const existing = rememberedDeadline(target);
  if (existing !== undefined) return existing - performance.now();
  return remainingDurationMs(relativeMs, untilMs, serverNowMs);
}

export interface ServerClock {
  heard(date: string | null, sentAt: number, receivedAt?: number): number | undefined;
  serverNow(): number | undefined;
  clockOff(): boolean;
  subscribe(listener: () => void): () => void;
}

/**
 * Tracks the server's clock from uncached HTTP `Date` headers, anchored to
 * monotonic `performance.now()`. Clock skew is judged when an answer arrives
 * and holds only while `Date.now()` and `performance.now()` run side by side;
 * sleep or a clock change clears the judgement to unknown until the next answer.
 */
export function serverClock(): ServerClock {
  let latest: Ahead | undefined;
  let judgement: { readonly wrong: boolean; readonly wallMinusMono: number } | undefined;
  const listeners = new Set<() => void>();
  return {
    heard(date: string | null, sentAt: number, receivedAt = performance.now()) {
      const at = parseHttpDate(date);
      if (at === undefined) return undefined;
      const low = Math.min(sentAt, receivedAt), high = Math.max(sentAt, receivedAt);
      const sample: Ahead = [at - high, at + 1_000 - low];
      if (latest) {
        const least = Math.max(latest[0], sample[0]), most = Math.min(latest[1], sample[1]);
        latest = least <= most + 500 ? [Math.min(least, most), Math.max(least, most)] : sample;
      } else {
        latest = sample;
      }
      const local = Date.now();
      const wrong = local > sample[1] + receivedAt + DEVICE_CLOCK_SKEW_MS ||
        local < sample[0] + receivedAt - DEVICE_CLOCK_SKEW_MS;
      judgement = { wrong, wallMinusMono: local - receivedAt };
      for (const listener of listeners) listener();
      return at;
    },
    serverNow: () => latest ? latest[0] + performance.now() : undefined,
    clockOff() {
      if (!judgement) return false;
      if (Math.abs((Date.now() - performance.now()) - judgement.wallMinusMono) > WALL_DRIFT_MS) {
        judgement = undefined;
        return false;
      }
      return judgement.wrong;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** The site's clock, from the `Date` of its answers. A device can have its own
 * clock wrong. It is known once two answers in a row agree. An answer that does
 * not fit, from a proxy or after the device slept, leaves it unknown until the
 * next one shows which was right. */
export function siteTime() {
  let known: Ahead | undefined, odd: Ahead | undefined;
  const both = (a: Ahead | undefined, b: Ahead): Ahead | undefined => {
    const least = Math.max(a?.[0] ?? Infinity, b[0]), most = Math.min(a?.[1] ?? -Infinity, b[1]);
    // Half a second for clocks that drift apart.
    return least <= most + 500 ? [least, most] : undefined;
  };
  return {
    /** `sentAt` is `performance.now()` from before the request. */
    heard(date: string | null, sentAt: number) {
      const at = Date.parse(date ?? "");
      if (Number.isNaN(at)) return;
      // It was written after the request left, and names its second only.
      const ahead: Ahead = [at - performance.now(), at + 1_000 - sentAt];
      if (both(known, ahead)) odd = undefined;
      else {
        const agreed = both(odd, ahead);
        if (agreed) known = agreed;
        odd = agreed ? undefined : ahead;
      }
    },
    now: () => known && !odd ? known[0] + performance.now() : undefined,
  };
}
