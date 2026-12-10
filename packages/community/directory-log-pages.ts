import type { PublicClient } from "viem";
import { insist } from "./common.ts";
import { directoryAbi } from "./directory-wire.ts";
import { CONFIGURATION_PAGE_SIZE } from "./directory-checkpoint.ts";
import type { AnyDirectoryProfile, ConfigurationLog } from "./directory-reader.ts";

const WINDOW_BLOCKS = 10_000n;
export const DEFAULT_LOG_CHUNK_BLOCKS = 50_000n;
export const DEFAULT_LOG_RETRY_DELAYS_MS = [250, 1000] as const;

const nonRetryableStatuses = new Set([401, 402, 403]);
const rateLimitStatuses = new Set([429]);
const timeoutStatuses = new Set([408, 504]);
const serviceCodes = new Set([4100, 4900, 4901, -32002]);
const timeoutCodes = new Set([
  "ETIMEDOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);
const transientNetworkCodes = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ERR_SOCKET_CLOSED",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
  "UND_ERR_ABORTED",
  "UND_ERR_CONNECT",
]);
const nonRetryableOperational = /quota|unauthori[sz]ed|forbidden/i;
const nonRetryableStatusMessage =
  /(?:^|\b(?:http|status(?: code)?)[ :]+)40[123]\b/im;
const rateLimitOperational = /too many requests|rate[ -]?limit/i;
const rateLimitStatusMessage =
  /(?:^|\b(?:http|status(?: code)?)[ :]+)429\b/im;
const timeoutMessage =
  /timed?\s*out|took too long to respond|\btimeout\b|etimedout/i;
const timeoutStatusMessage =
  /(?:^|\b(?:http|status(?: code)?)[ :]+)(?:408|504)\b/im;
const transientOperational =
  /service unavailable|bad gateway|internal server error|gateway error|fetch failed|socket hang up|other side closed|connection reset|connection refused|network error|\b(?:econnreset|econnrefused|econnaborted|epipe|enotfound|eai_again|ehostunreach|enetunreach|und_err_socket|und_err_closed|und_err_destroyed|und_err_aborted|und_err_connect)\b/i;
const transientStatusMessage =
  /(?:^|\b(?:http|status(?: code)?)[ :]+)5\d\d\b/im;
const resultLimits = [
  /too many (?:logs|results)|(?:more than|limit of) [\d,]+ (?:logs|results)/i,
  /(?:log response|response body|response|result set|result)(?: size)? (?:is )?too large/i,
  /(?:response(?: body)?|result) size (?:limit )?exceed|response body exceeded the size limit/i,
];
const spanLimits = [
  /block (?:range|span) (?:is )?(?:too (?:wide|large)|exceed|limited to|limit)/i,
  /(?:max(?:imum)?|allowed) block range|(?:smaller|narrower) block range/i,
  /(?:limit(?:ed)? to|at most|up to) (?:an? )?[\d,]+ (?:blocks?\b|range of blocks)/i,
];

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export type LogErrorKind =
  | "span"
  | "results"
  | "timeout"
  | "transient"
  | "rate_limit";

// RPC -32005 alone can mean request-rate, span or result limits. Match only
// explicit provider explanations. Inspect nested transport status before
// accepting any match, since viem wraps the original provider error.
export function classifyLogError(error: unknown): LogErrorKind | undefined {
  const seen = new Set<object>();
  const messages: string[] = [];
  let sawRateLimit = false;
  let sawTimeout = false;
  let sawTransient = false;
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    const { status, code, name, shortMessage, details, message, cause } =
      error as Record<string, unknown>;
    if (typeof code === "number" && serviceCodes.has(code)) return;
    if (
      [status, code].some(
        (value) => typeof value === "number" && nonRetryableStatuses.has(value),
      )
    )
      return;
    if (
      [status, code].some(
        (value) => typeof value === "number" && rateLimitStatuses.has(value),
      )
    ) {
      sawRateLimit = true;
    } else if (
      name === "TimeoutError" ||
      name === "AbortError" ||
      (typeof code === "string" && timeoutCodes.has(code)) ||
      [status, code].some(
        (value) => typeof value === "number" && timeoutStatuses.has(value),
      )
    ) {
      sawTimeout = true;
    } else if (
      (typeof code === "string" && transientNetworkCodes.has(code)) ||
      [status, code].some(
        (value) => typeof value === "number" && value >= 500 && value <= 599,
      )
    ) {
      sawTransient = true;
    }
    // The formatted viem message may contain a URL, headers or request body.
    for (const field of [name, shortMessage ?? message, details]) {
      if (typeof field === "string") messages.push(field);
    }
    error = cause;
  }
  const reason = messages.join("\n");
  if (
    nonRetryableOperational.test(reason) ||
    nonRetryableStatusMessage.test(reason)
  )
    return;
  if (
    sawRateLimit ||
    rateLimitStatusMessage.test(reason) ||
    rateLimitOperational.test(reason)
  )
    return "rate_limit";
  if (
    sawTimeout ||
    timeoutStatusMessage.test(reason) ||
    timeoutMessage.test(reason)
  )
    return "timeout";
  if (
    sawTransient ||
    transientStatusMessage.test(reason) ||
    transientOperational.test(reason)
  )
    return "transient";
  if (resultLimits.some((pattern) => pattern.test(reason))) return "results";
  if (spanLimits.some((pattern) => pattern.test(reason))) return "span";
}

export interface ChunkedLogScanOptions {
  /** Initial inclusive maximum blocks per eth_getLogs request. Default: 50_000n. */
  chunkBlocks?: bigint;
  /** Maximum retries on the same chunk after a timeout or 5xx error. Default: 2. */
  maxRetriesPerChunk?: number;
  /** Maximum adaptive halvings on repeated timeouts per chunk before failing. Default: 4. */
  maxTimeoutHalvings?: number;
  /** Backoff delays in ms between retries on the same chunk. Default: [250, 1000]. */
  retryDelaysMs?: readonly number[];
  /** Optional sleep hook for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Optional cap on collected logs; stops scanning once total logs exceed this count. */
  stopAfter?: number;
}

export async function scanChunkedLogs<T>(
  fromBlock: bigint,
  toBlock: bigint,
  fetchChunk: (fromBlock: bigint, toBlock: bigint) => Promise<readonly T[]>,
  options: ChunkedLogScanOptions = {},
): Promise<T[]> {
  const initialChunkBlocks = options.chunkBlocks ?? DEFAULT_LOG_CHUNK_BLOCKS;
  insist(initialChunkBlocks >= 1n, "invalid_log_chunk_size", 500);
  const maxRetries = options.maxRetriesPerChunk ?? 2;
  const maxTimeoutHalvings = options.maxTimeoutHalvings ?? 4;
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_LOG_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  const stopAfter = options.stopAfter;

  const collected: T[] = [];
  if (fromBlock > toBlock) return collected;

  let maxChunkBlocks = initialChunkBlocks;

  async function scanSubrange(
    rangeStart: bigint,
    rangeEnd: bigint,
  ): Promise<void> {
    let cursor = rangeStart;
    while (cursor <= rangeEnd) {
      if (stopAfter !== undefined && collected.length > stopAfter) return;
      let currentEnd =
        cursor + maxChunkBlocks - 1n < rangeEnd
          ? cursor + maxChunkBlocks - 1n
          : rangeEnd;
      let attempt = 0;
      let timeoutHalvings = 0;
      for (;;) {
        try {
          const logs = await fetchChunk(cursor, currentEnd);
          for (const log of logs) collected.push(log);
          if (stopAfter !== undefined && collected.length > stopAfter) return;
          cursor = currentEnd + 1n;
          break;
        } catch (error) {
          const kind = classifyLogError(error);
          const span = currentEnd - cursor + 1n;
          if (kind === "span") {
            if (span <= 1n) throw error;
            const nextSpan = span / 2n;
            if (nextSpan < maxChunkBlocks) maxChunkBlocks = nextSpan;
            currentEnd = cursor + nextSpan - 1n;
            attempt = 0;
            continue;
          }
          if (kind === "results") {
            if (span <= 1n) throw error;
            const mid = cursor + span / 2n - 1n;
            await scanSubrange(cursor, mid);
            if (stopAfter !== undefined && collected.length > stopAfter) return;
            await scanSubrange(mid + 1n, currentEnd);
            cursor = currentEnd + 1n;
            break;
          }
          if (kind === "timeout") {
            const retryLimit = timeoutHalvings === 0 ? maxRetries : 0;
            if (attempt < retryLimit) {
              const delay = retryDelaysMs[attempt] ?? retryDelaysMs.at(-1) ?? 0;
              attempt++;
              if (delay > 0) await sleep(delay);
              continue;
            }
            if (span > 1n && timeoutHalvings < maxTimeoutHalvings) {
              timeoutHalvings++;
              const nextSpan = span / 2n;
              if (nextSpan < maxChunkBlocks) maxChunkBlocks = nextSpan;
              currentEnd = cursor + nextSpan - 1n;
              attempt = 0;
              continue;
            }
            throw error;
          }
          if (kind === "transient" || kind === "rate_limit") {
            if (attempt < maxRetries) {
              const delay = retryDelaysMs[attempt] ?? retryDelaysMs.at(-1) ?? 0;
              attempt++;
              if (delay > 0) await sleep(delay);
              continue;
            }
            throw error;
          }
          throw error;
        }
      }
    }
  }

  await scanSubrange(fromBlock, toBlock);
  return collected;
}

export interface DirectoryLogPageOptions {
  /** Maximum retries on the same range after a timeout error. Default: 2. */
  maxTimeoutRetries?: number;
  /** Maximum adaptive halvings on repeated timeouts before failing. Default: 6. */
  maxTimeoutSplits?: number;
  /** Backoff delays in ms between timeout retries. Default: [250, 1000]. */
  retryDelaysMs?: readonly number[];
  /** Optional sleep hook for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

export async function* configurationLogPages(
  client: PublicClient,
  profile: Pick<AnyDirectoryProfile, "directory" | "communityId">,
  from: bigint,
  through: bigint,
  options: DirectoryLogPageOptions = {},
): AsyncGenerator<ConfigurationLog[]> {
  const maxTimeoutRetries = options.maxTimeoutRetries ?? 2;
  const maxTimeoutSplits = options.maxTimeoutSplits ?? 6;
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_LOG_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  let narrowedSpan: bigint | undefined;

  async function* range(
    first: bigint,
    last: bigint,
    timeoutDepth: number,
  ): AsyncGenerator<ConfigurationLog[]> {
    if (narrowedSpan !== undefined && last - first + 1n > narrowedSpan) {
      for (let start = first; start <= last; ) {
        const step = narrowedSpan;
        const end = start + step - 1n < last ? start + step - 1n : last;
        yield* range(start, end, 0);
        start = end + 1n;
      }
      return;
    }
    let logs;
    let attempt = 0;
    const retryLimit = timeoutDepth === 0 ? maxTimeoutRetries : 0;
    for (;;) {
      try {
        logs = await client.getLogs({
          address: profile.directory,
          event: directoryAbi[1],
          args: { communityId: profile.communityId },
          fromBlock: first,
          toBlock: last,
          strict: true,
        });
        if (timeoutDepth > 0) {
          const span = last - first + 1n;
          if (narrowedSpan === undefined || span < narrowedSpan) {
            narrowedSpan = span;
          }
        }
        break;
      } catch (error) {
        const kind = classifyLogError(error);
        if (kind === "timeout") {
          if (attempt < retryLimit) {
            const delay = retryDelaysMs[attempt] ?? retryDelaysMs.at(-1) ?? 0;
            attempt++;
            if (delay > 0) await sleep(delay);
            continue;
          }
          if (first < last && timeoutDepth < maxTimeoutSplits) {
            const mid = (first + last) / 2n;
            yield* range(first, mid, timeoutDepth + 1);
            yield* range(mid + 1n, last, timeoutDepth + 1);
            return;
          }
          throw error;
        }
        if ((kind !== "span" && kind !== "results") || first === last)
          throw error;
        if (last - first >= WINDOW_BLOCKS) {
          for (let start = first; start <= last; start += WINDOW_BLOCKS) {
            const end = start + WINDOW_BLOCKS - 1n;
            yield* range(start, end < last ? end : last, timeoutDepth);
          }
          return;
        }
        if (kind !== "results") throw error;
        break;
      }
    }
    if (!logs || (logs.length > 64 && first < last)) {
      const mid = (first + last) / 2n;
      yield* range(first, mid, 0);
      yield* range(mid + 1n, last, 0);
      return;
    }
    for (const log of logs)
      insist(log.removed !== true, "removed_configuration_event", 503);
    logs.sort((a, b) =>
      a.blockNumber === b.blockNumber
        ? a.logIndex - b.logIndex
        : a.blockNumber < b.blockNumber
          ? -1
          : 1,
    );
    for (let offset = 0; offset < logs.length; offset += CONFIGURATION_PAGE_SIZE)
      yield logs.slice(offset, offset + CONFIGURATION_PAGE_SIZE);
  }
  if (from <= through) yield* range(from, through, 0);
}
