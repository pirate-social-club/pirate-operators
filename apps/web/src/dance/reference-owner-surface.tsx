// Independently adopted PURE render branches from pirate-web-solid c7cb87835a1858a1955c820b03d566365e6d42db,
// src/features/dance/dance-owner-page.tsx. Runtime auth/router/API/journal removed.
// Exact blob/line and adapter map: docs/v1-dance-ui-provenance.json.
import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import { Button } from "@/components/actions/button/button";
import { Type } from "@/components/data-display/type/type";
import type { AnyDanceQueue, AnyDanceReview } from "./capture.ts";
import type {
  DanceOperatorQueue,
  DanceOperatorReview,
  DanceVerdict,
} from "../../../../packages/dance/contracts.ts";

export type OwnerQueueItem = AnyDanceReview | DanceOperatorReview;
export type OwnerQueuePage = AnyDanceQueue | DanceOperatorQueue;

const isBlindReview = (r: OwnerQueueItem): r is DanceOperatorReview =>
  r.version === "pirate.dance-operator-review/1";
const deadlineOf = (r: OwnerQueueItem) =>
  isBlindReview(r) ? r.reviewDeadlineMs : r.receipt.reviewDeadlineMs;
const referenceOf = (r: OwnerQueueItem) =>
  isBlindReview(r) ? r.reference : r.capture.reference;
const rubricOf = (r: OwnerQueueItem) =>
  isBlindReview(r) ? r.rubricText : r.capture.rubricText;
const durationSamplesOf = (r: OwnerQueueItem) =>
  isBlindReview(r) ? r.durationSamples : r.capture.durationSamples;

const formatTime = (n: number) =>
  new Date(n).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
export function DanceOwnerReviewSurface<T extends OwnerQueueItem = AnyDanceReview>(props: {
  loading: boolean;
  error?: string;
  page: {
    items: T[];
    cursor: string | null;
    skipped: { count: number; reasons: Record<string, number> };
  } | null;
  detail: T | null;
  privatePreview: JSX.Element;
  referencePreview: JSX.Element;
  canPreview?: boolean;
  canDecide: boolean;
  status: string;
  previewReady: boolean;
  reviewDisclosure: string;
  onBack?: () => void;
  onPreview: () => void;
  onSelect: (r: T) => void;
  onMore: () => void;
  onLoad: () => void;
  onDecide: (v: DanceVerdict) => void;
}) {
  const canInspect = () => props.canPreview ?? props.canDecide;
  return (
    <div class="h-dvh overflow-y-auto">
    <main
      class="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-6 pb-[max(2rem,env(safe-area-inset-bottom))]"
      data-dance-owner={
        props.loading ? "loading" : props.detail ? "detail" : "queue"
      }
    >
      <div class="flex items-center justify-between gap-3">
        <Type as="h1" variant="h1">
          Dance reviews
        </Type>
        <Show when={props.onBack}>
          <Button variant="secondary" onClick={props.onBack}>
            Back
          </Button>
        </Show>
      </div>
      <Show when={props.loading}>
        <p aria-busy="true">Checking review access…</p>
      </Show>
      <Show when={props.error}>
        <p role="alert">{props.error}</p>
        <Button onClick={props.onLoad}>Check again</Button>
      </Show>
      <Show when={!props.detail ? props.page : null}>
        {(selected) => {
          const page = selected();
          return (
            <>
              <Show when={page.items.length === 0}>
                <p>
                  {page.cursor
                    ? "No recordings are available on this page."
                    : "No recordings are waiting for review."}
                </p>
              </Show>
              <ol class="flex flex-col gap-3">
                <For each={page.items}>
                  {(item) => (
                    <li class="rounded-xl border border-border p-4">
                      <Button
                        variant="secondary"
                        onClick={() => props.onSelect(item)}
                      >
                        Review recording
                      </Button>
                      <p class="text-sm text-muted-foreground">
                        Review before{" "}
                        <time
                          datetime={new Date(deadlineOf(item)).toISOString()}
                        >
                          {formatTime(deadlineOf(item))}
                        </time>
                      </p>
                    </li>
                  )}
                </For>
              </ol>
              <Show when={page.skipped.count}>
                <p role="status">
                  Some recordings are no longer available for your review.
                </p>
              </Show>
              <Show when={page.cursor}>
                <Button
                  variant="secondary"
                  disabled={props.loading}
                  onClick={props.onMore}
                >
                  {props.loading ? "Loading…" : "More recordings"}
                </Button>
              </Show>
            </>
          );
        }}
      </Show>
      <Show when={props.detail}>
        {(r) => (
          <>
            <Type as="h2" variant="h2">
              Review recording
            </Type>
            <p>
              Review before{" "}
              <time datetime={new Date(deadlineOf(r())).toISOString()}>
                {formatTime(deadlineOf(r()))}
              </time>
            </p>
            <p role="status">{props.status}</p>
            <Show when={canInspect()}>
              <section class="space-y-3" aria-label="Private recording">
                <Show
                  when={props.previewReady}
                  fallback={
                    <Button
                      variant="secondary"
                      disabled={props.loading}
                      onClick={props.onPreview}
                    >
                      Preview recording
                    </Button>
                  }
                >
                  {props.privatePreview}
                </Show>
              </section>
              <Show when={referenceOf(r())}>
                <section class="space-y-3" aria-label="Reference dance">
                  <Type as="h3" variant="h3">
                    Reference dance
                  </Type>
                  <div class="mx-auto aspect-[9/16] max-h-[45dvh] overflow-hidden rounded-xl">
                    {props.referencePreview}
                  </div>
                </section>
              </Show>
              <section class="space-y-3" aria-label="Captured review rubric">
                <Type as="h3" variant="h3">
                  What to review
                </Type>
                <p class="whitespace-pre-wrap">{rubricOf(r())}</p>
                <p>
                  Dance interval: 0–{durationSamplesOf(r()) / 48000} seconds. No
                  opening cue is required.
                </p>
                <Show when={props.canDecide}>
                  <p>
                    By choosing Pass, you confirm you inspected this recording and
                    accept the performance of the selected dance.
                  </p>
                  <Show when={props.reviewDisclosure}>
                    <p>{props.reviewDisclosure}</p>
                  </Show>
                  <div class="flex flex-wrap gap-3">
                    <Button
                      disabled={props.loading}
                      onClick={() => props.onDecide("pass")}
                    >
                      Pass
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={props.loading}
                      onClick={() => props.onDecide("not_passed")}
                    >
                      Not passed
                    </Button>
                  </div>
                </Show>
              </section>
            </Show>
          </>
        )}
      </Show>
      <Show when={props.detail && !props.loading}>
        <Button variant="secondary" onClick={props.onLoad}>
          Back to reviews
        </Button>
      </Show>
    </main>
    </div>
  );
}
