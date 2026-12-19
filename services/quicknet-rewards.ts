import type { Address } from "viem";
import { CommunityError, insist } from "../packages/community/common.ts";
import type { RewardChain, RewardSources } from "../packages/rewards/contracts.ts";
import { groupAnchors } from "../packages/rewards/group-anchors.ts";
import { quicknetReader } from "../packages/rewards/quicknet.ts";
import type { PublicReadPorts } from "./community-public.ts";
import { quicknetKaraokeClosure, type Web2SongRewardSourcesBaseInput } from "./web2-song-rewards.ts";
import { relaySignature } from "./quicknet-relay.ts";

type Input = Pick<Web2SongRewardSourcesBaseInput, "config" | "db" | "profile"> & {
  operatorAddress: Address;
  signatureChainId: number;
  reads: PublicReadPorts;
};
export type QuicknetKaraokeReader = (input: Input) => Parameters<typeof quicknetKaraokeClosure>[1];

export function quicknetRewards(
  input: Input & { recheckAuthority(): Promise<void> },
  chain: RewardChain, reader?: QuicknetKaraokeReader, request?: typeof fetch,
): RewardSources {
  insist(reader, "reward_karaoke_cutoff_unavailable", 503);
  const cutoff = reader(input);
  insist(typeof cutoff?.safe === "function" && typeof cutoff.numbered === "function" &&
    typeof cutoff.publishedAt === "function", "reward_karaoke_cutoff_unavailable", 503);
  const profile = input.profile;
  const closure = quicknetKaraokeClosure(input, cutoff);
  const refused = async (): Promise<never> => {
    throw new CommunityError("reward_quicknet_provider_refused", 503);
  };
  return {
    mode: "quicknet-6343",
    resultSources: { accepted: [profile.resultSourceHash], current: profile.resultSourceHash },
    closure: {
      ...closure,
      async verify(offer, evidence) {
        await closure.verify(offer, evidence);
        // Recovery and cutoff reads can outlive the initial publisher or actor.
        await input.recheckAuthority();
      },
    },
    quicknet: {
      chain, ...groupAnchors(profile, request),
      verifyRound: quicknetReader(profile, relaySignature(request), request),
    },
    purchase: refused, winnings: refused, qualifiers: refused,
  };
}
