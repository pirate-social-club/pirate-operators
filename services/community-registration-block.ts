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

const PROVENANCE_ERROR_CODES = new Set([
  "directory_code_changed",
  "configuration_history_conflict",
  "directory_cache_provenance_changed",
  "directory_cache_event_changed",
  "wrong_application_chain",
  "wrong_directory_profile",
  "shared_binding_changed",
  "invalid_directory_configuration",
]);

class RegistrationScanBudgetExceeded extends Error {}

export function isRegistrationProvenanceError(error: unknown): boolean {
  return error instanceof CommunityError && PROVENANCE_ERROR_CODES.has(error.code);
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
