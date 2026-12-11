import type { Hex } from "viem";
import { digest } from "../protocol/index.ts";
import {
  studyFirstPassScore,
  STUDY_SCORING_POLICY_HASH,
} from "../protocol/learning-results-v3.ts";
import type { StudyGraderActivation } from "../study/grader-revision.ts";
import {
  qualifiesStudyResultV5,
  type StudyQualificationPolicyV5,
} from "../study/qualification-v5.ts";
import type { PublicResultV3 } from "./results-v3.ts";

export const studyQualificationPolicy = (graders: readonly string[]) =>
  ({
    schema: "pirate.study-qualification/1",
    activity: 2,
    graders: graders.map((x) => x.toLowerCase()),
    scoringPolicy: STUDY_SCORING_POLICY_HASH,
    terminalStatuses: [1],
    requireAllFirstPass: true,
    minCorrectNumerator: 7,
    minCorrectDenominator: 10,
  }) as const;
export type StudyQualificationPolicy = ReturnType<
  typeof studyQualificationPolicy
>;

/** This is qualification evidence, not ticket purchase or payout authorization.
 * Each policy names the one scoring its results must carry: the first is v4's
 * and the second v5's, which counts only from its reviewed activation. */
export function qualifiesStudyResult(
  evidence: PublicResultV3,
  policies: ReadonlyMap<
    Hex,
    StudyQualificationPolicy | StudyQualificationPolicyV5
  >,
  evaluationPeriod: bigint,
  v5Activation?: StudyGraderActivation,
): boolean {
  const { result: r, assessment } = evidence,
    policy = policies.get(r.qualificationPolicy);
  if (policy?.schema === "pirate.study-qualification/2")
    return (
      v5Activation !== undefined &&
      qualifiesStudyResultV5(
        evidence,
        new Map([[r.qualificationPolicy, policy]]),
        evaluationPeriod,
        v5Activation,
      )
    );
  if (
    !evidence.verified ||
    assessment?.activity !== 2 ||
    r.activity !== 2 ||
    r.status !== 1 ||
    evidence.period < 0n ||
    evidence.period > evaluationPeriod ||
    !policy ||
    digest(policy) !== r.qualificationPolicy ||
    policy.activity !== 2 ||
    policy.schema !== "pirate.study-qualification/1" ||
    policy.scoringPolicy !== STUDY_SCORING_POLICY_HASH ||
    r.scoringPolicy !== policy.scoringPolicy ||
    !policy.graders.some((x) => x.toLowerCase() === r.grader.toLowerCase()) ||
    policy.terminalStatuses.length !== 1 ||
    policy.terminalStatuses[0] !== 1 ||
    policy.requireAllFirstPass !== true ||
    policy.minCorrectNumerator !== 7 ||
    policy.minCorrectDenominator !== 10
  )
    return false;
  return studyFirstPassScore(assessment.outcomes).qualifies;
}
