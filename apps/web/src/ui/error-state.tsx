import type { JSX } from "@solidjs/web";
import { Match, Show, Switch } from "solid-js";
import {
  Button,
  buttonVariants,
  cn,
  IconCheck,
  IconX,
  Spinner,
  Type,
} from "../design-system.ts";

export type StatusGlyphKind =
  | "waiting"
  | "uncertain"
  | "held"
  | "failed"
  | "recoverable"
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
    case "done":
      return "done";
    default:
      return error === true ? "failed" : undefined;
  }
}

/** Shared status marks matching Paper Parts/States/StatusState (ECM-0). */
export function StatusGlyph(props: { kind: StatusGlyphKind; class?: string }) {
  return (
    <Switch>
      <Match when={props.kind === "waiting"}>
        <span
          aria-hidden="true"
          data-status-glyph="waiting"
          class={cn(
            "inline-flex size-10 shrink-0 items-center justify-center",
            props.class,
          )}
        >
          <Spinner class="size-10" decorative />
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
  error?: boolean;
  icon?: JSX.Element;
  lang?: string;
  dir?: "ltr" | "rtl";
}

/**
 * Content-only error state. Route shells own the page header, exit control and
 * footer actions; inline pages such as Wallet may render the actions here.
 */
export function ErrorState(props: ErrorStateProps) {
  const failure = () => props.error === true;
  const glyphKind = () => resolveStatusGlyphKind(props.tone, props.error);
  return (
    <div
      role={failure() ? "alert" : undefined}
      lang={props.lang}
      dir={props.dir}
      class={cn(
        "flex flex-col gap-4",
        props.centered ? "items-center text-center" : "items-start",
      )}
    >
      <Show
        when={props.icon}
        fallback={
          <Show when={glyphKind()}>
            {(kind) => <StatusGlyph kind={kind()} />}
          </Show>
        }
      >
        {(icon) => icon()}
      </Show>
      <Type as={props.headingLevel ?? "h2"} variant="h3">{props.title}</Type>
      <Show when={props.description}>
        {(description) => <Type class="text-muted-foreground">{description()}</Type>}
      </Show>
      <Show when={(props.tone === "resumable" || props.tone === "held") && props.status}>
        <Type role="status" variant="caption">{props.status}</Type>
      </Show>
      <Show when={props.primaryAction || props.secondaryAction}>
        <div class="flex flex-wrap gap-3">
          <Show when={props.primaryAction}>
            {(action) => (
              <Show
                when={action().href}
                fallback={
                  <Button
                    disabled={action().disabled}
                    onClick={() => action().onClick?.()}
                  >
                    {action().label}
                  </Button>
                }
              >
                {(href) => (
                  <a
                    href={href()}
                    class={cn(buttonVariants(), "inline-flex items-center justify-center")}
                  >
                    {action().label}
                  </a>
                )}
              </Show>
            )}
          </Show>
          <Show when={props.secondaryAction}>
            {(action) => (
              <Show
                when={action().href}
                fallback={
                  <Button
                    variant="outline"
                    disabled={action().disabled}
                    onClick={() => action().onClick?.()}
                  >
                    {action().label}
                  </Button>
                }
              >
                {(href) => (
                  <a
                    href={href()}
                    class={cn(buttonVariants({ variant: "outline" }), "inline-flex items-center justify-center")}
                  >
                    {action().label}
                  </a>
                )}
              </Show>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}
