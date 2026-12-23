// Community setup waits and status pages: one centred state with a mark, a
// title, one line and at most one button. Setup waits may also list their
// real steps (owner ruling 2026-12-06), from durable runner facts only; see
// setup-progress.ts.
import { createEffect, createSignal, For, Show } from "solid-js";
import {
  Button,
  IconCheck,
  IconCheckCircle,
  IconWarningCircle,
  Spinner,
  Type,
  buttonVariants,
  cn,
} from "../design-system.ts";
import type { JSX } from "@solidjs/web";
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
    title: "Turning on Study, Karaoke, and Dance",
    line: "This can take a few minutes.",
  },
  resuming: { title: "Picking up where setup stopped", line: "This takes a moment." },
};

export interface WaitPageProps {
  kind: WaitKind;
  /** Steps from `waitProgress`. Omit when no runner fact places the wait. */
  progress?: WaitProgress;
  elapsed?: string;
  /** Optional line override when the runner is checking an existing effect. */
  line?: string;
}

export function WaitPage(props: WaitPageProps) {
  const wait = () => WAITS[props.kind];
  const steps = () => props.progress?.steps ?? [];
  const [seconds, setSeconds] = createSignal(0);
  createEffect(
    () => (props.elapsed === undefined ? `${props.kind}:${props.progress?.current ?? ""}` : null),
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
        <Show when={props.elapsed === undefined}>
          <p
            aria-live="off"
            class="text-sm tabular-nums text-muted-foreground"
            data-wait-elapsed={seconds()}
          >
            Elapsed {formatWaitElapsed(seconds())}
          </p>
        </Show>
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
                    <span class="flex-1">{label}</span>
                    <Show when={state() === "current" && props.elapsed}>
                      <span class="tabular-nums text-muted-foreground">{props.elapsed}</span>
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

const FIRST_SONG = "Your first song needs three MP3 files: the full song, the instrumental and the vocals.";

/** The owner's break before approval 3, while the operator delivers publishing. */
export function PublishingGapPage(props: { reconnecting?: boolean }) {
  return (
    <SetupShell>
      <section aria-live="polite" class="flex flex-col items-center gap-5">
        <IconCheckCircle class="size-14 text-success" />
        <StateText line="Your operator will tell you when approval 3 is ready. Come back in this browser." title="You can leave now" />
        <Type as="p" class="text-center text-sm text-muted-foreground" variant="body">
          {props.reconnecting ? "Reconnecting. Your setup is saved." : "Preparing publishing"}
        </Type>
        <Type as="p" class="text-center" variant="body">{FIRST_SONG}</Type>
      </section>
    </SetupShell>
  );
}

type StatusKind = "live" | "stopped" | "cant-continue" | "transaction-failed" | "connection-lost" | "session-ended";

const STATUSES: Record<Exclude<StatusKind, "live">, { title: string; line: string; detail?: string; action?: string }> = {
  stopped: { title: "Setup stopped", line: "Your progress is saved.", action: "Try again" },
  "cant-continue": { title: "Setup can’t continue", line: "This server can’t install communities." },
  // Final: a reverted network transaction does not change by retrying.
  "transaction-failed": { title: "Setup can’t continue", line: "A network transaction failed." },
  "connection-lost": {
    title: "Lost connection to your server",
    line: "Run your ssh command again, then reload this page.",
    action: "Reload",
  },
  "session-ended": {
    title: "Setup session ended",
    line: "Your community keeps running.",
    detail: "You’re signed out of setup. Contact your operator to continue.",
    action: "Reload",
  },
};

export interface StatusPageProps {
  kind: StatusKind;
  /** Live only: the community's address. */
  domain?: string;
  /** Live only: where "Open community" goes. */
  href?: string;
  /** Stopped only: validated runner code. Kept as an attribute, never printed. */
  code?: string;
  /** Stopped only: runner correction or pending-step message. */
  detail?: string;
  onAction?: () => void;
  /** Live only: rows below, such as Telegram. */
  children?: JSX.Element;
}

export function StatusPage(props: StatusPageProps) {
  const stopped = () =>
    props.kind === "stopped"
      ? stoppedStatusPresentation({ code: props.code, detail: props.detail })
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
              <Type as="p" class="text-center text-sm text-muted-foreground" variant="body">
                Post when your operator says the site is ready. {FIRST_SONG}
              </Type>
              <div class="flex justify-center pt-2">
                <a class={cn(buttonVariants({ size: "lg" }), "px-7")} href={props.href ?? `https://${props.domain}`}>
                  Open community
                </a>
              </div>
            </>
          }
        >
          {(status) => (
            <>
              <IconWarningCircle class="size-14 text-destructive-text" />
              <StateText line={status().line} title={status().title} />
              <Show when={stopped()?.detail ?? status().detail}>
                {(detail) => (
                  <Type as="p" class="max-w-md text-center text-sm text-muted-foreground" variant="body">
                    {detail()}
                  </Type>
                )}
              </Show>
              <Show when={status().action}>
                {(action) => (
                  <div class="flex justify-center pt-2">
                    <Button class="px-7" onClick={props.onAction} size="lg">
                      {action()}
                    </Button>
                  </div>
                )}
              </Show>
            </>
          )}
        </Show>
      </section>
      <div class="flex flex-col gap-3 pt-7 empty:hidden">{props.children}</div>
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
        <Type as="p" class="text-muted-foreground" variant="body">
          {props.line}
        </Type>
      </Show>
    </div>
  );
}
