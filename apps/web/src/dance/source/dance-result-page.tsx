// c7 dance-result-page actual section/typography/actions, on a private verified
// review read. No centralized publication, numeric grade or reward projection.
import type { JSX } from "@solidjs/web";
import {
  createEffect,
  createSignal,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import { Button, IconArrowLeft, IconButton, Type } from "../../design-system.ts";
import { ErrorState, StatusGlyph, type StatusGlyphKind } from "../../ui/error-state.tsx";
import { privateAccessLost } from "../client.ts";
import {
  assertCurrent,
  danceScopeKey,
  type DanceSourcePorts,
} from "./ports.ts";
import { createDanceReviewController } from "./dance-review-controller.ts";
import {
  danceResultPresentation,
  danceReviewEditable,
  danceReviewPending,
  type DanceResult,
} from "./dance-review-api.ts";

function danceResultGlyphKind(result: DanceResult): StatusGlyphKind | "clock" {
  if (result.kind === "review" && result.review.canonical?.canonical) {
    return result.review.canonical.verdict === "pass" ? "done" : "failed";
  }
  if (
    (result.kind === "review" &&
      (result.review.state === "expired" ||
        result.review.localDenied ||
        result.review.state === "withdrawal_pending")) ||
    (result.kind === "receipt" && result.state === "withdrawal_pending")
  ) {
    return "held";
  }
  return "clock";
}

export function DanceResultPage(props: {
  readonly source: DanceSourcePorts;
  readonly songLabel?: string;
  readonly reviewId: string;
  readonly onBack: () => void;
  readonly onManage: () => void;
  readonly onSignIn: () => void;
  readonly onAccessLost: () => void;
  readonly participation?: JSX.Element;
}) {
  const [phase, setPhase] = createSignal<
    "loading" | "ready" | "anonymous" | "error"
  >("loading");
  const [result, setResult] = createSignal<DanceResult | null>(null);
  let active = true,
    accessDenied = false,
    generation = 0,
    request: AbortController | undefined;
  const initialReviewId = props.reviewId;
  const controller = createDanceReviewController({
    ...props.source,
    reviewId: props.reviewId,
  });
  const clear = () => {
    generation++;
    request?.abort();
    setResult(null);
    setPhase("loading");
  };
  const unsubscribeDenial = props.source.client.onAccessLost?.(() => {
    if (!active) return;
    accessDenied = true;
    clear();
    controller.dispose();
    setPhase("anonymous");
    props.onAccessLost();
  });
  async function load() {
    if (accessDenied || !active) return;
    clear();
    const attempt = generation,
      id = props.reviewId,
      pending = new AbortController();
    request = pending;
    try {
      const view = await controller.observe(pending.signal);
      assertCurrent(props.source, pending.signal);
      if (!active || attempt !== generation || props.reviewId !== id) return;
      if (view.result.kind !== "review" || view.result.review.reviewId !== id)
        throw Error("dance_result_target_mismatch");
      setResult(view.result);
      setPhase("ready");
    } catch (error) {
      if (!active || attempt !== generation || pending.signal.aborted) return;
      setResult(null);
      if (privateAccessLost(error)) {
        accessDenied = true;
        controller.dispose();
        setPhase("anonymous");
        props.onAccessLost();
      } else setPhase("error");
    }
  }
  createEffect(
    () => [props.source.currentScope(), props.reviewId] as const,
    ([scope]) => {
      clear();
      if (
        accessDenied ||
        !scope ||
        props.reviewId !== initialReviewId ||
        danceScopeKey(scope) !== danceScopeKey(props.source.scope)
      ) {
        controller.dispose();
        setPhase("anonymous");
        return;
      }
    },
  );
  onSettled(() => {
    void load();
  });
  onCleanup(() => {
    active = false;
    unsubscribeDenial?.();
    request?.abort();
    controller.dispose();
  });
  const review = () => {
    const r = result();
    return r?.kind === "review" ? r.review : null;
  };
  return (
    <main
      class="flex min-h-dvh flex-col bg-background px-4 py-4 md:items-center md:justify-center md:px-6 md:py-10"
      data-dance-result={phase()}
    >
      <div class="mx-auto flex w-full max-w-[544px] flex-1 flex-col gap-5 md:flex-none md:rounded-3xl md:border md:border-border-soft md:bg-card md:p-8">
        <header class="flex h-14 items-center gap-2">
          <IconButton
            variant="ghost"
            class="size-11 shrink-0"
            aria-label="Back to dance"
            onClick={props.onBack}
          >
            <IconArrowLeft class="size-5" />
          </IconButton>
          <Type as="h1" variant="h2" class="flex-1 text-center md:text-start">
            Your dance result
          </Type>
          <span aria-hidden="true" class="size-11 shrink-0 md:hidden" />
        </header>
        <Show when={phase() === "loading"}>
          <div class="flex flex-1 flex-col items-center justify-center gap-4 py-12 text-center">
            <StatusGlyph kind="waiting" />
            <p aria-busy="true">Loading your dance result…</p>
          </div>
        </Show>
        <Show when={phase() === "anonymous"}>
          <div class="flex flex-1 flex-col items-center justify-center py-12">
            <ErrorState
              title="Sign in to view your dance result."
              primaryAction={{ label: "Sign in", onClick: props.onSignIn }}
            />
          </div>
        </Show>
        <Show when={phase() === "error"}>
          <div class="flex flex-1 flex-col items-center justify-center py-12">
            <ErrorState
              page
              title="Your dance result could not be loaded."
              tone="recoverable"
              error
              primaryAction={{
                label: "Retry dance result",
                onClick: () => void load(),
              }}
            />
          </div>
        </Show>
        <Show when={phase() === "ready" ? result() : null} keyed>
          {(value) => (
            <>
              <section
                class="flex flex-1 flex-col items-center gap-4 pb-8 pt-8 text-center"
                aria-label="Dance review result"
                aria-live="polite"
              >
                {(() => {
                  const glyphKind = danceResultGlyphKind(value);
                  return glyphKind === "clock" ? (
                    <svg
                      aria-hidden="true"
                      width="56"
                      height="56"
                      viewBox="0 0 56 56"
                      class="text-muted-foreground"
                    >
                      <circle
                        cx="28"
                        cy="28"
                        r="24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="4"
                      />
                      <path
                        d="M28 15V28H38"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="4"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  ) : (
                    <StatusGlyph kind={glyphKind} />
                  );
                })()}
                <div class="flex flex-col items-center gap-1.5">
                  <Type as="h2" variant="h3">
                    {danceResultPresentation(value).title}
                  </Type>
                  <p class="max-w-md text-muted-foreground">
                    {danceResultPresentation(value).detail}
                  </p>
                </div>
                <Show when={review()} keyed>
                  {(r) => (
                    <div class="flex flex-col items-center gap-1">
                      <p class="text-sm text-muted-foreground">
                        <Show when={props.songLabel?.trim()}>
                          {(label) => <>{label()} · </>}
                        </Show>
                        Submitted{" "}
                        <time
                          datetime={new Date(
                            r.receipt.trustedSubmittedAtMs,
                          ).toISOString()}
                        >
                          {new Date(
                            r.receipt.trustedSubmittedAtMs,
                          ).toLocaleString()}
                        </time>
                      </p>
                      <Show when={danceReviewPending(value)}>
                        <p class="text-sm text-muted-foreground">
                          Review deadline:{" "}
                          <time
                            datetime={new Date(
                              r.receipt.reviewDeadlineMs,
                            ).toISOString()}
                          >
                            {new Date(
                              r.receipt.reviewDeadlineMs,
                            ).toLocaleString()}
                          </time>
                        </p>
                      </Show>
                    </div>
                  )}
                </Show>
              </section>
              {props.participation}
              <footer class="mt-auto flex flex-col gap-3 border-t border-border-soft pt-4 md:flex-row md:justify-end">
                <Show when={danceReviewEditable(value)}>
                  <Button
                    variant="secondary"
                    class="h-12 w-full rounded-xl md:w-auto md:px-5"
                    onClick={props.onManage}
                  >
                    Manage recording
                  </Button>
                </Show>
                <Button
                  class="h-12 w-full rounded-xl md:w-auto md:px-6"
                  onClick={props.onBack}
                >
                  Back to song
                </Button>
              </footer>
            </>
          )}
        </Show>
      </div>
    </main>
  );
}
