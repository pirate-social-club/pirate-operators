import { CommunityError } from "../packages/community/common.ts";

/** A verified public answer is used as it is for this long. */
export const PUBLIC_RESULT_FRESH_MS = 15_000;
/** After that it is still served, while one refresh runs, up to this age. */
export const PUBLIC_RESULT_MAX_MS = 90_000;
/** While the chain cannot be reached, a proven public answer may still be
 * served up to this age, with calm background retries. */
export const PUBLIC_RESULT_OUTAGE_MAX_MS = 24 * 60 * 60_000;
/** Calm pause between background retries for a key after the chain could not be reached. */
export const PUBLIC_RESULT_OUTAGE_RETRY_MS = 60_000;
/** Maximum time a visitor with nothing stored waits on a cold check before
 * getting a retryable network-wait response while the check finishes behind it. */
export const PUBLIC_RESULT_COLD_WAIT_MS = 6_000;

interface Entry {
  readonly value: unknown;
  /** When its verification began, so no answer is older than it claims. */
  readonly verifiedAt: number;
  /** When a saved state was originally proved, if restored rather than proved here. */
  readonly provedAt?: number;
  /** True when restored from a saved state rather than proved by this process. */
  readonly opened?: true;
  /** True when restored from a saved state while the chain could not be reached. */
  readonly outageOpened?: true;
}

export interface PublicReadOptions {
  /** Allow serving the last proven answer up to `outageMaxMs` while the chain
   * cannot be reached, and cap cold waits for an attended visitor. Never set
   * for private, paid, signed, or member-authority reads. */
  readonly outage?: boolean;
  /** Called when the returned answer is older than `PUBLIC_RESULT_MAX_MS` or
   * was opened from saved state without live chain confirmation. */
  readonly onStale?: () => void;
}

/** What one verification may say about the answer it is replacing. */
export interface PublicCheck {
  /** The age of everything this check proves counts from here. */
  readonly startedAt: number;
  /** What this check returns is for its own request only. */
  incomplete(): void;
  /** Optional synchronous last-instant guard run right before keeping the answer. */
  guard?(allow: () => boolean): void;
  /** False once this check has been detached by drop() or superseded. */
  readonly current?: () => boolean;
}

/** A check that has not ended by now belongs to a request that went away, and
 * a request that found no place for one by now is refused. */
const LOST_MS = 60_000;
const POLL_MS = 50;
/** How long a request watches another one's check before it makes its own. */
const PATIENCE_MS = 3_000;
/** The same for the check of a warm-up. No visitor can take that one away by
 * leaving, and after a restart it takes seconds: a second full check beside it
 * would only slow down both. It is waited for until it is this old, and by
 * nobody for longer than this. */
const WARMING_MS = 15_000;
/** How long a request with nothing to be served waits while a saved state is
 * being opened, before it makes its own check beside it. */
const OPENING_MS = 700;
/** An opened answer counts as this old. It is then never taken for one this
 * process has proved itself: the first request for it starts the full check,
 * no check leaves it out as young, and it is gone after the other half. */
export const OPENED_AGE_MS = PUBLIC_RESULT_MAX_MS / 2;
/** How long the scheduler waits for a running check before it leaves its own out. */
const RENEW_WAIT_MS = 20_000;
/** Checks of one answer at a time, so a burst cannot flood the chain service. */
const MAX_CHECKS = 2;

type Background = (work: Promise<unknown>) => void;
const withoutVisitors = new WeakSet<Background>();
/** Marks the background of a request that no visitor is waiting behind. */
export const withoutVisitor = (background: Background): Background => {
  withoutVisitors.add(background);
  return background;
};

/** The background a visitor's request has, for work that may outlast its
 * answer. The scheduler has none: it waits for all it is given, and the next
 * tick starts only after that. */
export const attended = (background: Background | undefined) =>
  background && !withoutVisitors.has(background) ? background : undefined;

interface Run {
  readonly startedAt: number;
  readonly unattended: boolean;
}

/** Fully verified answers to public, signed-out reads, in this process only.
 *
 * Holds what the chain said, never what the community's own database says:
 * the caller checks removals and blocks there on every request. Never use it
 * for posting, sign-in, member or private media, rewards, wallet or paid Live.
 *
 * The runtime ends a request's work when its visitor leaves, so no request ever
 * waits on a promise another one started. It watches this memory instead. */
export class PublicResultStore {
  private readonly entries = new Map<string, Entry>();
  private readonly running = new Map<string, Set<Run>>();
  /** Nothing proved before this moment may be kept under the key again. */
  private readonly floors = new Map<string, number>();
  /** Answers a check has refused, until one proves them again. */
  private readonly refusals = new Set<string>();
  /** The opening of a saved state that is running, if any. */
  private opened: object | undefined;
  /** When the current chain-unreachable streak began, or undefined when the
   * chain has not been unreachable since the last live answer. */
  private outageSince: number | undefined;
  /** Earliest time the next outage retry may start for a given key. */
  private readonly retryNotBefore = new Map<string, number>();
  readonly now: () => number;
  readonly unreachable: (error: unknown) => boolean;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly limit: number;
  private readonly places: Readonly<Record<string, number>>;
  private readonly outageMaxMs: number;
  private readonly outageRetryMs: number;
  private readonly coldWaitMs: number | undefined;

  constructor(options: {
    now: () => number;
    /** True only when the chain could not be asked. Every other failure is an
     * answer, and drops what is held. */
    unreachable: (error: unknown) => boolean;
    wait?: (ms: number) => Promise<void>;
    limit?: number;
    /** Checks at a time over all keys that share the part before ":". */
    places?: Readonly<Record<string, number>>;
    outageMaxMs?: number;
    outageRetryMs?: number;
    coldWaitMs?: number;
  }) {
    this.now = options.now;
    this.unreachable = options.unreachable;
    this.wait = options.wait ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.limit = options.limit ?? 1_024;
    this.places = options.places ?? {};
    this.outageMaxMs = options.outageMaxMs ?? PUBLIC_RESULT_OUTAGE_MAX_MS;
    this.outageRetryMs = options.outageRetryMs ?? PUBLIC_RESULT_OUTAGE_RETRY_MS;
    this.coldWaitMs = options.coldWaitMs;
  }

  /** Whether the store has observed an unreachable chain without a subsequent
   * live answer (success or refusal). A clock rollback clears it. */
  isOutage(): boolean {
    if (this.outageSince === undefined) return false;
    if (this.now() < this.outageSince) {
      this.outageSince = undefined;
      this.retryNotBefore.clear();
      return false;
    }
    return true;
  }

  /** Marks that the chain could not be reached, e.g. when opening a saved state
   * after a restart during chain silence. */
  noteOutage(key?: string) {
    const now = this.now();
    if (this.outageSince === undefined || now < this.outageSince) this.outageSince = now;
    if (key !== undefined) {
      for (const [other, until] of this.retryNotBefore) {
        if (now >= until || now < until - this.outageRetryMs) this.retryNotBefore.delete(other);
      }
      this.retryNotBefore.delete(key);
      this.retryNotBefore.set(key, now + this.outageRetryMs);
      for (const oldest of this.retryNotBefore.keys()) {
        if (this.retryNotBefore.size <= this.limit) break;
        this.retryNotBefore.delete(oldest);
      }
    }
  }

  /** Maximum age currently permitted for a public outage-eligible proof. */
  maxAge(outage = false): number {
    return outage && this.isOutage() ? this.outageMaxMs : PUBLIC_RESULT_MAX_MS;
  }

  private isStale(entry: Entry): boolean {
    const age = this.now() - entry.verifiedAt;
    return entry.outageOpened === true || age > PUBLIC_RESULT_MAX_MS;
  }

  private mayRetryNow(key: string): boolean {
    const until = this.retryNotBefore.get(key);
    if (until === undefined) return true;
    const now = this.now();
    if (now >= until || now < until - this.outageRetryMs) {
      this.retryNotBefore.delete(key);
      return true;
    }
    return false;
  }

  /** `background` keeps a refresh alive after the response, as waitUntil does. */
  async read<T>(
    key: string,
    verify: (check: PublicCheck) => Promise<T>,
    background: (refresh: Promise<unknown>) => void,
    options?: PublicReadOptions,
  ): Promise<T> {
    const allowOutage = options?.outage === true;
    const unattended = withoutVisitors.has(background);
    const max = allowOutage && this.isOutage() ? this.outageMaxMs : PUBLIC_RESULT_MAX_MS;
    const entry = this.held(key, max);
    if (entry && (!entry.outageOpened || allowOutage)) {
      const stale = this.isStale(entry);
      if (stale) options?.onStale?.();
      if (
        (entry.outageOpened || !this.held(key, PUBLIC_RESULT_FRESH_MS - 1)) &&
        (!allowOutage || this.mayRetryNow(key))
      )
        background(this.refresh(key, verify));
      return entry.value as T;
    }
    const coldLimit =
      allowOutage && !unattended && this.coldWaitMs !== undefined ? this.coldWaitMs : undefined;
    const since = this.now();
    let checks: number,
      opening = false;
    for (;;) {
      checks = this.checks(key);
      const waited = this.now() - since;
      opening ||= this.opened !== undefined;
      if (
        this.free(key) &&
        (this.opened === undefined || waited >= OPENING_MS) &&
        (checks === 0 ||
          (checks < MAX_CHECKS &&
            waited >= (this.warming(key) ? WARMING_MS : PATIENCE_MS)))
      )
        break;
      if (coldLimit !== undefined && waited >= coldLimit) {
        if (this.isOutage()) {
          const fallback = this.held(key, this.outageMaxMs);
          if (fallback) {
            if (this.isStale(fallback)) options?.onStale?.();
            return fallback.value as T;
          }
        }
        throw new CommunityError("community_authority_unavailable", 503);
      }
      if (waited > LOST_MS) throw new CommunityError("public_result_busy", 503);
      await this.wait(POLL_MS);
      const curMax = allowOutage && this.isOutage() ? this.outageMaxMs : PUBLIC_RESULT_MAX_MS;
      const found = this.held(key, curMax);
      if (!found || (found.outageOpened && !allowOutage)) continue;
      const stale = this.isStale(found);
      if (stale) options?.onStale?.();
      // What was opened meanwhile still needs its full check, as above.
      if (
        opening &&
        (found.outageOpened || !this.held(key, PUBLIC_RESULT_FRESH_MS - 1)) &&
        (!allowOutage || this.mayRetryNow(key))
      )
        background(this.refresh(key, verify));
      return found.value as T;
    }
    const answer = this.check(key, verify, unattended);
    // Finish it for the others even if this visitor leaves.
    background(answer.catch(() => {}));
    const waited = checks || opening ? this.first(key, answer, allowOutage, options?.onStale) : answer;
    const verified = (async () => {
      try {
        return await waited;
      } catch (error) {
        if (allowOutage && this.unreachable(error)) {
          const fallback = this.held(key, this.outageMaxMs);
          if (fallback) {
            this.noteOutage(key);
            if (this.isStale(fallback)) options?.onStale?.();
            return fallback.value as T;
          }
        }
        throw error;
      }
    })();
    return coldLimit !== undefined
      ? this.withColdLimit(key, verified, since, coldLimit, allowOutage, options?.onStale)
      : verified;
  }

  /** Caps how long a cold attended visitor waits for a hanging check. */
  private withColdLimit<T>(
    key: string,
    work: Promise<T>,
    since: number,
    limit: number,
    allowOutage: boolean,
    onStale?: () => void,
  ): Promise<T> {
    let ended = false;
    const done = () => { ended = true; };
    work.then(done, done);
    const guard = async (): Promise<T> => {
      while (!ended) {
        if (this.now() - since >= limit) {
          if (allowOutage && this.isOutage()) {
            const fallback = this.held(key, this.outageMaxMs);
            if (fallback) {
              if (this.isStale(fallback)) onStale?.();
              return fallback.value as T;
            }
          }
          throw new CommunityError("community_authority_unavailable", 503);
        }
        await this.wait(POLL_MS);
      }
      return work;
    };
    return Promise.race([work, guard()]);
  }

  /** This request's own check, or the answer of the one it has watched so far
   * if that ends before: a second check must never make anybody wait longer. */
  private first<T>(
    key: string,
    own: Promise<T>,
    allowOutage = false,
    onStale?: () => void,
  ): Promise<T> {
    let ended = false;
    const done = () => { ended = true; },
      watch = async () => {
        while (!ended) {
          await this.wait(POLL_MS);
          const max = allowOutage && this.isOutage() ? this.outageMaxMs : PUBLIC_RESULT_MAX_MS;
          const found = this.held(key, max);
          if (found && (!found.outageOpened || allowOutage)) {
            if (this.isStale(found)) onStale?.();
            return found.value as T;
          }
        }
        return own;
      };
    own.then(done, done);
    return Promise.race([own, watch()]);
  }

  /** Runs what fills the store from a saved state. Meanwhile a request that has
   * nothing to be served watches the memory for a moment, as it does beside
   * another one's check, and also takes what is opened after that moment. */
  async opening<T>(work: () => Promise<T>): Promise<T> {
    const run = {};
    this.opened = run;
    try {
      return await work();
    } finally {
      if (this.opened === run) this.opened = undefined;
    }
  }

  /** What would be served now, so the caller can compare it with its database.
   * `younger` asks for an answer proved less than that long ago. Never returns
   * an answer past 90 s or opened without chain confirmation. */
  peek<T>(key: string, younger = PUBLIC_RESULT_MAX_MS + 1) {
    const entry = this.held(key, younger - 1);
    return entry && !entry.outageOpened ? (entry.value as T) : undefined;
  }

  /** Like `peek`, but during an unreachable-chain outage also returns a proven
   * answer up to `outageMaxMs` old (or opened from saved state during silence). */
  peekOutage<T>(key: string): { readonly value: T; readonly stale: boolean } | undefined {
    const max = this.isOutage() ? this.outageMaxMs : PUBLIC_RESULT_MAX_MS;
    const entry = this.held(key, max);
    if (!entry) return undefined;
    if (entry.outageOpened && !this.isOutage()) return undefined;
    return { value: entry.value as T, stale: this.isStale(entry) };
  }

  /** The scheduler's check: also of an answer that is still fresh, and after a
   * running one, which may have left out what it found young enough. One check
   * per tick: a failed one is not tried again before the next. A running check
   * that `whole` says covers everything there is now stands for the tick's own if it took
   * under 15 s: the next tick, a minute later, then ends before the 90 s do. */
  async renew<T>(
    key: string,
    verify: (check: PublicCheck) => Promise<T>,
    whole: (value: T) => Promise<boolean> = async () => false,
  ): Promise<T> {
    const since = this.now(),
      watched = this.checks(key) > 0;
    while ((this.checks(key) || !this.free(key)) && this.now() - since <= RENEW_WAIT_MS)
      await this.wait(POLL_MS);
    const found = watched ? this.held(key, PUBLIC_RESULT_FRESH_MS - 1) : undefined;
    if (found && (await whole(found.value as T))) return found.value as T;
    await this.refresh(key, verify);
    const entry = this.held(key, PUBLIC_RESULT_MAX_MS);
    if (!entry) throw new CommunityError("public_result_busy", 503);
    return entry.value as T;
  }

  /** Verifies again unless a check is running. Never rejects. */
  async refresh<T>(key: string, verify: (check: PublicCheck) => Promise<T>): Promise<void> {
    if (this.checks(key) || !this.free(key)) return;
    try {
      await this.check(key, verify);
    } catch {
      /* check() has already kept or dropped the answer. */
    }
  }

  /** Forgets an answer and ignores any check of it still running. */
  drop(key: string) {
    this.forget(key, this.now());
    this.running.delete(key);
  }

  /** Keeps an answer that a check of something larger has proved on the way. */
  put(key: string, value: unknown, verifiedAt: number) {
    this.keep(key, { value, verifiedAt });
  }

  /** Fills a key from a saved state, never replacing a held live answer, a
   * refusal, or anything dropped or proved more recently in this process. */
  putOpened(
    key: string,
    value: unknown,
    verifiedAt: number,
    provedAt?: number,
    outageOpened = false,
  ) {
    if (this.refusals.has(key)) return;
    const now = this.now(),
      max = outageOpened ? this.outageMaxMs : PUBLIC_RESULT_MAX_MS,
      held = this.held(key, max);
    if (held && !held.opened) return;
    const stamp = provedAt ?? verifiedAt,
      floor = this.floorOf(key, now);
    if (floor !== undefined && floor <= now && (stamp > now || floor > stamp)) return;
    if (
      held?.opened &&
      (held.provedAt ?? held.verifiedAt) <= now &&
      (held.provedAt ?? held.verifiedAt) > stamp
    )
      return;
    this.keep(key, {
      value,
      verifiedAt,
      provedAt,
      opened: true,
      ...(outageOpened ? { outageOpened: true as const } : {}),
    });
  }

  /** Forgets an answer that a check begun at `since` has refused. */
  refuse(key: string, since: number) {
    if (!this.forget(key, since)) return;
    // The latest refusals last longest. A saved clip needs its own only until
    // the next save, which leaves the clip out for good.
    this.refusals.delete(key);
    this.refusals.add(key);
    for (const oldest of this.refusals) {
      if (this.refusals.size <= this.limit) break;
      this.refusals.delete(oldest);
    }
  }

  private forget(key: string, since: number) {
    const entry = this.entries.get(key),
      entryTime = entry?.opened
        ? entry.provedAt ?? entry.verifiedAt
        : entry?.verifiedAt;
    // A newer check knows better than one that began before it.
    if (entryTime !== undefined && entryTime <= this.now() && entryTime > since)
      return false;
    this.entries.delete(key);
    this.retryNotBefore.delete(key);
    const runs = this.running.get(key);
    if (runs) {
      for (const run of runs) {
        if (run.startedAt <= since) runs.delete(run);
      }
      if (!runs.size) this.running.delete(key);
    }
    for (const [other, floor] of this.floors)
      if (this.now() - floor > PUBLIC_RESULT_MAX_MS + LOST_MS) this.floors.delete(other);
    this.floors.set(key, Math.max(since, this.floors.get(key) ?? since));
    return true;
  }

  /** Whether the last word of the chain on this answer was a refusal. One that
   * ran out, or was dropped for a change here, was not refused. */
  refused(key: string) {
    return this.refusals.has(key);
  }

  /** Forgets every answer a check begun at `since` has found out of date. */
  retire(stale: (value: unknown) => boolean, since: number) {
    for (const [key, entry] of [...this.entries])
      if (stale(entry.value)) this.refuse(key, since);
  }

  private async check<T>(
    key: string,
    verify: (check: PublicCheck) => Promise<T>,
    unattended = false,
  ): Promise<T> {
    const run: Run = { startedAt: this.now(), unattended };
    const runs = this.running.get(key) ?? new Set<Run>();
    this.running.set(key, runs.add(run));
    const current = () => this.running.get(key)?.has(run) === true;
    let complete = true;
    let allowed: (() => boolean) | undefined;
    try {
      const value = await verify({
        startedAt: run.startedAt,
        incomplete: () => {
          complete = false;
        },
        guard: (allow) => {
          allowed = allow;
        },
        current,
      });
      // Dropped or superseded while this ran: what it read may predate the reason.
      if (complete && current() && (!allowed || allowed()))
        this.keep(key, { value, verifiedAt: run.startedAt });
      this.outageSince = undefined;
      this.retryNotBefore.clear();
      return value;
    } catch (error) {
      if (this.unreachable(error)) {
        this.noteOutage(key);
      } else {
        this.outageSince = undefined;
        this.retryNotBefore.clear();
        if (complete && current()) this.refuse(key, run.startedAt);
      }
      throw error;
    } finally {
      runs.delete(run);
      if (!runs.size && this.running.get(key) === runs) this.running.delete(key);
    }
  }

  /** How many checks of this answer run now. Forgets those that were lost. */
  private checks(key: string) {
    const runs = this.running.get(key);
    if (!runs) return 0;
    for (const run of runs) {
      const age = this.now() - run.startedAt;
      if (age < 0 || age > LOST_MS) runs.delete(run);
    }
    if (!runs.size) this.running.delete(key);
    return runs.size;
  }

  /** Whether a warm-up is checking this answer and may still be waited for. */
  private warming(key: string) {
    return [...(this.running.get(key) ?? [])].some(
      (run) => run.unattended && this.now() - run.startedAt < WARMING_MS,
    );
  }

  /** Whether this kind of answer has a place for one more check. */
  private free(key: string) {
    const kind = key.split(":", 1)[0]!,
      places = this.places[kind];
    if (places === undefined) return true;
    let used = 0;
    for (const other of [...this.running.keys()])
      if (other.split(":", 1)[0] === kind) used += this.checks(other);
    return used < places;
  }

  /** A clock that went back proves nothing about age. */
  private held(key: string, max: number) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const now = this.now(),
      age = now - entry.verifiedAt;
    if (age < 0 || age > max) return undefined;
    if (max > PUBLIC_RESULT_MAX_MS && entry.provedAt !== undefined) {
      const provedAge = now - entry.provedAt;
      if (provedAge < 0 || provedAge > max) return undefined;
    }
    return entry;
  }

  private floorOf(key: string, now: number) {
    const floor = this.floors.get(key);
    if (floor === undefined || now - floor <= PUBLIC_RESULT_MAX_MS + LOST_MS) return floor;
    this.floors.delete(key);
    return undefined;
  }

  private keep(key: string, entry: Entry) {
    // The second of two checks may end after a newer one.
    const now = this.now(),
      existing = this.entries.get(key),
      existingTime = existing?.opened
        ? existing.provedAt ?? existing.verifiedAt
        : existing?.verifiedAt;
    for (const time of [existingTime, this.floorOf(key, now)])
      // A time still to come is from before the clock went back.
      if (time !== undefined && time <= now && time > entry.verifiedAt) return;
    this.refusals.delete(key);
    this.entries.delete(key);
    this.entries.set(key, entry);
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.limit) break;
      this.entries.delete(oldest);
    }
  }
}
