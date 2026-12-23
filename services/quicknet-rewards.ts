import type { Address } from "viem";
import { CommunityError, insist } from "../packages/community/common.ts";
import type { RewardChain, RewardSources } from "../packages/rewards/contracts.ts";
import { drawingAuthority, drawingSender, drawingSigner } from "../packages/rewards/drawing-sender.ts";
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
const refused = async (): Promise<never> => {
  throw new CommunityError("reward_quicknet_provider_refused", 503);
};
export type QuicknetKaraokeReader = (input: Input) => Parameters<typeof quicknetKaraokeClosure>[1];

export function quicknetRewards(
  input: Input & {
    recheckAuthority(): Promise<void>;
    /** Read once per signature. Only a profile with a drawing wallet uses it. */
    drawingKey?(): string | undefined;
    now?: () => number;
  },
  chain: RewardChain, reader?: QuicknetKaraokeReader, request?: typeof fetch,
): RewardSources {
  insist(reader, "reward_karaoke_cutoff_unavailable", 503);
  const cutoff = reader(input);
  insist(typeof cutoff?.safe === "function" && typeof cutoff.numbered === "function" &&
    typeof cutoff.publishedAt === "function", "reward_karaoke_cutoff_unavailable", 503);
  const profile = input.profile;
  const closure = quicknetKaraokeClosure(input, cutoff);
  // Without a key every read, claim and settlement still works. Only prepare refuses.
  const sender = profile.drawingWallet === undefined ? undefined : drawingSender(profile, {
    authorize: drawingAuthority(input.db, profile),
    sign: drawingSigner(profile.drawingWallet, () => input.drawingKey?.()),
    now: input.now,
  }, request);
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
      ...(sender ? { drawingSender: sender } : {}),
      verifyRound: quicknetReader(profile, relaySignature(request), request),
    },
    purchase: refused, winnings: refused, qualifiers: refused,
  };
}

/** Checks a settled drawing again before its accepted claims are paid: the
 * closing, the seal and the draw. It refuses to open or close one.
 * `input.config` names the publisher that closed the drawing. */
export function settledQuicknetRewards(
  input: Input, chain: RewardChain, reader: QuicknetKaraokeReader, request?: typeof fetch,
): RewardSources {
  const closure = quicknetKaraokeClosure(input, reader(input));
  return {
    mode: "quicknet-6343",
    closure: { requires: closure.requires, verify: closure.verify, scan: refused },
    quicknet: {
      chain, admit: refused, nextNonce: refused,
      verifySeal: groupAnchors(input.profile, request).verifySeal,
      verifyRound: quicknetReader(input.profile, relaySignature(request), request),
    },
    purchase: refused, winnings: refused, qualifiers: refused,
  };
}
