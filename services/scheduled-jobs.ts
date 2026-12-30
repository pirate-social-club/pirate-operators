import { CommunityError } from "../packages/community/common.ts";
import type { MaintenanceJob } from "../apps/web/src/api-contract.ts";

/** Work that succeeded is not due again before this. The scheduler repeats a
 * failed tick after a few seconds, for the job that failed and not for the rest. */
const DUE_AGAIN_MS = 45_000;
/** Less than the scheduler's shortest retry, so that retry finds the job due. */
const QUICK_MS = 3_000;
const MINUTE_MS = 60_000;
/** A pause ends a little before the tick on the one-minute grid it waits for. */
const EARLY_MS = 5_000;
/** Shorter trouble ends by itself and is only in the log. */
const NOTICE_MS = MINUTE_MS;
/** An unanswered backup check rings only once it has stayed without an answer for an hour. */
const BACKUP_CHECK_NOTICE_MS = 60 * MINUTE_MS;
/** A run that has not come back after this long no longer blocks the next one. */
const RUNNING_LIMIT_MS = 10 * MINUTE_MS;

export interface JobPause {
  /** So many failures in a row are tried again at once, by failing the tick. */
  readonly quick: number;
  /** After those the pause doubles from one minute up to this. It never ends. */
  readonly longestMs: number;
}
export const usual: JobPause = { quick: 2, longestMs: 5 * MINUTE_MS };
/** For work with a deadline of minutes, such as sealing a drawing. */
export const urgent: JobPause = { quick: 60, longestMs: MINUTE_MS };
/** A drawing held by an on-chain seal needs operator action, not rapid RPC polls. */
const heldSealPause: JobPause = { quick: 0, longestMs: 15 * MINUTE_MS };
/** A signed post waiting for lower network fees rechecks each minute without panic retries. */
const feeWaitPause: JobPause = { quick: 0, longestMs: MINUTE_MS };

interface JobState {
  startedAt: number;
  dueAt: number;
  running: symbol | null;
  failures: number;
  /** When the failures in a row began. */
  since: number;
  readonly codes: Set<string>;
  /** Why it failed last. */
  code?: string;
  /** When the current code began and was last seen in this failure streak. */
  codeSince?: number;
  lastFailedAt?: number;
  /** When an overdue backup was first confirmed in this failure streak. */
  overdueSince?: number;
}

/** Codes only: a provider's own words can quote a request or signed bytes. */
export function failureCode(error: unknown): string {
  if (error instanceof AggregateError) {
    const causes = [...new Set(error.errors.map(failureCode))].sort().join(",");
    return `${failureCode({ message: error.message })}:${causes}`.slice(0, 300);
  }
  if (error instanceof CommunityError) return error.code;
  const { code, message, name } = Object(error) as Record<string, unknown>;
  for (const text of [code, message])
    if (typeof text === "string" && /^[a-z][a-z0-9_]{2,79}$/.test(text)) return text;
  const database = typeof message === "string" && /\bSQLITE_[A-Z_]{2,40}\b/.exec(message);
  if (database) return database[0];
  return typeof name === "string" && /^[A-Za-z]{1,40}$/.test(name) ? name : "unknown";
}

/** Runs each part of the scheduler's work on its own clock. A failure pauses
 * that part alone, is logged once with its cause, and is logged again only for
 * another cause and when it has ended. Kept in this process: after a restart
 * everything is due at once. */
export class ScheduledJobs {
  private readonly states = new Map<MaintenanceJob, JobState>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  constructor(now: () => number = Date.now, log: (line: string) => void = (line) => console.error(line)) {
    this.now = now;
    this.log = log;
  }

  /** The errors for which the tick must be repeated at once. Never rejects. */
  async run(
    job: MaintenanceJob,
    work: () => Promise<unknown>,
    pause: (code: string) => JobPause = () => usual,
    /** What every tick needs first is due again at once after a success. */
    dueAgainMs = DUE_AGAIN_MS,
  ): Promise<unknown[]> {
    const startedAt = this.now(),
      before = this.states.get(job);
    // A clock that went back must not hold anything up.
    if (before && startedAt >= before.startedAt && (
      before.running !== null && startedAt - before.startedAt < RUNNING_LIMIT_MS ||
      startedAt < before.dueAt
    )) return [];
    const current = Symbol(),
      state = before ?? { startedAt, dueAt: 0, running: null, failures: 0, since: startedAt, codes: new Set() };
    this.states.set(job, state);
    state.startedAt = startedAt;
    state.running = current;
    try {
      await work();
    } catch (error) {
      if (state.running !== current) return [];
      state.running = null;
      const code = failureCode(error),
        { quick, longestMs } =
          job === "drawing" && code === "reward_seal_found_on_chain"
            ? heldSealPause
            : job === "lost_posts" && code === "publication_nonce_fee_too_low"
              ? feeWaitPause
              : pause(code),
        now = this.now();
      if (!state.failures++) state.since = startedAt;
      if (state.code !== code || (state.codeSince !== undefined && startedAt < state.codeSince))
        state.codeSince = startedAt;
      state.code = code;
      state.lastFailedAt = startedAt;
      if (job === "backup_copy" && code === "backup_copy_overdue") state.overdueSince ??= startedAt;
      const repeat = state.failures <= quick,
        slow = Math.min(longestMs, MINUTE_MS * 2 ** Math.min(20, state.failures - quick - 1));
      state.dueAt = now + (repeat ? QUICK_MS : slow - EARLY_MS);
      if (!state.codes.has(code)) {
        state.codes.add(code);
        this.log(JSON.stringify({ level: "error", event: "scheduled_job_failed", job, code }));
      }
      return repeat ? [error] : [];
    }
    if (state.running !== current) return [];
    state.running = null;
    if (state.failures)
      this.log(JSON.stringify({ level: "info", event: "scheduled_job_recovered", job,
        failures: state.failures, seconds: Math.round((this.now() - state.since) / 1000) }));
    state.failures = 0;
    delete state.code;
    delete state.codeSince;
    delete state.lastFailedAt;
    delete state.overdueSince;
    state.codes.clear();
    state.dueAt = startedAt + dueAgainMs;
    return [];
  }

  /** What has been failing for longer than a moment, for the operator. */
  failing(): { job: MaintenanceJob; since: number; code?: string }[] {
    const now = this.now();
    return [...this.states].flatMap(([job, { failures, since, code, codeSince, lastFailedAt, overdueSince }]) => {
      if (!failures) return [];
      if (job === "backup_copy" && code === "backup_copy_unreadable") {
        const began = codeSince ?? since;
        if (lastFailedAt !== undefined && lastFailedAt - began >= BACKUP_CHECK_NOTICE_MS)
          return [{ job, since: began, code }];
        return overdueSince !== undefined && now - since >= NOTICE_MS ? [{ job, since: overdueSince }] : [];
      }
      if (now - since < NOTICE_MS) return [];
      if (job === "backup_copy" && overdueSince !== undefined) return [{ job, since: overdueSince }];
      // Only here does the notice say why: the words that stay are a member's,
      // the live writer's disk is full, upload room is low before posting stops,
      // a signed post waits for lower network fees,
      // or the drawing account has too little ETH, high fees, or an on-chain seal.
      return [{ job, since, ...((job === "practice_cleanup" || (job === "live_storage" && code === "live_disk_full") || (job === "media_space" && code === "post_room_low") || (job === "lost_posts" && code === "publication_nonce_fee_too_low") || (job === "drawing" && (code === "drawing_balance_low" || code === "drawing_fee_ceiling" || code === "reward_seal_found_on_chain"))) && { code }) }];
    });
  }
}
