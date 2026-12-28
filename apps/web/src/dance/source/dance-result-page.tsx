// c7 dance-result-page actual section/typography/actions, on a private verified
// review read. No centralized publication, numeric grade or reward projection.
import type { JSX } from "@solidjs/web";
import {
  createEffect,
  createSignal,
  onCleanup,
  onSettled,
  useContext,
  Show,
} from "solid-js";
import { Button, Type } from "../../design-system.ts";
import { ErrorState, StatusGlyph, type StatusGlyphKind } from "../../ui/error-state.tsx";
import { DancePublicationAvailable } from "../publication-context.ts";
import { privateAccessLost } from "../client.ts";
import { accountRestrictedSentence, isAccountRestricted } from "../../live/account-restricted.ts";
import { wordsAttrs } from "../../live-status-locale.ts";
import {
  assertCurrent,
  danceScopeKey,
  type DanceSourcePorts,
} from "./ports.ts";
import { DanceStatusHeader } from "./dance-media-header.tsx";
import { formatSubmittedDay } from "./dance-review-page.tsx";
import type { AnyDanceReview } from "../capture.ts";
import { createDanceReviewController } from "./dance-review-controller.ts";
import {
  danceAwaitingReview,
  danceCanTryAgain,
  danceResultPresentation,
  danceReviewEditable,
  type DanceResult,
} from "./dance-review-api.ts";

/** The two marks only a dance has, drawn in the size of the shared ones. */
const DANCE_MARKS = { clock: "M28 15V28H38", unchecked: "M19 28H37" } as const;

function danceResultGlyphKind(result: DanceResult): StatusGlyphKind | keyof typeof DANCE_MARKS {
  if (result.kind === "review" && result.review.state === "expired" && !result.review.canonical?.canonical)
    return "unchecked";
  if (result.kind === "review" && result.review.canonical?.canonical) {
    return result.review.canonical.verdict === "pass" ? "done" : "calm";
  }
  if (
    (result.kind === "review" &&
      (result.review.localDenied ||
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
  readonly onTryAgain?: (review: AnyDanceReview) => void;
  readonly onSignIn: () => void;
  readonly onAccessLost: () => void;
  readonly participation?: JSX.Element;
}) {
  const publicationAvailable = useContext(DancePublicationAvailable);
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
        <h1 class="sr-only">Your dance result</h1>
        <DanceStatusHeader title={props.songLabel} onBack={props.onBack} />
        <Show when={phase() === "loading"}>
          <div class="flex flex-1 flex-col items-center justify-center gap-4 py-12 text-center">
            <StatusGlyph kind="waiting" />
            <p aria-busy="true">Loading your dance result…</p>
          </div>
        </Show>
        <Show when={phase() === "anonymous"}>
          <div class="flex flex-1 flex-col items-center justify-center py-12">
            <ErrorState
              centered
              title={isAccountRestricted() ? accountRestrictedSentence() : "Sign in to view your dance result."}
              {...(isAccountRestricted() ? wordsAttrs(accountRestrictedSentence()) : {})}
              primaryAction={isAccountRestricted() ? undefined : { label: "Sign in", onClick: props.onSignIn }}
            />
          </div>
        </Show>
        <Show when={phase() === "error"}>
          <div class="flex flex-1 flex-col items-center justify-center py-12">
            <ErrorState
              page
              title="Couldn’t load your result"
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
                class="flex flex-1 flex-col items-center justify-center gap-4 pb-8 pt-8 text-center"
                aria-label="Dance review result"
                aria-live="polite"
              >
                {(() => {
                  const glyphKind = danceResultGlyphKind(value);
                  return glyphKind === "clock" || glyphKind === "unchecked" ? (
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
                        d={DANCE_MARKS[glyphKind]}
                        fill="none"
                        stroke="currentColor"
                        stroke-width="4"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  ) : (
                    <StatusGlyph kind={glyphKind} size="page" />
                  );
                })()}
                <div class="flex flex-col items-center gap-1.5">
                  <Type as="h2" variant="h3">
                    {danceResultPresentation(value).title}
                  </Type>
                <Show
                  when={!danceAwaitingReview(value) && danceResultPresentation(value).detail}
                  fallback={
                    <Show when={review()} keyed>
                      {(r) => (
                        <p class="text-muted-foreground">
                          <Show when={props.songLabel?.trim()}>
                            {(label) => <>{label()} · </>}
                          </Show>
                          {props.songLabel?.trim() ? "sent" : "Sent"}{" "}
                          <time
                            datetime={new Date(
                              r.receipt.trustedSubmittedAtMs,
                            ).toISOString()}
                          >
                            {formatSubmittedDay(r.receipt.trustedSubmittedAtMs)}
                          </time>
                        </p>
                      )}
                    </Show>
                  }
                >
                  {(detail) => (
                    <p class="max-w-md text-muted-foreground">{detail()}</p>
                  )}
                </Show>
                </div>
              </section>
              {props.participation}
              <footer class="mt-auto flex flex-col gap-3 border-t border-border-soft pt-4 md:flex-row md:justify-end">
                <Show when={danceReviewEditable(value) || (
                  value.kind === "review" && publicationAvailable() && !value.review.localDenied &&
                  value.review.canonical?.canonical && value.review.canonical.finality === "safe" &&
                  value.review.canonical.verdict === "pass" && value.review.publicationChoice?.renewalToken
                )}>
                  <Button
                    variant="secondary"
                    class="h-12 w-full rounded-xl md:w-auto md:px-5"
                    onClick={props.onManage}
                  >
                    Manage recording
                  </Button>
                </Show>
                <Show
                  when={props.onTryAgain && danceCanTryAgain(value) && review()}
                  fallback={
                    <Button
                      class="h-12 w-full rounded-xl md:w-auto md:px-6"
                      onClick={props.onBack}
                    >
                      Done
                    </Button>
                  }
                >
                  {(settled) => (
                    <Button
                      class="h-12 w-full rounded-xl md:w-auto md:px-6"
                      onClick={() => props.onTryAgain?.(settled())}
                    >
                      Try again
                    </Button>
                  )}
                </Show>
              </footer>
            </>
          )}
        </Show>
      </div>
    </main>
  );
}
