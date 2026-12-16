import { exact, insist, object } from "../../../packages/community/common.ts";
import type { EnsPublishOutageCode } from "./web2-ens-mirror-admission.ts";

export const IPNS_PUBLISH_TTL_SECONDS = 168 * 60 * 60;
export const LEGACY_IPNS_PUBLISH_TTL_SECONDS = 48 * 60 * 60;
export const IPNS_REFRESH_INTERVAL_SECONDS = 24 * 60 * 60;
export const IPNS_RENEWAL_CHECK_INTERVAL_MS = 15 * 60 * 1000;
export const IPNS_RENEWAL_MIN_DELAY_MS = 1_000;
export const IPNS_RENEWAL_RETRY_INITIAL_SECONDS = 5 * 60;
export const IPNS_RENEWAL_RETRY_MAX_SECONDS = 60 * 60;

export interface EnsMirrorRenewalState {
  lastAttemptAt: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastErrorCode: EnsPublishOutageCode | null;
  consecutiveFailures: number;
  nextRetryAt: number | null;
}

export type EnsMirrorRenewalTickResult =
  | {
      outcome: "renewed";
      ipns: string;
      rootCid: string;
      publishedAt: number;
      nextCheckAt: number;
    }
  | { outcome: "not_due"; nextCheckAt: number }
  | { outcome: "backoff"; nextCheckAt: number }
  | { outcome: "skipped"; reason: string; nextCheckAt?: number }
  | {
      outcome: "failed";
      errorCode: EnsPublishOutageCode;
      nextCheckAt: number;
    };

export interface EnsMirrorRenewalSchedulerOptions {
  checkIntervalMs?: number;
  minDelayMs?: number;
  initialRetrySeconds?: number;
  maxRetrySeconds?: number;
  refreshIntervalSeconds?: number;
  onTick?: (result: EnsMirrorRenewalTickResult) => void;
}

function isValidOutageCode(value: unknown): value is EnsPublishOutageCode {
  return (
    value === "ens_mirror_ipns_key_missing" ||
    value === "ens_mirror_ipns_key_custody_conflict" ||
    value === "ens_mirror_ipns_quota_exceeded" ||
    value === "ens_mirror_storage_auth_failed" ||
    value === "ens_mirror_publish_unavailable"
  );
}

export function parseRenewalState(raw: unknown): EnsMirrorRenewalState {
  const ren = object(raw);
  exact(ren, [
    "lastAttemptAt",
    "lastSuccessAt",
    "lastFailureAt",
    "lastErrorCode",
    "consecutiveFailures",
    "nextRetryAt",
  ]);
  insist(
    Number.isSafeInteger(ren.lastAttemptAt) &&
      (ren.lastAttemptAt as number) > 0 &&
      (ren.lastSuccessAt === null ||
        (Number.isSafeInteger(ren.lastSuccessAt) &&
          (ren.lastSuccessAt as number) > 0)) &&
      (ren.lastFailureAt === null ||
        (Number.isSafeInteger(ren.lastFailureAt) &&
          (ren.lastFailureAt as number) > 0)) &&
      (ren.lastErrorCode === null || isValidOutageCode(ren.lastErrorCode)) &&
      Number.isSafeInteger(ren.consecutiveFailures) &&
      (ren.consecutiveFailures as number) >= 0 &&
      (ren.nextRetryAt === null ||
        (Number.isSafeInteger(ren.nextRetryAt) &&
          (ren.nextRetryAt as number) > 0)),
    "web2_ens_mirror_original_changed",
    503,
  );
  return {
    lastAttemptAt: ren.lastAttemptAt as number,
    lastSuccessAt: ren.lastSuccessAt as number | null,
    lastFailureAt: ren.lastFailureAt as number | null,
    lastErrorCode: ren.lastErrorCode as EnsPublishOutageCode | null,
    consecutiveFailures: ren.consecutiveFailures as number,
    nextRetryAt: ren.nextRetryAt as number | null,
  };
}

export function computeNextRenewalRetrySeconds(
  consecutiveFailures: number,
  initialRetrySeconds = IPNS_RENEWAL_RETRY_INITIAL_SECONDS,
  maxRetrySeconds = IPNS_RENEWAL_RETRY_MAX_SECONDS,
): number {
  const step = Math.max(0, Math.min(10, consecutiveFailures - 1));
  return Math.min(maxRetrySeconds, initialRetrySeconds * 2 ** step);
}

/** Bounded periodic renewal scheduler with immediate startup catch-up and
 * clean stop/drain semantics (no hot loops, no unhandled rejections). */
export function createEnsMirrorRenewalScheduler(input: {
  runOnce: (
    options?: EnsMirrorRenewalSchedulerOptions,
  ) => Promise<EnsMirrorRenewalTickResult>;
  clock: () => number;
  defaults?: EnsMirrorRenewalSchedulerOptions;
}) {
  let stopped = false;
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<EnsMirrorRenewalTickResult> | null = null;
  let drainPromise: Promise<void> | undefined;

  function start(overrides?: EnsMirrorRenewalSchedulerOptions): void {
    if (started || stopped) return;
    started = true;
    const opts = { ...input.defaults, ...overrides };
    const checkIntervalMs =
      opts.checkIntervalMs ?? IPNS_RENEWAL_CHECK_INTERVAL_MS;
    const minDelayMs = Math.max(
      10,
      opts.minDelayMs ?? IPNS_RENEWAL_MIN_DELAY_MS,
    );

    const scheduleNext = (result?: EnsMirrorRenewalTickResult) => {
      if (stopped) return;
      let delayMs = checkIntervalMs;
      if (result && "nextCheckAt" in result && result.nextCheckAt !== undefined) {
        const untilDueMs = (result.nextCheckAt - input.clock()) * 1000;
        delayMs = Math.min(checkIntervalMs, Math.max(minDelayMs, untilDueMs));
      } else {
        delayMs = Math.max(minDelayMs, checkIntervalMs);
      }
      timer = setTimeout(runTick, delayMs);
    };

    const runTick = () => {
      timer = undefined;
      if (stopped) return;
      const run = input
        .runOnce(opts)
        .then((result) => {
          opts.onTick?.(result);
          return result;
        })
        .catch(
          (): EnsMirrorRenewalTickResult => ({
            outcome: "skipped",
            reason: "unexpected_error",
          }),
        );
      inFlight = run;
      void run.finally(() => {
        if (inFlight === run) {
          inFlight = null;
        }
        if (!stopped) {
          void run.then(scheduleNext);
        }
      });
    };

    timer = setTimeout(runTick, 0);
  }

  function stop(): Promise<void> {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    return (drainPromise ??= (async () => {
      if (inFlight) {
        await inFlight;
      }
    })());
  }

  return {
    start,
    stop,
    isStopped: () => stopped,
  };
}
