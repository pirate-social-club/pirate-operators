// Community setup waits and status pages: one centred state with a mark, a
// title, one line and at most one button. Setup waits may also list their
// real steps (owner ruling 2026-12-06), from durable runner facts only; see
// setup-progress.ts.
import { createEffect, createSignal, For, Match, Show, Switch } from "solid-js";
import {
  Button,
  IconCheck,
  IconCheckCircle,
  IconClock,
  IconWarningCircle,
  Spinner,
  Type,
  buttonVariants,
  cn,
} from "../design-system.ts";
import { stoppedStatusPresentation } from "./setup-failure.ts";
import { formatWaitElapsed, type WaitKind, type WaitProgress } from "./setup-progress.ts";
import { SetupShell } from "./setup-shell.tsx";

const WAITS: Record<WaitKind, { title: string; line: string }> = {
  preparing: { title: "Getting your install ready", line: "This can take a few minutes." },
  installing: { title: "Installing your community", line: "This can take a few minutes." },
  "approval-renewal": {
    title: "Waiting for a new approval",
    line: "Leave this page open. Setup continues by itself.",
  },
  "registration-closed": {
    title: "Waiting for registration to open",
    line: "Leave this page open. Setup continues by itself.",
  },
  "registration-outdated": {
    title: "The registration service needs an update",
    line: "Tell the person who runs it. Setup continues by itself after the update.",
  },
  registering: { title: "Registering your community", line: "This can take several minutes." },
  activating: { title: "Turning on publishing", line: "This can take a few minutes." },
  "activating-activities": {
    title: "Turning on Study, Karaoke and Dance",
    line: "This can take a few minutes.",
  },
  resuming: { title: "Picking up where setup stopped", line: "This takes a moment." },
};

export interface WaitPageProps {
  kind: WaitKind;
  /** Steps from `waitProgress`. Omit when no runner fact places the wait. */
  progress?: WaitProgress;
  /** Beside the running step. Counted here when it is not given. */
  elapsed?: string;
  /** Optional line override when the runner is checking an existing effect. */
  line?: string;
}

export function WaitPage(props: WaitPageProps) {
  const wait = () => WAITS[props.kind];
  const steps = () => props.progress?.steps ?? [];
  const [seconds, setSeconds] = createSignal(0);
  createEffect(
    () => (props.elapsed === undefined && steps().length ? `${props.kind}:${props.progress?.current ?? ""}` : null),
    (key) => {
      if (key === null) {
        setSeconds(0);
        return;
      }
      const startedAt = Date.now();
      setSeconds(0);
      const timer = window.setInterval(() => {
        const next = Math.floor((Date.now() - startedAt) / 1000);
        setSeconds(next > 0 ? next : 0);
      }, 1000);
      return () => window.clearInterval(timer);
    },
  );
  return (
    <SetupShell>
      <section aria-busy="true" aria-live="polite" class="flex flex-col items-center gap-5">
        <Spinner class="size-14 text-primary" />
        <StateText line={props.line ?? wait().line} title={wait().title} />
        <Show when={steps().length}>
          <ol class="mt-2 flex w-[400px] max-w-full flex-col gap-3.5 rounded-xl border border-border px-6 py-5">
            <For each={steps()}>
              {(label, index) => {
                const state = () =>
                  index() < props.progress!.current
                    ? "done"
                    : index() === props.progress!.current
                      ? "current"
                      : "todo";
                return (
                  <li
                    aria-current={state() === "current" ? "step" : undefined}
                    class={cn(
                      "flex items-center gap-3 text-[15px] leading-[22px]",
                      state() !== "current" && "text-muted-foreground",
                    )}
                  >
                    <span aria-hidden="true" class="flex size-[18px] shrink-0 items-center justify-center">
                      <Show when={state() === "done"}>
                        <IconCheck class="size-[18px] text-success" />
                      </Show>
                      <Show when={state() === "current"}>
                        <Spinner class="size-[18px] text-primary" />
                      </Show>
                      <Show when={state() === "todo"}>
                        <span class="size-2 rounded-full border-2 border-border" />
                      </Show>
                    </span>
                    <span class="flex-1" data-wait-step>{label}</span>
                    <Show when={state() === "current"}>
                      <span aria-live="off" class="tabular-nums text-muted-foreground" data-wait-elapsed={seconds()}>
                        {props.elapsed ?? formatWaitElapsed(seconds())}
                      </span>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ol>
        </Show>
      </section>
    </SetupShell>
  );
}

/** Before approval 3, until the operator has delivered publishing. */
export function PublishingWaitPage(props: { reconnecting?: boolean }) {
  return (
    <SetupShell>
      <section aria-busy="true" aria-live="polite" class="flex flex-col items-center gap-5">
        <Spinner class="size-14 text-primary" />
        <StateText
          line={
            props.reconnecting
              ? "Reconnecting. Your setup is saved."
              : "Your server operator turns it on. You can leave this page."
          }
          title="Waiting for publishing"
        />
      </section>
    </SetupShell>
  );
}

type StatusKind = "live" | "stopped" | "publishing-expired" | "publishing-unavailable" | "cant-continue" | "transaction-failed" | "connection-lost" | "session-ended";

interface Status {
  title: string;
  line: string;
  /** Colour of the mark. Red when it is not given. */
  mark?: string;
  /** A warning mark when it is not given. */
  icon?: "clock" | "question";
  action?: "Try again" | "Reload" | "Check again";
}

const STATUSES: Record<Exclude<StatusKind, "live">, Status> = {
  stopped: { title: "Setup stopped", line: "Your progress is saved.", action: "Try again" },
  "cant-continue": {
    title: "This server isn’t ready",
    line: "Ask your server operator to finish setting it up.",
    mark: "text-warning",
    action: "Reload",
  },
  "publishing-expired": {
    title: "Publishing has expired",
    line: "Ask your server operator to renew it.",
    mark: "text-muted-foreground",
    icon: "clock",
    action: "Check again",
  },
  "publishing-unavailable": {
    title: "Couldn’t check publishing",
    line: "Your setup is saved.",
    mark: "text-warning",
    icon: "question",
    action: "Check again",
  },
  // Final: a reverted network transaction does not change by retrying.
  "transaction-failed": { title: "Setup can’t continue", line: "A transaction failed. Contact your server operator." },
  "connection-lost": {
    title: "Lost connection to your server",
    line: "Reconnect, then reload this page.",
    action: "Reload",
  },
  "session-ended": {
    title: "Setup session ended",
    line: "Ask your server operator to restart setup.",
    mark: "text-muted-foreground",
    action: "Reload",
  },
};

export interface StatusPageProps {
  kind: StatusKind;
  /** Live only: the community's address. */
  domain?: string;
  /** Live only: where "Open community" goes. */
  href?: string;
  /** Stopped only: validated runner code. Kept as an attribute and named in the server-stopped message. */
  code?: string;
  /** Stopped only: runner correction or pending-step message, in place of the line. */
  detail?: string;
  /** Omit it for Reload, which then loads this page again. */
  onAction?: () => void;
  /** Optional secondary action shown beside the primary action. */
  secondaryAction?: { label: string; onClick: () => void };
  /** Live only: opens the community's settings. */
  onSettings?: () => void;
}

function QuestionCircle(props: { class?: string }) {
  return (
    <svg
      aria-hidden="true"
      class={props.class}
      fill="none"
      stroke="currentColor"
      stroke-linecap="round"
      stroke-linejoin="round"
      stroke-width="1.5"
      viewBox="0 0 24 24"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.7.4-1.1.9-1.1 1.8" />
      <path d="M12 16.5h.01" />
    </svg>
  );
}

export function StatusPage(props: StatusPageProps) {
  const stopped = () =>
    props.kind === "stopped"
      ? stoppedStatusPresentation({
          code: props.code,
          detail: props.detail,
          lang: typeof window !== "undefined" ? (new URLSearchParams(window.location.search).get("lang") ?? undefined) : undefined,
        })
      : undefined;
  return (
    <SetupShell>
      <section
        class="flex flex-col items-center gap-5"
        data-error-code={stopped()?.code}
        role={props.kind === "live" ? "status" : "alert"}
      >
        <Show
          when={props.kind !== "live" && STATUSES[props.kind as Exclude<StatusKind, "live">]}
          fallback={
            <>
              <IconCheckCircle class="size-14 text-success" />
              <StateText line={props.domain} title="Your community is live" />
              <div class="flex flex-wrap justify-center gap-3 pt-2">
                <Button class="px-7" onClick={() => props.onSettings?.()} size="lg" type="button" variant="outline">
                  Settings
                </Button>
                <a class={cn(buttonVariants({ size: "lg" }), "px-7")} href={props.href ?? `https://${props.domain}`}>
                  Open community
                </a>
              </div>
            </>
          }
        >
          {(status) => (
            <>
              <Switch fallback={<IconWarningCircle class={cn("size-14", status().mark ?? "text-destructive-text")} />}>
                <Match when={status().icon === "clock"}>
                  <IconClock class={cn("size-14", status().mark)} />
                </Match>
                <Match when={status().icon === "question"}>
                  <QuestionCircle class={cn("size-14", status().mark)} />
                </Match>
              </Switch>
              <StateText line={stopped()?.detail ?? status().line} title={status().title} />
              <Show when={status().action}>
                {(action) => (
                  <div class="flex flex-wrap justify-center gap-3 pt-2">
                    <Show when={props.secondaryAction}>
                      {(secondary) => (
                        <Button class="px-7" onClick={secondary().onClick} size="lg" type="button" variant="outline">
                          {secondary().label}
                        </Button>
                      )}
                    </Show>
                    <Button
                      class="px-7"
                      onClick={props.onAction ?? (action() === "Reload" ? () => window.location.reload() : undefined)}
                      size="lg"
                    >
                      {action()}
                    </Button>
                  </div>
                )}
              </Show>
            </>
          )}
        </Show>
      </section>
    </SetupShell>
  );
}

export function StateText(props: { title: string; line?: string }) {
  return (
    <div class="flex flex-col items-center gap-1.5 text-center">
      <Type as="h1" class="text-[28px] leading-9 tracking-[-0.02em]" variant="h1">
        {props.title}
      </Type>
      <Show when={props.line}>
        <Type as="p" dir="auto" class="text-muted-foreground" variant="body">
          {props.line}
        </Type>
      </Show>
    </div>
  );
}
