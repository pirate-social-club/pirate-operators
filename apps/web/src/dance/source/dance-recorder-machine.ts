import {
  assign,
  createActor,
  fromPromise,
  setup,
  type ActorRefFrom,
} from "xstate";
import type {
  createDanceRecorder,
  DanceRecorderStage,
  DanceRecorderView,
} from "./dance-recorder.ts";
import type { DanceReviewView } from "./dance-review-controller.ts";
import { danceReviewPending } from "./dance-review-api.ts";
import { VideoCaptureError } from "./platform/capture-failure.ts";
import { privateAccessLost } from "../client.ts";

type Recorder = ReturnType<typeof createDanceRecorder>;
interface JourneyContext {
  readonly view: DanceRecorderView | null;
  readonly review: DanceReviewView | null;
  readonly error: unknown;
  readonly stage: DanceRecorderStage;
  readonly elapsed: number;
  readonly observations: number;
  /** Nothing has been recorded, has failed or is being recovered since the
   * last view was loaded, so a return from the background simply prepares
   * again. False from the first Record tap or the first entry to recovery. */
  readonly fresh: boolean;
}
type JourneyEvent =
  | {
      readonly type:
        | "RECORD"
        | "FLIP"
        | "RESUME"
        | "RETRY"
        | "NEW_ATTEMPT"
        | "DISCARD"
        | "BACKGROUND"
        | "FOREGROUND"
        | "REVIEW_WRITE"
        | "ACCESS_LOST";
    }
  | { readonly type: "STAGE"; readonly stage: DanceRecorderStage }
  | { readonly type: "PROGRESS"; readonly elapsed: number }
  | { readonly type: "REVIEW_FACT"; readonly view: DanceReviewView }
  | { readonly type: "REVIEW_ERROR"; readonly error: unknown };
interface Operations {
  readonly recorder?: Recorder;
  readonly termsHash?: string;
  readonly initialReview?: boolean;
  readonly preview?: (blob: Blob, expiresAtMs: number) => void;
  readonly pause?: () => void;
}
const session = (view: DanceRecorderView | null) =>
  view?.kind === "camera"
    ? view.ready.session
    : view?.kind === "upload"
      ? view.upload.session
      : view?.session;
const processing = (view: DanceRecorderView | null) =>
  view?.kind === "upload" &&
  (view.upload.kind === "processing" || view.upload.kind === "reconciling");
const overAndSent = (view: DanceRecorderView) =>
  (view.kind === "terminal" || view.kind === "expired") && !view.unsent;
/** The dance in the way could not be put away, so it is still there. */
export class DanceDiscardError extends Error {
  constructor(cause: unknown) {
    super("dance_discard_failed", { cause });
  }
}
/** Recovery found no reservation, recording or request to recover. */
const nothingToRecover = (error: unknown) =>
  error instanceof Error && error.message === "dance_legacy_original_missing";
const authorityChanged = (error: unknown) =>
  privateAccessLost(error) ||
  (error instanceof Error &&
    /scope_changed|account_changed|session_changed|target_changed/u.test(
      error.message,
    ));

/** One owner for camera -> retained preview -> processing -> human review.
 * Only deliberate events can invoke command recovery or submission. Timed
 * observation receives the recorder's separate read-only capability. */
export function createDanceRecorderMachine(operations: Operations) {
  const recorder = () => {
    if (!operations.recorder) throw new Error("dance_recorder_unavailable");
    return operations.recorder;
  };
  return setup({
    // SAFETY: These empty values declare XState’s phantom schema; actual context and events are constructed below.
    types: { context: {} as JourneyContext, events: {} as JourneyEvent },
    actors: {
      prepare: fromPromise<DanceRecorderView>(({ signal }) =>
        recorder().prepare(operations.termsHash!, signal),
      ),
      enter: fromPromise<DanceRecorderView, JourneyContext>(
        ({ input, signal }) => {
          const selected = input.view;
          if (!selected) throw new Error("dance_recorder_unavailable");
          return recorder().enter(
            selected.kind === "objectives"
              ? selected.context.consent.termsHash
              : session(selected)!.terms_hash,
            signal,
          );
        },
      ),
      flip: fromPromise<DanceRecorderView>(({ signal }) => recorder().flip(signal)),
      record: fromPromise<
        DanceRecorderView,
        { readonly report: (event: JourneyEvent) => void }
      >(({ signal, input }) =>
        recorder().record(
          signal,
          (stage) => input.report({ type: "STAGE", stage }),
          (elapsed) => input.report({ type: "PROGRESS", elapsed }),
          (take, expires) => operations.preview?.(take.file, expires),
        ),
      ),
      observe: fromPromise<DanceRecorderView, JourneyContext>(
        ({ input, signal }) => {
          const selected = session(input.view);
          if (!selected) throw new Error("dance_recorder_unavailable");
          return recorder().observe(selected, signal);
        },
      ),
      recover: fromPromise<DanceRecorderView>(({ signal }) =>
        recorder().recover(operations.termsHash!, signal, () => {}),
      ),
      resume: fromPromise<DanceRecorderView, JourneyContext>(
        async ({ input, signal }) => {
          const selected = session(input.view);
          if (!selected) throw new Error("dance_recorder_unavailable");
          const saved = await recorder().localPreview(
            selected.session_id,
            signal,
          );
          if (saved) operations.preview?.(saved.blob, saved.expiresAtMs);
          return recorder().resume(selected.session_id, signal);
        },
      ),
      newAttempt: fromPromise<DanceRecorderView>(({ signal }) =>
        recorder().newAttempt(operations.termsHash!, signal),
      ),
      discard: fromPromise<"discarded" | "sent">(({ signal }) =>
        recorder()
          .discard(signal)
          .catch((error: unknown) => {
            throw authorityChanged(error) ? error : new DanceDiscardError(error);
          }),
      ),
    },
    actions: {
      // SAFETY: Only the typed promise actors below dispatch done events to this action; every actor returns DanceRecorderView.
      saveView: assign(({ event }) => ({
        view: "output" in event ? (event.output as DanceRecorderView) : null,
        error: null,
        fresh: true,
      })),
      failure: assign(({ event }) => ({
        error:
          "error" in event
            ? event.error
            : new Error("dance_recorder_unavailable"),
      })),
      pause: () => operations.pause?.(),
      clearPrivate: assign({ view: null, review: null, error: null }),
      resetReads: assign({ observations: 0 }),
      incrementReads: assign(({ context }) => ({
        observations: context.observations + 1,
      })),
      // The same reason the capture gives when the page hides during a take
      // (platform/capture.ts, pageHidden).
      leftDuringTake: assign({
        error: () =>
          new VideoCaptureError(
            "interrupted",
            "The recording stopped. Record again.",
          ),
      }),
    },
  }).createMachine({
    id: "danceJourney",
    initial: "initializing",
    context: {
      view: null,
      review: null,
      error: null,
      stage: "preparing_audio",
      elapsed: 0,
      observations: 0,
      fresh: true,
    },
    on: {
      BACKGROUND: { target: ".paused", actions: "pause" },
      ACCESS_LOST: { target: ".recovery", actions: ["pause", "clearPrivate"] },
    },
    states: {
      initializing: {
        always: [
          { guard: () => !!operations.initialReview, target: "review" },
          { target: "preparing" },
        ],
      },
      preparing: {
        invoke: {
          src: "prepare",
          onDone: [
            // The last dance of this song is over and the person asked for the
            // next one. Only a recording that was never sent is worth a word.
            { guard: ({ event }) => overAndSent(event.output), actions: "saveView", target: "newAttempt" },
            { actions: "saveView", target: "route" },
          ],
          onError: { actions: "failure", target: "recovery" },
        },
      },
      route: {
        always: [
          {
            guard: ({ context }) => context.view?.kind === "objectives",
            target: "entering",
          },
          {
            guard: ({ context }) => context.view?.kind === "camera",
            target: "camera",
          },
          {
            guard: ({ context }) => processing(context.view),
            target: "processing",
            actions: "resetReads",
          },
          {
            guard: ({ context }) =>
              context.view?.kind === "upload" &&
              ["review", "terminal"].includes(context.view.upload.kind),
            target: "review",
          },
          { target: "recovery" },
        ],
      },
      entering: {
        invoke: {
          src: "enter",
          input: ({ context }) => context,
          onDone: { actions: "saveView", target: "route" },
          onError: { actions: "failure", target: "recovery" },
        },
      },
      camera: { on: { RECORD: "capturing", FLIP: "flipping" } },
      flipping: {
        invoke: {
          src: "flip",
          onDone: { actions: "saveView", target: "route" },
          onError: { actions: "failure", target: "recovery" },
        },
      },
      capturing: {
        entry: assign({ elapsed: 0, stage: "preparing_audio", fresh: false }),
        invoke: {
          src: "record",
          input: ({ self }) => ({ report: (event) => self.send(event) }),
          onDone: { actions: "saveView", target: "route" },
          onError: { actions: "failure", target: "recovery" },
        },
        on: {
          // Leaving the page during a take stops it, but the panel hears the
          // page hide before the capture does, so this journey has already
          // left `capturing` when the take's own failure arrives and that
          // failure is dropped. Keep its reason for the return. Once the take
          // has finished (saving, uploading), leaving only pauses saving and
          // Resume saves that take, so the shared handler applies.
          BACKGROUND: {
            guard: ({ context }) => context.stage === "recording",
            target: "paused",
            actions: ["pause", "leftDuringTake"],
          },
          STAGE: { actions: assign(({ event }) => ({ stage: event.stage })) },
          PROGRESS: {
            actions: assign(({ event }) => ({ elapsed: event.elapsed })),
          },
        },
      },
      processing: {
        initial: "reading",
        states: {
          reading: {
            entry: "incrementReads",
            invoke: {
              src: "observe",
              input: ({ context }) => context,
              onDone: [
                {
                  guard: ({ event }) => processing(event.output),
                  actions: "saveView",
                  target: "waiting",
                },
                { actions: "saveView", target: "#danceJourney.route" },
              ],
              onError: [
                {
                  guard: ({ event }) => authorityChanged(event.error),
                  actions: ["failure", "pause"],
                  target: "#danceJourney.recovery",
                },
                { actions: "failure", target: "interrupted" },
              ],
            },
            after: { 15000: "interrupted" },
          },
          waiting: {
            after: {
              2000: [
                {
                  guard: ({ context }) => context.observations < 90,
                  target: "reading",
                },
                { target: "resting" },
              ],
            },
          },
          interrupted: {},
          resting: {},
        },
        on: {
          FOREGROUND: { target: ".reading", actions: "resetReads" },
          RETRY: { target: ".reading", actions: "resetReads" },
        },
      },
      recovery: {
        entry: assign({ fresh: false }),
        on: {
          RETRY: "recovering",
          RESUME: "resuming",
          NEW_ATTEMPT: "newAttempt",
          DISCARD: "discarding",
        },
      },
      discarding: {
        invoke: {
          src: "discard",
          onDone: [
            {
              guard: ({ event }) => event.output === "sent",
              actions: ["pause", "clearPrivate"],
              target: "alreadySent",
            },
            { actions: ["pause", "clearPrivate"], target: "preparing" },
          ],
          onError: { actions: "failure", target: "recovery" },
        },
      },
      alreadySent: { on: { RETRY: "preparing", BACKGROUND: {} } },
      recovering: {
        invoke: {
          src: "recover",
          onDone: { actions: "saveView", target: "route" },
          onError: [
            // With nothing saved there is nothing to resume. Start again the
            // way opening the recorder does; prepare never replays or
            // replaces a request whose answer is unknown.
            {
              guard: ({ event }) => nothingToRecover(event.error),
              target: "preparing",
            },
            { actions: "failure", target: "recovery" },
          ],
        },
      },
      resuming: {
        invoke: {
          src: "resume",
          input: ({ context }) => context,
          onDone: { actions: "saveView", target: "route" },
          onError: { actions: "failure", target: "recovery" },
        },
      },
      newAttempt: {
        invoke: {
          src: "newAttempt",
          onDone: { actions: "saveView", target: "route" },
          onError: { actions: "failure", target: "recovery" },
        },
      },
      paused: {
        on: {
          FOREGROUND: [
            {
              guard: ({ context }) => processing(context.view),
              target: "processing",
              actions: "resetReads",
            },
            {
              guard: ({ context }) =>
                !!context.review ||
                (context.view?.kind === "upload" &&
                  ["review", "terminal"].includes(context.view.upload.kind)),
              target: "review",
            },
            // Before a take there is nothing to interrupt: prepare the camera again.
            { guard: ({ context }) => context.fresh, target: "preparing" },
            { target: "recovery" },
          ],
        },
      },
      review: {
        initial: "loading",
        on: {
          // The review page handles a hidden tab itself: it stops reads and
          // previews and lets a submission in flight settle. Leaving this
          // state would unmount it and cancel that submission.
          BACKGROUND: { actions: "pause" },
          REVIEW_FACT: {
            actions: assign(({ event }) => ({
              review: event.view,
              error: null,
            })),
            target: ".routing",
          },
          REVIEW_ERROR: { actions: "failure", target: ".error" },
        },
        states: {
          loading: {},
          routing: {
            always: [
              {
                guard: ({ context }) =>
                  context.review?.result.state === "uploaded",
                target: "ready",
              },
              {
                guard: ({ context }) =>
                  !!context.review && danceReviewPending(context.review.result),
                target: "pending",
              },
              { target: "result" },
            ],
          },
          ready: { on: { REVIEW_WRITE: "submitting" } },
          pending: { on: { REVIEW_WRITE: "submitting" } },
          submitting: {},
          result: {},
          error: {},
        },
      },
    },
  });
}
export type DanceJourneyActor = ActorRefFrom<
  ReturnType<typeof createDanceRecorderMachine>
>;
export const createDanceJourneyActor = (operations: Operations) =>
  createActor(createDanceRecorderMachine(operations));
