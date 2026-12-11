import test from "node:test";
import assert from "node:assert/strict";
import { digest } from "../packages/protocol/index.ts";
import {
  unpackStudyOutcomes,
  resultPeriod,
} from "../packages/protocol/learning-results-v3.ts";
import {
  completedStudyBundle,
  terminalStudyFacts,
} from "../packages/study/result-adapter.ts";
import { studyFactsBundle } from "../packages/study/terminal-facts.ts";
import {
  studyQualificationPolicyV5,
  qualifiesStudyResultV5,
} from "../packages/study/qualification-v5.ts";
import {
  qualifiesStudyResult,
  studyQualificationPolicy,
} from "../packages/records/study-qualification.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  qualifiesRewardResult,
  type RewardResultSource,
} from "../services/reward-sources.ts";
import type { RewardOfferInput } from "../packages/rewards/contracts.ts";
import { studyResultFixture } from "./study-result-fixture.ts";
import type { PublicResultV3 } from "../packages/records/results-v3.ts";
import {
  reviewStudyGraderActivation,
  STUDY_SCORING_POLICY_V5_HASH,
  type StudyGraderActivation,
} from "../packages/study/grader-revision.ts";

test("v5 terminal facts bind a new scoring policy while historical bundle bytes remain frozen", () => {
  const f = studyResultFixture();
  const before = structuredClone(f.bundle);
  const input = structuredClone(f.input);
  input.state.graderRevision = "script_aware_token_phonetic_v5";
  const next = completedStudyBundle(input);
  assert.equal(next.result.scoringPolicy, STUDY_SCORING_POLICY_V5_HASH);
  assert.notEqual(next.result.scoringPolicy, before.result.scoringPolicy);
  assert.deepEqual(completedStudyBundle(f.input), before);
  const terminal = terminalStudyFacts(input);
  assert.equal(terminal.schema, "pirate.study-terminal-facts/2");
  const { state, ...binding } = input;
  assert.throws(
    () =>
      studyFactsBundle({
        ...binding,
        terminal: { ...terminal, schema: "pirate.study-terminal-facts/1" },
      }),
    /invalid_study_terminal_facts/,
  );
});

test("v5 qualification is prospective and rejects old grading, wrong period, incomplete and unverified results", () => {
  const f = studyResultFixture();
  f.input.state.graderRevision = "script_aware_token_phonetic_v5";
  const { result, outcomes } = completedStudyBundle(f.input);
  const policy = studyQualificationPolicyV5([result.grader]);
  result.qualificationPolicy = digest(policy);
  const evidence: PublicResultV3 = {
    result,
    commitment: digest("fixture"),
    period: resultPeriod(result.completedAt),
    verified: true,
    problems: [],
    assessment: {
      activity: 2,
      outcomes: unpackStudyOutcomes(outcomes, result.linesTotal),
    },
  };
  const period = evidence.period;
  const activation = {
    schema: "pirate.study-grader-activation/1" as const,
    revision: "script_aware_token_phonetic_v5" as const,
    epochStartS: 1793552400,
    periodSeconds: 86400,
    effectivePeriod: Number(period),
    effectiveAtMs: (1793552400 + Number(period) * 86400) * 1000,
  };
  const policies = new Map([[digest(policy), policy]]);
  assert.equal(
    qualifiesStudyResultV5(evidence, policies, period, activation),
    true,
  );
  assert.throws(
    () => reviewStudyGraderActivation(activation, activation.effectiveAtMs),
    /not_prospective/,
  );
  for (const altered of [
    { ...evidence, verified: false },
    { ...evidence, period: period - 1n },
    {
      ...evidence,
      result: {
        ...result,
        startedAt: BigInt(activation.effectiveAtMs / 1000) - 1n,
      },
    },
    {
      ...evidence,
      result: { ...result, scoringPolicy: f.bundle.result.scoringPolicy },
    },
    { ...evidence, result: { ...result, status: 2 as const } },
    {
      ...evidence,
      assessment: {
        activity: 2 as const,
        outcomes: unpackStudyOutcomes(outcomes, result.linesTotal).map(
          (line, i) =>
            i === 0 ? { ...line, status: "unmeasured" as const } : line,
        ),
      },
    },
  ])
    assert.equal(
      qualifiesStudyResultV5(altered, policies, period, activation),
      false,
    );
});

test("a result qualifies under its own grader's policy, and v5's only once it has begun", () => {
  const graded = (revision?: "script_aware_token_phonetic_v5") => {
    const f = studyResultFixture();
    if (revision) f.input.state.graderRevision = revision;
    const { result, outcomes } = completedStudyBundle(f.input);
    const policy = revision
      ? studyQualificationPolicyV5([result.grader])
      : studyQualificationPolicy([result.grader]);
    result.qualificationPolicy = digest(policy);
    const evidence: PublicResultV3 = {
      result,
      commitment: digest("fixture"),
      period: resultPeriod(result.completedAt),
      verified: true,
      problems: [],
      assessment: {
        activity: 2,
        outcomes: unpackStudyOutcomes(outcomes, result.linesTotal),
      },
    };
    return { evidence, policy };
  };
  const v4 = graded(),
    v5 = graded("script_aware_token_phonetic_v5");
  assert.notEqual(
    v4.evidence.result.scoringPolicy,
    v5.evidence.result.scoringPolicy,
  );
  const policies = new Map(
    [v4.policy, v5.policy].map((policy) => [digest(policy), policy]),
  );
  const { period } = v5.evidence;
  const begins = (effectivePeriod: number) => ({
    schema: "pirate.study-grader-activation/1" as const,
    revision: "script_aware_token_phonetic_v5" as const,
    epochStartS: 1793552400,
    periodSeconds: 86400,
    effectivePeriod,
    effectiveAtMs: (1793552400 + effectivePeriod * 86400) * 1000,
  });
  const begun = begins(Number(period));
  for (const [name, { evidence, policy }, other] of [
    ["v4", v4, v5],
    ["v5", v5, v4],
  ] as const) {
    const { result } = evidence,
      completed = Number(result.completedAt) * 1000;
    const offer = {
      songKey: songKeyOf({
        ...result.song,
        chainId: Number(result.song.chainId),
      }),
      opensAt: completed,
      cutoffAt: completed + 1,
    } as RewardOfferInput;
    const source = {
      grader: result.grader.toLowerCase(),
      studyPolicy: result.qualificationPolicy,
      karaokePolicy: digest("karaoke"),
    } as RewardResultSource;
    const onChain = (
      e: PublicResultV3,
      activation: StudyGraderActivation | undefined = begun,
    ) => qualifiesStudyResult(e, policies, e.period, activation);
    const rewarded = (
      e: PublicResultV3,
      activation: StudyGraderActivation | undefined = begun,
      from = source,
      named = policy,
    ) =>
      qualifiesRewardResult(e, offer, from, {
        policy: named,
        v5Activation: activation,
      });
    assert.equal(onChain(evidence), true, name);
    assert.equal(rewarded(evidence), true, name);

    const changed = (change: Partial<typeof result>) => ({
      ...evidence,
      result: { ...result, ...change },
    });
    const refused: [string, PublicResultV3][] = [
      ["unproved", { ...evidence, verified: false }],
      ["another scoring", changed({ scoringPolicy: digest("easier scoring") })],
      ["another signer", changed({ grader: `0x${"99".repeat(20)}` })],
      ["not completed", changed({ status: 2 })],
      [
        "too few correct",
        {
          ...evidence,
          assessment: {
            activity: 2,
            outcomes: (
              evidence.assessment as { outcomes: { status: string }[] }
            ).outcomes.map((line) => ({ ...line, status: "incorrect" })),
          } as PublicResultV3["assessment"],
        },
      ],
    ];
    for (const [label, e] of refused) {
      assert.equal(onChain(e), false, `${name} ${label}`);
      assert.equal(rewarded(e), false, `${name} ${label}`);
    }
    // One grader's result does not qualify under the other's policy.
    const { qualificationPolicy, scoringPolicy } = other.evidence.result;
    assert.equal(onChain(changed({ qualificationPolicy })), false, name);
    assert.equal(onChain(changed({ scoringPolicy })), false, name);
    assert.equal(rewarded(changed({ scoringPolicy })), false, name);
    assert.equal(
      rewarded(
        changed({ qualificationPolicy }),
        begun,
        { ...source, studyPolicy: qualificationPolicy },
        other.policy,
      ),
      false,
      name,
    );
    // A source never pays under a policy that is not the one it names.
    assert.equal(rewarded(evidence, begun, source, other.policy), false, name);
    assert.equal(qualifiesRewardResult(evidence, offer, source), false, name);
    // V4 counts whether or not v5 has begun. V5 counts only where it was
    // announced, from then on, and in the period its lesson finished.
    const unannounced = [
      qualifiesStudyResult(evidence, policies, period),
      qualifiesRewardResult(evidence, offer, source, { policy }),
      onChain(evidence, begins(Number(period) + 1)),
      rewarded(evidence, begins(Number(period) + 1)),
    ];
    assert.deepEqual(unannounced, Array(4).fill(name === "v4"), name);
    if (name === "v5")
      for (const e of [
        { ...evidence, period: period - 1n },
        { ...evidence, period: period + 1n },
        changed({ startedAt: BigInt(begun.effectiveAtMs / 1000) - 1n }),
        changed({ startedAt: result.completedAt + 1n }),
      ]) {
        assert.equal(onChain(e), false);
        assert.equal(rewarded(e), false);
      }
    assert.equal(
      qualifiesStudyResult(evidence, policies, period - 1n, begun),
      false,
      name,
    );
    // Outside the song or the offer's hours, nothing is rewarded.
    assert.equal(
      rewarded(changed({ song: { ...result.song, postId: digest("other") } })),
      false,
    );
    assert.equal(
      rewarded(changed({ completedAt: result.completedAt + 1n })),
      false,
    );
    assert.equal(
      rewarded(changed({ qualificationPolicy: digest("other policy") })),
      false,
    );
  }
});
