import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type Hex,
} from "viem";
import { CommunityError, insist } from "../../../packages/community/common.ts";
import {
  assertFreshBlock,
  setupView,
  safeView,
  type HostedPolicy,
} from "../../../packages/community/hosted-enrollment.ts";
import { address } from "../../../packages/community/manifest-core.ts";
import { danceVerdictsAbi } from "../../../packages/dance-chain/v2/abi.ts";
import { learningResultsV5Abi } from "../../../packages/protocol/generated/learning-results-v5.ts";
import { web2PrivatePracticeRevisionBinding } from "../../../deploy/linux/web2-private-practice-release.ts";
import type { Web2ActivationHostPort } from "./web2-activation-setup.ts";

function unavailable(code: string, cause: unknown) {
  const error = new CommunityError(code, 503);
  error.cause = cause;
  return error;
}

/** The contract itself refused the getter or returned nothing. viem also calls
 * an internal RPC fault a revert, so require the revert's own data or text. */
function getterRefused(error: unknown) {
  const cause =
    error instanceof BaseError
      ? error.walk(
          (item) =>
            item instanceof ContractFunctionRevertedError ||
            item instanceof ContractFunctionZeroDataError,
        )
      : null;
  if (cause instanceof ContractFunctionZeroDataError) return true;
  return (
    cause instanceof ContractFunctionRevertedError &&
    (/^0x[0-9a-f]{8}/i.test(String(cause.raw ?? "")) ||
      /execution reverted/i.test(cause.reason ?? ""))
  );
}

/** A refused getter reads as an empty value, which matches no community. */
const getter = (read: Promise<unknown>) =>
  read.then(
    (value) => String(value).toLowerCase(),
    (error: unknown) => {
      if (getterRefused(error)) return "";
      throw error;
    },
  );

interface CommunityGate {
  policy: HostedPolicy;
  activation: Pick<Web2ActivationHostPort, "template" | "chain" | "firstActivation"> | undefined;
  communityId: Hex | undefined;
}

/** Refuse a Learning and Dance pair that does not belong to this community.
 * The signed host policy fixes both contracts, so this can run before the owner
 * connects a wallet. activation-prepare repeats it after registration. */
export async function requireWeb2ActivationCommunity(input: CommunityGate): Promise<void> {
  const { activation, policy } = input;
  if (!activation?.template.dance) return;
  const first = await activation.firstActivation?.();
  try {
    await verifyPair(input, first ? setupView : safeView);
  } catch (error) {
    // A settled host cannot authorize with the tip. If safe is still before
    // the deployment, verify the newer pair only to explain the wait.
    if (first || !(error instanceof CommunityError) ||
        !["hosted_directory_code_changed", "web2_activation_contracts_not_deployed"].includes(error.code))
      throw error;
    const safe = await activation.chain.client.getBlock({ blockTag: "safe" });
    if (typeof safe.number !== "bigint" ||
        (error.code === "hosted_directory_code_changed" && safe.number >= policy.deployment.deploymentBlock))
      throw error;
    await verifyPair(input, setupView);
    throw new CommunityError("web2_activation_safe_block_pending", 503);
  }
}

async function verifyPair(input: CommunityGate, read: typeof safeView) {
  const { policy, activation, communityId } = input;
  if (!activation?.template.dance) return;
  insist(communityId, "web2_activation_community_unknown", 409);
  const learningRecords = address(
    web2PrivatePracticeRevisionBinding(activation.template).learningContract,
  );
  const danceVerdicts = address(
    activation.template.dance.source.domain.verifier.toLowerCase(),
  );
  const { client, now } = activation.chain;
  const expected = communityId.toLowerCase();
  const clock = () => Number(now());
  let learningCommunity: string, danceCommunity: string, danceLearning: string;
  try {
    // Checks the chain ID, the current block's age and the Directory code.
    const safe = await read(client, policy, clock);
    const blockNumber = safe.number;
    const codes = await Promise.all([
      client.getCode({ address: learningRecords, blockNumber }),
      client.getCode({ address: danceVerdicts, blockNumber }),
    ]);
    insist(
      codes.every((code) => code && code !== "0x"),
      "web2_activation_contracts_not_deployed",
      409,
    );
    [learningCommunity, danceCommunity, danceLearning] = await Promise.all([
      getter(
        client.readContract({
          address: learningRecords,
          abi: learningResultsV5Abi,
          functionName: "communityId",
          blockNumber,
        }),
      ),
      getter(
        client.readContract({
          address: danceVerdicts,
          abi: danceVerdictsAbi,
          functionName: "communityId",
          blockNumber,
        }),
      ),
      getter(
        client.readContract({
          address: danceVerdicts,
          abi: danceVerdictsAbi,
          functionName: "learningRecords",
          blockNumber,
        }),
      ),
    ]);
    insist(
      (await client.getBlock({ blockNumber })).hash === safe.hash,
      "hosted_chain_reorganized",
      503,
    );
    assertFreshBlock(safe, policy, clock());
  } catch (cause) {
    if (cause instanceof CommunityError) {
      if (cause.code === "hosted_safe_view_unavailable")
        throw unavailable("web2_safe_block_stale", { reason: "safe_block_stale" });
      // A wrong chain, changed Directory code or missing contract will not
      // clear by waiting, so it keeps its own name.
      if (cause.code !== "hosted_chain_reorganized") throw cause;
    }
    throw unavailable("web2_activation_community_check_unavailable", cause);
  }
  insist(
    learningCommunity === expected,
    "web2_activation_learning_community_mismatch",
    409,
  );
  insist(
    danceCommunity === expected,
    "web2_activation_dance_community_mismatch",
    409,
  );
  insist(
    danceLearning === learningRecords,
    "web2_activation_dance_learning_mismatch",
    409,
  );
}
