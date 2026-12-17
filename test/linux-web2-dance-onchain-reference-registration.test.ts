// Offline installed-community regression on deployed local V2 contracts (local
// Anvil, zero manual/fixture setReference seeding, zero simulated verdict
// publisher):
// 1. Controller posts a New dance routine through the normal installed route;
//    server-side onRoutineReady projects it and publishes DanceVerdictAuthorityV2.setReference.
// 2. Controller attaches an open reward offer onto that owner routine via
//    POST /api/dance/songs/:postId (idempotent; non-controller and member-posted
//    routines are refused).
// 3. Another member explicitly selects that named routine WITH the attached
//    offer (assert non-null reference and matching offerId), captures, uploads,
//    and submits a private take.
// 4. Community owner watches the take and issues Pass.
// 5. Verified on chain at the accepted verdict block: setReference receipt +
//    ctx.references(wireRefId) matching exact id/epoch/revision/segmentLayoutSha256,
//    registerSubmission + commitVerdict receipts linking that exact reference
//    and offer, and reward offer close/settle crediting that exact take.
// 6. Another member posts an unrewarded routine (member tiles carry no reward);
//    setReference publishes cleanly, a take following that member routine
//    submits and passes cleanly with zero decision_pending deadlock.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  BaseError,
  ContractFunctionRevertedError,
  TransactionReceiptNotFoundError,
  decodeEventLog,
  type Hex,
} from "viem";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { sha256 as mediaSha256 } from "../packages/community-media/validation.ts";
import type {
  DancePublicVerdictsPage,
  DanceReceipt,
  DanceReview,
} from "../packages/dance/contracts.ts";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";
import {
  danceOfferId,
  danceSubmissionId,
  decodeDanceRegistration,
} from "../packages/dance-chain/v2/wire.ts";
import { danceOperation } from "../packages/dance-chain/v2/wire-shapes.ts";
import type { RewardCredit } from "../packages/rewards/contracts.ts";
import { wireDanceReferenceId } from "../services/dance-verdict-publisher-wire.ts";
import { acceptedSends, mineAfterInclusion, pendingSends } from "./fixtures/anvil-confirmation.ts";
import {
  startPackagedDanceCommunity,
  verifyMediaPlaybackProvenance,
  type PackagedDanceCommunity,
  type SignedInSession,
} from "./fixtures/linux-web2-dance-packaged-community.ts";

const execFileAsync = promisify(execFile);

interface DanceCatalogueChoice {
  communityId: string;
  songKey: string;
  songRevision: number;
  audioSha256: string;
  reference: { id: string; revision: number } | null;
  offerId: string | null;
  title: string;
  durationMs: number;
  playback: string;
  recordingAllowed: boolean;
}

async function createSyntheticSevenSecondMp4(dir: string, variant: number) {
  const path = join(dir, `synthetic-7s-${variant}.mp4`);
  await execFileAsync("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc=size=360x640:rate=30:duration=7",
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${440 + variant * 17}:sample_rate=48000:duration=7`,
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-ar",
    "48000",
    "-metadata",
    `comment=onchain-ref-${variant}`,
    path,
  ]);
  const bytes = new Uint8Array(await readFile(path));
  return { bytes, sha256: await mediaSha256(bytes) };
}

async function postNewDanceRoutine(input: {
  community: PackagedDanceCommunity;
  actor: SignedInSession;
  clip: { bytes: Uint8Array; sha256: string };
  requestId: string;
}): Promise<{
  mediaId: string;
  referenceId: string;
  revision: number;
  epoch: number;
  segmentLayoutSha256: Hex;
}> {
  const { community, actor, clip, requestId } = input;
  const reserveRes = await community.call("/api/media", {
    method: "POST",
    headers: {
      origin: community.origin,
      cookie: actor.cookieHeader,
      "x-csrf-token": actor.csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      requestId,
      songKey: community.songKey,
      songRevision: 1,
      recordingSha256: clip.sha256,
      bytes: clip.bytes.byteLength,
      startSample: 0,
      durationSamples: 7 * 48_000,
      purpose: "public-feed",
      publicConsent: true,
      publicationConsent: VIDEO_CONSENT,
      danceIntent: "new_choreography",
    }),
  });
  assert.equal(reserveRes.status, 201, await reserveRes.clone().text());
  const { id: mediaId } = (await reserveRes.json()) as { id: string };

  const uploadRes = await community.call(`/api/media/${mediaId}/upload`, {
    method: "PUT",
    headers: {
      origin: community.origin,
      cookie: actor.cookieHeader,
      "x-csrf-token": actor.csrf,
    },
    body: Buffer.from(clip.bytes),
  });
  assert.equal(uploadRes.status, 200, await uploadRes.clone().text());

  const uploadDoneAt = Date.now();
  const deadline = uploadDoneAt + 60_000;
  let state = "";
  let failure: string | undefined;
  let polls = 0;
  while (Date.now() < deadline) {
    polls += 1;
    const statusRes = await community.call(`/api/media/${mediaId}`, {
      headers: { cookie: actor.cookieHeader },
    });
    assert.equal(statusRes.status, 200, await statusRes.clone().text());
    const body = (await statusRes.json()) as { state: string; error?: string };
    state = body.state;
    failure = body.error;
    if (state === "ready" || state === "failed") break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const wallMs = Date.now() - uploadDoneAt;
  const routineRole: "owner" | "member" =
    actor === community.operator ? "owner" : "member";
  const KNOWN_MEDIA_STATES = new Set([
    "uploading",
    "receiving",
    "queued",
    "processing",
    "publishing",
    "ready",
    "failed",
    "withdrawn",
    "erased",
    "expired",
  ]);
  const KNOWN_MEDIA_ERRORS = new Set([
    "media_publication_pending",
    "media_worker_interrupted",
    "media_processing_lease_expired",
    "media_public_posting_not_permitted",
    "media_processor_unavailable",
    "media_source_missing",
    "media_recording_mismatch",
    "media_rendition_mismatch",
    "media_rendition_invalid",
    "media_state_changed",
    "media_publication_unavailable",
    "dance_routine_projection_unavailable",
  ]);
  const classifyState = (value: unknown): string | null =>
    value === undefined || value === null
      ? null
      : typeof value === "string" && KNOWN_MEDIA_STATES.has(value)
        ? value
        : "unknown";
  const classifyError = (value: unknown): string | null =>
    value === undefined || value === null
      ? null
      : typeof value === "string" && KNOWN_MEDIA_ERRORS.has(value)
        ? value
        : "unknown";
  const safeInt = (value: unknown): number | null =>
    typeof value === "number" && Number.isSafeInteger(value) ? value : null;
  if (state !== "ready") {
    const diagNowMs = Date.now();
    const expectedPostId = hashJson({
      schema: "pirate.video-id/1",
      communityId: community.communityId,
      mediaId,
    });
    let mediaRowStatus: "present" | "absent" | "read_error" = "read_error";
    let mediaRow:
      | {
          revision: number;
          state: string;
          ready_at: number;
          expires_at: number;
          body: string;
        }
      | undefined;
    try {
      mediaRow = await community.readSqliteRow<{
        revision: number;
        state: string;
        ready_at: number;
        expires_at: number;
        body: string;
      }>(
        "SELECT revision, state, ready_at, expires_at, body FROM community_media WHERE id=?",
        [mediaId],
      );
      mediaRowStatus = mediaRow ? "present" : "absent";
    } catch {
      mediaRowStatus = "read_error";
    }
    interface DiagnosticMediaOperation {
      prepared_json?: unknown;
      retryAt?: unknown;
    }
    interface DiagnosticMediaVideoPost {
      routinePending?: unknown;
      transactionHash?: unknown;
      operation?: DiagnosticMediaOperation;
    }
    interface DiagnosticMediaBody {
      attempts?: unknown;
      error?: unknown;
      claim?: unknown;
      leaseUntil?: unknown;
      videoPost?: DiagnosticMediaVideoPost;
    }
    const asRecord = (value: unknown): Record<string, unknown> | null =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
    const parseDiagnosticMediaBody = (raw: string): DiagnosticMediaBody | null => {
      const root = asRecord(JSON.parse(raw));
      if (!root) return null;
      const vpRec = asRecord(root.videoPost);
      let videoPost: DiagnosticMediaVideoPost | undefined;
      if (vpRec) {
        const opRec = asRecord(vpRec.operation);
        const operation: DiagnosticMediaOperation | undefined = opRec
          ? {
              prepared_json: opRec.prepared_json,
              ...(Object.hasOwn(opRec, "retryAt") ? { retryAt: opRec.retryAt } : {}),
            }
          : undefined;
        videoPost = {
          routinePending: vpRec.routinePending,
          transactionHash: vpRec.transactionHash,
          operation,
        };
      }
      return {
        attempts: root.attempts,
        error: root.error,
        claim: root.claim,
        leaseUntil: root.leaseUntil,
        videoPost,
      };
    };
    let mediaBodyStatus: "parsed" | "absent" | "parse_error" =
      mediaRowStatus === "present" ? "parse_error" : "absent";
    let parsedBody: DiagnosticMediaBody | null = null;
    if (mediaRowStatus === "present" && typeof mediaRow?.body === "string") {
      try {
        parsedBody = parseDiagnosticMediaBody(mediaRow.body);
        mediaBodyStatus = parsedBody ? "parsed" : "parse_error";
      } catch {
        parsedBody = null;
        mediaBodyStatus = "parse_error";
      }
    }
    let songPublicationJobsCount: number | null = null;
    try {
      const pubJobsCountRow = await community.readSqliteRow<{ count: number }>(
        "SELECT count(*) AS count FROM publication_jobs",
        [],
      );
      songPublicationJobsCount = safeInt(pubJobsCountRow?.count);
    } catch {
      songPublicationJobsCount = null;
    }
    const videoPost = parsedBody?.videoPost;
    const op = videoPost?.operation;
    const retryAtState:
      | "no_operation"
      | "missing"
      | "null"
      | "set"
      | "unknown" = !op
      ? "no_operation"
      : !Object.hasOwn(op, "retryAt") || op.retryAt === undefined
        ? "missing"
        : op.retryAt === null
          ? "null"
          : typeof op.retryAt === "number" && Number.isSafeInteger(op.retryAt)
            ? "set"
            : "unknown";
    const hex32 = (value: unknown): Hex | null =>
      typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value)
        ? (value as Hex)
        : null;
    const savedTxHash = hex32(videoPost?.transactionHash);
    let preparedReplayKind:
      | "absent"
      | "same_signed_transaction"
      | "never"
      | "unknown" = "absent";
    let preparedTxHash: Hex | null = null;
    let alreadyPublishedHash: Hex | null = null;
    if (typeof op?.prepared_json === "string") {
      try {
        const prepared = JSON.parse(op.prepared_json) as {
          replay?: { kind?: unknown; transactionHash?: unknown };
          payload?: { alreadyPublishedHash?: unknown };
        };
        if (prepared.replay?.kind === "same_signed_transaction") {
          preparedReplayKind = "same_signed_transaction";
          preparedTxHash = hex32(prepared.replay.transactionHash);
        } else if (prepared.replay?.kind === "never") {
          preparedReplayKind = "never";
          alreadyPublishedHash = hex32(prepared.payload?.alreadyPublishedHash);
        } else {
          preparedReplayKind = "unknown";
        }
      } catch {
        preparedReplayKind = "unknown";
      }
    }
    const candidateTxHash = savedTxHash ?? preparedTxHash ?? alreadyPublishedHash;
    const tipBlock = await community.anvilClient
      .getBlockNumber({ cacheTime: 0 })
      .catch(() => null);
    const tipMinusOne = tipBlock !== null && tipBlock > 0n ? tipBlock - 1n : null;
    const latestBlock = await community.anvilClient
      .getBlock({ blockTag: "latest" })
      .catch(() => null);
    const postTimeoutLatestBlockSkewSec =
      latestBlock !== null
        ? Math.floor(diagNowMs / 1000) - Number(latestBlock.timestamp)
        : null;
    const [publisherNonceLatest, publisherNoncePending] = await Promise.all([
      community.anvilClient
        .getTransactionCount({
          address: community.publisherWallet,
          blockTag: "latest",
        })
        .catch(() => null),
      community.anvilClient
        .getTransactionCount({
          address: community.publisherWallet,
          blockTag: "pending",
        })
        .catch(() => null),
    ]);
    let expectedPostExists: boolean | null = null;
    let expectedPostKind: number | null = null;
    let expectedPostRevision: number | null = null;
    try {
      const postView = await community.anvilClient.readContract({
        address: community.postsContract,
        abi: postsAbi,
        functionName: "getPost",
        args: [community.communityId, expectedPostId],
      });
      expectedPostExists = true;
      expectedPostKind = Number(postView.kind);
      expectedPostRevision = Number(postView.revision);
    } catch (error) {
      const cause =
        error instanceof BaseError
          ? error.walk((e) => e instanceof ContractFunctionRevertedError)
          : null;
      expectedPostExists =
        cause instanceof ContractFunctionRevertedError &&
        cause.data?.errorName === "UnknownPost"
          ? false
          : null;
    }
    let receiptFound: boolean | null = null;
    let receiptSuccess: boolean | null = null;
    let receiptConfirmedAtTipMinusOne: boolean | null = null;
    if (candidateTxHash) {
      try {
        const receipt = await community.anvilClient.getTransactionReceipt({
          hash: candidateTxHash,
        });
        receiptFound = true;
        receiptSuccess = receipt.status === "success";
        receiptConfirmedAtTipMinusOne =
          tipMinusOne !== null ? receipt.blockNumber <= tipMinusOne : null;
      } catch (error) {
        receiptFound =
          error instanceof TransactionReceiptNotFoundError ? false : null;
      }
    }
    const leaseUntil = safeInt(parsedBody?.leaseUntil);
    console.error(
      JSON.stringify({
        event: "dance-routine-media-failure-diag",
        routineRole,
        httpState: classifyState(state),
        httpError: classifyError(failure),
        polls,
        wallMs,
        renderedUploadsCount: community.renderedUploads().length,
        mediaRowStatus,
        mediaBodyStatus,
        durableState:
          mediaRowStatus === "present" ? classifyState(mediaRow?.state) : null,
        revision: mediaRowStatus === "present" ? safeInt(mediaRow?.revision) : null,
        attempts:
          mediaBodyStatus === "parsed" ? safeInt(parsedBody?.attempts) : null,
        durableError:
          mediaBodyStatus === "parsed" ? classifyError(parsedBody?.error) : null,
        claimPresent:
          mediaBodyStatus === "parsed" ? Boolean(parsedBody?.claim) : null,
        leaseRemainingMs: leaseUntil !== null ? leaseUntil - diagNowMs : null,
        readyAtSet:
          mediaRowStatus === "present"
            ? Boolean(mediaRow && mediaRow.ready_at > 0)
            : null,
        videoPostPresent:
          mediaBodyStatus === "parsed" ? Boolean(videoPost) : null,
        routinePending:
          typeof videoPost?.routinePending === "boolean"
            ? videoPost.routinePending
            : null,
        operationPresent: mediaBodyStatus === "parsed" ? Boolean(op) : null,
        retryAtState: mediaBodyStatus === "parsed" ? retryAtState : null,
        retryAtRemainingMs:
          retryAtState === "set" && typeof op?.retryAt === "number"
            ? op.retryAt - diagNowMs
            : null,
        savedTxHashPresent:
          mediaBodyStatus === "parsed" ? Boolean(savedTxHash) : null,
        preparedReplayKind:
          mediaBodyStatus === "parsed" ? preparedReplayKind : null,
        preparedTxHashPresent:
          mediaBodyStatus === "parsed" ? Boolean(preparedTxHash) : null,
        alreadyPublishedHashPresent:
          mediaBodyStatus === "parsed" ? Boolean(alreadyPublishedHash) : null,
        songPublicationJobsCount,
        expectedPostExists,
        expectedPostKind,
        expectedPostRevision,
        tipBlock: tipBlock !== null ? Number(tipBlock) : null,
        tipMinusOne: tipMinusOne !== null ? Number(tipMinusOne) : null,
        postTimeoutLatestBlockSkewSec,
        publisherNonceLatest,
        publisherNoncePending,
        receiptFound,
        receiptSuccess,
        receiptConfirmedAtTipMinusOne,
        scheduledWakeObservableInDb: false,
      }),
    );
  }
  assert.equal(state, "ready", `routine media state=${state} error=${failure}`);

  const postId = hashJson({
    schema: "pirate.video-id/1",
    communityId: community.communityId,
    mediaId,
  });
  const post = await community.anvilClient.readContract({
    address: community.postsContract,
    abi: postsAbi,
    functionName: "getPost",
    args: [community.communityId, postId],
  });
  assert.equal(post.kind, 1);
  assert.equal(post.revision, 1n);
  assert.equal(post.authorId, actor.authorId);
  const manifest = community.pinnedBytes(post.manifestURI);
  assert.ok(manifest, "routine manifest must be pinned");
  assert.equal("0x" + (await mediaSha256(manifest)), post.manifestSha256);
  const routine = JSON.parse(new TextDecoder().decode(manifest));
  assert.equal(routine.postId, postId);
  assert.equal(routine.visibility, "public");
  assert.equal(routine.clip, "routine");
  assert.equal(routine.song.postId, community.songPostId);
  const rendition = community.pinnedBytes(routine.video.uri);
  assert.ok(rendition, "routine video must be pinned");
  assert.equal("0x" + (await mediaSha256(rendition)), routine.video.sha256);

  // Wait for onRoutineReady projection and on-chain setReference completion.
  let projRow:
    | { reference_id: string; body_json: string }
    | undefined;
  const projDeadline = Date.now() + 30_000;
  while (Date.now() < projDeadline) {
    projRow = await community.readSqliteRow<{
      reference_id: string;
      body_json: string;
    }>(
      `SELECT reference_id, body_json FROM dance_host_selections
       WHERE community_id=? AND song_key=? AND offer_id=''
         AND json_extract(body_json,'$.reference.resourceId')=?`,
      [community.communityId, community.songKey, mediaId],
    );
    if (projRow) {
      const wireId = wireDanceReferenceId(projRow.reference_id);
      const refState = await community.anvilClient.readContract({
        address: community.danceContract,
        abi: danceVerdictsAbi,
        functionName: "references",
        args: [wireId],
      });
      if (refState[3] === true) break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(projRow, `routine ${mediaId} was not projected into dance_host_selections`);
  assert.equal(routine.referenceId, projRow.reference_id);
  const parsed = JSON.parse(projRow.body_json) as {
    reference: {
      id: string;
      revision: number;
      epoch: number;
      segmentLayoutSha256: Hex;
      resourceId: string;
    };
  };
  return {
    mediaId,
    referenceId: parsed.reference.id,
    revision: parsed.reference.revision,
    epoch: parsed.reference.epoch,
    segmentLayoutSha256: parsed.reference.segmentLayoutSha256,
  };
}

async function fetchCatalogueChoices(
  community: PackagedDanceCommunity,
  actor: SignedInSession,
): Promise<DanceCatalogueChoice[]> {
  let res: Response | undefined;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const feedRes = await community.call("/api/feed");
    assert.equal(feedRes.status, 200, await feedRes.clone().text());
    res = await community.call(
      `/api/dance/catalogue?songKey=${encodeURIComponent(community.songKey)}`,
      {
        headers: {
          cookie: actor.cookieHeader,
          "x-dance-account": actor.accountId,
        },
      },
    );
    if (res.status === 200) break;
    const text = await res.clone().text();
    if (res.status === 503 && text.includes("dance_publication_index_pending")) {
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }
    break;
  }
  assert.ok(res);
  assert.equal(res.status, 200, await res.clone().text());
  return ((await res.json()) as { choices: DanceCatalogueChoice[] }).choices;
}

async function submitWatchAndPassRoutineTake(input: {
  community: PackagedDanceCommunity;
  actor: SignedInSession;
  choice: DanceCatalogueChoice;
  clip: { bytes: Uint8Array; sha256: string };
  tag: string;
}): Promise<{
  reviewId: Hex;
  mediaId: string;
  review: DanceReview;
}> {
  const { community, actor, choice, clip, tag } = input;
  assert.ok(choice.reference !== null, "must select a non-null routine reference");
  const target = {
    communityId: choice.communityId,
    songKey: choice.songKey,
    songRevision: choice.songRevision,
    audioSha256: choice.audioSha256,
    reference: choice.reference,
    offerId: choice.offerId,
  };
  const authHeaders = {
    origin: community.origin,
    cookie: actor.cookieHeader,
    "x-csrf-token": actor.csrf,
    "x-dance-account": actor.accountId,
    "content-type": "application/json",
  };

  // Verify the member can mint a reference playback lease for this exact routine+offer target.
  const refLeaseRes = await community.call(
    `/api/dance/reference?target=${encodeURIComponent(JSON.stringify(target))}`,
    {
      headers: {
        cookie: actor.cookieHeader,
        "x-dance-account": actor.accountId,
      },
    },
  );
  assert.equal(refLeaseRes.status, 200, await refLeaseRes.clone().text());
  const refLease = (await refLeaseRes.json()) as {
    target: { reference: { id: string } | null; offerId: string | null };
    url: string;
  };
  assert.equal(refLease.target.reference?.id, choice.reference.id);
  assert.equal(refLease.target.offerId, choice.offerId);

  const captureRes = await community.call("/api/dance/captures", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      version: "pirate.dance-capture-request/2",
      commandId: `cap_${tag}`,
      target,
      publication: { kind: "private" },
      consent: {
        accepted: true,
        version: community.dancePolicy.consent.version,
        termsHash: community.dancePolicy.consent.termsHash,
        publicityPolicyHash: community.dancePolicy.consent.publicityPolicyHash,
      },
    }),
  });
  assert.equal(captureRes.status, 200, await captureRes.clone().text());
  const capture = (await captureRes.json()) as {
    captureId: Hex;
    captureHash: Hex;
    startSample: number;
    durationSamples: number;
    songRevision: number;
    reference: { id: string; revision: number; epoch: number; segmentLayoutSha256: Hex } | null;
    offer: { offerId: string } | null;
  };
  assert.equal(capture.reference?.id, choice.reference.id);
  assert.equal(capture.offer?.offerId ?? null, choice.offerId);

  const reserveRes = await community.call("/api/media", {
    method: "POST",
    headers: {
      ...authHeaders,
      "x-dance-capture-id": capture.captureId,
      "x-dance-capture-hash": capture.captureHash,
    },
    body: JSON.stringify({
      requestId: `req_${tag}`,
      songKey: community.songKey,
      songRevision: capture.songRevision,
      recordingSha256: clip.sha256,
      bytes: clip.bytes.byteLength,
      startSample: capture.startSample,
      durationSamples: capture.durationSamples,
      purpose: "private-review",
      publicConsent: false,
    }),
  });
  assert.equal(reserveRes.status, 201, await reserveRes.clone().text());
  const { id: mediaId } = (await reserveRes.json()) as { id: string };

  const uploadRes = await community.call(`/api/media/${mediaId}/upload`, {
    method: "PUT",
    headers: {
      origin: community.origin,
      cookie: actor.cookieHeader,
      "x-csrf-token": actor.csrf,
      "x-dance-account": actor.accountId,
    },
    body: Buffer.from(clip.bytes),
  });
  assert.equal(uploadRes.status, 200, await uploadRes.clone().text());

  const readyDeadline = Date.now() + 45_000;
  let mediaState = "";
  while (Date.now() < readyDeadline) {
    const statusRes = await community.call(`/api/media/${mediaId}`, {
      headers: {
        cookie: actor.cookieHeader,
        "x-dance-account": actor.accountId,
      },
    });
    assert.equal(statusRes.status, 200, await statusRes.clone().text());
    const statusBody = (await statusRes.json()) as { state: string; error?: string };
    mediaState = statusBody.state;
    if (mediaState === "ready") break;
    assert.notEqual(mediaState, "failed", `take render failed: ${statusBody.error}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(mediaState, "ready");

  const submitRes = await community.call("/api/dance/reviews", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      commandId: `sub_${tag}`,
      captureId: capture.captureId,
      mediaId,
      recordingSha256: `0x${clip.sha256}`,
      showPubliclyIfPassed: false,
    }),
  });
  assert.equal(submitRes.status, 200, await submitRes.clone().text());

  // Owner watches the private recording before issuing Pass.
  const queueRes = await community.call("/api/dance/queue", {
    headers: {
      cookie: community.operator.cookieHeader,
      "x-dance-account": community.operator.accountId,
    },
  });
  assert.equal(queueRes.status, 200, await queueRes.clone().text());
  const queue = (await queueRes.json()) as {
    items: Array<{ reviewId: string; reference: { id: string } | null; offerId: string | null }>;
  };
  const queueItem = queue.items.find((item) => item.reviewId === capture.captureId);
  assert.ok(queueItem, "submitted take must appear in owner review queue");
  assert.equal(queueItem.reference?.id, choice.reference.id);
  assert.equal(queueItem.offerId, choice.offerId);

  const watchRes = await community.call(`/api/media/${mediaId}/playback`, {
    headers: {
      cookie: community.operator.cookieHeader,
      "x-dance-account": community.operator.accountId,
    },
  });
  assert.equal(watchRes.status, 200, await watchRes.clone().text());
  const playbackBytes = new Uint8Array(await watchRes.arrayBuffer());

  // Owner issues Pass. The same command id and revision are resent on two exact
  // 503 codes only: dance_chain_time_pending syncs the Anvil clock first, and
  // dance_canonical_tx_pending waits for the journaled transaction without
  // mining or moving the clock. Any other refusal fails the test.
  const newestAttemptSql = `SELECT a.nonce AS nonce, a.transaction_hash AS hash
    FROM dance_transaction_attempts a JOIN dance_outbox b ON b.command_id=a.command_id
    WHERE b.community_id=? AND b.kind='canonical_v2' AND CAST(a.nonce AS INTEGER)>?
    ORDER BY CAST(a.nonce AS INTEGER) DESC LIMIT 1`;
  const readNewestAttempt = (afterNonce: number) =>
    community.readSqliteRow<{ nonce: string; hash: Hex }>(newestAttemptSql, [
      community.communityId,
      afterNonce,
    ]);
  const journalNonceBefore = Number((await readNewestAttempt(-1))?.nonce ?? -1);
  const pendingTxHashes = new Set<Hex>();
  const maxTimePending = 6;
  const txPendingBudgetMs = 30_000;
  let timePendingCount = 0;
  let txPendingCount = 0;
  let txPendingSince: number | null = null;
  let passed = false;
  while (!passed) {
    const verdictRes = await community.call(
      `/api/dance/reviews/${capture.captureId}/verdict`,
      {
        method: "POST",
        headers: {
          origin: community.origin,
          cookie: community.operator.cookieHeader,
          "x-csrf-token": community.operator.csrf,
          "x-dance-account": community.operator.accountId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          commandId: `verdict_${tag}`,
          revision: 1,
          verdict: "pass",
          consentVersion: community.reviewerConsentVersion,
        }),
      },
    );
    if (verdictRes.status === 200) {
      const receipt = (await verdictRes.json()) as DanceReceipt;
      assert.ok(
        receipt.commandId === `verdict_${tag}` &&
          receipt.reviewId === capture.captureId,
        `verdict receipt must answer the unchanged command for ${tag}`,
      );
      passed = true;
      break;
    }
    const errBody = (await verdictRes.json().catch(() => null)) as {
      error?: unknown;
    } | null;
    const errCode =
      typeof errBody?.error === "string" && /^[a-z0-9_]{1,80}$/.test(errBody.error)
        ? errBody.error
        : "unrecognized";
    assert.ok(
      verdictRes.status === 503 &&
        (errCode === "dance_chain_time_pending" ||
          errCode === "dance_canonical_tx_pending"),
      `unexpected verdict failure for ${tag} (${verdictRes.status}): ${errCode}`,
    );
    if (errCode === "dance_chain_time_pending") {
      timePendingCount += 1;
      if (timePendingCount >= maxTimePending) break;
      await community.syncAnvilClockAheadOf(Date.now(), 5);
      continue;
    }
    txPendingCount += 1;
    txPendingSince ??= Date.now();
    const pendingAttempt = await readNewestAttempt(journalNonceBefore);
    assert.ok(
      pendingAttempt,
      `pending verdict response has no journaled attempt for ${tag}`,
    );
    pendingTxHashes.add(pendingAttempt.hash.toLowerCase() as Hex);
    if (Date.now() - txPendingSince >= txPendingBudgetMs) break;
    await new Promise((r) => setTimeout(r, 1_000));
  }
  const lastPendingHash = [...pendingTxHashes].at(-1);
  const lastPendingReceipt = lastPendingHash
    ? await community.anvilClient
        .getTransactionReceipt({ hash: lastPendingHash })
        .then((receipt) => receipt.status)
        .catch((error: unknown) =>
          error instanceof TransactionReceiptNotFoundError ? "absent" : "read_error",
        )
    : null;
  const settlementDiag = JSON.stringify({
    event: "dance-verdict-settlement",
    take: tag,
    passed,
    timePendingCount,
    txPendingCount,
    pendingAttemptCount: pendingTxHashes.size,
    txPendingWaitMs: txPendingSince === null ? null : Date.now() - txPendingSince,
    lastPendingReceipt,
  });
  console.log(settlementDiag);
  assert.equal(
    passed,
    true,
    `Pass verdict did not complete for ${tag}: ${settlementDiag}`,
  );

  const provenance = await verifyMediaPlaybackProvenance(playbackBytes, 7);
  assert.equal(provenance.videoCodec, "h264");

  const reviewRes = await community.call(`/api/dance/reviews/${capture.captureId}`, {
    headers: {
      cookie: actor.cookieHeader,
      "x-dance-account": actor.accountId,
    },
  });
  assert.equal(reviewRes.status, 200, await reviewRes.clone().text());
  const review = (await reviewRes.json()) as DanceReview;
  assert.equal(review.state, "canonical");
  assert.equal(review.canonical?.canonical, true);
  assert.equal(review.canonical?.verdict, "pass");
  assert.equal(review.canonical?.finality, "safe");

  // The verdict response carries no transaction hash, so settlement is read back
  // from the canonical review, the publisher journal and the chain. Messages
  // omit hashes and ids on purpose.
  const canonicalTxHash = review.canonical!.transactionHash.toLowerCase();
  const journalRow = await community.readSqliteRow<{ hashes: string }>(
    `SELECT json_group_array(a.transaction_hash) AS hashes
     FROM dance_transaction_attempts a JOIN dance_outbox b ON b.command_id=a.command_id
     WHERE b.community_id=? AND b.kind='canonical_v2' AND CAST(a.nonce AS INTEGER)>?`,
    [community.communityId, journalNonceBefore],
  );
  assert.ok(journalRow, "publisher journal must be readable");
  const journaledHashes = (JSON.parse(journalRow.hashes) as Hex[]).map(
    (hash) => hash.toLowerCase() as Hex,
  );
  assert.equal(
    journaledHashes.filter((hash) => hash === canonicalTxHash).length,
    1,
    `canonical verdict transaction must be one journaled attempt for ${tag}`,
  );
  for (const hash of pendingTxHashes) {
    assert.ok(
      journaledHashes.includes(hash),
      `a pending attempt was replaced in the journal for ${tag}`,
    );
  }
  // Every attempt signed for this verdict landed, so none was abandoned for a
  // fresh transaction while the response was pending.
  for (const hash of journaledHashes) {
    const receipt = await community.anvilClient.getTransactionReceipt({ hash }).catch(
      () => null,
    );
    assert.equal(
      receipt?.status,
      "success",
      `a journaled attempt did not settle for ${tag}`,
    );
  }

  const verdictCommittedEvent = danceVerdictsAbi.find(
    (e) => e.type === "event" && e.name === "VerdictCommittedV2",
  )!;
  const submissionId = danceSubmissionId(
    community.publicationSource.domain,
    actor.wallet,
    capture.captureId,
  ).toLowerCase();
  const verdictLogs = (
    await community.anvilClient.getLogs({
      address: community.danceContract,
      event: verdictCommittedEvent,
      fromBlock: community.publicationSource.pin.deploymentBlock,
      toBlock: "latest",
    })
  ).filter((entry) => entry.args.submissionId?.toLowerCase() === submissionId);
  assert.equal(
    verdictLogs.length,
    1,
    `expected exactly one VerdictCommittedV2 event across the chain for ${tag}`,
  );
  assert.ok(
    verdictLogs[0]!.transactionHash?.toLowerCase() === canonicalTxHash,
    `VerdictCommittedV2 must come from the journaled transaction for ${tag}`,
  );
  return { reviewId: capture.captureId, mediaId, review };
}

// Fixed Keccak-256 vector for the single byte 00.
const zeroByteHash = "0xbc36789e7a1e281436464229828f817d6612f7b477d66591ff96a9e064bcc98a";

test("only a matching successful reply to the exact raw bytes counts as an accepted send", () => {
  const calls = [
    { id: 2, method: "eth_getBlockByNumber" },
    { id: "2", method: "eth_sendRawTransaction", params: ["0x00"] },
    { id: 3, method: "eth_sendRawTransaction", params: ["0x01"] },
  ];
  const accepted = { id: "2", result: zeroByteHash };
  const other = [{ id: 3, error: { code: -32000 } }, { id: 2, result: zeroByteHash }];
  assert.deepEqual(acceptedSends(calls, [...other, accepted]), [zeroByteHash]);
  assert.deepEqual(acceptedSends(calls, other), []);
  assert.deepEqual(acceptedSends(calls, "not JSON"), []);
  assert.deepEqual(acceptedSends(calls, [accepted, accepted]), []);
  assert.deepEqual(acceptedSends(calls, { id: 3, result: zeroByteHash }), []);
  assert.deepEqual(acceptedSends(calls, { ...accepted, error: {} }), []);
});

test("a dropped acknowledgement drains once even on revert, a simulated send never waits", async () => {
  const sends = pendingSends();
  const blockHash = "0x" + "c".repeat(64);
  const seen: string[] = [];
  const rpc = async (method: string, params: unknown[]) => {
    seen.push(method);
    if (method === "anvil_mine") {
      assert.deepEqual(params, ["0x4"]);
      return null;
    }
    if (method === "eth_getTransactionReceipt") {
      assert.deepEqual(params, [zeroByteHash]);
      return { transactionHash: zeroByteHash, status: "0x0", blockNumber: "0x9", blockHash };
    }
    assert.equal(method, "eth_getBlockByNumber");
    assert.deepEqual(params, ["0xa", false]);
    return { number: "0xa", parentHash: blockHash };
  };
  const options = { method: "anvil_mine" as const, params: ["0x4"] };
  await sends.mine(rpc, options);
  await assert.rejects(sends.mine(rpc, options, [zeroByteHash]), /fixture_send_not_accepted/);
  assert.deepEqual(seen, ["anvil_mine"]);
  sends.observe([{ id: 5, method: "eth_sendRawTransaction", params: ["0x00"] }],
    { id: 5, result: zeroByteHash });
  await sends.mine(rpc, options);
  await sends.mine(rpc, options);
  assert.deepEqual(seen, ["anvil_mine", "eth_getTransactionReceipt", "anvil_mine",
    "eth_getBlockByNumber", "anvil_mine"]);
  await assert.rejects(sends.mine(rpc, options, [zeroByteHash]), /fixture_receipt_invalid/);
});

test("the fixture waits for inclusion before mining a shared successor for a batch of posts", async () => {
  const first = "0x" + "1".repeat(64);
  const second = "0x" + "2".repeat(64);
  const blockHash = "0x" + "a".repeat(64);
  let delayed = true;
  let mines = 0;
  let verified = false;
  await mineAfterInclusion([first, second], async (method, params) => {
    if (method === "eth_getTransactionReceipt") {
      assert.equal(mines, 0);
      if (params[0] === second && delayed) {
        delayed = false;
        return null;
      }
      return { transactionHash: params[0], status: "0x1", blockNumber: "0x17", blockHash };
    }
    if (method === "evm_mine") {
      assert.equal(delayed, false);
      mines++;
      return "0x0";
    }
    assert.equal(method, "eth_getBlockByNumber");
    assert.deepEqual(params, ["0x18", false]);
    assert.equal(mines, 1);
    verified = true;
    return { number: "0x18", parentHash: blockHash };
  });
  assert.equal(verified, true);
  assert.equal(mines, 1);
});

test("the fixture refuses a different receipt, a timeout and a forked successor", async () => {
  const hash = "0x" + "a".repeat(64);
  const blockHash = "0x" + "b".repeat(64);
  const receipt = { transactionHash: hash, blockNumber: "0x17", blockHash, status: "0x1" };
  let mines = 0;
  for (const bad of [{ transactionHash: blockHash }, { status: "0x0" }]) {
    await assert.rejects(mineAfterInclusion([hash], async (method) => {
      if (method === "evm_mine") mines++;
      return { ...receipt, ...bad };
    }), /fixture_receipt_invalid/);
  }
  const deadline = new AbortController();
  await assert.rejects(mineAfterInclusion([hash], async () => {
    deadline.abort();
    return null;
  }, { signal: deadline.signal }), { name: "AbortError" });
  assert.equal(mines, 0);
  await assert.rejects(mineAfterInclusion([hash], async (method) => {
    if (method === "eth_getTransactionReceipt") return receipt;
    if (method === "evm_mine") return ++mines;
    return { number: "0x18", parentHash: hash };
  }), /fixture_successor_missing/);
  assert.equal(mines, 1);
});

test(
  "installed Web2 Dance V2 on-chain reference registration: owner routine + offer binding -> Pass + reward credit, and member unrewarded routine -> Pass without deadlock",
  { timeout: 480_000 },
  async () => {
    const evidenceDir =
      process.env.PIRATE_ROUTINE_REG_EVIDENCE_DIR?.trim() || null;
    if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
    const workTmp = await mkdtemp(join(tmpdir(), "pirate-onchain-ref-reg-"));
    const community = await startPackagedDanceCommunity({
      useMinimalWebAssets: true,
    });
    let verdictMarginEmitted = false;
    try {
      const [ownerRoutineClip, memberTakeOnOwnerClip, memberRoutineClip, takeOnMemberClip] =
        await Promise.all([
          createSyntheticSevenSecondMp4(workTmp, 1),
          createSyntheticSevenSecondMp4(workTmp, 2),
          createSyntheticSevenSecondMp4(workTmp, 3),
          createSyntheticSevenSecondMp4(workTmp, 4),
        ]);

      // Precondition: zero routine rows and zero setReference events on chain.
      const preRoutineCount = await community.readSqliteRow<{ count: number }>(
        "SELECT count(*) AS count FROM dance_host_selections WHERE community_id=? AND song_key=? AND reference_id<>''",
        [community.communityId, community.songKey],
      );
      assert.equal(preRoutineCount?.count, 0);

      const commandAppliedEvent = danceVerdictsAbi.find(
        (e) => e.type === "event" && e.name === "CommandAppliedV2",
      )!;
      const preSetRefLogs = await community.anvilClient.getLogs({
        address: community.danceContract,
        event: commandAppliedEvent,
        args: { operation: danceOperation.setReference },
        fromBlock: community.publicationSource.pin.deploymentBlock,
        toBlock: "latest",
      });
      assert.equal(preSetRefLogs.length, 0, "no setReference calls before New dance");

      // 1. Controller posts a New dance routine through the normal installed route.
      const ownerRoutine = await postNewDanceRoutine({
        community,
        actor: community.operator,
        clip: ownerRoutineClip,
        requestId: "req_owner_routine_v2_01",
      });
      const ownerWireRefId = wireDanceReferenceId(ownerRoutine.referenceId);

      // Verify on-chain setReference landed cleanly with exact id/epoch/revision/layout.
      const ownerRefOnChainImmediate = await community.anvilClient.readContract({
        address: community.danceContract,
        abi: danceVerdictsAbi,
        functionName: "references",
        args: [ownerWireRefId],
      });
      assert.equal(ownerRefOnChainImmediate[0], BigInt(ownerRoutine.epoch));
      assert.equal(ownerRefOnChainImmediate[1], BigInt(ownerRoutine.revision));
      assert.equal(
        ownerRefOnChainImmediate[2].toLowerCase(),
        ownerRoutine.segmentLayoutSha256.toLowerCase(),
      );
      assert.equal(ownerRefOnChainImmediate[3], true);

      const setRefLogsAfterOwner = await community.anvilClient.getLogs({
        address: community.danceContract,
        event: commandAppliedEvent,
        args: { operation: danceOperation.setReference },
        fromBlock: community.publicationSource.pin.deploymentBlock,
        toBlock: "latest",
      });
      const ownerSetRefLog = setRefLogsAfterOwner.find(
        (l) => l.args.resourceId?.toLowerCase() === ownerWireRefId.toLowerCase(),
      );
      assert.ok(ownerSetRefLog, "expected CommandAppliedV2(SetReference) log for owner routine");
      assert.equal(ownerSetRefLog.args.resourceEpoch, 1n);
      const ownerSetRefReceipt =
        await community.anvilClient.getTransactionReceipt({
          hash: ownerSetRefLog.transactionHash!,
        });
      assert.equal(ownerSetRefReceipt.status, "success");

      // 2. Controller creates a short-window open reward offer and attaches it
      //    to the owner's named routine (idempotent; non-controller refused).
      const routineOfferId = "offer_owner_routine_v2_01";
      // Creation must reach the installed service before the offer opens.
      // Measured positive-path window: 90s (~3.2x observed 24.1-28.5s capture/render/verdict
      // duration on loaded lab runs); Step 5b runs the disjoint member routine during the wait.
      const offerOpensAt = Date.now() + 5_000;
      const offerCutoffAt = offerOpensAt + 90_000;
      const createOfferRes = await community.call("/api/operator/rewards/offers", {
        method: "POST",
        headers: {
          origin: community.origin,
          cookie: community.operator.cookieHeader,
          "x-csrf-token": community.operator.csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          offerId: routineOfferId,
          drawingId: "2",
          songKey: community.songKey,
          opensAt: offerOpensAt,
          cutoffAt: offerCutoffAt,
          purchaseHash: hashText("owner-routine-sim-megapot-purchase-2"),
          ticketIds: ["2"],
        }),
      });
      assert.equal(createOfferRes.status, 200, await createOfferRes.clone().text());

      // Non-controller cannot attach an offer to the routine.
      const nonControllerBindRes = await community.call(
        `/api/dance/songs/${community.songPostId}`,
        {
          method: "POST",
          headers: {
            origin: community.origin,
            cookie: community.member.cookieHeader,
            "x-csrf-token": community.member.csrf,
            "x-dance-account": community.member.accountId,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            referenceId: ownerRoutine.referenceId,
            offerId: routineOfferId,
          }),
        },
      );
      assert.equal(nonControllerBindRes.status, 403);
      assert.match(await nonControllerBindRes.text(), /dance_song_selection_forbidden/);

      // Controller attaches the open reward offer onto the owner routine.
      const bindOfferHeaders = {
        origin: community.origin,
        cookie: community.operator.cookieHeader,
        "x-csrf-token": community.operator.csrf,
        "x-dance-account": community.operator.accountId,
        "content-type": "application/json",
      };
      const bindOfferRes = await community.call(
        `/api/dance/songs/${community.songPostId}`,
        {
          method: "POST",
          headers: bindOfferHeaders,
          body: JSON.stringify({
            referenceId: ownerRoutine.referenceId,
            offerId: routineOfferId,
          }),
        },
      );
      assert.equal(bindOfferRes.status, 200, await bindOfferRes.clone().text());
      const boundBody = (await bindOfferRes.json()) as {
        selected: {
          reference: { id: string; revision: number } | null;
          offer: { offerId: string } | null;
        };
      };
      assert.equal(boundBody.selected.reference?.id, ownerRoutine.referenceId);
      assert.equal(boundBody.selected.offer?.offerId, routineOfferId);

      // Idempotent retry succeeds cleanly without emitting a duplicate setReference tx.
      const repeatBindRes = await community.call(
        `/api/dance/songs/${community.songPostId}`,
        {
          method: "POST",
          headers: bindOfferHeaders,
          body: JSON.stringify({
            referenceId: ownerRoutine.referenceId,
            offerId: routineOfferId,
          }),
        },
      );
      assert.equal(repeatBindRes.status, 200, await repeatBindRes.clone().text());
      const setRefLogsAfterRepeat = await community.anvilClient.getLogs({
        address: community.danceContract,
        event: commandAppliedEvent,
        args: { operation: danceOperation.setReference },
        fromBlock: community.publicationSource.pin.deploymentBlock,
        toBlock: "latest",
      });
      assert.equal(
        setRefLogsAfterRepeat.length,
        setRefLogsAfterOwner.length,
        "idempotent retry must not send a redundant setReference tx",
      );

      if (Date.now() < offerOpensAt + 150) {
        await new Promise((r) => setTimeout(r, offerOpensAt + 150 - Date.now()));
      }

      // 3. Another member explicitly selects the named owner routine carrying
      //    the attached reward offer, captures, uploads, and submits; owner
      //    watches and issues Pass. While the offer is open, the catalogue must
      //    show EXACTLY ONE choice for the owner's reference, carrying the offer.
      const memberChoices = await fetchCatalogueChoices(
        community,
        community.member,
      );
      const ownerRoutineChoicesWhileOpen = memberChoices.filter(
        (c) => c.reference?.id === ownerRoutine.referenceId,
      );
      assert.equal(
        ownerRoutineChoicesWhileOpen.length,
        1,
        `expected exactly one catalogue choice for owner routine while offer is open, got ${JSON.stringify(ownerRoutineChoicesWhileOpen)}`,
      );
      const rewardedRoutineChoice = ownerRoutineChoicesWhileOpen[0]!;
      assert.equal(
        rewardedRoutineChoice.offerId,
        routineOfferId,
        `expected the sole owner routine choice to carry offerId=${routineOfferId}`,
      );

      const ownerRoutineTake = await submitWatchAndPassRoutineTake({
        community,
        actor: community.member,
        choice: rewardedRoutineChoice,
        clip: memberTakeOnOwnerClip,
        tag: "owner_routine_rewarded",
      });

      // 4. Verify on chain at the accepted verdict block:
      //    - ctx.references(ownerWireRefId) matches exact id/epoch/revision/layout
      //    - registerSubmission & commitVerdict receipts link that exact reference + offer
      const acceptedBlock = BigInt(ownerRoutineTake.review.canonical!.blockNumber!);
      const verdictTxHash = ownerRoutineTake.review.canonical!.transactionHash as Hex;
      const verdictReceipt = await community.anvilClient.getTransactionReceipt({
        hash: verdictTxHash,
      });
      assert.equal(verdictReceipt.status, "success");

      const refAtAcceptedBlock = await community.anvilClient.readContract({
        address: community.danceContract,
        abi: danceVerdictsAbi,
        functionName: "references",
        args: [ownerWireRefId],
        blockNumber: acceptedBlock,
      });
      assert.equal(refAtAcceptedBlock[0], BigInt(ownerRoutine.epoch));
      assert.equal(refAtAcceptedBlock[1], BigInt(ownerRoutine.revision));
      assert.equal(
        refAtAcceptedBlock[2].toLowerCase(),
        ownerRoutine.segmentLayoutSha256.toLowerCase(),
      );
      assert.equal(refAtAcceptedBlock[3], true);

      const submissionId = danceSubmissionId(
        community.publicationSource.domain,
        community.member.wallet,
        ownerRoutineTake.reviewId,
      );
      const registration = await community.anvilClient.readContract({
        address: community.danceContract,
        abi: danceVerdictsAbi,
        functionName: "registrationOf",
        args: [submissionId],
        blockNumber: acceptedBlock,
      });
      const decodedReg = decodeDanceRegistration(
        community.publicationSource.domain,
        registration[0],
        registration[1],
        registration[2],
      );
      assert.equal(decodedReg.capture.referenceSelection.present, true);
      assert.equal(
        decodedReg.capture.referenceSelection.id.toLowerCase(),
        ownerWireRefId.toLowerCase(),
      );
      assert.equal(decodedReg.capture.referenceSelection.epoch, BigInt(ownerRoutine.epoch));
      assert.equal(
        decodedReg.capture.referenceSelection.revision,
        BigInt(ownerRoutine.revision),
      );
      assert.equal(
        decodedReg.capture.referenceSelection.segmentLayoutSha256.toLowerCase(),
        ownerRoutine.segmentLayoutSha256.toLowerCase(),
      );
      assert.equal(decodedReg.capture.offer.present, true);
      assert.equal(
        decodedReg.capture.offer.offerIdCommitment.toLowerCase(),
        danceOfferId(
          community.publicationSource.domain,
          routineOfferId,
        ).toLowerCase(),
      );
      assert.equal(
        decodedReg.capture.offer.opensAtMs,
        BigInt(offerOpensAt),
        "frozen on-chain capture opensAtMs must match supplied offerOpensAt",
      );
      assert.equal(
        decodedReg.capture.offer.cutoffAtMs,
        BigInt(offerCutoffAt),
        "frozen on-chain capture cutoffAtMs must match supplied offerCutoffAt",
      );

      const regCmdLogs = await community.anvilClient.getLogs({
        address: community.danceContract,
        event: commandAppliedEvent,
        args: { operation: danceOperation.registerSubmission },
        fromBlock: community.publicationSource.pin.deploymentBlock,
        toBlock: acceptedBlock,
      });
      const ownerRegCmdLog = regCmdLogs.find(
        (l) => l.args.resourceId?.toLowerCase() === submissionId.toLowerCase(),
      );
      assert.ok(ownerRegCmdLog, "expected CommandAppliedV2(RegisterSubmission) receipt");
      const ownerRegReceipt = await community.anvilClient.getTransactionReceipt({
        hash: ownerRegCmdLog.transactionHash!,
      });
      assert.equal(ownerRegReceipt.status, "success");

      let decodeFailureCount = 0;
      let matchingEventCount = 0;
      let matchedCategory: number | null = null;
      let matchedCommittedAtSeconds: bigint | null = null;
      let verdictWithinOfferWindow: boolean | null = null;
      for (const entry of verdictReceipt.logs) {
        if (entry.address.toLowerCase() !== community.danceContract.toLowerCase()) {
          continue;
        }
        try {
          const decoded = decodeEventLog({
            abi: danceVerdictsAbi,
            data: entry.data,
            topics: entry.topics,
          });
          if (
            decoded.eventName === "VerdictCommittedV2" &&
            decoded.args.submissionId.toLowerCase() === submissionId.toLowerCase()
          ) {
            matchingEventCount += 1;
            matchedCategory = Number(decoded.args.verdict.category);
            matchedCommittedAtSeconds = decoded.args.verdict.committedAtSeconds;
            verdictWithinOfferWindow =
              decoded.args.verdict.withinFrozenOfferWindow;
          }
        } catch {
          decodeFailureCount += 1;
        }
      }
      const frozenOpensAtMs = decodedReg.capture.offer.opensAtMs;
      const frozenCutoffAtMs = decodedReg.capture.offer.cutoffAtMs;
      const safeBigInt = (v: bigint | null): number | null => {
        if (v === null) return null;
        const abs = v < 0n ? -v : v;
        return abs <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : null;
      };
      const diagCommittedAtMs =
        matchingEventCount === 1 && matchedCommittedAtSeconds !== null
          ? matchedCommittedAtSeconds * 1000n
          : null;
      const commitMinusOpensMs = safeBigInt(
        diagCommittedAtMs !== null ? diagCommittedAtMs - frozenOpensAtMs : null,
      );
      const cutoffMinusCommitMs = safeBigInt(
        diagCommittedAtMs !== null ? frozenCutoffAtMs - diagCommittedAtMs : null,
      );
      const marginReason:
        | "ok"
        | "no_matching_commit"
        | "multiple_matching_commits"
        | "missing_committed_at"
        | "bigint_overflow" =
        matchingEventCount === 0
          ? "no_matching_commit"
          : matchingEventCount > 1
            ? "multiple_matching_commits"
            : matchedCommittedAtSeconds === null
              ? "missing_committed_at"
              : cutoffMinusCommitMs === null || commitMinusOpensMs === null
                ? "bigint_overflow"
                : "ok";
      verdictMarginEmitted = true;
      console.log(
        JSON.stringify({
          event: "dance-verdict-window-margin",
          decodeFailureCount,
          matchingEventCount,
          category: matchingEventCount === 1 ? matchedCategory : null,
          withinFrozenOfferWindow:
            matchingEventCount === 1 ? verdictWithinOfferWindow : null,
          commitMinusOpensMs,
          cutoffMinusCommitMs,
          marginReason,
        }),
      );
      assert.equal(
        matchingEventCount,
        1,
        `expected exactly one VerdictCommittedV2 event (decodeFailureCount=${decodeFailureCount})`,
      );
      assert.equal(
        matchedCategory,
        1,
        `expected VerdictCommittedV2 category=1, got ${matchedCategory}`,
      );
      assert.equal(
        verdictWithinOfferWindow,
        true,
        "on-chain VerdictCommittedV2 must mark withinFrozenOfferWindow=true",
      );
      assert.ok(
        matchedCommittedAtSeconds !== null,
        "expected non-null VerdictCommittedV2 committedAtSeconds",
      );
      const committedAtMs = matchedCommittedAtSeconds * 1000n;
      assert.ok(
        committedAtMs >= decodedReg.capture.offer.opensAtMs &&
          committedAtMs < decodedReg.capture.offer.cutoffAtMs,
        `expected decoded commit (${committedAtMs}) within [${decodedReg.capture.offer.opensAtMs}, ${decodedReg.capture.offer.cutoffAtMs})`,
      );

      // Verify public verdict readback also binds the routine reference.
      const pubVerdictsRes = await community.call(
        `/api/public/dance/verdicts?wallet=${community.member.wallet}&songKey=${encodeURIComponent(community.songKey)}`,
      );
      assert.equal(pubVerdictsRes.status, 200, await pubVerdictsRes.clone().text());
      const pubVerdicts = (await pubVerdictsRes.json()) as DancePublicVerdictsPage;
      const pubItem = pubVerdicts.items.find(
        (i) => i.reviewId === ownerRoutineTake.reviewId,
      );
      assert.ok(pubItem);
      assert.equal(pubItem.referenceId, ownerRoutine.referenceId);
      assert.equal(pubItem.verdict, "pass");

      // 5. Member-posted unrewarded routine proof (disjoint referenceId, offerId:null;
      //    executes while routineOfferId's real-clock window elapses before close/settle):
      //    - secondMember posts a New dance routine -> setReference publishes cleanly
      //    - controller attempting to attach an offer onto member routine is refused
      //      with 403 dance_routine_offer_owner_only (member tiles carry no reward)
      //    - member takes and owner passes it cleanly without decision_pending deadlock
      const secondMember = await community.signInDisposableMember();
      const memberRoutine = await postNewDanceRoutine({
        community,
        actor: secondMember,
        clip: memberRoutineClip,
        requestId: "req_member_routine_v2_01",
      });
      const memberWireRefId = wireDanceReferenceId(memberRoutine.referenceId);
      const memberRefOnChain = await community.anvilClient.readContract({
        address: community.danceContract,
        abi: danceVerdictsAbi,
        functionName: "references",
        args: [memberWireRefId],
      });
      assert.equal(memberRefOnChain[0], BigInt(memberRoutine.epoch));
      assert.equal(memberRefOnChain[1], BigInt(memberRoutine.revision));
      assert.equal(
        memberRefOnChain[2].toLowerCase(),
        memberRoutine.segmentLayoutSha256.toLowerCase(),
      );
      assert.equal(memberRefOnChain[3], true);

      const memberOfferRefuseRes = await community.call(
        `/api/dance/songs/${community.songPostId}`,
        {
          method: "POST",
          headers: bindOfferHeaders,
          body: JSON.stringify({
            referenceId: memberRoutine.referenceId,
            offerId: community.rewardOfferId,
          }),
        },
      );
      assert.equal(memberOfferRefuseRes.status, 403);
      assert.match(
        await memberOfferRefuseRes.text(),
        /dance_routine_offer_owner_only/,
      );

      const choicesAfterMemberRoutine = await fetchCatalogueChoices(
        community,
        community.member,
      );
      const memberRoutineChoices = choicesAfterMemberRoutine.filter(
        (c) => c.reference?.id === memberRoutine.referenceId,
      );
      assert.equal(memberRoutineChoices.length, 1);
      assert.equal(
        memberRoutineChoices[0]!.offerId,
        null,
        "member-made routine tile must carry no reward offer",
      );

      const memberRoutineTake = await submitWatchAndPassRoutineTake({
        community,
        actor: community.member,
        choice: memberRoutineChoices[0]!,
        clip: takeOnMemberClip,
        tag: "member_routine_unrewarded",
      });
      assert.equal(memberRoutineTake.review.state, "canonical");
      assert.equal(memberRoutineTake.review.canonical?.verdict, "pass");
      assert.equal(memberRoutineTake.review.canonical?.finality, "safe");

      // 6. Close and settle the owner routine's reward offer and verify reward credit
      //    is issued strictly for that exact routine-referenced take.
      if (Date.now() < offerCutoffAt + 300) {
        await new Promise((r) => setTimeout(r, offerCutoffAt + 300 - Date.now()));
      }
      await community.syncAnvilClockAheadOf(offerCutoffAt, 5);

      const operatorRewardHeaders = {
        origin: community.origin,
        cookie: community.operator.cookieHeader,
        "x-csrf-token": community.operator.csrf,
        "content-type": "application/json",
      };
      const closeOfferRes = await community.call(
        `/api/operator/rewards/offers/${routineOfferId}/close`,
        { method: "POST", headers: operatorRewardHeaders, body: "{}" },
      );
      assert.equal(closeOfferRes.status, 200, await closeOfferRes.clone().text());
      const closedOffer = (await closeOfferRes.json()) as {
        state: string;
        entries: Array<{ accountId: string; wallet: string; evidenceHash: string }>;
      };
      assert.equal(closedOffer.state, "closed");
      assert.equal(closedOffer.entries.length, 1);
      assert.equal(closedOffer.entries[0]!.accountId, community.member.accountId);
      assert.equal(
        closedOffer.entries[0]!.evidenceHash.toLowerCase(),
        ownerRoutineTake.review.canonical!.evidenceHash!.toLowerCase(),
      );

      const settleOfferRes = await community.call(
        `/api/operator/rewards/offers/${routineOfferId}/settle`,
        { method: "POST", headers: operatorRewardHeaders, body: "{}" },
      );
      assert.equal(settleOfferRes.status, 200, await settleOfferRes.clone().text());
      const settledOffer = (await settleOfferRes.json()) as {
        state: string;
        payoutAtomic: string;
      };
      assert.equal(settledOffer.state, "settled");
      assert.equal(settledOffer.payoutAtomic, "10000000");

      const creditsRes = await community.call("/api/rewards/credits", {
        headers: { cookie: community.member.cookieHeader },
      });
      assert.equal(creditsRes.status, 200, await creditsRes.clone().text());
      const credits = (await creditsRes.json()) as { items: RewardCredit[] };
      const routineCredit = credits.items.find(
        (c) => c.offer_id === routineOfferId,
      );
      assert.ok(routineCredit, "member must receive reward credit for routine take");
      assert.equal(routineCredit.amount_atomic, "10000000");

      // Once the offer closes and settles, the owner's routine automatically
      // returns to the member catalogue as a single unrewarded choice.
      const choicesAfterOfferSettled = await fetchCatalogueChoices(
        community,
        community.member,
      );
      const ownerRoutineChoicesAfterSettled = choicesAfterOfferSettled.filter(
        (c) => c.reference?.id === ownerRoutine.referenceId,
      );
      assert.equal(
        ownerRoutineChoicesAfterSettled.length,
        1,
        `expected one unrewarded choice for owner routine after offer settles, got ${JSON.stringify(ownerRoutineChoicesAfterSettled)}`,
      );
      assert.equal(ownerRoutineChoicesAfterSettled[0]!.offerId, null);

      if (evidenceDir) {
        await writeFile(
          join(evidenceDir, "post-fix-onchain-readbacks.json"),
          JSON.stringify(
            {
              danceContract: community.danceContract,
              communityId: community.communityId,
              songKey: community.songKey,
              ownerRoutine: {
                mediaId: ownerRoutine.mediaId,
                referenceId: ownerRoutine.referenceId,
                wireReferenceId: ownerWireRefId,
                epoch: refAtAcceptedBlock[0].toString(),
                revision: refAtAcceptedBlock[1].toString(),
                segmentLayoutSha256: refAtAcceptedBlock[2],
                active: refAtAcceptedBlock[3],
                setReferenceTxHash: ownerSetRefLog.transactionHash,
                setReferenceBlock: ownerSetRefLog.blockNumber?.toString(),
                offerId: routineOfferId,
                submissionId,
                registerSubmissionTxHash: ownerRegCmdLog.transactionHash,
                commitVerdictTxHash: verdictTxHash,
                acceptedBlock: acceptedBlock.toString(),
                verdictWithinOfferWindow,
                rewardCreditId: routineCredit.credit_id,
                rewardAmountAtomic: routineCredit.amount_atomic,
              },
              memberRoutine: {
                mediaId: memberRoutine.mediaId,
                referenceId: memberRoutine.referenceId,
                wireReferenceId: memberWireRefId,
                epoch: memberRefOnChain[0].toString(),
                revision: memberRefOnChain[1].toString(),
                segmentLayoutSha256: memberRefOnChain[2],
                active: memberRefOnChain[3],
                ownerOfferBindingRefusedStatus: memberOfferRefuseRes.status,
                takeReviewId: memberRoutineTake.reviewId,
                takeVerdict: memberRoutineTake.review.canonical?.verdict,
                takeVerdictTxHash:
                  memberRoutineTake.review.canonical?.transactionHash,
                takeVerdictBlock:
                  memberRoutineTake.review.canonical?.blockNumber,
              },
            },
            null,
            2,
          ) + "\n",
        );
      }
    } finally {
      if (!verdictMarginEmitted) {
        console.log(
          JSON.stringify({
            event: "dance-verdict-window-margin",
            decodeFailureCount: null,
            matchingEventCount: null,
            category: null,
            withinFrozenOfferWindow: null,
            commitMinusOpensMs: null,
            cutoffMinusCommitMs: null,
            marginReason: "exited_before_verdict_check",
          }),
        );
      }
      await community.close();
      await rm(workTmp, { recursive: true, force: true }).catch(() => {});
    }
  },
);
