import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import {
  createPublicClient,
  encodeAbiParameters,
  encodeEventTopics,
  http,
  keccak256,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CommunityError, canonical, hashJson, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { validatePost } from "../packages/community/post-manifest.ts";
import { hashPrivateDanceCaptureV2, type PrivateCaptureSnapshotV2 } from "../packages/dance/capture-v2.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import {
  danceOfferId,
} from "../packages/dance-chain/v2/wire.ts";
import {
  createDancePrivateCatalogue,
  type DancePrivatePolicyV2,
} from "../services/dance-private-catalogue.ts";
import type { DanceSelectedSong } from "../services/dance-selected-catalogue.ts";
import {
  createLocalDancePublicationSourceV2,
  createLocalSimulatedVerdictPublisher,
  retainedPrivateV2Capture,
} from "../services/dance-private-verdict-publisher.ts";
import { rewardDanceV2Reader } from "../services/reward-dance-v2-reader.ts";
import { web2SimulatedSongRewardSources } from "../services/web2-song-rewards.ts";
import {
  closeAvailability,
  type RewardCloseReadinessV1,
} from "../packages/rewards/close-readiness.ts";
import { REWARD_CLAIM_EXPIRY_MS } from "../packages/rewards/validation.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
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

test(
  "Web2 simulated song rewards connect canonical Dance V2 qualification alongside Karaoke, enforce offer-source gating, deduplicate per account, exclude failed verdicts, and surface Dance-only Wallet readback",
  { timeout: 60_000 },
  async () => {
    const { db, dispose } = await createFreshWeb2Db();
    try {
      // Also apply Dance private-practice migrations 0022+0023 so dance tables exist.
      const extraMigs = await splitSql("apps/community-wizard/infra/migrations", [
        "0022_dance_private_practice.sql",
        "0023_dance_private_verdict_release.sql",
      ]);
      for (const m of extraMigs) {
        for (const stmt of m.statements) {
          await db.prepare(stmt).run();
        }
      }

      const origin = "https://dance-wallet.web2-offline.example";
      const communityKey = ("0x" + "24".repeat(32)) as Hex;
      const communityId = directoryInstanceId(6343, communityKey);
      const installationId = ("0x" + "25".repeat(32)) as Hex;
      const directory = ("0x" + "21".repeat(20)) as Address;
      const postsContract = ("0x" + "22".repeat(20)) as Address;
      const controller = ("0x" + "23".repeat(20)) as Address;
      const publisher = ("0x" + "24".repeat(20)) as Address;
      const moderationSigner = ("0x" + "25".repeat(20)) as Address;
      const studyContract = ("0x" + "26".repeat(20)) as Address;
      const tokenAddress = ("0x" + "27".repeat(20)) as Address;
      const payoutWallet = ("0x" + "33".repeat(20)) as Address;
      const ticketWallet = ("0x" + "44".repeat(20)) as Address;

      const operatorAccount = privateKeyToAccount(generatePrivateKey());
      const reviewerAccount = privateKeyToAccount(generatePrivateKey());
      const karaokeOpKey = generatePrivateKey();
      const karaokeOpAccount = privateKeyToAccount(karaokeOpKey);
      const dancerOnly = privateKeyToAccount(generatePrivateKey());
      const bothActivities = privateKeyToAccount(generatePrivateKey());
      const singerOnly = privateKeyToAccount(generatePrivateKey());
      const failedDancer = privateKeyToAccount(generatePrivateKey());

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
        name: "Offline Dance+Karaoke Rewards",
        planId: "web2-dance-rewards-offline",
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
        configurationRevision: 2,
        postsContract,
        controller,
        publisher,
        operatorPayments: "0x0000000000000000000000000000000000000000",
        learningRecords: studyContract,
        app: { origin, label: "Offline Dance+Karaoke Rewards" },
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

      const karaokeSourceHash = ("0x" + "88".repeat(32)) as Hex;
      const rewardProfileConfig: RewardsProfile = {
        schema: "pirate.manual-rewards/1",
        programId: ("0x" + "cd".repeat(32)) as Hex,
        mode: "simulated",
        chainId: 6343,
        token: tokenAddress,
        decimals: 6,
        operatorWallet: operatorAccount.address.toLowerCase(),
        payoutWallet: payoutWallet.toLowerCase(),
        ticketWallet: ticketWallet.toLowerCase(),
        veryAppId: "offline-web2-dance-very",
        rpcUrl: "https://offline.invalid",
        resultSourceHash: karaokeSourceHash,
      };

      const postId = ("0x" + "79".repeat(32)) as Hex;
      const manifestSha256 = ("0x" + "7a".repeat(32)) as Hex;
      const audioSha256 = ("0x" + "7b".repeat(32)) as Hex;
      const songKey = songKeyOf({
        chainId: config.chainId,
        posts: config.postsContract,
        communityId: config.communityId,
        postId,
      });

      const rulesDoc = "dance-rules-v2";
      const termsDoc = "dance-terms-v2";
      const rubricDoc = "dance-rubric-v2";
      const mediaPolicyDoc = canonical(DANCE_PRIVATE_MEDIA_POLICY);
      const publicityPolicyHash = hashText("dance-publicity-v2");
      const v2Bundle = createLocalDancePublicationSourceV2({
        communityId,
        directory,
        posts: postsContract,
        rulesSha256: hashText(rulesDoc),
        termsSha256: hashText(termsDoc),
        rubricSha256: hashText(rubricDoc),
        mediaPolicySha256: hashText(mediaPolicyDoc),
        publicityPolicyHash,
        deploymentBlock: 10n,
      });

      let now = Date.now();
      const opensAt = now + 60_000;
      const cutoffAt = opensAt + 300_000;
      const simPublisher = createLocalSimulatedVerdictPublisher({
        source: v2Bundle.source,
        sourcePin: v2Bundle.sourcePin,
        runtimeCode: v2Bundle.runtimeCode,
        songPostIdForKey: (key) => (key === songKey ? postId : null),
        baseTimestampSeconds: BigInt(Math.floor(now / 1000)),
      });
      const danceReader = rewardDanceV2Reader({
        source: v2Bundle.source,
        client: simPublisher.client,
        proofs: {
          retainedCapture: retainedPrivateV2Capture({
            db,
            source: v2Bundle.source,
            songPostIdForKey: (key) => (key === songKey ? postId : null),
          }),
          authenticateSong: async (song) =>
            song.postId.toLowerCase() === postId.toLowerCase() &&
            song.communityId.toLowerCase() === communityId.toLowerCase() &&
            song.audioSha256.toLowerCase() === audioSha256.toLowerCase(),
        },
      });
      const combinedSources = web2SimulatedSongRewardSources({
        db,
        config,
        profile: rewardProfileConfig,
        operatorAddress: karaokeOpAccount.address,
        signatureChainId: 6343,
        dance: {
          sourceHash: v2Bundle.source.sourceHash,
          reader: danceReader,
          reads: { client: simPublisher.client },
        },
        prizeUsdcAtomic: "9000000", // 9 USDC -> 3 USDC each for 3 qualified accounts
      });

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
            communityAddress: controller,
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
          simulatedPrizeUsdcAtomic: "9000000",
          simulatedVeryBridgeUrl: "https://very-bridge.test/api/v1",
          simulatedVeryVerifierUrl: "https://very-verify.test/api/v1/verify",
        },
      });
      const bindingTexts = Object.fromEntries(
        release.applicationBindings
          .filter((b): b is { name: string; text: string } => "text" in b)
          .map((b) => [b.name, b.text]),
      );
      const env: CommunityEnv = {
        DB: db,
        MEDIA: {} as R2Bucket,
        JOBS: { send: async () => {} } as unknown as Queue<never>,
        ASSETS: {
          fetch: async () => new Response("not found", { status: 404 }),
        } as unknown as Fetcher,
        COMMUNITY_NAME: "Offline Dance+Karaoke Rewards",
        PLAN_ID: "web2-dance-rewards-offline",
        APPLICATION_PROFILE_HASH: ("0x" + "aa".repeat(32)) as Hex,
        MANAGED_PROFILE_HASH: ("0x" + "bb".repeat(32)) as Hex,
        COMMUNITY_PUBLISHER_PRIVATE_KEY: generatePrivateKey(),
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
        ...bindingTexts,
        KARAOKE_OPERATOR: {
          fetch: async () => new Response("ok"),
        } as unknown as Fetcher,
        KARAOKE_SIGNER_PRIVATE_KEY: generatePrivateKey(),
        SPEECH_BUDGET: {} as CommunityEnv["SPEECH_BUDGET"],
      };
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
      const ports = {
        deployment,
        configuration: async () => config,
        freshConfiguration: async () => config,
        verifyLogin: async () => true,
        creatorHealth: async () => false,
        publicReads: {
          client: simPublisher.client,
          profile: {
            chainId: 6343,
            address: postsContract,
            deploymentBlock: 1n,
            runtimeCodeHash: ("0x" + "31".repeat(32)) as Hex,
          },
        },
        now: () => now,
        rewards: {
          chain: dummyChain,
          verification: {
            open: async () => ({ id: "v1", launchUrl: "veros://verify?sessionId=v1" }),
            subject: async () => null,
          } as RewardVerificationProvider,
          sources: combinedSources,
          songs: async () => [{ title: "Dance Reward Song", postId, songKey }],
        },
      };
      const call = (path: string, init: RequestInit = {}) =>
        communityFetch(new Request(`${origin}${path}`, init), env, ports);

      async function signIn(acct: typeof dancerOnly) {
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
      const reviewer = await signIn(reviewerAccount);
      const userDancerOnly = await signIn(dancerOnly);
      const userBoth = await signIn(bothActivities);
      const userSingerOnly = await signIn(singerOnly);
      const userFailedDancer = await signIn(failedDancer);

      const authed = (
        user: typeof userDancerOnly,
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

      // 1. Attach default offer -> admits BOTH Karaoke and Dance!
      const attachSharedRes = await authed(
        operator,
        "/api/operator/rewards/offers",
        "POST",
        {
          offerId: "offer_dance_and_karaoke_01",
          drawingId: "101",
          songKey,
          opensAt,
          cutoffAt,
          purchaseHash: hashJson({ purchase: "shared-101" }),
          ticketIds: ["101"],
        },
      );
      assert.equal(attachSharedRes.status, 200);
      const sharedOffer = (await attachSharedRes.json()) as {
        offerId: string;
        resultSources: string[];
      };
      assert.deepEqual(sharedOffer.resultSources, [
        karaokeSourceHash,
        v2Bundle.source.sourceHash,
      ]);

      // 2. Attach explicit Karaoke-only offer for the exact same song and window!
      const attachKarOnlyRes = await authed(
        operator,
        "/api/operator/rewards/offers",
        "POST",
        {
          offerId: "offer_karaoke_only_02",
          drawingId: "102",
          songKey,
          opensAt,
          cutoffAt,
          purchaseHash: hashJson({ purchase: "karaoke-only-102" }),
          ticketIds: ["102"],
          resultSources: [karaokeSourceHash],
        },
      );
      assert.equal(attachKarOnlyRes.status, 200);
      const sharedOfferRow = await db
        .prepare("SELECT input_hash FROM reward_offers WHERE offer_id=?")
        .bind("offer_dance_and_karaoke_01")
        .first<{ input_hash: string }>();
      const sharedOfferInputHash = sharedOfferRow!.input_hash;

      // 2b. Seed a legacy pre-Dance simulated offer (no resultSources, no closureVersion)
      // to verify legacy simulated offers retain wall-clock readiness when Dance is enabled.
      const legacyOfferInput = {
        offerId: "offer_legacy_karaoke_03",
        drawingId: "103",
        songKey,
        cutoffAt,
        purchaseHash: hashJson({ purchase: "legacy-103" }),
        ticketIds: ["103"],
        opensAt,
      };
      await db
        .prepare(
          `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,opens_at,cutoff_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state)
           VALUES(?,?,?,?,?,?,?,?,?,?,'open')`,
        )
        .bind(
          rewardProfileConfig.programId,
          legacyOfferInput.offerId,
          legacyOfferInput.drawingId,
          songKey,
          opensAt,
          cutoffAt,
          legacyOfferInput.purchaseHash,
          JSON.stringify(legacyOfferInput.ticketIds),
          hashJson(legacyOfferInput),
          JSON.stringify({
            mode: "simulated",
            receiptHash: hashJson({ receipt: "legacy-103" }),
          }),
        )
        .run();

      // Helper to persist retained D1 Dance capture/consent/review and commit a canonical V2 verdict.
      async function recordAndPublishDance(
        user: typeof userDancerOnly,
        tag: string,
        verdict: "pass" | "not_passed",
        committedAtMs: number,
      ) {
        const captureId = hashText(`cap-${tag}`);
        const reservedAtMs = committedAtMs - 15_000;
        const submittedAtMs = committedAtMs - 10_000;
        const captureCore: PrivateCaptureSnapshotV2 = {
          version: "pirate.dance/2",
          captureId,
          communityId,
          learner: {
            accountId: user.accountId,
            wallet: user.wallet,
          },
          songKey,
          songRevision: 1,
          songDurationSamples: 7 * 48_000,
          manifestSha256,
          audioSha256,
          mediaPolicyVersion: DANCE_PRIVATE_MEDIA_POLICY.version,
          mediaPolicyHash: hashText(mediaPolicyDoc),
          reference: null,
          startSample: 0,
          durationSamples: 7 * 48_000,
          policy: "moderator-review-policy-v2",
          rulesHash: hashText(rulesDoc),
          termsHash: hashText(termsDoc),
          rubricHash: hashText(rubricDoc),
          rubricText: rubricDoc,
          offer: {
            offerId: "offer_dance_and_karaoke_01",
            offerIdCommitment: danceOfferId(
              v2Bundle.source.domain,
              "offer_dance_and_karaoke_01",
            ),
            inputHash: sharedOfferInputHash,
            sourceHash: v2Bundle.source.sourceHash,
            opensAtMs: opensAt,
            cutoffAtMs: cutoffAt,
          },
          reservedAtMs,
          expiresAtMs: reservedAtMs + 600_000,
          expected: {
            configurationRevision: 2,
            rulesEpoch: 0,
            mediaEpoch: 0,
          },
          publication: { kind: "private" },
          canonical: null,
        };
        const captureHash = hashPrivateDanceCaptureV2(captureCore);
        const capture = { ...captureCore, captureHash };
        const consent = {
          receiptId: `rcpt-${tag}`,
          version: "private-review-v2",
          termsHash: hashText(termsDoc),
          publicityPolicyHash,
          captureId,
          captureHash,
          accountId: user.accountId,
          accepted: true as const,
          acceptedAtMs: reservedAtMs + 1000,
        };
        await db.batch([
          db
            .prepare(
              `INSERT INTO dance_captures(capture_id,community_id,account_id,command_id,request_hash,capture_json)
               VALUES(?,?,?,?,?,?)`,
            )
            .bind(
              captureId,
              communityId,
              user.accountId,
              `cmd-cap-${tag}`,
              hashText(`req-${tag}`),
              JSON.stringify(capture),
            ),
          db
            .prepare(
              `INSERT INTO dance_consents(capture_id,consent_json) VALUES(?,?)`,
            )
            .bind(captureId, JSON.stringify(consent)),
          db
            .prepare(
              `INSERT INTO dance_reviews(review_id,community_id,account_id,media_id,recording_digest,media_json,receipt_json,revision,state,local_denied)
               VALUES(?,?,?,?,?,?,?,1,'decision_pending',0)`,
            )
            .bind(
              captureId,
              communityId,
              user.accountId,
              `med-${tag}`,
              hashText(`rec-${tag}`),
              JSON.stringify({
                mediaId: `med-${tag}`,
                recordingSha256: hashText(`rec-${tag}`),
              }),
              JSON.stringify({
                reviewId: captureId,
                captureId,
                mediaId: `med-${tag}`,
                mediaRevision: 1,
                trustedSubmittedAtMs: submittedAtMs,
                reviewDeadlineMs: submittedAtMs + 604_800_000,
                mediaExpiresAtMs: submittedAtMs + 604_800_000,
              }),
            ),
        ]);
        await simPublisher.publish({
          review: {
            reviewId: captureId,
            capture: { ...capture, consent } as never,
            receipt: {
              reviewId: captureId,
              captureId,
              mediaId: `med-${tag}`,
              mediaRevision: 1,
              trustedSubmittedAtMs: submittedAtMs,
              reviewDeadlineMs: submittedAtMs + 604_800_000,
              mediaExpiresAtMs: submittedAtMs + 604_800_000,
            } as never,
            media: {
              mediaId: `med-${tag}`,
              recordingSha256: hashText(`rec-${tag}`),
            } as never,
          } as never,
          intent: {
            commandId: `cmd-${tag}`,
            localIntegrityHash: hashText(`intent-${tag}`),
            preimage: {
              intentAcceptedAtMs: committedAtMs - 1000,
              reviewer: {
                accountId: reviewer.accountId,
                wallet: reviewer.wallet,
                consentAccepted: true,
                consentVersion: "operator-disclosure-v2",
                publicityPolicyHash,
              },
            },
          } as never,
          verdict,
          committedAtMs,
        });
      }

      // Advance into open window and record:
      // - userDancerOnly: Dance pass ONLY (ZERO Karaoke takes!)
      // - userBoth: BOTH Dance pass AND Karaoke take (must deduplicate to 1 share!)
      // - userSingerOnly: Karaoke take ONLY
      // - userFailedDancer: Dance not_passed (must NOT qualify!)
      now = opensAt + 30_000;
      await recordAndPublishDance(userDancerOnly, "dancer-only", "pass", opensAt + 30_000);
      await recordAndPublishDance(userBoth, "both-dance", "pass", opensAt + 45_000);
      await recordAndPublishDance(userFailedDancer, "failed-dance", "not_passed", opensAt + 60_000);

      const validAtSec = Math.floor((opensAt + 90_000) / 1000);
      for (const singer of [userBoth, userSingerOnly]) {
        const take = await signedKaraokeResult({
          operatorKey: karaokeOpKey,
          signatureChainId: 6343,
          communityId,
          communityAddress: controller,
          participant: singer.wallet,
          songHash: songKey,
          endedAtSec: validAtSec,
          lines: [
            { lineId: "l1", lineVersion: 1, status: "assessed", scoreBps: 8500 },
          ],
          ticketSeed: `dance-wallet-${singer.wallet}`,
        });
        await db
          .prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
          .bind(
            `publicKaraokeResult:${singer.wallet}:${postId}:${take.ticketId}`,
            JSON.stringify({ postId, result: take.signed }),
          )
          .run();
      }

      // Advance past wall-clock cutoff BEFORE sealing canonical Dance chain:
      // - Dance+Karaoke offer must report awaiting_confirmation (UI Close disabled) until safe block reaches cutoffAt.
      // - Karaoke-only offer must report ready immediately on wall time (UI Close enabled) and close cleanly.
      now = cutoffAt + 10_000;
      const readinessBeforeSealRes = await authed(
        operator,
        "/api/operator/rewards",
      );
      assert.equal(readinessBeforeSealRes.status, 200);
      const readinessBeforeSeal = (await readinessBeforeSealRes.json()) as {
        offers: Array<{ offerId: string; cutoffAt: number; state: string }>;
        closeReadiness: RewardCloseReadinessV1;
      };
      assert.equal(
        readinessBeforeSeal.closeReadiness.offers.offer_dance_and_karaoke_01
          ?.state,
        "awaiting_confirmation",
      );
      assert.equal(
        readinessBeforeSeal.closeReadiness.offers.offer_karaoke_only_02?.state,
        "ready",
      );
      assert.equal(
        readinessBeforeSeal.closeReadiness.offers.offer_legacy_karaoke_03
          ?.state,
        "ready",
      );
      const sharedViewBefore = readinessBeforeSeal.offers.find(
        (o) => o.offerId === "offer_dance_and_karaoke_01",
      )!;
      const karOnlyViewBefore = readinessBeforeSeal.offers.find(
        (o) => o.offerId === "offer_karaoke_only_02",
      )!;
      const legacyViewBefore = readinessBeforeSeal.offers.find(
        (o) => o.offerId === "offer_legacy_karaoke_03",
      )!;
      assert.equal(
        closeAvailability(
          sharedViewBefore,
          readinessBeforeSeal.closeReadiness,
          now,
        ).ready,
        false,
      );
      assert.equal(
        closeAvailability(
          karOnlyViewBefore,
          readinessBeforeSeal.closeReadiness,
          now,
        ).ready,
        true,
      );
      assert.equal(
        closeAvailability(
          legacyViewBefore,
          readinessBeforeSeal.closeReadiness,
          now,
        ).ready,
        true,
      );

      // Retained-state check: reading the same DB on a Karaoke-only configuration
      // (no Dance closure reader) must report unavailable for the closureVersion=1
      // offer (matching 503 reward_closure_unavailable on close) while keeping
      // Karaoke-only and legacy offers ready on wall time.
      const karaokeOnlyPorts = {
        ...ports,
        rewards: {
          ...ports.rewards,
          sources: undefined,
        },
      };
      const callKaraokeOnly = (path: string, init: RequestInit = {}) =>
        communityFetch(new Request(`${origin}${path}`, init), env, karaokeOnlyPorts);
      const retainedOverviewRes = await callKaraokeOnly("/api/operator/rewards", {
        headers: { cookie: operator.cookie },
      });
      assert.equal(retainedOverviewRes.status, 200);
      const retainedOverview = (await retainedOverviewRes.json()) as {
        offers: Array<{ offerId: string; cutoffAt: number; state: string }>;
        closeReadiness: RewardCloseReadinessV1;
      };
      assert.equal(
        retainedOverview.closeReadiness.offers.offer_dance_and_karaoke_01?.state,
        "unavailable",
      );
      assert.equal(
        closeAvailability(
          retainedOverview.offers.find(
            (o) => o.offerId === "offer_dance_and_karaoke_01",
          )!,
          retainedOverview.closeReadiness,
          now,
        ).ready,
        false,
      );
      assert.equal(
        retainedOverview.closeReadiness.offers.offer_karaoke_only_02?.state,
        "ready",
      );
      assert.equal(
        retainedOverview.closeReadiness.offers.offer_legacy_karaoke_03?.state,
        "ready",
      );
      const retainedCloseRes = await callKaraokeOnly(
        "/api/operator/rewards/offers/offer_dance_and_karaoke_01/close",
        {
          method: "POST",
          headers: {
            cookie: operator.cookie,
            origin,
            "content-type": "application/json",
            "x-csrf-token": operator.csrf,
          },
          body: "{}",
        },
      );
      assert.equal(retainedCloseRes.status, 503);
      assert.match(await retainedCloseRes.text(), /reward_closure_unavailable/);

      // 3. Verify actual close matches readiness BEFORE canonical chain cutoff is sealed:
      // - Dance+Karaoke offer fails closed with 409 reward_cutoff_not_confirmed.
      // - Karaoke-only and legacy offers close cleanly on wall time (ONLY userBoth and userSingerOnly qualify!).
      const closeSharedBeforeSeal = await authed(
        operator,
        "/api/operator/rewards/offers/offer_dance_and_karaoke_01/close",
        "POST",
        {},
      );
      assert.equal(closeSharedBeforeSeal.status, 409);
      assert.match(
        await closeSharedBeforeSeal.text(),
        /reward_cutoff_not_confirmed/,
      );
      const closeKarOnly = await authed(
        operator,
        "/api/operator/rewards/offers/offer_karaoke_only_02/close",
        "POST",
        {},
      );
      assert.equal(closeKarOnly.status, 200);
      const closedKarOnly = (await closeKarOnly.json()) as {
        state: string;
        entries: { accountId: string }[];
      };
      assert.deepEqual(
        closedKarOnly.entries.map((e) => e.accountId).sort(),
        [userBoth.accountId, userSingerOnly.accountId].sort(),
      );
      const closeLegacy = await authed(
        operator,
        "/api/operator/rewards/offers/offer_legacy_karaoke_03/close",
        "POST",
        {},
      );
      assert.equal(closeLegacy.status, 200);
      const closedLegacy = (await closeLegacy.json()) as {
        state: string;
        entries: { accountId: string }[];
      };
      assert.deepEqual(
        closedLegacy.entries.map((e) => e.accountId).sort(),
        [userBoth.accountId, userSingerOnly.accountId].sort(),
      );

      // Seal canonical Dance chain past cutoffAt and verify shared Dance+Karaoke offer is now ready.
      simPublisher.sealCutoff(cutoffAt);
      const readinessAfterSealRes = await authed(
        operator,
        "/api/operator/rewards",
      );
      assert.equal(readinessAfterSealRes.status, 200);
      const readinessAfterSeal = (await readinessAfterSealRes.json()) as {
        offers: Array<{ offerId: string; cutoffAt: number; state: string }>;
        closeReadiness: RewardCloseReadinessV1;
      };
      assert.equal(
        readinessAfterSeal.closeReadiness.offers.offer_dance_and_karaoke_01
          ?.state,
        "ready",
      );
      assert.equal(
        closeAvailability(
          readinessAfterSeal.offers.find(
            (o) => o.offerId === "offer_dance_and_karaoke_01",
          )!,
          readinessAfterSeal.closeReadiness,
          now,
        ).ready,
        true,
      );

      // 4. Close & settle shared Karaoke+Dance offer -> exactly 3 equal shares (3,000,000 each)!
      const closeShared = await authed(
        operator,
        "/api/operator/rewards/offers/offer_dance_and_karaoke_01/close",
        "POST",
        {},
      );
      assert.equal(closeShared.status, 200, await closeShared.clone().text());
      const closedShared = (await closeShared.json()) as {
        state: string;
        entries: { accountId: string; wallet: string }[];
      };
      assert.equal(closedShared.state, "closed");
      assert.equal(closedShared.entries.length, 3);
      assert.deepEqual(
        closedShared.entries.map((e) => e.accountId).sort(),
        [userDancerOnly.accountId, userBoth.accountId, userSingerOnly.accountId].sort(),
      );
      assert.equal(
        closedShared.entries.some((e) => e.accountId === userFailedDancer.accountId),
        false,
        "failed Dance verdict must not qualify",
      );

      const settleShared = await authed(
        operator,
        "/api/operator/rewards/offers/offer_dance_and_karaoke_01/settle",
        "POST",
        {},
      );
      assert.equal(settleShared.status, 200);

      // 5. Actual Wallet & Credits readback for Dance-only member (ZERO Karaoke takes!):
      const dancerWallet = (await (
        await authed(userDancerOnly, "/api/rewards/wallet")
      ).json()) as {
        drawings: { offerId: string; state: string; qualified: boolean | null }[];
      };
      assert.equal(
        dancerWallet.drawings.find((d) => d.offerId === "offer_dance_and_karaoke_01")
          ?.qualified,
        true,
      );
      assert.equal(
        dancerWallet.drawings.find((d) => d.offerId === "offer_karaoke_only_02")
          ?.qualified,
        false,
      );
      const dancerCredits = (await (
        await authed(userDancerOnly, "/api/rewards/credits")
      ).json()) as { items: RewardCredit[] };
      assert.equal(dancerCredits.items.length, 1);
      assert.equal(dancerCredits.items[0]!.offer_id, "offer_dance_and_karaoke_01");
      assert.equal(dancerCredits.items[0]!.amount_atomic, "3000000");
      assert.equal(dancerCredits.items[0]!.claim.status, "unclaimed");

      // Both-activities member gets exactly 1 equal share on the shared offer (deduplicated!).
      const bothCredits = (await (
        await authed(userBoth, "/api/rewards/credits")
      ).json()) as { items: RewardCredit[] };
      assert.equal(bothCredits.items.length, 1);
      assert.equal(bothCredits.items[0]!.amount_atomic, "3000000");

      // Failed dancer gets qualified=false and 0 credits!
      const failedWallet = (await (
        await authed(userFailedDancer, "/api/rewards/wallet")
      ).json()) as {
        drawings: { offerId: string; qualified: boolean | null }[];
      };
      assert.equal(
        failedWallet.drawings.find((d) => d.offerId === "offer_dance_and_karaoke_01")
          ?.qualified,
        false,
      );
      const failedCredits = (await (
        await authed(userFailedDancer, "/api/rewards/credits")
      ).json()) as { items: RewardCredit[] };
      assert.equal(failedCredits.items.length, 0);
    } finally {
      await dispose();
    }
  },
);

test(
  "private Dance catalogue filters settled, closed, past-cutoff, and future offers before LIMIT while preserving ordinary Dance re-entry and fail-closed guards",
  { timeout: 60_000 },
  async () => {
    const { db, dispose } = await createFreshWeb2Db();
    try {
      const extraMigs = await splitSql("apps/community-wizard/infra/migrations", [
        "0022_dance_private_practice.sql",
        "0023_dance_private_verdict_release.sql",
      ]);
      for (const m of extraMigs) {
        for (const stmt of m.statements) {
          await db.prepare(stmt).run();
        }
      }

      const origin = "https://dance-catalogue-offers.web2-offline.example";
      const communityKey = ("0x" + "51".repeat(32)) as Hex;
      const communityId = directoryInstanceId(6343, communityKey);
      const installationId = ("0x" + "52".repeat(32)) as Hex;
      const directory = ("0x" + "61".repeat(20)) as Address;
      const postsContract = ("0x" + "62".repeat(20)) as Address;
      const controllerAccount = privateKeyToAccount(generatePrivateKey());
      const controller = controllerAccount.address.toLowerCase() as Address;
      const memberAccount = privateKeyToAccount(generatePrivateKey());
      const memberWallet = memberAccount.address.toLowerCase() as Address;
      const publisher = ("0x" + "64".repeat(20)) as Address;
      const moderationSigner = ("0x" + "65".repeat(20)) as Address;
      const studyContract = ("0x" + "66".repeat(20)) as Address;
      const code = "0x6000" as Hex;
      const postsRuntimeHash = keccak256(code);
      const programId = ("0x" + "71".repeat(32)) as Hex;

      const config: CommunityConfig = {
        schema: "pirate.community-config/1",
        chainId: 6343,
        directory,
        communityId,
        registry: ("0x" + "67".repeat(20)) as Address,
        tld: "example",
        configurationRevision: 1,
        postsContract,
        controller,
        publisher,
        operatorPayments: "0x0000000000000000000000000000000000000000",
        learningRecords: studyContract,
        app: {
          origin,
          label: "Dance Catalogue Offer Filtering",
          tokenGeneration: "0",
          httpsAlias: null,
          hnsIngress: "none",
        },
        feed: { endpoint: `${origin}/api/feed`, signingKeyId: "fixture" },
        policies: {
          admission: {
            version: UNREGISTERED_OWNER_POLICY_VERSION,
            sha256: UNREGISTERED_OWNER_POLICY_HASH,
          },
          moderationSigner,
        },
        publisherRevocations: [],
      };

      const rulesDoc = "dance-catalogue-rules";
      const termsDoc = "dance-catalogue-terms";
      const rubricDoc = "dance-catalogue-rubric";
      const mediaPolicyDoc = canonical(DANCE_PRIVATE_MEDIA_POLICY);
      const publicityPolicyHash = hashText("dance-catalogue-publicity");
      const v2Bundle = createLocalDancePublicationSourceV2({
        communityId,
        directory,
        posts: postsContract,
        rulesSha256: hashText(rulesDoc),
        termsSha256: hashText(termsDoc),
        rubricSha256: hashText(rubricDoc),
        mediaPolicySha256: hashText(mediaPolicyDoc),
        publicityPolicyHash,
        deploymentBlock: 10n,
      });

      const policy: DancePrivatePolicyV2 = {
        version: "pirate.dance-private-policy/2",
        configurationRevision: 1,
        rulesEpoch: 0,
        mediaEpoch: 0,
        captureTtlMs: 600_000,
        consent: {
          version: "private-review-v2",
          termsHash: hashText(termsDoc),
          publicityPolicyHash,
          text: termsDoc,
          admission: "admitted",
        },
        rulesDocument: rulesDoc,
        rubricText: rubricDoc,
        mediaPolicyDocument: mediaPolicyDoc,
      };

      const audioBytes = new TextEncoder().encode("catalogue offer filter song audio");
      const audio = await preparePin(audioBytes, "audio/mpeg");
      const postId = ("0x" + "81".repeat(32)) as Hex;
      const authorId = ("0x" + "82".repeat(32)) as Hex;
      const post = validatePost({
        schema: "pirate.community-post/3",
        chainId: 6343,
        postsContract,
        communityId,
        postId,
        authorId,
        kind: "song",
        revision: 1,
        configurationRevision: 1,
        publishedAt: Date.now(),
        title: "Offer Filtered Song",
        language: "und",
        rating: "general",
        media: [{ role: "audio", ...audio }],
        admission: {
          policyVersion: UNREGISTERED_OWNER_POLICY_VERSION,
          policySha256: UNREGISTERED_OWNER_POLICY_HASH,
          decision: "publish",
          rating: "general",
          coverDisplayed: false,
          evidenceSha256: ("0x" + "83".repeat(32)) as Hex,
          automatedContent: "deferred",
          declarationSource: "operator_declared",
        },
        registration: { status: "absent", reason: "deferred_for_launch" },
      });
      const manifest = await preparePin(
        new TextEncoder().encode(canonical(post)),
        "application/json",
      );
      const songKey = songKeyOf({
        chainId: 6343,
        posts: postsContract,
        communityId,
        postId,
      });

      const blockHash = ("0x" + "91".repeat(32)) as Hex;
      const txHash = ("0x" + "92".repeat(32)) as Hex;
      const nowMs = Date.now();
      await db.batch([
        db
          .prepare("INSERT INTO application_identity(id,community_id,community_origin) VALUES(1,?,?)")
          .bind(communityId, origin),
        db
          .prepare(
            `INSERT INTO public_configurations(community_id,revision,publisher,manifest_uri,manifest_sha256,manifest_json,block_number,block_hash,transaction_hash)
             VALUES(?,1,?,?,?,?,?,?,?)`,
          )
          .bind(
            communityId,
            publisher,
            "ipfs://config-rev-1",
            hashText(canonical(config)),
            canonical(config),
            "90",
            ("0x" + "93".repeat(32)) as Hex,
            ("0x" + "94".repeat(32)) as Hex,
          ),
        db
          .prepare(
            `INSERT INTO public_post_revisions(community_id,post_id,revision,author_id,configuration_revision,manifest_uri,manifest_sha256,manifest_json,block_number,block_hash,transaction_hash,log_index,quarantined)
             VALUES(?,?,1,?,1,?,?,?,?,?,?,0,0)`,
          )
          .bind(
            communityId,
            postId,
            authorId,
            manifest.uri,
            manifest.sha256,
            canonical(post),
            "100",
            blockHash,
            txHash,
          ),
        db
          .prepare(
            "INSERT INTO chain_scan_state(chain_id,contract_address,next_block,checkpoint_hash) VALUES(6343,?,'101',?)",
          )
          .bind(postsContract, blockHash),
        db
          .prepare("INSERT INTO reward_programs(program_id,profile_hash,revision) VALUES(?,?,0)")
          .bind(programId, ("0x" + "72".repeat(32)) as Hex),
        db
          .prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)")
          .bind("controller-acct", authorId, nowMs),
        db
          .prepare(
            "INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,?)",
          )
          .bind("binding-controller", "controller-acct", controller, nowMs),
        db
          .prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)")
          .bind("member-acct", ("0x" + "84".repeat(32)) as Hex, nowMs),
        db
          .prepare(
            "INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,?)",
          )
          .bind("binding-member", "member-acct", memberWallet, nowMs),
      ]);

      const log = {
        address: postsContract,
        blockNumber: 100n,
        blockHash,
        transactionHash: txHash,
        logIndex: 0,
        transactionIndex: 0,
        removed: false,
        topics: encodeEventTopics({
          abi: postsAbi,
          eventName: "PostRevisionPublished",
          args: { communityId, postId, authorId },
        }),
        data: encodeAbiParameters(
          [
            { type: "uint8" },
            { type: "uint64" },
            { type: "uint64" },
            { type: "bytes32" },
            { type: "string" },
          ],
          [0, 1n, 1n, manifest.sha256 as Hex, manifest.uri],
        ),
      };
      const safeBlock = {
        number: 100n,
        hash: blockHash,
        timestamp: BigInt(Math.floor(nowMs / 1000)),
        transactions: [],
      };
      const client = {
        getChainId: async () => 6343,
        getBlockNumber: async () => 101n,
        getCode: async () => code,
        getBlock: async () => safeBlock,
        getTransactionReceipt: async () => ({
          status: "success",
          transactionHash: txHash,
          blockHash,
          blockNumber: 100n,
          logs: [log],
        }),
        readContract: async ({ functionName }: { functionName: string }) => {
          if (functionName === "directory") return directory;
          if (functionName === "getPost") {
            return {
              authorId,
              kind: 0,
              revision: 1n,
              configurationRevision: 1n,
              manifestSha256: manifest.sha256,
              manifestURI: manifest.uri,
            };
          }
          throw new Error(`unexpected readContract ${functionName}`);
        },
      } as unknown as PublicClient;

      const transport = async (request: Request) => {
        if (request.url.includes(audio.uri.replace("ipfs://", ""))) {
          return new Response(audioBytes, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };
      const probe = async () => ({
        sampleRate: 48_000 as const,
        samples: 10 * 48_000,
        receiptBytes: canonical({ fixture: "catalogue-probe", sha: audio.sha256 }),
      });

      const catalogue = createDancePrivateCatalogue({
        db,
        config,
        reads: {
          client,
          profile: {
            address: postsContract,
            runtimeCodeHash: postsRuntimeHash,
            deploymentBlock: 1n,
          },
          transport,
        },
        policy,
        verdictSourcePin: v2Bundle.sourcePin,
        referenceAccess: async ({ resourceId }) => ({
          url: `https://media.example.test/r/${encodeURIComponent(resourceId)}`,
          renewAt: Date.now() + 300_000,
          expiresAt: Date.now() + 600_000,
          fence: {
            sql: "EXISTS(SELECT 1 FROM community_media WHERE id=? AND community_id=? AND state='ready')",
            values: [resourceId, communityId],
          },
        }),
      });

      const controllerActor = {
        accountId: "controller-acct",
        wallet: controller,
        bindingId: "binding-controller",
        authorId,
      };
      const memberActor = {
        accountId: "member-acct",
        wallet: memberWallet,
        bindingId: "binding-member",
        authorId: ("0x" + "84".repeat(32)) as Hex,
      };

      const insertOffer = async (spec: {
        offerId: string;
        drawingId: string;
        opensAt: number;
        cutoffAt: number;
        state: "open" | "closed" | "settled" | "no_prize";
      }) => {
        const input = {
          offerId: spec.offerId,
          drawingId: spec.drawingId,
          songKey,
          cutoffAt: spec.cutoffAt,
          purchaseHash: hashText(`purchase-${spec.offerId}`),
          ticketIds: [spec.drawingId],
          opensAt: spec.opensAt,
          resultSources: [v2Bundle.source.sourceHash],
        };
        const inputHash = hashJson(input);
        const purchaseEvidence = JSON.stringify({
          mode: "simulated",
          receiptHash: hashText(`receipt-${spec.offerId}`),
          resultSources: input.resultSources,
        });
        await db
          .prepare(
            `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,opens_at,cutoff_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state)
             VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .bind(
            programId,
            spec.offerId,
            spec.drawingId,
            songKey,
            spec.opensAt,
            spec.cutoffAt,
            input.purchaseHash,
            JSON.stringify(input.ticketIds),
            inputHash,
            purchaseEvidence,
            spec.state,
          )
          .run();
        return { input, inputHash };
      };

      // 1. Select ordinary Dance (offer_id = '').
      const ordinaryRes = await catalogue.selectPublishedSong(
        controllerActor,
        postId,
        { startSample: 0, durationSamples: 7 * 48_000, probe },
      );
      assert.equal(ordinaryRes.body.selected.offer, null);

      // 2. Attach & select a future offer (not yet open) and an active open offer via selectPublishedSong.
      await insertOffer({
        offerId: "offer_future_01",
        drawingId: "200",
        opensAt: nowMs + 600_000,
        cutoffAt: nowMs + 1_200_000,
        state: "open",
      });
      await catalogue.selectPublishedSong(controllerActor, postId, {
        startSample: 0,
        durationSamples: 7 * 48_000,
        offerId: "offer_future_01",
        probe,
      });

      await insertOffer({
        offerId: "offer_active_01",
        drawingId: "201",
        opensAt: nowMs - 60_000,
        cutoffAt: nowMs + 600_000,
        state: "open",
      });
      await catalogue.selectPublishedSong(controllerActor, postId, {
        startSample: 0,
        durationSamples: 7 * 48_000,
        offerId: "offer_active_01",
        probe,
      });

      // Selecting an already-past-cutoff unclosed offer must fail closed.
      await insertOffer({
        offerId: "offer_expired_unclosed_01",
        drawingId: "202",
        opensAt: nowMs - 600_000,
        cutoffAt: nowMs - 10_000,
        state: "open",
      });
      await assert.rejects(
        catalogue.selectPublishedSong(controllerActor, postId, {
          startSample: 0,
          durationSamples: 7 * 48_000,
          offerId: "offer_expired_unclosed_01",
          probe,
        }),
        /dance_offer_changed/,
      );

      // 3. Seed 22 historical ended offers (settled, closed, no_prize, and past-cutoff open)
      // with alphabetically earlier offer_ids ('offer_00'..'offer_21') so a pre-filter LIMIT 21
      // would both trip dance_private_catalogue_limit and hide 'offer_active_01'.
      const states: Array<"settled" | "closed" | "no_prize" | "open"> = [
        "settled",
        "closed",
        "no_prize",
        "open",
      ];
      for (let i = 0; i < 22; i++) {
        const offerId = `offer_${String(i).padStart(2, "0")}`;
        const state = states[i % states.length]!;
        const opensAt = nowMs - 900_000 - i * 1_000;
        const cutoffAt = nowMs - 300_000 - i * 1_000;
        const { inputHash } = await insertOffer({
          offerId,
          drawingId: String(300 + i),
          opensAt,
          cutoffAt,
          state,
        });
        const sel: DanceSelectedSong = {
          ...structuredClone(ordinaryRes.body.selected),
          offerProgramId: programId,
          offer: {
            offerId,
            offerIdCommitment: danceOfferId(v2Bundle.source.domain, offerId),
            inputHash,
            sourceHash: v2Bundle.source.sourceHash,
            opensAtMs: opensAt,
            cutoffAtMs: cutoffAt,
          },
        };
        await db
          .prepare(
            "INSERT INTO dance_host_selections(community_id,song_key,reference_id,offer_id,revision,body_json) VALUES(?,?,'',?,1,?)",
          )
          .bind(communityId, songKey, offerId, canonical(sel))
          .run();
      }

      // 4. list() returns active offer first and ordinary Dance next, ignoring all 22 ended offers and the future offer.
      const listedActive = await catalogue.list(memberActor, songKey, null);
      assert.deepEqual(
        listedActive.page.choices.map((c) => c.offerId),
        ["offer_active_01", null],
      );
      assert.equal(listedActive.page.cursor, null);

      // Direct select() on future, settled, or past-cutoff open offers must still fail closed.
      const baseTarget = {
        communityId,
        songKey,
        songRevision: 1,
        audioSha256: audio.sha256,
        reference: null,
      };
      await assert.rejects(
        catalogue.select(memberActor, { ...baseTarget, offerId: "offer_future_01" }),
      );
      await assert.rejects(
        catalogue.select(memberActor, { ...baseTarget, offerId: "offer_00" }),
        /dance_offer_changed/,
      );
      await assert.rejects(
        catalogue.select(memberActor, { ...baseTarget, offerId: "offer_03" }),
      );

      // 5. After offer_active_01 settles, member re-entry still sees the ordinary Dance cleanly.
      await db
        .prepare("UPDATE reward_offers SET state='settled' WHERE program_id=? AND offer_id=?")
        .bind(programId, "offer_active_01")
        .run();
      const listedPostSettlement = await catalogue.list(memberActor, songKey, null);
      assert.deepEqual(
        listedPostSettlement.page.choices.map((c) => c.offerId),
        [null],
      );
      const ordinarySelect = await catalogue.select(memberActor, {
        ...baseTarget,
        offerId: null,
      });
      assert.equal(ordinarySelect.capture.offer, null);
      await assert.rejects(
        catalogue.select(memberActor, { ...baseTarget, offerId: "offer_active_01" }),
        /dance_offer_changed/,
      );

      // 6. If a song has no ordinary selection and only settled/future offers, list() returns [] (200) instead of 409.
      await db
        .prepare(
          "DELETE FROM dance_host_selections WHERE community_id=? AND song_key=? AND reference_id='' AND offer_id=''",
        )
        .bind(communityId, songKey)
        .run();
      const listedEmpty = await catalogue.list(memberActor, songKey, null);
      assert.deepEqual(listedEmpty.page.choices, []);

      // 7. More than 20 simultaneously active offers paginate cleanly instead of refusing with 503.
      for (let i = 0; i < 21; i++) {
        const offerId = `offer_live_${String(i).padStart(2, "0")}`;
        await insertOffer({
          offerId,
          drawingId: String(400 + i),
          opensAt: nowMs - 60_000,
          cutoffAt: nowMs + 600_000,
          state: "open",
        });
        await catalogue.selectPublishedSong(controllerActor, postId, {
          startSample: 0,
          durationSamples: 7 * 48_000,
          offerId,
          probe,
        });
      }
      const offerPage1 = await catalogue.list(memberActor, songKey, null);
      assert.equal(offerPage1.page.choices.length, 20);
      assert.ok(offerPage1.page.cursor !== null);
      const offerPage2 = await catalogue.list(
        memberActor,
        songKey,
        offerPage1.page.cursor,
      );
      assert.equal(offerPage2.page.choices.length, 1);
      assert.equal(offerPage2.page.cursor, null);
      assert.deepEqual(
        [...offerPage1.page.choices, ...offerPage2.page.choices].map((c) => c.offerId),
        Array.from({ length: 21 }, (_, i) => `offer_live_${String(i).padStart(2, "0")}`),
      );
      await assert.rejects(
        catalogue.list(memberActor, songKey, "not-valid-json"),
        /dance_invalid_cursor/,
      );
      await assert.rejects(
        catalogue.list(
          memberActor,
          songKey,
          JSON.stringify({
            ...JSON.parse(offerPage1.page.cursor!),
            songKey: hashText("different-song"),
          }),
        ),
        /dance_invalid_cursor/,
      );

      // 8. More than 20 routines on one song never fails with 503: open offers come first
      // (keeping the owner's rewarded routine on page 1), then controller routines, then
      // remaining routines newest first, with cursor pagination reaching every choice.
      await db
        .prepare("DELETE FROM dance_host_selections WHERE community_id=? AND song_key=?")
        .bind(communityId, songKey)
        .run();
      await db
        .prepare("DELETE FROM reward_offers WHERE program_id=? AND song_key=?")
        .bind(programId, songKey)
        .run();
      await catalogue.selectPublishedSong(controllerActor, postId, {
        startSample: 0,
        durationSamples: 7 * 48_000,
        probe,
      });

      const insertRoutineSelection = async (spec: {
        mediaId: string;
        accountId: string;
        readyAt: number;
        offer?: DanceSelectedSong["offer"];
        offerProgramId?: string;
      }) => {
        const referenceId = hashText(`ref-${spec.mediaId}`);
        const mediaBody = JSON.stringify({
          id: spec.mediaId,
          communityId,
          accountId: spec.accountId,
          state: "ready",
          purpose: "public-feed",
          readyAt: spec.readyAt,
          publicConsent: true,
          danceIntent: "new_choreography",
          songKey,
          rendition: { sha256: hashText(`rendition-${spec.mediaId}`), durationMs: 7000 },
        });
        await db
          .prepare(
            `INSERT OR REPLACE INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
             VALUES(?,?,?,?,1,'ready','public-feed',?,?,?)`,
          )
          .bind(
            spec.mediaId,
            communityId,
            spec.accountId,
            `req-${spec.mediaId}`,
            nowMs + 86_400_000,
            spec.readyAt,
            mediaBody,
          )
          .run();
        const sel: DanceSelectedSong = {
          ...structuredClone(ordinaryRes.body.selected),
          reference: {
            id: referenceId,
            revision: 1,
            epoch: 1,
            resourceId: spec.mediaId,
            segmentId: hashText(`seg-${spec.mediaId}`),
            segmentLayoutSha256: hashText(`layout-${spec.mediaId}`),
          },
          offerProgramId: spec.offer ? (spec.offerProgramId ?? programId) : null,
          offer: spec.offer ?? null,
        };
        await db
          .prepare(
            "INSERT INTO dance_host_selections(community_id,song_key,reference_id,offer_id,revision,body_json) VALUES(?,?,?,?,1,?)",
          )
          .bind(
            communityId,
            songKey,
            referenceId,
            spec.offer?.offerId ?? "",
            canonical(sel),
          )
          .run();
        return referenceId;
      };

      // Owner's rewarded routine is the oldest routine on the song, plus an older unrewarded owner routine.
      const ownerRewardedRef = await insertRoutineSelection({
        mediaId: "media-owner-rewarded",
        accountId: controllerActor.accountId,
        readyAt: nowMs - 100_000,
      });
      const ownerOfferSpec = await insertOffer({
        offerId: "offer_owner_routine_01",
        drawingId: "501",
        opensAt: nowMs - 60_000,
        cutoffAt: nowMs + 600_000,
        state: "open",
      });
      await insertRoutineSelection({
        mediaId: "media-owner-rewarded",
        accountId: controllerActor.accountId,
        readyAt: nowMs - 100_000,
        offerProgramId: programId,
        offer: {
          offerId: "offer_owner_routine_01",
          offerIdCommitment: danceOfferId(v2Bundle.source.domain, "offer_owner_routine_01"),
          inputHash: ownerOfferSpec.inputHash,
          sourceHash: v2Bundle.source.sourceHash,
          opensAtMs: nowMs - 60_000,
          cutoffAtMs: nowMs + 600_000,
        },
      });
      const ownerPlainRef = await insertRoutineSelection({
        mediaId: "media-owner-plain",
        accountId: controllerActor.accountId,
        readyAt: nowMs - 90_000,
      });

      // 23 newer member routines (25 total routines + song-only = 26 visible choices).
      const memberRefs: Hex[] = [];
      for (let i = 0; i < 23; i++) {
        const refId = await insertRoutineSelection({
          mediaId: `media-member-${String(i).padStart(2, "0")}`,
          accountId: memberActor.accountId,
          readyAt: nowMs - 80_000 + i * 1_000,
        });
        memberRefs.push(refId);
      }

      const routinePage1 = await catalogue.list(memberActor, songKey, null);
      assert.equal(routinePage1.page.choices.length, 20);
      assert.ok(routinePage1.page.cursor !== null);
      assert.equal(routinePage1.page.choices[0]!.reference?.id, ownerRewardedRef);
      assert.equal(routinePage1.page.choices[0]!.offerId, "offer_owner_routine_01");
      assert.equal(routinePage1.page.choices[1]!.reference?.id, ownerPlainRef);
      assert.equal(routinePage1.page.choices[1]!.offerId, null);
      assert.deepEqual(
        routinePage1.page.choices.slice(2).map((c) => c.reference?.id),
        [...memberRefs].reverse().slice(0, 18),
      );

      const routinePage2 = await catalogue.list(
        memberActor,
        songKey,
        routinePage1.page.cursor,
      );
      assert.equal(routinePage2.page.cursor, null);
      assert.equal(routinePage2.page.choices.length, 6);
      assert.deepEqual(
        routinePage2.page.choices.slice(0, 5).map((c) => c.reference?.id),
        [...memberRefs].reverse().slice(18),
      );
      assert.equal(routinePage2.page.choices[5]!.reference, null);
      assert.equal(routinePage2.page.choices[5]!.offerId, null);

      // Owner's rewarded routine appears exactly once (no duplicate unrewarded row while offer is open).
      const allOpenChoices = [...routinePage1.page.choices, ...routinePage2.page.choices];
      assert.equal(
        allOpenChoices.filter((c) => c.reference?.id === ownerRewardedRef).length,
        1,
      );

      // Once the owner's offer settles, both owner routines remain at the top (controller tier, newest first).
      await db
        .prepare("UPDATE reward_offers SET state='settled' WHERE program_id=? AND offer_id=?")
        .bind(programId, "offer_owner_routine_01")
        .run();
      const postSettlePage1 = await catalogue.list(memberActor, songKey, null);
      assert.equal(postSettlePage1.page.choices.length, 20);
      assert.ok(postSettlePage1.page.cursor !== null);
      assert.equal(postSettlePage1.page.choices[0]!.reference?.id, ownerPlainRef);
      assert.equal(postSettlePage1.page.choices[0]!.offerId, null);
      assert.equal(postSettlePage1.page.choices[1]!.reference?.id, ownerRewardedRef);
      assert.equal(postSettlePage1.page.choices[1]!.offerId, null);

      // 9. An orphaned offer selection with no matching reward_offers row fails closed (409 dance_offer_changed).
      await db
        .prepare("DELETE FROM dance_host_selections WHERE community_id=? AND song_key=?")
        .bind(communityId, songKey)
        .run();
      const orphanSel: DanceSelectedSong = {
        ...structuredClone(ordinaryRes.body.selected),
        offerProgramId: programId,
        offer: {
          offerId: "offer_orphaned_01",
          offerIdCommitment: danceOfferId(v2Bundle.source.domain, "offer_orphaned_01"),
          inputHash: hashText("orphan-input"),
          sourceHash: v2Bundle.source.sourceHash,
          opensAtMs: nowMs - 60_000,
          cutoffAtMs: nowMs + 600_000,
        },
      };
      await db
        .prepare(
          "INSERT INTO dance_host_selections(community_id,song_key,reference_id,offer_id,revision,body_json) VALUES(?,?,'',?,1,?)",
        )
        .bind(communityId, songKey, "offer_orphaned_01", canonical(orphanSel))
        .run();
      await assert.rejects(
        catalogue.list(memberActor, songKey, null),
        /dance_offer_changed/,
      );
    } finally {
      await dispose();
    }
  },
);
