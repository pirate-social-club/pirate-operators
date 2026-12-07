import { keccak256, type Hex, type PublicClient } from "viem";
import { CommunityError, insist } from "../packages/community/common.ts";
import { configurationLogPages } from "../packages/community/directory-log-pages.ts";
import {
  authenticateConfigurationLog,
  type AnyDirectoryProfile,
} from "../packages/community/directory-reader.ts";
import type { ConfigurationEvidence } from "../packages/community/directory-checkpoint.ts";
import type { PostsProfile } from "../packages/community/post-chain.ts";
import type { Web2DirectoryProfile } from "../packages/community/web2-directory.ts";

const AVAILABILITY_HTTP_STATUSES = new Set([
  408, 429, 500, 502, 503, 504, 520, 522, 524,
]);
const AVAILABILITY_RPC_CODES = new Set([-32005, -32002, -32603, 4900, 4901]);
const AVAILABILITY_ERROR_NAMES = new Set([
  "TimeoutError",
  "WebSocketRequestError",
  "LimitExceededRpcError",
  "ResourceUnavailableRpcError",
  "InternalRpcError",
  "AbortError",
]);
const AVAILABILITY_NODE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);
const AVAILABILITY_OR_BUDGET_MESSAGE =
  /(?:^|[^a-z])(?:timed?\s*out|timeout|too many requests|rate[ -]?limit|quota|service unavailable|bad gateway|gateway timeout|temporarily unavailable|rpc unavailable|network error|connection refused|connection reset|socket hang up|econnrefused|econnreset|etimedout|too many (?:logs|results)|block (?:range|span) (?:is )?(?:too (?:wide|large)|exceed|limited)|response(?: body)?(?: size)? (?:is )?too large|size limit exceeded)(?:$|[^a-z])/i;

class RegistrationScanBudgetExceeded extends Error {}

/**
 * Strict positive allowlist for falling back from registration-block anchoring
 * to the unclamped Posts deployment block. Every CommunityError (including
 * `removed_configuration_event`, `configuration_history_missing`,
 * `directory_code_changed`, `configuration_history_conflict`,
 * `directory_cache_provenance_changed`, `directory_cache_event_changed`, and
 * `directory_not_confirmed`), every explicit non-transient HTTP status (such as
 * 400, 401, 403, 404 anywhere in the cause chain), and every unclassified error
 * fails closed. Only positively identified scan-budget or transient RPC/transport
 * availability failures may fall back to the old scan.
 */
export function isRegistrationAnchorFallbackAllowed(error: unknown): boolean {
  if (error instanceof RegistrationScanBudgetExceeded) return true;
  const seen = new Set<object>();
  let current: unknown = error;
  let matchedAvailability = false;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (current instanceof CommunityError) return false;
    const record = current as Record<string, unknown>;
    if (typeof record.status === "number") {
      const transientStatus =
        AVAILABILITY_HTTP_STATUSES.has(record.status) ||
        (record.status >= 500 && record.status <= 599);
      if (!transientStatus) return false;
      matchedAvailability = true;
    }
    if (
      typeof record.name === "string" &&
      AVAILABILITY_ERROR_NAMES.has(record.name)
    ) {
      matchedAvailability = true;
    }
    if (
      typeof record.code === "number" &&
      AVAILABILITY_RPC_CODES.has(record.code)
    ) {
      matchedAvailability = true;
    }
    if (
      typeof record.code === "string" &&
      AVAILABILITY_NODE_CODES.has(record.code)
    ) {
      matchedAvailability = true;
    }
    for (const field of [record.shortMessage, record.details, record.message]) {
      if (
        typeof field === "string" &&
        AVAILABILITY_OR_BUDGET_MESSAGE.test(field)
      ) {
        matchedAvailability = true;
      }
    }
    current = record.cause;
  }
  return matchedAvailability;
}

/**
 * Clamp an empty public-post index start block to the community's authenticated
 * registration block whenever it is later than the Posts contract deployment.
 * CommunityPostsV1.publishRevision requires a registered community in the
 * directory, so no valid post for this communityId can exist earlier.
 */
export function postsIndexProfile(
  profile: PostsProfile,
  registrationBlock?: bigint,
): PostsProfile {
  if (
    registrationBlock === undefined ||
    registrationBlock <= profile.deploymentBlock
  ) {
    return profile;
  }
  return {
    ...profile,
    deploymentBlock: registrationBlock,
  };
}

/**
 * Resolve the authenticated chain block at which configuration revision 1 was
 * registered for this community. When revision 1 is already the current
 * authenticated configuration evidence, returns its block with zero extra RPCs.
 * On the fallback log-scan path, stops after `maxPages` (default 8, matching
 * `syncPublicPosts`) and returns `undefined` so callers fall back to the
 * unclamped profile instead of scanning unbounded history in one request.
 */
export async function authenticatedRegistrationBlock(input: {
  client: PublicClient;
  profile: Web2DirectoryProfile | AnyDirectoryProfile;
  through?: bigint;
  currentEvidence?: ConfigurationEvidence;
  maxPages?: number;
}): Promise<bigint | undefined> {
  const { client, profile, currentEvidence, maxPages = 8 } = input;
  if (
    currentEvidence &&
    currentEvidence.log.args.communityId === profile.communityId &&
    currentEvidence.log.args.revision === 1n
  ) {
    insist(
      currentEvidence.log.blockNumber >= profile.deploymentBlock,
      "configuration_history_conflict",
      503,
    );
    return currentEvidence.log.blockNumber;
  }
  const through =
    input.through ??
    (() => {
      return client.getBlockNumber({ cacheTime: 0 }).then((head) => {
        insist(head > profile.deploymentBlock, "directory_not_confirmed", 503);
        return head - 1n;
      });
    })();
  const upper = await through;
  insist(upper >= profile.deploymentBlock, "directory_not_confirmed", 503);
  let completedPages = 0;
  let totalCalls = 0;
  const maxTotalCalls = Math.max(maxPages * 4, maxPages + 1);
  const boundedClient = new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "getLogs") {
        return async (params: Parameters<PublicClient["getLogs"]>[0]) => {
          if (completedPages >= maxPages || totalCalls >= maxTotalCalls) {
            throw new RegistrationScanBudgetExceeded();
          }
          totalCalls++;
          const logs = await target.getLogs(params);
          completedPages++;
          return logs;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  try {
    for await (const page of configurationLogPages(
      boundedClient,
      profile,
      profile.deploymentBlock,
      upper,
    )) {
      for (const log of page) {
        if (
          log.args.communityId !== profile.communityId ||
          log.args.revision !== 1n
        ) {
          continue;
        }
        insist(
          log.blockNumber >= profile.deploymentBlock && log.blockNumber <= upper,
          "configuration_history_conflict",
          503,
        );
        const [, historicalCode] = await Promise.all([
          authenticateConfigurationLog(client, profile, log),
          client.getCode({
            address: profile.directory,
            blockNumber: log.blockNumber,
          }),
        ]);
        insist(
          historicalCode &&
            (keccak256(historicalCode) as Hex) === profile.directoryCodeHash,
          "directory_code_changed",
          503,
        );
        return log.blockNumber;
      }
    }
  } catch (error) {
    if (error instanceof RegistrationScanBudgetExceeded) {
      return undefined;
    }
    throw error;
  }
  insist(false, "configuration_history_missing", 503);
}
