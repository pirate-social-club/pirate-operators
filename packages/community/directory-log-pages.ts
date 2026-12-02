import type { PublicClient } from "viem";
import { insist } from "./common.ts";
import { directoryAbi } from "./directory-wire.ts";
import { CONFIGURATION_PAGE_SIZE } from "./directory-checkpoint.ts";
import type { AnyDirectoryProfile, ConfigurationLog } from "./directory-reader.ts";

const WINDOW_BLOCKS = 10_000n;
const serviceStatuses = new Set([401, 402, 403, 408, 429]);
const serviceCodes = new Set([4100, 4900, 4901, -32002]);
const operationalFailure = /timed?\s*out|too many requests|rate[ -]?limit|quota|unauthori[sz]ed|forbidden|service unavailable|bad gateway/i;
const serviceStatusMessage = /(?:^|\b(?:http|status(?: code)?)[ :]+)(?:40[1238]|429|5\d\d)\b/im;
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

// RPC -32005 alone can mean request-rate, span or result limits. Match only
// explicit provider explanations. Inspect nested transport status before
// accepting any match, since viem wraps the original provider error.
function logLimit(error: unknown): "span" | "results" | undefined {
  const seen = new Set<object>();
  const messages: string[] = [];
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    const { status, code, name, shortMessage, details, message, cause } = error as Record<string, unknown>;
    if (typeof code === "number" && serviceCodes.has(code)) return;
    if ([status, code].some(value => typeof value === "number" &&
      (serviceStatuses.has(value) || (value >= 500 && value <= 599)))) return;
    // The formatted viem message may contain a URL, headers or request body.
    for (const field of [name, shortMessage ?? message, details]) {
      if (typeof field === "string") messages.push(field);
    }
    error = cause;
  }
  const reason = messages.join("\n");
  if (operationalFailure.test(reason) || serviceStatusMessage.test(reason)) return;
  if (resultLimits.some(pattern => pattern.test(reason))) return "results";
  if (spanLimits.some(pattern => pattern.test(reason))) return "span";
}

export async function* configurationLogPages(client: PublicClient, profile: Pick<AnyDirectoryProfile, "directory" | "communityId">,
  from: bigint, through: bigint): AsyncGenerator<ConfigurationLog[]> {
  async function* range(first: bigint, last: bigint): AsyncGenerator<ConfigurationLog[]> {
    let logs;
    try {
      logs = await client.getLogs({ address: profile.directory, event: directoryAbi[1],
        args: { communityId: profile.communityId }, fromBlock: first, toBlock: last, strict: true });
    } catch (error) {
      const limit = logLimit(error);
      if (!limit || first === last) throw error;
      if (last - first >= WINDOW_BLOCKS) {
        for (let start = first; start <= last; start += WINDOW_BLOCKS) {
          const end = start + WINDOW_BLOCKS - 1n;
          yield* range(start, end < last ? end : last);
        }
        return;
      }
      if (limit !== "results") throw error;
    }
    if (!logs || (logs.length > 64 && first < last)) {
      const mid = (first + last) / 2n;
      yield* range(first, mid);
      yield* range(mid + 1n, last);
      return;
    }
    for (const log of logs) insist(log.removed !== true, "removed_configuration_event", 503);
    logs.sort((a, b) => a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1);
    for (let offset = 0; offset < logs.length; offset += CONFIGURATION_PAGE_SIZE)
      yield logs.slice(offset, offset + CONFIGURATION_PAGE_SIZE);
  }
  if (from <= through) yield* range(from, through);
}
