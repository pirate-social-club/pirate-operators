// Which Study policy a Rewards source pays. A source keeps only the policy's
// digest, which is also the hash of the public file that states it, so the
// policy is proved by rebuilding it and never taken from the digest alone.
import type { Hex } from "viem";
import { insist } from "../packages/community/common.ts";
import { fetchPublicIpfs } from "../packages/community/ipfs.ts";
import { digest } from "../packages/protocol/index.ts";
import { resultManifestUri } from "../packages/records/result-manifest.ts";
import {
  studyQualificationPolicy,
  type StudyQualificationPolicy,
} from "../packages/records/study-qualification.ts";
import {
  studyQualificationPolicyV5,
  type StudyQualificationPolicyV5,
} from "../packages/study/qualification-v5.ts";
import type { PublicReadPorts } from "./community-public.ts";

export type RewardStudyPolicy =
  | StudyQualificationPolicy
  | StudyQualificationPolicyV5;
interface StudySource {
  grader: string;
  studyPolicy: string;
}
const MAX_POLICY_BYTES = 64 * 1024;

/** The one known policy for these graders that has the source's digest. Each
 * one names the only scoring it accepts, so a digest settles both. */
const policyOf = (source: StudySource, graders: readonly string[]) =>
  [studyQualificationPolicy(graders), studyQualificationPolicyV5(graders)].find(
    (policy) => digest(policy) === source.studyPolicy,
  );
const gradersIn = (bytes: Uint8Array): string[] => {
  try {
    const { graders } = JSON.parse(new TextDecoder().decode(bytes)) as {
      graders?: unknown;
    };
    return Array.isArray(graders) ? graders.map(String) : [];
  } catch {
    return [];
  }
};

/** A policy for the source's grader alone needs no reading. Any other is read
 * from its public file. One that cannot be read or is not a known policy stops
 * the payout, because nothing says which scoring it would accept. */
export async function rewardStudyPolicy(
  source: StudySource,
  reads: Pick<PublicReadPorts, "transport" | "contentCache">,
): Promise<RewardStudyPolicy> {
  const alone = policyOf(source, [source.grader]);
  if (alone) return alone;
  const hash = source.studyPolicy as Hex;
  const { bytes } = await fetchPublicIpfs(
    resultManifestUri(hash),
    hash,
    MAX_POLICY_BYTES,
    reads.transport,
    reads.contentCache,
  );
  const policy = policyOf(source, gradersIn(bytes));
  insist(
    policy && policy.graders.includes(source.grader),
    "reward_study_policy_invalid",
    503,
  );
  return policy;
}
