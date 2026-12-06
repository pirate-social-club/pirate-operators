import { keccak256, type Hex, type PublicClient } from "viem";
import { insist } from "../packages/community/common.ts";
import { configurationLogPages } from "../packages/community/directory-log-pages.ts";
import {
  authenticateConfigurationLog,
  type AnyDirectoryProfile,
} from "../packages/community/directory-reader.ts";
import type { ConfigurationEvidence } from "../packages/community/directory-checkpoint.ts";
import type { PostsProfile } from "../packages/community/post-chain.ts";
import type { Web2DirectoryProfile } from "../packages/community/web2-directory.ts";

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
 */
export async function authenticatedRegistrationBlock(input: {
  client: PublicClient;
  profile: Web2DirectoryProfile | AnyDirectoryProfile;
  through?: bigint;
  currentEvidence?: ConfigurationEvidence;
}): Promise<bigint> {
  const { client, profile, currentEvidence } = input;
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
  for await (const page of configurationLogPages(
    client,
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
  insist(false, "configuration_history_missing", 503);
}
