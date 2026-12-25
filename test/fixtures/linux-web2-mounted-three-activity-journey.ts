// Packaged Linux Web2 end-to-end proof (Brief D1):
// 1. Boots a rev-2 community with Study private-v5, internal Karaoke, Dance
//    private-v2 (owner epoch 1), host speech vault socket, host FFmpeg
//    community-dance-renderer.sock (RENDERER_UPSTREAM_URL absent, globalOutbound
//    deny), Rewards off, Telegram off, and zero manual D1/R2 song seeding.
// 2. Publishes a 48 kHz MP3 song with lyrics and both vocals/instrumental stems
//    strictly through mounted release HTTP routes and verifies feed, proof, and
//    Range 206 audio readback.
// 3. Verifies automatic Karaoke alignment (alignWeb2Karaoke) completes with zero
//    manual POST /api/operator/song-alignment requests.
// 4. Completes a full Study lesson across all lines, checks private publication
//    state, exports Study history, and verifies signed-out public results.
// 5. Verifies authenticated instrumental Range streaming and signed-out 401
//    refusal, completes a Karaoke take over TLS WSS, exports Karaoke history,
//    and verifies signed-out public results.
// 6. Bootstraps Dance via controller POST /api/dance/songs/:postId {}, confirms
//    non-controller 403 refusal, completes a private member take rendered via
//    the real host FFmpeg socket, checks playback access controls, and commits
//    a canonical Pass verdict verified on Anvil DanceVerdictsV2.
// 7. Cold-restarts workerd, the host speech vault socket, pin storage socket,
//    and the host community-dance-renderer supervisor, then reads back all four
//    durable states without repeating any activity.
import assert from "node:assert/strict";
import test from "node:test";
import { sha256, type Address, type Hex } from "viem";
import { CATALOG_OWNER_POLICY_VERSION } from "../../packages/community/owner-policy.ts";
import { sha256 as mediaSha256 } from "../../packages/community-media/validation.ts";
import { encodeKaraokeBinaryFrame } from "../../packages/karaoke/binary-codec.ts";
import { fixtureWebmOpus } from "./study-audio.ts";
import type {
  KaraokeManifest,
  KaraokeResultBody,
} from "../../packages/protocol/payments.ts";
import { songKeyOf } from "../../packages/protocol/records.ts";
import type { StudyAttempt } from "../../packages/study/contracts.ts";
import type {
  StudyLesson,
  StudyLessonSubmission,
} from "../../packages/study/lesson.ts";
import type { PrivateCaptureV2 } from "../../packages/dance/capture-v2.ts";
import type {
  DanceOperatorQueue,
  DancePublicVerdictsPage,
  DanceReceipt,
  DanceReview,
} from "../../packages/dance/contracts.ts";
import { danceVerdictsAbi } from "../../packages/dance-chain/v2/abi.ts";
import { danceSubmissionId } from "../../packages/dance-chain/v2/wire.ts";
import type {
  PublicKaraokeResultsPage,
  PublicStudyResultsPage,
} from "../../services/learning-public-readback.ts";
import {
  learnerAccount,
  MOUNTED_SONG_LYRICS,
  MOUNTED_SONG_TITLE,
  outsiderAccount,
  startMountedThreeActivityCommunity,
  type MountedCommunityOptions,
  type SignedInUser,
} from "./linux-web2-mounted-three-activity.ts";

interface MountedJourneyOptions extends MountedCommunityOptions {
  onPublished?: (song: {
    community: Awaited<ReturnType<typeof startMountedThreeActivityCommunity>>;
    postId: Hex;
    audioUrl: string;
  }) => Promise<void>;
}

export async function publishMountedSong(
  community: Pick<Awaited<ReturnType<typeof startMountedThreeActivityCommunity>>, "call" | "origin" | "songBytes">,
  owner: Pick<SignedInUser, "cookie" | "csrf">,
  lyrics: string = MOUNTED_SONG_LYRICS,
) {
  const writeHeaders = (u: typeof owner, extra: Record<string, string> = {}) => ({
    origin: community.origin, cookie: u.cookie, "x-csrf-token": u.csrf, ...extra,
  });
  // 2. Publish one 48 kHz MP3 song with lyrics and both vocals/instrumental
  //    stems strictly through mounted release HTTP routes.
  const songSha256 = sha256(community.songBytes);
  const reserveRes = await community.call("/api/uploads", {
    method: "POST",
    headers: writeHeaders(owner, {
      "content-type": "application/json",
      "idempotency-key": "mounted-three-activity-song-1",
    }),
    body: JSON.stringify({
      title: MOUNTED_SONG_TITLE,
      language: "en",
      lyrics,
      original: true,
      acceptedPolicy: CATALOG_OWNER_POLICY_VERSION,
      rating: "general",
      terms: { revision: 1, allowsDerivatives: true },
      audioSha256: songSha256,
      audioBytes: community.songBytes.byteLength,
    }),
  });
  assert.equal(reserveRes.status, 201, await reserveRes.clone().text());
  const { submissionId, postId } = (await reserveRes.json()) as {
    submissionId: string;
    postId: Hex;
  };

  const audioUpRes = await community.call(
    `/api/uploads/${submissionId}/audio`,
    {
      method: "PUT",
      headers: writeHeaders(owner, { "content-type": "audio/mpeg" }),
      body: community.songBytes,
    },
  );
  assert.equal(audioUpRes.status, 200, await audioUpRes.clone().text());

  for (const slot of ["vocals", "instrumental"] as const) {
    const stemReserveRes = await community.call(
      `/api/uploads/${submissionId}/stems/${slot}`,
      {
        method: "POST",
        headers: writeHeaders(owner, {
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          sha256: songSha256,
          byteLength: community.songBytes.byteLength,
        }),
      },
    );
    assert.equal(
      stemReserveRes.status,
      201,
      await stemReserveRes.clone().text(),
    );
    const stemUpRes = await community.call(
      `/api/uploads/${submissionId}/stems/${slot}`,
      {
        method: "PUT",
        headers: writeHeaders(owner, { "content-type": "audio/mpeg" }),
        body: community.songBytes,
      },
    );
    assert.equal(stemUpRes.status, 200, await stemUpRes.clone().text());
  }

  const sealRes = await community.call(
    `/api/uploads/${submissionId}/seal`,
    {
      method: "POST",
      headers: writeHeaders(owner, { "content-type": "application/json" }),
      body: "{}",
    },
  );
  assert.equal(sealRes.status, 202, await sealRes.clone().text());
  const { jobId } = (await sealRes.json()) as { jobId: string };

  const jobDeadline = Date.now() + 90_000;
  let publishedJob = false;
  let lastPhase = "unknown";
  let lastErrorCode: string | null = null;
  let resumedFromUncertain = 0;
  const MAX_UNCERTAIN_RESUMES = 3;
  while (Date.now() < jobDeadline) {
    const jobRes = await community.call(`/api/jobs/${jobId}`, {
      headers: { cookie: owner.cookie },
    });
    assert.equal(jobRes.status, 200, await jobRes.clone().text());
    const job = (await jobRes.json()) as {
      phase: string;
      errorCode?: string | null;
    };
    lastPhase = job.phase;
    lastErrorCode = job.errorCode ?? null;
    if (job.phase === "published") {
      publishedJob = true;
      break;
    }
    assert.ok(
      !["failed", "held", "blocked"].includes(job.phase),
      `song publication job ended in phase=${job.phase} errorCode=${job.errorCode ?? "none"}`,
    );
    if (job.phase === "uncertain") {
      assert.ok(
        resumedFromUncertain < MAX_UNCERTAIN_RESUMES,
        `song publication job stayed uncertain after ${resumedFromUncertain} resumes (errorCode=${job.errorCode ?? "none"})`,
      );
      const resumeRes = await community.call(
        `/api/jobs/${encodeURIComponent(jobId)}/resume`,
        {
          method: "POST",
          headers: writeHeaders(owner, {
            "content-type": "application/json",
          }),
          body: "{}",
        },
      );
      assert.equal(
        resumeRes.status,
        200,
        `resume from uncertain failed: status=${resumeRes.status}`,
      );
      const resumeBody = (await resumeRes.json()) as { resuming?: boolean };
      assert.equal(resumeBody.resuming, true);
      resumedFromUncertain++;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(
    publishedJob,
    `mounted song publication did not reach published (phase=${lastPhase}, errorCode=${lastErrorCode ?? "none"}, resumedFromUncertain=${resumedFromUncertain})`,
  );
  return verifyMountedPublication(community, postId, resumedFromUncertain);
}

export async function verifyMountedPublication(
  community: Pick<Awaited<ReturnType<typeof startMountedThreeActivityCommunity>>, "call" | "songBytes">,
  postId: Hex,
  resumedFromUncertain: number,
) {
  console.log(
    JSON.stringify({
      event: "d1-mounted-song-published", postId,
      phase: "published",
      resumedFromUncertain,
      autonomous: resumedFromUncertain === 0,
    }),
  );

  // Verify signed-out feed, proof, and Range 206 audio readback.
  const verifyPublicSongReadback = async (label: string) => {
    const feedRes = await community.call("/api/feed");
    assert.equal(feedRes.status, 200, `${label}: ${await feedRes.clone().text()}`);
    const feed = (await feedRes.json()) as {
      posts?: Array<{ manifest?: { postId: string; title: string } }>;
    };
    const entries = feed.posts ?? [];
    assert.ok(
      entries.some(
        (p) =>
          p.manifest?.postId === postId &&
          p.manifest?.title === MOUNTED_SONG_TITLE,
      ),
      `${label}: feed missing published song ${postId}`,
    );

    const proofRes = await community.call(`/api/public/posts/${postId}/proof`);
    assert.equal(proofRes.status, 200, `${label}: ${await proofRes.clone().text()}`);
    const proof = (await proofRes.json()) as {
      post?: { postId?: string };
      transactionHash?: string;
    };
    assert.equal(proof.post?.postId, postId);
    assert.ok(proof.transactionHash, `${label}: proof missing transactionHash`);

    const rangeRes = await community.call(`/api/public/posts/${postId}/audio`, {
      headers: { range: "bytes=0-1023" },
    });
    assert.equal(
      rangeRes.status,
      206,
      `${label}: expected 206 Partial Content on public song audio`,
    );
    const rangeBytes = new Uint8Array(await rangeRes.arrayBuffer());
    assert.equal(rangeBytes.byteLength, 1024);
    assert.deepEqual(rangeBytes, community.songBytes.subarray(0, 1024));
  };
  await verifyPublicSongReadback("pre-restart");

  return { postId, verifyPublicSongReadback, resumedFromUncertain };
}

export async function finishMountedStudy({
  call, setNextStudyTranscript, headers, initial, postId, audio,
}: {
  call: (path: string, init?: RequestInit) => Promise<Response>;
  setNextStudyTranscript(text: string): void;
  headers: { origin: string; cookie: string; "x-csrf-token": string; "x-study-account": string };
  initial: StudyLesson;
  postId: Hex;
  audio: Uint8Array<ArrayBuffer>;
}) {
  let lesson = initial;
  let guard = 0;
  while (lesson.status === "active" && lesson.current !== null) {
    guard += 1;
    assert.ok(guard <= 20, "Study lesson did not complete within expected lines");
    setNextStudyTranscript(lesson.current.line.text);
    const openAttemptRes = await call(
      `/api/study/lessons/${lesson.lessonId}/attempts`,
      {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          presentationNumber: lesson.current.presentationNumber,
          takeNumber: lesson.current.takeNumber,
        }),
      },
    );
    assert.equal(
      openAttemptRes.status,
      200,
      await openAttemptRes.clone().text(),
    );
    const openedAttempt = (await openAttemptRes.json()) as {
      attempt: StudyAttempt;
    };
    const submitAttemptRes = await call(
      `/api/study/lessons/${lesson.lessonId}/attempts/${openedAttempt.attempt.attemptId}/audio`,
      {
        method: "PUT",
        headers: {
          ...headers,
          "content-type": "audio/webm",
          "x-study-duration-ms": "1000",
        },
        body: audio,
      },
    );
    assert.equal(
      submitAttemptRes.status,
      200,
      await submitAttemptRes.clone().text(),
    );
    const graded = (await submitAttemptRes.json()) as StudyLessonSubmission;
    assert.equal(graded.attempt.state, "assessed");
    lesson = graded.lesson;
  }
  assert.equal(lesson.status, "completed");
  assert.equal(lesson.progress.resolved, lesson.progress.total);
  assert.equal(lesson.progress.firstPassCorrect, lesson.progress.total);

  const studyPubRes = await call(
    `/api/study/lessons/${lesson.lessonId}/publication`,
    {
      method: "POST",
      headers,
    },
  );
  assert.equal(studyPubRes.status, 200, await studyPubRes.clone().text());
  const studyPub = (await studyPubRes.json()) as { state: string };
  assert.equal(studyPub.state, "private");

  const studyHistoryRes = await call(
    `/api/study/lessons/${lesson.lessonId}/history`,
    {
      method: "POST",
      headers,
    },
  );
  assert.equal(
    studyHistoryRes.status,
    200,
    await studyHistoryRes.clone().text(),
  );

  const verifyPublicStudy = async (label: string) => {
    const res = await call(
      `/api/public/study/results?wallet=${encodeURIComponent(headers["x-study-account"])}&postId=${encodeURIComponent(postId)}`,
    );
    assert.equal(res.status, 200, `${label}: ${await res.clone().text()}`);
    const page = (await res.json()) as PublicStudyResultsPage;
    assert.ok(
      page.items.some(
        (item) =>
          item.lessonId === lesson.lessonId &&
          item.status === "completed" &&
          item.progress.firstPassCorrect === lesson.progress.total,
      ),
      `${label}: completed Study lesson missing on /api/public/study/results`,
    );
  };
  await verifyPublicStudy("pre-restart");

  async function verifyRestart() {
    const postStudyLessonRes = await call(
      `/api/study/lessons/${lesson.lessonId}`,
      {
        headers: {
          cookie: headers.cookie,
          "x-study-account": headers["x-study-account"],
        },
      },
    );
    assert.equal(
      postStudyLessonRes.status,
      200,
      await postStudyLessonRes.clone().text(),
    );
    const postStudyLesson = (await postStudyLessonRes.json()) as StudyLesson;
    assert.equal(postStudyLesson.status, "completed");
    assert.equal(
      postStudyLesson.progress.firstPassCorrect,
      lesson.progress.total,
    );
    const postStudyHistoryRes = await call(
      `/api/study/lessons/${lesson.lessonId}/history`,
      {
        method: "POST",
        headers,
      },
    );
    assert.equal(postStudyHistoryRes.status, 200);
    await verifyPublicStudy("post-restart");
  }
  return { verifyRestart, lines: lesson.progress.total };
}

export const registerMountedJourney = (options: MountedJourneyOptions = {}) => test(
  "packaged Linux Web2 rev-2: mounted song upload, automatic Karaoke alignment, full Study/Karaoke/Dance, and cold-restart durable readback with rewards off" +
    (options.controller === "staging" ? " (staging ERC-1271 controller)" : ""),
  { timeout: 300_000 },
  async () => {
    const community = await startMountedThreeActivityCommunity(options);
    try {
      // 1. Verify rev-2 capabilities (Rewards off), host FFmpeg socket wiring,
      //    and production dance-renderer isolation (RENDERER_UPSTREAM_URL absent).
      const capsRes = await community.call("/api/capabilities");
      assert.equal(capsRes.status, 200, await capsRes.clone().text());
      const caps = (await capsRes.json()) as {
        upload: boolean;
        publication: boolean;
        study: boolean;
        studyRuntime?: string;
        learningServiceMode?: string;
        rewards?: unknown;
      };
      assert.equal(caps.upload, true);
      assert.equal(caps.publication, true);
      assert.equal(caps.study, true);
      assert.equal(caps.studyRuntime, "private-v5");
      assert.equal(caps.learningServiceMode, "internal");
      assert.ok(!caps.rewards, "rewards must be absent/false");

      const serveCapnp = await community.readServeCapnp();
      assert.ok(
        serveCapnp.includes("community-dance-renderer.sock"),
        "serve.capnp must bind community-dance-renderer.sock",
      );
      assert.match(
        serveCapnp,
        /name="dance-renderer"[\s\S]*?globalOutbound="deny"/,
        "dance-renderer worker must run with globalOutbound=deny",
      );
      assert.equal(
        serveCapnp.includes("RENDERER_UPSTREAM_URL"),
        false,
        "serve.capnp must not set RENDERER_UPSTREAM_URL",
      );

      const owner = await community.signInController();
      const learner = await community.signIn(learnerAccount);
      const outsider = await community.signIn(outsiderAccount);

      const writeHeaders = (u: SignedInUser, extra: Record<string, string> = {}) => ({
        origin: community.origin,
        cookie: u.cookie,
        "x-csrf-token": u.csrf,
        ...extra,
      });

      const { postId, verifyPublicSongReadback } = await publishMountedSong(community, owner);

      // 3. Verify automatic Karaoke alignment completes without any manual
      //    POST /api/operator/song-alignment call.
      let karaokeManifest: KaraokeManifest | undefined;
      let alignmentFinishedAtMs: number | null = null;
      const alignDeadline = Date.now() + 45_000;
      while (Date.now() < alignDeadline) {
        const alignRes = await community.call(`/api/public/posts/${postId}/karaoke`);
        if (alignRes.status === 200) {
          karaokeManifest = (await alignRes.json()) as KaraokeManifest;
          alignmentFinishedAtMs = Date.now();
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(
        karaokeManifest && karaokeManifest.lines.length > 0,
        "automatic Karaoke alignment did not complete on /api/public/posts/:postId/karaoke",
      );
      assert.ok(
        community.metrics().alignmentCalls >= 1,
        "expected automatic alignment to call host speech /v1/forced-alignment",
      );
      const alignmentRow = await community.readSqliteRow<{ state: string }>(
        "SELECT state FROM song_alignments WHERE community_id=? AND post_id=?",
        [community.communityId, postId],
      );
      assert.equal(alignmentRow?.state, "complete");

      await options.onPublished?.({
        community,
        postId,
        audioUrl: `${community.origin}/api/public/posts/${postId}/audio`,
      });

      // 4. Complete a full Study lesson to status === "completed" across all lines.
      const studyHeaders = (u: SignedInUser) =>
        ({ ...writeHeaders(u), "x-study-account": u.wallet });
      const studySongRes = await community.call(
        `/api/study/song?postId=${postId}`,
        {
          headers: {
            cookie: learner.cookie,
            "x-study-account": learner.wallet,
          },
        },
      );
      assert.equal(studySongRes.status, 200, await studySongRes.clone().text());
      const studySong = (await studySongRes.json()) as { song: unknown };
      const startLessonRes = await community.call("/api/study/lessons", {
        method: "POST",
        headers: { ...studyHeaders(learner), "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "mounted-study-lesson-1",
          song: studySong.song ?? studySong,
        }),
      });
      assert.equal(
        startLessonRes.status,
        200,
        await startLessonRes.clone().text(),
      );
      const lesson = (await startLessonRes.json()) as StudyLesson;
      assert.ok(lesson.progress.total >= 1);

      const fakeStudyAudio = fixtureWebmOpus(1000, 1, { minBytes: 40_000 });
      const study = await finishMountedStudy({
        call: community.call, setNextStudyTranscript: community.setNextStudyTranscript,
        headers: studyHeaders(learner), initial: lesson, postId, audio: fakeStudyAudio,
      });

      // 5. Complete a Karaoke take: verify instrumental auth + Range, open
      //    ticket, stream PCM over TLS WSS, poll finished, export history.
      const verifyInstrumentalAccess = async (label: string) => {
        const anonInst = await community.call(
          `/api/karaoke/posts/${postId}/instrumental`,
        );
        assert.equal(
          anonInst.status,
          401,
          `${label}: signed-out instrumental must return 401`,
        );
        const authInst = await community.call(
          `/api/karaoke/posts/${postId}/instrumental`,
          {
            headers: {
              cookie: learner.cookie,
              range: "bytes=0-1023",
            },
          },
        );
        assert.equal(
          authInst.status,
          206,
          `${label}: authenticated Range instrumental must return 206`,
        );
        const instBytes = new Uint8Array(await authInst.arrayBuffer());
        assert.equal(instBytes.byteLength, 1024);
        assert.deepEqual(instBytes, community.songBytes.subarray(0, 1024));
      };
      await verifyInstrumentalAccess("pre-restart");

      community.setNextKaraokeStream({
        words: karaokeManifest.lines.flatMap((line) =>
          line.words.map((w) => ({
            text: w.text,
            start: w.startMs / 1000,
            end: w.endMs / 1000,
          })),
        ),
      });

      const ticketRes = await community.call("/api/karaoke/tickets", {
        method: "POST",
        headers: { ...studyHeaders(learner), "content-type": "application/json" },
        body: JSON.stringify({ postId }),
      });
      assert.equal(ticketRes.status, 200, await ticketRes.clone().text());
      const ticketData = (await ticketRes.json()) as {
        ticket: { body: { ticketId: Hex } };
        proof: Hex;
      };
      const ticketId = ticketData.ticket.body.ticketId;

      const speechWsHitsBeforeSocket = community.metrics().speechWsHits;
      const attemptSocket = await community.openKaraokeSocket(
        ticketId,
        ticketData.proof,
      );
      const attemptSocketReadyAtMs = Date.now();
      const attemptStart = attemptSocket.ready.attemptStart as {
        body: { attemptId: Hex; startedAt: number };
      };
      assert.ok(attemptStart?.body?.attemptId);
      const lastLine = karaokeManifest.lines.at(-1)!;
      const lastLineStartMs = lastLine.startMs;
      const lastLineEndMs = lastLine.endMs;
      assert.ok(
        lastLineEndMs >= 15_000,
        `expected realistic song lyrics >= 15000ms, got ${lastLineEndMs}`,
      );
      const expectedChunkCount = Math.floor((lastLineEndMs + 500) / 100) + 1;
      let seq = 0;
      let firstAudioFrameAtMs: number | null = null;
      let lastAudioFrameAtMs: number | null = null;
      const streamOriginMs = Date.now();
      for (let ms = 0; ms <= lastLineEndMs + 500; ms += 100) {
        seq += 1;
        if (firstAudioFrameAtMs === null) firstAudioFrameAtMs = Date.now();
        attemptSocket.ws.send(
          Buffer.from(
            encodeKaraokeBinaryFrame({
              protocolVersion: 1,
              sessionId: ticketId,
              attemptId: attemptStart.body.attemptId,
              sequence: seq,
              type: "audio_chunk",
              chunkId: seq,
              pcm16: new ArrayBuffer(3200),
              sampleRate: 16000,
              songStartMs: ms,
              songEndMs: ms + 100,
            }),
          ),
        );
        lastAudioFrameAtMs = Date.now();
        const nextFrameTargetMs = streamOriginMs + seq * 100;
        if (nextFrameTargetMs > Date.now()) {
          await new Promise((r) => setTimeout(r, nextFrameTargetMs - Date.now()));
        }
      }
      // Whole-second cutoff granularity (packages/protocol/payments.ts:232-236):
      // finish > 1s after last line start and past ceil(lastLineEndMs/1000) whole second.
      const requiredElapsedSec = Math.ceil(lastLineEndMs / 1000);
      const songEndAtMs = Math.max(
        attemptStart.body.startedAt * 1000 + requiredElapsedSec * 1000 + 1_000,
        attemptStart.body.startedAt * 1000 + Math.ceil(lastLineStartMs) + 1_500,
      );
      if (songEndAtMs > Date.now()) {
        await new Promise((r) => setTimeout(r, songEndAtMs - Date.now()));
      }
      // Match apps/web/src/karaoke/page.tsx:764-801: keep socket open after finish,
      // poll /api/karaoke/attempt immediately then every 1000ms until finished,
      // and close the socket only after observing the final result.
      const finishSentAtMs = Date.now();
      attemptSocket.sendJson({ type: "finish" });

      let karaokeFinished:
        | { state: string; result: { body: KaraokeResultBody } }
        | undefined;
      let karaokePolls = 0;
      let pollFinishedAtMs = finishSentAtMs;
      let speechWsHitsAtFinished = community.metrics().speechWsHits;
      let closeStartedAtMs = finishSentAtMs;
      let socketClosedAtMs = finishSentAtMs;
      let speechWsHitsAfterClose = community.metrics().speechWsHits;
      try {
        const karaokeDeadline = Date.now() + 90_000;
        while (karaokePolls < 90 && Date.now() < karaokeDeadline) {
          karaokePolls += 1;
          const res = await community.call(`/api/karaoke/attempt?postId=${postId}`, {
            headers: {
              cookie: learner.cookie,
              "x-study-account": learner.wallet,
            },
          });
          assert.equal(res.status, 200, await res.clone().text());
          const view = (await res.json()) as {
            state: string;
            result?: { body: KaraokeResultBody };
          };
          if (
            view.state === "finished" &&
            view.result &&
            view.result.body.ticketId === ticketId
          ) {
            karaokeFinished = { state: view.state, result: view.result };
            break;
          }
          await new Promise((r) => setTimeout(r, 1_000));
        }
        pollFinishedAtMs = Date.now();
        speechWsHitsAtFinished = community.metrics().speechWsHits;
      } finally {
        closeStartedAtMs = Date.now();
        await attemptSocket.close();
        socketClosedAtMs = Date.now();
        speechWsHitsAfterClose = community.metrics().speechWsHits;
      }
      const KNOWN_ALIGNMENT_STATES = new Set([
        "pending",
        "processing",
        "complete",
        "failed",
      ]);
      const KNOWN_RESULT_STATUSES = new Set([
        "completed",
        "abandoned",
        "expired",
        "payment_missing",
      ]);
      const KNOWN_LINE_STATUSES = new Set([
        "assessed",
        "silent",
        "unpaid",
        "unmeasured",
        "unattempted",
      ]);
      const safeInt = (value: unknown): number | null =>
        typeof value === "number" && Number.isSafeInteger(value) ? value : null;
      const krBody = karaokeFinished?.result.body ?? null;
      const allLinesPassed = krBody
        ? krBody.lines.every(
            (l) => l.status === "assessed" && (l.scoreBps ?? 0) >= 8000,
          )
        : false;
      console.log(
        JSON.stringify({
          event: "d1-mounted-karaoke-diag",
          reachedFinished: Boolean(karaokeFinished),
          allLinesPassed,
          alignmentState:
            alignmentRow === undefined
              ? "absent"
              : KNOWN_ALIGNMENT_STATES.has(alignmentRow.state)
                ? alignmentRow.state
                : "unknown",
          alignmentCalls: safeInt(community.metrics().alignmentCalls),
          alignmentFinishedAtMs,
          attemptStartedAtSec: safeInt(attemptStart.body.startedAt),
          attemptSocketReadyAtMs,
          firstAudioFrameAtMs,
          lastAudioFrameAtMs,
          finishSentAtMs,
          socketClosedAtMs,
          pollFinishedAtMs,
          expectedChunkCount,
          expectedAudioCoverageMs: expectedChunkCount * 100,
          expectedLastFrameSongEndMs: expectedChunkCount * 100,
          expectedSongEndAtMs: safeInt(songEndAtMs),
          expectedManifestLineCount: karaokeManifest.lines.length,
          expectedManifestWordCount: karaokeManifest.lines.reduce(
            (sum, line) => sum + line.words.length,
            0,
          ),
          sentChunkCount: seq,
          observedAudioCoverageMs: seq * 100,
          observedLastFrameSongEndMs: seq > 0 ? seq * 100 : null,
          streamWallMs:
            firstAudioFrameAtMs !== null && lastAudioFrameAtMs !== null
              ? lastAudioFrameAtMs - firstAudioFrameAtMs
              : null,
          firstFrameMinusAttemptStartMs:
            firstAudioFrameAtMs !== null
              ? firstAudioFrameAtMs - attemptStart.body.startedAt * 1000
              : null,
          finishMinusAttemptStartMs:
            finishSentAtMs - attemptStart.body.startedAt * 1000,
          finishMinusSongEndAtMs: finishSentAtMs - songEndAtMs,
          finishToObservedFinalMs: pollFinishedAtMs - finishSentAtMs,
          closeDurationMs: socketClosedAtMs - closeStartedAtMs,
          finishToCloseMs: socketClosedAtMs - finishSentAtMs,
          finishToFinishedMs: pollFinishedAtMs - finishSentAtMs,
          karaokePolls,
          speechWsHitsBeforeSocket: safeInt(speechWsHitsBeforeSocket),
          speechWsHitsAfterClose: safeInt(speechWsHitsAfterClose),
          speechWsHitsAtFinished: safeInt(speechWsHitsAtFinished),
          speechStubInternalsObservable: false,
          resultStatus: krBody
            ? KNOWN_RESULT_STATUSES.has(krBody.status)
              ? krBody.status
              : "unknown"
            : null,
          serverStartedAtSec: krBody ? safeInt(krBody.startedAt) : null,
          serverLastAudioAtSec: krBody ? safeInt(krBody.lastAudioAt) : null,
          serverPerformanceEndedAtSec: krBody
            ? safeInt(krBody.performanceEndedAt)
            : null,
          serverEndedAtSec: krBody ? safeInt(krBody.endedAt) : null,
          linesTotal: krBody ? safeInt(krBody.linesTotal) : null,
          unmeasuredCount: krBody ? safeInt(krBody.unmeasuredCount) : null,
          summaryScoreBps: krBody ? safeInt(krBody.summary.scoreBps) : null,
          summaryCoverageBps: krBody
            ? safeInt(krBody.summary.coverageBps)
            : null,
          lineOutcomes: krBody
            ? krBody.lines.slice(0, 16).map((l, index) => {
                const mLine = karaokeManifest.lines[index];
                return {
                  index,
                  status: KNOWN_LINE_STATUSES.has(l.status)
                    ? l.status
                    : "unknown",
                  scoreBps: safeInt(l.scoreBps),
                  manifestStartMs: mLine
                    ? safeInt(Math.round(mLine.startMs))
                    : null,
                  manifestEndMs: mLine
                    ? safeInt(Math.round(mLine.endMs))
                    : null,
                  manifestWordCount: mLine ? mLine.words.length : null,
                };
              })
            : null,
        }),
      );
      assert.ok(karaokeFinished, "Karaoke attempt did not reach finished");
      assert.ok(community.metrics().speechWsHits >= 1);
      assert.equal(allLinesPassed, true);
      assert.equal(
        karaokeFinished.result.body.summary.coverageBps,
        10000,
        "expected 100% Karaoke line coverage",
      );
      assert.equal(
        karaokeFinished.result.body.unmeasuredCount,
        0,
        "expected zero unmeasured Karaoke lines",
      );
      const serverElapsedSec =
        karaokeFinished.result.body.performanceEndedAt -
        karaokeFinished.result.body.startedAt;
      assert.ok(
        serverElapsedSec >= requiredElapsedSec,
        `expected server elapsed seconds (${serverElapsedSec}) >= ${requiredElapsedSec}`,
      );
      assert.ok(
        karaokeFinished.result.body.endedAt >=
          karaokeFinished.result.body.performanceEndedAt,
        "expected endedAt >= performanceEndedAt",
      );

      const karaokeHistoryRes = await community.call("/api/karaoke/history", {
        method: "POST",
        headers: {
          ...studyHeaders(learner),
          "content-type": "application/json",
        },
        body: JSON.stringify({ ticketId }),
      });
      assert.equal(
        karaokeHistoryRes.status,
        200,
        await karaokeHistoryRes.clone().text(),
      );

      const verifyPublicKaraoke = async (label: string) => {
        const res = await community.call(
          `/api/public/karaoke/results?wallet=${encodeURIComponent(learner.wallet)}&postId=${encodeURIComponent(postId)}`,
        );
        assert.equal(res.status, 200, `${label}: ${await res.clone().text()}`);
        const page = (await res.json()) as PublicKaraokeResultsPage;
        assert.ok(
          page.items.some((item) => item.ticketId === ticketId),
          `${label}: Karaoke result missing on /api/public/karaoke/results`,
        );
      };
      await verifyPublicKaraoke("pre-restart");

      // 6. Bootstrap Dance via controller POST /api/dance/songs/:postId {}
      //    (confirming non-controller 403 refusal), run private take through
      //    real host FFmpeg socket, check playback privacy, commit Pass verdict.
      const danceHeaders = (u: SignedInUser) =>
        writeHeaders(u, { "x-dance-account": u.accountId });
      const songKey = songKeyOf({
        chainId: community.chainId,
        posts: community.postsContract,
        communityId: community.communityId,
        postId,
      });

      const nonControllerSelect = await community.call(
        `/api/dance/songs/${postId}`,
        {
          method: "POST",
          headers: {
            ...danceHeaders(learner),
            "content-type": "application/json",
          },
          body: "{}",
        },
      );
      assert.equal(nonControllerSelect.status, 403);
      const nonControllerErr = (await nonControllerSelect.json()) as {
        error?: string;
      };
      assert.equal(nonControllerErr.error, "dance_song_selection_forbidden");

      const controllerSelect = await community.call(
        `/api/dance/songs/${postId}`,
        {
          method: "POST",
          headers: {
            ...danceHeaders(owner),
            "content-type": "application/json",
          },
          body: "{}",
        },
      );
      assert.equal(
        controllerSelect.status,
        200,
        await controllerSelect.clone().text(),
      );

      const catRes = await community.call(
        `/api/dance/catalogue?songKey=${encodeURIComponent(songKey)}`,
        {
          headers: {
            cookie: learner.cookie,
            "x-dance-account": learner.accountId,
          },
        },
      );
      assert.equal(catRes.status, 200, await catRes.clone().text());
      const cat = (await catRes.json()) as {
        choices: Array<{
          communityId: string;
          songKey: string;
          songRevision: number;
          audioSha256: string;
          reference: { id: string; revision: number } | null;
          offerId: string | null;
        }>;
        consent: {
          version: string;
          termsHash: string;
          publicityPolicyHash: string;
        };
      };
      assert.equal(cat.choices.length, 1);
      const choice = cat.choices[0]!;
      assert.equal(choice.offerId, null);
      const danceTarget = {
        communityId: choice.communityId,
        songKey: choice.songKey,
        songRevision: choice.songRevision,
        audioSha256: choice.audioSha256,
        reference: choice.reference,
        offerId: choice.offerId,
      };

      const capRes = await community.call("/api/dance/captures", {
        method: "POST",
        headers: {
          ...danceHeaders(learner),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version: "pirate.dance-capture-request/2",
          commandId: "cmd-mounted-dance-cap-1",
          target: danceTarget,
          publication: { kind: "private" },
          consent: {
            accepted: true,
            version: cat.consent.version,
            termsHash: cat.consent.termsHash,
            publicityPolicyHash: cat.consent.publicityPolicyHash,
          },
        }),
      });
      assert.equal(capRes.status, 200, await capRes.clone().text());
      const danceCapture = (await capRes.json()) as PrivateCaptureV2;

      const guideRes = await community.call(
        `/api/dance/captures/${danceCapture.captureId}/guide`,
        {
          headers: {
            cookie: learner.cookie,
            "x-dance-account": learner.accountId,
          },
        },
      );
      assert.equal(guideRes.status, 200, await guideRes.clone().text());

      const videoSha = await mediaSha256(community.videoBytes);
      const mediaCreateRes = await community.call("/api/media", {
        method: "POST",
        headers: {
          ...danceHeaders(learner),
          "content-type": "application/json",
          "x-dance-capture-id": danceCapture.captureId,
          "x-dance-capture-hash": danceCapture.captureHash,
        },
        body: JSON.stringify({
          requestId: "req-mounted-dance-media-1",
          purpose: "private-review",
          publicConsent: false,
          songKey,
          songRevision: 1,
          recordingSha256: videoSha,
          bytes: community.videoBytes.byteLength,
          startSample: danceCapture.startSample,
          durationSamples: danceCapture.durationSamples,
        }),
      });
      assert.equal(
        mediaCreateRes.status,
        201,
        await mediaCreateRes.clone().text(),
      );
      const mediaCreated = (await mediaCreateRes.json()) as { id: string };

      const mediaUpRes = await community.call(
        `/api/media/${mediaCreated.id}/upload`,
        {
          method: "PUT",
          headers: danceHeaders(learner),
          body: community.videoBytes,
        },
      );
      assert.equal(mediaUpRes.status, 200, await mediaUpRes.clone().text());

      const mediaDeadline = Date.now() + 45_000;
      let renderedBody:
        | {
            rendition?: {
              bytes: number;
              videoCodec: string;
              audioCodec: string;
            };
          }
        | undefined;
      while (Date.now() < mediaDeadline) {
        const row = await community.readSqliteRow<{
          state: string;
          body: string;
        }>(
          "SELECT state, body FROM community_media WHERE community_id=? AND id=?",
          [community.communityId, mediaCreated.id],
        );
        if (row?.state === "ready") {
          renderedBody = JSON.parse(row.body) as {
            rendition?: {
              bytes: number;
              videoCodec: string;
              audioCodec: string;
            };
          };
          break;
        }
        if (row?.state === "failed") {
          throw new Error(`media render failed: ${row.body}`);
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(renderedBody?.rendition, "Dance render timed out");
      assert.equal(renderedBody.rendition.videoCodec, "h264");
      assert.equal(renderedBody.rendition.audioCodec, "aac");
      assert.ok((await community.rendererHealth()).totalCompleted >= 1);

      const submitDanceRes = await community.call("/api/dance/reviews", {
        method: "POST",
        headers: {
          ...danceHeaders(learner),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          commandId: "cmd-mounted-dance-sub-1",
          captureId: danceCapture.captureId,
          mediaId: mediaCreated.id,
          recordingSha256: `0x${videoSha}`,
          showPubliclyIfPassed: false,
        }),
      });
      assert.equal(
        submitDanceRes.status,
        200,
        await submitDanceRes.clone().text(),
      );
      const danceReceipt = (await submitDanceRes.json()) as DanceReceipt;
      assert.equal(danceReceipt.reviewId, danceCapture.captureId);

      const queueRes = await community.call("/api/dance/queue", {
        headers: {
          cookie: owner.cookie,
          "x-dance-account": owner.accountId,
        },
      });
      assert.equal(queueRes.status, 200, await queueRes.clone().text());
      const queue = (await queueRes.json()) as DanceOperatorQueue;
      assert.ok(
        queue.items.some((item) => item.reviewId === danceCapture.captureId),
        "Dance submission missing from owner queue",
      );

      const verifyPrivatePlaybackAccess = async (label: string) => {
        const ownerPlay = await community.call(
          `/api/media/${mediaCreated.id}/playback`,
          { headers: { cookie: owner.cookie } },
        );
        assert.equal(
          ownerPlay.status,
          200,
          `${label}: owner playback must succeed`,
        );
        assert.ok((await ownerPlay.arrayBuffer()).byteLength > 0);

        const learnerPlay = await community.call(
          `/api/media/${mediaCreated.id}/playback`,
          { headers: { cookie: learner.cookie } },
        );
        assert.equal(
          learnerPlay.status,
          200,
          `${label}: learner playback must succeed`,
        );

        const anonPlay = await community.call(
          `/api/media/${mediaCreated.id}/playback`,
        );
        assert.ok(
          anonPlay.status === 401 || anonPlay.status === 403,
          `${label}: signed-out private playback must be refused (got ${anonPlay.status})`,
        );

        const outsiderPlay = await community.call(
          `/api/media/${mediaCreated.id}/playback`,
          { headers: { cookie: outsider.cookie } },
        );
        assert.ok(
          outsiderPlay.status === 403 || outsiderPlay.status === 404,
          `${label}: unrelated third-party playback must be refused (got ${outsiderPlay.status})`,
        );
      };
      await verifyPrivatePlaybackAccess("pre-restart");

      const verdictBody = JSON.stringify({
        commandId: "cmd-mounted-verdict-1",
        revision: 1,
        verdict: "pass",
      });
      let verdictRes!: Response;
      for (let attempt = 0; attempt < 3; attempt++) {
        verdictRes = await community.call(
          `/api/dance/reviews/${danceCapture.captureId}/verdict`,
          {
            method: "POST",
            headers: {
              ...danceHeaders(owner),
              "content-type": "application/json",
            },
            body: verdictBody,
          },
        );
        if (verdictRes.status === 200) break;
        assert.equal(
          verdictRes.status,
          503,
          `unexpected verdict status: ${await verdictRes.clone().text()}`,
        );
        const errBody = (await verdictRes.clone().json()) as { error?: string };
        if (errBody.error === "dance_chain_time_pending") {
          await new Promise((r) => setTimeout(r, 1100));
          const latest = await community.anvilClient.getBlock({
            blockTag: "latest",
          });
          const commitTs = Math.max(
            Number(latest.timestamp) + 1,
            Math.floor(Date.now() / 1000),
          );
          await community.anvilRpc("evm_setNextBlockTimestamp", [commitTs]);
          await community.anvilRpc("evm_mine", []);
        }
        const latestNow = await community.anvilClient.getBlock({
          blockTag: "latest",
        });
        const catchup =
          (Number(latestNow.timestamp) - Math.floor(Date.now() / 1000)) * 1000 +
          400;
        if (catchup > 0) await new Promise((r) => setTimeout(r, catchup));
      }
      assert.equal(verdictRes.status, 200, await verdictRes.clone().text());

      const latestAfterVerdict = await community.anvilClient.getBlock({
        blockTag: "latest",
      });
      const verdictCatchupMs =
        (Number(latestAfterVerdict.timestamp) - Math.floor(Date.now() / 1000)) *
          1000 +
        300;
      if (verdictCatchupMs > 0) {
        await new Promise((r) => setTimeout(r, verdictCatchupMs));
      }

      const expectedSubId = danceSubmissionId(
        {
          chainId: BigInt(community.chainId),
          verifier: community.danceVerdictsContract,
          communityId: community.communityId,
        },
        learner.wallet,
        danceCapture.captureId as Hex,
      );
      const verifyOnChainVerdict = async (label: string) => {
        const onChainVerdict = (await community.anvilClient.readContract({
          address: community.danceVerdictsContract,
          abi: danceVerdictsAbi,
          functionName: "verdicts",
          args: [expectedSubId],
        })) as readonly [Hex, Hex, Hex, Address, bigint, number, boolean];
        assert.equal(onChainVerdict[5], 1, `${label}: expected PASS (1)`);
        assert.equal(onChainVerdict[3].toLowerCase(), owner.wallet);
      };
      await verifyOnChainVerdict("pre-restart");

      const reviewPreRes = await community.call(
        `/api/dance/reviews/${danceCapture.captureId}`,
        {
          headers: {
            cookie: learner.cookie,
            "x-dance-account": learner.accountId,
          },
        },
      );
      assert.equal(reviewPreRes.status, 200, await reviewPreRes.clone().text());
      const reviewPre = (await reviewPreRes.json()) as DanceReview;
      assert.equal(reviewPre.canonical?.verdict, "pass");
      assert.ok(reviewPre.canonical?.transactionHash);
      const verdictTxHash = reviewPre.canonical.transactionHash;

      const verifyPublicDanceVerdicts = async (label: string) => {
        const res = await community.call(
          `/api/public/dance/verdicts?wallet=${encodeURIComponent(learner.wallet)}`,
        );
        assert.equal(res.status, 200, `${label}: ${await res.clone().text()}`);
        const page = (await res.json()) as DancePublicVerdictsPage;
        assert.ok(
          page.items.some(
            (item) =>
              item.reviewId === danceCapture.captureId &&
              item.verdict === "pass" &&
              item.transactionHash === verdictTxHash,
          ),
          `${label}: Pass verdict missing on /api/public/dance/verdicts`,
        );
      };
      await verifyPublicDanceVerdicts("pre-restart");

      // 7. Cold restart workerd, host speech vault socket, pin storage socket,
      //    and host community-dance-renderer supervisor, then read back all four
      //    durable states without repeating any activity.
      const restartInfo = await community.coldRestart();
      assert.notEqual(restartInfo.pidBefore, restartInfo.pidAfter);
      assert.ok(
        community
          .launchLogs()
          .includes('"event":"web2-launch-dance-renderer-verified"'),
        "restarted full-launch.mjs must log web2-launch-dance-renderer-verified",
      );

      const postCaps = (await (
        await community.call("/api/capabilities")
      ).json()) as {
        study: boolean;
        studyRuntime?: string;
        learningServiceMode?: string;
        dance?: { version: string };
        rewards?: unknown;
      };
      assert.equal(postCaps.study, true);
      assert.equal(postCaps.studyRuntime, "private-v5");
      assert.equal(postCaps.learningServiceMode, "internal");
      assert.equal(postCaps.dance?.version, "pirate.dance-capability/2");
      assert.ok(!postCaps.rewards, "rewards must remain off after cold restart");

      // (a) Song + automatic alignment readback
      await verifyPublicSongReadback("post-restart");
      const postKaraokeManifestRes = await community.call(
        `/api/public/posts/${postId}/karaoke`,
      );
      assert.equal(postKaraokeManifestRes.status, 200);

      // (b) Study readback
      await study.verifyRestart();

      // (c) Karaoke readback
      const postKaraokeAttemptRes = await community.call(
        `/api/karaoke/attempt?postId=${postId}`,
        {
          headers: {
            cookie: learner.cookie,
            "x-study-account": learner.wallet,
          },
        },
      );
      assert.equal(postKaraokeAttemptRes.status, 200);
      const postKaraokeAttempt = (await postKaraokeAttemptRes.json()) as {
        state: string;
      };
      assert.equal(postKaraokeAttempt.state, "finished");
      const postKaraokeHistoryRes = await community.call("/api/karaoke/history", {
        method: "POST",
        headers: {
          ...studyHeaders(learner),
          "content-type": "application/json",
        },
        body: JSON.stringify({ ticketId }),
      });
      assert.equal(postKaraokeHistoryRes.status, 200);
      await verifyPublicKaraoke("post-restart");
      await verifyInstrumentalAccess("post-restart");

      // (d) Dance readback
      const postCatRes = await community.call(
        `/api/dance/catalogue?songKey=${encodeURIComponent(songKey)}`,
        {
          headers: {
            cookie: learner.cookie,
            "x-dance-account": learner.accountId,
          },
        },
      );
      assert.equal(postCatRes.status, 200);
      const postCat = (await postCatRes.json()) as { choices: unknown[] };
      assert.equal(postCat.choices.length, 1);

      const postReviewRes = await community.call(
        `/api/dance/reviews/${danceCapture.captureId}`,
        {
          headers: {
            cookie: learner.cookie,
            "x-dance-account": learner.accountId,
          },
        },
      );
      assert.equal(postReviewRes.status, 200);
      const postReview = (await postReviewRes.json()) as DanceReview;
      assert.equal(postReview.canonical?.verdict, "pass");
      assert.equal(postReview.canonical?.transactionHash, verdictTxHash);

      const postLatestRes = await community.call(
        `/api/dance/latest?target=${encodeURIComponent(JSON.stringify(danceTarget))}`,
        {
          headers: {
            cookie: learner.cookie,
            "x-dance-account": learner.accountId,
          },
        },
      );
      assert.equal(postLatestRes.status, 200, await postLatestRes.clone().text());
      const postLatest = (await postLatestRes.json()) as DanceReview | null;
      assert.equal(postLatest?.reviewId, danceCapture.captureId);
      assert.equal(postLatest?.canonical?.verdict, "pass");

      // After canonical Pass verdict + cold restart, private review playback
      // is closed (410 dance_media_unavailable for owner and learner) while
      // signed-out and unrelated third-party callers remain refused.
      for (const [role, user] of [
        ["owner", owner],
        ["learner", learner],
      ] as const) {
        const postPlay = await community.call(
          `/api/media/${mediaCreated.id}/playback`,
          { headers: { cookie: user.cookie } },
        );
        assert.equal(
          postPlay.status,
          410,
          `post-restart ${role} private playback after verdict must return 410`,
        );
        const postPlayErr = (await postPlay.json()) as { error?: string };
        assert.equal(postPlayErr.error, "dance_media_unavailable");
      }
      const postAnonPlay = await community.call(
        `/api/media/${mediaCreated.id}/playback`,
      );
      assert.ok(
        postAnonPlay.status === 401 || postAnonPlay.status === 403,
        `post-restart signed-out playback must be refused (got ${postAnonPlay.status})`,
      );
      const postOutsiderPlay = await community.call(
        `/api/media/${mediaCreated.id}/playback`,
        { headers: { cookie: outsider.cookie } },
      );
      assert.ok(
        postOutsiderPlay.status === 403 ||
          postOutsiderPlay.status === 404 ||
          postOutsiderPlay.status === 410,
        `post-restart outsider playback must be refused (got ${postOutsiderPlay.status})`,
      );
      await verifyPublicDanceVerdicts("post-restart");
      await verifyOnChainVerdict("post-restart");
    } finally {
      await community.close();
    }
  },
);
