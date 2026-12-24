// Focused proof for operator-signed private v5 Study results and Web2 song
// reward qualification (amended D2, conditions 1-6, source pinning, and legacy
// compatibility).
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import { type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  privateStudyV5Fixture,
  json,
  path,
  recording,
} from "./study-private-v5-runtime-fixture.ts";
import {
  canonical,
  digest,
  sign,
  verify,
  type Signed,
} from "../packages/protocol/index.ts";
import {
  packStudyOutcomes,
  studyExercisesHash,
  unpackStudyOutcomes,
  type StudyOutcome,
} from "../packages/protocol/learning-results-v3.ts";
import {
  rewardScore,
  type KaraokeResultBody,
  type LineOutcome,
} from "../packages/protocol/payments.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  STUDY_AUTH_HEADER,
  authorizeStudyRequest,
} from "../packages/study/operator-auth.ts";
import {
  STUDY_V5_REWARD_RESULT_PREFIX,
  STUDY_V5_RESULT_SCHEMA,
  STUDY_V5_RESULT_SIGNING_KIND,
  qualifiesStudyV5Outcomes,
  studyV5RewardResultKey,
  validateStudyPrivateV5ResultBody,
  type StudyPrivateV5Binding,
  type StudyPrivateV5ResultBody,
} from "../packages/study/private-v5.ts";
import type { StudyAttempt } from "../packages/study/contracts.ts";
import type {
  StudyLesson,
  StudyLessonSubmission,
} from "../packages/study/lesson.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import type {
  RewardChain,
  RewardVerificationProvider,
  RewardsProfile,
} from "../packages/rewards/contracts.ts";
import { RewardOffers } from "../packages/rewards/offers.ts";
import { RewardStore } from "../packages/rewards/store.ts";
import { fetchPrivateStudyV5Result } from "../services/study-operator-client.ts";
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
  communityScheduled,
  type CommunityEnv,
} from "../services/community-application.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import {
  readPublicKaraokeResults,
  readPublicStudyResults,
} from "../services/learning-public-readback.ts";
import { privateStudyV5Result } from "../services/study-v5-operator.ts";
import {
  SCHEDULED_STUDY_REPAIR_BATCH_LIMIT,
  repairScheduledStudyRewardResults,
  web2SimulatedSongRewardSources,
  web2StudyRewardSourceHash,
} from "../services/web2-song-rewards.ts";

const execFileAsync = promisify(execFile);

async function pickFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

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
    d1Databases: { DB: "web2-study-rewards" },
  });
  const db = (await mf.getD1Database("DB")) as unknown as D1Database;
  const migrationDir = "apps/community-wizard/infra/migrations";
  const all = await readdir(migrationDir);
  const selected = web2PrivatePracticeMigrations({
    study: true,
    karaoke: true,
    rewards: true,
  });
  const names = communityMigrations(all, selected);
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
  await initializeWeb2Schema(db, plan, "b".repeat(64));
  return { db, dispose: () => mf.dispose() };
}

async function signedStudyResultRow(input: {
  operatorKey: Hex;
  signatureChainId: number;
  signingKind?: string;
  communityId: Hex;
  postId: Hex;
  songKey: Hex;
  lessonId: string;
  accountId: string;
  learner: Address;
  profileHash: Hex;
  outcomes: StudyOutcome[];
  status?: "completed" | "abandoned" | "expired";
  completedAtSec: number;
  graderRevision?: "script_aware_token_phonetic_v4" | "script_aware_token_phonetic_v5";
}) {
  const packedOutcomes = packStudyOutcomes(input.outcomes).toLowerCase() as Hex;
  const exercisesHash = studyExercisesHash(
    input.outcomes.map((o) => o.sourceOrdinal),
  ).toLowerCase() as Hex;
  const body = {
    schema: STUDY_V5_RESULT_SCHEMA,
    version: 5 as const,
    communityId: input.communityId.toLowerCase() as Hex,
    postId: input.postId.toLowerCase() as Hex,
    songKey: input.songKey.toLowerCase() as Hex,
    lessonId: input.lessonId,
    accountId: input.accountId,
    learner: input.learner.toLowerCase() as Address,
    profileHash: input.profileHash.toLowerCase() as Hex,
    graderRevision: input.graderRevision ?? "script_aware_token_phonetic_v4",
    exercisesHash,
    outcomes: packedOutcomes,
    status: input.status ?? "completed",
    completedAt: input.completedAtSec,
  };
  const signed = await sign(
    input.signingKind ?? STUDY_V5_RESULT_SIGNING_KIND,
    body,
    input.operatorKey,
    input.signatureChainId,
  );
  const key = studyV5RewardResultKey(
    input.learner,
    input.postId,
    input.lessonId,
  );
  return {
    key,
    body,
    signed,
    value: JSON.stringify({
      postId: input.postId.toLowerCase(),
      lessonId: input.lessonId,
      result: signed,
    }),
  };
}

async function signedKaraokeResultRow(input: {
  operatorKey: Hex;
  signatureChainId: number;
  signingKind?: string;
  communityId: Hex;
  communityAddress: Address;
  postId: Hex;
  participant: Address;
  songHash: Hex;
  endedAtSec: number;
  lines: LineOutcome[];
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
    lastAudioAt: input.endedAtSec - 5,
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
    input.signingKind ?? "result",
    body,
    input.operatorKey,
    input.signatureChainId,
  );
  const key = `publicKaraokeResult:${input.participant.toLowerCase()}:${input.postId.toLowerCase()}:${ticketId}`;
  return {
    key,
    ticketId,
    body,
    signed,
    value: JSON.stringify({
      postId: input.postId.toLowerCase(),
      result: signed,
    }),
  };
}

test(
  "private v5 Study operator replays stored speech under binding grader, stamps operator assessedAt, caches idempotently, repairs failed /result fetch, stores no transcripts/audio, and never leaks to public readback",
  { timeout: 180_000 },
  async () => {
    const port = await pickFreePort();
    const f = await privateStudyV5Fixture(port);
    try {
      // Skew operator clock by +3s relative to community clock (within the 5s
      // authorization skew tolerance) so we can prove completedAt comes from
      // the operator's assessedAt, never the community's clock or repair time.
      const operatorClockSkewSec = 3;
      f.store.now = () => Math.floor(f.clock() / 1000) + operatorClockSkewSec;

      const auth = await f.login();
      const { lesson } = await f.start(auth);
      assert.equal(lesson.progress.total, 10);

      const profile = JSON.parse(f.env.STUDY_PRIVATE_V5_PROFILE!);
      const authority = {
        chainId: profile.chainId,
        communityId: profile.communityId,
        contract: profile.contract,
        operator: f.operatorEnv.OPERATOR_ADDRESS as Address,
      };
      const signedResultCall = async (payload: unknown) => {
        const bytes = new TextEncoder().encode(JSON.stringify(payload));
        const authHeader = await authorizeStudyRequest(
          authority,
          "/study/v5/private/result",
          bytes,
          {},
          f.env.KARAOKE_SIGNER_PRIVATE_KEY as Hex,
          Math.floor(f.clock() / 1000),
        );
        return f.operatorCall(
          new Request("http://operator/study/v5/private/result", {
            method: "POST",
            headers: {
              [STUDY_AUTH_HEADER]: authHeader,
              "content-type": "application/json",
            },
            body: bytes,
          }),
        );
      };

      // Extra body fields are refused before any replay.
      const badReq = await signedResultCall({
        lessonId: lesson.lessonId,
        status: "completed",
      });
      assert.equal(badReq.status, 400);
      assert.match(await badReq.text(), /invalid_study_result_request/);

      // Complete all 10 exercises (matching the fixture's 10-unit daily budget).
      const heardTexts: string[] = [];
      let progress: StudyLesson = lesson;
      let stepIndex = 0;
      let expectedFinalAssessedAt = 0;
      let communityCompletedSec = 0;
      while (progress.current) {
        stepIndex += 1;
        f.advance(7_000);
        const opened = await json<{ attempt: StudyAttempt; lesson: StudyLesson }>(
          await f.post(
            path(lesson.lessonId) + "/attempts",
            {
              presentationNumber: progress.current.presentationNumber,
              takeNumber: progress.current.takeNumber,
            },
            auth,
          ),
        );
        f.heard(opened.attempt.line.text);
        heardTexts.push(opened.attempt.line.text);
        // On the final presentation that completes the lesson, drop the
        // /study/v5/private/result response to prove Condition 5 (non-blocking).
        const isCompletingStep =
          progress.progress.resolved === progress.progress.total - 1;
        if (isCompletingStep) {
          f.lose("/study/v5/private/result");
        }
        const submitted = await json<StudyLessonSubmission>(
          await f.call(
            path(lesson.lessonId) +
              "/attempts/" +
              opened.attempt.attemptId +
              "/audio",
            recording(auth),
          ),
        );
        assert.equal(submitted.attempt.state, "assessed");
        if (stepIndex === 1) {
          assert.equal(submitted.lesson.status, "active");
          const incompleteRes = await signedResultCall({
            lessonId: lesson.lessonId,
          });
          assert.equal(incompleteRes.status, 400);
          assert.match(await incompleteRes.text(), /study_lesson_incomplete/);
        }
        if (submitted.lesson.status === "completed") {
          expectedFinalAssessedAt = f.store.now();
          communityCompletedSec = Math.floor(f.clock() / 1000);
        }
        progress = submitted.lesson;
      }
      assert.equal(progress.status, "completed");
      assert.equal(progress.progress.firstPassGraded, 10);
      assert.equal(progress.progress.firstPassCorrect, 10);
      const expectedFirstPass = Array<"correct">(10).fill("correct");

      // Condition 5: failed /result fetch did not block lesson completion,
      // and no reward row exists in karaoke_state yet.
      const beforeRepair = await f.db
        .prepare("SELECT key, value FROM karaoke_state WHERE key >= ? AND key < ?")
        .bind(
          STUDY_V5_REWARD_RESULT_PREFIX,
          STUDY_V5_REWARD_RESULT_PREFIX + "\uffff",
        )
        .all<{ key: string; value: string }>();
      assert.equal(beforeRepair.results.length, 0);

      // Advance clocks (+900s) before repairing via GET /api/study/lessons/:id
      // so completedAt is proved to equal the operator's assessedAt of the final
      // attempt, never the community clock (+3s skew) and never the repair time.
      f.advance(900_000);

      const repairedLesson = await json<StudyLesson>(
        await f.get(path(lesson.lessonId), auth),
      );
      assert.equal(repairedLesson.status, "completed");

      const afterRepair = await f.db
        .prepare("SELECT key, value FROM karaoke_state WHERE key >= ? AND key < ?")
        .bind(
          STUDY_V5_REWARD_RESULT_PREFIX,
          STUDY_V5_REWARD_RESULT_PREFIX + "\uffff",
        )
        .all<{ key: string; value: string }>();
      assert.equal(afterRepair.results.length, 1);
      const savedRow = afterRepair.results[0]!;
      assert.ok(savedRow.key.startsWith(STUDY_V5_REWARD_RESULT_PREFIX));
      assert.ok(!savedRow.key.startsWith("public"));

      const parsedRow = JSON.parse(savedRow.value) as {
        postId: Hex;
        lessonId: string;
        result: Signed<StudyPrivateV5ResultBody>;
      };
      assert.equal(parsedRow.lessonId, lesson.lessonId);
      assert.equal(parsedRow.result.kind, STUDY_V5_RESULT_SIGNING_KIND);

      const sigChainId = Number(
        f.env.KARAOKE_SIGNATURE_CHAIN_ID ??
          f.env.KARAOKE_PAYMENT_CHAIN_ID ??
          f.config.chainId,
      );
      const verified = await verify(
        parsedRow.result,
        STUDY_V5_RESULT_SIGNING_KIND,
        f.operatorEnv.OPERATOR_ADDRESS as Address,
        sigChainId,
      );
      const { body, outcomes } = validateStudyPrivateV5ResultBody(verified);
      assert.equal(body.lessonId, lesson.lessonId);
      assert.equal(body.status, "completed");
      assert.equal(
        body.completedAt,
        expectedFinalAssessedAt,
        "completedAt must equal operator assessedAt of the final assessed attempt",
      );
      assert.notEqual(
        body.completedAt,
        communityCompletedSec,
        "completedAt must not use the community clock",
      );
      assert.notEqual(
        body.completedAt,
        f.store.now(),
        "completedAt must not use the repair call clock",
      );
      assert.equal(body.profileHash, digest(profile));
      assert.deepEqual(
        outcomes.map((o) => o.status),
        expectedFirstPass,
        "first-pass outcomes must match the operator replay",
      );
      assert.equal(qualifiesStudyV5Outcomes(outcomes), true);

      // Condition 6: zero transcript text or audio inside persisted row.
      const serialized = savedRow.value.toLowerCase();
      assert.equal(serialized.includes("transcript"), false);
      for (const line of heardTexts) {
        if (line.length >= 6) {
          assert.equal(
            serialized.includes(line.toLowerCase()),
            false,
            `reward row must not contain transcript text: ${line}`,
          );
        }
      }

      // Condition 3: operator caches under studyV5PrivateResult:<lessonId> and
      // returns byte-for-byte identical signed bytes on repeat calls, even after
      // clock advance and speech-job deletion.
      const cached = privateStudyV5Result(f.store, lesson.lessonId);
      assert.ok(cached);
      assert.equal(canonical(cached), canonical(parsedRow.result));
      f.advance(120_000);
      for (const { key } of f.store.entries("studySpeech:")) {
        f.store.delete(key);
      }
      const repeatRes = await signedResultCall({ lessonId: lesson.lessonId });
      assert.equal(repeatRes.status, 200);
      const repeatJson = await repeatRes.json();
      assert.equal(canonical(repeatJson), canonical(parsedRow.result));

      // Condition 4: readPublicKaraokeResults never returns studyV5RewardResult:
      // rows from karaoke_state, and readPublicStudyResults never reads
      // karaoke_state or exposes the operator-signed studyV5RewardResult: payload
      // (returns 0 once study_lessons history is retained/erased even while
      // studyV5RewardResult: remains intact in karaoke_state).
      const pubKaraoke = await readPublicKaraokeResults({
        db: f.db,
        communityId: f.config.communityId,
        operatorAddress: f.operatorEnv.OPERATOR_ADDRESS as Address,
        signatureChainId: sigChainId,
      });
      assert.equal(pubKaraoke.items.length, 0);
      const pubStudyBeforeRetention = await readPublicStudyResults({
        db: f.db,
        communityId: f.config.communityId,
        profileHash: digest(profile) as Hex,
      });
      assert.equal(
        JSON.stringify(pubStudyBeforeRetention).includes(parsedRow.result.signature),
        false,
      );
      await f.db
        .prepare(
          "UPDATE study_lessons SET state_json='{}', history_deleted_at=? WHERE lesson_id=?",
        )
        .bind(f.clock(), lesson.lessonId)
        .run();
      const pubStudyAfterRetention = await readPublicStudyResults({
        db: f.db,
        communityId: f.config.communityId,
        profileHash: digest(profile) as Hex,
      });
      assert.equal(pubStudyAfterRetention.items.length, 0);

      // Condition 2: unsupported/unreproducible grader revision fails closed
      // with study_grader_revision_unsupported and writes no cached result.
      // The first Record binds studyV5PrivateBinding:<lessonId> without spending speech budget.
      const other = await f.login(6);
      const started2 = await f.start(other);
      assert.equal(
        (
          await f.post(
            `/api/study/lessons/${started2.lesson.lessonId}/attempts`,
            { presentationNumber: 1, takeNumber: 1 },
            other,
          )
        ).status,
        200,
      );
      const bindingKey = "studyV5PrivateBinding:" + started2.lesson.lessonId;
      const bound2 = f.store.get<StudyPrivateV5Binding>(bindingKey);
      assert.ok(bound2);
      const mutatedOffer = {
        ...bound2.offer,
        graderRevision: "script_aware_token_phonetic_v99" as never,
      };
      f.store.set(bindingKey, {
        ...bound2,
        offer: mutatedOffer,
        offerHash: digest(mutatedOffer),
      });
      const unsupportedRes = await signedResultCall({
        lessonId: started2.lesson.lessonId,
      });
      assert.equal(unsupportedRes.status, 400);
      assert.match(
        await unsupportedRes.text(),
        /study_grader_revision_unsupported/,
      );
      assert.equal(
        privateStudyV5Result(f.store, started2.lesson.lessonId),
        undefined,
      );
    } finally {
      await f.dispose();
    }
  },
);

test(
  "cross-domain signing refusal in both directions, amended D2 outcome edge cases, earliest-result dedup, account-wallet mismatch, SQL pushdown past 500 rows, source pinning, legacy compatibility, and Study-only release",
  { timeout: 60_000 },
  async () => {
    const { db, dispose } = await createFreshWeb2Db();
    try {
      const origin = "https://study-rewards.web2-offline.example";
      const communityKey = ("0x" + "51".repeat(32)) as Hex;
      const communityId = directoryInstanceId(6343, communityKey);
      const installationId = ("0x" + "52".repeat(32)) as Hex;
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
      const karaokeOpKey = generatePrivateKey();
      const karaokeOpAccount = privateKeyToAccount(karaokeOpKey);
      const rogueKey = generatePrivateKey();

      const directoryProfile = web2ProfileDocument({
        schema: "pirate.web2-directory/3",
        chainId: 6343,
        directory,
        directoryCodeHash: directoryV3Build.runtimeCodeHash,
        directoryAbiSha256: directoryV3Build.abiSha256,
        sourceCommit: "c".repeat(40),
        deploymentBlock: 1n,
        communityId,
        communityKey,
        installationId,
      });
      const deployment: Web2CommunityDeploymentProfile = {
        schema: "pirate.community-deployment/2",
        origin,
        name: "Offline Study Rewards",
        planId: "web2-study-rewards-offline",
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
        app: { origin, label: "Offline Study Rewards" },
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

      const speechAdmission = {
        communityId,
        keyGeneration: "gen-1",
        dailyUnits: 100,
        websiteStudyReservedUnits: 50,
        telegramTrialUnits: 0,
      };
      const studyProfile = {
        schema: "pirate.study-private-runtime/5" as const,
        version: 5 as const,
        chainId: 6343 as const,
        communityId,
        sourceChainId: 6343 as const,
        contract: studyContract,
        releaseHash: ("0x" + "cd".repeat(32)) as Hex,
        speechPolicyHash: digest(speechAdmission) as Hex,
      };
      const studyProfileHash = digest(studyProfile) as Hex;
      const karaokeSourceHash = ("0x" + "88".repeat(32)) as Hex;
      const studySourceHash = web2StudyRewardSourceHash({
        communityId,
        profileHash: studyProfileHash,
        operatorAddress: karaokeOpAccount.address,
        signatureChainId: 6343,
      });
      assert.notEqual(studySourceHash, karaokeSourceHash);

      const rewardProfileConfig: RewardsProfile = {
        schema: "pirate.manual-rewards/1",
        programId: ("0x" + "ef".repeat(32)) as Hex,
        mode: "simulated",
        chainId: 6343,
        token: tokenAddress,
        decimals: 6,
        operatorWallet: operatorAccount.address.toLowerCase(),
        payoutWallet: payoutWallet.toLowerCase(),
        ticketWallet: ticketWallet.toLowerCase(),
        veryAppId: "offline-web2-study-very",
        rpcUrl: "https://offline.invalid",
        resultSourceHash: karaokeSourceHash,
      };

      // Release builder refuses overlapping Karaoke/Study source hashes.
      const quoteFrom = 1_794_070_000;
      const baseLearning = {
        study: true,
        karaoke: true,
        profile: studyProfile,
        speechAdmission,
        speechBudget: { service: "operator", className: "SpeechBudget" },
        karaokeOperator: {
          service: "operator",
          address: karaokeOpAccount.address,
          origin,
          communityAddress: controller,
          paymentChainId: 6343 as const,
          signatureChainId: 6343,
          paymentToken: tokenAddress,
          rpcUrl: "http://127.0.0.1:8545",
          signerKeyFile: "/tmp/offline-signer.key",
          quoteValidFrom: quoteFrom,
          quoteValidUntil: quoteFrom + 3600,
        },
      };
      assert.throws(
        () =>
          buildWeb2PrivatePracticeReleaseBindings({
            deployment,
            learning: baseLearning,
            rewards: {
              profile: {
                ...rewardProfileConfig,
                resultSourceHash: studySourceHash,
              },
              simulatedPrizeUsdcAtomic: "10000000",
              simulatedVeryBridgeUrl: "https://very-bridge.test/api/v1",
              simulatedVeryVerifierUrl: "https://very-verify.test/api/v1/verify",
            },
          }),
        /web2_reward_result_source_overlap/,
      );
      assert.throws(
        () =>
          web2SimulatedSongRewardSources({
            db,
            config,
            profile: { ...rewardProfileConfig, resultSourceHash: studySourceHash },
            operatorAddress: karaokeOpAccount.address,
            signatureChainId: 6343,
            study: {
              sourceHash: studySourceHash,
              profileHash: studyProfileHash,
              operatorAddress: karaokeOpAccount.address,
              signatureChainId: 6343,
            },
            prizeUsdcAtomic: "10000000",
          }),
        /reward_result_source_overlap/,
      );

      // Combined Study+Karaoke release emits WEB2_REWARDS_STUDY_SOURCE_HASH.
      const release = buildWeb2PrivatePracticeReleaseBindings({
        deployment,
        learning: baseLearning,
        rewards: {
          profile: rewardProfileConfig,
          simulatedPrizeUsdcAtomic: "12000000",
          simulatedVeryBridgeUrl: "https://very-bridge.test/api/v1",
          simulatedVeryVerifierUrl: "https://very-verify.test/api/v1/verify",
        },
      });
      const bindingTexts = Object.fromEntries(
        release.applicationBindings
          .filter((b): b is { name: string; text: string } => "text" in b)
          .map((b) => [b.name, b.text]),
      );
      assert.equal(bindingTexts.WEB2_REWARDS_STUDY_SOURCE_HASH, studySourceHash);

      const postId = ("0x" + "61".repeat(32)) as Hex;
      const otherPostId = ("0x" + "62".repeat(32)) as Hex;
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

      let now = Math.floor(Date.now() / 1000) * 1000;
      const opensAt = now + 60_000;
      const cutoffAt = opensAt + 300_000;

      const env: CommunityEnv = {
        DB: db,
        MEDIA: {} as R2Bucket,
        JOBS: { send: async () => {} } as unknown as Queue<never>,
        ASSETS: {
          fetch: async () => new Response("not found", { status: 404 }),
        } as unknown as Fetcher,
        COMMUNITY_NAME: "Offline Study Rewards",
        PLAN_ID: "web2-study-rewards-offline",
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
        now: () => now,
        rewards: {
          chain: dummyChain,
          verification: {
            open: async () => ({
              id: "v1",
              launchUrl: "veros://verify?sessionId=v1",
            }),
            subject: async () => null,
          } as RewardVerificationProvider,
          songs: async () => [{ title: "Study Reward Song", postId, songKey }],
        },
      };
      const call = (
        urlPath: string,
        init: RequestInit = {},
        customEnv: CommunityEnv = env,
      ) => communityFetch(new Request(`${origin}${urlPath}`, init), customEnv, ports);

      async function signIn(acct: ReturnType<typeof privateKeyToAccount>) {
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
      const authed = (
        user: { cookie: string; csrf: string },
        urlPath: string,
        method = "GET",
        body?: unknown,
        customEnv: CommunityEnv = env,
      ) =>
        call(
          urlPath,
          {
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
          },
          customEnv,
        );

      const operator = await signIn(operatorAccount);

      // Tampered WEB2_REWARDS_STUDY_SOURCE_HASH fails closed (HTTP 503).
      const tamperedRes = await authed(
        operator,
        "/api/operator/rewards",
        "GET",
        undefined,
        {
          ...env,
          WEB2_REWARDS_STUDY_SOURCE_HASH: ("0x" + "99".repeat(32)) as Hex,
        },
      );
      assert.equal(tamperedRes.status, 503);
      assert.match(await tamperedRes.text(), /study_reward_source_changed/);

      // Stray WEB2_REWARDS_STUDY_SOURCE_HASH when Study is disabled fails closed.
      const karaokeOnlyRelease = buildWeb2PrivatePracticeReleaseBindings({
        deployment,
        learning: { ...baseLearning, study: false, karaoke: true },
        rewards: {
          profile: rewardProfileConfig,
          simulatedPrizeUsdcAtomic: "12000000",
          simulatedVeryBridgeUrl: "https://very-bridge.test/api/v1",
          simulatedVeryVerifierUrl: "https://very-verify.test/api/v1/verify",
        },
      });
      const karaokeOnlyTexts = Object.fromEntries(
        karaokeOnlyRelease.applicationBindings
          .filter((b): b is { name: string; text: string } => "text" in b)
          .map((b) => [b.name, b.text]),
      );
      assert.equal(karaokeOnlyTexts.WEB2_REWARDS_STUDY_SOURCE_HASH, undefined);
      const strayRes = await authed(
        operator,
        "/api/operator/rewards",
        "GET",
        undefined,
        {
          ...env,
          ...karaokeOnlyTexts,
          STUDY_RUNTIME: undefined,
          WEB2_REWARDS_STUDY_SOURCE_HASH: studySourceHash,
        },
      );
      assert.equal(strayRes.status, 503);
      assert.match(await strayRes.text(), /study_reward_source_changed/);

      // Attach 3 offers:
      // 1) default (omitted resultSources -> pins [karaokeSourceHash, studySourceHash])
      // 2) explicit Karaoke-only ([karaokeSourceHash])
      // 3) legacy offer (resultSources undefined, seeded directly in SQL)
      const attachDefault = await authed(
        operator,
        "/api/operator/rewards/offers",
        "POST",
        {
          offerId: "offer_study_default_01",
          drawingId: "201",
          songKey,
          opensAt,
          cutoffAt,
          purchaseHash: hashJson({ p: "default-201" }),
          ticketIds: ["201"],
        },
      );
      assert.equal(attachDefault.status, 200, await attachDefault.clone().text());
      const defaultOffer = (await attachDefault.json()) as {
        resultSources: string[];
      };
      assert.deepEqual(defaultOffer.resultSources, [
        karaokeSourceHash,
        studySourceHash,
      ]);

      const attachKarOnly = await authed(
        operator,
        "/api/operator/rewards/offers",
        "POST",
        {
          offerId: "offer_karaoke_only_02",
          drawingId: "202",
          songKey,
          opensAt,
          cutoffAt,
          purchaseHash: hashJson({ p: "kar-only-202" }),
          ticketIds: ["202"],
          resultSources: [karaokeSourceHash],
        },
      );
      assert.equal(attachKarOnly.status, 200);

      const legacyInput = {
        offerId: "offer_legacy_03",
        drawingId: "203",
        songKey,
        cutoffAt,
        purchaseHash: hashJson({ p: "legacy-203" }),
        ticketIds: ["203"],
        opensAt,
      };
      await db
        .prepare(
          `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,opens_at,cutoff_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state)
           VALUES(?,?,?,?,?,?,?,?,?,?,'open')`,
        )
        .bind(
          rewardProfileConfig.programId,
          legacyInput.offerId,
          legacyInput.drawingId,
          songKey,
          opensAt,
          cutoffAt,
          legacyInput.purchaseHash,
          JSON.stringify(legacyInput.ticketIds),
          hashJson(legacyInput),
          JSON.stringify({
            mode: "simulated",
            receiptHash: hashJson({ receipt: "legacy-203" }),
          }),
        )
        .run();

      // Create accounts covering every amended D2 case, cross-domain case,
      // dedup order, mismatch case, and invalid case.
      const mkUser = () => signIn(privateKeyToAccount(generatePrivateKey()));
      const uAllCorrect = await mkUser();
      const uAllIncorrect = await mkUser();
      const uOneUnpaid = await mkUser();
      const uOneUnmeasured = await mkUser();
      const uUnpaidAndUnmeasured = await mkUser();
      const uAnyUnattempted = await mkUser();
      const uAllUnpaid = await mkUser();
      const uAllUnmeasured = await mkUser();
      const uOnlyUnpaidAndUnmeasured = await mkUser();
      const uAbandoned = await mkUser();
      const uExpired = await mkUser();
      const uCrossDomainStudyWithResultKind = await mkUser();
      const uCrossDomainKaraokeWithStudyKind = await mkUser();
      const uStudyEarlierThanKaraoke = await mkUser();
      const uKaraokeEarlierThanStudy = await mkUser();
      const uShadowedWallet = await mkUser();
      const uWrongAccountOnly = await mkUser();
      const uForgedKey = await mkUser();
      const uWrongSong = await mkUser();
      const uBeforeWindow = await mkUser();
      const uAtCutoff = await mkUser();

      const inWindowSec = Math.floor((opensAt + 60_000) / 1000);
      const four = (
        s1: StudyOutcome["status"],
        s2: StudyOutcome["status"],
        s3: StudyOutcome["status"],
        s4: StudyOutcome["status"],
      ): StudyOutcome[] => [
        { sourceOrdinal: 1, status: s1 },
        { sourceOrdinal: 2, status: s2 },
        { sourceOrdinal: 3, status: s3 },
        { sourceOrdinal: 4, status: s4 },
      ];

      // Seed 550 unrelated studyV5RewardResult: rows sorting before real wallets
      // (0x0000000000000000000000000000000000000001..550) to verify SQL pushdown.
      const noiseBatch: D1PreparedStatement[] = [];
      for (let i = 1; i <= 550; i++) {
        const w = ("0x" + i.toString(16).padStart(40, "0")) as Address;
        const k = studyV5RewardResultKey(
          w,
          otherPostId,
          `noise_lesson_${String(i).padStart(4, "0")}`,
        );
        noiseBatch.push(
          db
            .prepare("INSERT INTO karaoke_state(key, value) VALUES(?, ?)")
            .bind(
              k,
              JSON.stringify({
                postId: otherPostId,
                lessonId: `noise_lesson_${String(i).padStart(4, "0")}`,
                result: {
                  kind: STUDY_V5_RESULT_SIGNING_KIND,
                  body: {
                    communityId,
                    songKey: otherSongKey,
                    profileHash: studyProfileHash,
                    status: "completed",
                    completedAt: inWindowSec,
                  },
                  signature: "0x00",
                },
              }),
            ),
        );
      }
      for (let i = 0; i < noiseBatch.length; i += 100) {
        await db.batch(noiseBatch.slice(i, i + 100));
      }

      const insertStudy = async (
        user: { wallet: Address; accountId: string },
        lessonId: string,
        outcomes: StudyOutcome[],
        overrides: Partial<Parameters<typeof signedStudyResultRow>[0]> = {},
      ) => {
        const row = await signedStudyResultRow({
          operatorKey: karaokeOpKey,
          signatureChainId: 6343,
          communityId,
          postId,
          songKey,
          lessonId,
          accountId: user.accountId,
          learner: user.wallet,
          profileHash: studyProfileHash,
          outcomes,
          completedAtSec: inWindowSec,
          ...overrides,
        });
        await db
          .prepare("INSERT INTO karaoke_state(key, value) VALUES(?, ?)")
          .bind(row.key, row.value)
          .run();
        return row;
      };

      const insertKaraoke = async (
        user: { wallet: Address },
        ticketSeed: string,
        endedAtSec: number,
        signingKind = "result",
      ) => {
        const row = await signedKaraokeResultRow({
          operatorKey: karaokeOpKey,
          signatureChainId: 6343,
          signingKind,
          communityId,
          communityAddress: controller,
          postId,
          participant: user.wallet,
          songHash: songKey,
          endedAtSec,
          lines: [
            { lineId: "l1", lineVersion: 1, status: "assessed", scoreBps: 8500 },
          ],
          ticketSeed,
        });
        await db
          .prepare("INSERT INTO karaoke_state(key, value) VALUES(?, ?)")
          .bind(row.key, row.value)
          .run();
        return row;
      };

      // Qualifying amended-D2 rows:
      await insertStudy(uAllCorrect, "lesson_all_correct_01", four("correct", "correct", "correct", "correct"));
      await insertStudy(uAllIncorrect, "lesson_all_incorrect_02", four("incorrect", "incorrect", "incorrect", "incorrect"));
      await insertStudy(uOneUnpaid, "lesson_one_unpaid_03", four("correct", "incorrect", "unpaid", "correct"));
      await insertStudy(uOneUnmeasured, "lesson_one_unmeasured_04", four("incorrect", "unmeasured", "correct", "correct"));
      await insertStudy(uUnpaidAndUnmeasured, "lesson_unpaid_unmeasured_05", four("unpaid", "unmeasured", "incorrect", "unpaid"));

      // Non-qualifying amended-D2 rows:
      await insertStudy(uAnyUnattempted, "lesson_any_unattempted_06", four("correct", "correct", "correct", "unattempted"));
      await insertStudy(uAllUnpaid, "lesson_all_unpaid_07", four("unpaid", "unpaid", "unpaid", "unpaid"));
      await insertStudy(uAllUnmeasured, "lesson_all_unmeasured_08", four("unmeasured", "unmeasured", "unmeasured", "unmeasured"));
      await insertStudy(uOnlyUnpaidAndUnmeasured, "lesson_unpaid_and_unmeasured_09", four("unpaid", "unmeasured", "unpaid", "unmeasured"));
      await insertStudy(uAbandoned, "lesson_abandoned_10", four("correct", "correct", "correct", "correct"), { status: "abandoned" });
      await insertStudy(uExpired, "lesson_expired_11", four("correct", "correct", "correct", "correct"), { status: "expired" });

      // Condition 1: Cross-domain signatures in BOTH directions!
      // Both un-relabeled envelopes (rejected by kind check: untrusted_signer)
      // AND relabeled envelopes carrying the other domain's signature over the
      // exact same body bytes (rejected by EIP-712 domain separation: bad_signature).
      const crossStudyRow = await insertStudy(
        uCrossDomainStudyWithResultKind,
        "lesson_cross_domain_result_12",
        four("correct", "correct", "correct", "correct"),
        { signingKind: "result" },
      );
      await assert.rejects(
        verify(
          crossStudyRow.signed,
          STUDY_V5_RESULT_SIGNING_KIND,
          karaokeOpAccount.address,
          6343,
        ),
        /untrusted_signer/,
      );
      const relabeledCrossStudy = {
        ...crossStudyRow.signed,
        kind: STUDY_V5_RESULT_SIGNING_KIND,
      };
      await assert.rejects(
        verify(
          relabeledCrossStudy,
          STUDY_V5_RESULT_SIGNING_KIND,
          karaokeOpAccount.address,
          6343,
        ),
        /bad_signature/,
      );
      await db
        .prepare("INSERT INTO karaoke_state(key, value) VALUES(?, ?)")
        .bind(
          studyV5RewardResultKey(
            uCrossDomainStudyWithResultKind.wallet,
            postId,
            "lesson_cross_domain_relabeled_12b",
          ),
          JSON.stringify({
            postId,
            lessonId: "lesson_cross_domain_relabeled_12b",
            result: relabeledCrossStudy,
          }),
        )
        .run();

      const crossKaraokeRow = await insertKaraoke(
        uCrossDomainKaraokeWithStudyKind,
        "cross-domain-study-kind",
        inWindowSec,
        STUDY_V5_RESULT_SIGNING_KIND,
      );
      await assert.rejects(
        verify(
          crossKaraokeRow.signed,
          "result",
          karaokeOpAccount.address,
          6343,
        ),
        /untrusted_signer/,
      );
      const relabeledCrossKaraoke = {
        ...crossKaraokeRow.signed,
        kind: "result",
      };
      await assert.rejects(
        verify(
          relabeledCrossKaraoke,
          "result",
          karaokeOpAccount.address,
          6343,
        ),
        /bad_signature/,
      );
      await db
        .prepare("INSERT INTO karaoke_state(key, value) VALUES(?, ?)")
        .bind(
          `publicKaraokeResult:${uCrossDomainKaraokeWithStudyKind.wallet}:${postId}:${digest({ ticket: "cross-domain-relabeled" })}`,
          JSON.stringify({ postId, result: relabeledCrossKaraoke }),
        )
        .run();

      // Earliest-result dedup in BOTH orders across Karaoke + Study:
      const studyFirstRow = await insertStudy(
        uStudyEarlierThanKaraoke,
        "lesson_study_earlier_13",
        four("correct", "correct", "correct", "correct"),
        { completedAtSec: inWindowSec - 10 },
      );
      await insertKaraoke(
        uStudyEarlierThanKaraoke,
        "karaoke-later",
        inWindowSec + 20,
      );

      const karaokeFirstRow = await insertKaraoke(
        uKaraokeEarlierThanStudy,
        "karaoke-earlier",
        inWindowSec - 15,
      );
      await insertStudy(
        uKaraokeEarlierThanStudy,
        "lesson_study_later_14",
        four("correct", "correct", "correct", "correct"),
        { completedAtSec: inWindowSec + 25 },
      );

      // Account-wallet mismatch must NOT shadow a later valid row for the same wallet:
      await insertStudy(
        uShadowedWallet,
        "lesson_bad_account_earlier_15",
        four("correct", "correct", "correct", "correct"),
        {
          accountId: "11111111-1111-4111-8111-111111111111",
          completedAtSec: inWindowSec - 30,
        },
      );
      await insertStudy(
        uShadowedWallet,
        "lesson_good_account_later_16",
        four("correct", "correct", "correct", "correct"),
        { completedAtSec: inWindowSec + 10 },
      );
      await insertStudy(
        uWrongAccountOnly,
        "lesson_wrong_account_only_17",
        four("correct", "correct", "correct", "correct"),
        { accountId: "22222222-2222-4222-8222-222222222222" },
      );

      // Forged signer, wrong song, before opensAt, and at/after cutoffAt:
      await insertStudy(
        uForgedKey,
        "lesson_forged_key_18",
        four("correct", "correct", "correct", "correct"),
        { operatorKey: rogueKey },
      );
      await insertStudy(
        uWrongSong,
        "lesson_wrong_song_19",
        four("correct", "correct", "correct", "correct"),
        { postId: otherPostId, songKey: otherSongKey },
      );
      await insertStudy(
        uBeforeWindow,
        "lesson_before_window_20",
        four("correct", "correct", "correct", "correct"),
        { completedAtSec: Math.floor(opensAt / 1000) - 1 },
      );
      await insertStudy(
        uAtCutoff,
        "lesson_at_cutoff_21",
        four("correct", "correct", "correct", "correct"),
        { completedAtSec: Math.floor(cutoffAt / 1000) },
      );

      // Advance past cutoff and close all 3 offers.
      now = cutoffAt + 5_000;

      const closeDefaultRes = await authed(
        operator,
        "/api/operator/rewards/offers/offer_study_default_01/close",
        "POST",
        {},
      );
      assert.equal(
        closeDefaultRes.status,
        200,
        await closeDefaultRes.clone().text(),
      );
      const closedDefault = (await closeDefaultRes.json()) as {
        state: string;
        entries: Array<{
          accountId: string;
          wallet: string;
          completedAt: number;
          evidenceHash: string;
        }>;
      };
      assert.equal(closedDefault.state, "closed");
      const expectedDefaultAccounts = [
        uAllCorrect.accountId,
        uAllIncorrect.accountId,
        uOneUnpaid.accountId,
        uOneUnmeasured.accountId,
        uUnpaidAndUnmeasured.accountId,
        uStudyEarlierThanKaraoke.accountId,
        uKaraokeEarlierThanStudy.accountId,
        uShadowedWallet.accountId,
      ].sort();
      assert.deepEqual(
        closedDefault.entries.map((e) => e.accountId).sort(),
        expectedDefaultAccounts,
      );
      // Verify earliest-result evidence won in both cross-activity orders!
      const entryStudyFirst = closedDefault.entries.find(
        (e) => e.accountId === uStudyEarlierThanKaraoke.accountId,
      )!;
      assert.equal(
        entryStudyFirst.evidenceHash,
        hashJson({
          schema: "pirate.web2-study-qualifier/1",
          communityId,
          postId,
          lessonId: "lesson_study_earlier_13",
          signature: studyFirstRow.signed.signature,
        }),
      );
      const entryKaraokeFirst = closedDefault.entries.find(
        (e) => e.accountId === uKaraokeEarlierThanStudy.accountId,
      )!;
      assert.equal(
        entryKaraokeFirst.evidenceHash,
        hashJson({
          schema: "pirate.web2-karaoke-qualifier/1",
          communityId,
          postId,
          ticketId: karaokeFirstRow.ticketId,
          signature: karaokeFirstRow.signed.signature,
        }),
      );

      // Offer 2 (explicit Karaoke-only pin) admits ONLY Karaoke qualifiers!
      const closeKarOnlyRes = await authed(
        operator,
        "/api/operator/rewards/offers/offer_karaoke_only_02/close",
        "POST",
        {},
      );
      assert.equal(closeKarOnlyRes.status, 200);
      const closedKarOnly = (await closeKarOnlyRes.json()) as {
        entries: Array<{ accountId: string }>;
      };
      assert.deepEqual(
        closedKarOnly.entries.map((e) => e.accountId).sort(),
        [
          uStudyEarlierThanKaraoke.accountId,
          uKaraokeEarlierThanStudy.accountId,
        ].sort(),
      );

      // Offer 3 (legacy offer without resultSources) stays Karaoke-only!
      const closeLegacyRes = await authed(
        operator,
        "/api/operator/rewards/offers/offer_legacy_03/close",
        "POST",
        {},
      );
      assert.equal(closeLegacyRes.status, 200);
      const closedLegacy = (await closeLegacyRes.json()) as {
        entries: Array<{ accountId: string }>;
      };
      assert.deepEqual(
        closedLegacy.entries.map((e) => e.accountId).sort(),
        [
          uStudyEarlierThanKaraoke.accountId,
          uKaraokeEarlierThanStudy.accountId,
        ].sort(),
      );

      // Study-only release (study: true, karaoke: false, rewards: true):
      const studyOnlyRelease = buildWeb2PrivatePracticeReleaseBindings({
        deployment,
        learning: { ...baseLearning, study: true, karaoke: false },
        rewards: {
          profile: rewardProfileConfig,
          simulatedPrizeUsdcAtomic: "8000000",
          simulatedVeryBridgeUrl: "https://very-bridge.test/api/v1",
          simulatedVeryVerifierUrl: "https://very-verify.test/api/v1/verify",
        },
      });
      const studyOnlyTexts = Object.fromEntries(
        studyOnlyRelease.applicationBindings
          .filter((b): b is { name: string; text: string } => "text" in b)
          .map((b) => [b.name, b.text]),
      );
      assert.equal(
        studyOnlyTexts.WEB2_REWARDS_STUDY_SOURCE_HASH,
        studySourceHash,
      );
      const studyOnlyEnv: CommunityEnv = {
        ...env,
        ...studyOnlyTexts,
      };
      const opens2 = now + 10_000;
      const cutoff2 = opens2 + 60_000;
      const attachStudyOnlyRes = await authed(
        operator,
        "/api/operator/rewards/offers",
        "POST",
        {
          offerId: "offer_study_only_04",
          drawingId: "204",
          songKey,
          opensAt: opens2,
          cutoffAt: cutoff2,
          purchaseHash: hashJson({ p: "study-only-204" }),
          ticketIds: ["204"],
        },
        studyOnlyEnv,
      );
      assert.equal(
        attachStudyOnlyRes.status,
        200,
        await attachStudyOnlyRes.clone().text(),
      );
      const studyOnlyOffer = (await attachStudyOnlyRes.json()) as {
        resultSources: string[];
      };
      assert.deepEqual(studyOnlyOffer.resultSources, [studySourceHash]);

      await insertStudy(
        uAllCorrect,
        "lesson_study_only_win_22",
        four("correct", "incorrect", "unpaid", "correct"),
        { completedAtSec: Math.floor((opens2 + 15_000) / 1000) },
      );
      await insertKaraoke(
        uKaraokeEarlierThanStudy,
        "karaoke-excluded-in-study-only",
        Math.floor((opens2 + 20_000) / 1000),
      );
      now = cutoff2 + 5_000;
      const closeStudyOnlyRes = await authed(
        operator,
        "/api/operator/rewards/offers/offer_study_only_04/close",
        "POST",
        {},
        studyOnlyEnv,
      );
      assert.equal(
        closeStudyOnlyRes.status,
        200,
        await closeStudyOnlyRes.clone().text(),
      );
      const closedStudyOnly = (await closeStudyOnlyRes.json()) as {
        entries: Array<{ accountId: string }>;
      };
      assert.deepEqual(
        closedStudyOnly.entries.map((e) => e.accountId),
        [uAllCorrect.accountId],
      );
    } finally {
      await dispose();
    }
  },
);

test(
  "qualification-time repair recovers completed Study share at close when /result fails at completion and the learner never returns, fails closed on transient operator outage, and skips unbound D1-only study_lessons rows",
  { timeout: 180_000 },
  async () => {
    const port = await pickFreePort();
    const f = await privateStudyV5Fixture(port);
    try {
      // Apply the manual-rewards migrations onto the fixture DB so RewardOffers
      // runs its real attach + close SQL path.
      const rewardMigs = await splitSql(
        "apps/community-wizard/infra/migrations",
        [
          "0011_manual_rewards.sql",
          "0014_reward_closure_snapshots.sql",
          "0024_reward_claim_expiry.sql",
        ],
      );
      for (const mig of rewardMigs) {
        for (const stmt of mig.statements) {
          await f.db.prepare(stmt).run();
        }
      }

      const auth = await f.login();
      const learnerWallet = auth["x-study-account"]!.toLowerCase() as Address;
      const other = await f.login(6);
      const otherWallet = other["x-study-account"]!.toLowerCase() as Address;
      const learnerBinding = await f.db
        .prepare(
          "SELECT account_id FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject=?",
        )
        .bind(learnerWallet)
        .first<{ account_id: string }>();
      const otherBinding = await f.db
        .prepare(
          "SELECT account_id FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject=?",
        )
        .bind(otherWallet)
        .first<{ account_id: string }>();
      assert.ok(learnerBinding?.account_id);
      assert.ok(otherBinding?.account_id);

      const profile = JSON.parse(f.env.STUDY_PRIVATE_V5_PROFILE!);
      const profileHash = digest(profile) as Hex;
      const operatorAddress =
        f.operatorEnv.OPERATOR_ADDRESS.toLowerCase() as Address;
      const sigChainId = Number(
        f.env.KARAOKE_SIGNATURE_CHAIN_ID ??
          f.env.KARAOKE_PAYMENT_CHAIN_ID ??
          f.config.chainId,
      );
      const studySourceHash = web2StudyRewardSourceHash({
        communityId: f.config.communityId,
        profileHash,
        operatorAddress,
        signatureChainId: sigChainId,
      });
      const karaokeSourceHash = ("0x" + "89".repeat(32)) as Hex;
      const rewardProfileConfig: RewardsProfile = {
        schema: "pirate.manual-rewards/1",
        programId: ("0x" + "de".repeat(32)) as Hex,
        mode: "simulated",
        chainId: 6343,
        token: ("0x" + "27".repeat(20)) as Address,
        decimals: 6,
        operatorWallet: ("0x" + "28".repeat(20)) as Address,
        payoutWallet: ("0x" + "33".repeat(20)) as Address,
        ticketWallet: ("0x" + "44".repeat(20)) as Address,
        veryAppId: "offline-repair-very",
        rpcUrl: "https://offline.invalid",
        resultSourceHash: karaokeSourceHash,
      };

      let repairFetchCalls = 0;
      const operatorPorts = {
        binding: f.env.KARAOKE_OPERATOR!,
        issuerKey: f.env.KARAOKE_SIGNER_PRIVATE_KEY as Hex,
        now: f.clock,
        authority: {
          chainId: profile.chainId,
          communityId: profile.communityId,
          contract: profile.contract,
          operator: operatorAddress,
        },
      };
      const sources = web2SimulatedSongRewardSources({
        db: f.db,
        config: f.config,
        profile: rewardProfileConfig,
        operatorAddress,
        signatureChainId: sigChainId,
        study: {
          sourceHash: studySourceHash,
          profileHash,
          operatorAddress,
          signatureChainId: sigChainId,
          fetchResult: async (lessonId: string) => {
            repairFetchCalls += 1;
            return fetchPrivateStudyV5Result(
              operatorPorts,
              lessonId,
              async () => {},
            );
          },
        },
        prizeUsdcAtomic: "10000000",
      });
      const offers = new RewardOffers(
        new RewardStore(f.db, rewardProfileConfig),
        sources,
        f.clock,
      );

      // Attach offer opening in +10s and closing in +300s.
      const opensAt = f.clock() + 10_000;
      const cutoffAt = opensAt + 300_000;
      const { song, lesson } = await f.start(auth);
      const songKey = songKeyOf({
        chainId: song.chainId,
        posts: song.postsContract as Address,
        communityId: song.communityId as Hex,
        postId: song.postId as Hex,
      });
      await offers.attach({
        offerId: "offer_close_repair_01",
        drawingId: "301",
        songKey,
        opensAt,
        cutoffAt,
        purchaseHash: hashJson({ purchase: "close-repair-301" }),
        ticketIds: ["301"],
      });

      // Advance into [opensAt, cutoffAt) and complete all 10 exercises while
      // dropping /study/v5/private/result on the completing submit.
      f.advance(20_000);
      let progress: StudyLesson = lesson;
      while (progress.current) {
        f.advance(3_000);
        const opened = await json<{ attempt: StudyAttempt; lesson: StudyLesson }>(
          await f.post(
            path(lesson.lessonId) + "/attempts",
            {
              presentationNumber: progress.current.presentationNumber,
              takeNumber: progress.current.takeNumber,
            },
            auth,
          ),
        );
        f.heard(opened.attempt.line.text);
        if (progress.progress.resolved === progress.progress.total - 1) {
          f.lose("/study/v5/private/result");
        }
        const submitted = await json<StudyLessonSubmission>(
          await f.call(
            path(lesson.lessonId) +
              "/attempts/" +
              opened.attempt.attemptId +
              "/audio",
            recording(auth),
          ),
        );
        assert.equal(submitted.attempt.state, "assessed");
        progress = submitted.lesson;
      }
      assert.equal(progress.status, "completed");

      // Confirm NO studyV5RewardResult: row was persisted at completion, and
      // the learner NEVER reopens the lesson (no GET /api/study/lessons/:id).
      const beforeCloseRows = await f.db
        .prepare("SELECT key FROM karaoke_state WHERE key >= ? AND key < ?")
        .bind(
          STUDY_V5_REWARD_RESULT_PREFIX,
          STUDY_V5_REWARD_RESULT_PREFIX + "\uffff",
        )
        .all<{ key: string }>();
      assert.equal(beforeCloseRows.results.length, 0);

      // Seed a forged D1-only completed study_lessons row for another account
      // (never bound on operator -> study_lesson_not_bound) to prove permanent
      // operator refusal does not DoS offer close.
      const forgedLessonId = "lesson_forged_d1_only_01";
      await f.db
        .prepare(
          `INSERT INTO study_lessons(lesson_id, account_id, community_id, request_id, song_json, state_json, revision, started_at)
           VALUES(?, ?, ?, ?, ?, ?, 1, ?)`,
        )
        .bind(
          forgedLessonId,
          otherBinding.account_id,
          f.config.communityId,
          "req_forged_d1_only_01",
          JSON.stringify(song),
          JSON.stringify({
            status: "completed",
            completedAt: opensAt + 40_000,
            privateV5: {
              schema: "pirate.study-private-entry/5",
              version: 5,
              publication: { kind: "private" },
              profileHash,
              learner: otherWallet,
            },
          }),
          opensAt + 10_000,
        )
        .run();

      // Advance past cutoff.
      f.advance(cutoffAt - f.clock() + 5_000);

      // Transient operator outage during close MUST fail closed (503) instead
      // of silently closing the offer without the learner's share.
      f.lose("/study/v5/private/result");
      await assert.rejects(
        offers.close("offer_close_repair_01"),
        /study_reward_repair_unavailable/,
      );
      const stillOpen = await f.db
        .prepare("SELECT state FROM reward_offers WHERE offer_id=?")
        .bind("offer_close_repair_01")
        .first<{ state: string }>();
      assert.equal(stillOpen?.state, "open");

      // Once operator recovers, close repairs the missing row without the
      // learner ever returning, counts their exact share, skips the unbound
      // D1-only row (logging one structured line with lessonId and code only),
      // and persists studyV5RewardResult: durably.
      const closeWarnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        closeWarnings.push(args.map((a) => String(a)).join(" "));
      };
      let closed;
      try {
        closed = await offers.close("offer_close_repair_01");
      } finally {
        console.warn = origWarn;
      }
      assert.equal(closed.state, "closed");
      assert.deepEqual(
        closed.entries?.map((e) => e.accountId),
        [learnerBinding.account_id],
      );
      const closeSkipLogs = closeWarnings
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter(
          (entry): entry is Record<string, unknown> =>
            entry !== null &&
            entry.event === "study_reward_result_repair_skipped" &&
            entry.scope === "close",
        );
      assert.equal(closeSkipLogs.length, 1);
      assert.deepEqual(closeSkipLogs[0], {
        event: "study_reward_result_repair_skipped",
        scope: "close",
        lessonId: forgedLessonId,
        code: "study_lesson_not_bound",
      });
      const afterCloseRows = await f.db
        .prepare("SELECT key, value FROM karaoke_state WHERE key >= ? AND key < ?")
        .bind(
          STUDY_V5_REWARD_RESULT_PREFIX,
          STUDY_V5_REWARD_RESULT_PREFIX + "\uffff",
        )
        .all<{ key: string; value: string }>();
      assert.equal(afterCloseRows.results.length, 1);
      assert.equal(
        afterCloseRows.results[0]!.key,
        studyV5RewardResultKey(
          learnerWallet,
          song.postId,
          lesson.lessonId,
        ),
      );
      assert.equal(
        afterCloseRows.results[0]!.value.toLowerCase().includes("transcript"),
        false,
      );

      // Re-reading qualifiers hits karaoke_state directly for the repaired
      // lesson without calling the operator again for that lesson.
      const callsBeforeReread = repairFetchCalls;
      // Remove the forged unbound row so we verify 0 operator calls for the repaired real lesson.
      await f.db
        .prepare("DELETE FROM study_lessons WHERE lesson_id=?")
        .bind(forgedLessonId)
        .run();
      const reread = await sources.qualifiers({
        offerId: "offer_close_repair_01",
        drawingId: "301",
        songKey,
        opensAt,
        cutoffAt,
        purchaseHash: hashJson({ purchase: "close-repair-301" }),
        ticketIds: ["301"],
        resultSources: [karaokeSourceHash, studySourceHash],
      });
      assert.equal(repairFetchCalls, callsBeforeReread);
      assert.deepEqual(
        reread.map((e) => e.accountId),
        [learnerBinding.account_id],
      );
    } finally {
      await f.dispose();
    }
  },
);

test(
  "scheduled maintenance tick repairs missing Study reward results without an offer or returning learner, survives operator outage and later speech-job expiry, and orders bounded batches oldest-first without starving behind permanent refusals",
  { timeout: 180_000 },
  async () => {
    const port = await pickFreePort();
    const f = await privateStudyV5Fixture(port);
    try {
      const rewardMigs = await splitSql(
        "apps/community-wizard/infra/migrations",
        [
          "0011_manual_rewards.sql",
          "0014_reward_closure_snapshots.sql",
          "0024_reward_claim_expiry.sql",
        ],
      );
      for (const mig of rewardMigs) {
        for (const stmt of mig.statements) {
          await f.db.prepare(stmt).run();
        }
      }

      const auth = await f.login();
      const learnerWallet = auth["x-study-account"]!.toLowerCase() as Address;
      const learnerBinding = await f.db
        .prepare(
          "SELECT account_id FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject=?",
        )
        .bind(learnerWallet)
        .first<{ account_id: string }>();
      assert.ok(learnerBinding?.account_id);

      const profile = JSON.parse(f.env.STUDY_PRIVATE_V5_PROFILE!);
      const profileHash = digest(profile) as Hex;
      const operatorAddress =
        f.operatorEnv.OPERATOR_ADDRESS.toLowerCase() as Address;
      const sigChainId = Number(
        f.env.KARAOKE_SIGNATURE_CHAIN_ID ??
          f.env.KARAOKE_PAYMENT_CHAIN_ID ??
          f.config.chainId,
      );
      const studySourceHash = web2StudyRewardSourceHash({
        communityId: f.config.communityId,
        profileHash,
        operatorAddress,
        signatureChainId: sigChainId,
      });
      const karaokeSourceHash = ("0x" + "8a".repeat(32)) as Hex;

      // Build a real Web2 deployment + config + private-practice profile for
      // communityScheduled using the fixture's exact communityId, origin, and
      // Study private-v5 profile (with zero reward offers existing yet).
      const communityKey = ("0x" + "65".repeat(32)) as Hex;
      const installationId = ("0x" + "66".repeat(32)) as Hex;
      const directory = ("0x" + "21".repeat(20)) as Address;
      const web2Deployment: Web2CommunityDeploymentProfile = {
        schema: "pirate.community-deployment/2",
        origin: f.config.app.origin,
        name: "Scheduled Study Repair",
        planId: "web2-study-scheduled-repair",
        postingPeriod: "2026-12",
        rpcUrl: "http://127.0.0.1:8545",
        ipfsGateways: ["https://ipfs.example/ipfs/"],
        managedOrigin: "https://managed.example",
        directoryProfile: {
          schema: "pirate.web2-directory/3",
          chainId: 6343,
          directory,
          directoryCodeHash: directoryV3Build.runtimeCodeHash,
          directoryAbiSha256: directoryV3Build.abiSha256,
          sourceCommit: "d".repeat(40),
          deploymentBlock: "1",
          communityId: f.config.communityId as Hex,
          communityKey,
          installationId,
        },
        posts: {
          address: f.config.postsContract as Address,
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
      const web2Config: CommunityConfig = {
        schema: "pirate.community-config/4",
        chainId: 6343,
        directory,
        communityKey,
        communityId: f.config.communityId as Hex,
        installationId,
        configurationRevision: 2,
        postsContract: f.config.postsContract as Address,
        controller: f.config.controller as Address,
        publisher: f.config.publisher as Address,
        operatorPayments: "0x0000000000000000000000000000000000000000",
        learningRecords: profile.contract as Address,
        app: { origin: f.config.app.origin, label: "Scheduled Study Repair" },
        feed: {
          endpoint: `${f.config.app.origin}/api/feed`,
          signingKeyId: "fixture",
        },
        policies: {
          admission: {
            version: CATALOG_OWNER_POLICY_VERSION,
            sha256: CATALOG_OWNER_POLICY_HASH,
          },
          moderationSigner: ("0x" + "25".repeat(20)) as Address,
          recognition: { ...recognitionBody, sha256: hashJson(recognitionBody) },
        },
        publisherRevocations: [],
      };
      const privatePracticeProfile = {
        schema: "pirate.community-private-practice/1",
        communityId: f.config.communityId,
        installationId,
        deploymentDigest: hashJson(web2Deployment),
        activities: {
          study: { kind: "private-v5", profileHash },
          karaoke: null,
          dance: null,
          rewards: null,
        },
      };

      const opensAt = f.clock() + 10_000;
      const cutoffAt = opensAt + 45 * 86_400_000;
      const { song, lesson } = await f.start(auth);
      const songKey = songKeyOf({
        chainId: song.chainId,
        posts: song.postsContract as Address,
        communityId: song.communityId as Hex,
        postId: song.postId as Hex,
      });

      // Attach a 45-day offer (longer than the 30-day operator speech-job
      // retention window) before the lesson completes.
      const rewardProfileConfig: RewardsProfile = {
        schema: "pirate.manual-rewards/1",
        programId: ("0x" + "df".repeat(32)) as Hex,
        mode: "simulated",
        chainId: 6343,
        token: ("0x" + "27".repeat(20)) as Address,
        decimals: 6,
        operatorWallet: ("0x" + "28".repeat(20)) as Address,
        payoutWallet: ("0x" + "33".repeat(20)) as Address,
        ticketWallet: ("0x" + "44".repeat(20)) as Address,
        veryAppId: "offline-scheduled-repair-very",
        rpcUrl: "https://offline.invalid",
        resultSourceHash: karaokeSourceHash,
      };
      const sources = web2SimulatedSongRewardSources({
        db: f.db,
        config: f.config,
        profile: rewardProfileConfig,
        operatorAddress,
        signatureChainId: sigChainId,
        study: {
          sourceHash: studySourceHash,
          profileHash,
          operatorAddress,
          signatureChainId: sigChainId,
          fetchResult: async () => {
            throw new Error("should_not_call_operator_for_already_repaired_row");
          },
        },
        prizeUsdcAtomic: "10000000",
      });
      const offers = new RewardOffers(
        new RewardStore(f.db, rewardProfileConfig),
        sources,
        f.clock,
      );
      await offers.attach({
        offerId: "offer_scheduled_repair_01",
        drawingId: "401",
        songKey,
        opensAt,
        cutoffAt,
        purchaseHash: hashJson({ purchase: "scheduled-repair-401" }),
        ticketIds: ["401"],
      });

      // Complete the lesson early in the 45-day offer while
      // /study/v5/private/result fails, and clear the operator's result cache
      // to simulate a pre-sign failure so the scheduled tick genuinely replays
      // the stored speech jobs.
      f.advance(20_000);
      let progress: StudyLesson = lesson;
      while (progress.current) {
        f.advance(3_000);
        const opened = await json<{ attempt: StudyAttempt; lesson: StudyLesson }>(
          await f.post(
            path(lesson.lessonId) + "/attempts",
            {
              presentationNumber: progress.current.presentationNumber,
              takeNumber: progress.current.takeNumber,
            },
            auth,
          ),
        );
        f.heard(opened.attempt.line.text);
        if (progress.progress.resolved === progress.progress.total - 1) {
          f.lose("/study/v5/private/result");
        }
        const submitted = await json<StudyLessonSubmission>(
          await f.call(
            path(lesson.lessonId) +
              "/attempts/" +
              opened.attempt.attemptId +
              "/audio",
            recording(auth),
          ),
        );
        assert.equal(submitted.attempt.state, "assessed");
        progress = submitted.lesson;
      }
      assert.equal(progress.status, "completed");
      f.store.delete("studyV5PrivateResult:" + lesson.lessonId);
      assert.equal(privateStudyV5Result(f.store, lesson.lessonId), undefined);

      // No reward row persisted yet, and the learner never returns.
      const beforeTicks = await f.db
        .prepare("SELECT key FROM karaoke_state WHERE key >= ? AND key < ?")
        .bind(
          STUDY_V5_REWARD_RESULT_PREFIX,
          STUDY_V5_REWARD_RESULT_PREFIX + "\uffff",
        )
        .all<{ key: string }>();
      assert.equal(beforeTicks.results.length, 0);

      let failResultCall = true;
      const scheduledOperatorBinding: Fetcher = {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = new Request(input, init);
          // This store is a plain map. The clean-up has its own test.
          if (new URL(req.url).pathname === "/practice-cleanup")
            return Response.json({});
          if (
            failResultCall &&
            new URL(req.url).pathname === "/study/v5/private/result"
          ) {
            throw new Error("operator_transient_timeout");
          }
          return f.operatorCall(req);
        },
      } as Fetcher;

      const web2ScheduledEnv: CommunityEnv = {
        ...(f.env as unknown as CommunityEnv),
        DB: f.db,
        MEDIA: {} as R2Bucket,
        JOBS: { send: async () => {} } as unknown as Queue<never>,
        ASSETS: {
          fetch: async () => new Response("not found", { status: 404 }),
        } as unknown as Fetcher,
        COMMUNITY_NAME: "Scheduled Study Repair",
        PLAN_ID: "web2-study-scheduled-repair",
        APPLICATION_PROFILE_HASH: ("0x" + "aa".repeat(32)) as Hex,
        MANAGED_PROFILE_HASH: ("0x" + "bb".repeat(32)) as Hex,
        COMMUNITY_PUBLISHER_PRIVATE_KEY: generatePrivateKey(),
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(web2Deployment),
        COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify(
          privatePracticeProfile,
        ),
        KARAOKE_OPERATOR: scheduledOperatorBinding,
      };
      const web2ScheduledPorts = {
        deployment: web2Deployment,
        configuration: async () => web2Config,
        freshConfiguration: async () => web2Config,
        verifyLogin: async () => true,
        creatorHealth: async () => false,
        now: f.clock,
      };

      // Tick 1: transient operator outage logs a warning and NEVER fails the tick.
      const tick1Warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        tick1Warnings.push(args.map((a) => String(a)).join(" "));
      };
      try {
        await communityScheduled(web2ScheduledEnv, web2ScheduledPorts);
      } finally {
        console.warn = origWarn;
      }
      const failLogs = tick1Warnings
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter(
          (entry): entry is Record<string, unknown> =>
            entry !== null &&
            entry.event === "study_reward_result_repair_failed" &&
            entry.scope === "scheduled",
        );
      assert.equal(failLogs.length, 1);
      assert.deepEqual(failLogs[0], {
        event: "study_reward_result_repair_failed",
        scope: "scheduled",
        lessonId: lesson.lessonId,
        code: "operator_transient_timeout",
      });
      const afterTick1 = await f.db
        .prepare("SELECT key FROM karaoke_state WHERE key >= ? AND key < ?")
        .bind(
          STUDY_V5_REWARD_RESULT_PREFIX,
          STUDY_V5_REWARD_RESULT_PREFIX + "\uffff",
        )
        .all<{ key: string }>();
      assert.equal(afterTick1.results.length, 0);

      // Tick 2: operator recovers; scheduled tick repairs the row long before
      // 30-day retention expires, without the learner ever returning.
      failResultCall = false;
      f.advance(60_000);
      await communityScheduled(web2ScheduledEnv, web2ScheduledPorts);

      const afterTick2 = await f.db
        .prepare("SELECT key, value FROM karaoke_state WHERE key >= ? AND key < ?")
        .bind(
          STUDY_V5_REWARD_RESULT_PREFIX,
          STUDY_V5_REWARD_RESULT_PREFIX + "\uffff",
        )
        .all<{ key: string; value: string }>();
      assert.equal(afterTick2.results.length, 1);
      assert.equal(
        afterTick2.results[0]!.key,
        studyV5RewardResultKey(learnerWallet, song.postId, lesson.lessonId),
      );
      assert.ok(privateStudyV5Result(f.store, lesson.lessonId));

      // Advance past the 45-day offer cutoff (past 30-day operator speech-job
      // expiry AND 30-day community study_lessons retention), expire operator
      // state, and run scheduled retention so study_lessons.state_json is wiped.
      f.advance(cutoffAt - f.clock() + 5_000);
      for (const prefix of [
        "studySpeech:",
        "studyV5PrivateBinding:",
        "studyV5PrivateResult:",
      ]) {
        for (const { key } of f.store.entries(prefix)) {
          f.store.delete(key);
        }
      }
      await communityScheduled(web2ScheduledEnv, web2ScheduledPorts);
      const retainedRow = await f.db
        .prepare(
          "SELECT state_json, history_deleted_at FROM study_lessons WHERE lesson_id=?",
        )
        .bind(lesson.lessonId)
        .first<{ state_json: string; history_deleted_at: number | null }>();
      assert.equal(retainedRow?.state_json, "{}");
      assert.ok(retainedRow?.history_deleted_at !== null);

      // Close the 45-day offer: the learner's share MUST still be counted from
      // the scheduled-repaired row even though operator data expired and
      // study_lessons history was deleted, without calling the operator again.
      const closed = await offers.close("offer_scheduled_repair_01");
      assert.equal(closed.state, "closed");
      assert.deepEqual(
        closed.entries?.map((e) => e.accountId),
        [learnerBinding.account_id],
      );

      // Remove all reward offers to prove scheduled repair operates whether or
      // not any offer exists, and verify bounded oldest-first batching plus
      // non-starvation behind permanently refused rows (default cap is 50).
      await f.db.prepare("DELETE FROM reward_tickets").run();
      await f.db.prepare("DELETE FROM reward_offers").run();
      const remainingOffers = await f.db
        .prepare("SELECT COUNT(*) AS n FROM reward_offers")
        .first<{ n: number }>();
      assert.equal(remainingOffers?.n, 0);
      assert.equal(SCHEDULED_STUDY_REPAIR_BATCH_LIMIT, 50);
      const batchBaseMs = f.clock() - 60_000;
      const seededLessons = [
        { id: "lesson_batch_refused_01", completedAt: batchBaseMs + 1_000, permanent: true },
        { id: "lesson_batch_refused_02", completedAt: batchBaseMs + 2_000, permanent: true },
        { id: "lesson_batch_refused_03", completedAt: batchBaseMs + 3_000, permanent: true },
        { id: "lesson_batch_valid_04", completedAt: batchBaseMs + 4_000, permanent: false },
        { id: "lesson_batch_valid_05", completedAt: batchBaseMs + 5_000, permanent: false },
      ];
      for (const item of seededLessons) {
        await f.db
          .prepare(
            `INSERT INTO study_lessons(lesson_id, account_id, community_id, request_id, song_json, state_json, revision, started_at)
             VALUES(?, ?, ?, ?, ?, ?, 1, ?)`,
          )
          .bind(
            item.id,
            learnerBinding.account_id,
            f.config.communityId,
            "req_" + item.id,
            JSON.stringify(song),
            JSON.stringify({
              status: "completed",
              completedAt: item.completedAt,
              privateV5: {
                schema: "pirate.study-private-entry/5",
                version: 5,
                publication: { kind: "private" },
                profileHash,
                learner: learnerWallet,
              },
            }),
            item.completedAt - 5_000,
          )
          .run();
      }

      const fetchedOrder: string[] = [];
      const batchFetch = async (id: string) => {
        fetchedOrder.push(id);
        const found = seededLessons.find((x) => x.id === id);
        if (!found || found.permanent) {
          throw new Error("study_lesson_not_bound");
        }
        const row = await signedStudyResultRow({
          operatorKey: f.operatorEnv.PRIVATE_KEY as Hex,
          signatureChainId: sigChainId,
          communityId: f.config.communityId as Hex,
          postId: song.postId as Hex,
          songKey,
          lessonId: id,
          accountId: learnerBinding.account_id,
          learner: learnerWallet,
          profileHash,
          outcomes: [
            { sourceOrdinal: 1, status: "correct" },
            { sourceOrdinal: 2, status: "correct" },
            { sourceOrdinal: 3, status: "correct" },
            { sourceOrdinal: 4, status: "correct" },
          ],
          completedAtSec: Math.floor(found.completedAt / 1000),
        });
        return row.signed as Signed<StudyPrivateV5ResultBody>;
      };

      const batchWarnings: string[] = [];
      console.warn = (...args: unknown[]) => {
        batchWarnings.push(args.map((a) => String(a)).join(" "));
      };
      let r1, r2, r3, r4;
      try {
        r1 = await repairScheduledStudyRewardResults({
          db: f.db,
          config: f.config,
          profileHash,
          operatorAddress,
          signatureChainId: sigChainId,
          now: f.clock,
          limit: 2,
          fetchResult: batchFetch,
        });
        r2 = await repairScheduledStudyRewardResults({
          db: f.db,
          config: f.config,
          profileHash,
          operatorAddress,
          signatureChainId: sigChainId,
          now: f.clock,
          limit: 2,
          fetchResult: batchFetch,
        });
        r3 = await repairScheduledStudyRewardResults({
          db: f.db,
          config: f.config,
          profileHash,
          operatorAddress,
          signatureChainId: sigChainId,
          now: f.clock,
          limit: 2,
          fetchResult: batchFetch,
        });
        r4 = await repairScheduledStudyRewardResults({
          db: f.db,
          config: f.config,
          profileHash,
          operatorAddress,
          signatureChainId: sigChainId,
          now: f.clock,
          limit: 2,
          fetchResult: batchFetch,
        });
      } finally {
        console.warn = origWarn;
      }

      assert.deepEqual(r1, { repaired: 0, skipped: 2, failed: 0 });
      assert.deepEqual(r2, { repaired: 1, skipped: 1, failed: 0 });
      assert.deepEqual(r3, { repaired: 1, skipped: 0, failed: 0 });
      assert.deepEqual(r4, { repaired: 0, skipped: 0, failed: 0 });
      assert.deepEqual(fetchedOrder, [
        "lesson_batch_refused_01",
        "lesson_batch_refused_02",
        "lesson_batch_refused_03",
        "lesson_batch_valid_04",
        "lesson_batch_valid_05",
      ]);
      // Refusal markers in karaoke_state never leak through public readback.
      const pubKaraoke = await readPublicKaraokeResults({
        db: f.db,
        communityId: f.config.communityId,
        operatorAddress,
        signatureChainId: sigChainId,
      });
      assert.equal(pubKaraoke.items.length, 0);
    } finally {
      await f.dispose();
    }
  },
);
