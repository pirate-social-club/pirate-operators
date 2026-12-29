/** Story-only simulated ports, adapted from c7 dance-camera.fixtures/stories.
 * Uses a canvas camera and immutable encoded local fixture, never a provider.
 * Production services do not import this module. */
import { DanceSongPage } from "../src/dance/source/dance-song-page.tsx";
import { DanceReviewPage } from "../src/dance/source/dance-review-page.tsx";
import type {
  createDanceRecorder,
  DanceRecorderView,
} from "../src/dance/source/dance-recorder.ts";
import { danceSession } from "../src/dance/source/dance-preparation-api.ts";
import {
  cameraFailure,
  VideoCaptureError,
} from "../src/dance/source/platform/capture-failure.ts";
import { DanceClientError } from "../src/dance/client.ts";
import { MediaHttpError } from "../src/media/client.ts";
import {
  captureFixture,
  consent,
  hash,
  sha,
  mediaFixture,
  reviewFixture,
  simulatedSource,
  scope,
} from "./dance-source-fixtures.ts";
export type DanceStoryMode =
  | "desktop"
  | "camera"
  | "saved"
  | "pending"
  | "passed_verdict"
  | "submitted_review"
  | "check_failed"
  | "owner"
  | "permission"
  | "no_camera"
  | "camera_busy"
  | "slow"
  | "offline"
  | "unknown"
  | "denied_after_load"
  | "loading"
  | "anonymous"
  | "error"
  | "held"
  | TakeFailureMode;
/** A take that fails while recording or saving, the way production fails. */
export type TakeFailureMode =
  | "take_stopped"
  | "take_turned"
  | "take_left"
  | "take_unusable"
  | "take_late"
  | "take_refused"
  | "take_daily_limit"
  | "storage_full";
// The capture layer's own errors, with its messages (platform/capture.ts), and
// the browser's error when an IndexedDB write runs out of space.
const takeFailure = (mode: TakeFailureMode): Error =>
  mode === "take_stopped"
    ? new VideoCaptureError("encoder_failed", "Recording stopped. Try again.")
    : mode === "take_turned"
      ? new VideoCaptureError(
          "orientation_lost",
          "The phone rotated during capture. Retake in one orientation.",
        )
      : mode === "take_left"
        ? new VideoCaptureError(
            "interrupted",
            "The recording stopped because you left the page. Record again.",
          )
        : mode === "take_unusable"
          ? new VideoCaptureError(
              "invalid_media",
              "This video’s format isn’t supported. Record it here or choose another.",
            )
          : mode === "take_late"
            ? // What the take ends with when the microphone started too late.
              new Error("dance_capture_incomplete")
          : mode === "take_refused"
            ? new MediaHttpError(429, "media_capacity_full_unfinished")
            : mode === "take_daily_limit"
              ? new MediaHttpError(429, "media_capacity_full_dances_today")
              : new DOMException("browser text", "QuotaExceededError");
const takeFails = (mode: DanceStoryMode): mode is TakeFailureMode =>
  mode.startsWith("take_") || mode === "storage_full";
const fixtureUrl = new URL(
  "./dance-fixtures/paper-neutral-avc-aac.mp4",
  import.meta.url,
).href;
export function DanceStory(props: { mode: DanceStoryMode }) {
  const f = simulatedSource();
  Object.assign(f.c, captureFixture(Date.now()));
  f.setStatus(mediaFixture(f.c));
  f.setReview(reviewFixture(f.c));
  let account = props.mode === "anonymous" ? null : scope,
    refused = false,
    observations = 0,
    submitted = false;
  const listeners = new Set<() => void>();
  const recorder: typeof createDanceRecorder = (options) => {
    const session = danceSession(f.c, options.media.maximumBytes),
      ready = {
        kind: "capture_ready" as const,
        session,
        context: {
          session,
          reference: {
            canonical_song_start_ms: f.c.startSample / 48,
            canonical_song_end_ms: (f.c.startSample + f.c.durationSamples) / 48,
          },
        },
        assertCurrent: () => {},
      };
    let stream: MediaStream | undefined;
    const camera = (): DanceRecorderView => {
      if (!stream) {
        const canvas = document.createElement("canvas");
        canvas.width = 720;
        canvas.height = 1280;
        const brush = canvas.getContext("2d")!;
        brush.fillStyle = "#263b49";
        brush.fillRect(0, 0, 720, 1280);
        stream = canvas.captureStream(30);
      }
      return { kind: "camera", ready, stream };
    };
    const view = (kind: "processing" | "review"): DanceRecorderView => ({
      kind: "upload",
      upload: { kind, session },
    });
    const stop = () => {
      for (const track of stream?.getTracks() ?? []) track.stop();
      stream = undefined;
    };
    const original = async () => {
      const response = await fetch(fixtureUrl, { credentials: "omit" });
      if (!response.ok) throw Error("story_fixture_missing");
      return new File([await response.blob()], "dance.mp4", {
        type: "video/mp4",
      });
    };
    let kept: File | undefined;
    const save = async (file: File) => {
      await f.seed({
        upload: {
          requestId: "story_original_request",
          recordingSha256: sha(16),
          bytes: file.size,
          mediaId: "media",
          put: "acknowledged",
          status: mediaFixture(f.c),
        },
      });
      return view("processing");
    };
    return {
      flip: async () => camera(),
      prepare: async () => {
        if (props.mode === "saved") {
          await f.seed();
          return { kind: "recovery", session };
        }
        return {
          kind: "objectives",
          session: null,
          context: { consent: options.consent },
        };
      },
      enter: async () => {
        if (props.mode === "permission" && !refused) {
          refused = true;
          throw new VideoCaptureError(
            "camera_denied",
            "Simulated permission refusal",
          );
        }
        if (
          (props.mode === "no_camera" || props.mode === "camera_busy") &&
          !refused
        ) {
          refused = true;
          // The browser's own failure, mapped by the production mapping.
          throw cameraFailure(
            new DOMException(
              "browser text",
              props.mode === "no_camera" ? "NotFoundError" : "NotReadableError",
            ),
          );
        }
        await f.seed();
        return camera();
      },
      record: async (_signal, stage, progress, preview) => {
        stage("recording");
        progress(0);
        // As in the real recorder, a capture failure leaves no take, while a
        // full disk fails saving a finished take, which is kept for "Resume
        // recording" (dance-recorder.ts recover).
        if (takeFails(props.mode) && props.mode !== "storage_full" && !refused) {
          refused = true;
          throw takeFailure(props.mode);
        }
        const file = await original();
        preview?.(
          {
            sessionId: f.c.captureId,
            termsHash: f.c.termsHash,
            durationMs: session.body_end_ms,
            file,
          },
          f.c.expiresAtMs,
        );
        stop();
        if (props.mode === "storage_full" && !refused) {
          refused = true;
          kept = file;
          stage("saving");
          throw takeFailure(props.mode);
        }
        return save(file);
      },
      observe: async () => {
        observations++;
        if (props.mode === "offline" && observations === 1)
          throw TypeError("Simulated offline observation");
        return view(
          props.mode === "slow" && observations < 3 ? "processing" : "review",
        );
      },
      localPreview: async () => ({
        blob: await original(),
        expiresAtMs: f.c.expiresAtMs,
      }),
      recover: async () => {
        if (kept) {
          const file = kept;
          kept = undefined;
          return save(file);
        }
        return {
          kind: "objectives",
          session: null,
          context: { consent: options.consent },
        };
      },
      resume: async () => {
        const file = await original();
        await f.seed({
          upload: {
            requestId: "story_saved_request",
            recordingSha256: sha(16),
            bytes: file.size,
            mediaId: "media",
            put: "acknowledged",
            status: mediaFixture(f.c),
          },
        });
        return view("review");
      },
      newAttempt: async () => camera(),
      discard: async () => "discarded",
      pause: stop,
      dispose: stop,
      cancelBeforeTake: async () => {},
    };
  };
  if (props.mode === "unknown") {
    f.client.submit = async () => {
      if (!submitted) {
        submitted = true;
        throw new TypeError("Simulated lost accepted acknowledgement");
      }
      return {
        version: "pirate.dance/1",
        commandId: "fixture_dispatch_rebinds_original",
        reviewId: f.c.captureId,
        revision: 1,
        state: "awaiting_review",
        intentId: null,
      };
    };
  }
  if (props.mode === "denied_after_load") {
    const status = f.ports.media.status;
    f.ports.media.status = async (...args) => {
      if (submitted)
        throw new DanceClientError("dance_request_denied", false, 401);
      submitted = true;
      return status(...args);
    };
  }
  const playback = {
    ...f.ports.playback,
    reference: async () => ({
      url: fixtureUrl,
      expiresAt: Date.now() + 60000,
      renewAt: Date.now() + 30000,
    }),
  };
  const baseReview = reviewFixture(f.c);
  const passedReview = {
    ...baseReview,
    state: "passed" as const,
    decision: {
      commandId: "story-pass-1",
      intentId: "story-pass-1",
      localIntegrityHash: `0x${"ab".repeat(32)}`,
      preimage: {
        submissionId: baseReview.reviewId,
        verdict: "pass" as const,
        intentAcceptedAtMs: baseReview.receipt.trustedSubmittedAtMs + 1000,
      },
    },
    canonical: {
      version: "pirate.dance-verdict/1" as const,
      verification: "coordinator-validated/1" as const,
      commandId: "story-pass-1",
      submissionId: baseReview.reviewId,
      intentIntegrityHash: `0x${"ab".repeat(32)}`,
      verdict: "pass" as const,
      canonical: true,
      removed: false as const,
      finality: "safe" as const,
      committedAtSeconds: String(Math.floor(Date.now() / 1000)),
      source: { ...f.c.source },
    },
  };
  if (props.mode === "check_failed")
    f.client.observe = async () => {
      throw new TypeError("Simulated offline read");
    };
  if (props.mode === "submitted_review" || props.mode === "check_failed") {
    return (
      <DanceReviewPage
        source={{ ...f.ports, playback, nowMs: Date.now }}
        songLabel="Fixture song"
        reviewId={baseReview.reviewId}
        onBack={() => {}}
        onAccessLost={() => {}}
        onSignIn={() => {}}
      />
    );
  }
  return (
    <DanceSongPage
      browseOnly={props.mode === "desktop"}
      communityId={scope.communityId}
      songKey={scope.songKey}
      recorder={recorder}
      playback={playback}
      account={{
        current: () => account,
        load: async () =>
          props.mode === "loading" ? new Promise(() => {}) : account,
        subscribe: (callback) => {
          listeners.add(callback);
          return () => listeners.delete(callback);
        },
      }}
      catalogue={{
        options: async () => {
          if (props.mode === "error")
            throw Error("Simulated catalogue failure");
          return {
            choices: [
              {
                ...scope,
                title: "Fixture song",
                durationMs: f.c.durationSamples / 48,
                playback: "ready",
                recordingAllowed: props.mode !== "held",
              },
            ],
            consent:
              props.mode === "held"
                ? { ...consent, admission: "review_pending" }
                : consent,
            owner: props.mode === "owner",
            cursor: null,
          };
        },
        latest: async () =>
          props.mode === "pending"
            ? baseReview
            : props.mode === "passed_verdict"
              ? (passedReview as never)
              : null,
      }}
      source={(selected, terms, current) => ({
        ...f.ports,
        scope: selected,
        consent: terms,
        currentScope: current,
        playback,
        nowMs: Date.now,
      })}
      details={async () => ({ artist: "tidewater.pirate", dancer: "wavemaker.pirate" })}
      onBack={() => {}}
      onSignIn={() => {}}
    />
  );
}
