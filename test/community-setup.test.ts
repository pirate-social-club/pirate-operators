import test from "node:test";
import assert from "node:assert/strict";
import {
  communitySetupFrom,
  communitySetupPlan,
  learningSecretValues,
  type CommunitySetupV1,
} from "../packages/community-setup/manifest.ts";
import {
  assertConnectedLearningLink,
  type ConnectedLearningLinkV1,
} from "../packages/community-setup/connected-learning.ts";
const bytes = (n: string, length: number) => `0x${n.repeat(length)}`;
function settings(n = "a"): CommunitySetupV1 {
  return {
    version: 1,
    communityId: bytes(n, 64),
    slug: `community-${n}`,
    accountId: n.repeat(32),
    origin: `https://community-${n}.example`,
    operatorOrigin: `https://learning-${n}.example`,
    chainId: 6343,
    resultsContract: bytes("1", 40),
    owner: bytes("2", 40),
    grader: bytes("3", 40),
    infisical: {
      projectId: `${n.repeat(8)}-${n.repeat(4)}-${n.repeat(4)}-${n.repeat(4)}-${n.repeat(12)}`,
      environment: "dev",
      secretPath: `/communities/${n}/learning`,
    },
    limits: {
      sponsorWei: "1000000000000000000",
      gasPriceWei: "10000000000",
      gasLimit: "2000000",
      dataFeeWei: "0",
      activationTotalWei: "800000000000000000",
      activationAccountWei: "40000000000000000",
      activationAccounts: 20,
      speechDailyUnits: 200,
      websiteReservedUnits: 100,
      telegramDailyUnits: 0,
      perAccountDailyUnits: 20,
      providerMonthlyBudgetUsdCents: 1000,
    },
    telegram: { enabled: false, botId: "", generation: 1 },
    songs: [],
  };
}
const source = bytes("e", 64);
test("a second community has distinct resources, authority, secret scope and exact song revisions", () => {
  const a = communitySetupPlan(settings("a"), source);
  const second = settings("b");
  second.resultsContract = bytes("4", 40);
  second.owner = bytes("5", 40);
  second.grader = bytes("6", 40);
  second.songs = [
    { postId: bytes("7", 64), revision: 2, audioDigest: bytes("8", 64) },
  ];
  second.telegram = { enabled: true, botId: "1234", generation: 2 };
  second.limits.telegramDailyUnits = 50;
  const b = communitySetupPlan(second, source);
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.resources.ownerAccountId, b.resources.ownerAccountId);
  assert.notEqual(a.resources.learningWorker, b.resources.learningWorker);
  assert.notEqual(
    a.secretReferences[0].secretPath,
    b.secretReferences[0].secretPath,
  );
  assert.equal(b.secretReferences[1].name, "TELEGRAM_BOT_TOKEN");
  assert.equal(b.operatorBindings.RESULTS_V4_CONTRACT, second.resultsContract);
  assert.equal(b.settings.songs[0].revision, 2);
  assert.equal(b.execution, "held_for_review");
  assert.equal(
    communitySetupPlan(JSON.parse(JSON.stringify(second)), source).id,
    b.id,
  );
  assert.throws(
    () => communitySetupFrom({ ...second, TELEGRAM_LOGIN_SECRET: "excluded" }),
    /unknown_or_missing/,
  );
  assert.throws(
    () => communitySetupFrom({ ...second, chainId: 1 }),
    /testnet_only/,
  );
  assert.throws(
    () =>
      communitySetupFrom({
        ...second,
        origin: "https://community.example/extra",
      }),
    /https_origin/,
  );
  assert.throws(
    () =>
      communitySetupFrom({
        ...second,
        limits: { ...second.limits, telegramDailyUnits: 101 },
      }),
    /speech_caps/,
  );
  assert.throws(
    () =>
      learningSecretValues(
        { TELEGRAM_BOT_TOKEN: "fixture-not-a-token" },
        false,
      ),
    /credential_field/,
  );
});
test("connected learning is prospective and scoped to the current bot, account and generation", () => {
  const context = {
    communityId: bytes("a", 64),
    botId: "123",
    generation: 2,
    startedAtMs: 2000,
  };
  const link: ConnectedLearningLinkV1 = {
    version: 1,
    ...context,
    accountId: "account",
    wallet: bytes("1", 40),
    linkedAtMs: 2000,
    revokedAtMs: null,
  };
  assert.doesNotThrow(() => assertConnectedLearningLink(link, context));
  assert.throws(
    () => assertConnectedLearningLink(link, { ...context, startedAtMs: 1999 }),
    /not_prospective/,
  );
  for (const other of [
    { ...link, revokedAtMs: 3000 },
    { ...link, generation: 1 },
    { ...link, communityId: bytes("b", 64) },
    null,
  ])
    assert.throws(
      () => assertConnectedLearningLink(other, context),
      /link_required/,
    );
});

test("fresh-community bindings never invent legacy contracts or reuse a shared speech Worker", async () => {
  const { communityLearningBindings, COMMUNITY_LEARNING_PROFILE_V1 } =
    await import("../packages/community-setup/bindings.ts");
  const a = communityLearningBindings(settings(), source),
    b = communityLearningBindings(settings("b"), source);
  assert.equal(a.operator.OPERATOR_PROFILE, COMMUNITY_LEARNING_PROFILE_V1);
  assert.equal(a.operator.RESULTS_V4_CONTRACT, settings().resultsContract);
  assert.equal("RESULTS_V2_CONTRACT" in a.operator, false);
  assert.equal("RESULTS_V3_CONTRACT" in a.operator, false);
  assert.equal(
    a.operatorServiceBinding.service,
    a.plan.resources.learningWorker,
  );
  assert.notEqual(
    a.operatorServiceBinding.service,
    b.operatorServiceBinding.service,
  );
  assert.equal(
    a.application.STUDY_RESULTS_V4_CONTRACT,
    a.operator.RESULTS_V4_CONTRACT,
  );
  assert.equal(a.accountId, a.plan.resources.ownerAccountId);
});
