import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import { createPublicClient, http, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hashJson } from "../packages/community/common.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { digest, sign } from "../packages/protocol/index.ts";
import {
  rewardScore,
  type KaraokeResultBody,
  type LineOutcome,
} from "../packages/protocol/payments.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type {
  ConfirmedTransfer,
  RewardChain,
  RewardCredit,
  RewardGuardEvidence,
  RewardPayment,
  RewardVerificationProvider,
  RewardWalletView,
  RewardsProfile,
} from "../packages/rewards/contracts.ts";
import { MOSS_GUARD_IMPLEMENTATION } from "../packages/rewards/moss-guard.ts";
import { REWARD_CLAIM_EXPIRY_MS } from "../packages/rewards/validation.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import {
  initializeWeb2Schema,
  type Web2SchemaPlan,
} from "../deploy/linux/web2-initialization.ts";
import {
  buildWeb2PrivatePracticeReleaseBindings,
  web2PrivatePracticeMigrations,
} from "../deploy/linux/web2-private-practice-release.ts";
import {
  communityFetch,
  type CommunityEnv,
} from "../services/community-application.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import { winningViews } from "../apps/web/src/wallet/established/winnings-model.ts";
import { rewardSummary } from "../apps/web/src/wallet/reward-status.ts";

const execFileAsync = promisify(execFile);

type SplitRow = {
  name: string;
  sha256: string;
  sql: string;
  statements: string[];
};

async function splitSql(
  root: string,
  names: string[],
  mode?: "web2-first-song/1",
): Promise<SplitRow[]> {
  const args = [
    "-B",
    "deploy/linux/split-migrations.py",
    root,
    JSON.stringify(names),
  ];
  if (mode) args.push(mode);
  const { stdout } = await execFileAsync("/usr/bin/python3", args, {
    maxBuffer: 2 * 1024 ** 2,
  });
  return JSON.parse(stdout) as SplitRow[];
}

async function createFreshWeb2Db() {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "web2-megapot-offline" },
  });
  const db = (await mf.getD1Database("DB")) as unknown as D1Database;
  const migrationDir = "apps/community-wizard/infra/migrations";
  const all = await readdir(migrationDir);
  const selected = web2PrivatePracticeMigrations({
    karaoke: true,
    rewards: true,
  });
  assert.equal(selected.rewardClaimExpiry, true);
  const names = communityMigrations(all, selected);
  assert.ok(names.includes("0024_reward_claim_expiry.sql"));
  const numbered = await splitSql(migrationDir, names);
  for (const row of numbered) {
    await db.batch(row.statements.map((sql) => db.prepare(sql)));
  }
  const overlays = await splitSql(
    ".",
    [
      "packages/community/catalog-phase-rebuild.sql",
      "packages/community/catalog-obligation.sql",
      "packages/community/native-business.sql",
    ],
    "web2-first-song/1",
  );
  const plan: Web2SchemaPlan = {
    schema: "pirate.linux-web2-schema/1",
    overlays,
  };
  await initializeWeb2Schema(db, plan, "a".repeat(64));
  return { db, dispose: () => mf.dispose() };
}

async function signedKaraokeResult(input: {
  operatorKey: Hex;
  signatureChainId: number;
  communityId: Hex;
  communityAddress: Address;
  participant: Address;
  songHash: Hex;
  endedAtSec: number;
  lineScoreBps: number;
  unmeasured?: boolean;
  ticketSeed: string;
}) {
  const ticketId = digest({ ticket: input.ticketSeed }) as Hex;
  const attemptId = digest(ticketId) as Hex;
  const lines: LineOutcome[] = [
    {
      lineId: "line-1",
      lineVersion: 1,
      status: input.unmeasured ? "unattempted" : "assessed",
      scoreBps: input.unmeasured ? null : input.lineScoreBps,
    },
    {
      lineId: "line-2",
      lineVersion: 1,
      status: "assessed",
      scoreBps: input.lineScoreBps,
    },
  ];
  const score = rewardScore(lines);
  const summary = {
    scoreBps: score.rewardScoreBps ?? 0,
    coverageBps: input.unmeasured ? 5000 : 10000,
    scoringVersion: 5,
  };
  const body: KaraokeResultBody = {
    serviceMode: "internal",
    attemptId,
    ticketId,
    communityId: input.communityId,
    participant: input.participant,
    songHash: input.songHash,
    manifestSha256: digest({ manifest: input.songHash }) as Hex,
    quoteId: digest({ quote: input.communityId }) as Hex,
    community: input.communityAddress,
    mode: "performance",
    status: "completed",
    finality: "final",
    revision: 1,
    startedAt: input.endedAtSec - 60,
    lastAudioAt: input.endedAtSec - 5,
    performanceEndedAt: input.endedAtSec - 2,
    endedAt: input.endedAtSec,
    closedAtBlock: 1,
    summary,
    summaryHash: digest(summary),
    lines,
    billing: [],
    linesHash: digest(lines),
    billingHash: digest([]),
    linesTotal: score.linesTotal,
    unmeasuredCount: score.unmeasuredCount,
    rewardScoreBps: score.rewardScoreBps,
    paidCount: 0,
    paidAmount: "0",
  };
  const signed = await sign(
    "result",
    body,
    input.operatorKey,
    input.signatureChainId,
  );
  return { ticketId, signed };
}

test(
  "fresh offline Web2 install qualifies two singers for equal shares in one ticket, pays one claim, and expires the other after 30 days from settled_at",
  { timeout: 60_000 },
  async () => {
    const { db, dispose } = await createFreshWeb2Db();
    try {
      const origin = "https://megapot.web2-offline.example";
      const communityKey = ("0x" + "14".repeat(32)) as Hex;
      const communityId = directoryInstanceId(6343, communityKey);
      const installationId = ("0x" + "15".repeat(32)) as Hex;
      const directory = ("0x" + "21".repeat(20)) as Address;
      const postsContract = ("0x" + "22".repeat(20)) as Address;
      const controller = ("0x" + "23".repeat(20)) as Address;
      const publisher = ("0x" + "24".repeat(20)) as Address;
      const moderationSigner = ("0x" + "25".repeat(20)) as Address;
      const studyContract = ("0x" + "26".repeat(20)) as Address;
      const tokenAddress = ("0x" + "27".repeat(20)) as Address;
      const payoutWallet = ("0x" + "33".repeat(20)) as Address;
      const ticketWallet = ("0x" + "44".repeat(20)) as Address;

      const operatorKey = generatePrivateKey();
      const operatorAccount = privateKeyToAccount(operatorKey);
      const karaokeOpKey = generatePrivateKey();
      const karaokeOpAccount = privateKeyToAccount(karaokeOpKey);
      const rogueKey = generatePrivateKey();
      const singer1Account = privateKeyToAccount(generatePrivateKey());
      const singer2Account = privateKeyToAccount(generatePrivateKey());
      const lowScoreSinger = privateKeyToAccount(generatePrivateKey());

      const directoryProfile = web2ProfileDocument({
        schema: "pirate.web2-directory/3",
        chainId: 6343,
        directory,
        directoryCodeHash: directoryV3Build.runtimeCodeHash,
        directoryAbiSha256: directoryV3Build.abiSha256,
        sourceCommit: "b".repeat(40),
        deploymentBlock: 1n,
        communityId,
        communityKey,
        installationId,
      });
      const deployment: Web2CommunityDeploymentProfile = {
        schema: "pirate.community-deployment/2",
        origin,
        name: "Offline Web2 Rewards",
        planId: "web2-megapot-offline",
        postingPeriod: "2026-12",
        rpcUrl: "http://127.0.0.1:8545",
        ipfsGateways: ["https://ipfs.example/ipfs/"],
        managedOrigin: "https://managed.example",
        directoryProfile,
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
        configurationRevision: 1,
        postsContract,
        controller,
        publisher,
        operatorPayments: "0x0000000000000000000000000000000000000000",
        learningRecords: studyContract,
        app: { origin, label: "Offline Web2 Rewards" },
        feed: { endpoint: `${origin}/api/feed`, signingKeyId: "fixture" },
        policies: {
          admission: {
            version: CATALOG_OWNER_POLICY_VERSION,
            sha256: CATALOG_OWNER_POLICY_HASH,
          },
          moderationSigner,
          recognition: { ...recognitionBody, sha256: hashJson(recognitionBody) },
        },
        publisherRevocations: [],
      });

      const rewardProfileConfig: RewardsProfile = {
        schema: "pirate.manual-rewards/1",
        programId: ("0x" + "ab".repeat(32)) as Hex,
        mode: "simulated",
        chainId: 6343,
        token: tokenAddress,
        decimals: 6,
        operatorWallet: operatorAccount.address.toLowerCase(),
        payoutWallet: payoutWallet.toLowerCase(),
        ticketWallet: ticketWallet.toLowerCase(),
        veryAppId: "offline-web2-very",
        rpcUrl: "https://offline.invalid",
        resultSourceHash: ("0x" + "88".repeat(32)) as Hex,
      };

      const postId = ("0x" + "99".repeat(32)) as Hex;
      const songKey = songKeyOf({
        chainId: config.chainId,
        posts: config.postsContract,
        communityId: config.communityId,
        postId,
      });

      const baseEnv: CommunityEnv = {
        DB: db,
        MEDIA: {} as R2Bucket,
        JOBS: { send: async () => {} } as unknown as Queue<never>,
        ASSETS: {
          fetch: async () => new Response("not found", { status: 404 }),
        } as unknown as Fetcher,
        COMMUNITY_NAME: "Offline Web2 Rewards",
        PLAN_ID: "web2-megapot-offline",
        APPLICATION_PROFILE_HASH: ("0x" + "aa".repeat(32)) as Hex,
        MANAGED_PROFILE_HASH: ("0x" + "bb".repeat(32)) as Hex,
        COMMUNITY_PUBLISHER_PRIVATE_KEY: generatePrivateKey(),
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
      };

      // 1. Song-only Web2 baseline with injected REWARDS_PROFILE_JSON must still refuse 404.
      const baselineEnv: CommunityEnv = {
        ...baseEnv,
        REWARDS_PROFILE_JSON: JSON.stringify(rewardProfileConfig),
      };
      const fakePublicReads = {
        client: createPublicClient({ transport: http("http://127.0.0.1:1") }),
        profile: {
          chainId: 6343,
          address: postsContract,
          deploymentBlock: 1n,
          runtimeCodeHash: ("0x" + "31".repeat(32)) as Hex,
        },
      };
      const basePorts = {
        deployment,
        configuration: async () => config,
        freshConfiguration: async () => config,
        verifyLogin: async () => true,
        creatorHealth: async () => false,
        publicReads: fakePublicReads,
      };
      const baselineCap = (await (
        await communityFetch(
          new Request(`${origin}/api/capabilities`),
          baselineEnv,
          basePorts,
        )
      ).json()) as { rewards?: boolean; membership?: boolean };
      assert.equal(baselineCap.membership, false);
      assert.equal(baselineCap.rewards, undefined);
      for (const path of [
        "/api/rewards/offers",
        "/api/rewards/wallet",
        "/api/operator/rewards",
      ]) {
        const res = await communityFetch(
          new Request(`${origin}${path}`),
          baselineEnv,
          basePorts,
        );
        assert.equal(res.status, 404, `baseline Web2 must refuse ${path}`);
      }

      // 2. Build canonical opt-in Web2 bindings (Karaoke + simulated Rewards).
      const quoteFrom = 1_794_070_000;
      const quoteUntil = quoteFrom + 3600;
      const speechAdmission = {
        communityId,
        keyGeneration: "gen-1",
        dailyUnits: 100,
        websiteStudyReservedUnits: 50,
        telegramTrialUnits: 10,
      };
      const release = buildWeb2PrivatePracticeReleaseBindings({
        deployment,
        learning: {
          study: false,
          karaoke: true,
          profile: {
            schema: "pirate.study-private-runtime/5",
            version: 5,
            chainId: 6343,
            communityId,
            sourceChainId: 6343,
            contract: studyContract,
            releaseHash: ("0x" + "cc".repeat(32)) as Hex,
            speechPolicyHash: digest(speechAdmission),
          },
          speechAdmission,
          speechBudget: { service: "operator", className: "SpeechBudget" },
          karaokeOperator: {
            service: "operator",
            address: karaokeOpAccount.address,
            origin,
            communityAddress: postsContract,
            paymentChainId: 6343,
            signatureChainId: 6343,
            paymentToken: tokenAddress,
            rpcUrl: "http://127.0.0.1:8545",
            signerKeyFile: "/tmp/offline-signer.key",
            quoteValidFrom: quoteFrom,
            quoteValidUntil: quoteUntil,
          },
        },
        rewards: {
          profile: rewardProfileConfig,
          simulatedPrizeUsdcAtomic: "10000000", // $10.00 simulated prize -> $5.00 each
        },
      });
      assert.equal(release.migrations.rewardClaimExpiry, true);
      assert.equal(
        release.profile.activities.rewards?.kind,
        "web2-song-rewards/1",
      );

      const bindingTexts = Object.fromEntries(
        release.applicationBindings
          .filter((b): b is { name: string; text: string } => "text" in b)
          .map((b) => [b.name, b.text]),
      );
      const env: CommunityEnv = {
        ...baseEnv,
        ...bindingTexts,
        KARAOKE_OPERATOR: {
          fetch: async () => new Response("ok"),
        } as unknown as Fetcher,
        KARAOKE_SIGNER_PRIVATE_KEY: generatePrivateKey(),
        SPEECH_BUDGET: {} as CommunityEnv["SPEECH_BUDGET"],
      };

      // 3. Simulated local chain & Very palm verification (zero live network/funds).
      let now = Date.now();
      const balances = new Map<string, bigint>([
        [ticketWallet.toLowerCase(), 10_000_000n],
        [payoutWallet.toLowerCase(), 0n],
        [singer1Account.address.toLowerCase(), 0n],
        [singer2Account.address.toLowerCase(), 0n],
      ]);
      const transfers = new Map<string, ConfirmedTransfer>();
      const guards = new Map<string, RewardGuardEvidence>();
      const subjects = new Map<string, string | null>();
      let openings = 0;
      let blockNumber = 100n;

      const chain: RewardChain = {
        guard: async (_p, nonce) => guards.get(nonce) ?? null,
        outgoing: async (_p, from, to) =>
          [...transfers.values()].filter(
            (t) =>
              t.sender === payoutWallet.toLowerCase() &&
              BigInt(t.blockNumber) >= BigInt(from) &&
              BigInt(t.blockNumber) <= BigInt(to),
          ),
        confirmedPosition: async () => blockNumber.toString(),
        balance: async (_p, owner) =>
          (balances.get(owner.toLowerCase()) ?? 0n).toString(),
        position: async () => blockNumber.toString(),
        transfer: async (_p, hash) => transfers.get(hash) ?? null,
        incoming: async (_p, hash, index) => {
          const row = transfers.get(hash);
          if (!row || row.logIndex !== index)
            throw Error("simulated_incoming_missing");
          return row;
        },
      };
      const verification: RewardVerificationProvider = {
        open: async () => {
          const id = `sim_very_${++openings}`;
          subjects.set(id, null);
          return { id, launchUrl: `veros://verify?sessionId=${id}` };
        },
        subject: async (id) => subjects.get(id) ?? null,
      };

      const ports = {
        ...basePorts,
        now: () => now,
        rewards: {
          chain,
          verification,
          songs: async () => [{ title: "Offline Song", postId, songKey }],
        },
      };

      async function call(path: string, init: RequestInit = {}) {
        return communityFetch(new Request(`${origin}${path}`, init), env, ports);
      }

      // Capabilities expose rewards and internal Karaoke on the opted-in Web2 install.
      const capRes = await call("/api/capabilities");
      assert.equal(capRes.status, 200);
      const cap = (await capRes.json()) as {
        membership?: boolean;
        rewards?: boolean;
        learningServiceMode?: string;
      };
      assert.equal(cap.membership, false);
      assert.equal(cap.rewards, true);
      assert.equal(cap.learningServiceMode, "internal");

      // 4. Sign in operator, singer 1, singer 2, and low-score singer 3.
      async function signIn(acct: typeof singer1Account) {
        const chRes = await call("/api/auth/challenge", {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ address: acct.address }),
        });
        assert.equal(chRes.status, 200, await chRes.clone().text());
        const ch = (await chRes.json()) as { id: string; message: string };
        const signature = await acct.signMessage({ message: ch.message });
        const verRes = await call("/api/auth/verify", {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ id: ch.id, signature }),
        });
        assert.equal(verRes.status, 200, await verRes.clone().text());
        const cookie = verRes.headers.get("set-cookie")!.split(";")[0]!;
        const { csrf } = (await verRes.json()) as { csrf: string };
        const binding = await db
          .prepare(
            "SELECT account_id FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject=?",
          )
          .bind(acct.address.toLowerCase())
          .first<{ account_id: string }>();
        assert.ok(binding?.account_id);
        return {
          account: acct,
          wallet: acct.address.toLowerCase() as Address,
          accountId: binding.account_id,
          cookie,
          csrf,
        };
      }

      const operator = await signIn(operatorAccount);
      const singer1 = await signIn(singer1Account);
      const singer2 = await signIn(singer2Account);
      const singer3 = await signIn(lowScoreSinger);

      const authed = (
        user: typeof singer1,
        path: string,
        method = "GET",
        body?: unknown,
      ) =>
        call(path, {
          method,
          headers: {
            cookie: user.cookie,
            ...(method !== "GET"
              ? {
                  origin,
                  "content-type": "application/json",
                  "x-csrf-token": user.csrf,
                }
              : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });

      // 5. Attach one-ticket offer for one song and drawing; refuse multi-ticket.
      const opensAt = now + 60_000;
      const cutoffAt = opensAt + 300_000;
      const badMultiRes = await authed(
        operator,
        "/api/operator/rewards/offers",
        "POST",
        {
          offerId: "offer_multi_bad",
          drawingId: "1",
          songKey,
          opensAt,
          cutoffAt,
          purchaseHash: hashJson({ purchase: "multi-bad" }),
          ticketIds: ["1", "2"],
        },
      );
      assert.equal(badMultiRes.status, 409);
      assert.deepEqual(await badMultiRes.json(), {
        error: "web2_reward_single_ticket_required",
      });

      const attachRes = await authed(
        operator,
        "/api/operator/rewards/offers",
        "POST",
        {
          offerId: "offer_web2_001",
          drawingId: "1",
          songKey,
          opensAt,
          cutoffAt,
          purchaseHash: hashJson({ purchase: "single-ticket-1" }),
          ticketIds: ["1"],
        },
      );
      assert.equal(attachRes.status, 200, await attachRes.clone().text());
      const attached = (await attachRes.json()) as {
        offerId: string;
        ticketIds: string[];
        state: string;
        settledAt: number | null;
      };
      assert.equal(attached.state, "open");
      assert.deepEqual(attached.ticketIds, ["1"]);
      assert.equal(attached.settledAt, null);

      const publicOffers = (await (
        await authed(singer1, "/api/rewards/offers")
      ).json()) as {
        offers: { offerId: string; postId: string; ticketCount: number }[];
      };
      assert.equal(publicOffers.offers.length, 1);
      assert.equal(publicOffers.offers[0]!.postId, postId);
      assert.equal(publicOffers.offers[0]!.ticketCount, 1);

      // 6. Qualify two singers via operator-signed Karaoke results within [opensAt, cutoffAt).
      //    Also record a low-score singer (excluded) and a wrong-signer entry (excluded).
      const validAtSec = Math.floor((opensAt + 60_000) / 1000);
      const results = [
        await signedKaraokeResult({
          operatorKey: karaokeOpKey,
          signatureChainId: 6343,
          communityId,
          communityAddress: postsContract,
          participant: singer1.wallet,
          songHash: songKey,
          endedAtSec: validAtSec,
          lineScoreBps: 8500,
          ticketSeed: "singer1-run",
        }),
        await signedKaraokeResult({
          operatorKey: karaokeOpKey,
          signatureChainId: 6343,
          communityId,
          communityAddress: postsContract,
          participant: singer2.wallet,
          songHash: songKey,
          endedAtSec: validAtSec + 10,
          lineScoreBps: 7200,
          ticketSeed: "singer2-run",
        }),
        await signedKaraokeResult({
          operatorKey: karaokeOpKey,
          signatureChainId: 6343,
          communityId,
          communityAddress: postsContract,
          participant: singer3.wallet,
          songHash: songKey,
          endedAtSec: validAtSec + 20,
          lineScoreBps: 5000, // below 70% threshold
          ticketSeed: "singer3-low-score",
        }),
        await signedKaraokeResult({
          operatorKey: rogueKey, // wrong signer
          signatureChainId: 6343,
          communityId,
          communityAddress: postsContract,
          participant: singer3.wallet,
          songHash: songKey,
          endedAtSec: validAtSec + 30,
          lineScoreBps: 9500,
          ticketSeed: "singer3-forged",
        }),
      ];
      for (const item of results) {
        const wallet = item.signed.body.participant.toLowerCase();
        await db
          .prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
          .bind(
            `publicKaraokeResult:${wallet}:${postId}:${item.ticketId}`,
            JSON.stringify({ postId, result: item.signed }),
          )
          .run();
      }

      // 7. Advance past cutoff, close entries, and settle (stamping settled_at).
      now = cutoffAt + 1000;
      const closeRes = await authed(
        operator,
        "/api/operator/rewards/offers/offer_web2_001/close",
        "POST",
        {},
      );
      assert.equal(closeRes.status, 200, await closeRes.clone().text());
      const closed = (await closeRes.json()) as {
        state: string;
        entries: { accountId: string; wallet: string }[];
      };
      assert.equal(closed.state, "closed");
      assert.deepEqual(
        closed.entries.map((e) => e.accountId).sort(),
        [singer1.accountId, singer2.accountId].sort(),
      );

      const settledAt = cutoffAt + 60_000;
      now = settledAt;
      const settleRes = await authed(
        operator,
        "/api/operator/rewards/offers/offer_web2_001/settle",
        "POST",
        {},
      );
      assert.equal(settleRes.status, 200, await settleRes.clone().text());
      const settled = (await settleRes.json()) as {
        state: string;
        payoutAtomic: string;
        remainderAtomic: string;
        settledAt: number | null;
      };
      assert.equal(settled.state, "settled");
      assert.equal(settled.payoutAtomic, "10000000");
      assert.equal(settled.remainderAtomic, "0");
      assert.equal(settled.settledAt, settledAt);

      // Retried settlement after clock advance keeps the first settled_at.
      now = settledAt + 3600_000;
      const retrySettleRes = await authed(
        operator,
        "/api/operator/rewards/offers/offer_web2_001/settle",
        "POST",
        {},
      );
      assert.equal(retrySettleRes.status, 200);
      assert.equal(
        ((await retrySettleRes.json()) as { settledAt: number | null })
          .settledAt,
        settledAt,
      );

      // 8. Simulated cross-chain conversion funds Singer 1's $5.00 share while keeping
      //    the remaining $5.00 in the fixed ticket-buying wallet.
      const conversionHash = hashJson({ simulatedConversion: 1 });
      const sourceUsdcTxHash = hashJson({ simulatedBaseUsdc: 1 });
      balances.set(ticketWallet.toLowerCase(), 5_000_000n);
      balances.set(payoutWallet.toLowerCase(), 5_000_000n);
      transfers.set(conversionHash, {
        chainId: 6343,
        transactionHash: conversionHash,
        blockHash: hashJson({ block: 95 }),
        blockNumber: "95",
        logIndex: 0,
        sender: ("0x" + "77".repeat(20)) as Address,
        recipient: payoutWallet.toLowerCase(),
        token: tokenAddress.toLowerCase(),
        amountAtomic: "5000000",
      });
      const fundRes = await authed(
        operator,
        "/api/operator/rewards/funding",
        "POST",
        {
          id: "conv_web2_001",
          kind: "conversion",
          hash: conversionHash,
          logIndex: 0,
          sourceUsdcAtomic: "5050000",
          sourceTransactionHash: sourceUsdcTxHash,
          feeUsdcAtomic: "50000",
        },
      );
      assert.equal(fundRes.status, 200, await fundRes.clone().text());

      // 9. Singer 1 verifies palm, claims their equal $5.00 share, and receives confirmed simulated payout.
      const s1CreditsPage = (await (
        await authed(singer1, "/api/rewards/credits")
      ).json()) as { items: RewardCredit[] };
      assert.equal(s1CreditsPage.items.length, 1);
      assert.equal(s1CreditsPage.items[0]!.amount_atomic, "5000000");
      assert.equal(s1CreditsPage.items[0]!.claim.status, "unclaimed");

      const intent1Res = await authed(
        singer1,
        "/api/rewards/claim-verification-intents",
        "POST",
        {},
      );
      assert.equal(intent1Res.status, 200);
      const intent1 = (await intent1Res.json()) as { intent_id: string };
      subjects.set("sim_very_1", "424242");
      const complete1Res = await authed(
        singer1,
        `/api/rewards/verification-intents/${intent1.intent_id}/complete`,
        "POST",
        {},
      );
      assert.equal(complete1Res.status, 200);
      assert.equal(
        ((await complete1Res.json()) as { state: string }).state,
        "verified",
      );

      const claim1Res = await authed(
        singer1,
        `/api/rewards/credits/${s1CreditsPage.items[0]!.credit_id}/claim`,
        "POST",
        {},
      );
      assert.equal(claim1Res.status, 200);
      assert.equal(
        ((await claim1Res.json()) as { outcome: string }).outcome,
        "accepted",
      );

      const prepRes = await authed(
        operator,
        "/api/operator/rewards/payments",
        "POST",
        { id: "pay_web2_001", accountId: singer1.accountId },
      );
      assert.equal(prepRes.status, 200, await prepRes.clone().text());
      const payment = (await prepRes.json()) as RewardPayment;
      assert.equal(payment.amountAtomic, "5000000");

      assert.equal(
        (
          await authed(
            operator,
            `/api/operator/rewards/payments/${payment.paymentId}/dispatch`,
            "POST",
            { action: "pay", attemptId: "att_web2_001" },
          )
        ).status,
        200,
      );
      const payTxHash = hashJson({ simulatedPayout: payment.paymentId });
      blockNumber = 101n;
      balances.set(payoutWallet.toLowerCase(), 0n);
      balances.set(singer1.wallet, 5_000_000n);
      const payTransfer: ConfirmedTransfer = {
        chainId: 6343,
        transactionHash: payTxHash,
        blockHash: hashJson({ block: 101 }),
        blockNumber: "101",
        logIndex: 2,
        sender: payoutWallet.toLowerCase(),
        recipient: singer1.wallet,
        token: tokenAddress.toLowerCase(),
        amountAtomic: "5000000",
      };
      transfers.set(payTxHash, payTransfer);
      guards.set(payment.guardNonce, {
        chainId: 6343,
        account: payoutWallet.toLowerCase(),
        nonce: payment.guardNonce,
        transactionHash: payTxHash,
        blockHash: hashJson({ block: 101 }),
        blockNumber: "101",
        logIndex: 1,
        implementation: MOSS_GUARD_IMPLEMENTATION,
        transfers: [payTransfer],
      });
      assert.equal(
        (
          await authed(
            operator,
            `/api/operator/rewards/payments/${payment.paymentId}/transaction`,
            "POST",
            { attemptId: "att_web2_001", hash: payTxHash },
          )
        ).status,
        200,
      );
      const reconRes = await authed(
        operator,
        `/api/operator/rewards/payments/${payment.paymentId}/reconcile`,
        "POST",
        {},
      );
      assert.equal(reconRes.status, 200);
      assert.equal(
        ((await reconRes.json()) as RewardPayment).state,
        "confirmed",
      );

      // 10. Advance 30 days from settled_at: Singer 2's equal $5.00 share expires.
      now = settledAt + REWARD_CLAIM_EXPIRY_MS;
      const s2CreditsPage = (await (
        await authed(singer2, "/api/rewards/credits")
      ).json()) as { items: RewardCredit[] };
      assert.equal(s2CreditsPage.items.length, 1);
      const s2Credit = s2CreditsPage.items[0]!;
      assert.equal(s2Credit.amount_atomic, "5000000");
      assert.equal(s2Credit.paid_atomic, "0");
      assert.equal(s2Credit.claim.status, "expired");

      // Refuses both palm verification and claim with zero provider openings and zero transfer.
      const openingsBeforeExpiry = openings;
      const s2IntentRes = await authed(
        singer2,
        "/api/rewards/claim-verification-intents",
        "POST",
        {},
      );
      assert.equal(s2IntentRes.status, 410);
      assert.deepEqual(await s2IntentRes.json(), {
        error: "reward_credit_expired",
      });
      assert.equal(openings, openingsBeforeExpiry);

      const s2ClaimRes = await authed(
        singer2,
        `/api/rewards/credits/${s2Credit.credit_id}/claim`,
        "POST",
        {},
      );
      assert.equal(s2ClaimRes.status, 410);
      assert.deepEqual(await s2ClaimRes.json(), {
        error: "reward_credit_expired",
      });

      // Wallet drops expired credit from list and excludes it from summary totals.
      const s2WalletView = (await (
        await authed(singer2, "/api/rewards/wallet")
      ).json()) as RewardWalletView & { accountId: string };
      assert.deepEqual(winningViews(s2CreditsPage.items), []);
      assert.deepEqual(rewardSummary(s2WalletView, s2CreditsPage.items), {
        earned: "0",
        pending: "0",
        claimable: "0",
        held: "0",
        awaiting: "0",
      });

      // Operator liabilities drop to zero; ticket wallet retains the $5.00 with zero transfer.
      const opOverview = (await (
        await authed(operator, "/api/operator/rewards")
      ).json()) as {
        liabilities: {
          total: string;
          unclaimed: string;
          held: string;
          accepted: string;
        };
        payments: RewardPayment[];
      };
      assert.deepEqual(opOverview.liabilities, {
        total: "0",
        unclaimed: "0",
        held: "0",
        accepted: "0",
      });
      assert.equal(opOverview.payments.length, 1);
      assert.equal(opOverview.payments[0]!.accountId, singer1.accountId);
      assert.equal(balances.get(singer2.wallet), 0n);
      assert.equal(balances.get(ticketWallet.toLowerCase()), 5_000_000n);
    } finally {
      await dispose();
    }
  },
);
