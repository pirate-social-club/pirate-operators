import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import { createPublicClient, http, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import { REWARD_CLAIM_EXPIRY_MS } from "../packages/rewards/validation.ts";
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
  RewardChain,
  RewardCredit,
  RewardVerificationProvider,
  RewardsProfile,
} from "../packages/rewards/contracts.ts";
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
  lines: LineOutcome[];
  lastAudioAt?: number | null;
  ticketSeed: string;
}) {
  const ticketId = digest({ ticket: input.ticketSeed }) as Hex;
  const attemptId = digest(ticketId) as Hex;
  const score = rewardScore(input.lines);
  const assessedCount = input.lines.filter((l) => l.status === "assessed").length;
  const summary = {
    scoreBps: score.rewardScoreBps ?? 0,
    coverageBps:
      input.lines.length > 0
        ? Math.floor((assessedCount * 10000) / input.lines.length)
        : 0,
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
    lastAudioAt:
      input.lastAudioAt === undefined ? input.endedAtSec - 5 : input.lastAudioAt,
    performanceEndedAt: input.endedAtSec - 2,
    endedAt: input.endedAtSec,
    closedAtBlock: 1,
    summary,
    summaryHash: digest(summary),
    lines: input.lines,
    billing: [],
    linesHash: digest(input.lines),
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
  "Web2 song rewards qualify any genuine singer (including low-scoring and partial takes), deduplicate repeats, exclude empty/forged rows, and filter at SQL source past unrelated history",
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
      const highScoreSinger = privateKeyToAccount(generatePrivateKey());
      const lowScoreSinger = privateKeyToAccount(generatePrivateKey());
      const emptyTakeSinger = privateKeyToAccount(generatePrivateKey());
      const forgedTakeSinger = privateKeyToAccount(generatePrivateKey());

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
      const otherPostId = ("0x" + "88".repeat(32)) as Hex;
      const songKey = songKeyOf({
        chainId: config.chainId,
        posts: config.postsContract,
        communityId: config.communityId,
        postId,
      });
      const otherSongKey = songKeyOf({
        chainId: config.chainId,
        posts: config.postsContract,
        communityId: config.communityId,
        postId: otherPostId,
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

      // Song-only Web2 baseline with injected REWARDS_PROFILE_JSON still refuses 404.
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

      // Build canonical opt-in Web2 bindings (Karaoke + simulated Rewards).
      const quoteFrom = 1_794_070_000;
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
            quoteValidUntil: quoteFrom + 3600,
          },
        },
        rewards: {
          profile: rewardProfileConfig,
          simulatedPrizeUsdcAtomic: "10000000",
          simulatedVeryBridgeUrl: "https://very-bridge.test/api/v1",
          simulatedVeryVerifierUrl: "https://very-verify.test/api/v1/verify",
        },
      });
      // Release builder must refuse omitting simulated Very endpoints on offline Web2 rewards.
      assert.throws(
        () =>
          buildWeb2PrivatePracticeReleaseBindings({
            deployment,
            learning: {
              study: true,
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
                quoteValidUntil: quoteFrom + 3600,
              },
            },
            rewards: {
              profile: rewardProfileConfig,
              simulatedPrizeUsdcAtomic: "10000000",
            } as unknown as Parameters<
              typeof buildWeb2PrivatePracticeReleaseBindings
            >[0]["rewards"],
          }),
        /web2_simulated_very_endpoints_invalid/,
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

      let now = Date.now();
      const dummyChain: RewardChain = {
        guard: async () => null,
        outgoing: async () => [],
        confirmedPosition: async () => "100",
        balance: async () => "0",
        position: async () => "100",
        transfer: async () => null,
        incoming: async () => {
          throw Error("unused");
        },
      };
      const dummyVerification: RewardVerificationProvider = {
        open: async () => ({ id: "v1", launchUrl: "veros://verify?sessionId=v1" }),
        subject: async () => null,
      };
      const ports = {
        ...basePorts,
        now: () => now,
        rewards: {
          chain: dummyChain,
          verification: dummyVerification,
          songs: async () => [{ title: "Offline Song", postId, songKey }],
        },
      };
      const call = (path: string, init: RequestInit = {}) =>
        communityFetch(new Request(`${origin}${path}`, init), env, ports);

      async function signIn(acct: typeof highScoreSinger) {
        const ch = (await (
          await call("/api/auth/challenge", {
            method: "POST",
            headers: { origin, "content-type": "application/json" },
            body: JSON.stringify({ address: acct.address }),
          })
        ).json()) as { id: string; message: string };
        const signature = await acct.signMessage({ message: ch.message });
        const verRes = await call("/api/auth/verify", {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ id: ch.id, signature }),
        });
        assert.equal(verRes.status, 200);
        const cookie = verRes.headers.get("set-cookie")!.split(";")[0]!;
        const { csrf } = (await verRes.json()) as { csrf: string };
        const binding = await db
          .prepare(
            "SELECT account_id FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject=?",
          )
          .bind(acct.address.toLowerCase())
          .first<{ account_id: string }>();
        return {
          wallet: acct.address.toLowerCase() as Address,
          accountId: binding!.account_id,
          cookie,
          csrf,
        };
      }

      const operator = await signIn(operatorAccount);
      const singerA = await signIn(highScoreSinger);
      const singerB = await signIn(lowScoreSinger);
      const singerEmpty = await signIn(emptyTakeSinger);
      const singerForged = await signIn(forgedTakeSinger);

      const authed = (
        user: typeof singerA,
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

      const opensAt = now + 60_000;
      const cutoffAt = opensAt + 300_000;
      // Multi-ticket attachment is refused (one ticket per song and drawing).
      assert.equal(
        (
          await authed(operator, "/api/operator/rewards/offers", "POST", {
            offerId: "offer_multi_bad",
            drawingId: "1",
            songKey,
            opensAt,
            cutoffAt,
            purchaseHash: hashJson({ purchase: "multi" }),
            ticketIds: ["1", "2"],
          })
        ).status,
        409,
      );

      assert.equal(
        (
          await authed(operator, "/api/operator/rewards/offers", "POST", {
            offerId: "offer_qual_01",
            drawingId: "1",
            songKey,
            opensAt,
            cutoffAt,
            purchaseHash: hashJson({ purchase: "single-1" }),
            ticketIds: ["1"],
          })
        ).status,
        200,
      );

      // Plant 500 unrelated historical rows (other songs + out-of-window takes) sorting
      // lexicographically BEFORE valid singers (key prefix `publicKaraokeResult:0x0000...`)
      // to prove SQL-level filtering never loses an in-window singer behind history.
      const histStmts: D1PreparedStatement[] = [];
      const oldEndedSec = Math.floor((opensAt - 120_000) / 1000);
      for (let i = 0; i < 500; i++) {
        const fakeWallet = `0x${i.toString(16).padStart(40, "0")}`;
        const key = `publicKaraokeResult:${fakeWallet}:${otherPostId}:0x${i.toString(16).padStart(64, "0")}`;
        histStmts.push(
          db
            .prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
            .bind(
              key,
              JSON.stringify({
                postId: i % 2 === 0 ? otherPostId : postId,
                result: {
                  body: {
                    communityId,
                    songHash: i % 2 === 0 ? otherSongKey : songKey,
                    endedAt: oldEndedSec,
                  },
                },
              }),
            ),
        );
      }
      for (let i = 0; i < histStmts.length; i += 100) {
        await db.batch(histStmts.slice(i, i + 100));
      }

      const validAtSec = Math.floor((opensAt + 60_000) / 1000);
      const takes = [
        // Singer A: genuine high-scoring take (repeated twice -> must deduplicate to 1 share).
        await signedKaraokeResult({
          operatorKey: karaokeOpKey,
          signatureChainId: 6343,
          communityId,
          communityAddress: postsContract,
          participant: singerA.wallet,
          songHash: songKey,
          endedAtSec: validAtSec,
          lines: [
            { lineId: "l1", lineVersion: 1, status: "assessed", scoreBps: 9000 },
            { lineId: "l2", lineVersion: 1, status: "assessed", scoreBps: 8800 },
          ],
          ticketSeed: "singerA-take1",
        }),
        await signedKaraokeResult({
          operatorKey: karaokeOpKey,
          signatureChainId: 6343,
          communityId,
          communityAddress: postsContract,
          participant: singerA.wallet,
          songHash: songKey,
          endedAtSec: validAtSec + 15,
          lines: [
            { lineId: "l1", lineVersion: 1, status: "assessed", scoreBps: 9500 },
            { lineId: "l2", lineVersion: 1, status: "assessed", scoreBps: 9400 },
          ],
          ticketSeed: "singerA-take2-repeat",
        }),
        // Singer B: genuine LOW-SCORING partial take (20% score, 50% unmeasured) -> MUST EARN!
        await signedKaraokeResult({
          operatorKey: karaokeOpKey,
          signatureChainId: 6343,
          communityId,
          communityAddress: postsContract,
          participant: singerB.wallet,
          songHash: songKey,
          endedAtSec: validAtSec + 20,
          lines: [
            { lineId: "l1", lineVersion: 1, status: "assessed", scoreBps: 2000 },
            { lineId: "l2", lineVersion: 1, status: "unmeasured", scoreBps: null },
          ],
          ticketSeed: "singerB-low-score-genuine",
        }),
        // Empty / silent / zero-audio take -> MUST BE EXCLUDED!
        await signedKaraokeResult({
          operatorKey: karaokeOpKey,
          signatureChainId: 6343,
          communityId,
          communityAddress: postsContract,
          participant: singerEmpty.wallet,
          songHash: songKey,
          endedAtSec: validAtSec + 25,
          lines: [
            { lineId: "l1", lineVersion: 1, status: "unattempted", scoreBps: null },
            { lineId: "l2", lineVersion: 1, status: "silent", scoreBps: null },
          ],
          lastAudioAt: null,
          ticketSeed: "singerEmpty-no-audio",
        }),
        // Forged / wrong-signer take -> MUST BE EXCLUDED!
        await signedKaraokeResult({
          operatorKey: rogueKey,
          signatureChainId: 6343,
          communityId,
          communityAddress: postsContract,
          participant: singerForged.wallet,
          songHash: songKey,
          endedAtSec: validAtSec + 30,
          lines: [
            { lineId: "l1", lineVersion: 1, status: "assessed", scoreBps: 9900 },
            { lineId: "l2", lineVersion: 1, status: "assessed", scoreBps: 9900 },
          ],
          ticketSeed: "singerForged-rogue",
        }),
      ];
      for (const item of takes) {
        const wallet = item.signed.body.participant.toLowerCase();
        await db
          .prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
          .bind(
            `publicKaraokeResult:${wallet}:${postId}:${item.ticketId}`,
            JSON.stringify({ postId, result: item.signed }),
          )
          .run();
      }

      now = cutoffAt + 1000;
      const closeRes = await authed(
        operator,
        "/api/operator/rewards/offers/offer_qual_01/close",
        "POST",
        {},
      );
      assert.equal(closeRes.status, 200, await closeRes.clone().text());
      const closed = (await closeRes.json()) as {
        state: string;
        entries: { accountId: string }[];
      };
      assert.equal(closed.state, "closed");
      assert.deepEqual(
        closed.entries.map((e) => e.accountId).sort(),
        [singerA.accountId, singerB.accountId].sort(),
        "both high-score and genuine low-score singers must qualify once each; empty and forged takes must be excluded",
      );

      // Settle and verify equal $5.00 shares for both singers.
      const settleRes = await authed(
        operator,
        "/api/operator/rewards/offers/offer_qual_01/settle",
        "POST",
        {},
      );
      assert.equal(settleRes.status, 200);
      for (const user of [singerA, singerB]) {
        const page = (await (
          await authed(user, "/api/rewards/credits")
        ).json()) as { items: RewardCredit[] };
        assert.equal(page.items.length, 1);
        assert.equal(page.items[0]!.amount_atomic, "5000000");
        assert.equal(page.items[0]!.claim.status, "unclaimed");
      }

      // Offline Web2 simulated rewards without an injected verification provider and with
      // both simulated Very URLs omitted must refuse verification BEFORE persisting or
      // returning any opening row, returning HTTP 503 on consecutive retries with zero
      // outbound calls (never falling through to hosted bridge.very.org / verify.very.org).
      const envWithoutVeryUrls: CommunityEnv = { ...env };
      delete envWithoutVeryUrls.WEB2_REWARDS_SIMULATED_VERY_BRIDGE_URL;
      delete envWithoutVeryUrls.WEB2_REWARDS_SIMULATED_VERY_VERIFIER_URL;
      const portsWithoutVerification = {
        ...basePorts,
        now: () => now,
      };
      const intentPost = (user: typeof singerA) =>
        new Request(`${origin}/api/rewards/claim-verification-intents`, {
          method: "POST",
          headers: {
            origin,
            cookie: user.cookie,
            "x-csrf-token": user.csrf,
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        });
      const intentRowCount = async () =>
        (
          await db
            .prepare("SELECT count(*) AS n FROM reward_verification_intents")
            .first<{ n: number }>()
        )!.n;
      const originalFetch = globalThis.fetch;
      let outboundFetchCalls = 0;
      globalThis.fetch = (async () => {
        outboundFetchCalls += 1;
        throw new Error("unexpected_outbound_fetch");
      }) as typeof globalThis.fetch;
      try {
        for (const attempt of [1, 2]) {
          const refuseIntentRes = await communityFetch(
            intentPost(singerA),
            envWithoutVeryUrls,
            portsWithoutVerification,
          );
          assert.equal(
            refuseIntentRes.status,
            503,
            `attempt ${attempt} must refuse missing verifier config`,
          );
          assert.deepEqual(await refuseIntentRes.json(), {
            error: "web2_simulated_very_endpoints_required",
          });
          assert.equal(
            await intentRowCount(),
            0,
            `attempt ${attempt} must not persist an opening intent row`,
          );
          assert.equal(outboundFetchCalls, 0);
        }

        // Existing uncertain real-provider dispatch semantics stay intact: when a configured
        // provider fails during open(), the durable opening row is persisted before dispatch
        // and an immediate retry returns HTTP 200 state='opening' without replaying open().
        let uncertainOpenCalls = 0;
        const uncertainPorts = {
          ...ports,
          rewards: {
            ...ports.rewards,
            verification: {
              open: async () => {
                uncertainOpenCalls += 1;
                throw new CommunityError("very_transport_uncertain", 503);
              },
              subject: async () => null,
            },
          },
        };
        const uncertainFirst = await communityFetch(
          intentPost(singerB),
          env,
          uncertainPorts,
        );
        assert.equal(uncertainFirst.status, 503);
        assert.equal(uncertainOpenCalls, 1);
        assert.equal(await intentRowCount(), 1);
        const uncertainRetry = await communityFetch(
          intentPost(singerB),
          env,
          uncertainPorts,
        );
        assert.equal(uncertainRetry.status, 200);
        const uncertainBody = (await uncertainRetry.json()) as { state: string };
        assert.equal(uncertainBody.state, "opening");
        assert.equal(uncertainOpenCalls, 1);

        // Expired-credit refusal (HTTP 410) takes precedence even when verifier endpoints
        // are missing, with zero new intent rows and zero outbound fetch calls.
        const settledOffer = await db
          .prepare("SELECT settled_at FROM reward_offers WHERE offer_id='offer_qual_01'")
          .first<{ settled_at: number }>();
        now = settledOffer!.settled_at + REWARD_CLAIM_EXPIRY_MS;
        await db
          .prepare("UPDATE community_sessions SET expires_at=?")
          .bind(now + 60 * 60 * 1000)
          .run();
        const expiredMissingRes = await communityFetch(
          intentPost(singerA),
          envWithoutVeryUrls,
          portsWithoutVerification,
        );
        assert.equal(expiredMissingRes.status, 410);
        assert.deepEqual(await expiredMissingRes.json(), {
          error: "reward_credit_expired",
        });
        assert.equal(outboundFetchCalls, 0);
      } finally {
        globalThis.fetch = originalFetch;
      }
    } finally {
      await dispose();
    }
  },
);
