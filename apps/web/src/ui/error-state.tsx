import type { JSX } from "@solidjs/web";
import { createUniqueId, Match, Show, Switch } from "solid-js";
import {
  Button,
  buttonVariants,
  cn,
  IconCheck,
  IconX,
  Spinner,
  Type,
} from "../design-system.ts";
import { wordsAttrs } from "../live-status-locale.ts";

export type StatusGlyphKind =
  | "waiting"
  | "uncertain"
  | "held"
  | "failed"
  | "recoverable"
  | "calm"
  | "done";

export type ErrorStateTone =
  | "blocked"
  | "retryable"
  | "resumable"
  | StatusGlyphKind;

export function resolveStatusGlyphKind(
  tone?: ErrorStateTone,
  error?: boolean,
): StatusGlyphKind | undefined {
  switch (tone) {
    case "waiting":
      return "waiting";
    case "uncertain":
      return "uncertain";
    case "held":
    case "resumable":
      return "held";
    case "failed":
    case "blocked":
      return "failed";
    case "recoverable":
    case "retryable":
      return "recoverable";
    case "calm":
      return "calm";
    case "done":
      return "done";
    default:
      return error === true ? "failed" : undefined;
  }
}

/**
 * The larger marks of Paper Patterns/States/PageStates, drawn as Paper draws
 * them. A calm mark means nothing to do, red a real fault, amber something the
 * reader can put right or check.
 */
const PAGE_MARKS: Partial<
  Record<StatusGlyphKind, { tone: string; path: string; dot?: number }>
> = {
  calm: { tone: "text-muted-foreground", path: "M28 26 V40", dot: 18 },
  held: { tone: "text-muted-foreground", path: "M22 20 V36 M34 20 V36" },
  failed: { tone: "text-destructive-text", path: "M20 20 L36 36 M36 20 L20 36" },
  recoverable: { tone: "text-warning", path: "M28 16 V31", dot: 39 },
  done: { tone: "text-success", path: "M18 29 L25 36 L38 21" },
  uncertain: {
    tone: "text-warning",
    path: "M22 23 A6 6 0 1 1 30 28.6 Q28 29.6 28 33",
    dot: 40,
  },
};

/** Shared status marks matching Paper Parts/States/StatusState (ECM-0). */
export function StatusGlyph(props: {
  kind: StatusGlyphKind;
  class?: string;
  size?: "page";
}) {
  const pageMark = () =>
    props.size === "page" ? PAGE_MARKS[props.kind] : undefined;
  return (
    <Switch>
      <Match when={pageMark()}>
        {(mark) => (
          <span
            aria-hidden="true"
            data-status-glyph={props.kind}
            class={cn("inline-flex size-14 shrink-0", mark().tone, props.class)}
          >
            <svg
              aria-hidden="true"
              width="56"
              height="56"
              viewBox="0 0 56 56"
              fill="none"
              stroke="currentColor"
              stroke-width="4"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <circle cx="28" cy="28" r="24" />
              <path d={mark().path} />
              <Show when={mark().dot}>
                {(dot) => (
                  <circle cx="28" cy={dot()} r="2.5" fill="currentColor" stroke="none" />
                )}
              </Show>
            </svg>
          </span>
        )}
      </Match>
      <Match when={props.kind === "waiting"}>
        <span
          aria-hidden="true"
          data-status-glyph="waiting"
          class={cn(
            "inline-flex shrink-0 items-center justify-center",
            props.size === "page" ? "size-14" : "size-10",
            props.class,
          )}
        >
          <Spinner class={props.size === "page" ? "size-14 text-primary" : "size-10"} decorative />
        </span>
      </Match>
      <Match when={props.kind === "uncertain"}>
        <span
          aria-hidden="true"
          data-status-glyph="uncertain"
          class={cn(
            "inline-flex size-10 shrink-0 items-center justify-center rounded-full border-2 border-warning text-warning",
            props.class,
          )}
        >
          <svg
            aria-hidden="true"
            width="18"
            height="18"
            viewBox="0 0 18 18"
            fill="none"
          >
            <path
              d="M6.5 6.75a2.5 2.5 0 0 1 4.76 1.05c0 1.45-2.26 1.85-2.26 3.2"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <circle cx="9" cy="14" r="1.1" fill="currentColor" />
          </svg>
        </span>
      </Match>
      <Match when={props.kind === "held"}>
        <span
          aria-hidden="true"
          data-status-glyph="held"
          class={cn(
            "inline-flex size-10 shrink-0 items-center justify-center gap-1 rounded-full border-2 border-muted-foreground",
            props.class,
          )}
        >
          <span class="h-3.5 w-1 bg-muted-foreground" />
          <span class="h-3.5 w-1 bg-muted-foreground" />
        </span>
      </Match>
      <Match when={props.kind === "failed"}>
        <span
          aria-hidden="true"
          data-status-glyph="failed"
          class={cn(
            "inline-flex size-10 shrink-0 items-center justify-center rounded-full border-2 border-destructive-text text-destructive-text",
            props.class,
          )}
        >
          <IconX class="size-4" />
        </span>
      </Match>
      <Match when={props.kind === "recoverable"}>
        <span
          aria-hidden="true"
          data-status-glyph="recoverable"
          class={cn(
            "inline-flex size-10 shrink-0 items-center justify-center rounded-full border-2 border-warning text-warning",
            props.class,
          )}
        >
          <svg
            aria-hidden="true"
            width="18"
            height="18"
            viewBox="0 0 18 18"
            fill="none"
          >
            <path
              d="M9 4.25v6"
              stroke="currentColor"
              stroke-width="2.2"
              stroke-linecap="round"
            />
            <circle cx="9" cy="13.75" r="1.2" fill="currentColor" />
          </svg>
        </span>
      </Match>
      <Match when={props.kind === "calm"}>
        <span
          aria-hidden="true"
          data-status-glyph="calm"
          class={cn(
            "inline-flex size-10 shrink-0 items-center justify-center rounded-full border-2 border-muted-foreground text-muted-foreground",
            props.class,
          )}
        >
          <svg
            aria-hidden="true"
            width="18"
            height="18"
            viewBox="0 0 18 18"
            fill="none"
          >
            <path
              d="M9 8v5"
              stroke="currentColor"
              stroke-width="2.2"
              stroke-linecap="round"
            />
            <circle cx="9" cy="4.5" r="1.2" fill="currentColor" />
          </svg>
        </span>
      </Match>
      <Match when={props.kind === "done"}>
        <span
          aria-hidden="true"
          data-status-glyph="done"
          class={cn(
            "inline-flex size-10 shrink-0 items-center justify-center rounded-full border-2 border-success text-success",
            props.class,
          )}
        >
          <IconCheck class="size-4" />
        </span>
      </Match>
    </Switch>
  );
}

export interface ErrorStateAction {
  label: string;
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
}

/**
 * The height of a state that is all its page has. On a phone it stands in the
 * middle between the page's header and the bottom bar; on a computer in the
 * middle of the window, so as much is left out below as there is above. The
 * frame around it says what it takes: `--state-above` and `--state-below`.
 */
export const WHOLE_PAGE_HEIGHT =
  "min-h-[calc(100dvh_-_var(--state-above,0rem)_-_var(--state-below,0rem))] md:min-h-[calc(100dvh_-_2_*_var(--state-above,0rem))]";

export interface ErrorStateProps {
  title: string;
  description?: string;
  tone?: ErrorStateTone;
  /** Resumable or held states may explain what is paused; blocked/retryable states omit it. */
  status?: string;
  primaryAction?: ErrorStateAction;
  secondaryAction?: ErrorStateAction;
  headingLevel?: "h1" | "h2";
  centered?: boolean;
  /**
   * The state of a whole page or list (Paper Patterns/States/PageStates): a
   * large mark, one line and at most the button that changes something.
   * `whole` when nothing but the page's heading stands with it.
   */
  page?: boolean | "whole";
  error?: boolean;
  icon?: JSX.Element;
  lang?: string;
  dir?: "ltr" | "rtl";
  /**
   * For a screen that moves focus here when it changes. The title can take
   * focus and is described by the line under it, so nothing else announces.
   */
  titleRef?: (element: HTMLElement) => void;
  /** Drawn under the buttons. */
  children?: JSX.Element;
}

function StateAction(props: { action: ErrorStateAction; variant?: "outline" }) {
  return (
    <Show
      when={props.action.href}
      fallback={
        <Button
          variant={props.variant}
          disabled={props.action.disabled}
          onClick={() => props.action.onClick?.()}
        >
          {props.action.label}
        </Button>
      }
    >
      {(href) => (
        <a
          href={href()}
          class={cn(buttonVariants({ variant: props.variant }), "inline-flex items-center justify-center")}
        >
          {props.action.label}
        </a>
      )}
    </Show>
  );
}

/**
 * Content-only error state. Route shells own the page header, exit control and
 * footer actions; inline pages such as Wallet may render the actions here.
 */
export function ErrorState(props: ErrorStateProps) {
  const failure = () => props.error === true;
  const glyphKind = () => resolveStatusGlyphKind(props.tone, props.error);
  const descriptionId = createUniqueId();
  const focused = () => props.titleRef !== undefined;
  // Only the words are live. Buttons stay outside, or they would be read out.
  const live = () => (focused() ? undefined : failure() ? "alert" : props.page ? "status" : undefined);
  return (
    <div
      lang={props.lang}
      dir={props.dir}
      class={cn(
        "flex flex-col gap-4",
        props.page
          ? cn(
              props.page === "whole" ? WHOLE_PAGE_HEIGHT : "min-h-[50dvh]",
              "w-full items-center justify-center px-6 py-12 text-center",
            )
          : props.centered
            ? "items-center text-center"
            : "items-start",
      )}
    >
      <Show
        when={props.icon}
        fallback={
          <Show when={glyphKind()}>
            {(kind) => (
              <StatusGlyph kind={kind()} size={props.page ? "page" : undefined} />
            )}
          </Show>
        }
      >
        {(icon) => icon()}
      </Show>
      <div
        role={live()}
        lang={props.lang}
        dir={props.dir}
        class={cn("flex flex-col gap-4", props.page || props.centered ? "items-center" : "items-start")}
      >
        <Type as={props.headingLevel ?? "h2"} variant="h3">
          <Show when={focused()} fallback={props.title}>
            <span
              ref={props.titleRef}
              tabindex={-1}
              // Focused for screen readers only: it cannot be reached with Tab.
              class="outline-none"
              aria-describedby={props.description ? descriptionId : undefined}
            >
              {props.title}
            </span>
          </Show>
        </Type>
        <Show when={props.description}>
          {(description) => (
            <Type id={descriptionId} class="text-muted-foreground" {...wordsAttrs(description())}>{description()}</Type>
          )}
        </Show>
      </div>
      <Show when={(props.tone === "resumable" || props.tone === "held") && props.status}>
        <Type role="status" variant="caption">{props.status}</Type>
      </Show>
      <Show when={props.primaryAction || props.secondaryAction}>
        <div class={cn("flex flex-wrap gap-3", props.page && "justify-center")}>
          <Show when={props.primaryAction}>{(action) => <StateAction action={action()} />}</Show>
          <Show when={props.secondaryAction}>
            {(action) => <StateAction action={action()} variant="outline" />}
          </Show>
        </div>
      </Show>
      {props.children}
    </div>
  );
}

/**
 * The page-card form of Paper Parts/States/StatusState, for a settings page
 * holding several: no mark, so the heading carries the state. It sits on the
 * page and announces nothing by itself.
 */
export function StatusCard(props: {
  /** What this card is about, such as a name. */
  subject: string;
  title: string;
  description?: string;
  deadline?: string;
  /** Drawn last, at the right. */
  primaryAction?: ErrorStateAction;
  secondaryAction?: ErrorStateAction;
  /** Evidence rows. */
  children?: JSX.Element;
}) {
  return (
    <section class="flex w-full flex-col gap-4 rounded-xl bg-card p-6" data-status-card>
      <Type variant="caption" class="text-muted-foreground">{props.subject}</Type>
      <Type as="h2" variant="h3">{props.title}</Type>
      <Show when={props.description}>
        {(description) => <Type class="text-muted-foreground">{description()}</Type>}
      </Show>
      {props.children}
      <Show when={props.deadline}>{(deadline) => <Type>{deadline()}</Type>}</Show>
      <Show when={props.primaryAction || props.secondaryAction}>
        <div class="flex flex-wrap justify-end gap-3">
          <Show when={props.secondaryAction}>
            {(action) => <StateAction action={action()} variant="outline" />}
          </Show>
          <Show when={props.primaryAction}>{(action) => <StateAction action={action()} />}</Show>
        </div>
      </Show>
    </section>
  );
}
