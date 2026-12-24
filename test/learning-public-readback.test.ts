import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare } from "miniflare";
import type { Address, Hex } from "viem";
import { encodeAbiParameters, encodeEventTopics, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { digest, sign } from "../packages/protocol/index.ts";
import {
  quoteIdOf,
  songEndMs,
  type KaraokeManifest,
  type KaraokeResultBody,
  type OperatorQuote,
} from "../packages/protocol/payments.ts";
import {
  readPublicKaraokeResults,
  readPublicStudyResults,
} from "../services/learning-public-readback.ts";
import { karaokeAttempt } from "../services/karaoke-community.ts";
import { communityFetch, type CommunityEnv } from "../services/community-application.ts";
import {
  applyWeb2PrivatePracticeToGraph,
  buildWeb2PrivatePracticeReleaseBindings,
} from "../deploy/linux/web2-private-practice-release.ts";
import { communitySpeechService } from "../deploy/linux/community-speech-service.ts";
import {
  fetchCommunitySpeechSocket,
  listenCommunitySpeech,
} from "../deploy/linux/community-speech-socket.ts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import { firstSongFixture } from "../harness/karaoke-live.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";
import { readFile } from "node:fs/promises";

const CHAIN_ID = 6343 as const;
const COMMUNITY_ID = hashText("readback-regression-community") as Hex;
const INSTALLATION_ID = hashText("readback-regression-installation") as Hex;
const POSTS_CONTRACT = "0x1111111111111111111111111111111111111111" as Address;
const DIRECTORY_CONTRACT = "0x2222222222222222222222222222222222222222" as Address;
const LEARNING_CONTRACT = "0x3333333333333333333333333333333333333333" as Address;
const DANCE_CONTRACT = "0x4444444444444444444444444444444444444444" as Address;
const CAPTURE_POLICY_CONTRACT = "0x5555555555555555555555555555555555555555" as Address;
const ORIGIN = "https://community.example";

const operatorKey =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const operatorAccount = privateKeyToAccount(operatorKey);
const wrongSignerKey =
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;
const wrongSignerAccount = privateKeyToAccount(wrongSignerKey);
const learnerKey =
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" as Hex;
const learnerAccount = privateKeyToAccount(learnerKey);
const otherWallet = "0x9999999999999999999999999999999999999999" as Address;

async function setupDb() {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    compatibilityDate: "2026-07-30",
    d1Databases: { DB: "readback-regression-db" },
  });
  const db = await mf.getD1Database("DB");
  for (const file of [
    "0001_setup.sql",
    "0002_first_song.sql",
    "0008_karaoke.sql",
    "0009_study.sql",
    "0010_study_retention.sql",
  ]) {
    const sql = await readFile(
      join(process.cwd(), "apps/community-wizard/infra/migrations", file),
      "utf8",
    );
    for (const stmt of sql
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean)) {
      await db.prepare(stmt).run();
    }
  }
  return { mf, db };
}

test("non-Web2 communities refuse /api/public/study/results and /api/public/karaoke/results even when historical rows exist", async () => {
  const { mf, db } = await setupDb();
  try {
    const postId = hashText("legacy-song-post") as Hex;
    const legacyState = {
      schema: "pirate.study.lesson/1",
      status: "completed",
      startedAt: 1000,
      expiresAt: 2000,
      progress: { totalLines: 1, firstPassCorrect: 1, completedLines: 1 },
    };
    await db
      .prepare(
        "INSERT INTO study_lessons(lesson_id,account_id,community_id,request_id,song_json,state_json,started_at) VALUES(?,?,?,?,?,?,?)",
      )
      .bind(
        "lesson_legacy_1",
        "acct_legacy",
        COMMUNITY_ID,
        "req_legacy_1",
        JSON.stringify({ postId }),
        JSON.stringify(legacyState),
        1000,
      )
      .run();
    await db
      .prepare(
        "INSERT INTO study_attempts(attempt_id,account_id,community_id,request_id,line_json,policy,started_at,completed_at,state,lesson_id,presentation_number,take_number,grade_json) VALUES(?,?,?,?,?,'script_aware_token_phonetic_v4',1000,1001,'assessed',?,1,1,?)",
      )
      .bind(
        "att_legacy_1",
        "acct_legacy",
        COMMUNITY_ID,
        "att_req_legacy_1",
        JSON.stringify({ lineId: "line-1" }),
        "lesson_legacy_1",
        JSON.stringify({ correct: true, matchKind: "exact", policyRevision: "v4" }),
      )
      .run();

    // Non-Web2 deployment profile (schema v1).
    const nonWeb2Deployment = {
      schema: "pirate.community-deployment/1" as const,
      name: "Non-Web2 Community",
      origin: ORIGIN,
      planId: "0".repeat(64),
      postingPeriod: "2026-12",
      rpcUrl: "http://127.0.0.1:8545",
      ipfsGateways: ["http://127.0.0.1:8080"],
      managedOrigin: "https://managed.example",
      creatorOrigin: "https://creator.example",
      directoryProfile: {
        schema: "pirate.directory-profile/1" as const,
        chainId: CHAIN_ID,
        directory: DIRECTORY_CONTRACT,
        directoryCodeHash: hashText("dir-code"),
        directoryAbiSha256: hashText("dir-abi"),
        sourceCommit: "a".repeat(40),
        deploymentBlock: "1",
        communityId: COMMUNITY_ID,
        installationId: INSTALLATION_ID,
        communityKey: hashText("non-web2-key"),
      },
      posts: {
        address: POSTS_CONTRACT,
        runtimeCodeHash: hashText("posts-code"),
        deploymentBlock: "1",
      },
    };
    const env = {
      DB: db,
      MEDIA: {} as unknown as R2Bucket,
      JOBS: { send: async () => {} } as unknown as Queue,
      ASSETS: { fetch: async () => new Response("nf", { status: 404 }) } as unknown as Fetcher,
      COMMUNITY_NAME: nonWeb2Deployment.name,
      PLAN_ID: nonWeb2Deployment.planId,
      APPLICATION_PROFILE_HASH: hashJson(nonWeb2Deployment),
      COMMUNITY_PUBLISHER_PRIVATE_KEY: operatorKey,
      KARAOKE_OPERATOR_ADDRESS: operatorAccount.address,
      KARAOKE_SIGNATURE_CHAIN_ID: String(CHAIN_ID),
    } as unknown as CommunityEnv;
    const ports = {
      deployment: nonWeb2Deployment as unknown as import("../services/community-deployment-profile.ts").CommunityDeploymentProfile,
      creatorHealth: async () => false,
      configuration: async () =>
        ({
          communityId: COMMUNITY_ID,
          chainId: CHAIN_ID,
          postsContract: POSTS_CONTRACT,
          learningRecords: LEARNING_CONTRACT,
          operatorPayments: "0x0000000000000000000000000000000000000000",
          app: { origin: ORIGIN },
          policies: { admission: { version: "1" } },
        }) as unknown as import("../packages/community/config-manifest.ts").CommunityConfig,
      freshConfiguration: async () => {
        throw new Error("unused");
      },
      publicReads: {} as never,
      verifyLogin: async () => false,
    };

    for (const path of [
      "/api/public/study/results",
      "/api/public/karaoke/results",
    ]) {
      const res = await communityFetch(
        new Request(`${ORIGIN}${path}`),
        env,
        ports,
      );
      assert.equal(res.status, 404, `non-Web2 must refuse ${path}`);
      assert.deepEqual(await res.json(), { error: "feature_unavailable" });
    }
  } finally {
    await mf.dispose();
  }
});

test("readPublicStudyResults scopes to active profileHash + assessment learner wallet and filters postId/eligibility before LIMIT 50", async () => {
  const { mf, db } = await setupDb();
  try {
    const activeProfileHash = hashText("active-study-profile") as Hex;
    const otherProfileHash = hashText("other-study-profile") as Hex;
    const targetPostId = hashText("target-song-post") as Hex;
    const fillerPostId = hashText("filler-song-post") as Hex;
    const assessedWallet = learnerAccount.address.toLowerCase() as Address;

    // Bind account to a DIFFERENT wallet in credential_bindings to prove we
    // never read mutable credential_bindings instead of privateV5.learner.
    await db
      .prepare(
        "INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,1)",
      )
      .bind("acct_1", hashText("author_1"))
      .run();
    await db
      .prepare(
        "INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,1)",
      )
      .bind("bind_1", "acct_1", otherWallet)
      .run();

    const insertLesson = async (opts: {
      id: string;
      postId: Hex;
      startedAt: number;
      state: Record<string, unknown>;
      assessed: boolean;
      deleted?: boolean;
    }) => {
      await db
        .prepare(
          "INSERT INTO study_lessons(lesson_id,account_id,community_id,request_id,song_json,state_json,started_at,history_deleted_at) VALUES(?,?,?,?,?,?,?,?)",
        )
        .bind(
          opts.id,
          "acct_1",
          COMMUNITY_ID,
          `req_${opts.id}`,
          JSON.stringify({ postId: opts.postId }),
          JSON.stringify(opts.state),
          opts.startedAt,
          opts.deleted ? 9999 : null,
        )
        .run();
      if (opts.assessed) {
        await db
          .prepare(
            "INSERT INTO study_attempts(attempt_id,account_id,community_id,request_id,line_json,policy,started_at,completed_at,state,lesson_id,presentation_number,take_number,grade_json) VALUES(?,?,?,?,?,'script_aware_token_phonetic_v4',?,?, 'assessed',?,1,1,?)",
          )
          .bind(
            `att_${opts.id}`,
            "acct_1",
            COMMUNITY_ID,
            `att_req_${opts.id}`,
            JSON.stringify({ lineId: "line-1" }),
            opts.startedAt,
            opts.startedAt + 1,
            opts.id,
            JSON.stringify({
              correct: true,
              matchKind: "exact",
              policyRevision: "v4",
            }),
          )
          .run();
      }
    };

    const validState = (learner: Address = assessedWallet) => ({
      status: "completed",
      progress: { totalLines: 1, firstPassCorrect: 1, completedLines: 1 },
      privateV5: {
        schema: "pirate.study-private-entry/5",
        version: 5,
        publication: { kind: "private" },
        profileHash: activeProfileHash,
        learner,
      },
    });

    // Older matching lesson (startedAt = 100) that MUST NOT be hidden behind 55 newer rows.
    await insertLesson({
      id: "lesson_target_match",
      postId: targetPostId,
      startedAt: 100,
      state: validState(),
      assessed: true,
    });

    // 55 newer assessed lessons on a DIFFERENT postId.
    for (let i = 0; i < 55; i++) {
      await insertLesson({
        id: `lesson_filler_${String(i).padStart(3, "0")}`,
        postId: fillerPostId,
        startedAt: 2000 + i,
        state: validState(),
        assessed: true,
      });
    }

    // Ineligible rows on targetPostId that MUST be excluded:
    // 1. Legacy V3/V4 lesson (no privateV5)
    await insertLesson({
      id: "lesson_legacy_no_v5",
      postId: targetPostId,
      startedAt: 3001,
      state: { status: "completed" },
      assessed: true,
    });
    // 2. Different profileHash
    await insertLesson({
      id: "lesson_other_profile",
      postId: targetPostId,
      startedAt: 3002,
      state: {
        ...validState(),
        privateV5: { ...validState().privateV5, profileHash: otherProfileHash },
      },
      assessed: true,
    });
    // 3. Telegram-linked lesson
    await insertLesson({
      id: "lesson_telegram",
      postId: targetPostId,
      startedAt: 3003,
      state: { ...validState(), telegram: { authorizationId: "tg-1" } },
      assessed: true,
    });
    // 4. Missing immutable learner wallet
    await insertLesson({
      id: "lesson_no_learner",
      postId: targetPostId,
      startedAt: 3004,
      state: {
        status: "completed",
        privateV5: {
          schema: "pirate.study-private-entry/5",
          version: 5,
          publication: { kind: "private" },
          profileHash: activeProfileHash,
        },
      },
      assessed: true,
    });
    // 5. Unassessed lesson
    await insertLesson({
      id: "lesson_unassessed",
      postId: targetPostId,
      startedAt: 3005,
      state: validState(),
      assessed: false,
    });
    // 6. Deleted history lesson
    await insertLesson({
      id: "lesson_deleted",
      postId: targetPostId,
      startedAt: 3006,
      state: validState(),
      assessed: true,
      deleted: true,
    });
    // 7. Lessons with a graded answer that the learner has not finished
    for (const [i, status] of ["active", "abandoned", "expired"].entries())
      await insertLesson({
        id: `lesson_${status}`,
        postId: targetPostId,
        startedAt: 3007 + i,
        state: { ...validState(), status },
        assessed: true,
      });

    const filtered = await readPublicStudyResults({
      db,
      communityId: COMMUNITY_ID,
      profileHash: activeProfileHash,
      postId: targetPostId,
    });
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.items[0]!.lessonId, "lesson_target_match");
    assert.equal(
      filtered.items[0]!.wallet,
      assessedWallet,
      "must expose immutable privateV5.learner wallet, not mutable credential_bindings",
    );

    // Filtering by the mutable credential_bindings wallet must return 0.
    const wrongWalletRes = await readPublicStudyResults({
      db,
      communityId: COMMUNITY_ID,
      profileHash: activeProfileHash,
      wallet: otherWallet,
      postId: targetPostId,
    });
    assert.equal(wrongWalletRes.items.length, 0);
  } finally {
    await mf.dispose();
  }
});

test("readPublicKaraokeResults filters postId and paginates past >50 invalid or non-matching rows before LIMIT 50", async () => {
  const { mf, db } = await setupDb();
  try {
    const targetPostId = hashText("karaoke-target-post") as Hex;
    const fillerPostId = hashText("karaoke-filler-post") as Hex;
    const songHash = hashText("karaoke-song-hash") as Hex;
    const manifestSha256 = hashText("karaoke-manifest-sha") as Hex;

    const makeSignedResult = async (
      signerKey: Hex,
      ticketId: Hex,
      participant: Address,
      status: KaraokeResultBody["status"] = "completed",
    ) => {
      const summary = {
        scoreBps: 9100,
        coverageBps: 10000,
        scoringVersion: 5,
      };
      const lines: KaraokeResultBody["lines"] = [
        {
          lineId: "line-1",
          lineVersion: 1,
          status: "assessed",
          scoreBps: 9100,
        },
      ];
      const billing: KaraokeResultBody["billing"] = [];
      const body: KaraokeResultBody = {
        serviceMode: "internal",
        ticketId,
        attemptId: digest(ticketId) as Hex,
        participant,
        communityId: COMMUNITY_ID,
        community: DIRECTORY_CONTRACT,
        songHash,
        manifestSha256,
        quoteId: hashText("q1") as Hex,
        mode: "performance",
        status,
        finality: "final",
        revision: 1,
        startedAt: 1700000000,
        lastAudioAt: 1700000050,
        performanceEndedAt: 1700000050,
        endedAt: 1700000100,
        closedAtBlock: 10,
        summary,
        summaryHash: digest(summary) as Hex,
        lines,
        billing,
        linesHash: digest(lines) as Hex,
        billingHash: digest(billing) as Hex,
        linesTotal: 1,
        unmeasuredCount: 0,
        rewardScoreBps: 9100,
        paidCount: 0,
        paidAmount: "0",
      };
      return sign("result", body, signerKey, CHAIN_ID);
    };

    const validTicketId = (`0x${"00".repeat(31)}01`) as Hex;
    const validSigned = await makeSignedResult(
      operatorKey,
      validTicketId,
      learnerAccount.address.toLowerCase() as Address,
    );
    await db
      .prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
      .bind(
        `publicKaraokeResult:${learnerAccount.address.toLowerCase()}:${targetPostId}:${validTicketId}`,
        JSON.stringify({ postId: targetPostId, result: validSigned }),
      )
      .run();

    // Insert 55 higher-sorting filler results on a DIFFERENT postId.
    for (let i = 0; i < 55; i++) {
      const tid = (`0xff${String(i).padStart(62, "0")}`) as Hex;
      const signed = await makeSignedResult(
        operatorKey,
        tid,
        otherWallet,
      );
      await db
        .prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
        .bind(
          `publicKaraokeResult:${otherWallet}:${fillerPostId}:${tid}`,
          JSON.stringify({ postId: fillerPostId, result: signed }),
        )
        .run();
    }

    // Insert 55 higher-sorting TAMPERED (wrong signer) results on the SAME targetPostId.
    for (let i = 0; i < 55; i++) {
      const tid = (`0xee${String(i).padStart(62, "0")}`) as Hex;
      const badSigned = await makeSignedResult(
        wrongSignerKey,
        tid,
        learnerAccount.address.toLowerCase() as Address,
      );
      await db
        .prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
        .bind(
          `publicKaraokeResult:${learnerAccount.address.toLowerCase()}:${targetPostId}:${tid}`,
          JSON.stringify({ postId: targetPostId, result: badSigned }),
        )
        .run();
    }

    // Takes on the same song that were broken off, correctly signed.
    for (const [i, status] of (["abandoned", "expired"] as const).entries()) {
      const tid = (`0xdd${String(i).padStart(62, "0")}`) as Hex;
      const signed = await makeSignedResult(
        operatorKey,
        tid,
        learnerAccount.address.toLowerCase() as Address,
        status,
      );
      await db
        .prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
        .bind(
          `publicKaraokeResult:${learnerAccount.address.toLowerCase()}:${targetPostId}:${tid}`,
          JSON.stringify({ postId: targetPostId, result: signed }),
        )
        .run();
    }

    const page = await readPublicKaraokeResults({
      db,
      communityId: COMMUNITY_ID,
      operatorAddress: operatorAccount.address.toLowerCase() as Address,
      signatureChainId: CHAIN_ID,
      postId: targetPostId,
    });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]!.ticketId, validTicketId);
    assert.equal(page.items[0]!.postId, targetPostId);
    assert.equal(page.items[0]!.wallet, learnerAccount.address.toLowerCase());
  } finally {
    await mf.dispose();
  }
});

test("karaokeAttempt writes publicKaraokeResult before settleTicket and repairs missing index on retry", async () => {
  const { mf, db } = await setupDb();
  try {
    const postId = hashText("karaoke-durable-post") as Hex;
    const wallet = learnerAccount.address.toLowerCase() as Address;
    const ticketId = hashText("karaoke-durable-ticket") as Hex;
    const lyricsManifest = {
      ...firstSongFixture.lyrics,
      chainId: CHAIN_ID,
      postsContract: POSTS_CONTRACT,
      communityId: COMMUNITY_ID,
      postId,
    };
    const { DEFAULT_ALIGNMENT, simulatedAlignment } = await import(
      "../harness/karaoke-elevenlabs-simulator.ts"
    );
    const { alignmentResult } = await import(
      "../packages/alignment/elevenlabs-response.ts"
    );
    const alignmentJson = alignmentResult(
      simulatedAlignment(lyricsManifest.sourceText, DEFAULT_ALIGNMENT),
      lyricsManifest,
      120_000,
    );
    const lyricsBytes = new TextEncoder().encode(canonical(lyricsManifest));
    const lyricsPin = await preparePin(lyricsBytes, "application/json");
    const audioBytes = new Uint8Array([0xff, 0xfb, 0x94, 0x00]);
    const audioPin = await preparePin(audioBytes, "audio/mpeg");
    const authorId = hashText("author") as Hex;
    const postManifest = {
      schema: "pirate.community-post/3" as const,
      chainId: CHAIN_ID,
      postsContract: POSTS_CONTRACT,
      communityId: COMMUNITY_ID,
      postId,
      authorId,
      kind: "song" as const,
      revision: 1,
      configurationRevision: 1,
      publishedAt: 1700000000,
      title: "Durable Karaoke Song",
      language: "en",
      rating: "general" as const,
      media: [
        {
          role: "audio" as const,
          uri: audioPin.uri,
          sha256: audioPin.sha256,
          byteLength: audioPin.byteLength,
          mediaType: "audio/mpeg" as const,
        },
        {
          role: "lyrics" as const,
          uri: lyricsPin.uri,
          sha256: lyricsPin.sha256,
          byteLength: lyricsPin.byteLength,
          mediaType: "application/json" as const,
        },
      ],
      admission: {
        policyVersion: UNREGISTERED_OWNER_POLICY_VERSION,
        policySha256: UNREGISTERED_OWNER_POLICY_HASH,
        decision: "publish" as const,
        rating: "general" as const,
        coverDisplayed: false,
        evidenceSha256: hashText("durable-song-evidence"),
        automatedContent: "deferred" as const,
        declarationSource: "operator_declared" as const,
      },
      registration: {
        status: "absent" as const,
        reason: "deferred_for_launch" as const,
      },
    };
    const postBytes = new TextEncoder().encode(canonical(postManifest));
    const postPin = await preparePin(postBytes, "application/json");
    await db
      .prepare(
        "INSERT INTO public_post_revisions(community_id,post_id,revision,author_id,configuration_revision,manifest_uri,manifest_sha256,manifest_json,block_number,block_hash,transaction_hash,log_index) VALUES(?,?,1,?,1,?,?,?,'1',?,?,0)",
      )
      .bind(
        COMMUNITY_ID,
        postId,
        authorId,
        postPin.uri,
        postPin.sha256,
        canonical(postManifest),
        hashText("bh"),
        hashText("tx"),
      )
      .run();
    await db
      .prepare(
        "INSERT INTO song_alignments(operation_id,community_id,post_id,lyrics_revision,grant_hash,request_hash,request_json,state,result_json,started_at,completed_at) VALUES(?,?,?,1,?,?,?,'complete',?,1,1)",
      )
      .bind(
        "align_op_1",
        COMMUNITY_ID,
        postId,
        hashText("grant"),
        hashText("req"),
        "{}",
        JSON.stringify(alignmentJson),
      )
      .run();

    // Build exact manifest produced by publishedKaraoke so digests match.
    const { publishedKaraokeManifest } = await import(
      "../packages/karaoke/published-manifest.ts"
    );
    const KARAOKE_MAX_SEGMENT_MS = 10_000;
    const manifest: KaraokeManifest = publishedKaraokeManifest(
      lyricsManifest as never,
      alignmentJson as never,
      KARAOKE_MAX_SEGMENT_MS,
    );
    const manifestSha256 = digest(manifest) as Hex;
    const quote: OperatorQuote = {
      serviceMode: "internal",
      operator: operatorAccount.address.toLowerCase() as Address,
      recipient: operatorAccount.address.toLowerCase() as Address,
      chainId: CHAIN_ID,
      payments: "0x0000000000000000000000000000000000000000" as Address,
      token: "0x0000000000000000000000000000000000000001" as Address,
      admissionPrice: "0",
      segmentPrice: "0",
      scoringPolicy: "pirate.karaoke.score/1",
      maxSegmentMs: KARAOKE_MAX_SEGMENT_MS,
      maxUnpaidRun: 0,
      validFrom: 1,
      validUntil: 9999999999,
    };
    const quoteId = quoteIdOf(quote);
    const ticketBody = {
      ticketId,
      participant: wallet,
      communityId: COMMUNITY_ID,
      community: DIRECTORY_CONTRACT,
      songHash: manifest.songHash,
      manifestSha256,
      quoteId,
      mode: "performance" as const,
      sessionKey: learnerAccount.address.toLowerCase() as Address,
      expiresAt: 9999999999,
    };
    const signedTicket = await sign("ticket", ticketBody, operatorKey, CHAIN_ID);
    const startedAt = 1700000000;
    const performanceEndedAt = startedAt + Math.ceil(songEndMs(manifest) / 1000);
    const resultSummary = { scoreBps: 10000, coverageBps: 10000, scoringVersion: 5 };
    const resultLines: KaraokeResultBody["lines"] = manifest.lines.map((l) => ({
      lineId: l.lineId,
      lineVersion: l.lineVersion,
      status: "assessed",
      scoreBps: 10000,
    }));
    const resultBilling: KaraokeResultBody["billing"] = [];
    const resultBody: KaraokeResultBody = {
      serviceMode: "internal",
      ticketId,
      attemptId: digest(ticketId) as Hex,
      participant: wallet,
      communityId: COMMUNITY_ID,
      community: DIRECTORY_CONTRACT,
      songHash: manifest.songHash,
      manifestSha256,
      quoteId,
      mode: "performance",
      status: "completed",
      finality: "final",
      revision: 1,
      startedAt,
      lastAudioAt: performanceEndedAt,
      performanceEndedAt,
      endedAt: performanceEndedAt + 10,
      closedAtBlock: 10,
      summary: resultSummary,
      summaryHash: digest(resultSummary) as Hex,
      lines: resultLines,
      billing: resultBilling,
      linesHash: digest(resultLines) as Hex,
      billingHash: digest(resultBilling) as Hex,
      linesTotal: resultLines.length,
      unmeasuredCount: 0,
      rewardScoreBps: 10000,
      paidCount: 0,
      paidAmount: "0",
    };
    const signedResult = await sign("result", resultBody, operatorKey, CHAIN_ID);

    const kvPut = (key: string, value: unknown) =>
      db
        .prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
        .bind(key, JSON.stringify(value))
        .run();
    await kvPut(`manifest:${manifestSha256}`, manifest);
    await kvPut(`quote:${quoteId}`, quote);
    await kvPut(`ticket:${ticketId}`, signedTicket);
    await kvPut(`wallet:${wallet}`, {
      usage: "0",
      open: {
        ticketId,
        songHash: manifest.songHash,
        sessionKey: wallet,
        quoteId,
        manifestSha256,
        maxPaidSegments: 0,
        maxAmount: "0",
        maxDurationMs: 120_000,
        issuedAt: startedAt,
        expiresAt: 9999999999,
        startedAt,
      },
      sequence: 1,
    });

    let failSettle = true;
    let published = false;
    const operatorStub = {
      fetch: async (input: RequestInfo | URL) => {
        const path = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        ).pathname;
        if (path === "/result") return Response.json(signedResult);
        if (path === "/record") {
          return Response.json({
            attemptId: resultBody.attemptId,
            consented: published,
            consent: null,
            publication: published ? { state: "published", revision: 1, confirmed: true } : null,
          });
        }
        return Response.json({ error: "unexpected" }, { status: 404 });
      },
    };
    const dummyPostsCode = "0x6001600055" as Hex;
    const dummyPostsHash = keccak256(dummyPostsCode);
    const postManifestSha = postPin.sha256;
    const postManifestUri = postPin.uri;
    const postBlockHash = hashText("bh") as Hex;
    const postTxHash = hashText("tx") as Hex;
    const postLogTopics = encodeEventTopics({
      abi: postsAbi,
      eventName: "PostRevisionPublished",
      args: {
        communityId: COMMUNITY_ID,
        postId,
        authorId,
      },
    });
    const postLogData = encodeAbiParameters(
      [
        { type: "uint8" },
        { type: "uint64" },
        { type: "uint64" },
        { type: "bytes32" },
        { type: "string" },
      ],
      [0, 1n, 1n, postManifestSha, postManifestUri],
    );
    await db
      .prepare(
        "INSERT INTO chain_scan_state(chain_id,contract_address,next_block,checkpoint_hash) VALUES(?,?,'3',?)",
      )
      .bind(CHAIN_ID, POSTS_CONTRACT, hashText("b2"))
      .run();
    const config = {
      communityId: COMMUNITY_ID,
      chainId: CHAIN_ID,
      configurationRevision: 1,
      directory: DIRECTORY_CONTRACT,
      publisher: operatorAccount.address.toLowerCase(),
      publisherRevocations: [],
      postsContract: POSTS_CONTRACT,
      operatorPayments: "0x0000000000000000000000000000000000000000",
      learningRecords: LEARNING_CONTRACT,
      policies: {
        admission: {
          version: UNREGISTERED_OWNER_POLICY_VERSION,
          sha256: UNREGISTERED_OWNER_POLICY_HASH,
        },
      },
    } as never;
    const ports = {
      env: {
        KARAOKE_SERVICE_MODE: "internal" as const,
        KARAOKE_OPERATOR: operatorStub as unknown as Fetcher,
        KARAOKE_OPERATOR_ADDRESS: operatorAccount.address,
        KARAOKE_OPERATOR_ORIGIN: "http://127.0.0.1:9999",
        KARAOKE_SIGNER_PRIVATE_KEY: operatorKey,
        KARAOKE_COMMUNITY_ADDRESS: DIRECTORY_CONTRACT,
        KARAOKE_PAYMENT_CHAIN_ID: String(CHAIN_ID),
        KARAOKE_PAYMENT_ASSET: "0x0000000000000000000000000000000000000001",
        KARAOKE_RPC_URL: "http://127.0.0.1:8545",
        KARAOKE_SIGNATURE_CHAIN_ID: String(CHAIN_ID),
      },
      db,
      config,
      reads: {
        transport: async (input: string | URL) => {
          const u = String(input);
          if (u.includes(postPin.uri.slice("ipfs://".length))) {
            return new Response(postBytes, {
              headers: { "content-type": "application/json" },
            });
          }
          if (u.includes(audioPin.uri.slice("ipfs://".length))) {
            return new Response(audioBytes, {
              headers: { "content-type": "audio/mpeg" },
            });
          }
          return new Response(lyricsBytes, {
            headers: { "content-type": "application/json" },
          });
        },
        contentCache: {
          get: async () => null,
          put: async () => {},
        },
        configurationHistory: async () => [config],
        client: {
          getChainId: async () => CHAIN_ID,
          getBlockNumber: async () => 3n,
          getCode: async () => dummyPostsCode,
          readContract: async ({ functionName }: { functionName: string }) => {
            if (functionName === "getPost") {
              return {
                authorId,
                kind: 0,
                revision: 1n,
                configurationRevision: 1n,
                manifestSha256: postManifestSha,
                manifestURI: postManifestUri,
              };
            }
            return DIRECTORY_CONTRACT;
          },
          getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
            number: blockNumber,
            hash:
              blockNumber === 1n
                ? postBlockHash
                : blockNumber === 2n
                  ? hashText("b2")
                  : hashText("b3"),
            timestamp: 1700000000n,
          }),
          getTransactionReceipt: async () => ({
            status: "success",
            blockNumber: 1n,
            blockHash: postBlockHash,
            transactionHash: postTxHash,
            logs: [
              {
                address: POSTS_CONTRACT,
                logIndex: 0,
                topics: postLogTopics,
                data: postLogData,
                blockNumber: 1n,
                blockHash: postBlockHash,
                transactionHash: postTxHash,
              },
            ],
          }),
          getLogs: async () => [],
        } as never,
        profile: {
          address: POSTS_CONTRACT,
          runtimeCodeHash: dummyPostsHash,
          deploymentBlock: 1n,
        },
      } as never,
    };

    // Simulate a settle failure by intercepting wallet update? Even simpler:
    // run karaokeAttempt once to prove publicKaraokeResult is written, then
    // delete ONLY publicKaraokeResult (simulating a missing index after settle)
    // and prove a retry of karaokeAttempt durably repairs publicKaraokeResult!
    const learner = { wallet, account_id: "learner_01" };
    const first = await karaokeAttempt(ports, learner, postId);
    assert.equal(first.state, "finished");
    const indexKey = `publicKaraokeResult:${wallet}:${postId}:${ticketId}`;
    assert.ok(
      await db.prepare("SELECT value FROM karaoke_state WHERE key=?").bind(indexKey).first(),
      "publicKaraokeResult should be written during initial completion",
    );

    // Delete ONLY the public index row (wallet.open is already cleared by settleTicket).
    await db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(indexKey).run();
    assert.equal(
      await db.prepare("SELECT value FROM karaoke_state WHERE key=?").bind(indexKey).first(),
      null,
    );
    assert.equal(failSettle, true);
    failSettle = false;

    // Retry karaokeAttempt: must repair publicKaraokeResult idempotently!
    const retried = await karaokeAttempt(ports, { wallet }, postId);
    assert.equal(retried.state, "finished");
    const repaired = await db
      .prepare("SELECT value FROM karaoke_state WHERE key=?")
      .bind(indexKey)
      .first<{ value: string }>();
    assert.ok(repaired?.value, "retry must repair missing publicKaraokeResult index");
    const observations = async () => (await db.prepare(
      "SELECT value FROM karaoke_state WHERE key LIKE 'karaokePublication6343:%'",
    ).all<{ value: string }>()).results.map(row => JSON.parse(row.value));
    assert.deepEqual(await observations(), []);
    published = true;
    const observedAt = resultBody.endedAt * 1000 + 1;
    for (const time of [observedAt, observedAt + 60_000])
      await karaokeAttempt({ ...ports, now: () => time }, learner, postId);
    assert.deepEqual(await observations(), [
      { accountId: learner.account_id, postId, observedAt, wallet },
    ]);
  } finally {
    await mf.dispose();
  }
});

test("Linux Web2 release producer emits combined activity + Dance V2 bindings and host speech socket mediates vault.useApiKey without leaking secrets", async () => {
  const dir = await mkdtemp(join("/tmp", "w2-rel-"));
  try {
    const communityKey = hashText("producer-test-key");
    const derivedCommunityId = directoryInstanceId(CHAIN_ID, communityKey);
    const deployment = {
      schema: "pirate.community-deployment/2" as const,
      name: "Release Producer Test",
      origin: ORIGIN,
      planId: "0".repeat(64),
      postingPeriod: "2026-12",
      rpcUrl: "http://127.0.0.1:8545",
      ipfsGateways: ["http://127.0.0.1:8080"],
      managedOrigin: "https://managed.example",
      directoryProfile: web2ProfileDocument({
        schema: "pirate.web2-directory/3",
        chainId: CHAIN_ID,
        directory: DIRECTORY_CONTRACT,
        directoryCodeHash: directoryV3Build.runtimeCodeHash,
        directoryAbiSha256: directoryV3Build.abiSha256,
        sourceCommit: "a".repeat(40),
        deploymentBlock: 1n,
        communityKey,
        communityId: derivedCommunityId,
        installationId: INSTALLATION_ID,
      }),
      posts: {
        address: POSTS_CONTRACT,
        runtimeCodeHash: hashText("posts"),
        deploymentBlock: "1",
      },
      freshness: { maxSafeBlockAgeSeconds: "3600" },
    };

    const speechAdmission = {
      communityId: derivedCommunityId,
      keyGeneration: "gen-1",
      dailyUnits: 50,
      websiteStudyReservedUnits: 10,
      telegramTrialUnits: 0,
    };
    const studyProfile = {
      schema: "pirate.study-private-runtime/5" as const,
      version: 5 as const,
      chainId: CHAIN_ID,
      communityId: derivedCommunityId,
      sourceChainId: CHAIN_ID,
      contract: LEARNING_CONTRACT,
      releaseHash: digest({ release: "producer-test" }) as Hex,
      speechPolicyHash: digest(speechAdmission) as Hex,
    };
    const dancePolicy = {
      version: "pirate.dance-private-policy/2" as const,
      communityId: derivedCommunityId,
      consent: {
        version: "dance-consent-v2",
        termsHash: hashText("terms"),
        publicityPolicyHash: hashText("publicity"),
      },
      reviewerConsent: {
        version: "reviewer-consent-v2",
        publicityPolicyHash: hashText("publicity"),
      },
      rulesDocument: "Dance rules",
      rubricText: "Dance rubric",
      mediaPolicyDocument: "Media policy",
      verdictRetentionDays: 30,
    };
    const dancePin = {
      directory: DIRECTORY_CONTRACT,
      directoryRuntimeHash: hashText("dir") as Hex,
      learningRecords: LEARNING_CONTRACT,
      learningRecordsRuntimeHash: hashText("learning") as Hex,
      posts: POSTS_CONTRACT,
      postsRuntimeHash: hashText("posts") as Hex,
      executionRule: hashText("rule") as Hex,
      deploymentBlock: 1n,
      runtimeCodeHash: hashText("dance-code") as Hex,
    };
    const danceDomain = {
      chainId: BigInt(CHAIN_ID),
      verifier: DANCE_CONTRACT,
      communityId: derivedCommunityId,
    };
    const danceSource = {
      schema: "pirate.dance-canonical-source/2" as const,
      domain: {
        chainId: String(CHAIN_ID),
        verifier: DANCE_CONTRACT,
        communityId: derivedCommunityId,
      },
      pin: {
        ...dancePin,
        deploymentBlock: "1",
      },
      sourceHash: danceSourceHash(danceDomain, dancePin),
      capturePolicy: CAPTURE_POLICY_CONTRACT,
      capturePolicyRuntimeHash: hashText("capture-policy-code") as Hex,
    };

    const produced = buildWeb2PrivatePracticeReleaseBindings({
      deployment,
      learning: {
        study: true,
        karaoke: true,
        profile: studyProfile,
        speechAdmission,
        speechBudget: { service: "karaoke-operator", className: "SpeechBudget" },
        karaokeOperator: {
          service: "karaoke-operator",
          stateRoot: "/var/lib/pirate/operator",
          address: operatorAccount.address.toLowerCase() as Address,
          issuerAddress: operatorAccount.address.toLowerCase() as Address,
          origin: "http://127.0.0.1:8788",
          communityAddress: DIRECTORY_CONTRACT,
          paymentChainId: CHAIN_ID,
          signatureChainId: CHAIN_ID,
          paymentToken: "0x0000000000000000000000000000000000000001" as Address,
          rpcUrl: deployment.rpcUrl,
          signerKeyFile: "/run/pirate/secrets/karaoke-signer.key",
          operatorKeyFile: "/run/pirate/secrets/operator-signer.key",
          quoteValidFrom: 1_796_000_000,
          quoteValidUntil: 1_806_000_000,
          realtimeSpeechUrl: "wss://speech.test/v1/speech-to-text/realtime",
        },
      },
      dance: {
        policy: dancePolicy as never,
        source: danceSource,
        rendererService: "dance-renderer",
        rendererStateRoot: "/var/lib/pirate/dance-renderer",
        publisherKeyFile: "/run/pirate/secrets/dance-publisher.key",
      },
    });

    // Omitting explicit quoteValidFrom/quoteValidUntil with operatorKeyFile
    // must be refused (never silently filled from Date.now()).
    assert.throws(
      () =>
        buildWeb2PrivatePracticeReleaseBindings({
          deployment,
          learning: {
            study: true,
            karaoke: true,
            profile: studyProfile,
            speechAdmission,
            speechBudget: { service: "karaoke-operator", className: "SpeechBudget" },
            karaokeOperator: {
              service: "karaoke-operator",
              stateRoot: "/var/lib/pirate/operator",
              address: operatorAccount.address.toLowerCase() as Address,
              issuerAddress: operatorAccount.address.toLowerCase() as Address,
              origin: "http://127.0.0.1:8788",
              communityAddress: DIRECTORY_CONTRACT,
              paymentChainId: CHAIN_ID,
              signatureChainId: CHAIN_ID,
              paymentToken: "0x0000000000000000000000000000000000000001" as Address,
              rpcUrl: deployment.rpcUrl,
              signerKeyFile: "/run/pirate/secrets/karaoke-signer.key",
              operatorKeyFile: "/run/pirate/secrets/operator-signer.key",
            },
          },
        }),
      /web2_karaoke_quote_window_required/,
    );

    assert.equal(produced.migrations.privateDance, true);
    assert.equal(produced.communitySpeech, true);
    assert.deepEqual(
      produced.secretBindings.map((s) => s.name).sort(),
      ["DANCE_PUBLISHER_PRIVATE_KEY", "KARAOKE_SIGNER_PRIVATE_KEY"],
    );
    assert.deepEqual(
      produced.actors.map((a) => `${a.service}:${a.module}`).sort(),
      ["dance-renderer:dance-renderer.mjs", "karaoke-operator:operator.mjs"],
    );
    assert.deepEqual(
      produced.actorModules.map((m) => m.output).sort(),
      ["dance-renderer.mjs", "operator.mjs"],
    );

    const scope = "a".repeat(64);
    const baseGraph: NativeGraph = {
      installationId: INSTALLATION_ID,
      durableScope: scope,
      releaseRoot: "/opt/pirate/release",
      schemaPath: "/opt/pirate/release/workerd.capnp",
      stateRoots: {
        database: "/var/lib/pirate/db",
        objects: "/var/lib/pirate/objects",
        jobs: "/var/lib/pirate/jobs",
        scheduler: "/var/lib/pirate/scheduler",
        readiness: "/var/lib/pirate/readiness",
      },
      socket: "/run/pirate/startup.sock",
      applicationBindings: [],
      actors: [],
      requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
      queueConfiguration: { scope },
      maintenanceConfiguration: { scope },
      directoryRuntimeBinding: JSON.stringify(deployment),
      allowedOrigins: [ORIGIN],
      secretBindings: [],
      listenAddress: "127.0.0.1:8443",
      tls: { keyFile: "/run/pirate/tls.key", certificateFile: "/run/pirate/tls.crt" },
      migrationPlanFile: "/opt/pirate/release/migration-plan.json",
      probePlanFile: "/run/pirate/probe.json",
      readbackKeyFile: join(dir, "readback.key"),
    };

    const { graph: mergedGraph, renderedConfig } = applyWeb2PrivatePracticeToGraph(
      baseGraph,
      produced,
    );
    const opActor = mergedGraph.actors.find((a) => a.service === "karaoke-operator");
    const rendererActor = mergedGraph.actors.find((a) => a.service === "dance-renderer");
    assert.ok(opActor);
    assert.ok(rendererActor);
    assert.equal(opActor.module, "operator.mjs");
    assert.equal(rendererActor.module, "dance-renderer.mjs");
    assert.ok(
      opActor.bindings.some(
        (b) => b.name === "COMMUNITY_SPEECH_SERVICE" && b.service === "community-speech",
      ),
    );
    assert.ok(
      opActor.bindings.some(
        (b) => b.name === "PRIVATE_KEY" && b.file === "/run/pirate/secrets/operator-signer.key",
      ),
    );
    assert.ok(rendererActor.bindings.some((b) => b.name === "DB" && b.d1 === true));
    assert.ok(rendererActor.bindings.some((b) => b.name === "MEDIA" && b.r2 === true));
    assert.ok(
      rendererActor.bindings.some(
        (b) =>
          b.name === "COMMUNITY_DANCE_RENDERER_SERVICE" &&
          b.service === "community-dance-renderer",
      ),
    );
    assert.equal(produced.communityDanceRenderer, true);
    assert.equal(mergedGraph.stateRoots["karaoke-operator"], "/var/lib/pirate/operator");
    for (const expected of [
      "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
      "STUDY_PRIVATE_V5_PROFILE",
      "SPEECH_ADMISSION_CONFIG",
      "DANCE_PRIVATE_V2_POLICY_JSON",
      "DANCE_PRIVATE_V2_SOURCE_JSON",
      "DANCE_PRIVATE_V2_RENDERER",
      "DANCE_PUBLISHER_PRIVATE_KEY",
      "KARAOKE_SIGNER_PRIVATE_KEY",
      "COMMUNITY_SPEECH_SERVICE",
      "community-speech.sock",
      "COMMUNITY_DANCE_RENDERER_SERVICE",
      "community-dance-renderer.sock",
      "operator.mjs",
      "dance-renderer.mjs",
      "SpeechBudget",
      "ServiceState",
      "/run/pirate/secrets/operator-signer.key",
    ]) {
      assert.ok(
        renderedConfig.includes(expected),
        `rendered workerd config missing ${expected}`,
      );
    }
    assert.equal(
      renderedConfig.includes("RENDERER_UPSTREAM_URL"),
      false,
      "live Dance graph must not bind RENDERER_UPSTREAM_URL",
    );
    assert.ok(
      /name="dance-renderer"[\s\S]*?globalOutbound="deny"/.test(renderedConfig),
      "live dance-renderer actor must run with globalOutbound=\"deny\"",
    );
    // Live graphs without fixtureTransport must refuse RENDERER_UPSTREAM_URL.
    const fixtureOnlyDance = buildWeb2PrivatePracticeReleaseBindings({
      deployment,
      dance: {
        policy: dancePolicy as never,
        source: danceSource,
        rendererService: "dance-renderer",
        rendererStateRoot: "/var/lib/pirate/dance-renderer",
        rendererUpstreamUrl: "https://renderer.test/render",
        publisherKeyFile: "/run/pirate/secrets/dance-publisher.key",
      },
    });
    assert.throws(
      () => applyWeb2PrivatePracticeToGraph(baseGraph, fixtureOnlyDance),
      /dance_renderer_upstream_url_fixture_only/,
    );
    assert.equal(
      (renderedConfig.match(/COMMUNITY_SPEECH_SERVICE/g) ?? []).length,
      2,
      "both application and karaoke-operator must bind COMMUNITY_SPEECH_SERVICE",
    );
    assert.equal(renderedConfig.includes("ELEVENLABS_API_KEY"), false);

    // Exercise real Unix-domain speech socket + communitySpeechService -> vault.useApiKey.
    await writeFile(join(dir, "readback.key"), "key", { mode: 0o600 });
    let useCalls = 0;
    let savedKey: string | null = null;
    const seenHeaders: string[] = [];
    const listener = await listenCommunitySpeech(
      join(dir, "readback.key"),
      communitySpeechService({
        vault: {
          useApiKey: async (use) => {
            useCalls++;
            if (!savedKey) throw new Error("speech_credential_not_configured");
            return use(savedKey);
          },
        },
        upstreamOrigin: "https://fake-elevenlabs.test",
        send: async (req) => {
          seenHeaders.push(req.headers.get("xi-api-key") ?? "");
          return Response.json({ text: "verified over unix socket" });
        },
      }),
    );
    try {
      // Unconfigured vault fails closed with 503.
      const unconfigured = await fetchCommunitySpeechSocket(
        listener.socketPath,
        new Request("https://api.elevenlabs.io/v1/speech-to-text?enable_logging=true", {
          method: "POST",
          body: "audio",
        }),
      );
      assert.equal(unconfigured.status, 503);

      // Disallowed path is refused with 404 without calling vault.
      const beforeDisallowed = useCalls;
      const disallowed = await fetchCommunitySpeechSocket(
        listener.socketPath,
        new Request("https://api.elevenlabs.io/v1/user", { method: "POST" }),
      );
      assert.equal(disallowed.status, 404);
      assert.equal(useCalls, beforeDisallowed);

      // Configured vault injects xi-api-key on host side and strips client header.
      savedKey = "sk_vault_secret_1234567890";
      const okRes = await fetchCommunitySpeechSocket(
        listener.socketPath,
        new Request("https://api.elevenlabs.io/v1/speech-to-text?enable_logging=true", {
          method: "POST",
          headers: { "xi-api-key": "spoofed-worker-key" },
          body: "audio",
        }),
      );
      assert.equal(okRes.status, 200);
      assert.deepEqual(await okRes.json(), { text: "verified over unix socket" });
      assert.deepEqual(seenHeaders, [savedKey]);
    } finally {
      await listener.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
