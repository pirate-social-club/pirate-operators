// Offline integration tests for Web2 communityScheduled reward payment
// reconciliation, claim expiry, treasury audit, policy/dependency checks,
// disabled behavior, and failure isolation. Never hits live RPCs or sends funds.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Address, Hex } from "viem";
import { hashJson } from "../packages/community/common.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import type {
  ConfirmedTransfer,
  RewardChain,
  RewardGuardEvidence,
  RewardsProfile,
} from "../packages/rewards/contracts.ts";
import { paymentGuardNonce } from "../packages/rewards/guard-chain.ts";
import { PAY_ONCE } from "../packages/rewards/pay-once.ts";
import { RewardStore } from "../packages/rewards/store.ts";
import { installedAuthorityFixture } from "./quicknet-authority-fixture.ts";
import { installedEvidence } from "./quicknet-installed-evidence.ts";
import { publicPostsProfile } from "../services/first-song-runtime.ts";
import { quicknetOffchainSource } from "../packages/rewards/quicknet-authority.ts";
import { quicknetOperatorAuthority } from "../services/quicknet-offchain-authority.ts";
import { buildWeb2PrivatePracticeFromPolicy, buildWeb2PrivatePracticeReleaseBindings } from "../deploy/linux/web2-private-practice-release.ts";
import {
  communityFetch,
  communityScheduled,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import type { CommunityPrivateDance } from "../services/community-private-dance.ts";
import { communityRuntime } from "./community-runtime.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";

const ZERO_ADDRESS = ("0x" + "00".repeat(20)) as Address;
const LEARNER_WALLET = ("0x" + "55".repeat(20)) as Address;
const NOW = 1_760_000_000_000;

async function applyRewardMigrations(db: D1Database) {
  for (const file of [
    "../apps/community-wizard/infra/migrations/0011_manual_rewards.sql",
    "../apps/community-wizard/infra/migrations/0024_reward_claim_expiry.sql",
  ]) {
    const sql = await readFile(new URL(file, import.meta.url), "utf8");
    await db.batch(
      sql
        .replace(/--[^\n]*/g, "")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => db.prepare(s)),
    );
  }
}

function stubChain(overrides: Partial<RewardChain> = {}): RewardChain {
  return new Proxy(overrides as RewardChain, {
    get(target, prop) {
      if (prop in target) return target[prop as keyof RewardChain];
      return async () => {
        throw new Error(`unexpected_reward_chain_call:${String(prop)}`);
      };
    },
  });
}

async function createWeb2Fixture(options: {
  withRewardsSchema?: boolean;
  enableRewardsPolicy?: boolean;
  enableDancePolicy?: boolean;
  mode?: RewardsProfile["mode"];
} = {}) {
  const {
    withRewardsSchema = true,
    enableRewardsPolicy = true,
    enableDancePolicy = false,
    mode = "live-testnet",
  } = options;

  const runtime = await communityRuntime();
  try {
    if (withRewardsSchema) await applyRewardMigrations(runtime.db);

    const origin = "https://rewards-cron.example";
    const directory = ("0x" + "11".repeat(20)) as Address;
    const postsContract = ("0x" + "22".repeat(20)) as Address;
    const communityKey = ("0x" + "bb".repeat(32)) as Hex;
    const communityId = directoryInstanceId(6343, communityKey);
    const installationId = ("0x" + "92".repeat(32)) as Hex;

    const deployment: Web2CommunityDeploymentProfile = {
      schema: "pirate.community-deployment/2",
      origin,
      name: "Rewards Cron Test Community",
      planId: "web2-rewards-cron-test",
      postingPeriod: "2026-12",
      rpcUrl: "https://carrot.megaeth.com/rpc",
      ipfsGateways: ["https://ipfs.example/ipfs/"],
      managedOrigin: "https://managed.example",
      directoryProfile: web2ProfileDocument({
        schema: "pirate.web2-directory/3",
        chainId: 6343,
        directory,
        directoryCodeHash: directoryV3Build.runtimeCodeHash,
        directoryAbiSha256: directoryV3Build.abiSha256,
        sourceCommit: "f".repeat(40),
        deploymentBlock: 1n,
        communityId,
        communityKey,
        installationId,
      }),
      posts: {
        address: postsContract,
        deploymentBlock: "1",
        runtimeCodeHash: ("0x" + "31".repeat(32)) as Hex,
      },
      freshness: { maxSafeBlockAgeSeconds: "3600" },
    };

    const recognitionBody = {
      schema: "pirate.recognition-profile/1" as const,
      namespace: ("0x" + "32".repeat(32)) as Hex,
      origin: "https://recognition.example",
      signer: ("0x" + "28".repeat(20)) as Address,
      providerBindingSha256: ("0x" + "33".repeat(32)) as Hex,
    };
    const config = parseWeb2Configuration({
      schema: "pirate.community-config/4",
      chainId: 6343,
      directory,
      communityKey,
      communityId,
      installationId,
      configurationRevision: 2,
      postsContract,
      controller: ("0x" + "23".repeat(20)) as Address,
      publisher: ("0x" + "24".repeat(20)) as Address,
      operatorPayments: ZERO_ADDRESS,
      learningRecords: ("0x" + "26".repeat(20)) as Address,
      app: { origin, label: "Rewards Cron Test Community" },
      feed: { endpoint: `${origin}/api/feed`, signingKeyId: "fixture" },
      policies: {
        admission: {
          version: CATALOG_OWNER_POLICY_VERSION,
          sha256: CATALOG_OWNER_POLICY_HASH,
        },
        moderationSigner: ("0x" + "25".repeat(20)) as Address,
        recognition: { ...recognitionBody, sha256: hashJson(recognitionBody) },
      },
      publisherRevocations: [],
    });

    const rewardProfile: RewardsProfile = {
      ...rewardTestProfile,
      mode,
      rpcUrl: "https://carrot.megaeth.com/rpc",
    };

    const bindings: Record<string, string> = {};
    if (enableRewardsPolicy) {
      const release = buildWeb2PrivatePracticeReleaseBindings({
        deployment,
        rewards:
          mode === "simulated"
            ? {
                profile: rewardProfile,
                simulatedPrizeUsdcAtomic: "1000000",
                simulatedVeryBridgeUrl: "https://127.0.0.1:4101",
                simulatedVeryVerifierUrl: "https://127.0.0.1:4102",
              }
            : { profile: rewardProfile },
      });
      for (const b of release.applicationBindings) {
        if (typeof b.text === "string") bindings[b.name] = b.text;
      }
    }

    let dancePolicyHash: Hex | undefined;
    if (enableDancePolicy) {
      dancePolicyHash = ("0x" + "77".repeat(32)) as Hex;
      const base = bindings.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON
        ? JSON.parse(bindings.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON)
        : {
            schema: "pirate.community-private-practice/1",
            communityId,
            installationId,
            deploymentDigest: hashJson(deployment),
            activities: { study: null, karaoke: null, dance: null },
          };
      base.activities.dance = { kind: "private-v2", policyHash: dancePolicyHash };
      bindings.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON = JSON.stringify(base);
    }

    const env = {
      DB: runtime.db,
      MEDIA: runtime.media,
      JOBS: { async send() {} },
      ASSETS: { async fetch() { return new Response("not found", { status: 404 }); } },
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
      ...bindings,
    } as unknown as CommunityEnv;

    const ports = (
      chain?: RewardChain,
      privateDance?: CommunityDependencies["privateDance"],
    ): CommunityDependencies => ({
      deployment,
      configuration: async () => config,
      freshConfiguration: async () => config,
      verifyLogin: async () => true,
      creatorHealth: async () => false,
      now: () => NOW,
      ...(chain ? { rewards: { chain } } : {}),
      ...(privateDance ? { privateDance } : {}),
    });

    async function seedExpiredStudyLesson(lessonId: string) {
      const expiredAt = NOW - 31 * 24 * 60 * 60 * 1000;
      const song = { postId: "0x" + "12".repeat(32), title: "Song", artist: "Artist" };
      await runtime.db
        .prepare(
          `INSERT INTO study_lessons(lesson_id,account_id,community_id,request_id,song_json,state_json,revision,started_at,history_deleted_at)
           VALUES(?,?,?,?,?,?,0,?,NULL)`,
        )
        .bind(
          lessonId,
          "acct_study",
          communityId,
          `req_${lessonId}`,
          JSON.stringify(song),
          JSON.stringify({
            policy: "pirate.study.lesson-queue/1",
            song,
            items: [],
            startedAt: expiredAt - 10_000,
            expiresAt: expiredAt + 60_000,
            completedAt: expiredAt,
            status: "completed",
            completionReason: "all_resolved",
            terminalAbsences: null,
            presentationCount: 0,
            currentIndex: null,
            currentAttemptId: null,
            lastAttemptId: null,
            takeNumber: 0,
          }),
          expiredAt - 10_000,
        )
        .run();
    }

    async function seedRewardsState() {
      const store = new RewardStore(runtime.db, rewardProfile);
      await store.init();
      const guardNonce = paymentGuardNonce(
        store.program,
        rewardProfile.payoutWallet,
        "payment_1",
      );
      await runtime.db.batch([
        runtime.db
          .prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES('acct_learner','author_learner',?)")
          .bind(NOW - 100_000),
        runtime.db
          .prepare(
            "INSERT INTO reward_funding(funding_id,program_id,kind,source_json,destination_json,input_hash,amount_atomic,transaction_hash,log_index) VALUES('funding_1',?,'prefunding','{}',?,?,'100000',?,0)",
          )
          .bind(store.program, JSON.stringify({ blockNumber: "100" }), `0x${"99".repeat(32)}`, `0x${"98".repeat(32)}`),
        runtime.db
          .prepare("UPDATE reward_inventory SET received_atomic='100000',reserved_atomic='25000',paid_atomic='0' WHERE program_id=?")
          .bind(store.program),
        runtime.db
          .prepare(
            `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state,settled_at)
             VALUES(?,'offer_1','1',?,?,?,?,'["1"]',?,'{}','settled',?)`,
          )
          .bind(store.program, "0x" + "ab".repeat(32), NOW - 50_000, NOW - 90_000, "0x" + "cd".repeat(32), "0x" + "ef".repeat(32), NOW - 40_000),
        runtime.db
          .prepare(
            `INSERT INTO reward_payments(payment_id,program_id,account_id,sender,recipient,amount_atomic,state,minimum_block,prepared_at,dispatch_at,guard_nonce)
             VALUES('payment_1',?,'acct_learner',?,?,'25000','submitted','100',?,?,?)`,
          )
          .bind(store.program, rewardProfile.payoutWallet, LEARNER_WALLET, NOW - 30_000, NOW - 20_000, guardNonce),
        runtime.db
          .prepare(
            `INSERT INTO reward_credits(credit_id,program_id,offer_id,account_id,wallet,amount_atomic,paid_atomic,claim_state,payment_id)
             VALUES('credit_1',?,'offer_1','acct_learner',?,'25000','0','accepted','payment_1')`,
          )
          .bind(store.program, LEARNER_WALLET),
        runtime.db.prepare(
          "INSERT INTO reward_payment_items(payment_id,credit_id,amount_atomic) VALUES('payment_1','credit_1','25000')",
        ),
        runtime.db
          .prepare(
            `INSERT INTO reward_verification_intents(intent_id,program_id,account_id,wallet,challenge,key_hex,provider_id,launch_url,state,expires_at)
             VALUES
               ('intent_expired',?,'acct_learner',?,'chal_1','deadbeef','prov_1','https://very.example/1','pending',?),
               ('intent_active',?,'acct_learner',?,'chal_2','cafebabe','prov_2','https://very.example/2','pending',?)`,
          )
          .bind(store.program, LEARNER_WALLET, NOW - 1_000, store.program, LEARNER_WALLET, NOW + 60_000),
      ]);
      return { store, guardNonce };
    }

    return {
      db: runtime.db,
      deployment,
      env,
      config,
      rewardProfile,
      dancePolicyHash,
      ports,
      seedExpiredStudyLesson,
      seedRewardsState,
      dispose: runtime.dispose,
    };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

test("Web2 communityScheduled skips reward reconciliation when rewards is disabled by policy, even if REWARDS_PROFILE_JSON is present", async () => {
  // Absent private practice profile and absent reward tables.
  const noProfile = await createWeb2Fixture({
    withRewardsSchema: false,
    enableRewardsPolicy: false,
  });
  try {
    await communityScheduled(
      { ...noProfile.env, REWARDS_PROFILE_JSON: JSON.stringify(noProfile.rewardProfile) },
      noProfile.ports(stubChain()),
    );
  } finally {
    await noProfile.dispose();
  }

  // Private practice profile present (dance only), rewards omitted, stray REWARDS_PROFILE_JSON set.
  const danceOnly = await createWeb2Fixture({
    enableRewardsPolicy: false,
    enableDancePolicy: true,
  });
  try {
    let danceTicks = 0;
    const danceFactory: CommunityDependencies["privateDance"] = async () =>
      ({
        communityId: danceOnly.config.communityId,
        privateV2: { policyHash: danceOnly.dancePolicyHash! },
        requireSpace: async () => {},
        tick: async () => { danceTicks++; },
      }) as unknown as CommunityPrivateDance;
    await communityScheduled(
      { ...danceOnly.env, REWARDS_PROFILE_JSON: JSON.stringify(danceOnly.rewardProfile) },
      danceOnly.ports(stubChain(), danceFactory),
    );
    assert.equal(danceTicks, 1);
    const programs = await danceOnly.db
      .prepare("SELECT COUNT(*) AS n FROM reward_programs")
      .first<{ n: number }>();
    assert.equal(programs?.n, 0);
  } finally {
    await danceOnly.dispose();
  }
});

test("Web2 communityScheduled enforces rewards policy and dependency checks after other scheduled work completes", async () => {
  const f = await createWeb2Fixture({ mode: "live-testnet" });
  try {
    await f.seedExpiredStudyLesson("lesson_missing");
    const missingProfileEnv = { ...f.env };
    delete missingProfileEnv.REWARDS_PROFILE_JSON;
    await assert.rejects(
      communityScheduled(missingProfileEnv, f.ports(stubChain())),
      /rewards_web2_runtime_required/,
    );
    const afterMissing = await f.db
      .prepare("SELECT state_json, history_deleted_at FROM study_lessons WHERE lesson_id='lesson_missing'")
      .first<{ state_json: string; history_deleted_at: number | null }>();
    assert.equal(afterMissing?.state_json, "{}");
    assert.ok(afterMissing?.history_deleted_at !== null);

    await assert.rejects(
      communityScheduled(
        { ...f.env, REWARDS_PROFILE_JSON: JSON.stringify({ ...f.rewardProfile, veryAppId: "tampered" }) },
        f.ports(stubChain()),
      ),
      /rewards_web2_runtime_required/,
    );
    await assert.rejects(
      communityScheduled(
        { ...f.env, WEB2_REWARDS_SIMULATED_PRIZE_USDC_ATOMIC: "1000000" },
        f.ports(stubChain()),
      ),
      /web2_live_rewards_simulated_input_refused/,
    );
    await assert.rejects(
      communityScheduled(
        { ...f.env, REWARDS_RESULT_SOURCE_JSON: "{}" },
        f.ports(stubChain()),
      ),
      /web2_live_rewards_result_source_refused/,
    );
  } finally {
    await f.dispose();
  }

  const sim = await createWeb2Fixture({ mode: "simulated" });
  try {
    await sim.seedExpiredStudyLesson("lesson_sim");
    await assert.rejects(
      communityScheduled(
        { ...sim.env, WEB2_REWARDS_MEGAPOT_RPC_URL: "https://mainnet.base.org" },
        sim.ports(stubChain()),
      ),
      /web2_simulated_rewards_megapot_rpc_refused/,
    );
    const afterSim = await sim.db
      .prepare("SELECT history_deleted_at FROM study_lessons WHERE lesson_id='lesson_sim'")
      .first<{ history_deleted_at: number | null }>();
    assert.ok(afterSim?.history_deleted_at !== null);
  } finally {
    await sim.dispose();
  }
});

test("Web2 communityScheduled runs claim expiry, payment reconciliation, and treasury audit for eligible enabled deployment", async () => {
  const f = await createWeb2Fixture({ mode: "live-testnet" });
  try {
    const { store, guardNonce } = await f.seedRewardsState();
    const txHash = `0x${"5a".repeat(32)}`;
    const blockHash = `0x${"5b".repeat(32)}`;
    const transfer: ConfirmedTransfer = {
      chainId: 6343,
      transactionHash: txHash,
      blockHash,
      blockNumber: "105",
      logIndex: 1,
      sender: f.rewardProfile.payoutWallet,
      recipient: LEARNER_WALLET,
      token: f.rewardProfile.token,
      amountAtomic: "25000",
    };
    const guardEvidence: RewardGuardEvidence = {
      chainId: 6343,
      account: f.rewardProfile.payoutWallet,
      nonce: guardNonce,
      transactionHash: txHash,
      blockHash,
      blockNumber: "105",
      logIndex: 0,
      contract: PAY_ONCE.address,
      paid: { token: f.rewardProfile.token, recipient: LEARNER_WALLET, amountAtomic: "25000" },
      transfers: [transfer],
    };

    const calls: string[] = [];
    const chain = stubChain({
      async guard(_profile, nonce, minBlock) {
        calls.push(`guard:${nonce}:${minBlock}`);
        return guardEvidence;
      },
      async confirmedPosition() {
        calls.push("confirmedPosition");
        return "110";
      },
      async outgoing(_profile, from, to) {
        calls.push(`outgoing:${from}:${to}`);
        return [transfer];
      },
    });

    await communityScheduled(f.env, f.ports(chain));

    assert.deepEqual(
      await f.db
        .prepare("SELECT state, key_hex, launch_url FROM reward_verification_intents WHERE intent_id='intent_expired'")
        .first(),
      { state: "expired", key_hex: "", launch_url: "" },
    );
    assert.equal(
      (await f.db
        .prepare("SELECT state FROM reward_verification_intents WHERE intent_id='intent_active'")
        .first<{ state: string }>())?.state,
      "pending",
    );
    assert.deepEqual(
      await f.db
        .prepare("SELECT state, transaction_hash, transfer_log_index FROM reward_payments WHERE payment_id='payment_1'")
        .first(),
      { state: "confirmed", transaction_hash: txHash, transfer_log_index: 1 },
    );
    assert.equal(
      (await f.db
        .prepare("SELECT paid_atomic FROM reward_credits WHERE credit_id='credit_1'")
        .first<{ paid_atomic: string }>())?.paid_atomic,
      "25000",
    );
    assert.deepEqual(
      await f.db
        .prepare("SELECT received_atomic, reserved_atomic, paid_atomic, audit_cursor FROM reward_inventory WHERE program_id=?")
        .bind(store.program)
        .first(),
      { received_atomic: "100000", reserved_atomic: "0", paid_atomic: "25000", audit_cursor: "111" },
    );
    assert.deepEqual(calls, [
      `guard:${guardNonce}:100`,
      "confirmedPosition",
      "outgoing:100:110",
    ]);
  } finally {
    await f.dispose();
  }
});

test("Web2 communityScheduled surfaces unmatched outgoing treasury audit failure visibly", async () => {
  const f = await createWeb2Fixture({ mode: "live-testnet" });
  try {
    const { store } = await f.seedRewardsState();
    const rogueTx = `0x${"ee".repeat(32)}`;
    const chain = stubChain({
      async guard() { return null; },
      async confirmedPosition() { return "110"; },
      async outgoing() {
        return [{
          chainId: 6343,
          transactionHash: rogueTx,
          blockHash: `0x${"ef".repeat(32)}`,
          blockNumber: "108",
          logIndex: 2,
          sender: f.rewardProfile.payoutWallet,
          recipient: `0x${"66".repeat(20)}`,
          token: f.rewardProfile.token,
          amountAtomic: "5000",
        }];
      },
    });

    await assert.rejects(
      communityScheduled(f.env, f.ports(chain)),
      (error: unknown) =>
        error instanceof AggregateError &&
        error.message === "reward_payment_reconciliation_failed" &&
        error.errors.some((e) => e instanceof Error && e.message === "reward_unmatched_outgoing"),
    );
    const outgoing = await f.db
      .prepare("SELECT transaction_hash, log_index FROM reward_outgoing WHERE program_id=?")
      .bind(store.program)
      .all<{ transaction_hash: string; log_index: number }>();
    assert.deepEqual(outgoing.results, [{ transaction_hash: rogueTx, log_index: 2 }]);
    assert.equal(
      (await f.db
        .prepare("SELECT audit_cursor FROM reward_inventory WHERE program_id=?")
        .bind(store.program)
        .first<{ audit_cursor: string }>())?.audit_cursor,
      "111",
    );
  } finally {
    await f.dispose();
  }
});

test("Web2 communityScheduled runs reward reconciliation last and isolates failures in both directions", async () => {
  const f = await createWeb2Fixture({ enableDancePolicy: true, mode: "live-testnet" });
  try {
    const { store } = await f.seedRewardsState();
    await f.seedExpiredStudyLesson("lesson_order");

    // 1. Hanging reward RPC starts only after media tick and Study retention finish.
    const events: string[] = [];
    let releaseHang!: (err: Error) => void;
    const hangPromise = new Promise<never>((_, reject) => { releaseHang = reject; });
    hangPromise.catch(() => {});
    let rewardEntered!: () => void;
    const rewardEnteredPromise = new Promise<void>((resolve) => { rewardEntered = resolve; });

    const danceOk: CommunityDependencies["privateDance"] = async () =>
      ({
        communityId: f.config.communityId,
        privateV2: { policyHash: f.dancePolicyHash! },
        requireSpace: async () => {},
        tick: async () => { events.push("dance_tick"); },
      }) as unknown as CommunityPrivateDance;

    const hangingChain = stubChain({
      async guard() {
        events.push("reward_guard");
        rewardEntered();
        return hangPromise;
      },
      async confirmedPosition() { return "110"; },
      async outgoing() { return []; },
    });

    const run = communityScheduled(f.env, f.ports(hangingChain, danceOk));
    run.catch(() => {});
    await Promise.race([
      rewardEnteredPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("reward_reconciliation_not_called")), 3000),
      ),
    ]);
    assert.deepEqual(events, ["dance_tick", "reward_guard"]);
    const cleaned = await f.db
      .prepare("SELECT state_json, history_deleted_at FROM study_lessons WHERE lesson_id='lesson_order'")
      .first<{ state_json: string; history_deleted_at: number | null }>();
    assert.equal(cleaned?.state_json, "{}");
    assert.ok(cleaned?.history_deleted_at !== null);

    releaseHang(new Error("reward_rpc_timed_out"));
    await assert.rejects(
      run,
      (error: unknown) =>
        error instanceof AggregateError &&
        error.message === "reward_payment_reconciliation_failed" &&
        error.errors.some((e) => e instanceof Error && e.message === "reward_rpc_timed_out"),
    );

    // 2. Earlier media failure does not prevent reward reconciliation from running.
    const danceFail: CommunityDependencies["privateDance"] = async () =>
      ({
        communityId: f.config.communityId,
        privateV2: { policyHash: f.dancePolicyHash! },
        requireSpace: async () => {},
        tick: async () => { throw new Error("media_tick_failed"); },
      }) as unknown as CommunityPrivateDance;

    await assert.rejects(
      communityScheduled(
        f.env,
        f.ports(
          stubChain({
            async guard() { return null; },
            async confirmedPosition() { return "112"; },
            async outgoing() { return []; },
          }),
          danceFail,
        ),
      ),
      /media_tick_failed/,
    );
    assert.equal(
      (await f.db
        .prepare("SELECT audit_cursor FROM reward_inventory WHERE program_id=?")
        .bind(store.program)
        .first<{ audit_cursor: string }>())?.audit_cursor,
      "113",
    );

    // 3. Both media and reward reconciliation fail -> AggregateError with both failures.
    await assert.rejects(
      communityScheduled(
        f.env,
        f.ports(
          stubChain({
            async guard() { throw new Error("reward_rpc_down"); },
            async confirmedPosition() { throw new Error("reward_rpc_down"); },
          }),
          danceFail,
        ),
      ),
      (error: unknown) =>
        error instanceof AggregateError &&
        error.message === "community_scheduled_failed" &&
        error.errors.length === 2 &&
        error.errors.some((e) => e instanceof Error && e.message === "media_tick_failed") &&
        error.errors.some(
          (e) => e instanceof AggregateError && e.message === "reward_payment_reconciliation_failed",
        ),
    );
  } finally {
    await f.dispose();
  }
});

test("installed authority blocks payment overrides and rechecks the operator before freezing", async t => {
  const f = await createWeb2Fixture({ enableRewardsPolicy: false });
  t.after(f.dispose);
  const { db, deployment, config } = f;
  for (const file of ["0014_reward_closure_snapshots.sql", "0030_quicknet.sql"]) {
    const sql = await readFile(new URL("../apps/community-wizard/infra/migrations/" + file, import.meta.url), "utf8");
    await db.batch(sql.replace(/--[^\n]*/g, "").split(";").map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
  }
  const fixture = installedAuthorityFixture();
  const learning = fixture.learning;
  learning.contract = config.learningRecords;
  const op = learning.karaokeOperator;
  op.origin = deployment.origin;
  op.issuerAddress = config.publisher;
  op.communityAddress = config.controller;
  const profile = Object.assign(f.rewardProfile, fixture.profile, {
    resultSourceHash: quicknetOffchainSource({
      operator: op.address, issuer: config.publisher, contract: learning.contract, token: op.paymentToken,
    }),
  });
  const release = buildWeb2PrivatePracticeFromPolicy(deployment, fixture.baseGraph.durableScope, {
    schema: "pirate.web2-private-practice-policy/1", learning, rewards: { profile },
  });
  const actor = release.actors.find(a => a.service === op.service)!;
  const remote = Object.fromEntries(actor.bindings.map(b => [b.name, b.text]));
  const app = Object.fromEntries(release.applicationBindings.map(b => [b.name, b.text]));
  let lost = false;
  const env: CommunityEnv = {
    ...f.env, ...app, KARAOKE_SIGNER_PRIVATE_KEY: hashJson("inert-offline-binding"),
    SPEECH_BUDGET: {} as NonNullable<CommunityEnv["SPEECH_BUDGET"]>,
    KARAOKE_OPERATOR: { async fetch(url: string) {
      if (url === "http://service/practice-cleanup") return Response.json({});
      assert.equal(url, "http://service/quicknet-karaoke-authority");
      if (lost) throw Error("lost authority reply");
      return quicknetOperatorAuthority(remote);
    } } as unknown as Fetcher,
  };
  let guards = 0;
  const chain = stubChain({ async guard() { guards++; return null; } });
  const { client, cutoffAt, opensAt } = await installedEvidence(profile, chain);
  let loseDuringScan = false, rotateDuringScan = false, rotated = false;
  const ports: CommunityDependencies = {
    ...f.ports(chain), now: Date.now,
    configuration: async () => rotated ? { ...config, publisher: config.postsContract } : config,
    freshConfiguration: async () => rotated ? { ...config, publisher: config.postsContract } : config,
    publicReads: { profile: publicPostsProfile(deployment), client: {
      ...client, async getChainId() {
        if (loseDuringScan) lost = true;
        if (rotateDuringScan) rotated = true;
        return client.getChainId();
      },
    } },
    releaseRuntime: () => { throw Error("offline release"); },
  };
  const origin = deployment.origin;
  const call = (path: string, target: CommunityEnv, init?: RequestInit) =>
    communityFetch(new Request(origin + path, init), target, ports);
  const capability = async (target: CommunityEnv) => {
    const response = await call("/api/capabilities", target);
    assert.equal(response.status, 200);
    return (await response.json() as { rewards?: boolean }).rewards;
  };
  const headers = { origin, "content-type": "application/json" };
  const challenge = await call("/api/auth/challenge", env, {
    method: "POST", headers, body: JSON.stringify({ address: profile.operatorWallet }),
  });
  assert.equal(challenge.status, 200);
  const { id } = await challenge.json() as { id: string };
  // The existing offline login verifier issues a real cookie and CSRF session.
  const auth = await call("/api/auth/verify", env, {
    method: "POST", headers, body: JSON.stringify({ id, signature: "0xab" }),
  });
  assert.equal(auth.status, 200);
  const cookie = auth.headers.get("set-cookie")!.split(";")[0];
  const { csrf } = await auth.json() as { csrf: string };
  const post = (target: CommunityEnv, path: string, body: object) =>
    call("/api/operator/rewards/offers/" + path, target, {
      method: "POST", headers: { ...headers, cookie, "x-csrf-token": csrf }, body: JSON.stringify(body),
    });
  const terms = { offerId: "guarded_draw", songKey: hashJson("song"), opensAt, cutoffAt, round: "34933571" };
  const conflict = { ...env, KARAOKE_PAYMENT_TOKEN: config.postsContract };
  assert.equal(await capability({ ...env, KARAOKE_PAYMENT_TOKEN: profile.token }), true);
  rotated = true;
  assert.equal(await capability(env), undefined);
  rotated = false;
  for (const target of [conflict, env]) {
    lost = target === env;
    assert.equal(await capability(target), undefined);
    const denied = await post(target, "reserve", terms);
    assert.equal(denied.status, 503);
    assert.match(await denied.text(), /web2_quicknet_(binding_invalid|publication_authority_conflict)/);
    for (const table of ["reward_programs", "reward_inventory", "reward_anchor_slots", "reward_offers"])
      assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM " + table).first("n"), 0);
  }
  lost = false;
  await f.seedRewardsState();
  await communityScheduled(conflict, ports);
  assert.equal(guards, 1);
  assert.equal(await db.prepare("SELECT state FROM reward_verification_intents WHERE intent_id='intent_expired'").first("state"), "pending");

  // A previously attached, empty draw still needs current authority after
  // recovery and cutoff verification. Losing the reply cannot freeze it.
  const { offerId, songKey, round: drawingId } = terms;
  const purchaseHash = hashJson("opening"), resultSources = [profile.resultSourceHash];
  const input = { offerId, drawingId, songKey, cutoffAt, purchaseHash, opensAt, ticketIds: [], resultSources };
  await db.prepare(`INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,cutoff_at,
    opens_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state) VALUES(?,?,?,?,?,?,?,'[]',?,?,'open')`)
    .bind(profile.programId, offerId, drawingId, songKey, cutoffAt, opensAt, purchaseHash, hashJson(input),
      JSON.stringify({ mode: profile.mode, closureVersion: 1, resultSources })).run();
  ports.now = () => cutoffAt + 2000;
  loseDuringScan = true;
  const refused = await post(env, offerId + "/close", {});
  assert.equal(refused.status, 503);
  assert.match(await refused.text(), /web2_quicknet_publication_authority_conflict/);
  assert.equal(lost, true);
  assert.equal(await db.prepare("SELECT state FROM reward_offers WHERE offer_id=?").bind(offerId).first("state"), "open");
  assert.equal(await db.prepare("SELECT reserved_atomic FROM reward_inventory").first("reserved_atomic"), "25000");
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM reward_closure_snapshots").first("n"), 0);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM reward_anchor_slots").first("n"), 0);
  lost = loseDuringScan = false;
  rotateDuringScan = true;
  const stale = await post(env, offerId + "/close", {});
  assert.equal(stale.status, 503);
  assert.match(await stale.text(), /web2_quicknet_publication_authority_conflict/);
  assert.equal(rotated, true);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM reward_closure_snapshots").first("n"), 0);
  rotateDuringScan = rotated = false;
  const closed = await post(env, offerId + "/close", {});
  assert.equal(closed.status, 200, await closed.text());
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM reward_closure_snapshots").first("n"), 1);
});

test("unavailable Quicknet selection cannot initialize or expire but still recovers an existing payment", async () => {
  const f = await createWeb2Fixture();
  try {
    const profile = f.rewardProfile;
    Object.assign(profile, {
      mode: "quicknet-6343", ticketWallet: "",
      quicknet: { numerator: "1", denominator: "2", prizeAtomic: "500", delayMs: 600000,
        sealMarginMs: 60000, verifierCodeHash: "0x3c6fe6443c7bf40a02dbfa9a57140534799d086df5869fdfd2cfce82beac2bca" },
    });
    const selection = JSON.parse(f.env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON!);
    selection.activities.rewards.profileHash = hashJson(profile);
    const env = { ...f.env, REWARDS_PROFILE_JSON: JSON.stringify(profile),
      COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify(selection),
      KARAOKE_PAYMENT_ASSET: profile.token, KARAOKE_PAYMENT_CHAIN_ID: "6343", KARAOKE_SIGNATURE_CHAIN_ID: "6343" };
    delete env.WEB2_REWARDS_MEGAPOT_RPC_URL;
    await communityScheduled(env, f.ports(stubChain()));
    assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM reward_programs").first("n"), 0);
    const { store, guardNonce } = await f.seedRewardsState();
    const transactionHash = hashJson(["consumed"]), blockHash = hashJson(["block"]);
    let guards = 0;
    const chain = stubChain({
      async guard(_p, nonce) {
        guards++;
        assert.equal(nonce, guardNonce);
        return {
          chainId: 6343, account: profile.payoutWallet, nonce, contract: PAY_ONCE.address,
          paid: { token: profile.token, recipient: LEARNER_WALLET, amountAtomic: "25000" },
          transactionHash, blockHash, blockNumber: "105", logIndex: 0,
          transfers: [{ chainId: 6343, transactionHash, blockHash, blockNumber: "105", logIndex: 1,
            sender: profile.payoutWallet, recipient: LEARNER_WALLET, token: profile.token, amountAtomic: "25000" }],
        };
      },
    });
    const other = { ...profile, resultSourceHash: hashJson(["other-source"]) };
    selection.activities.rewards.profileHash = hashJson(other);
    await assert.rejects(communityScheduled({ ...env, REWARDS_PROFILE_JSON: JSON.stringify(other),
      COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify(selection) }, f.ports(chain)),
      /reward_program_configuration_changed/);
    assert.equal(guards, 0);
    await communityScheduled(env, f.ports(chain));
    await communityScheduled(env, f.ports(chain));
    assert.equal(guards, 1);
    assert.equal((await store.payment("payment_1")).state, "confirmed");
    assert.equal(await f.db.prepare("SELECT paid_atomic FROM reward_inventory").first("paid_atomic"), "25000");
    assert.equal(await f.db.prepare(
      "SELECT state FROM reward_verification_intents WHERE intent_id='intent_expired'").first("state"), "pending");
  } finally {
    await f.dispose();
  }
});

test("scheduled Quicknet release uses confirmed chain safe-block time and releases nothing on fast clock or unreadable chain", async (t) => {
  const f = await createWeb2Fixture({ enableRewardsPolicy: false });
  t.after(f.dispose);
  const { db, deployment, config } = f;
  for (const file of ["0014_reward_closure_snapshots.sql", "0030_quicknet.sql"]) {
    const sql = await readFile(new URL("../apps/community-wizard/infra/migrations/" + file, import.meta.url), "utf8");
    await db.batch(sql.replace(/--[^\n]*/g, "").split(";").map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
  }
  const fixture = installedAuthorityFixture();
  const learning = fixture.learning;
  learning.contract = config.learningRecords;
  const op = learning.karaokeOperator;
  op.origin = deployment.origin;
  op.issuerAddress = config.publisher;
  op.communityAddress = config.controller;
  const profile = Object.assign(f.rewardProfile, fixture.profile, {
    resultSourceHash: quicknetOffchainSource({
      operator: op.address, issuer: config.publisher, contract: learning.contract, token: op.paymentToken,
    }),
  });
  const release = buildWeb2PrivatePracticeFromPolicy(deployment, fixture.baseGraph.durableScope, {
    schema: "pirate.web2-private-practice-policy/1", learning, rewards: { profile },
  });
  const actor = release.actors.find(a => a.service === op.service)!;
  const remote = Object.fromEntries(actor.bindings.map(b => [b.name, b.text]));
  const app = Object.fromEntries(release.applicationBindings.map(b => [b.name, b.text]));
  const env: CommunityEnv = {
    ...f.env, ...app, KARAOKE_SIGNER_PRIVATE_KEY: hashJson("inert-offline-binding"),
    SPEECH_BUDGET: {} as NonNullable<CommunityEnv["SPEECH_BUDGET"]>,
    KARAOKE_OPERATOR: { async fetch(url: string) {
      if (url === "http://service/practice-cleanup") return Response.json({});
      return quicknetOperatorAuthority(remote);
    } } as unknown as Fetcher,
  };
  const chain = stubChain({ outgoing: async () => [] });
  const { client, pool, cutoffAt } = await installedEvidence(profile, chain);
  const store = new RewardStore(db, profile);
  await store.init();
  const deadline = cutoffAt + 30 * 24 * 60 * 60 * 1000;
  await db.batch([
    db.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES('acct_1','author_1',?)")
      .bind(cutoffAt - 500_000),
    db.prepare("UPDATE reward_inventory SET audit_cursor='90',received_atomic='500',reserved_atomic='500' WHERE program_id=?")
      .bind(profile.programId),
    db.prepare(
      `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,
        purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state,settled_at)
       VALUES(?,'offer_clock','draw_clock','song_1',?,?,?,'[]',?,?,'settled',?)`,
    ).bind(
      profile.programId, cutoffAt, cutoffAt - 300_000, hashJson("buy"), hashJson("in"),
      JSON.stringify({ mode: profile.mode }), cutoffAt + 1000,
    ),
    db.prepare(
      `INSERT INTO reward_credits(credit_id,program_id,offer_id,account_id,wallet,amount_atomic,claim_state,paid_atomic)
       VALUES('credit_clock',?,'offer_clock','acct_1',?,'500','unclaimed','0')`,
    ).bind(profile.programId, LEARNER_WALLET),
  ]);

  let serverNow = deadline + 30_000;
  let safeTimestampSec = BigInt(Math.floor((deadline - 10_000) / 1000));
  let chainError = false;
  let wrongChain = false;
  const ports: CommunityDependencies = {
    ...f.ports(pool),
    now: () => serverNow,
    configuration: async () => config,
    freshConfiguration: async () => config,
    publicReads: {
      profile: publicPostsProfile(deployment),
      client: {
        ...client,
        getChainId: async () => wrongChain ? 1 : profile.chainId,
        getBlock: async () => {
          if (chainError) throw new Error("safe_block_unavailable");
          return { number: 200n, timestamp: safeTimestampSec, hash: hashJson("safe") } as never;
        },
      },
    },
    releaseRuntime: () => { throw Error("offline release"); },
  };
  const reserved = () => db.prepare("SELECT reserved_atomic FROM reward_inventory WHERE program_id=?")
    .bind(profile.programId).first<string>("reserved_atomic");
  const releasedAt = () => db.prepare(
    "SELECT json_extract(purchase_evidence,'$.releasedAt') AS released FROM reward_offers WHERE offer_id='offer_clock'",
  ).first<number | null>("released");

  // 1. Server clock is 30 s past the 30-day deadline while the chain's safe block is still 10 s before it.
  await communityScheduled(env, ports);
  assert.equal(await reserved(), "500");
  assert.equal(await releasedAt(), null);

  // 2. Chain cannot be read or reports the wrong chain ID: nothing is released.
  chainError = true;
  await communityScheduled(env, ports);
  assert.equal(await reserved(), "500");
  chainError = false;
  wrongChain = true;
  await communityScheduled(env, ports);
  assert.equal(await reserved(), "500");
  wrongChain = false;

  // 3. Safe block is past the deadline while server clock is behind: never later than server's own.
  serverNow = deadline - 5_000;
  safeTimestampSec = BigInt(Math.floor((deadline + 60_000) / 1000));
  await communityScheduled(env, ports);
  assert.equal(await reserved(), "500");
  assert.equal(await releasedAt(), null);

  // 4. Both safe block and server clock are at or past the deadline: releases once with min(confirmed, server).
  const expectedConfirmed = deadline + 2_000;
  safeTimestampSec = BigInt(Math.floor(expectedConfirmed / 1000));
  serverNow = deadline + 30_000;
  await communityScheduled(env, ports);
  assert.equal(await reserved(), "0");
  assert.equal(await releasedAt(), expectedConfirmed);
});
